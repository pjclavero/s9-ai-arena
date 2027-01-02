/** Contrato de los bloques 26 y 27 · vehículos de ejemplo, rechazos, unidades y compatibilidad con lo actual. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadCatalog, CATALOG_VERSION } from "../module-catalog/loadCatalog.js";
import { ARCHETYPES } from "../module-catalog/resolve/archetypes.js";
import { resolveVehicle } from "../module-catalog/resolve/index.js";
import { loadoutCostCredits, validateLoadout } from "../module-catalog/validator/index.js";
import { fromLoadout, type VehicleCatalog, type VehicleConfig } from "./catalog.js";
import {
  EXAMPLE_CATALOG,
  EXAMPLE_TOTALS,
  REJECTED_VEHICLES,
  VEHICLE_HOLD,
  VEHICLE_RACK,
  VEHICLE_SPLIT,
} from "./examples/vehicles.js";
import { assertUnits, INSTANCE_ID_PATTERN, isUnits, kgToMg, mgToKg, secondsToTicks } from "./units.js";
import { validateCatalog } from "./validate-catalog.js";
import { catalogFromModules, validateVehicle, vehicleLedger } from "./validate.js";

const free = { budgetCredits: null };
const codes = (c: VehicleConfig, catalog: VehicleCatalog = EXAMPLE_CATALOG, rules: object = free) =>
  validateVehicle(c, catalog, { ...free, ...rules }).map((i) => i.code);
const edit = <T>(v: T, change: (c: T) => void): T => {
  const c = structuredClone(v);
  change(c);
  return c;
};

describe("los dos vehículos de ejemplo", () => {
  it.each([VEHICLE_HOLD, VEHICLE_RACK])("$name: legal justo en su coste", (v) => {
    expect(validateVehicle(v, EXAMPLE_CATALOG, { budgetCredits: EXAMPLE_TOTALS.costCredits })).toEqual([]);
  });

  it("pesan y cuestan lo mismo; sólo cambia la zona", () => {
    const [a, b] = [VEHICLE_HOLD, VEHICLE_RACK].map((v) => vehicleLedger(v, EXAMPLE_CATALOG));
    for (const l of [a, b]) {
      expect(mgToKg(l.massMg)).toBe(EXAMPLE_TOTALS.massKg);
      expect(l.costCredits).toBe(EXAMPLE_TOTALS.costCredits);
      expect(Object.values(l.massByZoneMg).reduce((x, y) => x + y)).toBe(l.massMg);
    }
    // El bidón (5 kg) y sus 50 L (40 kg) pasan del centro a detrás.
    expect(mgToKg(a.massByZoneMg.center - b.massByZoneMg.center)).toBe(45);
    expect(mgToKg(b.massByZoneMg.rear - a.massByZoneMg.rear)).toBe(45);
  });

  it("cada recipiente y cada contenido salen en una sola línea", () => {
    const { lines } = vehicleLedger(VEHICLE_RACK, EXAMPLE_CATALOG);
    const keys = lines.map((l) => `${l.kind === "content"}:${l.instanceId}`);
    expect(new Set(keys).size).toBe(lines.length);
    expect(lines.length).toBe(1 + VEHICLE_RACK.modules.length + 1 + VEHICLE_RACK.stock.length);
  });

  it("el cargador pesa y cuesta igual como existencias que como munición del arma", () => {
    const classic = edit(VEHICLE_HOLD, (c) => {
      c.modules.find((m) => m.instanceId === "cannon")!.ammo = "ammo.ap@1";
      c.stock = c.stock.filter((s) => s.container !== "magazine");
    });
    expect(codes(classic)).toEqual([]);
    const [a, b] = [VEHICLE_HOLD, classic].map((v) => vehicleLedger(v, EXAMPLE_CATALOG));
    expect([b.massMg, b.costCredits]).toEqual([a.massMg, a.costCredits]);
  });
});

describe("la munición del arma no suplanta a una pieza (revisión de J)", () => {
  it("un depósito llamado como la ranura de la munición conserva su zona", () => {
    const named = (tank: string) =>
      edit(VEHICLE_HOLD, (c) => {
        c.modules.find((m) => m.instanceId === "cannon")!.ammo = "ammo.ap@1";
        c.stock = c.stock.filter((s) => s.container !== "magazine");
        const entry = c.modules.find((m) => m.instanceId === "tank")!;
        entry.instanceId = tank;
        c.stock.find((s) => s.container === "tank")!.container = tank;
        // Delante del cañón, como en el caso del revisor.
        c.modules = [entry, ...c.modules.filter((m) => m !== entry)];
      });
    const [plain, clash] = ["tank", "turret_main_ammo"].map((id) => named(id));
    expect(codes(clash)).toEqual([]);
    const [a, b] = [plain, clash].map((v) => vehicleLedger(v, EXAMPLE_CATALOG));
    expect(b.massByZoneMg).toEqual(a.massByZoneMg);
    expect(mgToKg(b.massByZoneMg.left)).toBe(35 + 80);
    const ids = b.lines.filter((l) => l.kind !== "content" && l.instanceId !== null).map((l) => l.instanceId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("ningún dato de más desactiva los límites (revisión de J)", () => {
  const heavy = edit(
    VEHICLE_HOLD,
    (c) => void c.modules.push({ instanceId: "armor_rear", slot: "armor_rear", moduleId: "armor.steel_rear@1" }),
  );
  it.each(["nope@1", "radio.short@1", "ammo.ap@1"])(
    "`ammo: %s` en la radio es un error y el resto se cuenta",
    (ammo) => {
      const on = (v: VehicleConfig) =>
        edit(v, (c) => void (c.modules.find((m) => m.moduleId === "radio.short@1")!.ammo = ammo));
      expect(codes(on(VEHICLE_HOLD))).toEqual(["ammo_not_applicable"]);
      expect(codes(on(heavy)).sort()).toEqual(["ammo_not_applicable", "mass_exceeded"]);
      expect(codes(on(VEHICLE_HOLD), EXAMPLE_CATALOG, { budgetCredits: 1 })).toContain("budget_exceeded");
    },
  );

  it("un chasis puesto como pieza también pesa y cuesta", () => {
    const twice = edit(VEHICLE_HOLD, (c) => void (c.modules[0].moduleId = c.chassis));
    expect(codes(twice)).toEqual(
      expect.arrayContaining(["slot_type_mismatch", "mass_exceeded", "structural_mass_exceeded"]),
    );
  });

  it("una pieza desconocida tampoco", () => {
    const unknown = edit(heavy, (c) => void (c.modules.find((m) => m.instanceId === "radio")!.moduleId = "radio.x@1"));
    expect(codes(unknown, EXAMPLE_CATALOG, { budgetCredits: 1 })).toEqual(
      expect.arrayContaining(["unknown_slot", "mass_exceeded", "budget_exceeded"]),
    );
  });
});

describe("rechazos con código estable", () => {
  it.each(REJECTED_VEHICLES)("$name → $code", ({ config, rules, code }) => {
    expect(validateVehicle(config, EXAMPLE_CATALOG, rules).map((i) => i.code)).toEqual([code]);
  });

  it("masa estructural: justo en el límite vale; un gramo menos, no", () => {
    const limit = (kg: number) => edit(EXAMPLE_CATALOG, (c) => void (c.chassis[0].structuralMaxMassKg = kg));
    expect(codes(VEHICLE_HOLD, limit(EXAMPLE_TOTALS.massKg))).toEqual([]);
    expect(codes(VEHICLE_HOLD, limit(EXAMPLE_TOTALS.massKg - 0.001))).toEqual(["structural_mass_exceeded"]);
  });

  it("la zona exterior tiene que estar autorizada por el chasis", () => {
    const closed = edit(
      EXAMPLE_CATALOG,
      (c) => void delete c.chassis[0].zones.find((z) => z.zone === "rear")!.externalLoad,
    );
    expect(codes(VEHICLE_RACK, closed)).toEqual(["zone_not_allowed"]);
  });

  it("un soporte exterior no vale en una ranura interior, aunque la zona admita carga: esquivaría el estorbo", () => {
    const inside = edit(
      EXAMPLE_CATALOG,
      (c) => void (c.chassis[0].slots.find((s) => s.id === "rack_rear")!.exposure = "internal"),
    );
    expect(codes(VEHICLE_RACK, inside)).toEqual(["zone_not_allowed"]);
  });

  it("masa del soporte y volumen de la zona: en el límite vale; por encima, no", () => {
    const rack = (kg: number) =>
      edit(
        EXAMPLE_CATALOG,
        (c) => void (c.components.find((d) => d.id === "storage.trial_rack")!.carrier!.maxMassKg = kg),
      );
    expect(codes(VEHICLE_RACK, rack(45))).toEqual([]);
    expect(codes(VEHICLE_RACK, rack(44.999))).toEqual(["carrier_mass_exceeded"]);
    const zone = (ml: number) =>
      edit(
        EXAMPLE_CATALOG,
        (c) => void (c.chassis[0].zones.find((z) => z.zone === "rear")!.externalLoad!.maxVolumeMl = ml),
      );
    expect(codes(VEHICLE_RACK, zone(60_000))).toEqual([]);
    expect(codes(VEHICLE_RACK, zone(59_999))).toEqual(["volume_exceeded"]);
  });

  it("monturas: destino inexistente, pieza que no es arma ni sensor, y más de las que admite", () => {
    const link = (id: string, to: string) =>
      edit(VEHICLE_HOLD, (c) => void (c.modules.find((m) => m.instanceId === id)!.linkedTo = to));
    expect(codes(link("cannon", "tank"))).toEqual(["mount_link_invalid"]);
    expect(codes(link("radio", "ring"))).toEqual(["mount_link_invalid"]);
    expect(codes(link("radar_front", "ring"))).toEqual([]);
    const three = edit(link("radar_front", "ring"), (c) => {
      c.modules.find((m) => m.instanceId === "radar_rear")!.linkedTo = "ring";
    });
    expect(codes(three)).toEqual(["mount_link_invalid"]);
  });

  it("recipientes: recurso ajeno, dos contenidos en uno, soporte que no lo es e identificador repetido", () => {
    const stock = (change: (s: VehicleConfig["stock"]) => void) => edit(VEHICLE_HOLD, (c) => change(c.stock));
    expect(codes(stock((s) => void (s[3].resourceRef = "fuel.trial_diesel@1")))).toEqual(["container_incompatible"]);
    expect(codes(stock((s) => void s.push({ ...s[0], units: 1 })))).toEqual(["container_incompatible"]);
    expect(codes(stock((s) => void (s[0].units = 120_001)))).toEqual(["volume_exceeded"]);
    expect(codes(edit(VEHICLE_HOLD, (c) => void (c.carried[0].carrier = "radio")))).toContain("container_incompatible");
    expect(codes(edit(VEHICLE_HOLD, (c) => void (c.modules[3].instanceId = "radar_front")))).toContain(
      "duplicate_instance",
    );
  });

  it("un arma sin disparos en un recipiente que la alimente no es legal", () => {
    const empty = edit(VEHICLE_HOLD, (c) => void (c.stock = c.stock.filter((s) => s.container !== "magazine")));
    expect(codes(empty)).toEqual(["incompatible_ammo"]);
  });

  it("otra versión del catálogo se rechaza", () => {
    expect(codes({ ...VEHICLE_HOLD, catalogVersion: "mvp@1" })).toEqual(["catalog_version_mismatch"]);
  });

  it.each([
    null,
    [],
    {},
    { ...VEHICLE_HOLD, modules: [null] },
    { ...VEHICLE_HOLD, stock: undefined },
    { ...VEHICLE_HOLD, chassis: 3 },
  ])("forma equivocada %#: rechazo sin lanzar", (bad) => {
    expect(codes(bad as unknown as VehicleConfig)).toEqual(["malformed_config"]);
  });

  it("basura en la configuración es un rechazo, no una excepción", () => {
    const junk = edit(VEHICLE_HOLD, (c) => {
      c.modules[0].moduleId = "__proto__@1";
      c.modules[1].instanceId = "__proto__";
      c.carried[0].containerRef = "constructor@1";
      c.stock[0].resourceRef = "toString@1";
    });
    expect(codes(junk)).toEqual(
      expect.arrayContaining(["invalid_instance", "unknown_slot", "unknown_container", "unknown_resource"]),
    );
  });
});

describe("validateCatalog", () => {
  const part = (c: VehicleCatalog, id: string) => c.components.find((d) => d.id === id)!;
  const tank = "storage.trial_tank";
  const generator = "power.trial_generator";

  it("el catálogo de ejemplo y el actual son coherentes", () => {
    expect(validateCatalog(EXAMPLE_CATALOG)).toEqual([]);
    expect(validateCatalog(catalogFromModules(CATALOG_VERSION, loadCatalog()))).toEqual([]);
  });

  it("un catálogo clásico no admite bloques nuevos, así que no sirve para colar energía gratis", () => {
    const disguised = edit(EXAMPLE_CATALOG, (c) => void (c.model = "classic"));
    expect(new Set(validateCatalog(disguised).map((i) => i.code))).toEqual(new Set(["inconsistent"]));
  });

  it.each<[string, (c: VehicleCatalog) => unknown]>([
    ["terrains", (c) => (c.terrains = structuredClone(EXAMPLE_CATALOG.terrains))],
    ["driveRole", (c) => (c.components.find((d) => d.category === "movement")!.driveRole = "left")],
    ["penetration", (c) => (c.components.find((d) => d.category === "ammo")!.penetration = 0.1)],
  ])("el catálogo clásico de hoy, con %s, deja de valer", (field, change) => {
    const classic = edit(catalogFromModules(CATALOG_VERSION, loadCatalog()), change);
    expect(validateCatalog(classic).map((i) => [i.code, i.field])).toEqual([["inconsistent", field]]);
  });

  it.each<[string, (c: VehicleCatalog) => unknown, string]>([
    ["masa unitaria negativa", (c) => (c.resources[0].massMgPerUnit = -800), "invalid_number massMgPerUnit"],
    ["masa unitaria con decimales", (c) => (c.resources[0].massMgPerUnit = 0.8), "invalid_number massMgPerUnit"],
    ["volumen unitario cero", (c) => (c.resources[0].volumeMlPerUnit = 0), "invalid_number volumeMlPerUnit"],
    [
      "recuperar más de lo que había",
      (c) => (c.resources[0].recoverablePermille = 1001),
      "invalid_number recoverablePermille",
    ],
    ["manipulación instantánea", (c) => (c.resources[0].handling.ticks = 0), "invalid_number handling"],
    ["lote de coste vacío", (c) => (c.resources[0].cost.units = 0), "invalid_number cost"],
    ["munición sin ficha", (c) => (c.resources[1].ammoRef = "ammo.nada@1"), "unknown_ref ammoRef"],
    ["combustible con ficha de munición", (c) => (c.resources[0].ammoRef = "ammo.ap@1"), "inconsistent ammoRef"],
    ["bidón de 50 L que ocupa 1 ml", (c) => (c.containers[0].outerVolumeMl = 1), "inconsistent outerVolumeMl"],
    ["bidón sin tiempo", (c) => delete c.containers[0].handlingTicks, "invalid_number handlingTicks"],
    ["masa de pieza negativa", (c) => (part(c, tank).massKg = -1), "invalid_number massKg"],
    [
      "depósito de algo inexistente",
      (c) => part(c, tank).container!.acceptsResources.push("fuel.x"),
      "unknown_ref container.acceptsResources",
    ],
    [
      "soporte de algo inexistente",
      (c) => part(c, "storage.trial_rack").carrier!.acceptsContainers.push("can.x"),
      "unknown_ref carrier.acceptsContainers",
    ],
    [
      "consumo con decimales",
      (c) => (part(c, "movement.trial_tracks_fuel").fuelUse!.unitsPerSecond = 0.5),
      "invalid_number fuelUse.unitsPerSecond",
    ],
    [
      "kit que gasta combustible",
      (c) => (part(c, "repair.trial_kit").repairKit!.resource = "fuel.trial_diesel"),
      "unknown_ref repairKit.resource",
    ],
    [
      "montura de más de una vuelta",
      (c) => (part(c, "mount.trial_ring").mount = { turretRateRads: 1, turretArcRad: 7, maxLinked: 2 }),
      "invalid_number mount.turretArcRad",
    ],
    ["generación sin combustible", (c) => delete part(c, generator).converter, "free_energy generationEUs"],
    [
      "rendimiento de más del 100 %",
      (c) => (part(c, generator).converter!.efficiencyPermille = 1001),
      "invalid_number converter.efficiencyPermille",
    ],
    [
      "generador que gasta repuestos",
      (c) => (part(c, generator).converter!.resource = "parts.trial_universal"),
      "unknown_ref converter.resource",
    ],
    ["capacidad sin potencia declarada", (c) => delete part(c, generator).battery, "inconsistent battery"],
    ["mínimo mayor que el consumo", (c) => (part(c, "sensor.radar").power!.minEUs = 6), "invalid_number power.minEUs"],
    [
      "prioridad fuera de rango",
      (c) => (part(c, "sensor.radar").power!.priority = 10),
      "invalid_number power.priority",
    ],
    [
      "potencia más fina que una milésima",
      (c) => (part(c, "sensor.radar").power!.passiveEUs = 0.0005),
      "invalid_number power.passiveEUs",
    ],
    [
      "calor que nunca vuelve al servicio",
      (c) =>
        (part(c, "weapon.cannon").heat = { milliPerEU: 1, coolMilliPerTick: 1, shutdownMilli: 50, restartMilli: 50 }),
      "invalid_number heat",
    ],
    ["ficha repetida", (c) => c.components.push(c.components[0]), "duplicate_ref id"],
    [
      "estorbo a una ranura inexistente",
      (c) => (c.chassis[0].slots = c.chassis[0].slots.filter((s) => s.id !== "sensor_b")),
      "unknown_ref zones.rear.obstructions",
    ],
    [
      "chasis más pesado que su máximo",
      (c) => (c.chassis[0].structuralMaxMassKg = 1499),
      "inconsistent structuralMaxMassKg",
    ],
    ["sin masa máxima", (c) => delete c.chassis[0].structuralMaxMassKg, "invalid_number structuralMaxMassKg"],
    ["sin lista de recursos", (c) => delete c.resources, "malformed resources"],
  ])("%s", (_, change, expected) => {
    const catalog = edit(EXAMPLE_CATALOG, (c) => void change(c));
    expect(validateCatalog(catalog).map((i) => `${i.code} ${i.field}`)).toEqual([expected]);
    // Y ningún vehículo vale con él, sin lanzar.
    expect(codes(VEHICLE_HOLD, catalog)).toEqual(["catalog_invalid"]);
  });
});

describe("unidades", () => {
  it("las existencias son enteros ≥ 0", () => {
    expect([0, 1, 50_000].every(isUnits)).toBe(true);
    for (const bad of [-1, -0, 0.5, NaN, Infinity, 2 ** 53, "1", null]) {
      expect(isUnits(bad)).toBe(false);
      expect(() => assertUnits(bad, "x")).toThrow(expect.objectContaining({ code: "invalid_units" }));
    }
  });
  it("conversiones exactas o error", () => {
    expect(kgToMg(0.8)).toBe(800_000);
    expect(secondsToTicks(0.2)).toBe(6);
    expect(() => secondsToTicks(0.05)).toThrow("ticks");
  });
});

describe("compatibilidad con el catálogo y los vehículos actuales", () => {
  const defs = loadCatalog();
  const legacy = catalogFromModules(CATALOG_VERSION, defs);

  it.each(Object.entries(ARCHETYPES))("%s: la ficha del motor es la de su golden existente", (name, loadout) => {
    const golden = JSON.parse(
      readFileSync(new URL(`../module-catalog/resolve/golden/${name}.json`, import.meta.url), "utf8"),
    );
    const config = fromLoadout(loadout);
    expect(resolveVehicle(config, defs)).toEqual(golden);
    const ledger = vehicleLedger(config, legacy);
    expect(mgToKg(ledger.massMg)).toBe(golden.massKg);
    expect(ledger.costCredits).toBe(loadoutCostCredits(loadout, defs));
  });

  it.each(Object.entries(ARCHETYPES))(
    "%s: mismo veredicto que el validador actual, también al pasarse",
    (_, loadout) => {
      const cost = loadoutCostCredits(loadout, defs);
      for (const budget of [1000, cost, cost - 1, 500]) {
        const now = validateLoadout(loadout, defs, budget).map((v) => v.code);
        expect(codes(fromLoadout(loadout), legacy, { budgetCredits: budget }).sort()).toEqual(now.sort());
      }
    },
  );

  it("todas las ranuras actuales sirven como identificador de instancia", () => {
    for (const s of defs.flatMap((d) => d.slots ?? [])) expect(s.id).toMatch(INSTANCE_ID_PATTERN);
  });

  it("nada de ensayo se ha colado en el catálogo real", () => {
    expect(defs.filter((d) => d.id.includes("trial"))).toEqual([]);
  });
});

describe("tanda 2 · tren por partes, firmas, sensores, penetración y terrenos", () => {
  const swap = (slot: string, moduleId: string) =>
    edit(VEHICLE_SPLIT, (c) => void (c.modules.find((m) => m.slot === slot)!.moduleId = moduleId));

  it("el vehículo con el tren por partes es legal y pesa y cuesta como los otros", () => {
    const rules = { budgetCredits: EXAMPLE_TOTALS.costCredits };
    expect(validateVehicle(VEHICLE_SPLIT, EXAMPLE_CATALOG, rules)).toEqual([]);
    expect(mgToKg(vehicleLedger(VEHICLE_SPLIT, EXAMPLE_CATALOG).massMg)).toBe(EXAMPLE_TOTALS.massKg);
  });

  it("o las cinco, una de cada y cada lado en el suyo, o una que lo hace todo", () => {
    for (const bad of [
      swap("drive_engine", "movement.tracks@1"),
      swap("drive_steering", "movement.trial_transmission@1"),
      edit(VEHICLE_SPLIT, (c) => {
        const [l, r] = ["drive_left", "drive_right"].map((s) => c.modules.find((m) => m.slot === s)!);
        [l.slot, r.slot] = [r.slot, l.slot];
      }),
    ]) {
      expect(codes(bad)).toContain("drive_incomplete");
    }
  });

  it.each(["movement.tracks@1", "movement.trial_engine@1"])("ni las cinco y además %s", (moduleId) => {
    const wider = edit(EXAMPLE_CATALOG, (c) => {
      const split = c.chassis.find((x) => x.id === "chassis.trial_split")!;
      split.slots.push({ ...structuredClone(split.slots[0]), id: "drive_extra" });
    });
    const both = edit(
      VEHICLE_SPLIT,
      (c) => void c.modules.push({ instanceId: "extra", slot: "drive_extra", moduleId }),
    );
    expect(
      validateVehicle(both, wider, { budgetCredits: null }).filter((i) => i.code === "drive_incomplete"),
    ).toHaveLength(1);
  });

  const part = (c: VehicleCatalog, id: string) => c.components.find((d) => d.id === id)!;
  it.each<[string, string, (c: VehicleCatalog) => void]>([
    ["inconsistent", "driveRole", (c) => void (part(c, "radio.short").driveRole = "left")],
    ["inconsistent", "maxSpeedMs", (c) => void (part(c, "movement.trial_left").maxSpeedMs = 9)],
    ["invalid_number", "turnRateRads", (c) => void delete part(c, "movement.trial_engine").turnRateRads],
    [
      "inconsistent",
      "fuelUse",
      (c) => void (part(c, "movement.trial_left").fuelUse = { resource: "fuel.trial_diesel", unitsPerSecond: 1 }),
    ],
    ["inconsistent", "penetration", (c) => void (part(c, "weapon.cannon").penetration = 0.1)],
    ["invalid_number", "penetration", (c) => void (part(c, "ammo.ap").penetration = 1.01)],
    ["invalid_number", "penetration", (c) => void (part(c, "ammo.ap").penetration = -0.1)],
    ["invalid_number", "signature.radar", (c) => void (c.chassis[0].signature = { radar: 10.5 })],
    ["invalid_number", "signature.thermal", (c) => void (c.containers[0].signature = { thermal: 11 })],
    ["invalid_number", "signature.thermal", (c) => void (part(c, "radio.short").signature = { thermal: 11 })],
    ["invalid_number", "signature.radar", (c) => void (c.resources[0].signature = { radar: 11 })],
    ["inconsistent", "sensorType", (c) => void delete part(c, "sensor.trial_camera").sensorType],
    ["invalid_number", "rangeM", (c) => void (part(c, "sensor.trial_camera").rangeM = 0)],
    ["invalid_number", "fovRad", (c) => void (part(c, "sensor.trial_camera").fovRad = 7)],
    ["invalid_number", "gripPermille", (c) => void (c.terrains![0].gripPermille = 0)],
    ["invalid_number", "gripPermille", (c) => void (c.terrains![0].gripPermille = 1001)],
    ["invalid_number", "noisePermille", (c) => void (c.terrains![0].noisePermille = -1)],
    ["invalid_number", "noisePermille", (c) => void (c.terrains![0].noisePermille = 10_001)],
    ["invalid_number", "dragPermille", (c) => void (c.terrains![0].dragPermille = -1)],
    ["invalid_number", "dragPermille", (c) => void (c.terrains![0].dragPermille = 1001)],
    ["invalid_number", "fuelPermille", (c) => void (c.terrains![0].fuelPermille = 1.5)],
    [
      "inconsistent",
      "zones.center.obstructions",
      (c) => {
        const zones = c.chassis[0].zones;
        const load = structuredClone(zones.find((z) => z.externalLoad)!.externalLoad!);
        load.obstructions = [{ kind: "blocks_sensor", slot: c.chassis[0].slots[0].id }];
        zones.find((z) => z.zone === "center")!.externalLoad = load;
      },
    ],
    ["duplicate_ref", "id", (c) => void c.terrains!.push(c.terrains![0])],
  ])("catálogo: %s %s", (code, field, change) => {
    expect(validateCatalog(edit(EXAMPLE_CATALOG, change)).map((i) => [i.code, i.field])).toEqual([[code, field]]);
  });

  it("en el centro, lo que no depende de una dirección sí vale", () => {
    const load = edit(EXAMPLE_CATALOG, (c) => {
      const zones = c.chassis[0].zones;
      const { id: slot } = c.chassis[0].slots[0];
      zones.find((z) => z.zone === "center")!.externalLoad = {
        ...structuredClone(zones.find((z) => z.externalLoad)!.externalLoad!),
        obstructions: [
          { kind: "disables", slot },
          { kind: "limits_arc", slot, arcRad: 1 },
        ],
      };
    });
    expect(validateCatalog(load)).toEqual([]);
  });
});
