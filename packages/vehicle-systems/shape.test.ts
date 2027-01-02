/** Nada de lo que llega de fuera hace lanzar al validador, y lo que da por legal se puede construir y contar exacto. */
import { describe, expect, it } from "vitest";
import { loadCatalog } from "../module-catalog/loadCatalog.js";
import type { VehicleCatalog, VehicleConfig } from "./catalog.js";
import { exampleInventoryRules } from "./examples/inventory.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import { createInventory, massByZone, vehicleHolder } from "./inventory.js";
import { catalogShapeIssues, configShapeIssues, SHAPE_LIMITS } from "./shape.js";
import { isUnits } from "./units.js";
import { validateCatalog } from "./validate-catalog.js";
import { catalogFromModules, validateVehicle, vehicleLedger } from "./validate.js";

const LEGACY = catalogFromModules("mvp@1", loadCatalog());
const LOUD = { toString: 1, valueOf: 1 };
const free = { budgetCredits: null };

/** Azar repetible. */
function dice(seed: number) {
  let x = seed;
  return (n: number) => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return (x >>> 8) % n;
  };
}

type Node = Record<string, unknown>;
/** Todos los sitios (objeto o lista, y clave) que se pueden cambiar. */
function places(v: unknown, out: [Node, string][] = []): [Node, string][] {
  if (typeof v !== "object" || v === null) return out;
  for (const k of Object.keys(v)) {
    out.push([v as Node, k]);
    places((v as Node)[k], out);
  }
  return out;
}

const VALUES: unknown[] = [
  null,
  undefined,
  true,
  "no",
  "",
  "x",
  "__proto__",
  "x".repeat(501),
  [],
  [null],
  {},
  LOUD,
  [LOUD],
  NaN,
  Infinity,
  -1,
  -0,
  0,
  0.5,
  1,
  7,
  1000,
  1e5,
  1e9,
  1e12,
  2 ** 53,
  1e308,
];

function spoil<T>(original: T, roll: (n: number) => number): T {
  const copy = structuredClone(original);
  const all = places(copy);
  const [node, key] = all[roll(all.length)];
  const other = all[roll(all.length)];
  switch (roll(5)) {
    case 0:
      delete node[key];
      break;
    case 1:
      node[`${key}_x`] = 1;
      break;
    case 2:
      node[key] = structuredClone(other[0][other[1]]); // un dato bueno en otro sitio
      break;
    case 3:
      if (typeof node[key] === "number") {
        node[key] = (node[key] as number) * [0.5, 2, 1000, -1][roll(4)];
        break;
      }
    // falls through
    default:
      node[key] = VALUES[roll(VALUES.length)];
  }
  return copy;
}

/** Lo legal se construye, y las dos contabilidades (fichas e inventario) dan el mismo entero. */
function check(config: VehicleConfig, catalog: VehicleCatalog): boolean {
  const issues = validateVehicle(config, catalog, free);
  for (const i of issues) expect(typeof i.message).toBe("string");
  if (issues.length > 0) return false;
  const ledger = vehicleLedger(config, catalog);
  expect(isUnits(ledger.massMg) && isUnits(ledger.costCredits)).toBe(true);
  expect(Object.values(ledger.massByZoneMg).reduce((a, b) => a + b, 0)).toBe(ledger.massMg);
  const rules = { ...exampleInventoryRules, resources: catalog.resources };
  const state = createInventory(rules, [vehicleHolder(catalog, config, "veh_1")]);
  expect(massByZone(rules, state.holders[0]).totalMg).toBe(ledger.massMg);
  return true;
}

describe("entradas alteradas al azar", () => {
  const ROUNDS = 4000;
  it.each([
    ["una alteración en la configuración", 1, 0],
    ["una alteración en el catálogo", 0, 1],
    ["tres en cada uno", 3, 3],
  ])("%s: nunca lanza y lo legal cuenta exacto", { timeout: 60_000 }, (_, inConfig, inCatalog) => {
    const roll = dice(2027 + inConfig);
    let legal = 0;
    for (let n = 0; n < ROUNDS; n++) {
      let config: VehicleConfig = n % 2 ? VEHICLE_HOLD : VEHICLE_RACK;
      let catalog = EXAMPLE_CATALOG;
      for (let k = 0; k < inConfig; k++) config = spoil(config, roll);
      for (let k = 0; k < inCatalog; k++) catalog = spoil(catalog, roll);
      if (check(config, catalog)) legal++;
    }
    // Ni todo rechazado (la prueba no miraría nada) ni todo aceptado.
    if (inConfig + inCatalog === 1) expect(legal).toBeGreaterThan(50);
    expect(legal).toBeLessThan(ROUNDS);
  });

  it("el catálogo actual alterado tampoco hace lanzar", { timeout: 60_000 }, () => {
    const roll = dice(7);
    for (let n = 0; n < 1500; n++) expect(Array.isArray(validateCatalog(spoil(LEGACY, roll)))).toBe(true);
  });
});

describe("forma exacta", () => {
  const edit = <T>(v: T, change: (x: any) => void): T => {
    const copy = structuredClone(v);
    change(copy);
    return copy;
  };

  it("los ejemplos y el catálogo actual la cumplen", () => {
    expect([VEHICLE_HOLD, VEHICLE_RACK].flatMap(configShapeIssues)).toEqual([]);
    expect([EXAMPLE_CATALOG, LEGACY].flatMap(catalogShapeIssues)).toEqual([]);
  });

  it.each<[string, (c: any) => void]>([
    ["modules.0.linkedTo", (c) => (c.modules[0].linkedTo = LOUD)],
    ["catalogVersion", (c) => (c.catalogVersion = LOUD)],
    ["modules.0.ammo", (c) => (c.modules[0].ammo = LOUD)],
    ["stock.0.units", (c) => (c.stock[0].units = LOUD)],
    ["carried.0.extra", (c) => (c.carried[0].extra = 1)],
    ["modules", (c) => (c.modules = Array(SHAPE_LIMITS.entries + 1).fill(c.modules[0]))],
  ])("configuración: %s", (path, change) => {
    const bad = edit(VEHICLE_HOLD, change);
    expect(configShapeIssues(bad).map((i) => i.path)).toEqual([path]);
    expect(validateVehicle(bad, EXAMPLE_CATALOG, free).map((i) => i.code)).toEqual(["malformed_config"]);
  });

  const at = (c: any, block: string) => c.components.find((d: any) => d[block]);
  it.each<[string, string, (c: any) => void]>([
    ["invalid_number", "carrier.maxMassKg", (c) => (at(c, "carrier").carrier.maxMassKg = 1e12)],
    ["invalid_number", "structuralMaxMassKg", (c) => (c.chassis[0].structuralMaxMassKg = 1e12)],
    ["invalid_number", "maxLoadKg", (c) => (c.chassis[0].maxLoadKg = 1e12)],
    [
      "invalid_number",
      "zones.0.externalLoad.maxMassKg",
      (c) => {
        c.chassis[0].zones = [c.chassis[0].zones.find((z: any) => z.externalLoad)];
        c.chassis[0].zones[0].externalLoad.maxMassKg = 1e12;
      },
    ],
    // Un JSON puede traer −0, y no es un entero válido.
    ["invalid_number", "massKg", (c) => (c.components[0].massKg = -0)],
    ["invalid_number", "capacityEU", (c) => (at(c, "battery").capacityEU = 1e6)],
    ["malformed", "slots.0.accepts", (c) => (c.chassis[0].slots[0].accepts = null)],
    ["malformed", "acceptsAmmo", (c) => (at(c, "acceptsAmmo").acceptsAmmo = "ammo.ap")],
    ["malformed", "carrier.acceptsContainers", (c) => (at(c, "carrier").carrier.acceptsContainers = null)],
    ["malformed", "category", (c) => (c.components[0].category = 3)],
    ["malformed", "size", (c) => (c.components[0].size = {})],
    ["malformed", "slots.0.maxSize", (c) => (c.chassis[0].slots[0].maxSize = "XXL")],
    ["invalid_number", "maxPerVehicle", (c) => (c.components[0].maxPerVehicle = "1")],
    ["malformed", "container.feeds", (c) => (at(c, "container").container.feeds = "no")],
    ["malformed", "generationEus", (c) => (c.components[0].generationEus = 1)],
  ])("catálogo: %s %s", (code, field, change) => {
    const bad = edit(EXAMPLE_CATALOG, change);
    expect(validateCatalog(bad).map((i) => [i.code, i.field])).toEqual([[code, field]]);
    expect(validateVehicle(VEHICLE_HOLD, bad, free).map((i) => i.code)).toEqual(["catalog_invalid"]);
  });

  it("un arma cuyo alcance no cae en ticks enteros se rechaza en el catálogo, no al construir el vehículo", () => {
    for (const catalog of [EXAMPLE_CATALOG, LEGACY]) {
      const bad = edit(catalog, (c) => (c.components.find((d: any) => d.category === "weapon").rangeM += 0.001));
      expect(validateCatalog(bad).map((i) => i.field)).toEqual(["rangeM"]);
    }
  });
});
