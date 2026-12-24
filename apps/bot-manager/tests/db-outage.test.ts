/**
 * TD-081 · Qué es un corte de la BD y qué no, cuánto se espera, qué se registra y cómo se para. Sin PostgreSQL: los
 * cortes reales están en build-worker-db-outage.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clock = vi.hoisted(() => ({ waits: [] as number[], onWait: undefined as (() => unknown) | undefined }));
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    clock.waits.push(ms);
    clock.onWait?.();
  },
}));

import { DbOutageGuard, WorkerStopping, dbOutageReason, type DbTransition } from "../src/db-outage.js";
import { executeBuild, logDbTransition, type BuildJobRow } from "../src/build-worker.js";

const endpoint = { host: "postgres", port: 5432 };
const err = (message: string, props: Record<string, unknown> = {}) => Object.assign(new Error(message), props);
const refused = () => err("connect ECONNREFUSED", { code: "ECONNREFUSED", address: "192.0.2.9", port: 5432 });

beforeEach(() => {
  clock.waits = [];
  clock.onWait = undefined;
});

describe("TD081_CLASIFICACION · sólo un corte se espera", () => {
  it.each([
    ["conexión rechazada", refused(), "db_unavailable"],
    ["conexión cortada por el servidor", err("terminating connection", { code: "57P01" }), "db_unavailable"],
    ["PostgreSQL arrancando", err("x", { code: "57P03" }), "db_unavailable"],
    ["demasiadas conexiones", err("x", { code: "53300" }), "db_unavailable"],
    ["fallo de conexión", err("x", { code: "08006" }), "db_unavailable"],
    ["conexión cortada a media consulta", err("Connection terminated unexpectedly"), "db_unavailable"],
    ["pool agotado", err("Knex: Timeout acquiring a connection.", { name: "KnexTimeoutError" }), "db_unavailable"],
    ["consulta vencida en el servidor", err("x", { code: "57014" }), "db_query_timeout"],
    ["consulta vencida en el cliente", err("Query read timeout"), "db_query_timeout"],
    ["la misma, con el SQL de knex delante", err("select 1 - Query read timeout"), "db_query_timeout"],
  ])("espera: %s", (_n, e, reason) => {
    expect(dbOutageReason(e, endpoint)).toBe(reason);
  });

  it.each([
    ["tabla ausente", err("x", { code: "42P01" })],
    ["columna ausente", err("x", { code: "42703" })],
    ["sintaxis", err("x", { code: "42601" })],
    ["contraseña incorrecta", err("x", { code: "28P01" })],
    ["base de datos inexistente", err("x", { code: "3D000" })],
    ["clave duplicada", err("x", { code: "23505" })],
    ["valor mal formado", err("x", { code: "22P02" })],
    ["error de programación", new TypeError("x is not a function")],
    ["error sin código", err("Query read timeout en el texto de un bot")],
    ["otro servicio que rechaza la conexión", err("x", { code: "ECONNREFUSED", address: "192.0.2.9", port: 2375 })],
    ["no es un Error", "ECONNREFUSED"],
  ])("sigue siendo fatal: %s", async (_n, e) => {
    expect(dbOutageReason(e, endpoint)).toBeNull();
    const fn = vi.fn(() => Promise.reject(e));
    await expect(new DbOutageGuard({ endpoint }).run(fn)).rejects.toBe(e);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(clock.waits).toEqual([]);
  });
});

/** Falla `n` veces por un corte y después contesta. */
function cutFor(n: number) {
  let left = n;
  return () => (left-- > 0 ? Promise.reject(refused()) : Promise.resolve("ok"));
}

describe("TD081_ESPERA · creciente, con tope y con azar", () => {
  it.each([
    [1, [1000, 2000, 4000, 8000, 16000, 30000, 30000]],
    [0, [500, 1000, 2000, 4000, 8000, 15000, 15000]],
  ])("con azar=%s", async (random, waits) => {
    expect(await new DbOutageGuard({ endpoint, random: () => random }).run(cutFor(7))).toBe("ok");
    expect(clock.waits).toEqual(waits);
  });

  it("un corte intermitente no reinicia la espera", async () => {
    const guard = new DbOutageGuard({ endpoint, random: () => 1 });
    await guard.run(cutFor(2));
    await guard.run(cutFor(1));
    expect(clock.waits).toEqual([1000, 2000, 4000]);
  });
});

describe("TD081_REGISTRO · una línea por transición, sin mensaje", () => {
  it("avisa al caer y al volver, no en cada intento", async () => {
    const seen: DbTransition[] = [];
    const guard = new DbOutageGuard({ endpoint, onTransition: (t) => seen.push(t) });
    await guard.run(cutFor(0));
    await guard.run(cutFor(5));
    await guard.run(cutFor(0));
    expect(seen.map((t) => t.state)).toEqual(["down", "up"]);
    expect(seen[1]).toMatchObject({ failures: 5 });
  });

  it("registra código y clase del error, nunca el mensaje", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const error = err("insert into x values ('secreto') - Query read timeout", { name: "KnexTimeoutError" });
      logDbTransition({ state: "down", reason: "db_query_timeout", error });
      const line = String(logged.mock.calls[0][0]);
      expect(JSON.parse(line)).toMatchObject({ reason: "db_query_timeout", code: null, name: "KnexTimeoutError" });
      expect(line).not.toContain("secreto");
    } finally {
      logged.mockRestore();
    }
  });
});

describe("TD081_PARADA · la espera se interrumpe", () => {
  it("parar durante la espera no vuelve a intentarlo", async () => {
    const stop = new AbortController();
    clock.onWait = () => stop.abort();
    const fn = vi.fn(cutFor(99));
    await expect(new DbOutageGuard({ endpoint, signal: stop.signal }).run(fn)).rejects.toBeInstanceOf(WorkerStopping);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("parar con un intento colgado durante el corte no espera a que venza", async () => {
    const stop = new AbortController();
    const guard = new DbOutageGuard({ endpoint, signal: stop.signal });
    let calls = 0;
    const run = guard.run(() => {
      if (++calls === 1) return Promise.reject(refused());
      setImmediate(() => stop.abort());
      return new Promise<never>(() => undefined);
    });
    const hung = new Promise((r) => setTimeout(() => r("sigue colgado"), 1000));
    expect(await Promise.race([run.catch((e: unknown) => e), hung])).toBeInstanceOf(WorkerStopping);
  });
});

describe("TD081_LATIDO · dice si el worker avanza", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sólo late cuando la BD contesta", async () => {
    const beat = vi.fn();
    const guard = new DbOutageGuard({ endpoint, onContact: beat });
    const during: number[] = [];
    clock.onWait = () => during.push(beat.mock.calls.length);
    await guard.run(cutFor(3));
    expect(during).toEqual([0, 0, 0]);
    expect(beat).toHaveBeenCalledTimes(1);
  });

  it("durante un build late mientras dura su lock, y no si la BD está caída", async () => {
    vi.useFakeTimers();
    const beat = vi.fn();
    const guard = new DbOutageGuard({ endpoint });
    const job = { payload: {} } as BuildJobRow;
    void executeBuild({ enqueueBuild: () => new Promise<void>(() => undefined) }, job, {
      workerId: "w",
      lockTimeoutMs: 120_000,
      guard,
      onBuilding: beat,
    });
    vi.advanceTimersByTime(60_000);
    expect(beat).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(600_000);
    expect(beat).toHaveBeenCalledTimes(3); // colgado: pasado el plazo deja de latir

    beat.mockClear();
    guard.failed(refused());
    void executeBuild({ enqueueBuild: () => new Promise<void>(() => undefined) }, job, {
      workerId: "w",
      guard,
      onBuilding: beat,
    });
    vi.advanceTimersByTime(90_000);
    expect(beat).not.toHaveBeenCalled();
  });
});
