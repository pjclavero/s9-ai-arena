/**
 * Bloque 26 · CONTROL DEL VEHÍCULO. Dueño: equipo I. Qué piezas ve un bot en su propio vehículo, qué órdenes puede darles,
 * qué señales detecta y qué le responde el motor.
 *
 * Sólo tipos, constantes y funciones puras: sin reloj, red, azar ni simulación. El motor todavía no lo usa.
 *
 * Reglas que fija:
 *  - El bot sólo recibe lo suyo, lo público, lo detectado y lo comunicado. `filterObservation` copia campo a campo (lista
 *    blanca): un dato nuevo del motor no sale hasta que alguien lo escriba aquí.
 *  - Una detección dice «hay algo por ahí». Nunca quién es, de qué equipo, a qué velocidad va ni qué lleva.
 *  - Una orden se juzga sólo con lo que el propio bot ve. Por eso pedir algo a una pieza ajena y a una que no existe
 *    da la MISMA respuesta: distinguirlas permitiría averiguar las piezas del rival probando nombres.
 *  - Todo viaja como JSON con los mismos nombres de campo en Python y en JavaScript. Unidades: ver `units.ts`.
 */
import { errorForBot, type InventoryResult } from "./inventory.js";
import { normalizeAngle } from "../game-rules/damage-contract.js";
import { stateFromHealth, TICK_DT, type ModuleState } from "../game-rules/index.js";
import type { DamageRecord, InterferenceChannel, TurretMountDef, Vec2 } from "../module-catalog/contracts/engine-v2.js";
import { splitVersioned } from "../module-catalog/types.js";
import type {
  ComponentDef,
  DriveRole,
  InitialStockEntry,
  SystemCategory,
  VehicleCatalog,
  VehicleConfig,
  VehicleModuleEntry,
  VehicleSlotDef,
  VehicleZone,
} from "./catalog.js";
import { INSTANCE_ID_PATTERN, type InstanceId, type VersionedRef } from "./units.js";
import { findChassis, findComponent, findContainer, findResource } from "./validate.js";

// ─────────────────────────────────────────── Piezas propias ───────────────────────────────────────────

/** Lo que una pieza sabe hacer. El bot busca por capacidad, no por el nombre del modelo. */
export const CAPABILITIES = [
  "move", // mueve el vehículo
  "aim", // gira: se orienta por ángulo o por velocidad
  "fire", // dispara
  "deploy", // coloca minas
  "sense", // detecta señales por su canal
  "transmit", // envía mensajes de equipo
  "power", // genera o guarda energía
  "toggle", // se puede encender y apagar
  "repair", // repara otras piezas
  "protect", // blindaje
  "store", // guarda munición, combustible o suministros
] as const;
export type Capability = (typeof CAPABILITIES)[number];

const CATEGORY_CAPABILITIES: Readonly<Record<Exclude<SystemCategory, "chassis">, readonly Capability[]>> = {
  movement: ["move", "toggle"],
  power: ["power", "toggle"],
  sensor: ["sense", "toggle"],
  weapon: ["fire", "toggle"],
  ammo: ["store"],
  mine: ["deploy", "toggle"],
  armor: ["protect"],
  radio: ["transmit", "toggle"],
  utility: ["toggle"],
  mount: ["aim", "toggle"],
  storage: ["store"],
  repair: ["repair", "toggle"],
};

/** Capacidades de una pieza ya montada. Un arma también gira si su ranura tiene montura y no va vinculada a otra. */
export function capabilitiesOf(
  def: Pick<ComponentDef, "category" | "container" | "carrier">,
  slot: Pick<VehicleSlotDef, "mount">,
  entry: Pick<VehicleModuleEntry, "linkedTo">,
): Capability[] {
  const has = new Set<Capability>(CATEGORY_CAPABILITIES[def.category]);
  if (def.container || def.carrier) has.add("store");
  if (def.category === "weapon" && slot.mount && entry.linkedTo === undefined) has.add("aim");
  return CAPABILITIES.filter((c) => has.has(c));
}

/**
 * Montura en uso. El ángulo se guarda respecto a hacia dónde MIRA la ranura, no respecto al morro: así una montura que mira
 * hacia atrás (`facingRad` = π) cruza ±180° sin saltos. `turretArcRad` es el arco útil ahora: la carga exterior puede
 * reducirlo.
 */
export interface MountState extends TurretMountDef {
  facingRad: number;
  offsetRad: number;
}

export interface OwnComponent {
  instanceId: InstanceId;
  moduleId: VersionedRef;
  /** Ranura del chasis. Un recipiente transportado no ocupa ranura: va en `carrier`. */
  slot?: string;
  carrier?: InstanceId;
  zone: VehicleZone;
  capabilities: Capability[];
  /** Lo que el bot ha pedido: encendida o apagada. Independiente del daño. */
  enabled: boolean;
  state: ModuleState;
  hpMax: number;
  /** Salud de 0 a 1. */
  integrity: number;
  /** Ticks que faltan para poder usarla (recarga o encendido). 0 = lista. */
  readyInTicks: number;
  /** Energía que gasta cada uso. */
  actionCostEU?: number;
  mount?: MountState;
  /** Qué hace en la marcha, si el tren va por partes. Sin papel, una pieza de movimiento lo hace todo. */
  driveRole?: DriveRole;
  /** Montura que la lleva. Varias piezas pueden compartir una. */
  linkedTo?: InstanceId;
  /** Canal, si es un sensor. */
  channel?: SignalChannel;
  /** Disparos del arma o unidades del kit que quedan a su alcance. La cuenta la lleva el inventario (equipo J). */
  supplyUnits?: number;
  /** Salud (0 a 1) que aún puede recuperar en esta batalla. Ausente = sin tope. */
  repairLeft?: number;
  /** Lo que guarda, si es un depósito, un cargador o un recipiente transportado. */
  store?: StoreView;
}

/** Existencias de un recipiente propio, en la unidad mínima del recurso. */
export interface StoreView {
  /** `null` = vacío. */
  resource: VersionedRef | null;
  units: number;
  /** Parte de `units` ya apartada para otra operación: no se puede gastar. */
  reservedUnits: number;
  /** Volumen ocupado, de 0 a 1. */
  fill: number;
  /** `true` = alimenta a las piezas del vehículo. Un bidón transportado, no. */
  feeds: boolean;
}

/** La configuración llega validada: si falta una ficha es un error de quien llama, no del bot. */
function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what}: no existe; valida antes la configuración`);
  return value;
}

/** Unidades que alimentan a esta pieza: disparos compatibles para un arma, repuestos para un kit. */
function supplyOf(
  def: ComponentDef,
  entry: VehicleModuleEntry,
  config: VehicleConfig,
  catalog: VehicleCatalog,
  stock: readonly InitialStockEntry[],
): number | undefined {
  const wanted = def.repairKit?.resource;
  if (def.category !== "weapon" && wanted === undefined) return undefined;
  // Forma clásica: los disparos van con el arma.
  if (entry.ammo !== undefined) return must(findComponent(catalog, entry.ammo), entry.ammo).rounds ?? 0;
  const feeding = new Set(
    config.modules
      .filter((m) => must(findComponent(catalog, m.moduleId), m.moduleId).container?.feeds)
      .map((m) => m.instanceId),
  );
  return stock
    .filter((s) => feeding.has(s.container))
    .filter((s) => {
      const resource = must(findResource(catalog, s.resourceRef), s.resourceRef);
      if (wanted !== undefined) return resource.id === wanted;
      return resource.ammoRef !== undefined && def.acceptsAmmo?.includes(splitVersioned(resource.ammoRef).base);
    })
    .reduce((sum, s) => sum + s.units, 0);
}

/** Pieza montada tal como sale de la ficha: nada de esto cambia durante la batalla. */
export interface MountedPart {
  entry: VehicleModuleEntry;
  def: ComponentDef;
  slot: VehicleSlotDef;
  /** Sin existencias y con el arco entero. */
  view: OwnComponent;
  /** Ranuras cuyo estorbo limita su arco: la suya y las de las armas que lleva. */
  arcSlots: readonly string[];
}

const healthy = (hp: number) => ({
  enabled: true,
  state: "operational" as const,
  hpMax: hp,
  integrity: 1,
  readyInTicks: 0,
});

/** La parte fija de `ownComponents`. Quien pregunta en cada ciclo la calcula una vez por vehículo y la guarda. */
export function mountedParts(config: VehicleConfig, catalog: VehicleCatalog): MountedPart[] {
  const chassis = must(findChassis(catalog, config.chassis), config.chassis);
  return config.modules.map((entry): MountedPart => {
    const { instanceId, moduleId, linkedTo } = entry;
    const def = must(findComponent(catalog, moduleId), moduleId);
    const slot = must(
      chassis.slots.find((s) => s.id === entry.slot),
      entry.slot,
    );
    const capabilities = capabilitiesOf(def, slot, entry);
    const view: OwnComponent = {
      instanceId,
      moduleId,
      slot: entry.slot,
      zone: slot.zone,
      capabilities,
      ...healthy(must(def.hp, `${moduleId}.hp`)),
    };
    const turn = def.mount ?? slot.mount;
    if (turn && capabilities.includes("aim")) {
      const { turretArcRad, turretRateRads } = turn;
      view.mount = { facingRad: slot.facingRad, turretArcRad, turretRateRads, offsetRad: 0 };
    }
    if (def.power?.perActionEU !== undefined) view.actionCostEU = def.power.perActionEU;
    if (linkedTo !== undefined) view.linkedTo = linkedTo;
    if (def.sensorType !== undefined) view.channel = def.sensorType;
    if (def.driveRole !== undefined) view.driveRole = def.driveRole;
    // Lo que estorba a un arma vinculada estorba a la montura que la lleva.
    const arcSlots = [entry.slot, ...config.modules.filter((x) => x.linkedTo === instanceId).map((x) => x.slot)];
    return { entry, def, slot, view, arcSlots };
  });
}

/**
 * Inventario de piezas de un vehículo YA VALIDADO (`validateVehicle`), sanas y encendidas: lo que el bot encuentra al
 * empezar. `stock` son las existencias del momento. La carga exterior reduce aquí el arco de las monturas que estorba.
 * `parts` ha de ser `mountedParts` de esa misma configuración; `carried` y `stock` sí pueden haber cambiado.
 */
export function ownComponents(
  config: VehicleConfig,
  catalog: VehicleCatalog,
  stock: readonly InitialStockEntry[] = config.stock,
  parts: readonly MountedPart[] = mountedParts(config, catalog),
): OwnComponent[] {
  const chassis = must(findChassis(catalog, config.chassis), config.chassis);
  const carrierSlot = (id: InstanceId): VehicleSlotDef =>
    must(
      parts.find((p) => p.entry.instanceId === id),
      id,
    ).slot;

  const loaded = config.carried.map((c) => carrierSlot(c.carrier)).filter((slot) => slot.exposure === "external");
  const arcLimits = chassis.zones
    .filter((z) => loaded.some((slot) => slot.zone === z.zone))
    .flatMap((z) => z.externalLoad?.obstructions ?? [])
    .flatMap((o) => (o.kind === "limits_arc" ? [o] : []));

  const mounted = parts.map(({ entry, def, view, arcSlots }): OwnComponent => {
    const part: OwnComponent = { ...view, capabilities: [...view.capabilities] };
    if (view.mount) {
      const limits = arcLimits.filter((o) => arcSlots.includes(o.slot)).map((o) => o.arcRad);
      part.mount = { ...view.mount, turretArcRad: Math.min(view.mount.turretArcRad, ...limits) };
    }
    const supply = supplyOf(def, entry, config, catalog, stock);
    if (supply !== undefined) part.supplyUnits = supply;
    return part;
  });

  const carried = config.carried.map((c): OwnComponent => ({
    instanceId: c.instanceId,
    moduleId: c.containerRef,
    carrier: c.carrier,
    zone: carrierSlot(c.carrier).zone,
    capabilities: ["store"],
    ...healthy(must(findContainer(catalog, c.containerRef), c.containerRef).hp),
  }));
  return [...mounted, ...carried];
}

/** Estado resumido por función. Se combinan: un vehículo inmóvil puede seguir disparando, viendo y hablando. */
export type FunctionState = "ok" | "degraded" | "lost";
export interface VehicleStatus {
  mobility: FunctionState;
  weapons: FunctionState;
  perception: FunctionState;
  power: FunctionState;
}

export interface ActiveOrder {
  orderId: string;
  action: OrderAction;
  /** Pieza que trabaja, o de la que sale la carga. */
  component: InstanceId;
  /** Pieza que se repara (fuera de servicio mientras dura) o a la que va la carga. */
  target?: InstanceId;
  /** Avance de 0 a 1. */
  progress: number;
}

export interface SelfView {
  alive: boolean;
  position: Vec2;
  headingRad: number;
  /** Parado del todo, según la física. Reparar lo exige. */
  stopped: boolean;
  /** Salud del casco, de 0 a 1. */
  hullIntegrity: number;
  /** Masa total de ahora, con lo que lleva dentro. */
  massKg?: number;
  energy: { storedEU: number; capacityEU: number };
  status: VehicleStatus;
  components: OwnComponent[];
  activeOrders: ActiveOrder[];
  /** Lectura de la marcha. Ausente si el motor no la da. */
  motion?: MotionReading;
}

/** Lo que el bot nota de su propia marcha. Nunca el nombre ni los números del terreno. */
export interface MotionReading {
  /** Velocidad real hacia el morro; negativa, hacia atrás. */
  speedMs: number;
  /** Parte de la velocidad que va de lado, de 0 a 1. Parado, 0. */
  slip: number;
  /** Unidades de combustible que gastó la marcha en el último tick. */
  fuelUnits: number;
}

/** Encendida, entera y con servicio. */
export const isWorking = (c: OwnComponent) => c.enabled && c.state !== "destroyed" && c.state !== "offline";
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byInstance = (a: OwnComponent, b: OwnComponent) => compareText(a.instanceId, b.instanceId);

/** Piezas con esa capacidad, siempre en el mismo orden (por identificador). `onlyWorking` deja fuera apagadas y rotas. */
export function findByCapability(
  components: readonly OwnComponent[],
  capability: Capability,
  onlyWorking = false,
): OwnComponent[] {
  return components
    .filter((c) => c.capabilities.includes(capability) && (!onlyWorking || isWorking(c)))
    .sort(byInstance);
}

/** Cada función se mira por separado. Sin ninguna pieza que funcione: perdida. Alguna rota, apagada o dañada: degradada. */
export function statusOf(components: readonly OwnComponent[]): VehicleStatus {
  const of = (capability: Capability): FunctionState => {
    const all = findByCapability(components, capability);
    if (!all.some(isWorking)) return "lost";
    return all.every((c) => isWorking(c) && c.state === "operational") ? "ok" : "degraded";
  };
  // Con el tren por partes, sin motor, sin transmisión o sin los dos lados no se mueve aunque lo demás funcione.
  const drive = findByCapability(components, "move");
  const split = drive.some((c) => c.driveRole !== undefined);
  const runs = (role: DriveRole) => drive.some((c) => c.driveRole === role && isWorking(c));
  const stuck = split && !(runs("engine") && runs("transmission") && (runs("left") || runs("right")));
  return { mobility: stuck ? "lost" : of("move"), weapons: of("fire"), perception: of("sense"), power: of("power") };
}

// ─────────────────────────────────────────── Órdenes ───────────────────────────────────────────

interface OrderBase {
  /** Lo elige el bot. Sirve para reconocer la respuesta y para cancelar. */
  orderId: string;
}
/** Orienta una montura hasta un ángulo, respecto al morro (`hull`) o al mapa (`world`). */
export interface AimAngleOrder extends OrderBase {
  action: "aim";
  component: InstanceId;
  mode: "angle";
  angleRad: number;
  frame: "hull" | "world";
}
/** Gira una montura a una velocidad: positiva hacia la izquierda, 0 = quieta. Se detiene en el tope del arco. */
export interface AimRateOrder extends OrderBase {
  action: "aim";
  component: InstanceId;
  mode: "rate";
  rateRads: number;
}
export interface SetEnabledOrder extends OrderBase {
  action: "set_enabled";
  component: InstanceId;
  enabled: boolean;
}
export interface FireOrder extends OrderBase {
  action: "fire";
  component: InstanceId;
}
/** `component` es el kit; `target`, la pieza propia que se repara. */
export interface RepairOrder extends OrderBase {
  action: "repair";
  component: InstanceId;
  target: InstanceId;
}
/** Pasa `units` unidades mínimas de un recipiente propio (`component`) a otro (`target`). */
export interface TransferOrder extends OrderBase {
  action: "transfer";
  component: InstanceId;
  target: InstanceId;
  units: number;
}
/** Cambia un recipiente transportado (`component`) de bodega o soporte (`target`), con lo que lleve dentro. */
export interface StowOrder extends OrderBase {
  action: "stow";
  component: InstanceId;
  target: InstanceId;
}
/** Detiene una orden en curso. Lo ya consumido y lo ya reparado se conservan. */
export interface CancelOrder extends OrderBase {
  action: "cancel";
  cancelOrderId: string;
}
/** Órdenes que tardan y gastan o mueven existencias: su respuesta la da el inventario. */
export type HandlingOrder = RepairOrder | TransferOrder | StowOrder;
export type Order = AimAngleOrder | AimRateOrder | SetEnabledOrder | FireOrder | CancelOrder | HandlingOrder;
export type OrderAction = Order["action"];

/** Motivos por los que una orden no se cumple. El código es estable; el texto es para personas. */
export const ORDER_CODES = {
  invalid_order: "La orden está mal escrita.",
  not_available: "Esa acción no está disponible en esta batalla.",
  too_many_orders: "Hay demasiadas órdenes en el mismo ciclo.",
  duplicate_order_id: "Ese identificador de orden ya está en uso.",
  conflicting_order: "Otra orden del mismo ciclo ya usa esa pieza para lo mismo.",
  vehicle_destroyed: "El vehículo está destruido.",
  unknown_component: "No tienes ninguna pieza con ese identificador.",
  missing_capability: "Esa pieza no sabe hacer eso.",
  module_destroyed: "La pieza está rota.",
  component_inactive: "La pieza está apagada.",
  reactivating: "La pieza todavía no se puede encender.",
  out_of_arc: "Ese ángulo queda fuera del giro de la montura.",
  rate_exceeded: "Esa velocidad de giro supera el máximo de la montura.",
  cooldown: "La pieza aún se está preparando para el siguiente uso.",
  no_ammo: "No queda munición.",
  no_energy: "No hay energía suficiente.",
  critical_failure: "La pieza está muy dañada y ha fallado esta vez.",
  no_supplies: "No quedan suministros de reparación.",
  not_stopped: "Para reparar, el vehículo tiene que estar parado.",
  repair_in_progress: "Ya hay una reparación en marcha.",
  invalid_target: "Esa pieza no puede ser a la vez el origen y el destino.",
  under_repair: "La pieza se está reparando y no se puede usar hasta que termine.",
  nothing_to_repair: "La pieza no necesita reparación.",
  repair_limit_reached: "Esa pieza ya ha recuperado todo lo permitido en esta batalla.",
  order_not_found: "No hay ninguna orden en curso con ese identificador.",
  interrupted_by_damage: "Un impacto ha interrumpido la orden.",
} as const;
export type OrderCode = keyof typeof ORDER_CODES;

export type OrderStatus = "accepted" | "in_progress" | "completed" | "rejected" | "cancelled" | "interrupted";
export interface OrderResult {
  /** `null` si la orden no traía un identificador válido. */
  orderId: string | null;
  tick: number;
  status: OrderStatus;
  /** Sólo en `rejected` e `interrupted`. Los del inventario llegan siempre por `inventoryOrderResult`. */
  code?: OrderCode | ReturnType<typeof errorForBot>;
}

/** Respuesta del inventario a la orden de un bot. De lo ajeno sólo sabe que no se pudo: ni si existe ni cuánto hay. */
export function inventoryOrderResult(orderId: string, tick: number, bot: string, r: InventoryResult): OrderResult {
  return r.ok === true
    ? { orderId, tick, status: "accepted" }
    : { orderId, tick, status: "rejected", code: errorForBot(r, bot) };
}

/** Tope técnico de órdenes por ciclo, para acotar el trabajo del motor. No es un valor de equilibrio. */
export const MAX_ORDERS_PER_CYCLE = 32;
const ORDER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;
/** Holgura de redondeo: una montura parada en el tope está dentro de su arco. */
const ARC_EPSILON = 1e-6;

const isOrderId = (v: unknown): v is string => typeof v === "string" && ORDER_ID_PATTERN.test(v);
const isInstanceId = (v: unknown): v is InstanceId => typeof v === "string" && INSTANCE_ID_PATTERN.test(v);
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isUnitCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Forma exacta de una orden: ni campos de menos ni de más. `null` = mal escrita. */
export function parseOrder(raw: unknown): Order | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const { orderId, component } = o;
  if (!isOrderId(orderId)) return null;
  const has = (...fields: string[]) =>
    Object.keys(o).length === fields.length + 2 && fields.every((f) => Object.hasOwn(o, f));

  if (o.action === "cancel") {
    return has("cancelOrderId") && isOrderId(o.cancelOrderId)
      ? { orderId, action: "cancel", cancelOrderId: o.cancelOrderId }
      : null;
  }
  if (!isInstanceId(component)) return null;
  switch (o.action) {
    case "aim":
      if (o.mode === "angle" && has("component", "mode", "angleRad", "frame") && isNumber(o.angleRad)) {
        return o.frame === "hull" || o.frame === "world"
          ? { orderId, action: "aim", component, mode: "angle", angleRad: o.angleRad, frame: o.frame }
          : null;
      }
      return o.mode === "rate" && has("component", "mode", "rateRads") && isNumber(o.rateRads)
        ? { orderId, action: "aim", component, mode: "rate", rateRads: o.rateRads }
        : null;
    case "set_enabled":
      return has("component", "enabled") && typeof o.enabled === "boolean"
        ? { orderId, action: "set_enabled", component, enabled: o.enabled }
        : null;
    case "fire":
      return has("component") ? { orderId, action: "fire", component } : null;
    case "repair":
      return has("component", "target") && isInstanceId(o.target)
        ? { orderId, action: "repair", component, target: o.target }
        : null;
    case "transfer":
      return has("component", "target", "units") && isInstanceId(o.target) && isUnitCount(o.units)
        ? { orderId, action: "transfer", component, target: o.target, units: o.units }
        : null;
    case "stow":
      return has("component", "target") && isInstanceId(o.target)
        ? { orderId, action: "stow", component, target: o.target }
        : null;
    default:
      return null;
  }
}

const NEEDS: Readonly<Record<Exclude<OrderAction, "cancel">, Capability>> = {
  aim: "aim",
  fire: "fire",
  repair: "repair",
  set_enabled: "toggle",
  transfer: "store",
  stow: "store",
};

/** Motivo por el que esta orden no vale ahora, o `null`. Recibe sólo lo que el propio bot ve. */
export function orderProblem(order: Order, self: SelfView): OrderCode | null {
  if (!self.alive) return "vehicle_destroyed";
  if (order.action === "cancel") {
    return self.activeOrders.some((a) => a.orderId === order.cancelOrderId) ? null : "order_not_found";
  }
  const own = (id: InstanceId) => self.components.find((c) => c.instanceId === id);
  const c = own(order.component);
  if (!c) return "unknown_component";
  if (!c.capabilities.includes(NEEDS[order.action])) return "missing_capability";
  const underRepair = (x: OwnComponent) =>
    self.activeOrders.some((a) => a.action === "repair" && a.target === x.instanceId);
  if (underRepair(c)) return "under_repair";
  if (c.state === "destroyed") return "module_destroyed";

  if (order.action === "set_enabled") {
    return order.enabled && !c.enabled && c.readyInTicks > 0 ? "reactivating" : null;
  }
  if (!isWorking(c)) return "component_inactive";

  switch (order.action) {
    case "aim":
      if (!c.mount) return "missing_capability";
      if (order.mode === "rate") {
        return Math.abs(order.rateRads) > c.mount.turretRateRads + ARC_EPSILON ? "rate_exceeded" : null;
      }
      return withinArc(c.mount, targetOffset(c.mount, order, self.headingRad)) ? null : "out_of_arc";
    case "fire": {
      if (c.readyInTicks > 0) return "cooldown";
      if ((c.supplyUnits ?? 0) <= 0) return "no_ammo";
      if (self.energy.storedEU < (c.actionCostEU ?? 0)) return "no_energy";
      const mount = c.linkedTo === undefined ? c.mount : own(c.linkedTo)?.mount;
      return mount && !withinArc(mount, mount.offsetRad) ? "out_of_arc" : null;
    }
    case "repair": {
      const target = own(order.target);
      if (!target) return "unknown_component";
      if (target === c) return "invalid_target";
      if (self.activeOrders.some((a) => a.action === "repair")) return "repair_in_progress";
      if (!self.stopped) return "not_stopped";
      if ((c.supplyUnits ?? 0) <= 0) return "no_supplies";
      if (target.integrity >= 1) return "nothing_to_repair";
      return target.repairLeft !== undefined && target.repairLeft <= 0 ? "repair_limit_reached" : null;
    }
    case "transfer":
    case "stow": {
      // Si es compatible, cabe o pesa demasiado lo decide el inventario.
      const target = own(order.target);
      if (!target) return "unknown_component";
      if (target === c) return "invalid_target";
      if (!target.capabilities.includes("store")) return "missing_capability";
      if (order.action === "stow" && c.carrier === undefined) return "missing_capability";
      if (underRepair(target)) return "under_repair";
      return target.state === "destroyed" ? "module_destroyed" : null;
    }
  }
}

/**
 * Lo que mandó un bot, reducido a algo pequeño y seguro de guardar: órdenes bien escritas o, de las demás, sólo su
 * identificador. `evaluateOrders` responde lo mismo a esto que a lo original, y repetirlo no cambia nada.
 */
export function normalizeOrders(raw: unknown): (Order | { orderId: string } | null)[] {
  if (!Array.isArray(raw)) return [null];
  const kept = raw.slice(0, MAX_ORDERS_PER_CYCLE).map((item) => {
    const id = (item as { orderId?: unknown } | null)?.orderId;
    return parseOrder(item) ?? (isOrderId(id) ? { orderId: id } : null);
  });
  // Una entrada de más basta para que la respuesta siga diciendo que sobraban.
  return raw.length > MAX_ORDERS_PER_CYCLE ? [...kept, null] : kept;
}

/**
 * Lo que una orden ocupa durante el ciclo. Encender, apagar y reparar piden la pieza en exclusiva; girar y disparar la misma
 * pieza son compatibles. Sólo cabe una reparación, sea cual sea el kit.
 */
function claimsOf(order: Order): { exclusive: string[]; shared: string[] } {
  switch (order.action) {
    case "cancel":
      return { exclusive: [`cancel:${order.cancelOrderId}`], shared: [] };
    case "repair":
      return { exclusive: ["repair:", `part:${order.component}`, `part:${order.target}`], shared: [] };
    case "set_enabled":
      return { exclusive: [`part:${order.component}`], shared: [] };
    case "transfer":
    case "stow":
      return {
        exclusive: [`${order.action}:${order.component}`],
        shared: [`part:${order.component}`, `part:${order.target}`],
      };
    default:
      return { exclusive: [`${order.action}:${order.component}`], shared: [`part:${order.component}`] };
  }
}

/**
 * Juzga las órdenes de un ciclo, en el orden en que el bot las escribió y todas contra el mismo estado inicial. Devuelve
 * una respuesta por orden y las aceptadas. Si dos chocan por una pieza, vale la primera válida. `raw` es lo que mandó el
 * bot, sin comprobar: nada de lo que traiga puede lanzar. `actions` son las acciones disponibles en esta batalla.
 */
export function evaluateOrders(
  raw: unknown,
  self: SelfView,
  tick: number,
  actions?: readonly OrderAction[],
): { results: OrderResult[]; accepted: Order[] } {
  if (!Array.isArray(raw)) {
    return { results: [{ orderId: null, tick, status: "rejected", code: "invalid_order" }], accepted: [] };
  }
  const results: OrderResult[] = [];
  const accepted: Order[] = [];
  const ids = new Set(self.activeOrders.map((a) => a.orderId));
  const taken = new Set<string>();
  const shared = new Set<string>();

  for (const item of raw.slice(0, MAX_ORDERS_PER_CYCLE)) {
    const order = parseOrder(item);
    if (!order) {
      const id = (item as { orderId?: unknown } | null)?.orderId;
      results.push({ orderId: isOrderId(id) ? id : null, tick, status: "rejected", code: "invalid_order" });
      continue;
    }
    const { orderId } = order;
    const claims = claimsOf(order);
    const clash =
      claims.exclusive.some((k) => taken.has(k) || shared.has(k)) || claims.shared.some((k) => taken.has(k));
    const code = ids.has(orderId)
      ? "duplicate_order_id"
      : actions && !actions.includes(order.action)
        ? "not_available"
        : (orderProblem(order, self) ?? (clash ? "conflicting_order" : null));
    ids.add(orderId);
    if (code) {
      results.push({ orderId, tick, status: "rejected", code });
      continue;
    }
    claims.exclusive.forEach((k) => taken.add(k));
    claims.shared.forEach((k) => shared.add(k));
    accepted.push(order);
    results.push({ orderId, tick, status: "accepted" });
  }
  // Una sola respuesta por todas las que sobran: mandar miles no debe costar miles de respuestas.
  if (raw.length > MAX_ORDERS_PER_CYCLE) {
    results.push({ orderId: null, tick, status: "rejected", code: "too_many_orders" });
  }
  return { results, accepted };
}

// ─────────────────────────────────────────── Giro de la montura ───────────────────────────────────────────

const isLimited = (m: MountState) => m.turretArcRad < Math.PI * 2 - ARC_EPSILON;
const withinArc = (m: MountState, offsetRad: number) =>
  !isLimited(m) || Math.abs(offsetRad) <= m.turretArcRad / 2 + ARC_EPSILON;

/** Ángulo pedido, respecto a hacia dónde mira la ranura, en (−π, π]. */
function targetOffset(m: MountState, aim: Pick<AimAngleOrder, "angleRad" | "frame">, headingRad: number): number {
  return normalizeAngle(aim.angleRad - (aim.frame === "world" ? headingRad : 0) - m.facingRad);
}

/** Dirección actual de la montura en el mapa. */
export function mountHeading(m: MountState, headingRad: number): number {
  return normalizeAngle(headingRad + m.facingRad + m.offsetRad);
}

export type AimTarget = Pick<AimAngleOrder, "mode" | "angleRad" | "frame"> | Pick<AimRateOrder, "mode" | "rateRads">;

/**
 * Avanza el giro `ticks` ticks. `performance` (0 a 1) reduce la velocidad de una pieza dañada. Con arco limitado nunca se
 * pasa del tope ni ataja por la zona prohibida. Si el vehículo gira y el objetivo sale del arco, espera en el tope. Si una
 * carga reduce el arco y deja la montura fuera, puede volver, sin saltos, pero no alejarse más.
 */
export function stepMount(m: MountState, aim: AimTarget, headingRad: number, performance = 1, ticks = 1): MountState {
  const limited = isLimited(m);
  const half = m.turretArcRad / 2;
  const rate = m.turretRateRads * clamp(performance, 0, 1);
  const seconds = TICK_DT * ticks;
  let step: number;
  if (aim.mode === "rate") {
    step = clamp(aim.rateRads, -rate, rate) * seconds;
  } else {
    const want = targetOffset(m, aim, headingRad);
    const diff = limited ? clamp(want, -half, half) - m.offsetRad : normalizeAngle(want - m.offsetRad);
    step = clamp(diff, -rate * seconds, rate * seconds);
  }
  const next = m.offsetRad + step;
  const offsetRad = limited
    ? clamp(next, Math.min(-half, m.offsetRad), Math.max(half, m.offsetRad))
    : normalizeAngle(next);
  return { ...m, offsetRad };
}

// ─────────────────────────────────────────── Señales ───────────────────────────────────────────

/** Canales de detección: los del motor (`optical` = cámara), más calor y emisiones. La radio comunica, no detecta. */
export type SignalChannel = Exclude<InterferenceChannel, "radio"> | "thermal" | "emissions";

export interface ChannelRule {
  /** Clases gruesas que distingue el canal. Nunca una identidad ni un modelo. */
  kinds: readonly string[];
  /** ¿Mide distancia? Si no, sólo da la dirección. */
  ranged: boolean;
}
export const CHANNEL_RULES: Readonly<Record<SignalChannel, ChannelRule>> = {
  lidar: { kinds: ["surface"], ranged: true },
  radar: { kinds: ["echo", "projectile"], ranged: true },
  proximity: { kinds: ["presence"], ranged: false },
  acoustic: { kinds: ["gunshot", "engine", "explosion", "projectile"], ranged: false },
  optical: { kinds: ["shape", "projectile"], ranged: false },
  thermal: { kinds: ["heat"], ranged: false },
  emissions: { kinds: ["transmission", "beacon"], ranged: false },
};

/** Cuánto se nota algo por cada canal (0 = nada). Amplía la `Signature` del motor con los canales nuevos. */
export type SignalSignature = Readonly<Partial<Record<SignalChannel, number>>>;

/**
 * Señal que recibe el bot. No lleva identificador de lo detectado ni número de contacto: unir señales de ciclos distintos
 * en una trayectoria es trabajo del bot.
 */
export interface Signal {
  /** Sensor propio que la captó. */
  sensor: InstanceId;
  channel: SignalChannel;
  kind: string;
  /** Dirección en el mapa, en (−π, π]. */
  bearingRad: number;
  /** Sólo en los canales que miden distancia. */
  distanceM?: number;
  /** Error posible de la distancia. */
  errorM?: number;
  /** De 0 a 1. */
  intensity: number;
}

// ─────────────────────────────────────────── Observación ───────────────────────────────────────────

export interface TeamMessage {
  from: string;
  /** Contenido opaco, en base64. */
  data: string;
  sentTick: number;
}
export interface KnownPlace {
  id: string;
  kind: string;
  position: Vec2;
}
export interface Observation {
  tick: number;
  self: SelfView;
  signals: Signal[];
  radio: TeamMessage[];
  /** Lugares públicos del mapa y los que tu equipo conoce por reglamento. */
  places: KnownPlace[];
  score: Record<string, number>;
  /** Respuesta a tus órdenes, incluidas las que terminan o se interrumpen más tarde. */
  results: OrderResult[];
}

/** Lo que mide un sensor DENTRO del motor: lleva la verdad completa. Nunca sale tal cual. */
export interface InternalReading extends Signal {
  sourceId: string;
  sourceTeam: string | null;
  sourcePosition: Vec2;
  sourceVelocity: Vec2;
}
/** Un vehículo dentro del motor. Puede llevar más campos de los declarados (memoria, formación…): el filtro no los copia. */
export interface InternalVehicle {
  id: string;
  team: string;
  self: Omit<SelfView, "status">;
  readings: InternalReading[];
  /** Mensajes ya entregados por alcance; `team` lo fija el motor con el equipo del emisor. */
  inbox: (TeamMessage & { team: string })[];
  results: OrderResult[];
}
export interface InternalPlace extends KnownPlace {
  /** `secret`: oculto o sólo localizable por su baliza. Nunca sale en `places`. */
  visibility: "public" | "team" | "secret";
  team: string | null;
}
export interface InternalWorld {
  tick: number;
  vehicles: InternalVehicle[];
  places: InternalPlace[];
  score: Record<string, number>;
}

/** Redondeo a 6 decimales, sin −0: el mismo número en todas las plataformas y en los dos lenguajes. */
const r6 = (n: number) => Math.round(n * 1e6) / 1e6 + 0;
const point = (p: Vec2): Vec2 => ({ x: r6(p.x), y: r6(p.y) });

function componentView(c: OwnComponent): OwnComponent {
  const view: OwnComponent = {
    instanceId: c.instanceId,
    moduleId: c.moduleId,
    zone: c.zone,
    capabilities: [...c.capabilities],
    enabled: c.enabled,
    state: c.state,
    hpMax: r6(c.hpMax),
    integrity: r6(c.integrity),
    readyInTicks: c.readyInTicks,
  };
  if (c.slot !== undefined) view.slot = c.slot;
  if (c.carrier !== undefined) view.carrier = c.carrier;
  if (c.actionCostEU !== undefined) view.actionCostEU = r6(c.actionCostEU);
  if (c.mount) {
    view.mount = {
      facingRad: r6(c.mount.facingRad),
      turretArcRad: r6(c.mount.turretArcRad),
      turretRateRads: r6(c.mount.turretRateRads),
      offsetRad: r6(c.mount.offsetRad),
    };
  }
  if (c.linkedTo !== undefined) view.linkedTo = c.linkedTo;
  if (c.channel !== undefined) view.channel = c.channel;
  if (c.driveRole !== undefined) view.driveRole = c.driveRole;
  if (c.supplyUnits !== undefined) view.supplyUnits = c.supplyUnits;
  if (c.repairLeft !== undefined) view.repairLeft = r6(c.repairLeft);
  if (c.store) {
    const { resource, units, reservedUnits, fill, feeds } = c.store;
    view.store = { resource, units, reservedUnits, fill: r6(fill), feeds };
  }
  return view;
}

function resultView(r: OrderResult): OrderResult {
  const view: OrderResult = { orderId: r.orderId, tick: r.tick, status: r.status };
  if (r.code !== undefined) view.code = r.code;
  return view;
}

/** Una lectura sólo llega si la captó un sensor propio, encendido, no roto y de ese canal. */
function signalView(r: InternalReading, sensors: readonly OwnComponent[]): Signal | null {
  const rule = Object.hasOwn(CHANNEL_RULES, r.channel) ? CHANNEL_RULES[r.channel] : undefined;
  if (!rule || !rule.kinds.includes(r.kind)) return null;
  if (!sensors.some((s) => s.instanceId === r.sensor && s.channel === r.channel)) return null;
  const view: Signal = {
    sensor: r.sensor,
    channel: r.channel,
    kind: r.kind,
    bearingRad: r6(normalizeAngle(r.bearingRad)),
    intensity: r6(clamp(r.intensity, 0, 1)),
  };
  if (rule.ranged && r.distanceM !== undefined) view.distanceM = r6(r.distanceM);
  if (rule.ranged && r.errorM !== undefined) view.errorM = r6(r.errorM);
  return view;
}

/** Orden por lo que el bot ya ve. El orden interno del motor diría en qué puesto se creó cada vehículo. */
function compareSignals(a: Signal, b: Signal): number {
  return (
    compareText(a.sensor, b.sensor) ||
    compareText(a.kind, b.kind) ||
    a.bearingRad - b.bearingRad ||
    (a.distanceM ?? 0) - (b.distanceM ?? 0) ||
    (a.errorM ?? 0) - (b.errorM ?? 0) ||
    a.intensity - b.intensity
  );
}

/**
 * Observación de UN bot a partir del estado completo del motor. Es la única puerta: todo lo que sale está escrito aquí.
 * Los identificadores de vehículo de `radio[].from` los traduce después `BotIdBook` (packages/projection).
 */
export function filterObservation(world: InternalWorld, observerId: string): Observation {
  const me = world.vehicles.find((v) => v.id === observerId);
  if (!me) throw new Error("filterObservation: el observador no está en la batalla");
  const s = me.self;
  const sensors = s.alive ? findByCapability(s.components, "sense", true) : [];
  return {
    tick: world.tick,
    self: {
      alive: s.alive,
      position: point(s.position),
      headingRad: r6(s.headingRad),
      stopped: s.stopped,
      hullIntegrity: r6(s.hullIntegrity),
      ...(s.massKg !== undefined ? { massKg: r6(s.massKg) } : {}),
      energy: { storedEU: r6(s.energy.storedEU), capacityEU: r6(s.energy.capacityEU) },
      status: statusOf(s.components),
      components: s.components.map(componentView).sort(byInstance),
      ...(s.motion
        ? {
            motion: {
              speedMs: r6(s.motion.speedMs),
              slip: r6(clamp(s.motion.slip, 0, 1)),
              fuelUnits: s.motion.fuelUnits,
            },
          }
        : {}),
      activeOrders: s.activeOrders.map((a) => ({
        orderId: a.orderId,
        action: a.action,
        component: a.component,
        ...(a.target !== undefined ? { target: a.target } : {}),
        progress: r6(a.progress),
      })),
    },
    signals: me.readings
      .map((r) => signalView(r, sensors))
      .filter((x): x is Signal => x !== null)
      .sort(compareSignals),
    radio: me.inbox
      .filter((m) => s.alive && m.team === me.team)
      .map((m) => ({ from: m.from, data: m.data, sentTick: m.sentTick })),
    places: world.places
      .filter((p) => p.visibility === "public" || (p.visibility === "team" && p.team === me.team))
      .map((p) => ({ id: p.id, kind: p.kind, position: point(p.position) }))
      .sort((a, b) => compareText(a.id, b.id)),
    score: { ...world.score },
    results: me.results.map(resultView),
  };
}

// ─────────────────────────────────────────── Impacto en una zona ───────────────────────────────────────────

/**
 * Lo que un impacto comunica a los demás equipos (interno, no sale al bot): J recalcula el contenido de la pieza dañada y K
 * la masa y el movimiento. No calcula daño: la única fórmula sigue siendo `resolveDamage` del motor.
 */
export interface ImpactEffect {
  tick: number;
  /** Orden estable dentro del tick. */
  seq: number;
  vehicleId: string;
  /** Pieza dañada y su zona; `null` si el impacto sólo alcanzó el casco o el blindaje. */
  component: InstanceId | null;
  zone: VehicleZone | null;
  integrityBefore: number;
  integrityAfter: number;
  componentDestroyed: boolean;
  vehicleDestroyed: boolean;
}

/** Piezas que puede dañar un impacto en esa zona: las que no están rotas, en orden estable. */
export function damageableInZone(components: readonly OwnComponent[], zone: VehicleZone): OwnComponent[] {
  return components.filter((c) => c.zone === zone && c.integrity > 0).sort(byInstance);
}

/** Salud mínima de una pieza que sigue viva: no desaparece al redondear a 6 decimales. */
const MIN_INTEGRITY = 1e-6;

/** Traduce el registro de daño del motor (por ranura y en puntos) a la pieza concreta. La rotura la decide el motor. */
export function impactEffect(
  record: Pick<DamageRecord, "tick" | "moduleSlot" | "moduleDamage" | "moduleDestroyed" | "killed"> & {
    target: string;
  },
  seq: number,
  components: readonly OwnComponent[],
): ImpactEffect {
  const c = record.moduleSlot === null ? undefined : components.find((x) => x.slot === record.moduleSlot);
  const componentDestroyed = c !== undefined && record.moduleDestroyed;
  const after = c && !componentDestroyed ? Math.max(MIN_INTEGRITY, c.integrity - record.moduleDamage / c.hpMax) : 0;
  return {
    tick: record.tick,
    seq,
    vehicleId: record.target,
    component: c?.instanceId ?? null,
    zone: c?.zone ?? null,
    integrityBefore: c?.integrity ?? 0,
    integrityAfter: after,
    componentDestroyed,
    vehicleDestroyed: record.killed,
  };
}

/** Copia de las piezas con el impacto aplicado. Una pieza apagada sigue apagada mientras no se rompa. */
export function withImpact(components: readonly OwnComponent[], effect: ImpactEffect): OwnComponent[] {
  return components.map((c) => {
    if (c.instanceId !== effect.component) return c;
    const health = stateFromHealth(effect.integrityAfter);
    const state = c.state === "offline" && health !== "destroyed" ? "offline" : health;
    return { ...c, integrity: effect.integrityAfter, state };
  });
}
