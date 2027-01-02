import { describe, expect, it } from "vitest";
import { sectorOfImpact } from "../../apps/arena-engine/src/sim/damage.js";
import type { ChassisDef, VehicleCatalog, VehicleConfig } from "./catalog.js";
import { exampleHolder, exampleInventoryRules as rules, exampleStation } from "./examples/inventory.js";
import { EXAMPLE_CATALOG } from "./examples/vehicles.js";
import {
  applyInventoryTick,
  auditInventory,
  createInventory,
  massByZone,
  vehicleHolder,
  type HolderState,
  type InventoryOp,
  type InventoryState,
} from "./inventory.js";
import { inZone, obstructionsOf } from "./load.js";
import { kgToMg } from "./units.js";

const chassis = EXAMPLE_CATALOG.chassis[0];
const NOTHING = { blockedSensors: [], disabledSlots: [] };
const get = (s: InventoryState, id: string) => s.holders.find((h) => h.id === id)!;

describe("carga exterior · lo que estorba", () => {
  it("el mismo bidón estorba fuera y en la bodega no, aunque pesen igual", () => {
    const [inside, outside] = [exampleHolder("alfa"), exampleHolder("bravo")];
    expect(massByZone(rules, inside).totalMg).toBe(massByZone(rules, outside).totalMg);
    expect(obstructionsOf(chassis, inside)).toEqual(NOTHING);
    expect(obstructionsOf(chassis, outside)).toEqual({
      blockedSensors: [{ slot: "sensor_b", zone: "rear" }],
      disabledSlots: [],
    });
  });

  it("`disables` bloquea su ranura una sola vez, y al quitar la carga se va sólo lo de esa zona", () => {
    const two = structuredClone(chassis) as ChassisDef;
    const zone = (z: string) => two.zones.find((x) => x.zone === z)!;
    zone("rear").externalLoad!.obstructions = [
      { kind: "disables", slot: "turret_main" },
      { kind: "disables", slot: "turret_main" },
    ];
    zone("left").externalLoad = {
      maxMassKg: 100,
      maxVolumeMl: 100_000,
      obstructions: [{ kind: "blocks_sensor", slot: "sensor_a" }],
    };
    const h = structuredClone(exampleHolder("bravo")) as HolderState;
    h.carriers.push({ ...h.carriers.find((k) => k.id === "rack")!, id: "side", zone: "left" });
    const can = h.containers.find((c) => c.id === "jerry_1")!;
    h.containers.push({ ...can, id: "jerry_2", zone: "left", portable: { ...can.portable!, carrier: "side" } });
    const both = { blockedSensors: [{ slot: "sensor_a", zone: "left" }], disabledSlots: ["turret_main"] };
    expect(obstructionsOf(two, h)).toEqual(both);
    h.containers = h.containers.filter((c) => c.id !== "jerry_1");
    expect(obstructionsOf(two, h)).toEqual({ ...both, disabledSlots: [] });
    h.containers = h.containers.filter((c) => c.id !== "jerry_2");
    expect(obstructionsOf(two, h)).toEqual(NOTHING);
  });

  it("los sectores son los del blindaje en todas las direcciones, y el centro no tapa ninguna", () => {
    const quarter = Math.PI / 4;
    const angles = Array.from({ length: 720 }, (_, i) => (i * Math.PI) / 180 - 2 * Math.PI);
    for (const a of [...angles, quarter, -quarter, 3 * quarter, -3 * quarter, Math.PI, -Math.PI]) {
      const hit = (["front", "left", "right", "rear", "center"] as const).filter((z) => inZone(z, a));
      // Lejos de la diagonal exacta, donde el redondeo del propio `atan2` decide.
      const edge = Math.abs(Math.abs(Math.cos(a)) - Math.abs(Math.sin(a))) < 1e-9;
      if (!edge)
        expect(hit, String(a)).toEqual([sectorOfImpact(0, { x: Math.cos(a), y: Math.sin(a) }, { x: 0, y: 0 })]);
      expect(hit).toHaveLength(1);
    }
    expect(inZone("front", quarter) && inZone("front", -quarter) && inZone("rear", 3 * quarter)).toBe(true);
  });
});

/** Prueba 2 del encargo: salida de 1.000 kg y 200 kg recogidos (un bidón de 5 kg con 195 kg dentro). */
describe("prueba 2 · la misma carga en bodega y fuera", () => {
  const LOAD = { ref: "can.trial_big@1", units: 243_750 }; // 800 mg cada ml
  const catalog = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
  catalog.chassis[0].massKg = 1000 - 50 - 15; // bodega de 50 y soporte de 15
  catalog.chassis[0].structuralMaxMassKg = 1200;
  Object.assign(catalog.chassis[0].zones.find((z) => z.zone === "rear")!.externalLoad!, {
    maxMassKg: 200,
    maxVolumeMl: 250_000,
  });
  const bare = (id: string): HolderState => {
    const config: VehicleConfig = {
      loadoutId: "ldt_prueba2",
      revision: 1,
      name: id,
      catalogVersion: catalog.version,
      chassis: "chassis.trial_hauler@1",
      modules: [
        { instanceId: "hold", slot: "hold", moduleId: "storage.trial_hold@1" },
        { instanceId: "rack", slot: "rack_rear", moduleId: "storage.trial_rack@1" },
      ],
      carried: [],
      stock: [],
    };
    const h = vehicleHolder(catalog, config, id);
    for (const k of h.carriers) k.acceptsContainers.push("can.trial_big");
    return h;
  };
  const start = (edit: (h: HolderState) => void = () => {}) => {
    const posta = exampleStation();
    const can = posta.containers.find((c) => c.id === "bidon")!;
    can.capacityMl = 250_000;
    can.units = LOAD.units;
    can.portable = { ...can.portable!, ref: LOAD.ref, outerVolumeMl: 250_000 };
    posta.containers.push({ ...can, id: "bidon_2", portable: { ...can.portable } });
    posta.carriers[0].acceptsContainers.push("can.trial_big");
    const bots = [bare("alfa"), bare("bravo")];
    bots.forEach(edit);
    return createInventory(rules, [...bots, posta]);
  };
  const pick = (actor: string, container: string, carrier: string): InventoryOp => ({
    id: { actor, seq: 1 },
    op: "haul",
    from: { holder: "posta", container },
    to: { holder: actor, carrier, as: "carga" },
  });
  const both = [pick("alfa", "bidon", "hold"), pick("bravo", "bidon_2", "rack")];

  it("los dos salen con 1.000 kg, acaban con 1.200 kg y sólo el de fuera sufre la interferencia", () => {
    const initial = start();
    for (const id of ["alfa", "bravo"]) expect(massByZone(rules, get(initial, id)).totalMg).toBe(kgToMg(1000));
    const opened = applyInventoryTick(rules, initial, 1, both);
    expect(opened.results.map((r) => r.ok)).toEqual([true, true]);
    // Mientras se carga sigue en la estación: ni pesa ni estorba.
    const half = applyInventoryTick(rules, opened.state, 90, []).state;
    for (const id of ["alfa", "bravo"]) expect(massByZone(rules, get(half, id)).totalMg).toBe(kgToMg(1000));
    expect(obstructionsOf(catalog.chassis[0], get(half, "bravo"))).toEqual(NOTHING);

    const end = applyInventoryTick(rules, half, 91, []).state;
    for (const id of ["alfa", "bravo"]) expect(massByZone(rules, get(end, id)).totalMg).toBe(kgToMg(1200));
    expect(obstructionsOf(catalog.chassis[0], get(end, "alfa"))).toEqual(NOTHING);
    expect(obstructionsOf(catalog.chassis[0], get(end, "bravo")).blockedSensors).toEqual([
      { slot: "sensor_b", zone: "rear" },
    ]);
    expect(auditInventory(rules, end, { initial })).toEqual([]);
  });

  it.each<[string, string, (h: HolderState) => void]>([
    ["sin soporte", "unknown_carrier", (h) => void (h.carriers = [])],
    ["soporte que no lo admite", "incompatible", (h) => h.carriers.forEach((k) => (k.acceptsContainers = []))],
    ["un mililitro menos de sitio", "carrier_limit", (h) => h.carriers.forEach((k) => (k.capacityMl = 249_999))],
    [
      "un miligramo sobre el soporte",
      "carrier_limit",
      (h) => h.carriers.forEach((k) => (k.maxMassMg = kgToMg(200) - 1)),
    ],
    ["un miligramo sobre el chasis", "mass_limit", (h) => void (h.maxMassMg = kgToMg(1200) - 1)],
  ])("%s: falla, y no se pierde ni se crea nada", (_why, code, edit) => {
    const initial = start(edit);
    const { state, results } = applyInventoryTick(rules, initial, 1, both);
    for (const r of results) expect(r).toMatchObject({ ok: false, code });
    const later = applyInventoryTick(rules, state, 500, []).state;
    expect({ ...later, tick: 0 }).toEqual(initial);
  });

  it("una zona que no admite tanto peso sólo para al que lo lleva fuera", () => {
    const { results } = applyInventoryTick(
      rules,
      start((h) => h.externalLimits.forEach((z) => (z.maxMassMg = kgToMg(200) - 1))),
      1,
      both,
    );
    expect(results.map((r) => (r.ok === false ? r.code : "bien"))).toEqual(["bien", "zone_limit"]);
  });
});
