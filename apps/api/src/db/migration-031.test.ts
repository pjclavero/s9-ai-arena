/**
 * V1 ADM-6 · Migración 031_backup_admin contra PostgreSQL REAL:
 *  [MIG031_APLICADA]   aplicada, con una fila en maintenance_state (inactiva) y en backup_executor_state;
 *  [MIG031_TIPOS]      admin_operations.kind admite los cuatro tipos de copias y sigue cerrado;
 *  [MIG031_COHERENCIA] el mantenimiento activo exige motivo y fecha; una orden ligada sólo con motivo `restore`;
 *  [MIG031_VUELTA_ATRAS] vuelta atrás en orden tras la 035 (sale del mantenimiento, borra las órdenes de copias) y se reaplica.
 * Mutantes en scripts/adm6-mutants.py.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { seedDev } from "./seeds/dev.js";
import { MIGRATIONS, NAMED_ROLLBACK_ALLOWED, migrateToLatest, rollbackLast, rollbackNamed } from "./migrations.js";

let h: TestDbHandle;
const NAME = "031_backup_admin";

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
}, 120_000);
afterAll(async () => {
  await h.stop();
});

describe("migración 031_backup_admin", () => {
  it("[MIG031_APLICADA] tablas de una fila: mantenimiento inactivo y estado del ejecutor vacío", async () => {
    const m = await h.db("maintenance_state");
    expect(m).toHaveLength(1);
    expect(m[0].active).toBe(false);
    const st = await h.db("backup_executor_state");
    expect(st).toHaveLength(1);
    expect(st[0].snapshots).toEqual([]);
    await expect(h.db("maintenance_state").insert({ id: false })).rejects.toThrow();
  });

  it("[MIG031_TIPOS] admin_operations.kind admite los tipos de copias y sigue cerrado", async () => {
    for (const kind of ["backup.run", "backup.verify", "restore.rehearsal", "restore.live"]) {
      const [r] = await h.db("admin_operations").insert({ kind, status: "pending" }).returning("id");
      await h.db("admin_operations").where({ id: r.id }).update({ status: "cancelled" });
    }
    await expect(h.db("admin_operations").insert({ kind: "shell.exec", status: "pending" })).rejects.toThrow(
      /admin_operations_kind_check/,
    );
  });

  it("[MIG031_COHERENCIA] el mantenimiento activo exige motivo y fecha; ligar una orden sólo con motivo restore", async () => {
    await expect(h.db("maintenance_state").update({ active: true })).rejects.toThrow();
    await expect(
      h.db("maintenance_state").update({
        active: true,
        reason: "manual",
        started_at: h.db.fn.now(),
        operation_id: "00000000-0000-4000-8000-000000000001",
      }),
    ).rejects.toThrow();
    await h.db("maintenance_state").update({ active: true, reason: "manual", started_at: h.db.fn.now() });
    expect((await h.db("maintenance_state").first()).active).toBe(true);
  });

  // V1 ADM-7 · con la 035 (que reescribe el CHECK de `kind` y amplía maintenance_state) la 031 ya no se revierte por
  // nombre: se revierte EN ORDEN (035 → 031) con rollback:1, con las mismas comprobaciones de su vuelta atrás.
  it("[MIG031_VUELTA_ATRAS] vuelta atrás en orden (035 → 031) y reaplicación; por nombre se rechaza", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).not.toContain(NAME);
    await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(/no se puede revertir por nombre/);
    expect(MIGRATIONS.map((m) => m.name).slice(-2)).toEqual([NAME, "035_maintenance_reset"]);
    await rollbackLast(h.db);
    await rollbackLast(h.db);
    expect(await h.db.schema.hasTable("maintenance_state")).toBe(false);
    await expect(h.db("admin_operations").insert({ kind: "backup.run", status: "pending" })).rejects.toThrow();
    expect(await h.db("admin_operations").whereIn("kind", ["backup.run", "restore.live"])).toHaveLength(0);
    await migrateToLatest(h.db);
    expect((await h.db("maintenance_state").first()).active).toBe(false);
  });
});
