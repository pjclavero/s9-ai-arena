/**
 * TD-087 · La calibración de FROZEN-REUSE no caduca en silencio: cada línea que `scripts/frozen-reuse-mutants.mjs` muta
 * sigue existiendo, y una sola vez. Si esto falla, el código cambió: actualiza la línea en el script.
 */
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const cwd = join(import.meta.dirname, "..", "..");

it("TD087_ANCLAS: todos los mutantes de frozen-reuse se pueden aplicar", () => {
  const r = spawnSync(process.execPath, ["scripts/frozen-reuse-mutants.mjs", "--check"], { cwd, encoding: "utf8" });
  expect(r.stderr).toBe("");
  expect(r.stdout).toMatch(/^ANCLAS · (\d+)\/\1 mutantes aplicables/);
  expect(r.status).toBe(0);
});
