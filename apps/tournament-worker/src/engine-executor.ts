/**
 * E9 · T9.2 — Ejecutor REAL de batallas sobre el motor de E2.
 *
 * Integra piezas reales, sin duplicarlas:
 *  - Battle + replay de apps/arena-engine (motor E2 + replay T2.6),
 *  - toEngineMap de apps/map-service (formato E4 → ArenaMap del motor),
 *  - resolveVehicle de packages/module-catalog (loadout congelado → VehicleSpec),
 *  - catálogo CONGELADO del torneo leído de module_definitions (T9.4),
 *  - ruleset del motor resuelto con `resolveBattleRuleset` (el mismo que usaba el
 *    launcher de /run: `rulesets.config.engineRulesetId` o el defecto del modo, y
 *    se exige que el modo coincida) + budgetCredits del torneo/ruleset de BD.
 *
 * QUIÉN CONDUCE LOS VEHÍCULOS (cierre funcional, DEV-B · TD-002): un `AgentDriver`
 * OBLIGATORIO. Ya NO hay resolver por defecto: antes era
 * `defaultAgentResolver = (botId) => new HunterBot(botId)`, una sustitución
 * SILENCIOSA del código de cada usuario por el stub del motor en todas las
 * batallas (práctica, torneo y ranking). Ahora:
 *  - producción: `containerAgents()` (container-agents.ts) — el código del bot en
 *    su contenedor del sandbox, hablando el protocolo arena/1 con el
 *    ProtocolServer que este proceso aloja;
 *  - tests/demo: `inProcessAgents(resolver)` con un resolver EXPLÍCITO (p. ej.
 *    testing/stub-agents.ts), que se niega a construirse con NODE_ENV=production.
 * Sin driver, `makeEngineExecutor` LANZA al construirse.
 */
import type { Knex } from "knex";
import { loadRuleset, type Ruleset } from "../../../packages/game-rules/index.js";
import { resolveVehicle } from "../../../packages/module-catalog/resolve/index.js";
import type { LoadoutInput, ModuleDefinition } from "../../../packages/module-catalog/types.js";
import { vehicleSpecOf, type BattleSystemsInput } from "../../../packages/vehicle-systems/battle-input.js"; // v2x:H
import { getCatalog, latestActiveCatalogVersion } from "../../api/src/services/catalog.js";
import { toEngineMap } from "../../map-service/src/to-engine-map.js";
import { deployBattle } from "./deployment.js";
import type { InternalMap } from "../../map-service/src/types.js";
import { buildHeaderV2, runningVersions } from "../../arena-engine/src/replay.js";
import {
  Battle,
  type BattleConfig,
  type BattleResult,
  type BotAgent,
  type Participant,
} from "../../arena-engine/src/sim/battle.js";
import type { ReplaySink } from "../../arena-engine/src/sim/replay-sink.js";
import {
  ReplayRecorder,
  recordingPaths,
  type ClosedRecording,
  type RecorderOptions,
} from "../../replay-service/src/s9r/recorder.js";
import { RecordingBudget, preflightCheck } from "../../replay-service/src/s9r/recording-budget.js";
import { completenessProblems } from "../../replay-service/src/s9r/completeness.js";
import type { S9rFs } from "../../replay-service/src/s9r/io.js";
import type { SpectateGateway } from "../../api/src/spectate/gateway.js";
import { legacyBudgetOf, resolveBattleRuleset } from "../../api/src/services/battle-ruleset-resolver.js";
import { rulesOf } from "../../api/src/services/battle-rules.js";
import { frozenTrialBattle, trialCatalogEnabled } from "../../api/src/services/trial-catalog.js"; // v2x:H
import { InfrastructureFailure, toInfrastructureFailure } from "./errors.js";
import type { AgentsKind, BattleContext, BattleExecution, BattleExecutor } from "./battle-runner.js";
import type { BotRunDiagnostics } from "./bot-diagnostics.js";
import { BattleResourceRegistry, defaultBattleResources } from "./battle-resources.js";
import type { CollectedMemory, MemoryOffer } from "../../../packages/competition/memory.js";
import { defaultReplayLimits, type ReplayLimitsConfig } from "./replay-limits.js";
import { workerMetrics } from "./worker-metrics.js";

export type AgentResolver = (botId: string, version: number, vehicleId: string) => BotAgent;

/** Un vehículo de la batalla y el bot (versión exacta) que lo conduce. */
export interface VehicleAssignment {
  vehicleId: string;
  botId: string;
  version: number;
  team: string;
}

export interface AgentDriverInput {
  battleId: string;
  /** Motor ya creado (mapa, ruleset y vehículos reales), con recordReplay y su ReplaySink. */
  engine: Battle;
  /**
   * V1 REPLAYS PR-3 · espera a que la cola de grabación baje (contrapresión hacia el disco). La
   * usan los drivers que avanzan el motor MÁS RÁPIDO que el reloj (en proceso); el directo real
   * va a ritmo de reloj. Sin grabador, resuelve al momento.
   */
  recordingDrain?: () => Promise<void>;
  vehicles: VehicleAssignment[];
  ruleset: Ruleset;
  catalogVersion: string;
  signal?: AbortSignal;
  /** OLA2-MF · titular de la reserva (`battles.claimed_by`): va en la label del contenedor. */
  owner?: string | null;
  /** v1x:F · memoria de cada bot en esta batalla, por botId. Ausente = sin memoria. */
  memory?: Readonly<Record<string, MemoryOffer>>;
}

export interface AgentDriverOutput {
  result: BattleResult;
  /** CPU real por botId (contenedores); ausente si el driver no mide. */
  cpuMsByBot?: Record<string, number | null>;
  /** UX-06 · diagnóstico de arranque/transporte/contenedor por botId; ausente si el driver no lo sabe. */
  diagnosticsByBot?: Record<string, BotRunDiagnostics>;
  /** v1x:F · lo que cada bot pidió guardar al acabar, por botId y sin validar. */
  memoryByBot?: Record<string, CollectedMemory>;
}

/** Engancha agentes a los vehículos y hace avanzar la batalla hasta su final. */
export interface AgentDriver {
  readonly kind: AgentsKind;
  run(input: AgentDriverInput): Promise<AgentDriverOutput>;
}

/**
 * H2 (issue #6) · Lo que el ejecutor necesita del gateway de espectador de E8
 * (T8.2). Es un Pick del SpectateGateway REAL.
 */
export type SpectateSink = Pick<SpectateGateway, "attachBattle" | "detachBattle">;

/** Margen por defecto entre el final de la batalla y el detach del espectador. */
export const SPECTATE_DETACH_BASE_MS = 3000;

/**
 * Integración EQ2/EQ6 (P2) · ms hasta retirar la batalla del gateway de espectador.
 * El gateway DIFIERE el directo `spectator.delaySeconds` (anti-coaching de torneo) y el
 * detach cancela los envíos pendientes: con el detach a 3 s fijos, un directo con 30 s
 * de retardo perdía sus ~27 s finales y el resultado. Ahora el detach espera el retardo
 * EFECTIVO de la batalla (el de su copia de reglas; 0 en las `visible`) más el margen.
 * Sin retardo, el valor de siempre.
 */
export function spectateDetachDelayMs(baseMs: number, spectator: { delaySeconds?: number } | undefined): number {
  const d = spectator?.delaySeconds;
  const delayMs = typeof d === "number" && Number.isFinite(d) && d > 0 ? d * 1000 : 0;
  return baseMs + delayMs;
}

/** Techo de ticks del bucle en proceso (mismo valor por defecto que Battle.run()). */
const MAX_TICKS = 100000;
/** Cada cuántos ticks se cede el bucle de eventos para que el gateway bombee. */
const YIELD_EVERY_N_TICKS = 25;

/**
 * Driver EN PROCESO: los agentes son objetos `BotAgent` del propio proceso. Sólo
 * para tests/demo (no ejecuta el código de ningún usuario). Avanza la batalla tan
 * rápido como puede, cediendo el bucle de eventos cada 25 ticks.
 */
export function inProcessAgents(resolver: AgentResolver): AgentDriver {
  return {
    kind: "in_process_stub",
    async run({ engine, vehicles, signal, recordingDrain }) {
      for (const v of vehicles) engine.attachBot(v.vehicleId, resolver(v.botId, v.version, v.vehicleId));
      while (!engine.isFinished() && engine.tick < MAX_TICKS) {
        if (signal?.aborted) throw new Error(`batalla abortada: ${String(signal.reason)}`);
        engine.step();
        if (engine.tick % YIELD_EVERY_N_TICKS === 0) {
          await new Promise((r) => setImmediate(r));
          if (recordingDrain) await recordingDrain();
        }
      }
      // Cierre por el MOTOR: si agotó los ticks, run() con el techo ya alcanzado
      // declara el empate; si terminó, devuelve el resultado ya calculado.
      const result = engine.run(MAX_TICKS);
      return { result };
    },
  };
}

export interface EngineExecutorOptions {
  db: Knex;
  /** OBLIGATORIO (o `agentResolver`): quién conduce los vehículos. */
  agents?: AgentDriver;
  /**
   * Atajo para tests: resolver EN PROCESO explícito (equivale a
   * `agents: inProcessAgents(agentResolver)`). Nunca hay uno por defecto.
   */
  agentResolver?: AgentResolver;
  /** Overrides del ruleset del motor (p. ej. timeLimitTicks corto en tests). */
  rulesetOverrides?: Partial<Ruleset>;
  /**
   * H2 (issue #6) · Gateway de espectador de E8: si se pasa, cada batalla se
   * registra EN VIVO con attachBattle() al arrancar y se retira tras el resultado.
   */
  spectate?: SpectateSink;
  /** ms entre el final de la batalla y el detach (deja al pump del gateway entregar el resultado). */
  spectateDetachDelayMs?: number;
  /** OLA2-MF · registro de recursos de batalla (def. el del proceso). */
  resources?: BattleResourceRegistry;
  /**
   * V1 REPLAYS PR-3 · directorio de replays: el motor emite a un `ReplayRecorder` que escribe
   * S9R/1 por fragmentos en `<replaysDir>/.partial/`. Sin él la batalla corre SIN replay (el sink
   * descarta; nada se acumula en RAM).
   */
  replaysDir?: string;
  /**
   * V1 REPLAYS PR-5 · límites de almacenamiento del grabador (tope por batalla, reserva de espacio libre y
   * cuota del volumen), EN CALIENTE y con la sonda del volumen (`replay-limits.ts`). En producción los
   * cablea `main.ts` desde `system_settings`. Sin ellos (sólo tests) rigen los defectos del código para el
   * tope por batalla y NO hay compuerta previa ni reserva/cuota.
   */
  replayLimits?: ReplayLimitsConfig;
  /** Sólo tests: sistema de ficheros inyectable del grabador (fallos de disco). */
  replayFs?: S9rFs;
  /** Sólo tests: ajustes del grabador (topes de cola/fichero pequeños). */
  recorderOverrides?: Partial<
    Pick<
      RecorderOptions,
      | "maxRecipeBytes"
      | "maxViewBytes"
      | "recipeFragmentBytes"
      | "viewFragmentBytes"
      | "recipeMaxPendingBytes"
      | "viewMaxPendingBytes"
      | "algo"
      | "stallMs"
    >
  >;
}

/** Sink que descarta (batalla sin directorio de replays): no retiene nada. */
const DISCARD_SINK: ReplaySink = {
  command() {},
  snapshot() {},
  event() {},
  hash() {},
  checkpoint() {},
};

/** Motivo legible (sin pila) de un fallo de grabación. */
function faultText(cause: unknown): string {
  const e = cause as { name?: unknown; code?: unknown; message?: unknown } | null;
  const name = typeof e?.name === "string" ? e.name : "Error";
  const code = typeof e?.code === "string" ? `${e.code}: ` : "";
  return `${name}: ${code}${typeof e?.message === "string" ? e.message : String(cause)}`;
}

/**
 * v2x:H · Lo que juega una práctica de ensayo: su copia congelada; `null` en las demás. Nunca se juega ignorándola: si no se
 * puede usar, la batalla no empieza.
 */
async function trialSystems(db: Knex, battleId: string, botIds: string[]): Promise<BattleSystemsInput | null> {
  try {
    const systems = await frozenTrialBattle(db, battleId, botIds);
    if (systems && !(await trialCatalogEnabled(db))) {
      throw new Error("el catálogo de ensayo está desactivado en Ajustes");
    }
    return systems;
  } catch (err) {
    throw new InfrastructureFailure("engine_start_failure", `trial_catalog: ${faultText(err)}`);
  }
}

export function makeEngineExecutor(opts: EngineExecutorOptions): BattleExecutor {
  if (opts.agents && opts.agentResolver) {
    throw new Error("makeEngineExecutor: `agents` y `agentResolver` son excluyentes (no se adivina cuál usar)");
  }
  const driver = opts.agents ?? (opts.agentResolver ? inProcessAgents(opts.agentResolver) : undefined);
  if (!driver) {
    throw new Error(
      "makeEngineExecutor: falta el driver de agentes (opts.agents). No hay agente por defecto: " +
        "en producción es containerAgents() (código real de cada bot); en tests, un resolver explícito.",
    );
  }

  const res = opts.resources ?? defaultBattleResources;
  return async (ctx: BattleContext): Promise<BattleExecution> => {
    const db = opts.db;
    const { battle, participants } = ctx;

    // --- V1 REPLAYS PR-5 · COMPUERTA PREVIA de almacenamiento: ANTES de leer nada y, sobre todo, ANTES de
    //     lanzar ningún contenedor, se exige hueco para una batalla de tamaño máximo más la reserva y que
    //     quepa en la cuota. Sin hueco: fallo técnico reintentable (`storage_unavailable`), nunca resultado.
    const limitsCfg = opts.replayLimits;
    if (opts.replaysDir && limitsCfg) {
      const l = limitsCfg.limits();
      workerMetrics.set("replay_quota_max_bytes", l.quotaMaxBytes);
      workerMetrics.set("replay_min_free_bytes", l.minFreeBytes);
      workerMetrics.set("replay_max_bytes_per_battle", l.maxBytesPerBattle);
      if (limitsCfg.probe) {
        try {
          await preflightCheck({ limits: l, probe: limitsCfg.probe });
        } catch (err) {
          workerMetrics.inc("replay_preflight_rejected_total");
          throw new InfrastructureFailure("storage_unavailable", `recording_preflight: ${faultText(err)}`);
        }
      }
    }

    // --- mapa (E4 real): contenido versionado en BD → ArenaMap del motor ----
    const mapRow = await db("map_versions").where({ map_id: battle.map_id, version: battle.map_version }).first();
    if (!mapRow?.content)
      throw new InfrastructureFailure("map_unavailable", `mapa ${battle.map_id}@${battle.map_version} sin contenido`);
    let arenaMap;
    try {
      const doc = (typeof mapRow.content === "string" ? JSON.parse(mapRow.content) : mapRow.content) as InternalMap;
      arenaMap = toEngineMap(doc);
    } catch (err) {
      throw new InfrastructureFailure("map_unavailable", `mapa ${battle.map_id} no convertible: ${String(err)}`);
    }

    const systems = await trialSystems(
      db,
      battle.id,
      participants.map((p) => p.bot_id),
    );

    // --- R-RULES (ADR-021) · COPIA INMUTABLE de reglas: si la batalla la tiene, se
    //     juega ESA copia (ruleset completo del motor y catálogo fijados al crearla) y
    //     no se resuelve nada del catálogo actual. Sin copia (batallas anteriores y de
    //     torneo): el camino de 0.3.0, sin cambios.
    const snapshot = rulesOf(battle as unknown as Record<string, unknown>);
    const tournament = battle.tournament_id
      ? await db("tournaments").where({ id: battle.tournament_id }).first()
      : null;
    let ruleset: Ruleset;
    if (snapshot) {
      ruleset = { ...snapshot.engineRuleset, ...(opts.rulesetOverrides ?? {}) };
    } else {
      // --- ruleset del motor (resolución única, B9) + presupuesto de BD --------
      const resolved = await resolveBattleRuleset(db, battle.mode, battle.ruleset_id);
      if (!resolved.ok) {
        throw new InfrastructureFailure("engine_start_failure", `${resolved.code}: ${resolved.message}`);
      }
      const dbRuleset = battle.ruleset_id ? await db("rulesets").where({ id: battle.ruleset_id }).first() : null;
      // W-19 · cambiar las reglas de plataforma no alcanza a lo ya creado: sin copia, vale el presupuesto de entonces.
      const budgetCredits = (tournament?.budget_credits ?? legacyBudgetOf(dbRuleset)) as number | undefined;
      ruleset = loadRuleset(resolved.ruleset.rulesetId, {
        ...(budgetCredits ? { budgetCredits } : {}),
        ...(opts.rulesetOverrides ?? {}),
      });
    }

    // --- catálogo CONGELADO del torneo (T9.4) o de la copia de reglas ----------
    const catalogVersion = (tournament?.catalog_version ?? snapshot?.catalogVersion ?? null) as string | null;
    let catalog: ModuleDefinition[];
    let effectiveCatalogVersion: string;
    if (systems) {
      // v2x:H · va entero en la copia: no se busca en la base de datos.
      catalog = [];
      effectiveCatalogVersion = systems.catalog.version;
    } else if (catalogVersion) {
      catalog = await getCatalog(db, catalogVersion);
      effectiveCatalogVersion = catalogVersion;
      if (catalog.length === 0) {
        throw new InfrastructureFailure(
          "artifact_unavailable",
          `catálogo congelado '${catalogVersion}' vacío o no importado`,
        );
      }
    } else {
      // Batalla de práctica sin torneo: el catálogo vigente NO RETIRADO (V1 MOD-WEB, regla única de
      // services/catalog.ts; la misma con la que la API validó la composición).
      const latest = await latestActiveCatalogVersion(db);
      if (!latest) throw new InfrastructureFailure("artifact_unavailable", "sin catálogo importado");
      effectiveCatalogVersion = latest;
      catalog = await getCatalog(db, effectiveCatalogVersion);
    }

    // --- participantes: loadout CONGELADO (entrada del torneo, cap. 17.2) ----
    const engineParticipants: Participant[] = [];
    const vehicles: VehicleAssignment[] = [];
    /**
     * R3.4 (ERR-VIS-05) · Nómina PÚBLICA para el visor: id de vehículo → bot
     * (nombre, chasis, equipo). Viaja en la CABECERA `init.meta`.
     */
    const roster: { id: string; botId: string; team: string; chassis: string; name?: string }[] = [];
    for (let i = 0; i < participants.length; i++) {
      const p = participants[i];
      if (ctx.adminDisqualified.includes(p.bot_id)) continue; // DQ E6: no se lanza
      const vehicleId = `veh_${i + 1}`;
      const join = (spec: Participant["spec"], chassis: string) => {
        engineParticipants.push({ id: vehicleId, botId: p.bot_id, team: p.team, spec });
        roster.push({ id: vehicleId, botId: p.bot_id, team: p.team, chassis });
        vehicles.push({ vehicleId, botId: p.bot_id, version: p.version, team: p.team });
      };
      if (systems) {
        const { config: vehicle } = systems.vehicles.find((v) => v.botId === p.bot_id)!;
        join(vehicleSpecOf(vehicle, systems.catalog), vehicle.chassis);
        continue;
      }
      let loadoutRevision = null as number | null;
      if (battle.tournament_id) {
        // v1x:D · sólo si juega la versión inscrita: una añadida después usa su propia revisión, no la de la inscripción.
        const entry = await db("entries")
          .where({ tournament_id: battle.tournament_id, bot_id: p.bot_id, version: p.version })
          .first();
        loadoutRevision = (entry?.loadout_revision as number) ?? null;
      }
      if (loadoutRevision === null) {
        const version = await db("bot_versions").where({ bot_id: p.bot_id, version: p.version }).first();
        loadoutRevision = (version?.loadout_revision as number) ?? 1;
      }
      const loadoutRow = await db("bot_loadouts").where({ bot_id: p.bot_id, revision: loadoutRevision }).first();
      if (!loadoutRow) {
        throw new InfrastructureFailure(
          "artifact_unavailable",
          `bot ${p.bot_id}: loadout rev ${loadoutRevision} inexistente`,
        );
      }
      const loadout: LoadoutInput = {
        loadoutId: loadoutRow.id,
        revision: loadoutRow.revision,
        catalogVersion: loadoutRow.catalog_version,
        chassis: loadoutRow.chassis,
        modules: typeof loadoutRow.modules === "string" ? JSON.parse(loadoutRow.modules) : loadoutRow.modules,
      };
      join(resolveVehicle(loadout, catalog), loadout.chassis);
    }

    // Nombres de bot para la nómina (best-effort: no es camino crítico).
    try {
      const botRows = await db("bots")
        .whereIn(
          "id",
          roster.map((r) => r.botId),
        )
        .select("id", "name");
      const names = new Map<string, string>(botRows.map((b: any) => [b.id, b.name]));
      for (const r of roster) r.name = names.get(r.botId);
    } catch {
      /* la nómina es un adorno del visor: nunca tumba la batalla */
    }

    // --- batalla real del motor (con replay T2.6) ----------------------------
    const config: BattleConfig = {
      battleId: battle.id,
      seed: battle.seed ?? battle.id,
      ruleset,
      map: arenaMap,
      participants: engineParticipants,
      recordReplay: true,
    };
    if (systems) {
      const playing = new Set(engineParticipants.map((p) => p.botId));
      config.systems = { ...systems, vehicles: systems.vehicles.filter((v) => playing.has(v.botId)) };
    }
    // Formaciones del torneo. Sin ellas `initialPoses` no existe y la batalla es la de siempre.
    const deployment = await deployBattle(db, battle, config);
    if (deployment) config.initialPoses = deployment.poses;
    // V1 REPLAYS PR-3 · grabador S9R/1 por intento (parciales identificados por batalla, intento y
    // titular). Si no se puede crear (disco), la batalla no arranca: fallo técnico, sin contenedores.
    let recorder: ReplayRecorder | null = null;
    if (opts.replaysDir) {
      try {
        const attempt = Number(battle.run_attempts ?? 0);
        const owner = String(battle.claimed_by ?? "unclaimed");
        const own = recordingPaths(opts.replaysDir, battle.id, attempt, owner);
        // PR-5 · presupuesto del intento: tope por batalla FIJADO ahora; reserva y cuota se releen en CADA fragmento.
        const budget = new RecordingBudget({
          limits: limitsCfg?.limits ?? defaultReplayLimits,
          ...(limitsCfg?.probe ? { probe: limitsCfg.probe } : {}),
          ownPartials: [own.recipePartial, own.viewPartial],
        });
        recorder = await ReplayRecorder.create({
          dir: opts.replaysDir,
          battleId: battle.id,
          attempt,
          owner,
          budget,
          recipeHeader: buildHeaderV2(config, runningVersions(ruleset.rulesetId)) as unknown as Record<string, unknown>,
          viewHeader: {
            battleId: battle.id,
            mode: battle.mode,
            mapId: battle.map_id,
            mapVersion: battle.map_version,
            map: arenaMap,
            roster,
            snapshotEveryNTicks: 3,
          },
          checkpointEveryNTicks: 300,
          ...(opts.recorderOverrides ?? {}),
          ...(opts.replayFs ? { fs: opts.replayFs } : {}),
        });
      } catch (err) {
        throw new InfrastructureFailure("storage_unavailable", `replay_recorder_unavailable: ${faultText(err)}`);
      }
    }
    let recording: ClosedRecording | null = null;
    let engine: Battle;
    try {
      engine = await Battle.create({ ...config, replaySink: recorder ?? DISCARD_SINK });
    } catch (err) {
      await recorder?.discard();
      // El motor no arrancó (p. ej. composición incompatible con el modo).
      throw new InfrastructureFailure("engine_start_failure", err instanceof Error ? err.message : String(err));
    }

    // E8.M anti-coaching: retardo del ruleset (de la copia de reglas, si la hay), salvo
    // batalla 'visible'. Lo usan el attach y el detach (que debe esperar ese retardo).
    const spectator =
      battle.spectator_mode === "visible" ? { ...(ruleset.spectator ?? {}), delaySeconds: 0 } : ruleset.spectator;
    let ok = false;
    try {
      if (opts.spectate) {
        let round: number | null = null;
        if (battle.match_id) {
          const match = await db("matches").where({ id: battle.match_id }).first();
          round = (match?.round as number) ?? null;
        }
        // OLA2-MF · un intento ANTERIOR de esta misma batalla en este proceso puede
        // tener su feed aún drenando (retardo anti-coaching): se libera YA. Antes,
        // su detach diferido (un setTimeout sin seguir) mataba el feed de ESTE
        // intento, y attachBattle sobre la misma clave dejaba vivo el setInterval
        // del feed viejo, reteniendo su motor.
        await res.flushDraining(battle.id);
        const sink = opts.spectate;
        res.register(battle.id, {
          kind: "spectate_feed",
          phase: "streaming",
          scope: "executor",
          // En FINISHED se retira tras el retardo (entrega del resultado); en
          // cualquier otro final, ya.
          drainMs: spectateDetachDelayMs(opts.spectateDetachDelayMs ?? SPECTATE_DETACH_BASE_MS, spectator),
          release: () => sink.detachBattle(battle.id),
        });
        opts.spectate.attachBattle(battle.id, engine, {
          spectator,
          // OLA 2 · MA · nómina INTERNA (ids del motor, chasis): el gateway la proyecta por
          // audiencia (ids públicos, sin chasis bajo EQUIPMENT_PRIVATE). Nunca va tal cual.
          roster,
          mapEntityIds: [
            ...arenaMap.walls.map((w) => w.id),
            ...arenaMap.destructibles.map((d) => d.id),
            ...arenaMap.zones.map((z) => z.id),
          ],
          meta: {
            mode: battle.mode,
            mapId: battle.map_id,
            mapVersion: battle.map_version,
            tournamentId: battle.tournament_id,
            matchId: battle.match_id,
            round,
            official: battle.official,
            // UX-D (D5 · C-G9) · geometría PÚBLICA del mapa para el visor (ViewerPage
            // ya la lee de `init.meta.world`, pero nadie la mandaba: el directo se
            // pintaba sin muros). Sólo lo que también ve cualquiera en el editor.
            world: {
              widthM: arenaMap.widthM,
              heightM: arenaMap.heightM,
              walls: arenaMap.walls.map((w) => ({ position: w.position, halfW: w.halfW, halfH: w.halfH })),
              destructibles: arenaMap.destructibles.map((d) => ({
                position: d.position,
                halfW: d.halfW,
                halfH: d.halfH,
              })),
              bases: arenaMap.bases.map((b) => ({ team: b.team, position: b.position, radiusM: b.radiusM })),
            },
          },
        });
      }

      let out: AgentDriverOutput;
      try {
        out = await driver.run({
          battleId: battle.id,
          engine,
          vehicles,
          ruleset,
          catalogVersion: effectiveCatalogVersion,
          signal: ctx.signal,
          owner: battle.claimed_by ?? null,
          ...(ctx.memory ? { memory: ctx.memory } : {}),
          ...(recorder ? { recordingDrain: () => recorder.drain() } : {}),
        });
        ok = true;
      } finally {
        // OLA2-MF · el feed del espectador se cierra con el teardown único: drena
        // (FINISHED) o se retira ya (cualquier otro final).
        if (opts.spectate)
          await res.cleanupBattleResources(battle.id, ok ? "FINISHED" : "FAILED", { scope: "executor" });
      }
      const { result } = out;

      // V1 REPLAYS PR-3 · CONDICIÓN DEL OPERADOR: un fallo de grabación (cola llena, disco, tope) es un
      // FALLO TÉCNICO, nunca un resultado deportivo. Se decide AQUÍ, antes de devolver la ejecución: la
      // batalla no llega a `finishBattle` (ni completed, ni empate, ni victoria; sin Elo ni standings).
      // PR-5 · dos clases. CLASE A (el tope es de la PROPIA batalla, `recorder.battleLimit`): no es un fallo
      // técnico; el replay se cierra TRUNCADO y la batalla termina sin resultado deportivo (más abajo).
      // CLASE B (disco, cuota, reserva, atasco, cola): fallo técnico reintentable.
      if (engine.recordingFault && !recorder?.battleLimit) {
        const f = engine.recordingFault;
        workerMetrics.inc("replay_aborts_storage_total");
        throw new InfrastructureFailure(
          "storage_unavailable",
          `recording_fault: stream=${f.stream} tick=${f.tick} ${faultText(f.cause)}`,
        );
      }
      if (recorder) {
        // V1 REPLAYS PR-4b · H-4b-1 · puerta de completitud (la de la ingesta retirada) ANTES de
        // cerrar y publicar: cabecera, checksum del mapa, versiones y contenido no vacío. Un replay
        // incompleto es un FALLO TÉCNICO (la batalla no llega a `finishBattle`), nunca deportivo.
        // Un replay TRUNCADO por su tope (clase A) está incompleto por definición: no pasa por esta puerta.
        const problems = recorder.battleLimit
          ? []
          : completenessProblems({ ...recorder.content, finalStateHash: result.finalStateHash });
        if (problems.length) {
          throw new InfrastructureFailure("storage_unavailable", `replay_incomplete: ${problems.join("; ")}`);
        }
        try {
          // Si la grabación sale TRUNCADA (clase A), la receta no puede llevar el ganador del motor: la batalla
          // termina `recording_limit` sin resultado deportivo y el replay tiene que decir lo mismo que la BD.
          recording = await recorder.finish(result as unknown as Record<string, unknown>, {
            ...(result as unknown as Record<string, unknown>),
            winner: null,
            endReason: "recording_limit",
          });
        } catch (err) {
          workerMetrics.inc("replay_aborts_storage_total");
          throw new InfrastructureFailure("storage_unavailable", `recording_close_failed: ${faultText(err)}`);
        }
      }
      // CLASE A cerrada: sin resultado deportivo (`winner: null`, `endReason: recording_limit`), NO se reintenta.
      const recordingLimit = Boolean(recording?.truncated);
      if (recordingLimit) workerMetrics.inc("replay_aborts_battle_limit_total");

      // El motor descalifica VEHÍCULOS (`veh_N`); el runner y `participants`
      // hablan de BOTS. Antes se pasaba la lista de vehículos tal cual como si
      // fueran botIds, así que un bot descalificado por el motor (timeouts)
      // nunca quedaba `disqualified` en participants.outcome.
      const botOfVehicle = new Map(vehicles.map((v) => [v.vehicleId, v.botId]));
      const disqualifiedBots = result.disqualified.map((vid) => botOfVehicle.get(vid) ?? vid);

      return {
        winner: recordingLimit ? null : result.winner,
        ...(recordingLimit
          ? { endReason: "recording_limit" as const }
          : result.endReason
            ? { endReason: result.endReason }
            : {}),
        ticks: result.ticks,
        score: result.score,
        finalStateHash: result.finalStateHash,
        disqualified: disqualifiedBots,
        versions: {
          ...result.versions,
          catalog: catalogVersion ?? "latest",
          mapChecksum: (mapRow.checksum as string) ?? "",
          rulesetDb: battle.ruleset_id ?? "",
          rulesetEngine: ruleset.rulesetId,
        },
        ...(recording ? { recording } : {}),
        ...(out.cpuMsByBot ? { cpuMsByBot: out.cpuMsByBot } : {}),
        ...(out.diagnosticsByBot ? { diagnosticsByBot: out.diagnosticsByBot } : {}),
        ...(out.memoryByBot ? { memoryByBot: out.memoryByBot } : {}),
        agents: driver.kind,
      };
    } catch (err) {
      if (err instanceof InfrastructureFailure) throw err;
      if (err && typeof err === "object" && (err as Error).name === "SportingFailure") throw err;
      // El motor o los agentes murieron: fallo técnico (19.2), reintentable.
      throw toInfrastructureFailure(err, "engine_start_failure");
    } finally {
      // Sin ejecución devuelta (cualquier fallo, deportivo o técnico): fuera los parciales del intento.
      if (!recording) await recorder?.discard();
      try {
        engine.free();
      } catch {
        /* ya liberado */
      }
    }
  };
}

/**
 * Todos los handlers del worker, cableados con las piezas reales. El driver de
 * agentes es OBLIGATORIO (ver makeEngineExecutor).
 */
export function makeDefaultHandlers(opts: EngineExecutorOptions & { replaysDir?: string }) {
  // Import diferido para evitar ciclos en la carga de módulos.
  return import("./battle-runner.js").then(async ({ makeRunBattleHandler }) => {
    const { onBattleJobExhausted } = await import("./battle-failure.js");
    const { handleGenerateSchedule, handleTournamentDryRun } = await import("./scheduler.js");
    const { handleProcessResult, handleSettleTournament } = await import("./results.js");
    const { handleUpdateStandings } = await import("./standings.js");
    return {
      handlers: {
        run_battle: makeRunBattleHandler({
          executor: makeEngineExecutor(opts),
          replaysDir: opts.replaysDir,
          ...(opts.replayFs ? { replayFs: opts.replayFs } : {}),
        }),
        generate_schedule: handleGenerateSchedule,
        process_result: handleProcessResult,
        settle_tournament: handleSettleTournament,
        update_standings: handleUpdateStandings,
        tournament_dry_run: handleTournamentDryRun,
      },
      onExhausted: (db: import("knex").Knex, job: import("./queue.js").JobRow) =>
        onBattleJobExhausted(job, { db, workerId: "exhausted" }),
    };
  });
}
