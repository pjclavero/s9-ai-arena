/**
 * TD-081 · Latido del worker de builds: un fichero con la hora, que lee el healthcheck del contenedor.
 *
 * No poder escribirlo (disco lleno) se registra una vez y no afecta al trabajo en curso; el healthcheck lo delata solo.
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
