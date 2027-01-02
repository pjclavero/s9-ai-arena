/**
 * Bloque 27 · ESTACIONES: qué son en el mapa, quién puede usarlas y cuándo se bloquean. Dueño: equipo J.
 *
 * Las existencias van en el inventario, como un poseedor más (`stationHolder`). Aquí sólo cambia quién la tiene. Todo sale
 * del CONJUNTO de vehículos que hay dentro del radio: da igual en qué orden lleguen.
 */
import type { VehicleCatalog } from "./catalog.js";
import type { InternalPlace, SignalSignature } from "./control.js";
import { InventoryError, createInventory, type ContainerState, type HolderState } from "./inventory.js";
import { INSTANCE_ID_PATTERN, isUnits, kgToMg, type InstanceId, type VersionedRef } from "./units.js";
import { findContainer } from "./validate.js";

export interface Point {
  x: number;
  y: number;
}

/** Depósito fijo de la estación. `take` y `put`: qué se puede hacer con él. */
export interface StationStore {
  id: InstanceId;
  resource: VersionedRef;
  units: number;
  capacityMl: number;
  take: boolean;
  put: boolean;
}
/** Sitio para bidones enteros. */
export interface StationYard {
  /** Modelos que admite, sin versión. */
  accepts: string[];
  maxMassKg: number;
  capacityMl: number;
  take: boolean;
  put: boolean;
  containers: { id: InstanceId; containerRef: VersionedRef; resource: VersionedRef | null; units: number }[];
}

export type StationAccess =
  | { kind: "neutral" }
  | { kind: "exclusive"; team: string }
  /** Al empezar no es de nadie y nadie puede usarla. */
  | { kind: "capturable"; captureTicks: number };
export type StationVisibility =
  | { kind: "public" }
  | { kind: "team"; team: string }
  | { kind: "hidden" }
  /** Sólo se localiza por su señal. */
  | { kind: "beacon"; signature: SignalSignature };

/** Lo que pone en el mapa su autor. */
export interface StationDef {
  id: InstanceId;
  position: Point;
  radiusM: number;
  access: StationAccess;
  visibility: StationVisibility;
  /** Operaciones a la vez. */
  maxConcurrent: number;
  stores: StationStore[];
  yard?: StationYard;
}

/** Nombre del sitio de los bidones dentro de la estación. */
export const YARD = "yard";

/** La estación como poseedor del inventario, con sus existencias de salida. */
export function stationHolder(catalog: VehicleCatalog, def: StationDef): HolderState {
  const content = (resource: VersionedRef | null, units: number) => ({
    resource: units === 0 ? null : resource,
    units,
  });
  const { yard } = def;
  const fixed = def.stores.map((s): ContainerState => ({
    id: s.id,
    zone: "center",
    portable: null,
    acceptsResources: [s.resource.split("@")[0]],
    capacityMl: s.capacityMl,
    feeds: false,
    ...content(s.resource, s.units),
  }));
  const cans = (yard?.containers ?? []).map((c): ContainerState => {
    const sheet = findContainer(catalog, c.containerRef);
    if (!sheet) throw new InventoryError("unknown_container", def.id);
    const { massKg, outerVolumeMl, handlingTicks } = sheet;
    return {
      id: c.id,
      zone: "center",
      portable: { ref: c.containerRef, carrier: YARD, massMg: kgToMg(massKg), outerVolumeMl, handlingTicks },
      ...sheet.container,
      ...content(c.resource, c.units),
    };
  });
  return {
    id: def.id,
    kind: "station",
    destroyed: false,
    fixed: [],
    maxMassMg: null,
    maxConcurrent: def.maxConcurrent,
    parts: [],
    externalLimits: [],
    carriers: yard
      ? [
          {
            id: YARD,
            zone: "center",
            exposure: "internal",
            acceptsContainers: [...yard.accepts],
            maxMassMg: kgToMg(yard.maxMassKg),
            capacityMl: yard.capacityMl,
          },
        ]
      : [],
    containers: [...fixed, ...cans],
  };
}

/** Lo que recibe el filtro de la observación: una oculta o con baliza es secreta y nunca sale en `places`. */
export const stationPlaces = (defs: readonly StationDef[]): InternalPlace[] =>
  defs.map(({ id, position, visibility: v }) => ({
    id,
    kind: "station",
    position: { x: position.x, y: position.y },
    visibility: v.kind === "public" || v.kind === "team" ? v.kind : "secret",
    team: v.kind === "team" ? v.team : null,
  }));

// ─────────────────────────────────────── Comprobación del mapa ───────────────────────────────────────

/** Topes técnicos, no de equilibrio. */
export const STATION_LIMITS = { stations: 32, stores: 16, containers: 32, radiusM: 1000, ticks: 1_000_000 } as const;

export interface StationIssue {
  /** Puesto en la lista; -1 si falla la lista entera. */
  station: number;
  field: string;
  message: string;
}

const isObject = (x: unknown): x is Record<string, any> => typeof x === "object" && x !== null && !Array.isArray(x);
const keysAre = (x: unknown, keys: readonly string[], maybe: readonly string[] = []): x is Record<string, any> =>
  isObject(x) &&
  keys.every((k) => Object.hasOwn(x, k)) &&
  Object.keys(x).every((k) => keys.includes(k) || maybe.includes(k));
const isName = (x: unknown): x is string => typeof x === "string" && x !== "" && x.length <= 64;
const isId = (x: unknown): x is string => typeof x === "string" && INSTANCE_ID_PATTERN.test(x);
const isCount = (x: unknown, max: number): x is number => isUnits(x) && x >= 1 && x <= max;
const inRange = (x: unknown, min: number, max: number) => typeof x === "number" && x >= min && x <= max;
const shortList = (x: unknown, max: number, each: (i: any) => boolean) =>
  Array.isArray(x) && x.length <= max && x.every(each);

function accessOk(a: unknown, teams: readonly string[]): boolean {
  if (!isObject(a)) return false;
  if (a.kind === "neutral") return keysAre(a, ["kind"]);
  if (a.kind === "exclusive") return keysAre(a, ["kind", "team"]) && teams.includes(a.team);
  return (
    a.kind === "capturable" && keysAre(a, ["kind", "captureTicks"]) && isCount(a.captureTicks, STATION_LIMITS.ticks)
  );
}
const CHANNELS = ["lidar", "radar", "proximity", "acoustic", "optical", "thermal", "emissions"];
function visibilityOk(v: unknown, teams: readonly string[]): boolean {
  if (!isObject(v)) return false;
  if (v.kind === "public" || v.kind === "hidden") return keysAre(v, ["kind"]);
  if (v.kind === "team") return keysAre(v, ["kind", "team"]) && teams.includes(v.team);
  if (v.kind !== "beacon" || !keysAre(v, ["kind", "signature"]) || !keysAre(v.signature, [], CHANNELS)) return false;
  const levels = Object.values(v.signature);
  return levels.some((n) => n > 0) && levels.every((n) => inRange(n, 0, 1e6));
}
const storeOk = (s: unknown) =>
  keysAre(s, ["id", "resource", "units", "capacityMl", "take", "put"]) &&
  isId(s.id) &&
  typeof s.resource === "string" &&
  isUnits(s.units) &&
  isCount(s.capacityMl, 1e8) &&
  typeof s.take === "boolean" &&
  typeof s.put === "boolean";
const canOk = (c: unknown) =>
  keysAre(c, ["id", "containerRef", "resource", "units"]) &&
  isId(c.id) &&
  typeof c.containerRef === "string" &&
  (c.resource === null || typeof c.resource === "string") &&
  isUnits(c.units) &&
  (c.units === 0) === (c.resource === null);
const yardOk = (y: unknown) =>
  keysAre(y, ["accepts", "maxMassKg", "capacityMl", "take", "put", "containers"]) &&
  shortList(y.accepts, STATION_LIMITS.containers, isName) &&
  inRange(y.maxMassKg, 0, 5e4) &&
  isCount(y.capacityMl, 1e8) &&
  typeof y.take === "boolean" &&
  typeof y.put === "boolean" &&
  shortList(y.containers, STATION_LIMITS.containers, canOk);

/** Problemas de las estaciones de un mapa; vacía = valen. `defs` es cualquier JSON: no lanza. */
export function stationIssues(catalog: VehicleCatalog, teams: readonly string[], defs: unknown): StationIssue[] {
  if (!Array.isArray(defs) || defs.length > STATION_LIMITS.stations) {
    return [{ station: -1, field: "", message: `debe ser una lista de hasta ${STATION_LIMITS.stations}` }];
  }
  const out: StationIssue[] = [];
  const seen = new Set<string>();
  defs.forEach((d, station) => {
    const add = (field: string, message: string) => out.push({ station, field, message });
    const fields = ["id", "position", "radiusM", "access", "visibility", "maxConcurrent", "stores"];
    if (!keysAre(d, fields, ["yard"])) return add("", "faltan o sobran campos");
    const before = out.length;
    if (!isId(d.id)) add("id", "minúsculas, números y guiones bajos, hasta 32");
    else if (d.id.startsWith("wreck_")) add("id", "«wreck_» es de los restos");
    else if (seen.has(d.id)) add("id", "repetido");
    seen.add(d.id);
    const { position: p } = d;
    if (!keysAre(p, ["x", "y"]) || !inRange(p.x, -1e5, 1e5) || !inRange(p.y, -1e5, 1e5)) add("position", "no vale");
    if (!inRange(d.radiusM, 0.1, STATION_LIMITS.radiusM)) add("radiusM", `de 0,1 a ${STATION_LIMITS.radiusM}`);
    if (!accessOk(d.access, teams)) add("access", "no vale, o el equipo no existe");
    if (!visibilityOk(d.visibility, teams)) add("visibility", "no vale, o el equipo no existe");
    if (!isCount(d.maxConcurrent, 16)) add("maxConcurrent", "de 1 a 16");
    if (!shortList(d.stores, STATION_LIMITS.stores, storeOk)) add("stores", "algún depósito no vale");
    if (Object.hasOwn(d, "yard") && !yardOk(d.yard)) add("yard", "no vale");
    if (out.length > before) return;
    try {
      const rules = { resources: catalog.resources, seed: "" };
      // También las fichas de lo que ahora está vacío.
      const full = d.stores.map((s: StationStore) => ({ ...s, units: Math.max(1, s.units) }));
      createInventory(rules, [stationHolder(catalog, { ...(d as StationDef), stores: full })]);
    } catch (e) {
      if (!(e instanceof InventoryError)) throw e;
      add("stores", `existencias imposibles: ${e.code}`);
    }
  });
  return out;
}

// ─────────────────────────────────────── En la batalla ───────────────────────────────────────

/** Sólo cambia en las capturables. `team`: la que está entrando; `ticks`: cuánto lleva. */
export interface StationState {
  id: InstanceId;
  owner: string | null;
  capture: { team: string; ticks: number } | null;
}

export const createStations = (defs: readonly StationDef[]): StationState[] =>
  defs
    .map(({ id, access }) => ({ id, owner: access.kind === "exclusive" ? access.team : null, capture: null }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

/** Sin raíces: el mismo resultado en cualquier máquina. Justo en el límite, está dentro. */
export function within(a: Point, b: Point, radiusM: number): boolean {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy <= radiusM * radiusM;
}

/**
 * Un tick de las estaciones con los vehículos VIVOS. Disputada = hay de dos equipos o más dentro del radio: nadie la usa y
 * la captura se para donde iba. Si el que captura se va, pierde lo que llevaba (ENSAYO). La tiene su dueño hasta que otro
 * complete la suya.
 */
export function stepStations(
  defs: readonly StationDef[],
  states: readonly StationState[],
  vehicles: readonly { team: string; position: Point }[],
): { states: StationState[]; contested: Set<InstanceId> } {
  const contested = new Set<InstanceId>();
  const next = states.map((s): StationState => {
    const def = defs.find((d) => d.id === s.id)!;
    const teams = new Set(vehicles.filter((v) => within(v.position, def.position, def.radiusM)).map((v) => v.team));
    if (teams.size > 1) contested.add(s.id);
    if (def.access.kind !== "capturable" || teams.size > 1) return s;
    const [team] = teams;
    if (team === undefined || team === s.owner) return { ...s, capture: null };
    const ticks = (s.capture?.team === team ? s.capture.ticks : 0) + 1;
    return ticks >= def.access.captureTicks ? { ...s, owner: team, capture: null } : { ...s, capture: { team, ticks } };
  });
  return { states: next, contested };
}

/** ¿Puede usarla ese equipo, sin mirar si está disputada? */
export const stationAllows = (def: StationDef, state: StationState, team: string): boolean =>
  def.access.kind === "neutral" || state.owner === team;
