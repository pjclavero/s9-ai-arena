/**
 * MB-201 · Migración 044_bot_memory contra PostgreSQL REAL:
 *  [MIG044_DATOS_V1]     sobre una base de V1 con torneo y batalla: no cambia nada suyo y la memoria nace apagada;
 *  [MIG044_APLICADA]     restricciones que protegen el aislamiento y la idempotencia;
 *  [MIG044_VUELTA_ATRAS] con algo aprendido se niega; sin nada, se deshace sin tocar lo jugado, y se reaplica.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { parsePolicy } from "../../../../packages/competition/memory.js";
import { NAMED_ROLLBACK_ALLOWED, migrateNamed, rollbackNamed, rollbackOne } from "./migrations.js";

let h: TestDbHandle;
const NAME = "044_bot_memory";
/** Las posteriores, de la última a la primera. */
const NEXT = ["047_tournament_limits", "046_trial_catalog", "045_champion_review"];
const ids: Record<"user" | "bot" | "team" | "tournament" | "battle", string> = {} as never;

const result = (q: Promise<unknown>) =>
  q.then(
    () => "admitido",
    (e: { code?: string }) => e.code,
  );
const v1State = async () => ({
  tournaments: await h.db("tournaments").select(),
  battles: await h.db("battles").select(),
  participants: await h.db("participants").select(),
  bots: await h.db("bots").select(),
});

beforeAll(async () => {
  h = await startTestDb();
  await rollbackNamed(h.db, NAME);
  const one = async (t: string, row: object) => (await h.db(t).insert(row).returning("id"))[0].id as string;
  ids.user = await one("users", { email: "u@example.test", password_hash: "x", display_name: "U" });
  ids.team = await one("teams", { name: "Equipo", captain_id: ids.user });
  await h.db("rulesets").insert({ id: "r", name: "R", budget_credits: 1000 }).onConflict("id").ignore();
  await h.db("maps").insert({ id: "m", name: "M" });
  await h.db("map_versions").insert({ map_id: "m", version: 1, content: "{}" });
  await h.db("catalog_versions").insert({ catalog_version: "c", module_count: 0 });
  ids.bot = await one("bots", { name: "b", owner_id: ids.user });
  await h
    .db("bot_loadouts")
    .insert({ bot_id: ids.bot, revision: 1, catalog_version: "c", chassis: "x", modules: "[]" });
  await h.db("bot_versions").insert({ bot_id: ids.bot, version: 1, runtime: "python", loadout_revision: 1 });
  ids.tournament = await one("tournaments", {
    name: "V1",
    format: "league",
    mode: "deathmatch",
    ruleset_id: "r",
    state: "running",
  });
  ids.battle = await one("battles", {
    tournament_id: ids.tournament,
    status: "finished",
    official: true,
    mode: "deathmatch",
    map_id: "m",
    map_version: 1,
  });
  await h.db("participants").insert({ battle_id: ids.battle, bot_id: ids.bot, version: 1, team: "A", outcome: "win" });
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

const space = (extra: object = {}) => ({
  scope: "bot_version",
  subject_id: `${ids.bot}@1`,
  context: `official:${ids.tournament}`,
  owner_id: ids.user,
  bot_id: ids.bot,
  bot_version: 1,
  ...extra,
});
const snapshot = (space_id: string, extra: object = {}) => ({
  space_id,
  n: 1,
  kind: "battle",
  memory_schema: "v1",
  data: Buffer.from("x"),
  ops: Buffer.from("x"),
  bytes: 2,
  stored_bytes: 1,
  sha256: "a".repeat(64),
  battle_id: ids.battle,
  ...extra,
});

const teamSpace = (team_id: string, context: string, extra: object = {}) => ({
  scope: "team",
  subject_id: team_id,
  team_id,
  context,
  owner_id: ids.user,
  ...extra,
});

describe("migración 044_bot_memory", () => {
  it("[MIG044_DATOS_V1] no cambia nada de V1 y la memoria nace apagada en prácticas y torneos", async () => {
    const before = await v1State();
    await migrateNamed(h.db, NAME);
    expect(await v1State()).toEqual(before);
    const [settings] = await h.db("memory_settings").select();
    // Lo sembrado es la política por defecto del código, completa.
    expect(settings.practice).toEqual(parsePolicy({}));
    expect(settings.practice.enabled).toBe(false);
    expect(await h.db("memory_tournament_policies").select()).toEqual([]);
    expect(await result(h.db("memory_settings").insert({ id: false, practice: "{}", account_max_bytes: 1 }))).toBe(
      "23514",
    );
  });

  it("[MIG044_APLICADA] un espacio por sujeto y contexto, y una instantánea por batalla y espacio", async () => {
    const [{ id }] = await h.db("memory_spaces").insert(space()).returning("id");
    expect(await result(h.db("memory_spaces").insert(space()))).toBe("23505");
    for (const bad of [
      { context: "otro" },
      { context: `practice:${ids.user}`, subject_id: "otro@1" },
      { context: `practice:${ids.user}`, team_id: ids.team },
      { context: `practice:${ids.user}`, in_practice: true },
      { context: `branch:${ids.user}` },
      { context: `practice:${ids.user}`, name: "x" },
    ]) {
      expect(await result(h.db("memory_spaces").insert(space(bad))), JSON.stringify(bad)).toBe("23514");
    }
    expect(await result(h.db("memory_snapshots").insert(snapshot(id)))).toBe("admitido");
    expect(await result(h.db("memory_snapshots").insert(snapshot(id, { n: 2 })))).toBe("23505");
    for (const bad of [
      { n: 2, battle_id: null },
      { n: 2, kind: "import" },
      { n: 2, battle_id: ids.bot, sha256: "x" },
      { n: 2, battle_id: ids.bot, bytes: 131_073 },
      { n: 2, battle_id: ids.bot, memory_schema: "con espacio" },
    ]) {
      expect(await result(h.db("memory_snapshots").insert(snapshot(id, bad))), JSON.stringify(bad)).toBe("23514");
    }
  });

  it("[MIG044_EQUIPO_BORRADO] borrar un equipo no borra nada de lo guardado, tampoco lo protegido de otra cuenta", async () => {
    const [team] = await h.db("teams").insert({ name: "Se va", captain_id: ids.user }).returning("id");
    const [other] = await h
      .db("users")
      .insert({ email: "o@example.test", password_hash: "x", display_name: "O" })
      .returning("id");
    for (const row of [
      teamSpace(team.id, `branch:${ids.bot}`, { owner_id: other.id, name: "M-A", in_practice: true }),
      teamSpace(team.id, `practice:${other.id}`, { owner_id: other.id }),
      teamSpace(team.id, `official:${ids.tournament}`),
    ]) {
      const [{ id }] = await h.db("memory_spaces").insert(row).returning("id");
      await h.db("memory_snapshots").insert(snapshot(id, { protected: true }));
    }
    expect(
      await result(
        h.db("memory_spaces").insert(teamSpace(ids.team, `branch:${ids.user}`, { name: "x", subject_id: team.id })),
      ),
    ).toBe("23514");
    await h.db("teams").where({ id: team.id }).delete();
    const left = await h
      .db("memory_spaces as s")
      .join("memory_snapshots as n", "n.space_id", "s.id")
      .where("s.subject_id", team.id);
    expect(left.map((r) => [r.team_id, r.protected])).toEqual(Array(3).fill([null, true]));
  });

  it("[MIG044_VUELTA_ATRAS] se deshace por nombre, lo jugado sigue, y se reaplica vacía y apagada", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    const before = await v1State();
    const learned = await h.db("memory_snapshots").select("id");
    expect(learned.length).toBeGreaterThan(0);
    await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(/memorias guardadas/);
    expect(await h.db("memory_snapshots").select("id")).toEqual(learned);
    await h.db("memory_snapshots").delete();
    await rollbackNamed(h.db, NAME);
    expect(await h.db.schema.hasTable("memory_spaces")).toBe(false);
    expect(await v1State()).toEqual(before);
    await migrateNamed(h.db, NAME);
    expect(await h.db("memory_snapshots").select()).toEqual([]);
    expect((await h.db("memory_settings").first()).practice.enabled).toBe(false);
  });

  it("[MIG044_ROLLBACK_1] `rollback:1` también se niega con algo aprendido, y sin nada la deshace", async () => {
    for (const name of NEXT) await rollbackNamed(h.db, name); // pasa a ser la última aplicada
    const [{ id }] = await h.db("memory_spaces").insert(space()).returning("id");
    await h.db("memory_snapshots").insert(snapshot(id));
    await expect(rollbackOne(h.db)).rejects.toThrow(/044_bot_memory ya no se puede revertir.*memorias guardadas/);
    expect(await h.db("memory_snapshots").pluck("space_id")).toEqual([id]);
    await h.db("memory_snapshots").delete();
    await rollbackOne(h.db);
    expect(await h.db.schema.hasTable("memory_spaces")).toBe(false);
    for (const name of [NAME, ...[...NEXT].reverse()]) await migrateNamed(h.db, name);
  });
});
