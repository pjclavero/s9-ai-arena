/**
 * Inventarios de ejemplo sobre los dos vehículos comunes. Dueño: equipo J. Números de ENSAYO.
 * `alfa` lleva el bidón en la bodega y `bravo` fuera; `posta` es una estación.
 */
import {
  createInventory,
  vehicleHolder,
  type ContainerState,
  type HolderState,
  type InventoryRules,
} from "../inventory.js";
import { kgToMg } from "../units.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./vehicles.js";

export const FUEL_REF = "fuel.trial_diesel@1";
export const PARTS_REF = "parts.trial_universal@1";

export const exampleInventoryRules: InventoryRules = { resources: EXAMPLE_CATALOG.resources, seed: "ensayo" };

export const exampleHolder = (id: "alfa" | "bravo"): HolderState =>
  vehicleHolder(EXAMPLE_CATALOG, id === "alfa" ? VEHICLE_HOLD : VEHICLE_RACK, id);

/** Estación con 30 L, UNA pieza de repuesto y un bidón lleno. Por defecto nada de ella alimenta a un vehículo. */
export function exampleStation(): HolderState {
  const jerry = EXAMPLE_CATALOG.containers[0];
  const shelf = (id: string, over: Partial<ContainerState>): ContainerState => ({
    id,
    zone: "center",
    portable: null,
    acceptsResources: ["fuel.trial_diesel"],
    capacityMl: 500_000,
    feeds: false,
    resource: FUEL_REF,
    units: 30_000,
    ...over,
  });
  const size = { massMg: kgToMg(jerry.massKg), outerVolumeMl: jerry.outerVolumeMl, handlingTicks: jerry.handlingTicks };
  const room = { maxMassMg: kgToMg(1000), capacityMl: 1_000_000 };
  return {
    id: "posta",
    kind: "station",
    destroyed: false,
    fixed: [],
    maxMassMg: null,
    maxConcurrent: 2,
    parts: [],
    externalLimits: [],
    carriers: [{ id: "patio", zone: "center", exposure: "internal", acceptsContainers: [jerry.id], ...room }],
    containers: [
      shelf("bidon", {
        ...jerry.container,
        units: 50_000,
        portable: { ref: "can.trial_jerry@1", carrier: "patio", ...size },
      }),
      shelf("estante", { acceptsResources: ["parts.trial_universal"], resource: PARTS_REF, units: 1 }),
      shelf("tanque", {}),
    ],
  };
}

/** Punto de partida común: cada bot con 100 L en un depósito de 120 L, 20 repuestos, 40 disparos y su bidón. */
export const exampleInventory = () =>
  createInventory(exampleInventoryRules, [exampleHolder("alfa"), exampleHolder("bravo"), exampleStation()]);

/** Lo que NO puede empezar una batalla y por qué. */
export const REJECTED_HOLDERS: readonly { why: string; code: string; holder: HolderState }[] = (() => {
  const edit = (f: (h: HolderState, tank: ContainerState) => void) => {
    const h = exampleHolder("alfa");
    f(
      h,
      h.containers.find((c) => c.id === "tank")!,
    );
    return h;
  };
  return [
    { why: "un mililitro más de lo que cabe", code: "container_full", holder: edit((_, t) => (t.units = 120_001)) },
    { why: "medio mililitro", code: "invalid_units", holder: edit((_, t) => (t.units = 0.5)) },
    { why: "un miligramo sobre el máximo", code: "mass_limit", holder: edit((h) => (h.maxMassMg = kgToMg(3370) - 1)) },
    { why: "repuestos en el depósito", code: "incompatible", holder: edit((_, t) => (t.resource = PARTS_REF)) },
    { why: "recurso sin ficha", code: "unknown_resource", holder: edit((_, t) => (t.resource = "x@1")) },
    { why: "identificador repetido", code: "id_taken", holder: edit((_, t) => (t.id = "magazine")) },
    { why: "identificador de una pieza", code: "id_taken", holder: edit((_, t) => (t.id = "cannon")) },
    { why: "identificador mal escrito", code: "invalid_id", holder: edit((_, t) => (t.id = "JERRY 1")) },
    { why: "dos operaciones a la vez", code: "invalid_op", holder: edit((h) => (h.maxConcurrent = 2)) },
    { why: "nombre reservado al motor", code: "invalid_id", holder: edit((h) => (h.id = "engine")) },
  ];
})();
