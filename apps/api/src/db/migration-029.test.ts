/**
 * V1 ADM-4 · Migración 029_battle_admin_cancel contra PostgreSQL REAL:
 *  1. aplicada detrás de la 026 (#350; huecos 027 y 028 reservados por PR abiertos);
 *  2. `battles.failure_kind` admite `cancelled` y sigue rechazando valores fuera de la lista;
 *  3. índice `jobs_status_created_idx`;
 *  4. ROLLBACK POR NOMBRE: las canceladas pasan a `infrastructure` (siguen `failed`), vuelve el CHECK original y se
 *     puede volver a aplicar.
 * Mutantes en scripts/adm4-mutants.py (MIG029_*).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { seedDev } from "./seeds/dev.js";
import { MIGRATIONS, migrateNamed, NAMED_ROLLBACK_ALLOWED, rollbackNamed } from "./migrations.js";

let h: TestDbHandle;
const NAME = "029_battle_admin_cancel";

async function battle(failureKind: string, status = "failed"): Promise<string> {
  const [b] = await h
    .db("battles")
    .insert({
      status,
      failure_kind: failureKind,
      official: false,
      mode: "deathmatch",
      map_id: "mvp-arena-01",
      map_version: 1,
    })
    .returning("id");
  return b.id as string;
}
async function indexes(): Promise<string[]> {
  const r = await h.db.raw(`SELECT indexname FROM pg_indexes WHERE tablename = 'jobs'`);
  return r.rows.map((x: { indexname: string }) => x.indexname);
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
}, 120_000);
afterAll(async () => {
  await h.stop();
});

describe("migración 029_battle_admin_cancel", () => {
  it("MIG029_APLICADA: está aplicada, detrás de la 026 (#350), con su índice de la cola", async () => {
    const names = MIGRATIONS.map((m) => m.name);
    expect(names[names.indexOf(NAME) - 1]).toBe("026_tournament_invitations");
    const applied = (await h.db("knex_migrations").select("name")).map((r: { name: string }) => r.name);
    expect(applied).toContain(NAME);
    expect(await indexes()).toContain("jobs_status_created_idx");
  });

  it("MIG029_CANCELLED_ADMITIDO: failure_kind admite cancelled y sigue cerrado", async () => {
    const id = await battle("cancelled");
    expect((await h.db("battles").where({ id }).first()).failure_kind).toBe("cancelled");
    await expect(battle("inventado")).rejects.toThrow(/battles_failure_kind_check/);
  });

  it("MIG029_VUELTA_ATRAS: rollback por nombre ⇒ canceladas a infrastructure (siguen failed) y CHECK original", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    const id = await battle("cancelled");
    await rollbackNamed(h.db, NAME);
    try {
      const row = await h.db("battles").where({ id }).first();
      expect(row.status).toBe("failed");
      expect(row.failure_kind).toBe("infrastructure");
      expect(row.result).toBeNull();
      await expect(battle("cancelled")).rejects.toThrow(/battles_failure_kind_check/);
      expect(await indexes()).not.toContain("jobs_status_created_idx");
    } finally {
      await migrateNamed(h.db, NAME);
    }
    expect(await battle("cancelled")).toBeTruthy();
  });
});
