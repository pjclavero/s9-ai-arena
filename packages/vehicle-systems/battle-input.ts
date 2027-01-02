/**
 * Bloques 26 y 27 · Lo que recibe el motor en una batalla con el catálogo de ensayo. Dueño: equipo H.
 *
 * Es UN solo dato por batalla, `BattleConfig.systems`: el catálogo y la configuración de cada bot, congelados al crear la
 * práctica. Ausente = la batalla de siempre. Viaja tal cual a la cabecera del replay, así que una re-simulación no vuelve
 * a leer ningún catálogo ni ninguna variante. Pasa por una columna `jsonb`: el orden de los campos no significa nada (el de
 * las listas, sí).
 */
import type { VehicleSpec } from "../../apps/arena-engine/src/sim/vehicle.js";
import { resolveVehicle } from "../module-catalog/resolve/index.js";
import type { VehicleCatalog, VehicleConfig } from "./catalog.js";
import { terrainShapeIssues } from "./shape.js";
import type { VersionedRef } from "./units.js";
import { findComponent, moduleDefinitionsOf, validateVehicle } from "./validate.js";

export const BATTLE_SYSTEMS_SCHEMA = 1;

/** Rectángulo de un terreno, en metros del mapa. Si dos se solapan, manda el último de la lista. */
export interface TerrainArea {
  terrain: VersionedRef;
  min: { x: number; y: number };
  max: { x: number; y: number };
}

export interface BattleSystemsInput {
  schema: typeof BATTLE_SYSTEMS_SCHEMA;
  catalog: VehicleCatalog;
  /** Exactamente una entrada por participante, en orden de `botId`. */
  vehicles: { botId: string; config: VehicleConfig }[];
  /** Ausente = todo el mapa es suelo normal. */
  terrain?: TerrainArea[];
}

/** Por qué no valen esas zonas de terreno; `null` si valen. Nunca lanza. */
export function terrainProblem(areas: unknown, catalog: VehicleCatalog): string | null {
  const [shape] = terrainShapeIssues(areas);
  if (shape) return `terreno · ${shape.path || "lista"}: ${shape.message}`;
  const known = new Set((catalog.terrains ?? []).map((t) => `${t.id}@${t.version}`));
  for (const a of areas as TerrainArea[]) {
    if (!known.has(a.terrain)) return `terreno desconocido: ${a.terrain}`;
    if (!(a.min.x < a.max.x && a.min.y < a.max.y)) return `${a.terrain}: la zona está vacía`;
  }
  return null;
}

const hasOnly = (o: object, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Por qué NO se puede jugar con estos datos; `null` si se puede. Sin límite de créditos: los topes de la práctica se
 * comprueban al crearla. Nunca lanza, venga lo que venga.
 */
export function battleSystemsProblem(input: unknown, botIds: readonly string[]): string | null {
  const s = input as BattleSystemsInput | null | undefined;
  if (typeof s !== "object" || s === null || s.schema !== BATTLE_SYSTEMS_SCHEMA) return "esquema no admitido";
  if (!Array.isArray(s.vehicles) || s.vehicles.some((v) => typeof v?.botId !== "string")) return "faltan los vehículos";
  // Ni un campo de más: lo que pase de aquí se guarda en la cabecera del replay.
  if (
    !hasOnly(s, ["schema", "catalog", "vehicles", "terrain"]) ||
    s.vehicles.some((v) => !hasOnly(v, ["botId", "config"]))
  ) {
    return "campo desconocido";
  }
  const expected = [...botIds].sort(byText);
  if (s.vehicles.length !== expected.length || s.vehicles.some((v, i) => v.botId !== expected[i])) {
    return "los vehículos no son los de los participantes, uno por bot y en orden";
  }
  if (s.vehicles.length === 0) return "faltan los vehículos";
  for (const { config } of s.vehicles) {
    const [issue] = validateVehicle(config, s.catalog, { budgetCredits: null });
    if (issue) return `${issue.code}: ${issue.message}`;
  }
  if (s.catalog.model !== "systems") return "el catálogo no es del modelo de sistemas";
  return s.terrain === undefined ? null : terrainProblem(s.terrain, s.catalog);
}

/** Une catálogo y configuraciones en el orden fijo. Falla si no se podría jugar. */
export function battleSystemsInput(
  catalog: VehicleCatalog,
  vehicles: readonly { botId: string; config: VehicleConfig }[],
  terrain?: TerrainArea[],
): BattleSystemsInput {
  const input: BattleSystemsInput = {
    schema: BATTLE_SYSTEMS_SCHEMA,
    catalog,
    vehicles: [...vehicles].sort((a, b) => byText(a.botId, b.botId)),
    ...(terrain === undefined ? {} : { terrain }),
  };
  const problem = battleSystemsProblem(
    input,
    vehicles.map((v) => v.botId),
  );
  if (problem) throw new Error(problem);
  return input;
}

/**
 * `Participant.spec` de un vehículo nuevo. Un arma vinculada a una montura gira con ella. Su `massKg` NO incluye
 * recipientes ni existencias: eso lo pone el inventario.
 */
export function vehicleSpecOf(config: VehicleConfig, catalog: VehicleCatalog): VehicleSpec {
  const spec = resolveVehicle(config, moduleDefinitionsOf(catalog));
  const turretMounts = { ...spec.turretMounts };
  for (const m of config.modules) {
    const ring = m.linkedTo && config.modules.find((x) => x.instanceId === m.linkedTo);
    const mount = ring && findComponent(catalog, ring.moduleId)?.mount;
    if (mount) turretMounts[m.slot] = { turretRateRads: mount.turretRateRads, turretArcRad: mount.turretArcRad };
  }
  return { ...spec, turretMounts };
}
