// Config de vitest para la reproducción determinista de carreras de puerto: la del repo + el setup
// scripts/repro/port-race.setup.mjs. Uso: scripts/repro-random-ports.sh (UN fichero por ejecución:
// el setup parchea `net.Server.prototype` y no debe acumularse entre ficheros).
import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import base from "../../vitest.config.ts";

export default mergeConfig(base, {
  root: fileURLToPath(new URL("../..", import.meta.url)),
  test: { setupFiles: [fileURLToPath(new URL("./port-race.setup.mjs", import.meta.url))] },
});
