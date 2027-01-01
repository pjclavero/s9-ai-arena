/**
 * Equipo G · Una batalla SIN despliegue se juega igual que en la V1 (docs/testing/v1x-aceptacion.md).
 *
 * Por el camino real del worker (BD → ejecutor → motor → replay): el hash final está escrito aquí con su valor de la V1,
 * y la cabecera de la receta y la de la vista no ganan ni pierden campos. Si el despliegue o la memoria añaden algo cuando
 * nadie los usa, sale en rojo. Los hashes sólo cambian con una versión nueva del motor, decidida aparte: nunca «para que pase».
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedDev } from "../../api/src/db/seeds/dev.js";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { HunterBot } from "../../arena-engine/src/stubs.js";
import { S9rReader } from "../../replay-service/src/s9r/reader.js";
import { discardRecordingFiles } from "../../replay-service/src/s9r/recorder.js";
import type { BattleContext } from "./battle-runner.js";
import { makeEngineExecutor } from "./engine-executor.js";
import { EXAMPLE_LOADOUT } from "./testing/fixtures.js";

let h: TestDbHandle;
const id = (n: number) => `00000000-0000-4008-9000-${String(n).padStart(12, "0")}`;
const BOTS = [101, 102, 103, 104].map(id);
const replaysDir = mkdtempSync(join(tmpdir(), "v1-compat-"));

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  // Identificadores fijos: el del bot entra en el estado de la batalla, y por tanto en el hash.
  const [owner] = await h
    .db("users")
    .insert({ email: "v1@v1.example.test", password_hash: "x", display_name: "v1" })
    .returning("id");
  for (const [i, bot] of BOTS.entries()) {
    await h.db("bots").insert({ id: bot, name: `v1-${i}`, owner_id: owner.id, visibility: "public" });
    await h.db("bot_loadouts").insert({
      bot_id: bot,
      revision: 1,
      name: "v1",
      catalog_version: EXAMPLE_LOADOUT.catalogVersion,
      chassis: EXAMPLE_LOADOUT.chassis,
      modules: JSON.stringify(EXAMPLE_LOADOUT.modules),
    });
    const version = { bot_id: bot, version: 1, state: "published", runtime: "node", loadout_revision: 1 };
    await h.db("bot_versions").insert({ ...version, artifact_hash: `v1-${i}` });
  }
}, 120_000);
afterAll(async () => {
  await h.stop();
  rmSync(replaysDir, { recursive: true, force: true });
});

async function play(n: number, mode: string, rulesetId: string, teams: string[]) {
  const [battle] = await h
    .db("battles")
    .insert({
      id: id(n),
      status: "running",
      official: false,
      mode,
      ruleset_id: rulesetId,
      map_id: "mvp-arena-01",
      map_version: 1,
      seed: "v1-compat",
    })
    .returning("*");
  const participants = teams.map((team, i) => ({ battle_id: battle.id, bot_id: BOTS[i]!, version: 1, team }));
  await h.db("participants").insert(participants);
  const out = await makeEngineExecutor({
    db: h.db,
    agentResolver: (botId) => new HunterBot(botId),
    rulesetOverrides: { timeLimitTicks: 900 },
    replaysDir,
  })({ battle, participants, adminDisqualified: [] } as unknown as BattleContext);
  const { recipe, view } = out.recording!;
  const headers: Record<string, unknown>[] = [];
  for (const f of [recipe.partial, view.partial]) {
    const r = await S9rReader.open(f);
    headers.push(r.header as Record<string, unknown>);
    await r.close();
  }
  await discardRecordingFiles({ recipePartial: recipe.partial, viewPartial: view.partial });
  return { hash: out.finalStateHash, ticks: out.ticks, headers };
}

const keys = (o: unknown) => Object.keys(o as object).sort();

describe("V1 · batalla sin despliegue", () => {
  it("[V1_HASH] individual", async () => {
    const { hash, ticks } = await play(1, "deathmatch", "mvp-default", ["A", "B"]);
    expect({ hash, ticks }).toEqual({
      hash: "56cbc116e50bcd19e64f7725eb391546d90a90399100b4968252afe5bd33daea",
      ticks: 900,
    });
  }, 120_000);

  it("[V1_HASH] por equipos, y con los lados cambiados", async () => {
    const first = await play(2, "team_deathmatch", "team-deathmatch-mvp", ["A", "A", "B", "B"]);
    const second = await play(3, "team_deathmatch", "team-deathmatch-mvp", ["B", "B", "A", "A"]);
    expect([first.hash, second.hash]).toEqual([
      "2175f31353c04e297ce425ee39bbe5aa92b737cc4cb934e8fe2aa8f54092a5b9",
      "b3c8a59690dfda7b68a429d652558950539f701fa15ade32fdda7adb9ee41ebe",
    ]);
  }, 120_000);

  it("[V1_HASH] la cabecera del replay tiene los campos de la V1, ni uno más", async () => {
    const [recipe, view] = (await play(4, "deathmatch", "mvp-default", ["A", "B"])).headers;
    expect({
      recipe: keys(recipe),
      participant: keys((recipe!.participants as object[])[0]),
      view: keys(view),
    }).toEqual({
      recipe:
        "battleId cadences catalog formatVersion idScheme map participants physicsWasmSha256 recordedAt rng ruleset rulesetId runtime s9r seed stateHashScheme versions".split(
          " ",
        ),
      participant: ["botId", "id", "spec", "team"],
      view: "battleId map mapId mapVersion mode roster s9r snapshotEveryNTicks".split(" "),
    });
  }, 120_000);
});
