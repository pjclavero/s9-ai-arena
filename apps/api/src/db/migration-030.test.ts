/**
 * V1 REPLAYS PR-7 · Migración 030_replay_admin_actions contra PostgreSQL REAL:
 *  1. aplicada justo detrás de la 029 (#354), sin huecos;
 *  2. invariantes: una petición de restaurar o purgar sólo existe sobre un replay `trashed`, y nunca las dos a la vez;
 *  3. ROLLBACK POR NOMBRE: se van sólo sus columnas, el replay sigue en la papelera y se puede volver a aplicar.
 * Mutantes en apps/replay-service/scripts/replay-pr7-mutants.mjs (M-M30-*).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { MIGRATIONS, migrateNamed, NAMED_ROLLBACK_ALLOWED, rollbackNamed } from "./migrations.js";
import { seedDev } from "./seeds/dev.js";

let h: TestDbHandle;
const NAME = "030_replay_admin_actions";
const SHA = "e".repeat(64);
const COLS = ["restore_requested_at", "restore_requested_by", "purge_requested_at", "purge_requested_by"];

async function columns(): Promise<string[]> {
  const r = await h.db.raw(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'replay_artifacts' AND table_schema = 'public'`,
  );
  return r.rows.map((x: { column_name: string }) => x.column_name);
}

async function artifact(state: string): Promise<string> {
  const [b] = await h
    .db("battles")
    .insert({ status: "finished", official: false, mode: "deathmatch", map_id: "mvp-arena-01", map_version: 1 })
    .returning("id");
  await h.db("replay_artifacts").insert({
    battle_id: b.id,
    state,
    class: "practice",
    attempt: 1,
    owner: "t",
    recipe_path: `/data/replays/${b.id}.1.s9r`,
    recipe_sha256: SHA,
    recipe_bytes: 10,
    chain_hash: "c",
    ticks: 1,
  });
  return b.id as string;
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
}, 120_000);
afterAll(async () => {
  await h.stop();
});

describe("migración 030_replay_admin_actions", () => {
  it("[M30-aplicada] está aplicada, justo detrás de la 029, con sus cuatro columnas", async () => {
    const names = MIGRATIONS.map((m) => m.name);
    expect(names[names.indexOf(NAME) - 1]).toBe("029_battle_admin_cancel");
    const applied = (await h.db("knex_migrations").select("name")).map((r: { name: string }) => r.name);
    expect(applied).toContain(NAME);
    const cols = await columns();
    for (const c of COLS) expect(cols).toContain(c);
  });

  it("[M30-checks] una petición sólo sobre un replay en la papelera, y nunca restaurar y purgar a la vez", async () => {
    const pub = await artifact("published");
    await expect(
      h.db("replay_artifacts").where({ battle_id: pub }).update({ purge_requested_at: h.db.fn.now() }),
    ).rejects.toThrow(/replay_artifacts_requests_trashed_chk/);
    await expect(
      h.db("replay_artifacts").where({ battle_id: pub }).update({ restore_requested_at: h.db.fn.now() }),
    ).rejects.toThrow(/replay_artifacts_requests_trashed_chk/);
    const tr = await artifact("trashed");
    await h.db("replay_artifacts").where({ battle_id: tr }).update({ purge_requested_at: h.db.fn.now() });
    await expect(
      h.db("replay_artifacts").where({ battle_id: tr }).update({ restore_requested_at: h.db.fn.now() }),
    ).rejects.toThrow(/replay_artifacts_requests_exclusive_chk/);
    // Purgado con la petición aún puesta: el CHECK lo impide (el janitor la limpia en la misma sentencia).
    await expect(h.db("replay_artifacts").where({ battle_id: tr }).update({ state: "purged" })).rejects.toThrow(
      /replay_artifacts_requests_trashed_chk/,
    );
  });

  it("[M30-vuelta-atras] rollback por nombre: se van sus columnas, el replay sigue en la papelera y se reaplica", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    const tr = await artifact("trashed");
    await h.db("replay_artifacts").where({ battle_id: tr }).update({ restore_requested_at: h.db.fn.now() });
    await rollbackNamed(h.db, NAME);
    try {
      const cols = await columns();
      for (const c of COLS) expect(cols).not.toContain(c);
      expect((await h.db("replay_artifacts").where({ battle_id: tr }).first()).state).toBe("trashed");
    } finally {
      await migrateNamed(h.db, NAME);
    }
    for (const c of COLS) expect(await columns()).toContain(c);
  });
});
