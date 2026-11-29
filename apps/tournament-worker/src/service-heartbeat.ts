/**
 * V1 ADM-8 · Latido del tournament-worker EN LA BD (`service_heartbeats`, migración 033).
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
 */
import type { Knex } from "knex";

export const SERVICE_HEARTBEAT_NAME = "tournament-worker";

/** Mismo formato que el CHECK de la columna `build_commit` (033): lo demás se guarda como null. */
const COMMIT_RE = /^[0-9a-zA-Z._-]{1,64}$/;

export function sanitizeCommit(raw: unknown): string | null {
  return typeof raw === "string" && COMMIT_RE.test(raw) && raw !== "unknown" ? raw : null;
}

export interface DbHeartbeatOptions {
  db: Knex;
  commit?: string | null;
  startedAt?: Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Devuelve la función que escribe un latido; nunca rechaza. */
export function makeDbHeartbeat(o: DbHeartbeatOptions): () => Promise<boolean> {
  const startedAt = o.startedAt ?? new Date();
  const commit = sanitizeCommit(o.commit);
  let failing = false;
  return async () => {
    try {
      await o.db.raw(
        `INSERT INTO service_heartbeats (service, beat_at, started_at, build_commit)
              VALUES (?, now(), ?, ?)
         ON CONFLICT (service) DO UPDATE
               SET beat_at = now(), started_at = EXCLUDED.started_at, build_commit = EXCLUDED.build_commit`,
        [SERVICE_HEARTBEAT_NAME, startedAt, commit],
      );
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
    }
  };
}
