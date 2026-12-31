/**
 * E9 · T9.1 — entrypoint de servicio del tournament-worker.
 *
 * Cablea las piezas que ya existen: la cola (queue.ts), el bucle (worker.ts) y
 * los handlers de cada JobKind. No añade lógica de negocio; si algo falla aquí,
 * el fallo está en la pieza cableada, no en este archivo.
 *
 * El healthcheck del Compose lee /tmp/heartbeat (mtime < 120 s): el bucle vive
 * dentro del proceso y no expone HTTP, así que la señal de vida es un fichero.
 * TD-083 · sólo late si la BD contesta y el bucle reclama trabajo (worker-liveness.ts).
 */
import { writeFileSync } from "node:fs";
import { versionPayload } from "../../../packages/build-info/index.js";
import { requireWritableDataDir } from "../../replay-service/src/data-dir.js";
import { createDb } from "../../api/src/db/connection.js";
import { requireDatabaseAccess } from "../../api/src/db/service-roles.js";
import { SpectateGateway } from "../../api/src/spectate/gateway.js";
import { spectateTicketSecret } from "../../api/src/auth/tokens.js";
import { startWorkerRuntimeSettings } from "./runtime-settings-wiring.js";
import { buildReplayLimits } from "./replay-limits.js";
import { spectatorLimitFromReader } from "./spectator-limit.js";
import { makeRunBattleHandler } from "./battle-runner.js";
import { onBattleJobExhausted, settleOrphanFailed, startTournamentRescue } from "./battle-failure.js";
import { makeEngineExecutor } from "./engine-executor.js";
import { containerAgents } from "./container-agents.js";
import { startupTimeoutsFromEnv } from "../../bot-manager/src/startup-clock.js";
import { artifactLaunchProvider } from "./bot-launch-provider.js";
import { loadArtifactVerifyKey } from "../../bot-manager/src/bot-launch.js";
import { DbArtifactLaunchGuard } from "../../bot-manager/src/launch-verify.js";
import { ProxyContainerRunner } from "../../bot-manager/src/docker-proxy.js";
import { RedisSignal } from "./redis-signal.js";
import { handleGenerateSchedule, handleTournamentDryRun } from "./scheduler.js";
import { handleProcessResult, handleSettleTournament } from "./results.js";
import { handleUpdateStandings, startTeamStandingsBackfill } from "./standings.js";
import { TournamentWorker } from "./worker.js";
import { buildLoadConfig, executorLoadOptions, workerLoadOptions } from "./load-config.js";
import {
  concurrencyCeilingFromEnv,
  executorLimitOptions,
  workerLimitOptions,
  workerLimitsFromReader,
} from "./worker-limits.js";
import { defaultBattleResources } from "./battle-resources.js";
import { reapAtStartup, startReaper } from "./battle-reaper.js";
import { startOrphanSweeper } from "./orphan-recovery.js";
import { startMetricsServer, workerMetricsEnabled } from "./worker-metrics.js";
import { DEFAULT_LOCK_TIMEOUT_MS } from "./queue.js";
import { makeDbHeartbeat } from "./service-heartbeat.js";
import { makeWorkerBeat } from "./worker-liveness.js";
import { LABEL_BATTLE_ID, LABEL_ROLE, ROLE_BATTLE_BOT } from "../../bot-manager/src/container-runner.js";

// ADR-016 · el worker NO expone HTTP (su señal de vida es un fichero), así que
// su identidad de build se publica igual: como fichero, con el MISMO cuerpo del
// contrato de /version. El gate lo lee con `docker exec … cat`.
const VERSION_PATH = process.env.VERSION_PATH ?? "/tmp/version.json";

const HEARTBEAT_PATH = process.env.HEARTBEAT_PATH ?? "/tmp/heartbeat";
const HEARTBEAT_MS = 30_000;

function publicarIdentidadDeBuild(): void {
  writeFileSync(VERSION_PATH, JSON.stringify(versionPayload(process.env, "tournament-worker")));
}

function log(msg: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level: "info", service: "tournament-worker", msg, ...extra }));
}

// TD-043 · este proceso sólo recibe el secreto de los TICKETS de espectador, no el de sesión. Si el fichero falta o está
// vacío no arranca: sin esta línea arrancaría sano y rechazaría todos los tickets en silencio (4401).
spectateTicketSecret();

/**
 * TD-083 · sin plazos, una BD que acepta la conexión y no contesta deja el bucle colgado, sin error que tratar.
 * Holgados: deben vencer con la BD muda, no con una consulta lenta. `acquireMs` es el defecto de knex.
 */
const DB_TIMEOUTS = { connectMs: 10_000, statementMs: 60_000, queryMs: 70_000, acquireMs: 60_000 };
const db = createDb(undefined, DB_TIMEOUTS);
// TD-033 (capa 2) · sin su rol de PostgreSQL o sin sus permisos lo dice y termina; una BD caída no lo dispara.
await requireDatabaseAccess(db, "s9_worker", "tournament-worker");

// V1 ADM-8 · el MISMO latido, también en la BD (`service_heartbeats`, 033): el panel «Estado del sistema» de la web lo
// lee sin privilegios nuevos.
const dbBeat = makeDbHeartbeat({ db, commit: versionPayload(process.env, "tournament-worker").commit, log });

// TD-083 · si el bucle no consigue reclamar, no se late en ningún sitio: ni para el healthcheck ni para el panel.
const fileBeat = makeWorkerBeat({
  probe: () => db.raw("select 1"),
  stalled: () => worker.stalled,
  write: () => writeFileSync(HEARTBEAT_PATH, String(Math.floor(Date.now() / 1000))),
});

function beat(): void {
  if (worker.stalled) return;
  void fileBeat();
  void dbBeat();
}
const replaysDir = process.env.REPLAYS_DIR ?? "/data/replays";

// B7 · Este worker INGESTA replays en disco (battle-runner.finishBattle →
// (V1 REPLAYS PR-3/PR-4: hoy publica S9R/1 con el ReplayRecorder) y guarda la ruta resultante en
// battles.replay_ref. Hasta B7 el servicio ni siquiera tenía montado
// `arena_replays`: escribía en el sistema de ficheros efímero del contenedor
// —cuando podía— y la API, que lee ese replay_ref de otro contenedor, jamás
// encontraba el archivo. El preflight falla RUIDOSAMENTE si el volumen no es
// escribible, en vez de tumbar cada batalla al final con un EACCES.
requireWritableDataDir("tournament-worker", replaysDir);

// V1 REPLAYS PR-5 · cuota, reserva de espacio libre y tope por batalla del grabador: claves `replays.*` de
// `system_settings`, releídas por sondeo (en caliente) y FAIL-CLOSED a los defectos del código. Un fallo de la
// primera lectura no es fatal (valen los defectos). La compuerta previa y el grabador las aplican.
const { config: replayLimits, reader: settingsReader } = await buildReplayLimits(db, replaysDir);

// Espectador en vivo (E8/T8.2): el gateway vive AQUÍ porque las batallas se
// simulan en este proceso; attachBattle() necesita el objeto Battle en memoria.
// El nginx del gateway enruta /ws/ a este puerto.
const spectatePort = Number(process.env.SPECTATE_PORT ?? 8081);
// TD-033 (capa 1) · este proceso está en varias redes: el espectador y las métricas escuchan sólo en la de plataforma
// y el anfitrión de los bots sólo en `arena`. Un nombre que no resuelve NO cae a «todas las interfaces»: falla.
const platformHost = process.env.PLATFORM_BIND_HOST || undefined;
const arenaHost = process.env.ARENA_BIND_HOST || undefined;
// MG · el flag de espectador público sale de los ajustes de runtime persistidos (la
// MISMA fila que cambia la admin), releídos cada S9_RUNTIME_SETTINGS_REFRESH_MS: un
// cambio se aplica aquí sin recrear el contenedor. FAIL-CLOSED: sin lectura válida de
// la BD (arranque con BD caída o sin fila) vale FALSE, nunca el entorno; con la BD
// caída en caliente, el último valor sólo durante 3 × el intervalo (ver el wiring).
const { publicSpectateEnabled } = await startWorkerRuntimeSettings(db);
const spectate = new SpectateGateway({
  port: spectatePort,
  host: platformHost,
  publicSpectateEnabled,
  // W-20 · tope de espectadores de Administración → Ajustes, en caliente.
  maxClientsPerBattle: spectatorLimitFromReader(settingsReader),
});

// run_battle (DEV-B · TD-002): AUTORIDAD ÚNICA de ejecución. El motor corre EN
// ESTE proceso (aloja el ProtocolServer y el espectador) y los vehículos los
// conduce el CÓDIGO REAL de cada bot, en su contenedor, lanzado a través de
// s9-docker-proxy (nunca docker.sock). Ya NO hay stub por defecto: si falta la
// configuración del sandbox, este worker NO reclama `run_battle` (las batallas
// se quedan `scheduled`, visibles como pendientes) en vez de jugarlas con
// HunterBot. Lo dice al arrancar.
let artifactGuard: DbArtifactLaunchGuard | undefined;
let proxyRunner: ProxyContainerRunner | undefined;
// Valor inválido ⇒ lanza aquí y el worker no arranca (no se degrada al defecto).
const loadConfig = buildLoadConfig(process.env);
// V1 ADM-2 · límites del worker EN CALIENTE (`worker.*` de system_settings, el MISMO lector de arriba): concurrencia,
// tope de tiempo por batalla, CPU/memoria de los bots y topes de reintento. Sin fila en BD, la concurrencia es la de
// arranque (entorno); el techo duro opcional TOURNAMENT_WORKER_CONCURRENCY_MAX la acota (inválido ⇒ no arranca).
const workerLimits = workerLimitsFromReader(settingsReader, {
  startupConcurrency: loadConfig.effectiveConcurrency,
  ceiling: concurrencyCeilingFromEnv(process.env),
});
log("worker_load_config", {
  concurrency: workerLimits.concurrency(),
  startupConcurrency: loadConfig.effectiveConcurrency,
  concurrencyFromEnv: loadConfig.concurrency !== undefined,
  cpuSampleMs: loadConfig.cpuSampleMs,
});

async function buildExecutor() {
  const proxyUrl = process.env.DOCKER_PROXY_URL;
  const engineHost = process.env.ARENA_ENGINE_HOST;
  if (!proxyUrl || !engineHost) {
    return { executor: undefined, reason: "faltan DOCKER_PROXY_URL y/o ARENA_ENGINE_HOST" };
  }
  try {
    // REVIEW (R4.1) · clave PÚBLICA (ARTIFACT_VERIFY_KEY_FILE) y digests de runtime
    // se cargan aquí: si faltan, el worker lo anuncia y no reclama run_battle.
    const publicKey = loadArtifactVerifyKey();
    const provider = artifactLaunchProvider(db, engineHost, { publicKey, bindHost: arenaHost });
    // R2.5 · verificación previa por participante: un artefacto manipulado
    // DESCALIFICA a ese bot (walkover del íntegro) en vez de tumbar la batalla
    // como fallo de infraestructura; el proveedor vuelve a verificar al lanzar.
    artifactGuard = new DbArtifactLaunchGuard(db, publicKey);
    const executor = makeEngineExecutor({
      db,
      spectate,
      // V1 REPLAYS PR-3 · el motor graba S9R/1 por fragmentos en este directorio (parciales en .partial/).
      replaysDir,
      replayLimits,
      agents: containerAgents({
        runner: (proxyRunner = new ProxyContainerRunner(proxyUrl)),
        provider,
        network: process.env.ARENA_NETWORK || "arena",
        engineHost,
        // TD-034 · dos relojes del arranque (SANDBOX_STARTUP_TIMEOUT_MS /
        // BOT_EXECUTION_TIMEOUT_MS); valor inválido ⇒ el worker no ejecuta batallas y lo anuncia.
        timeouts: startupTimeoutsFromEnv(process.env),
        ...executorLoadOptions(loadConfig),
        ...executorLimitOptions(workerLimits),
      }),
    });
    return { executor, reason: undefined };
  } catch (err) {
    return { executor: undefined, reason: `proveedor de lanzamiento no disponible: ${String(err)}` };
  }
}
const { executor, reason: executionDisabledReason } = await buildExecutor();
if (!executor) {
  log("EJECUCIÓN DE BATALLAS DESACTIVADA: este worker no reclamará run_battle", {
    reason: executionDisabledReason,
  });
}

// Sin Redis el bucle hace polling de la BD; el aviso solo recorta la latencia.
let signal: RedisSignal | undefined;
if (process.env.REDIS_URL) {
  signal = new RedisSignal(process.env.REDIS_URL);
  await signal.connect().catch((err: unknown) => {
    log("Redis no disponible: el worker hará polling de la BD", { err: String(err) });
    signal = undefined;
  });
}

const worker = new TournamentWorker({
  db,
  // El MISMO lock vencido para el claim y para el barrido de huérfanos (R329-10).
  lockTimeoutMs: DEFAULT_LOCK_TIMEOUT_MS,
  ...workerLoadOptions(loadConfig),
  // V1 ADM-2 · DESPUÉS de la carga de arranque: la concurrencia vigente y los reintentos salen de WorkerLimits.
  ...workerLimitOptions(workerLimits),
  handlers: {
    ...(executor
      ? {
          run_battle: makeRunBattleHandler({
            executor,
            replaysDir,
            artifactGuard,
            // OLA2-MF · cierre operacional: motivo, teardown y memoria por batalla.
            onBattleClosed: ({ battleId, reason, cleanup, memory }) =>
              log("battle_closed", {
                battleId,
                reason,
                clean: cleanup.clean,
                released: cleanup.steps.filter((s) => s.outcome === "released").length,
                failed: cleanup.steps.filter((s) => s.outcome === "failed").map((s) => `${s.kind}: ${s.error}`),
                draining: cleanup.draining,
                detached: cleanup.detached,
                remaining: cleanup.remaining.length,
                externalLeftovers: cleanup.externalLeftovers.length,
                RAM_IDLE_BEFORE: memory.RAM_IDLE_BEFORE,
                RAM_PEAK: memory.RAM_PEAK,
                RAM_AFTER_FINISH: memory.RAM_AFTER_FINISH,
                RAM_AFTER_CLEANUP: memory.RAM_AFTER_CLEANUP,
              }),
          }),
        }
      : {}),
    generate_schedule: handleGenerateSchedule,
    process_result: handleProcessResult,
    // V1 ADM-4 · avance del torneo tras cancelar/descartar/desatascar desde la web.
    settle_tournament: handleSettleTournament,
    update_standings: handleUpdateStandings,
    tournament_dry_run: handleTournamentDryRun,
  },
  signal,
  // Degradar NO es hacerlo en silencio: si Redis se cae con el worker ya en
  // marcha, el bucle sigue trabajando por polling de la BD (la autoridad de los
  // trabajos es PostgreSQL) y lo DICE, igual que dice que no lo encontró al
  // arrancar. Sin esta línea, la única señal de que el canal de aviso murió
  // sería la latencia.
  //
  // Este aviso sale SÓLO en las transiciones de estado del canal. Que la cola
  // esté vacía (BLPOP vencido) no llega aquí: medido en producción, clasificar ese
  // vencimiento como caída producía 379 «Redis no disponible» en media hora con
  // Redis sano, y una alarma que grita siempre no distingue la caída real.
  // `degradaciones`/`recuperaciones` cuentan transiciones, no intentos: una
  // caída de 30 s es 1 degradación y 1 recuperación, no 30.
  onSignalError: (err, estado) =>
    log(
      err === null
        ? "Redis recuperado: vuelve el aviso por señal"
        : "Redis no disponible: el worker degrada a polling de la BD",
      { err: err === null ? undefined : String(err), ...estado },
    ),
  onExhausted: onBattleJobExhausted,
});

// OLA2-MF · verificación del teardown contra el proxy (¿queda algún contenedor
// de esa batalla?) y REAPER como segunda barrera (cada 60 s).
// B (0.5.0) · rescate idempotente de torneos `running` sin batallas vivas (atascados por batallas
// `failed`): al arrancar y cada 5 min.
const stopRescue = startTournamentRescue(db, (touched, err) => {
  if (err) log("tournament_rescue_error", { err: String(err) });
  else if (touched.length) log("tournament_rescue", { tournaments: touched });
});
// V-04 · clasificación de los torneos por equipos jugados antes de que se escribiera: una vez por arranque.
const stopBackfill = startTeamStandingsBackfill(db, (done, err) => {
  if (err) log("team_standings_backfill_error", { err: String(err) });
  else if (done.length) log("team_standings_backfill", { recomputed: done });
});
let stopReaper: (() => void) | undefined;
// V1-P0 · barrido de batallas huérfanas (`running` con el lease vencido): reencola (si quedan intentos) o cierra
// como terminal (`failed`/infraestructura). Una pasada ahora y otra cada 60 s.
const stopSweeper = startOrphanSweeper({
  db,
  everyMs: 60_000,
  lockTimeoutMs: DEFAULT_LOCK_TIMEOUT_MS,
  onReport: (r, err) => {
    if (err) log("orphan_sweep_error", { err: String(err) });
    else if (r.requeued.length || r.failed.length || r.skipped.length)
      log("orphan_sweep", { requeued: r.requeued, failed: r.failed, skipped: r.skipped });
  },
  onBattleFailed: settleOrphanFailed(db),
});
// V1-P0 · métricas (heap/RSS, reintentos, aparcados, huérfanas): sólo con S9_METRICS_ENABLED.
if (workerMetricsEnabled()) {
  const metricsPort = Number(process.env.WORKER_METRICS_PORT ?? 8086);
  if (Number.isInteger(metricsPort) && metricsPort > 0 && metricsPort < 65536) {
    startMetricsServer(
      metricsPort,
      undefined,
      (err) => log("worker_metrics_error", { err: String(err) }),
      platformHost,
    );
    log("worker_metrics", { port: metricsPort });
  } else {
    log("worker_metrics_error", { err: `WORKER_METRICS_PORT invalido: ${process.env.WORKER_METRICS_PORT}` });
  }
}
if (proxyRunner) {
  const runner = proxyRunner;
  defaultBattleResources.setVerifier(async (battleId) =>
    (await runner.list({ [LABEL_ROLE]: ROLE_BATTLE_BOT, [LABEL_BATTLE_ID]: battleId }))
      .filter((c) => c.state !== "removing")
      .map((c) => c.id.slice(0, 12)),
  );
  // V1-P0 · al arrancar, ANTES de reclamar trabajo: retira los contenedores de bot de cualquier
  // batalla que no esté `running` con lease vigente (restos de la ejecución anterior).
  await reapAtStartup({ db, runner }).then(
    (r) => log("battle_reaper_startup", { removed: r.removed, errors: r.errors }),
    (err: unknown) => log("battle_reaper_startup_error", { err: String(err) }),
  );
  stopReaper = startReaper({
    db,
    runner,
    everyMs: 60_000,
    onReport: (r) => {
      if (r.removed.length || r.errors.length || r.inProcessRetried.length)
        log("battle_reaper", { removed: r.removed, inProcessRetried: r.inProcessRetried, errors: r.errors });
    },
  });
}

publicarIdentidadDeBuild();
beat();
const heartbeat = setInterval(beat, HEARTBEAT_MS);
worker.start();
log(`worker ${worker.workerId} en marcha`, {
  replaysDir,
  signal: Boolean(signal),
  spectatePort,
  platformHost: platformHost ?? "todas las interfaces",
  arenaHost: arenaHost ?? "todas las interfaces",
  battleExecution: executor ? "container" : "disabled",
});

async function shutdown(sig: string): Promise<void> {
  log(`${sig}: parando`);
  clearInterval(heartbeat);
  stopReaper?.();
  stopSweeper();
  stopRescue();
  stopBackfill();
  // OLA2-MF · las batallas vivas se abortan (WORKER_ERROR): cada una pasa por su
  // teardown en el finally del handler y vuelve a `scheduled` para otro worker.
  const aborted = defaultBattleResources.abortAll("WORKER_ERROR", sig);
  if (aborted.length) log("batallas abortadas por parada del worker", { battles: aborted });
  await worker.stop().catch(() => undefined);
  await db.destroy().catch(() => undefined);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
