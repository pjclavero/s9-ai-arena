/**
 * V1 REPLAYS PR-6 · Migración 028_replay_janitor contra PostgreSQL REAL:
 *  1. aplicada, detrás de la 024 (025-027 reservadas por PR abiertos: el hueco no rompe knex);
 *  2. invariantes: desenlace cerrado del janitor, hash hex de 64, lista como array JSON, caducidad posterior a la
 *     creación y consumo todo-o-nada (`consumed_at` ⇔ `result`);
 *  3. ROLLBACK POR NOMBRE: se van sólo sus dos tablas y se puede volver a aplicar.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { MIGRATIONS, migrateNamed, NAMED_ROLLBACK_ALLOWED, rollbackNamed } from "./migrations.js";
import { seedDev } from "./seeds/dev.js";

let h: TestDbHandle;
const NAME = "028_replay_janitor";
const SHA = "b".repeat(64);
const MINE = ["replay_janitor_state", "replay_cleanup_plans"];

async function tables(): Promise<string[]> {
  const r = await h.db.raw(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
  return r.rows.map((x: { tablename: string }) => x.tablename);
}

const plan = (extra: Record<string, unknown> = {}) => ({
  expires_at: h.db.raw("now() + interval '10 minutes'"),
  policy: JSON.stringify({ practiceDays: 30 }),
  policy_hash: SHA,
  battle_ids: JSON.stringify([]),
  ids_sha256: SHA,
  total: 0,
  bytes: 0,
  ...extra,
});

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
}, 120_000);
afterAll(async () => {
  await h.stop();
});

describe("migración 028_replay_janitor", () => {
  it("está aplicada, detrás de la 024, y crea sus dos tablas", async () => {
    const names = MIGRATIONS.map((m) => m.name);
    expect(names).toContain(NAME);
    expect(names[names.indexOf(NAME) - 1]).toBe("024_replay_artifacts");
    for (const t of MINE) expect(await tables()).toContain(t);
  });

  it("invariantes de replay_janitor_state y replay_cleanup_plans", async () => {
    await h.db("replay_janitor_state").insert({ owner: "a", last_outcome: "ok" });
    await expect(h.db("replay_janitor_state").insert({ owner: "b", last_outcome: "borrado" })).rejects.toMatchObject({
      code: "23514",
    });
    await expect(h.db("replay_janitor_state").insert({ owner: "" })).rejects.toMatchObject({ code: "23514" });
    await h.db("replay_cleanup_plans").insert(plan());
    const bad: Record<string, unknown>[] = [
      { policy_hash: "XYZ" },
      { ids_sha256: "c".repeat(63) },
      { battle_ids: JSON.stringify({ no: "array" }) },
      { total: -1 },
      { expires_at: h.db.raw("now() - interval '1 minute'") },
      { consumed_at: h.db.raw("now()") }, // consumido sin resultado
      { result: JSON.stringify({ trashed: 0 }) }, // resultado sin consumo
    ];
    for (const extra of bad) {
      await expect(h.db("replay_cleanup_plans").insert(plan(extra)), Object.keys(extra).join()).rejects.toMatchObject({
        code: "23514",
      });
    }
  });

  it("rollback por nombre quita sólo sus tablas y se puede volver a aplicar", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    const before = (await tables()).filter((t) => !MINE.includes(t)).sort();
    await rollbackNamed(h.db, NAME);
    expect((await tables()).sort()).toEqual(before);
    await migrateNamed(h.db, NAME);
    for (const t of MINE) expect(await tables()).toContain(t);
  });

  it("[M28-backfill] protege los oficiales ya publicados (por clase o por batalla) y añade trash_moved_at", async () => {
    await rollbackNamed(h.db, NAME);
    const mk = async (official: boolean, cls: string) => {
      const [b] = await h
        .db("battles")
        .insert({ status: "finished", official, mode: "deathmatch", map_id: "mvp-arena-01", map_version: 1 })
        .returning("id");
      await h.db("replay_artifacts").insert({
        battle_id: b.id,
        class: cls,
        attempt: 1,
        owner: "w",
        recipe_path: `/r/${b.id}.1.s9r`,
        recipe_sha256: SHA,
        recipe_bytes: 1,
        chain_hash: "c",
        ticks: 1,
      });
      return b.id as string;
    };
    const byClass = await mk(false, "official");
    const byBattle = await mk(true, "practice");
    const practice = await mk(false, "practice");
    await migrateNamed(h.db, NAME);
    const row = (id: string) => h.db("replay_artifacts").where({ battle_id: id }).first();
    expect(await row(byClass)).toMatchObject({ protected: true, protected_reason: "official", trash_moved_at: null });
    expect(await row(byBattle)).toMatchObject({ protected: true, protected_reason: "official" });
    expect((await row(practice)).protected).toBe(false);
  });
});
