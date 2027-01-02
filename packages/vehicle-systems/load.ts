/**
 * Bloque 27 · CARGA EXTERIOR: qué estorba ahora mismo lo que un vehículo lleva por fuera. Dueño: equipo J.
 *
 * Se mira siempre el inventario vivo: al quitar el último bidón de una zona desaparece su estorbo, y sólo el suyo. En la
 * bodega no estorba nada, aunque pese lo mismo. El arco de las monturas (`limits_arc`) lo aplica `ownComponents`.
 */
import { normalizeAngle } from "../game-rules/damage-contract.js";
import type { ChassisDef, VehicleZone } from "./catalog.js";
import { externallyLoadedZones, type HolderState } from "./inventory.js";

export interface LoadObstructions {
  /** El sensor de la ranura no ve dentro del sector `zone`; en lo demás, igual que siempre. */
  blockedSensors: { slot: string; zone: VehicleZone }[];
  /** Ranuras que no pueden actuar. */
  disabledSlots: string[];
}

export function obstructionsOf(chassis: Pick<ChassisDef, "zones">, holder: HolderState): LoadObstructions {
  const blockedSensors: LoadObstructions["blockedSensors"] = [];
  const disabled = new Set<string>();
  for (const zone of externallyLoadedZones(holder)) {
    for (const o of chassis.zones.find((z) => z.zone === zone)?.externalLoad?.obstructions ?? []) {
      if (o.kind === "blocks_sensor") blockedSensors.push({ slot: o.slot, zone });
      if (o.kind === "disables") disabled.add(o.slot);
    }
  }
  return { blockedSensors, disabledSlots: [...disabled].sort() };
}

/**
 * ¿Cae en el sector de `zone` una dirección respecto al morro? Mismos límites que el blindaje (`sectorOfImpact`): 45° a cada
 * lado de cada eje, y las diagonales son del frente o de atrás. El centro no es un sector: no tapa ninguna dirección.
 */
export function inZone(zone: VehicleZone, bearingRad: number): boolean {
  const rel = normalizeAngle(bearingRad);
  const off = Math.abs(rel);
  if (off <= Math.PI / 4) return zone === "front";
  if (off >= (3 * Math.PI) / 4) return zone === "rear";
  return zone === (rel > 0 ? "left" : "right");
}
