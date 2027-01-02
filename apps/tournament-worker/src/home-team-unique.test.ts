/**
 * v1x · Qué bando es el local lo decide sólo `homeTeamOf` (packages/competition/sides.ts). Si otro fichero volviera a la
 * paridad del juego, con una política de mapas daría los puntos o el Elo al equipo contrario.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../../..");
const PARITY = /(game_?index|gameIndex)\b[^;\n]{0,20}(%|&)\s*[12]\b/i;

describe("bando local", () => {
  it("la paridad del juego sólo se mira en sides.ts", () => {
    const sources = ["apps", "packages"].flatMap((top) =>
      (readdirSync(join(ROOT, top), { recursive: true }) as string[])
        .filter((f) => /\.tsx?$/.test(f) && !/(^|\/)(node_modules|dist)\/|\.test\.tsx?$/.test(f))
        .map((f) => join(top, f)),
    );
    expect(sources.length).toBeGreaterThan(200);
    expect(sources.filter((f) => PARITY.test(readFileSync(join(ROOT, f), "utf8"))).sort()).toEqual([
      // No decide un bando: se niega a volver a la V1 si alguno no es el de la paridad.
      "apps/api/src/db/migration-043.ts",
      "packages/competition/sides.ts",
    ]);
  });
});
