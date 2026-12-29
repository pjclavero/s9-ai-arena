/**
 * TD-081 · El worker de builds frente a cortes REALES de PostgreSQL: el worker llega a la BD a través de un paso TCP
 * que el test corta, enmudece y repone. Los plazos son cortos para que cada corte sea rápido y acotado.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { createDb, type Db } from "../../api/src/db/connection.js";
import { seedDev } from "../../api/src/db/seeds/dev.js";
import { completeBuild, QueueBotManager, type BuildResult } from "../../api/src/services/bot-manager.js";
import { createPublishedBot } from "../../tournament-worker/src/testing/fixtures.js";
import { killTree, spawnService } from "../../../packages/test-process/index.js";
import {
  MAX_ATTEMPTS_WITH_OUTAGES,
  UnconfirmedClaims,
  claimBuildJob,
  runBuildWorkerOnce,
  startBuildWorker,
  type BuildJobPayload,
} from "../src/build-worker.js";
import { SandboxInfrastructureError } from "../src/build-sandbox.js";
import { createBuildExecutor, guardedSave } from "../src/build-worker-wiring.js";
import { DbOutageGuard, StuckQuery, type DbTransition } from "../src/db-outage.js";
import { BuildPipeline } from "../src/pipeline.js";
import { generateServiceKeypair } from "../src/signing.js";

const REPO = join(import.meta.dirname, "..", "..", "..");
const TIMEOUTS = { connectMs: 2000, statementMs: 2000, queryMs: 2500, acquireMs: 5000 };
const HOUR = 3600_000;

/** `open` deja pasar; `silent` acepta y no contesta nada; `mute` entrega la petición pero se traga la respuesta. */
type GateMode = "open" | "silent" | "mute";

class Gate {
  mode: GateMode = "open";
  /** Se consulta con cada petición ANTES de entregarla. */
  onRequest: ((sql: string) => void) | undefined;
  private server: Server | undefined;
  private port = 0;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly target: { host: string; port: number }) {}

  get endpoint() {
    return { host: "127.0.0.1", port: this.port };
  }

  async listen(): Promise<void> {
    if (this.server) return;
    const server = createServer((client) => this.pipe(client));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", resolve);
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  /** Corte real: se cierran las conexiones y las nuevas se rechazan (ECONNREFUSED). */
  cut(): void {
    this.server?.close();
    this.server = undefined;
    for (const s of this.sockets) s.destroy();
  }

  async restore(): Promise<void> {
    this.onRequest = undefined;
    this.mode = "open";
    await this.listen();
  }

  private pipe(client: Socket): void {
    const upstream = connect(this.target.port, this.target.host);
    for (const s of [client, upstream]) {
      this.sockets.add(s);
      s.on("error", () => undefined);
      s.on("close", () => {
        this.sockets.delete(s);
        client.destroy();
        upstream.destroy();
      });
    }
    client.on("data", (data) => {
      this.onRequest?.(data.toString("latin1"));
      if (this.mode !== "silent" && !upstream.destroyed) upstream.write(data);
    });
    upstream.on("data", (data) => {
      if (this.mode === "open" && !client.destroyed) client.write(data);
    });
  }
}

let h: TestDbHandle;
let gate: Gate;
let db: Db;
let gateUrl: string;
let n = 0;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  const url = new URL(h.url);
  gate = new Gate({ host: url.hostname, port: Number(url.port) });
  await gate.listen();
  url.hostname = gate.endpoint.host;
  url.port = String(gate.endpoint.port);
  gateUrl = url.toString();
  db = createDb(gateUrl, TIMEOUTS);
}, 120_000);

afterAll(async () => {
  await db?.destroy();
  gate?.cut();
  await h?.stop();
});

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  await gate.restore();
  await h.db("jobs").del();
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  logged.mockRestore();
});

/** Guardia de reintentos rápida que, al detectar el corte, ejecuta `onDown` (normalmente, reponer la conexión). */
function fastGuard(onDown: () => void = () => void gate.restore(), signal?: AbortSignal) {
  const seen: DbTransition[] = [];
  const guard = new DbOutageGuard({
    signal,
    baseMs: 20,
    maxMs: 100,
    endpoint: gate.endpoint,
    probe: () => db.raw("select 1"),
    onTransition: (t) => {
      seen.push(t);
      if (t.state === "down") onDown();
    },
  });
  return { guard, states: () => seen.map((t) => t.state), seen };
}

/** Una versión `validating` con su build en cola, como la deja la API al enviarla. */
async function queuedBuild(hold?: Knex.Transaction) {
  const bot = await createPublishedBot(h.db, `corte-${++n}`);
  await h.db("bot_versions").insert({
    bot_id: bot.botId,
    version: 2,
    state: "validating",
    runtime: "node",
    loadout_revision: 1,
    source: Buffer.from("export const x = 1;\n"),
  });
  const [build] = await h.db("builds").insert({ bot_id: bot.botId, version: 2, status: "queued" }).returning("id");
  const buildId = build.id as string;
  if (hold) await hold("builds").where({ id: buildId }).forUpdate().first();
  await new QueueBotManager(h.db).enqueueBuild({ buildId, botId: bot.botId, version: 2, runtime: "node" });
  return {
    botId: bot.botId,
    buildId,
    job: () =>
      h
        .db("jobs")
        .where({ dedupe_key: `bot_build:${buildId}` })
        .first(),
    build: () => h.db("builds").where({ id: buildId }).first(),
    version: () => h.db("bot_versions").where({ bot_id: bot.botId, version: 2 }).first(),
    artifacts: async () => (await h.db("artifacts").where({ build_id: buildId })).map((a) => a.hash as string),
  };
}

const passed = (hash: string): BuildResult => ({ status: "passed", stages: [], artifactHash: hash, signature: "s" });

/** Ejecutor que valida la versión y guarda por la conexión que se corta, como hace el cableado real. */
function validator(guard: DbOutageGuard, hash = "hash-a") {
  return {
    enqueueBuild: vi.fn((req: BuildJobPayload) => guardedSave(db, guard)(req.buildId, passed(hash))),
  };
}

describe("TD081_CORTE · el trabajo se ejecuta una sola vez", () => {
  it("TD081_RECHAZADA: con la conexión rechazada el bucle espera, se recupera y sigue; al parar, termina", async () => {
    const stop = new AbortController();
    const { guard, states, seen } = fastGuard(() => setTimeout(() => void gate.restore(), 300), stop.signal);
    const executor = validator(guard);
    gate.cut();
    const b = await queuedBuild();
    const loop = startBuildWorker(db, executor, { workerId: "w", intervalMs: 20, signal: stop.signal, guard });
    await vi.waitFor(async () => expect((await b.job()).status).toBe("done"), 30_000);
    stop.abort();
    await loop;
    expect(states()).toEqual(["down", "up"]);
    expect(seen[1]).toMatchObject({ state: "up" });
    expect((seen[1] as { failures: number }).failures).toBeGreaterThan(1);
    expect(executor.enqueueBuild).toHaveBeenCalledTimes(1);
    expect(await b.job()).toMatchObject({ attempts: 1, max_attempts: 3 });
    expect((await b.version()).state).toBe("validated");
    expect(await b.artifacts()).toEqual(["hash-a"]);
  }, 60_000);

  it("TD081_SIN_RESPUESTA: una BD que acepta la conexión y no contesta vence el plazo y se recupera", async () => {
    const stop = new AbortController();
    const { guard, states, seen } = fastGuard(undefined, stop.signal);
    const executor = validator(guard);
    await db.raw("select 1"); // ya hay una conexión abierta: es la que enmudece
    gate.mode = "silent";
    const b = await queuedBuild();
    const loop = startBuildWorker(db, executor, { workerId: "w", intervalMs: 20, signal: stop.signal, guard });
    await vi.waitFor(async () => expect((await b.job()).status).toBe("done"), 30_000);
    stop.abort();
    await loop;
    expect(states()).toEqual(["down", "up"]);
    expect(seen[0]).toMatchObject({ reason: "db_query_timeout" });
    expect(executor.enqueueBuild).toHaveBeenCalledTimes(1);
    expect((await b.job()).attempts).toBe(1);
  }, 60_000);

  it("TD081_CLAIM_PERDIDO: la BD reclama el trabajo pero la respuesta se pierde ⇒ se retoma sin gastar otro intento", async () => {
    const b = await queuedBuild();
    const { guard, states } = fastGuard();
    const executor = validator(guard);
    gate.onRequest = (sql) => {
      if (/UPDATE jobs SET/.test(sql)) gate.mode = "mute";
    };
    expect(await runBuildWorkerOnce(db, executor, { workerId: "w", guard })).toMatchObject({ outcome: "done" });
    expect(states()).toEqual(["down", "up"]);
    expect(executor.enqueueBuild).toHaveBeenCalledTimes(1);
    expect(await b.job()).toMatchObject({ status: "done", attempts: 1 });
  }, 60_000);

  it("TD081_GUARDAR: un corte al guardar el resultado repite el guardado, no el build", async () => {
    const b = await queuedBuild();
    const pipeline = vi.spyOn(BuildPipeline.prototype, "run");
    try {
      const { guard, states } = fastGuard(() => setTimeout(() => void gate.restore(), 200));
      // El cableado REAL del servicio, sin sandbox: el pipeline corre y rechaza la versión.
      const { executor } = createBuildExecutor(db, generateServiceKeypair(), {}, { guard });
      gate.onRequest = (sql) => {
        if (/BEGIN/.test(sql)) gate.cut();
      };
      expect((await runBuildWorkerOnce(db, executor, { workerId: "w", guard })).outcome).toBe("done");
      expect(states()).toEqual(["down", "up"]);
      expect(pipeline).toHaveBeenCalledTimes(1);
      expect(await b.job()).toMatchObject({ status: "done", attempts: 1, max_attempts: 3 });
      expect((await b.build()).status).toBe("failed");
      expect((await b.version()).state).toBe("rejected");
    } finally {
      pipeline.mockRestore();
    }
  }, 60_000);

  it("TD081_COMMIT_PERDIDO: el guardado se aplica pero su respuesta se pierde ⇒ no se publica dos veces", async () => {
    const b = await queuedBuild();
    const { guard } = fastGuard();
    gate.onRequest = (sql) => {
      if (/COMMIT/.test(sql)) gate.mode = "mute";
    };
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect((await runBuildWorkerOnce(db, validator(guard), { workerId: "w", guard })).outcome).toBe("done");
      expect(warned, "repetir un guardado ya aplicado no es un resultado ignorado").not.toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
    expect(await b.artifacts()).toEqual(["hash-a"]);
    expect((await b.version()).state).toBe("validated");
    expect(await b.job()).toMatchObject({ status: "done", attempts: 1 });
  }, 60_000);

  it("TD081_FINAL_PERDIDO: el final del trabajo se aplica pero su respuesta se pierde ⇒ sigue siendo suyo", async () => {
    const b = await queuedBuild();
    const { guard, states } = fastGuard();
    gate.onRequest = (sql) => {
      if (/update "jobs" set/.test(sql)) gate.mode = "mute";
    };
    expect((await runBuildWorkerOnce(db, validator(guard), { workerId: "w", guard })).outcome).toBe("done");
    expect(states()).toEqual(["down", "up"]);
    expect((await b.job()).status).toBe("done");
  }, 60_000);

  it("TD081_DOS_DUENOS: si el corte dura más que el lock y otro worker termina el build, el primero no escribe nada", async () => {
    const b = await queuedBuild();
    const { guard } = fastGuard();
    const save = validator(guard, "hash-viejo");
    const slow = {
      enqueueBuild: async (req: BuildJobPayload) => {
        gate.cut();
        const other = { enqueueBuild: () => completeBuild(h.db, req.buildId, passed("hash-nuevo")) };
        const later = new Date(Date.now() + HOUR);
        expect((await runBuildWorkerOnce(h.db, other, { workerId: "otro", now: later })).outcome).toBe("done");
        await save.enqueueBuild(req);
      },
    };
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect((await runBuildWorkerOnce(db, slow, { workerId: "w", guard })).outcome).toBe("lost");
    } finally {
      warned.mockRestore();
    }
    expect(await b.artifacts()).toEqual(["hash-nuevo"]);
    expect(await b.job()).toMatchObject({ status: "done", attempts: 2 });
  }, 60_000);
});

/** Falla con una aserción, no por el plazo del test, si `p` no termina. */
const within = <T>(ms: number, p: Promise<T>): Promise<T | "atascado"> =>
  Promise.race([p, new Promise<"atascado">((r) => setTimeout(() => r("atascado"), ms))]);

describe("TD081_ATASCADO · una fila retenida no para la cola", () => {
  it("el trabajo atascado se abandona, los demás siguen y acaba aparcado sin repetir el build", async () => {
    const stuck = await queuedBuild();
    const other = await queuedBuild();
    await h
      .db("jobs")
      .where({ dedupe_key: `bot_build:${stuck.buildId}` })
      .update({ max_attempts: 1 });
    const { guard, states } = fastGuard();
    const executor = validator(guard);
    const tick = (now?: Date) => within(40_000, runBuildWorkerOnce(db, executor, { workerId: "w", guard, now }));
    const hold = await h.db.transaction();
    try {
      await hold("builds").where({ id: stuck.buildId }).forUpdate().first();
      expect(await tick()).toMatchObject({ outcome: "unclosed" });
      expect(await tick()).toMatchObject({ outcome: "done" });
      expect((await other.version()).state).toBe("validated");
      expect(await tick(new Date(Date.now() + HOUR))).toMatchObject({ outcome: "needs_review" });
    } finally {
      await hold.rollback();
    }
    expect(states(), "la BD estaba sana: no se anuncia un corte").toEqual([]);
    expect(executor.enqueueBuild).toHaveBeenCalledTimes(2);
    expect((await stuck.job()).status).toBe("needs_review");
    expect(await stuck.artifacts()).toEqual([]);
  }, 150_000);

  it("TD081_GUARDADO_TARDIO: si el guardado se aplica tras abandonarlo en el último intento, no hay nada que revisar", async () => {
    const b = await queuedBuild();
    await h.db("jobs").update({ max_attempts: 1 });
    const { guard, states } = fastGuard();
    const save = validator(guard);
    const hold = await h.db.transaction();
    let abandoned: unknown;
    const executor = {
      enqueueBuild: async (req: BuildJobPayload) => {
        await hold("builds").where({ id: b.buildId }).forUpdate().first();
        abandoned = await save.enqueueBuild(req).catch((e: unknown) => e);
        await completeBuild(hold, req.buildId, passed("hash-a")); // el guardado, que llega ahora
        await hold.commit();
        throw abandoned;
      },
    };
    try {
      expect(await runBuildWorkerOnce(db, executor, { workerId: "w", guard })).toMatchObject({ outcome: "done" });
    } finally {
      if (!hold.isCompleted()) await hold.rollback();
    }
    expect(abandoned).toBeInstanceOf(StuckQuery);
    const lines = logged.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(lines).toEqual([
      {
        level: "warn",
        service: "bot-build-worker",
        msg: "el build falló después de guardar su resultado: el trabajo se da por hecho",
        jobId: (await b.job()).id,
        attempts: 1,
        code: (abandoned as StuckQuery).code,
        name: "StuckQuery",
      },
    ]);
    expect(states()).toEqual([]);
    expect(await b.job()).toMatchObject({ status: "done", attempts: 1, last_error: null });
    expect((await b.version()).state).toBe("validated");
    expect(await b.artifacts()).toEqual(["hash-a"]);
  }, 90_000);

  it("con una consulta atascada fuera de un build, el bucle lo registra y sigue", async () => {
    const stop = new AbortController();
    const { guard, states } = fastGuard(undefined, stop.signal);
    const b = await queuedBuild();
    const hold = await h.db.transaction();
    const text = () => logged.mock.calls.map((c) => String(c[0])).join("\n");
    await hold.raw("LOCK TABLE jobs IN EXCLUSIVE MODE"); // se puede leer, no reclamar
    const loop = startBuildWorker(db, validator(guard), { workerId: "w", intervalMs: 20, signal: stop.signal, guard });
    const ended = loop.then(
      () => "parado",
      () => "terminó con error",
    );
    try {
      await vi.waitFor(() => expect(text()).toContain("consulta atascada"), 30_000);
    } finally {
      await hold.rollback();
    }
    await vi.waitFor(async () => expect((await b.job()).status).toBe("done"), 30_000);
    stop.abort();
    expect(await ended).toBe("parado");
    expect(states()).toEqual([]);
    expect((await b.job()).attempts).toBe(1);
  }, 90_000);
});

describe("TD081_CLAIM_TARDIO · un claim sin respuesta que se aplica más tarde", () => {
  const cutAtClaim = () => {
    gate.onRequest = (sql) => {
      if (/UPDATE jobs SET/.test(sql)) gate.cut();
    };
  };

  it("se adopta en una vuelta posterior, sin otro intento y una sola vez", async () => {
    const first = await queuedBuild();
    const { guard } = fastGuard();
    const executor = validator(guard);
    const opts = { workerId: "w", guard, unconfirmed: new UnconfirmedClaims() };
    cutAtClaim();
    expect((await runBuildWorkerOnce(db, executor, opts)).outcome).toBe("done");
    expect((await first.job()).status).toBe("done");

    const late = await queuedBuild();
    await claimBuildJob(h.db, { workerId: "w" }); // el claim perdido, aplicado ahora
    expect((await runBuildWorkerOnce(db, executor, opts)).outcome).toBe("done");
    expect(await late.job()).toMatchObject({ status: "done", attempts: 1 });
    expect(executor.enqueueBuild).toHaveBeenCalledTimes(2);
  }, 60_000);

  it("no adopta un trabajo que este worker ya recibió y no pudo cerrar", async () => {
    await h.db("jobs").insert({ kind: "bot_build", payload: JSON.stringify({ version: 1 }), max_attempts: 1 });
    const { guard } = fastGuard();
    const executor = { enqueueBuild: vi.fn(() => Promise.reject(new Error("sandbox caído"))) };
    const opts = { workerId: "w", guard, unconfirmed: new UnconfirmedClaims() };
    cutAtClaim();
    expect((await runBuildWorkerOnce(db, executor, opts)).outcome).toBe("unclosed");
    expect((await runBuildWorkerOnce(db, executor, opts)).outcome).toBe("idle");
    expect(executor.enqueueBuild).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("no adopta lo que se reclamó con su nombre antes del corte", async () => {
    const old = await queuedBuild();
    await h.db("jobs").update({ status: "running", locked_by: "w", locked_at: new Date(Date.now() - 5 * 60_000) });
    const { guard } = fastGuard();
    const executor = validator(guard);
    cutAtClaim();
    expect((await runBuildWorkerOnce(db, executor, { workerId: "w", guard })).outcome).toBe("idle");
    expect(executor.enqueueBuild).not.toHaveBeenCalled();
    expect((await old.job()).status).toBe("running");
  }, 60_000);
});

describe("TD081_MANTENIMIENTO · en mantenimiento no se adopta ni se aparca", () => {
  const maintenance = (active: boolean) =>
    h.db("maintenance_state").update({
      active,
      reason: active ? "manual" : null,
      started_at: active ? new Date() : null,
    });
  afterEach(async () => {
    await maintenance(false);
  });

  it("un trabajo agotado espera a que termine", async () => {
    const b = await queuedBuild();
    await h
      .db("jobs")
      .update({ status: "running", attempts: 3, locked_by: "m", locked_at: new Date(Date.now() - HOUR) });
    const executor = { enqueueBuild: vi.fn(async () => undefined) };
    await maintenance(true);
    expect((await runBuildWorkerOnce(h.db, executor, { workerId: "w" })).outcome).toBe("idle");
    expect((await b.job()).status).toBe("running");
    await maintenance(false);
    expect((await runBuildWorkerOnce(h.db, executor, { workerId: "w" })).outcome).toBe("needs_review");
  }, 60_000);

  it("un claim sin respuesta espera a que termine", async () => {
    const b = await queuedBuild();
    const unconfirmed = new UnconfirmedClaims();
    unconfirmed.lost(new Date(Date.now() - 1000));
    await claimBuildJob(h.db, { workerId: "w" });
    const { guard } = fastGuard();
    const executor = validator(guard);
    await maintenance(true);
    expect((await runBuildWorkerOnce(db, executor, { workerId: "w", guard, unconfirmed })).outcome).toBe("idle");
    expect(executor.enqueueBuild).not.toHaveBeenCalled();
    await maintenance(false);
    expect((await runBuildWorkerOnce(db, executor, { workerId: "w", guard, unconfirmed })).outcome).toBe("done");
    expect(await b.job()).toMatchObject({ status: "done", attempts: 1 });
  }, 60_000);
});

describe("TD081_INTENTOS · un corte no gasta intento, con tope", () => {
  /** Falla con el error REAL de una consulta hecha con la BD cortada. */
  const cutDuringBuild = {
    enqueueBuild: async () => {
      gate.cut();
      await db.raw("select 1");
    },
  };

  it("el build cortado en su último intento vuelve a la cola y la versión no se rechaza", async () => {
    const b = await queuedBuild();
    await h.db("jobs").update({ max_attempts: 1 });
    const { guard } = fastGuard();
    expect((await runBuildWorkerOnce(db, cutDuringBuild, { workerId: "w", guard })).outcome).toBe("retry");
    expect(await b.job()).toMatchObject({ status: "queued", attempts: 1, max_attempts: 2 });
    expect((await b.version()).state).toBe("validating");
  }, 60_000);

  it("al llegar al tope se aparca y se rechaza como no verificable", async () => {
    const b = await queuedBuild();
    await h.db("jobs").update({ attempts: MAX_ATTEMPTS_WITH_OUTAGES - 1, max_attempts: MAX_ATTEMPTS_WITH_OUTAGES });
    const { guard } = fastGuard();
    expect((await runBuildWorkerOnce(db, cutDuringBuild, { workerId: "w", guard })).outcome).toBe("needs_review");
    expect((await b.job()).status).toBe("needs_review");
    expect((await b.version()).state).toBe("rejected");
  }, 60_000);

  it("TD081_MOTIVO: el dueño del bot no ve el SQL ni la dirección de la BD", async () => {
    const b = await queuedBuild();
    await h.db("jobs").update({ attempts: MAX_ATTEMPTS_WITH_OUTAGES - 1, max_attempts: MAX_ATTEMPTS_WITH_OUTAGES });
    const { guard } = fastGuard();
    await runBuildWorkerOnce(db, cutDuringBuild, { workerId: "w", guard });
    const reason = (await b.version()).rejection_reason as string;
    expect(reason).toBe(
      "build no verificable: la plataforma no pudo terminar la validación; vuelve a enviar la versión",
    );
  }, 60_000);

  it.each([
    [
      "el sandbox no pudo lanzar el contenedor: connect ECONNREFUSED 192.0.2.7:2375 [sandbox_start_failed]",
      "el sandbox no pudo lanzar el contenedor [sandbox_start_failed]",
    ],
    ["no se pudo abrir el anfitrión del sandbox: listen EADDRNOTAVAIL 192.0.2.7", "el sandbox falló"],
  ])(
    "TD081_MOTIVO_SANDBOX: ni la dirección del proxy: %s",
    async (message, shown) => {
      const b = await queuedBuild();
      await h.db("jobs").update({ max_attempts: 1 });
      const broken = { enqueueBuild: () => Promise.reject(new SandboxInfrastructureError(message)) };
      expect((await runBuildWorkerOnce(h.db, broken, { workerId: "w" })).outcome).toBe("needs_review");
      expect((await b.version()).rejection_reason).toBe(`build no verificable: ${shown}; vuelve a enviar la versión`);
      expect((await b.job()).last_error).toContain(message); // el administrador sí lo tiene
    },
    60_000,
  );

  it("un fallo que no es un corte sigue gastando su intento", async () => {
    const b = await queuedBuild();
    await h.db("jobs").update({ max_attempts: 1 });
    const { guard, states } = fastGuard();
    const boom = { enqueueBuild: () => Promise.reject(new Error("sandbox caído")) };
    expect((await runBuildWorkerOnce(db, boom, { workerId: "w", guard })).outcome).toBe("needs_review");
    expect(states()).toEqual([]);
    expect((await b.job()).max_attempts).toBe(1);
  }, 60_000);
});

describe("TD081_MUERTO · el proceso muere dentro del ejecutor", () => {
  const never = () => ({ enqueueBuild: vi.fn(async () => undefined) });
  const at = (i: number) => new Date(Date.now() + i * HOUR);

  it("agotados los intentos, no se ejecuta más: se aparca con el build cerrado y nadie lo vuelve a reclamar", async () => {
    const b = await queuedBuild();
    // Tres entregas que nunca escriben su final.
    for (let i = 1; i <= 3; i++) {
      expect((await claimBuildJob(h.db, { workerId: `m${i}`, now: at(i) }))?.attempts).toBe(i);
    }
    expect(await claimBuildJob(h.db, { workerId: "m4", now: at(4) })).toBeNull();
    // Con el lock aún vivo tampoco se aparca: su dueño puede seguir trabajando.
    const executor = never();
    expect((await runBuildWorkerOnce(h.db, executor, { workerId: "w", now: at(3) })).outcome).toBe("idle");

    expect((await runBuildWorkerOnce(h.db, executor, { workerId: "w", now: at(4) })).outcome).toBe("needs_review");
    expect(executor.enqueueBuild).not.toHaveBeenCalled();
    expect(await b.job()).toMatchObject({ status: "needs_review", attempts: 3, locked_by: null });
    expect((await b.job()).last_error).toMatch(/^\[worker_died\]/);
    expect((await b.build()).status).toBe("failed");
    expect((await b.version()).state).toBe("rejected");
    expect((await runBuildWorkerOnce(h.db, executor, { workerId: "w", now: at(5) })).outcome).toBe("idle");
  }, 60_000);

  it("si el build ya estaba cerrado, sólo se anota el trabajo como hecho", async () => {
    const b = await queuedBuild();
    await completeBuild(h.db, b.buildId, passed("hash-a"));
    await h.db("jobs").update({
      status: "running",
      attempts: 3,
      locked_by: "muerto",
      locked_at: new Date(Date.now() - HOUR),
    });
    expect((await runBuildWorkerOnce(h.db, never(), { workerId: "w" })).outcome).toBe("done");
    expect((await b.job()).status).toBe("done");
    expect((await b.version()).state).toBe("validated");
  }, 60_000);

  it("TD081_CIERRE_FALLIDO: un cierre que falla sin código registra la clase del error, sin su mensaje", async () => {
    await h.db("jobs").insert({ kind: "bot_build", payload: JSON.stringify({ version: 1 }), max_attempts: 1 });
    const boom = { enqueueBuild: () => Promise.reject(new Error("sandbox caído")) };
    expect((await runBuildWorkerOnce(h.db, boom, { workerId: "w" })).outcome).toBe("unclosed");
    const line = String(logged.mock.calls[0][0]);
    expect(JSON.parse(line)).toMatchObject({ parkedWithoutClosing: false, code: null, name: "Error" });
    expect(line).not.toMatch(/sandbox caído|binding/i);
  }, 60_000);
});

describe("TD081_ERRORES_REALES · clasificados tal y como los da PostgreSQL", () => {
  const reason = async (conn: Db, sql: string) => {
    const e = await conn.raw(sql).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e, "la consulta tenía que fallar").toBeInstanceOf(Error);
    return new DbOutageGuard({ endpoint: gate.endpoint }).reason(e);
  };

  it("fatales: tabla, columna, sintaxis y base de datos inexistentes", async () => {
    expect(await reason(db, "select * from no_existe")).toBeNull();
    expect(await reason(db, "select no_existe from jobs")).toBeNull();
    expect(await reason(db, "selec 1")).toBeNull();
    const url = new URL(gateUrl);
    url.pathname = "/no_existe";
    const other = createDb(url.toString(), TIMEOUTS);
    expect(await reason(other, "select 1")).toBeNull();
    await other.destroy();
  }, 60_000);

  it("cortes: plazo del servidor, conexión terminada y pool agotado", async () => {
    expect(await reason(db, "select pg_sleep(20)")).toBe("db_query_timeout");

    const patient = createDb(gateUrl, { ...TIMEOUTS, statementMs: 30_000, queryMs: 30_000, acquireMs: 1000 });
    const killed = reason(patient, "select pg_sleep(25) /* victima */");
    await vi.waitFor(async () => {
      const r = await h.db.raw(
        `select pg_terminate_backend(pid) from pg_stat_activity
          where query like '%victima%' and pid <> pg_backend_pid() and state = 'active'`,
      );
      expect(r.rows).toHaveLength(1);
    }, 15_000);
    expect(await killed).toBe("db_unavailable");

    const held = await Promise.all(Array.from({ length: 8 }, () => patient.transaction()));
    expect(await reason(patient, "select 1")).toBe("db_unavailable");
    await Promise.all(held.map((t) => t.rollback()));
    await patient.destroy();
  }, 60_000);
});

describe("TD081_SERVICIO · el proceso real, arrancado como en su imagen", () => {
  let dir: string;
  let child: ReturnType<typeof spawnService> | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "s9-build-worker-"));
  });
  afterEach(async () => {
    if (child) await killTree(child);
    child = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  /** El CMD (forma shell) del Dockerfile, con sus líneas unidas: lo que Docker pasa a `sh -c`. */
  function imageCommand(): string {
    const text = readFileSync(join(REPO, "infrastructure/docker/bot-manager/Dockerfile"), "utf8");
    const cmd = /^CMD ((?:.*\\\n)*.*)$/m.exec(text);
    expect(cmd, "el Dockerfile tiene un CMD").toBeTruthy();
    return cmd![1].replace(/\\\n/g, " ");
  }

  function start(databaseUrl: string) {
    const heartbeat = join(dir, "heartbeat");
    const proc = spawnService("sh", ["-c", imageCommand()], {
      cwd: REPO,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SERVICE_ENTRY: "apps/bot-manager/src/build-worker-main.ts",
        DATABASE_URL: databaseUrl,
        HEARTBEAT_PATH: heartbeat,
        ARENA_DEV_INSECURE_SECRETS: "1",
      },
    });
    child = proc;
    let out = "";
    proc.stdout!.on("data", (d) => (out += String(d)));
    proc.stderr!.on("data", (d) => (out += String(d)));
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      proc.once("close", (code, signal) => resolve({ code, signal })),
    );
    const count = (text: string) => out.split(text).length - 1;
    const until = (text: string, times = 1) =>
      vi.waitFor(() => expect(count(text), out).toBeGreaterThanOrEqual(times), { timeout: 30_000, interval: 50 });
    return { heartbeat, exited, count, until, output: () => out };
  }

  const DOWN = "base de datos no disponible";
  const UP = "base de datos recuperada";

  it("TD081_PROCESO: sobrevive al corte, deja de latir, retoma el trabajo una vez y para limpio con SIGTERM", async () => {
    const s = start(gateUrl);
    await vi.waitFor(() => expect(existsSync(s.heartbeat), s.output()).toBe(true), { timeout: 60_000, interval: 50 });

    gate.cut();
    await s.until(DOWN);
    rmSync(s.heartbeat);
    const b = await queuedBuild();
    await new Promise((r) => setTimeout(r, 6000)); // más que el ritmo del latido
    expect(existsSync(s.heartbeat), "con la BD caída no late").toBe(false);
    expect(s.count(DOWN)).toBe(1);
    expect(s.output(), "knex no escribe un aviso por intento").not.toMatch(/Acquire connection error|ECONNREFUSED 127/);

    await gate.restore();
    await s.until(UP);
    await vi.waitFor(async () => expect((await b.job()).status).toBe("done"), 20_000);
    expect(await b.job()).toMatchObject({ attempts: 1, max_attempts: 3 });
    await vi.waitFor(() => expect(existsSync(s.heartbeat)).toBe(true), 10_000);

    gate.cut();
    await s.until(DOWN, 2);
    const t0 = Date.now();
    process.kill(child!.pid!, "SIGTERM");
    expect(await s.exited).toEqual({ code: 0, signal: null });
    expect(Date.now() - t0).toBeLessThan(6000);
  }, 150_000);

  it("LOTEC_LATIDO_PROCESO: publica su latido en la BD, una fila, sin escribir en cada vuelta del bucle", async () => {
    await h.db("service_heartbeats").delete();
    const s = start(h.url);
    const row = () => h.db("service_heartbeats").where({ service: "bot-build-worker" }).first();
    await vi.waitFor(async () => expect(await row(), s.output()).toBeTruthy(), { timeout: 60_000, interval: 100 });
    const first = await row();
    expect(Math.abs(Date.now() - new Date(first.beat_at).getTime())).toBeLessThan(60_000);
    await new Promise((r) => setTimeout(r, 5000)); // unas cinco vueltas del bucle
    expect((await row()).beat_at).toEqual(first.beat_at);
    expect(await h.db("service_heartbeats").select("service")).toEqual([{ service: "bot-build-worker" }]);
    expect(s.output()).not.toContain("service_heartbeat_error");
  }, 90_000);

  /** El worker, con un build en curso: guardar su resultado espera a una fila que retiene el test. */
  async function stopWhileBuilding(release: boolean) {
    const s = start(h.url);
    await vi.waitFor(() => expect(existsSync(s.heartbeat), s.output()).toBe(true), { timeout: 60_000, interval: 50 });
    const hold = await h.db.transaction();
    try {
      const b = await queuedBuild(hold);
      await vi.waitFor(async () => {
        const waiting = "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%builds%'";
        const r = await h.db.raw(waiting);
        expect(r.rows).toHaveLength(1);
      }, 30_000);
      const t0 = Date.now();
      process.kill(child!.pid!, "SIGTERM");
      await s.until("SIGTERM: parando");
      if (release) await hold.rollback();
      expect(await s.exited).toEqual({ code: 0, signal: null });
      return { b, s, ms: Date.now() - t0 };
    } finally {
      if (!hold.isCompleted()) await hold.rollback();
    }
  }

  it("TD081_PARADA_CON_BUILD: si acaba dentro del margen, el trabajo queda terminado", async () => {
    const { b, s } = await stopWhileBuilding(true);
    expect(await b.job()).toMatchObject({ status: "done", attempts: 1 });
    expect((await b.build()).status).toBe("failed");
    expect(s.count("sin terminar")).toBe(0);
  }, 120_000);

  it("TD081_PARADA_AGOTADA: si no acaba, sale antes que el SIGKILL de Docker y el trabajo se puede retomar", async () => {
    const { b, s, ms } = await stopWhileBuilding(false);
    expect(ms).toBeGreaterThan(7000);
    expect(ms).toBeLessThan(10_000);
    expect(s.count("sin terminar")).toBe(1);
    expect(await b.job()).toMatchObject({ status: "running", attempts: 1 });
    expect((await claimBuildJob(h.db, { workerId: "otro", now: new Date(Date.now() + HOUR) }))?.attempts).toBe(2);
  }, 120_000);

  it("TD081_FATAL: sin el esquema termina con error y lo dice; no lo trata como un corte", async () => {
    await h.db.raw("CREATE DATABASE sin_esquema_td081");
    const url = new URL(h.url);
    url.pathname = "/sin_esquema_td081";
    try {
      const s = start(url.toString());
      expect((await s.exited).code).toBe(1);
      expect(s.output()).toContain('"code":"42P01"');
      expect(s.count(DOWN)).toBe(0);
      expect(s.output(), "sin el mensaje, que lleva el SQL").not.toMatch(/select |relation/i);
    } finally {
      await h.db.raw("DROP DATABASE IF EXISTS sin_esquema_td081 WITH (FORCE)");
    }
  }, 90_000);
});
