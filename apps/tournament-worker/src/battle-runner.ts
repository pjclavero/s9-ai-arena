/**
 * E9 · T9.1 — handler de `run_battle`: ejecuta UNA batalla programada.
 *
 * AUTORIDAD ÚNICA DE EJECUCIÓN (cierre funcional, DEV-B · TD-002): este handler
 * es el ÚNICO camino del producto que ejecuta una batalla. La API sólo la agenda
 * (POST /battles → `jobs.run_battle`, dedupe `run_battle:<id>`); `POST
 * /battles/{id}/run` ya no ejecuta nada, sólo se asegura de que el trabajo está
 * en la cola.
 *
 * Flujo:
 *  1. RESERVA ATÓMICA (`claimBattle`): `UPDATE battles … WHERE status='scheduled'`
 *     (o `running` con el lease caducado: worker muerto) `RETURNING *`. Sólo quien
 *     gana el UPDATE ejecuta. Queda escrito QUIÉN (`claimed_by`) y HASTA CUÁNDO
 *     (`lease_expires_at`), y el lease se renueva mientras la batalla corre.
 *  2. Descalificaciones administrativas ANTES de lanzar: versión que ya no está
 *     `published|frozen` (suspendida, retirada…), suspensiones de E6 y firma del
 *     artefacto (si se cablean).
 *  3. Ejecuta la batalla con el `BattleExecutor` (engine-executor.ts: motor real;
 *     los agentes son los CONTENEDORES del código de cada bot en producción).
 *  4. FINALIZACIÓN EXACTAMENTE UNA VEZ (`finishBattle`): en una transacción,
 *     `UPDATE battles SET status='finished' … WHERE status='running' AND
 *     claimed_by=:yo`. Si no es exactamente 1 fila, otro titular ya la cerró (o
 *     le quitó la reserva): se aborta SIN escribir resultado, outcome, replay ni
 *     process_result.
 *
 * Clasificación de fallos (19.2):
 *  - SportingFailure (timeout/crash del bot): la batalla TERMINA con derrota del
 *    bot culpable; el trabajo se completa; NUNCA se reintenta.
 *  - InfrastructureFailure: la batalla vuelve a `scheduled` (sólo si la reserva
 *    sigue siendo nuestra) y la cola reintenta con límite; agotado, la batalla
 *    queda `failed` con failure_kind 'infrastructure' (markBattleForReview).
 *
 * Idempotencia: batalla ya `finished` ⇒ no se re-ejecuta (sólo se completan las
 * estadísticas si faltan). Batalla `running` con lease VIVO de otro titular ⇒
 * este trabajo es un duplicado: `battle_busy` (infraestructura, se reintenta y,
 * si el titular la cierra, el reintento la ve `finished`).
 */
import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { isS9rReplayRef, publishRecording } from "../../replay-service/src/artifacts.js";
import { discardRecordingFiles, type ClosedRecording } from "../../replay-service/src/s9r/recorder.js";
import type { S9rFs } from "../../replay-service/src/s9r/io.js";
import { runStatsJob } from "../../replay-service/src/stats.js";
import { administrativeDisqualifications } from "../../bot-manager/src/suspension.js";
import {
  eligibilityKey,
  eligibilityOf,
  evaluateTournamentLimits,
  teamFigures,
  teamReport,
  tournamentLimitsOf,
  evaluateVersionsEligibility,
} from "../../api/src/services/version-eligibility.js";
import { lineupStart, settleBattleLineups } from "../../api/src/services/lineups.js";
import type { SuspensionCheck } from "../../bot-manager/src/launch-guard.js";
import type { ArtifactLaunchCheck } from "../../bot-manager/src/launch-verify.js";
import { BattleNotDue, InfrastructureFailure, SportingFailure, toInfrastructureFailure } from "./errors.js";
import { enqueueJob, failBattleInfrastructure, type JobRow } from "./queue.js";
import { maintenanceActive } from "./maintenance.js";
import { isTournamentCancelled } from "./scheduler.js";
import { revealSecretMap } from "../../api/src/services/map-decisions.js";
import type { HandlerContext, JobHandler } from "./worker.js";
import type { BotRunDiagnostics } from "./bot-diagnostics.js";
import {
  BattleAbort,
  classifyEnd,
  defaultBattleResources,
  type BattleEndReason,
  type BattleResourceRegistry,
  type CleanupReport,
} from "./battle-resources.js";
import { BattleMemoryMeter, type BattleMemoryReport } from "./battle-memory.js";
// v1x:F · memoria persistente de los bots (no confundir con battle-memory.ts, que mide la RAM).
import { commitBattleMemory, pinBattleMemory, WAITS_FOR_SERIES_SQL } from "../../api/src/services/memory-battles.js";
import { rulesOf } from "../../api/src/services/battle-rules.js";
import { canonicalHashInput } from "../../../packages/competition/contracts.js";
import { sha256Hex, type CollectedMemory, type MemoryOffer } from "../../../packages/competition/memory.js";

export interface BattleRow {
  id: string;
  tournament_id: string | null;
  match_id: string | null;
  status: string;
  official: boolean;
  mode: string;
  ruleset_id: string | null;
  map_id: string;
  map_version: number;
  /** Juego dentro de la serie, desde 1. */
  game_index: number;
  home_team?: string | null;
  seed: string | null;
  result: unknown;
  /** E9/008: 'delayed' (anti-coaching E8.M) o 'visible' (la final, en claro). */
  spectator_mode?: string;
  claimed_by?: string | null;
  /** Nº de reclamaciones (lo incrementa `claimBattle`): identifica el INTENTO en los ficheros del replay. */
  run_attempts?: number;
  created_at: Date;
  /** Copia inmutable de las reglas con las que se creó; null = reglas clásicas (`ruleset_id`). */
  rules?: unknown;
}

export interface ParticipantRow {
  battle_id: string;
  bot_id: string;
  version: number;
  team: string;
  outcome: string | null;
}

/**
 * Quién condujo los vehículos. Queda escrito en `battles.result.agents`:
 *  - `container`: el CÓDIGO de cada bot, en su contenedor del sandbox (producción).
 *  - `in_process_stub`: stubs deterministas del motor (SÓLO tests; no seleccionable
 *    en producción, ver testing/stub-agents.ts).
 *  - `scripted`: ejecutores guionizados de los tests de cola (sin motor).
 */
export type AgentsKind = "container" | "in_process_stub" | "scripted";

/** Resultado que el ejecutor devuelve al runner (subconjunto de BattleResult de E2). */
export interface BattleExecution {
  /** Equipo ganador, "draw", o null si la batalla se detuvo sin resultado deportivo. */
  winner: string | "draw" | null;
  /**
   * ADR-022 · `technical_limit` si la salvaguarda técnica del motor la detuvo. V1 REPLAYS PR-5 (D-3) ·
   * `recording_limit` si la batalla superó su tope de bytes de grabación (replay TRUNCADO, `winner: null`).
   * En ambos casos: sin resultado deportivo.
   */
  endReason?: "technical_limit" | "recording_limit";
  ticks: number;
  score: Record<string, number>;
  finalStateHash: string;
  disqualified: string[]; // botIds descalificados por el motor
  versions: Record<string, string>;
  /**
   * V1 REPLAYS PR-3 · replay S9R/1 YA CERRADO por el grabador (parciales `.part` con su prueba de
   * cierre). `finishBattle` lo publica sólo si el cierre de la fila casa; en cualquier otro final
   * el runner descarta los parciales. Un fallo de grabación nunca llega aquí: el ejecutor lo
   * convierte antes en `InfrastructureFailure`.
   */
  recording?: ClosedRecording;
  /**
   * CPU REAL consumida por el contenedor de cada bot (ms, cgroup), por botId.
   * `null` = no medida. Se persiste en `participants.cpu_ms` en la MISMA
   * transacción que el resultado; de ahí la lee runStatsJob.
   */
  cpuMsByBot?: Record<string, number | null>;
  /**
   * UX-06 · diagnóstico por botId (arranque, transporte, contenedor). Se persiste
   * en `participants.diagnostics` en la MISMA transacción que el resultado. Lo
   * lee la API y lo entrega sólo al dueño del bot (TD-047).
   */
  diagnosticsByBot?: Record<string, BotRunDiagnostics>;
  /** v1x:F · lo que cada bot pidió guardar, sin validar. `finishBattle` decide si cuenta y lo valida. */
  memoryByBot?: Record<string, CollectedMemory>;
  /** Quién condujo los vehículos (ver AgentsKind). Ausente ⇒ `scripted`. */
  agents?: AgentsKind;
  // H3 (issue #7): aquí existió `statsPerBot`. Se ELIMINÓ: battle_stats tiene UNA
  // sola forma, la canónica del runStatsJob de E8. No reintroducir un segundo
  // escritor: battle-stats-canonical.test.ts lo vigila.
}

export interface BattleContext {
  battle: BattleRow;
  participants: ParticipantRow[];
  /** Descalificados administrativamente ANTES de lanzar (suspensiones E6). */
  adminDisqualified: string[];
  /**
   * Se aborta si este worker PIERDE la reserva de la batalla (lease no renovable:
   * otro titular la recuperó). El ejecutor debe parar y limpiar contenedores; su
   * resultado, si llega, se descarta.
   */
  signal?: AbortSignal;
  /** v1x:F · copia de la memoria de cada bot, por botId. Ausente = batalla sin memoria. */
  memory?: Readonly<Record<string, MemoryOffer>>;
}

export type BattleExecutor = (ctx: BattleContext) => Promise<BattleExecution>;

export interface BattleRunnerDeps {
  executor: BattleExecutor;
  /** Registro de suspensiones REAL de E6; opcional en tests de cola pura. */
  suspensions?: SuspensionCheck;
  /**
   * R2.5 (ERR-SEC-15): verificación de firma del artefacto ANTES de lanzar.
   * Un artefacto ausente, sin firma o manipulado descalifica al bot: se
   * RECHAZA su lanzamiento (fail closed), la batalla no lo ejecuta.
   */
  artifactGuard?: ArtifactLaunchCheck;
  /** Directorio de replays (política 23.1: archivos, no BD). */
  replaysDir?: string;
  /** Sólo tests: sistema de ficheros inyectable de la publicación del replay (fallos de disco). */
  replayFs?: S9rFs;
  /** Duración del lease de la reserva (ms). Se renueva cada leaseMs/3. Def. 45 s. */
  leaseMs?: number;
  /** OLA2-MF · registro de recursos de batalla (def. el del proceso). */
  resources?: BattleResourceRegistry;
  /** OLA2-MF · se llama al CERRAR operacionalmente cada batalla (tras el teardown). */
  onBattleClosed?: (closed: BattleClosed) => void;
  /** OLA2-MF · periodo del muestreo de memoria durante la batalla (ms). Def. 1000. */
  memorySampleMs?: number;
}

/** OLA2-MF · cierre operacional de una batalla: motivo, teardown y memoria. */
export interface BattleClosed {
  battleId: string;
  reason: BattleEndReason;
  cleanup: CleanupReport;
  memory: BattleMemoryReport;
}

/** Lease por defecto: por DEBAJO del lockTimeout de la cola (60 s) para que, cuando
 *  un trabajo huérfano se re-reclame, la reserva de la batalla ya haya caducado. */
export const DEFAULT_LEASE_MS = 45_000;

/** Estados de bot_versions con los que una versión puede jugar (BOT_PUBLISHED). */
const PLAYABLE_STATES = new Set(["published", "frozen"]);

/**
 * 4v4 (fase 5) · Participaciones de una batalla en ORDEN ESTABLE: (team, bot_id).
 *
 * El orden importa: engine-executor numera los vehículos `veh_<i+1>` en este orden,
 * y el motor coloca cada vehículo según su id (spawn base, luego auxiliares). Sin
 * ORDER BY, PostgreSQL devuelve las filas en el orden físico del heap, que suele
 * ser el de inserción pero NO está garantizado (un UPDATE de `outcome`/diagnostics
 * o un VACUUM lo cambian): un reintento de la misma batalla podía numerar distinto
 * y, por tanto, colocar y simular distinto. `participants` no tiene columna de
 * ordinal (PK = battle_id, bot_id), así que la clave estable es (team, bot_id).
 * Consecuencia: los ids se agrupan por bando (con red/blue: blue = veh_1..4).
 */
export async function loadBattleParticipants(db: Knex, battleId: string): Promise<ParticipantRow[]> {
  return (
    (await db("participants")
      .where({ battle_id: battleId })
      // COLLATE "C": orden por bytes, idéntico en cualquier instancia de PostgreSQL
      // (la intercalación por defecto depende del locale del servidor).
      .orderByRaw('team COLLATE "C" ASC, bot_id ASC')) as ParticipantRow[]
  );
}

async function loadBattle(db: Knex, battleId: string): Promise<{ battle: BattleRow; participants: ParticipantRow[] }> {
  const battle = (await db("battles").where({ id: battleId }).first()) as BattleRow | undefined;
  if (!battle) throw new Error(`run_battle: batalla ${battleId} inexistente`);
  const participants = await loadBattleParticipants(db, battleId);
  return { battle, participants };
}

function outcomeFor(p: ParticipantRow, winner: string | "draw" | null, disqualified: Set<string>): string | null {
  if (disqualified.has(p.bot_id)) return "disqualified";
  // ADR-022 · detenida por límite técnico: SIN resultado deportivo (ni win, ni loss, ni draw).
  if (winner === null) return null;
  if (winner === "draw") return "draw";
  return p.team === winner ? "win" : "loss";
}

/**
 * RESERVA ATÓMICA de una batalla para ejecutarla. Un solo UPDATE condicionado:
 * `scheduled → running`, o `running` con el lease caducado (titular muerto) →
 * `running` con nuevo titular. Devuelve la fila reservada o `null` si otro la
 * tiene (o ya no es ejecutable). Exportada para poder probar la carrera directa.
 */
export async function claimBattle(
  db: Knex,
  battleId: string,
  owner: string,
  leaseMs: number = DEFAULT_LEASE_MS,
): Promise<BattleRow | null> {
  const pending = await db("battles").where({ id: battleId }).whereNull("map_id").first("id");
  if (!pending) return reserveBattle(db, battleId, owner, leaseMs, null);
  // Mapa secreto: se pone en la misma transacción que la reserva. Si no se reserva, se deshace y sigue oculto.
  const trx = await db.transaction();
  try {
    const map = await revealSecretMap(trx, battleId);
    // Sin mapa decidido no es «como en la V1»: falta algo, y la batalla no empieza.
    if (!map) throw new InfrastructureFailure("map_unavailable", `la batalla ${battleId} no tiene mapa decidido`);
    const claimed = await reserveBattle(trx, battleId, owner, leaseMs, map);
    await (claimed ? trx.commit() : trx.rollback());
    return claimed;
  } catch (e) {
    await trx.rollback();
    throw e;
  }
}

async function reserveBattle(
  db: Knex,
  battleId: string,
  owner: string,
  leaseMs: number,
  secretMap: { mapId: string; mapVersion: number } | null,
): Promise<BattleRow | null> {
  const res = await db.raw(
    `
    UPDATE battles SET
      map_id = COALESCE(map_id, :mapId),
      map_version = COALESCE(map_version, :mapVersion),
      status = 'running',
      started_at = now(),
      finished_at = NULL,
      claimed_by = :owner,
      lease_expires_at = now() + (:leaseMs * interval '1 millisecond'),
      run_attempts = run_attempts + 1
    WHERE id = :battleId
      AND (
        status = 'scheduled'
        OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < now()))
      )
      -- #288 · una batalla de un torneo cancelado no se ejecuta (en el MISMO UPDATE: sin ventana).
      AND NOT EXISTS (
        SELECT 1 FROM tournaments tc WHERE tc.id = battles.tournament_id AND tc.state = 'cancelled'
      )
      -- v1x:D+E · antes de su hora no empieza: si empezara, el mapa secreto se vería con la alineación aún abierta.
      AND (
        NOT EXISTS (SELECT 1 FROM tournament_roster_policies p WHERE p.tournament_id = battles.tournament_id)
        OR EXISTS (
          SELECT 1 FROM match_lineup_windows w WHERE w.match_id = battles.match_id AND w.starts_at <= clock_timestamp()
        )
      )
      -- v1x:E+F · con memoria, los juegos de una serie van en orden (mismo UPDATE: sin ventana).
      AND NOT ${WAITS_FOR_SERIES_SQL}
      -- V1 ADM-6 · en modo mantenimiento (restauración en curso) no empieza ninguna batalla (mismo UPDATE: sin ventana).
      -- V1 ADM-7 · un mantenimiento manual CADUCADO ya no cuenta.
      AND NOT EXISTS (SELECT 1 FROM maintenance_state m WHERE m.active AND (m.expires_at IS NULL OR m.expires_at > now()))
    RETURNING *
    `,
    { owner, leaseMs, battleId, mapId: secretMap?.mapId ?? null, mapVersion: secretMap?.mapVersion ?? null },
  );
  return (res.rows?.[0] as BattleRow | undefined) ?? null;
}

/** Renueva el lease de la batalla (y el lock del trabajo). Devuelve false si la reserva ya no es nuestra. */
export async function renewBattleLease(
  db: Knex,
  battleId: string,
  owner: string,
  leaseMs: number = DEFAULT_LEASE_MS,
  job?: { id?: string; workerId?: string; attempts?: number },
): Promise<boolean> {
  const n = await db("battles")
    .where({ id: battleId, status: "running", claimed_by: owner })
    .update({ lease_expires_at: db.raw("now() + (? * interval '1 millisecond')", [leaseMs]) });
  if (job?.id && job.workerId) {
    // Mantiene vivo el lock del trabajo: sin esto, una batalla real (minutos) se
    // vería "huérfana" a los lockTimeoutMs y otro worker re-reclamaría el trabajo.
    await db("jobs")
      // V1 ADM-4 (H-REV354-3) · testigo COMPLETO de la entrega: con el mismo workerId (otro hueco del mismo
      // proceso) una entrega antigua no puede refrescar el lock de la nueva.
      .where({ id: job.id, locked_by: job.workerId, status: "running" })
      .modify((q) => {
        if (typeof job.attempts === "number") q.where({ attempts: job.attempts });
      })
      .update({ locked_at: db.fn.now(), updated_at: db.fn.now() });
  }
  return n === 1;
}

/** Libera la reserva SOLO si sigue siendo nuestra (vuelve a `scheduled` para reintento). */
async function releaseBattleClaim(db: Knex, battleId: string, owner: string): Promise<void> {
  await db("battles")
    .where({ id: battleId, status: "running", claimed_by: owner })
    .update({ status: "scheduled", started_at: null, claimed_by: null, lease_expires_at: null });
}

/** Error interno: la reserva dejó de ser nuestra antes de finalizar. Nada se escribe. */
export class LostBattleClaim extends Error {
  constructor(battleId: string, owner: string) {
    super(`[battle_busy] la reserva de la batalla ${battleId} ya no es de ${owner}: no se finaliza (otro titular)`);
    this.name = "LostBattleClaim";
  }
}

/**
 * Descalificaciones administrativas ANTES de lanzar: versión no jugable (estado
 * fuera de published|frozen, p. ej. `suspended` o `retired` tras agendar, o
 * publicada pero no elegible con el validador actual: ELIG),
 * suspensiones del registro de E6 y firma del artefacto.
 */
async function adminDisqualifications(
  db: Knex,
  battleId: string,
  participants: ParticipantRow[],
  deps: BattleRunnerDeps,
  tournamentId: string | null = null,
): Promise<string[]> {
  const adminDq: string[] = [];
  for (const p of participants) {
    const v = await db("bot_versions").where({ bot_id: p.bot_id, version: p.version }).first();
    if (!v || !PLAYABLE_STATES.has(String(v.state))) adminDq.push(p.bot_id);
  }
  // ELIG · H7/H8 (ejecución): una versión publicada cuyo loadout histórico ya no cumple
  // la validación actual no juega batallas nuevas, aunque se agendaran antes del fix.
  const elig = await evaluateVersionsEligibility(
    db,
    participants.filter((p) => !adminDq.includes(p.bot_id)).map((p) => ({ botId: p.bot_id, version: p.version })),
  );
  for (const p of participants) {
    if (!adminDq.includes(p.bot_id) && !eligibilityOf(elig, { botId: p.bot_id, version: p.version }).eligible) {
      adminDq.push(p.bot_id);
    }
  }
  // V1 · B4 (D-OP-18 c) · ÚLTIMA GARANTÍA del presupuesto del torneo: con la versión y la
  // revisión de loadout FIJADAS en la inscripción y el MISMO cálculo que la inscripción y el cierre
  // (`evaluateTournamentLimits`), un participante que supera `budgetCredits` (total o tope por
  // pieza) no juega: descalificación administrativa explícita (walkover), igual que ELIG. Sólo LEE;
  // no toca resultados históricos ni la versión. Sin presupuesto ni categorías propias no restringe.
  if (tournamentId) {
    const t = await db("tournaments").where({ id: tournamentId }).first("budget_credits", "rules");
    const limits = tournamentLimitsOf(t);
    const { botMassKg, teamCredits, teamMassKg } = limits.composition;
    const limited = [limits.budgetCredits, botMassKg, teamCredits, teamMassKg].some((x) => x !== null);
    if (limited || limits.forbiddenCategories.length > 0) {
      const live = participants.filter((p) => !adminDq.includes(p.bot_id));
      const entries = (await db("entries")
        .where({ tournament_id: tournamentId })
        .whereIn(
          "bot_id",
          live.map((p) => p.bot_id),
        )
        .select("bot_id", "version", "loadout_revision")) as {
        bot_id: string;
        version: number;
        loadout_revision: number;
      }[];
      const revOf = new Map(entries.map((e) => [`${e.bot_id}@${e.version}`, e.loadout_revision]));
      const refOf = (p: ParticipantRow) => ({
        botId: p.bot_id,
        version: p.version,
        loadoutRevision: revOf.get(`${p.bot_id}@${p.version}`),
      });
      const verdicts = await evaluateTournamentLimits(db, live.map(refOf), limits);
      for (const p of live) {
        if (verdicts.get(eligibilityKey(p.bot_id, p.version))?.over) adminDq.push(p.bot_id);
      }
      // v2x:H · y los de equipo: no se elige a quién quitar, no juega el equipo.
      const figures = await teamFigures(db, live.map(refOf), limits);
      for (const team of new Set(live.map((p) => p.team))) {
        const playing = live.filter((p) => p.team === team && !adminDq.includes(p.bot_id));
        if (figures && !teamReport(figures, team, playing.map(refOf), limits.composition).ok)
          adminDq.push(...playing.map((p) => p.bot_id));
      }
    }
  }
  if (deps.suspensions) {
    for (const d of administrativeDisqualifications(
      participants.map((p) => ({ entryId: `${battleId}:${p.bot_id}`, botId: p.bot_id, version: p.version })),
      deps.suspensions,
    )) {
      if (!adminDq.includes(d.botId)) adminDq.push(d.botId);
    }
  }
  // R2.5 (ERR-SEC-15) · verificación de firma ANTES de cada lanzamiento.
  if (deps.artifactGuard) {
    for (const p of participants) {
      if (adminDq.includes(p.bot_id)) continue;
      const check = await deps.artifactGuard.check(p.bot_id, p.version);
      if (!check.ok) adminDq.push(p.bot_id);
    }
  }
  return adminDq;
}

/** v1x:D · Antes de su hora el trabajo espera sin gastar intento; sin plazo, es un fallo técnico. */
function assertDue(battleId: string, due: Awaited<ReturnType<typeof lineupStart>>): void {
  if (due === "no_window")
    throw new InfrastructureFailure("engine_start_failure", `a la batalla ${battleId} le falta su plazo`);
  if (due !== "ready") throw new BattleNotDue(battleId, due.waitMs);
}

/** Cada cuánto vuelve a mirar un juego si ya acabó el anterior de su serie. */
const SERIES_WAIT_MS = 5_000;
const RETRY_RESERVE_MS = 500;

export function makeRunBattleHandler(deps: BattleRunnerDeps): JobHandler {
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  return async (job: JobRow, ctx: HandlerContext) => {
    const db = ctx.db;
    const battleId = String(job.payload?.battleId ?? "");
    const owner = `${ctx.workerId}:${job.id ?? randomUUID()}:${job.attempts ?? 0}`;

    const claimed = await claimBattle(db, battleId, owner, leaseMs);
    if (!claimed) {
      const { battle } = await loadBattle(db, battleId);
      // Idempotencia: re-entrega tras worker muerto NO re-ejecuta una batalla
      // terminada; solo rellena las stats ricas de E8 si faltan (H2, issue #6).
      if (battle.status === "finished") {
        await ensureRichStats(db, battleId, deps);
        return;
      }
      if (battle.status === "failed") return; // cerrada para revisión: nada que hacer
      // #288 · torneo cancelado: la batalla no se ejecuta ni se toca; el trabajo termina.
      if (await isTournamentCancelled(db, battle.tournament_id)) return;
      if (battle.status === "scheduled") {
        assertDue(battleId, await lineupStart(db, battle));
        const waits = await db("battles").where({ id: battleId }).whereRaw(WAITS_FOR_SERIES_SQL).first("id");
        if (waits) throw new BattleNotDue(battleId, SERIES_WAIT_MS, "espera a un juego anterior de su serie");
        if (await maintenanceActive(db))
          throw new InfrastructureFailure(
            "battle_busy",
            `la batalla ${battleId} no se puede reservar: hay un mantenimiento`,
          );
        // Lo que impedía reservarla acaba de terminar (llegó su hora, acabó el juego anterior): se vuelve a probar.
        throw new BattleNotDue(battleId, RETRY_RESERVE_MS, "ya se puede reservar");
      }
      // `running` con lease vivo de OTRO titular: este trabajo es un duplicado.
      throw new InfrastructureFailure(
        "battle_busy",
        `la batalla ${battleId} la está ejecutando ${battle.claimed_by ?? "otro titular"}`,
      );
    }
    const battle = claimed;
    // OLA2-MF · desde la reserva, TODO final pasa por el teardown único (finally).
    const res = deps.resources ?? defaultBattleResources;
    const meter = new BattleMemoryMeter(battleId, undefined, deps.memorySampleMs ?? 1000);
    if (meter.handle) res.registerTimer(battleId, "memory_sampler", meter.handle, "runner");
    let endOk = false;
    let endErr: unknown;

    // Lease vivo mientras dura la batalla; si se pierde, se aborta la ejecución.
    const aborter = new AbortController();
    const forgetAborter = res.registerAborter(battleId, aborter);
    const renewEvery = Math.max(250, Math.floor(leaseMs / 3));
    let renewing = false;
    const timer = setInterval(() => {
      if (renewing) return;
      renewing = true;
      renewBattleLease(db, battleId, owner, leaseMs, { id: job.id, workerId: ctx.workerId, attempts: job.attempts })
        .then((ok) => {
          if (!ok) aborter.abort(new LostBattleClaim(battleId, owner));
        })
        .catch(() => undefined) // BD momentáneamente caída: se reintenta en el siguiente tick
        .finally(() => {
          renewing = false;
        });
    }, renewEvery);
    timer.unref?.();
    res.registerTimer(battleId, "lease_renewer", timer, "runner");

    try {
      // v1x:D · con política de plantilla, aquí se fija quién juega (una sola vez por batalla). Sin ella no hace nada.
      const due = await settleBattleLineups(db, battle, (trx, bot) =>
        adminDisqualifications(trx, battleId, [{ ...bot, battle_id: battleId, team: "", outcome: null }], deps),
      );
      assertDue(battleId, due);
      const participants = await loadBattleParticipants(db, battleId);
      // Una batalla de torneo sin NADIE no es un empate: falta quién juega (p. ej. tras volver atrás la 042). Es un fallo
      // técnico. Si hay inscritos y ninguno puede jugar, decide V1, como siempre (ADR-037).
      if (battle.tournament_id && participants.length === 0)
        throw new InfrastructureFailure("engine_start_failure", `la batalla ${battleId} no tiene participantes`);
      const adminDq = await adminDisqualifications(
        db,
        battleId,
        participants,
        deps,
        (battle.tournament_id as string | null) ?? null,
      );
      const activeTeams = new Set(participants.filter((p) => !adminDq.includes(p.bot_id)).map((p) => p.team));

      // Walkover: si tras las DQ administrativas queda un solo bando, no hay batalla que lanzar.
      if (activeTeams.size < 2) {
        const winner = activeTeams.size === 1 ? [...activeTeams][0] : "draw";
        await finishBattle(
          db,
          battle,
          participants,
          {
            winner,
            ticks: 0,
            score: {},
            finalStateHash: "walkover",
            disqualified: adminDq,
            versions: {},
          },
          adminDq,
          "none",
          owner,
          "walkover",
        );
        endOk = true;
        return;
      }

      let execution: BattleExecution;
      try {
        // v1x:F · si la memoria no se puede leer, es un fallo técnico: la batalla no se juega con otra memoria.
        const memory = await pinBattleMemory(db, battle, participants);
        execution = await deps.executor({
          battle,
          participants,
          adminDisqualified: adminDq,
          signal: aborter.signal,
          ...(memory ? { memory } : {}),
        });
      } catch (err) {
        endErr = err; // OLA2-MF · el error ORIGINAL decide el motivo del teardown
        if (aborter.signal.aborted) {
          if (aborter.signal.reason instanceof BattleAbort) {
            // OLA2-MF · aborto pedido (manual o parada del worker): la reserva SIGUE
            // siendo nuestra; se devuelve a `scheduled` y la cola decide.
            await releaseBattleClaim(db, battleId, owner);
            throw new InfrastructureFailure("battle_aborted", aborter.signal.reason.message);
          }
          // Perdimos la reserva: otro titular la tiene. No se toca nada.
          throw new InfrastructureFailure("battle_busy", String(aborter.signal.reason ?? err));
        }
        if (err instanceof SportingFailure) {
          // Derrota deportiva (19.2): el bot culpable pierde; la batalla TERMINA.
          const culpritTeam = participants.find((p) => p.bot_id === err.botId)?.team;
          const rivals = [...new Set(participants.filter((p) => p.team !== culpritTeam).map((p) => p.team))];
          await finishBattle(
            db,
            battle,
            participants,
            {
              winner: rivals.length === 1 ? rivals[0] : "draw",
              ticks: 0,
              score: {},
              finalStateHash: "sporting_failure",
              disqualified: [...adminDq, err.botId],
              versions: {},
              ...(err.agents ? { agents: err.agents } : {}),
              // UX-06 · el culpable no arrancó: queda escrito por qué (código, sin detalle interno).
              diagnosticsByBot: {
                [err.botId]: {
                  schema: "bot-diagnostics/v1",
                  startup: {
                    ok: false,
                    reason: err.startupReason ?? (err.code === "bot_timeout" ? "bot_execution_timeout" : "bot_crash"),
                  },
                },
              },
            },
            adminDq,
            err.code,
            owner,
            "sporting_failure",
          );
          throw err; // el worker lo convierte en done + error_class 'sporting'
        }
        // Fallo técnico: la batalla vuelve a scheduled (si sigue siendo nuestra) y la cola decide el reintento.
        await releaseBattleClaim(db, battleId, owner);
        throw toInfrastructureFailure(err, "engine_start_failure");
      }

      try {
        if (aborter.signal.aborted) {
          throw new InfrastructureFailure("battle_busy", String(aborter.signal.reason));
        }
        // ADR-022 · la salvaguarda técnica del motor no es un resultado deportivo.
        const endReason: EndReason =
          execution.endReason === "technical_limit" || execution.endReason === "recording_limit"
            ? execution.endReason
            : "completed";
        await finishBattle(db, battle, participants, execution, adminDq, "none", owner, endReason, deps);
        endOk = true;
      } finally {
        // V1 REPLAYS PR-3 · los `.part` del intento nunca sobreviven: publicados, `publishPair` ya
        // quitó sus nombres (esto no encuentra nada); en cualquier otro final, se borran.
        const rec = execution.recording;
        if (rec) {
          await discardRecordingFiles(
            { recipePartial: rec.recipe.partial, viewPartial: rec.view.partial },
            deps.replayFs,
          );
        }
      }
    } catch (err) {
      if (endErr === undefined) endErr = err;
      if (err instanceof LostBattleClaim) throw new InfrastructureFailure("battle_busy", err.message);
      // Cualquier otro fallo NO deportivo tras reservar (p. ej. no se pudo escribir
      // el replay dentro de la transacción de cierre, que hizo rollback): se libera
      // la reserva si sigue siendo nuestra, para que el reintento o la revisión
      // manual (markBattleForReview) la vean; nunca queda `running` huérfana.
      if (!(err instanceof SportingFailure)) await releaseBattleClaim(db, battleId, owner).catch(() => undefined);
      throw err;
    } finally {
      clearInterval(timer);
      forgetAborter();
      // OLA2-MF · TEARDOWN ÚNICO, en TODOS los finales. Nunca lanza.
      meter.markFinished();
      const reason = classifyEnd({
        ok: endOk,
        error: endErr,
        abortReason: aborter.signal.aborted ? aborter.signal.reason : undefined,
      });
      const cleanup = await res.cleanupBattleResources(battleId, reason);
      const memory = meter.markCleaned();
      try {
        deps.onBattleClosed?.({ battleId, reason, cleanup, memory });
      } catch {
        /* la observabilidad nunca tumba la batalla */
      }
    }
    // H2 (issue #6) · Stats RICAS de E8 (T8.4) al archivar el replay: el mismo
    // runStatsJob que usan el replay-service y los agregados de E9. Va DESPUÉS
    // de persistir el resultado: un fallo aquí no pierde la batalla (el job se
    // reintenta y el camino idempotente de arriba rellena lo que falte).
    await ensureRichStats(db, battleId, deps);
  };
}

/**
 * H2+H3 (issues #6/#7) · Garantiza las stats ricas de E8 para una batalla con
 * replay archivado: ejecuta el runStatsJob REAL de E8 (re-simulación, T8.4),
 * que deja `battle_stats` SIEMPRE en la forma canónica que leen los agregados
 * de E9. runStatsJob es idempotente por battle_id (delete+insert): reprocesar
 * sobrescribe, jamás duplica. Sin replay archivado (walkover, derrota
 * deportiva) no hay stats que calcular.
 */
async function ensureRichStats(db: Knex, battleId: string, deps: BattleRunnerDeps): Promise<void> {
  if (!deps.replaysDir) return;
  const row = await db("battles").where({ id: battleId }).first();
  // V1 REPLAYS PR-4 · sólo recetas S9R/1 (`.s9r`, leídas por fragmentos); una referencia de otro
  // formato es «sin replay» (corte D-OP-30): no hay estadísticas que calcular.
  if (!row?.replay_ref || !isS9rReplayRef(row.replay_ref)) return;
  // PR-5 · un replay TRUNCADO (`recording_limit`) no se puede re-simular: sin estadísticas que calcular.
  if ((row.result as { endReason?: unknown } | null)?.endReason === "recording_limit") return;
  try {
    await runStatsJob(db, deps.replaysDir, battleId);
  } catch (err) {
    // El resultado ya es firme; las stats se reintentan como infraestructura.
    throw new InfrastructureFailure(
      "storage_unavailable",
      `stats de ${battleId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Motivo de cierre que queda en `battles.result.endReason`. */
export type EndReason = "completed" | "walkover" | "sporting_failure" | "technical_limit" | "recording_limit";

/**
 * BATTLE_RESULT · forma de `battles.result` (jsonb), versión 1. Documentada en
 * docs/technical/battles.md. Los campos `winner/ticks/score/disqualified` son los
 * históricos (los siguen leyendo la API pública, results.ts y la web); los demás
 * son aditivos.
 */
export interface BattleResultV1 {
  schema: "battle-result/v1";
  /**
   * Equipo ganador o "draw". El ganador POR BOT es `participants.outcome`. null SÓLO con
   * `endReason: "technical_limit"` (ADR-022): detenida sin resultado deportivo.
   */
  winner: string | "draw" | null;
  ticks: number;
  score: Record<string, number>;
  /** botIds descalificados (motor + administrativos + culpable deportivo). */
  disqualified: string[];
  endReason: EndReason;
  /** Quién condujo los vehículos: `container` en producción. */
  agents: AgentsKind;
}

function buildResult(execution: BattleExecution, disqualified: Set<string>, endReason: EndReason): BattleResultV1 {
  return {
    schema: "battle-result/v1",
    winner: execution.winner,
    ticks: execution.ticks,
    score: execution.score,
    disqualified: [...disqualified],
    endReason,
    agents: execution.agents ?? "scripted",
  };
}

async function finishBattle(
  db: Knex,
  battle: BattleRow,
  participants: ParticipantRow[],
  execution: BattleExecution,
  adminDq: string[],
  failureKind: string,
  owner: string,
  endReason: EndReason,
  deps: Pick<BattleRunnerDeps, "replaysDir" | "replayFs"> = {},
): Promise<void> {
  const disqualified = new Set([...adminDq, ...execution.disqualified]);

  await db.transaction(async (trx) => {
    // FINALIZACIÓN EXACTAMENTE UNA VEZ: sólo el titular vigente de la reserva,
    // y sólo desde `running`. El UPDATE bloquea la fila hasta el COMMIT, así que
    // un segundo finalizador concurrente espera y luego no casa el WHERE.
    const closed = await trx("battles")
      .where({ id: battle.id, status: "running", claimed_by: owner })
      .update({
        status: "finished",
        finished_at: trx.fn.now(),
        failure_kind: failureKind,
        result: JSON.stringify(buildResult(execution, disqualified, endReason)),
        final_state_hash: execution.finalStateHash,
        engine_versions: JSON.stringify(execution.versions),
        lease_expires_at: null,
      });
    if (closed !== 1) throw new LostBattleClaim(battle.id, owner);

    for (const p of participants) {
      const cpu = execution.cpuMsByBot ? execution.cpuMsByBot[p.bot_id] : undefined;
      // `bot_id` es un dato de BD usado como clave: Object.hasOwn, no `in` ni `[]` a pelo.
      const diag =
        execution.diagnosticsByBot && Object.hasOwn(execution.diagnosticsByBot, p.bot_id)
          ? execution.diagnosticsByBot[p.bot_id]
          : undefined;
      await trx("participants")
        .where({ battle_id: battle.id, bot_id: p.bot_id })
        .update({
          outcome: outcomeFor(p, execution.winner, disqualified),
          // CPU medida por el runner de contenedores; null/ausente no escribe nada
          // (la columna queda NULL = no medida, nunca una estimación).
          ...(typeof cpu === "number" && Number.isFinite(cpu) && cpu >= 0 ? { cpu_ms: cpu } : {}),
          ...(diag ? { diagnostics: JSON.stringify(diag) } : {}),
        });
    }
    // H3 (issue #7): battle_stats NO se escribe aquí. La única forma canónica
    // la escribe el runStatsJob de E8 (ensureRichStats, tras esta transacción).

    // 19.1: el resultado se procesa (avance de rondas, ratings) en su propio
    // trabajo, encolado en la MISMA transacción que el cierre.
    await enqueueJob(trx, "process_result", { battleId: battle.id }, { dedupeKey: `process_result:${battle.id}` });

    // v1x:F · sólo enseña una batalla que terminó con normalidad. Un fallo aquí no toca el resultado.
    await commitBattleMemory(trx, {
      battleId: battle.id,
      battleCreatedAt: battle.created_at,
      gameIndex: battle.game_index,
      counts: endReason === "completed",
      disqualified,
      outputs: execution.memoryByBot ?? {},
      environment: {
        engineVersion: execution.versions.engine ?? "desconocida",
        rulesHash: sha256Hex(canonicalHashInput(rulesOf({ rules: battle.rules })?.engineRuleset ?? battle.ruleset_id)),
        mapChecksum: execution.versions.mapChecksum || null,
        seed: battle.seed,
      },
    });

    // V1 REPLAYS PR-3 · Replay S9R/1: SÓLO quien acaba de cerrar la batalla (el UPDATE de arriba
    // casó) lo publica, y como ÚLTIMO paso de la transacción (sólo el COMMIT puede ir detrás).
    // `publishRecording` inserta `replay_artifacts`, fija replay_ref/replay_hash y enlaza vista y
    // receta con las pruebas de cierre del escritor (nunca sin prueba). Un fallo hace ROLLBACK:
    // nada queda publicado ni cerrado y es un FALLO TÉCNICO (`storage_unavailable`), nunca un
    // resultado deportivo.
    if (execution.recording && deps.replaysDir) {
      try {
        await publishRecording(trx, battle, execution.recording, {
          ...(deps.replayFs ? { fs: deps.replayFs } : {}),
          // PR-5 · un replay TRUNCADO sólo se publica bajo `recording_limit` (nunca bajo un resultado normal).
          allowTruncated: endReason === "recording_limit",
        });
      } catch (err) {
        throw new InfrastructureFailure(
          "storage_unavailable",
          `replay_publish_failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  });
}

/**
 * Al agotar reintentos de infraestructura: batalla marcada para revisión manual.
 * NUNCA toca una batalla terminada ni una que otro titular esté ejecutando con
 * el lease vivo (un trabajo duplicado agotado no puede tumbar la batalla buena).
 */
export async function markBattleForReview(db: Knex, job: JobRow): Promise<void> {
  if (job.kind !== "run_battle") return;
  const battleId = String(job.payload.battleId ?? "");
  // V1-P0 · mismo guard de antes (sólo `scheduled` o `running` con lease vencido), ahora con
  // rastro en `audit_log` y el motivo explícito del trabajo.
  if (!battleId) return;
  await db.transaction(async (trx) => {
    // V1 ADM-4 (H-REV354-2) · respeta la entrega: si entre el aparcado y este cierre un admin REENCOLÓ el trabajo
    // (o lo descartó, o otra entrega lo tomó), no se cierra la batalla. Cerrojo `jobs → battles`, el orden único.
    if (job.id) {
      const cur = (await trx("jobs").where({ id: job.id }).forUpdate().first("status", "attempts")) as
        { status: string; attempts: number } | undefined;
      if (cur && (cur.status !== "needs_review" || cur.attempts !== job.attempts)) return;
    }
    await failBattleInfrastructure(trx, battleId, job.last_error ?? "reintentos de infraestructura agotados");
  });
}
