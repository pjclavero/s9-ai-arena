import { describe, expect, it } from "vitest";
import { queueDamage, stepCargo, type CargoStep } from "./cargo.js";
import type { VehicleCatalog, VehicleConfig } from "./catalog.js";
import { PARTS_REF, exampleInventoryRules as rules } from "./examples/inventory.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import {
  activeOrdersOf,
  auditHandling,
  createHandling,
  repairLeftOf,
  type HandlingInput,
  type HandlingRequest,
  type HandlingState,
} from "./handling.js";
import { auditInventory, createInventory, massByZone, vehicleHolder } from "./inventory.js";
import { obstructionsOf } from "./load.js";
import { createBattleSystems, type BattleSystemsState, type EngineOp } from "./tick.js";

const KIT = "repair.trial_kit@1";
const CANNON_HP = EXAMPLE_CATALOG.components.find((c) => c.id === "weapon.cannon")!.hp!;

/** Lo que hace el motor: guarda el estado, suma la salud y llama a `stepCargo` en cada tick. */
class Rig {
  battle: BattleSystemsState;
  state: HandlingState = createHandling();
  hp: Record<string, number>;
  tick = 0;
  results: string[] = [];
  healed = 0;
  last!: CargoStep;
  readonly initial;
  constructor(
    readonly config: VehicleConfig = VEHICLE_HOLD,
    readonly catalog: VehicleCatalog = EXAMPLE_CATALOG,
    hp: Record<string, number> = {},
  ) {
    this.hp = { cannon: 30, ...hp };
    this.initial = createInventory(rules, [
      vehicleHolder(catalog, config, "alfa"),
      vehicleHolder(catalog, VEHICLE_RACK, "bravo"),
    ]);
    this.battle = createBattleSystems(this.initial)!;
  }
  max(id: string) {
    const ref = this.config.modules.find((m) => m.instanceId === id)?.moduleId;
    return ref && this.catalog.components.find((c) => `${c.id}@${c.version}` === ref)!.hp!;
  }
  step(more: Partial<HandlingInput> = {}, engine: EngineOp[] = [], spend = new Map<string, number>()) {
    this.tick++;
    const part = (id: string) => {
      const hpMax = this.max(id);
      return hpMax ? { hp: this.hp[id] ?? hpMax, hpMax } : undefined;
    };
    const input = { config: this.config, state: this.state, part, ...more };
    this.last = stepCargo(rules, this.battle, this.tick, {
      engine,
      spend: (v, have) =>
        new Map(v === "alfa" ? [...spend].map(([r, n]) => [r, Math.min(n, have.get(r) ?? 0)] as const) : []),
      handling: { catalog: this.catalog, vehicles: new Map([["alfa", input]]) },
    });
    expect(this.last.engineRejected).toEqual([]);
    const out = this.last.handling.get("alfa")!;
    this.battle = this.last.battle;
    this.state = out.state;
    if (out.healed) {
      const { component, hp } = out.healed;
      expect(Number.isInteger(hp) && hp > 0).toBe(true);
      this.healed += hp;
      this.hp[component] = Math.min(this.max(component) as number, (this.hp[component] ?? 0) + hp);
    }
    for (const r of out.results) {
      expect(r.tick).toBe(this.tick);
      this.results.push([r.orderId, r.status, r.code].filter(Boolean).join(" "));
    }
    expect(auditInventory(rules, this.battle.inventory, { initial: this.initial })).toEqual([]);
    expect(auditHandling(this.catalog, this.config, "alfa", this.state, this.battle.inventory)).toEqual([]);
    return this;
  }
  run(ticks: number) {
    for (let i = 0; i < ticks; i++) this.step();
    return this;
  }
  ask(...requests: HandlingRequest[]) {
    return this.step({ requests });
  }
  hit(component: string, before: number, after: number, engine: EngineOp[] = []) {
    const impacts = [{ vehicleId: "alfa", component, integrityBefore: before, integrityAfter: after }];
    this.battle = queueDamage(rules, this.battle, this.tick, { impacts, engine });
    return this;
  }
  get holder() {
    return this.battle.inventory.holders.find((h) => h.id === "alfa")!;
  }
  units(id: string) {
    return this.holder.containers.find((c) => c.id === id)!.units;
  }
}
const repair = (target = "cannon", orderId = "r1"): HandlingRequest => ({
  orderId,
  action: "repair",
  component: "repair_kit",
  target,
});
const pour = (units: number, orderId = "t1", component = "jerry_1", target = "tank"): HandlingRequest => ({
  orderId,
  action: "transfer",
  component,
  target,
  units,
});
const stow = (target = "rack", orderId = "s1"): HandlingRequest => ({
  orderId,
  action: "stow",
  component: "jerry_1",
  target,
});
const withKit = (edit: Partial<{ unitsPerHp: number; ticksPerHp: number; maxPerPartPermille: number }>) => {
  const c = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
  Object.assign(c.components.find((x) => x.id === "repair.trial_kit")!.repairKit!, edit);
  return c;
};

describe("kit de reparación", () => {
  it("el ejemplo acordado con I: cañón a 30 de 90, plan de 20 puntos; un impacto a los 50 ticks deja 8", () => {
    expect(CANNON_HP).toBe(90);
    const rig = new Rig().ask(repair());
    expect(rig.state.open).toMatchObject({ units: 20, doneUnits: 0 });
    rig.run(49).step({ stop: "interrupted_by_damage" });
    expect([rig.hp.cannon, rig.healed, rig.units("repair_kit")]).toEqual([38, 8, 12]);
    expect(rig.results).toEqual(["r1 accepted", "r1 interrupted interrupted_by_damage"]);
    expect(repairLeftOf(EXAMPLE_CATALOG, VEHICLE_HOLD, rig.state, "cannon", 90)).toBe(37 / 90);
    // Parada de verdad: nada más se gasta ni se cura.
    rig.run(30);
    expect([rig.hp.cannon, rig.units("repair_kit"), rig.state.open]).toEqual([38, 12, null]);
  });

  it("tarda 6 ticks por punto, cura poco a poco y termina en su tick exacto", () => {
    const rig = new Rig().ask(repair());
    rig.run(5);
    expect(rig.healed).toBe(0);
    rig.run(1);
    expect(rig.healed).toBe(1);
    rig.run(113);
    expect([rig.healed, rig.results]).toEqual([19, ["r1 accepted"]]);
    rig.run(1);
    expect([rig.healed, rig.results.at(-1), rig.units("repair_kit")]).toEqual([20, "r1 completed", 0]);
    rig.ask(repair("cannon", "r2"));
    expect(rig.results.at(-1)).toBe("r2 rejected no_supplies");
  });

  it("si acabó justo al empezar el tick del impacto, acabó", () => {
    const rig = new Rig(VEHICLE_HOLD, EXAMPLE_CATALOG, { cannon: 89 }).ask(repair()).run(5);
    rig.step({ stop: "interrupted_by_damage" });
    expect([rig.results.at(-1), rig.hp.cannon]).toEqual(["r1 completed", 90]);
  });

  it("el punto a medias no se pierde: lo gastado queda apuntado para esa pieza", () => {
    const rig = new Rig(VEHICLE_HOLD, withKit({ unitsPerHp: 2, ticksPerHp: 3 })).ask(repair());
    rig.run(7).step({ stop: "interrupted_by_damage" }); // a los 8 ticks: 5 unidades
    expect([rig.healed, rig.units("repair_kit")]).toEqual([2, 15]);
    expect(rig.state.repairs).toEqual([{ component: "cannon", kit: KIT, units: 5 }]);
    // Otra pieza no aprovecha esa unidad; la misma, sí: 16 unidades son 8 puntos.
    rig.hp.radar_front = 1;
    rig.ask(repair("radar_front", "r2"));
    expect(rig.state.open!.units).toBe(14);
    rig.step({ stop: "cancelled" }).ask(repair("cannon", "r3"));
    expect(rig.state.open!.units).toBe(15);
    // 22,5 ticks: hacia arriba, nunca antes de tiempo.
    rig.run(22);
    expect(rig.results.at(-1)).toBe("r3 accepted");
    rig.run(1);
    expect([rig.healed, rig.units("repair_kit"), rig.results.at(-1)]).toEqual([10, 0, "r3 completed"]);
  });

  it("interrumpir muchas veces no cura gratis ni gasta de más", () => {
    const rig = new Rig(VEHICLE_HOLD, withKit({ unitsPerHp: 3, ticksPerHp: 4 }));
    for (let i = 0; i < 60; i++) {
      rig.ask(repair("cannon", `r${i}`)).run(i % 5);
      rig.step({ stop: "cancelled" });
    }
    const spent = 20 - rig.units("repair_kit");
    expect(spent).toBeGreaterThan(0);
    expect(rig.healed).toBe(Math.floor(spent / 3));
  });

  it("el tope por pieza dura toda la batalla y no se reinicia con otra orden ni con más daño", () => {
    const rig = new Rig(VEHICLE_HOLD, withKit({ maxPerPartPermille: 100, ticksPerHp: 1 }));
    // Pedir más en el mismo tick en que se llega al tope tampoco vale.
    rig.ask(repair()).run(8).ask(repair("cannon", "r1b"));
    expect([rig.healed, rig.results]).toEqual([
      9,
      ["r1 accepted", "r1 completed", "r1b rejected repair_limit_reached"],
    ]);
    rig.hp.cannon = 1;
    expect(rig.ask(repair("cannon", "r2")).results.at(-1)).toBe("r2 rejected repair_limit_reached");
    expect(repairLeftOf(rig.catalog, rig.config, rig.state, "cannon", 90)).toBe(0);
    rig.hp.radar_front = 1;
    expect(rig.ask(repair("radar_front", "r3")).results.at(-1)).toBe("r3 accepted");
  });

  it("repara sólo lo que falta, sin pasar del máximo, también con salud no entera", () => {
    const rig = new Rig(VEHICLE_HOLD, EXAMPLE_CATALOG, { cannon: 87.5 }).ask(repair()).run(18);
    expect([rig.hp.cannon, rig.units("repair_kit"), rig.results.at(-1)]).toEqual([90, 17, "r1 completed"]);
    expect(rig.ask(repair("cannon", "r2")).results.at(-1)).toBe("r2 rejected nothing_to_repair");
  });

  it("una pieza rota del todo se puede reparar; el propio kit, no; un bidón, tampoco", () => {
    const rig = new Rig(VEHICLE_HOLD, EXAMPLE_CATALOG, { cannon: 0, repair_kit: 1 });
    rig.ask(repair("repair_kit", "a"), repair("jerry_1", "b"), { ...repair("tank", "c"), component: "tank" }, repair());
    expect(rig.results).toEqual([
      "a rejected invalid_target",
      "b rejected unknown_component",
      "c rejected missing_capability",
      "r1 accepted",
    ]);
    expect(rig.run(6).hp.cannon).toBe(1);
  });

  it("un kit agujereado pierde sus repuestos e interrumpe aunque nadie mande parar", () => {
    const rig = new Rig().ask(repair()).run(11);
    rig.hit("repair_kit", 1, 0).step();
    expect([rig.healed, rig.units("repair_kit")]).toEqual([2, 0]);
    expect(rig.results.at(-1)).toBe("r1 interrupted interrupted_by_damage");
    expect(rig.battle.inventory.ledger.find((l) => l.resource === PARTS_REF)).toMatchObject({
      consumedUnits: 2,
      lostUnits: 18,
    });
  });

  it("un vehículo destruido no se cura y lo abierto se cierra sin respuesta", () => {
    const rig = new Rig().ask(repair()).run(5);
    rig.hit("cannon", 0.5, 0, [{ op: "destroy", holder: "alfa", wreckId: "resto", storagePermille: 0 }]);
    rig.step({ requests: [repair("cannon", "r2")] });
    expect([rig.healed, rig.state.open, rig.results]).toEqual([0, null, ["r1 accepted"]]);
  });

  it.each<[number, string, number]>([
    [30, "magazine", 30],
    [10, "repair_kit", 20],
  ])("gasta del recipiente que más tenga y alimente: con %i en el cargador, de %s", (inMagazine, source, units) => {
    const c = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
    c.components
      .find((x) => x.id === "storage.trial_magazine")!
      .container!.acceptsResources.push("parts.trial_universal");
    c.containers[0].container.acceptsResources.push("parts.trial_universal");
    const config = structuredClone(VEHICLE_HOLD) as VehicleConfig;
    config.stock = [
      { container: "jerry_1", resourceRef: PARTS_REF, units: 99 }, // un bidón no alimenta
      { container: "magazine", resourceRef: PARTS_REF, units: inMagazine },
      { container: "repair_kit", resourceRef: PARTS_REF, units: 20 },
    ];
    const rig = new Rig(config, c);
    const before = rig.units(source);
    rig.ask(repair()).run(12);
    expect([rig.state.open!.units, before - rig.units(source), rig.units("jerry_1")]).toEqual([units, 2, 99]);
  });
});

describe("mover carga propia", () => {
  it("20 litros tardan 4 s dentro del vehículo; cancelar a los 2 s deja 10 pasados", () => {
    // Del depósito, con sitio hecho antes, para que quepan.
    const rig = new Rig().step({}, [], new Map([["fuel.trial_diesel", 50_000]])).ask(pour(20_000));
    rig.run(59).step({ stop: "cancelled" });
    expect([rig.units("tank"), rig.units("jerry_1"), rig.results.at(-1)]).toEqual([60_000, 40_000, "t1 cancelled"]);
    rig.ask(pour(20_000, "t2")).run(119);
    expect(rig.results.at(-1)).toBe("t2 accepted");
    rig.run(1);
    expect([rig.units("tank"), rig.units("jerry_1"), rig.results.at(-1)]).toEqual([80_000, 20_000, "t2 completed"]);
  });

  it("el bidón fuera mueve su peso de zona y estorba; de vuelta en la bodega, deja de estorbar", () => {
    const chassis = EXAMPLE_CATALOG.chassis[0];
    const rig = new Rig();
    const before = massByZone(rules, rig.holder);
    const rear = () => rig.last.masses.get("alfa")!.zones.find((z) => z.zone === "rear")!.massMg;
    rig.ask(stow()).run(89);
    const empty = rear();
    expect(obstructionsOf(chassis, rig.holder).blockedSensors).toEqual([]);
    rig.run(1);
    expect([rig.results.at(-1), rear() - empty]).toEqual(["s1 completed", 45_000_000]); // 5 kg + 50 L
    expect(obstructionsOf(chassis, rig.holder).blockedSensors).toEqual([{ slot: "sensor_b", zone: "rear" }]);
    expect(rig.last.masses.get("alfa")!.totalMg).toBe(before.totalMg);
    rig.ask(stow("hold", "s2")).run(90);
    expect(obstructionsOf(chassis, rig.holder).blockedSensors).toEqual([]);
    expect(massByZone(rules, rig.holder)).toEqual(before);
  });

  it("un traslado cancelado deja el bidón donde estaba, entero", () => {
    const rig = new Rig().ask(stow()).run(88).step({ stop: "cancelled" }).run(10);
    const can = rig.holder.containers.find((c) => c.id === "jerry_1")!;
    expect([can.portable!.carrier, can.units, rig.results.at(-1)]).toEqual(["hold", 50_000, "s1 cancelled"]);
  });

  it("un impacto o moverse no paran la carga propia; sólo paran la reparación", () => {
    const rig = new Rig().ask(stow());
    for (const stop of ["interrupted_by_damage", "not_stopped", "component_inactive"] as const) rig.step({ stop });
    expect(rig.run(87).results).toEqual(["s1 accepted", "s1 completed"]);
  });

  it("dice por qué no se puede, con los códigos del inventario, y no cambia nada", () => {
    const cases: [HandlingRequest, string][] = [
      [pour(30_000), "container_full"],
      [pour(0), "invalid_units"],
      [pour(50_001), "insufficient_units"],
      [pour(1, "t1", "jerry_1", "magazine"), "mixed_resources"],
      [pour(1, "t1", "nada"), "unknown_container"],
      [pour(1, "t1", "tank", "tank"), "invalid_op"],
      [stow("tank"), "unknown_carrier"],
      [{ ...stow(), component: "tank" }, "not_portable"],
    ];
    for (const [request, code] of cases) {
      const rig = new Rig().ask(request);
      expect(rig.results, JSON.stringify(request)).toEqual([`${request.orderId} rejected ${code}`]);
      expect(rig.battle.inventory.holders).toEqual(rig.initial.holders);
      expect([rig.state.open, rig.battle.inventory.reservations]).toEqual([null, []]);
    }
  });
});

describe("una manipulación a la vez", () => {
  it("la segunda da `busy`, también si una es reparación; tras una rechazada, vale la siguiente", () => {
    const rig = new Rig().ask(pour(0, "t0"), stow(), repair());
    expect(rig.results).toEqual(["t0 rejected invalid_units", "s1 accepted", "r1 rejected busy"]);
    expect(rig.ask(repair("cannon", "r2")).results.at(-1)).toBe("r2 rejected busy");
    const two = new Rig().ask(repair("cannon", "a"), repair("cannon", "b"));
    expect(two.results).toEqual(["a accepted", "b rejected busy"]);
    rig.step({ stop: "cancelled", requests: [repair("cannon", "r3")] });
    expect(rig.results.slice(-2)).toEqual(["s1 cancelled", "r3 accepted"]);
  });

  it("gastar lo que alimenta no ocupa: el motor sigue quemando mientras se repara o se trasvasa", () => {
    const fuel = new Map([["fuel.trial_diesel", 100]]);
    const rig = new Rig().step({ requests: [repair()] }, [], fuel);
    for (let i = 0; i < 6; i++) rig.step({}, [], fuel);
    expect([rig.units("tank"), rig.healed]).toEqual([99_300, 1]);
  });

  it("`activeOrdersOf` enseña el avance de cada clase y nada cuando no hay", () => {
    const rig = new Rig().ask(repair()).run(60);
    const seen = () => activeOrdersOf(rig.state, rig.battle.inventory, rig.tick);
    expect(seen()).toEqual([
      { orderId: "r1", action: "repair", component: "repair_kit", target: "cannon", progress: 0.5 },
    ]);
    rig.step({ stop: "cancelled", requests: [stow()] }).run(45);
    expect(seen()).toMatchObject([{ orderId: "s1", progress: 0.5 }]);
    expect(rig.run(45).state.open).toBeNull();
    expect(seen()).toEqual([]);
  });

  it("dos vehículos a la vez dan lo mismo en cualquier orden", () => {
    const play = (names: string[]) => {
      let battle = new Rig().battle;
      const states: Record<string, HandlingState> = { alfa: createHandling(), bravo: createHandling() };
      for (let tick = 1; tick <= 40; tick++) {
        const requests = tick === 3 ? [repair()] : [];
        const own = (v: string): HandlingInput => ({
          config: v === "alfa" ? VEHICLE_HOLD : VEHICLE_RACK,
          state: states[v],
          requests,
          part: () => ({ hp: 30, hpMax: 90 }),
        });
        const vehicles = new Map(names.map((v) => [v, own(v)]));
        const r = stepCargo(rules, battle, tick, {
          spend: () => new Map(),
          handling: { catalog: EXAMPLE_CATALOG, vehicles },
        });
        battle = r.battle;
        for (const [v, h] of r.handling) states[v] = h.state;
      }
      return JSON.stringify([battle, states.alfa, states.bravo]);
    };
    expect(play(["alfa", "bravo"])).toBe(play(["bravo", "alfa"]));
  });
});

describe("guardar y seguir", () => {
  it("el estado pasa por JSON a mitad de una reparación y acaba igual", () => {
    const rig = new Rig(VEHICLE_HOLD, withKit({ unitsPerHp: 2, ticksPerHp: 5 })).ask(repair()).run(13);
    const copy = new Rig(rig.config, rig.catalog, { ...rig.hp });
    Object.assign(copy, JSON.parse(JSON.stringify({ battle: rig.battle, state: rig.state })), { tick: rig.tick });
    rig.run(60);
    copy.run(60);
    expect([copy.state, copy.battle, copy.hp]).toEqual([rig.state, rig.battle, rig.hp]);
  });

  it("`auditHandling` rechaza un estado que no es el suyo", () => {
    const rig = new Rig().ask(repair()).run(13);
    const problems = (edit: (s: any) => void, r = rig) => {
      const s = structuredClone(r.state);
      edit(s);
      return auditHandling(r.catalog, r.config, "alfa", s, r.battle.inventory);
    };
    expect(problems(() => {})).toEqual([]);
    const bad: ((s: any) => void)[] = [
      (s) => (s.extra = 1),
      (s) => (s.open = null),
      (s) => (s.open.extra = 1),
      (s) => (s.open.reservation = "engine#999"),
      (s) => (s.open.doneUnits = 0),
      (s) => (s.open.units = 21),
      (s) => (s.open.action = "transfer"),
      (s) => (s.open.component = "cannon"),
      (s) => (s.open.target = "jerry_1"),
      (s) => (s.repairs[0].units = 46),
      (s) => (s.repairs[0].units = -1),
      (s) => (s.repairs[0].component = "nada"),
      (s) => (s.repairs[0].kit = "repair.otro@1"),
      (s) => (s.repairs[0].extra = 1),
      (s) => s.repairs.push(s.repairs[0]),
      (s) => s.repairs.push({ ...s.repairs[0], component: "armor_front" }),
      (s) => (s.repairs = null),
    ];
    bad.forEach((edit, i) => expect(problems(edit), `caso ${i}`).toHaveLength(1));
    const moving = new Rig().ask(stow()).run(3);
    expect(problems(() => {}, moving)).toEqual([]);
    expect(problems((s) => (s.open.target = "hold"), moving)).toHaveLength(1);
    const pouring = new Rig()
      .step({}, [], new Map([["fuel.trial_diesel", 50_000]]))
      .ask(pour(20_000))
      .run(3);
    expect(problems(() => {}, pouring)).toEqual([]);
    expect(problems((s) => (s.open.target = "jerry_1"), pouring)).toHaveLength(1);
  });

  it("100 batallas al azar: se repara, se mueve, se quema y se daña sin que falte ni sobre nada", () => {
    let completed = 0;
    for (let seed = 1; seed <= 100; seed++) {
      let x = seed;
      const roll = (n: number) => (x = (x * 48_271) % 2_147_483_647) % n;
      const rig = new Rig(VEHICLE_HOLD, withKit({ unitsPerHp: 1 + roll(3), ticksPerHp: 1 + roll(6) }));
      for (let t = 0; t < 120; t++) {
        const id = `o${t}`;
        const wanted = [
          repair(roll(2) ? "cannon" : "radar_front", id),
          pour(roll(5_000), id),
          pour(roll(5_000), id, "tank", "jerry_1"),
          stow(roll(2) ? "rack" : "hold", id),
        ][roll(4)];
        const stop = roll(12) ? undefined : roll(2) ? ("cancelled" as const) : ("interrupted_by_damage" as const);
        if (!roll(10)) rig.hp.radar_front = Math.max(0, (rig.hp.radar_front ?? 35) - 7);
        if (!roll(9)) rig.hit(["tank", "repair_kit", "magazine"][roll(3)], 1, 0.5 + roll(50) / 100);
        // `step` comprueba en cada tick inventario, contabilidad y estado propio.
        rig.step({ stop, requests: roll(5) ? [] : [wanted] }, [], new Map([["fuel.trial_diesel", roll(300)]]));
      }
      completed += rig.results.filter((r) => r.endsWith("completed")).length;
      const used = rig.battle.inventory.ledger.find((l) => l.resource === PARTS_REF)!.consumedUnits;
      expect(rig.state.repairs.reduce((n, r) => n + r.units, 0)).toBe(used);
    }
    expect(completed).toBeGreaterThan(50);
  });
});
