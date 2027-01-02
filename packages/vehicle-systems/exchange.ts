/**
 * Bloque 27 · INTERCAMBIOS: cargar y dejar en estaciones, sacar de los restos y pasar entre compañeros. Dueño: equipo J.
 *
 * El inventario lleva existencias, tiempos y sorteo; aquí se decide QUIÉN puede pedir QUÉ. Lo llama `stepCargo`. Reglas:
 *  - Un bot sólo nombra lo que tiene a su alcance y además percibe. Lo demás responde `out_of_reach`, exista o no: que una
 *    orden saliera bien también revelaría que había algo.
 *  - Todo se juzga con el estado del comienzo del tick y se aplica en UNA llamada: el orden de llegada no decide nada.
 *  - Una propuesta no aparta ni mueve nada hasta que se acepta. El que recibe elige siempre dónde lo guarda.
 */
import type { VehicleCatalog } from "./catalog.js";
import type { OrderResult } from "./control.js";
import {
  ENGINE_ACTOR,
  applyInventoryTick,
  availableUnits,
  disputeTurn,
  errorForBot,
  type ContainerState,
  type HolderState,
  type InventoryOp,
  type InventoryRules,
  type InventoryState,
} from "./inventory.js";
import {
  YARD,
  createStations,
  stationAllows,
  stepStations,
  within,
  type Point,
  type StationDef,
  type StationState,
} from "./stations.js";
import { numberEngineOps, type EngineOp } from "./tick.js";
import { isUnits, type InstanceId, type VersionedRef } from "./units.js";

/** Motivos nuevos. Los demás son de `ORDER_CODES` o del inventario. */
export const SUPPLY_CODES = {
  out_of_reach: "No hay nada así a tu alcance.",
  contested: "Hay rivales en la estación: nadie puede usarla.",
  partner_unavailable: "Ese compañero no puede hacerlo ahora.",
  proposal_pending: "Ya tienes una propuesta abierta.",
  proposal_not_found: "No tienes ninguna propuesta así.",
  proposal_expired: "Nadie aceptó la propuesta a tiempo.",
} as const;
export type SupplyCode = keyof typeof SUPPLY_CODES;
export interface SupplyResult extends Omit<OrderResult, "code"> {
  code?: OrderResult["code"] | SupplyCode;
}

/** Con `units`, parte del contenido; sin ellas, el bidón entero. Forma ya comprobada por quien lee la orden. */
export type SupplyOrder = { orderId: string } &
  /** `store`: depósito o bidón del lugar. `target`: recipiente propio o, para un bidón, soporte; `as`, su nombre nuevo. */
  (
    | { action: "load"; place: string; store: InstanceId; target: InstanceId; units: number }
    | { action: "load"; place: string; store: InstanceId; target: InstanceId; as: InstanceId }
    | { action: "unload"; place: string; component: InstanceId; store: InstanceId; units: number }
    | { action: "unload"; place: string; component: InstanceId }
    /** Ofrece a un compañero; él dirá dónde lo guarda. */
    | { action: "offer"; to: string; component: InstanceId; units?: number }
    /** Pide a un compañero; `target` es el recipiente propio donde irá. */
    | { action: "request"; to: string; resource: VersionedRef; units: number; target: InstanceId }
    /** `proposal`: el número con que llegó. Oferta: `target` y, si es un bidón, `as`. Petición: `component`, de dónde sale. */
    | { action: "accept"; from: string; proposal: number; target: InstanceId; as?: InstanceId }
    | { action: "accept"; from: string; proposal: number; component: InstanceId }
    /** Una propuesta o una operación en la que participa. Si no hay ninguna así, aquí no se responde: lo hace `checkOrder`. */
    | { action: "cancel"; cancelOrderId: string }
  );

/** Valores de la batalla, congelados con ella. Los de ejemplo son de ENSAYO. */
export interface SupplyRules {
  /** Alcance entre compañeros y hasta un resto. El de una estación es su radio. */
  reachM: number;
  proposalTicks: number;
  /** Lo que dura el contenido de un resto. */
  wreckTicks: number;
  maxWrecks: number;
}

type ProposalBody =
  | { kind: "offer"; component: InstanceId; resource: VersionedRef; units: number }
  | { kind: "offer"; component: InstanceId; containerRef: VersionedRef }
  | { kind: "request"; target: InstanceId; resource: VersionedRef; units: number };
/** Como mucho una por vehículo. Se reconoce por el tick en que se hizo. */
export type Proposal = { from: string; to: string; tick: number; orderId: string } & ProposalBody;

export interface OpenExchange {
  reservation: string;
  /** `null` = entre compañeros. */
  place: string | null;
  /** Quien la abrió y, entre compañeros, el otro. Cada uno con SU orden. */
  parties: { vehicle: string; orderId: string }[];
}

/** JSON puro y en orden: va en el hash. Una batalla sin estaciones ni restos no lo lleva. */
export interface SupplyState {
  stations: StationState[];
  proposals: Proposal[];
  open: OpenExchange[];
  /** Restos con contenido y el tick en que aparecieron. */
  wrecks: { id: string; tick: number }[];
}
export const createSupply = (defs: readonly StationDef[]): SupplyState => ({
  stations: createStations(defs),
  proposals: [],
  open: [],
  wrecks: [],
});

/** Un vehículo VIVO al empezar el tick. */
export interface SupplyVehicle {
  team: string;
  position: Point;
  /** Parado del todo, según la física. */
  stopped: boolean;
  /** Estaciones y restos que conoce o detecta ahora: públicos, de su equipo o captados por un sensor suyo. */
  perceives: ReadonlySet<string>;
  /** Vehículos a los que llega su radio ahora. */
  talksTo: ReadonlySet<string>;
  /** En el orden en que las escribió. */
  orders?: readonly SupplyOrder[];
}

export interface SupplyInput {
  rules: SupplyRules;
  stations: readonly StationDef[];
  state: SupplyState;
  /** Todos los vivos, en TODOS los ticks. */
  vehicles: ReadonlyMap<string, SupplyVehicle>;
  /** Dónde está cada resto ahora; uno puede empujarse. Su nombre, `wreck_…`, lleva el tick: un bot puede caer dos veces. */
  wrecks: ReadonlyMap<string, Point>;
}

export interface SupplyStep {
  state: SupplyState;
  /** Para cada bot, en orden. */
  results: Map<string, SupplyResult[]>;
  /** Estaciones bloqueadas en este tick. */
  contested: ReadonlySet<string>;
  /** Restos que ya no guardan nada: caducados, vacíos o sobrantes. Su cuerpo físico es cosa del motor. */
  emptied: string[];
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const holderIn = (s: InventoryState, id: string): HolderState | undefined => s.holders.find((h) => h.id === id);
const alive = (s: InventoryState, id: string) => holderIn(s, id)?.destroyed === false;
const boxIn = (s: InventoryState, holder: string, id: InstanceId): ContainerState | undefined =>
  holderIn(s, holder)?.containers.find((c) => c.id === id);

// ─────────────────────────────────────── Lo que un bot tiene a mano ───────────────────────────────────────

export interface ReachView {
  id: string;
  kind: "station" | "wreck";
  /** Fuera de `open` no se dice qué guarda. */
  status: "open" | "contested" | "not_allowed";
  stores: {
    id: InstanceId;
    resource: VersionedRef | null;
    units: number;
    /** Es un bidón: se puede llevar entero. */
    whole: boolean;
    take: boolean;
    put: boolean;
  }[];
}

/**
 * Lugares que ese vehículo percibe y tiene a su alcance: los únicos que puede nombrar en una orden. Es lo que enseña su
 * observación. `input.state` y `s`, los que dejó el último tick; `contested`, el suyo.
 */
export function reachOf(
  input: SupplyInput,
  contested: ReadonlySet<string>,
  s: InventoryState,
  id: string,
): ReachView[] {
  const me = input.vehicles.get(id);
  if (!me) return [];
  const out: ReachView[] = [];
  const contents = (holder: string, rights: (c: ContainerState) => { take: boolean; put: boolean }) =>
    (holderIn(s, holder)?.containers ?? []).map((c) => {
      const { take, put } = rights(c);
      const units = availableUnits(s, { holder, container: c.id });
      return { id: c.id, resource: c.resource, units, whole: c.portable !== null, take, put };
    });
  for (const def of input.stations) {
    if (!me.perceives.has(def.id) || !within(me.position, def.position, def.radiusM)) continue;
    const state = input.state.stations.find((x) => x.id === def.id)!;
    const status = !stationAllows(def, state, me.team) ? "not_allowed" : contested.has(def.id) ? "contested" : "open";
    const rights = (c: ContainerState) => (c.portable ? def.yard! : def.stores.find((x) => x.id === c.id)!);
    out.push({ id: def.id, kind: "station", status, stores: status === "open" ? contents(def.id, rights) : [] });
  }
  for (const { id: wreck } of input.state.wrecks) {
    const at = input.wrecks.get(wreck);
    if (!at || !me.perceives.has(wreck) || !within(me.position, at, input.rules.reachM)) continue;
    const stores = contents(wreck, () => ({ take: true, put: false }));
    out.push({ id: wreck, kind: "wreck", status: "open", stores });
  }
  return out.sort((a, b) => compare(a.id, b.id));
}

/** Propuestas que ese vehículo puede aceptar, sin la orden ni los recipientes de quien las hizo. */
export const proposalsFor = (rules: SupplyRules, state: SupplyState, id: string) =>
  state.proposals
    .filter((p) => p.to === id)
    .map((p) => ({
      from: p.from,
      proposal: p.tick,
      kind: p.kind,
      expiresTick: p.tick + rules.proposalTicks,
      ...("containerRef" in p ? { containerRef: p.containerRef } : { resource: p.resource, units: p.units }),
    }));

/** Lo que ese vehículo tiene en marcha, con su avance de 0 a 1. `inventory` es el del comienzo de `tick`. */
export function activeExchangesOf(state: SupplyState, inventory: InventoryState, tick: number, id: string) {
  return state.open.flatMap(({ reservation, parties }) => {
    const own = parties.find((p) => p.vehicle === id);
    const r = inventory.reservations.find((x) => x.id === reservation);
    if (!own || !r) return [];
    const progress = r.kind === "haul" ? (tick - r.startTick) / (r.endTick - r.startTick) : r.doneUnits / r.units;
    return [{ orderId: own.orderId, progress }];
  });
}

// ─────────────────────────────────────── Un tick ───────────────────────────────────────

type OpOf<K extends InventoryOp["op"]> = Omit<Extract<InventoryOp, { op: K }>, "id">;
/** Lista para el inventario, a falta de su número. Un bidón que se deja lleva `as` vacío: su nombre se reparte después. */
interface Wanted {
  vehicle: string;
  orderId: string;
  op: OpOf<"transfer"> | OpOf<"haul">;
  place: string | null;
  proposal?: Proposal;
}
type Code = NonNullable<SupplyResult["code"]>;
type Refused = { code: Code };

/** Por qué no pueden estar pasándose algo estos dos, visto por `me`. `null` = pueden. El equipo se miró al proponer. */
function pairProblem(input: SupplyInput, s: InventoryState, me: string, other: string): Code | null {
  const a = input.vehicles.get(me)!;
  const b = alive(s, other) ? input.vehicles.get(other) : undefined;
  if (!a.stopped) return "not_stopped";
  return b?.stopped && within(a.position, b.position, input.rules.reachM) ? null : "partner_unavailable";
}

/** Por qué una operación abierta en un lugar no puede seguir. Dejar de detectarlo no la para: ya está enganchado. */
function placeProblem(input: SupplyInput, contested: ReadonlySet<string>, id: string, place: string): Code | null {
  const me = input.vehicles.get(id)!;
  const def = input.stations.find((d) => d.id === place);
  const at = def?.position ?? input.wrecks.get(place);
  if (!at || !within(me.position, at, def?.radiusM ?? input.rules.reachM)) return "out_of_reach";
  if (!def) return null;
  if (
    !stationAllows(
      def,
      input.state.stations.find((x) => x.id === place)!,
      me.team,
    )
  )
    return "not_allowed";
  return contested.has(place) ? "contested" : null;
}

function planAccept(
  input: SupplyInput,
  s: InventoryState,
  vehicle: string,
  order: Extract<SupplyOrder, { action: "accept" }>,
  proposals: readonly Proposal[],
): Wanted | Refused {
  const p = proposals.find((x) => x.from === order.from && x.to === vehicle && x.tick === order.proposal);
  if (!p) return { code: "proposal_not_found" };
  if (!input.vehicles.get(vehicle)!.talksTo.has(p.from)) return { code: "partner_unavailable" };
  const problem = pairProblem(input, s, vehicle, p.from);
  if (problem) return { code: problem };
  const base = { vehicle, orderId: order.orderId, place: null, proposal: p };
  const acceptedBy = p.from;
  if (p.kind === "request") {
    if (!("component" in order)) return { code: "invalid_order" };
    const from = { holder: vehicle, container: order.component };
    const to = { holder: p.from, container: p.target };
    return { ...base, op: { op: "transfer", from, to, resource: p.resource, units: p.units, acceptedBy } };
  }
  if (!("target" in order) || "containerRef" in p !== (order.as !== undefined)) return { code: "invalid_order" };
  const from = { holder: p.from, container: p.component };
  if ("containerRef" in p) {
    const to = { holder: vehicle, carrier: order.target, as: order.as! };
    return { ...base, op: { op: "haul", from, to, acceptedBy } };
  }
  const to = { holder: vehicle, container: order.target };
  return { ...base, op: { op: "transfer", from, to, resource: p.resource, units: p.units, acceptedBy } };
}

function planPlace(
  input: SupplyInput,
  place: ReachView | undefined,
  s: InventoryState,
  vehicle: string,
  order: Extract<SupplyOrder, { action: "load" | "unload" }>,
): Wanted | Refused {
  if (!place) return { code: "out_of_reach" };
  if (place.status !== "open") return { code: place.status };
  const base = { vehicle, orderId: order.orderId, place: place.id };
  if (order.action === "load") {
    const store = place.stores.find((x) => x.id === order.store);
    if (!store) return { code: "unavailable" };
    if (!store.take) return { code: "not_allowed" };
    const from = { holder: place.id, container: store.id };
    if ("as" in order) {
      return { ...base, op: { op: "haul", from, to: { holder: vehicle, carrier: order.target, as: order.as } } };
    }
    if (store.resource === null) return { code: "unavailable" };
    const to = { holder: vehicle, container: order.target };
    return { ...base, op: { op: "transfer", from, to, resource: store.resource, units: order.units } };
  }
  const held = boxIn(s, vehicle, order.component);
  if (!held) return { code: "unknown_container" };
  const from = { holder: vehicle, container: order.component };
  if (!("store" in order)) {
    if (!input.stations.find((d) => d.id === place.id)?.yard?.put) return { code: "not_allowed" };
    return { ...base, op: { op: "haul", from, to: { holder: place.id, carrier: YARD, as: "" } } };
  }
  if (held.resource === null) return { code: "insufficient_units" };
  const store = place.stores.find((x) => x.id === order.store);
  if (!store) return { code: "unavailable" };
  if (!store.put) return { code: "not_allowed" };
  const to = { holder: place.id, container: store.id };
  return { ...base, op: { op: "transfer", from, to, resource: held.resource, units: order.units } };
}

/** Lo que ofrece o pide, comprobado con lo propio. Del compañero sólo sabe si le llega la radio. */
function propose(
  input: SupplyInput,
  s: InventoryState,
  tick: number,
  from: string,
  order: Extract<SupplyOrder, { action: "offer" | "request" }>,
): Proposal | Refused {
  const me = input.vehicles.get(from)!;
  const { to, orderId, units } = order;
  const base = { from, to, tick, orderId };
  if (units !== undefined && (!isUnits(units) || units === 0)) return { code: "invalid_units" };
  const box = boxIn(s, from, order.action === "offer" ? order.component : order.target);
  if (!box) return { code: "unknown_container" };
  const reached = to !== from && alive(s, to) && input.vehicles.get(to)?.team === me.team && me.talksTo.has(to);
  if (order.action === "request") {
    if (!box.acceptsResources.includes(order.resource.split("@")[0])) return { code: "incompatible" };
    if (!reached) return { code: "partner_unavailable" };
    return { ...base, kind: "request", target: box.id, resource: order.resource, units: order.units };
  }
  if (units === undefined) {
    if (!box.portable) return { code: "not_portable" };
    if (!reached) return { code: "partner_unavailable" };
    return { ...base, kind: "offer", component: box.id, containerRef: box.portable.ref };
  }
  if (availableUnits(s, { holder: from, container: box.id }) < units) return { code: "insufficient_units" };
  if (!reached) return { code: "partner_unavailable" };
  return { ...base, kind: "offer", component: box.id, resource: box.resource!, units };
}

/** Restos que siguen guardando algo. Salen los vacíos, los caducados y, si sobran, los más antiguos. */
function lastingWrecks({ rules, state }: SupplyInput, s: InventoryState, tick: number): SupplyState["wrecks"] {
  return s.holders
    .filter((h) => h.kind === "wreck" && h.containers.some((c) => c.units > 0))
    .map(({ id }) => ({ id, tick: state.wrecks.find((w) => w.id === id)?.tick ?? tick }))
    .filter((w) => tick - w.tick < rules.wreckTicks)
    .sort((a, b) => b.tick - a.tick || compare(a.id, b.id))
    .slice(0, rules.maxWrecks)
    .sort((a, b) => compare(a.id, b.id));
}

/** Un bidón que se deja recibe el primer nombre libre, por sorteo entre los del tick: así no dice quién lo trajo. */
function nameDropped(seed: string, tick: number, s: InventoryState, wanted: readonly Wanted[]): Wanted[] {
  const taken = new Set([
    ...s.holders.flatMap((h) => h.containers.map((c) => `${h.id}/${c.id}`)),
    ...s.reservations.flatMap((r) => (r.kind === "haul" ? [`${r.to.holder}/${r.to.as}`] : [])),
  ]);
  const turn = (w: Wanted) => disputeTurn(seed, tick, { holder: w.place!, container: YARD }, w.vehicle);
  const names = new Map<Wanted, string>();
  const dropped = wanted.filter((w) => w.op.op === "haul" && w.op.to.as === "");
  for (const w of dropped.sort((a, b) => turn(a) - turn(b) || compare(a.vehicle, b.vehicle))) {
    let n = 1;
    while (taken.has(`${w.place}/c${n}`)) n++;
    taken.add(`${w.place}/c${n}`);
    names.set(w, `c${n}`);
  }
  return wanted.map((w) => {
    const as = names.get(w);
    return as !== undefined && w.op.op === "haul" ? { ...w, op: { ...w.op, to: { ...w.op.to, as } } } : w;
  });
}

/**
 * Un tick de toda la batalla. `settled` es el inventario cumplido hasta el comienzo de `tick`; `after`, el mismo con todo lo
 * demás de ese tick ya aplicado. Devuelve `after` con lo que esta función cancela, abre o retira.
 */
export function stepSupply(
  rules: InventoryRules,
  tick: number,
  given: SupplyInput,
  settled: InventoryState,
  after: InventoryState,
): { inventory: InventoryState; step: SupplyStep } {
  const ids = [...given.vehicles.keys()].filter((id) => alive(after, id)).sort(compare);
  const ordersOf = (id: string) => given.vehicles.get(id)!.orders ?? [];
  const results = new Map<string, SupplyResult[]>(ids.map((id) => [id, []]));
  /** Un destruido no recibe respuesta. */
  const reply = (to: string, orderId: string, status: SupplyResult["status"], code?: Code): void => {
    results.get(to)?.push({ orderId, tick, status, ...(code === undefined ? {} : { code }) });
  };
  const { states, contested } = stepStations(
    given.stations,
    given.state.stations,
    ids.map((id) => given.vehicles.get(id)!),
  );
  const wrecks = lastingWrecks(given, after, tick);
  const input: SupplyInput = { ...given, state: { ...given.state, stations: states, wrecks } };
  const emptied = after.holders
    .filter((h) => h.kind === "wreck" && !wrecks.some((w) => w.id === h.id))
    .map((h) => h.id);
  const engine: EngineOp[] = emptied.map((holder) => ({ op: "destroy", holder, wreckId: "", storagePermille: 0 }));
  const isCancelled = (vehicle: string, orderId: string) =>
    alive(after, vehicle) && ordersOf(vehicle).some((o) => o.action === "cancel" && o.cancelOrderId === orderId);

  // Lo abierto: lo cumplido hasta el comienzo del tick cuenta siempre, también si ahora se para.
  const open: OpenExchange[] = [];
  const stopped = new Set<string>();
  for (const x of given.state.open) {
    const tell = (status: SupplyResult["status"], code?: (vehicle: string) => Code) =>
      x.parties.forEach((p) => reply(p.vehicle, p.orderId, status, code?.(p.vehicle)));
    const partnerOf = (id: string) => x.parties.find((p) => p.vehicle !== id)?.vehicle;
    const was = settled.reservations.find((r) => r.id === x.reservation);
    if (!was) {
      tell("completed");
      continue;
    }
    if (!after.reservations.some((r) => r.id === x.reservation)) {
      // Una fuga vació el recipiente del que salía, o uno de los dos ya no está.
      tell("interrupted", (id) => {
        if (was.from.holder === id && alive(after, partnerOf(id) ?? id)) return "interrupted_by_damage";
        return x.place === null ? "partner_unavailable" : "unavailable";
      });
      continue;
    }
    if (x.place !== null && emptied.includes(x.place)) {
      tell("interrupted", () => "unavailable"); // Ya la cancela la retirada del resto.
      stopped.add(x.reservation);
      continue;
    }
    const why = (id: string) =>
      x.place === null ? pairProblem(input, after, id, partnerOf(id)!) : placeProblem(input, contested, id, x.place);
    const byWish = x.parties.some((p) => isCancelled(p.vehicle, p.orderId));
    if (!byWish && x.parties.every((p) => why(p.vehicle) === null)) {
      open.push(x);
      continue;
    }
    if (byWish) tell("cancelled");
    else tell("interrupted", (id) => why(id)!);
    stopped.add(x.reservation);
    engine.push({ op: "cancel", reservation: x.reservation });
  }

  // Propuestas: cancelar gana a aceptar en el mismo tick.
  const proposals: Proposal[] = [];
  for (const p of given.state.proposals) {
    if (isCancelled(p.from, p.orderId)) reply(p.from, p.orderId, "cancelled");
    else if (tick >= p.tick + input.rules.proposalTicks) reply(p.from, p.orderId, "interrupted", "proposal_expired");
    else if (alive(after, p.from)) proposals.push(p);
  }

  // Lo que se acaba de parar ya no aparta nada.
  const now = { ...after, reservations: after.reservations.filter((r) => !stopped.has(r.id)) };
  const fresh: Proposal[] = [];
  const planned: Wanted[] = [];
  for (const id of ids) {
    const reach = ordersOf(id).some((o) => "place" in o) ? reachOf(input, contested, now, id) : [];
    let proposed = proposals.some((p) => p.from === id);
    let moved = false;
    for (const order of ordersOf(id)) {
      const { orderId } = order;
      if (order.action === "cancel") continue;
      if (order.action === "offer" || order.action === "request") {
        const p = proposed ? { code: "proposal_pending" as const } : propose(input, now, tick, id, order);
        if ("code" in p) {
          reply(id, orderId, "rejected", p.code);
          continue;
        }
        proposed = true;
        fresh.push(p);
        reply(id, orderId, "accepted");
        continue;
      }
      // Una por bot y tick: la primera que pasa estas comprobaciones es la que va al sorteo.
      const w = moved
        ? { code: "busy" as const }
        : order.action === "accept"
          ? planAccept(input, now, id, order, proposals)
          : planPlace(
              input,
              reach.find((x) => x.id === order.place),
              now,
              id,
              order,
            );
      if ("code" in w) {
        reply(id, orderId, "rejected", w.code);
        continue;
      }
      moved = true;
      planned.push(w);
    }
  }

  const wanted = nameDropped(rules.seed, tick, now, planned);
  const ops = wanted.map(({ vehicle, op }) => {
    const log = after.applied.find((a) => a.actor === vehicle);
    const last = log ? Math.max(log.closedSeq, ...log.recent.map((r) => r.seq)) : 0;
    return { ...op, id: { actor: vehicle, seq: last + 1 } } as InventoryOp;
  });
  const numbered = numberEngineOps(after, engine);
  const applied = applyInventoryTick(rules, after, tick, [...ops, ...numbered]);
  applied.results.slice(ops.length).forEach((r, i) => {
    if (r.ok === false)
      throw new Error(`intercambios: el inventario rechazó ${JSON.stringify(numbered[i])}: ${r.code}`);
  });
  const closed = new Set<Proposal>();
  wanted.forEach(({ vehicle, orderId, place, proposal }, i) => {
    const r = applied.results[i];
    if (r.ok === false) {
      const code = errorForBot(r, vehicle);
      // Del compañero, siempre lo mismo: ni si está lejos, ni si no tiene sitio o existencias.
      return reply(vehicle, orderId, "rejected", proposal && code === "unavailable" ? "partner_unavailable" : code);
    }
    reply(vehicle, orderId, "accepted");
    const parties = [{ vehicle, orderId }];
    if (proposal) {
      closed.add(proposal);
      reply(proposal.from, proposal.orderId, "in_progress");
      parties.push({ vehicle: proposal.from, orderId: proposal.orderId });
    }
    open.push({ reservation: r.reservation!, place, parties });
  });

  const state: SupplyState = {
    stations: states,
    proposals: [...proposals.filter((p) => !closed.has(p)), ...fresh].sort((a, b) => compare(a.from, b.from)),
    open: open.sort((a, b) => compare(a.reservation, b.reservation)),
    wrecks,
  };
  return { inventory: applied.state, step: { state, results, contested, emptied } };
}

// ─────────────────────────────────────── Restaurar ───────────────────────────────────────

const shaped = (x: unknown, keys: readonly string[]): x is Record<string, any> =>
  typeof x === "object" &&
  x !== null &&
  !Array.isArray(x) &&
  Object.keys(x).length === keys.length &&
  keys.every((k) => Object.hasOwn(x, k));
const isText = (x: unknown): x is string => typeof x === "string";
const ascending = (xs: readonly unknown[]) => xs.every((x, i) => isText(x) && (i === 0 || (xs[i - 1] as string) < x));

function proposalOk(catalog: VehicleCatalog, p: any, s: InventoryState): boolean {
  if (p?.kind !== "offer" && p?.kind !== "request") return false;
  const whole = p.kind === "offer" && Object.hasOwn(p, "containerRef");
  const body = [p.kind === "offer" ? "component" : "target", ...(whole ? ["containerRef"] : ["resource", "units"])];
  if (!shaped(p, ["from", "to", "tick", "orderId", "kind", ...body])) return false;
  const known = (id: unknown) => s.holders.some((h) => h.id === id && h.kind === "vehicle");
  if (!known(p.from) || !known(p.to) || p.from === p.to || !isText(p.orderId)) return false;
  if (!isUnits(p.tick) || p.tick > s.tick || !isText(p[body[0]])) return false;
  if (whole) return catalog.containers.some((c) => `${c.id}@${c.version}` === p.containerRef);
  return isText(p.resource) && isUnits(p.units) && p.units > 0;
}

/**
 * Incumplimientos de un estado guardado; vacío = cuadra con las estaciones del mapa y con `s`, que ya debe haber pasado
 * `auditInventory`. No lanza.
 */
export function auditSupply(
  catalog: VehicleCatalog,
  rules: SupplyRules,
  defs: readonly StationDef[],
  teams: readonly string[],
  state: SupplyState,
  s: InventoryState,
): string[] {
  const lists = ["stations", "proposals", "open", "wrecks"] as const;
  if (!shaped(state, lists) || !lists.every((k) => Array.isArray(state[k]))) return ["campos que faltan o sobran"];
  const start = createStations(defs);
  if (state.stations.length !== start.length) return ["estaciones: no son las del mapa"];
  for (const [i, x] of state.stations.entries()) {
    const { access } = defs.find((d) => d.id === start[i].id)!;
    if (!shaped(x, ["id", "owner", "capture"]) || x.id !== start[i].id) return ["estaciones: no son las del mapa"];
    const c = x.capture;
    if (access.kind !== "capturable") {
      if (x.owner !== start[i].owner || c !== null) return [`${x.id}: no se puede capturar`];
      continue;
    }
    if (x.owner !== null && !teams.includes(x.owner)) return [`${x.id}: dueño que no existe`];
    if (c === null) continue;
    const going = shaped(c, ["team", "ticks"]) && teams.includes(c.team) && c.team !== x.owner;
    if (!going || !isUnits(c.ticks) || c.ticks === 0 || c.ticks >= access.captureTicks)
      return [`${x.id}: captura no válida`];
  }
  if (!state.proposals.every((p) => proposalOk(catalog, p, s) && s.tick < p.tick + rules.proposalTicks))
    return ["propuestas: alguna no es válida"];
  if (!ascending(state.proposals.map((p) => p.from))) return ["propuestas: repetidas o sin ordenar"];

  const wreckOk = (w: unknown) =>
    shaped(w, ["id", "tick"]) && isUnits(w.tick) && w.tick <= s.tick && s.tick - w.tick < rules.wreckTicks;
  if (!state.wrecks.every(wreckOk) || state.wrecks.length > rules.maxWrecks) return ["restos: alguno no es válido"];
  const held = s.holders.filter((h) => h.kind === "wreck").map((h) => h.id);
  if (held.length !== state.wrecks.length || held.some((id, i) => state.wrecks[i].id !== id))
    return ["restos: no son los del inventario"];

  const vehicles = new Set(s.holders.filter((h) => h.kind === "vehicle").map((h) => h.id));
  for (const x of state.open) {
    const partyOk = (p: unknown) => shaped(p, ["vehicle", "orderId"]) && isText(p.vehicle) && isText(p.orderId);
    const fine = shaped(x, ["reservation", "place", "parties"]) && Array.isArray(x.parties) && x.parties.every(partyOk);
    const r = fine ? s.reservations.find((y) => y.id === x.reservation) : undefined;
    const ends = r && r.kind !== "use" ? [r.from.holder, r.to.holder] : [];
    const inside = ends.filter((id) => vehicles.has(id)).sort(compare);
    const named = fine ? x.parties.map((p) => p.vehicle).sort(compare) : [];
    const matches =
      inside.length > 0 &&
      r!.actor === x.parties[0]?.vehicle &&
      x.place === (ends.find((id) => !vehicles.has(id)) ?? null) &&
      named.length === inside.length &&
      named.every((id, i) => id === inside[i]);
    if (!matches) return ["operación abierta: no es la del inventario"];
  }
  if (!ascending(state.open.map((x) => x.reservation))) return ["operaciones abiertas: repetidas o sin ordenar"];
  const running = s.reservations.filter((r) => r.actor !== ENGINE_ACTOR).length;
  return running === state.open.length ? [] : ["hay una operación abierta sin su orden"];
}
