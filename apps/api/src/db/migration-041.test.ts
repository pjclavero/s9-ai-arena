/**
 * v1x · Migración 041_scoped_ratings contra PostgreSQL REAL:
 *  [MIG041_DATOS_V1]     sobre una base con Elo de V1 sólo crea tablas: ni una fila anterior cambia, ni se rellena nada;
 *  [MIG041_RESTRICCIONES] sujeto coherente con su ámbito, integrantes sólo en equipo, sin herencia parcial;
 *  [MIG041_SIN_VUELTA]   con un Elo o un perfil dentro se niega: no se pueden reconstruir;
 *  [MIG041_VUELTA_ATRAS] se deshace por nombre, el Elo individual sigue, y se reaplica.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import {
  createBots,
  insertScheduledBattle,
  registerSeason,
  type TestBot,
} from "../../../tournament-worker/src/testing/fixtures.js";
import { applyBattleRating } from "../../../tournament-worker/src/ratings.js";
import { NAMED_ROLLBACK_ALLOWED, migrateNamed, rollbackNamed } from "./migrations.js";
import { seedDev } from "./seeds/dev.js";

const NAME = "041_scoped_ratings";
const OWN = ["rating_profiles", "rating_season_profiles", "scoped_rating_events", "scoped_ratings"];
let h: TestDbHandle;
let bots: TestBot[];
let team: string;
let battle: string;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  bots = await createBots(h.db, 2, "m41");
  [{ id: team }] = await h.db("teams").insert({ name: "M41", captain_id: bots[0].ownerId }).returning("id");
  battle = await insertScheduledBattle(h.db, bots[0], bots[1], { official: true });
  await h
    .db("battles")
    .where({ id: battle })
    .update({ status: "finished", result: JSON.stringify({ winner: "A" }) });
  await h.db("participants").where({ battle_id: battle, team: "A" }).update({ outcome: "win" });
  await h.db("participants").where({ battle_id: battle, team: "B" }).update({ outcome: "loss" });
  await applyBattleRating(h.db, battle);
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

const V1_TABLES = ["ratings", "rating_events", "standings", "battles", "participants", "tournaments"];
const snapshot = async () =>
  Object.fromEntries(
    await Promise.all(
      V1_TABLES.map(async (t) => [
        t,
        (await h.db.raw(`SELECT coalesce(string_agg(x::text, '|' ORDER BY x::text), '') AS s FROM "${t}" x`)).rows[0].s,
      ]),
    ),
  );
const ownTables = async () =>
  (await h.db.raw("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY(?)", [OWN])).rows
    .map((r: { tablename: string }) => r.tablename)
    .sort();
const code = (q: PromiseLike<unknown>) =>
  Promise.resolve(q).then(
    () => "admitido",
    (e: { code?: string }) => e.code,
  );

describe("migración 041_scoped_ratings", () => {
  it("[MIG041_DATOS_V1] [MIG041_VUELTA_ATRAS] vuelta y reaplicación con Elo de V1: nada anterior cambia", async () => {
    const before = await snapshot();
    expect(before.rating_events).not.toBe("");
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    await expect(rollbackNamed(h.db, NAME)).rejects.toThrow("045_champion_review"); // su guarda vive en esta tabla
    await rollbackNamed(h.db, "045_champion_review");
    await rollbackNamed(h.db, NAME);
    expect(await ownTables()).toEqual([]);
    expect(await snapshot()).toEqual(before);
    await migrateNamed(h.db, NAME);
    expect(await ownTables()).toEqual(OWN);
    for (const t of OWN) expect(await h.db(t).select("*"), t).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it("[MIG041_RESTRICCIONES] cada sujeto es lo que dice su ámbito", async () => {
    const row = { season_id: "s", mode: "deathmatch", base: 1000, base_policy: "reset", rating: 1000 };
    const bot = { bot_id: bots[0].botId, bot_version: 1 };
    const add = (x: Record<string, unknown>) => code(h.db("scoped_ratings").insert({ ...row, ...x }));
    expect(await add({ scope: "bot_version", subject_id: `${bots[0].botId}@1`, ...bot })).toBe("admitido");
    expect(await add({ scope: "bot_version", subject_id: `${bots[0].botId}@1`, ...bot })).toBe("23505");
    expect(await add({ scope: "bot_version", subject_id: `${bots[0].botId}@2`, ...bot })).toBe("23514");
    expect(await add({ scope: "bot_version", subject_id: team, team_id: team })).toBe("23514");
    expect(await add({ scope: "team", subject_id: team })).toBe("23514");
    expect(await add({ scope: "bot", subject_id: bots[0].botId, ...bot })).toBe("23514");
    expect(await add({ scope: "team", subject_id: team, team_id: team, base_inherited: 900 })).toBe("23514");
    expect(await add({ scope: "team", subject_id: team, team_id: team })).toBe("admitido");

    const event = { battle_id: battle, season_id: "s", mode: "deathmatch", score: 1, k: 24 };
    const numbers = { rating_before: 1000, delta: 12, rating_after: 1012 };
    const note = (x: Record<string, unknown>) =>
      code(h.db("scoped_rating_events").insert({ ...event, ...numbers, ...x }));
    const teamEvent = { scope: "team", subject_id: team, team_id: team };
    expect(await note(teamEvent)).toBe("23514"); // sin integrantes
    expect(await note({ ...teamEvent, members: "[]" })).toBe("admitido");
    expect(await note({ ...teamEvent, members: "[]" })).toBe("23505");
    // Un equipo con historial no se borra: la API responde `team_in_use`.
    expect(await code(h.db("teams").where({ id: team }).delete())).toBe("23503");
  });

  it("[MIG041_RESTRICCIONES] una temporada no admite herencia parcial ni otra fórmula", async () => {
    const [{ id }] = await h.db("rating_profiles").insert({ name: "P", body: "{}" }).returning("id");
    for (const s of ["a", "b", "c", "d"]) await registerSeason(h.db, s);
    const use = (season_id: string, body: unknown) =>
      code(h.db("rating_season_profiles").insert({ season_id, profile_id: id, body: JSON.stringify(body) }));
    expect(await use("a", { carry: { policy: "keep" }, formula: "elo_v1" })).toBe("admitido");
    expect(await use("b", { carry: { policy: "partial" }, formula: "elo_v1" })).toBe("23514");
    expect(await use("c", { carry: { policy: "reset" }, formula: "glicko2" })).toBe("23514");
    expect(await use("d", {})).toBe("23514");
    expect(await use("no-existe", { carry: { policy: "keep" }, formula: "elo_v1" })).toBe("23503");
  });

  it("[MIG041_SIN_VUELTA] con datos en cualquiera de sus tablas se niega; vacía, se deshace", async () => {
    // Lo de las pruebas anteriores, y después cada tabla sola. (La de temporadas nunca lo está: exige un perfil.)
    const refused = (t: string) =>
      expect(rollbackNamed(h.db, NAME), t).rejects.toThrow("041_scoped_ratings ya no se puede revertir");
    await refused("todas");
    const alone = ["scoped_rating_events", "scoped_ratings", "rating_profiles"];
    const rows = new Map<string, Record<string, unknown>>();
    for (const t of alone) rows.set(t, await h.db(t).first());
    for (const t of ["rating_season_profiles", ...alone]) await h.db(t).delete();
    for (const t of alone) {
      const { id: _generated, members, body, ...row } = rows.get(t)!;
      if (members) row.members = JSON.stringify(members);
      if (body) row.body = JSON.stringify(body);
      await h.db(t).insert(row);
      await refused(t);
      await h.db(t).delete();
    }
    await rollbackNamed(h.db, NAME);
    expect(await ownTables()).toEqual([]);
    await migrateNamed(h.db, NAME);
  });
});
