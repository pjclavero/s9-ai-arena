/**
 * V1 ADM-8 · Migración 033_service_heartbeats contra PostgreSQL REAL, y el escritor del latido del worker:
 *  1. aplicada detrás de la 031 (la 032 es un hueco permanente), con su tabla;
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
  it("MIG033_APLICADA: aplicada detrás de la 031, con su tabla, y revertible por nombre", async () => {
    const names = MIGRATIONS.map((m) => m.name);
    expect(names[names.indexOf(NAME) - 1]).toBe("031_backup_admin");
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
    // Con la 036 aplicada (amplía el CHECK de esta tabla) la 033 no se revierte por nombre: antes, la 036.
    await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(/036_build_worker_heartbeat/);
    await rollbackNamed(h.db, "036_build_worker_heartbeat");
    await rollbackNamed(h.db, NAME);
    expect(await tables()).not.toContain("service_heartbeats");
    await migrateNamed(h.db, NAME);
    await migrateNamed(h.db, "036_build_worker_heartbeat");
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

describe("latido del worker: sin solapes y con plazo en la BD (R361 P3)", () => {
  /** knex falso: registra el SQL y deja TODAS las transacciones en vuelo hasta `release()` (nunca cuelga un test). */
  function fakeDb() {
    const sql: string[] = [];
    const pending: (() => void)[] = [];
    let transactions = 0;
    const db = {
      transaction: async (fn: (trx: { raw: (q: string) => Promise<void> }) => Promise<void>) => {
        transactions++;
        await new Promise<void>((r) => pending.push(r));
        return fn({ raw: async (q: string) => void sql.push(q) });
      },
    };
    return {
      db: db as never,
      sql,
      release: () => pending.splice(0).forEach((r) => r()),
      transactions: () => transactions,
    };
  }

  it("HB_SIN_SOLAPE: con la escritura anterior en vuelo, el latido se salta (no abre otra conexión)", async () => {
    const f = fakeDb();
    const beat = makeDbHeartbeat({ db: f.db, commit: "abc" });
    const first = beat();
    const second = beat();
    // La transacción se abre de forma síncrona al llamar: con solape habría 2 ya aquí.
    const opened = f.transactions();
    f.release();
    expect(opened).toBe(1);
    expect(await second).toBe("skipped");
    expect(await first).toBe(true);
    // Terminada la anterior, el siguiente latido vuelve a escribir.
    const third = beat();
    f.release();
    expect(await third).toBe(true);
    expect(f.transactions()).toBe(2);
  });

  it("HB_TIMEOUT: cada escritura fija statement_timeout y lock_timeout ANTES del INSERT", async () => {
    const f = fakeDb();
    const beat = makeDbHeartbeat({ db: f.db, commit: "abc" });
    const p = beat();
    f.release();
    await p;
    expect(f.sql[0]).toMatch(/^SET LOCAL statement_timeout = \d+$/);
    expect(f.sql[1]).toMatch(/^SET LOCAL lock_timeout = \d+$/);
    expect(f.sql[2]).toMatch(/INSERT INTO service_heartbeats/);
  });
});
