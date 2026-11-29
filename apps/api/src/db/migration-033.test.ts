/**
 * V1 ADM-8 · Migración 033_service_heartbeats contra PostgreSQL REAL, y el escritor del latido del worker:
 *  1. aplicada detrás de la 029 (030-032 reservadas por PR abiertos), con su tabla;
 *  2. CHECK cerrado del servicio y del formato del commit (sin hostname, pid ni texto libre);
 *  3. ROLLBACK POR NOMBRE y reaplicación;
 *  4. el latido del worker hace upsert de una sola fila con `now()` de la BD y NO lanza si la BD falla.
 * Mutantes en scripts/adm8-mutants.py (MIG033_*, HB_*).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import knex from "knex";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { MIGRATIONS, migrateNamed, NAMED_ROLLBACK_ALLOWED, rollbackNamed } from "./migrations.js";
import { makeDbHeartbeat, sanitizeCommit } from "../../../tournament-worker/src/service-heartbeat.js";

let h: TestDbHandle;
const NAME = "033_service_heartbeats";

const tables = async () =>
  (await h.db.raw(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).rows.map(
    (r: { tablename: string }) => r.tablename,
  );

beforeAll(async () => {
  h = await startTestDb();
}, 120_000);
afterAll(async () => {
  await h.stop();
});

describe("migración 033_service_heartbeats", () => {
  it("MIG033_APLICADA: aplicada detrás de la 029, con su tabla, y revertible por nombre", async () => {
    const names = MIGRATIONS.map((m) => m.name);
    expect(names[names.indexOf(NAME) - 1]).toBe("029_battle_admin_cancel");
    const applied = (await h.db("knex_migrations").select("name")).map((r: { name: string }) => r.name);
    expect(applied).toContain(NAME);
    expect(await tables()).toContain("service_heartbeats");
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
  });

  it("MIG033_CHECK: sólo servicios conocidos y commits con formato de build", async () => {
    await h.db("service_heartbeats").delete();
    await expect(h.db("service_heartbeats").insert({ service: "otro-host-interno" })).rejects.toThrow(/check/i);
    await expect(
      h.db("service_heartbeats").insert({ service: "tournament-worker", build_commit: "abc /srv/x" }),
    ).rejects.toThrow(/check/i);
    await h.db("service_heartbeats").insert({ service: "tournament-worker", build_commit: "0123abc" });
    await h.db("service_heartbeats").delete();
  });

  it("MIG033_VUELTA_ATRAS: rollback por nombre quita la tabla y se puede volver a aplicar", async () => {
    await rollbackNamed(h.db, NAME);
    expect(await tables()).not.toContain("service_heartbeats");
    await migrateNamed(h.db, NAME);
    expect(await tables()).toContain("service_heartbeats");
  });
});

describe("latido del worker en la BD", () => {
  it("HB_UPSERT: una sola fila, hora de la BD, commit saneado", async () => {
    await h.db("service_heartbeats").delete();
    const logs: string[] = [];
    const beat = makeDbHeartbeat({ db: h.db, commit: "deadbeef1234", log: (m) => logs.push(m) });
    expect(await beat()).toBe(true);
    await h.db("service_heartbeats").update({ beat_at: new Date(Date.now() - 3600_000) });
    expect(await beat()).toBe(true);
    const rows = await h.db("service_heartbeats").select();
    expect(rows).toHaveLength(1);
    expect(rows[0].service).toBe("tournament-worker");
    expect(rows[0].build_commit).toBe("deadbeef1234");
    expect(Date.now() - new Date(rows[0].beat_at).getTime()).toBeLessThan(60_000);
    expect(logs).toEqual([]);
    expect(sanitizeCommit("unknown")).toBeNull();
    expect(sanitizeCommit("a b")).toBeNull();
  });

  it("HB_NO_LANZA: con la BD inaccesible devuelve false, registra UNA vez y no rechaza", async () => {
    const dead = knex({
      client: "pg",
      connection: "postgres://nadie:nada@127.0.0.1:1/arena",
      acquireConnectionTimeout: 1000,
      pool: { min: 0, max: 1 },
    });
    try {
      const logs: string[] = [];
      const beat = makeDbHeartbeat({ db: dead, commit: "x", log: (m) => logs.push(m) });
      expect(await beat()).toBe(false);
      expect(await beat()).toBe(false);
      expect(logs).toEqual(["service_heartbeat_error"]);
    } finally {
      await dead.destroy();
    }
  });
});
