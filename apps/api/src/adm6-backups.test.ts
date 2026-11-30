/**
 * V1 ADM-6 · Backups, restauración viva y modo mantenimiento desde la web, con UN admin, contra PostgreSQL REAL y la
 * API real (HTTP). El ejecutor del contenedor `backup` se prueba de verdad en infrastructure/tests/admin-executor.test.ts;
 * aquí se simula sólo su LATIDO y la lista de snapshots que publica (lo único que la API lee de él).
 *
 * Cada caso lleva su mutante en scripts/adm6-mutants.py (ROJO con él, VERDE en la base).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS, DEV_PASSWORD } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { SlidingWindowLimiter } from "./middleware/rate-limit.js";
import { nextCronRun } from "./services/admin-backups.js";
import { reconcileOrphanEmission, runRetention } from "./routes/streaming.js";
import type { StreamerClient } from "./services/streamer-client.js";

let h: TestDbHandle;
let app: Express;
let admin: string;
let adminId: string;
let moderator: string;
let user: string;
const streamerCalls: string[] = [];

const SNAP_A = "a1".repeat(32);
const SNAP_B = "b2".repeat(32);
const SNAPS = [
  {
    id: SNAP_A,
    shortId: SNAP_A.slice(0, 8),
    time: "2026-11-28T04:15:00Z",
    tags: ["s9-arena-data"],
    host: "arena-backup-host",
    sizeBytes: 1000,
    files: 10,
  },
  {
    id: SNAP_B,
    shortId: SNAP_B.slice(0, 8),
    time: "2026-11-29T04:15:00Z",
    tags: ["s9-arena-data"],
    host: "arena-backup-host",
    sizeBytes: 1100,
    files: 11,
  },
  {
    id: "c3".repeat(32),
    shortId: "c3c3c3c3",
    time: "2026-11-29T04:15:01Z",
    tags: ["s9-arena-secrets"],
    host: "arena-backup-host",
  },
];
const fakeStreamer: StreamerClient = {
  configured: true,
  async call(method, path) {
    streamerCalls.push(`${method} ${path}`);
    return { ok: true, status: 200, body: {} } as never;
  },
};

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
    adminUsersLimiter: new SlidingWindowLimiter(10_000, 60_000),
    adminConfirmLimiter: new SlidingWindowLimiter(10_000, 60_000),
    streamer: fakeStreamer,
  });
  adminId = (await h.db("users").where({ email: DEV_USERS.admin }).first()).id;
  admin = await tokenFor(h.db, DEV_USERS.admin);
  moderator = await tokenFor(h.db, DEV_USERS.moderator);
  user = await tokenFor(h.db, DEV_USERS.user);
}, 180_000);

afterAll(async () => {
  await h.stop();
});

/** Estado limpio: ejecutor vivo con su lista, sin órdenes activas y sin mantenimiento. */
beforeEach(async () => {
  await h
    .db("admin_operations")
    .whereIn("status", ["pending"])
    .update({ status: "cancelled", finished_at: h.db.fn.now() });
  await h
    .db("admin_operations")
    .whereIn("status", ["running"])
    .update({ status: "failed", finished_at: h.db.fn.now(), lease_expires_at: null });
  await h.db("admin_operations").whereIn("status", ["awaiting_confirmation"]).update({ status: "cancelled" });
  await h.db("maintenance_state").update({
    active: false,
    reason: null,
    operation_id: null,
    message: null,
    started_by: null,
    started_at: null,
  });
  await h.db("backup_executor_state").update({
    executor: "backup-executor:test:1",
    heartbeat_at: h.db.fn.now(),
    schedule: "15 4 * * *",
    snapshots: JSON.stringify(SNAPS),
    snapshots_at: h.db.fn.now(),
    repo: JSON.stringify({ ok: true, checkedAt: "2026-11-29T05:00:00Z", error: null }),
  });
  streamerCalls.length = 0;
});

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const restoreBody = (o: Record<string, unknown> = {}) => ({
  snapshotId: SNAP_A,
  confirmPhrase: `RESTAURAR ${SNAP_A.slice(0, 8)}`,
  password: DEV_PASSWORD,
  ...o,
});

describe("ADM-6 · API de copias y mantenimiento (un admin)", () => {
  it("[ADM6_API_ESTADO] el admin ve ejecutor, repositorio, próxima copia y snapshots; un moderador no (403)", async () => {
    const r = await request(app).get("/admin/backups").set(auth(admin));
    expect(r.status).toBe(200);
    expect(r.body.executor.alive).toBe(true);
    expect(r.body.schedule.cron).toBe("15 4 * * *");
    expect(new Date(r.body.schedule.nextRunAt).getUTCHours()).toBe(4);
    expect(r.body.repository.ok).toBe(true);
    expect(r.body.snapshots).toHaveLength(3);
    const a = r.body.snapshots.find((s: { id: string }) => s.id === SNAP_A);
    expect(a.restorable).toBe(true);
    expect(a.restorePhrase).toBe(`RESTAURAR ${SNAP_A.slice(0, 8)}`);
    expect(r.body.snapshots.find((s: { tags: string[] }) => s.tags.includes("s9-arena-secrets")).restorable).toBe(
      false,
    );
    expect((await request(app).get("/admin/backups").set(auth(moderator))).status).toBe(403);
    expect((await request(app).post("/admin/backups/run").set(auth(moderator)).send({})).status).toBe(403);
  });

  it("[ADM6_API_UN_TRABAJO] dos copias a la vez: sólo una entra (la otra 409 backup_busy)", async () => {
    const [a, b] = await Promise.all([
      request(app).post("/admin/backups/run").set(auth(admin)).send({}),
      request(app).post("/admin/backups/run").set(auth(admin)).send({}),
    ]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    expect([a, b].find((x) => x.status === 409)!.body.error).toBe("backup_busy");
    const active = await h
      .db("admin_operations")
      .where({ kind: "backup.run" })
      .whereIn("status", ["pending", "running"]);
    expect(active).toHaveLength(1);
    // Y tampoco otra operación de la MISMA familia (un ensayo) mientras la copia está pendiente.
    const c = await request(app).post("/admin/backups/rehearsal").set(auth(admin)).send({ snapshotId: SNAP_A });
    expect(c.status).toBe(409);
    expect(c.body.error).toBe("backup_busy");
    const audit = await h.db("audit_log").where({ action: "admin.op.requested", target: `operation:${active[0].id}` });
    expect(audit).toHaveLength(1);
  });

  it("[ADM6_API_EJECUTOR_CAIDO] sin latido reciente del ejecutor no se encarga nada (409 executor_unavailable)", async () => {
    await h.db("backup_executor_state").update({ heartbeat_at: h.db.raw("now() - interval '10 minutes'") });
    const r = await request(app).post("/admin/backups/run").set(auth(admin)).send({});
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("executor_unavailable");
    expect((await request(app).get("/admin/backups").set(auth(admin))).body.executor.alive).toBe(false);
  });

  it("[ADM6_API_SNAPSHOT_LISTA] sólo snapshots de DATOS de la lista del servidor; nada de texto libre", async () => {
    expect(
      (await request(app).post("/admin/backups/rehearsal").set(auth(admin)).send({ snapshotId: "../etc" })).status,
    ).toBe(400);
    const unk = await request(app)
      .post("/admin/backups/rehearsal")
      .set(auth(admin))
      .send({ snapshotId: "d4".repeat(32) });
    expect(unk.status).toBe(409);
    expect(unk.body.error).toBe("unknown_snapshot");
    const sec = await request(app).post("/admin/backups/rehearsal").set(auth(admin)).send({ snapshotId: "c3c3c3c3" });
    expect(sec.status).toBe(409);
    expect(
      (await request(app).post("/admin/backups/verify").set(auth(admin)).send({ readDataPercent: 101 })).status,
    ).toBe(400);
    expect((await request(app).post("/admin/backups/run").set(auth(admin)).send({ path: "/" })).status).toBe(400);
    const ok = await request(app)
      .post("/admin/backups/rehearsal")
      .set(auth(admin))
      .send({ snapshotId: SNAP_A.slice(0, 8) });
    expect(ok.status).toBe(202);
    expect(ok.body.params).toEqual({ snapshotId: SNAP_A });
  });

  it("[ADM6_API_REAUTH_401] restauración viva sin reautenticación ⇒ 401 y nada cambia", async () => {
    const r = await request(app)
      .post("/admin/backups/restore")
      .set(auth(admin))
      .send(restoreBody({ password: undefined }));
    expect(r.status).toBe(401);
    const bad = await request(app)
      .post("/admin/backups/restore")
      .set(auth(admin))
      .send(restoreBody({ password: "no-es-esta" }));
    expect(bad.status).toBe(401);
    expect(
      await h.db("admin_operations").where({ kind: "restore.live" }).whereIn("status", ["pending", "running"]),
    ).toHaveLength(0);
    expect((await h.db("maintenance_state").first()).active).toBe(false);
  });

  it("[ADM6_API_FRASE_400] restauración viva sin la frase del servidor ⇒ 400 y nada cambia", async () => {
    const none = await request(app)
      .post("/admin/backups/restore")
      .set(auth(admin))
      .send(restoreBody({ confirmPhrase: undefined }));
    expect(none.status).toBe(400);
    const wrong = await request(app)
      .post("/admin/backups/restore")
      .set(auth(admin))
      .send(restoreBody({ confirmPhrase: `RESTAURAR ${SNAP_B.slice(0, 8)}` }));
    expect(wrong.status).toBe(400);
    expect(
      await h.db("admin_operations").where({ kind: "restore.live" }).whereIn("status", ["pending", "running"]),
    ).toHaveLength(0);
    expect((await h.db("maintenance_state").first()).active).toBe(false);
  });

  it("[ADM6_API_RESTAURAR] restauración viva: orden confirmada por el admin, mantenimiento ligado, emisión parada y auditoría", async () => {
    await h.db("streaming_sessions").insert({ state: "active", mode: "record", config: JSON.stringify({}) });
    // El marco genérico NO crea restauraciones (saltaría la frase, la reautenticación y el mantenimiento ligado).
    const generic = await request(app)
      .post("/admin/operations")
      .set(auth(admin))
      .send({ kind: "restore.live", params: { snapshotId: SNAP_A } });
    expect(generic.status).toBe(400);
    const r = await request(app).post("/admin/backups/restore").set(auth(admin)).send(restoreBody());
    expect(r.status).toBe(202);
    const op = await h.db("admin_operations").where({ id: r.body.operation.id }).first();
    expect(op.kind).toBe("restore.live");
    expect(op.status).toBe("pending");
    expect(op.confirmed_by).toBe(adminId);
    expect(op.params).toEqual({ snapshotId: SNAP_A, exitMaintenance: true });
    const m = await h.db("maintenance_state").first();
    expect(m).toMatchObject({ active: true, reason: "restore", operation_id: op.id });
    expect(await h.db("streaming_sessions").where({ state: "active" })).toHaveLength(0);
    expect(streamerCalls).toContain("POST /control/stop");
    const acts = (
      await h
        .db("audit_log")
        .where({ target: `operation:${op.id}` })
        .orderBy("id")
    ).map((a) => a.action);
    expect(acts).toEqual(["admin.op.requested", "admin.op.confirmed"]);
    const conf = await h
      .db("audit_log")
      .where({ target: `operation:${op.id}`, action: "admin.op.confirmed" })
      .first();
    expect(conf.detail.reauth).toBe(true);
    // Una segunda restauración mientras ésta sigue: 409.
    const again = await request(app).post("/admin/backups/restore").set(auth(admin)).send(restoreBody());
    expect(again.status).toBe(409);
  });

  it("[ADM6_API_MANTENIMIENTO_ESCRITURAS] en mantenimiento la API rechaza escrituras (503) y deja leer, entrar y salir", async () => {
    const on = await request(app)
      .put("/admin/maintenance")
      .set(auth(admin))
      .send({ active: true, password: DEV_PASSWORD, message: "ventana" });
    expect(on.status).toBe(200);
    expect(on.body.maintenance).toMatchObject({ active: true, reason: "manual" });
    const w = await request(app)
      .post("/teams")
      .set(auth(user))
      .send({ name: `adm6-${Date.now()}` });
    expect(w.status).toBe(503);
    expect(w.body.error).toBe("maintenance");
    expect(w.headers["retry-after"]).toBe("60");
    expect((await h.db("teams").where("name", "like", "adm6-%")).length).toBe(0);
    // Lecturas, el aviso público, el login y el propio interruptor siguen.
    expect((await request(app).get("/teams").set(auth(user))).status).toBe(200);
    const pub = await request(app).get("/maintenance");
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ active: true, reason: "manual", message: "ventana" });
    expect(pub.body.startedBy).toBeUndefined();
    expect(pub.body.operationId).toBeUndefined();
    const login = await request(app).post("/auth/login").send({ email: DEV_USERS.admin, password: DEV_PASSWORD });
    expect(login.status).toBe(200);
    // Fuera de mantenimiento la misma escritura pasa.
    const off = await request(app)
      .put("/admin/maintenance")
      .set(auth(admin))
      .send({ active: false, password: DEV_PASSWORD });
    expect(off.status).toBe(200);
    expect(off.body.maintenance.active).toBe(false);
    expect(
      (
        await request(app)
          .post("/teams")
          .set(auth(user))
          .send({ name: `adm6-${Date.now()}` })
      ).status,
    ).toBe(201);
    const acts = (await h.db("audit_log").where({ target: "maintenance" }).orderBy("id")).map((a) => a.action);
    expect(acts.slice(-2)).toEqual(["maintenance.enter", "maintenance.exit"]);
  });

  it("[ADM6_API_SALIDA_MANTENIMIENTO] salir desde la web: reautenticación; cancela lo no tomado; 409 con ejecutor vivo; libera si murió", async () => {
    // Sin reautenticación no se sale (ni se entra).
    expect((await request(app).put("/admin/maintenance").set(auth(admin)).send({ active: false })).status).toBe(401);
    // 1) restauración aún no tomada ⇒ se cancela y se sale.
    const r1 = await request(app).post("/admin/backups/restore").set(auth(admin)).send(restoreBody());
    expect(r1.status).toBe(202);
    const off1 = await request(app)
      .put("/admin/maintenance")
      .set(auth(admin))
      .send({ active: false, password: DEV_PASSWORD });
    expect(off1.status).toBe(200);
    expect(off1.body.released).toEqual({ operationId: r1.body.operation.id, status: "cancelled" });
    expect((await h.db("admin_operations").where({ id: r1.body.operation.id }).first()).status).toBe("cancelled");
    // 2) en curso con el lease VIVO ⇒ 409 y el mantenimiento sigue.
    const r2 = await request(app).post("/admin/backups/restore").set(auth(admin)).send(restoreBody());
    await h
      .db("admin_operations")
      .where({ id: r2.body.operation.id })
      .update({
        status: "running",
        lease_owner: "backup-executor:x:1",
        lease_expires_at: h.db.raw("now() + interval '10 minutes'"),
        attempts: 1,
      });
    const busy = await request(app)
      .put("/admin/maintenance")
      .set(auth(admin))
      .send({ active: false, password: DEV_PASSWORD });
    expect(busy.status).toBe(409);
    expect(busy.body.error).toBe("restore_in_progress");
    expect((await h.db("maintenance_state").first()).active).toBe(true);
    // 3) el ejecutor murió (lease caducado) ⇒ la orden queda fallida y se sale: nunca bloqueado para siempre.
    await h
      .db("admin_operations")
      .where({ id: r2.body.operation.id })
      .update({ lease_expires_at: h.db.raw("now() - interval '1 minute'") });
    const off3 = await request(app)
      .put("/admin/maintenance")
      .set(auth(admin))
      .send({ active: false, password: DEV_PASSWORD });
    expect(off3.status).toBe(200);
    expect(off3.body.released).toEqual({ operationId: r2.body.operation.id, status: "failed" });
    expect((await h.db("maintenance_state").first()).active).toBe(false);
    expect((await h.db("admin_operations").where({ id: r2.body.operation.id }).first()).result.error).toBe(
      "lease_expired_maintenance_exit",
    );
  });

  it("[ADM6_API_SIN_CREDENCIALES] respuestas y auditoría sin credenciales: el texto libre del ejecutor sale redactado", async () => {
    const [op] = await h
      .db("admin_operations")
      .insert({ kind: "backup.verify", params: JSON.stringify({ readDataPercent: 5 }), status: "pending" })
      .returning("id");
    await h
      .db("admin_operations")
      .where({ id: op.id })
      .update({
        status: "running",
        lease_owner: "e:1",
        lease_expires_at: h.db.raw("now() + interval '1 minute'"),
        attempts: 1,
      });
    await h
      .db("admin_operations")
      .where({ id: op.id })
      .update({
        status: "failed",
        lease_expires_at: null,
        finished_at: h.db.fn.now(),
        result: JSON.stringify({
          check: "failed",
          error: "Fatal: sftp://backup:S3cr3tPw@nas.lan.internal/repo PGPASSWORD=hunter2",
        }),
      });
    const r = await request(app).get(`/admin/backups/operations/${op.id}`).set(auth(admin));
    expect(r.status).toBe(200);
    const text = JSON.stringify(r.body);
    expect(text).not.toContain("S3cr3tPw");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("nas.lan.internal");
    const all = JSON.stringify((await request(app).get("/admin/backups").set(auth(admin))).body);
    expect(all).not.toContain("S3cr3tPw");
    // La contraseña de la reautenticación tampoco llega nunca a la auditoría.
    await request(app).post("/admin/backups/restore").set(auth(admin)).send(restoreBody());
    const audit = JSON.stringify(await h.db("audit_log").select("detail"));
    expect(audit).not.toContain(DEV_PASSWORD);
  });

  it("[ADM6_API_REINTENTO_EN_MANTENIMIENTO] tras morir el ejecutor, el admin reintenta (o vuelve a la copia previa) SIN abrir las escrituras", async () => {
    const r1 = await request(app).post("/admin/backups/restore").set(auth(admin)).send(restoreBody());
    expect(r1.status).toBe(202);
    // El ejecutor la tomó y murió: su lease caducó y el ejecutor siguiente la dio por perdida.
    await h
      .db("admin_operations")
      .where({ id: r1.body.operation.id })
      .update({
        status: "running",
        lease_owner: "e:1",
        lease_expires_at: h.db.raw("now() - interval '1 minute'"),
        attempts: 1,
      });
    await h
      .db("admin_operations")
      .where({ id: r1.body.operation.id })
      .update({
        status: "failed",
        finished_at: h.db.fn.now(),
        lease_expires_at: null,
        result: JSON.stringify({ error: "executor_lost" }),
      });
    expect((await h.db("maintenance_state").first()).active).toBe(true);
    // Reintento (p. ej. de la copia previa) dentro del MISMO mantenimiento: nunca se abren las escrituras entre medias.
    const r2 = await request(app)
      .post("/admin/backups/restore")
      .set(auth(admin))
      .send(restoreBody({ snapshotId: SNAP_B, confirmPhrase: `RESTAURAR ${SNAP_B.slice(0, 8)}` }));
    expect(r2.status).toBe(202);
    const m = await h.db("maintenance_state").first();
    expect(m).toMatchObject({ active: true, reason: "restore", operation_id: r2.body.operation.id });
    expect(r2.body.operation.params.exitMaintenance).toBe(true);
    // Mientras la nueva siga viva, una tercera sí se rechaza.
    const r3 = await request(app).post("/admin/backups/restore").set(auth(admin)).send(restoreBody());
    expect(r3.status).toBe(409);
  });

  it("[ADM6_API_RECONCILIADOR_PAUSA] en mantenimiento el reconciliador de emisiones no escribe ni actúa", async () => {
    const calls: string[] = [];
    const emitting: StreamerClient = {
      configured: true,
      async call(method, path) {
        calls.push(`${method} ${path}`);
        if (method === "GET")
          return {
            ok: true,
            status: 200,
            body: { desired: true, state: "streaming", session: { sessionId: "huerfana" } },
          } as never;
        return { ok: true, status: 200, body: {} } as never;
      },
    };
    await h.db("maintenance_state").update({ active: true, reason: "manual", started_at: h.db.fn.now() });
    const floor = Number((await h.db("audit_log").max({ m: "id" }).first())?.m ?? 0);
    expect(await reconcileOrphanEmission(h.db, emitting, { trigger: "periodic" })).toBeNull();
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    expect(await h.db("audit_log").where("id", ">", floor)).toHaveLength(0);
    // Fuera del mantenimiento, la misma emisión huérfana SÍ se para (la prueba puede ponerse roja).
    await h.db("maintenance_state").update({ active: false, reason: null, started_at: null });
    expect(await reconcileOrphanEmission(h.db, emitting, { trigger: "periodic" })).toBe("stopped");
  });

  it("[ADM6_API_RETENCION_PAUSA] en mantenimiento la retención PROGRAMADA de grabaciones no borra ni audita", async () => {
    const calls: string[] = [];
    const rec: StreamerClient = {
      configured: true,
      async call(method, path) {
        calls.push(`${method} ${path}`);
        return { ok: true, status: 200, body: { deleted: [] } } as never;
      },
    };
    const settings = { retention: { enabled: true, maxAgeDays: 14, maxTotalBytes: null } } as never;
    await h.db("maintenance_state").update({ active: true, reason: "manual", started_at: h.db.fn.now() });
    await runRetention(h.db, rec, settings, { dryRun: false, actorId: null, trigger: "auto" });
    expect(calls).toEqual([]);
    await h.db("maintenance_state").update({ active: false, reason: null, started_at: null });
    await runRetention(h.db, rec, settings, { dryRun: false, actorId: null, trigger: "auto" });
    expect(calls).toEqual(["POST /recordings/retention"]);
  });

  it("[ADM6_API_CRON] próxima ejecución del cron (UTC), con listas, rangos, pasos y la semántica OR de día", () => {
    const from = new Date("2026-11-29T10:00:00Z");
    expect(nextCronRun("15 4 * * *", from)!.toISOString()).toBe("2026-11-30T04:15:00.000Z");
    expect(nextCronRun("*/20 * * * *", from)!.toISOString()).toBe("2026-11-29T10:20:00.000Z");
    expect(nextCronRun("0 3 1 * 1", from)!.toISOString()).toBe("2026-11-30T03:00:00.000Z"); // lunes 30 (OR)
    expect(nextCronRun("0 0 1 1 *", from)!.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(nextCronRun("61 * * * *", from)).toBeNull();
    expect(nextCronRun("rm -rf /", from)).toBeNull();
  });
});
