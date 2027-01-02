/** Nada de lo que llega de fuera hace lanzar al validador, y lo que da por legal se puede construir y contar exacto. */
import { describe, expect, it } from "vitest";
import { loadCatalog } from "../module-catalog/loadCatalog.js";
import { ARCHETYPES } from "../module-catalog/resolve/archetypes.js";
import { resolveVehicle } from "../module-catalog/resolve/index.js";
import { validateLoadout } from "../module-catalog/validator/index.js";
import { fromLoadout, type ChassisDef, type ComponentDef, type VehicleCatalog, type VehicleConfig } from "./catalog.js";
import { exampleInventoryRules } from "./examples/inventory.js";
import { trialSystemsOf } from "./examples/tick.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import { createInventory, massByZone, vehicleHolder } from "./inventory.js";
import { catalogShapeIssues, configShapeIssues, SHAPE_LIMITS } from "./shape.js";
import {
  createBattleSystems,
  createSystems,
  normalizeParams,
  restoreBattleSystems,
  restoreSystems,
  serializeBattleSystems,
  serializeSystems,
} from "./tick.js";
import { isUnits } from "./units.js";
import { validateCatalog } from "./validate-catalog.js";
import { catalogFromModules, moduleDefinitionsOf, validateVehicle, vehicleLedger } from "./validate.js";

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

/** Campos opcionales que un jugador puede añadir donde no tocan, con valores de buena forma. */
const EXTRAS: [string, unknown][] = [
  ["ammo", "nope@1"],
  ["ammo", "radio.short@1"],
  ["ammo", "ammo.ap@1"],
  ["linkedTo", "radio"],
  ["linkedTo", "nada"],
];

function spoil<T>(original: T, roll: (n: number) => number): T {
  const copy = structuredClone(original);
  const all = places(copy);
  const [node, key] = all[roll(all.length)];
  const other = all[roll(all.length)];
  switch (roll(6)) {
    case 0:
      delete node[key];
      break;
    case 1:
      node[`${key}_x`] = 1;
      break;
    case 5: {
      const [field, value] = EXTRAS[roll(EXTRAS.length)];
      node[field] = value;
      break;
    }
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

/** Suma ingenua e independiente de lo que de verdad lleva: lo desconocido cuenta cero. */
function rawTotals(config: VehicleConfig, catalog: VehicleCatalog) {
  const find = <T extends { id: string; version: number }>(list: T[], ref?: string) =>
    list.find((d) => `${d.id}@${d.version}` === ref);
  const sum = { kg: 0, credits: 0 };
  const add = (d?: { massKg: number; costCredits: number }) => {
    if (d) [sum.kg, sum.credits] = [sum.kg + d.massKg, sum.credits + d.costCredits];
  };
  for (const m of config.modules) {
    const def = find<ComponentDef | ChassisDef>([...catalog.components, ...catalog.chassis], m.moduleId);
    add(def);
    const ammo = def?.category === "weapon" ? find(catalog.components, m.ammo) : undefined;
    if (ammo?.category === "ammo" && !config.modules.some((x) => x.moduleId === m.ammo)) add(ammo);
  }
  for (const c of config.carried) add(find(catalog.containers, c.containerRef));
  for (const s of config.stock) {
    const r = find(catalog.resources, s.resourceRef);
    if (!r || !isUnits(s.units)) continue;
    add({
      massKg: (s.units * r.massMgPerUnit) / 1e6,
      costCredits: Math.ceil((s.units * r.cost.credits) / r.cost.units),
    });
  }
  return { ...sum, chassis: find(catalog.chassis, config.chassis) };
}

/** Ningún otro error silencia un límite, y lo que rechaza el validador actual también se rechaza aquí. */
function checkLimits(config: VehicleConfig, catalog: VehicleCatalog, budgetCredits: number): number {
  const codes = new Set<string>(validateVehicle(config, catalog, { budgetCredits }).map((i) => i.code));
  if (codes.has("catalog_invalid") || codes.has("malformed_config")) return 0;
  const { kg, credits, chassis } = rawTotals(config, catalog);
  const over: string[] = [];
  if (credits > budgetCredits) over.push("budget_exceeded");
  if (chassis && kg > chassis.maxLoadKg! + 1e-6) over.push("mass_exceeded");
  if (chassis && kg + chassis.massKg > chassis.structuralMaxMassKg + 1e-6) over.push("structural_mass_exceeded");
  expect([...codes]).toEqual(expect.arrayContaining(over));

  // La munición que va en un recipiente no la conoce el validador actual, y la que está en una ranura equivocada se
  // denuncia aquí por la ranura: de `incompatible_ammo` sólo se exige que el vehículo también se rechace.
  const today = validateLoadout(config, moduleDefinitionsOf(catalog), budgetCredits).map((v) => v.code);
  expect([...codes]).toEqual(expect.arrayContaining(today.filter((c) => c !== "incompatible_ammo")));
  if (today.length > 0 && config.stock.length === 0) expect(codes.size).toBeGreaterThan(0);
  return over.length;
}

/** Lo legal se construye, y las dos contabilidades (fichas e inventario) dan el mismo entero. */
function check(config: VehicleConfig, catalog: VehicleCatalog): boolean {
  const issues = validateVehicle(config, catalog, free);
  for (const i of issues) expect(typeof i.message).toBe("string");
  if (issues.length > 0) return false;
  const ledger = vehicleLedger(config, catalog);
  const engineKg = resolveVehicle(config, moduleDefinitionsOf(catalog)).massKg;
  const mounted = ledger.lines.filter((l) => l.kind === "chassis" || l.kind === "component");
  expect(mounted.reduce((n, l) => n + l.massMg, 0) / 1e6).toBeCloseTo(engineKg, 6);
  expect(isUnits(ledger.massMg) && isUnits(ledger.costCredits)).toBe(true);
  expect(Object.values(ledger.massByZoneMg).reduce((a, b) => a + b, 0)).toBe(ledger.massMg);
  const rules = { ...exampleInventoryRules, resources: catalog.resources };
  const state = createInventory(rules, [vehicleHolder(catalog, config, "veh_1")]);
  expect(massByZone(rules, state.holders[0]).totalMg).toBe(ledger.massMg);
  // Y cabe entero en el estado que se guarda y se resume.
  expect(restoreBattleSystems(serializeBattleSystems(createBattleSystems(state)!), rules).inventory).toEqual(state);
  const params = normalizeParams(trialSystemsOf(config, catalog));
  const systems = createSystems(params);
  if (systems) expect(restoreSystems(serializeSystems(systems), params)).toEqual(systems);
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

  it("ningún error silencia los límites y nunca es más permisivo que el validador actual", { timeout: 60_000 }, () => {
    const roll = dice(26);
    const archetypes = Object.values(ARCHETYPES).map(fromLoadout);
    let over = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const [base, catalog]: [VehicleConfig, VehicleCatalog] =
        n % 2 ? [VEHICLE_HOLD, EXAMPLE_CATALOG] : [archetypes[roll(archetypes.length)], LEGACY];
      let config = base;
      for (let k = roll(4); k >= 0; k--) config = spoil(config, roll);
      over += checkLimits(config, catalog, [1, 500, 1000, 1400, 5000][roll(5)]);
    }
    expect(over).toBeGreaterThan(100);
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
    ["invalid_number", "structuralMaxMassKg", (c) => (c.chassis[0].structuralMaxMassKg = 60_000)],
    ["malformed", "slots.0.accepts.0", (c) => (c.chassis[0].slots[0].accepts[0] = "chassis")],
    ["invalid_number", "massKg", (c) => (c.components[0].massKg = 0.0000005)],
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
    [
      "invalid_number",
      "converter",
      (c) => {
        at(c, "converter").converter.efficiencyPermille = 1;
        at(c, "converter").generationEUs = 1e5;
      },
    ],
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
