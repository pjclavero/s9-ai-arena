/** v1x:A · Migración 045: el campeón de siempre sigue firme, el historial no cambia y no se pierde al volver atrás. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { DEFAULT_RULESET_ID, seedDev } from "./seeds/dev.js";
import { createBots } from "../../../tournament-worker/src/testing/fixtures.js";
import { migrateNamed, rollbackNamed } from "./migrations.js";

const NAME = "045_champion_review";
let h: TestDbHandle;
let id: string;
const tournament = () => h.db("tournaments").where({ id }).first();

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  const [bot] = await createBots(h.db, 1, "m45");
  [{ id }] = await h
    .db("tournaments")
    .insert({
      name: "Copa",
      format: "league",
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      state: "finished",
      champion_bot_id: bot.botId,
    })
    .returning("id");
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

it("[MIG045_IDA_Y_VUELTA] sin historial se deshace por nombre y se reaplica sin tocar al campeón", async () => {
  const { champion_status, ...before } = await tournament();
  expect(champion_status).toBe("firm");
  await rollbackNamed(h.db, NAME);
  expect(await tournament()).toEqual(before);
  await migrateNamed(h.db, NAME);
  expect(await tournament()).toEqual({ ...before, champion_status: "firm" });
});

it("[MIG045_PERMISO] al deshacerla, el worker pierde el permiso que limitaba su guarda", async () => {
  await h.as("s9_worker");
  const can = async () =>
    (
      await h.db.raw(`SELECT has_column_privilege('s9_worker', 'rating_events', 'reverted', 'UPDATE') AS a,
                             has_column_privilege('s9_worker', 'scoped_rating_events', 'reverted', 'UPDATE') AS b,
                             has_column_privilege('s9_worker', 'ratings', 'rating', 'UPDATE') AS c`)
    ).rows[0];
  expect(await can()).toEqual({ a: true, b: true, c: true });
  await rollbackNamed(h.db, NAME);
  expect(await can()).toEqual({ a: false, b: false, c: true });
  await migrateNamed(h.db, NAME);
});

it("[MIG045_HISTORIAL] sólo crece, cada fila tiene sentido y, con alguna, la vuelta atrás se niega", async () => {
  const bot = (await tournament()).champion_bot_id;
  const add = (row: object) =>
    h.db("tournament_champion_events").insert({
      tournament_id: id,
      status: "ratified",
      previous_id: bot,
      champion_id: bot,
      reason: "Revisado",
      ...row,
    });
  for (const bad of [
    { reason: " " },
    { status: "firm" },
    { status: "provisional" }, // sin batalla
    { status: "rectified" }, // hacia el mismo
    { champion_id: id }, // ratificar a otro
  ])
    await expect(add(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: "23514" });
  await add({});
  await expect(h.db("tournament_champion_events").update({ reason: "otro" })).rejects.toThrow("no cambia");
  await expect(rollbackNamed(h.db, NAME)).rejects.toThrow("borraría el historial del campeón de 1 torneos");
  expect(await h.db("tournament_champion_events").count("id as n").first()).toEqual({ n: "1" });
});
