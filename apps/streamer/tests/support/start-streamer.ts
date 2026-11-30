/**
 * Apoyo de test · arrancar el `main.ts` REAL del streamer y esperar a que ESTE proceso escuche.
 *
 * Flaky de CI (eq6c «CIERRE P2-3 … inexistente/vacio: expected false to be true», main e69eb0f7 y
 * #344): el patrón antiguo elegía `20000 + random·20000` SIN reservarlo y daba el proceso por
 * «up» si CUALQUIER cosa contestaba en `/healthz` antes de 15 s, con stdout/stderr ignorados.
 *  - El rango [32768, 40000) se solapa con los puertos efímeros de Linux, que en el job `unit`
 *    usan a la vez cientos de servidores `listen(0)` y clientes salientes de otros ficheros de test.
 *    Si el puerto sorteado está tomado, `server.listen` del streamer (sin manejador de `error`,
 *    en `::` doble pila) tumba el proceso con `listen EADDRINUSE` en milisegundos; el test sondea
 *    15 s un puerto que nunca será suyo y falla con «expected false to be true», sin diagnóstico.
 *  - Si el ocupante es otro servidor HTTP, el patrón antiguo daba «up» y medía al proceso EQUIVOCADO.
 *
 * Aquí: puerto asignado por el SO (`freePort`), espera al EVENTO «API de control escuchando» del
 * propio hijo (que sólo se emite tras un `listen` con éxito en todas las direcciones, así que el
 * puerto es suyo) y relanzamiento ÚNICAMENTE si el hijo ya murió con `listen EADDRINUSE` (hueco
 * TOCTOU entre cerrar el sondeo y el `listen` del hijo). Mismo mecanismo calibrado que el
 * docker-proxy y el replay-service (`packages/test-process/start-service.ts`, mutantes en
 * `scripts/mutants-start-service.sh`); no hay timeout subido ni reintento ciego.
 *
 * La línea de escucha se ata además al PUERTO de este intento (`"port":N` del log JSON), y la ruta
 * del `main.ts` y el `cwd` son absolutos: lo usan también los arneses `tests/eq6b/key-surfaces.ts`
 * y `tests/eq6c/argv-harness.ts`.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { killTree } from "../../../../packages/test-process/index.js";
import { startMain, type MainProcess } from "../../../../packages/test-process/start-service.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const MAIN = join(REPO, "apps", "streamer", "src", "main.ts");

/** La línea de escucha de ESTE intento: mensaje y puerto (logger JSON de `main.ts`). */
const streamerReady = (port: number) => new RegExp(`"msg":"API de control escuchando","port":${port}[,}]`);

export interface StreamerProcess {
  p: MainProcess;
  base: string;
  port: number;
  attempts: number;
  /** Mata el grupo de procesos del hijo y espera a que salga. */
  stop: () => Promise<void>;
}

export async function startStreamer(
  env: Record<string, string>,
  o: { pickPort?: () => Promise<number>; maxAttempts?: number; timeoutMs?: number } = {},
): Promise<StreamerProcess> {
  const { p, port, attempts } = await startMain(
    (port) => ({
      STREAMER_CONTROL_PORT: String(port),
      FFMPEG_BIN: "/nonexistent-ffmpeg",
      CHROMIUM_BIN: "/nonexistent-chromium",
      ...env,
    }),
    {
      command: process.execPath,
      args: ["--import", "tsx", MAIN],
      cwd: REPO,
      untilLog: streamerReady,
      // OBS-2 de #353: el plazo del helper queda POR DEBAJO del de los tests (20 s en eq6b) para que un
      // hijo colgado falle con la salida del hijo y no con el «Test timed out» de vitest. Era 15 s el
      // sondeo antiguo: no se sube nada.
      timeoutMs: o.timeoutMs ?? 15_000,
      ...(o.pickPort ? { pickPort: o.pickPort } : {}),
      ...(o.maxAttempts ? { maxAttempts: o.maxAttempts } : {}),
    },
  );
  return {
    p,
    port,
    attempts,
    base: `http://127.0.0.1:${port}`,
    stop: async () => {
      await killTree(p.child, "SIGKILL");
      await p.exited;
    },
  };
}
