/**
 * V1 REPLAYS PR-3 · Migración 024_replay_artifacts contra PostgreSQL REAL:
 *  1. aplicada (la 023 la reserva ADM-1 #334, que se integra antes; el hueco no rompe knex);
 *  2. invariantes: estado y clase cerrados, sha256 hex de 64, bytes > 0, vista toda-o-nada,
 *     una fila por batalla y borrado en cascada con la batalla;
 *  3. ROLLBACK POR NOMBRE: se va sólo su tabla y se puede volver a aplicar.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { seedDev } from "./seeds/dev.js";
import { MIGRATIONS, migrateNamed, NAMED_ROLLBACK_ALLOWED, rollbackNamed } from "./migrations.js";

let h: TestDbHandle;
const NAME = "024_replay_artifacts";
const SHA = "a".repeat(64);

async function tables(): Promise<string[]> {
  const r = await h.db.raw(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
  return r.rows.map((x: { tablename: string }) => x.tablename);
}

async function battle(): Promise<string> {
  const [b] = await h
    .db("battles")
    .insert({ status: "finished", official: false, mode: "deathmatch", map_id: "mvp-arena-01", map_version: 1 })
    .returning("id");
  return b.id as string;
}

const row = (battleId: string, extra: Record<string, unknown> = {}) => ({
  battle_id: battleId,
  class: "practice",
  attempt: 1,
  owner: "w:j:1",
  recipe_path: `/r/${battleId}.1.s9r`,
  recipe_sha256: SHA,
  recipe_bytes: 100,
  view_path: `/r/${battleId}.1.s9v`,
  view_sha256: SHA,
  view_bytes: 200,
  chain_hash: "c",
  ticks: 600,
  ...extra,
});

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
}, 120_000);
afterAll(async () => {
  await h.stop();
});

describe("migración 024_replay_artifacts", () => {
  it("está aplicada y va justo detrás de la 023 (ADM-1)", async () => {
    const names = MIGRATIONS.map((m) => m.name);
    expect(names).toContain(NAME);
    expect(names[names.indexOf(NAME) - 1]).toBe("023_system_settings_operations");
    expect(await tables()).toContain("replay_artifacts");
  });

  it("invariantes: estado/clase cerrados, sha hex, bytes > 0, vista toda-o-nada, PK por batalla y cascada", async () => {
    const id = await battle();
    await h.db("replay_artifacts").insert(row(id));
    const got = await h.db("replay_artifacts").where({ battle_id: id }).first();
    expect(got.state).toBe("published");
    expect(got.truncated).toBe(false);
    expect(got.stats_state).toBe("pending");
    expect(got.protected).toBe(false);
    await expect(h.db("replay_artifacts").insert(row(id))).rejects.toMatchObject({ code: "23505" });
    const bad: Record<string, unknown>[] = [
      { state: "deleted" },
      { class: "friendly" },
      { recipe_sha256: "XYZ" },
      { recipe_bytes: 0 },
      { view_sha256: "b".repeat(63) },
      { view_path: null }, // vista a medias
      { attempt: -1 },
      { stats_state: "done" },
    ];
    for (const extra of bad) {
      const other = await battle();
      await expect(h.db("replay_artifacts").insert(row(other, extra)), JSON.stringify(extra)).rejects.toMatchObject({
        code: "23514",
      });
    }
    // Nivel ligero (sin vista): válido si los tres campos de la vista son NULL.
    const light = await battle();
    await h.db("replay_artifacts").insert(row(light, { view_path: null, view_sha256: null, view_bytes: null }));
    await h.db("battles").where({ id }).delete();
    expect(await h.db("replay_artifacts").where({ battle_id: id })).toHaveLength(0);
  });

  // V1 deploy-prep (R-09) · con la 028 aplicada (añade `replay_artifacts.trash_moved_at`), revertir la 024 por nombre
  // se la llevaba por delante y la 028 seguía figurando como aplicada. Ahora se rechaza; la vuelta atrás por nombre va
  // de la más nueva a la más antigua (028 → 024) y, al reaplicarlas, la columna de la 028 vuelve.
  it("[R09-024-rechazo-real] con la 028 aplicada, rollback:name de la 024 se RECHAZA y no toca la tabla", async () => {
    const applied = async () => (await h.db("knex_migrations").select("name")).map((r: { name: string }) => r.name);
    expect(await applied()).toContain("028_replay_janitor");
    await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(/no se puede revertir por nombre mientras esté aplicada/);
    expect(await tables()).toContain("replay_artifacts");
    expect(await h.db.schema.hasColumn("replay_artifacts", "trash_moved_at")).toBe(true);
    expect(await applied()).toContain(NAME);
  });

  it("rollback por nombre quita sólo su tabla y se puede volver a aplicar", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    const before = (await tables())
      .filter((t) => !["replay_artifacts", "replay_janitor_state", "replay_cleanup_plans"].includes(t))
      .sort();
    // Dependientes de la 024 (NAMED_ROLLBACK_DEPENDENTS), de la más nueva a la más antigua: la 030 (PR-7) y la 028.
    await rollbackNamed(h.db, "030_replay_admin_actions");
    await rollbackNamed(h.db, "028_replay_janitor");
    await rollbackNamed(h.db, NAME);
    expect((await tables()).sort()).toEqual(before);
    await migrateNamed(h.db, NAME);
    await migrateNamed(h.db, "028_replay_janitor");
    await migrateNamed(h.db, "030_replay_admin_actions");
    expect(await tables()).toContain("replay_artifacts");
    expect(await h.db.schema.hasColumn("replay_artifacts", "purge_requested_at")).toBe(true);
    expect(await h.db.schema.hasColumn("replay_artifacts", "trash_moved_at")).toBe(true);
  });
});
