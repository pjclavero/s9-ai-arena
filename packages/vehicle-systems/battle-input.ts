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
import { findComponent, moduleDefinitionsOf, validateVehicle } from "./validate.js";

export const BATTLE_SYSTEMS_SCHEMA = 1;

export interface BattleSystemsInput {
  schema: typeof BATTLE_SYSTEMS_SCHEMA;
  catalog: VehicleCatalog;
  /** Exactamente una entrada por participante, en orden de `botId`. */
  vehicles: { botId: string; config: VehicleConfig }[];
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
  if (!hasOnly(s, ["schema", "catalog", "vehicles"]) || s.vehicles.some((v) => !hasOnly(v, ["botId", "config"]))) {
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
  return s.catalog.model === "systems" ? null : "el catálogo no es del modelo de sistemas";
}

/** Une catálogo y configuraciones en el orden fijo. Falla si no se podría jugar. */
export function battleSystemsInput(
  catalog: VehicleCatalog,
  vehicles: readonly { botId: string; config: VehicleConfig }[],
): BattleSystemsInput {
  const input: BattleSystemsInput = {
    schema: BATTLE_SYSTEMS_SCHEMA,
    catalog,
    vehicles: [...vehicles].sort((a, b) => byText(a.botId, b.botId)),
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
