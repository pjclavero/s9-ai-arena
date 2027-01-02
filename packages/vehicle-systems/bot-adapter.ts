/**
 * Bloque 26 · ADAPTADOR entre los mensajes del bot y el tick. Dueño: equipo I. Funciones puras: sin reloj, red ni azar.
 *
 * El motor (equipo K) guarda el estado y llama aquí para dos cosas: qué ve el bot de su propio vehículo (`botSelf` y
 * `botSystems`) y qué órdenes suyas valen (`judgeOrders` y `nextAims`). No hay otra puerta entre los dos.
 */
import type { ModuleState } from "../game-rules/index.js";
import { contentVolumeMl, type VehicleCatalog, type VehicleConfig } from "./catalog.js";
import {
  evaluateOrders,
  filterObservation,
  mountedParts,
  ownComponents,
  type ActiveOrder,
  type AimTarget,
  type HandlingOrder,
  type InternalReading,
  type MountedPart,
  type MotionReading,
  type Order,
  type OrderAction,
  type OrderResult,
  type OwnComponent,
  type SelfView,
  type Signal,
  type StoreView,
  type VehicleStatus,
} from "./control.js";
import { availableUnits, massByZone, resourceOf, type HolderState, type InventoryState } from "./inventory.js";
import type { InstanceId } from "./units.js";

/** Versión de estos mensajes. Viaja en `HELLO.vehicleSystems` y `WELCOME.vehicleSystems`. */
export const BOT_SYSTEMS_VERSION = 1;
/** Acciones que el motor cumple hoy. Las demás se rechazan con `not_available`. */
export const BOT_ACTIONS: readonly OrderAction[] = ["aim", "repair", "transfer", "stow", "cancel"];

/** Lo que el motor sabe de una pieza en este instante. */
export interface PartRuntime {
  enabled: boolean;
  state: ModuleState;
  integrity: number;
  readyInTicks: number;
  offsetRad?: number;
  repairLeft?: number;
  /** Sólo en la munición clásica, que no está en ningún recipiente. */
  supplyUnits?: number;
}

export interface VehicleRuntime extends Omit<SelfView, "status" | "components" | "massKg"> {
  /** La pieza que falte está sana, encendida y centrada. */
  parts: Readonly<Record<InstanceId, PartRuntime>>;
}

export type BotSelf = Omit<SelfView, "status">;

/** Objetivo vigente de cada montura. JSON puro: se guarda con el estado del vehículo. */
export type AimTargets = Readonly<Record<InstanceId, AimTarget>>;

/** Lo que va en `observation.systems`. */
export interface SystemsBlock {
  massKg: number;
  status: VehicleStatus;
  components: OwnComponent[];
  /** Lo que captan tus sensores en este ciclo. */
  signals: Signal[];
  /** Reparación o carga en marcha. */
  activeOrders: ActiveOrder[];
  results: OrderResult[];
  motion?: MotionReading;
}

/** Aquí sólo hacen falta masas y volúmenes, que no dependen de la semilla. */
const rulesOf = (catalog: VehicleCatalog) => ({ resources: catalog.resources, seed: "" });

function storesOf(catalog: VehicleCatalog, inventory: InventoryState, holder: HolderState): Map<InstanceId, StoreView> {
  const rules = rulesOf(catalog);
  return new Map(
    holder.containers.map((c): [InstanceId, StoreView] => {
      const free = holder.destroyed ? 0 : availableUnits(inventory, { holder: holder.id, container: c.id });
      const volumeMl = c.resource === null ? 0 : contentVolumeMl(resourceOf(rules, c.resource), c.units);
      const { resource, units, feeds } = c;
      return [c.id, { resource, units, reservedUnits: units - free, fill: volumeMl / c.capacityMl, feeds }];
    }),
  );
}

/**
 * El vehículo propio, ahora. Las piezas montadas salen de la configuración; los bidones, las existencias y la masa, del
 * inventario vivo. `vehicleId` es el interno y no aparece en el resultado. `fixed` evita volver a leer las fichas en cada
 * ciclo: ver `mountedParts`.
 */
export function botSelf(
  config: VehicleConfig,
  catalog: VehicleCatalog,
  inventory: InventoryState,
  vehicleId: string,
  runtime: VehicleRuntime,
  fixed: readonly MountedPart[] = mountedParts(config, catalog),
): BotSelf {
  const holder = inventory.holders.find((h) => h.id === vehicleId);
  if (!holder) throw new Error("botSelf: el vehículo no está en el inventario");
  const stores = storesOf(catalog, inventory, holder);
  const live: VehicleConfig = {
    ...config,
    carried: holder.containers.flatMap((c) =>
      c.portable ? [{ instanceId: c.id, containerRef: c.portable.ref, carrier: c.portable.carrier }] : [],
    ),
  };
  const stock = [...stores].flatMap(([container, s]) =>
    s.resource === null ? [] : [{ container, resourceRef: s.resource, units: s.units - s.reservedUnits }],
  );
  const { parts, ...rest } = runtime;
  return {
    ...rest,
    massKg: massByZone(rulesOf(catalog), holder).totalMg / 1e6,
    components: ownComponents(live, catalog, stock, fixed).map((c): OwnComponent => {
      const store = stores.get(c.instanceId);
      const withStore = store ? { ...c, store } : c;
      if (!Object.hasOwn(parts, c.instanceId)) return withStore;
      const { offsetRad, repairLeft, supplyUnits, enabled, state, integrity, readyInTicks } = parts[c.instanceId];
      return {
        ...withStore,
        enabled,
        state,
        integrity,
        readyInTicks,
        ...(c.mount && offsetRad !== undefined ? { mount: { ...c.mount, offsetRad } } : {}),
        ...(repairLeft !== undefined ? { repairLeft } : {}),
        ...(supplyUnits !== undefined ? { supplyUnits } : {}),
      };
    }),
  };
}

/** Bloque `systems` de la observación. Pasa por `filterObservation`: sólo sale lo que está en su lista. */
export function botSystems(
  tick: number,
  self: BotSelf,
  results: readonly OrderResult[],
  readings: readonly InternalReading[] = [],
): SystemsBlock {
  const me = { id: "self", team: "", self, readings: [...readings], inbox: [], results: [...results] };
  const seen = filterObservation({ tick, vehicles: [me], places: [], score: {} }, me.id);
  const { massKg = 0, status, components, activeOrders, motion } = seen.self;
  return {
    massKg,
    status,
    components,
    signals: seen.signals,
    activeOrders,
    results: seen.results,
    ...(motion ? { motion } : {}),
  };
}

/** El juicio de una orden no mira el resumen por función: no hace falta calcularlo. */
const ANY_STATUS: VehicleStatus = { mobility: "ok", weapons: "ok", perception: "ok", power: "ok" };

const isHandling = (o: Order): o is HandlingOrder =>
  o.action === "repair" || o.action === "transfer" || o.action === "stow";

/**
 * Juzga `command.orders`, tal como llegó. Nunca lanza.
 *  - `accepted`: se cumplen ya y su respuesta está en `results` (girar y cancelar).
 *  - `requests`: pasan el primer filtro, pero dependen de las existencias. NO llevan respuesta: la da el inventario. Así el
 *    bot no recibe «aceptada» y «rechazada» para la misma orden.
 */
export function judgeOrders(
  raw: unknown,
  self: BotSelf,
  tick: number,
): { results: OrderResult[]; accepted: Order[]; requests: HandlingOrder[] } {
  const all = evaluateOrders(raw, { ...self, status: ANY_STATUS }, tick, BOT_ACTIONS);
  const requests = all.accepted.filter(isHandling);
  const waiting = new Set(requests.map((o) => o.orderId));
  return {
    // Una orden posterior con el mismo identificador se rechaza, y esa respuesta sí sale.
    results: all.results.filter((r) => r.status !== "accepted" || r.orderId === null || !waiting.has(r.orderId)),
    accepted: all.accepted.filter((o) => !isHandling(o)),
    requests,
  };
}

/** Objetivos tras las órdenes aceptadas. Una montura sin orden nueva conserva el suyo, también si el bot no responde. */
export function nextAims(aims: AimTargets, accepted: readonly Order[]): AimTargets {
  const next: Record<InstanceId, AimTarget> = { ...aims };
  for (const o of accepted) {
    if (o.action !== "aim") continue;
    next[o.component] =
      o.mode === "angle"
        ? { mode: "angle", angleRad: o.angleRad, frame: o.frame }
        : { mode: "rate", rateRads: o.rateRads };
  }
  return next;
}
