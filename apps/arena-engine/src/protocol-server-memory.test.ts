/**
 * v1x:F · Memoria en el protocolo, con WebSocket reales: quién la recibe, cuándo se acepta una aportación y cuánto
 * puede esperar la batalla por ella.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { MEMORY_SAVE_WINDOW_MS, type MemoryOffer } from "../../../packages/competition/memory.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { emptyArena, scoutLoadout } from "./fixtures.js";
import { ProtocolServer } from "./protocol-server.js";
import { Battle } from "./sim/battle.js";
import { initPhysics } from "./sim/physics.js";

beforeAll(async () => {
  await initPhysics();
});
let server: ProtocolServer;
const bots: WebSocket[] = [];
afterEach(() => {
  for (const b of bots.splice(0)) b.terminate();
  server?.stop();
});

const offer = (data: Record<string, unknown> | null, more: Partial<MemoryOffer> = {}): MemoryOffer => ({
  maxBytes: 1024,
  maxWrites: 1,
  own: data && { snapshotId: "s", schema: "v1", data },
  inherit: [],
  hasTeam: false,
  team: null,
  ...more,
});

async function battle(memory?: Record<string, MemoryOffer>) {
  const engine = await Battle.create({
    battleId: "proto_memory",
    seed: "proto-memory",
    ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 30 }),
    map: emptyArena(),
    participants: [
      { id: "veh_1", botId: "bot_ws1", team: "red", spec: scoutLoadout() },
      { id: "veh_2", botId: "bot_ws2", team: "blue", spec: scoutLoadout() },
    ],
    recordReplay: true,
  });
  server = new ProtocolServer({
    battle: engine,
    catalogVersion: "mvp@1",
    expected: [
      { botId: "bot_ws1", vehicleId: "veh_1", battleToken: "t".repeat(16) },
      { botId: "bot_ws2", vehicleId: "veh_2", battleToken: "u".repeat(16) },
    ],
    tickIntervalMs: 2,
    ...(memory ? { memory } : {}),
  });
}

/** Un bot sin SDK. `onEnd` decide qué hace al recibir SHUTDOWN (def.: irse). */
function connect(n: 1 | 2, memorySchema: string | null, onEnd: (ws: WebSocket) => void = (ws) => ws.close()) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  bots.push(ws);
  const got: Record<string, any> = {};
  ws.on("open", () =>
    send(ws, "HELLO", {
      botId: `bot_ws${n}`,
      botVersion: "1",
      sdk: { name: "custom", version: "1" },
      battleToken: (n === 1 ? "t" : "u").repeat(16),
      ...(memorySchema ? { memorySchema } : {}),
    }),
  );
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    got[msg.type] = msg.payload;
    if (msg.type === "WELCOME") send(ws, "MEMORY", { individual: { set: { demasiadoPronto: true } } });
    if (msg.type === "SHUTDOWN") onEnd(ws);
  });
  return got;
}
const send = (ws: WebSocket, type: string, payload: unknown) =>
  ws.send(JSON.stringify({ proto: "arena/1", type, seq: 1, payload }));

async function play() {
  await server.whenAllConnected();
  server.start();
  await server.waitForResult();
  const t0 = performance.now();
  const saved = await server.collectMemory();
  return { saved, waited: performance.now() - t0 };
}

describe("memoria en el protocolo", () => {
  it("cada bot recibe lo suyo; el que no la declara no nota nada, y su rival tampoco aparece", async () => {
    await battle({ veh_1: offer({ secretoDeUno: 1 }), veh_2: offer({ secretoDeDos: 2 }) });
    const one = connect(1, "v1", (ws) => {
      send(ws, "MEMORY", { individual: { add: { n: 1 } } });
      ws.close();
    });
    const old = connect(2, null);
    const { saved } = await play();
    expect(one.WELCOME.memory).toEqual({
      memorySchema: "v1",
      individual: { secretoDeUno: 1 },
      maxBytes: 1024,
      maxWrites: 1,
    });
    expect(one.SHUTDOWN.gracePeriodMs).toBe(MEMORY_SAVE_WINDOW_MS);
    expect(old.WELCOME).not.toHaveProperty("memory");
    await expect.poll(() => old.SHUTDOWN?.gracePeriodMs).toBe(500);
    // Lo enviado antes de SHUTDOWN se ignoró; sólo cuenta lo del final.
    expect(saved).toEqual({
      veh_1: { memorySchema: "v1", writes: [{ individual: { add: { n: 1 } } }], tooBig: false },
    });
    const replay = JSON.stringify(server.getReplay());
    expect(replay).not.toMatch(/secretoDe|memorySchema/);
  });

  it("sin memoria en la batalla, declararla no cambia nada", async () => {
    await battle();
    const one = connect(1, "v1");
    connect(2, null);
    const { saved, waited } = await play();
    expect(one.WELCOME).not.toHaveProperty("memory");
    await expect.poll(() => one.SHUTDOWN?.gracePeriodMs).toBe(500);
    expect(saved).toEqual({});
    expect(waited).toBeLessThan(200);
  });

  it("no acepta más mensajes de los permitidos ni uno enorme, y deja constancia de uno mal hecho", async () => {
    await battle({ veh_1: offer(null, { maxWrites: 2 }), veh_2: offer(null) });
    connect(1, "v1", (ws) => {
      send(ws, "MEMORY", "no es un objeto");
      for (const n of [1, 2, 3]) send(ws, "MEMORY", { log: [String(n)] });
    });
    connect(2, "v1", (ws) => send(ws, "MEMORY", { individual: { set: { a: "x".repeat(40_000) } } }));
    const { saved } = await play();
    expect(saved.veh_1.writes).toEqual(["no es un objeto", { log: ["1"] }]);
    expect(saved.veh_2).toEqual({ memorySchema: "v1", writes: [], tooBig: true });
  });

  it("un bot que se queda callado retrasa el cierre como mucho el plazo, y después ya no puede guardar", async () => {
    await battle({ veh_1: offer(null) });
    let late!: WebSocket;
    connect(1, "v1", (ws) => (late = ws));
    connect(2, null);
    const { saved, waited } = await play();
    expect(waited).toBeGreaterThan(MEMORY_SAVE_WINDOW_MS - 200);
    expect(waited).toBeLessThan(MEMORY_SAVE_WINDOW_MS + 1000);
    send(late, "MEMORY", { individual: { set: { tarde: 1 } } });
    await new Promise((r) => setTimeout(r, 100));
    expect(saved.veh_1.writes).toEqual([]);
    expect((await server.collectMemory()).veh_1.writes).toEqual([]);
  });
});
