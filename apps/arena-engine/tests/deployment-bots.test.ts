/** Despliegue visto desde los bots: qué les llega por el protocolo real y hacia dónde salen al avanzar. */
import { afterEach, beforeAll, expect, it } from "vitest";
import { WebSocket } from "ws";
import { resolveDeployment } from "../../../packages/competition/deployment.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { emptyArena, scoutLoadout } from "../src/fixtures.js";
import { ProtocolServer } from "../src/protocol-server.js";
import { Battle, type BattleConfig } from "../src/sim/battle.js";
import { initPhysics } from "../src/sim/physics.js";
import { ForwardBot } from "../src/stubs.js";

beforeAll(async () => {
  await initPhysics();
});
const closing: (() => void)[] = [];
afterEach(() => {
  for (const f of closing.splice(0)) f();
});

const spec = scoutLoadout();
/** El rival queda en diagonal (80 m a un lado, 40 al otro): con él en horizontal, un eje cambiado no se notaría. */
const diagonal = () => ({
  ...emptyArena(),
  spawns: [
    { team: "red", position: { x: 20, y: 20 }, heading: 0 },
    { team: "blue", position: { x: 100, y: 60 }, heading: Math.PI },
  ],
});
const config = (initialPoses?: BattleConfig["initialPoses"]): BattleConfig => ({
  battleId: "salida",
  seed: "salida",
  ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 300 }),
  map: diagonal(),
  participants: [
    { id: "veh_1", botId: "bot_uno", team: "A", spec },
    { id: "veh_2", botId: "bot_dos", team: "B", spec },
  ],
  initialPoses,
});
/** Los dos bandos piden lo mismo: 4 m hacia el rival, 3 a su derecha y el chasis girado 0,5. */
function poses() {
  const side = (group: string, botId: string) => ({
    group,
    slots: [{ slot: 1, forward: 4, right: 3, heading: 0.5, turretHeading: 0 }],
    vehicles: [{ botId, slot: 1, radiusM: spec.radiusM, turretArcRad: 2 * Math.PI, v1: { x: 0, y: 0, heading: 0 } }],
  });
  return resolveDeployment(diagonal(), [side("red", "bot_uno"), side("blue", "bot_dos")])!.poses;
}

async function welcome(c: BattleConfig) {
  const battle = await Battle.create(c);
  const token = "t".repeat(16);
  const server = new ProtocolServer({
    battle,
    catalogVersion: "mvp@1",
    expected: [{ botId: "bot_uno", vehicleId: "veh_1", battleToken: token }],
    tickIntervalMs: 3,
    decisionDeadlineMs: 50,
  });
  server.start();
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  closing.push(() => {
    ws.close();
    server.stop();
    battle.free();
  });
  const first = new Promise<any>((ok, bad) => {
    ws.once("message", (raw) => ok(JSON.parse(String(raw))));
    ws.once("error", bad);
  });
  await new Promise((ok) => ws.once("open", ok));
  const payload = { botId: "bot_uno", botVersion: "1.0.0", sdk: { name: "custom", version: "0" }, battleToken: token };
  ws.send(JSON.stringify({ proto: "arena/1", type: "HELLO", seq: 0, payload }));
  return first;
}

it("WELCOME es el mismo con y sin despliegue: `map.spawns` son las salidas del mapa, no las poses", async () => {
  const plain = await welcome(config());
  const deployed = await welcome(config(poses()));
  expect(plain.type).toBe("WELCOME");
  expect(deployed.payload).toEqual(plain.payload);
  expect(deployed.payload.map.spawns.map((s: { position: object }) => s.position)).toEqual([
    { x: 20, y: 20 },
    { x: 100, y: 60 },
  ]);
});

it("ejes y rumbos: `forward` va hacia el rival, `right` a forward + 90°, y al avanzar se sigue el rumbo pedido", () => {
  const at = Object.fromEntries(poses().map((p) => [p.botId, p]));
  // Calculado a mano: cos = 2/√5 y sen = 1/√5; x = 20 + 4·cos − 3·sen, y = 20 + 4·sen + 3·cos.
  expect(at.bot_uno.x).toBeCloseTo(22.23607, 4);
  expect(at.bot_uno.y).toBeCloseTo(24.47214, 4);
  expect(at.bot_uno.heading).toBeCloseTo(0.46365 + 0.5, 4);
  // El otro bando, la imagen girada media vuelta.
  expect(at.bot_dos.x).toBeCloseTo(97.76393, 4);
  expect(at.bot_dos.y).toBeCloseTo(55.52786, 4);

  const b = new Battle(config(poses()));
  for (const p of b.config.participants) b.attachBot(p.id, new ForwardBot(p.botId));
  for (let i = 0; i < 60; i++) b.step();
  for (const v of b.getVehicles()) {
    const from = at[v.botId];
    const to = b.getPhysics().pose(v.id)!.position;
    const [dx, dy] = [to.x - from.x, to.y - from.y];
    expect(Math.hypot(dx, dy)).toBeGreaterThan(1);
    expect(Math.cos(Math.atan2(dy, dx) - from.heading)).toBeGreaterThan(0.999);
    // Hacia el rival, y girado 0,5 hacia su derecha.
    expect(v.botId === "bot_uno" ? dx : -dx).toBeGreaterThan(0);
    expect(v.botId === "bot_uno" ? dy : -dy).toBeGreaterThan(0);
  }
  b.free();
});
