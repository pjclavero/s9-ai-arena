/**
 * V1 · Administración web, lote C, contra PostgreSQL REAL y la API real (HTTP).
 *
 *  - LOTEC_AUDIT_*  · W-15: filtros por acción, autor y fecha, recorrido completo del historial y detalle sin secretos.
 *  - LOTEC_BUILD_*  · supervisión de `bot-build-worker` en «Estado y avisos».
 *  - LOTEC_CHECKS_* · W-17: versiones en ejecución y comprobaciones de readiness, en sólo lectura.
 * La lista permitida del detalle se prueba campo a campo en services/audit-detail.test.ts, y la migración 036, en
 * db/migration-036.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import knex from "knex";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { DEFAULT_LOCK_TIMEOUT_MS } from "../../bot-manager/src/build-worker.js";
import { BUILD_LOCK_S } from "./services/admin-overview.js";
import { READINESS_CHECKS } from "../../../packages/readiness/checks.js";
import { REPLAYS_QUOTA_MIN_FREE_BYTES } from "../../../packages/system-settings/replay-settings.js";
import { getPlatformChecks, sameCommit, type PlatformCheckDeps } from "./services/platform-checks.js";

const API_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

const replaysDir = mkdtempSync(join(tmpdir(), "lotec-replays-"));

let h: TestDbHandle;
let app: Express;
let admin: string;
let organizer: string;
let moderator: string;
let user: string;
let adminId: string;
let userId: string;
/** Lo que contesta cada servicio a `/version`; el que no está, no contesta. */
let versions: Record<string, unknown>;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  const checks: PlatformCheckDeps = {
    env: { BUILD_COMMIT: API_COMMIT },
    timeoutMs: 800,
    fetchVersion: async (id) => {
      if (!(id in versions)) throw new Error("connect ECONNREFUSED 10.9.8.7:1234");
      return versions[id];
    },
  };
  app = createApp({
    db: h.db,
    overview: {
      cacheMs: 0,
      env: {},
      replaysDir,
      replayServiceHealth: async () => ({ state: "ok", reason: null }),
    },
    platformChecks: checks,
  });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  moderator = await tokenFor(h.db, DEV_USERS.moderator);
  user = await tokenFor(h.db, DEV_USERS.user);
  adminId = (await h.db("users").where({ email: DEV_USERS.admin }).first()).id;
  userId = (await h.db("users").where({ email: DEV_USERS.user }).first()).id;
}, 180_000);
afterAll(async () => {
  await h.stop();
  rmSync(replaysDir, { recursive: true, force: true });
});

describe("permisos de las lecturas del lote C", () => {
  it.each(["/admin/audit-log", "/admin/platform-checks"])("LOTEC_PERMISOS: %s sólo la lee un admin", async (path) => {
    for (const t of [user, organizer, moderator]) {
      const r = await request(app).get(path).set(auth(t));
      expect(r.status).toBe(403);
      expect(r.body.versions ?? r.body[0]).toBeUndefined();
    }
    expect((await request(app).get(path)).status).toBe(401);
    expect((await request(app).get(path).set(auth(admin))).status).toBe(200);
  });
});

describe("W-15 · auditoría", () => {
  interface Entry {
    id: string;
    action: string;
    target: string;
    actorId?: string;
    actorName?: string;
    at: string;
    cursor: string;
    detailFields: { field: string; value: unknown }[];
    detailHidden: number;
  }
  const list = async (query: Record<string, string | number>) => {
    const r = await request(app).get("/admin/audit-log").query(query).set(auth(admin));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as Entry[];
  };
  const add = (rows: Record<string, unknown>[]) =>
    h.db("audit_log").insert(
      rows.map((r) => ({
        actor_id: null,
        target: "t",
        ...r,
        detail: JSON.stringify(r.detail ?? {}),
      })),
    );
  /** Recorre todo desde el principio, como la pantalla: el cursor de la última entrada pide la página siguiente. */
  async function walk(query: Record<string, string>, limit: number): Promise<string[]> {
    const seen: string[] = [];
    let cursor = "";
    for (let page = 0; page < 50; page++) {
      const rows: Entry[] = await list({ ...query, limit, ...(cursor ? { cursor } : {}) });
      seen.push(...rows.map((r) => r.target));
      if (rows.length < limit) return seen;
      cursor = rows[rows.length - 1]!.cursor;
    }
    throw new Error("el recorrido no termina");
  }

  it("LOTEC_AUDIT_RECORRIDO: recorre todo el historial, sin saltos ni repetidos, con entradas del mismo instante", async () => {
    // Una sola sentencia: el mismo `at` para todas; y otras separadas por microsegundos dentro del mismo milisegundo.
    await add(Array.from({ length: 7 }, (_, i) => ({ action: "lotec.walk", target: `mismo-${i}` })));
    for (let i = 0; i < 5; i++) {
      const at = h.db.raw("?::timestamptz", [`2026-01-02T03:04:05.67810${i}Z`]);
      await add([{ action: "lotec.walk", target: `us-${i}`, at }]);
    }
    const want = [...Array.from({ length: 7 }, (_, i) => `mismo-${6 - i}`), "us-4", "us-3", "us-2", "us-1", "us-0"];
    for (const limit of [1, 2, 3, 100]) expect(await walk({ action: "lotec.walk" }, limit), `${limit}`).toEqual(want);
  });

  it("LOTEC_AUDIT_CURSOR: un cursor roto, antiguo o con un id imposible es un 400, nunca la primera página", async () => {
    const forged = (k: unknown) =>
      Buffer.from(JSON.stringify({ v: 2, t: "2026-01-01T00:00:00.000000Z", k: [k] })).toString("base64url");
    for (const cursor of ["roto", forged("99999999999999999999"), forged(7), forged("x")]) {
      expect((await request(app).get("/admin/audit-log").query({ cursor }).set(auth(admin))).status).toBe(400);
    }
  });

  it("LOTEC_AUDIT_ACCION: filtra por el texto de la acción; % y _ no son comodines", async () => {
    await add([
      { action: "lotec.uno_a", target: "a" },
      { action: "lotec.unoxa", target: "b" },
      { action: "otra.cosa", target: "c" },
    ]);
    expect((await list({ action: "LOTEC.UNO" })).map((r) => r.target)).toEqual(["b", "a"]);
    expect((await list({ action: "uno_a" })).map((r) => r.target)).toEqual(["a"]);
    expect(await list({ action: "lotec%uno" })).toEqual([]);
  });

  it("LOTEC_AUDIT_AUTOR: filtra por nombre, correo o identificador, y enseña el nombre", async () => {
    await add([
      { action: "lotec.autor", target: "admin", actor_id: adminId },
      { action: "lotec.autor", target: "user", actor_id: userId },
      { action: "lotec.autor", target: "nadie" },
    ]);
    const by = async (actor: string) => (await list({ action: "lotec.autor", actor })).map((r) => r.target);
    expect(await by("DEV-ADM")).toEqual(["admin"]);
    expect(await by(DEV_USERS.user)).toEqual(["user"]);
    expect(await by(adminId)).toEqual(["admin"]);
    expect(await by("no-existe")).toEqual([]);
    const rows = await list({ action: "lotec.autor" });
    expect(rows.map((r) => [r.target, r.actorName, r.actorId])).toEqual([
      ["nadie", undefined, undefined],
      ["user", "dev-user", userId],
      ["admin", "dev-admin", adminId],
    ]);
    // El correo sirve para buscar, pero no se devuelve.
    expect(JSON.stringify(rows)).not.toContain(DEV_USERS.user);
  });

  it("LOTEC_AUDIT_FECHA: desde incluido, hasta excluido, y se combina con lo demás", async () => {
    for (const d of ["2026-03-01", "2026-03-02", "2026-03-03"]) {
      await add([{ action: "lotec.fecha", target: d, at: `${d}T00:00:00Z` }]);
    }
    const on = async (q: Record<string, string>) => (await list({ action: "lotec.fecha", ...q })).map((r) => r.target);
    expect(await on({ from: "2026-03-02T00:00:00Z" })).toEqual(["2026-03-03", "2026-03-02"]);
    expect(await on({ to: "2026-03-02T00:00:00Z" })).toEqual(["2026-03-01"]);
    expect(await on({ from: "2026-03-02T00:00:00+01:00", to: "2026-03-03T00:00:00Z" })).toEqual(["2026-03-02"]);
    for (const bad of [
      { from: "ayer" },
      { to: "2026-02-30T00:00:00Z" },
      { from: "2026-03-02" },
      { from: "2026-03-02T00:00:00Z", to: "2026-03-02T00:00:00Z" },
      { action: "x".repeat(101) },
      { actor: "x".repeat(101) },
    ]) {
      const r = await request(app).get("/admin/audit-log").query(bad).set(auth(admin));
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("LOTEC_AUDIT_DETALLE: enseña lo permitido; de una entrada antigua no sale ni el valor ni el nombre del resto", async () => {
    const token = "Zk3v9QmT0pLxW7rYb1NcUe5HsAg8DjFo2iKq4MwXyRt";
    await add([
      {
        action: "lotec.detalle",
        detail: {
          reason: "limpieza",
          bytes: 2048,
          recoveryToken: token,
          link: `https://arena.example/#/recover/${token}`,
          note: `enlace #/invite/${token}`,
        },
      },
    ]);
    const [row] = await list({ action: "lotec.detalle" });
    expect(row!.detailFields).toEqual(
      expect.arrayContaining([
        { field: "reason", value: "limpieza" },
        { field: "bytes", value: 2048 },
      ]),
    );
    expect(row!.detailFields).toHaveLength(2);
    expect(row!.detailHidden).toBe(3);
    const body = JSON.stringify(row);
    for (const no of [token, "recoveryToken", "arena.example", "invite", '"detail"']) expect(body).not.toContain(no);
  });
});

describe("supervisión de bot-build-worker en «Estado y avisos»", () => {
  const beat = async (secondsAgo: number, service = "bot-build-worker") => {
    await h.db("service_heartbeats").where({ service }).delete();
    await h.db("service_heartbeats").insert({
      service,
      beat_at: ago(secondsAgo),
      started_at: ago(3600),
      build_commit: "abc1234",
    });
  };
  const job = (o: Record<string, unknown> = {}) =>
    h.db("jobs").insert({ kind: "bot_build", payload: JSON.stringify({ version: 1 }), ...o });
  const read = async () => {
    const r = await request(app).get("/admin/overview").set(auth(admin));
    expect(r.status).toBe(200);
    return {
      overall: r.body.overall as string,
      service: r.body.services.find((s: { id: string }) => s.id === "build-worker"),
      alerts: r.body.alerts
        .filter((a: { id: string }) => a.id.startsWith("build_worker"))
        .map((a: { id: string; severity: string }) => [a.id, a.severity]),
      builds: r.body.builds,
      version: r.body.version.buildWorker,
    };
  };

  beforeEach(async () => {
    await h.db("jobs").delete();
    await h.db("service_heartbeats").delete();
    await h.db("maintenance_state").update({ active: false, reason: null, started_at: null, expires_at: null });
    // Lo demás, sano: el estado general sólo puede depender del worker de builds.
    await beat(5, "tournament-worker");
    await h.db("users").update({ totp_secret: "JBSWY3DPEHPK3PXP" });
    await h.db("backup_executor_state").update({
      heartbeat_at: h.db.fn.now(),
      last_run: JSON.stringify({
        exitCode: 0,
        outcome: "success",
        finishedAt: ago(60).toISOString(),
        lastSuccessAt: ago(60).toISOString(),
      }),
    });
    await h
      .db("system_settings")
      .insert({ key: REPLAYS_QUOTA_MIN_FREE_BYTES, value: JSON.stringify(512 * 1024 * 1024) })
      .onConflict("key")
      .merge();
  });

  it("LOTEC_BUILD_SIN_LATIDO: un worker anterior, que nunca ha latido, no da alarma ni empeora el estado general", async () => {
    const without = await read();
    expect(without.service).toMatchObject({ state: "unknown", reason: "not_reported", lastSeenAt: null });
    expect(without.alerts).toEqual([]);
    expect(without.overall).toBe("ok");
  });

  it("LOTEC_BUILD_ACTIVO: con latido reciente está correcto y dice su versión y el trabajo en curso", async () => {
    await beat(5);
    await job({ status: "running", locked_at: ago(90), locked_by: "w", attempts: 1 });
    await job({ run_after: ago(1200) });
    const o = await read();
    // Uno esperando mucho detrás de otro en curso es lo normal: valida de uno en uno.
    expect(o.service).toMatchObject({ state: "ok", reason: null });
    expect(o.alerts).toEqual([]);
    expect(o.version.commit).toBe("abc1234");
    expect(o.builds).toMatchObject({ queued: 1, running: 1, overdue: 0, maintenance: false });
    expect(o.builds.runningSeconds).toBeGreaterThanOrEqual(90);
    expect(o.builds.oldestReadySeconds).toBeGreaterThanOrEqual(1200);
  });

  it("LOTEC_BUILD_CAIDO: sin señal más de 120 s es crítico, como el otro worker; al volver, desaparece", async () => {
    await beat(300);
    const o = await read();
    expect(o.service).toMatchObject({ state: "down", reason: "stale" });
    expect(o.alerts).toEqual([["build_worker_no_heartbeat", "critical"]]);
    expect(o.overall).toBe("down");
    await beat(100);
    expect((await read()).alerts).toEqual([]);
  });

  it("LOTEC_BUILD_PLAZO: el plazo de un build es el mismo aquí y en el worker", () => {
    expect(BUILD_LOCK_S * 1000).toBe(DEFAULT_LOCK_TIMEOUT_MS);
  });

  it("LOTEC_BUILD_ATASCADO: sin señal y con un trabajo pasado de plazo, dice que está atascado", async () => {
    await beat(300);
    await job({ status: "running", locked_at: ago(700), locked_by: "w", attempts: 1 });
    const o = await read();
    expect(o.service).toMatchObject({ state: "down", reason: "stuck_job" });
    expect(o.builds).toMatchObject({ running: 0, overdue: 1 });
  });

  it("LOTEC_BUILD_NO_CONSUME: late pero nadie toma lo que está listo desde hace más de 10 min", async () => {
    await beat(5);
    await job({ run_after: ago(500) });
    expect((await read()).service.state).toBe("ok");
    await job({ run_after: ago(900) });
    const o = await read();
    expect(o.service).toMatchObject({ state: "degraded", reason: "not_consumed" });
    expect(o.alerts).toEqual([["build_worker_not_consuming", "warning"]]);
    // Sin latido registrado también se ve: la cola la conoce la BD.
    await h.db("service_heartbeats").where({ service: "bot-build-worker" }).delete();
    expect((await read()).service.reason).toBe("not_consumed");
    // En modo mantenimiento no toma trabajos a propósito.
    await beat(5);
    await h.db("maintenance_state").update({ active: true, reason: "manual", started_at: ago(60) });
    const m = await read();
    expect(m.service.state).toBe("ok");
    expect(m.alerts).toEqual([]);
    expect(m.builds.maintenance).toBe(true);
  });
});

describe("W-17 · versiones y comprobaciones", () => {
  interface Row {
    id: string;
    result: string;
    reason: string | null;
    commit?: string | null;
    observedAt: string | null;
  }
  const read = async () => {
    const r = await request(app).get("/admin/platform-checks").set(auth(admin));
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    const body = r.body as { versions: Row[]; checks: Row[]; summary: Record<string, number> };
    const row = (rows: Row[], id: string) => rows.find((x) => x.id === id)!;
    return { body, version: (id: string) => row(body.versions, id), check: (id: string) => row(body.checks, id) };
  };
  const backup = (o: Record<string, unknown>) =>
    h.db("backup_executor_state").update({
      executor: "backup-executor:maquina-interna:1",
      heartbeat_at: ago(5),
      snapshots_at: ago(5),
      repo: JSON.stringify({ ok: true, checkedAt: ago(5).toISOString() }),
      ...o,
    });
  const run = (hoursAgo: number, exitCode = 0) =>
    JSON.stringify({ exitCode, finishedAt: ago(hoursAgo * 3600).toISOString() });
  const snapshot = (hoursAgo: number, sizeBytes: number | null = 1000, tags = ["s9-arena-data"]) => ({
    id: "ab".repeat(32),
    shortId: "abababab",
    time: ago(hoursAgo * 3600).toISOString(),
    tags,
    host: "maquina-interna",
    sizeBytes,
  });
  /** La BD sólo admite el camino real de una orden: pendiente, en curso y terminada. */
  const operation = async (kind: string, status: string, daysAgo: number, o: { params?: object; result?: object }) => {
    const [op] = await h
      .db("admin_operations")
      .insert({ kind, status: "pending", params: JSON.stringify(o.params ?? {}) })
      .returning("id");
    const row = () => h.db("admin_operations").where({ id: op.id });
    await row().update({ status: "running", lease_owner: "t", lease_expires_at: ago(-60) });
    await row().update({
      status,
      lease_owner: null,
      lease_expires_at: null,
      finished_at: ago(daysAgo * 86_400),
      result: o.result ? JSON.stringify(o.result) : null,
    });
  };
  const rehearsal = (status: string, daysAgo: number, result?: object) =>
    operation("restore.rehearsal", status, daysAgo, { params: { snapshotId: "ab".repeat(32) }, result });
  const verify = (status: string, daysAgo: number, check: string, manifest: string) =>
    operation("backup.verify", status, daysAgo, {
      params: manifest === "skipped" ? {} : { snapshotId: "ab".repeat(32) },
      result: { check, manifest },
    });

  beforeEach(async () => {
    versions = {};
    await h.db("service_heartbeats").delete();
    await h.db("admin_operations").whereIn("kind", ["restore.rehearsal", "backup.verify"]).delete();
    await h.db("backup_executor_state").update({
      executor: null,
      heartbeat_at: null,
      snapshots_at: null,
      repo: "{}",
      last_run: "{}",
      snapshots: "[]",
    });
  });

  it("LOTEC_CHECKS_VERSIONES: compara cada servicio con la API y dice cuándo lo supo", async () => {
    versions = {
      web: API_COMMIT.slice(0, 12),
      "arena-engine": "fedcba9876543210",
      gateway: "unknown",
      streamer: "/srv/x y",
    };
    await h.db("service_heartbeats").insert([
      { service: "tournament-worker", beat_at: ago(10), build_commit: API_COMMIT },
      { service: "bot-build-worker", beat_at: ago(600), build_commit: API_COMMIT },
    ]);
    const { version } = await read();
    expect(version("api")).toMatchObject({ result: "ok", reason: "reference", commit: API_COMMIT });
    expect(version("web")).toMatchObject({ result: "ok", reason: null });
    expect(version("arena-engine")).toMatchObject({
      result: "different",
      reason: "maybe_deliberate",
      commit: "fedcba9876543210",
    });
    expect(version("gateway")).toMatchObject({ result: "missing", reason: "no_identity", commit: null });
    expect(version("streamer")).toMatchObject({ result: "missing", reason: "no_identity", commit: null });
    expect(version("tournament-worker")).toMatchObject({ result: "ok", reason: null });
    expect(Date.now() - Date.parse(version("tournament-worker").observedAt!)).toBeGreaterThanOrEqual(10_000);
    expect((await read()).body.summary).toMatchObject({ different: 1 });
    // Un latido viejo no dice qué corre ahora, aunque su versión coincida.
    expect(version("bot-build-worker")).toMatchObject({ result: "stale", reason: "no_signal" });
  });

  it("LOTEC_CHECKS_NO_COMPROBABLE: lo que no contesta o sólo sabe el servidor nunca sale como correcto", async () => {
    const { body, version, check } = await read();
    for (const id of ["web", "gateway", "arena-engine", "replay-service", "map-service", "bot-manager", "streamer"]) {
      expect(version(id), id).toMatchObject({ result: "not_checkable", reason: "no_answer", observedAt: null });
    }
    // El mismo criterio que «Estado y avisos»: sin latido registrado, el worker de validación no es un fallo.
    expect(version("bot-build-worker")).toMatchObject({ result: "not_checkable", reason: "not_reported" });
    expect(version("tournament-worker")).toMatchObject({ result: "missing", reason: "never_seen" });
    for (const id of ["backup", "third-party"]) expect(version(id).result).toBe("not_checkable");
    for (const id of [
      "storage.writable",
      "security.secret_mounted",
      "security.deployed_version",
      "security.version_overrides",
      "security.version_overrides_declared",
      "security.host_permissions",
      "gate.s9_enable_real_battle_runs",
      "gate.s9_public_spectate_enabled",
      "diagnostics.bundle_redacted",
      "drift.images",
    ]) {
      expect(check(id), id).toMatchObject({ result: "not_checkable", reason: "host_only", observedAt: null });
    }
    expect(body.summary.not_checkable).toBe(
      [...body.versions, ...body.checks].filter((r) => r.result === "not_checkable").length,
    );
    expect(JSON.stringify(body)).not.toMatch(/ready|listo/i);
  });

  it("LOTEC_CHECKS_CATALOGO: están todas las comprobaciones del motor de readiness, y ninguna inventada", async () => {
    const ids = (await read()).body.checks.map((c) => c.id);
    const extra = ["database.migrations", "drift.images"];
    expect([...ids].sort()).toEqual([...READINESS_CHECKS.map((c) => c.id), ...extra].sort());
  });

  it("LOTEC_CHECKS_COPIAS: último resultado y su fecha; si falta, falló o es antiguo, se avisa", async () => {
    const ids = [
      "backup.process_alive",
      "backup.last_run_success",
      "backup.last_snapshot_verified",
      "backup.pg_dump_checksum_verified",
      "backup.restore_verified",
    ];
    const states = async () => {
      const { check } = await read();
      return ids.map((id) => check(id)).map((c) => [c.result, c.reason]);
    };
    // Nada consta.
    expect(await states()).toEqual([
      ["missing", "never_seen"],
      ["missing", "never_ran"],
      ["missing", "never_listed"],
      ["missing", "never_reread"],
      ["missing", "never_rehearsed"],
    ]);

    // Todo reciente y correcto, con la fecha de cada resultado (no la de la consulta).
    await backup({ last_run: run(2), snapshots: JSON.stringify([snapshot(2)]) });
    await rehearsal("done", 3);
    expect(await states()).toEqual(ids.map(() => ["ok", null]));
    const { check } = await read();
    expect(Date.now() - Date.parse(check("backup.last_run_success").observedAt!)).toBeGreaterThan(7_000_000);
    expect(Date.now() - Date.parse(check("backup.restore_verified").observedAt!)).toBeGreaterThan(250_000_000);

    // Antiguo. Del ensayo sólo se dice cuándo fue: no hay un plazo a partir del cual sea malo.
    await backup({ heartbeat_at: ago(600), last_run: run(30), snapshots: JSON.stringify([snapshot(30)]) });
    await h.db("admin_operations").where({ kind: "restore.rehearsal" }).delete();
    await rehearsal("done", 400);
    expect(await states()).toEqual([
      ["stale", "no_signal"],
      ["stale", "copy_old"],
      ["stale", "copy_old"],
      ["ok", null],
      ["ok", null],
    ]);

    // Con fallo: manda el último resultado, aunque antes hubiera uno bueno. La copia de secretos no cuenta como datos.
    await backup({ last_run: run(1, 1), snapshots: JSON.stringify([snapshot(1, 10, ["s9-arena-secrets"])]) });
    await rehearsal("failed", 1);
    expect(await states()).toEqual([
      ["ok", null],
      ["warning", "last_failed"],
      ["warning", "no_copies"],
      ["warning", "rehearsal_failed"],
      ["warning", "rehearsal_failed"],
    ]);
    await backup({ repo: JSON.stringify({ ok: false }), last_run: run(1, 2), snapshots: "[]" });
    expect((await states()).slice(1, 3)).toEqual([
      ["warning", "partial"],
      ["warning", "repo_unreachable"],
    ]);
    await backup({ snapshots: JSON.stringify([snapshot(1, 0)]) });
    expect((await states())[2]).toEqual(["warning", "empty_copy"]);
    await backup({ snapshots: JSON.stringify([snapshot(1, null)]) });
    expect((await states())[2]).toEqual(["missing", "unknown_size"]);
  });

  it("LOTEC_CHECKS_VERIFICAR: manda la última orden que releyó una copia, sea ensayo o verificación", async () => {
    await backup({ last_run: run(2), snapshots: JSON.stringify([snapshot(2)]) });
    const both = async () => {
      const { check } = await read();
      return ["backup.pg_dump_checksum_verified", "backup.restore_verified"].map((id) => check(id).reason);
    };
    await rehearsal("done", 5);
    expect(await both()).toEqual([null, null]);
    // Verificar sin elegir copia no relee ninguna: no dice nada de esta comprobación.
    await verify("failed", 4, "failed", "skipped");
    expect(await both()).toEqual([null, null]);
    await verify("failed", 3, "ok", "failed");
    expect(await both()).toEqual(["verify_failed", null]);
    await verify("done", 2, "ok", "ok");
    expect(await both()).toEqual([null, null]);
    await rehearsal("failed", 1);
    expect(await both()).toEqual(["rehearsal_failed", "rehearsal_failed"]);
  });

  it("LOTEC_CHECKS_REPOSITORIO: el fallo de la verificación no lo borra el listado siguiente, sí una verificación buena", async () => {
    await verify("failed", 1, "failed", "skipped");
    // El ejecutor acaba de listar el repositorio sin problemas.
    await backup({ last_run: run(2), snapshots: JSON.stringify([snapshot(2)]) });
    const c = (await read()).check("backup.last_snapshot_verified");
    expect(c).toMatchObject({ result: "warning", reason: "integrity_failed" });
    expect(Date.now() - Date.parse(c.observedAt!)).toBeGreaterThan(80_000_000);
    // Una orden que no llegó a comprobar nada no lo tapa.
    await operation("backup.verify", "failed", 0.5, { result: { error: "lease_expired" } });
    expect((await read()).check("backup.last_snapshot_verified").reason).toBe("integrity_failed");
    await verify("done", 0.1, "ok", "skipped");
    expect((await read()).check("backup.last_snapshot_verified")).toMatchObject({ result: "ok", reason: null });
  });

  it("LOTEC_CHECKS_ESQUEMA: un ensayo de una copia con otro esquema no se da por bueno sin más", async () => {
    await backup({ last_run: run(2), snapshots: JSON.stringify([snapshot(2)]) });
    await rehearsal("done", 2, { migrations: { compatible: true } });
    expect((await read()).check("backup.restore_verified")).toMatchObject({ result: "ok", reason: null });
    await rehearsal("done", 1, { migrations: { compatible: false } });
    const { check } = await read();
    expect(check("backup.restore_verified")).toMatchObject({ result: "warning", reason: "rehearsal_other_schema" });
    expect(check("backup.pg_dump_checksum_verified")).toMatchObject({ result: "ok", reason: null });
  });

  it("LOTEC_CHECKS_MIGRADA: un ensayo anterior a la última migración deja de darse por bueno", async () => {
    await backup({ last_run: run(2), snapshots: JSON.stringify([snapshot(2)]) });
    const applied = (await h.db("knex_migrations").select("name")).length;
    await rehearsal("done", 2, { migrations: { compatible: true, snapshot: applied, live: applied } });
    expect((await read()).check("backup.restore_verified")).toMatchObject({ result: "ok", reason: null });
    await h.db("knex_migrations").insert({ name: "999_posterior", batch: 99, migration_time: new Date() });
    try {
      const { check } = await read();
      expect(check("backup.restore_verified")).toMatchObject({ result: "warning", reason: "rehearsal_other_schema" });
      expect(check("backup.pg_dump_checksum_verified")).toMatchObject({ result: "ok", reason: null });
    } finally {
      await h.db("knex_migrations").where({ name: "999_posterior" }).delete();
    }
  });

  it("LOTEC_CHECKS_SIN_TERMINAR: una orden en curso, cancelada o caducada no tapa el resultado anterior", async () => {
    await backup({ last_run: run(2), snapshots: JSON.stringify([snapshot(2)]) });
    await rehearsal("done", 3);
    const before = (await read()).check("backup.restore_verified");
    expect(before).toMatchObject({ result: "ok", reason: null });
    const ids = ["backup.pg_dump_checksum_verified", "backup.restore_verified"];
    const same = async (when: string) => {
      const { check } = await read();
      for (const id of ids) expect(check(id), when).toMatchObject({ result: "ok", observedAt: before.observedAt });
    };
    const kind = "restore.rehearsal";
    for (const [from, to] of [
      ["pending", "cancelled"],
      ["awaiting_confirmation", "expired"],
    ]) {
      const [op] = await h.db("admin_operations").insert({ kind, status: from }).returning("id");
      await same(from!);
      await h
        .db("admin_operations")
        .where({ id: op.id })
        .update({ status: to, finished_at: ago(60) });
      await same(to!);
    }
    const [op] = await h.db("admin_operations").insert({ kind, status: "pending" }).returning("id");
    await h
      .db("admin_operations")
      .where({ id: op.id })
      .update({ status: "running", lease_owner: "t", lease_expires_at: ago(-60), started_at: ago(5) });
    await same("running");
  });

  it("LOTEC_CHECKS_MIGRACIONES: avisa si falta una migración o hay una que esta versión no conoce", async () => {
    expect((await read()).check("database.migrations")).toMatchObject({ result: "ok", reason: null });
    const [last] = await h.db("knex_migrations").orderBy("id", "desc").limit(1);
    await h.db("knex_migrations").insert({ name: "999_del_futuro", batch: 99, migration_time: new Date() });
    try {
      expect((await read()).check("database.migrations").reason).toBe("migrations_unknown");
      await h.db("knex_migrations").where({ id: last.id }).delete();
      expect((await read()).check("database.migrations").reason).toBe("migrations_pending");
    } finally {
      await h.db("knex_migrations").where({ name: "999_del_futuro" }).delete();
      await h.db("knex_migrations").where({ id: last.id }).delete();
      await h.db("knex_migrations").insert(last);
    }
  });

  it("LOTEC_CHECKS_SIN_FUGAS: ni máquinas, ni direcciones, ni mensajes de error", async () => {
    versions = { web: "https://interno.example:8443/x" };
    await backup({ last_run: run(1), snapshots: JSON.stringify([snapshot(1)]) });
    const body = JSON.stringify((await read()).body);
    expect(body).not.toMatch(/maquina-interna|interno\.example|https?:|ECONN|10\.9\.8\.7|:\d{4}\/|abababab/);
  });

  it("LOTEC_CHECKS_SIN_BD: con la base de datos caída contesta, avisa y no da nada por bueno", async () => {
    const dead = knex({
      client: "pg",
      connection: "postgres://nadie:nada@127.0.0.1:1/arena",
      acquireConnectionTimeout: 1000,
      pool: { min: 0, max: 1 },
    });
    try {
      const o = await getPlatformChecks(dead as never, { env: {}, fetchVersion: async () => API_COMMIT });
      const check = (id: string) => o.checks.find((c) => c.id === id)!;
      expect(check("diagnostics.db_canary")).toMatchObject({ result: "warning", reason: "database_down" });
      expect(check("database.migrations").result).toBe("not_checkable");
      expect(check("backup.restore_verified").result).toBe("not_checkable");
      // Sin identidad propia no hay con qué comparar: tampoco es «correcto».
      expect(o.versions.find((v) => v.id === "api")).toMatchObject({ result: "missing", reason: "no_identity" });
      expect(o.versions.find((v) => v.id === "web")).toMatchObject({ result: "not_checkable", reason: "no_reference" });
      expect(o.summary.ok).toBe(0);
    } finally {
      await dead.destroy();
    }
  });

  describe("lectura real de /version", () => {
    let srv: Server;
    let url: string;
    let reply: (path: string) => { status: number; body: string; location?: string };
    beforeAll(async () => {
      srv = createServer((req, res) => {
        const r = reply(req.url ?? "");
        res.writeHead(r.status, r.location ? { location: r.location } : { "content-type": "application/json" });
        res.end(r.body);
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    });
    afterAll(() => new Promise<void>((r) => srv.close(() => r())));

    it("LOTEC_CHECKS_HTTP: lee el commit; un error, una redirección o un cuerpo roto no son una respuesta", async () => {
      const engine = async () => {
        const env = { BUILD_COMMIT: API_COMMIT, ARENA_ENGINE_URL: `${url}/` };
        const o = await getPlatformChecks(h.db, { env, timeoutMs: 1500 });
        return o.versions.find((v) => v.id === "arena-engine")!;
      };
      const paths: string[] = [];
      reply = (p) => {
        paths.push(p);
        return { status: 200, body: JSON.stringify({ service: "arena-engine", commit: API_COMMIT }) };
      };
      expect(await engine()).toMatchObject({ result: "ok", commit: API_COMMIT });
      expect(paths).toEqual(["/version"]);
      for (const bad of [
        { status: 503, body: JSON.stringify({ commit: API_COMMIT }) },
        { status: 302, body: "", location: `${url}/otra` },
        { status: 200, body: "<html>" },
      ]) {
        reply = (p) => (p === "/otra" ? { status: 200, body: JSON.stringify({ commit: API_COMMIT }) } : bad);
        expect(await engine(), JSON.stringify(bad)).toMatchObject({ result: "not_checkable", reason: "no_answer" });
      }
    }, 30_000);
  });

  it("LOTEC_CHECKS_COMMIT: compara commits abreviados, con un mínimo de 7 caracteres", () => {
    expect(sameCommit("0123456", API_COMMIT)).toBe(true);
    expect(sameCommit(API_COMMIT.toUpperCase(), API_COMMIT)).toBe(true);
    expect(sameCommit("012345", API_COMMIT)).toBe(false);
    expect(sameCommit("0123457", API_COMMIT)).toBe(false);
  });
});
