/**
 * V1 ADM-8 · Latido del tournament-worker EN LA BD (`service_heartbeats`, migración 033). Lo usa también
 * `bot-build-worker` con su propio nombre (migración 036).
 *
 * El worker no expone HTTP: su señal de vida es el fichero /tmp/heartbeat que lee el healthcheck del Compose, y ese
 * fichero sólo se ve DENTRO del contenedor. Para que el panel «Estado del sistema» de la web (sólo admin) pueda decir
 * «el worker no late» sin dar a la API privilegios nuevos (socket de Docker, `docker exec`), el worker escribe además
 * la hora de su último latido en una fila de la BD, al mismo ritmo que el fichero.
 *
 * Qué se escribe: el nombre del servicio, la hora del latido (`now()` de la BD: no depende del reloj del contenedor),
 * la hora de arranque del proceso y el commit de build (ADR-016, el mismo dato que ya publica `/version`). NUNCA
 * hostname, pid ni rutas: la tabla la lee una pantalla web.
 *
 * Un fallo de escritura NO tumba el worker ni el fichero de latido: se registra una vez por cambio de estado (sin
 * inundar el log cada 30 s) y se reintenta en el siguiente latido. Sin la tabla (API aún sin la 033) es lo mismo.
 *
 * R361 P3 · Nunca se solapan: si la escritura anterior sigue en vuelo (BD lenta o tabla bloqueada), el latido se SALTA
 * (`"skipped"`) en vez de abrir otra conexión, y cada escritura lleva su propio `statement_timeout`/`lock_timeout`
 * (mueren en la BD; no retienen conexiones del pool del worker).
 *
 * LIMITACIÓN (varias réplicas): una fila por servicio. Con varios workers, la fila dice «algún worker latió hace X»;
 * no detecta que UNO de ellos haya muerto si otro sigue latiendo. V1 corre un único worker.
 */
import type { Knex } from "knex";

export const SERVICE_HEARTBEAT_NAME = "tournament-worker";
/** Worker de builds (validación de bots). Los dos nombres son la lista cerrada del CHECK de la tabla (036). */
export const BUILD_WORKER_HEARTBEAT_NAME = "bot-build-worker";
export type HeartbeatService = typeof SERVICE_HEARTBEAT_NAME | typeof BUILD_WORKER_HEARTBEAT_NAME;

/** Mismo formato que el CHECK de la columna `build_commit` (033): lo demás se guarda como null. */
const COMMIT_RE = /^[0-9a-zA-Z._-]{1,64}$/;

export function sanitizeCommit(raw: unknown): string | null {
  return typeof raw === "string" && COMMIT_RE.test(raw) && raw !== "unknown" ? raw : null;
}

/** Plazo de cada escritura del latido, impuesto por PostgreSQL (ms). */
export const HEARTBEAT_STATEMENT_TIMEOUT_MS = 5000;
export const HEARTBEAT_LOCK_TIMEOUT_MS = 2000;

export interface DbHeartbeatOptions {
  db: Knex;
  /** Por defecto, el worker de torneos. */
  service?: HeartbeatService;
  commit?: string | null;
  startedAt?: Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Devuelve la función que escribe un latido; nunca rechaza. `"skipped"` = la anterior seguía en vuelo. */
export function makeDbHeartbeat(o: DbHeartbeatOptions): () => Promise<boolean | "skipped"> {
  const startedAt = o.startedAt ?? new Date();
  const commit = sanitizeCommit(o.commit);
  const service = o.service ?? SERVICE_HEARTBEAT_NAME;
  let failing = false;
  let inFlight = false;
  return async () => {
    if (inFlight) return "skipped";
    inFlight = true;
    try {
      await o.db.transaction(async (trx) => {
        await trx.raw(`SET LOCAL statement_timeout = ${HEARTBEAT_STATEMENT_TIMEOUT_MS}`);
        await trx.raw(`SET LOCAL lock_timeout = ${HEARTBEAT_LOCK_TIMEOUT_MS}`);
        await trx.raw(
          `INSERT INTO service_heartbeats (service, beat_at, started_at, build_commit)
                VALUES (?, now(), ?, ?)
           ON CONFLICT (service) DO UPDATE
                 SET beat_at = now(), started_at = EXCLUDED.started_at, build_commit = EXCLUDED.build_commit`,
          [service, startedAt, commit],
        );
      });
      if (failing) o.log?.("service_heartbeat_restored");
      failing = false;
      return true;
    } catch (err) {
      if (!failing) {
        // Sólo el código de error de PostgreSQL (p. ej. 42P01 sin la 033): nunca el DSN ni el mensaje crudo.
        o.log?.("service_heartbeat_error", { code: (err as { code?: unknown }).code ?? "unknown" });
      }
      failing = true;
      return false;
    } finally {
      inFlight = false;
    }
  };
}
