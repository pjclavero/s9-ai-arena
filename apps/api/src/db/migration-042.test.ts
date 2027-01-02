/**
 * v1x:D · Migración 042_lineups contra PostgreSQL REAL:
 *  [MIG042_APLICADA]     lo bloqueado no cambia, una alineación por ámbito y una plantilla por bot;
 *  [MIG042_SUPLENTES]    un suplente deja de serlo sin autorización o fuera del equipo, salvo tras el cierre;
 *  [MIG042_DATOS_V1]     un torneo de V1 no cambia ni gana filas, y se borra como antes;
 *  [MIG042_SIN_JUGAR]    no se deshace con batallas por jugar sin participantes;
 *  [MIG042_VUELTA_ATRAS] se deshace por nombre sin tocar inscripciones ni batallas, y se reaplica.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { createBots } from "../../../tournament-worker/src/testing/fixtures.js";
import { seedDev } from "./seeds/dev.js";
import { migrateNamed, NAMED_ROLLBACK_ALLOWED, rollbackNamed } from "./migrations.js";

const NAME = "042_lineups";
const TABLES = [
  "tournament_roster_policies",
  "tournament_reserves",
  "tournament_bot_versions",
  "match_lineup_windows",
  "team_lineups",
  "battle_lineups",
  "team_lineup_presets",
  "lineup_history",
];
let h: TestDbHandle;
let bots: string[];
let team: string;
let other: string;
let tournament: string;
let match: string;
let battle: string;

const code = (p: PromiseLike<unknown>) =>
  Promise.resolve(p).then(
    () => "admitido",
    (e: { code?: string }) => e.code,
  );
const lineup = (extra: Record<string, unknown> = {}) => ({
  tournament_id: tournament,
  team_id: team,
  match_id: match,
  starters: JSON.stringify([{ slot: 1, bot: { botId: bots[0], version: 1 } }]),
  ...extra,
});
const v1State = async () => ({
  tournaments: await h.db("tournaments").select("*"),
  entries: await h.db("entries").orderBy("bot_id").select("*"),
  battles: await h.db("battles").select("*"),
  participants: await h.db("participants").orderBy("bot_id").select("*"),
});

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  bots = (await createBots(h.db, 3, "mig042")).map((b) => b.botId);
}, 180_000);
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  const db = h.db;
  await db("battles").delete();
  await db("tournaments").delete();
  await db("teams").where("name", "like", "mig042%").delete();
  const { id: owner } = await db("users").orderBy("email").first("id");
  const ruleset = await db("rulesets").first("id");
  [{ id: team }, { id: other }] = await db("teams")
    .insert([
      { name: "mig042-a", captain_id: owner },
      { name: "mig042-b", captain_id: owner },
    ])
    .returning("id");
  [{ id: tournament }] = await db("tournaments")
    .insert({ name: "V1", format: "teams", mode: "team_deathmatch", ruleset_id: ruleset.id, state: "running" })
    .returning("id");
  await db("entries").insert([
    { tournament_id: tournament, bot_id: bots[0], version: 1, loadout_revision: 1, team_id: team, frozen: true },
    { tournament_id: tournament, bot_id: bots[1], version: 1, loadout_revision: 1, team_id: other, frozen: true },
  ]);
  [{ id: match }] = await db("matches").insert({ tournament_id: tournament, slot: "R1-M1" }).returning("id");
  const map = await db("map_versions").where({ state: "published" }).first();
  [{ id: battle }] = await db("battles")
    .insert({
      tournament_id: tournament,
      match_id: match,
      mode: "team_deathmatch",
      ruleset_id: ruleset.id,
      map_id: map.map_id,
      map_version: map.version,
      status: "scheduled",
    })
    .returning("id");
  await db("participants").insert([
    { battle_id: battle, bot_id: bots[0], version: 1, team: "A" },
    { battle_id: battle, bot_id: bots[1], version: 1, team: "B" },
  ]);
});

describe("migración 042_lineups", () => {
  it("[MIG042_APLICADA] lo bloqueado no cambia ni desde el propio código", async () => {
    const [{ id }] = await h.db("team_lineups").insert(lineup()).returning("id");
    const row = () => h.db("team_lineups").where({ id });
    expect(await code(row().update({ version: 2 }))).toBe("admitido");
    expect(await code(row().update({ state: "locked" }))).toBe("23514"); // sin instante ni resolución
    const locked = { state: "locked", locked_at: new Date(), resolution: JSON.stringify({ source: "chosen" }) };
    expect(await code(row().update(locked))).toBe("admitido");
    expect(await code(row().update({ starters: "[]" }))).toBe("23514");
    expect(await code(row().update({ state: "draft", locked_at: null, resolution: null }))).toBe("23514");
  });

  it("[MIG042_APLICADA] no hay formación elegida sin su copia, ni copia sin elegir", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const insert = (extra: object) => code(h.db("team_lineups").insert(lineup(extra as Record<string, unknown>)));
    expect(await insert({ formation_id: id })).toBe("23514");
    expect(await insert({ formation: "{}" })).toBe("23514");
    expect(await insert({ formation_id: id, formation: "{}" })).toBe("admitido");
  });

  it("[MIG042_APLICADA] una alineación por defecto, una por enfrentamiento y un bot en una sola plantilla", async () => {
    expect(await code(h.db("team_lineups").insert(lineup()))).toBe("admitido");
    expect(await code(h.db("team_lineups").insert(lineup()))).toBe("23505");
    expect(await code(h.db("team_lineups").insert(lineup({ match_id: null })))).toBe("admitido");
    expect(await code(h.db("team_lineups").insert(lineup({ match_id: null })))).toBe("23505");
    const reserve = { tournament_id: tournament, team_id: team, bot_id: bots[2], version: 1, position: 1 };
    expect(await code(h.db("tournament_reserves").insert(reserve))).toBe("admitido");
    expect(await code(h.db("tournament_reserves").insert({ ...reserve, team_id: other }))).toBe("23505");
    const at = (ms: number) => new Date(ms);
    const win = { match_id: match, tournament_id: tournament };
    const windows = () => h.db("match_lineup_windows");
    expect(await code(windows().insert({ ...win, starts_at: at(1000), lock_at: at(2000) }))).toBe("23514");
    expect(await code(windows().insert({ ...win, starts_at: at(2), lock_at: at(1), started_at: at(2) }))).toBe("23514");
  });

  it("[MIG042_SUPLENTES] siguen a la autorización de su dueño y a su equipo mientras está abierto", async () => {
    const db = h.db;
    const [{ owner_id: owner }] = await db("bots").where({ id: bots[2] }).select("owner_id");
    const key = { tournament_id: tournament, bot_id: bots[2] };
    const reserves = () => db("tournament_reserves").where(key).pluck("version");
    const register = async () => {
      await db("bots").where({ id: bots[2] }).update({ team_id: team });
      const consent = { ...key, team_id: team, version: 1, owner_id: owner };
      await db("team_entry_consents").insert(consent).onConflict(["tournament_id", "bot_id"]).merge();
      await db("tournament_reserves").insert({ ...key, team_id: team, version: 1, position: 1 });
    };
    await db("tournaments").where({ id: tournament }).update({ state: "open" });
    await register();
    await db("team_entry_consents").where(key).update({ owner_id: owner });
    expect(await reserves()).toEqual([1]);
    await db("team_entry_consents").where(key).delete();
    expect(await reserves()).toEqual([]);
    await register();
    await db("team_entry_consents").where(key).update({ team_id: other });
    expect(await reserves()).toEqual([]);
    await register();
    await db("bots").where({ id: bots[2] }).update({ team_id: null });
    expect(await reserves()).toEqual([]);
    await register();
    await db("tournaments").where({ id: tournament }).update({ state: "closed" });
    await db("bots").where({ id: bots[2] }).update({ team_id: null });
    expect(await reserves()).toEqual([1]);
  });

  it("[MIG042_DATOS_V1] el torneo de V1 no gana filas y se borra como antes", async () => {
    for (const t of TABLES) expect(await h.db(t).select("*"), t).toEqual([]);
    await h.db("team_lineups").insert(lineup());
    await h.db("lineup_history").insert({ tournament_id: tournament, team_id: team, action: "x" });
    await h.db("battles").delete();
    await h.db("tournaments").where({ id: tournament }).delete();
    for (const t of TABLES) expect(await h.db(t).select("*"), t).toEqual([]);
  });

  it("[MIG042_SIN_JUGAR] con batallas por jugar sin participantes se niega y no toca nada", async () => {
    const at = new Date();
    await h
      .db("match_lineup_windows")
      .insert({ match_id: match, tournament_id: tournament, starts_at: at, lock_at: at });
    await h.db("participants").where({ battle_id: battle }).delete();
    await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(/1 batallas de 1 torneos .*Espera a que terminen$/s);
    for (const t of TABLES) expect(await h.db.schema.hasTable(t), t).toBe(true);
    await h.db("tournaments").where({ id: tournament }).update({ state: "cancelled" });
    await rollbackNamed(h.db, NAME);
    await migrateNamed(h.db, NAME);
  });

  it("[MIG042_VUELTA_ATRAS] se deshace por nombre, V1 queda idéntico, y se reaplica", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    await h.db("team_lineups").insert(lineup());
    const before = await v1State();
    await rollbackNamed(h.db, NAME);
    for (const t of TABLES) expect(await h.db.schema.hasTable(t), t).toBe(false);
    const fn = await h.db.raw(
      "SELECT proname FROM pg_proc WHERE proname LIKE 'team_lineup_%' OR proname LIKE 'tournament_reserve_%'",
    );
    expect(fn.rows).toEqual([]);
    expect(await v1State()).toEqual(before);
    await migrateNamed(h.db, NAME);
    expect(await v1State()).toEqual(before);
    expect(await code(h.db("team_lineups").insert(lineup()))).toBe("admitido");
  });
});
