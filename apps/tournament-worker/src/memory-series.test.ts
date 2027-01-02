/**
 * v1x:E+F · Una serie con memoria se juega en orden: cada juego empieza con lo que enseñaron los anteriores. Cola, worker
 * y PostgreSQL reales, con el rol del worker; el motor lo pone la prueba.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMORY_OFF, MemoryCollector } from "../../../packages/competition/memory.js";
import { battleCancelPhrase } from "../../api/src/services/admin-battle-queue.js";
import { DEV_PASSWORD } from "../../api/src/db/seeds/dev.js";
import type { BattleContext, BattleExecution } from "./battle-runner.js";
import { makeRunBattleHandler } from "./battle-runner.js";
import { onBattleJobExhausted } from "./battle-failure.js";
import { InfrastructureFailure } from "./errors.js";
import { createBots, insertScheduledBattle } from "./testing/fixtures.js";
import { policyOf, startLineupFixture, type LineupFixture } from "./testing/lineup-fixture.js";
import { sweepExpiredBattles } from "./orphan-recovery.js";
import { enqueueJob } from "./queue.js";
import { TournamentWorker } from "./worker.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
let f: LineupFixture;
/** Batallas en el orden en que empezaron, y lo que recibió el primer bot rojo en cada una. */
let played: string[];
let seen: (object | null)[];
/** Qué hace el motor con cada batalla antes de terminarla. */
let during: (id: string) => Promise<void> | void;

beforeAll(async () => {
  f = await startLineupFixture();
}, 180_000);
afterAll(async () => {
  await f?.stop();
});
beforeEach(async () => {
  played = [];
  seen = [];
  during = () => undefined;
  await f.h.db("jobs").update({ status: "done" });
});

async function series(memory: boolean, policy: object | null = null) {
  const t = await f.openTournament(policy, { games: 3 });
  if (memory) {
    const body = { policy: { ...MEMORY_OFF, enabled: true, start: "previous" }, version: 0 };
    const r = await f.call("put", `/tournaments/${t}/memory-policy`, f.tokens.organizer, body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  return { t, ...(await f.close(t)) };
}
async function executor(ctx: BattleContext): Promise<BattleExecution> {
  const bot = f.red.bots[0];
  const { id, game_index: game } = ctx.battle;
  played.push(id);
  const own = ctx.memory?.[bot]?.own;
  seen.push(own ? JSON.parse(own.json) : null);
  await during(id);
  const learned = new MemoryCollector("v1", { maxBytes: 1024, maxWrites: 1 });
  learned.add({ individual: { add: { jugadas: 1 }, set: { ultima: game } } });
  return {
    winner: "A",
    ticks: 1,
    score: { A: 1, B: 0 },
    finalStateHash: "h",
    disqualified: [],
    versions: { engine: "test" },
    memoryByBot: { [bot]: learned.collected },
  };
}
const workerOf = async (workerId: string) =>
  new TournamentWorker({
    db: await f.h.as("s9_worker"),
    workerId,
    handlers: { run_battle: makeRunBattleHandler({ executor }) },
    kinds: ["run_battle"],
    onExhausted: onBattleJobExhausted,
  });
const jobOf = (id: string): Promise<Row> =>
  f.h
    .db("jobs")
    .where({ dedupe_key: `run_battle:${id}` })
    .first();
const statuses = (ids: string[]): Promise<string[]> =>
  f.h.db("battles").whereIn("id", ids).orderBy("game_index").pluck("status");
/** No se espera de verdad: lo aplazado se adelanta. */
const hurry = () => f.h.db("jobs").where({ status: "queued" }).update({ run_after: f.h.db.fn.now() });
function gate() {
  let open!: () => void;
  const closed = new Promise<void>((r) => (open = r));
  return { open, closed };
}

describe("serie de tres con memoria", () => {
  it("con dos workers va en orden; el que espera no gasta intentos y se dedica a otra cosa", async () => {
    const { battleIds } = await series(true);
    const [one, two] = [await workerOf("w1"), await workerOf("w2")];
    const bots = await createBots(f.h.db, 2, "otra");
    const other = await insertScheduledBattle(f.h.db, bots[0], bots[1]);
    await enqueueJob(f.h.db, "run_battle", { battleId: other }, { dedupeKey: `run_battle:${other}` });
    // Que la cola ofrezca primero el último juego: el orden no puede salir de la cola.
    for (const [i, id] of battleIds.entries())
      await f.h
        .db("jobs")
        .where({ id: (await jobOf(id)).id })
        .update({ created_at: f.h.db.raw("now() - ? * interval '1 minute'", [i + 1]) });

    for (const [i, id] of battleIds.entries()) {
      const g = gate();
      const started = gate();
      during = async (b) => {
        if (b !== id) return;
        started.open();
        await g.closed;
      };
      await hurry();
      const first = one.drain();
      await started.closed;
      // El juego está en marcha: el segundo worker mira los demás y ninguno empieza.
      await hurry();
      await two.drain();
      const later = battleIds.slice(i + 1);
      expect(await statuses(later)).toEqual(later.map(() => "scheduled"));
      for (const x of later) expect(await jobOf(x)).toMatchObject({ status: "queued", attempts: 0, last_error: null });
      g.open();
      await first;
    }
    expect(await statuses(battleIds)).toEqual(["finished", "finished", "finished"]);
    expect(played.filter((id) => id !== other)).toEqual(battleIds);
    // La otra batalla no esperó a que acabara la serie.
    expect(played.indexOf(other)).toBeLessThan(2);
    expect(seen.filter((_, i) => played[i] !== other)).toEqual([
      null,
      { jugadas: 1, ultima: 1 },
      { jugadas: 2, ultima: 2 },
    ]);
    // Se funden por número de juego, no por el identificador, que es al azar.
    const order = await f.h.db("memory_snapshots").whereIn("battle_id", battleIds).orderBy("n").pluck("fold_order");
    expect(order.map((o: string) => o.slice(o.indexOf("#"), o.indexOf("|")))).toEqual(["#0001", "#0002", "#0003"]);
  });

  it("un juego que falla se espera mientras se reintenta; dado por fallido o cancelado, la serie sigue", async () => {
    const { battleIds } = await series(true);
    const [a, b, c] = battleIds;
    const w = await workerOf("w");
    during = (id) => {
      if (id === a) throw new InfrastructureFailure("storage_unavailable", "corte");
    };
    const only = async (id: string) => {
      await f.h
        .db("jobs")
        .where({ status: "queued" })
        .update({ run_after: f.h.db.raw("now() + interval '1 hour'") });
      await f.h
        .db("jobs")
        .where({ id: (await jobOf(id)).id })
        .update({ run_after: f.h.db.fn.now() });
      await w.runOnce();
    };
    for (let i = 0; (await statuses([a]))[0] === "scheduled"; i++) {
      expect(i).toBeLessThan(10);
      await only(b);
      expect(played).not.toContain(b);
      await only(a);
    }
    expect([(await statuses([a]))[0], (await jobOf(a)).status]).toEqual(["failed", "needs_review"]);

    // El segundo lo cancela el administrador antes de empezar.
    await only(c);
    expect(played).not.toContain(c);
    const cancel = {
      reason: "no se puede jugar",
      password: DEV_PASSWORD,
      confirmPhrase: battleCancelPhrase(b),
    };
    const r = await f.call("post", `/admin/battles/${b}/cancel`, f.tokens.admin, cancel);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await only(c);
    expect(await statuses(battleIds)).toEqual(["failed", "failed", "finished"]);
    expect(seen.at(-1)).toBeNull(); // Ni el fallido ni el cancelado enseñan nada.
  });

  it("un juego pendiente que ya nadie va a jugar no atasca la serie", async () => {
    const { battleIds } = await series(true);
    await expect(f.play(battleIds[1], { executor })).rejects.toThrow(/espera a un juego anterior de su serie/);
    await f.h
      .db("jobs")
      .where({ id: (await jobOf(battleIds[0])).id })
      .update({ status: "failed" });
    await f.play(battleIds[1], { executor });
    expect(await statuses(battleIds)).toEqual(["scheduled", "finished", "scheduled"]);
    // Uno en marcha se espera aunque su trabajo no conste.
    const lease = f.h.db.raw("now() + interval '1 minute'");
    await f.h.db("battles").where({ id: battleIds[0] }).update({ status: "running", lease_expires_at: lease });
    await expect(f.play(battleIds[2], { executor })).rejects.toThrow(/espera a un juego anterior/);
    // Cerrado como fallido, ya no, aunque su trabajo todavía no se haya enterado.
    await f.h
      .db("jobs")
      .where({ id: (await jobOf(battleIds[0])).id })
      .update({ status: "running" });
    await f.h.db("battles").where({ id: battleIds[0] }).update({ status: "failed", lease_expires_at: null });
    await f.play(battleIds[2], { executor });
    expect(await statuses(battleIds)).toEqual(["failed", "finished", "finished"]);
  });
});

it("un juego ya empezado se recupera de un worker muerto aunque se haya repetido el anterior", async () => {
  const { battleIds } = await series(true);
  const [first, second] = battleIds;
  const job = async (id: string, change: object) =>
    f.h
      .db("jobs")
      .where({ id: (await jobOf(id)).id })
      .update(change);
  await job(first, { status: "failed" });
  await f.h.db("battles").where({ id: first }).update({ status: "failed" });
  during = () => {
    throw new InfrastructureFailure("storage_unavailable", "corte");
  };
  await expect(f.play(second, { executor })).rejects.toThrow(/corte/);
  during = () => undefined;
  // El worker muere con el segundo en marcha, y el administrador repite el primero.
  const past = f.h.db.raw("now() - interval '1 hour'");
  const dead = { status: "running", claimed_by: "muerto", lease_expires_at: past };
  await f.h.db("battles").where({ id: second }).update(dead);
  await f.h.db("jobs").update({ status: "done" });
  await job(second, { status: "running", attempts: 1, locked_by: "muerto", locked_at: past });
  await job(first, { status: "queued", run_after: f.h.db.raw("now() + interval '1 hour'") });
  await f.h.db("battles").where({ id: first }).update({ status: "scheduled" });

  await (await workerOf("vivo")).runOnce();
  expect(await jobOf(second)).toMatchObject({ status: "done", attempts: 2, last_error: null });
  expect(await statuses(battleIds)).toEqual(["scheduled", "finished", "scheduled"]);
});

it("sin memoria, los juegos de una serie corren a la vez, como en la V1", async () => {
  const { battleIds } = await series(false);
  const all = gate();
  during = async () => {
    if (played.length === 3) all.open();
    await all.closed;
  };
  const workers = await Promise.all(["w1", "w2", "w3"].map(workerOf));
  await Promise.all(workers.map((w) => w.runOnce()));
  expect(await statuses(battleIds)).toEqual(["finished", "finished", "finished"]);
});

describe("con el reloj del proceso un día adelantado", () => {
  /** Segundos que faltan, según la base, para que se pueda reclamar el trabajo. */
  const wait = async (id: string): Promise<number> => {
    const left = f.h.db.raw("extract(epoch FROM run_after - clock_timestamp())::float AS left");
    return (
      (await f.h
        .db("jobs")
        .where({ dedupe_key: `run_battle:${id}` })
        .first(left)) as Row
    ).left;
  };
  const ahead = async (fn: () => Promise<unknown>) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 24 * 3600_000 });
    try {
      await fn();
    } finally {
      vi.useRealTimers();
    }
  };

  it("el reintento de un fallo técnico espera lo suyo, no un día más", async () => {
    const [id] = (await series(false)).battleIds;
    await f.h
      .db("jobs")
      .whereNot({ dedupe_key: `run_battle:${id}` })
      .update({ status: "done" });
    during = () => {
      throw new InfrastructureFailure("storage_unavailable", "corte");
    };
    const w = await workerOf("adelantado");
    await ahead(() => w.runOnce());
    expect(await jobOf(id)).toMatchObject({ status: "queued", attempts: 1 });
    expect(await wait(id)).toBeGreaterThan(0);
    expect(await wait(id)).toBeLessThan(600);
  });

  it("la batalla huérfana que rescata el barrido se puede reclamar ya, tenga trabajo o no", async () => {
    const ids = (await series(false)).battleIds.slice(0, 2);
    const past = f.h.db.raw("now() - interval '1 hour'");
    const dead = { status: "running", claimed_by: "muerto", lease_expires_at: past, run_attempts: 1 };
    await f.h.db("battles").whereIn("id", ids).update(dead);
    await f.h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${ids[0]}` })
      .update({ status: "running", attempts: 1, locked_by: "muerto", locked_at: past });
    await f.h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${ids[1]}` })
      .delete();
    const db = await f.h.as("s9_worker");
    await ahead(async () => expect((await sweepExpiredBattles(db)).requeued.sort()).toEqual([...ids].sort()));
    for (const id of ids) expect(await wait(id)).toBeLessThanOrEqual(0);
  });
});

describe("aplazar", () => {
  it("si lo que impedía reservar acaba de terminar, se vuelve a probar sin gastar intento", async () => {
    const { battleIds } = await series(false);
    const [id] = battleIds;
    await f.h
      .db("jobs")
      .whereNot({ dedupe_key: `run_battle:${id}` })
      .update({ status: "done" });
    const real = await f.h.as("s9_worker");
    let missed = 0;
    // La primera reserva no encuentra la batalla libre; un instante después, lo está.
    const db = new Proxy(real, {
      get(target, key, self) {
        if (key !== "raw") return Reflect.get(target, key, self);
        return (sql: string, ...binds: []) =>
          /UPDATE battles SET\s+map_id/.test(sql) && missed++ === 0
            ? Promise.resolve({ rows: [] })
            : target.raw(sql, ...binds);
      },
    });
    const handler = makeRunBattleHandler({ executor });
    const w = new TournamentWorker({ db, workerId: "carrera", handlers: { run_battle: handler } });
    await w.runOnce();
    expect(missed).toBe(1);
    expect(await jobOf(id)).toMatchObject({ status: "queued", attempts: 0, last_error: null });
    await hurry();
    await w.runOnce();
    expect(await statuses([id])).toEqual(["finished"]);
  });

  it("con el reloj del proceso adelantado, la espera es la de la base y no se reclama antes", async () => {
    const { matchId, battleIds } = await series(false, policyOf());
    const [id] = battleIds;
    await f.h
      .db("jobs")
      .whereNot({ dedupe_key: `run_battle:${id}` })
      .update({ status: "done" });
    await hurry();
    const w = await workerOf("adelantado");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 24 * 3600_000 });
    try {
      expect(await w.runOnce()).toBe(true);
      expect(await w.runOnce()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    const { starts_at: startsAt } = await f.h.db("match_lineup_windows").where({ match_id: matchId }).first();
    const job = await jobOf(id);
    expect(job).toMatchObject({ status: "queued", attempts: 0 });
    expect(Math.abs(new Date(job.run_after).getTime() - new Date(startsAt).getTime())).toBeLessThan(5_000);
  });
});
