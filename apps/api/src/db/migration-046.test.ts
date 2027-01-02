/** v2x:H · Migración 046: no toca lo que había, guarda sólo prácticas y no se pierde nada al volver atrás. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { DEFAULT_RULESET_ID, seedDev } from "./seeds/dev.js";
import { createBots, insertScheduledBattle, type TestBot } from "../../../tournament-worker/src/testing/fixtures.js";
import { migrateNamed, rollbackNamed, rollbackOne } from "./migrations.js";

const NAME = "046_trial_catalog";
const TABLES = ["battle_systems", "bot_vehicles", "trial_catalog_versions", "trial_catalogs"];
let h: TestDbHandle;
let bots: TestBot[];
const frozen = (battle_id: string) => h.db("battle_systems").insert({ battle_id, input: "{}", hash: "a".repeat(64) });

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  bots = await createBots(h.db, 2, "m46");
  await rollbackNamed(h.db, "047_tournament_limits"); // la 046 pasa a ser la última aplicada
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

it("[MIG046_IDA_Y_VUELTA] vacía, se deshace por nombre y con `rollback:1`, y se reaplica sin tocar las batallas", async () => {
  await insertScheduledBattle(h.db, bots[0], bots[1]);
  const before = await h.db("battles").select();
  const tables = async () => (await h.db("pg_tables").whereIn("tablename", TABLES)).length;
  for (const undo of [() => rollbackNamed(h.db, NAME), () => rollbackOne(h.db)]) {
    await undo();
    expect(await tables()).toBe(0);
    await migrateNamed(h.db, NAME);
    expect(await tables()).toBe(4);
  }
  expect(await h.db("battles").select()).toEqual(before);
});

it("[MIG046_SOLO_PRACTICA] una batalla oficial o de torneo no puede llevar catálogo de ensayo", async () => {
  const [{ id: tournamentId }] = await h
    .db("tournaments")
    .insert({ name: "Copa", format: "league", mode: "deathmatch", ruleset_id: DEFAULT_RULESET_ID })
    .returning("id");
  for (const opts of [{ official: true }, { tournamentId }, { official: true, tournamentId }]) {
    const id = await insertScheduledBattle(h.db, bots[0], bots[1], opts);
    await expect(frozen(id), JSON.stringify(opts)).rejects.toMatchObject({ code: "23514" });
  }
});

it("[MIG046_INMUTABLE] lo guardado no cambia y, con algo guardado, la vuelta atrás se niega y no borra nada", async () => {
  const [c] = await h.db("trial_catalogs").insert({ owner_id: bots[0].ownerId, name: "x" }).returning("id");
  await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(
    "borraría 1 catálogos de ensayo, 0 vehículos y la copia de 0",
  );
  const content = JSON.stringify({ profile: "trial" });
  await h.db("trial_catalog_versions").insert({ catalog_id: c.id, version: 1, content });
  for (const bad of ["official", undefined]) {
    await expect(
      h
        .db("trial_catalog_versions")
        .insert({ catalog_id: c.id, version: 2, content: JSON.stringify({ profile: bad }) }),
    ).rejects.toMatchObject({ code: "23514" });
  }
  await h
    .db("bot_vehicles")
    .insert({ bot_id: bots[0].botId, revision: 1, catalog_id: c.id, catalog_version: 1, config: "{}" });
  await frozen(await insertScheduledBattle(h.db, bots[0], bots[1]));
  for (const t of TABLES.slice(0, 3)) {
    await expect(h.db(t).update({ created_at: new Date(0) }), t).rejects.toThrow("no cambia");
  }
  await expect(rollbackNamed(h.db, NAME)).rejects.toThrow("1 vehículos y la copia de 1 batallas");
  await expect(rollbackOne(h.db)).rejects.toThrow("ya no se puede revertir");
  expect(Number((await h.db("bot_vehicles").count("id as n").first()).n)).toBe(1);
});
