/**
 * Prueba de CONEXIÓN de los cuatro contratos sobre el mismo vehículo: un impacto daña el depósito (I), se pierde carga
 * (J), cambian la masa y la energía (K) y el bot lo ve en su observación siguiente (I). Nadie guarda otra copia.
 *
 * Cuánto se derrama según el daño es una regla sin decidir: aquí la cantidad es un dato de ENSAYO de la prueba.
 */
import { describe, expect, it } from "vitest";
import { type VehicleConfig } from "./catalog.js";
import {
  evaluateOrders,
  filterObservation,
  impactEffect,
  inventoryOrderResult,
  ownComponents,
  withImpact,
  type InternalWorld,
} from "./control.js";
import { exampleInventoryRules } from "./examples/inventory.js";
import { trialSystemsOf } from "./examples/tick.js";
import { EXAMPLE_CATALOG, EXAMPLE_TOTALS, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import {
  applyInventoryTick,
  auditInventory,
  createInventory,
  ENGINE_ACTOR,
  errorForBot,
  massByZone,
  vehicleHolder,
  type InventoryOp,
  type InventoryState,
} from "./inventory.js";
import {
  createBattleSystems,
  createSystems,
  feedsOf,
  normalizeParams,
  QUANTA_PER_EU,
  restoreBattleSystems,
  serializeBattleSystems,
  stepSystems,
  unitsBySource,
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
  const hpMax = b.parts.find((c) => c.slot === slot)!.hpMax;
  const effect = impactEffect(
    {
      tick: 1,
      moduleSlot: slot,
      moduleDamage: damage,
      moduleDestroyed: damage >= hpMax,
      killed: false,
      target: HIT,
    },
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
        const sourceUnits = unitsBySource(feedsOf(b.inventory, HIT));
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

  it("al bot que pide algo ajeno sólo se le dice que no se pudo, exista o no", () => {
    // Con el depósito propio vacío, lo único que falla es lo ajeno.
    const b = battle({ ...VEHICLE_HOLD, stock: VEHICLE_HOLD.stock.filter((x) => x.container !== "tank") });
    const ask = (from: { holder: string; container: string }, units: number) => {
      const op: InventoryOp = {
        id: { actor: HIT, seq: 1 },
        op: "transfer",
        from,
        to: { holder: HIT, container: "tank" },
        resource: "fuel.trial_diesel@1",
        units,
        acceptedBy: RIVAL,
      };
      return inventoryOrderResult(
        "o1",
        1,
        HIT,
        applyInventoryTick(exampleInventoryRules, b.inventory, 1, [op]).results[0],
      );
    };
    const no = { orderId: "o1", tick: 1, status: "rejected", code: "unavailable" };
    expect(ask({ holder: RIVAL, container: "tank" }, 110_000)).toEqual(no);
    expect(ask({ holder: RIVAL, container: "nada" }, 1)).toEqual(no);
    // De lo propio, el motivo exacto.
    expect(ask({ holder: HIT, container: "nada" }, 1).code).not.toBe("unavailable");
  });

  it("el estado de la batalla se guarda, se restaura y la pérdida cambia su texto", () => {
    const save = (b: ReturnType<typeof battle>) => serializeBattleSystems(createBattleSystems(b.inventory)!);
    const before = battle(VEHICLE_RACK);
    const after = impact(before, "tank", 25, 50_000);
    expect(save(after)).not.toBe(save(before));
    const restored = restoreBattleSystems(save(after), exampleInventoryRules).inventory;
    expect(restored).toEqual(after.inventory);
    expect(kgOf(restored, HIT)).toEqual(kgOf(after.inventory, HIT));
  });
});

/** Lo que puede mandar un bot averiado o malintencionado, tal como sale de `JSON.parse` o de un SDK propio. */
const JUNK: unknown[] = [
  null,
  undefined,
  true,
  0,
  -1,
  NaN,
  1e400,
  "",
  "texto",
  [],
  [[]],
  {},
  { id: null },
  { id: {}, orderId: {}, op: {}, action: {} },
  { id: "__proto__", orderId: "__proto__", op: "__proto__", action: "__proto__", component: "__proto__" },
  { id: "constructor", op: "constructor", action: "constructor", priority: "constructor" },
  { id: "radar_front", priority: NaN },
  { id: "radar_front", priority: "0" },
  { id: "radar_front", priority: -1 },
  { orderId: "a", action: "aim", component: "ring", mode: "angle", angleRad: 1e400, frame: "hull" },
  { orderId: "a", action: "repair", component: "repair_kit", target: null },
  { op: "zzz" },
  { op: "consume" },
  { op: "consume", from: null, units: 1 },
  { op: "consume", from: { holder: HIT, container: "tank" }, units: NaN },
  { op: "consume", from: { holder: HIT, container: "tank" }, units: "1" },
  { op: "consume", from: { holder: HIT, container: "tank" }, units: 0.5 },
  { op: "transfer", from: { holder: HIT, container: "tank" }, to: null, resource: "fuel.trial_diesel@1", units: 1 },
  { op: "transfer", from: { holder: HIT, container: "tank" }, to: { holder: HIT, container: "jerry_1" }, units: 1 },
  // Un campo de más dentro de la referencia acabaría en el estado y rompería su guardado y su hash.
  { op: "use", from: { holder: HIT, container: "repair_kit", spec: 1 }, units: 1, ticks: 1 },
  { op: "consume", from: { holder: HIT, container: "tank", x: 0.5 }, units: 1 },
  { op: "use", from: { holder: HIT, container: "repair_kit" }, units: 1, ticks: null },
  { op: "haul", from: { holder: HIT, container: "jerry_1" }, to: {} },
  { op: "haul", from: { holder: HIT, container: "jerry_1" }, to: { holder: HIT, carrier: "hold" } },
  { op: "cancel", reservation: {} },
  { op: "supply", to: { holder: HIT, container: "tank" }, resource: "fuel.trial_diesel@1", units: 1 },
  { op: "destroy", holder: RIVAL, wreckId: "w", storagePermille: 1000 },
  { op: "deploy", holder: null },
];

describe("ninguna entrada de un bot lanza ni cambia nada", () => {
  const b = battle(VEHICLE_RACK);
  const { self } = observe(1, HIT, b.parts, 150);
  /** El motor pone el actor y el número; el resto lo escribió el bot. */
  const signed = (j: unknown, seq: number) =>
    ({ ...(j && typeof j === "object" ? j : { op: j }), id: { actor: HIT, seq } }) as unknown as InventoryOp;
  const inventory = (ops: unknown) => applyInventoryTick(exampleInventoryRules, b.inventory, 1, ops as InventoryOp[]);
  const contents = (s: InventoryState) => s.holders;

  it.each(JUNK.map((j, i) => [i, j] as const))("basura %i: órdenes, inventario y prioridades", (_, junk) => {
    for (const raw of [junk, [junk]]) {
      const orders = evaluateOrders(raw, self, 1);
      expect(orders.accepted).toEqual([]);

      const systems = stepSystems(b.systems, b.params, { priorities: raw });
      expect(systems.state.components).toEqual(stepSystems(b.systems, b.params).state.components);
    }
    for (const op of [junk, signed(junk, 1)]) {
      const { state, results } = inventory([op]);
      expect(results.map((r) => r.ok)).toEqual([false]);
      expect(contents(state)).toEqual(contents(b.inventory));
      expect(state.reservations).toEqual([]);
      for (const r of results) if (r.ok === false) expect(typeof errorForBot(r, HIT)).toBe("string");
    }
  });

  it("toda la basura junta, en cualquier orden, no estorba a la orden buena del rival", () => {
    const good: InventoryOp = {
      id: { actor: RIVAL, seq: 1 },
      op: "consume",
      from: { holder: RIVAL, container: "tank" },
      units: 1000,
    };
    const ops = [...JUNK.map((j, i) => signed(j, i + 1)), good];
    const [a, z] = [inventory(ops), inventory([...ops].reverse())];
    expect(z.state).toEqual(a.state);
    expect(a.results.at(-1)!.ok).toBe(true);
    expect(unitsIn(a.state, RIVAL, "tank")).toBe(99_000);
    expect(contents(a.state).find((h) => h.id === HIT)).toEqual(holder(b.inventory, HIT));
  });
});
