/** Contrato de los bloques 26 y 27 · vehículos de ejemplo, rechazos, unidades y compatibilidad con lo actual. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadCatalog, CATALOG_VERSION } from "../module-catalog/loadCatalog.js";
import { ARCHETYPES } from "../module-catalog/resolve/archetypes.js";
import { resolveVehicle } from "../module-catalog/resolve/index.js";
import { loadoutCostCredits, validateLoadout } from "../module-catalog/validator/index.js";
import { fromLoadout, type VehicleCatalog, type VehicleConfig } from "./catalog.js";
import { EXAMPLE_CATALOG, EXAMPLE_TOTALS, REJECTED_VEHICLES, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import { assertUnits, INSTANCE_ID_PATTERN, isUnits, kgToMg, mgToKg, secondsToTicks } from "./units.js";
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
