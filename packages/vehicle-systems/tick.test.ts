import { describe, expect, it } from "vitest";
import { canonicalize, hashComponent } from "../../apps/arena-engine/src/sim/state-hash.js";
import { exampleInventory, exampleInventoryRules, FUEL_REF } from "./examples/inventory.js";
import { TRIAL_SYSTEMS, TRIAL_TRANSFER, trialSystemsOf } from "./examples/tick.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import { applyInventoryTick, auditInventory, type InventoryOp } from "./inventory.js";
import {
  addPendingOps,
  addHeat,
  allocatePower,
  createBattleSystems,
  createSystems,
  drainFeeds,
  euToQuanta,
  eusToQuantaPerTick,
  feedsOf,
  HEAT_MAX_MILLI,
  INVALID_ENTRY,
  MAX_PRIORITY_CHANGES,
  normalizeParams,
  normalizeSystems,
  numberEngineOps,
  previewInventory,
  QUANTA_PER_EU,
  restoreBattleSystems,
  restoreSystems,
  serializeBattleSystems,
  serializeSystems,
  stepFuelUse,
  stepHeat,
  stepSystems,
  STATE_INT_MAX,
  SYSTEMS_STATE_SCHEMA,
  unitsBySource,
  type BattleSystemsState,
  type EngineOp,
  type SystemsTickInput,
  type VehicleSystemsParams,
  type VehicleSystemsState,
} from "./tick.js";

const params = normalizeParams(TRIAL_SYSTEMS);
const start = () => createSystems(TRIAL_SYSTEMS, { inventory: { fuelUnits: 200, transfer: { ...TRIAL_TRANSFER } } })!;

/** Un tick con inventario mínimo: gasta combustible y avanza una cesión. Las órdenes sólo dependen del tick. */
function tick(s: VehicleSystemsState, t: number, p = params) {
  const inv = s.domains.inventory as { fuelUnits: number; transfer: typeof TRIAL_TRANSFER };
  const input: SystemsTickInput = {
    sourceUnits: new Map([["fuel", inv.fuelUnits]]),
    priorities: t % 40 === 7 ? [{ id: "radar_b", priority: t % 3 }] : [],
    demandQ: t % 5 === 0 ? new Map([["gun_main", eusToQuantaPerTick(150)]]) : undefined,
    inoperative: t > 90 && t < 110 ? new Set(["battery_a"]) : undefined,
  };
  const r = stepSystems(s, p, input);
  const tr = inv.transfer;
  const movedUnits = Math.min(tr.totalUnits, Math.max(0, Math.floor((t - tr.startTick) / tr.ticksPerUnit)));
  const inventory = {
    fuelUnits: inv.fuelUnits - (r.report.sourceUnitsUsed.get("fuel") ?? 0),
    transfer: { ...tr, movedUnits },
  };
  return { ...r, state: { ...r.state, domains: { ...s.domains, inventory } } };
}

function run(s: VehicleSystemsState, from: number, to: number, p = params): VehicleSystemsState {
  for (let t = from; t < to; t++) s = tick(s, t, p).state;
  return s;
}

const codeOf = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return (e as { code?: unknown }).code ?? "sin código";
  }
  return "no lanza";
};

const energyIn = (s: VehicleSystemsState) =>
  [...s.batteries.map((b) => b.storedQ), ...s.converters.map((c) => c.bufferQ)].reduce((a, b) => a + b, 0);

describe("reparto de potencia", () => {
  const ask = (id: string, priority: number, demandQ: number, minQ = demandQ) => ({ id, priority, demandQ, minQ });

  it("alimenta por prioridad y, a igualdad, por id, sea cual sea el orden de entrada", () => {
    const requests = [ask("radar_b", 2, 30), ask("radar_a", 2, 30), ask("radio", 0, 30), ask("drive", 1, 50, 10)];
    const want = { radio: 30, drive: 50, radar_a: 30, radar_b: 0 };
    expect(Object.fromEntries(allocatePower(110, requests))).toEqual(want);
    expect(Object.fromEntries(allocatePower(110, [...requests].reverse()))).toEqual(want);
  });

  it("parcial sólo si llega al mínimo; lo que uno no puede usar pasa al siguiente", () => {
    expect([...allocatePower(40, [ask("a", 0, 50, 20), ask("b", 1, 5)])]).toEqual([
      ["a", 40],
      ["b", 0],
    ]);
    expect([...allocatePower(40, [ask("a", 0, 50), ask("b", 1, 30)])]).toEqual([
      ["a", 0],
      ["b", 30],
    ]);
  });

  it("rechaza peticiones repetidas y potencia fraccionaria o negativa", () => {
    expect(() => allocatePower(10, [ask("a", 0, 1), ask("a", 1, 1)])).toThrow(/repetido/);
    expect(() => allocatePower(1.5, [])).toThrow();
    expect(() => allocatePower(-1, [])).toThrow();
  });
});

describe("energía", () => {
  it("cuadra exactamente en cada tick y no se almacena por encima de la capacidad", () => {
    let s = start();
    let produced = 0;
    for (let t = 0; t < 600; t++) {
      const { state, report } = tick(s, t);
      const source = (report.sourceUnitsUsed.get("fuel") ?? 0) * params.converters[0].sourceUnitQ;
      const granted = [...report.grantedQ.values()].reduce((a, b) => a + b, 0);
      expect(energyIn(s) + source).toBe(energyIn(state) + granted + report.lostQ);
      for (const b of params.batteries) {
        const stored = state.batteries.find((x) => x.id === b.id)!.storedQ;
        expect(stored).toBeGreaterThanOrEqual(0);
        expect(stored).toBeLessThanOrEqual(b.capacityQ);
      }
      produced += report.producedQ;
      s = state;
    }
    // El escenario ejercita el generador hasta agotarlo; si no, el cuadre no diría nada.
    expect(produced).toBeGreaterThan(0);
    expect((s.domains.inventory as { fuelUnits: number }).fuelUnits).toBe(0);
  });

  it("la capacidad almacenada no es potencia: una batería llena no da más que su descarga máxima", () => {
    const p = normalizeParams({
      components: [{ id: "load", demandQ: 100, minQ: 0, priority: 0 }],
      batteries: [{ id: "bat", capacityQ: 1000, maxChargeQ: 0, maxDischargeQ: 30 }],
      converters: [],
      burners: [],
    });
    const r = stepSystems(createSystems(p)!, p);
    expect(r.report.grantedQ.get("load")).toBe(30);
    expect(r.state.batteries[0].storedQ).toBe(970);
  });

  it("sin combustible no hay generación, y con la batería llena y sin consumo no se gasta", () => {
    const p = normalizeParams({
      components: [{ id: "load", demandQ: 40, minQ: 40, priority: 0 }],
      batteries: [{ id: "bat", capacityQ: 100, maxChargeQ: 10, maxDischargeQ: 0 }],
      converters: [{ id: "gen", maxOutputQ: 50, efficiencyPermille: 300, source: "fuel", sourceUnitQ: 7 }],
      burners: [],
    });
    const s = createSystems(p)!;
    expect(stepSystems(s, p).report).toMatchObject({ producedQ: 0, lostQ: 0 });
    const fuel = new Map([["fuel", 1000]]);
    const idle = stepSystems(s, p, { sourceUnits: fuel, inoperative: new Set(["load"]) }).report;
    expect([idle.producedQ, idle.sourceUnitsUsed.size]).toEqual([0, 0]);
    const busy = stepSystems(s, p, { sourceUnits: fuel });
    // 40 cuantos al 30 % cuestan 134 (redondeo contra el vehículo): 20 unidades de 7 y sobran 6.
    expect([busy.report.sourceUnitsUsed.get("fuel"), busy.report.lostQ, busy.state.converters[0].bufferQ]).toEqual([
      20, 94, 6,
    ]);
  });

  it("lo que no admite alimentación parcial tampoco la recibe cuando el disparo sube la demanda", () => {
    const p = normalizeParams({
      components: [
        { id: "gun", demandQ: 90, minQ: 90, priority: 0 },
        { id: "drive", demandQ: 90, minQ: 20, priority: 1 },
      ],
      batteries: [{ id: "bat", capacityQ: 1000, maxChargeQ: 0, maxDischargeQ: 100 }],
      converters: [],
      burners: [],
    });
    const granted = (q: [string, number][]) =>
      Object.fromEntries(stepSystems(createSystems(p)!, p, { demandQ: new Map(q) }).report.grantedQ);
    expect(granted([["gun", 150]])).toEqual({ gun: 0, drive: 90 });
    expect(granted([["gun", 100]])).toEqual({ gun: 100, drive: 0 });
    // Lo que sí la admite conserva su mínimo de la ficha.
    expect(granted([["drive", 150], ["gun", 0]])).toEqual({ gun: 0, drive: 100 }); // prettier-ignore
  });

  it("la pieza en reparación no consume ni produce, y el resto sigue", () => {
    const sourceUnits = new Map([["fuel", 1000]]);
    const gun = stepSystems(start(), params, { sourceUnits, underRepair: "gun_main" }).report.grantedQ;
    expect([gun.get("gun_main"), gun.get("drive_main")]).toEqual([0, eusToQuantaPerTick(60)]);
    expect(stepSystems(start(), params, { sourceUnits }).report.grantedQ.get("gun_main")).toBeGreaterThan(0);
    expect(stepSystems(start(), params, { sourceUnits, underRepair: "generator" }).report.producedQ).toBe(0);
  });

  it("una ficha con rendimiento superior al 100 % se rechaza", () => {
    const conv = { id: "gen", maxOutputQ: 1, efficiencyPermille: 1001, source: "fuel", sourceUnitQ: 1 };
    expect(() => normalizeParams({ components: [], batteries: [], converters: [conv], burners: [] })).toThrow(
      /entre 1 y 1000/,
    );
  });

  it("potencia y energía casan sin redondeo: 1 EU/s durante 30 ticks es 1 EU", () => {
    expect(eusToQuantaPerTick(1) * 30).toBe(euToQuanta(1));
    expect(euToQuanta(1)).toBe(QUANTA_PER_EU);
    expect(() => eusToQuantaPerTick(0.0001)).toThrow();
  });
});

describe("calor", () => {
  const heat = { milliPerEU: 30_000, coolMilliPerTick: 1000, shutdownMilli: 10_000, restartMilli: 4000 };

  it("se calienta, se desconecta, se enfría y vuelve al servicio sin parpadear", () => {
    const p = normalizeParams({
      components: [{ id: "gun", demandQ: 3000, minQ: 3000, priority: 0, heat }],
      batteries: [{ id: "bat", capacityQ: 10 ** 7, maxChargeQ: 0, maxDischargeQ: 3000 }],
      converters: [],
      burners: [],
    });
    let s = createSystems(p)!;
    const powered: boolean[] = [];
    for (let t = 0; t < 16; t++) {
      const r = stepSystems(s, p);
      powered.push(r.report.grantedQ.get("gun")! > 0);
      s = r.state;
    }
    // +2000 por tick hasta 10000 (5 ticks), 6 ticks apagado hasta 4000 y otra vez.
    expect(powered.map((x) => (x ? "1" : "0")).join("")).toBe("1111100000011100");
  });

  it("se queda entre 0 y 100 y un disparo suma sin desconectar hasta el final del tick", () => {
    expect(stepHeat({ heatMilli: 500, overheated: false }, heat, 0).heatMilli).toBe(0);
    expect(stepHeat({ heatMilli: HEAT_MAX_MILLI, overheated: true }, heat, 10 ** 9).heatMilli).toBe(HEAT_MAX_MILLI);
    expect(addHeat(99_000, 5000)).toBe(HEAT_MAX_MILLI);
    expect(() => addHeat(0, -1)).toThrow();
  });
});

describe("disparo que no llega a salir", () => {
  const shot = 300;
  const p = normalizeParams({
    components: [
      {
        id: "gun",
        demandQ: 0,
        minQ: 0,
        priority: 0,
        heat: { milliPerEU: 100_000, coolMilliPerTick: 1, shutdownMilli: 20_000, restartMilli: 10 },
      },
      { id: "radio", demandQ: 40, minQ: 40, priority: 1 },
    ],
    batteries: [{ id: "bat", capacityQ: 1000, maxChargeQ: 50, maxDischargeQ: 200 }],
    converters: [{ id: "gen", maxOutputQ: 250, efficiencyPermille: 400, source: "fuel", sourceUnitQ: 90 }],
    burners: [],
  });
  const fire = { sourceUnits: new Map([["fuel", 100]]), demandQ: new Map([["gun", shot]]) };
  const failed = { ...fire, unspentQ: new Map([["gun", shot]]) };

  it("devuelve la energía y el calor en el mismo tick, sin tocar el combustible ya descontado", () => {
    const s = createSystems(p)!;
    const out = stepSystems(s, p, fire);
    const not = stepSystems(s, p, failed);
    const idle = stepSystems(s, p, { sourceUnits: fire.sourceUnits });
    expect([out.report.grantedQ.get("gun"), not.report.grantedQ.get("gun")]).toEqual([shot, 0]);
    // El calor sale una vez, de la energía concedida: 300 cuantos · 100 000 / 30 000 = 1000, menos 1 de enfriamiento.
    expect([out.state.components[0].heatMilli, not.state.components[0].heatMilli]).toEqual([999, 0]);
    expect(out.state.batteries[0].storedQ).toBeLessThan(1000);
    expect(not.state.batteries).toEqual(idle.state.batteries);
    expect(not.report.sourceUnitsUsed).toEqual(out.report.sourceUnitsUsed);
    // Nada se pierde: el combustible sacado de más queda en el generador.
    expect(out.report.sourceUnitsUsed.get("fuel")).toBeGreaterThan(idle.report.sourceUnitsUsed.get("fuel")!);
    const extra = (out.report.sourceUnitsUsed.get("fuel")! - idle.report.sourceUnitsUsed.get("fuel")!) * 90;
    expect(not.state.converters[0].bufferQ).toBe(idle.state.converters[0].bufferQ + extra);
  });

  it("fallar muchas veces seguidas cuadra, no acumula combustible sin límite y el estado se restaura", () => {
    let s = createSystems(p)!;
    for (let t = 0; t < 200; t++) {
      const { state, report } = stepSystems(s, p, failed);
      const source = (report.sourceUnitsUsed.get("fuel") ?? 0) * 90;
      const granted = [...report.grantedQ.values()].reduce((a, b) => a + b, 0);
      expect(energyIn(s) + source).toBe(energyIn(state) + granted + report.lostQ);
      const text = serializeSystems(state);
      expect(serializeSystems(restoreSystems(text, p))).toBe(text);
      s = state;
    }
  });

  it("no se puede devolver más de lo concedido", () => {
    const s = createSystems(p)!;
    expect(() => stepSystems(s, p, { ...fire, unspentQ: new Map([["gun", shot + 1]]) })).toThrow();
    expect(() => stepSystems(s, p, { ...fire, unspentQ: new Map([["nope", 1]]) })).toThrow();
  });
});

describe("consumo de combustible por tick", () => {
  it("no regala ni pierde: 7 unidades/s a medio rendimiento durante 60 s son 210", () => {
    let credit = 0;
    let fuel = 210;
    for (let t = 0; t < 1800; t++) {
      const r = stepFuelUse(credit, 7, 500, fuel);
      expect(r.runs).toBe(true);
      fuel -= r.unitsUsed;
      credit = r.creditParts;
    }
    expect([fuel, credit]).toEqual([0, 0]);
    expect(stepFuelUse(credit, 7, 500, fuel)).toEqual({ runs: false, unitsUsed: 0, creditParts: 0 });
  });
});

describe("combustible compartido", () => {
  const conv = { maxOutputQ: 50, efficiencyPermille: 1000, source: "fuel", sourceUnitQ: 10 };
  const p = normalizeParams({
    components: [{ id: "load", demandQ: 100, minQ: 0, priority: 0 }],
    batteries: [],
    converters: [
      { ...conv, id: "gen_b" },
      { ...conv, id: "gen_a" },
    ],
    burners: [{ id: "tracks", source: "fuel", unitsPerSecond: 60 }],
  });

  it("dos conversores y el motor no gastan dos veces las mismas unidades", () => {
    const input = { sourceUnits: new Map([["fuel", 8]]), loadPermille: new Map([["tracks", 1000]]) };
    const { report } = stepSystems(createSystems(p)!, p, input);
    // 2 del motor (60/s), 5 del primer generador y 1 del segundo.
    expect([report.sourceUnitsUsed.get("fuel"), report.producedQ]).toEqual([8, 60]);
    expect(report.running.has("tracks")).toBe(true);
  });

  it("sin combustible el motor no funciona; a mitad de una unidad sigue hasta gastarla", () => {
    const run = (sourceUnits: Map<string, number>, s = createSystems(p)!) =>
      stepSystems(s, p, { sourceUnits, loadPermille: new Map([["tracks", 200]]), inoperative: new Set(["load"]) });
    const first = run(new Map([["fuel", 1]])); // 0,4 unidades por tick
    expect(first.report.sourceUnitsUsed.get("fuel")).toBe(1);
    const second = run(new Map(), first.state);
    expect(second.report.running.has("tracks")).toBe(true);
    const third = run(new Map(), second.state);
    expect([third.report.running.has("tracks"), third.state.burners]).toEqual([false, second.state.burners]);
  });
});

describe("los dos vehículos comunes con el inventario de J", () => {
  const rules = exampleInventoryRules;
  const ids = ["alfa", "bravo"] as const;
  const sheet = {
    alfa: normalizeParams(trialSystemsOf(VEHICLE_HOLD, EXAMPLE_CATALOG)),
    bravo: normalizeParams(trialSystemsOf(VEHICLE_RACK, EXAMPLE_CATALOG)),
  };
  interface World {
    battle: BattleSystemsState;
    cars: Record<(typeof ids)[number], VehicleSystemsState>;
  }
  const begin = (): World => ({
    battle: createBattleSystems(exampleInventory())!,
    cars: { alfa: createSystems(sheet.alfa)!, bravo: createSystems(sheet.bravo)! },
  });
  const tank = (holder: string) => ({ holder, container: "tank" });

  /** Un tick en el orden de `TICK_PHASES`: previsión, energía por vehículo y una sola aplicación del inventario. */
  function step(w: World, t: number, order: readonly (typeof ids)[number][] = ids, usePreview = true) {
    const inv = w.battle.inventory;
    const engine: EngineOp[] = [...w.battle.pendingOps];
    const ops: InventoryOp[] = [];
    if (t === 1) {
      const gift = { resource: FUEL_REF, units: 10_000, acceptedBy: "bravo" };
      ops.push({ id: { actor: "alfa", seq: 1 }, op: "transfer", from: tank("alfa"), to: tank("bravo"), ...gift });
    }
    // alfa arranca en el tick 60: la orden de moverse cancela la cesión antes del paso de física.
    if (t === 60) engine.push({ op: "cancel", reservation: "alfa#1" });
    const seen = usePreview ? previewInventory(rules, inv, t, [...ops, ...numberEngineOps(inv, engine)]) : inv;
    const cars = { ...w.cars };
    const granted = new Map<string, boolean>();
    for (const id of order) {
      const feeds = feedsOf(seen, id);
      const loadPermille = new Map([["tracks", id === "alfa" && t >= 60 ? 700 : 0]]);
      const r = stepSystems(w.cars[id], sheet[id], { sourceUnits: unitsBySource(feeds), loadPermille });
      cars[id] = r.state;
      granted.set(id, r.report.running.has("tracks"));
      for (const d of drainFeeds(feeds, r.report.sourceUnitsUsed)) {
        engine.push({ op: "consume", from: { holder: id, container: d.container }, units: d.units });
      }
    }
    const applied = applyInventoryTick(rules, inv, t, [...ops, ...numberEngineOps(inv, engine)]);
    const next: World = { battle: { ...w.battle, inventory: applied.state, pendingOps: [] }, cars };
    return { next, failed: applied.results.filter((r) => !r.ok).length, granted };
  }
  const text = (w: World) => [serializeBattleSystems(w.battle), ...ids.map((id) => serializeSystems(w.cars[id]))];
  const play = (w: World, from: number, to: number, order?: readonly (typeof ids)[number][]) => {
    for (let t = from; t <= to; t++) {
      const r = step(w, t, order);
      expect(r.failed).toBe(0);
      w = r.next;
    }
    return w;
  };
  const fuel = (w: World, id: string) =>
    w.battle.inventory.holders.find((h) => h.id === id)!.containers.find((c) => c.id === "tank")!.units;

  it("cesión, consumo y cancelación cuadran, y el orden de los vehículos no cambia nada", () => {
    const end = play(begin(), 1, 120);
    expect(auditInventory(rules, end.battle.inventory)).toEqual([]);
    expect(end.battle.inventory.reservations).toEqual([]);
    expect(fuel(end, "bravo")).toBeGreaterThan(100_000); // recibió una parte
    expect(fuel(end, "bravo")).toBeLessThan(110_000); // y no todo
    expect(text(play(begin(), 1, 120, ["bravo", "alfa"]))).toEqual(text(end));
  });

  it("guardar a mitad de la cesión, restaurar y seguir da el mismo final", () => {
    const end = text(play(begin(), 1, 120));
    for (const cut of [1, 7, 30, 59, 60, 61, 90]) {
      const half = text(play(begin(), 1, cut));
      const back: World = {
        battle: restoreBattleSystems(half[0], rules),
        cars: { alfa: restoreSystems(half[1], sheet.alfa), bravo: restoreSystems(half[2], sheet.bravo) },
      };
      expect(back.battle.inventory.reservations).toHaveLength(cut < 60 ? 1 : 0);
      expect(text(back)).toEqual(half);
      expect(text(play(back, cut + 1, 120))).toEqual(end);
    }
  });

  it("si un impacto vació el depósito en el tick anterior, nadie funciona con ese combustible", () => {
    const w = play(begin(), 1, 70);
    const lost: EngineOp = {
      op: "lose",
      from: tank("alfa"),
      units: fuel(w, "alfa"),
    };
    const hit: World = {
      cars: { ...w.cars, alfa: { ...w.cars.alfa, burners: [{ id: "tracks", creditParts: 0 }] } },
      battle: restoreBattleSystems(serializeBattleSystems({ ...w.battle, pendingOps: [lost] }), rules),
    };
    const r = step(hit, 71);
    expect([r.failed, r.granted.get("alfa"), r.granted.get("bravo")]).toEqual([0, false, true]);
    // Control: sin la previsión, la energía se concede y el gasto falla después.
    const blind = step(hit, 71, ids, false);
    expect([blind.failed > 0, blind.granted.get("alfa")]).toEqual([true, true]);
  });

  it("el inventario entra entero en el hash del motor: sin `spec`, decimales ni campos perdidos", () => {
    const { battle } = play(begin(), 1, 30);
    const opts = { skipKeys: new Set(["spec"]) };
    expect(canonicalize(battle, opts)).toEqual(canonicalize(JSON.parse(serializeBattleSystems(battle)), opts));
    const moved = structuredClone(battle);
    moved.inventory.holders[0].containers[0].units += 1;
    expect(hashComponent(moved, opts)).not.toBe(hashComponent(battle, opts));
    const bad = structuredClone(battle);
    bad.inventory.holders[0].containers[0].units = 0.5;
    expect(() => serializeBattleSystems(bad)).toThrow();
  });

  it("sin inventario no hay estado de batalla y el hash es el de hoy", () => {
    const mode = { state: 1 };
    for (const none of [undefined, { ...exampleInventory(), holders: [] }]) {
      expect(createBattleSystems(none)).toBeUndefined();
      expect(hashComponent({ ...mode, systems: createBattleSystems(none) })).toBe(hashComponent(mode));
    }
    expect(hashComponent({ ...mode, systems: begin().battle })).not.toBe(hashComponent(mode));
  });

  it("restaurar una batalla con existencias inventadas o texto roto se rechaza con código", () => {
    const good = JSON.parse(serializeBattleSystems(begin().battle));
    const more = structuredClone(good);
    more.inventory.holders.flatMap((h: any) => h.containers).find((c: any) => c.units > 0).units += 1;
    expect(codeOf(() => restoreBattleSystems(JSON.stringify(more), rules))).toBe("state_mismatch");
    for (const text of ["{", "null", "{}", JSON.stringify({ ...good, inventory: { ...good.inventory, holders: 3 } })]) {
      expect(codeOf(() => restoreBattleSystems(text, rules))).toBe("invalid_state");
    }
  });

  it("los pendientes tienen un solo orden: `addPendingOps` lo pone y restaurar otro se rechaza", () => {
    const { battle } = begin();
    const ops: EngineOp[] = [3, 1, 2].map((units) => ({ op: "consume", from: tank("alfa"), units }));
    const pendingOps = addPendingOps(addPendingOps([], ops.slice(0, 1)), ops.slice(1));
    expect(pendingOps).toEqual(addPendingOps([], [...ops].reverse()));
    const text = serializeBattleSystems({ ...battle, pendingOps });
    expect(restoreBattleSystems(text, rules, battle.inventory).pendingOps).toEqual(pendingOps);
    const shuffled = JSON.stringify({ ...JSON.parse(text), pendingOps: [...pendingOps].reverse() });
    expect(codeOf(() => restoreBattleSystems(shuffled, rules))).toBe("invalid_state");
  });

  it("un estado coherente pero de otra batalla se rechaza con el inventario de salida", () => {
    const { battle } = begin();
    const text = serializeBattleSystems(battle);
    const other = structuredClone(battle.inventory);
    other.holders[0].fixed[0].massMg += 1;
    expect(codeOf(() => restoreBattleSystems(text, rules, other))).toBe("state_mismatch");
  });

  it("un gasto pendiente del tick anterior ya no cuenta como combustible disponible", () => {
    const { battle } = begin();
    const units = fuel(begin(), "alfa") - 5;
    const ops = numberEngineOps(battle.inventory, [{ op: "consume", from: tank("alfa"), units }]);
    const seen = previewInventory(rules, battle.inventory, 1, ops);
    expect(feedsOf(seen, "alfa").find((f) => f.container === "tank")?.units).toBe(5);
  });
});

describe("reproducción", () => {
  it("mismo estado y mismas órdenes dan el mismo resultado, sin tocar el estado de entrada", () => {
    const s = start();
    const before = serializeSystems(s);
    expect(serializeSystems(run(s, 0, 300))).toBe(serializeSystems(run(start(), 0, 300)));
    expect(serializeSystems(s)).toBe(before);
  });

  it("serializar en cualquier tick, a mitad de operación, restaurar y seguir da el mismo final", () => {
    const end = serializeSystems(run(start(), 0, 200));
    let middle = 0;
    for (let cut = 1; cut < 200; cut += 7) {
      const half = run(start(), 0, cut);
      const moved = (half.domains.inventory as { transfer: { movedUnits: number } }).transfer.movedUnits;
      const hot = half.components.some((c) => c.overheated);
      if (moved > 0 && moved < 20 && hot && half.converters[0].bufferQ > 0) middle++;
      const text = serializeSystems(half);
      expect(serializeSystems(restoreSystems(text, params))).toBe(text);
      expect(serializeSystems(run(restoreSystems(text, params), cut, 200))).toBe(end);
    }
    // Hay cortes con cesión parcial, arma desconectada y resto en el generador a la vez.
    expect(middle).toBeGreaterThan(0);
  });

  it("el orden de entrada de los módulos no cambia nada", () => {
    const flipped: VehicleSystemsParams = {
      components: [...TRIAL_SYSTEMS.components].reverse(),
      batteries: [...TRIAL_SYSTEMS.batteries].reverse(),
      converters: [...TRIAL_SYSTEMS.converters].reverse(),
      burners: [],
    };
    const s = createSystems(flipped, start().domains)!;
    expect(hashComponent(run(s, 0, 200, normalizeParams(flipped)))).toBe(hashComponent(run(start(), 0, 200)));
  });

  it("una prioridad desconocida o fuera de rango se rechaza y no cambia nada", () => {
    const priorities = [
      { id: "nope", priority: 1 },
      { id: "radar_a", priority: 10 },
      { id: "radar_a", priority: Number.NaN },
    ];
    const r = stepSystems(start(), params, { priorities });
    expect(r.report.rejected).toEqual(["nope", "radar_a", "radar_a"]);
    expect(serializeSystems(r.state)).toBe(serializeSystems(stepSystems(start(), params).state));
  });
});

describe("entrada del bot", () => {
  it("ninguna prioridad mal formada lanza: acaba en `rejected` y no cambia nada", () => {
    const same = serializeSystems(stepSystems(start(), params).state);
    const check = (priorities: unknown, rejected: string[]) => {
      const r = stepSystems(start(), params, { priorities });
      expect(r.report.rejected).toEqual(rejected);
      expect(serializeSystems(r.state)).toBe(same);
    };
    const lists = [null, true, false, 0, 7, NaN, "x", "", {}, { length: 2 }, () => 0, Symbol("x"), 10n, new Map()];
    for (const raw of lists) check(raw, [INVALID_ENTRY]);
    const ok = { id: "radar_a", priority: 0 };
    const items = [null, undefined, true, 0, "radar_a", [], {}, Object.create(null), () => 0, Symbol("x"), 10n]
      .concat([
        { ...ok, id: null },
        { ...ok, id: {} },
        { ...ok, id: ["radar_a"] },
      ] as never[])
      .concat([
        { ...ok, id: "__proto__" },
        { ...ok, id: "a".repeat(1_000_000) },
      ] as never[]);
    for (const x of items) check([x], [INVALID_ENTRY]);
    check(new Array(3), [INVALID_ENTRY, INVALID_ENTRY, INVALID_ENTRY]);
    for (const priority of [null, undefined, "1", [1], {}, 1n, Symbol("1"), true, 0.5, -1, 1e300]) {
      check([{ id: "radar_a", priority }], ["radar_a"]);
    }
    // Lo bueno de una lista con basura sí vale, y el exceso se rechaza sin mirarlo.
    const mixed = stepSystems(start(), params, { priorities: [null, ok, {}] });
    expect(mixed.state.components.find((c) => c.id === "radar_a")?.priority).toBe(0);
    check(new Array(1_000_000).fill(null), new Array(MAX_PRIORITY_CHANGES + 1).fill(INVALID_ENTRY));
  });
});

describe("hash del motor", () => {
  it("sin sistemas nuevos no hay estado y el hash del vehículo es el de hoy", () => {
    const vehicle = { id: "veh_1", hullHp: 100, spec: { massKg: 900 } };
    const systems = createSystems({ components: [], batteries: [], converters: [], burners: [] });
    expect(systems).toBeUndefined();
    expect(hashComponent({ ...vehicle, systems })).toBe(hashComponent(vehicle));
    // Control: un objeto vacío o null sí lo cambiarían.
    expect(hashComponent({ ...vehicle, systems: null })).not.toBe(hashComponent(vehicle));
  });

  it("cada campo del estado cambia el hash que calcula el motor", () => {
    const s = start();
    const opts = { skipKeys: new Set(["spec"]) }; // la misma exclusión que battle.ts
    const edits: VehicleSystemsState[] = [
      { ...s, components: s.components.map((c, i) => (i ? c : { ...c, heatMilli: 1 })) },
      { ...s, components: s.components.map((c, i) => (i ? c : { ...c, priority: 9 })) },
      { ...s, components: s.components.map((c, i) => (i ? c : { ...c, overheated: true })) },
      { ...s, batteries: s.batteries.map((b, i) => (i ? b : { ...b, storedQ: b.storedQ - 1 })) },
      { ...s, converters: s.converters.map((c) => ({ ...c, bufferQ: 1 })) },
      { ...s, domains: { inventory: { fuelUnits: 199, transfer: { ...TRIAL_TRANSFER } } } },
    ];
    expect(new Set([s, ...edits].map((x) => hashComponent(x, opts))).size).toBe(edits.length + 1);
  });

  it("no admite enteros que el hash confunda con el vecino", () => {
    const h = (n: number) => hashComponent({ a: n });
    const huge = Number.MAX_SAFE_INTEGER - 1;
    const near = Array.from({ length: 2000 }, (_, i) => huge - i);
    expect(new Set(near.map(h)).size).toBeLessThan(near.length); // control: ahí arriba sí confunde
    const top = Array.from({ length: 2000 }, (_, i) => STATE_INT_MAX - i);
    expect(new Set(top.map(h)).size).toBe(top.length);
    const put = (a: number) => () => normalizeSystems({ ...start(), domains: { a } });
    for (const n of [STATE_INT_MAX, -STATE_INT_MAX]) expect(put(n)).not.toThrow();
    for (const n of [STATE_INT_MAX + 1, -STATE_INT_MAX - 1, huge]) expect(put(n)).toThrow();
  });

  it("rechaza lo que el hash o JSON perderían: `spec`, fracciones, NaN, undefined, -0 y Map", () => {
    const spec = { inventory: { spec: 1 } };
    expect(JSON.stringify(canonicalize(spec, { skipKeys: new Set(["spec"]) }))).not.toContain("spec"); // lo perdería
    for (const bad of [spec, { a: 0.5 }, { a: Number.NaN }, { a: undefined }, { a: -0 }, { a: new Map() }]) {
      expect(() => normalizeSystems({ ...start(), domains: bad as never })).toThrow();
    }
  });

  it("restaurar rechaza esquema, claves, ids y valores no válidos", () => {
    const s = JSON.parse(serializeSystems(start()));
    const bad = [
      { ...s, schema: 2 },
      { ...s, extra: 1 },
      { ...s, batteries: [s.batteries[0], s.batteries[0]] },
      { ...s, batteries: [{ id: "Bad Id", storedQ: 0 }] },
      { ...s, batteries: [{ id: "bat", storedQ: -1 }] },
      { ...s, components: [{ ...s.components[0], heatMilli: HEAT_MAX_MILLI + 1 }] },
      { ...s, domains: undefined },
    ];
    for (const b of bad) expect(codeOf(() => restoreSystems(JSON.stringify(b), params))).toBe("invalid_state");
    for (const text of ["", "{", "null", "[]", "7"]) {
      expect(codeOf(() => restoreSystems(text, params))).toBe("invalid_state");
    }
  });

  it("restaurar rechaza un estado que no es de esta ficha o que supera sus límites", () => {
    const s = JSON.parse(serializeSystems(start()));
    const edit = (k: string, id: string, patch: object) => ({
      ...s,
      [k]: s[k].map((x: { id: string }) => (x.id === id ? { ...x, ...patch } : x)),
    });
    const full = params.batteries[0].capacityQ;
    const bad = [
      edit("batteries", "battery_a", { storedQ: full + 1 }),
      edit("converters", "generator", { bufferQ: 10 ** 9 }),
      edit("components", "radar_a", { heatMilli: 1 }),
      edit("components", "radar_a", { overheated: true }),
      edit("components", "gun_main", { overheated: true }),
      edit("components", "radar_a", { id: "radar_z" }),
      { ...s, components: s.components.slice(1) },
      { ...s, batteries: [...s.batteries, { id: "battery_c", storedQ: 1 }] },
      { ...s, converters: [] },
      { ...s, burners: [{ id: "tracks", creditParts: 0 }] },
    ];
    for (const b of bad) expect(codeOf(() => restoreSystems(JSON.stringify(b), params))).toBe("state_mismatch");
    expect(
      codeOf(() => restoreSystems(JSON.stringify(edit("batteries", "battery_a", { storedQ: full })), params)),
    ).toBe("no lanza");
  });
});
