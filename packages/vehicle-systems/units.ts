/**
 * Bloques 26 y 27 · UNIDADES e IDENTIFICADORES comunes. Dueño: equipo H.
 *
 * Regla de conservación: las existencias son ENTEROS de la unidad mínima del recurso (ml, disparos, piezas). La masa y
 * el volumen se DERIVAN de ellas cada vez; nunca se acumulan aparte. La unidad va en el nombre del campo:
 *
 *   ...Units   entero, unidad mínima del recurso     ...Mg    entero, miligramos (contenido)
 *   ...Kg      kilogramos (igual que el catálogo)    ...Ml    entero, mililitros (volumen)
 *   ...Ticks   entero, ticks del motor (TICK_HZ)     ...Rad   radianes      ...M metros
 *   ...EU      energía almacenada                    ...EUs   potencia (energía por segundo)
 *   ...Permille  0..1000
 */
import { TICK_HZ } from "../game-rules/constants.js";

/** Sube con cada cambio incompatible de este paquete. Los consumidores fijan además el SHA. */
export const VEHICLE_SYSTEMS_CONTRACT_VERSION = 1;

/** `base@version` de una ficha de catálogo (ver `splitVersioned` en module-catalog/types.ts). */
export type VersionedRef = string;
/**
 * Pieza concreta dentro de UN vehículo: módulo montado o recipiente transportado. Estable durante toda la batalla; es
 * el identificador que ve el bot dueño. No es único entre vehículos: fuera del propio va siempre con el del vehículo.
 * En un loadout clásico coincide con la ranura.
 */
export type InstanceId = string;

export const INSTANCE_ID_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

export const MG_PER_KG = 1_000_000;
export const ML_PER_L = 1_000;

/** Las existencias válidas son enteros exactos y no negativos: ni NaN, ni fracciones, ni −0. */
export function isUnits(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
}

export class UnitError extends Error {
  readonly code = "invalid_units" as const;
}

export function assertUnits(n: unknown, what: string): number {
  if (!isUnits(n)) throw new UnitError(`${what}: se esperaba un entero ≥ 0 y llegó ${String(n)}`);
  return n;
}

/** Kilogramos del catálogo a miligramos enteros. */
export function kgToMg(kg: number): number {
  return assertUnits(Math.round(kg * MG_PER_KG), "masa");
}
export const mgToKg = (mg: number): number => mg / MG_PER_KG;

/** Segundos de un formulario a ticks. Rechaza lo que no caiga en un tick exacto: nada se redondea en silencio. */
export function secondsToTicks(seconds: number): number {
  const ticks = Math.round(seconds * TICK_HZ);
  if (Math.abs(ticks - seconds * TICK_HZ) > 1e-9) {
    throw new UnitError(`${seconds} s no es un número entero de ticks a ${TICK_HZ} Hz`);
  }
  return assertUnits(ticks, "tiempo");
}
