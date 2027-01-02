/** Estaciones y valores de ejemplo para la carga en la batalla. Dueño: equipo J. Todos los números son de ENSAYO. */
import type { SupplyRules } from "../exchange.js";
import type { StationDef } from "../stations.js";
import { FUEL_REF, PARTS_REF } from "./inventory.js";

export const EXAMPLE_TEAMS = ["red", "blue"] as const;
export const EXAMPLE_SUPPLY_RULES: SupplyRules = { reachM: 6, proposalTicks: 150, wreckTicks: 1800, maxWrecks: 8 };

/** Una de cada tipo: neutral y pública, exclusiva y oculta, capturable y con baliza. */
export const EXAMPLE_STATIONS: readonly StationDef[] = [
  {
    id: "posta",
    position: { x: 60, y: 40 },
    radiusM: 6,
    access: { kind: "neutral" },
    visibility: { kind: "public" },
    maxConcurrent: 2,
    stores: [
      { id: "tanque", resource: FUEL_REF, units: 30_000, capacityMl: 200_000, take: true, put: true },
      { id: "estante", resource: PARTS_REF, units: 1, capacityMl: 50_000, take: true, put: false },
    ],
    yard: {
      accepts: ["can.trial_jerry"],
      maxMassKg: 1000,
      capacityMl: 1_000_000,
      take: true,
      put: true,
      containers: [{ id: "bidon", containerRef: "can.trial_jerry@1", resource: FUEL_REF, units: 50_000 }],
    },
  },
  {
    id: "polvorin",
    position: { x: 10, y: 10 },
    radiusM: 5,
    access: { kind: "exclusive", team: "red" },
    visibility: { kind: "hidden" },
    maxConcurrent: 1,
    stores: [{ id: "tanque", resource: FUEL_REF, units: 80_000, capacityMl: 100_000, take: true, put: false }],
  },
  {
    id: "cruce",
    position: { x: 100, y: 10 },
    radiusM: 8,
    access: { kind: "capturable", captureTicks: 90 },
    visibility: { kind: "beacon", signature: { emissions: 1 } },
    maxConcurrent: 1,
    stores: [{ id: "tanque", resource: FUEL_REF, units: 60_000, capacityMl: 100_000, take: true, put: true }],
  },
];
