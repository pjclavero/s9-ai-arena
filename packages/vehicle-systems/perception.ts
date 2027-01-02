/**
 * Bloque 26 · SEÑALES: cuánto se nota un vehículo y qué capta cada sensor. Dueño: equipo I. Funciones puras: el azar y la
 * línea de visión los pone quien llama.
 *
 * Regla de ENSAYO, igual en todos los canales: algo se capta a menos de `alcance del sensor · rendimiento · firma`. La
 * firma es un factor (1 = normal, 0 o ausente = no se nota).
 *
 * Aquí se maneja la verdad completa (`InternalReading`); `filterObservation` decide lo que llega al bot. La intensidad sale
 * ya en décimas: con más decimales, cualquiera sacaría la distancia exacta en un canal que sólo da la dirección.
 */
import { moduleActs, performanceOf } from "../game-rules/index.js";
import { normalizeAngle } from "../game-rules/damage-contract.js";
import type { Vec2 } from "../module-catalog/contracts/engine-v2.js";
import type { VehicleCatalog } from "./catalog.js";
import {
  isWorking,
  type InternalReading,
  type OwnComponent,
  type SignalChannel,
  type SignalSignature,
} from "./control.js";
import type { InstanceId, VersionedRef } from "./units.js";
import { findChassis, findComponent, findContainer, findResource } from "./validate.js";

const CHANNELS: readonly SignalChannel[] = [
  "lidar",
  "radar",
  "proximity",
  "acoustic",
  "optical",
  "thermal",
  "emissions",
];
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byInstance = (a: OwnComponent, b: OwnComponent) => compareText(a.instanceId, b.instanceId);
const chassisOf = (catalog: VehicleCatalog, ref: VersionedRef) => {
  const chassis = findChassis(catalog, ref);
  if (!chassis) throw new Error(`no existe el chasis ${ref}`);
  return chassis;
};

// ─────────────────────────────────────── Firma de un vehículo ───────────────────────────────────────

/** Lo que el vehículo está haciendo y se nota desde fuera. */
export interface Activity {
  /** Calor de cada pieza que lo tiene, de 0 a 1000. */
  heatPermille: Readonly<Record<InstanceId, number>>;
  /** Radios que han emitido desde la observación anterior. */
  transmitting: readonly InstanceId[];
}

/**
 * Suma de lo que se nota del chasis, las piezas y la carga EXTERIOR (lo de la bodega no se ve). Una pieza con calor propio
 * se nota en proporción a él, y las emisiones de una pieza sólo cuentan mientras emite: una radio, al transmitir; las
 * demás, mientras funcionan.
 */
export function signatureOf(
  chassisRef: VersionedRef,
  components: readonly OwnComponent[],
  catalog: VehicleCatalog,
  activity: Activity,
): SignalSignature {
  const chassis = chassisOf(catalog, chassisRef);
  const total: Partial<Record<SignalChannel, number>> = {};
  const add = (s: SignalSignature | undefined, factor: (channel: SignalChannel) => number = () => 1) => {
    for (const channel of CHANNELS) {
      const value = (s?.[channel] ?? 0) * factor(channel);
      if (value > 0) total[channel] = (total[channel] ?? 0) + value;
    }
  };
  add(chassis.signature);

  const isOutside = (c: OwnComponent) => {
    const slot = components.find((x) => x.instanceId === c.carrier)?.slot;
    return chassis.slots.some((s) => s.id === slot && s.exposure === "external");
  };
  // Una suma de decimales depende del orden: siempre por identificador.
  for (const c of [...components].sort(byInstance)) {
    if (c.carrier !== undefined) {
      if (!isOutside(c)) continue;
      add(findContainer(catalog, c.moduleId)?.signature);
      if (c.store?.resource) add(findResource(catalog, c.store.resource)?.signature);
      continue;
    }
    const def = findComponent(catalog, c.moduleId);
    const emits = def?.category === "radio" ? activity.transmitting.includes(c.instanceId) : isWorking(c);
    const heat = Object.hasOwn(activity.heatPermille, c.instanceId) ? activity.heatPermille[c.instanceId] : 0;
    add(def?.signature, (channel) => {
      if (channel === "emissions") return emits ? 1 : 0;
      return channel === "thermal" && def?.heat ? heat / 1000 : 1;
    });
  }
  return total;
}

// ─────────────────────────────────────── Lectura de los sensores ───────────────────────────────────────

/** Algo que puede captar un sensor en este ciclo. */
export interface SignalSource {
  id: string;
  kind: "vehicle" | "projectile" | "mine" | "gunshot" | "engine" | "explosion";
  /** Vehículo que lo ha causado. Lo propio no se capta. */
  ownerId: string | null;
  team: string | null;
  position: Vec2;
  velocity: Vec2;
  signature: SignalSignature;
}

/** Con qué nombre se capta cada cosa en cada canal. Lo que falta, no se capta. El lidar da sus rayos por otro camino. */
const KINDS: Readonly<Record<SignalSource["kind"], Readonly<Partial<Record<SignalChannel, string>>>>> = {
  vehicle: { radar: "echo", optical: "shape", proximity: "presence", thermal: "heat", emissions: "transmission" },
  projectile: { radar: "projectile", optical: "projectile", acoustic: "projectile" },
  mine: { proximity: "presence" },
  gunshot: { acoustic: "gunshot" },
  engine: { acoustic: "engine" },
  explosion: { acoustic: "explosion" },
};
/** Canales a los que tapa un muro. */
const NEEDS_SIGHT: readonly SignalChannel[] = ["radar", "optical", "thermal"];
const MEASURES_DISTANCE: SignalChannel = "radar";

/** Tope técnico de señales por sensor y ciclo: quedan las más intensas. No es un valor de equilibrio. */
export const MAX_SIGNALS_PER_SENSOR = 32;
const INTENSITY_STEPS = 10;

export interface SensingInput {
  observer: {
    id: string;
    chassis: VersionedRef;
    position: Vec2;
    headingRad: number;
    components: readonly OwnComponent[];
  };
  catalog: VehicleCatalog;
  sources: readonly SignalSource[];
  /** ¿Tapa la carga exterior a esa ranura en esa dirección, respecto al morro? */
  blocked: (slot: string, bearingRad: number) => boolean;
  lineOfSight: (from: Vec2, to: Vec2) => boolean;
  /** Número en [0, 1) del generador de la batalla. */
  roll: () => number;
}

interface Hit {
  source: SignalSource;
  kind: string;
  bearing: number;
  distance: number;
  /** De 1 (encima) a 0 (en el límite del alcance). */
  level: number;
}

const compareSources = (a: SignalSource, b: SignalSource) =>
  compareText(a.id, b.id) ||
  compareText(a.kind, b.kind) ||
  a.position.x - b.position.x ||
  a.position.y - b.position.y ||
  CHANNELS.reduce((d, c) => d || (a.signature[c] ?? 0) - (b.signature[c] ?? 0), 0);

/**
 * Lo que captan este ciclo los sensores de un vehículo que funcionan. No depende del orden de `sources` ni de
 * `components`. Gasta un número por sensor que funciona y otro por cada distancia medida.
 */
export function readSignals(input: SensingInput): InternalReading[] {
  const { observer, catalog, blocked, lineOfSight, roll } = input;
  const { slots } = chassisOf(catalog, observer.chassis);
  const sources = input.sources.filter((s) => s.id !== observer.id && s.ownerId !== observer.id).sort(compareSources);
  const sensors = observer.components.filter((c) => c.channel !== undefined && isWorking(c)).sort(byInstance);

  return sensors.flatMap((sensor) => {
    const acts = moduleActs(sensor.state, roll());
    const def = findComponent(catalog, sensor.moduleId);
    if (!acts || !def) return [];
    const channel = sensor.channel!;
    const performance = performanceOf(sensor.state);
    const range = (def.rangeM ?? 0) * performance;
    const errorM = (def.errorM ?? 0) / performance;
    const facing = facingOf(sensor, observer.components, slots);

    // Una misma cosa que suena tres ticks seguidos es una sola señal: la más intensa.
    const best = new Map<string, Hit>();
    for (const source of sources) {
      const kind = KINDS[source.kind][channel];
      const reach = range * (source.signature[channel] ?? 0);
      if (kind === undefined || !(reach > 0)) continue;
      const dx = source.position.x - observer.position.x;
      const dy = source.position.y - observer.position.y;
      const distance = Math.hypot(dx, dy);
      if (distance >= reach) continue;
      const bearing = Math.atan2(dy, dx);
      const fromNose = normalizeAngle(bearing - observer.headingRad);
      if (def.fovRad !== undefined && Math.abs(normalizeAngle(fromNose - facing)) > def.fovRad / 2) continue;
      if (sensor.slot !== undefined && blocked(sensor.slot, fromNose)) continue;
      if (NEEDS_SIGHT.includes(channel) && !lineOfSight(observer.position, source.position)) continue;
      const level = 1 - distance / reach;
      const key = JSON.stringify([source.id, kind]);
      const old = best.get(key);
      if (!old || level > old.level) best.set(key, { source, kind, bearing, distance, level });
    }

    return [...best.values()]
      .sort((a, b) => b.level - a.level || compareSources(a.source, b.source))
      .slice(0, MAX_SIGNALS_PER_SENSOR)
      .map(({ source, kind, bearing, distance, level }): InternalReading => ({
        sensor: sensor.instanceId,
        channel,
        kind,
        bearingRad: bearing,
        ...(channel === MEASURES_DISTANCE
          ? { distanceM: Math.max(0, distance + (roll() * 2 - 1) * errorM), errorM }
          : {}),
        intensity: Math.ceil(level * INTENSITY_STEPS) / INTENSITY_STEPS,
        sourceId: source.id,
        sourceTeam: source.team,
        sourcePosition: source.position,
        sourceVelocity: source.velocity,
      }));
  });
}

/** Hacia dónde mira un sensor, respecto al morro. Vinculado a una torreta, gira con ella. */
function facingOf(
  sensor: OwnComponent,
  components: readonly OwnComponent[],
  slots: readonly { id: string; facingRad: number }[],
): number {
  const ring = components.find((c) => c.instanceId === sensor.linkedTo)?.mount;
  if (ring) return ring.facingRad + ring.offsetRad;
  return slots.find((s) => s.id === sensor.slot)?.facingRad ?? 0;
}
