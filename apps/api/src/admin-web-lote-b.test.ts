/**
 * V1 · Administración web, lote B, contra PostgreSQL REAL y la API real (HTTP).
 *
 *  - W-11 · captura de bandera: el valor guardado manda sobre `S9_CTF_PRACTICE_ENABLED` en los dos sentidos; una fila
 *    corrupta vuelve al entorno; crear, comprobar reglas y el catálogo lo respetan; el panel no da la cola por parada.
 *    Que el worker no las ejecute se prueba en apps/tournament-worker/src/adm4-battles-queue.test.ts (LOTEB_W11_*).
 *  - W-14 · lo que la pantalla de copias enseña: horario aplicado, cambio pendiente y próxima ejecución.
 *  - Los cuatro ajustes: sólo admin, auditados con valor anterior y nuevo, 409 por versión y valores inválidos 422/400.
 * W-12 (control de tasa) se prueba en eq5b-streaming-admin.test.ts y apps/streamer/src/control-admin.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { appliedSchedule, nextScheduledRun } from "./services/admin-backups.js";
import { createPublishedBot, type TestBot } from "../../tournament-worker/src/testing/fixtures.js";

const ENV = "S9_CTF_PRACTICE_ENABLED";
const savedEnv = process.env[ENV];
const CTF = "battles.ctf_enabled";
const KEYS = [CTF, "streaming.rate_control", "backup.daily_time_utc", "backup.replay_retention_days"];

let h: TestDbHandle;
let app: Express;
let admin: string;
let moderator: string;
let user: string;
const bots: TestBot[] = [];
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, anonQuota: { max: 10_000, windowMs: 3600_000 }, overview: { cacheMs: 0 } });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  moderator = await tokenFor(h.db, DEV_USERS.moderator);
  user = await tokenFor(h.db, DEV_USERS.user);
  const owner = await h.db("users").where({ email: DEV_USERS.user }).first();
  for (let i = 0; i < 4; i++) bots.push(await createPublishedBot(h.db, `loteb-${i + 1}`, { ownerId: owner.id }));
}, 180_000);
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  delete process.env[ENV];
  await h.db("system_settings").whereIn("key", KEYS).delete();
});
afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV];
  else process.env[ENV] = savedEnv;
});

const setRow = (key: string, value: unknown) =>
  h
    .db("system_settings")
    .insert({ key, value: JSON.stringify(value) })
    .onConflict("key")
    .merge();
const patch = (t: string, key: string, value: unknown, expectedVersion = 0) =>
  request(app)
    .patch("/admin/settings")
    .set(auth(t))
    .send({ changes: [{ key, value, expectedVersion }] });
const ctfBattle = () => ({
  mode: "capture_the_flag",
  rulesetId: "capture-the-flag-mvp",
  mapId: "mvp-arena-01",
  participants: bots.map((b, i) => ({ botId: b.botId, version: 1, team: i < 2 ? "red" : "blue" })),
  rules: { preset: "ctf", teamSize: 2 },
});
const post = (path: string) => request(app).post(path).set(auth(user)).send(ctfBattle());

describe("Lote B · los cuatro ajustes", () => {
  it.each([
    [CTF, true, "no"],
    ["streaming.rate_control", "capped", "vbr"],
    ["backup.daily_time_utc", "05:30", "5:30"],
    ["backup.replay_retention_days", 30, 0],
  ])("LOTEB_AJUSTE %s: sólo admin, auditado, 409 por versión y valor inválido rechazado", async (key, good, bad) => {
    expect((await request(app).patch("/admin/settings").send({ changes: [] })).status).toBe(401);
    expect((await patch(user, key, good)).status).toBe(403);
    expect((await patch(moderator, key, good)).status).toBe(403);
    expect((await patch(admin, key, bad)).status).toBe(400);
    expect(await h.db("system_settings").where({ key }).first()).toBeUndefined();

    const floor = Number((await h.db("audit_log").max({ m: "id" }).first())?.m ?? 0);
    const ok = await patch(admin, key, good);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.settings.find((s: { key: string }) => s.key === key)).toMatchObject({
      value: good,
      source: "database",
      requiresRestart: false,
    });
    const rows = await h.db("audit_log").where("id", ">", floor).where({ action: "settings.system.update" });
    expect(rows).toHaveLength(1);
    expect(rows[0].target).toBe(`setting:${key}`);
    expect(JSON.stringify(rows[0].detail)).toContain(JSON.stringify(good));

    // Otra pestaña, con la versión de antes: no pisa nada.
    const stale = await patch(admin, key, good, 0);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("version_conflict");
  });
});

describe("W-11 · captura de bandera", () => {
  it("LOTEB_W11_DEFECTO: sin valor guardado rige la variable de entorno, como antes", async () => {
    expect((await post("/battles")).body.error).toBe("mode_disabled");
    process.env[ENV] = "1";
    expect((await post("/battles/rules-check")).status).toBe(200);
  });

  it("LOTEB_W11_GUARDADO_HABILITA: habilitada desde la web, se crea sin tocar el entorno", async () => {
    expect((await patch(admin, CTF, true)).status).toBe(200);
    expect((await post("/battles/rules-check")).status).toBe(200);
    const r = await post("/battles");
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect((await request(app).get("/rulesets")).body.disabledModes).toEqual([]);
  });

  it("LOTEB_W11_GUARDADO_DESHABILITA: deshabilitada desde la web manda aunque el entorno la habilite", async () => {
    process.env[ENV] = "1";
    expect((await patch(admin, CTF, false)).status).toBe(200);
    for (const path of ["/battles", "/battles/rules-check"]) {
      const r = await post(path);
      expect([r.status, r.body.error], path).toEqual([400, "mode_disabled"]);
    }
    expect((await request(app).get("/rulesets")).body.disabledModes[0].mode).toBe("capture_the_flag");
  });

  it("LOTEB_W11_CORRUPTO: un valor que no es sí/no se ignora y rige el entorno", async () => {
    await setRow(CTF, "true");
    expect((await post("/battles")).body.error).toBe("mode_disabled");
    process.env[ENV] = "1";
    expect((await post("/battles/rules-check")).status).toBe(200);
  });

  it("LOTEB_W11_PANEL: las retenidas se cuentan aparte y no dan la cola por parada", async () => {
    await h.db("jobs").whereIn("status", ["queued", "running"]).update({ status: "done" });
    const [b] = await h
      .db("battles")
      .insert({ status: "scheduled", mode: "capture_the_flag", map_id: "mvp-arena-01", map_version: 1 })
      .returning("id");
    await h.db("jobs").insert({
      kind: "run_battle",
      payload: JSON.stringify({ battleId: b.id }),
      dedupe_key: `run_battle:${b.id}`,
      run_after: new Date(Date.now() - 6 * 3600_000),
    });
    const queue = async () => (await request(app).get("/admin/overview").set(auth(admin))).body.queue;
    expect(await queue()).toMatchObject({ queued: 1, heldByMode: 1, oldestReadySeconds: null });
    const list = await request(app).get("/admin/battles?limit=100").set(auth(admin));
    const row = list.body.items.find((x: { id: string }) => x.id === b.id);
    expect(row.heldBy.code).toBe("mode_disabled");
    expect(row.heldBy.message).toMatch(/espera en la cola/);
    expect(row.actions.cancel).toBe(true);

    await setRow(CTF, true);
    const on = await queue();
    expect(on).toMatchObject({ queued: 1, heldByMode: 0 });
    expect(on.oldestReadySeconds).toBeGreaterThan(3600);
    await h.db("jobs").where({ status: "queued" }).update({ status: "done" });
  });
});

describe("W-14 · lo que enseña la pantalla de copias", () => {
  const OLD = "15 4 * * *";
  const NEXT = { cron: "30 2 * * *", from: "2026-12-25" };
  const at = (iso: string) => new Date(iso);

  it("LOTEB_W14_PROXIMA: la próxima copia tiene en cuenta el cambio de hora pendiente", () => {
    const run = (now: string, next: typeof NEXT | null = NEXT) => nextScheduledRun(OLD, next, at(now))?.toISOString();
    expect(run("2026-12-24T03:00:00Z", null)).toBe("2026-12-24T04:15:00.000Z");
    // Hoy aún no se ha hecho: sale a la hora de siempre.
    expect(run("2026-12-24T03:00:00Z")).toBe("2026-12-24T04:15:00.000Z");
    // Ya hecha la de hoy: la siguiente es a la hora NUEVA de mañana, no a la vieja.
    expect(run("2026-12-24T10:00:00Z")).toBe("2026-12-25T02:30:00.000Z");
    // Pasado el relevo (aunque el servicio aún no lo haya publicado) sólo cuenta la nueva.
    expect(run("2026-12-25T03:00:00Z")).toBe("2026-12-26T02:30:00.000Z");
    // Una copia a las 00:00 del primer día no se salta.
    expect(nextScheduledRun(OLD, { cron: "0 0 * * *", from: "2026-12-25" }, at("2026-12-24T10:00:00Z"))).toEqual(
      at("2026-12-25T00:00:00Z"),
    );
  });

  it("LOTEB_W14_APLICADO: valida lo que publica el servicio; uno antiguo o una fila rara dan null", () => {
    expect(appliedSchedule(undefined)).toBeNull();
    expect(appliedSchedule([])).toBeNull();
    expect(appliedSchedule({ activeCron: 7 })).toBeNull();
    expect(
      appliedSchedule({
        activeCron: OLD,
        nextCron: NEXT.cron,
        nextFrom: NEXT.from,
        replayRetentionDays: 30,
        timeFromWeb: true,
        retentionFromWeb: false,
        status: "unreadable",
      }),
    ).toEqual({
      cron: OLD,
      next: NEXT,
      replayRetentionDays: 30,
      timeSource: "web",
      retentionSource: "environment",
      status: "unreadable",
    });
    expect(appliedSchedule({ activeCron: OLD, status: "failed" })?.status).toBe("failed");
    expect(appliedSchedule({ activeCron: OLD, nextCron: NEXT.cron, nextFrom: "mañana" })?.next).toBeNull();
  });

  it("LOTEB_W14_API: la respuesta lleva lo aplicado; con un servicio anterior, null y el horario de siempre", async () => {
    const get = async () => (await request(app).get("/admin/backups").set(auth(admin))).body.schedule;
    await h.db("backup_executor_state").update({ schedule: OLD, last_run: JSON.stringify({}) });
    const before = await get();
    expect(before).toMatchObject({ cron: OLD, timezone: "UTC", applied: null });
    expect(before.nextRunAt).toMatch(/T04:15:00/);
    await h.db("backup_executor_state").update({
      last_run: JSON.stringify({ settings: { activeCron: OLD, replayRetentionDays: 45, retentionFromWeb: true } }),
    });
    expect((await get()).applied).toMatchObject({ replayRetentionDays: 45, retentionSource: "web", status: "ok" });
  });
});
