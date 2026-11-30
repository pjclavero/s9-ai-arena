/**
 * V1 ADM-6 · El modo mantenimiento lo respeta TODO el stack, contra PostgreSQL REAL:
 *  [ADM6_WORKER_NO_RECLAMA]     el worker no reclama trabajos (en el MISMO UPDATE del claim) y vuelve al salir;
 *  [ADM6_WORKER_NO_EMPIEZA]     ninguna batalla programada empieza (claimBattle) mientras dura;
 *  [ADM6_JANITOR_PAUSA]         el janitor de replays no hace pasadas (termina como `locked`, sin tocar nada).
 * Cada caso lleva su mutante en scripts/adm6-mutants.py.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { seedDev } from "../../api/src/db/seeds/dev.js";
import { claimJob } from "./queue.js";
import { claimBattle } from "./battle-runner.js";
import { createBots, insertScheduledBattle, type TestBot } from "./testing/fixtures.js";
import { ReplayJanitor } from "../../replay-service/src/janitor.js";
import { claimBuildJob, BOT_BUILD_JOB_KIND } from "../../bot-manager/src/build-worker.js";
import { sweepExpiredBattles } from "./orphan-recovery.js";
import { rescueStuckTournaments } from "./results.js";

let h: TestDbHandle;
let bots: TestBot[];
let dir: string;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  bots = await createBots(h.db, 2, "adm6");
  dir = mkdtempSync(join(tmpdir(), "adm6-janitor-"));
}, 180_000);

afterAll(async () => {
  await h.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function setMaintenance(active: boolean) {
  await h
    .db("maintenance_state")
    .update(
      active
        ? { active: true, reason: "manual", started_at: h.db.fn.now() }
        : { active: false, reason: null, operation_id: null, started_at: null },
    );
}

beforeEach(async () => {
  await setMaintenance(false);
  await h.db("jobs").whereIn("status", ["queued", "running"]).update({ status: "done", locked_by: null });
});

describe("ADM-6 · el stack respeta el modo mantenimiento", () => {
  it("[ADM6_WORKER_NO_RECLAMA] en mantenimiento el worker no reclama trabajos; al salir, sí", async () => {
    await h
      .db("jobs")
      .insert({ kind: "update_standings", payload: JSON.stringify({}), dedupe_key: `adm6:${Date.now()}` });
    await setMaintenance(true);
    expect(await claimJob(h.db, { workerId: "adm6-w1" })).toBeNull();
    expect(await h.db("jobs").where({ status: "running" })).toHaveLength(0);
    await setMaintenance(false);
    const job = await claimJob(h.db, { workerId: "adm6-w1" });
    expect(job?.kind).toBe("update_standings");
  });

  it("[ADM6_WORKER_NO_EMPIEZA] en mantenimiento ninguna batalla programada empieza", async () => {
    const id = await insertScheduledBattle(h.db, bots[0]!, bots[1]!);
    await setMaintenance(true);
    expect(await claimBattle(h.db, id, "adm6-owner")).toBeNull();
    expect((await h.db("battles").where({ id }).first()).status).toBe("scheduled");
    await setMaintenance(false);
    expect((await claimBattle(h.db, id, "adm6-owner"))?.status).toBe("running");
  });

  it("[ADM6_JANITOR_PAUSA] en mantenimiento el janitor no hace la pasada (locked, nada tocado)", async () => {
    const j = new ReplayJanitor({ db: h.db, dir, log: () => undefined });
    await setMaintenance(true);
    const r = await j.runPass("manual");
    expect(r.outcome).toBe("locked");
    expect(r.reconcile.published).toBe(0);
    await setMaintenance(false);
    expect((await j.runPass("manual")).outcome).not.toBe("locked");
  });
  it("[ADM6_BUILD_NO_RECLAMA] en mantenimiento el bot-manager no reclama builds; al salir, sí", async () => {
    await h
      .db("jobs")
      .insert({ kind: BOT_BUILD_JOB_KIND, payload: JSON.stringify({}), dedupe_key: `adm6-build:${Date.now()}` });
    await setMaintenance(true);
    expect(await claimBuildJob(h.db, { workerId: "adm6-bm" })).toBeNull();
    await setMaintenance(false);
    expect((await claimBuildJob(h.db, { workerId: "adm6-bm" }))?.kind).toBe(BOT_BUILD_JOB_KIND);
  });

  it("[ADM6_BARREDOR_PAUSA] en mantenimiento el barredor de huérfanos no toca una batalla con el lease caducado", async () => {
    const id = await insertScheduledBattle(h.db, bots[0]!, bots[1]!);
    await h
      .db("battles")
      .where({ id })
      .update({ status: "running", claimed_by: "muerto", lease_expires_at: h.db.raw("now() - interval '1 hour'") });
    await setMaintenance(true);
    const r = await sweepExpiredBattles(h.db);
    expect([...r.requeued, ...r.failed]).toEqual([]);
    expect((await h.db("battles").where({ id }).first()).status).toBe("running");
    await setMaintenance(false);
    const r2 = await sweepExpiredBattles(h.db);
    expect([...r2.requeued, ...r2.failed]).toContain(id);
  });

  it("[ADM6_RESCATE_PAUSA] en mantenimiento el rescate periódico de torneos no consulta ni escribe", async () => {
    const sql: string[] = [];
    const listener = (q: { sql: string }) => sql.push(q.sql);
    await setMaintenance(true);
    h.db.on("query", listener);
    try {
      expect(await rescueStuckTournaments(h.db)).toEqual([]);
    } finally {
      h.db.removeListener("query", listener);
    }
    expect(sql.some((x) => /tournaments/.test(x))).toBe(false);
    await setMaintenance(false);
    h.db.on("query", listener);
    try {
      await rescueStuckTournaments(h.db);
    } finally {
      h.db.removeListener("query", listener);
    }
    expect(sql.some((x) => /tournaments/.test(x))).toBe(true);
  });
});
