/**
 * v2x:I · Ayudas para los sistemas del vehículo (docs/user/bots/equipo-propio.md). En paridad con
 * sdks/python/arena_sdk/systems.py: mismos nombres de campo, mismos resultados y mismos mensajes.
 */
import type { CommandPayload, ObservationPayload } from "./types.js";

/** Versión que entiende este SDK. */
export const VEHICLE_SYSTEMS_VERSION = 1;

export type OwnComponent = NonNullable<ObservationPayload["systems"]>["components"][number];
export type Signal = NonNullable<ObservationPayload["systems"]>["signals"][number];
export type Capability = OwnComponent["capabilities"][number];
export type Order = NonNullable<CommandPayload["orders"]>[number];

/** Tus piezas que saben hacer algo, siempre en el mismo orden. `onlyWorking` deja fuera las apagadas y las rotas. */
export function findComponents(
  observation: ObservationPayload,
  capability: Capability,
  onlyWorking = false,
): OwnComponent[] {
  return (observation.systems?.components ?? []).filter(
    (c) =>
      c.capabilities.includes(capability) &&
      (!onlyWorking || (c.enabled && c.state !== "destroyed" && c.state !== "offline")),
  );
}

/**
 * Cuánto te queda de un recurso para gastar ahora, en su unidad mínima. Cuenta los depósitos que alimentan al vehículo, no
 * los bidones ni lo ya apartado. `resource` puede ir con versión ("fuel.x@1") o sin ella ("fuel.x").
 */
export function availableUnits(observation: ObservationPayload, resource: string): number {
  let units = 0;
  for (const { store } of observation.systems?.components ?? []) {
    if (!store?.feeds || store.resource === null) continue;
    if (store.resource === resource || store.resource.split("@")[0] === resource)
      units += store.units - store.reservedUnits;
  }
  return units;
}
