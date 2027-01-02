/**
 * Equipo G · Lo que recibe un bot no cambia (punto 26 reservado; docs/testing/v1x-aceptacion.md).
 *
 * Un 2 contra 2 con el ProtocolServer REAL y los sensores puestos, sin red ni reloj: cada bot es un socket falso que
 * contesta al momento. Se juntan TODOS los campos de TODOS los mensajes y la lista tiene que ser EXACTAMENTE la de la V1.
 *
 * Si sale en rojo por un campo nuevo, no se añade sin más a la lista: un campo que diga algo del rival, de su alineación
 * o de su formación es una fuga. Una función opcional (la memoria) no puede añadir nada cuando está apagada, que es el caso.
 */
import { EventEmitter } from "node:events";
import { beforeAll, describe, expect, it } from "vitest";
import type { WebSocketServer } from "ws";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { emptyArena, gunnerLoadout, MODULES } from "../src/fixtures.js";
import { ProtocolServer } from "../src/protocol-server.js";
import { Battle } from "../src/sim/battle.js";
import { initPhysics } from "../src/sim/physics.js";
import type { VehicleSpec } from "../src/sim/vehicle.js";

/** Con todos los sensores, radio y minas: así aparece cualquier campo que el motor pueda mandar. */
function everything(): VehicleSpec {
  const spec = structuredClone(gunnerLoadout());
  spec.modules.push(
    { ...MODULES.lidar360, slot: "sensor_b" },
    { ...MODULES.acoustic, slot: "sensor_c" },
    { ...MODULES.acoustic, slot: "sensor_d", moduleId: "sensor.proximity@1", sensorType: "proximity", rangeM: 30 },
    { ...MODULES.mine },
  );
  return spec;
}

const BOTS = [
  { id: "veh_1", botId: "bot_rojo1", team: "red", x: 40, y: 30 },
  { id: "veh_2", botId: "bot_rojo2", team: "red", x: 40, y: 50 },
  { id: "veh_3", botId: "bot_azul1", team: "blue", x: 65, y: 30 },
  { id: "veh_4", botId: "bot_azul2", team: "blue", x: 65, y: 50 },
];

interface Message {
  type: string;
  tick?: number;
  payload: any;
}
class FakeSocket extends EventEmitter {
  readyState = 1;
  readonly got: Message[] = [];
  constructor(private readonly reply: (m: Message, command: (payload: unknown, tick: number) => void) => void) {
    super();
  }
  private seq = 0;
  say(type: string, payload: unknown, tick?: number): void {
    this.emit("message", JSON.stringify({ proto: "arena/1", type, seq: this.seq++, payload, tick }));
  }
  send(raw: string): void {
    const m = JSON.parse(raw) as Message;
    this.got.push(m);
    this.reply(m, (payload, tick) => this.say("COMMAND", payload, tick));
  }
  close(): void {
    this.readyState = 3;
  }
}

/** Rutas de los campos: `[]` = elemento de lista; las claves de `score` son bandos. */
function fields(v: unknown, path: string, out: Set<string>): void {
  if (Array.isArray(v)) return v.forEach((x) => fields(x, `${path}[]`, out));
  if (v === null || typeof v !== "object") return void out.add(path);
  for (const [k, x] of Object.entries(v)) fields(x, `${path}.${path.endsWith("score") ? "*" : k}`, out);
}

async function play(): Promise<Map<string, Message[]>> {
  const battle = await Battle.create({
    battleId: "v1-mensajes",
    seed: "v1-mensajes",
    ruleset: loadRuleset("tdm_mvp@1", { timeLimitTicks: 1500, scoreToWin: 50 }),
    map: emptyArena(),
    participants: BOTS.map((b) => ({ id: b.id, botId: b.botId, team: b.team, spec: everything() })),
  });
  // Nacen donde diría un despliegue: el mapa que se anuncia tiene que seguir siendo el publicado.
  for (const b of BOTS) battle.getPhysics().get(b.id)!.rb.setTranslation({ x: b.x, y: b.y }, true);

  const wss = new EventEmitter() as unknown as WebSocketServer;
  const server = new ProtocolServer({
    battle,
    catalogVersion: "mvp@1",
    wss,
    expected: BOTS.map((b) => ({ botId: b.botId, vehicleId: b.id, battleToken: `${b.botId}-${"t".repeat(16)}` })),
  });
  const sockets = BOTS.map((b, i) => {
    const foe = BOTS[(i + 2) % 4]!;
    return new FakeSocket((m, command) => {
      if (m.type !== "OBSERVATION") return;
      const tick = m.payload.tick as number;
      if (i === 3 && tick % 300 === 0) return; // de vez en cuando no llega a tiempo
      const order = {
        forTick: tick + 3,
        move: { throttle: 0.3, steer: tick % 200 < 100 ? 0.4 : -0.4 },
        turret: { targetPoint: battle.getPhysics().pose(foe.id)!.position },
        fire: ["turret_main"],
        ...(tick % 90 === 0 ? { deployMine: { slot: "mine_bay" } } : {}),
        // Más mensajes de los permitidos: también sale `radio_dropped`.
        radio: [{ slot: "radio_a", data: "aG9sYQ==" }],
        ...(tick === 0 ? { utility: [{ slot: "aux" }] } : {}),
      };
      command(order, tick);
    });
  });
  try {
    sockets.forEach((s, i) => {
      wss.emit("connection", s as never, undefined as never);
      s.say("HELLO", {
        botId: BOTS[i]!.botId,
        botVersion: "1",
        battleToken: `${BOTS[i]!.botId}-${"t".repeat(16)}`,
        sdk: { name: "custom", version: "1.0.0" },
      });
    });
    while (!battle.isFinished()) battle.step();
    server.start(); // ya ha terminado: sólo se despide
    return new Map(BOTS.map((b, i) => [b.botId, sockets[i]!.got]));
  } finally {
    server.stop();
    battle.free();
  }
}

/** Calculada con el motor de la V1. `*` = bando. */
const V1_FIELDS = [
  "EVENT(decision_timeout).kind",
  "EVENT(decision_timeout).tick",
  "EVENT(hit_dealt).damage",
  "EVENT(hit_dealt).kind",
  "EVENT(hit_dealt).targetId",
  "EVENT(hit_dealt).tick",
  "EVENT(hit_taken).damage",
  "EVENT(hit_taken).kind",
  "EVENT(hit_taken).sector",
  "EVENT(hit_taken).sourceId",
  "EVENT(hit_taken).tick",
  "EVENT(mine_deployed).kind",
  "EVENT(mine_deployed).position.x",
  "EVENT(mine_deployed).position.y",
  "EVENT(mine_deployed).tick",
  "EVENT(mine_triggered).kind",
  "EVENT(mine_triggered).position.x",
  "EVENT(mine_triggered).position.y",
  "EVENT(mine_triggered).tick",
  "EVENT(module_state_changed).kind",
  "EVENT(module_state_changed).slot",
  "EVENT(module_state_changed).state",
  "EVENT(module_state_changed).tick",
  "EVENT(radio_dropped).kind",
  "EVENT(radio_dropped).reason",
  "EVENT(radio_dropped).slot",
  "EVENT(radio_dropped).tick",
  "EVENT(rejected_action).kind",
  "EVENT(rejected_action).reason",
  "EVENT(rejected_action).slot",
  "EVENT(rejected_action).tick",
  "EVENT(respawned).kind",
  "EVENT(respawned).position.x",
  "EVENT(respawned).position.y",
  "EVENT(respawned).tick",
  "EVENT(score_changed).kind",
  "EVENT(score_changed).score.*",
  "EVENT(score_changed).team",
  "EVENT(score_changed).tick",
  "EVENT(vehicle_destroyed).kind",
  "EVENT(vehicle_destroyed).targetId",
  "EVENT(vehicle_destroyed).tick",
  "OBSERVATION.radio[].data",
  "OBSERVATION.radio[].from",
  "OBSERVATION.radio[].sentTick",
  "OBSERVATION.score.*",
  "OBSERVATION.self.angularVelocity",
  "OBSERVATION.self.armor.front",
  "OBSERVATION.self.carryingFlag",
  "OBSERVATION.self.energy.capacityEU",
  "OBSERVATION.self.energy.netFlowEUs",
  "OBSERVATION.self.energy.storedEU",
  "OBSERVATION.self.heading",
  "OBSERVATION.self.hullHp",
  "OBSERVATION.self.hullHpMax",
  "OBSERVATION.self.modules[].ammo",
  "OBSERVATION.self.modules[].cooldownTicks",
  "OBSERVATION.self.modules[].healthFraction",
  "OBSERVATION.self.modules[].slot",
  "OBSERVATION.self.modules[].state",
  "OBSERVATION.self.position.x",
  "OBSERVATION.self.position.y",
  "OBSERVATION.self.respawningInTicks",
  "OBSERVATION.self.turretHeading",
  "OBSERVATION.self.velocity.x",
  "OBSERVATION.self.velocity.y",
  "OBSERVATION.sensors.acoustic[].slot",
  "OBSERVATION.sensors.acoustic[].sources[].bearing",
  "OBSERVATION.sensors.acoustic[].sources[].intensity",
  "OBSERVATION.sensors.acoustic[].sources[].kind",
  "OBSERVATION.sensors.lidar[].fovRad",
  "OBSERVATION.sensors.lidar[].originHeading",
  "OBSERVATION.sensors.lidar[].rays[].angle",
  "OBSERVATION.sensors.lidar[].rays[].distanceM",
  "OBSERVATION.sensors.lidar[].rays[].hit",
  "OBSERVATION.sensors.lidar[].slot",
  "OBSERVATION.sensors.proximity[].bearings[]",
  "OBSERVATION.sensors.proximity[].slot",
  "OBSERVATION.sensors.proximity[].triggered",
  "OBSERVATION.sensors.radar[].contacts[].confidence",
  "OBSERVATION.sensors.radar[].contacts[].entityId",
  "OBSERVATION.sensors.radar[].contacts[].errorM",
  "OBSERVATION.sensors.radar[].contacts[].kind",
  "OBSERVATION.sensors.radar[].contacts[].position.x",
  "OBSERVATION.sensors.radar[].contacts[].position.y",
  "OBSERVATION.sensors.radar[].contacts[].team",
  "OBSERVATION.sensors.radar[].contacts[].velocity.x",
  "OBSERVATION.sensors.radar[].contacts[].velocity.y",
  "OBSERVATION.sensors.radar[].slot",
  "OBSERVATION.tick",
  "SHUTDOWN.gracePeriodMs",
  "SHUTDOWN.reason",
  "SHUTDOWN.result.outcome",
  "SHUTDOWN.result.score.*",
  "SHUTDOWN.result.ticks",
  "WELCOME.battleId",
  "WELCOME.encoding",
  "WELCOME.map.checksum",
  "WELCOME.map.heightM",
  "WELCOME.map.mapId",
  "WELCOME.map.mapVersion",
  "WELCOME.map.spawns[].position.x",
  "WELCOME.map.spawns[].position.y",
  "WELCOME.map.spawns[].team",
  "WELCOME.map.widthM",
  "WELCOME.rules.budgetCredits",
  "WELCOME.rules.friendlyFire",
  "WELCOME.rules.mode",
  "WELCOME.rules.radio.deliveryDelayDecisions",
  "WELCOME.rules.radio.maxMessageBytes",
  "WELCOME.rules.radio.maxMessagesPerSecond",
  "WELCOME.rules.respawn.delayTicks",
  "WELCOME.rules.respawn.enabled",
  "WELCOME.rules.respawn.rearmPolicy",
  "WELCOME.rules.rulesetId",
  "WELCOME.rules.scoreToWin",
  "WELCOME.rules.sharedTeamVision",
  "WELCOME.rules.timeLimitTicks",
  "WELCOME.selfId",
  "WELCOME.team",
  "WELCOME.teammates[]",
  "WELCOME.timing.decisionDeadlineMs",
  "WELCOME.timing.decisionEveryNTicks",
  "WELCOME.timing.maxConsecutiveTimeouts",
  "WELCOME.timing.tickHz",
  "WELCOME.vehicle.chassis.hullHp",
  "WELCOME.vehicle.chassis.moduleId",
  "WELCOME.vehicle.chassis.radiusM",
  "WELCOME.vehicle.energy.capacityEU",
  "WELCOME.vehicle.energy.generationEUs",
  "WELCOME.vehicle.massKg",
  "WELCOME.vehicle.modules[].category",
  "WELCOME.vehicle.modules[].moduleId",
  "WELCOME.vehicle.modules[].slot",
  "WELCOME.vehicle.modules[].specs.accelerationMs2",
  "WELCOME.vehicle.modules[].specs.acceptsAmmo[]",
  "WELCOME.vehicle.modules[].specs.armDelayTicks",
  "WELCOME.vehicle.modules[].specs.capacityEU",
  "WELCOME.vehicle.modules[].specs.charges",
  "WELCOME.vehicle.modules[].specs.cooldownTicks",
  "WELCOME.vehicle.modules[].specs.costCredits",
  "WELCOME.vehicle.modules[].specs.damage",
  "WELCOME.vehicle.modules[].specs.damageMultiplier",
  "WELCOME.vehicle.modules[].specs.errorM",
  "WELCOME.vehicle.modules[].specs.explosionRadiusM",
  "WELCOME.vehicle.modules[].specs.fovRad",
  "WELCOME.vehicle.modules[].specs.generationEUs",
  "WELCOME.vehicle.modules[].specs.hp",
  "WELCOME.vehicle.modules[].specs.lifetimeTicks",
  "WELCOME.vehicle.modules[].specs.massKg",
  "WELCOME.vehicle.modules[].specs.maxMessageBytes",
  "WELCOME.vehicle.modules[].specs.maxMessagesPerSecond",
  "WELCOME.vehicle.modules[].specs.maxSpeedMs",
  "WELCOME.vehicle.modules[].specs.passiveEUs",
  "WELCOME.vehicle.modules[].specs.perActionEU",
  "WELCOME.vehicle.modules[].specs.projectileSpeedMs",
  "WELCOME.vehicle.modules[].specs.rangeM",
  "WELCOME.vehicle.modules[].specs.ratedLoadKg",
  "WELCOME.vehicle.modules[].specs.rays",
  "WELCOME.vehicle.modules[].specs.reduction",
  "WELCOME.vehicle.modules[].specs.rounds",
  "WELCOME.vehicle.modules[].specs.sector",
  "WELCOME.vehicle.modules[].specs.sensorType",
  "WELCOME.vehicle.modules[].specs.spreadRad",
  "WELCOME.vehicle.modules[].specs.triggerRadiusM",
  "WELCOME.vehicle.modules[].specs.turnRateRads",
  "WELCOME.versions.catalog",
  "WELCOME.versions.engine",
  "WELCOME.versions.physics",
  "WELCOME.versions.protocol",
  "WELCOME.versions.rules",
];

describe("V1 · mensajes al bot", () => {
  let got: Map<string, Message[]>;
  beforeAll(async () => {
    await initPhysics();
    got = await play();
  });

  it("[V1_MENSAJES] el conjunto de campos es exactamente el de la V1", () => {
    const seen = new Set<string>();
    for (const messages of got.values())
      for (const m of messages) fields(m.payload, m.type === "EVENT" ? `EVENT(${m.payload.kind})` : m.type, seen);
    expect([...seen].sort()).toEqual(V1_FIELDS);
  });

  it("[V1_MENSAJES] nada identifica a los rivales ni dónde salen", () => {
    for (const [i, me] of BOTS.entries()) {
      const mine = got.get(me.botId)!;
      const raw = JSON.stringify(mine);
      for (const foe of BOTS.filter((b) => b.team !== me.team))
        expect(raw, `${me.botId} → ${foe.botId}`).not.toContain(foe.botId);
      const welcome = mine.find((m) => m.type === "WELCOME")!.payload;
      const partner = `v_${((i ^ 1) % 2) + 1}`; // nombre que le da el motor: nunca el identificador real
      // Los puntos de salida son los del mapa publicado, no dónde ha nacido cada vehículo.
      expect(welcome.map.spawns).toEqual(emptyArena().spawns.map((s) => ({ team: s.team, position: s.position })));
      expect(welcome.teammates).toEqual([partner]);
      // La radio sólo llega del propio equipo.
      const from = new Set(mine.flatMap((m) => (m.payload.radio ?? []).map((r: { from: string }) => r.from)));
      expect([...from]).toEqual([partner]);
    }
  });
});
