/** Lo que recibe el motor en una batalla de ensayo: completo, en orden fijo y rechazado entero si algo no cuadra. */
import { describe, expect, it } from "vitest";
import { canonicalHashInput } from "../competition/contracts.js";
import { battleSystemsInput, battleSystemsProblem, vehicleSpecOf } from "./battle-input.js";
import type { VehicleConfig } from "./catalog.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import { validateVehicle } from "./validate.js";

const input = () =>
  battleSystemsInput(EXAMPLE_CATALOG, [
    { botId: "b", config: VEHICLE_RACK },
    { botId: "a", config: VEHICLE_HOLD },
  ]);

describe("entrada del motor", () => {
  it("[ENT_ORDEN] un vehículo por bot, en orden de bot, y sobrevive a pasar por JSON", () => {
    const made = input();
    expect(made.vehicles.map((v) => v.botId)).toEqual(["a", "b"]);
    const back = JSON.parse(JSON.stringify(made));
    expect(canonicalHashInput(back)).toBe(canonicalHashInput(made));
    expect(battleSystemsProblem(back, ["b", "a"])).toBeNull();
  });

  it.each<[string, unknown, string[]]>([
    ["nada", null, ["a", "b"]],
    ["otro esquema", { ...input(), schema: 2 }, ["a", "b"]],
    ["sin vehículos", { ...input(), vehicles: [] }, []],
    ["vehículos que no son una lista", { ...input(), vehicles: {} }, ["a", "b"]],
    ["una entrada vacía", { ...input(), vehicles: [null, null] }, ["a", "b"]],
    ["falta un bot", input(), ["a", "b", "c"]],
    ["otro bot", input(), ["a", "c"]],
    ["desordenado", { ...input(), vehicles: [...input().vehicles].reverse() }, ["a", "b"]],
    ["repetido", { ...input(), vehicles: [input().vehicles[0], input().vehicles[0]] }, ["a", "b"]],
    ["un campo de más", { ...input(), x: 1 }, ["a", "b"]],
    [
      "un campo de más en un vehículo",
      { ...input(), vehicles: input().vehicles.map((v) => ({ ...v, y: 2 })) },
      ["a", "b"],
    ],
    ["sin catálogo", { ...input(), catalog: undefined }, ["a", "b"]],
    ["otro catálogo", { ...input(), catalog: { ...EXAMPLE_CATALOG, version: "otro" } }, ["a", "b"]],
  ])("[ENT_RECHAZO] no se juega con %s", (_why, bad, bots) => {
    expect(battleSystemsProblem(bad, bots)).toEqual(expect.any(String));
  });

  it("[ENT_MONTURA] el arma gira con la montura a la que va vinculada; suelta, no gira", () => {
    const ring = EXAMPLE_CATALOG.components.find((c) => c.id === "mount.trial_ring")!.mount!;
    const spec = vehicleSpecOf(VEHICLE_HOLD, EXAMPLE_CATALOG);
    expect(spec.turretMounts!.turret_main).toEqual({
      turretRateRads: ring.turretRateRads,
      turretArcRad: ring.turretArcRad,
    });
    expect(spec.modules.map((m) => m.slot)).toEqual(VEHICLE_HOLD.modules.map((m) => m.slot));
    const loose: VehicleConfig = structuredClone(VEHICLE_HOLD);
    delete loose.modules.find((m) => m.linkedTo)!.linkedTo;
    expect(vehicleSpecOf(loose, EXAMPLE_CATALOG).turretMounts!.turret_main).toBeUndefined();
  });
});

describe("[ARMA_SIN_ENERGIA] un arma que no podría disparar nunca se rechaza", () => {
  // Cañón: 12 EU por disparo × 30 ticks + 1,5 EU/s de consumo. El generador aporta además lo que genera.
  const generator = EXAMPLE_CATALOG.components.find((c) => c.id === "power.trial_generator")!;
  const limit = 12 * 30 + 1.5 - generator.generationEUs!;
  it.each([
    [limit, []],
    [limit - 0.001, ["weapon_underpowered"]],
    [20, ["weapon_underpowered"]],
  ])("descarga de %s EU/s", (maxDischargeEUs, expected) => {
    const catalog = structuredClone(EXAMPLE_CATALOG);
    catalog.components.find((c) => c.id === generator.id)!.battery!.maxDischargeEUs = maxDischargeEUs;
    expect(validateVehicle(VEHICLE_HOLD, catalog, { budgetCredits: null }).map((i) => i.code)).toEqual(expected);
  });
});

describe("[REF_UNICA] una ficha sólo se nombra de una forma", () => {
  const edits: [string, (c: VehicleConfig, v: string) => void][] = [
    ["chasis", (c, v) => void (c.chassis = c.chassis.replace("@1", v))],
    ["pieza", (c, v) => void (c.modules[0].moduleId = c.modules[0].moduleId.replace("@1", v))],
    ["munición", (c, v) => void (c.modules.find((m) => m.slot === "turret_main")!.ammo = `ammo.ap${v}`)],
    ["recipiente", (c, v) => void (c.carried[0].containerRef = c.carried[0].containerRef.replace("@1", v))],
    ["recurso", (c, v) => void (c.stock[0].resourceRef = c.stock[0].resourceRef.replace("@1", v))],
  ];
  for (const [what, edit] of edits) {
    it.each(["@01", "@1.0", "@+1", "@ 1", "@1e0", "@0", "", "@1@1"])(`${what} con «%s»`, (v) => {
      const config = structuredClone(VEHICLE_HOLD) as VehicleConfig;
      edit(config, v);
      expect(validateVehicle(config, EXAMPLE_CATALOG, { budgetCredits: null }).map((i) => i.code)).toEqual([
        "malformed_config",
      ]);
    });
  }
});

describe("terreno de la batalla", () => {
  const mud = { terrain: "terrain.trial_mud@1", min: { x: 0, y: 0 }, max: { x: 10, y: 5 } };
  const withTerrain = (terrain: unknown) => battleSystemsProblem({ ...input(), terrain }, ["a", "b"]);

  it("va en la copia, y sin él no aparece ni el campo", () => {
    const vehicles = input().vehicles;
    expect(battleSystemsInput(EXAMPLE_CATALOG, vehicles, [mud]).terrain).toEqual([mud]);
    expect(Object.keys(input())).toEqual(["schema", "catalog", "vehicles"]);
  });

  it.each<[string, unknown]>([
    ["terreno que no existe", [{ ...mud, terrain: "terrain.trial_ice@1" }]],
    ["rectángulo vacío", [{ ...mud, max: { x: 0, y: 5 } }]],
    ["sin altura", [{ ...mud, max: { x: 10, y: 0 } }]],
    ["al revés", [{ ...mud, max: { x: 10, y: -5 } }]],
    ["número no finito", [{ ...mud, max: { x: Infinity, y: 5 } }]],
    ["campo de más", [{ ...mud, z: 1 }]],
    ["no es una lista", mud],
    ["nada", null],
    ["demasiadas", Array(65).fill(mud)],
  ])("rechaza: %s", (_, terrain) => {
    expect(withTerrain([mud])).toBeNull();
    expect(withTerrain(terrain)).toMatch(/terreno|zona/);
  });
});
