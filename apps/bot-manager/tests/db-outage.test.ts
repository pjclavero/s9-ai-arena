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

import {
  DbOutageGuard,
  MAX_QUERY_TIMEOUTS,
  StuckQuery,
  WorkerStopping,
  dbOutageReason,
  type DbTransition,
} from "../src/db-outage.js";
import { DB_HEARTBEAT_EVERY_MS, createHeartbeat, everyAtMost } from "../src/heartbeat.js";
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

describe("TD081_ATASCADA · una consulta que vence con la BD contestando no es un corte", () => {
  const timeout = () => err("x", { code: "57014" });

  it("se repite una vez, se abandona y no se anuncia un corte", async () => {
    const seen: DbTransition[] = [];
    const probe = vi.fn(async () => 1);
    const guard = new DbOutageGuard({ endpoint, probe, onTransition: (t) => seen.push(t) });
    const fn = vi.fn(() => (fn.mock.calls.length > 5 ? Promise.resolve("sin tope") : Promise.reject(timeout())));
    const e = await guard.run(fn as () => Promise<unknown>).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StuckQuery);
    expect(e).toMatchObject({ name: "StuckQuery", code: "57014" });
    expect(guard.reason(e)).toBeNull();
    expect(fn).toHaveBeenCalledTimes(MAX_QUERY_TIMEOUTS);
    expect(seen).toEqual([]);
  });

  it("si la BD tampoco contesta a otra consulta, es un corte y se espera lo que haga falta", async () => {
    const guard = new DbOutageGuard({ endpoint, probe: () => Promise.reject(refused()) });
    let left = 6;
    expect(await guard.run(() => (left-- > 0 ? Promise.reject(timeout()) : Promise.resolve("ok")))).toBe("ok");
    expect(clock.waits).toHaveLength(6);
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

  it("un corte que dura se recuerda cada 10 min", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const seen: DbTransition[] = [];
      const guard = new DbOutageGuard({ endpoint, onTransition: (t) => seen.push(t) });
      clock.onWait = () => vi.setSystemTime(Date.now() + 60_000);
      await guard.run(cutFor(25));
      expect(seen.map((t) => t.state)).toEqual(["down", "still", "still", "up"]);
      expect(seen[1]).toMatchObject({ reason: "db_unavailable", outageMs: 600_000 });
    } finally {
      vi.useRealTimers();
    }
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
    const hung = new Promise((r) => setTimeout(() => r("sigue colgado"), 3000));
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

  it("un fallo al avisar no se confunde con la operación ni la repite", async () => {
    const op = vi.fn(async () => "ok");
    const guard = new DbOutageGuard({
      endpoint,
      onContact: () => {
        if (op.mock.calls.length < 3) throw refused();
      },
    });
    await guard.run(op).catch(() => undefined);
    expect(op).toHaveBeenCalledTimes(1);
  });

  it("no poder escribir el latido se registra una vez y no interrumpe", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const write = vi.fn(() => {
        throw err("ENOSPC: no space left on device, write", { code: "ENOSPC" });
      });
      const beat = createHeartbeat("latido", 5000, write);
      for (let i = 0; i < 3; i++) {
        expect(beat).not.toThrow();
        vi.advanceTimersByTime(6000);
      }
      expect(write).toHaveBeenCalledTimes(3);
      expect(logged).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(logged.mock.calls[0][0]))).toMatchObject({ code: "ENOSPC", name: "Error" });
    } finally {
      logged.mockRestore();
    }
  });

  it("LOTEC_LATIDO_RITMO: el latido en la BD es como mucho uno cada 30 s, por muchos contactos que haya", () => {
    let now = 1_000_000;
    const write = vi.fn();
    const beat = everyAtMost(DB_HEARTBEAT_EVERY_MS, write, () => now);
    // Diez minutos de bucle ocioso: un contacto por segundo.
    for (let s = 0; s < 600; s++) {
      beat();
      now += 1000;
    }
    expect(write).toHaveBeenCalledTimes(20);
    // Cuatro escrituras caben en el plazo que da por perdida la señal (120 s): una fallida no la dispara.
    expect(DB_HEARTBEAT_EVERY_MS * 4).toBeLessThanOrEqual(120_000);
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
