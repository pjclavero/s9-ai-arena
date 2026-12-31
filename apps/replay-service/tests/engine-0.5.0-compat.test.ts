/**
 * ADR-036 · el motor 0.6.0 verifica los replays de 0.5.0 con su resultado ORIGINAL.
 *
 * Los fixtures son REALES: los grabó el motor 0.5.0 de `main` 11e82fa7 en CI (node 22), sin retocar
 * nada. En dos de ellos la regla nueva daría otro ganador, así que re-simularlos con ella los
 * declararía distintos.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { verify } from "../../arena-engine/src/replay.js";
import { readS9rReplay, writeS9rReplay } from "../src/testing/s9r-fixture.js";
import { verifyRecipePath } from "../src/recipe-verify.js";
import { verifyRecipe } from "../../api/src/replay-s9r.js";
import engineDeps from "../../arena-engine/src/engine-deps.json" with { type: "json" };

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const CASES = [
  // Los dos azules descalificados y, aun así, empate; con la regla de 0.6.0 gana rojo en el tick 57.
  { name: "engine-0.5.0-equipo-descalificado-empate", winner: "draw", ticks: 300, disqualified: ["b1", "b2"] },
  // El descalificado ganó por puntos; con la regla de 0.6.0 pierde.
  { name: "engine-0.5.0-descalificado-gana-por-puntos", winner: "red", ticks: 1500, disqualified: ["r1"] },
  { name: "engine-0.5.0-sin-descalificados", winner: "draw", ticks: 600, disqualified: [] },
];

beforeAll(async () => {
  await initPhysics();
});

describe("ADR-036 · replays reales de 0.5.0", () => {
  it("el motor declara qué versión anterior reproduce", () => {
    expect(engineDeps.engine).toMatchObject({ version: "0.6.0", reproduces: ["0.5.0"] });
  });

  for (const c of CASES) {
    it(`${c.name}: se verifica y conserva su resultado`, async () => {
      const path = join(FIXTURES, `${c.name}.s9r`);
      const { verification: v, header } = await verifyRecipePath(path);
      expect(header.versions.engine).toBe("0.5.0");
      expect(v.rejected).toBeNull();
      expect(v.mismatches).toEqual([]);
      expect(v.matches).toBe(true);
      expect(v.recomputedResult).toMatchObject({ winner: c.winner, ticks: c.ticks, disqualified: c.disqualified });
      const sha = createHash("sha256").update(readFileSync(path)).digest("hex");
      const api = await verifyRecipe({ replay_ref: path, replay_hash: sha });
      expect(api).toMatchObject({ matches: true, valid: true, recordedWith: "0.5.0", verifiedWith: "0.6.0" });
    });
  }

  it("un resultado de 0.5.0 cambiado al de la regla nueva se detecta como alterado", async () => {
    const replay = structuredClone(await readS9rReplay(join(FIXTURES, `${CASES[1].name}.s9r`)));
    replay.result.winner = "blue";
    const fx = await writeS9rReplay(mkdtempSync(join(tmpdir(), "adr036-")), replay);
    const { verification: v } = await verifyRecipePath(fx.path);
    expect(v.matches).toBe(false);
    expect(v.mismatches.map((m) => m.field)).toEqual(["winner"]);
    expect((await verify(replay)).matches).toBe(false);
  });
});
