/**
 * TD-081 · La BD acepta la conexión y la corta antes de terminar el saludo (se está parando). Es un corte como los
 * demás: el worker de builds espera en vez de terminar, y en el de batallas cuenta como BD no disponible.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { createDb, type Db, type DbTimeouts } from "../../api/src/db/connection.js";
import { toInfrastructureFailure } from "../../tournament-worker/src/errors.js";
import { startBuildWorker } from "../src/build-worker.js";
import { DbOutageGuard, type DbTransition } from "../src/db-outage.js";

const TIMEOUTS: DbTimeouts = { connectMs: 2000, statementMs: 2000, queryMs: 2500, acquireMs: 5000 };

/** El corte: RST en cuanto llega el saludo. */
const reset = (s: Socket) => s.resetAndDestroy();

let server: Server;
let answer: (s: Socket) => void;
let port: number;
let db: Db | undefined;

beforeEach(async () => {
  answer = reset;
  server = createServer((s) => {
    s.on("error", () => undefined);
    s.once("data", () => answer(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  await db?.destroy();
  db = undefined;
  server.close();
});

function open(timeouts?: DbTimeouts): Db {
  db = createDb(`postgres://u:p@127.0.0.1:${port}/arena`, timeouts);
  return db;
}
const failure = (conn: Db) =>
  conn.raw("select 1").then(
    () => expect.unreachable("la conexión tenía que fallar"),
    (e: unknown) => e,
  );

describe("TD081_RESET_AL_CONECTAR", () => {
  it.each([
    ["con plazos", TIMEOUTS],
    ["sin plazos", undefined],
  ])("%s: es un corte en los dos workers, aunque el error no diga de quién es", async (_name, timeouts) => {
    const e = await failure(open(timeouts));
    // El control: es la forma que no deja ningún otro rastro de la BD.
    expect(e).toMatchObject({ code: "ECONNRESET", message: "read ECONNRESET" });
    expect(e).not.toHaveProperty("port");
    expect((e as Error).stack).not.toMatch(/node_modules/);

    const endpoint = { host: "127.0.0.1", port };
    expect(new DbOutageGuard({ endpoint }).reason(e)).toBe("db_unavailable");
    expect(toInfrastructureFailure(e, "engine_start_failure", endpoint).code).toBe("db_unavailable");
  });

  it("una credencial rechazada al conectar no es un corte: sigue siendo fatal", async () => {
    answer = (s) => {
      const fields = Buffer.from("SFATAL\0VFATAL\0C28P01\0Mrechazada\0\0");
      const head = Buffer.from("E\0\0\0\0");
      head.writeInt32BE(fields.length + 4, 1);
      s.end(Buffer.concat([head, fields]));
    };
    const e = await failure(open(TIMEOUTS));
    expect(e).toMatchObject({ code: "28P01" });
    expect(new DbOutageGuard({ endpoint: { host: "127.0.0.1", port } }).reason(e)).toBeNull();
  });

  it("el bucle del worker de builds no termina: avisa, reintenta y para cuando se le pide", async () => {
    const stop = new AbortController();
    const seen: DbTransition[] = [];
    const attempts = vi.fn(reset);
    answer = attempts;
    const guard = new DbOutageGuard({ signal: stop.signal, baseMs: 5, maxMs: 20, onTransition: (t) => seen.push(t) });
    const executor = { enqueueBuild: vi.fn(async () => undefined) };
    const loop = startBuildWorker(open(TIMEOUTS), executor, { workerId: "w", signal: stop.signal, guard });
    const ended = loop.then(
      () => "parado",
      (e: { code?: string }) => `terminado por ${e.code}`,
    );
    const retried = vi.waitFor(() => expect(attempts.mock.calls.length).toBeGreaterThan(3), 10_000).then(() => "sigue");
    expect(await Promise.race([ended, retried])).toBe("sigue");
    stop.abort();
    expect(await ended).toBe("parado");
    expect(seen.map((t) => [t.state, t.state !== "up" && t.reason])).toEqual([["down", "db_unavailable"]]);
  });
});
