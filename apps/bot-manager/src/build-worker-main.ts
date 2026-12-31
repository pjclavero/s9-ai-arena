/**
 * R2.5 (ERR-SEC-12) — entrypoint de servicio del worker de builds.
 *
 * Cablea las piezas existentes: la cola durable (build-worker.ts, tabla `jobs`)
 * y el adaptador REAL del pipeline de E6 (E6PipelineBotManager de la API, que
 * NO reimplementa lógica de builds). El proceso de la API solo encola; este
 * proceso ejecuta.
 *
 * DEV-A · TD-001: el sandbox REAL (contenedor vía s9-docker-proxy) se cablea en
 * build-worker-wiring.ts. Sin DOCKER_PROXY_URL/BUILD_SANDBOX_HOST el pipeline
 * sigue fallando cerrado (R1.5 · ERR-SEC-03): rechaza como "no verificable" y el
 * arranque lo anuncia en el log. La clave de firma sale
 * del almacén de secretos (loadServiceKeypair, ERR-SEC-15): sin clave, el
 * proceso NO arranca.
 *
 * TD-081 · un corte de la BD se espera sin terminar el proceso (db-outage.ts). El latido dice si el worker AVANZA: se
 * escribe cuando la BD contesta o mientras un build sigue dentro de su plazo. Con la BD caída más de 120 s el
 * healthcheck queda `unhealthy` y vuelve solo al recuperarse; Docker no reinicia un contenedor por eso.
 */
import { hostname } from "node:os";
import { createDb } from "../../api/src/db/connection.js";
import { requireDatabaseAccess } from "../../api/src/db/service-roles.js";
import { createBuildExecutor } from "./build-worker-wiring.js";
import { loadServiceKeypair } from "./signing.js";
import { logDbTransition, startBuildWorker } from "./build-worker.js";
import { DbOutageGuard, errorIdentity } from "./db-outage.js";
import { DB_HEARTBEAT_EVERY_MS, createHeartbeat, everyAtMost } from "./heartbeat.js";
import { BUILD_WORKER_HEARTBEAT_NAME, makeDbHeartbeat } from "../../tournament-worker/src/service-heartbeat.js";
import { readBuildInfo } from "../../../packages/build-info/index.js";

const HEARTBEAT_PATH = process.env.HEARTBEAT_PATH ?? "/tmp/heartbeat";
const HEARTBEAT_EVERY_MS = 5000;
/** Margen del build en curso al parar: menos que los 10 s que Docker espera antes del SIGKILL. */
const SHUTDOWN_GRACE_MS = 8000;
/** Sin plazos, una BD que acepta la conexión y no contesta deja el bucle colgado sin error que tratar. */
const DB_TIMEOUTS = { connectMs: 10_000, statementMs: 25_000, queryMs: 30_000, acquireMs: 15_000 };

function log(msg: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level: "info", service: "bot-build-worker", msg, ...extra }));
}

const stop = new AbortController();
const db = createDb(undefined, DB_TIMEOUTS);
const fileBeat = createHeartbeat(HEARTBEAT_PATH, HEARTBEAT_EVERY_MS);
// El mismo latido, en la BD, para «Estado y avisos». Un fallo se registra una vez y no toca al bucle ni al fichero.
const dbBeat = everyAtMost(
  DB_HEARTBEAT_EVERY_MS,
  makeDbHeartbeat({
    db,
    service: BUILD_WORKER_HEARTBEAT_NAME,
    commit: readBuildInfo(process.env, BUILD_WORKER_HEARTBEAT_NAME).commit,
    log,
  }),
);
const beat = (): void => {
  fileBeat();
  dbBeat();
};
const guard = new DbOutageGuard({
  signal: stop.signal,
  probe: () => db.raw("select 1"),
  onContact: beat,
  onTransition: logDbTransition,
});
const workerId = `build-worker:${hostname()}:${process.pid}`;
// Fallar cerrado en el arranque: sin clave de firma no hay pipeline que firmar.
const signer = loadServiceKeypair();
const { executor, sandbox, reason } = createBuildExecutor(db, signer, process.env, { guard });
if (!sandbox) {
  console.error(
    JSON.stringify({
      level: "error",
      service: "bot-build-worker",
      msg: `sin sandbox: todo build se rechazará (${reason})`,
    }),
  );
}

log("worker de builds arrancado", { workerId, sandbox: sandbox ? "container" : "none" });
// TD-033 (capa 2) · sin su rol de PostgreSQL o sin sus permisos lo dice y termina; un corte de la BD lo espera el bucle.
requireDatabaseAccess(db, "s9_builder", "bot-build-worker")
  .then(() => startBuildWorker(db, executor, { workerId, signal: stop.signal, guard, onBuilding: beat }))
  .then(
    () => process.exit(0),
    (e) => {
      // Sin el mensaje: el de un error de la BD lleva el SQL y puede llevar la dirección del servidor.
      const msg = "error fatal: el worker termina";
      console.error(JSON.stringify({ level: "error", service: "bot-build-worker", msg, ...errorIdentity(e) }));
      process.exit(1);
    },
  );

function shutdown(sig: string): void {
  if (stop.signal.aborted) return;
  log(`${sig}: parando`);
  stop.abort();
  // Un build que no acabe a tiempo sigue `running`: se reclama al vencer su lock, como si el proceso hubiera muerto.
  setTimeout(() => {
    log("parada con un trabajo sin terminar: se retomará al vencer su lock");
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
