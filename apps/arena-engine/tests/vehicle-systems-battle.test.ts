/**
 * Bloques 26 y 27 · prueba de salida de la tanda 1: un 1v1 con el catálogo de ENSAYO. El depósito se vacía, la masa baja y el
 * movimiento lo nota, la montura gira por órdenes nuevas y todo se repite y se vuelve a simular igual.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { battleSystemsInput, vehicleSpecOf } from "../../../packages/vehicle-systems/battle-input.js";
import type { VehicleCatalog, VehicleConfig } from "../../../packages/vehicle-systems/catalog.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "../../../packages/vehicle-systems/examples/vehicles.js";
import { createInventory, vehicleHolder } from "../../../packages/vehicle-systems/inventory.js";
import { restoreBattleSystems, serializeBattleSystems } from "../../../packages/vehicle-systems/tick.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { emptyArena } from "../src/fixtures.js";
import {
  configFromHeader,
  headerIncompatibility,
  record,
  REPLAY_FORMAT_SYSTEMS,
  verify,
  type Replay,
} from "../src/replay.js";
import { Battle, type BattleConfig, type BotAgent } from "../src/sim/battle.js";
import { initPhysics } from "../src/sim/physics.js";

const DIESEL = "fuel.trial_diesel@1";
const withFuel = (config: VehicleConfig, units: number): VehicleConfig => {
  const c = structuredClone(config);
  c.stock = c.stock.filter((s) => s.resourceRef !== DIESEL).concat({ container: "tank", resourceRef: DIESEL, units });
  return c;
};

interface Setup {
  hold?: VehicleConfig;
  rack?: VehicleConfig;
  catalog?: VehicleCatalog;
  ticks?: number;
  rules?: Record<string, unknown>;
}
function config({
  hold = VEHICLE_HOLD,
  rack = VEHICLE_RACK,
  catalog = EXAMPLE_CATALOG,
  ticks = 300,
  rules = {},
}: Setup) {
  const systems = structuredClone(
    battleSystemsInput(catalog, [
      { botId: "b1", config: hold },
      { botId: "b2", config: rack },
    ]),
  );
  const spec = (i: number) => vehicleSpecOf(systems.vehicles[i].config, systems.catalog);
  return {
    battleId: "trial",
    seed: "trial",
    ruleset: loadRuleset("tdm_mvp@1", { timeLimitTicks: ticks, respawn: { enabled: false, delayTicks: 0 }, ...rules }),
    map: emptyArena(),
    participants: [
      { id: "veh_1", botId: "b1", team: "red", spec: spec(0) },
      { id: "veh_2", botId: "b2", team: "blue", spec: spec(1) },
    ],
    hashEveryNTicks: 1,
    systems,
  } as BattleConfig;
}

/** Bot con mando fijo; guarda lo que ve. */
class Script implements BotAgent {
  seen: any[] = [];
  events: any[] = [];
  constructor(
    readonly botId: string,
    private readonly cmd: (obs: any, n: number) => object,
  ) {}
  onEvent(e: any) {
    this.events.push(e);
  }
  decide(obs: any) {
    this.seen.push(structuredClone(obs));
    return { forTick: obs.tick, ...this.cmd(obs, this.seen.length) };
  }
}
const drive = { move: { throttle: 1, steer: 0 } };
const aim = (orderId: string, angleRad: number, frame: "world" | "hull" = "world") => ({
  orderId,
  action: "aim",
  component: "ring",
  mode: "angle",
  angleRad,
  frame,
});
/** Apunta al rival con órdenes nuevas, avanza y dispara. */
const fighter = (bot: string, heading: number) =>
  new Script(bot, (_obs, n) => ({
    ...drive,
    fire: ["turret_main"],
    ...(n === 1 ? { orders: [aim("o1", heading)] } : {}),
  }));
const fighters = (b: Battle) => {
  b.attachBot("veh_1", fighter("b1", 0));
  b.attachBot("veh_2", fighter("b2", Math.PI));
};

async function play(cfg: BattleConfig, one: BotAgent, two: BotAgent = new Script("b2", () => ({}))) {
  const b = await Battle.create(cfg);
  b.attachBot("veh_1", one);
  b.attachBot("veh_2", two);
  return b;
}
const speedOf = (b: Battle, id = "veh_1") => {
  const { velocity } = b.getPhysics().pose(id)!;
  return Math.hypot(velocity.x, velocity.y);
};
const steps = (b: Battle, n: number) => {
  for (let i = 0; i < n; i++) b.step();
};
const inventoryOf = (b: Battle) => (b as any).systems.battle.inventory;
const unitsIn = (b: Battle, holder: string, container: string): number =>
  inventoryOf(b)
    .holders.find((h: any) => h.id === holder)
    .containers.find((c: any) => c.id === container).units;

const kill = (b: Battle) =>
  (b as any).damageVehicle(b.getVehicle("veh_1")!, 1e6, { x: 0, y: 40 }, (b as any).poses(), "veh_2", "blue");
const withRespawn = (delayTicks: number) =>
  config({ rules: { respawn: { enabled: true, delayTicks, rearmPolicy: "self" } } });

beforeAll(async () => initPhysics());

describe("salida de la tanda 1", () => {
  it("[SALIDA] el 1v1 se repite, se vuelve a simular y no cambia al editar después el catálogo o la variante", async () => {
    const catalog = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
    const hold = structuredClone(VEHICLE_HOLD) as VehicleConfig;
    const cfg = config({ catalog, hold });
    const a = await record(cfg, fighters);
    const b = await record(config({}), fighters);
    expect(a.stateHashes.length).toBeGreaterThan(200);
    expect(b.stateHashes).toEqual(a.stateHashes);
    expect(a.header.formatVersion).toBe(REPLAY_FORMAT_SYSTEMS);

    catalog.components.forEach((c) => (c.massKg = 1));
    hold.stock.forEach((s) => (s.units = 1));
    // Como llega de disco y de `jsonb`: otro orden de campos.
    const stored = reorder(JSON.parse(JSON.stringify(a))) as Replay;
    expect(await verify(stored)).toMatchObject({ matches: true, rejected: null });
  }, 60_000);

  it("[COMBUSTIBLE] con el depósito vacío no se acelera; la masa baja justo lo gastado", async () => {
    const units = 60;
    const b = await play(config({ hold: withFuel(VEHICLE_HOLD, units) }), new Script("b1", () => drive));
    const v = b.getVehicle("veh_1")!;
    const start = v.massKg();
    steps(b, 20);
    const moving = speedOf(b);
    expect(moving).toBeGreaterThan(0.5);
    steps(b, 180);
    expect(unitsIn(b, "veh_1", "tank")).toBe(0);
    expect(v.stateOf("drive")).toBe("offline");
    expect(speedOf(b)).toBeLessThan(0.05);
    expect(start - v.massKg()).toBeCloseTo((units * 800) / 1e6, 9);
    // La física lleva la misma masa que la ficha (Rapier la guarda en float32).
    expect(b.getPhysics().get("veh_1")!.rb.mass()).toBe(Math.fround(v.massKg()));
    b.free();
  });

  it("[MASA] el mismo vehículo con menos carga acelera más", async () => {
    const run = async (units: number) => {
      const b = await play(config({ hold: withFuel(VEHICLE_HOLD, units) }), new Script("b1", () => drive));
      steps(b, 15);
      const speed = speedOf(b);
      b.free();
      return speed;
    };
    expect(await run(5_000)).toBeGreaterThan(await run(100_000));
  });

  it("[MONTURA] gira a su velocidad hasta el ángulo pedido y el disparo sale por ahí", async () => {
    const bot = new Script("b1", (_o, n) =>
      n === 1 ? { orders: [aim("o1", Math.PI / 2)] } : n > 20 ? { fire: ["turret_main"] } : {},
    );
    const b = await play(config({}), bot);
    const v = b.getVehicle("veh_1")!;
    steps(b, 15);
    expect(v.turretHeading).toBeGreaterThan(0.2);
    expect(v.turretHeading).toBeLessThan(0.6);
    steps(b, 60);
    expect(v.turretHeading).toBeCloseTo(Math.PI / 2, 6);
    expect(bot.seen.flatMap((o) => o.systems.orderResults ?? o.systems.results ?? [])).toEqual([
      expect.objectContaining({ orderId: "o1", status: "accepted" }),
    ]);
    steps(b, 30);
    expect(unitsIn(b, "veh_1", "magazine")).toBeLessThan(40);
    const shots = b.snapshots.flatMap((s: any) => s.projectiles);
    expect(shots.length).toBeGreaterThan(0);
    for (const p of shots) expect(Math.abs(p.position.x - 20)).toBeLessThan(1);
    b.free();
  });

  it("[ARCO] el estorbo de la carga exterior sigue al bidón cuando cambia de sitio", async () => {
    const b = await Battle.create(config({}));
    const s = (b as any).systems;
    const arc = () => s.mounts(s.cars.get("veh_2")).get("ring").turretArcRad;
    const outside = arc();
    expect(arc()).toBe(outside);
    const jerry = inventoryOf(b)
      .holders.find((h: any) => h.id === "veh_2")
      .containers.find((c: any) => c.portable);
    expect(jerry.portable.carrier).toBe("rack");
    jerry.portable.carrier = VEHICLE_HOLD.carried[0].carrier;
    const inside = arc();
    expect(inside).toBeGreaterThan(outside);
    jerry.portable.carrier = "rack";
    expect(arc()).toBe(outside);
    b.free();
  });

  it("[MANDO_CLASICO] `turret` apunta la montura del arma; un aim del mismo ciclo gana", async () => {
    const run = async (orders?: object[]) => {
      const bot = new Script("b1", (_o, n) => (n === 1 ? { turret: { targetHeading: 1 }, orders } : {}));
      const b = await play(config({}), bot);
      steps(b, 60);
      const { turretHeading } = b.getVehicle("veh_1")!;
      b.free();
      return turretHeading;
    };
    expect(await run()).toBeCloseTo(1, 6);
    expect(await run([aim("o1", -1)])).toBeCloseTo(-1, 6);
  });

  it("[DESPLIEGUE] sale con la torreta ya girada y sin órdenes la mantiene", async () => {
    const initialPoses = [
      { botId: "b1", x: 20, y: 40, heading: 0, turretHeading: 0.5 },
      { botId: "b2", x: 100, y: 40, heading: Math.PI, turretHeading: Math.PI },
    ];
    const b = await play({ ...config({}), initialPoses }, new Script("b1", () => ({})));
    steps(b, 10);
    expect(b.getVehicle("veh_1")!.turretHeading).toBeCloseTo(0.5, 9);
    b.free();
  });

  it("[DERRAME] un impacto en el depósito pierde la misma parte del contenido que de la salud", async () => {
    const b = await play(config({}), new Script("b1", () => ({})));
    steps(b, 3);
    const before = unitsIn(b, "veh_1", "tank");
    const v = b.getVehicle("veh_1")!;
    const tank = v.modules.get("tank")!;
    tank.hp /= 2;
    (b as any).systems.damaged(v, { moduleSlot: "tank", moduleDamage: tank.hp, killed: false });
    steps(b, 2);
    const left = unitsIn(b, "veh_1", "tank");
    expect(left).toBeLessThanOrEqual(before / 2);
    expect(left).toBeGreaterThan(before / 2 - 100);
    b.free();
  });

  it("[DISPARO] cada disparo que sale gasta un proyectil y su masa; el que no sale, nada", async () => {
    const fired = new Script("b1", () => ({ fire: ["turret_main"] }));
    const b = await play(config({}), fired);
    const v = b.getVehicle("veh_1")!;
    steps(b, 200);
    const spent = 40 - unitsIn(b, "veh_1", "magazine");
    const out = b.snapshots.flatMap((s: any) => s.projectiles.map((p: any) => p.id));
    expect(spent).toBeGreaterThan(1);
    expect(new Set(out).size).toBe(spent);
    const fuel = 150_000 - unitsIn(b, "veh_1", "tank") - unitsIn(b, "veh_1", "jerry_1");
    const shell = EXAMPLE_CATALOG.resources.find((r) => r.id === "shells.trial_ap")!.massMgPerUnit;
    expect((b as any).systems.cars.get("veh_1").v.systems.massMg).toBe(3_370_000_000 - fuel * 800 - spent * shell);
    expect(v.massKg()).toBeLessThan(3370);
    b.free();

    const empty = structuredClone(VEHICLE_HOLD) as VehicleConfig;
    empty.stock.find((s) => s.container === "magazine")!.units = 1;
    const bot = new Script("b1", () => ({ fire: ["turret_main"] }));
    const none = await play(config({ hold: empty }), bot);
    steps(none, 90);
    expect(unitsIn(none, "veh_1", "magazine")).toBe(0);
    const reasons = bot.events.filter((e: any) => e.kind === "rejected_action");
    expect(reasons.map((e: any) => e.reason)).toContain("no_ammo");
    none.free();
  });

  it("[SIN_ENERGIA] un disparo que no cabe en lo almacenado se rechaza, no gasta y deja el arma encendida", async () => {
    const bot = new Script("b1", () => ({ fire: ["turret_main"] }));
    const catalog = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
    // 10 EU de batería más 0,73 por tick del generador, contra los 12 de un disparo: las piezas funcionan y el arma no dispara.
    catalog.components.find((c) => c.id === "power.trial_generator")!.capacityEU = 10;
    const idle = await play(config({ catalog }), new Script("b1", () => ({})));
    const b = await play(config({ catalog }), bot);
    steps(b, 40);
    steps(idle, 40);
    expect(unitsIn(b, "veh_1", "magazine")).toBe(40);
    expect(b.getVehicle("veh_1")!.stateOf("turret_main")).toBe("operational");
    expect(b.getVehicle("veh_1")!.systems!.energy).toEqual(idle.getVehicle("veh_1")!.systems!.energy);
    const reasons = bot.events.filter((e: any) => e.kind === "rejected_action");
    expect(new Set(reasons.map((e: any) => e.reason))).toEqual(new Set(["no_energy"]));
    b.free();
    idle.free();
  });

  it("[AVERIA] un arma crítica que falla al disparar devuelve su energía y no gasta munición", async () => {
    // Se busca una semilla en la que falle el primer intento: el sorteo es del motor y se repite siempre igual.
    for (let i = 0; i < 40; i++) {
      const cfg = { ...config({}), seed: `averia_${i}` };
      const bot = new Script("b1", () => ({ fire: ["turret_main"] }));
      const b = await play(cfg, bot);
      const idle = await play(cfg, new Script("b1", () => ({})));
      for (const x of [b, idle]) x.getVehicle("veh_1")!.modules.get("turret_main")!.hp *= 0.1;
      // Un solo tick: un intento. El aviso le llega al bot en la decisión siguiente, ya medido lo demás.
      steps(b, 1);
      steps(idle, 1);
      const shells = unitsIn(b, "veh_1", "magazine");
      const energy = [b, idle].map((x) => x.getVehicle("veh_1")!.systems!.energy.batteries);
      steps(b, 3);
      const first = bot.events.find((e) => e.kind === "rejected_action");
      b.free();
      idle.free();
      if (first?.reason !== "critical_failure" || shells !== 40) continue;
      expect(energy[0]).toEqual(energy[1]);
      return;
    }
    throw new Error("ninguna semilla da una avería en el primer disparo");
  });

  it("[HASH] una unidad de más en un recipiente cambia el hash de la batalla", async () => {
    const b = await play(config({}), new Script("b1", () => ({})));
    steps(b, 3);
    const before = b.stateHash();
    inventoryOf(b).holders[0].containers[0].units += 1;
    expect(b.stateHash()).not.toBe(before);
    b.free();
  });

  it("[CONSUMO] parado, el motor no gasta combustible; a medio gas gasta la mitad que a fondo", async () => {
    const spent = async (throttle: number) => {
      const b = await play(config({}), new Script("b1", () => ({ move: { throttle, steer: 0 } })));
      steps(b, 120);
      const left = unitsIn(b, "veh_1", "tank");
      b.free();
      return 100_000 - left;
    };
    const [idle, half, full] = [await spent(0), await spent(0.5), await spent(1)];
    // El generador gasta lo mismo en los tres: la diferencia es del motor. 30 unidades/s durante 4 s, a fondo.
    expect(full - idle).toBeGreaterThan(115);
    expect(full - idle).toBeLessThanOrEqual(121);
    expect(Math.abs((full - idle) / 2 - (half - idle))).toBeLessThanOrEqual(1);
  });

  it.each([0, 1, 2, 3, 4, 5])(
    "[VUELTA] con %i ticks de espera, lo primero que ve es lo de salida y puede disparar",
    async (delay) => {
      let back = false;
      const bot = new Script("b1", () => (back ? { fire: ["turret_main"] } : drive));
      const b = await play(withRespawn(delay), bot);
      const v = b.getVehicle("veh_1")!;
      steps(b, 30);
      kill(b);
      while (!v.alive) b.step();
      expect(b.getPhysics().get("veh_1")!.rb.mass()).toBe(3370);
      back = true;
      const from = bot.seen.length;
      while (bot.seen.length === from) b.step();
      const { massKg, components } = bot.seen[from].systems;
      // En los ticks sin decisión que pueda haber antes ya se gasta algo de combustible.
      expect(massKg).toBeGreaterThan(3369.9);
      expect(components).toHaveLength(14);
      expect(components.find((c: any) => c.instanceId === "magazine").store.units).toBe(40);
      expect(components.every((c: any) => c.state === "operational")).toBe(true);
      b.step();
      expect(unitsIn(b, "veh_1", "magazine")).toBe(39);
      b.free();
    },
  );

  it("[RESPUESTAS] morir y volver no pierde la respuesta a una orden ya juzgada", async () => {
    const bot = new Script("b1", (_o, n) => ({ orders: [aim(`o${n}`, 0)] }));
    const b = await play(withRespawn(0), bot);
    steps(b, 31); // la decisión del tick 30 es la última
    const sent = bot.seen.length;
    kill(b);
    steps(b, 3);
    expect(bot.seen.length).toBe(sent + 1);
    expect(bot.seen[sent].systems.results.map((r: any) => r.orderId)).toEqual([`o${sent}`]);
    b.free();
  });

  it("[GASTO_DISPARO] un disparo que sale gasta sus 12 EU", async () => {
    const stored = async (cmd: object) => {
      const b = await play(config({}), new Script("b1", () => cmd));
      steps(b, 1);
      const eu = b.getVehicle("veh_1")!.energyEU;
      b.free();
      return eu;
    };
    const spent = (await stored({})) - (await stored({ fire: ["turret_main"] }));
    // El generador repone algo en el mismo tick: como mucho 22 EU/s.
    expect(spent).toBeGreaterThan(11);
    expect(spent).toBeLessThanOrEqual(12);
  });

  it("[CALOR] un arma recalentada está fuera de servicio aunque no tenga consumo fijo", async () => {
    const catalog = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
    const cannon = catalog.components.find((c) => c.id === "weapon.cannon")!;
    delete cannon.power!.passiveEUs;
    cannon.heat = { milliPerEU: 6000, coolMilliPerTick: 1, shutdownMilli: 60_000, restartMilli: 50_000 };
    const bot = new Script("b1", () => ({ fire: ["turret_main"] }));
    const b = await play(config({ catalog }), bot);
    const v = b.getVehicle("veh_1")!;
    // El primer disparo deja 72 000 milésimas: sale, y el arma se desconecta después.
    steps(b, 2);
    expect(unitsIn(b, "veh_1", "magazine")).toBe(39);
    expect(v.stateOf("turret_main")).toBe("offline");
    steps(b, 60);
    expect(unitsIn(b, "veh_1", "magazine")).toBe(39);
    b.free();
  });

  it("[SECRETO] cada bot recibe sus sistemas y no los del rival", async () => {
    const one = new Script("b1", () => ({}));
    const hold = structuredClone(VEHICLE_HOLD) as VehicleConfig;
    hold.modules.find((m) => m.instanceId === "radio")!.instanceId = "propio_uno";
    const two = new Script("b2", () => ({}));
    const b = await play(config({ hold }), one, two);
    steps(b, 10);
    expect(JSON.stringify(one.seen)).toContain("propio_uno");
    expect(JSON.stringify(two.seen)).not.toContain("propio_uno");
    b.free();
  });

  it("[REAPARECER] vuelve con las existencias de salida y la contabilidad cuadra", async () => {
    const rules = { respawn: { enabled: true, delayTicks: 5, rearmPolicy: "self" } };
    const cfg = config({ rules });
    const b = await play(cfg, new Script("b1", () => drive));
    steps(b, 30);
    kill(b);
    expect(b.getVehicle("veh_1")!.alive).toBe(false);
    steps(b, 20);
    expect(b.getVehicle("veh_1")!.alive).toBe(true);
    expect(unitsIn(b, "veh_1", "jerry_1")).toBe(50_000);
    expect(unitsIn(b, "veh_1", "magazine")).toBe(40);
    const { resources } = cfg.systems!.catalog;
    const rulesOf = { resources, seed: cfg.seed };
    const holders = cfg.systems!.vehicles.map((v, i) =>
      vehicleHolder(cfg.systems!.catalog, v.config, cfg.participants[i].id),
    );
    const text = serializeBattleSystems((b as any).systems.battle);
    const back = restoreBattleSystems(text, rulesOf, createInventory(rulesOf, holders));
    expect(serializeBattleSystems(back)).toBe(text);
    b.free();
  });
});

describe("lo que no se juega ni se vuelve a simular", () => {
  it("[CABECERA] catálogo o variante cambiados, quitados o sin su huella", async () => {
    const r = await record(config({ ticks: 30 }), fighters);
    const edit = (change: (h: any) => void): string | null => {
      const h = structuredClone(r.header);
      change(h);
      return headerIncompatibility(h);
    };
    expect(edit(() => {})).toBeNull();
    expect(edit((h) => delete h.systems)).toMatch(/^systems_mismatch/);
    expect(edit((h) => (h.formatVersion = 2))).toMatch(/^systems_mismatch/);
    expect(edit((h) => (h.systems.vehicles[0].config.stock[0].units -= 1))).toMatch(/^systems_digest_mismatch/);
    expect(edit((h) => delete h.catalog.systemsDigest)).toMatch(/^systems_digest_mismatch/);
    expect(edit((h) => h.systems.vehicles.pop())).toMatch(/^systems_invalid/);
    expect(configFromHeader(r.header).systems).toEqual(r.header.systems);
  });

  it("[CREAR] otra ficha, rearme general o un arma alimentada a medias", async () => {
    const spec = config({});
    spec.participants[0] = { ...spec.participants[0], spec: { ...spec.participants[0].spec, massKg: 1 } };
    await expect(Battle.create(spec)).rejects.toThrow(/ficha de b1/);
    const rearm = { respawn: { enabled: true, delayTicks: 5, rearmPolicy: "all_alive_participants" } };
    await expect(Battle.create(config({ rules: rearm }))).rejects.toThrow(/rearmar a todos/);
    const catalog = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
    Object.assign(catalog.components.find((c) => c.id === "weapon.cannon")!.power!, { passiveEUs: 4, minEUs: 1 });
    await expect(Battle.create(config({ catalog }))).rejects.toThrow(/alimentación parcial/);
  });
});

/** El mismo dato con los campos en otro orden, como lo devuelve una columna `jsonb`. */
function reorder(v: any): any {
  if (Array.isArray(v)) return v.map(reorder);
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .reverse()
      .map((k) => [k, reorder(v[k])]),
  );
}
