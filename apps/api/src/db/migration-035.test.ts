/**
 * V1 ADM-7 · Migración 035_maintenance_reset contra PostgreSQL REAL:
 *  [MIG035_CADUCIDAD]   sólo el mantenimiento MANUAL puede caducar, y nunca antes de empezar;
 *  [MIG035_TIPO]        admin_operations.kind admite `maintenance.reset_v1` y sigue cerrado;
 *  [MIG035_VUELTA_ATRAS] rollback por nombre (borra las órdenes de reset y la columna) y se reaplica.
 * Mutantes en scripts/adm7-mutants.py.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { seedDev } from "./seeds/dev.js";
import { NAMED_ROLLBACK_ALLOWED, NAMED_ROLLBACK_DEPENDENTS, migrateNamed, rollbackNamed } from "./migrations.js";

let h: TestDbHandle;
const NAME = "035_maintenance_reset";

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
}, 120_000);
afterAll(async () => {
  await h.stop();
});

const off = { active: false, reason: null, operation_id: null, started_at: null, expires_at: null };

describe("migración 035_maintenance_reset", () => {
  it("[MIG035_CADUCIDAD] sólo el manual caduca, y después de empezar", async () => {
    await h.db("maintenance_state").update({
      active: true,
      reason: "manual",
      started_at: h.db.fn.now(),
      expires_at: h.db.raw("now() + interval '1 hour'"),
    });
    expect((await h.db("maintenance_state").first()).expires_at).not.toBeNull();
    await expect(
      h.db("maintenance_state").update({ expires_at: h.db.raw("started_at - interval '1 second'") }),
    ).rejects.toThrow(/maintenance_state_expiry_check/);
    await expect(
      h.db("maintenance_state").update({
        reason: "restore",
        operation_id: "00000000-0000-4000-8000-000000000001",
      }),
    ).rejects.toThrow(/maintenance_state_expiry_check/);
    await h.db("maintenance_state").update(off);
  });

  it("[MIG035_TIPO] admin_operations.kind admite maintenance.reset_v1 y sigue cerrado", async () => {
    const [r] = await h
      .db("admin_operations")
      .insert({ kind: "maintenance.reset_v1", status: "awaiting_confirmation" })
      .returning("id");
    await h.db("admin_operations").where({ id: r.id }).update({ status: "cancelled" });
    await expect(h.db("admin_operations").insert({ kind: "maintenance.wipe", status: "pending" })).rejects.toThrow(
      /admin_operations_kind_check/,
    );
  });

  it("[MIG035_VUELTA_ATRAS] rollback por nombre y reaplicación", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    expect(NAMED_ROLLBACK_DEPENDENTS["031_backup_admin"]).toEqual(["035_maintenance_reset"]);
    await rollbackNamed(h.db, NAME);
    expect(await h.db.schema.hasColumn("maintenance_state", "expires_at")).toBe(false);
    expect(await h.db("admin_operations").where({ kind: "maintenance.reset_v1" })).toHaveLength(0);
    await expect(h.db("admin_operations").insert({ kind: "maintenance.reset_v1", status: "pending" })).rejects.toThrow(
      /admin_operations_kind_check/,
    );
    // Las copias de ADM-6 siguen admitidas.
    const [b] = await h.db("admin_operations").insert({ kind: "backup.run", status: "pending" }).returning("id");
    await h.db("admin_operations").where({ id: b.id }).update({ status: "cancelled" });
    await migrateNamed(h.db, NAME);
    expect(await h.db.schema.hasColumn("maintenance_state", "expires_at")).toBe(true);
  });
});
