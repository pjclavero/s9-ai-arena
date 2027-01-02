import { describe, expect, it } from "vitest";
import { canonicalize, hashComponent } from "../../apps/arena-engine/src/sim/state-hash.js";
import { TRIAL_SYSTEMS, TRIAL_TRANSFER, trialSystemsOf } from "./examples/tick.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import {
  addHeat,
  allocatePower,
  createSystems,
  euToQuanta,
  eusToQuantaPerTick,
  HEAT_MAX_MILLI,
  normalizeParams,
  normalizeSystems,
  QUANTA_PER_EU,
  restoreSystems,
  serializeSystems,
  stepFuelUse,
  stepHeat,
  stepSystems,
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
    sourceUnits: new Map([["generator", inv.fuelUnits]]),
    priorities: t % 40 === 7 ? [{ id: "radar_b", priority: t % 3 }] : [],
    demandQ: t % 5 === 0 ? new Map([["gun_main", eusToQuantaPerTick(150)]]) : undefined,
    inoperative: t > 90 && t < 110 ? new Set(["battery_a"]) : undefined,
  };
  const r = stepSystems(s, p, input);
  const tr = inv.transfer;
  const movedUnits = Math.min(tr.totalUnits, Math.max(0, Math.floor((t - tr.startTick) / tr.ticksPerUnit)));
  const inventory = {
    fuelUnits: inv.fuelUnits - r.report.sourceUnitsUsed.get("generator")!,
    transfer: { ...tr, movedUnits },
  };
  return { ...r, state: { ...r.state, domains: { ...s.domains, inventory } } };
}

function run(s: VehicleSystemsState, from: number, to: number, p = params): VehicleSystemsState {
  for (let t = from; t < to; t++) s = tick(s, t, p).state;
  return s;
}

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
      const source = report.sourceUnitsUsed.get("generator")! * params.converters[0].sourceUnitQ;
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
    });
    const r = stepSystems(createSystems(p)!, p);
    expect(r.report.grantedQ.get("load")).toBe(30);
    expect(r.state.batteries[0].storedQ).toBe(970);
  });

  it("sin combustible no hay generación, y con la batería llena y sin consumo no se gasta", () => {
    const p = normalizeParams({
      components: [{ id: "load", demandQ: 40, minQ: 40, priority: 0 }],
      batteries: [{ id: "bat", capacityQ: 100, maxChargeQ: 10, maxDischargeQ: 0 }],
      converters: [{ id: "gen", maxOutputQ: 50, efficiencyPermille: 300, sourceUnitQ: 7 }],
    });
    const s = createSystems(p)!;
    expect(stepSystems(s, p).report).toMatchObject({ producedQ: 0, lostQ: 0 });
    const fuel = new Map([["gen", 1000]]);
    const idle = stepSystems(s, p, { sourceUnits: fuel, inoperative: new Set(["load"]) }).report;
    expect([idle.producedQ, idle.sourceUnitsUsed.get("gen")]).toEqual([0, 0]);
    const busy = stepSystems(s, p, { sourceUnits: fuel });
    // 40 cuantos al 30 % cuestan 134 (redondeo contra el vehículo): 20 unidades de 7 y sobran 6.
    expect([busy.report.sourceUnitsUsed.get("gen"), busy.report.lostQ, busy.state.converters[0].bufferQ]).toEqual([
      20, 94, 6,
    ]);
  });

  it("la pieza en reparación no consume ni produce, y el resto sigue", () => {
    const sourceUnits = new Map([["generator", 1000]]);
    const gun = stepSystems(start(), params, { sourceUnits, underRepair: "gun_main" }).report.grantedQ;
    expect([gun.get("gun_main"), gun.get("drive_main")]).toEqual([0, eusToQuantaPerTick(60)]);
    expect(stepSystems(start(), params, { sourceUnits }).report.grantedQ.get("gun_main")).toBeGreaterThan(0);
    expect(stepSystems(start(), params, { sourceUnits, underRepair: "generator" }).report.producedQ).toBe(0);
  });

  it("una ficha con rendimiento superior al 100 % se rechaza", () => {
    const conv = { id: "gen", maxOutputQ: 1, efficiencyPermille: 1001, sourceUnitQ: 1 };
    expect(() => normalizeParams({ components: [], batteries: [], converters: [conv] })).toThrow(/entre 1 y 1000/);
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

describe("los dos vehículos comunes", () => {
  it("con la misma carga en bodega o fuera gastan la misma energía y el mismo combustible", () => {
    const tracks = EXAMPLE_CATALOG.components.find((c) => c.id === "movement.trial_tracks_fuel")!;
    const play = (config: typeof VEHICLE_HOLD) => {
      const p = normalizeParams(trialSystemsOf(config, EXAMPLE_CATALOG));
      let s = createSystems(p)!;
      const tank = config.stock.find((x) => x.container === "tank")!.units;
      let fuel = tank;
      let credit = 0;
      for (let t = 0; t < 300; t++) {
        const r = stepSystems(s, p, { sourceUnits: new Map([["generator", fuel]]) });
        fuel -= r.report.sourceUnitsUsed.get("generator")!;
        const drive = stepFuelUse(credit, tracks.fuelUse!.unitsPerSecond, 1000, fuel);
        fuel -= drive.unitsUsed;
        credit = drive.creditParts;
        s = r.state;
        for (const c of p.components) expect(r.report.grantedQ.get(c.id)).toBe(c.demandQ);
      }
      // 10 s a 30 unidades/s son 300 del motor; el resto lo gasta el generador.
      expect(tank - fuel).toBeGreaterThan(300);
      return { fuel, state: serializeSystems(s) };
    };
    expect(play(VEHICLE_RACK)).toEqual(play(VEHICLE_HOLD));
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
      expect(serializeSystems(restoreSystems(text))).toBe(text);
      expect(serializeSystems(run(restoreSystems(text), cut, 200))).toBe(end);
    }
    // Hay cortes con cesión parcial, arma desconectada y resto en el generador a la vez.
    expect(middle).toBeGreaterThan(0);
  });

  it("el orden de entrada de los módulos no cambia nada", () => {
    const flipped: VehicleSystemsParams = {
      components: [...TRIAL_SYSTEMS.components].reverse(),
      batteries: [...TRIAL_SYSTEMS.batteries].reverse(),
      converters: [...TRIAL_SYSTEMS.converters].reverse(),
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

describe("hash del motor", () => {
  it("sin sistemas nuevos no hay estado y el hash del vehículo es el de hoy", () => {
    const vehicle = { id: "veh_1", hullHp: 100, spec: { massKg: 900 } };
    const systems = createSystems({ components: [], batteries: [], converters: [] });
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
    for (const b of bad) expect(() => restoreSystems(JSON.stringify(b))).toThrow();
  });
});
