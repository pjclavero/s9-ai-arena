/**
 * Prueba de CONEXIÓN de los cuatro contratos sobre el mismo vehículo: un impacto daña el depósito (I), se pierde carga
 * (J), cambian la masa y la energía (K) y el bot lo ve en su observación siguiente (I). Nadie guarda otra copia.
 *
 * Cuánto se derrama según el daño es una regla sin decidir: aquí la cantidad es un dato de ENSAYO de la prueba.
 */
import { describe, expect, it } from "vitest";
import { type VehicleConfig } from "./catalog.js";
import { filterObservation, impactEffect, ownComponents, withImpact, type InternalWorld } from "./control.js";
import { exampleInventoryRules } from "./examples/inventory.js";
import { trialSystemsOf } from "./examples/tick.js";
import { EXAMPLE_CATALOG, EXAMPLE_TOTALS, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import {
  applyInventoryTick,
  auditInventory,
  createInventory,
  ENGINE_ACTOR,
  massByZone,
  vehicleHolder,
  type InventoryState,
} from "./inventory.js";
import {
  createSystems,
  normalizeParams,
  QUANTA_PER_EU,
  restoreSystems,
  serializeSystems,
  stepSystems,
  type VehicleSystemsState,
} from "./tick.js";
import { mgToKg } from "./units.js";
import { validateVehicle } from "./validate.js";

const HIT = "veh_1";
const RIVAL = "veh_2";

function battle(config: VehicleConfig) {
  const params = normalizeParams(trialSystemsOf(config, EXAMPLE_CATALOG));
  const inventory = createInventory(exampleInventoryRules, [
    vehicleHolder(EXAMPLE_CATALOG, config, HIT),
    vehicleHolder(EXAMPLE_CATALOG, VEHICLE_HOLD, RIVAL),
  ]);
  return { params, inventory, systems: createSystems(params)!, parts: ownComponents(config, EXAMPLE_CATALOG) };
}

const holder = (s: InventoryState, id: string) => s.holders.find((h) => h.id === id)!;
const unitsIn = (s: InventoryState, id: string, container: string) =>
  holder(s, id).containers.find((c) => c.id === container)!.units;
const kgOf = (s: InventoryState, id: string) => {
  const { zones, totalMg } = massByZone(exampleInventoryRules, holder(s, id));
  return { total: mgToKg(totalMg), ...Object.fromEntries(zones.map((z) => [z.zone, mgToKg(z.massMg)])) };
};
/** Existencias vivas en la forma que lee I: salen del inventario, no de la configuración. */
const stockOf = (s: InventoryState, id: string) =>
  holder(s, id).containers.flatMap((c) =>
    c.resource === null ? [] : [{ container: c.id, resourceRef: c.resource, units: c.units }],
  );
const storedEU = (s: VehicleSystemsState) => s.batteries.reduce((n, b) => n + b.storedQ, 0) / QUANTA_PER_EU;

function observe(tick: number, observer: string, parts: ReturnType<typeof ownComponents>, energyEU: number) {
  const vehicle = (id: string, team: string, components: typeof parts, stored: number) => ({
    id,
    team,
    self: {
      alive: true,
      position: { x: 0, y: 0 },
      headingRad: 0,
      stopped: true,
      hullIntegrity: 1,
      energy: { storedEU: stored, capacityEU: 150 },
      components,
      activeOrders: [],
    },
    readings: [],
    inbox: [],
    results: [],
  });
  const world: InternalWorld = {
    tick,
    score: {},
    places: [],
    vehicles: [
      vehicle(HIT, "rojo", parts, energyEU),
      vehicle(RIVAL, "azul", ownComponents(VEHICLE_HOLD, EXAMPLE_CATALOG), 150),
    ],
  };
  return filterObservation(world, observer);
}

/** Un tick: daño → inventario → energía. Devuelve el estado con el que se observa el siguiente. */
function impact(b: ReturnType<typeof battle>, slot: string, damage: number, lostUnits: number) {
  const effect = impactEffect(
    { tick: 1, moduleSlot: slot, moduleDamage: damage, killed: false, target: HIT },
    0,
    b.parts,
  );
  const spill = {
    id: { actor: ENGINE_ACTOR, seq: 1 },
    op: "lose" as const,
    from: { holder: effect.vehicleId, container: effect.component! },
    units: lostUnits,
  };
  const { state: inventory, results } = applyInventoryTick(exampleInventoryRules, b.inventory, 1, [spill]);
  expect(results.map((r) => r.ok)).toEqual([true]);
  return { ...b, effect, inventory, parts: withImpact(b.parts, effect) };
}

describe("los cuatro contratos juntos", () => {
  it.each([VEHICLE_HOLD, VEHICLE_RACK])("$name: el impacto en el depósito llega a la masa y a la observación", (v) => {
    expect(validateVehicle(v, EXAMPLE_CATALOG, { budgetCredits: null })).toEqual([]);
    const before = battle(v);
    expect(kgOf(before.inventory, HIT).total).toBe(EXAMPLE_TOTALS.massKg);

    const after = impact(before, "tank", 25, 50_000);
    expect(after.effect).toMatchObject({ component: "tank", zone: "left", integrityAfter: 0.5 });

    // 50 L de 0,8 kg salen de la zona del depósito y de ninguna otra.
    const [a, b] = [kgOf(before.inventory, HIT), kgOf(after.inventory, HIT)] as Record<string, number>[];
    for (const key of Object.keys(a))
      expect([key, a[key] - b[key]]).toEqual([key, ["total", "left"].includes(key) ? 40 : 0]);
    expect(auditInventory(exampleInventoryRules, after.inventory)).toEqual([]);
    expect(kgOf(after.inventory, RIVAL)).toEqual(kgOf(before.inventory, RIVAL));

    const tank = (parts: typeof after.parts) =>
      observe(2, HIT, parts, 150).self.components.find((c) => c.instanceId === "tank")!;
    expect(tank(before.parts)).toMatchObject({ integrity: 1, state: "operational" });
    expect(tank(after.parts)).toMatchObject({ integrity: 0.5 });
    expect(tank(after.parts).state).not.toBe("operational");
    // El rival no se entera de nada.
    expect(observe(2, RIVAL, after.parts, 0)).toEqual(observe(2, RIVAL, before.parts, 150));
  });

  it("sin combustible que alimente, el generador se para y el bot ve bajar su energía, aunque lleve un bidón lleno", () => {
    const run = (b: ReturnType<typeof battle>, ticks: number) => {
      let { systems } = b;
      for (let t = 0; t < ticks; t++) {
        const sourceUnits = new Map([["generator", unitsIn(b.inventory, HIT, "tank")]]);
        systems = stepSystems(systems, b.params, { sourceUnits }).state;
      }
      return storedEU(systems);
    };
    const whole = battle(VEHICLE_RACK);
    const empty = impact(whole, "tank", 50, 100_000);
    expect(empty.effect.componentDestroyed).toBe(true);
    expect(unitsIn(empty.inventory, HIT, "jerry_1")).toBe(50_000);

    const energy = (b: ReturnType<typeof battle>) => observe(31, HIT, b.parts, run(b, 30)).self.energy.storedEU;
    expect(energy(whole)).toBe(150);
    // 30 ticks = 1 s de consumo pasivo sin generación: orugas 2, dos radares 5, anillo 0,5, cañón 1,5 y radio 1.
    expect(energy(empty)).toBe(150 - 15);
  });

  it("un impacto en la santabárbara baja los disparos que ve el bot y los que puede pedir", () => {
    const after = impact(battle(VEHICLE_HOLD), "magazine", 10, 30);
    const live = ownComponents(VEHICLE_HOLD, EXAMPLE_CATALOG, stockOf(after.inventory, HIT));
    const cannon = observe(2, HIT, withImpact(live, after.effect), 150).self.components.find(
      (c) => c.instanceId === "cannon",
    )!;
    expect(cannon.supplyUnits).toBe(10);
  });

  it("el inventario cabe en el estado del tick: se guarda, se restaura y la pérdida cambia su texto", () => {
    const save = (b: ReturnType<typeof battle>) =>
      serializeSystems({ ...b.systems, domains: { inventory: JSON.parse(JSON.stringify(b.inventory)) } });
    const before = battle(VEHICLE_RACK);
    const after = impact(before, "tank", 25, 50_000);
    expect(save(after)).not.toBe(save(before));
    const restored = restoreSystems(save(after)).domains.inventory as unknown as InventoryState;
    expect(restored).toEqual(after.inventory);
    expect(kgOf(restored, HIT)).toEqual(kgOf(after.inventory, HIT));
  });
});
