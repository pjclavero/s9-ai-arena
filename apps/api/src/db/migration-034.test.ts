/**
 * V1 MOD-WEB · Migración 034_moderation_content contra PostgreSQL REAL:
 *  1. aplicada (número reservado: 030-033 son de otros carriles abiertos);
 *  2. columnas nuevas y nullable, con sus CHECK (`suspended_from` sólo estados suspendibles; un mapa sólo se retira
 *     publicado);
 *  3. ROLLBACK POR NOMBRE: quita las columnas sin tocar el estado de ninguna versión (una suspendida sigue
 *     suspendida) y se puede volver a aplicar.
 * Mutantes en scripts/mod-sessions-mutants.py (MIG034_*).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { seedDev, DEV_USERS } from "./seeds/dev.js";
import { MIGRATIONS, migrateNamed, NAMED_ROLLBACK_ALLOWED, rollbackNamed } from "./migrations.js";

let h: TestDbHandle;
const NAME = "034_moderation_content";

async function columns(table: string): Promise<string[]> {
  const r = await h.db.raw(`SELECT column_name FROM information_schema.columns WHERE table_name = ?`, [table]);
  return r.rows.map((x: { column_name: string }) => x.column_name);
}
async function mkVersion(state: string, suspendedFrom: string | null = null): Promise<string> {
  const owner = (await h.db("users").where({ email: DEV_USERS.developer }).first()).id;
  const [bot] = await h
    .db("bots")
    .insert({ name: `m034-${Math.random()}`, owner_id: owner })
    .returning("id");
  await h.db("bot_loadouts").insert({
    bot_id: bot.id,
    revision: 1,
    catalog_version: "mvp@1",
    chassis: "chassis.medium@2",
    modules: JSON.stringify([]),
    summary: JSON.stringify({}),
  });
  await h.db("bot_versions").insert({
    bot_id: bot.id,
    version: 1,
    state,
    runtime: "python",
    loadout_revision: 1,
    code_public: false,
    ...(suspendedFrom ? { suspended_from: suspendedFrom } : {}),
  });
  return bot.id as string;
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
}, 120_000);
afterAll(async () => {
  await h.stop();
});

describe("migración 034_moderation_content", () => {
  it("MIG034_APLICADA: aplicada, con las columnas nuevas", async () => {
    expect(MIGRATIONS.map((m) => m.name)).toContain(NAME);
    const applied = (await h.db("knex_migrations").select("name")).map((r: { name: string }) => r.name);
    expect(applied).toContain(NAME);
    expect(await columns("bot_versions")).toContain("suspended_from");
    expect(await columns("map_versions")).toEqual(expect.arrayContaining(["retired_at", "retired_reason"]));
    expect(await columns("catalog_versions")).toContain("retired_at");
  });

  it("MIG034_CHECKS: suspended_from sólo admite estados suspendibles; sólo se retira un mapa publicado", async () => {
    expect(await mkVersion("suspended", "published")).toBeTruthy();
    await expect(mkVersion("suspended", "retired")).rejects.toThrow(/check/i);
    const row = await h.db("map_versions").where({ map_id: "mvp-arena-01", version: 1 }).first();
    await expect(
      h.db("map_versions").insert({
        ...row,
        version: 77,
        state: "draft",
        retired_at: new Date(),
        content: JSON.stringify(row.content),
        supported_modes: JSON.stringify(row.supported_modes),
      }),
    ).rejects.toThrow(/map_versions_retired_published/);
  });

  it("MIG034_VUELTA_ATRAS: rollback por nombre quita las columnas y no cambia el estado de nada", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    const botId = await mkVersion("suspended", "frozen");
    await rollbackNamed(h.db, NAME);
    try {
      expect(await columns("bot_versions")).not.toContain("suspended_from");
      expect(await columns("map_versions")).not.toContain("retired_at");
      expect(await columns("catalog_versions")).not.toContain("retired_at");
      expect((await h.db("bot_versions").where({ bot_id: botId }).first()).state).toBe("suspended");
    } finally {
      await migrateNamed(h.db, NAME);
    }
    expect(await columns("bot_versions")).toContain("suspended_from");
  });
});
