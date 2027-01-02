/**
 * Bloque 27 · INVENTARIO FÍSICO: existencias por recipiente y operaciones puras. Dueño: equipo J.
 *
 * Reglas que cumple toda operación:
 *  - Enteros de la unidad mínima. Masa y volumen se derivan; el avance parcial sale del tiempo TOTAL transcurrido, no de
 *    sumar trozos, así que no hay restos que se pierdan o se repitan.
 *  - Todo o nada: si falla, devuelve el MISMO estado que recibió y un código estable.
 *  - Una reserva no crea ni mueve nada: aparta unidades en origen y hueco en destino hasta que se cumplen.
 *  - Inicial + entradas = existencias + consumos + pérdidas, por recurso (`auditInventory`).
 *  - Nada depende del orden de llegada (`applyInventoryTick`).
 *
 * `tick` es el COMIENZO de ese tick. Alcance, velocidad, disputa de la estación y pieza inactiva los comprueba quien
 * llama: si dejan de cumplirse, manda `cancel`. El estado es JSON puro, con listas ordenadas: se guarda y restaura tal
 * cual, también a mitad de una operación.
 */
import { splitVersioned } from "../module-catalog/types.js";
import {
  VEHICLE_ZONES,
  contentMassMg,
  contentVolumeMl,
  type CarrierSpec,
  type ContainerSpec,
  type ResourceDef,
  type VehicleCatalog,
  type VehicleConfig,
  type VehicleZone,
} from "./catalog.js";
import { INSTANCE_ID_PATTERN, isUnits, kgToMg, type InstanceId, type VersionedRef } from "./units.js";
import { findChassis, findComponent, findContainer, vehicleLedger } from "./validate.js";

// ─────────────────────────────────────── Estado ───────────────────────────────────────

/** El motor (rearme, daños, destrucción). El resto de actores son ids de vehículo. */
export const ENGINE_ACTOR = "engine";

export interface ContainerRef {
  holder: string;
  container: InstanceId;
}

export interface ContainerState extends ContainerSpec {
  id: InstanceId;
  zone: VehicleZone;
  /** Ficha del recipiente transportado. `null` = depósito montado: no se mueve y su peso vacío ya está en `fixed`. */
  portable: {
    ref: VersionedRef;
    carrier: InstanceId;
    massMg: number;
    outerVolumeMl: number;
    handlingTicks: number;
  } | null;
  /** `null` si y sólo si está vacío. */
  resource: VersionedRef | null;
  units: number;
}

export interface CarrierState extends Omit<CarrierSpec, "maxMassKg"> {
  id: InstanceId;
  zone: VehicleZone;
  maxMassMg: number;
}

/** Quien guarda cosas: un vehículo, una estación o lo que queda de un vehículo. */
export interface HolderState {
  id: string;
  kind: "vehicle" | "station" | "wreck";
  destroyed: boolean;
  /** Chasis y piezas montadas, vacías, por zona. Incluye la munición de la forma clásica, que no está en recipientes. */
  fixed: { zone: VehicleZone; massMg: number }[];
  /** Masa total máxima. `null` = sin límite declarado. */
  maxMassMg: number | null;
  /**
   * Operaciones de manipulación abiertas a la vez (transferir, trasladar y usar), como origen o destino. Un vehículo,
   * SIEMPRE una: trocear una cesión no la acelera. `null` = sin tope propio (restos). Gastar no cuenta.
   */
  maxConcurrent: number | null;
  /** Piezas montadas que no guardan nada. Junto a soportes y recipientes, son los identificadores ya ocupados. */
  parts: InstanceId[];
  externalLimits: { zone: VehicleZone; maxMassMg: number; maxVolumeMl: number }[];
  carriers: CarrierState[];
  containers: ContainerState[];
}

interface ReservationBase {
  /** `actor#seq` de la operación que la abrió. */
  id: string;
  actor: string;
  from: ContainerRef;
  startTick: number;
}
/** Avance de `transfer` y `use`: floor(transcurrido · rateUnits / rateTicks), con tope en `units`. */
interface Progressive {
  resource: VersionedRef;
  units: number;
  doneUnits: number;
  rateUnits: number;
  rateTicks: number;
}
export type Reservation =
  | (ReservationBase & Progressive & { kind: "transfer"; to: ContainerRef })
  | (ReservationBase & Progressive & { kind: "use" })
  /** Recipiente entero con su contenido: sigue en origen hasta `endTick`. */
  | (ReservationBase & { kind: "haul"; to: { holder: string; carrier: InstanceId; as: InstanceId }; endTick: number });

export interface LedgerEntry {
  resource: VersionedRef;
  initialUnits: number;
  suppliedUnits: number;
  consumedUnits: number;
  lostUnits: number;
}

export interface InventoryState {
  tick: number;
  holders: HolderState[];
  reservations: Reservation[];
  ledger: LedgerEntry[];
  /** Operaciones ya aplicadas: las del tick actual una a una y, de las anteriores, sólo el último número (acotado). */
  applied: { actor: string; closedSeq: number; recent: { seq: number; print: string }[] }[];
}

export interface InventoryRules {
  resources: readonly ResourceDef[];
  /** Semilla de la batalla; decide los empates. Nunca se entrega a un bot. */
  seed: string;
}

// ─────────────────────────────────────── Operaciones ───────────────────────────────────────

/** Identidad de una operación. `seq` crece por actor; repetir una ya aplicada no la aplica otra vez. */
export interface OpId {
  actor: string;
  seq: number;
}

export type InventoryOp = { id: OpId } & (
  | { op: "supply"; to: ContainerRef; resource: VersionedRef; units: number }
  | { op: "consume"; from: ContainerRef; units: number }
  /** Fuga o pieza rota. Si alcanza a lo reservado, interrumpe las reservas que salen de ese recipiente. */
  | { op: "lose"; from: ContainerRef; units: number }
  /** `acceptedBy`: el otro vehículo, cuando la cesión es entre dos. */
  | {
      op: "transfer";
      from: ContainerRef;
      to: ContainerRef;
      resource: VersionedRef;
      units: number;
      acceptedBy?: string;
    }
  /** Gasto repartido en el tiempo, como una reparación. Lo gastado hasta una interrupción, gastado queda. */
  | { op: "use"; from: ContainerRef; units: number; ticks: number }
  | {
      op: "haul";
      from: ContainerRef;
      to: { holder: string; carrier: InstanceId; as: InstanceId };
      acceptedBy?: string;
    }
  | { op: "cancel"; reservation: string }
  /** Un vehículo deja un resto (`wreckId`) con la fracción recuperable; un resto o una estación lo pierden todo. */
  | { op: "destroy"; holder: string; wreckId: string; storagePermille: number }
  /** Entra un poseedor nuevo, o reaparece uno destruido. Sus existencias cuentan como entradas. */
  | { op: "deploy"; holder: HolderState }
);

export const INVENTORY_ERRORS = [
  "invalid_op",
  "invalid_id",
  "invalid_units",
  "tick_in_past",
  "stale_op",
  "op_conflict",
  "not_allowed",
  "not_accepted",
  "unknown_holder",
  "unknown_container",
  "unknown_carrier",
  "unknown_resource",
  "holder_destroyed",
  "id_taken",
  "incompatible",
  "mixed_resources",
  "not_feeding",
  "not_portable",
  "container_busy",
  "busy",
  "insufficient_units",
  "container_full",
  "carrier_limit",
  "zone_limit",
  "mass_limit",
  "reservation_not_active",
] as const;
export type InventoryErrorCode = (typeof INVENTORY_ERRORS)[number];

export class InventoryError extends Error {
  constructor(
    readonly code: InventoryErrorCode,
    /** Poseedor al que se refiere el fallo. */
    readonly holder?: string,
  ) {
    super(code);
  }
}

export type InventoryResult =
  | { ok: true; state: InventoryState; replayed: boolean; reservation?: string }
  | { ok: false; state: InventoryState; code: InventoryErrorCode; holder?: string };

/** Lo que puede saber un bot de un fallo: de lo ajeno, sólo que no se pudo. Ni si existe, ni cuánto hay, ni qué es. */
export function errorForBot(
  r: { code: InventoryErrorCode; holder?: string },
  bot: string,
): InventoryErrorCode | "unavailable" {
  return r.holder !== undefined && r.holder !== bot ? "unavailable" : r.code;
}

// ─────────────────────────────────────── Consultas ───────────────────────────────────────

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byId = (a: { id: string }, b: { id: string }) => compare(a.id, b.id);
const sameRef = (a: ContainerRef, b: ContainerRef) => a.holder === b.holder && a.container === b.container;
/** Copia sólo lo declarado. */
const copyRef = ({ holder, container }: ContainerRef): ContainerRef => ({ holder, container });
const baseOf = (ref: VersionedRef) => splitVersioned(ref).base;

/** Una ficha sólo tiene un nombre: `x@01` no es `x@1`, aunque se lea el mismo número. */
const VERSIONED_REF = /^[^@]+@[1-9][0-9]{0,8}$/;
const findResource = (rules: InventoryRules, ref: VersionedRef): ResourceDef | undefined =>
  rules.resources.find((r) => `${r.id}@${r.version}` === ref);

export function resourceOf(rules: InventoryRules, ref: VersionedRef): ResourceDef {
  const def = findResource(rules, ref);
  if (!def) throw new InventoryError("unknown_resource");
  return def;
}

function holderOf(state: InventoryState, id: string): HolderState {
  const h = state.holders.find((x) => x.id === id);
  if (!h) throw new InventoryError("unknown_holder", id);
  if (h.destroyed) throw new InventoryError("holder_destroyed", id);
  return h;
}

function containerOf(state: InventoryState, ref: ContainerRef): ContainerState {
  const c = holderOf(state, ref.holder).containers.find((x) => x.id === ref.container);
  if (!c) throw new InventoryError("unknown_container", ref.holder);
  return c;
}

const contentMg = (rules: InventoryRules, c: ContainerState) =>
  c.resource === null ? 0 : contentMassMg(resourceOf(rules, c.resource), c.units);
const loadMg = (rules: InventoryRules, c: ContainerState) => (c.portable?.massMg ?? 0) + contentMg(rules, c);

/** Unidades libres: lo que hay menos lo apartado. */
export function availableUnits(state: InventoryState, ref: ContainerRef): number {
  let free = containerOf(state, ref).units;
  for (const r of state.reservations) {
    if (!sameRef(r.from, ref)) continue;
    if (r.kind === "haul") return 0;
    free -= r.units - r.doneUnits;
  }
  return free;
}

/** Masa por zona (las cinco, en el orden de `VEHICLE_ZONES`) y total. Única fuente de la masa de un vehículo. */
export function massByZone(rules: InventoryRules, h: HolderState) {
  const zones = VEHICLE_ZONES.map((zone) => ({ zone, massMg: 0 }));
  let totalMg = 0;
  const add = (zone: VehicleZone, massMg: number) => {
    zones[VEHICLE_ZONES.indexOf(zone)].massMg += massMg;
    totalMg += massMg;
  };
  for (const f of h.fixed) add(f.zone, f.massMg);
  for (const c of h.containers) add(c.zone, loadMg(rules, c));
  return { zones, totalMg };
}

/** Zonas con recipientes por fuera: son las que aplican los estorbos de `ChassisZoneDef.externalLoad`. */
export function externallyLoadedZones(h: HolderState): VehicleZone[] {
  const outside = new Set(h.carriers.filter((k) => k.exposure === "external").map((k) => k.id));
  const loaded = h.containers.filter((c) => c.portable && outside.has(c.portable.carrier)).map((c) => c.zone);
  return VEHICLE_ZONES.filter((z) => loaded.includes(z));
}

// ─────────────────────────────────────── Límites ───────────────────────────────────────

interface Spot {
  carrier: InstanceId | null;
  zone: VehicleZone;
  external: boolean;
}
const spotOf = (h: HolderState, c: ContainerState): Spot => {
  const carrier = c.portable?.carrier ?? null;
  return { carrier, zone: c.zone, external: h.carriers.some((k) => k.id === carrier && k.exposure === "external") };
};

/** Comprueba un poseedor contando lo que tiene reservado entrar. Lo que sólo cambia de sitio dentro no pesa dos veces. */
function checkLimits(rules: InventoryRules, state: InventoryState, h: HolderState): void {
  const fail = (code: InventoryErrorCode) => {
    throw new InventoryError(code, h.id);
  };
  /** `from`: dónde está ahora, si ya está en este mismo poseedor. */
  const loads: { at: Spot; from: Spot | null; massMg: number; outerMl: number }[] = [];
  for (const c of h.containers) {
    const at = spotOf(h, c);
    loads.push({ at, from: null, massMg: loadMg(rules, c), outerMl: c.portable?.outerVolumeMl ?? 0 });
    let resource = c.resource;
    let volumeMl = c.resource === null ? 0 : contentVolumeMl(resourceOf(rules, c.resource), c.units);
    for (const r of state.reservations) {
      if (r.kind !== "transfer" || !sameRef(r.to, { holder: h.id, container: c.id })) continue;
      if (resource !== null && resource !== r.resource) fail("mixed_resources");
      resource = r.resource;
      const def = resourceOf(rules, r.resource);
      const pending = r.units - r.doneUnits;
      volumeMl += contentVolumeMl(def, pending);
      const origin = r.from.holder === h.id ? spotOf(h, containerOf(state, r.from)) : null;
      loads.push({ at, from: origin, massMg: contentMassMg(def, pending), outerMl: 0 });
    }
    if (resource !== null && !c.acceptsResources.includes(baseOf(resource))) fail("incompatible");
    if (volumeMl > c.capacityMl) fail("container_full");
  }
  for (const r of state.reservations) {
    if (r.kind !== "haul" || r.to.holder !== h.id) continue;
    const k = h.carriers.find((x) => x.id === r.to.carrier)!;
    const moved = containerOf(state, r.from);
    loads.push({
      at: { carrier: k.id, zone: k.zone, external: k.exposure === "external" },
      from: r.from.holder === h.id ? spotOf(h, moved) : null,
      massMg: loadMg(rules, moved),
      outerMl: moved.portable!.outerVolumeMl,
    });
  }
  const sum = (inside: (s: Spot) => boolean) => {
    const hit = loads.filter((l) => inside(l.at) && !(l.from && inside(l.from)));
    return { massMg: hit.reduce((n, l) => n + l.massMg, 0), outerMl: hit.reduce((n, l) => n + l.outerMl, 0) };
  };
  for (const k of h.carriers) {
    const s = sum((x) => x.carrier === k.id);
    if (s.massMg > k.maxMassMg || s.outerMl > k.capacityMl) fail("carrier_limit");
  }
  for (const zone of VEHICLE_ZONES) {
    const s = sum((x) => x.external && x.zone === zone);
    const limit = h.externalLimits.find((z) => z.zone === zone) ?? { maxMassMg: 0, maxVolumeMl: 0 };
    if (s.massMg > limit.maxMassMg || s.outerMl > limit.maxVolumeMl) fail("zone_limit");
  }
  const fixedMg = h.fixed.reduce((n, f) => n + f.massMg, 0);
  if (h.maxMassMg !== null && fixedMg + sum(() => true).massMg > h.maxMassMg) fail("mass_limit");
}

// ─────────────────────────────────────── Núcleo ───────────────────────────────────────
// Trabaja sobre un borrador propio; los errores se lanzan y el borrador se tira entero. El borrador sólo es dueño de sus
// listas: lo que hay dentro se comparte con el estado anterior y NUNCA se modifica, se sustituye.

/** Poseedor que llega de fuera, ya comprobado: sólo sus campos declarados, sin compartir nada con quien lo manda. */
function adoptHolder(h: HolderState): HolderState {
  const { id, kind, destroyed, maxMassMg, maxConcurrent } = h;
  return {
    id,
    kind,
    destroyed,
    fixed: h.fixed.map(({ zone, massMg }) => ({ zone, massMg })),
    maxMassMg,
    maxConcurrent,
    parts: [...h.parts],
    externalLimits: h.externalLimits.map((z) => ({
      zone: z.zone,
      maxMassMg: z.maxMassMg,
      maxVolumeMl: z.maxVolumeMl,
    })),
    carriers: h.carriers
      .map((k) => ({
        id: k.id,
        zone: k.zone,
        exposure: k.exposure,
        acceptsContainers: [...k.acceptsContainers],
        maxMassMg: k.maxMassMg,
        capacityMl: k.capacityMl,
      }))
      .sort(byId),
    containers: h.containers
      .map((c) => ({
        id: c.id,
        zone: c.zone,
        portable: c.portable && {
          ref: c.portable.ref,
          carrier: c.portable.carrier,
          massMg: c.portable.massMg,
          outerVolumeMl: c.portable.outerVolumeMl,
          handlingTicks: c.portable.handlingTicks,
        },
        acceptsResources: [...c.acceptsResources],
        capacityMl: c.capacityMl,
        feeds: c.feeds,
        resource: c.resource,
        units: c.units,
      }))
      .sort(byId),
  };
}
const draftOf = (s: InventoryState): InventoryState => ({
  tick: s.tick,
  holders: [...s.holders],
  reservations: [...s.reservations],
  ledger: [...s.ledger],
  applied: [...s.applied],
});

/** Suma a la cuenta de un recurso; la abre si es la primera vez. */
function account(s: InventoryState, resource: VersionedRef, column: keyof Omit<LedgerEntry, "resource">, n: number) {
  const i = s.ledger.findIndex((l) => l.resource === resource);
  const old = s.ledger[i] ?? { resource, initialUnits: 0, suppliedUnits: 0, consumedUnits: 0, lostUnits: 0 };
  const entry = { ...old, [column]: old[column] + n };
  if (i >= 0) s.ledger[i] = entry;
  else s.ledger = [...s.ledger, entry].sort((a, b) => compare(a.resource, b.resource));
}

function setContainers(s: InventoryState, holder: string, change: (now: ContainerState[]) => ContainerState[]): void {
  s.holders = s.holders.map((h) => (h.id === holder ? { ...h, containers: change(h.containers) } : h));
}
function setUnits(s: InventoryState, ref: ContainerRef, resource: VersionedRef | null, units: number): void {
  setContainers(s, ref.holder, (now) => now.map((c) => (c.id === ref.container ? { ...c, resource, units } : c)));
}
function take(s: InventoryState, ref: ContainerRef, n: number): void {
  const { resource, units } = containerOf(s, ref);
  setUnits(s, ref, units === n ? null : resource, units - n);
}
const put = (s: InventoryState, ref: ContainerRef, resource: VersionedRef, n: number): void =>
  setUnits(s, ref, resource, containerOf(s, ref).units + n);

/** Entero exacto aunque el producto intermedio no quepa en un `number`. */
const mulDivFloor = (a: number, b: number, c: number) => Number((BigInt(a) * BigInt(b)) / BigInt(c));

function settle(s: InventoryState, tick: number): void {
  if (!isUnits(tick) || tick < s.tick) throw new InventoryError("tick_in_past");
  if (tick === s.tick) return;
  s.applied = s.applied.map((a) =>
    a.recent.length === 0
      ? a
      : { ...a, closedSeq: a.recent.reduce((n, r) => Math.max(n, r.seq), a.closedSeq), recent: [] },
  );
  s.tick = tick;
  const open: Reservation[] = [];
  for (const r of s.reservations) {
    if (r.kind === "haul") {
      if (tick < r.endTick) {
        open.push(r);
        continue;
      }
      const c = containerOf(s, r.from);
      const { zone } = holderOf(s, r.to.holder).carriers.find((k) => k.id === r.to.carrier)!;
      const moved = { ...c, id: r.to.as, zone, portable: { ...c.portable!, carrier: r.to.carrier } };
      setContainers(s, r.from.holder, (now) => now.filter((x) => x !== c));
      setContainers(s, r.to.holder, (now) => [...now, moved].sort(byId));
      continue;
    }
    const due = Math.min(r.units, mulDivFloor(tick - r.startTick, r.rateUnits, r.rateTicks));
    const step = due - r.doneUnits;
    if (step > 0) {
      take(s, r.from, step);
      if (r.kind === "transfer") put(s, r.to, r.resource, step);
      else account(s, r.resource, "consumedUnits", step);
    }
    if (due < r.units) open.push(step > 0 ? { ...r, doneUnits: due } : r);
  }
  s.reservations = open;
}

const touches = (r: Reservation, holder: string) =>
  r.from.holder === holder || (r.kind !== "use" && r.to.holder === holder);
const isHauled = (s: InventoryState, ref: ContainerRef) =>
  s.reservations.some((r) => r.kind === "haul" && sameRef(r.from, ref));

/** Entre dos bots son dos operaciones: extraer e ingresar. */
const betweenVehicles = (s: InventoryState, a: string, b: string) =>
  a !== b && [a, b].every((id) => s.holders.find((h) => h.id === id)?.kind === "vehicle");

/** Lo que tarda un traslado o el ritmo de una cesión: entre dos vehículos, el doble. */
const haulTicks = (s: InventoryState, c: ContainerState, from: string, to: string) =>
  c.portable!.handlingTicks * (betweenVehicles(s, from, to) ? 2 : 1);
const paceOf = (s: InventoryState, { handling }: ResourceDef, from: string, to: string) => ({
  rateUnits: handling.units,
  rateTicks: handling.ticks * (betweenVehicles(s, from, to) ? 2 : 1),
});

/** Operaciones abiertas en las que participa; una interna cuenta una vez. */
const openIn = (s: InventoryState, holder: string) => s.reservations.filter((r) => touches(r, holder)).length;

/** `adding`: operaciones que se van a abrir y aún no están en la lista. */
function checkFree(s: InventoryState, holder: string, adding = 0): void {
  const { maxConcurrent } = holderOf(s, holder);
  if (maxConcurrent !== null && openIn(s, holder) + adding > maxConcurrent) throw new InventoryError("busy", holder);
}

const idsOf = (h: HolderState): InstanceId[] => [...[...h.containers, ...h.carriers].map((x) => x.id), ...h.parts];

function checkHolderId(id: string): void {
  if (typeof id !== "string" || id === "" || id === ENGINE_ACTOR) throw new InventoryError("invalid_id");
}

function needUnits(n: number): void {
  if (!isUnits(n) || n === 0) throw new InventoryError("invalid_units");
}

/** Un vehículo sólo pide operaciones en las que participa. No mira si el otro lado existe. */
function checkActor(actor: string, from: string, to: string): void {
  if (actor !== ENGINE_ACTOR && actor !== from && actor !== to) throw new InventoryError("not_allowed");
}
/** Las estaciones y los restos no dan permiso; lo de otro vehículo exige que ese otro haya aceptado. */
function checkAccepted(s: InventoryState, actor: string, from: string, to: string, acceptedBy?: string): void {
  const other = actor === from ? to : from;
  if (actor === ENGINE_ACTOR || other === actor) return;
  if (holderOf(s, other).kind === "vehicle" && acceptedBy !== other) throw new InventoryError("not_accepted", other);
}

/** Forma completa de un poseedor que llega de fuera. Sólo lanza `InventoryError`. */
function checkHolderShape(rules: InventoryRules, h: HolderState): void {
  const bad = (): never => {
    throw new InventoryError("invalid_op");
  };
  const isObject = (x: unknown) => typeof x === "object" && x !== null && !Array.isArray(x);
  const texts = (x: unknown) => Array.isArray(x) && x.every((t) => typeof t === "string");
  const list = (x: unknown, each: (item: any) => boolean) => Array.isArray(x) && x.every((i) => isObject(i) && each(i));
  const zone = (z: unknown) => VEHICLE_ZONES.includes(z as VehicleZone);
  const limit = (x: unknown) => x === null || isUnits(x);

  if (!isObject(h)) bad();
  checkHolderId(h.id);
  if (!["vehicle", "station", "wreck"].includes(h.kind) || h.destroyed !== false) bad();
  if (!limit(h.maxMassMg) || !limit(h.maxConcurrent) || !texts(h.parts)) bad();
  if (h.kind === "vehicle" && h.maxConcurrent !== 1) bad();
  if (!list(h.fixed, (f) => zone(f.zone) && isUnits(f.massMg))) bad();
  if (!list(h.externalLimits, (z) => zone(z.zone) && isUnits(z.maxMassMg) && isUnits(z.maxVolumeMl))) bad();
  const carrier = (k: CarrierState) =>
    zone(k.zone) &&
    (k.exposure === "internal" || k.exposure === "external") &&
    isUnits(k.maxMassMg) &&
    isUnits(k.capacityMl) &&
    texts(k.acceptsContainers);
  if (!list(h.carriers, carrier)) bad();
  const portable = (p: ContainerState["portable"]) =>
    isObject(p) &&
    typeof p!.ref === "string" &&
    VERSIONED_REF.test(p!.ref) &&
    typeof p!.carrier === "string" &&
    isUnits(p!.massMg) &&
    isUnits(p!.outerVolumeMl) &&
    isUnits(p!.handlingTicks) &&
    p!.handlingTicks > 0;
  const container = (c: ContainerState) =>
    zone(c.zone) &&
    typeof c.feeds === "boolean" &&
    isUnits(c.capacityMl) &&
    texts(c.acceptsResources) &&
    (c.resource === null || typeof c.resource === "string") &&
    (c.portable === null || portable(c.portable));
  if (!list(h.containers, container)) bad();

  const ids = idsOf(h);
  if (!ids.every((id) => typeof id === "string" && INSTANCE_ID_PATTERN.test(id))) {
    throw new InventoryError("invalid_id", h.id);
  }
  if (new Set(ids).size !== ids.length) throw new InventoryError("id_taken", h.id);
  for (const c of h.containers) {
    if (!isUnits(c.units)) throw new InventoryError("invalid_units", h.id);
    if ((c.units === 0) !== (c.resource === null)) throw new InventoryError("invalid_op", h.id);
    if (c.resource !== null) resourceOf(rules, c.resource);
    if (!c.portable) continue;
    const k = h.carriers.find((x) => x.id === c.portable!.carrier);
    if (!k) throw new InventoryError("unknown_carrier", h.id);
    if (!k.acceptsContainers.includes(baseOf(c.portable.ref))) throw new InventoryError("incompatible", h.id);
    if (k.zone !== c.zone) throw new InventoryError("invalid_op", h.id);
  }
}

const opens = (op: InventoryOp) => op.op === "transfer" || op.op === "use" || op.op === "haul";
const reservationId = (id: OpId) => `${id.actor}#${id.seq}`;

/** Comprueba primero el origen y después el destino: si el origen es propio, su fallo no dice nada del otro lado. */
function openHaul(
  rules: InventoryRules,
  s: InventoryState,
  tick: number,
  op: Extract<InventoryOp, { op: "haul" }>,
): void {
  const { from, to, id } = op;
  if (!INSTANCE_ID_PATTERN.test(to.as)) throw new InventoryError("invalid_id");
  const c = containerOf(s, from);
  if (!c.portable) throw new InventoryError("not_portable", from.holder);
  if (s.reservations.some((r) => sameRef(r.from, from) || (r.kind === "transfer" && sameRef(r.to, from)))) {
    throw new InventoryError("container_busy", from.holder);
  }
  checkFree(s, from.holder, 1);

  checkAccepted(s, id.actor, from.holder, to.holder, op.acceptedBy);
  const target = holderOf(s, to.holder);
  const k = target.carriers.find((x) => x.id === to.carrier);
  if (!k) throw new InventoryError("unknown_carrier", target.id);
  if (!k.acceptsContainers.includes(baseOf(c.portable.ref))) throw new InventoryError("incompatible", target.id);
  const keepsId = from.holder === target.id && from.container === to.as;
  const taken =
    (!keepsId && idsOf(target).includes(to.as)) ||
    s.reservations.some((r) => r.kind === "haul" && r.to.holder === target.id && r.to.as === to.as);
  if (taken) throw new InventoryError("id_taken", target.id);
  checkFree(s, target.id, 1);
  s.reservations.push({
    id: reservationId(id),
    actor: id.actor,
    kind: "haul",
    from: copyRef(from),
    to: { holder: to.holder, carrier: to.carrier, as: to.as },
    startTick: tick,
    endTick: tick + haulTicks(s, c, from.holder, to.holder),
  });
  checkLimits(rules, s, target);
}

function run(rules: InventoryRules, s: InventoryState, tick: number, op: InventoryOp): void {
  const { actor } = op.id;
  const id = reservationId(op.id);
  const onlyFor = (holder: string) => {
    if (actor !== ENGINE_ACTOR && actor !== holder) throw new InventoryError("not_allowed");
  };
  /** Gasto: sólo el dueño o el motor, y sólo de un recipiente que alimente. */
  const spendable = (from: ContainerRef, units: number) => {
    needUnits(units);
    onlyFor(from.holder);
    const c = containerOf(s, from);
    if (!c.feeds) throw new InventoryError("not_feeding", from.holder);
    if (units > availableUnits(s, from)) throw new InventoryError("insufficient_units", from.holder);
    return c;
  };

  switch (op.op) {
    case "supply": {
      onlyFor(ENGINE_ACTOR);
      needUnits(op.units);
      resourceOf(rules, op.resource);
      const c = containerOf(s, op.to);
      if (isHauled(s, op.to)) throw new InventoryError("container_busy", op.to.holder);
      if (c.resource !== null && c.resource !== op.resource) throw new InventoryError("mixed_resources", op.to.holder);
      put(s, op.to, op.resource, op.units);
      account(s, op.resource, "suppliedUnits", op.units);
      checkLimits(rules, s, holderOf(s, op.to.holder));
      return;
    }
    case "consume": {
      const c = spendable(op.from, op.units);
      account(s, c.resource!, "consumedUnits", op.units);
      take(s, op.from, op.units);
      return;
    }
    case "lose": {
      onlyFor(ENGINE_ACTOR);
      needUnits(op.units);
      const c = containerOf(s, op.from);
      if (op.units > c.units) throw new InventoryError("insufficient_units", op.from.holder);
      if (op.units > availableUnits(s, op.from)) {
        s.reservations = s.reservations.filter((r) => !sameRef(r.from, op.from));
      }
      account(s, c.resource!, "lostUnits", op.units);
      take(s, op.from, op.units);
      return;
    }
    case "use": {
      needUnits(op.ticks);
      const resource = spendable(op.from, op.units).resource!;
      const pace = { units: op.units, doneUnits: 0, rateUnits: op.units, rateTicks: op.ticks };
      s.reservations.push({ id, actor, kind: "use", from: copyRef(op.from), startTick: tick, resource, ...pace });
      checkFree(s, op.from.holder);
      return;
    }
    case "transfer": {
      needUnits(op.units);
      const { from, to, resource, units } = op;
      if (sameRef(from, to)) throw new InventoryError("invalid_op");
      checkActor(actor, from.holder, to.holder);
      const def = resourceOf(rules, resource);
      needUnits(def.handling.units);
      needUnits(def.handling.ticks);

      const pace = { doneUnits: 0, ...paceOf(s, def, from.holder, to.holder) };
      const ends = { from: copyRef(from), to: copyRef(to) };
      s.reservations.push({ id, actor, kind: "transfer", ...ends, startTick: tick, resource, units, ...pace });

      const checkSource = () => {
        checkFree(s, from.holder);
        // Con la reserva ya abierta, lo libre queda por debajo de cero si no había bastante.
        if (containerOf(s, from).resource !== resource || isHauled(s, from) || availableUnits(s, from) < 0) {
          throw new InventoryError("insufficient_units", from.holder);
        }
      };
      const checkTarget = () => {
        checkFree(s, to.holder);
        containerOf(s, to);
        if (isHauled(s, to)) throw new InventoryError("container_busy", to.holder);
        checkLimits(rules, s, holderOf(s, to.holder));
      };
      const checkOther = () => checkAccepted(s, actor, from.holder, to.holder, op.acceptedBy);
      // Todo lo propio antes de mirar si lo ajeno existe: un fallo propio sale igual haya o no algo al otro lado.
      const sides =
        actor === to.holder ? [checkTarget, checkOther, checkSource] : [checkSource, checkOther, checkTarget];
      for (const check of sides) check();
      return;
    }
    case "haul": {
      checkActor(actor, op.from.holder, op.to.holder);
      try {
        openHaul(rules, s, tick, op);
      } catch (e) {
        // Con origen ajeno casi todo fallo depende de qué recipiente es: se atribuye al origen y el bot no ve cuál fue.
        const foreign = actor !== ENGINE_ACTOR && actor !== op.from.holder;
        if (foreign && e instanceof InventoryError) throw new InventoryError(e.code, op.from.holder);
        throw e;
      }
      return;
    }
    case "cancel": {
      const r = s.reservations.find((x) => x.id === op.reservation);
      // Una reserva ajena y una que no existe se responden igual.
      if (!r || (actor !== ENGINE_ACTOR && actor !== r.actor && !touches(r, actor))) {
        throw new InventoryError("reservation_not_active");
      }
      s.reservations = s.reservations.filter((x) => x !== r);
      return;
    }
    case "destroy": {
      onlyFor(ENGINE_ACTOR);
      if (!isUnits(op.storagePermille) || op.storagePermille > 1000) throw new InventoryError("invalid_units");
      const h = holderOf(s, op.holder);
      const leavesWreck = h.kind === "vehicle";
      if (leavesWreck) checkHolderId(op.wreckId);
      if (leavesWreck && s.holders.some((x) => x.id === op.wreckId)) throw new InventoryError("id_taken");
      s.reservations = s.reservations.filter((r) => !touches(r, h.id));
      const totals = new Map<VersionedRef, number>();
      for (const c of h.containers) {
        if (c.resource !== null) totals.set(c.resource, (totals.get(c.resource) ?? 0) + c.units);
      }
      const left: ContainerState[] = [];
      for (const [resource, units] of [...totals].sort((a, b) => compare(a[0], b[0]))) {
        const def = resourceOf(rules, resource);
        const kept = leavesWreck ? mulDivFloor(units, def.recoverablePermille * op.storagePermille, 1_000_000) : 0;
        account(s, resource, "lostUnits", units - kept);
        if (kept === 0) continue;
        left.push({
          id: `r${left.length + 1}`,
          zone: "center",
          portable: null,
          acceptsResources: [def.id],
          capacityMl: contentVolumeMl(def, kept),
          feeds: false,
          resource,
          units: kept,
        });
      }
      if (!leavesWreck) {
        s.holders = s.holders.filter((x) => x !== h);
        return;
      }
      s.holders = s.holders.map((x) => (x === h ? { ...h, destroyed: true, containers: [] } : x));
      if (left.length > 0) {
        const bare = { fixed: [], maxMassMg: null, maxConcurrent: null, parts: [], externalLimits: [], carriers: [] };
        s.holders.push({ id: op.wreckId, kind: "wreck", destroyed: false, ...bare, containers: left });
        s.holders.sort(byId);
      }
      return;
    }
    case "deploy": {
      onlyFor(ENGINE_ACTOR);
      checkHolderShape(rules, op.holder);
      const old = s.holders.find((x) => x.id === op.holder.id);
      if (old && !old.destroyed) throw new InventoryError("id_taken", old.id);
      const fresh = adoptHolder(op.holder);
      s.holders = [...s.holders.filter((x) => x !== old), fresh].sort(byId);
      checkLimits(rules, s, fresh);
      for (const c of fresh.containers) if (c.resource) account(s, c.resource, "suppliedUnits", c.units);
      return;
    }
    default:
      throw new InventoryError("invalid_op");
  }
}

// ─────────────────────────────────────── Entrada pública ───────────────────────────────────────

/** Texto igual para contenidos iguales, sin depender del orden de las claves. */
const print = (v: unknown): string => JSON.stringify(ordered(v));
const ordered = (x: any): unknown => {
  if (typeof x !== "object" || x === null) return x;
  if (Array.isArray(x)) return x.map(ordered);
  return Object.keys(x)
    .sort()
    .map((k) => [k, ordered(x[k])]);
};

type Check = (x: any) => boolean;
const isText: Check = (x) => typeof x === "string";
const isNumber: Check = (x) => typeof x === "number";
/** Exactamente esos textos: un campo de más acabaría en el estado que se guarda. */
const isSpot =
  (...keys: string[]): Check =>
  (x) =>
    typeof x === "object" && x !== null && Object.keys(x).length === keys.length && keys.every((k) => isText(x[k]));
const isRef = isSpot("holder", "container");
const optional =
  (check: Check): Check =>
  (x) =>
    x === undefined || check(x);

/** Campos de cada operación. Que los números sean válidos lo decide `run`, con `invalid_units`. */
const FIELDS: Record<InventoryOp["op"], Record<string, Check>> = {
  supply: { to: isRef, resource: isText, units: isNumber },
  consume: { from: isRef, units: isNumber },
  lose: { from: isRef, units: isNumber },
  transfer: { from: isRef, to: isRef, resource: isText, units: isNumber, acceptedBy: optional(isText) },
  use: { from: isRef, units: isNumber, ticks: isNumber },
  haul: { from: isRef, to: isSpot("holder", "carrier", "as"), acceptedBy: optional(isText) },
  cancel: { reservation: isText },
  destroy: { holder: isText, wreckId: isText, storagePermille: isNumber },
  deploy: { holder: (x) => typeof x === "object" && x !== null },
};

/** Forma correcta, mirada ANTES de ordenar o de tocar nada: lo malformado no puede alterar el turno de los demás. */
function isWellFormed(rules: InventoryRules, op: InventoryOp): boolean {
  if (typeof op !== "object" || op === null || !isText(op.op) || !Object.hasOwn(FIELDS, op.op)) return false;
  const { id } = op;
  if (typeof id !== "object" || id === null || Object.keys(id).length !== 2) return false;
  if (!isText(id.actor) || id.actor === "") return false;
  if (!isUnits(id.seq) || id.seq === 0) return false;
  const fields = FIELDS[op.op];
  const keys = Object.keys(op).filter((k) => k !== "id" && k !== "op");
  if (!keys.every((k) => Object.hasOwn(fields, k))) return false;
  if (!Object.entries(fields).every(([k, check]) => check((op as Record<string, any>)[k]))) return false;
  if (op.op !== "deploy") return true;
  try {
    checkHolderShape(rules, op.holder);
    return true;
  } catch (e) {
    if (e instanceof InventoryError) return false;
    throw e;
  }
}

/** Estado inicial. Lanza `InventoryError` si un poseedor no cumple sus propios límites. */
export function createInventory(rules: InventoryRules, holders: readonly HolderState[], tick = 0): InventoryState {
  for (const h of holders) checkHolderShape(rules, h);
  if (new Set(holders.map((h) => h.id)).size !== holders.length) throw new InventoryError("id_taken");
  const sorted = holders.map(adoptHolder).sort(byId);
  const s: InventoryState = { tick, holders: sorted, reservations: [], ledger: [], applied: [] };
  for (const h of sorted) {
    checkLimits(rules, s, h);
    for (const c of h.containers) if (c.resource) account(s, c.resource, "initialUnits", c.units);
  }
  return s;
}

/** Cumple las reservas hasta el comienzo de `tick`; repetirlo no avanza nada. Lanza `tick_in_past` si retrocede. */
export function settleInventory(state: InventoryState, tick: number): InventoryState {
  if (tick === state.tick) return state;
  const s = draftOf(state);
  settle(s, tick);
  return s;
}

/** Aplica UNA operación en `tick`, después de cumplir lo reservado hasta entonces. No lanza: el fallo es un resultado. */
export function applyInventoryOp(
  rules: InventoryRules,
  state: InventoryState,
  tick: number,
  op: InventoryOp,
): InventoryResult {
  return isWellFormed(rules, op)
    ? applyOne(rules, state, tick, op, print(op))
    : { ok: false, state, code: "invalid_op" };
}

/** Con la forma ya comprobada. `text` es su `print`. */
function applyOne(
  rules: InventoryRules,
  state: InventoryState,
  tick: number,
  op: InventoryOp,
  text: string,
): InventoryResult {
  try {
    const s = draftOf(state);
    settle(s, tick);
    const { actor, seq } = op.id;
    const log = s.applied.find((a) => a.actor === actor) ?? { actor, closedSeq: 0, recent: [] };
    if (seq <= log.closedSeq) throw new InventoryError("stale_op");
    const reservation = opens(op) ? { reservation: reservationId(op.id) } : {};
    const before = log.recent.find((r) => r.seq === seq);
    if (before) {
      if (before.print !== text) throw new InventoryError("op_conflict");
      return { ok: true, state, replayed: true, ...reservation };
    }
    run(rules, s, tick, op);
    const recent = [...log.recent, { seq, print: text }].sort((a, b) => a.seq - b.seq);
    s.applied = [...s.applied.filter((a) => a !== log), { ...log, recent }].sort((a, b) => compare(a.actor, b.actor));
    return { ok: true, state: s, replayed: false, ...reservation };
  } catch (e) {
    if (!(e instanceof InventoryError)) throw e;
    return { ok: false, state, code: e.code, ...(e.holder !== undefined ? { holder: e.holder } : {}) };
  }
}

/**
 * Primero lo que YA ocurrió (el motor anota disparos que salieron y combustible quemado): un vehículo destruido en ese
 * mismo tick lo gastó igual, y no puede aparecer además entre sus restos. Luego lo que quita, lo que añade y quien pide.
 */
const PHASE: Record<InventoryOp["op"], number> = {
  destroy: 1,
  lose: 2,
  cancel: 3,
  consume: 4,
  deploy: 5,
  supply: 6,
  use: 7,
  transfer: 8,
  haul: 8,
};
const phaseOf = (op: InventoryOp) => (op.op === "consume" && op.id.actor === ENGINE_ACTOR ? 0 : PHASE[op.op]);

/** Turno de un actor ante un origen en un tick: sorteo de 32 bits que sólo depende de la semilla y de esos datos. */
export function disputeTurn(seed: string, tick: number, from: ContainerRef, actor: string): number {
  let h = 0x811c9dc5;
  for (const ch of JSON.stringify([seed, tick, from.holder, from.container, actor])) {
    h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193);
  }
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * Todas las operaciones de un tick. El resultado NO depende del orden de `ops`: fase, turno sorteado (sólo para lo que
 * se puede disputar), actor y `seq`. `results[i]` corresponde a `ops[i]`; su `state` es el de ese momento. No lanza: lo
 * malformado se rechaza antes de ordenar y un tick pasado se rechaza entero.
 */
export function applyInventoryTick(
  rules: InventoryRules,
  state: InventoryState,
  tick: number,
  ops: readonly InventoryOp[],
): { state: InventoryState; results: InventoryResult[] } {
  if (!isUnits(tick) || tick < state.tick) {
    return { state, results: ops.map(() => ({ ok: false, state, code: "tick_in_past" })) };
  }
  let current = settleInventory(state, tick);
  const settled = current;
  const results: InventoryResult[] = Array.from(ops, () => ({ ok: false, state: settled, code: "invalid_op" }));
  const wellFormed = Array.from(ops, (op, i) => ({ op, i })).filter(({ op }) => isWellFormed(rules, op));
  const order = wellFormed.map(({ op, i }) => ({
    i,
    op,
    turn: op.op === "transfer" || op.op === "haul" ? disputeTurn(rules.seed, tick, op.from, op.id.actor) : 0,
    text: print(op),
  }));
  order.sort(
    (a, b) =>
      phaseOf(a.op) - phaseOf(b.op) ||
      a.turn - b.turn ||
      compare(a.op.id.actor, b.op.id.actor) ||
      a.op.id.seq - b.op.id.seq ||
      compare(a.text, b.text),
  );
  for (const { i, op, text } of order) {
    results[i] = applyOne(rules, current, tick, op, text);
    current = results[i].state;
  }
  return { state: current, results };
}

/** Existencias, límites y contabilidad de un estado con la forma correcta. */
function auditBalance(rules: InventoryRules, state: InventoryState): string[] {
  const out: string[] = [];
  const held = new Map<VersionedRef, number>();
  for (const h of state.holders) {
    if (h.destroyed) continue; // sin recipientes: lo comprueba la forma
    if (h.maxConcurrent !== null && openIn(state, h.id) > h.maxConcurrent) out.push(`${h.id}: demasiadas a la vez`);
    for (const c of h.containers) {
      if (c.resource !== null) held.set(c.resource, (held.get(c.resource) ?? 0) + c.units);
      if (availableUnits(state, { holder: h.id, container: c.id }) < 0) {
        out.push(`${h.id}/${c.id}: reservado más de lo que hay`);
      }
    }
    try {
      checkLimits(rules, state, h);
    } catch (e) {
      out.push(`${h.id}: ${(e as Error).message}`);
    }
  }
  for (const resource of new Set([...held.keys(), ...state.ledger.map((l) => l.resource)])) {
    const l = state.ledger.find((x) => x.resource === resource);
    const entered = (l?.initialUnits ?? 0) + (l?.suppliedUnits ?? 0);
    const accounted = (held.get(resource) ?? 0) + (l?.consumedUnits ?? 0) + (l?.lostUnits ?? 0);
    if (entered !== accounted) out.push(`${resource}: entraron ${entered} y se justifican ${accounted}`);
  }
  return out;
}

/** Claves exactas de cada objeto guardado. Una de más se guardaría y cambiaría el hash sin que nadie la lea. */
const KEYS = {
  state: ["tick", "holders", "reservations", "ledger", "applied"],
  holder: [
    ...["id", "kind", "destroyed", "fixed", "maxMassMg", "maxConcurrent", "parts"],
    ...["externalLimits", "carriers", "containers"],
  ],
  fixed: ["zone", "massMg"],
  externalLimit: ["zone", "maxMassMg", "maxVolumeMl"],
  carrier: ["id", "zone", "exposure", "acceptsContainers", "maxMassMg", "capacityMl"],
  container: ["id", "zone", "portable", "acceptsResources", "capacityMl", "feeds", "resource", "units"],
  portable: ["ref", "carrier", "massMg", "outerVolumeMl", "handlingTicks"],
  ledger: ["resource", "initialUnits", "suppliedUnits", "consumedUnits", "lostUnits"],
  applied: ["actor", "closedSeq", "recent"],
  recent: ["seq", "print"],
  haul: ["id", "actor", "kind", "from", "to", "startTick", "endTick"],
  use: ["id", "actor", "kind", "from", "startTick", "resource", "units", "doneUnits", "rateUnits", "rateTicks"],
  transfer: [
    ...["id", "actor", "kind", "from", "to", "startTick", "resource"],
    ...["units", "doneUnits", "rateUnits", "rateTicks"],
  ],
} as const;

const hasKeys = (x: any, keys: readonly string[]): boolean =>
  typeof x === "object" &&
  x !== null &&
  !Array.isArray(x) &&
  Object.keys(x).length === keys.length &&
  keys.every((k) => Object.hasOwn(x, k));
const listOf = (x: unknown, keys: readonly string[]): boolean => Array.isArray(x) && x.every((i) => hasKeys(i, keys));
/** Ordenada y sin repetir: el estado de una misma batalla se escribe de una sola manera. */
const ascending = (ids: readonly string[]): boolean => ids.every((id, i) => isText(id) && (i === 0 || ids[i - 1] < id));

function holderProblem(rules: InventoryRules, h: HolderState): string | null {
  const shaped =
    hasKeys(h, KEYS.holder) &&
    listOf(h.fixed, KEYS.fixed) &&
    listOf(h.externalLimits, KEYS.externalLimit) &&
    listOf(h.carriers, KEYS.carrier) &&
    listOf(h.containers, KEYS.container) &&
    h.containers.every((c) => c.portable === null || hasKeys(c.portable, KEYS.portable));
  if (!shaped) return "campos que faltan o sobran";
  if (typeof h.destroyed !== "boolean") return "`destroyed` no es válido";
  if (h.destroyed && (h.kind !== "vehicle" || h.containers.length > 0)) return "destruido y con existencias";
  try {
    checkHolderShape(rules, { ...h, destroyed: false });
  } catch (e) {
    return (e as Error).message;
  }
  return ascending(h.carriers.map((k) => k.id)) && ascending(h.containers.map((c) => c.id))
    ? null
    : "lista sin ordenar";
}

/** Lo que una reserva puede decir de sí misma: quién la abrió, su ritmo y lo que lleva hecho en `state.tick`. */
function reservationProblem(rules: InventoryRules, s: InventoryState, r: Reservation): string | null {
  if (!["haul", "use", "transfer"].includes(r?.kind) || !hasKeys(r, KEYS[r.kind])) return "campos que faltan o sobran";
  const spot = r.kind === "haul" ? isSpot("holder", "carrier", "as") : isRef;
  if (!isRef(r.from) || (r.kind !== "use" && !spot(r.to)) || !isText(r.actor)) return "origen o destino no válido";
  const log = s.applied.find((a) => a.actor === r.actor);
  const seq = Number(String(r.id).slice(r.actor.length + 1));
  const known = log && (seq <= log.closedSeq || log.recent.some((x) => x.seq === seq));
  if (!isUnits(seq) || seq === 0 || r.id !== reservationId({ actor: r.actor, seq }) || !known) return "sin operación";
  if (!isUnits(r.startTick) || r.startTick > s.tick) return "empieza en el futuro";
  const c = containerOf(s, r.from);
  if (r.kind === "haul") {
    const k = holderOf(s, r.to.holder).carriers.find((x) => x.id === r.to.carrier);
    if (!c.portable || !k || !k.acceptsContainers.includes(baseOf(c.portable.ref))) return "traslado imposible";
    if (!INSTANCE_ID_PATTERN.test(r.to.as)) return "identificador no válido";
    const end = r.startTick + haulTicks(s, c, r.from.holder, r.to.holder);
    return r.endTick === end && end > s.tick ? null : "plazo que no es el suyo";
  }
  if (r.kind === "transfer") containerOf(s, r.to);
  if (c.resource !== r.resource) return "recurso que no está en el origen";
  if (![r.units, r.doneUnits, r.rateUnits, r.rateTicks].every(isUnits) || r.rateTicks === 0) return "ritmo no válido";
  if (r.kind === "use" && r.rateUnits !== r.units) return "ritmo que no es el suyo";
  if (r.kind === "transfer") {
    const pace = paceOf(s, resourceOf(rules, r.resource), r.from.holder, r.to.holder);
    if (r.rateUnits !== pace.rateUnits || r.rateTicks !== pace.rateTicks) return "ritmo que no es el suyo";
  }
  const due = mulDivFloor(s.tick - r.startTick, r.rateUnits, r.rateTicks);
  return r.doneUnits === due && due < r.units ? null : "avance que no corresponde al tiempo";
}

/** Forma de todo el estado; vacía = correcta. No lanza. Con un solo fallo aquí, lo demás no se puede calcular. */
export function auditInventoryShape(rules: InventoryRules, s: InventoryState): string[] {
  if (!hasKeys(s, KEYS.state) || !isUnits(s.tick)) return ["estado: campos que faltan o sobran"];
  if (!Array.isArray(s.holders) || !Array.isArray(s.reservations)) return ["estado: falta una lista"];
  if (!listOf(s.ledger, KEYS.ledger)) return ["contabilidad: campos que faltan o sobran"];
  if (!listOf(s.applied, KEYS.applied)) return ["operaciones: campos que faltan o sobran"];
  const out: string[] = [];
  for (const l of s.ledger) {
    if (!isText(l.resource) || !findResource(rules, l.resource)) out.push("contabilidad: recurso sin ficha");
    for (const k of ["initialUnits", "suppliedUnits", "consumedUnits", "lostUnits"] as const) {
      if (!isUnits(l[k])) out.push(`${l.resource}: ${k} no es válido (${l[k]})`);
    }
  }
  s.applied.forEach((a, i) => {
    const entries = listOf(a.recent, KEYS.recent);
    const grows =
      entries && a.recent.every((r, j) => isUnits(r.seq) && r.seq > (j === 0 ? a.closedSeq : a.recent[j - 1].seq));
    if (!isUnits(a.closedSeq) || !grows || !a.recent.every((r) => isText(r.print))) {
      out.push(`operaciones aplicadas ${i}: no válidas`);
    }
  });
  s.holders.forEach((h, i) => {
    const problem = holderProblem(rules, h);
    if (problem) out.push(`poseedor ${i}: ${problem}`);
  });
  if (out.length > 0) return out;
  const sorted =
    ascending(s.holders.map((h) => h.id)) &&
    ascending(s.ledger.map((l) => l.resource)) &&
    ascending(s.applied.map((a) => a.actor));
  if (!sorted) return ["estado: lista sin ordenar o con repetidos"];
  s.reservations.forEach((r, i) => {
    let problem: string | null;
    try {
      problem = reservationProblem(rules, s, r);
    } catch (e) {
      if (!(e instanceof InventoryError)) throw e;
      problem = e.message;
    }
    if (problem) out.push(`reserva ${i}: ${problem}`);
  });
  if (out.length === 0 && new Set(s.reservations.map((r) => r.id)).size !== s.reservations.length) {
    out.push("reservas repetidas");
  }
  return out;
}

/** La parte de un recipiente que sale de su ficha y no cambia en la batalla. */
const sheetOfContainer = (c: ContainerState): string => {
  const { acceptsResources, capacityMl, feeds, portable } = c;
  if (!portable) return print([c.id, c.zone, acceptsResources, capacityMl, feeds]);
  const { ref, massMg, outerVolumeMl, handlingTicks } = portable;
  return print([ref, massMg, outerVolumeMl, handlingTicks, acceptsResources, capacityMl, feeds]);
};
const sheetOfHolder = (h: HolderState): string =>
  print([h.kind, h.fixed, h.maxMassMg, h.maxConcurrent, h.parts, h.externalLimits, h.carriers]);

/** El estado es de ESTA batalla: mismos poseedores y las mismas capacidades, masas y límites que al salir. */
function auditAgainstStart(state: InventoryState, initial: InventoryState): string[] {
  const out: string[] = [];
  const mounted = (h: HolderState) => print(h.containers.filter((c) => !c.portable).map(sheetOfContainer));
  const cans = new Set(initial.holders.flatMap((h) => h.containers.filter((c) => c.portable).map(sheetOfContainer)));
  for (const start of initial.holders) {
    const now = state.holders.find((h) => h.id === start.id);
    // Una estación destruida desaparece; un vehículo, no.
    if (!now && start.kind === "vehicle") out.push(`${start.id}: falta`);
    if (!now) continue;
    if (sheetOfHolder(now) !== sheetOfHolder(start))
      out.push(`${now.id}: masa, límites o soportes que no son los suyos`);
    if (!now.destroyed && mounted(now) !== mounted(start)) out.push(`${now.id}: depósitos que no son los suyos`);
  }
  for (const h of state.holders) {
    if (h.kind !== "wreck" && !initial.holders.some((x) => x.id === h.id)) out.push(`${h.id}: no estaba en la salida`);
    for (const c of h.containers) {
      if (c.portable && !cans.has(sheetOfContainer(c)))
        out.push(`${h.id}/${c.id}: recipiente que no es de esta batalla`);
    }
  }
  const operates = new Set([ENGINE_ACTOR, ...initial.holders.filter((h) => h.kind === "vehicle").map((h) => h.id)]);
  if (!state.applied.every((a) => operates.has(a.actor))) out.push("operaciones: actor que no estaba en la salida");
  const startUnits = (s: InventoryState, resource: VersionedRef) =>
    s.ledger.find((l) => l.resource === resource)?.initialUnits ?? 0;
  for (const resource of new Set([...initial.ledger, ...state.ledger].map((l) => l.resource))) {
    if (startUnits(state, resource) !== startUnits(initial, resource)) {
      out.push(`${resource}: existencias de salida que no son las suyas`);
    }
  }
  return out;
}

/** Lo que el motor dejó para el tick siguiente: bien formado y aplicable. El motor sólo anota lo que ya pasó. */
function auditPending(rules: InventoryRules, state: InventoryState, pending: readonly unknown[]): string[] {
  if (!Array.isArray(pending)) return ["pendientes: debe ser una lista"];
  const log = state.applied.find((a) => a.actor === ENGINE_ACTOR);
  const last = log ? Math.max(log.closedSeq, ...log.recent.map((r) => r.seq)) : 0;
  const out: string[] = [];
  const ops = pending.map((op, i) => {
    // Sin número: lo pone el motor al aplicarla. Si lo trae, no la escribió él.
    if (typeof op !== "object" || op === null || Object.hasOwn(op, "id")) out.push(`pendiente ${i}: no válida`);
    return { ...(op as object), id: { actor: ENGINE_ACTOR, seq: last + 1 + i } } as InventoryOp;
  });
  if (out.length > 0) return out;
  applyInventoryTick(rules, state, state.tick + 1, ops).results.forEach((r, i) => {
    if (r.ok === false) out.push(`pendiente ${i}: ${r.code}`);
  });
  return out;
}

export interface AuditContext {
  /** Inventario de salida, rehecho desde la versión congelada. Con él se comprueban capacidades, masas y límites. */
  initial?: InventoryState;
  /** `BattleSystemsState.pendingOps`. */
  pendingOps?: readonly unknown[];
}

/**
 * Lista de incumplimientos; vacía = todo cuadra. No lanza, aunque `state` sea cualquier JSON: es la puerta de un estado
 * guardado. Sin `initial` sólo se sabe que el estado es coherente consigo mismo, no que sea el de esta batalla.
 */
export function auditInventory(rules: InventoryRules, state: InventoryState, context: AuditContext = {}): string[] {
  const broken = auditInventoryShape(rules, state);
  if (broken.length > 0) return broken;
  const out = auditBalance(rules, state);
  if (context.initial) out.push(...auditAgainstStart(state, context.initial));
  if (out.length === 0 && context.pendingOps !== undefined) out.push(...auditPending(rules, state, context.pendingOps));
  return out;
}

// ─────────────────────────────────────── De la configuración al inventario ───────────────────────────

/**
 * Poseedor de un vehículo recién desplegado. Supone una configuración legal (`validateVehicle`). La masa vacía sale de
 * `vehicleLedger`, la misma cuenta de la inscripción: la munición clásica (`ammo` del arma) ya va en su línea de pieza
 * y por eso no crea ningún recipiente.
 */
export function vehicleHolder(catalog: VehicleCatalog, config: VehicleConfig, vehicleId: string): HolderState {
  const chassis = findChassis(catalog, config.chassis)!;
  const mounted = vehicleLedger(config, catalog).lines.filter((l) => l.kind === "chassis" || l.kind === "component");
  const stock = new Map(config.stock.filter((x) => x.units > 0).map((x) => [x.container, x]));
  const content = (id: InstanceId) => ({
    resource: stock.get(id)?.resourceRef ?? null,
    units: stock.get(id)?.units ?? 0,
  });

  const carriers: CarrierState[] = [];
  const containers: ContainerState[] = [];
  for (const { instanceId: id, slot, moduleId } of config.modules) {
    const def = findComponent(catalog, moduleId)!;
    const zone = chassis.slots.find((x) => x.id === slot)!.zone;
    if (def.container) containers.push({ id, zone, portable: null, ...def.container, ...content(id) });
    if (def.carrier) {
      const { maxMassKg, ...rest } = def.carrier;
      carriers.push({ id, zone, maxMassMg: kgToMg(maxMassKg), ...rest });
    }
  }
  for (const { instanceId: id, containerRef: ref, carrier } of config.carried) {
    const def = findContainer(catalog, ref)!;
    const zone = carriers.find((k) => k.id === carrier)!.zone;
    const { outerVolumeMl, handlingTicks } = def;
    const portable = { ref, carrier, massMg: kgToMg(def.massKg), outerVolumeMl, handlingTicks };
    containers.push({ id, zone, portable, ...def.container, ...content(id) });
  }

  const storing = new Set([...containers, ...carriers].map((x) => x.id));
  const pieces = new Set(mounted.flatMap((l) => (l.instanceId === null ? [] : [l.instanceId])));
  return {
    id: vehicleId,
    kind: "vehicle",
    destroyed: false,
    fixed: VEHICLE_ZONES.map((zone) => ({
      zone,
      massMg: mounted.reduce((n, l) => n + (l.zone === zone ? l.massMg : 0), 0),
    })),
    maxMassMg: kgToMg(chassis.structuralMaxMassKg),
    maxConcurrent: 1,
    parts: [...pieces].filter((x) => !storing.has(x)).sort(compare),
    externalLimits: chassis.zones.flatMap(({ zone, externalLoad: x }) =>
      x ? [{ zone, maxMassMg: kgToMg(x.maxMassKg), maxVolumeMl: x.maxVolumeMl }] : [],
    ),
    carriers: carriers.sort(byId),
    containers: containers.sort(byId),
  };
}
