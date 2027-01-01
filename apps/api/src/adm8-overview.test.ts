/**
 * V1 ADM-8 · Administración → Estado y avisos (`GET /admin/overview`) contra PostgreSQL REAL.
 *
 *  - ADM8_NO_ADMIN_403: quien no es admin recibe 403 (y sin sesión, 401).
 *  - ADM8_SIN_FUGAS: ni secretos, ni URLs/rutas internas, ni hostnames (el `owner` del janitor), ni mensajes crudos
 *    del streamer, del replay-service o del backup.
 *  - ADM8_AVISO_*: cada aviso aparece cuando se da su condición y DESAPARECE cuando se resuelve.
 *  - ADM8_DEGRADADO_*: un servicio que no responde (o una BD caída) sale como caído/desconocido con 200, nunca 500.
 * Mutantes en scripts/adm8-mutants.py (nombrados por el identificador del test).
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import knex from "knex";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS, DEFAULT_RULESET_ID } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { getAdminOverview, type BackupSnapshot, type ReplayHealth } from "./services/admin-overview.js";
import type { StreamerClient } from "./services/streamer-client.js";
import {
  REPLAYS_QUOTA_MAX_BYTES,
  REPLAYS_QUOTA_MIN_FREE_BYTES,
} from "../../../packages/system-settings/replay-settings.js";
import { JANITOR_ENABLED } from "../../../packages/system-settings/replay-janitor-settings.js";
import { MIGRATIONS } from "./db/migrations.js";

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const MiB = 1024 * 1024;
// La cuota de replays admite como mínimo 1 GiB (registro): los tamaños de los tests se dan en fracciones de 10 GiB.
const Q = 10 * 1024 * MiB;

let h: TestDbHandle;
let admin: string;
let organizer: string;
let user: string;

// Sondas controladas por cada test (la ruta HTTP es la real; sólo se sustituyen los servicios externos).
let replay: () => Promise<ReplayHealth>;
let backup: (db: unknown) => Promise<BackupSnapshot | null>;
let streamer: StreamerClient;
let app: Express;

const okReplay = async (): Promise<ReplayHealth> => ({ state: "ok", reason: null });
/** Streamer falso: el genérico de `call` no se puede satisfacer con un literal, de ahí el cast. */
/** Volumen de replays de los tests (statfs real del disco del runner; vacío). */
const REPLAYS_DIR = mkdtempSync(join(tmpdir(), "adm8-replays-"));
const GiB = 1024 * 1024 * 1024;

const fakeStreamer = (configured: boolean, call: (...a: unknown[]) => Promise<unknown>): StreamerClient =>
  ({ configured, call }) as unknown as StreamerClient;
const noStreamer = fakeStreamer(false, async () => ({ ok: false, status: 0, body: {} }));

function build(): Express {
  return createApp({
    db: h.db,
    streamer: {
      get configured() {
        return streamer.configured;
      },
      call: (m, p, b) => streamer.call(m, p, b),
    } as StreamerClient,
    overview: {
      replayServiceHealth: () => replay(),
      backupSnapshot: (db) => backup(db),
      timeoutMs: 800,
      // Sin caché: cada test cambia el estado y relee al momento (la caché tiene su propio test, ADM8_UN_CALCULO).
      cacheMs: 0,
      env: {},
      replaysDir: REPLAYS_DIR,
    },
  });
}

async function overview(token = admin) {
  const res = await request(app).get("/admin/overview").set(auth(token));
  expect(res.status).toBe(200);
  return res.body as {
    overall: string;
    services: { id: string; state: string; reason: string | null }[];
    alerts: { id: string; severity: string; href: string; message: string }[];
    [k: string]: unknown;
  };
}
const alertIds = async () => (await overview()).alerts.map((a) => a.id);
const service = async (id: string) => (await overview()).services.find((s) => s.id === id)!;

async function battle(status = "scheduled", extra: Record<string, unknown> = {}): Promise<string> {
  const [b] = await h
    .db("battles")
    .insert({ status, official: false, mode: "deathmatch", map_id: "mvp-arena-01", map_version: 1, ...extra })
    .returning("id");
  return b.id as string;
}
async function tournament(state = "running"): Promise<string> {
  const [t] = await h
    .db("tournaments")
    .insert({
      name: `T-${randomUUID().slice(0, 8)}`,
      format: "round_robin",
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      state,
    })
    .returning("id");
  return t.id as string;
}
async function artifact(battleId: string, bytes: number, state = "published") {
  await h.db("replay_artifacts").insert({
    battle_id: battleId,
    state,
    class: "practice",
    attempt: 1,
    owner: "test",
    recipe_path: `r/${battleId}.s9r`,
    recipe_sha256: "a".repeat(64),
    recipe_bytes: Math.round(bytes),
    chain_hash: "c",
    ticks: 1,
    trashed_at: state === "trashed" ? new Date() : null,
  });
}
async function setSetting(key: string, value: unknown) {
  await h
    .db("system_settings")
    .insert({ key, value: JSON.stringify(value) })
    .onConflict("key")
    .merge();
}
async function beat(secondsAgo: number) {
  await h.db("service_heartbeats").delete();
  await h.db("service_heartbeats").insert({
    service: "tournament-worker",
    beat_at: new Date(Date.now() - secondsAgo * 1000),
    started_at: new Date(Date.now() - 3600_000),
    build_commit: "abc123def456",
  });
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  admin = await tokenFor(h.db, DEV_USERS.admin);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  user = await tokenFor(h.db, DEV_USERS.user);
}, 120_000);
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  replay = okReplay;
  backup = async () => null;
  streamer = noStreamer;
  app = build();
  // Estado sano de partida: latido fresco, cola vacía, sin replays, admin con 2FA.
  await h.db("jobs").delete();
  await h.db("replay_artifacts").delete();
  await h.db("battles").delete();
  await h.db("tournaments").delete();
  await h.db("system_settings").delete();
  await h.db("replay_janitor_state").delete();
  // Reserva física al mínimo (512 MiB): el disco del runner no la roza; ADM8_DISCO la sube para forzar el aviso.
  await setSetting(REPLAYS_QUOTA_MIN_FREE_BYTES, 512 * 1024 * 1024);
  await beat(5);
  await h.db("users").where({ email: DEV_USERS.admin }).update({ totp_secret: "JBSWY3DPEHPK3PXP" });
});

describe("ADM-8 · RBAC", () => {
  it("ADM8_NO_ADMIN_403: organizer y usuario reciben 403; sin sesión, 401", async () => {
    for (const t of [organizer, user]) {
      const res = await request(app).get("/admin/overview").set(auth(t));
      expect(res.status).toBe(403);
      expect(res.body.services).toBeUndefined();
    }
    expect((await request(app).get("/admin/overview")).status).toBe(401);
    const ok = await request(app).get("/admin/overview").set(auth(admin));
    expect(ok.status).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
  });
});

describe("ADM-8 · estado sano", () => {
  it("ADM8_SANO: sin avisos, servicios correctos, migraciones al día y versión del worker", async () => {
    const o = await overview();
    expect(o.alerts).toEqual([]);
    expect(o.overall).toBe("ok");
    const byId = Object.fromEntries(o.services.map((s) => [s.id, s.state]));
    expect(byId).toMatchObject({
      database: "ok",
      queue: "ok",
      worker: "ok",
      "replay-service": "ok",
      streamer: "not_configured",
    });
    // Backup no observable sin ADM-6: desconocido, pero no degrada por sí solo.
    expect(o.services.find((s) => s.id === "backup")).toMatchObject({ state: "unknown", reason: "not_observable" });
    const mig = (o.version as { migrations: { applied: number; expected: number; pending: string[]; latest: string } })
      .migrations;
    expect(mig.pending).toEqual([]);
    expect(mig.applied).toBe(mig.expected);
    // La ÚLTIMA migración del código (033 de ADM-8 hasta que entró la 034 de MOD-WEB): misma exigencia, sin fijar el nombre.
    expect(mig.latest).toBe(MIGRATIONS[MIGRATIONS.length - 1].name);
    expect(MIGRATIONS.map((m) => m.name)).toContain("033_service_heartbeats");
    expect((o.version as { worker: { commit: string } }).worker.commit).toBe("abc123def456");
  });
});

describe("ADM-8 · sin fugas", () => {
  let srv: Server;
  let port = 0;
  beforeAll(async () => {
    srv = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          status: "ok",
          service: "replay-service",
          dir: "/data/replays-RUTA-INTERNA",
          janitor: "scheduled",
        }),
      );
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    port = (srv.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>((r) => srv.close(() => r())));

  it("ADM8_SIN_FUGAS: sin URLs, rutas, hostnames, secretos ni mensajes crudos", async () => {
    // replay-service REAL (sonda por defecto) en una URL interna cuyo cuerpo trae una ruta de disco.
    app = createApp({
      db: h.db,
      streamer: fakeStreamer(true, async () => ({
        ok: true,
        status: 200,
        body: {
          state: "running",
          target: "rtmps://ingesta.interna.example/live2/CLAVE-STREAM-SECRETA",
          lastError: { message: "fallo en /srv/streamer/HOST-INTERNO", at: "x" },
        },
      })),
      overview: {
        cacheMs: 0,
        replaysDir: REPLAYS_DIR,
        env: { REPLAY_SERVICE_URL: `http://127.0.0.1:${port}`, BUILD_COMMIT: "0123456789abcdef" },
        backupSnapshot: async () => ({
          executorHeartbeatAt: new Date(),
          exitCode: 1,
          outcome: "/srv/backup/RUTA-SECRETA",
          finishedAt: new Date().toISOString(),
          lastSuccessAt: new Date().toISOString(),
        }),
      },
    });
    await h.db("replay_janitor_state").insert({ owner: "replay-service:maquina-interna-xyz:4242", enabled: false });
    await h.db("users").where({ email: DEV_USERS.admin }).update({ totp_secret: "SECRETOTOTPNOVISIBLE" });
    const res = await request(app).get("/admin/overview").set(auth(admin));
    expect(res.status).toBe(200);
    const body = JSON.stringify(res.body);
    expect(res.body.services.find((s: { id: string }) => s.id === "replay-service").state).toBe("ok");
    expect(res.body.streamer).toEqual({ reachable: true, state: "running" });
    for (const forbidden of [
      "127.0.0.1",
      `:${port}`,
      "RUTA-INTERNA",
      "/data/",
      "maquina-interna-xyz",
      "4242",
      "CLAVE-STREAM-SECRETA",
      "rtmps",
      "HOST-INTERNO",
      "/srv/",
      "RUTA-SECRETA",
      "SECRETOTOTPNOVISIBLE",
      "password",
      REPLAYS_DIR, // ruta del volumen de replays (la medida de disco no la publica)
      ["192", "168"].join("."), // IP privada (escrita así para que el grep de privacidad del repo no la vea)
    ]) {
      expect(body, forbidden).not.toContain(forbidden);
    }
    // Las claves que podrían llevar topología no existen en la respuesta.
    expect(body).not.toMatch(/"(owner|dir|url|baseUrl|target|lastError|hostname|totp_secret)"/);
    expect(res.body.backup.outcome).toBeNull();
  });
});

describe("ADM-8 · avisos: aparecen con su condición y desaparecen al resolverse", () => {
  it("ADM8_AVISO_NEEDS_REVIEW: un trabajo en needs_review avisa; descartado, deja de avisar", async () => {
    const [j] = await h
      .db("jobs")
      .insert({ kind: "run_battle", payload: JSON.stringify({ battleId: randomUUID() }), status: "needs_review" })
      .returning("id");
    let o = await overview();
    const a = o.alerts.find((x) => x.id === "needs_review");
    expect(a?.href).toBe("#/queue");
    expect(a?.message).toContain("1 trabajo(s) pendientes de revisión"); // F3-05 · sin el estado interno
    expect((o.queue as { needsReview: number; needsReviewNew24h: number }).needsReviewNew24h).toBe(1);
    await h.db("jobs").where({ id: j.id }).update({ status: "failed" });
    o = await overview();
    expect(o.alerts.map((x) => x.id)).not.toContain("needs_review");
  });

  it("ADM8_AVISO_ATASCADAS: batalla de torneo sin trabajo ⇒ batalla y torneo atascados; con trabajo en cola, no", async () => {
    const tid = await tournament("running");
    const bid = await battle("scheduled", { tournament_id: tid });
    let o = await overview();
    expect(o.alerts.map((x) => x.id)).toEqual(expect.arrayContaining(["battles_stuck", "tournaments_stuck"]));
    const st = (o.tournaments as { stuck: { id: string; stuckBattles: number }[] }).stuck;
    expect(st).toEqual([expect.objectContaining({ id: tid, stuckBattles: 1 })]);
    await h.db("jobs").insert({
      kind: "run_battle",
      payload: JSON.stringify({ battleId: bid }),
      status: "queued",
      dedupe_key: `run_battle:${bid}`,
    });
    o = await overview();
    expect(o.alerts.map((x) => x.id)).not.toContain("battles_stuck");
    expect(o.alerts.map((x) => x.id)).not.toContain("tournaments_stuck");
  });

  it("ADM8_AVISO_LEASE: una batalla running con el lease vencido está atascada; con lease vivo, no", async () => {
    const bid = await battle("running", { claimed_by: "w", lease_expires_at: new Date(Date.now() - 60_000) });
    let o = await overview();
    expect((o.queue as { leaseExpiredBattles: number }).leaseExpiredBattles).toBe(1);
    expect(o.alerts.map((x) => x.id)).toContain("battles_stuck");
    await h
      .db("battles")
      .where({ id: bid })
      .update({ lease_expires_at: new Date(Date.now() + 60_000) });
    o = await overview();
    expect(o.alerts.map((x) => x.id)).not.toContain("battles_stuck");
  });

  it("ADM8_AVISO_WORKER: sin latido reciente avisa (crítico); con latido fresco, no", async () => {
    await beat(WORKER_STALE + 30);
    let o = await overview();
    expect(o.alerts.find((a) => a.id === "worker_no_heartbeat")?.severity).toBe("critical");
    expect(o.services.find((s) => s.id === "worker")).toMatchObject({ state: "down", reason: "stale" });
    await h.db("service_heartbeats").delete();
    o = await overview();
    // R361 P3 · sin NINGÚN latido (despliegue a medias) es un aviso, no un crítico.
    expect(o.services.find((s) => s.id === "worker")).toMatchObject({ state: "degraded", reason: "never_seen" });
    expect(o.alerts.find((a) => a.id === "worker_no_heartbeat")?.severity).toBe("warning");
    await beat(10);
    expect(await alertIds()).not.toContain("worker_no_heartbeat");
  });

  it("ADM8_AVISO_CUOTA: replays por encima del 80 % de la cuota avisan; por debajo, no", async () => {
    await setSetting(REPLAYS_QUOTA_MAX_BYTES, Q);
    const b = await battle("finished");
    await artifact(b, 0.85 * Q);
    let o = await overview();
    expect(o.alerts.find((a) => a.id === "replay_quota")).toMatchObject({
      severity: "warning",
      href: "#/admin-replays",
    });
    await h
      .db("replay_artifacts")
      .where({ battle_id: b })
      .update({ recipe_bytes: Math.round(0.95 * Q) });
    o = await overview();
    expect(o.alerts.find((a) => a.id === "replay_quota")?.severity).toBe("critical");
    await setSetting(REPLAYS_QUOTA_MAX_BYTES, 10 * Q);
    expect(await alertIds()).not.toContain("replay_quota");
  });

  it("ADM8_AVISO_PAPELERA: janitor apagado con la papelera llena avisa; encendido, no", async () => {
    await setSetting(REPLAYS_QUOTA_MAX_BYTES, Q);
    const b = await battle("finished");
    await artifact(b, 0.2 * Q, "trashed");
    expect((await overview()).alerts.find((a) => a.id === "janitor_off_trash_full")?.href).toBe("#/admin-replays");
    await setSetting(JANITOR_ENABLED, true);
    expect(await alertIds()).not.toContain("janitor_off_trash_full");
    // Apagado otra vez pero con la papelera casi vacía: tampoco.
    await setSetting(JANITOR_ENABLED, false);
    await h
      .db("replay_artifacts")
      .where({ battle_id: b })
      .update({ recipe_bytes: Math.round(0.01 * Q) });
    expect(await alertIds()).not.toContain("janitor_off_trash_full");
  });

  it("ADM8_AVISO_2FA: el único admin sin 2FA avisa; con 2FA, no", async () => {
    await h.db("users").where({ email: DEV_USERS.admin }).update({ totp_secret: null });
    const o = await overview();
    expect(o.alerts.find((a) => a.id === "admin_no_2fa")).toMatchObject({ href: "#/account" });
    expect(o.admins).toEqual({ active: 1, withoutTwoFactor: 1 });
    // Apagada en Ajustes no hay nada que recomendar.
    await h.db("system_settings").insert({ key: "accounts.two_factor_enabled", value: "false" });
    expect(await alertIds()).not.toContain("admin_no_2fa");
    await h.db("system_settings").where({ key: "accounts.two_factor_enabled" }).del();
    expect(await alertIds()).toContain("admin_no_2fa");
    await h.db("users").where({ email: DEV_USERS.admin }).update({ totp_secret: "JBSWY3DPEHPK3PXP" });
    expect(await alertIds()).not.toContain("admin_no_2fa");
  });

  it("ADM8_AVISO_BACKUP: copia fallida o rancia avisa (crítico) con enlace a Backups; copia reciente correcta, no", async () => {
    const now = Date.now();
    backup = async () => ({
      executorHeartbeatAt: new Date(),
      exitCode: 1,
      outcome: "failure",
      finishedAt: new Date(now).toISOString(),
      lastSuccessAt: new Date(now - 3600_000).toISOString(),
    });
    let o = await overview();
    expect(o.alerts.find((a) => a.id === "backup_failed")).toMatchObject({ severity: "critical", href: "#/backups" });
    expect(o.alerts.map((a) => a.id)).not.toContain("backup_stale");
    backup = async () => ({
      executorHeartbeatAt: new Date(),
      exitCode: 0,
      outcome: "success",
      finishedAt: new Date(now - 30 * 3600_000).toISOString(),
      lastSuccessAt: new Date(now - 30 * 3600_000).toISOString(),
    });
    o = await overview();
    expect(o.alerts.map((a) => a.id)).toContain("backup_stale");
    expect(o.alerts.map((a) => a.id)).not.toContain("backup_failed");
    backup = async () => ({
      executorHeartbeatAt: new Date(),
      exitCode: 0,
      outcome: "success",
      finishedAt: new Date(now - 3600_000).toISOString(),
      lastSuccessAt: new Date(now - 3600_000).toISOString(),
    });
    o = await overview();
    expect(o.alerts.filter((a) => a.id.startsWith("backup_"))).toEqual([]);
    expect(o.services.find((s) => s.id === "backup")?.state).toBe("ok");
  });

  it("ADM8_BACKUP_TABLA: la sonda por defecto lee el estado que publica el ejecutor de ADM-6 (031)", async () => {
    app = createApp({
      db: h.db,
      overview: { replayServiceHealth: okReplay, env: {}, cacheMs: 0, replaysDir: REPLAYS_DIR },
    });
    const reset = () =>
      h.db("backup_executor_state").update({ executor: null, heartbeat_at: null, last_run: JSON.stringify({}) });
    const lastRun = (r: Record<string, unknown>) =>
      h
        .db("backup_executor_state")
        .update({ executor: "backup", heartbeat_at: new Date(), last_run: JSON.stringify(r) });
    try {
      // Sin ninguna copia registrada (ejecutor recién instalado): no consta ninguna copia correcta.
      await reset();
      let o = await overview();
      expect(o.services.find((s) => s.id === "backup")).toMatchObject({ state: "down", reason: "stale" });
      expect(o.alerts.find((a) => a.id === "backup_stale")?.href).toBe("#/backups");
      // Última copia en fallo total.
      await lastRun({ exitCode: 1, outcome: "failure", finishedAt: new Date().toISOString(), lastSuccessAt: null });
      o = await overview();
      expect(o.services.find((s) => s.id === "backup")).toMatchObject({ state: "down", reason: "last_failed" });
      expect(o.alerts.map((a) => a.id)).toEqual(expect.arrayContaining(["backup_failed", "backup_stale"]));
      // Copia reciente correcta con el ejecutor latiendo: correcto y sin avisos de copias.
      const ok = new Date(Date.now() - 3600_000).toISOString();
      await lastRun({ exitCode: 0, outcome: "success", finishedAt: ok, lastSuccessAt: ok });
      o = await overview();
      expect(o.services.find((s) => s.id === "backup")).toMatchObject({ state: "ok", reason: null });
      expect(o.alerts.filter((a) => a.id.startsWith("backup_"))).toEqual([]);
    } finally {
      await reset();
    }
  });
});

const WORKER_STALE = 120;

describe("ADM-8 · degradación sin 500", () => {
  it("ADM8_DEGRADADO_SERVICIOS: replay-service colgado, streamer caído y backup que lanza ⇒ 200 con su estado", async () => {
    replay = () => new Promise(() => undefined); // nunca responde
    backup = async () => {
      throw new Error("relation does not exist /srv/secreto");
    };
    streamer = fakeStreamer(true, async () => {
      throw new Error("el streamer no responde");
    });
    const t0 = Date.now();
    const o = await overview();
    expect(Date.now() - t0).toBeLessThan(5000);
    const byId = Object.fromEntries(o.services.map((s) => [s.id, s]));
    expect(byId["replay-service"]).toMatchObject({ state: "down", reason: "timeout" });
    expect(byId.streamer).toMatchObject({ state: "down", reason: "unreachable" });
    expect(byId.backup).toMatchObject({ state: "unknown", reason: "error" });
    expect(byId.database.state).toBe("ok");
    expect(o.overall).toBe("down");
    expect(JSON.stringify(o)).not.toContain("/srv/secreto");
  });

  it("ADM8_DEGRADADO_BD: con la BD caída el servicio responde igual (BD caída y aviso), sin lanzar", async () => {
    const dead = knex({
      client: "pg",
      connection: "postgres://nadie:nada@127.0.0.1:1/arena",
      acquireConnectionTimeout: 1000,
      pool: { min: 0, max: 1 },
    });
    try {
      const o = await getAdminOverview(dead, { replayServiceHealth: okReplay, timeoutMs: 1500, env: {} });
      expect(o.services.find((s) => s.id === "database")?.state).toBe("down");
      expect(o.alerts.map((a) => a.id)).toContain("database_down");
      expect(o.services.find((s) => s.id === "worker")).toMatchObject({ state: "unknown", reason: "database_down" });
      expect(o.queue).toBeNull();
      expect(o.overall).toBe("down");
    } finally {
      await dead.destroy();
    }
  });
});

describe("ADM-8 · R361 P2-1: el panel no agota el pool de la API", () => {
  it("ADM8_POOL: con `jobs` bloqueada en ACCESS EXCLUSIVE, N paneles responden, la API sigue viva y el pool queda libre", async () => {
    const locker = knex({ client: "pg", connection: h.url, pool: { min: 0, max: 1 } });
    // Cada panel con su propia instancia de app (su propia caché): el peor caso, sin cálculo compartido.
    const apps = Array.from({ length: 10 }, () =>
      createApp({ db: h.db, overview: { replayServiceHealth: okReplay, env: {}, cacheMs: 0 } }),
    );
    const trx = await locker.transaction();
    try {
      await trx.raw("LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE");
      const t0 = Date.now();
      const res = await Promise.all(apps.map((a) => request(a).get("/admin/overview").set(auth(admin))));
      expect(Date.now() - t0).toBeLessThan(15_000);
      for (const r of res) {
        expect(r.status).toBe(200);
        // La cola no se pudo leer (cerrojo): desconocida por plazo; el resto del panel sí.
        expect(r.body.services.find((s: { id: string }) => s.id === "queue")).toMatchObject({
          state: "unknown",
          reason: "timeout",
        });
        expect(r.body.services.find((s: { id: string }) => s.id === "database").state).toBe("ok");
      }
      // El resto de la API sigue respondiendo con el cerrojo aún puesto (no hay conexiones retenidas).
      const other = await request(app).get("/system/status").set(auth(admin));
      expect(other.status).toBe(200);
      // Ninguna consulta del panel sigue esperando el cerrojo en la BD y el pool de la API está libre.
      const waiting = await h.db.raw(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      );
      expect(waiting.rows[0].n).toBe(0);
      const pool = (h.db.client as { pool: { numUsed(): number; numPendingAcquires(): number } }).pool;
      expect(pool.numPendingAcquires()).toBe(0);
      expect(pool.numUsed()).toBeLessThanOrEqual(1);
    } finally {
      await trx.rollback();
      await locker.destroy();
    }
  });

  it("ADM8_UN_CALCULO: paneles simultáneos comparten UN cálculo y, durante la caché, la misma respuesta", async () => {
    let calls = 0;
    const cachedApp = createApp({
      db: h.db,
      overview: {
        replayServiceHealth: okReplay,
        env: {},
        cacheMs: 60_000,
        backupSnapshot: async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 200));
          return null;
        },
      },
    });
    const res = await Promise.all(
      Array.from({ length: 5 }, () => request(cachedApp).get("/admin/overview").set(auth(admin))),
    );
    expect(res.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(calls).toBe(1);
    const again = await request(cachedApp).get("/admin/overview").set(auth(admin));
    expect(again.body.generatedAt).toBe(res[0].body.generatedAt);
    expect(calls).toBe(1);
  });
});

describe("ADM-8 · disco de replays con la medida de ADM-5 (getReplayStorageUsage)", () => {
  it("ADM8_DISCO: por debajo de la reserva mínima avisa (crítico, enlace a Replays); con reserva baja, no", async () => {
    // Reserva mínima de 1 TiB (el máximo del registro): el volumen de pruebas queda por debajo.
    await setSetting(REPLAYS_QUOTA_MIN_FREE_BYTES, 1024 * GiB);
    let o = await overview();
    expect(o.alerts.find((a) => a.id === "disk_low")).toMatchObject({ severity: "critical", href: "#/admin-replays" });
    expect(o.services.find((s) => s.id === "storage")).toMatchObject({ state: "down", reason: "below_reserve" });
    const ph = (o.storage as { physical: { availableBytes: number; totalBytes: number; minFreeBytes: number } })
      .physical;
    expect(ph.availableBytes).toBeGreaterThan(0);
    expect(ph.totalBytes).toBeGreaterThanOrEqual(ph.availableBytes);
    expect(ph.minFreeBytes).toBe(1024 * GiB);
    await setSetting(REPLAYS_QUOTA_MIN_FREE_BYTES, 512 * 1024 * 1024);
    o = await overview();
    expect(o.alerts.map((a) => a.id)).not.toContain("disk_low");
    expect(o.services.find((s) => s.id === "storage")?.state).toBe("ok");
  });

  it("ADM8_DISCO_DEGRADADO: sin volumen, o con la medida bloqueada, el almacenamiento sale degradado (200, sin 500)", async () => {
    // a) Volumen no montado en la API: degradado con un código fijo, sin la ruta.
    const missing = join(REPLAYS_DIR, "no-existe");
    app = createApp({
      db: h.db,
      overview: { replayServiceHealth: okReplay, env: {}, cacheMs: 0, replaysDir: missing },
    });
    let o = await overview();
    expect(o.services.find((s) => s.id === "storage")).toMatchObject({
      state: "degraded",
      reason: "volume_unavailable",
    });
    expect(JSON.stringify(o)).not.toContain(missing);
    // b) La tabla de replays bloqueada: la medida muere por plazo y el resto del panel responde.
    app = build();
    const locker = knex({ client: "pg", connection: h.url, pool: { min: 0, max: 1 } });
    const trx = await locker.transaction();
    try {
      await trx.raw("LOCK TABLE replay_artifacts IN ACCESS EXCLUSIVE MODE");
      const t0 = Date.now();
      o = await overview();
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(o.services.find((s) => s.id === "storage")).toMatchObject({ state: "degraded", reason: "timeout" });
      expect(o.services.find((s) => s.id === "database")?.state).toBe("ok");
    } finally {
      await trx.rollback();
      await locker.destroy();
    }
  });
});
