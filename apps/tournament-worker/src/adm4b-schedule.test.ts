/**
 * V1 ADM-4b · Torneo `closed` SIN calendario: su `generate_schedule` acabó en `needs_review` y nada lo hará avanzar.
 * Desde «Batallas y cola» UN admin reintenta la generación (sin duplicar nada) o cancela el torneo (#288/#289: sin
 * resultados inventados y con auditoría). Contra PostgreSQL REAL, la API real y el worker real.
 *
 * El fallo de la generación se provoca de verdad en PostgreSQL: un disparador que rechaza la inserción de batallas
 * del torneo marcado, DESPUÉS de que el worker ya haya insertado sus enfrentamientos (fallo a mitad).
 *
 * Cada caso lleva su mutante en `scripts/adm2-adm4b-mutants.py`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { seedDev, DEV_USERS, DEV_PASSWORD, DEFAULT_RULESET_ID } from "../../api/src/db/seeds/dev.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { createApp } from "../../api/src/app.js";
import { FakeBotManager } from "../../api/src/services/bot-manager.js";
import { SlidingWindowLimiter } from "../../api/src/middleware/rate-limit.js";
import { TournamentWorker } from "./worker.js";
import { handleGenerateSchedule } from "./scheduler.js";
import type { JobRow } from "./queue.js";
import { createBots, type TestBot } from "./testing/fixtures.js";

let h: TestDbHandle;
let app: Express;
let admin: string;
let moderator: string;
let organizer: string;
let bots: TestBot[];
let n = 0;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
    adminUsersLimiter: new SlidingWindowLimiter(10_000, 60_000),
  });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  moderator = await tokenFor(h.db, DEV_USERS.moderator);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  bots = await createBots(h.db, 5, "adm4b"); // 4 inscritos; el 5.º sólo para la sonda de cerrojos
  // Fallo REAL a mitad de la generación: las batallas del torneo marcado no se pueden insertar.
  await h.db.raw(`CREATE TABLE adm4b_fail (tournament_id uuid PRIMARY KEY)`);
  await h.db.raw(`
    CREATE FUNCTION adm4b_fail_guard() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM adm4b_fail f WHERE f.tournament_id = NEW.tournament_id) THEN
        RAISE EXCEPTION 'fallo inyectado al crear batallas';
      END IF;
      RETURN NEW;
    END $$`);
  await h.db.raw(
    `CREATE TRIGGER adm4b_fail_guard BEFORE INSERT ON battles FOR EACH ROW EXECUTE FUNCTION adm4b_fail_guard()`,
  );
  // Generación LENTA a voluntad (H-REV356-2): la primera batalla del torneo marcado espera 2 s dentro de la transacción.
  await h.db.raw(`CREATE TABLE adm4b_slow (tournament_id uuid PRIMARY KEY)`);
  await h.db.raw(`
    CREATE FUNCTION adm4b_slow_guard() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM adm4b_slow s WHERE s.tournament_id = NEW.tournament_id) THEN
        DELETE FROM adm4b_slow WHERE tournament_id = NEW.tournament_id;
        PERFORM pg_sleep(2);
      END IF;
      RETURN NEW;
    END $$`);
  await h.db.raw(
    `CREATE TRIGGER adm4b_slow_guard BEFORE INSERT ON battles FOR EACH ROW EXECUTE FUNCTION adm4b_slow_guard()`,
  );
}, 180_000);

afterAll(async () => {
  await h.stop();
});

let auditFloor = 0;
beforeEach(async () => {
  await h.db("jobs").whereIn("status", ["queued", "running"]).update({ status: "done", locked_by: null });
  auditFloor = Number((await h.db("audit_log").max({ m: "id" }).first())?.m ?? 0);
});

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const phrase = {
  retry: (id: string) => `REINTENTAR CALENDARIO ${id.slice(0, 8)}`,
  cancel: (id: string) => `CANCELAR TORNEO ${id.slice(0, 8)}`,
};
const creds = (confirmPhrase: string, extra: Record<string, unknown> = {}) => ({
  password: DEV_PASSWORD,
  confirmPhrase,
  ...extra,
});
const retry = (t: string, id: string, body: Record<string, unknown> = creds(phrase.retry(id))) =>
  request(app).post(`/admin/tournaments/${id}/schedule/retry`).set(auth(t)).send(body);
const cancel = (t: string, id: string, body: Record<string, unknown> = creds(phrase.cancel(id))) =>
  request(app).post(`/admin/tournaments/${id}/cancel`).set(auth(t)).send(body);
const report = (t: string, id: string) => request(app).get(`/admin/tournaments/${id}/stuck`).set(auth(t));

const audits = async (action: string) =>
  (await h.db("audit_log").where("id", ">", auditFloor).where({ action }).orderBy("id")) as {
    target: string;
    actor_id: string | null;
    detail: Record<string, unknown>;
  }[];

function worker(): TournamentWorker {
  return new TournamentWorker({
    db: h.db,
    workerId: `adm4b-${++n}`,
    kinds: ["generate_schedule"],
    handlers: { generate_schedule: handleGenerateSchedule },
  });
}
/** Ejecuta la cola de calendarios hasta vaciarla, adelantando el reloj para saltar las esperas de reintento. */
async function drain(): Promise<void> {
  const w = worker();
  for (let i = 0; i < 20; i++) {
    if ((await w.drain(100, new Date(Date.now() + 3600_000 * (i + 1)))) === 0) return;
  }
  throw new Error("la cola de calendarios no se vació");
}

/** Torneo round robin de 4 cerrado (6 enfrentamientos) con su `generate_schedule` en cola. */
async function closedTournament(): Promise<string> {
  const t = await request(app)
    .post("/tournaments")
    .set(auth(organizer))
    .send({
      name: `adm4b-${++n}`,
      format: "round_robin",
      mode: "deathmatch",
      rulesetId: DEFAULT_RULESET_ID,
      budgetCredits: 900,
    });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  const tid = t.body.id as string;
  for (const b of bots.slice(0, 4)) {
    await h.db("entries").insert({
      tournament_id: tid,
      bot_id: b.botId,
      version: b.version,
      loadout_revision: b.loadoutRevision,
      frozen: false,
    });
  }
  const close = await request(app).post(`/tournaments/${tid}/actions/close-entries`).set(auth(organizer));
  expect(close.status, JSON.stringify(close.body)).toBe(200);
  return tid;
}

/** Torneo cerrado cuya generación FALLÓ a mitad y quedó en `needs_review` (lo que deja hoy el producto). */
async function stuckTournament(): Promise<string> {
  const tid = await closedTournament();
  await h.db("adm4b_fail").insert({ tournament_id: tid });
  await drain();
  await h.db("adm4b_fail").where({ tournament_id: tid }).delete();
  const job = await scheduleJob(tid);
  expect(job.status).toBe("needs_review");
  expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("closed");
  return tid;
}
const scheduleJob = async (tid: string) =>
  (await h
    .db("jobs")
    .where({ dedupe_key: `generate_schedule:${tid}` })
    .first()) as JobRow & Record<string, any>;
const count = async (table: string, tid: string) =>
  Number((await h.db(table).where({ tournament_id: tid }).count({ n: "*" }).first())?.n ?? 0);

describe("ADM-4b · torneo cerrado sin calendario", () => {
  it("ADM4B_FALLO_ATOMICO: una generación que falla a mitad no deja enfrentamientos ni batallas sueltos", async () => {
    const tid = await stuckTournament();
    expect(await count("matches", tid)).toBe(0);
    expect(await count("battles", tid)).toBe(0);
    const r = await report(admin, tid);
    expect(r.status).toBe(200);
    expect(r.body.schedule).toMatchObject({
      stuck: true,
      matches: 0,
      actions: { retry: true, cancel: true },
      confirmPhrases: { retry: phrase.retry(tid), cancel: phrase.cancel(tid) },
    });
    expect(r.body.schedule.job.status).toBe("needs_review");
    expect(JSON.stringify(r.body)).not.toMatch(/payload|locked_by/);
  }, 60_000);

  it("ADM4B_REINTENTAR_SIN_DUPLICAR: reintentar genera el calendario UNA vez; el segundo reintento es 409", async () => {
    const tid = await stuckTournament();
    const first = await retry(admin, tid);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ tournamentId: tid, status: "queued", adminRequeues: 1 });
    // Con la generación ya en cola, otro reintento NO encola nada más.
    const second = await retry(admin, tid);
    expect(second.status).toBe(409);
    expect(second.body.error).toBe("schedule_in_progress");
    await drain();
    expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("running");
    const matches = await h.db("matches").where({ tournament_id: tid }).select("slot");
    expect(matches.length).toBe(6); // round robin de 4: C(4,2)
    expect(new Set(matches.map((m) => m.slot)).size).toBe(6);
    const battles = await h.db("battles").where({ tournament_id: tid }).select("id");
    const runJobs = await h.db("jobs").whereIn(
      "dedupe_key",
      battles.map((b) => `run_battle:${b.id}`),
    );
    expect(runJobs.length).toBe(battles.length);
    expect((await scheduleJob(tid)).status).toBe("done");
    const a = await audits("admin.tournament.schedule_retried");
    expect(a.length).toBe(1);
    expect(a[0].target).toBe(`tournament:${tid}`);
    expect(a[0].detail).toMatchObject({ previousStatus: "needs_review", adminRequeues: 1 });
    // Ya en juego: reintentar otra vez es 409 (no se regenera nada).
    const third = await retry(admin, tid);
    expect(third.status).toBe(409);
    expect(await count("matches", tid)).toBe(6);
  }, 90_000);

  it("ADM4B_GENERACION_CONCURRENTE: dos entregas a la vez del mismo calendario no lo duplican", async () => {
    const tid = await closedTournament();
    const job = await scheduleJob(tid);
    await Promise.all([
      handleGenerateSchedule(job, { db: h.db, workerId: "adm4b-a" }),
      handleGenerateSchedule(job, { db: h.db, workerId: "adm4b-b" }),
    ]);
    expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("running");
    expect(await count("matches", tid)).toBe(6);
  }, 60_000);

  it("ADM4B_CANCELAR_ATASCADO: cancelar el torneo atascado lo deja cancelled, sin resultados y auditado", async () => {
    const tid = await stuckTournament();
    const entries = await count("entries", tid);
    const r = await cancel(admin, tid, creds(phrase.cancel(tid), { reason: "el calendario no se genera" }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ tournamentId: tid, state: "cancelled", partialMatches: 0 });
    expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("cancelled");
    expect((await scheduleJob(tid)).status).toBe("failed");
    expect(await count("entries", tid)).toBe(entries); // se conservan
    expect(await count("matches", tid)).toBe(0);
    expect(await count("battles", tid)).toBe(0);
    expect(
      await h.db("rating_events").whereIn("battle_id", h.db("battles").where({ tournament_id: tid }).select("id")),
    ).toEqual([]);
    const a = await audits("tournament.cancelled");
    expect(a.length).toBe(1);
    expect(a[0].detail).toMatchObject({
      from: "closed",
      via: "admin_queue",
      scheduleJobStatus: "needs_review",
      entries,
    });
    // Terminal: ni reintentar ni volver a cancelar; y aunque el trabajo se reencolara, el worker no genera nada.
    expect((await retry(admin, tid)).status).toBe(409);
    expect((await cancel(admin, tid)).status).toBe(409);
    await h
      .db("jobs")
      .where({ dedupe_key: `generate_schedule:${tid}` })
      .update({ status: "queued" });
    await drain();
    expect(await count("matches", tid)).toBe(0);
  }, 60_000);

  it("ADM4B_CANCELAR_NO_ATASCADO: con la generación en cola el torneo no está atascado ⇒ 409, nada cambia", async () => {
    const tid = await closedTournament();
    expect((await scheduleJob(tid)).status).toBe("queued");
    const r = await cancel(admin, tid);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("schedule_in_progress");
    expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("closed");
    expect((await report(admin, tid)).body.schedule).toMatchObject({
      stuck: false,
      actions: { retry: false, cancel: false },
    });
    expect(await audits("tournament.cancelled")).toEqual([]);
  }, 60_000);

  it("ADM4B_SIN_TRABAJO: un torneo cerrado SIN trabajo de generación sale en el diagnóstico y se reintenta", async () => {
    const tid = await closedTournament();
    await h
      .db("jobs")
      .where({ dedupe_key: `generate_schedule:${tid}` })
      .delete();
    const rep = await report(admin, tid);
    expect(rep.body.schedule).toMatchObject({ job: null, stuck: true, actions: { retry: true, cancel: true } });
    const r = await retry(admin, tid);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await scheduleJob(tid)).status).toBe("queued");
    await drain();
    expect(await count("matches", tid)).toBe(6);
  }, 60_000);

  it("ADM4B_CERROJO_MINIMO: la generación no bloquea las claves foráneas que apuntan al torneo (FOR NO KEY UPDATE)", async () => {
    const tid = await closedTournament();
    const job = await scheduleJob(tid);
    await h.db("adm4b_slow").insert({ tournament_id: tid });
    const gen = handleGenerateSchedule(job, { db: h.db, workerId: "adm4b-slow" });
    // Espera a que la generación tenga el torneo bloqueado y esté parada en la primera batalla.
    // (El DELETE del disparador no se ve fuera hasta el COMMIT: se observa la propia espera en pg_stat_activity.)
    let sleeping = false;
    for (let i = 0; i < 200 && !sleeping; i++) {
      const r = await h.db.raw(
        `SELECT 1 FROM pg_stat_activity WHERE state = 'active' AND wait_event = 'PgSleep' AND pid <> pg_backend_pid()`,
      );
      sleeping = r.rows.length > 0;
      if (!sleeping) await new Promise((res) => setTimeout(res, 20));
    }
    expect(sleeping).toBe(true);
    // Una fila que REFERENCIA al torneo (FOR KEY SHARE de la clave foránea) no espera al cerrojo de la generación.
    const t0 = Date.now();
    await h.db("entries").insert({
      tournament_id: tid,
      bot_id: bots[4].botId,
      version: bots[4].version,
      loadout_revision: bots[4].loadoutRevision,
      frozen: false,
    });
    const waited = Date.now() - t0;
    await gen;
    expect(waited).toBeLessThan(1_000);
    expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("running");
    expect(await count("matches", tid)).toBe(6); // la inscripción tardía no entra en el calendario
  }, 60_000);

  it("ADM4B_PARCIAL_NO_SE_REINTENTA: un calendario parcial anterior ⇒ reintentar 409 schedule_partial; cancelar sí", async () => {
    const tid = await stuckTournament();
    // Restos de una generación ANTERIOR a la atómica (lo que dejaba el producto antes de ADM-4b).
    await h
      .db("matches")
      .insert({ tournament_id: tid, round: 1, state: "scheduled", slot: "R1-M1", final: false, pairing: "{}" });
    const rep = await report(admin, tid);
    expect(rep.body.schedule).toMatchObject({
      matches: 1,
      actions: { retry: false, cancel: true },
      retryBlockedBy: "schedule_partial",
    });
    const r = await retry(admin, tid);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("schedule_partial");
    expect((await scheduleJob(tid)).status).toBe("needs_review");
    expect((await cancel(admin, tid)).status).toBe(200);
  }, 60_000);

  it("ADM4B_REAUTH_Y_FRASE: sin contraseña ⇒ 401, frase distinta ⇒ 400, y nada cambia", async () => {
    const tid = await stuckTournament();
    expect((await retry(admin, tid, { confirmPhrase: phrase.retry(tid) })).status).toBe(401);
    expect((await cancel(admin, tid, { confirmPhrase: phrase.cancel(tid) })).status).toBe(401);
    expect((await retry(admin, tid, creds("REINTENTAR CALENDARIO 00000000"))).status).toBe(400);
    expect((await cancel(admin, tid, creds(phrase.retry(tid)))).status).toBe(400);
    expect((await scheduleJob(tid)).status).toBe("needs_review");
    expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("closed");
  }, 60_000);

  it("ADM4B_NO_ADMIN_403: ni moderador ni el organizador dueño del torneo reintentan o cancelan desde aquí", async () => {
    const tid = await stuckTournament();
    for (const t of [moderator, organizer]) {
      expect((await retry(t, tid)).status).toBe(403);
      expect((await cancel(t, tid)).status).toBe(403);
      expect((await report(t, tid)).status).toBe(403);
    }
    expect((await scheduleJob(tid)).status).toBe("needs_review");
    expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("closed");
  }, 60_000);
});
