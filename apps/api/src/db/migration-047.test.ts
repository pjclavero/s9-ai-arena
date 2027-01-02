/** v2x:H · Migración 047: no toca los torneos que había, no guarda un límite que no lo es y nadie los cambia después. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { DEFAULT_RULESET_ID, seedDev } from "./seeds/dev.js";
import { createBots, insertScheduledBattle, type TestBot } from "../../../tournament-worker/src/testing/fixtures.js";
import { migrateNamed, rollbackNamed, rollbackOne } from "./migrations.js";

const NAME = "047_tournament_limits";
const REJECTED = { code: "23514" };
const NONE = { botCredits: null, teamCredits: null, botMassKg: null, teamMassKg: null };
let h: TestDbHandle;
let bots: TestBot[];
let n = 0;

const insert = async (composition: object | undefined, format = "teams"): Promise<string> => {
  const [{ id }] = await h
    .db("tournaments")
    .insert({
      name: `m47-${++n}`,
      format,
      mode: "team_deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      rules: composition === undefined ? null : JSON.stringify({ schema: 2, composition }),
    })
    .returning("id");
  return id;
};

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  bots = await createBots(h.db, 2, "m47");
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

it("[MIG047_IDA_Y_VUELTA] con torneos sin límites se deshace y se reaplica sin tocarlos", async () => {
  await insert(undefined);
  await insert(NONE);
  await insert({});
  const before = await h.db("tournaments").orderBy("name");
  for (const undo of [() => rollbackNamed(h.db, NAME), () => rollbackOne(h.db)]) {
    await undo();
    await migrateNamed(h.db, NAME);
  }
  expect(await h.db("tournaments").orderBy("name")).toEqual(before);
});

it("[MIG047_RANGO] en los bordes entra; fuera, con otro tipo o de equipo en un torneo individual, no", async () => {
  for (const [key, min, max] of [
    ["botMassKg", 500, 10_000],
    ["teamCredits", 200, 20_000],
    ["teamMassKg", 500, 40_000],
  ] as const) {
    for (const ok of [min, max]) await insert({ ...NONE, [key]: ok });
    for (const bad of [min - 1, max + 1, "900", true, {}])
      await expect(insert({ ...NONE, [key]: bad }), `${key} ${JSON.stringify(bad)}`).rejects.toMatchObject(REJECTED);
    if (key !== "botMassKg") await expect(insert({ [key]: min }, "league"), key).rejects.toMatchObject(REJECTED);
  }
  await insert({ botMassKg: 900 }, "league");
});

it("[MIG047_FIJOS] no cambian después de crear el torneo; lo demás de la copia, sí", async () => {
  const id = await insert({ ...NONE, teamMassKg: 9000 });
  const set = (rules: object | null) =>
    h
      .db("tournaments")
      .where({ id })
      .update({ rules: rules && JSON.stringify(rules) });
  const changed = [{ teamMassKg: 9001 }, { teamMassKg: 9000, botMassKg: 900 }, {}].map((composition) => ({
    composition,
  }));
  for (const rules of [null, ...changed])
    await expect(set(rules), JSON.stringify(rules)).rejects.toMatchObject(REJECTED);
  await set({ name: "otra", composition: { teamMassKg: 9000 } });
  await h.db("tournaments").where({ id }).update({ state: "open" });
});

it("[MIG047_ENSAYO] una práctica de ensayo no pasa a oficial ni a un torneo; una normal, sí", async () => {
  const tournamentId = await insert(undefined);
  const battle = async (trial: boolean): Promise<string> => {
    const id = await insertScheduledBattle(h.db, bots[0], bots[1]);
    if (trial) await h.db("battle_systems").insert({ battle_id: id, input: "{}", hash: "0".repeat(64) });
    return id;
  };
  const [trial, normal] = [await battle(true), await battle(false)];
  const set = (id: string, row: object) => h.db("battles").where({ id }).update(row);
  for (const row of [{ official: true }, { tournament_id: tournamentId }]) {
    await expect(set(trial, row), JSON.stringify(row)).rejects.toMatchObject(REJECTED);
    await set(normal, row);
  }
  await set(trial, { official: false, tournament_id: null, status: "finished" });
});

it("[MIG047_VUELTA] con un torneo sin terminar que los lleva se niega: el código anterior no los mira", async () => {
  const triggers = async () => (await h.db("pg_trigger").where({ tgname: "tournament_limits_fixed" })).length;
  await expect(rollbackNamed(h.db, NAME)).rejects.toThrow("torneos sin terminar dejarían de comprobar");
  expect(await triggers()).toBe(1);
  await h.db("tournaments").update({ state: "finished" });
  await rollbackNamed(h.db, NAME);
  expect(await triggers()).toBe(0);
  await migrateNamed(h.db, NAME);
});
