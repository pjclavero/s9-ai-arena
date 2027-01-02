/**
 * v1x:A · Migración 039_seasons contra PostgreSQL REAL:
 *  [MIG039_V1]            sobre datos de la V1: la temporada es la misma y oficial, y el ranking sale idéntico, también
 *                         recalculado por el worker;
 *  [MIG039_RESTRICCIONES] una sola oficial activa, temporada existente y campeonato de la misma temporada;
 *  [MIG039_VUELTA_ATRAS]  rollback por nombre, tras la 041 y la 040: los torneos, el Elo y la clasificación conservan su temporada.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { seedDev, DEFAULT_RULESET_ID } from "./seeds/dev.js";
import { NAMED_ROLLBACK_ALLOWED, migrateNamed, rollbackNamed, rollbackOne } from "./migrations.js";
import { clearStandingsCache, getStandings } from "../services/standings.js";
import { activeSeasonId, tournamentCompetition, V1_SEASON_ID } from "../../../tournament-worker/src/season.js";
import { recomputeSeasonStandings } from "../../../tournament-worker/src/standings.js";
import { createBots, type TestBot } from "../../../tournament-worker/src/testing/fixtures.js";

const NAME = "039_seasons";
let h: TestDbHandle;
let bots: TestBot[];
let finished: string;

const refused = (p: PromiseLike<unknown>) =>
  Promise.resolve(p).then(
    () => "admitido",
    (e: { code?: string }) => e.code,
  );
const newTournament = async (extra: Record<string, unknown> = {}) =>
  (
    await h
      .db("tournaments")
      .insert({ name: "t", format: "league", mode: "deathmatch", ruleset_id: DEFAULT_RULESET_ID, ...extra })
      .returning("id")
  )[0].id as string;
async function ranking() {
  clearStandingsCache();
  return (await getStandings(h.db, V1_SEASON_ID, "deathmatch")).standings;
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  bots = await createBots(h.db, 2, "m039");
  // Una base de la V1: sin la 039, con un torneo jugado, otro abierto y su clasificación.
  // La 041 y la 040 usan sus tablas: con ellas aplicadas se niega.
  await expect(rollbackNamed(h.db, NAME)).rejects.toThrow("041_scoped_ratings, 040_rule_templates");
  for (const n of ["045_champion_review", "041_scoped_ratings", "040_rule_templates", NAME])
    await rollbackNamed(h.db, n);
  finished = await newTournament({ state: "finished", created_at: new Date("2026-11-01T10:00:00Z") });
  await newTournament({ state: "open" });
  await newTournament({ state: "finished", season_id: "2025" });
  const [a, b] = bots;
  const pairing = JSON.stringify({ bracket: "main", home: a.botId, away: b.botId });
  const [m] = await h
    .db("matches")
    .insert({ tournament_id: finished, round: 1, slot: "S1", state: "finished", pairing, winner_bot_id: a.botId })
    .returning("id");
  const [battle] = await h
    .db("battles")
    .insert({
      tournament_id: finished,
      match_id: m.id,
      status: "finished",
      official: true,
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      map_id: "mvp-arena-01",
      map_version: 1,
      result: JSON.stringify({ winner: "A", score: { A: 1, B: 0 }, endReason: "completed" }),
    })
    .returning("id");
  for (const [bot, team, outcome, rating] of [
    [a, "A", "win", 1012],
    [b, "B", "loss", 988],
  ] as const) {
    const won = outcome === "win" ? 1 : 0;
    const row = { bot_id: bot.botId, season_id: V1_SEASON_ID, mode: "deathmatch" };
    await h.db("participants").insert({ battle_id: battle.id, bot_id: bot.botId, version: 1, team, outcome });
    await h.db("rating_events").insert({
      ...row,
      battle_id: battle.id,
      bot_version: 1,
      k: 24,
      rating_before: 1000,
      delta: rating - 1000,
      rating_after: rating,
    });
    await h.db("ratings").insert({ ...row, rating, wins: won, losses: 1 - won });
    await h.db("standings").insert({ ...row, rank: 2 - won, rating, wins: won, losses: 1 - won });
  }
}, 120_000);
afterAll(async () => {
  await h.stop();
});

describe("migración 039_seasons", () => {
  it("[MIG039_V1] nada cambia al desplegarla: misma temporada, oficial y activa, y el mismo ranking", async () => {
    const tables = ["tournaments", "matches", "battles", "rating_events", "ratings", "standings"];
    const dump = async () => Promise.all(tables.map((t) => h.db(t).select("*").orderByRaw("1, 2")));
    const before = await dump();
    const shown = await ranking();
    expect(shown.map((r) => [r.rank, r.botId, r.rating])).toEqual([
      [1, bots[0].botId, 1012],
      [2, bots[1].botId, 988],
    ]);
    await migrateNamed(h.db, NAME);

    expect(await activeSeasonId(h.db)).toBe(V1_SEASON_ID);
    expect(await h.db("seasons").where({ id: V1_SEASON_ID }).first()).toMatchObject({
      kind: "official",
      state: "active",
      starts_at: new Date("2026-11-01T10:00:00Z"),
      rules_summary: { initial: 1000, k: 24 },
    });
    // Otra temporada que ya existiera no aparece de pronto en el ranking oficial.
    expect(await h.db("seasons").where({ id: "2025" }).first()).toMatchObject({ kind: "test", state: "active" });
    // Ninguna fila anterior cambia; los torneos sólo ganan las columnas nuevas, con el valor de la V1.
    const after = await dump();
    after[0] = after[0].map(({ purpose, championship_id, stage, ...t }: Record<string, unknown>) => {
      expect([purpose, championship_id, stage]).toEqual(["official", null, null]);
      return t;
    });
    expect(after).toEqual(before);
    expect(await ranking()).toEqual(shown);
    await recomputeSeasonStandings(h.db, V1_SEASON_ID, "deathmatch");
    expect(await ranking()).toEqual(shown);
  });

  it("[MIG039_RESTRICCIONES] las que protegen la clasificación las impone la base de datos", async () => {
    const season = (id: string, extra: Record<string, unknown>) =>
      refused(h.db("seasons").insert({ id, name: id, starts_at: new Date(), ...extra }));
    expect(await season("s-otra", { kind: "official", state: "active" })).toBe("23505");
    expect(await season("s-prueba", { kind: "test", state: "active" })).toBe("admitido");
    expect(await season("s-prueba-2", { kind: "test", state: "active" })).toBe("admitido");
    expect(await season("s-cerrada", { kind: "official", state: "closed" })).toBe("23514"); // sin fecha de cierre
    expect(await season("current", { kind: "test", state: "draft" })).toBe("23514");

    expect(await refused(newTournament({ season_id: "no-existe" }))).toBe("23503");
    expect(await refused(newTournament({ purpose: "amistoso" }))).toBe("23514");
    const [c] = await h
      .db("championships")
      .insert({ season_id: V1_SEASON_ID, name: "Copa", participant_kind: "bot" })
      .returning("id");
    const inCup = { championship_id: c.id, stage: 1 };
    expect(await refused(newTournament({ ...inCup, season_id: "s-prueba" }))).toBe("23503");
    expect(await refused(newTournament({ ...inCup, purpose: "friendly" }))).toBe("23514");
    expect(await refused(newTournament({ championship_id: c.id }))).toBe("23514");
    const id = await newTournament(inCup);
    expect(await refused(newTournament(inCup))).toBe("23505");
    expect(await tournamentCompetition(h.db, id)).toEqual({
      tournamentId: id,
      purpose: "official",
      seasonId: V1_SEASON_ID,
      championshipId: c.id,
      stage: 1,
    });
  });

  it("[MIG039_SIN_VUELTA] se niega si al reaplicarla reabriría temporadas o contarían amistosos", async () => {
    const t = await h.db("tournaments").where({ season_id: V1_SEASON_ID }).whereNull("championship_id").first("id");
    const v1 = h.db("seasons").where({ id: V1_SEASON_ID });
    const friendly = (purpose: string) => h.db("tournaments").where({ id: t.id }).update({ purpose });
    const refusal = () =>
      rollbackNamed(h.db, NAME).then(
        () => "deshecha",
        (e: Error) => e.message,
      );
    // Las de las pruebas anteriores: «2025», las de prueba y un campeonato.
    expect(await refusal()).toMatch(/ya no se puede revertir: hay 3 temporadas.* 0 torneos.* 1 campeonatos.*Restaura/);
    await h.db("tournaments").update({ championship_id: null, stage: null });
    await h.db("championships").delete();
    await h.db("tournaments").whereNot({ season_id: V1_SEASON_ID }).delete();
    await h.db("seasons").whereNot({ id: V1_SEASON_ID }).delete();

    await friendly("friendly");
    expect(await refusal()).toContain("1 torneos amistosos");
    await friendly("official");
    await v1.clone().update({ state: "closed", closed_at: new Date() });
    expect(await refusal()).toContain("1 temporadas");
    await v1.clone().update({ state: "active", closed_at: null, kind: "test" });
    expect(await refusal()).toContain("1 temporadas");
    // `rollback:1` llega a la 039 cuando es la última: la misma negativa.
    const later = await h.db("knex_migrations").where("name", ">", NAME);
    if (later.length === 0) await expect(rollbackOne(h.db)).rejects.toThrow("ya no se puede revertir");
    expect(await h.db.schema.hasTable("seasons")).toBe(true);
    await v1.clone().update({ kind: "official" });
  });

  it("[MIG039_VUELTA_ATRAS] se deshace por nombre sin tocar lo jugado, y se reaplica", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    const shown = await ranking();
    const seasons = () => h.db("tournaments").orderBy("id").select("id", "season_id", "state");
    const before = await seasons();
    await rollbackNamed(h.db, NAME);
    for (const t of ["seasons", "championships"]) expect(await h.db.schema.hasTable(t)).toBe(false);
    expect(await seasons()).toEqual(before);
    expect(await ranking()).toEqual(shown);
    await migrateNamed(h.db, NAME);
    expect(await seasons()).toEqual(before);
    expect(await activeSeasonId(h.db)).toBe(V1_SEASON_ID);
  });
});
