/**
 * v2x:I · Sistemas del vehículo en el protocolo, con WebSocket reales: quién los recibe, qué órdenes llegan al motor y
 * que una batalla clásica o un bot antiguo no cambian en nada.
 *
 * El motor de estas pruebas es el de siempre: el bloque `systems` lo pone aquí un agente intermedio, igual que hará el tick.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { MAX_ORDERS_PER_CYCLE } from "../../../packages/vehicle-systems/control.js";
import { emptyArena, scoutLoadout } from "./fixtures.js";
import { ProtocolServer } from "./protocol-server.js";
import { Battle, type BotAgent } from "./sim/battle.js";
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

/** Una pieza a la que su autor llamó como el id interno del rival. */
const BLOCK = { components: [{ instanceId: "veh_2" }], results: [{ orderId: "veh_2" }] };
const order = (orderId: string) => ({
  orderId,
  action: "aim",
  component: "ring",
  mode: "rate",
  rateRads: 0.5,
});

/** Batalla de dos bots. `commands` es lo que el servidor entrega al motor por cada vehículo. */
async function battle(withSystems: boolean) {
  const engine = await Battle.create({
    battleId: "proto_systems",
    seed: "proto-systems",
    ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 45 }),
    map: emptyArena(),
    participants: [
      { id: "veh_1", botId: "bot_ws1", team: "red", spec: scoutLoadout() },
      { id: "veh_2", botId: "bot_ws2", team: "blue", spec: scoutLoadout() },
    ],
    recordReplay: true,
  });
  const commands: Record<string, any[]> = { veh_1: [], veh_2: [] };
  if (withSystems) {
    (engine.config as { systems?: unknown }).systems = { schema: 1 };
    const attach = engine.attachBot.bind(engine);
    engine.attachBot = (id: string, agent: BotAgent) =>
      attach(id, {
        botId: agent.botId,
        onEvent: (e) => agent.onEvent?.(e),
        decide: (o) => {
          const command = agent.decide({ ...o, systems: BLOCK });
          if (command) commands[id].push(command);
          return command;
        },
      });
  }
  server = new ProtocolServer({
    battle: engine,
    catalogVersion: "mvp@1",
    expected: [
      { botId: "bot_ws1", vehicleId: "veh_1", battleToken: "t".repeat(16) },
      { botId: "bot_ws2", vehicleId: "veh_2", battleToken: "u".repeat(16) },
    ],
    tickIntervalMs: 5,
  });
  return commands;
}

/** Un bot sin SDK que manda siempre `command`. */
function connect(n: 1 | 2, hello: object, command: object = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  bots.push(ws);
  const got: Record<string, any[]> = { WELCOME: [], OBSERVATION: [], EVENT: [], SHUTDOWN: [] };
  const send = (type: string, payload: unknown, tick?: number) =>
    ws.send(JSON.stringify({ proto: "arena/1", type, seq: 1, tick, payload }));
  ws.on("open", () =>
    send("HELLO", {
      botId: `bot_ws${n}`,
      botVersion: "1",
      sdk: { name: "custom", version: "1" },
      battleToken: (n === 1 ? "t" : "u").repeat(16),
      ...hello,
    }),
  );
  ws.on("message", (raw) => {
    const { type, payload } = JSON.parse(String(raw));
    got[type].push(payload);
    if (type === "OBSERVATION")
      send("COMMAND", { forTick: payload.tick + 3, move: { throttle: 0.5 }, ...command }, payload.tick + 3);
  });
  return got;
}
async function play() {
  await server.whenAllConnected();
  server.start();
  await server.waitForResult();
  return server.protocolDiagnostics();
}

describe("sistemas del vehículo en el protocolo", () => {
  it("el que los declara los recibe; el antiguo no nota nada, aunque el motor los calcule", async () => {
    await battle(true);
    const modern = connect(1, { vehicleSystems: 1 });
    const old = connect(2, {});
    await play();
    expect(modern.WELCOME[0].vehicleSystems).toEqual({
      active: true,
      version: 1,
      actions: ["aim", "repair", "transfer", "stow", "cancel"],
      maxOrders: MAX_ORDERS_PER_CYCLE,
    });
    expect(modern.OBSERVATION.every((o) => "systems" in o)).toBe(true);
    expect(old.WELCOME[0]).not.toHaveProperty("vehicleSystems");
    expect(old.OBSERVATION.length).toBeGreaterThan(3);
    expect(old.OBSERVATION.some((o) => "systems" in o)).toBe(false);
  });

  it("un nombre igual a un id interno vuelve tal cual: no dice qué vehículo es", async () => {
    await battle(true);
    const modern = connect(1, { vehicleSystems: 1 });
    connect(2, {});
    await play();
    expect(modern.OBSERVATION[0].systems).toEqual(BLOCK);
  });

  it("una orden mal escrita no anula el comando, y al motor le llega todo acotado", async () => {
    const commands = await battle(true);
    const many = Array.from({ length: 500 }, (_, i) => order(`o${i}`));
    connect(1, { vehicleSystems: 1 }, { orders: [order("o1"), { orderId: "malo", x: "y".repeat(5000) }, 7] });
    connect(2, { vehicleSystems: 1 }, { orders: many });
    const diagnostics = await play();
    expect(commands.veh_1.length).toBeGreaterThan(3);
    expect(commands.veh_1[0]).toMatchObject({
      move: { throttle: 0.5 },
      orders: [order("o1"), { orderId: "malo" }, null],
    });
    expect(commands.veh_2[0].orders).toHaveLength(MAX_ORDERS_PER_CYCLE + 1);
    expect(diagnostics.veh_1.invalidCommands).toBe(0);
  });

  it("`orders` que no es una lista tampoco rompe nada", async () => {
    const commands = await battle(true);
    connect(1, { vehicleSystems: 1 }, { orders: "ring" });
    connect(2, { vehicleSystems: 1 }, { orders: null });
    await play();
    expect(commands.veh_1[0].orders).toEqual([null]);
    expect(commands.veh_2[0].orders).toEqual([null]);
  });

  it("en una batalla clásica lo dice el WELCOME, y las órdenes se descartan sin perder el resto", async () => {
    await battle(false);
    const modern = connect(1, { vehicleSystems: 1 }, { orders: [order("o1")] });
    connect(2, {});
    const diagnostics = await play();
    expect(modern.WELCOME[0].vehicleSystems).toEqual({ active: false });
    expect(modern.OBSERVATION.some((o) => "systems" in o)).toBe(false);
    expect(diagnostics.veh_1).toMatchObject({ invalidCommands: 0 });
    const replay = JSON.stringify(server.getReplay());
    expect(replay).toContain('"throttle":0.5');
    expect(replay).not.toMatch(/orders|vehicleSystems/);
  });

  it("quien no los declara y manda `orders` recibe el mismo rechazo de siempre", async () => {
    await battle(true);
    const old = connect(1, {}, { orders: [order("o1")] });
    connect(2, {});
    const diagnostics = await play();
    expect(diagnostics.veh_1.firstInvalidReason).toBe("/ additionalProperties");
    expect(diagnostics.veh_1.commandsReceived).toBe(0);
    expect(old.EVENT.some((e) => e.reason === "invalid_command: / additionalProperties")).toBe(true);
  });
});
