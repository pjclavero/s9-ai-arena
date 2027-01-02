/**
 * Bloque 27 · MARCHA: terreno, partes de la movilidad y reparto de masas. Dueño: equipo K.
 *
 * Funciones puras. No mueven nada: dicen al motor con qué límites llamar a la física, que sigue siendo una sola.
 * Lo que se divide entre piezas y lo que pone el terreno son números del catálogo o de la salud de cada pieza.
 */
import type { VehicleZone } from "./catalog.js";

const clamp = (x: number, min: number, max: number): number => Math.min(max, Math.max(min, x));
const PERMILLE = 1000;

// ───────────────────────────────────────────── Terreno ─────────────────────────────────────────────

/** Lo que un terreno cambia, en milésimas. */
export interface SurfaceEffect {
  /** Cuánto agarra: aceleración, giro y deslizamiento lateral. 1000 = sin deslizar. */
  gripPermille: number;
  /** Parte de la velocidad máxima que quita. 0 = ninguna. */
  dragPermille: number;
  /** Consumo de la marcha. 1000 = el de la ficha. */
  fuelPermille: number;
  /** Ruido de la marcha. 1000 = el de siempre. */
  noisePermille: number;
}
export const PLAIN_GROUND: SurfaceEffect = {
  gripPermille: PERMILLE,
  dragPermille: 0,
  fuelPermille: PERMILLE,
  noisePermille: PERMILLE,
};

interface Point {
  x: number;
  y: number;
}
interface Area {
  terrain: string;
  min: Point;
  max: Point;
}

/** Terreno bajo un punto. Si se solapan dos, manda el último; el borde inferior es suyo y el superior, no. */
export function surfaceAt(
  areas: readonly Area[],
  terrains: ReadonlyMap<string, SurfaceEffect>,
  { x, y }: Point,
): SurfaceEffect {
  for (let i = areas.length - 1; i >= 0; i--) {
    const { min, max, terrain } = areas[i];
    if (x >= min.x && x < max.x && y >= min.y && y < max.y) return terrains.get(terrain) ?? PLAIN_GROUND;
  }
  return PLAIN_GROUND;
}

// ───────────────────────────────────────── Partes de la movilidad ─────────────────────────────────────────

/** Rendimiento de cada parte, de 0 (rota o sin servicio) a 1. */
export interface DriveHealth {
  left: number;
  right: number;
  engine: number;
  steering: number;
  transmission: number;
}

/** Factores sobre la ficha de la marcha. `pull`: giro propio con el gas a fondo; positivo, hacia la izquierda. */
export interface DriveEffect {
  speed: number;
  acceleration: number;
  turn: number;
  steering: number;
  pull: number;
}

/** Marcha de un vehículo con una sola pieza de movimiento: su estado ya está en los límites que da el motor. */
export const WHOLE_DRIVE: DriveEffect = { speed: 1, acceleration: 1, turn: 1, steering: 1, pull: 0 };

/**
 * `null` = no se mueve: falta el motor, la transmisión o los dos lados.
 *  - Motor: cuánto acelera. Transmisión: hasta qué velocidad llega.
 *  - Lados: velocidad, aceleración y giro son la media de los dos, y el más flojo arrastra hacia su lado.
 *  - Dirección: cuánto caso hace al volante. Rota, el vehículo avanza pero no se le puede corregir el rumbo.
 */
export function driveEffect(h: DriveHealth): DriveEffect | null {
  const sides = (h.left + h.right) / 2;
  if (h.engine <= 0 || h.transmission <= 0 || sides <= 0) return null;
  return {
    speed: h.transmission * sides,
    acceleration: h.engine * sides,
    turn: sides,
    steering: h.steering,
    pull: (h.right - h.left) / 2,
  };
}

export interface DriveLimits {
  maxSpeedMs: number;
  accelerationMs2: number;
  turnRateRads: number;
}

/** Mando y límites de un tick, listos para la física. */
export interface DriveOrder {
  throttle: number;
  steer: number;
  caps: DriveLimits;
  /** Parte de la velocidad lateral que se conserva. 0 = ninguna, como siempre. */
  sideSlip: number;
}

export function driveOrder(
  move: { throttle: number; steer: number },
  rated: DriveLimits,
  effect: DriveEffect,
  surface: SurfaceEffect,
  turnFactor: number,
): DriveOrder {
  const grip = clamp(surface.gripPermille / PERMILLE, 0, 1);
  return {
    throttle: move.throttle,
    steer: clamp(move.steer * effect.steering + move.throttle * effect.pull, -1, 1),
    caps: {
      maxSpeedMs: rated.maxSpeedMs * effect.speed * clamp(1 - surface.dragPermille / PERMILLE, 0, 1),
      accelerationMs2: rated.accelerationMs2 * effect.acceleration * grip,
      turnRateRads: rated.turnRateRads * effect.turn * grip * turnFactor,
    },
    sideSlip: 1 - grip,
  };
}

/** Por debajo de esto no hay marcha de la que decir si desliza. */
const SLIP_MIN_SPEED_MS = 0.1;

/** Lo que el bot puede notar: su velocidad hacia delante y cuánta de la que lleva es de lado, de 0 a 1. */
export function motionReading(velocity: Point, headingRad: number): { speedMs: number; slip: number } {
  const ahead = velocity.x * Math.cos(headingRad) + velocity.y * Math.sin(headingRad);
  const aside = velocity.y * Math.cos(headingRad) - velocity.x * Math.sin(headingRad);
  const total = Math.hypot(ahead, aside);
  return { speedMs: ahead, slip: total < SLIP_MIN_SPEED_MS ? 0 : Math.abs(aside) / total };
}

// ───────────────────────────────────────────── Reparto de masas ─────────────────────────────────────────────

export interface MassLayout {
  massKg: number;
  /** Centro de masas en ejes del vehículo. */
  center: Point;
  /** Inercia alrededor de ese centro. */
  inertia: number;
  /** 1 con toda la masa en un punto; menos cuanto más lejos esté repartida. Multiplica el giro. */
  turnFactor: number;
}

/**
 * De la masa por zona a un cuerpo: el disco del chasis más lo que añade cada zona por estar apartada del centro de masas.
 * Una zona que el chasis no declara cuenta en el centro.
 */
export function massLayout(
  zones: readonly { zone: VehicleZone; massMg: number }[],
  centers: readonly { zone: VehicleZone; centerM: Point }[],
  radiusM: number,
): MassLayout {
  const parts = zones.map(({ zone, massMg }) => ({
    kg: massMg / 1e6,
    at: centers.find((c) => c.zone === zone)?.centerM ?? { x: 0, y: 0 },
  }));
  const massKg = parts.reduce((n, p) => n + p.kg, 0);
  const center = { x: 0, y: 0 };
  for (const { kg, at } of parts) {
    center.x += (kg * at.x) / massKg;
    center.y += (kg * at.y) / massKg;
  }
  const disc = (massKg * radiusM * radiusM) / 2;
  const spread = parts.reduce((n, { kg, at }) => n + kg * ((at.x - center.x) ** 2 + (at.y - center.y) ** 2), 0);
  return { massKg, center, inertia: disc + spread, turnFactor: disc / (disc + spread) };
}
