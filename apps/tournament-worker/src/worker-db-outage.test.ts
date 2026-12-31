/**
 * TD-083 · El worker de batallas frente a cortes REALES de PostgreSQL (mismo paso TCP que TD-081): los registra una
 * vez, deja de latir mientras no puede reclamar trabajo y se recupera solo. Un error que no es un corte también se ve.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { createDb, type Db } from "../../api/src/db/connection.js";
import { TcpGate } from "../../bot-manager/tests/tcp-gate.js";
import { classifyDbError } from "./errors.js";
import { enqueueJob } from "./queue.js";
import { TournamentWorker, type WorkerConfig } from "./worker.js";
import { makeWorkerBeat } from "./worker-liveness.js";

const TIMEOUTS = { connectMs: 2000, statementMs: 2000, queryMs: 2500, acquireMs: 5000 };

let h: TestDbHandle;
let gate: TcpGate;
let db: Db;

beforeAll(async () => {
  h = await startTestDb();
  const url = new URL(h.url);
  gate = new TcpGate({ host: url.hostname, port: Number(url.port) });
  await gate.listen();
  url.hostname = gate.endpoint.host;
  url.port = String(gate.endpoint.port);
  db = createDb(url.toString(), TIMEOUTS);
}, 120_000);

afterAll(async () => {
  await db?.destroy();
  gate?.cut();
  await h?.stop();
});

interface Line {
  level: string;
  service: string;
  msg: string;
  [k: string]: unknown;
}
let logged: ReturnType<typeof vi.spyOn>;
const lines = (msg: RegExp): Line[] =>
  logged.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])) as Line).filter((l: Line) => msg.test(l.msg));
const DOWN = /^base de datos no disponible/;
const UP = /^base de datos recuperada/;

let worker: TournamentWorker | undefined;
beforeEach(async () => {
  await gate.restore();
  await h.db("jobs").del();
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  logged.mockRestore();
});

function start(extra: Partial<WorkerConfig> = {}) {
  const ran: string[] = [];
  worker = new TournamentWorker({
    db,
    pollMs: 20,
    handlers: { settle_tournament: async (job) => void ran.push(job.id) },
    dbOutage: { baseMs: 20, maxMs: 100, endpoint: gate.endpoint },
    ...extra,
  });
  const w = worker;
  const writes = vi.fn();
  const beat = makeWorkerBeat({ probe: () => db.raw("select 1"), stalled: () => w.stalled, write: writes });
  w.start();
  return { w, ran, beat, writes };
}
const enqueue = () => enqueueJob(h.db, "settle_tournament", {});
const done = async (id: string | null) =>
  vi.waitFor(async () => expect((await h.db("jobs").where({ id }).first()).status).toBe("done"), 30_000);

describe("TD083_CORTE · se registra una vez, no se late y se recupera", () => {
  it("TD083_SIN_RESPUESTA: una BD que acepta la conexión y no contesta", async () => {
    const { w, ran, beat, writes } = start();
    const first = await enqueue();
    await done(first);
    expect(await beat()).toBe(true);
    expect(writes).toHaveBeenCalledTimes(1);

    gate.mode = "silent";
    await vi.waitFor(() => expect(w.stalled).toBe(true), 20_000);
    expect(await beat()).toBe(false);
    expect(writes).toHaveBeenCalledTimes(1);

    const second = await enqueue();
    await gate.restore();
    await done(second);
    await vi.waitFor(() => expect(w.stalled).toBe(false), 20_000);
    expect(await beat()).toBe(true);
    expect(ran).toEqual([first, second]);
    expect(lines(DOWN)).toMatchObject([{ level: "warn", service: "tournament-worker", reason: "db_query_timeout" }]);
    expect(lines(UP)).toHaveLength(1);
  }, 90_000);

  it("TD083_RECHAZADA: muchos intentos fallidos son una sola línea, sin SQL ni mensaje crudo", async () => {
    const { w } = start();
    gate.cut();
    await vi.waitFor(() => expect(w.stalled).toBe(true), 20_000);
    await new Promise((r) => setTimeout(r, 600));
    await gate.restore();
    await done(await enqueue());
    expect(lines(DOWN)).toHaveLength(1);
    expect(lines(UP)).toHaveLength(1);
    expect(lines(UP)[0].failures).toBeGreaterThan(1);
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(/select|update|127\.0\.0\.1/i);
  }, 60_000);

  it("TD083_PARADA: parar durante un corte no espera al siguiente intento", async () => {
    const { w } = start({ dbOutage: { baseMs: 60_000, maxMs: 60_000, endpoint: gate.endpoint } });
    gate.cut();
    await vi.waitFor(() => expect(w.stalled).toBe(true), 20_000);
    const stopped = await Promise.race([
      w.stop().then(() => "parado"),
      new Promise((r) => setTimeout(() => r("esperando"), 5000)),
    ]);
    expect(stopped).toBe("parado");
  }, 60_000);

  it("TD083_FINAL: un corte al escribir el final de un trabajo también se ve", async () => {
    start({ handlers: { settle_tournament: async () => gate.cut() } });
    await enqueue();
    await vi.waitFor(() => expect(lines(/final de un trabajo/)).toHaveLength(1), 20_000);
    expect(lines(/final de un trabajo/)[0]).toMatchObject({ level: "error", kind: "settle_tournament" });
  }, 60_000);
});

describe("TD083_VISIBLE · un error que no es un corte", () => {
  it("TD083_ESQUEMA: la tabla ausente se registra una vez, sin latir, y se avisa al recuperarse", async () => {
    await h.db.raw("ALTER TABLE jobs RENAME TO jobs_td083");
    let s!: ReturnType<typeof start>;
    try {
      s = start();
      await vi.waitFor(() => expect(s.w.stalled).toBe(true), 20_000);
      await new Promise((r) => setTimeout(r, 500)); // decenas de intentos
      expect(lines(/no se puede reclamar trabajo/)).toMatchObject([{ level: "error", code: "42P01" }]);
      expect(lines(DOWN)).toEqual([]);
      expect(await s.beat()).toBe(false);
      expect(s.writes).not.toHaveBeenCalled();
    } finally {
      await h.db.raw("ALTER TABLE jobs_td083 RENAME TO jobs");
    }
    await done(await enqueue());
    expect(s.w.stalled).toBe(false);
    expect(lines(/se vuelve a reclamar trabajo/)).toHaveLength(1);
  }, 60_000);

  it("TD083_PLAZO: el plazo vencido en el cliente, con su forma real, es infraestructura y no un defecto", async () => {
    await db.raw("select 1");
    gate.mode = "mute";
    const err = await db.raw("select 1").then(
      () => null,
      (e: unknown) => e,
    );
    expect(String((err as Error).message)).toMatch(/Query read timeout$/);
    expect(classifyDbError(err)).toBe("db_query_timeout");
    expect(classifyDbError(new Error("Query read timeout en el texto de un bot"))).toBeUndefined();
  }, 30_000);
});

describe("TD083_LATIDO · makeWorkerBeat", () => {
  it("no se solapa con una sonda en vuelo, no late si falla y nunca rechaza", async () => {
    let release!: () => void;
    const write = vi.fn();
    const probe = vi
      .fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise<void>((r) => (release = r)))
      .mockRejectedValueOnce(new Error("sin BD"))
      .mockResolvedValue(1);
    const beat = makeWorkerBeat({ probe, stalled: () => false, write });
    const slow = beat();
    expect(await beat()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
    release();
    expect(await slow).toBe(true);
    expect(await beat()).toBe(false);
    expect(await beat()).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
  });
});
