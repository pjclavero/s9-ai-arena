/**
 * V1 ADM-4 · Batallas y cola desde la web, con UN solo administrador, contra PostgreSQL REAL, la API real y el
 * tournament-worker real (cola, reserva con lease, renovación, testigo de titularidad, avance de torneos).
 *
 * Cada caso lleva su mutante en `scripts/adm4-mutants.py` (debe ponerse ROJO con él y estar VERDE en la base).
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { seedDev, DEV_USERS, DEV_PASSWORD, DEFAULT_RULESET_ID } from "../../api/src/db/seeds/dev.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { createApp } from "../../api/src/app.js";
import { FakeBotManager } from "../../api/src/services/bot-manager.js";
import { CTF_DISABLED_REASON } from "../../api/src/ctf-practice.js";
import { runBuildWorkerOnce, type BuildJobPayload } from "../../bot-manager/src/build-worker.js";
import { SlidingWindowLimiter } from "../../api/src/middleware/rate-limit.js";
import { clearStandingsCache } from "../../api/src/services/standings.js";
import { TournamentWorker } from "./worker.js";
import { claimBattle, makeRunBattleHandler, renewBattleLease, type BattleExecution } from "./battle-runner.js";
import { onBattleJobExhausted } from "./battle-failure.js";
import { InfrastructureFailure } from "./errors.js";
import { handleGenerateSchedule, handleTournamentDryRun } from "./scheduler.js";
import { handleProcessResult, handleSettleTournament } from "./results.js";
import { handleUpdateStandings } from "./standings.js";
import { BattleResourceRegistry } from "./battle-resources.js";
import { reapOnce } from "./battle-reaper.js";
import { claimJob, type JobRow } from "./queue.js";
import { redactError, requeueJob } from "../../api/src/services/admin-battle-queue.js";
import { createBots, EXAMPLE_LOADOUT, insertScheduledBattle, type TestBot } from "./testing/fixtures.js";
import { LABEL_BATTLE_ID, LABEL_ROLE, ROLE_BATTLE_BOT } from "../../bot-manager/src/container-runner.js";

let h: TestDbHandle;
let apiDb: TestDbHandle["db"];
let workerDb: TestDbHandle["db"];
let builderDb: TestDbHandle["db"];
let app: Express;
let admin: string;
let adminId: string;
let moderator: string;
let organizer: string;
let bots: TestBot[];
let n = 0;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  clearStandingsCache();
  // TD-033 · cada pieza con su rol de PostgreSQL; `h.db` (el dueño) sólo prepara y comprueba.
  apiDb = await h.as("s9_api");
  workerDb = await h.as("s9_worker");
  builderDb = await h.as("s9_builder");
  app = createApp({
    db: apiDb,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
    adminUsersLimiter: new SlidingWindowLimiter(10_000, 60_000),
    // `GET /admin/overview` guarda su respuesta 5 s: sin caché se mide el estado real antes y después.
    overview: { cacheMs: 0 },
  });
  adminId = (await h.db("users").where({ email: DEV_USERS.admin }).first()).id;
  admin = await tokenFor(h.db, DEV_USERS.admin);
  moderator = await tokenFor(h.db, DEV_USERS.moderator);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  bots = await createBots(h.db, 8, "adm4");
}, 180_000);

afterAll(async () => {
  await h.stop();
});

let auditFloor = 0;
beforeEach(async () => {
  // Aislamiento entre casos: nada de lo que quedó en la cola de un caso anterior se ejecuta en el siguiente.
  await h.db("jobs").whereIn("status", ["queued", "running"]).update({ status: "done", locked_by: null });
  auditFloor = Number((await h.db("audit_log").max({ m: "id" }).first())?.m ?? 0);
});

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const OK_WIN: BattleExecution = {
  winner: "A",
  ticks: 100,
  score: { A: 1, B: 0 },
  finalStateHash: "h",
  disqualified: [],
  versions: { engine: "0.5.0" },
};

const doomed = new Set<string>();
const executed = new Map<string, number>();
function makeWorker(opts: { onExhausted?: "settle" | "none"; leaseMs?: number; executor?: any } = {}) {
  return new TournamentWorker({
    db: workerDb,
    workerId: `adm4-${++n}`,
    handlers: {
      run_battle: makeRunBattleHandler({
        leaseMs: opts.leaseMs,
        resources: new BattleResourceRegistry(),
        executor:
          opts.executor ??
          (async ({ battle }: { battle: { id: string } }) => {
            executed.set(battle.id, (executed.get(battle.id) ?? 0) + 1);
            if (doomed.has(battle.id)) throw new InfrastructureFailure("engine_start_failure", "fallo inyectado");
            return OK_WIN;
          }),
      }),
      generate_schedule: handleGenerateSchedule,
      process_result: handleProcessResult,
      update_standings: handleUpdateStandings,
      settle_tournament: handleSettleTournament,
    },
    onExhausted: opts.onExhausted === "none" ? async () => undefined : onBattleJobExhausted,
  });
}
async function drainAll(w: TournamentWorker): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const later = new Date(Date.now() + 3600_000 * (i + 1));
    if ((await w.drain(1000, later)) === 0) return;
  }
  throw new Error("drainAll: la cola no se vació");
}

async function practiceBattle(): Promise<string> {
  const id = await insertScheduledBattle(h.db, bots[0], bots[1]);
  await h.db("jobs").insert({
    kind: "run_battle",
    payload: JSON.stringify({ battleId: id }),
    dedupe_key: `run_battle:${id}`,
  });
  return id;
}
const jobOf = async (battleId: string) =>
  (await h
    .db("jobs")
    .where({ dedupe_key: `run_battle:${battleId}` })
    .first()) as JobRow & Record<string, any>;
const battleOf = async (id: string) => h.db("battles").where({ id }).first();

/** Lleva una batalla de práctica a `needs_review` con el worker REAL (fallo de infraestructura agotado). */
async function toReview(battleId: string, onExhausted: "settle" | "none" = "settle"): Promise<void> {
  doomed.add(battleId);
  await drainAll(makeWorker({ onExhausted }));
  doomed.delete(battleId);
  expect((await jobOf(battleId)).status).toBe("needs_review");
}

const phrase = {
  cancel: (id: string) => `CANCELAR BATALLA ${id.slice(0, 8)}`,
  requeue: (id: string) => `REENCOLAR ${id.slice(0, 8)}`,
  discard: (id: string) => `DESCARTAR ${id.slice(0, 8)}`,
  unstick: (id: string) => `DESATASCAR TORNEO ${id.slice(0, 8)}`,
};
const creds = (confirmPhrase: string, extra: Record<string, unknown> = {}) => ({
  password: DEV_PASSWORD,
  confirmPhrase,
  ...extra,
});
const cancel = (t: string, id: string, body: Record<string, unknown> = creds(phrase.cancel(id))) =>
  request(app).post(`/admin/battles/${id}/cancel`).set(auth(t)).send(body);
const requeue = (t: string, id: string, body: Record<string, unknown> = creds(phrase.requeue(id))) =>
  request(app).post(`/admin/jobs/${id}/requeue`).set(auth(t)).send(body);
const discard = (t: string, id: string, body: Record<string, unknown> = creds(phrase.discard(id))) =>
  request(app).post(`/admin/jobs/${id}/discard`).set(auth(t)).send(body);
const unstick = (t: string, id: string, body: Record<string, unknown> = creds(phrase.unstick(id))) =>
  request(app).post(`/admin/tournaments/${id}/unstick`).set(auth(t)).send(body);

const audits = async (action?: string) =>
  (await h
    .db("audit_log")
    .where("id", ">", auditFloor)
    .modify((q) => {
      if (action) q.where({ action });
    })
    .orderBy("id")) as { action: string; target: string; actor_id: string | null; detail: Record<string, unknown> }[];

const ratingEventsOfBattles = async (ids: string[]) => h.db("rating_events").whereIn("battle_id", ids);

async function scheduleTournament(format: string, count: number): Promise<string> {
  const t = await request(app)
    .post("/tournaments")
    .set(auth(organizer))
    .send({ name: `adm4-${++n}`, format, mode: "deathmatch", rulesetId: DEFAULT_RULESET_ID, budgetCredits: 900 });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  const tid = t.body.id as string;
  for (const b of bots.slice(0, count)) {
    await h.db("entries").insert({
      tournament_id: tid,
      bot_id: b.botId,
      version: b.version,
      loadout_revision: b.loadoutRevision,
      frozen: false,
    });
  }
  const close = await request(app).post(`/tournaments/${tid}/actions/close-entries`).set(auth(organizer));
  expect(close.status).toBe(200);
  const job = await h
    .db("jobs")
    .where({ dedupe_key: `generate_schedule:${tid}` })
    .first();
  await handleGenerateSchedule(job as JobRow, { db: workerDb, workerId: "adm4-sched" });
  await h.db("jobs").where({ id: job.id }).update({ status: "done" });
  return tid;
}

/** Eliminatoria de 4 cuya FINAL queda atascada (trabajo `needs_review`, batalla abierta: nada la ejecutará). */
async function tournamentWithStuckFinal(): Promise<{ tid: string; finalBattle: string; semis: string[] }> {
  const tid = await scheduleTournament("single_elimination", 4);
  const executor = async ({ battle }: { battle: { id: string; match_id: string } }) => {
    const m = await h.db("matches").where({ id: battle.match_id }).first();
    if (m.final) throw new InfrastructureFailure("engine_start_failure", "fallo inyectado en la final");
    return OK_WIN;
  };
  // onExhausted «none»: el cierre del trabajo agotado NO marca la batalla (lo que dejaba torneos atascados).
  await drainAll(makeWorker({ executor, onExhausted: "none" }));
  const final = await h.db("matches").where({ tournament_id: tid, final: true }).first();
  const finalBattle = (await h.db("battles").where({ match_id: final.id }).first()).id as string;
  const semis = (await h.db("battles").where({ tournament_id: tid }).whereNot({ match_id: final.id }).select("id")).map(
    (r: { id: string }) => r.id,
  );
  expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("running");
  expect((await battleOf(finalBattle)).status).toBe("scheduled");
  expect((await jobOf(finalBattle)).status).toBe("needs_review");
  return { tid, finalBattle, semis };
}

// ------------------------------------------------------------------------------------------------ UN admin

describe("ADM-4 · UN admin hace TODO de principio a fin", () => {
  it("ADM4_UN_ADMIN_TODO: ver, cancelar, reencolar, descartar y desatascar con UN único admin, auditado", async () => {
    const admins = await h.db("user_roles").where({ role: "admin" }).select("user_id");
    expect(admins.map((a: { user_id: string }) => a.user_id)).toEqual([adminId]);

    // 1 · ver y cancelar una batalla en cola
    const queued = await practiceBattle();
    const list = await request(app).get(`/admin/battles?status=scheduled`).set(auth(admin));
    expect(list.status).toBe(200);
    const item = list.body.items.find((b: { id: string }) => b.id === queued);
    expect(item.actions.cancel).toBe(true);
    expect(item.confirmPhrases.cancel).toBe(phrase.cancel(queued));
    expect((await cancel(admin, queued, creds(item.confirmPhrases.cancel))).status).toBe(200);
    expect(await battleOf(queued)).toMatchObject({ status: "failed", failure_kind: "cancelled", result: null });

    // 2 · un needs_review se ve, se reencola y se juega
    const retry = await practiceBattle();
    await toReview(retry);
    const review = await request(app).get(`/admin/battles?needsReview=true`).set(auth(admin));
    expect(review.body.items.map((b: { id: string }) => b.id)).toContain(retry);
    const job = await jobOf(retry);
    const detail = await request(app).get(`/admin/jobs/${job.id}`).set(auth(admin));
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ status: "needs_review", attempts: 3, errorClass: "infrastructure" });
    expect(detail.body.lastError).toMatch(/engine_start_failure/);
    expect((await requeue(admin, job.id, creds(detail.body.confirmPhrases.requeue))).status).toBe(200);
    await drainAll(makeWorker());
    expect((await battleOf(retry)).status).toBe("finished");

    // 3 · otro needs_review se descarta
    const drop = await practiceBattle();
    await toReview(drop, "none");
    const dropJob = await jobOf(drop);
    expect((await discard(admin, dropJob.id)).status).toBe(200);
    expect(await battleOf(drop)).toMatchObject({ status: "failed", failure_kind: "cancelled" });

    // 4 · torneo atascado: diagnóstico, desatasco y avance sin resultado inventado
    const { tid } = await tournamentWithStuckFinal();
    const rep = await request(app).get(`/admin/tournaments/${tid}/stuck`).set(auth(admin));
    expect(rep.status).toBe(200);
    expect(rep.body.canUnstick).toBe(true);
    expect((await unstick(admin, tid, creds(rep.body.confirmPhrase))).status).toBe(200);
    await drainAll(makeWorker());
    expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("finished");

    const acts = (await audits()).filter((a) => a.action.startsWith("admin."));
    expect(acts.map((a) => a.action)).toEqual([
      "admin.battle.cancelled",
      "admin.job.requeued",
      "admin.job.discarded",
      "admin.tournament.unstuck",
    ]);
    expect(acts.every((a) => a.actor_id === adminId)).toBe(true);
  });
});

// ------------------------------------------------------------------------------- reauth, frase y RBAC

describe("ADM-4 · reautenticación, confirmación explícita y sólo admin", () => {
  it("ADM4_REAUTH_401: sin contraseña (o errónea) ⇒ 401 y nada cambia", async () => {
    const b = await practiceBattle();
    await toReview(b, "none");
    const j = await jobOf(b);
    const tid = await scheduleTournament("round_robin", 2);
    for (const r of [
      await cancel(admin, b, { confirmPhrase: phrase.cancel(b) }),
      await cancel(admin, b, { password: "mala", confirmPhrase: phrase.cancel(b) }),
      await requeue(admin, j.id, { confirmPhrase: phrase.requeue(j.id) }),
      await discard(admin, j.id, { password: "mala", confirmPhrase: phrase.discard(j.id) }),
      await unstick(admin, tid, { confirmPhrase: phrase.unstick(tid) }),
    ]) {
      expect(r.status, JSON.stringify(r.body)).toBe(401);
    }
    expect((await battleOf(b)).status).toBe("scheduled");
    expect((await jobOf(b)).status).toBe("needs_review");
    expect((await audits()).filter((a) => a.action.startsWith("admin."))).toHaveLength(0);
  });

  it("ADM4_FRASE_400: sin frase o con otra ⇒ 400 y nada cambia", async () => {
    const b = await practiceBattle();
    await toReview(b, "none");
    const j = await jobOf(b);
    const tid = await scheduleTournament("round_robin", 2);
    for (const r of [
      await cancel(admin, b, { password: DEV_PASSWORD }),
      await cancel(admin, b, creds(phrase.cancel(j.id))),
      await requeue(admin, j.id, creds(phrase.discard(j.id))),
      await discard(admin, j.id, { password: DEV_PASSWORD }),
      await unstick(admin, tid, creds(phrase.unstick(tid).toLowerCase())),
    ]) {
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body.message).toMatch(/confirmPhrase/);
    }
    expect((await battleOf(b)).status).toBe("scheduled");
    expect((await jobOf(b)).status).toBe("needs_review");
    expect((await audits()).filter((a) => a.action.startsWith("admin."))).toHaveLength(0);
  });

  it("ADM4_NO_ADMIN_403: un moderador (ni con su contraseña) no ve ni toca nada", async () => {
    const b = await practiceBattle();
    const j = await jobOf(b);
    const tid = await scheduleTournament("round_robin", 2);
    const reads = [
      await request(app).get("/admin/battles").set(auth(moderator)),
      await request(app).get("/admin/jobs").set(auth(moderator)),
      await request(app).get(`/admin/jobs/${j.id}`).set(auth(moderator)),
      await request(app).get(`/admin/tournaments/${tid}/stuck`).set(auth(moderator)),
    ];
    const writes = [
      await cancel(moderator, b),
      await requeue(moderator, j.id),
      await discard(moderator, j.id),
      await unstick(moderator, tid),
    ];
    for (const r of [...reads, ...writes]) expect(r.status).toBe(403);
    expect((await battleOf(b)).status).toBe("scheduled");
    expect((await jobOf(b)).status).toBe("queued");
    expect((await audits()).filter((a) => a.action.startsWith("admin."))).toHaveLength(0);
  });
});

// ------------------------------------------------------------------------------------------- cancelar

describe("ADM-4 · cancelar", () => {
  it("ADM4_CANCELAR_RUNNING: el worker titular pierde la reserva, aborta sin resultado y no se reencola ni duplica", async () => {
    const b = await practiceBattle();
    let started!: () => void;
    const isRunning = new Promise<void>((r) => (started = r));
    let aborted = false;
    let calls = 0;
    const executor = ({ signal }: { signal?: AbortSignal }) =>
      new Promise<BattleExecution>((_, reject) => {
        calls++;
        started();
        signal!.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("abortada"));
        });
      });
    const resources = new BattleResourceRegistry();
    const w = new TournamentWorker({
      db: workerDb,
      workerId: `adm4-run-${++n}`,
      handlers: { run_battle: makeRunBattleHandler({ executor, leaseMs: 900, resources }) },
      onExhausted: onBattleJobExhausted,
    });
    const run = w.runOnce();
    await isRunning;
    expect((await battleOf(b)).status).toBe("running");

    const r = await cancel(admin, b, creds(phrase.cancel(b), { reason: "pruebas" }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ changed: true, stopping: true });
    await run; // el worker termina por sí solo: perdió el lease en su renovación

    expect(aborted).toBe(true);
    expect(calls).toBe(1);
    const row = await battleOf(b);
    expect(row).toMatchObject({ status: "failed", failure_kind: "cancelled", claimed_by: null, result: null });
    expect(row.lease_expires_at).toBeNull();
    // el final tardío del titular NO pisó la cancelación (testigo): el trabajo sigue terminal
    expect((await jobOf(b)).status).toBe("failed");
    expect(await h.db("jobs").where({ dedupe_key: `process_result:${b}` })).toHaveLength(0);
    expect(await ratingEventsOfBattles([b])).toHaveLength(0);
    const outcomes = await h.db("participants").where({ battle_id: b }).whereNotNull("outcome");
    expect(outcomes).toHaveLength(0);
    // nadie la vuelve a ejecutar
    await drainAll(makeWorker());
    expect(calls).toBe(1);
    expect(await claimBattle(workerDb, b, "otro-titular")).toBeNull();
    // contenedores: el reaper retira los que pudieran quedar de una batalla cancelada
    const removed: string[] = [];
    const report = await reapOnce({
      db: workerDb,
      resources: new BattleResourceRegistry(),
      runner: {
        list: async () => [
          {
            id: "c".repeat(64),
            labels: { [LABEL_ROLE]: ROLE_BATTLE_BOT, [LABEL_BATTLE_ID]: b },
            state: "running",
            createdAtMs: 0,
          },
        ],
        removeById: async (id) => void removed.push(id),
      },
    });
    expect(report.removed.map((x) => x.battleId)).toEqual([b]);
    expect(removed).toHaveLength(1);
    const a = await audits("admin.battle.cancelled");
    expect(a).toHaveLength(1);
    expect(a[0].detail).toMatchObject({ previousStatus: "running", wasRunning: true, leaseWasLive: true });
  }, 60_000);

  it("ADM4_CANCELAR_IDEMPOTENTE: dos veces ⇒ 200 y una sola auditoría; terminada ⇒ 409", async () => {
    const b = await practiceBattle();
    expect((await cancel(admin, b)).body.changed).toBe(true);
    const again = await cancel(admin, b);
    expect(again.status).toBe(200);
    expect(again.body.changed).toBe(false);
    expect(await audits("admin.battle.cancelled")).toHaveLength(1);

    const done = await practiceBattle();
    await drainAll(makeWorker());
    expect((await battleOf(done)).status).toBe("finished");
    const r = await cancel(admin, done);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("battle_not_cancellable");
    expect(r.body.message).toBe("La batalla ya terminó: no se puede cancelar"); // F3-05 · sin el estado interno
    expect((await battleOf(done)).status).toBe("finished");
  });

  it("ADM4_CANCELAR_EN_COLA: una batalla en cola cancelada no la reclama ningún worker", async () => {
    const b = await practiceBattle();
    expect((await cancel(admin, b)).status).toBe(200);
    expect((await jobOf(b)).status).toBe("failed");
    expect(await claimJob(workerDb, { workerId: "adm4-claim", kinds: ["run_battle"] })).toBeNull();
    await drainAll(makeWorker());
    expect(executed.get(b)).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------ reencolar

describe("ADM-4 · reencolar needs_review", () => {
  it("ADM4_REENCOLAR_CONTROLADO: intentos nuevos acotados, fallos por clase a cero y límite de reencolados", async () => {
    const b = await practiceBattle();
    await toReview(b);
    const before = await jobOf(b);
    expect((await battleOf(b)).status).toBe("failed");
    const r = await requeue(admin, before.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const after = await jobOf(b);
    expect(after.status).toBe("queued");
    expect(after.attempts).toBe(before.attempts);
    expect(after.max_attempts).toBe(before.attempts + before.max_attempts);
    expect(after.payload._failureCounts).toBeUndefined();
    expect(after.payload._adminRequeues).toBe(1);
    expect(await battleOf(b)).toMatchObject({ status: "scheduled", failure_kind: "none", claimed_by: null });
    // límite: 5 reencolados
    for (let i = 2; i <= 5; i++) {
      await toReview(b);
      expect((await requeue(admin, before.id)).status).toBe(200);
    }
    await toReview(b);
    const limit = await requeue(admin, before.id);
    expect(limit.status).toBe(409);
    expect(limit.body.error).toBe("requeue_limit");
    // ningún otro estado se reencola
    const fresh = await practiceBattle();
    const r2 = await requeue(admin, (await jobOf(fresh)).id);
    expect(r2.status).toBe(409);
    expect(r2.body.error).toBe("job_not_in_review");
    expect(r2.body.message).toBe("El trabajo ya no está pendiente de revisión");
  }, 120_000);

  it("ADM4_REENCOLAR_CARRERA: 5 reencolados simultáneos y 3 workers ⇒ UNA sola ejecución", async () => {
    const b = await practiceBattle();
    await toReview(b);
    const j = await jobOf(b);
    const runsBefore = (await battleOf(b)).run_attempts as number;
    executed.delete(b);
    const workers = [makeWorker(), makeWorker(), makeWorker()];
    let stop = false;
    const loops = workers.map(async (w) => {
      while (!stop) {
        await w.runOnce();
        await new Promise((r) => setTimeout(r, 5));
      }
    });
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => requeue(admin, j.id)));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409).every((r) => r.body.error === "job_not_in_review")).toBe(true);
    for (let i = 0; i < 100 && (await battleOf(b)).status !== "finished"; i++)
      await new Promise((r) => setTimeout(r, 50));
    stop = true;
    await Promise.all(loops);
    expect(executed.get(b)).toBe(1);
    const row = await battleOf(b);
    expect(row.status).toBe("finished");
    expect(row.run_attempts).toBe(runsBefore + 1);
    expect(await h.db("jobs").where({ dedupe_key: `process_result:${b}` })).toHaveLength(1);
    expect(await audits("admin.job.requeued")).toHaveLength(1);
  }, 60_000);

  it("ADM4_REENCOLAR_CERROJO: dos reencolados que esperan la misma fila ⇒ sólo uno reencola (cerrojo + guarda de estado)", async () => {
    const b = await practiceBattle();
    await toReview(b);
    const j = await jobOf(b);
    // Interleaving determinista: el test retiene la fila del trabajo; los dos reencolados arrancan a la vez y sólo
    // pueden avanzar cuando la suelta. Sin cerrojo de lectura ni guarda de estado, los dos «reencolarían».
    const holder = await h.db.transaction();
    await holder("jobs").where({ id: j.id }).forUpdate().first();
    const ctx = { actorId: adminId };
    const both = Promise.allSettled([requeueJob(apiDb, ctx, j.id), requeueJob(apiDb, ctx, j.id)]);
    await new Promise((r) => setTimeout(r, 400));
    await holder.commit();
    const rs = await both;
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = rs.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((rejected.reason as { code?: string }).code).toBe("job_not_in_review");
    const after = await jobOf(b);
    expect(after.status).toBe("queued");
    expect(after.payload._adminRequeues).toBe(1);
    expect(await audits("admin.job.requeued")).toHaveLength(1);
  });

  it("ADM4_REENCOLAR_OCUPADA: con la batalla en juego (lease vivo de otro titular) ⇒ 409 y nadie más la reserva", async () => {
    const b = await practiceBattle();
    await toReview(b, "none");
    const j = await jobOf(b);
    expect(await claimBattle(workerDb, b, "titular-vivo", 60_000)).not.toBeNull();
    const r = await requeue(admin, j.id);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("battle_busy");
    expect(await battleOf(b)).toMatchObject({ status: "running", claimed_by: "titular-vivo" });
    expect((await jobOf(b)).status).toBe("needs_review");
    expect(await claimBattle(workerDb, b, "intruso")).toBeNull();
    const d = await discard(admin, j.id);
    expect(d.status).toBe(409);
    expect(d.body.error).toBe("battle_busy");
  });

  it("ADM4_REENCOLAR_NO_REABRE: terminada, cancelada o con su enfrentamiento cerrado ⇒ 409", async () => {
    const fin = await practiceBattle();
    await drainAll(makeWorker());
    await h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${fin}` })
      .update({ status: "needs_review" });
    const r1 = await requeue(admin, (await jobOf(fin)).id);
    expect(r1.body.error).toBe("battle_already_finished");

    const can = await practiceBattle();
    await cancel(admin, can);
    await h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${can}` })
      .update({ status: "needs_review" });
    const r2 = await requeue(admin, (await jobOf(can)).id);
    expect(r2.body.error).toBe("battle_cancelled");

    // final de eliminatoria ya cerrada «sin resultado» por la política de batalla fallida
    const tid = await scheduleTournament("single_elimination", 2);
    const finalBattle = (await h.db("battles").where({ tournament_id: tid }).first()).id;
    await toReview(finalBattle);
    expect((await h.db("matches").where({ tournament_id: tid, final: true }).first()).state).toBe("failed");
    const r3 = await requeue(admin, (await jobOf(finalBattle)).id);
    expect(r3.status).toBe(409);
    expect(["match_closed", "tournament_not_running"]).toContain(r3.body.error);
    expect((await battleOf(finalBattle)).status).toBe("failed");
  }, 60_000);
});

// ------------------------------------------------------------------------------------------ descartar

describe("ADM-4 · descartar needs_review", () => {
  it("ADM4_DESCARTAR: terminal sin resultado; ningún worker la ejecuta después", async () => {
    const b = await practiceBattle();
    await toReview(b, "none");
    expect((await battleOf(b)).status).toBe("scheduled");
    const j = await jobOf(b);
    executed.delete(b);
    const r = await discard(admin, j.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: "failed", battleClosed: true });
    expect((await jobOf(b)).status).toBe("failed");
    expect(await battleOf(b)).toMatchObject({ status: "failed", failure_kind: "cancelled", result: null });
    await drainAll(makeWorker());
    expect(executed.get(b)).toBeUndefined();
    expect(await ratingEventsOfBattles([b])).toHaveLength(0);
    const again = await discard(admin, j.id);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("job_not_in_review");
  });
});

// ------------------------------------------------------------------------------------------ desatascar

describe("ADM-4 · desatascar un torneo con calendario (matriz 5.T3)", () => {
  it("ADM4_DESATASCAR_FINAL: la final atascada se cierra SIN resultado y el torneo termina SIN campeón", async () => {
    const { tid, finalBattle, semis } = await tournamentWithStuckFinal();
    const rep = await request(app).get(`/admin/tournaments/${tid}/stuck`).set(auth(admin));
    expect(rep.body.stuckBattles.map((x: { id: string }) => x.id)).toEqual([finalBattle]);
    const eloBefore = (await ratingEventsOfBattles(semis)).length;
    const r = await unstick(admin, tid);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.closedBattles).toEqual([finalBattle]);
    expect(await battleOf(finalBattle)).toMatchObject({
      status: "failed",
      failure_kind: "infrastructure",
      result: null,
    });
    expect((await jobOf(finalBattle)).status).toBe("failed");
    await drainAll(makeWorker());
    const t = await h.db("tournaments").where({ id: tid }).first();
    expect(t.state).toBe("finished");
    expect(t.champion_bot_id).toBeNull();
    expect((await h.db("matches").where({ tournament_id: tid, final: true }).first()).state).toBe("failed");
    // ni Elo ni resultado para la final; las semifinales conservan los suyos
    expect(await ratingEventsOfBattles([finalBattle])).toHaveLength(0);
    expect((await ratingEventsOfBattles(semis)).length).toBe(eloBefore);
    expect(await h.db("participants").where({ battle_id: finalBattle }).whereNotNull("outcome")).toHaveLength(0);
    // idempotente: un segundo desatasco ⇒ 409 (ya no está running)
    const again = await unstick(admin, tid);
    expect(again.body.error).toBe("tournament_not_running");
    expect(again.body.message).toBe("El torneo no está en juego: no hay nada que desatascar");
  }, 120_000);

  it("ADM4_DESATASCAR_NO_TOCA_VIVAS: sólo cierra lo atascado; en juego y en cola siguen igual", async () => {
    const tid = await scheduleTournament("round_robin", 3);
    const ids = (await h.db("battles").where({ tournament_id: tid }).orderBy("id").select("id")).map(
      (r: { id: string }) => r.id,
    );
    expect(ids).toHaveLength(3);
    const [stuck, live, waiting] = ids;
    await h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${stuck}` })
      .update({ status: "needs_review" });
    await h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${live}` })
      .update({ status: "running", locked_by: "w" });
    expect(await claimBattle(workerDb, live, "titular-vivo", 60_000)).not.toBeNull();
    await h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${waiting}` })
      .update({ status: "queued" });

    const r = await unstick(admin, tid);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ closedBattles: [stuck], liveBattles: 1, waitingBattles: 1 });
    expect((await battleOf(stuck)).status).toBe("failed");
    expect(await battleOf(live)).toMatchObject({ status: "running", claimed_by: "titular-vivo" });
    expect((await battleOf(waiting)).status).toBe("scheduled");
    expect((await jobOf(waiting)).status).toBe("queued");
    expect((await h.db("tournaments").where({ id: tid }).first()).state).toBe("running");
  });

  it("ADM4_DESATASCAR_SIN_NADA: torneo sano ⇒ 200 changed:false y sin auditoría", async () => {
    const tid = await scheduleTournament("round_robin", 2);
    const r = await unstick(admin, tid);
    expect(r.status).toBe(200);
    expect(r.body.changed).toBe(false);
    expect(await audits("admin.tournament.unstuck")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------- sin secretos

describe("ADM-4 · auditoría y respuestas sin secretos", () => {
  it("ADM4_SIN_SECRETOS: last_error redactado en lectura; ni él, ni la contraseña, ni el TOTP en la auditoría", async () => {
    const SECRET = "SuperSecreto123";
    const TOKEN = "A".repeat(48);
    const b = await practiceBattle();
    await toReview(b, "none");
    const j = await jobOf(b);
    const raw =
      `[db_unavailable] connect postgres://arena:${SECRET}@db.interno:5432/arena falló; token=${TOKEN} ` +
      `Authorization: Bearer ${TOKEN} en /srv/datos/privado/clave.pem desde 10.20.30.40:5432`;
    await h.db("jobs").where({ id: j.id }).update({ last_error: raw });

    const detail = await request(app).get(`/admin/jobs/${j.id}`).set(auth(admin));
    const list = await request(app).get(`/admin/jobs?status=needs_review&battleId=${b}`).set(auth(admin));
    const battles = await request(app).get(`/admin/battles?needsReview=true`).set(auth(admin));
    for (const body of [detail.body, list.body, battles.body]) {
      const txt = JSON.stringify(body);
      expect(txt).not.toContain(SECRET);
      expect(txt).not.toContain(TOKEN);
      expect(txt).not.toContain("10.20.30.40");
      expect(txt).not.toContain("/srv/datos");
      expect(txt).not.toMatch(/titular|locked_by|claimed_by|_failureCounts/);
    }
    expect(detail.body.lastError).toMatch(/^\[db_unavailable\]/);

    expect((await requeue(admin, j.id, creds(phrase.requeue(j.id), { totp: "123456" }))).status).toBe(200);
    await toReview(b, "none");
    await h.db("jobs").where({ id: j.id }).update({ last_error: raw });
    expect((await discard(admin, j.id)).status).toBe(200);
    const rows = await audits();
    const txt = JSON.stringify(rows);
    for (const s of [SECRET, TOKEN, DEV_PASSWORD, "123456", "10.20.30.40", "/srv/datos"]) expect(txt).not.toContain(s);
    const req = rows.find((a) => a.action === "admin.job.requeued")!;
    expect(req.detail.lastErrorCode).toBe("db_unavailable");
  });
});

// --------------------------------------------------------------------------- revisión #354 (H-REV354-1..4)

/** Formas habituales de secreto, ruta y dirección en un `last_error` (lista S12 de la revisión independiente). */
const LEAKY_SAMPLES = [
  "postgres://arena:S3cr3tPw@db:5432/arena",
  "Authorization: Bearer eyJabc.def.ghi",
  "token=abcd1234",
  "access_token=LEAK_ACCESS_1",
  "refresh_token=LEAK_REFRESH_2",
  "client_secret=LEAK_CLIENT_3",
  "db_password=LEAK_DBPW_4",
  "PGPASSWORD=LEAK_PG_5",
  "x-api-key: LEAK_APIKEY_6",
  "Cookie: s9_session=LEAK_COOKIE_7",
  "open file:///home/someone/.ssh/id_rsa",
  "at run (/srv/s9/apps/worker/dist/x.js:1:2)",
  "ENOENT '/var/lib/arena/replays/a.s9r'",
  "connect ECONNREFUSED 10.0.0.5:2375",
  "connect ECONNREFUSED [fd00::12]:5432",
  "getaddrinfo ENOTFOUND db.internal.lan",
  "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXNob3J0",
  "ghp_" + "a".repeat(36),
  "AKIAIOSFODNN7EXAMPLE",
  "url https://registry.example/v2/?access_token=LEAK_QS_8&x=1",
  'json {"password":"LEAK_JSON_9"}',
  "unix:///var/run/docker.sock",
  "bare fe80::1 y 2001:db8:0:0:0:0:0:1",
  "host=db-primary port=5432",
  "~/notas/secreto.txt",
  // sólo las cubre su regla (sin defensa en profundidad de otra): socket o fichero de UN segmento con esquema y
  // un host con puntos sin error de red ni URL delante
  "listen unix:///s9-proxy.sock",
  "open file:///clave.pem",
  "réplica db.internal.lan sin respuesta",
];
const LEAK_RE =
  /LEAK_|S3cr3tPw|abcd1234|\/home\/|\/srv\/|\/var\/|10\.0\.0\.5|fd00::|fe80::|2001:db8|db\.internal|db-primary|eyJ|ghp_a|AKIA|registry\.example|docker\.sock|notas\/secreto|s9-proxy\.sock|clave\.pem/;

describe("ADM-4 · revisión #354", () => {
  it("ADM4_REDACCION_LISTA: ninguna forma habitual de secreto, ruta, host o IP sobrevive y el código se conserva", () => {
    const out = LEAKY_SAMPLES.map((x) => ({ in: x, out: redactError(`[engine_start_failure] ${x}`) ?? "" }));
    expect(out.filter((r) => LEAK_RE.test(r.out)).map((r) => `${r.in} => ${r.out}`)).toEqual([]);
    expect(out.every((r) => r.out.startsWith("[engine_start_failure] "))).toBe(true);
    // lo que no es secreto se mantiene legible (ids de batalla, horas, línea:columna, códigos de error)
    const plain = "battle 11111111-2222-4333-8444-555555555555 a las 23:40:00 en x.js:1:2 ENOTFOUND";
    expect(redactError(`[db_unavailable] ${plain}`)).toBe(`[db_unavailable] ${plain}`);
  });

  it("ADM4_REDACCION_API: /admin/jobs y /admin/jobs/{id} no devuelven tokens con prefijo, rutas file:/// ni el titular", async () => {
    const b = await practiceBattle();
    await toReview(b, "none");
    const j = await jobOf(b);
    await h
      .db("jobs")
      .where({ id: j.id })
      .update({
        locked_by: "worker-SECRETOWNER",
        last_error:
          "[engine_start_failure] refresh_token=LEAK_REFRESH_API client_secret=LEAK_CS_API file:///home/someone/x " +
          "unix:///var/run/docker.sock [fd00::12]:5432 ENOTFOUND db.internal.lan",
      });
    const bodies = [
      (await request(app).get(`/admin/jobs/${j.id}`).set(auth(admin))).text,
      (await request(app).get(`/admin/jobs?battleId=${b}`).set(auth(admin))).text,
      (await request(app).get(`/admin/battles?needsReview=true`).set(auth(admin))).text,
    ];
    for (const t of bodies) {
      expect(t).toContain("engine_start_failure");
      for (const leak of [
        "LEAK_REFRESH_API",
        "LEAK_CS_API",
        "/home/someone",
        "docker.sock",
        "fd00::",
        "db.internal",
        "SECRETOWNER",
      ])
        expect(t).not.toContain(leak);
    }
  });

  it("ADM4_REENCOLAR_TRAS_APARCAR: un reencolado entre el aparcado y su cierre tardío NO se pierde (una ejecución)", async () => {
    const b = await practiceBattle();
    await toReview(b, "none"); // aparcado, pero su onExhausted aún no ha corrido
    const parked = await jobOf(b);
    expect((await requeue(admin, parked.id)).status).toBe(200);
    // llega tarde el cierre de la entrega aparcada
    await onBattleJobExhausted(parked as JobRow, { db: workerDb, workerId: "tardio" });
    expect((await battleOf(b)).status).toBe("scheduled");
    expect((await jobOf(b)).status).toBe("queued");
    executed.delete(b);
    await drainAll(makeWorker());
    expect(executed.get(b)).toBe(1);
    expect((await battleOf(b)).status).toBe("finished");
  });

  it("ADM4_RENOVAR_TESTIGO: una entrega antigua con el mismo workerId no refresca el lock de la nueva", async () => {
    const b = await practiceBattle();
    const j = await jobOf(b);
    const old = new Date(Date.now() - 3_600_000);
    await h.db("jobs").where({ id: j.id }).update({ status: "running", locked_by: "W", attempts: 2, locked_at: old });
    expect(await claimBattle(workerDb, b, "owner-2", 60_000)).not.toBeNull();
    await renewBattleLease(workerDb, b, "owner-2", 60_000, { id: j.id, workerId: "W", attempts: 1 });
    expect(new Date((await jobOf(b)).locked_at as Date).getTime()).toBe(old.getTime());
    await renewBattleLease(workerDb, b, "owner-2", 60_000, { id: j.id, workerId: "W", attempts: 2 });
    expect(new Date((await jobOf(b)).locked_at as Date).getTime()).toBeGreaterThan(old.getTime());
    await h.db("battles").where({ id: b }).update({ status: "scheduled", claimed_by: null, lease_expires_at: null });
  });

  it("ADM4_DRYRUN_TESTIGO: el informe de un dry-run de una entrega antigua no pisa el payload", async () => {
    const tid = await scheduleTournament("round_robin", 2);
    const [row] = await h
      .db("jobs")
      .insert({ kind: "tournament_dry_run", payload: JSON.stringify({ tournamentId: tid }) })
      .returning("id");
    const claimed = await claimJob(workerDb, { workerId: "dry-1", kinds: ["tournament_dry_run"] });
    expect(claimed?.id).toBe(row.id);
    // otra entrega se quedó con el trabajo (reencolado y reclamado de nuevo)
    await h.db("jobs").where({ id: row.id }).update({ locked_by: "dry-2", attempts: 2 });
    await handleTournamentDryRun(claimed!, { db: workerDb, workerId: "dry-1" });
    expect((await h.db("jobs").where({ id: row.id }).first()).payload.report).toBeUndefined();
    // la entrega vigente sí lo escribe
    const current = await h.db("jobs").where({ id: row.id }).first();
    await handleTournamentDryRun(current as JobRow, { db: workerDb, workerId: "dry-2" });
    expect((await h.db("jobs").where({ id: row.id }).first()).payload.report).toBeTruthy();
  });
});

// --------------------------------------------------------------------- revisión delta #354 (H-REV354-D1/D2)

/** H-REV354-D1 · formas que la delta vio salir sin redactar (más las de la ronda anterior que siguen valiendo). */
const DELTA_LEAKY = [
  "postgres://u:LEAKDSN1@host/db",
  "postgresql://db.internal.lan:5432/arena?password=LEAKDSN2&sslmode=require",
  "host=db user=arena password=LEAKKV3 dbname=arena",
  "Authorization: Bearer LEAKBEARER4",
  "AUTHORIZATION: BEARER LEAKBEARER5",
  "Authorization: Basic dXNlcjpMRUFLQkFTSUM2",
  "Authorization: token LEAKGHTOKEN7",
  "Proxy-Authorization: Negotiate LEAKNEG25",
  "TOKEN=LEAKUPPER8",
  "Access_Token=LEAKMIXED9",
  "authToken=LEAKCAMEL23",
  "x-auth-token: LEAKXAT24",
  "password = LEAKSPACED10 next",
  "password: 'LEAK QUOTED 11'",
  'json {"password": "LEAK JSON SPACED 12"}',
  'json {"Password":"LEAK\\"ESC13"}',
  "split secret: LEAK SPLIT 22",
  "contraseña=LEAKES14",
  "clave=LEAKES15",
  "passwort=LEAKDE16",
  "mot_de_passe=LEAKFR17",
  "senha=LEAKPT18",
  "?user=a&pass=LEAKPASS19",
  "pw=LEAKPW20",
  "?key=LEAKKEY21",
  "cat ~/.ssh/id_rsa",
  "fe80::1ff:fe23:4567:890a unreachable",
  "getaddrinfo ENOTFOUND postgres",
  "b64 QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkwYWJjZGVm",
  "b64url LEAKb64-abcdEFGHijklMNOP-qrstUVWXyz012345-6789abcdEFGH",
];
const DELTA_LEAK_RE = /LEAK|ESC13|dXNlcjpM|id_rsa|fe80|ENOTFOUND postgres|QUJDREVG/;

/** H-REV354-D2 · mensajes que NO llevan secreto y deben salir intactos (sirven para diagnosticar). */
const DELTA_LEGIT = [
  "container exited with code 137 (OOMKilled) after 12034 ms",
  "la reserva de la batalla 3f2a9c1e-1b2c-4d5e-8f90-123456789abc ya no es de worker-ab12",
  "replay_publish_failed: ENOSPC: no space left on device, write",
  "canceling statement due to statement timeout",
  "TypeError: Cannot read properties of undefined (reading 'map')",
  "rules.v1.json no válido: falta endReason",
  "Expected 3 to equal 4 in standings.test.ts",
  "bot crash in step battle.result.endReason",
  "Unauthorized: missing credentials for registry",
  "author: equipo-rojo; session closed by peer",
  "AuthorizationError: authority mismatch; tokenizer: unexpected token",
  "engine 0.5.0 timeout after 30000 ticks",
  "a las 2026-11-29T06:42:16.265Z en 12:34:56",
  "tournament-lifecycle-failed-regression-suite-2026-11-29-run",
];

describe("ADM-4 · revisión delta #354", () => {
  it("ADM4_REDACCION_D1: Authorization con cualquier esquema, claves en otros idiomas, pass/pw/key, base64url y JSON con comilla escapada", () => {
    const out = DELTA_LEAKY.map((x) => ({ in: x, out: redactError(`[engine_start_failure] ${x}`) ?? "" }));
    expect(out.filter((r) => DELTA_LEAK_RE.test(r.out)).map((r) => `${r.in} => ${r.out}`)).toEqual([]);
    expect(out.every((r) => r.out.startsWith("[engine_start_failure] "))).toBe(true);
  });

  it("ADM4_REDACCION_LEGIT: ficheros con puntos, rutas de propiedad, Unauthorized/author/tokenizer y diagnósticos salen intactos", () => {
    const changed = DELTA_LEGIT.map((x) => ({ in: x, out: redactError(`[engine_start_failure] ${x}`) })).filter(
      (r) => r.out !== `[engine_start_failure] ${r.in}`,
    );
    expect(changed.map((r) => `${r.in} => ${r.out}`)).toEqual([]);
  });
});

// ------------------------------------------------------------------------------- P1-COLA (05-dic)

describe("P1-COLA · lo que la web ofrece coincide con lo que la API acepta", () => {
  const listed = async (jobId: string) => {
    const r = await request(app).get("/admin/jobs?status=needs_review&limit=100").set(auth(admin));
    expect(r.status).toBe(200);
    return r.body.items.find((x: { id: string }) => x.id === jobId);
  };
  const detail = async (jobId: string) => (await request(app).get(`/admin/jobs/${jobId}`).set(auth(admin))).body;

  /** Para un trabajo bloqueado: la lista y el detalle lo marcan con el MISMO código y texto que el 409 real. */
  async function expectRequeueBlockedLikeApi(jobId: string, code: string) {
    const item = await listed(jobId);
    const det = await detail(jobId);
    expect(item.actions.requeue).toBe(false);
    expect(det.actions.requeue).toBe(false);
    expect(item.blockedBy.requeue?.code).toBe(code);
    const r = await requeue(admin, jobId);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe(code);
    expect(item.blockedBy.requeue).toEqual({ code: r.body.error, message: r.body.message });
    expect(det.blockedBy.requeue).toEqual({ code: r.body.error, message: r.body.message });
  }

  it("P1COLA_RECUPERABLE: un needs_review recuperable se ofrece sin motivo de bloqueo y la API lo acepta", async () => {
    const b = await practiceBattle();
    await toReview(b);
    const j = await jobOf(b);
    const item = await listed(j.id);
    expect(item.actions).toEqual({ requeue: true, discard: true });
    expect(item.blockedBy).toEqual({ requeue: null, discard: null });
    expect(item.attemptsOverMax).toBe(false);
    expect((await requeue(admin, j.id)).status).toBe(200);
    // tras reencolar ya no está en revisión: la vista deja de ofrecer nada y explica por qué
    const after = await detail(j.id);
    expect(after.actions).toEqual({ requeue: false, discard: false });
    expect(after.blockedBy.requeue.code).toBe("job_not_in_review");
  }, 60_000);

  it("P1COLA_NO_OFRECE_LO_QUE_RECHAZA: terminada, cancelada, en juego, límite y torneo cerrado ⇒ desactivado con el motivo del 409", async () => {
    const fin = await practiceBattle();
    await drainAll(makeWorker());
    await h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${fin}` })
      .update({ status: "needs_review" });
    await expectRequeueBlockedLikeApi((await jobOf(fin)).id, "battle_already_finished");

    const can = await practiceBattle();
    await cancel(admin, can);
    await h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${can}` })
      .update({ status: "needs_review" });
    await expectRequeueBlockedLikeApi((await jobOf(can)).id, "battle_cancelled");

    const busy = await practiceBattle();
    await toReview(busy, "none");
    expect(await claimBattle(workerDb, busy, "titular-vivo", 60_000)).not.toBeNull();
    const bj = (await jobOf(busy)).id;
    await expectRequeueBlockedLikeApi(bj, "battle_busy");
    const item = await listed(bj);
    expect(item.actions.discard).toBe(false);
    const d = await discard(admin, bj);
    expect(d.status).toBe(409);
    expect(item.blockedBy.discard).toEqual({ code: d.body.error, message: d.body.message });

    const lim = await practiceBattle();
    await toReview(lim);
    const lj = await jobOf(lim);
    await h
      .db("jobs")
      .where({ id: lj.id })
      .update({ payload: JSON.stringify({ ...lj.payload, _adminRequeues: 5 }) });
    await expectRequeueBlockedLikeApi(lj.id, "requeue_limit");

    const tid = await scheduleTournament("single_elimination", 2);
    const finalBattle = (await h.db("battles").where({ tournament_id: tid }).first()).id;
    await toReview(finalBattle);
    const fj = (await jobOf(finalBattle)).id;
    // la final fallida cierra su enfrentamiento y el torneo deja de estar en curso
    const closedState = (await h.db("tournaments").where({ id: tid }).first()).state;
    expect(closedState).not.toBe("running");
    await expectRequeueBlockedLikeApi(fj, "tournament_not_running");
    // con el torneo en curso (sintético) pero el enfrentamiento ya cerrado ⇒ match_closed
    expect((await h.db("matches").where({ tournament_id: tid, final: true }).first()).state).toBe("failed");
    await h.db("tournaments").where({ id: tid }).update({ state: "running" });
    try {
      await expectRequeueBlockedLikeApi(fj, "match_closed");
    } finally {
      await h.db("tournaments").where({ id: tid }).update({ state: closedState });
    }
    expect((await battleOf(finalBattle)).status).toBe("failed");

    // un trabajo cuya batalla ya no existe ⇒ battle_missing (sólo queda descartar)
    const ghost = randomUUID();
    const [{ id: gj }] = await h
      .db("jobs")
      .insert({
        kind: "run_battle",
        status: "needs_review",
        payload: JSON.stringify({ battleId: ghost }),
        dedupe_key: `run_battle:${ghost}`,
      })
      .returning("id");
    await expectRequeueBlockedLikeApi(gj, "battle_missing");
    expect((await listed(gj)).actions.discard).toBe(true);
  }, 120_000);

  it("P1COLA_INTENTOS_SOBRE_MAXIMO: 4/3 (worker anterior a V1-P0) se marca, conserva el contador y sigue siendo recuperable", async () => {
    const b = await practiceBattle();
    await toReview(b);
    const j = await jobOf(b);
    await h
      .db("jobs")
      .where({ id: j.id })
      .update({ attempts: j.max_attempts + 1 });
    const item = await listed(j.id);
    expect(item.attempts).toBe(j.max_attempts + 1);
    expect(item.attemptsOverMax).toBe(true);
    expect(item.actions).toEqual({ requeue: true, discard: true });
    const r = await requeue(admin, j.id);
    expect(r.status).toBe(200);
    // los intentos gastados no se borran: el nuevo máximo se suma encima de los reales
    expect((await jobOf(b)).attempts).toBe(j.max_attempts + 1);
    expect(r.body.maxAttempts).toBeGreaterThan(j.max_attempts + 1);
  }, 60_000);
});

// ------------------------------------------------------------------------ modos deshabilitados al reencolar

const jobListed = async (jobId: string) => {
  const r = await request(app).get("/admin/jobs?status=needs_review&limit=100").set(auth(admin));
  expect(r.status).toBe(200);
  return r.body.items.find((x: { id: string }) => x.id === jobId);
};

describe("Reencolar respeta los modos deshabilitados", () => {
  const ENV = "S9_CTF_PRACTICE_ENABLED";
  const saved = process.env[ENV];
  beforeEach(() => {
    delete process.env[ENV]; // por defecto: CTF deshabilitado
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
  });

  /** Batalla del modo dado ya `failed`/`infrastructure` con su trabajo aparcado: el caso real. */
  async function parkedBattle(mode: string): Promise<string> {
    const b = await practiceBattle();
    // El modo, DESPUÉS de fallar: con CTF deshabilitado el worker ya no ejecuta la batalla (LOTEB_W11_RETENIDA).
    await toReview(b);
    await h.db("battles").where({ id: b }).update({ mode });
    expect(await battleOf(b)).toMatchObject({ status: "failed", failure_kind: "infrastructure", mode });
    return b;
  }

  it("COLA_CTF_DESHABILITADO: 409 mode_disabled con el motivo de la creación; se descarta y la batalla queda intacta", async () => {
    const b = await parkedBattle("capture_the_flag");
    const battleBefore = await battleOf(b);
    const jobBefore = await jobOf(b);

    const item = await jobListed(jobBefore.id);
    expect(item.battleMode).toBe("capture_the_flag");
    expect(item.actions).toEqual({ requeue: false, discard: true });
    expect(item.blockedBy).toEqual({
      requeue: { code: "mode_disabled", message: CTF_DISABLED_REASON },
      discard: null,
    });
    const row = (await request(app).get("/admin/battles?needsReview=true&limit=100").set(auth(admin))).body.items.find(
      (x: { id: string }) => x.id === b,
    );
    expect(row.actions).toMatchObject({ requeue: false, discard: true });

    const r = await requeue(admin, jobBefore.id);
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body).toMatchObject({ error: "mode_disabled", message: CTF_DISABLED_REASON });
    expect(await battleOf(b)).toEqual(battleBefore);
    expect(await jobOf(b)).toEqual(jobBefore);
    expect(await audits("admin.job.requeued")).toHaveLength(0);

    const d = await discard(admin, jobBefore.id);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body).toMatchObject({ status: "failed", battleClosed: false });
    expect((await jobOf(b)).status).toBe("failed");
    expect(await battleOf(b)).toEqual(battleBefore);
    expect(await audits("admin.job.discarded")).toHaveLength(1);
  }, 60_000);

  it("COLA_CTF_HABILITADO: con el interruptor activo se reencola y se juega una vez", async () => {
    const b = await parkedBattle("capture_the_flag");
    process.env[ENV] = "1";
    const j = await jobOf(b);
    expect((await jobListed(j.id)).blockedBy.requeue).toBeNull();
    executed.delete(b);
    const r = await requeue(admin, j.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await drainAll(makeWorker());
    expect(executed.get(b)).toBe(1);
    expect((await battleOf(b)).status).toBe("finished");
  }, 60_000);

  /** W-11 · Batalla CTF recién encolada (no aparcada). */
  async function queuedCtf(): Promise<string> {
    const b = await practiceBattle();
    await h.db("battles").where({ id: b }).update({ mode: "capture_the_flag" });
    executed.delete(b);
    return b;
  }
  const saveCtf = (value: unknown) =>
    h
      .db("system_settings")
      .insert({ key: "battles.ctf_enabled", value: JSON.stringify(value) })
      .onConflict("key")
      .merge();
  afterEach(async () => {
    await h.db("system_settings").where({ key: "battles.ctf_enabled" }).delete();
  });

  it("LOTEB_W11_RETENIDA: deshabilitada, la ya encolada no se ejecuta, no cambia y no frena a las demás; al habilitarla se juega sola", async () => {
    process.env[ENV] = "1"; // el entorno la habilita: manda lo guardado
    await saveCtf(false);
    const b = await queuedCtf();
    const other = await practiceBattle();
    const jobBefore = await jobOf(b);
    await drainAll(makeWorker());
    expect((await battleOf(other)).status).toBe("finished");
    expect(executed.get(b)).toBeUndefined();
    expect(await jobOf(b)).toEqual(jobBefore); // sigue en cola, sin gastar intentos
    expect((await battleOf(b)).status).toBe("scheduled");
    const view = await request(app).get(`/admin/jobs/${jobBefore.id}`).set(auth(admin));
    expect(view.body.heldBy).toMatchObject({ code: "mode_disabled" });

    await saveCtf(true);
    expect((await request(app).get(`/admin/jobs/${jobBefore.id}`).set(auth(admin))).body.heldBy).toBeNull();
    await drainAll(makeWorker());
    expect(executed.get(b)).toBe(1);
    expect((await battleOf(b)).status).toBe("finished");
  }, 60_000);

  it("LOTEB_W11_WORKER_DEFECTO: sin valor guardado (o corrupto) el worker sigue la variable de entorno", async () => {
    const b = await queuedCtf();
    await saveCtf("true"); // cadena, no booleano: no vale
    await drainAll(makeWorker());
    expect(executed.get(b)).toBeUndefined();
    process.env[ENV] = "1";
    await drainAll(makeWorker());
    expect(executed.get(b)).toBe(1);
  }, 60_000);

  it("LOTEB_W11_CANCELABLE: una batalla retenida se puede cancelar desde la web", async () => {
    const b = await queuedCtf();
    const r = await cancel(admin, b);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    process.env[ENV] = "1";
    await drainAll(makeWorker());
    expect(executed.get(b)).toBeUndefined();
  }, 60_000);

  it("LOTEB_W11_PAYLOAD_ROTO: un trabajo con un id que no es UUID no tumba la cola", async () => {
    await h.db("jobs").insert({
      kind: "run_battle",
      payload: JSON.stringify({ battleId: "no-es-un-uuid" }),
      dedupe_key: `run_battle:roto-${++n}`,
      created_at: new Date(Date.now() - 3600_000),
    });
    await queuedCtf(); // sin ninguna batalla CTF, Postgres puede no llegar a mirar el id
    const ok = await practiceBattle();
    await drainAll(makeWorker({ onExhausted: "none" }));
    expect((await battleOf(ok)).status).toBe("finished");
  }, 60_000);

  it("COLA_OTROS_MODOS: con CTF deshabilitado, los demás modos se reencolan como siempre", async () => {
    for (const mode of ["deathmatch", "team_deathmatch", "zone_control"]) {
      const j = await jobOf(await parkedBattle(mode));
      expect((await jobListed(j.id)).battleMode).toBe(mode);
      expect((await requeue(admin, j.id)).status, mode).toBe(200);
      await h.db("jobs").where({ id: j.id }).update({ status: "done" });
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------- bot_build aparcado

describe("Descartar un bot_build aparcado", () => {
  let queueApp: Express;
  let owner: string;
  beforeAll(async () => {
    // Cableado por defecto (QueueBotManager): enviar una versión ENCOLA su build, como en producción.
    queueApp = createApp({ db: apiDb, anonQuota: { max: 10_000, windowMs: 3600_000 } });
    owner = await tokenFor(h.db, DEV_USERS.developer);
  });

  const submit = (botId: string) => request(queueApp).post(`/bots/${botId}/versions/1/actions/submit`).set(auth(owner));
  const versionOf = (botId: string) => h.db("bot_versions").where({ bot_id: botId, version: 1 }).first();
  const buildOf = (id: string) => h.db("builds").where({ id }).first();
  const buildJob = (id: string) =>
    h
      .db("jobs")
      .where({ dedupe_key: `bot_build:${id}` })
      .first();

  async function submitted(): Promise<{ botId: string; buildId: string }> {
    const bot = await request(queueApp)
      .post("/bots")
      .set(auth(owner))
      .send({ name: `build-${++n}` });
    expect(bot.status, JSON.stringify(bot.body)).toBe(201);
    const botId = bot.body.id as string;
    expect(
      (await request(queueApp).post(`/bots/${botId}/loadouts`).set(auth(owner)).send(EXAMPLE_LOADOUT)).status,
    ).toBe(201);
    const v = await request(queueApp)
      .post(`/bots/${botId}/versions`)
      .set(auth(owner))
      .field("runtime", "python")
      .field("loadoutRevision", "1")
      .attach(
        "source",
        Buffer.from(JSON.stringify({ files: [{ path: "src/bot.py", content: "x = 1\n" }] })),
        "package.json",
      );
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    const s = await submit(botId);
    expect(s.status, JSON.stringify(s.body)).toBe(202);
    return { botId, buildId: s.body.id as string };
  }

  /** Agota los intentos con el build-worker REAL (fallo de la plataforma del sandbox). */
  async function parkedBuild(): Promise<{ botId: string; buildId: string; jobId: string }> {
    const { botId, buildId } = await submitted();
    const executor = {
      enqueueBuild: async () => {
        throw new Error("sandbox caído");
      },
    };
    for (let i = 1; i <= 3; i++) {
      await runBuildWorkerOnce(builderDb, executor, { workerId: "b", now: new Date(Date.now() + i * 3600_000) });
    }
    const job = await buildJob(buildId);
    expect(job.status).toBe("needs_review");
    return { botId, buildId, jobId: job.id as string };
  }

  /** Lo que cuenta «Estado y avisos»: trabajos en revisión y si su aviso está encendido. */
  const reviewStatus = async () => {
    const r = await request(app).get("/admin/overview").set(auth(admin));
    expect(r.status).toBe(200);
    return {
      count: r.body.queue.needsReview as number,
      alert: r.body.alerts.some((a: { id: string }) => a.id === "needs_review") as boolean,
    };
  };

  it("BUILD_DESCARTAR: sólo admin, con reautenticación y frase; auditado, el aviso se apaga y el dueño reenvía", async () => {
    await h.db("jobs").where({ status: "needs_review" }).update({ status: "failed" });
    expect(await reviewStatus()).toEqual({ count: 0, alert: false });
    const { botId, buildId, jobId } = await parkedBuild();
    expect(await reviewStatus()).toEqual({ count: 1, alert: true });

    // reencolar: el motivo de la lista es el del 409
    const item = await jobListed(jobId);
    expect(item).toMatchObject({ kind: "bot_build", battleMode: null, actions: { requeue: false, discard: true } });
    expect(item.blockedBy.discard).toBeNull();
    const rq = await requeue(admin, jobId);
    expect(rq.status).toBe(409);
    expect(rq.body.error).toBe("job_kind_not_supported");
    expect(item.blockedBy.requeue).toEqual({ code: rq.body.error, message: rq.body.message });

    expect((await discard(moderator, jobId)).status).toBe(403);
    expect((await discard(owner, jobId)).status).toBe(403);
    expect((await discard(admin, jobId, { password: "mala", confirmPhrase: phrase.discard(jobId) })).status).toBe(401);
    expect((await discard(admin, jobId, creds(phrase.requeue(jobId)))).status).toBe(400);
    expect((await buildJob(buildId)).status).toBe("needs_review");
    expect(await audits("admin.job.discarded")).toHaveLength(0);

    const r = await discard(admin, jobId);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await buildJob(buildId)).status).toBe("failed");
    const a = await audits("admin.job.discarded");
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_id: adminId, target: `job:${jobId}` });
    // el worker ya había cerrado build y versión: descartar no los cambia
    expect(a[0].detail).toMatchObject({
      kind: "bot_build",
      buildId,
      botId,
      version: 1,
      buildClosed: false,
      versionRejected: false,
    });
    // ese trabajo era el único que mantenía encendido el aviso: el recuento baja a 0 y se apaga
    expect(await reviewStatus()).toEqual({ count: 0, alert: false });

    // el dueño no se queda atascado: reenvía, nace OTRO build y se valida
    expect((await versionOf(botId)).state).toBe("rejected");
    const again = await submit(botId);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body.id).not.toBe(buildId);
    const tick = await runBuildWorkerOnce(builderDb, new FakeBotManager(h.db), { workerId: "b2" });
    expect(tick.outcome).toBe("done");
    expect((await versionOf(botId)).state).toBe("validated");
  }, 60_000);

  it("BUILD_CORTE: el worker murió entre aparcar y cerrar ⇒ descartar cierra el build y libera la versión", async () => {
    const { botId, buildId } = await submitted();
    const job = await buildJob(buildId);
    await h.db("jobs").where({ id: job.id }).update({ status: "needs_review", attempts: 3 });
    await h.db("builds").where({ id: buildId }).update({ status: "running" });
    expect((await submit(botId)).status).toBe(409); // atascada para su dueño

    expect((await discard(admin, job.id)).status).toBe(200);
    expect((await buildOf(buildId)).status).toBe("failed");
    const v = await versionOf(botId);
    expect(v.state).toBe("rejected");
    expect(v.rejection_reason).toMatch(/^build no verificable/);
    expect((await audits("admin.job.discarded"))[0].detail).toMatchObject({ buildClosed: true, versionRejected: true });
    expect((await submit(botId)).status).toBe(202);
  }, 60_000);

  it("BUILD_MUERTO: el worker murió dentro del build en su último intento ⇒ no se repite, se ve en la cola y se descarta", async () => {
    const { botId, buildId } = await submitted();
    const { id: jobId } = await buildJob(buildId);
    await h
      .db("jobs")
      .where({ id: jobId })
      .update({ status: "running", attempts: 3, locked_by: "muerto", locked_at: new Date(Date.now() - 3600_000) });
    await h.db("builds").where({ id: buildId }).update({ status: "running" });

    const executor = { enqueueBuild: vi.fn(async () => undefined) };
    expect((await runBuildWorkerOnce(builderDb, executor, { workerId: "b" })).outcome).toBe("needs_review");
    expect(executor.enqueueBuild).not.toHaveBeenCalled();
    expect((await buildOf(buildId)).status).toBe("failed");
    expect((await versionOf(botId)).state).toBe("rejected");
    expect(await jobListed(jobId)).toMatchObject({
      status: "needs_review",
      actions: { requeue: false, discard: true },
    });
    expect((await reviewStatus()).alert).toBe(true);

    expect((await discard(admin, jobId)).status).toBe(200);
    expect((await submit(botId)).status).toBe(202);
  }, 60_000);

  it("BUILD_REENVIADA: con la versión ya reenviada, descartar el trabajo viejo no toca la validación nueva", async () => {
    const { botId, buildId, jobId } = await parkedBuild();
    const second = await submit(botId);
    expect(second.status).toBe(202);
    // peor caso: el build viejo también seguía abierto
    await h.db("builds").where({ id: buildId }).update({ status: "running" });
    expect((await discard(admin, jobId)).status).toBe(200);
    expect((await buildOf(buildId)).status).toBe("failed");
    expect((await versionOf(botId)).state).toBe("validating");
    expect((await buildOf(second.body.id)).status).toBe("queued");
    expect((await buildJob(second.body.id)).status).toBe("queued");
    await runBuildWorkerOnce(builderDb, new FakeBotManager(h.db), { workerId: "b3" });
    expect((await versionOf(botId)).state).toBe("validated");
  }, 60_000);

  it("BUILD_DOBLE: cinco descartes simultáneos ⇒ uno 200, el resto 409 y una sola auditoría", async () => {
    const { jobId } = await parkedBuild();
    const rs = await Promise.all(Array.from({ length: 5 }, () => discard(admin, jobId)));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    for (const r of rs.filter((x) => x.status === 409)) expect(r.body.error).toBe("job_not_in_review");
    expect(await audits("admin.job.discarded")).toHaveLength(1);
  }, 60_000);

  /** Un build-worker que reclamó el trabajo y sigue dentro del ejecutor hasta que el test lo suelta. */
  async function heldWorker(finish: (req: BuildJobPayload) => Promise<void>) {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inside = new Promise<void>((r) => (entered = r));
    const tick = runBuildWorkerOnce(
      builderDb,
      {
        enqueueBuild: async (req) => {
          entered();
          await gate;
          await finish(req);
        },
      },
      { workerId: "lento" },
    );
    await inside;
    return { release, tick };
  }

  it.each([
    ["termina bien", (req: BuildJobPayload) => new FakeBotManager(h.db).enqueueBuild(req)],
    ["falla", () => Promise.reject(new Error("tarde"))],
  ])(
    "BUILD_LENTO: un worker lento que %s tras el descarte no resucita el trabajo ni el build",
    async (_n, finish) => {
      const { botId, buildId } = await submitted();
      const slow = await heldWorker(finish);
      // otro worker lo da por huérfano, agota los intentos y lo aparca; el admin lo descarta
      const boom = { enqueueBuild: () => Promise.reject(new Error("sandbox caído")) };
      for (let i = 1; i <= 2; i++) {
        await runBuildWorkerOnce(builderDb, boom, { workerId: "b", now: new Date(Date.now() + i * 3600_000) });
      }
      expect((await buildJob(buildId)).status).toBe("needs_review");
      expect((await discard(admin, (await buildJob(buildId)).id)).status).toBe(200);
      const jobBefore = await buildJob(buildId);
      const buildBefore = await buildOf(buildId);

      slow.release();
      expect((await slow.tick).outcome).toBe("lost");
      expect(await buildJob(buildId)).toEqual(jobBefore);
      expect(jobBefore.status).toBe("failed");
      expect(await buildOf(buildId)).toEqual(buildBefore);
      expect(buildBefore.status).toBe("failed");
      expect((await versionOf(botId)).state).toBe("rejected");
    },
    60_000,
  );

  it("BUILD_CERRADO: un fallo posterior a validar da el trabajo por hecho sin deshacer el build validado", async () => {
    const { botId, buildId } = await submitted();
    await h
      .db("jobs")
      .where({ dedupe_key: `bot_build:${buildId}` })
      .update({ max_attempts: 1 });
    const lateFailure = {
      enqueueBuild: async (req: BuildJobPayload) => {
        await new FakeBotManager(h.db).enqueueBuild(req);
        throw new Error("fallo después de persistir");
      },
    };
    expect((await runBuildWorkerOnce(builderDb, lateFailure, { workerId: "b" })).outcome).toBe("done");
    expect((await buildJob(buildId)).status).toBe("done");
    expect((await buildOf(buildId)).status).toBe("passed");
    expect((await versionOf(botId)).state).toBe("validated");
  }, 60_000);

  it("BUILD_ATOMICO y BUILD_SIN_CIERRE: si el build no se puede cerrar no se aparca a medias ni se reclama sin fin", async () => {
    const { botId, buildId } = await submitted();
    const job = await buildJob(buildId);
    // payload dañado: cerrar la versión falla SIEMPRE
    await h
      .db("jobs")
      .where({ id: job.id })
      .update({ max_attempts: 1, payload: JSON.stringify({ ...job.payload, botId: "no-es-uuid" }) });
    const boom = { enqueueBuild: () => Promise.reject(new Error("sandbox caído")) };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // 1.ª vez: todo o nada. Sigue `running` y el build abierto; el fallo no se propaga (el proceso no muere)
      expect((await runBuildWorkerOnce(builderDb, boom, { workerId: "b" })).outcome).toBe("unclosed");
      expect((await buildJob(buildId)).status).toBe("running");
      expect((await buildOf(buildId)).status).toBe("queued");

      // al vencer el lock se reclama; si tampoco se puede cerrar, se aparca el trabajo solo
      const later = new Date(Date.now() + 3600_000);
      expect((await runBuildWorkerOnce(builderDb, boom, { workerId: "b", now: later })).outcome).toBe("needs_review");
      expect((await buildJob(buildId)).status).toBe("needs_review");
      const muchLater = new Date(Date.now() + 24 * 3600_000);
      expect((await runBuildWorkerOnce(builderDb, boom, { workerId: "b", now: muchLater })).outcome).toBe("idle");

      const lines = logged.mock.calls.map((c) => JSON.parse(String(c[0])));
      expect(lines.slice(0, 2).map((l) => [l.jobId, l.parkedWithoutClosing, l.code, l.name])).toEqual([
        [job.id, false, "22P02", "error"],
        [job.id, true, "22P02", "error"],
      ]);
      expect(JSON.stringify(lines)).not.toMatch(/no-es-uuid|sandbox caído/);
    } finally {
      logged.mockRestore();
    }

    // y se puede descartar: cierra el build y libera la versión para su dueño
    expect((await discard(admin, job.id)).status).toBe(200);
    expect((await buildOf(buildId)).status).toBe("failed");
    expect((await versionOf(botId)).state).toBe("rejected");
    expect((await submit(botId)).status).toBe(202);
  }, 60_000);
});
