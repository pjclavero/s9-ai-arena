/**
 * Bloque 27 · MANIPULACIÓN PROPIA: reparar con el kit, pasar unidades y cambiar un bidón de sitio, todo DENTRO de un
 * vehículo. Dueño: equipo J.
 *
 * Cada vehículo tiene como mucho una abierta. El inventario lleva el tiempo y las existencias; aquí se guarda qué orden la
 * abrió y cuánto se ha gastado en cada pieza. Lo llama `stepCargo`; el motor guarda `HandlingState` con el vehículo.
 *
 * Reparar: la salud sale SIEMPRE de las unidades gastadas, así que ni se cura gratis ni se pierde lo gastado en un punto a
 * medias: queda apuntado para esa pieza y lo aprovecha la siguiente reparación. El tope por pieza vale toda la batalla.
 */
import type { RepairKitDef, VehicleCatalog, VehicleConfig } from "./catalog.js";
import type { OrderCode, OrderResult } from "./control.js";
import {
  ENGINE_ACTOR,
  applyInventoryOp,
  availableUnits,
  errorForBot,
  type InventoryRules,
  type InventoryState,
  type Reservation,
} from "./inventory.js";
import { numberEngineOps, type EngineOp } from "./tick.js";
import { isUnits, type InstanceId, type VersionedRef } from "./units.js";
import { findComponent } from "./validate.js";

/** Orden ya juzgada con lo que el bot ve. `component` y `target` son siempre piezas o recipientes propios. */
export type HandlingRequest = { orderId: string; component: InstanceId; target: InstanceId } & (
  | { action: "repair" }
  | { action: "transfer"; units: number }
  /** Cambia un recipiente entero de bodega o soporte; conserva su identificador. */
  | { action: "stow" }
);

export interface OpenHandling {
  orderId: string;
  action: HandlingRequest["action"];
  component: InstanceId;
  target: InstanceId;
  /** Id de la reserva del inventario. */
  reservation: string;
  /** Unidades de la reserva. 0 en `stow`, que es indivisible. */
  units: number;
  /** Las que ya se han tenido en cuenta. */
  doneUnits: number;
}

/** Suministro gastado en una pieza en toda la batalla. Los puntos curados son `floor(units / unitsPerHp)`. */
export interface RepairSpent {
  component: InstanceId;
  /** Ficha del kit: dos kits distintos no gastan igual por punto. */
  kit: VersionedRef;
  units: number;
}

/** JSON puro y en orden: va en el hash y se guarda con el vehículo. */
export interface HandlingState {
  open: OpenHandling | null;
  repairs: RepairSpent[];
}
export const createHandling = (): HandlingState => ({ open: null, repairs: [] });

/** `cancelled`: lo para el propio bot. Un código: lo para otra cosa, y es el motivo que recibe. */
export type HandlingStop = "cancelled" | OrderCode;

export interface HandlingInput {
  config: VehicleConfig;
  state: HandlingState;
  /** En el orden en que las escribió el bot. Sólo cabe una abierta: las demás salen con `busy`. */
  requests?: readonly HandlingRequest[];
  /**
   * Detiene lo que estuviera abierto al empezar el tick; lo cumplido hasta ese instante ya cuenta. Un impacto, moverse o
   * quedarse sin kit sólo paran una reparación; `cancelled` para cualquiera.
   */
  stop?: HandlingStop;
  /**
   * Salud de una pieza montada al empezar el tick. `hpMax` es el de su ficha, el mismo que mira
   * `auditHandling`. `undefined` = no se puede reparar (un bidón).
   */
  part: (component: InstanceId) => { hp: number; hpMax: number } | undefined;
}

export interface HandlingStep {
  state: HandlingState;
  /** Puntos ENTEROS que el motor suma a la pieza, sin pasar de su máximo. */
  healed: { component: InstanceId; hp: number } | null;
  /** Para el bot, en orden. */
  results: OrderResult[];
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface Kit {
  ref: VersionedRef;
  def: RepairKitDef;
}
function kitOf(catalog: VehicleCatalog, config: VehicleConfig, component: InstanceId): Kit | undefined {
  const ref = config.modules.find((m) => m.instanceId === component)?.moduleId;
  const def = ref === undefined ? undefined : findComponent(catalog, ref)?.repairKit;
  return def && { ref: ref!, def };
}

const spentOn = (state: HandlingState, component: InstanceId, kit: VersionedRef): number =>
  state.repairs.find((r) => r.component === component && r.kit === kit)?.units ?? 0;

/** Puntos que esa pieza aún puede recuperar con ese kit, contando lo recuperado con cualquiera. */
function roomHp(catalog: VehicleCatalog, state: HandlingState, component: InstanceId, kit: Kit, hpMax: number): number {
  const recovered = state.repairs
    .filter((r) => r.component === component)
    .reduce((n, r) => n + Math.floor(r.units / findComponent(catalog, r.kit)!.repairKit!.unitsPerHp), 0);
  return Math.max(0, Math.floor((hpMax * kit.def.maxPerPartPermille) / 1000) - recovered);
}

/** Parte de la salud máxima (0 a 1) que esa pieza aún puede recuperar. `undefined` = el vehículo no lleva kit. */
export function repairLeftOf(
  catalog: VehicleCatalog,
  config: VehicleConfig,
  state: HandlingState,
  component: InstanceId,
  hpMax: number,
): number | undefined {
  const kits = config.modules.flatMap(({ instanceId: id }) => {
    const kit = kitOf(catalog, config, id);
    return kit ? [{ id, kit }] : [];
  });
  if (kits.length === 0) return undefined;
  const rooms = kits.filter((k) => k.id !== component).map((k) => roomHp(catalog, state, component, k.kit, hpMax));
  return Math.max(0, ...rooms) / hpMax;
}

/** Lo que hay abierto, para `SelfView.activeOrders`. `inventory` es el del comienzo del tick `tick`. */
export function activeOrdersOf(state: HandlingState, inventory: InventoryState, tick: number) {
  if (!state.open) return [];
  const { orderId, action, component, target, reservation, units } = state.open;
  const r = inventory.reservations.find((x) => x.id === reservation);
  if (!r) return [];
  const progress = r.kind === "haul" ? (tick - r.startTick) / (r.endTick - r.startTick) : r.doneUnits / units;
  return [{ orderId, action, component, target, progress }];
}

type Plan = { op: EngineOp; units: number } | { code: NonNullable<OrderResult["code"]> };

/**
 * Lo que se va a reparar: lo que falta, lo que deja el tope o lo que hay, lo menor. Gasta de UN recipiente, el que más
 * tenga; si queda más en otro, hace falta otra orden.
 */
function planRepair(
  catalog: VehicleCatalog,
  { config, state, part: partOf }: HandlingInput,
  inventory: InventoryState,
  vehicle: string,
  { component, target }: HandlingRequest,
): Plan {
  const kit = kitOf(catalog, config, component);
  if (!kit) return { code: "missing_capability" };
  if (component === target) return { code: "invalid_target" };
  const part = partOf(target);
  if (!part) return { code: "unknown_component" };
  const missing = Math.ceil(part.hpMax - part.hp);
  if (missing <= 0) return { code: "nothing_to_repair" };
  const room = roomHp(catalog, state, target, kit, part.hpMax);
  if (room === 0) return { code: "repair_limit_reached" };

  const { resource, unitsPerHp, ticksPerHp } = kit.def;
  const [source] = inventory.holders
    .find((h) => h.id === vehicle)!
    .containers.filter((c) => c.feeds && c.resource?.split("@")[0] === resource)
    .map((c) => ({ container: c.id, units: availableUnits(inventory, { holder: vehicle, container: c.id }) }))
    .sort((a, b) => b.units - a.units || compare(a.container, b.container));
  /** Lo gastado en un punto que quedó a medias. */
  const loose = spentOn(state, target, kit.ref) % unitsPerHp;
  const hp = source ? Math.min(missing, room, Math.floor((loose + source.units) / unitsPerHp)) : 0;
  if (hp === 0) return { code: "no_supplies" };
  const units = hp * unitsPerHp - loose;
  const ticks = Math.ceil((units * ticksPerHp) / unitsPerHp);
  return { op: { op: "use", from: { holder: vehicle, container: source.container }, units, ticks }, units };
}

function planOf(
  catalog: VehicleCatalog,
  input: HandlingInput,
  inventory: InventoryState,
  vehicle: string,
  request: HandlingRequest,
): Plan {
  const { component, target } = request;
  const from = { holder: vehicle, container: component };
  if (request.action === "repair") return planRepair(catalog, input, inventory, vehicle, request);
  if (request.action === "stow") {
    return { op: { op: "haul", from, to: { holder: vehicle, carrier: target, as: component } }, units: 0 };
  }
  const held = inventory.holders.find((h) => h.id === vehicle)!.containers.find((c) => c.id === component);
  if (!held) return { code: "unknown_container" };
  if (held.resource === null) return { code: "insufficient_units" };
  const { units } = request;
  return {
    op: { op: "transfer", from, to: { holder: vehicle, container: target }, resource: held.resource, units },
    units,
  };
}

/**
 * Un tick de un vehículo. `settled` es el inventario cumplido hasta el comienzo de `tick`; `after`, el mismo con todo lo
 * demás de ese tick ya aplicado. Devuelve `after` con lo que esta función cancela o abre. Sólo toca lo del vehículo, así que
 * da igual en qué orden se recorran.
 */
export function stepHandling(
  rules: InventoryRules,
  catalog: VehicleCatalog,
  vehicle: string,
  tick: number,
  input: HandlingInput,
  settled: InventoryState,
  after: InventoryState,
): { inventory: InventoryState; step: HandlingStep } {
  let inventory = after;
  const apply = (op: EngineOp) => {
    const r = applyInventoryOp(rules, inventory, tick, numberEngineOps(inventory, [op])[0]);
    inventory = r.state;
    return r;
  };
  const activeIn = (s: InventoryState, id: string): Reservation | undefined => s.reservations.find((r) => r.id === id);
  const results: OrderResult[] = [];
  const reply = (orderId: string, status: OrderResult["status"], code?: OrderResult["code"]): void => {
    results.push({ orderId, tick, status, ...(code === undefined ? {} : { code }) });
  };

  const { open } = input.state;
  let { repairs } = input.state;
  let healed: HandlingStep["healed"] = null;
  let current: OpenHandling | null = null;

  if (open) {
    // Lo cumplido hasta el comienzo del tick cuenta siempre, también si ahora se para.
    const running = activeIn(settled, open.reservation);
    const doneUnits = !running ? open.units : running.kind === "haul" ? 0 : running.doneUnits;
    if (open.action === "repair" && doneUnits > open.doneUnits) {
      const { ref, def } = kitOf(catalog, input.config, open.component)!;
      const before = spentOn(input.state, open.target, ref);
      const units = before + doneUnits - open.doneUnits;
      repairs = [
        ...repairs.filter((r) => r.component !== open.target || r.kit !== ref),
        { component: open.target, kit: ref, units },
      ].sort((a, b) => compare(a.component, b.component) || compare(a.kit, b.kit));
      const hp = Math.floor(units / def.unitsPerHp) - Math.floor(before / def.unitsPerHp);
      if (hp > 0) healed = { component: open.target, hp };
    }
    const stop = input.stop === "cancelled" || open.action === "repair" ? input.stop : undefined;
    const alive = activeIn(after, open.reservation) !== undefined;
    if (!running) reply(open.orderId, "completed");
    else if (stop === "cancelled") reply(open.orderId, "cancelled");
    else if (stop !== undefined) reply(open.orderId, "interrupted", stop);
    // Una fuga vació el recipiente del que salía.
    else if (!alive) reply(open.orderId, "interrupted", "interrupted_by_damage");
    else current = { ...open, doneUnits };
    if (alive && !current) apply({ op: "cancel", reservation: open.reservation });
  }

  const holder = after.holders.find((h) => h.id === vehicle);
  if (!holder || holder.destroyed) {
    // Nunca se resucita: lo abierto se cierra sin respuesta y nada se cura.
    return { inventory, step: { state: { open: null, repairs }, healed: null, results: [] } };
  }

  for (const request of input.requests ?? []) {
    const { orderId, action, component, target } = request;
    if (current) {
      reply(orderId, "rejected", "busy");
      continue;
    }
    const plan = planOf(catalog, { ...input, state: { open: null, repairs } }, inventory, vehicle, request);
    if ("code" in plan) {
      reply(orderId, "rejected", plan.code);
      continue;
    }
    const r = apply(plan.op);
    if (r.ok === false) {
      reply(orderId, "rejected", errorForBot(r, vehicle));
      continue;
    }
    current = { orderId, action, component, target, reservation: r.reservation!, units: plan.units, doneUnits: 0 };
    reply(orderId, "accepted");
  }
  return { inventory, step: { state: { open: current, repairs }, healed, results } };
}

const hasKeys = (x: unknown, keys: readonly string[]): x is Record<string, unknown> =>
  typeof x === "object" &&
  x !== null &&
  Object.keys(x).length === keys.length &&
  keys.every((k) => Object.hasOwn(x, k));

/**
 * Incumplimientos de un estado guardado; vacío = cuadra con su vehículo y con `inventory`, que ya debe haber pasado
 * `auditInventory`. No lanza.
 */
export function auditHandling(
  catalog: VehicleCatalog,
  config: VehicleConfig,
  vehicle: string,
  state: HandlingState,
  inventory: InventoryState,
): string[] {
  if (!hasKeys(state, ["open", "repairs"]) || !Array.isArray(state.repairs)) return ["campos que faltan o sobran"];
  const mounted = new Map(config.modules.map((m) => [m.instanceId, findComponent(catalog, m.moduleId)!]));
  const kits = config.modules.flatMap((m) => kitOf(catalog, config, m.instanceId) ?? []);
  const keys: string[] = [];
  for (const r of state.repairs) {
    if (!hasKeys(r, ["component", "kit", "units"])) return ["reparaciones: campos que faltan o sobran"];
    if (!mounted.has(r.component) || !kits.some((k) => k.ref === r.kit))
      return ["reparaciones: pieza o kit que no lleva"];
    if (!isUnits(r.units) || r.units === 0) return ["reparaciones: unidades no válidas"];
    keys.push(JSON.stringify([r.component, r.kit]));
  }
  const ordered = [...state.repairs].sort((a, b) => compare(a.component, b.component) || compare(a.kit, b.kit));
  if (new Set(keys).size !== keys.length || ordered.some((r, i) => r !== state.repairs[i])) {
    return ["reparaciones: repetidas o sin ordenar"];
  }
  for (const [component, def] of mounted) {
    const recovered = state.repairs
      .filter((r) => r.component === component)
      .reduce((n, r) => n + Math.floor(r.units / kits.find((k) => k.ref === r.kit)!.def.unitsPerHp), 0);
    const cap = Math.max(0, ...kits.map((k) => Math.floor(((def.hp ?? 0) * k.def.maxPerPartPermille) / 1000)));
    if (recovered > cap) return [`${component}: ha recuperado más de lo permitido`];
  }

  const own = inventory.reservations.filter((r) => r.actor === ENGINE_ACTOR && r.from.holder === vehicle);
  const { open } = state;
  if (open === null) return own.length === 0 ? [] : ["hay una operación abierta sin su orden"];
  const fields = ["orderId", "action", "component", "target", "reservation", "units", "doneUnits"];
  if (!hasKeys(open, fields) || typeof open.orderId !== "string") return ["orden abierta: campos que faltan o sobran"];
  const r = own.find((x) => x.id === open.reservation);
  const matches = (() => {
    if (!r) return false;
    if (open.action === "stow") {
      return (
        r.kind === "haul" &&
        r.from.container === open.component &&
        r.to.carrier === open.target &&
        open.units === 0 &&
        open.doneUnits === 0
      );
    }
    if (r.kind === "haul" || r.units !== open.units || r.doneUnits !== open.doneUnits) return false;
    if (open.action === "transfer") {
      return r.kind === "transfer" && r.from.container === open.component && r.to.container === open.target;
    }
    return (
      open.action === "repair" &&
      r.kind === "use" &&
      !!kitOf(catalog, config, open.component) &&
      mounted.has(open.target)
    );
  })();
  return matches ? [] : ["orden abierta: no es la del inventario"];
}
