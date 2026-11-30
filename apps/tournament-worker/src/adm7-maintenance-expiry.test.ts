/**
 * V1 ADM-7 · El mantenimiento manual CADUCA solo también para el worker y el janitor, contra PostgreSQL REAL: vencido,
 * deja de bloquear en el MISMO UPDATE del claim aunque nadie haya cerrado todavía la fila.
 *  [ADM7_WORKER_CADUCADO]  con el mantenimiento vencido el worker reclama trabajos y empieza batallas;
 *  [ADM7_JANITOR_CADUCADO] con el mantenimiento vencido el janitor vuelve a hacer pasadas;
 *  [ADM7_BUILD_Y_FONDO_CADUCADO] con el mantenimiento vencido el bot-manager reclama builds y las tareas de fondo del
 *                               worker (barredor, rescate) vuelven a trabajar.
 * Mutantes en scripts/adm7-mutants.py.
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
import { maintenanceActive } from "./maintenance.js";

let h: TestDbHandle;
let bots: TestBot[];
let dir: string;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  bots = await createBots(h.db, 2, "adm7");
  dir = mkdtempSync(join(tmpdir(), "adm7-janitor-"));
}, 180_000);

afterAll(async () => {
  await h.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Mantenimiento manual vigente (`expired=false`) o VENCIDO hace un segundo, sin materializar la salida. */
async function manual(expired: boolean) {
  await h.db("maintenance_state").update({
    active: true,
    reason: "manual",
    started_at: h.db.raw("now() - interval '10 minutes'"),
    expires_at: h.db.raw(expired ? "now() - interval '1 second'" : "now() + interval '1 hour'"),
  });
}

beforeEach(async () => {
  await h
    .db("maintenance_state")
    .update({ active: false, reason: null, operation_id: null, started_at: null, expires_at: null });
  await h.db("jobs").whereIn("status", ["queued", "running"]).update({ status: "done", locked_by: null });
});

describe("ADM-7 · la caducidad del mantenimiento la respeta todo el stack", () => {
  it("[ADM7_WORKER_CADUCADO] vigente bloquea; vencido (sin cerrar) el worker reclama y la batalla empieza", async () => {
    await h
      .db("jobs")
      .insert({ kind: "update_standings", payload: JSON.stringify({}), dedupe_key: `adm7:${Date.now()}` });
    const id = await insertScheduledBattle(h.db, bots[0]!, bots[1]!);
    await manual(false);
    expect(await claimJob(h.db, { workerId: "adm7-w1" })).toBeNull();
    expect(await claimBattle(h.db, id, "adm7-owner")).toBeNull();
    await manual(true);
    expect((await h.db("maintenance_state").first()).active).toBe(true);
    expect((await claimJob(h.db, { workerId: "adm7-w1" }))?.kind).toBe("update_standings");
    expect((await claimBattle(h.db, id, "adm7-owner"))?.status).toBe("running");
  });

  it("[ADM7_BUILD_Y_FONDO_CADUCADO] vigente bloquea builds y tareas de fondo; vencido (sin cerrar) vuelven", async () => {
    await h
      .db("jobs")
      .insert({ kind: BOT_BUILD_JOB_KIND, payload: JSON.stringify({}), dedupe_key: `adm7-build:${Date.now()}` });
    await manual(false);
    expect(await maintenanceActive(h.db)).toBe(true);
    expect(await claimBuildJob(h.db, { workerId: "adm7-bm" })).toBeNull();
    await manual(true);
    expect((await h.db("maintenance_state").first()).active).toBe(true);
    expect(await maintenanceActive(h.db)).toBe(false);
    expect((await claimBuildJob(h.db, { workerId: "adm7-bm" }))?.kind).toBe(BOT_BUILD_JOB_KIND);
  });

  it("[ADM7_JANITOR_CADUCADO] vigente no hay pasada; vencido el janitor vuelve", async () => {
    const j = new ReplayJanitor({ db: h.db, dir, log: () => undefined });
    await manual(false);
    expect((await j.runPass("manual")).outcome).toBe("locked");
    await manual(true);
    expect((await j.runPass("manual")).outcome).not.toBe("locked");
  });
});
