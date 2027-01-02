/**
 * Bloques 26 y 27 · prueba de salida de la tanda 2, sobre el motor completo: bodega contra soporte exterior, operaciones que
 * fallan sin crear ni perder nada, reparación interrumpida, daño por zona y lo que se capta.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { battleSystemsInput, vehicleSpecOf } from "../../../packages/vehicle-systems/battle-input.js";
import type { VehicleCatalog, VehicleConfig } from "../../../packages/vehicle-systems/catalog.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "../../../packages/vehicle-systems/examples/vehicles.js";
import { auditHandling } from "../../../packages/vehicle-systems/handling.js";
import { auditInventory } from "../../../packages/vehicle-systems/inventory.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { emptyArena } from "../src/fixtures.js";
import { record, verify } from "../src/replay.js";
import { Battle, type BattleConfig, type BotAgent } from "../src/sim/battle.js";
import { initPhysics } from "../src/sim/physics.js";

const RULES = { resources: EXAMPLE_CATALOG.resources, seed: "handling" };

/** `veh_2` mira al este y tiene a `veh_1` justo detrás, a 30 m. */
function config(
  own: VehicleConfig = VEHICLE_HOLD,
  ticks = 600,
  catalog: VehicleCatalog = EXAMPLE_CATALOG,
  heading = 0,
): BattleConfig {
  const systems = battleSystemsInput(catalog, [
    { botId: "b1", config: VEHICLE_HOLD },
    { botId: "b2", config: own },
  ]);
  const map = emptyArena();
  map.spawns = [
    { team: "red", position: { x: 30, y: 40 }, heading: 0 },
    { team: "blue", position: { x: 60, y: 40 }, heading },
  ];
  return {
    battleId: "handling",
    seed: "handling",
    ruleset: loadRuleset("tdm_mvp@1", { timeLimitTicks: ticks, respawn: { enabled: false, delayTicks: 0 } }),
    map,
    participants: systems.vehicles.map(({ botId, config: c }, i) => ({
      id: `veh_${i + 1}`,
      botId,
      team: i ? "blue" : "red",
      spec: vehicleSpecOf(c, catalog),
    })),
    hashEveryNTicks: 1,
    systems,
  } as BattleConfig;
}

/** Manda `plan[n]` en su decisión número `n` (desde 1) y guarda lo que ve. */
class Planned implements BotAgent {
  seen: any[] = [];
  constructor(
    readonly botId: string,
    private readonly plan: Record<number, object> = {},
  ) {}
  decide(obs: any) {
    this.seen.push(structuredClone(obs));
    return { forTick: obs.tick, ...this.plan[this.seen.length] };
  }
  get results(): any[] {
    return this.seen.flatMap((o) => o.systems.results);
  }
}
const order = (action: string, rest: object) => ({ orders: [{ orderId: "o1", action, ...rest }] });
const repair = order("repair", { component: "repair_kit", target: "cannon" });

async function play(own: VehicleConfig, plan: Record<number, object> = {}, catalog?: VehicleCatalog) {
  const b = await Battle.create(config(own, undefined, catalog));
  const me = new Planned("b2", plan);
  const rival = new Planned("b1");
  b.attachBot("veh_1", rival);
  b.attachBot("veh_2", me);
  return { b, me, rival };
}
const steps = (b: Battle, n: number) => {
  for (let i = 0; i < n; i++) b.step();
};
const inner = (b: Battle) => (b as any).systems;
const car = (b: Battle, id = "veh_2") => b.getVehicle(id)!;
const handling = (b: Battle) => car(b).systems!.handling;
const holder = (b: Battle) => inner(b).battle.inventory.holders.find((h: any) => h.id === "veh_2");
const box = (b: Battle, id: string) => holder(b).containers.find((c: any) => c.id === id);
const units = (b: Battle, id: string): number => box(b, id).units;
const wound = (b: Battle, slot: string, hp: number) => (car(b).modules.get(slot)!.hp -= hp);
const hit = (b: Battle, amount: number, from: { x: number; y: number }) =>
  (b as any).damageVehicle(car(b), amount, from, (b as any).poses(), "veh_1", "red");
const audit = (b: Battle) => {
  const { inventory } = inner(b).battle;
  return [
    ...auditInventory(RULES, inventory),
    ...auditHandling(EXAMPLE_CATALOG, inner(b).cars.get("veh_2").config, "veh_2", handling(b), inventory),
  ];
};

beforeAll(async () => initPhysics());

describe("bodega contra soporte exterior", () => {
  it("[SALIDA] pesan igual y sólo el del soporte pierde el sensor de ese lado", async () => {
    const [inside, outside] = [await play(VEHICLE_HOLD), await play(VEHICLE_RACK)];
    for (const { b } of [inside, outside]) steps(b, 30);
    expect(car(outside.b).systems!.massMg).toBe(car(inside.b).systems!.massMg);
    const caught = ({ me }: typeof inside, sensor: string) =>
      me.seen.flatMap((o) => o.systems.signals).filter((s: any) => s.sensor === sensor).length;
    // El rival está detrás. El radar delantero, sin carga que lo tape, lo ve en los dos.
    expect(caught(inside, "radar_rear")).toBeGreaterThan(0);
    expect(caught(outside, "radar_rear")).toBe(0);
    expect(caught(outside, "radar_front")).toBe(caught(inside, "radar_front"));
    // Lo mismo en los sensores de siempre.
    const classic = ({ me }: typeof inside) =>
      me.seen.flatMap((o) => o.sensors.radar ?? []).filter((r: any) => r.slot === "sensor_b" && r.contacts.length > 0);
    expect(classic(inside).length).toBeGreaterThan(0);
    expect(classic(outside)).toEqual([]);
  });

  it("[ESTORBO] un arma tapada por la carga no dispara; con la misma carga en la bodega, sí", async () => {
    const catalog = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
    const rear = catalog.chassis[0].zones.find((z) => z.zone === "rear")!;
    rear.externalLoad!.obstructions = [{ kind: "disables", slot: "turret_main" }];
    const fired: number[] = [];
    for (const own of [VEHICLE_HOLD, VEHICLE_RACK]) {
      const { b } = await play(own, { 2: { fire: ["turret_main"] }, 3: { fire: ["turret_main"] } }, catalog);
      let shots = 0;
      for (let i = 0; i < 12; i++) {
        b.step();
        shots = Math.max(shots, (b as any).projectiles.length);
      }
      fired.push(shots);
    }
    expect(fired).toEqual([1, 0]);
  });

  it("[TRASLADO] al pasar el bidón a la bodega se recupera el sensor y no cambia la masa total", async () => {
    const { b, me } = await play(VEHICLE_RACK, { 1: order("stow", { component: "jerry_1", target: "hold" }) });
    steps(b, 1);
    const before = structuredClone(car(b).systems!.layout);
    const fuel = units(b, "jerry_1");
    steps(b, 120);
    expect(me.results.map((r) => r.status)).toEqual(["accepted", "completed"]);
    expect(box(b, "jerry_1").portable.carrier).toBe("hold");
    expect(units(b, "jerry_1")).toBe(fuel);
    // La carga ha ido hacia el centro; lo gastado por el generador sale del depósito de la izquierda.
    expect(car(b).systems!.layout.center.x).toBeGreaterThan(before.center.x);
    expect(me.seen.at(-1).systems.signals.some((s: any) => s.sensor === "radar_rear")).toBe(true);
    expect(audit(b)).toEqual([]);
  });
});

describe("operaciones propias", () => {
  /** Tres bidones llenos fuera: 135 de los 150 kg que aguanta la zona. */
  const fullRack = (c: VehicleConfig) => {
    for (const instanceId of ["jerry_2", "jerry_3", "jerry_4"]) {
      c.carried.push({ instanceId, containerRef: "can.trial_jerry@1", carrier: "rack" });
      c.stock.push({ container: instanceId, resourceRef: "fuel.trial_diesel@1", units: 50_000 });
    }
    return c;
  };
  const noRack = (c: VehicleConfig) => {
    c.modules = c.modules.filter((m) => m.instanceId !== "rack");
    return c;
  };
  it.each([
    [
      "sin soporte",
      noRack(structuredClone(VEHICLE_HOLD) as VehicleConfig),
      { component: "jerry_1", target: "rack" },
      "stow",
    ],
    [
      "por encima del máximo de la zona",
      fullRack(structuredClone(VEHICLE_HOLD) as VehicleConfig),
      { component: "jerry_1", target: "rack" },
      "stow",
    ],
    ["sin espacio en el depósito", VEHICLE_HOLD, { component: "jerry_1", target: "tank", units: 50_000 }, "transfer"],
  ] as const)("[FALLO] %s: se rechaza y no crea ni pierde nada", async (_name, own, spot, action) => {
    const [tried, idle] = [await play(own, { 1: order(action, spot) }), await play(own)];
    for (const { b } of [tried, idle]) steps(b, 60);
    expect(tried.me.results).toMatchObject([{ orderId: "o1", status: "rejected" }]);
    expect(holder(tried.b)).toEqual(holder(idle.b));
    expect(handling(tried.b).open).toBeNull();
    expect(audit(tried.b)).toEqual([]);
  });

  it("[CESION] pasa sólo lo pedido, poco a poco, y se puede cancelar sin perder nada", async () => {
    const transfer = order("transfer", { component: "jerry_1", target: "tank", units: 10_000 });
    const cancel = { orders: [{ orderId: "o2", action: "cancel", cancelOrderId: "o1" }] };
    const { b, me } = await play(VEHICLE_HOLD, { 1: transfer, 10: cancel });
    const total = () => units(b, "jerry_1") + units(b, "tank");
    const before = total();
    steps(b, 60);
    const moved = 50_000 - units(b, "jerry_1");
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(10_000);
    expect(me.results.map((r) => [r.orderId, r.status])).toEqual([
      ["o1", "accepted"],
      ["o2", "accepted"],
      ["o1", "cancelled"],
    ]);
    // Lo único que falta es lo que quemó el generador.
    const burned = inner(b).battle.inventory.ledger.find(
      (l: any) => l.resource === "fuel.trial_diesel@1",
    ).consumedUnits;
    expect(before - total()).toBeLessThanOrEqual(burned);
    expect(audit(b)).toEqual([]);
  });
});

describe("reparación", () => {
  it("[REPARAR] gasta repuestos, suma salud y la pieza está fuera de servicio mientras dura", async () => {
    const { b, me } = await play(VEHICLE_HOLD, { 1: repair });
    wound(b, "turret_main", 5);
    const hp = car(b).modules.get("turret_main")!.hp;
    steps(b, 3);
    expect(handling(b).open).toMatchObject({ action: "repair", target: "cannon" });
    expect(car(b).stateOf("turret_main")).toBe("offline");
    steps(b, 40);
    expect(me.results.map((r) => r.status)).toEqual(["accepted", "completed"]);
    expect(car(b).modules.get("turret_main")!.hp).toBe(hp + 5);
    expect(units(b, "repair_kit")).toBe(15);
    expect(car(b).stateOf("turret_main")).not.toBe("offline");
    expect(me.seen.some((o) => o.systems.activeOrders[0]?.target === "cannon")).toBe(true);
    expect(audit(b)).toEqual([]);
  });

  it("[REPARAR] una pieza sin consumo, como el depósito, también queda fuera de servicio", async () => {
    const { b } = await play(VEHICLE_HOLD, { 1: order("repair", { component: "repair_kit", target: "tank" }) });
    wound(b, "tank", 5);
    steps(b, 3);
    expect(handling(b).open).toMatchObject({ action: "repair", target: "tank" });
    expect(car(b).stateOf("tank")).toBe("offline");
    steps(b, 40);
    expect(handling(b).open).toBeNull();
    expect(car(b).stateOf("tank")).not.toBe("offline");
  });

  it("[SALIDA] un impacto la interrumpe y conserva lo gastado y lo reparado", async () => {
    const { b, me } = await play(VEHICLE_HOLD, { 1: repair });
    wound(b, "turret_main", 15);
    const hp = car(b).modules.get("turret_main")!.hp;
    steps(b, 40);
    const spent = 20 - units(b, "repair_kit");
    expect(spent).toBeGreaterThan(2);
    // Sólo al casco, por el frente, para que la salud del cañón no cambie por el propio impacto.
    const cannon = car(b).modules.get("turret_main")!;
    const healed = cannon.hp;
    hit(b, 20, { x: 100, y: 40 });
    const scratched = healed - cannon.hp;
    steps(b, 60);
    expect(me.results.map((r) => [r.status, r.code])).toEqual([
      ["accepted", undefined],
      ["interrupted", "interrupted_by_damage"],
    ]);
    const used = 20 - units(b, "repair_kit");
    expect(used).toBeLessThan(15);
    expect(used).toBeGreaterThanOrEqual(spent);
    expect(cannon.hp).toBeCloseTo(hp + used - scratched, 9);
    expect(handling(b)).toMatchObject({ open: null, repairs: [{ component: "cannon", units: used }] });
    expect(audit(b)).toEqual([]);
  });

  it.each([
    ["moverse la cancela", { 1: repair, 5: { move: { throttle: 1, steer: 0 } } }, ["cancelled", undefined]],
    [
      "apagar el kit la cancela",
      { 1: repair, 5: { modules: [{ slot: "repair_bay", enabled: false }] } },
      ["cancelled", undefined],
    ],
  ])("[PARAR] %s", async (_name, plan, last) => {
    const { b, me } = await play(VEHICLE_HOLD, plan);
    wound(b, "turret_main", 15);
    steps(b, 60);
    expect(me.results.map((r) => [r.status, r.code])).toEqual([["accepted", undefined], last]);
    expect(handling(b).open).toBeNull();
    expect(units(b, "repair_kit")).toBeGreaterThan(5);
  });

  it("[PARAR] un empujón la interrumpe", async () => {
    const { b, me } = await play(VEHICLE_HOLD, { 1: repair });
    wound(b, "turret_main", 15);
    steps(b, 12);
    b.getPhysics().get("veh_2")!.rb.setLinvel({ x: 2, y: 0 }, true);
    steps(b, 12);
    expect(me.results.at(-1)).toMatchObject({ status: "interrupted", code: "not_stopped" });
  });

  it("[PARAR] un descalificado deja de reparar", async () => {
    const { b } = await play(VEHICLE_HOLD, { 1: repair });
    wound(b, "turret_main", 15);
    steps(b, 20);
    car(b).disqualified = true;
    steps(b, 2);
    const spent = units(b, "repair_kit");
    expect(handling(b).open).toBeNull();
    steps(b, 40);
    expect(units(b, "repair_kit")).toBe(spent);
  });

  it("[HASH] la orden abierta entra en el hash y el replay se vuelve a simular igual", async () => {
    const attach = (plan: Record<number, object>) => (b: Battle) => {
      b.attachBot("veh_1", new Planned("b1"));
      b.attachBot("veh_2", new Planned("b2", plan));
    };
    const stow = { 2: order("stow", { component: "jerry_1", target: "rack" }) };
    const r = await record(config(VEHICLE_HOLD, 150), attach(stow));
    expect(await verify(JSON.parse(JSON.stringify(r)))).toMatchObject({ matches: true, rejected: null });
    const idle = await record(config(VEHICLE_HOLD, 150), attach({}));
    expect(r.stateHashes).not.toEqual(idle.stateHashes);
    expect(r.stateHashes.slice(0, 2)).toEqual(idle.stateHashes.slice(0, 2));
  });
});

describe("daño por zona y lo que se capta", () => {
  it("[ZONA] un impacto lateral sólo alcanza piezas de ese lado y del centro", async () => {
    const { b } = await play(VEHICLE_HOLD);
    const zones = new Map(EXAMPLE_CATALOG.chassis[0].slots.map((s) => [s.id, s.zone]));
    const reached = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const before = new Map([...car(b).modules].map(([slot, m]) => [slot, m.hp]));
      hit(b, 1, { x: 60, y: 79 });
      for (const [slot, m] of car(b).modules) if (m.hp < before.get(slot)!) reached.add(slot);
    }
    expect(reached).toContain("tank");
    expect([...reached].filter((slot) => !["left", "center"].includes(zones.get(slot)!))).toEqual([]);
  });

  it("[PENETRACION] la de la munición disparada llega al daño", async () => {
    const hull = async (penetration: number) => {
      const catalog = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
      catalog.components.find((c) => c.id === "ammo.ap")!.penetration = penetration;
      // De frente, que es donde está el blindaje.
      const b = await Battle.create(config(VEHICLE_HOLD, 600, catalog, Math.PI));
      b.attachBot("veh_1", new Planned("b1", { 2: { fire: ["turret_main"] } }));
      b.attachBot("veh_2", new Planned("b2"));
      steps(b, 60);
      return car(b).hullHp;
    };
    const [none, half] = [await hull(0), await hull(0.5)];
    expect(none).toBeLessThan((await Battle.create(config())).getVehicle("veh_2")!.hullHp);
    expect(half).toBeLessThan(none);
  });

  it("[SECRETO] nadie capta lo propio ni recibe quién es, su equipo o su posición", async () => {
    const b = await Battle.create(config());
    const shooter = new Planned(
      "b1",
      Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [
          i + 1,
          { fire: ["turret_main"], move: { throttle: 0.5, steer: 0 }, radio: [{ slot: "radio_a", data: "x" }] },
        ]),
      ),
    );
    const other = new Planned("b2");
    b.attachBot("veh_1", shooter);
    b.attachBot("veh_2", other);
    steps(b, 90);
    const seen = other.seen.flatMap((o) => o.systems.signals);
    expect(new Set(seen.map((s: any) => s.channel))).toContain("radar");
    expect(JSON.stringify(seen)).not.toMatch(/veh_|"team"|sourceId|sourcePosition|sourceVelocity|ownerId/);
    // El que dispara sólo tiene al otro, que está quieto: sus propios proyectiles no le salen como contactos.
    expect(shooter.seen.flatMap((o) => o.systems.signals).filter((s: any) => s.kind === "projectile")).toEqual([]);
  });
});
