/**
 * TD-081 · Latido del worker de builds: un fichero con la hora, que lee el healthcheck del contenedor.
 *
 * No poder escribirlo (disco lleno) se registra una vez y no afecta al trabajo en curso; el healthcheck lo delata solo.
 *
 * El mismo latido se publica en la BD (`everyAtMost`) para que «Estado y avisos» lo vea: el fichero sólo existe dentro
 * del contenedor.
 */
import { writeFileSync } from "node:fs";
import { errorIdentity } from "./db-outage.js";

export function createHeartbeat(path: string, everyMs: number, write: typeof writeFileSync = writeFileSync) {
  let last = 0;
  let failing = false;
  return (): void => {
    if (Date.now() - last < everyMs) return;
    last = Date.now();
    try {
      write(path, String(Math.floor(last / 1000)));
      failing = false;
    } catch (e) {
      if (failing) return;
      failing = true;
      const msg = "no se puede escribir el latido";
      console.error(JSON.stringify({ level: "error", service: "bot-build-worker", msg, ...errorIdentity(e) }));
    }
  };
}

/** Una escritura en la BD cada 30 s como mucho, por muchos contactos que haya (el bucle consulta la cola cada segundo). */
export const DB_HEARTBEAT_EVERY_MS = 30_000;

/** Llama a `fn` como mucho una vez cada `everyMs`; lo que llega antes se descarta. */
export function everyAtMost(everyMs: number, fn: () => unknown, now: () => number = Date.now): () => void {
  let last = -Infinity;
  return () => {
    if (now() - last < everyMs) return;
    last = now();
    void fn();
  };
}
