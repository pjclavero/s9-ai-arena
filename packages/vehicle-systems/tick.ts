/**
 * Bloques 26 y 27 · TICK de los sistemas del vehículo. Dueño: equipo K. Guía: docs/technical/vehicle-systems-tick.md.
 *
 * Sólo tipos, constantes y funciones puras. El motor aún no lo usa. Reglas:
 *  - todo son enteros y ticks: ni segundos, ni reloj de pared, ni sorteos;
 *  - un vehículo sin sistemas nuevos no tiene estado (`undefined`) y no aporta nada al hash;
 *  - el orden en que llegan las listas no decide nada: se ordena por id, por código de carácter.
 */
import { canonicalHashInput } from "../competition/contracts.js";
import { TICK_HZ } from "../game-rules/constants.js";
import { splitVersioned } from "../module-catalog/types.js";
import {
  applyInventoryTick,
  auditInventory,
  auditInventoryShape,
  availableUnits,
  ENGINE_ACTOR,
  type InventoryOp,
  type InventoryRules,
  type InventoryState,
} from "./inventory.js";
import type { VehicleCatalog, VehicleConfig } from "./catalog.js";
import { assertUnits, INSTANCE_ID_PATTERN, UnitError, type InstanceId } from "./units.js";
import { findComponent } from "./validate.js";

/** Sube cuando cambia la forma de `VehicleSystemsState`. Obliga a cambiar también la versión del motor. */
export const SYSTEMS_STATE_SCHEMA = 1;

/** Orden de las fases de un tick. Cada una acaba para todos los vehículos antes de que empiece la siguiente. */
export const TICK_PHASES = [
  "observe",
  "orders",
  "energy",
  "heat",
  "inventory",
  "movement",
  "collisions",
  "damage",
  "rules",
  "record",
] as const;
export type TickPhase = (typeof TICK_PHASES)[number];

/**
 * Cuantos de energía (sufijo `Q`) en 1 EU: milésimas de EU por tick de segundo. Una potencia de 0,001 EU/s es
 * exactamente 1 cuanto por tick, así que pasar de potencia a energía no redondea.
 */
export const QUANTA_PER_EU = 1000 * TICK_HZ;
/** El calor va de 0 a 100; se guarda en milésimas. */
export const HEAT_MAX_MILLI = 100_000;
/** Prioridad de energía: 0 es lo primero que se alimenta. */
export const PRIORITY_MAX = 9;
/** Margen para multiplicar por mil sin perder exactitud. */
const MAX_Q = Math.floor(Number.MAX_SAFE_INTEGER / 1_000_000);

/** Mayor entero que el hash del motor distingue de sus vecinos: redondea con `Math.round(n * 1e5) / 1e5`. */
export const STATE_INT_MAX = Math.floor(Number.MAX_SAFE_INTEGER / 100_000);
/** Cambios de prioridad que se miran por tick. Los demás se rechazan juntos. */
export const MAX_PRIORITY_CHANGES = 64;
/** Lo que aparece en `rejected` cuando lo recibido no trae un id con formato válido. */
export const INVALID_ENTRY = "?";

/** `invalid_state`: mal formado. `state_mismatch`: bien formado, pero no es de esta ficha o supera sus límites. */
export type SystemsStateCode = "invalid_state" | "state_mismatch";
export class SystemsStateError extends Error {
  constructor(
    readonly code: SystemsStateCode,
    message: string,
  ) {
    super(message);
  }
}

function fail(why: string): never {
  throw new UnitError(`vehicle-systems/tick: ${why}`);
}

function int(value: unknown, min: number, max: number, what: string): number {
  const n = assertUnits(value, what);
  if (n < min || n > max) fail(`${what} debe estar entre ${min} y ${max}`);
  return n;
}

function exact(value: number, what: string): number {
  const n = Math.round(value);
  if (Math.abs(n - value) > 1e-6) fail(`${what}: más precisión de la admitida (0,001)`);
  return int(n, 0, MAX_Q, what);
}
/** Energía del catálogo a cuantos. */
export const euToQuanta = (eu: number): number => exact(eu * QUANTA_PER_EU, "energía");
/** Potencia del catálogo a cuantos por tick. */
export const eusToQuantaPerTick = (eus: number): number => exact(eus * 1000, "potencia");

// ───────────────────────────── Ficha: no cambia en la batalla y no entra en el hash ─────────────────────────────

export interface HeatParams {
  /** Calor que genera 1 EU consumido (o producido, en un conversor). */
  readonly milliPerEU: number;
  readonly coolMilliPerTick: number;
  /** Al llegar aquí se desconecta. */
  readonly shutdownMilli: number;
  /** Al bajar hasta aquí vuelve al servicio. Siempre menor que `shutdownMilli`. */
  readonly restartMilli: number;
}

export interface ComponentParams {
  readonly id: InstanceId;
  /** Energía que pide en un tick. */
  readonly demandQ: number;
  /**
   * Por debajo de esto no funciona y no recibe nada. Igual a `demandQ` si no admite alimentación parcial: entonces también
   * sigue a la demanda del tick cuando ésta cambia (`SystemsTickInput.demandQ`).
   */
  readonly minQ: number;
  readonly priority: number;
  readonly heat?: HeatParams;
}

/** Batería. Lo almacenado (`capacityQ`) y lo que puede dar por tick (`maxDischargeQ`) son cosas distintas. */
export interface BatteryParams {
  readonly id: InstanceId;
  readonly capacityQ: number;
  readonly maxChargeQ: number;
  readonly maxDischargeQ: number;
}

/** Generador de combustible o alternador: gasta energía de un origen y entrega, como mucho, la que gasta. */
export interface ConverterParams {
  readonly id: InstanceId;
  readonly maxOutputQ: number;
  /** De 1 a 1000. Más de 1000 sería energía gratuita. */
  readonly efficiencyPermille: number;
  /** De dónde saca la energía: id de recurso sin versión. Dos piezas con el mismo origen comparten las existencias. */
  readonly source: string;
  /** Energía de una unidad de origen (por ejemplo, de 1 ml de combustible). */
  readonly sourceUnitQ: number;
}

/** Pieza con `ComponentDef.fuelUse`: gasta recurso según su rendimiento. */
export interface BurnerParams {
  readonly id: InstanceId;
  readonly source: string;
  readonly unitsPerSecond: number;
}

export interface VehicleSystemsParams {
  readonly burners: readonly BurnerParams[];
  readonly components: readonly ComponentParams[];
  readonly batteries: readonly BatteryParams[];
  readonly converters: readonly ConverterParams[];
}

/**
 * Ficha de energía y combustible de un vehículo. TODO sale de su catálogo `systems`: aquí no se inventa ninguna cifra. Lo que
 * sólo gasta al actuar (un arma sin consumo fijo) también entra, para poder pedir su energía. Falla si un arma admite
 * alimentación parcial: dispararía a medias.
 */
export function systemsParamsOf(config: VehicleConfig, catalog: VehicleCatalog): VehicleSystemsParams {
  const parts = config.modules.map((m) => {
    const def = findComponent(catalog, m.moduleId);
    if (!def) throw new Error(`componente desconocido: ${m.moduleId}`);
    return { id: m.instanceId, def };
  });
  return {
    components: parts
      .filter((p) => p.def.power?.passiveEUs || p.def.power?.perActionEU)
      .map(({ id, def: { category, power, heat } }) => {
        const demandQ = eusToQuantaPerTick(power!.passiveEUs ?? 0);
        const minQ = power!.minEUs === undefined ? demandQ : eusToQuantaPerTick(power!.minEUs);
        if (category === "weapon" && minQ !== demandQ) fail(`${id}: un arma no admite alimentación parcial`);
        return { id, demandQ, minQ, priority: power!.priority ?? 0, ...(heat ? { heat } : {}) };
      }),
    batteries: parts.flatMap(({ id, def: { battery, capacityEU } }) =>
      battery
        ? [
            {
              id,
              capacityQ: euToQuanta(capacityEU!),
              maxChargeQ: eusToQuantaPerTick(battery.maxChargeEUs),
              maxDischargeQ: eusToQuantaPerTick(battery.maxDischargeEUs),
            },
          ]
        : [],
    ),
    converters: parts.flatMap(({ id, def: { converter, generationEUs } }) =>
      converter
        ? [
            {
              id,
              maxOutputQ: eusToQuantaPerTick(generationEUs!),
              efficiencyPermille: converter.efficiencyPermille,
              source: converter.resource,
              sourceUnitQ: euToQuanta(converter.euPerUnit),
            },
          ]
        : [],
    ),
    burners: parts.flatMap(({ id, def: { fuelUse } }) =>
      fuelUse ? [{ id, source: fuelUse.resource, unitsPerSecond: fuelUse.unitsPerSecond }] : [],
    ),
  };
}

// ───────────────────────────── Estado: cambia en la batalla y entra ENTERO en el hash ────────────────────────────

/** Sólo enteros, textos, booleanos, `null`, listas y objetos. */
export type StateValue =
  number | string | boolean | null | readonly StateValue[] | { readonly [key: string]: StateValue };

export interface VehicleSystemsState {
  readonly schema: typeof SYSTEMS_STATE_SCHEMA;
  /** Apagado a voluntad e integridad NO están aquí: ya son `ModuleRuntime.offline` y `hp` en el motor. */
  readonly components: readonly { id: InstanceId; priority: number; heatMilli: number; overheated: boolean }[];
  readonly batteries: readonly { id: InstanceId; storedQ: number }[];
  /** `bufferQ`: energía ya extraída del origen y aún sin usar. */
  readonly converters: readonly { id: InstanceId; bufferQ: number }[];
  /** `creditParts`: resto ya pagado de la última unidad de combustible (ver `stepFuelUse`). */
  readonly burners: readonly { id: InstanceId; creditParts: number }[];
  /** Datos propios del vehículo de otros equipos (reparación…). El inventario es de la batalla: `BattleSystemsState`. K la guarda y la incluye en el hash sin interpretarla. */
  readonly domains: { readonly [domain: string]: StateValue };
}

/** Partes de una unidad de recurso: 1/30 de segundo por milésima de rendimiento. */
const PARTS_PER_UNIT = TICK_HZ * 1000;

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Copia ordenada por id. Falla si un id se repite o no es válido. */
function sortedUnique<T extends { id: string }>(items: readonly T[], what: string): T[] {
  if (!Array.isArray(items)) fail(`${what} debe ser una lista`);
  for (const x of items) {
    if (typeof x?.id !== "string" || !INSTANCE_ID_PATTERN.test(x.id)) fail(`${what}: id no válido`);
  }
  const out = [...items].sort(byId);
  out.forEach((x, i) => {
    if (i > 0 && out[i - 1].id === x.id) fail(`${what}: id repetido ${x.id}`);
  });
  return out;
}

function onlyKeys(value: unknown, keys: readonly string[], what: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${what} debe ser un objeto`);
  const extra = Object.keys(value as object).find((k) => !keys.includes(k));
  if (extra !== undefined) fail(`${what}: clave desconocida ${extra}`);
}

/** Comprueba que un valor sobrevive intacto a serializar y al hash del motor. */
function checkStateValue(value: unknown, path: string): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  // El hash redondea a 1e-5 y JSON pierde NaN y -0: sólo enteros que el hash distinga.
  if (typeof value === "number") {
    if (!Number.isInteger(value) || Math.abs(value) > STATE_INT_MAX || Object.is(value, -0)) {
      fail(`${path} debe ser un entero de hasta ${STATE_INT_MAX}`);
    }
    return;
  }
  if (Array.isArray(value)) return value.forEach((v, i) => checkStateValue(v, `${path}[${i}]`));
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) fail(`${path}: tipo no admitido`);
  for (const [k, v] of Object.entries(value as object)) {
    // El hash del motor omite toda clave `spec` (STATE_HASH_SKIP, battle.ts): sería estado invisible.
    if (k === "spec" || k === "__proto__") fail(`${path}: clave reservada ${k}`);
    checkStateValue(v, `${path}.${k}`);
  }
}

/** Energía de origen que cuesta entregar `outQ`. El redondeo va contra el vehículo. */
const sourceCostQ = (c: ConverterParams, outQ: number): number => Math.ceil((outQ * 1000) / c.efficiencyPermille);
/** Tope de `bufferQ`: menos de una unidad, más lo pagado en un tick cuyos disparos no salieron. */
const maxBufferQ = (c: ConverterParams): number => c.sourceUnitQ - 1 + sourceCostQ(c, c.maxOutputQ);

/** Ficha válida y ordenada. Se llama una vez al crear el vehículo. */
export function normalizeParams(p: VehicleSystemsParams): VehicleSystemsParams {
  const components = sortedUnique(p.components, "componentes");
  for (const c of components) {
    int(c.demandQ, 0, MAX_Q, `${c.id}.demandQ`);
    int(c.minQ, 0, c.demandQ, `${c.id}.minQ`);
    int(c.priority, 0, PRIORITY_MAX, `${c.id}.priority`);
    if (c.heat) {
      int(c.heat.milliPerEU, 0, HEAT_MAX_MILLI, `${c.id}.milliPerEU`);
      int(c.heat.coolMilliPerTick, 1, HEAT_MAX_MILLI, `${c.id}.coolMilliPerTick`);
      int(c.heat.shutdownMilli, 1, HEAT_MAX_MILLI, `${c.id}.shutdownMilli`);
      int(c.heat.restartMilli, 0, c.heat.shutdownMilli - 1, `${c.id}.restartMilli`);
    }
  }
  const batteries = sortedUnique(p.batteries, "baterías");
  for (const b of batteries) {
    int(b.capacityQ, 0, MAX_Q, `${b.id}.capacityQ`);
    int(b.maxChargeQ, 0, MAX_Q, `${b.id}.maxChargeQ`);
    int(b.maxDischargeQ, 0, MAX_Q, `${b.id}.maxDischargeQ`);
  }
  const converters = sortedUnique(p.converters, "conversores");
  for (const c of converters) {
    int(c.maxOutputQ, 0, MAX_Q, `${c.id}.maxOutputQ`);
    int(c.efficiencyPermille, 1, 1000, `${c.id}.efficiencyPermille`);
    int(c.sourceUnitQ, 1, MAX_Q, `${c.id}.sourceUnitQ`);
    int(maxBufferQ(c), 0, MAX_Q, `${c.id}: energía de origen por tick`);
    if (!c.source) fail(`${c.id}: un conversor necesita origen`);
  }
  const burners = sortedUnique(p.burners, "consumidores");
  for (const b of burners) {
    int(b.unitsPerSecond, 0, MAX_Q, `${b.id}.unitsPerSecond`);
    if (!b.source) fail(`${b.id}: un consumidor necesita origen`);
  }
  return { components, batteries, converters, burners };
}

/** Estado inicial: baterías llenas y todo frío. `undefined` si el vehículo no lleva nada nuevo. */
export function createSystems(
  params: VehicleSystemsParams,
  domains: VehicleSystemsState["domains"] = {},
): VehicleSystemsState | undefined {
  const p = normalizeParams(params);
  const parts = p.components.length + p.batteries.length + p.converters.length + p.burners.length;
  if (parts === 0 && Object.keys(domains).length === 0) return undefined;
  return normalizeSystems({
    schema: SYSTEMS_STATE_SCHEMA,
    components: p.components.map((c) => ({ id: c.id, priority: c.priority, heatMilli: 0, overheated: false })),
    batteries: p.batteries.map((b) => ({ id: b.id, storedQ: b.capacityQ })),
    converters: p.converters.map((c) => ({ id: c.id, bufferQ: 0 })),
    burners: p.burners.map((b) => ({ id: b.id, creditParts: 0 })),
    domains,
  });
}

/** Valida y ordena un estado. Lo que no encaja se rechaza: nunca se corrige en silencio. */
export function normalizeSystems(s: VehicleSystemsState): VehicleSystemsState {
  onlyKeys(s, ["schema", "components", "batteries", "converters", "burners", "domains"], "estado");
  if (s.schema !== SYSTEMS_STATE_SCHEMA) fail(`esquema ${JSON.stringify(s.schema)} no admitido`);
  const components = sortedUnique(s.components, "componentes").map((c) => {
    onlyKeys(c, ["id", "priority", "heatMilli", "overheated"], c.id);
    if (typeof c.overheated !== "boolean") fail(`${c.id}.overheated debe ser booleano`);
    return {
      id: c.id,
      priority: int(c.priority, 0, PRIORITY_MAX, `${c.id}.priority`),
      heatMilli: int(c.heatMilli, 0, HEAT_MAX_MILLI, `${c.id}.heatMilli`),
      overheated: c.overheated,
    };
  });
  const batteries = sortedUnique(s.batteries, "baterías").map((b) => {
    onlyKeys(b, ["id", "storedQ"], b.id);
    return { id: b.id, storedQ: int(b.storedQ, 0, MAX_Q, `${b.id}.storedQ`) };
  });
  const converters = sortedUnique(s.converters, "conversores").map((c) => {
    onlyKeys(c, ["id", "bufferQ"], c.id);
    return { id: c.id, bufferQ: int(c.bufferQ, 0, MAX_Q, `${c.id}.bufferQ`) };
  });
  const burners = sortedUnique(s.burners, "consumidores").map((b) => {
    onlyKeys(b, ["id", "creditParts"], b.id);
    return { id: b.id, creditParts: int(b.creditParts, 0, PARTS_PER_UNIT - 1, `${b.id}.creditParts`) };
  });
  if (s.domains === null || typeof s.domains !== "object" || Array.isArray(s.domains)) {
    fail("domains debe ser un objeto");
  }
  checkStateValue(s.domains, "domains");
  const domains = structuredClone(s.domains);
  return { schema: SYSTEMS_STATE_SCHEMA, components, batteries, converters, burners, domains };
}

/** Texto único para cada estado: mismo estado, mismos bytes. */
export const serializeSystems = (s: VehicleSystemsState): string => canonicalHashInput(normalizeSystems(s));

/** Cualquier fallo de formato sale con un código estable. */
function readState<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw new SystemsStateError("invalid_state", (e as Error).message);
  }
}
const mismatch = (why: string): never => {
  throw new SystemsStateError("state_mismatch", `vehicle-systems/tick: ${why}`);
};

/** Comprueba que un estado es de esta ficha: las mismas piezas y nada por encima de lo que admite cada una. */
function checkAgainstParams(s: VehicleSystemsState, p: VehicleSystemsParams): void {
  for (const k of ["components", "batteries", "converters", "burners"] as const) {
    const ids = (xs: readonly { id: string }[]) => xs.map((x) => x.id).join();
    if (ids(s[k]) !== ids(p[k])) mismatch(`${k}: las piezas no son las de la ficha`);
  }
  // Las dos listas están ordenadas por id y son iguales: la posición casa.
  p.components.forEach(({ id, heat }, i) => {
    const c = s.components[i];
    if (!heat && (c.heatMilli > 0 || c.overheated)) mismatch(`${id}: tiene calor y su ficha no lo declara`);
    if (heat && c.overheated && c.heatMilli <= heat.restartMilli) mismatch(`${id}: desconectado y ya frío`);
  });
  p.batteries.forEach((b, i) => {
    if (s.batteries[i].storedQ > b.capacityQ) mismatch(`${b.id}: más energía que capacidad`);
  });
  p.converters.forEach((c, i) => {
    if (s.converters[i].bufferQ > maxBufferQ(c)) mismatch(`${c.id}: más resto del posible`);
  });
}

/** Lee un estado y lo comprueba contra la ficha del vehículo. Falla con `SystemsStateError`; nunca corrige. */
export function restoreSystems(text: string, params: VehicleSystemsParams): VehicleSystemsState {
  const p = normalizeParams(params);
  const s = readState(() => normalizeSystems(JSON.parse(text)));
  checkAgainstParams(s, p);
  return s;
}

// ───────────────────────────────────────────── Reparto de potencia ───────────────────────────────────────────────

export type PowerRequest = Pick<ComponentParams, "id" | "priority" | "demandQ" | "minQ">;

/**
 * Reparte `availableQ` por prioridad (0 primero) y, a igualdad, por id. Quien no llega a su mínimo no recibe nada y lo
 * que sobra pasa al siguiente. Devuelve lo concedido a cada uno, incluido el 0.
 */
export function allocatePower(availableQ: number, requests: readonly PowerRequest[]): Map<InstanceId, number> {
  let left = assertUnits(availableQ, "potencia disponible");
  const granted = new Map<InstanceId, number>();
  // El orden es estable: partiendo de la lista por id, a igual prioridad se conserva el id.
  for (const r of sortedUnique(requests, "peticiones").sort((a, b) => a.priority - b.priority)) {
    const give = left < r.minQ ? 0 : Math.min(left, r.demandQ);
    granted.set(r.id, give);
    left -= give;
  }
  return granted;
}

// ─────────────────────────────────────────────────── Calor ───────────────────────────────────────────────────────

export interface HeatState {
  readonly heatMilli: number;
  readonly overheated: boolean;
}

/**
 * Calor que llega de FUERA, como el daño térmico. El de la propia actividad, disparos incluidos, ya lo cuenta `stepHeat`
 * por la energía concedida: sumarlo aquí lo contaría dos veces. Sólo para piezas con `heat` en su ficha. No desconecta:
 * eso se decide una vez por tick.
 */
export const addHeat = (heatMilli: number, addMilli: number): number =>
  Math.min(HEAT_MAX_MILLI, heatMilli + assertUnits(addMilli, "calor añadido"));

/** Un tick: suma la actividad, enfría y decide si se desconecta o vuelve al servicio. */
export function stepHeat(state: HeatState, heat: HeatParams, activityQ: number): HeatState {
  const gained = Math.floor((activityQ * heat.milliPerEU) / QUANTA_PER_EU);
  const heatMilli = Math.min(HEAT_MAX_MILLI, Math.max(0, state.heatMilli + gained - heat.coolMilliPerTick));
  const overheated = state.overheated ? heatMilli > heat.restartMilli : heatMilli >= heat.shutdownMilli;
  return { heatMilli, overheated };
}

// ──────────────────────────────────────── Un tick: órdenes, energía y calor ──────────────────────────────────────

export interface SystemsTickInput {
  /**
   * Cambios de prioridad tal como los mandó el bot, sin comprobar: lista de `{ id, priority }`. Nada de lo que traiga puede
   * lanzar; lo que no vale acaba en `rejected`. Si repite componente, vale el último. Es el único campo que viene del bot.
   */
  readonly priorities?: unknown;
  /** Demanda total de este tick si difiere de la ficha (con un disparo, o con una torreta quieta). */
  readonly demandQ?: ReadonlyMap<InstanceId, number>;
  /**
   * Energía concedida que al final no se usó, porque el disparo no salió. Se sabe en `damage`: entonces se repite la
   * llamada con el MISMO estado inicial y la misma entrada más este campo, y vale el segundo resultado. Ver la guía.
   */
  readonly unspentQ?: ReadonlyMap<InstanceId, number>;
  /** Apagados por el bot, destruidos o sin servicio por otro motivo. */
  readonly inoperative?: ReadonlySet<InstanceId>;
  /** Pieza que se está reparando: queda fuera de servicio mientras dura, aunque el bot no la apague. */
  readonly underRepair?: InstanceId;
  /** Rendimiento de este tick de cada consumidor: 1000 = el de la ficha; un terreno puede pedir más. Sin entrada, 0. */
  readonly loadPermille?: ReadonlyMap<InstanceId, number>;
  /** Lo que puede entregar cada conversor según su estado, de 0 a 1000. Sin entrada, 1000. */
  readonly outputPermille?: ReadonlyMap<InstanceId, number>;
  /** Unidades disponibles por recurso para TODO el vehículo (`feedsOf`). Sin entrada, ninguna. */
  readonly sourceUnits?: ReadonlyMap<string, number>;
}

export interface SystemsTickReport {
  /** Concedido menos `unspentQ`. */
  readonly grantedQ: ReadonlyMap<InstanceId, number>;
  /** Unidades por recurso que el inventario debe descontar en este mismo tick (`drainFeeds`). No depende de `unspentQ`. */
  readonly sourceUnitsUsed: ReadonlyMap<string, number>;
  /** Consumidores con combustible para este tick. Los demás no funcionan. */
  readonly running: ReadonlySet<InstanceId>;
  /** De las unidades gastadas, las de los consumidores (`fuelUse`). */
  readonly burnedUnits: number;
  readonly producedQ: number;
  readonly lostQ: number;
  /** Prioridades rechazadas: el id recibido, o `INVALID_ENTRY` si no tiene formato de id. */
  readonly rejected: readonly string[];
}

const sum = (xs: Iterable<number>): number => {
  let total = 0;
  for (const x of xs) total += x;
  return total;
};

/**
 * Fases `orders`, `energy` y `heat` de un vehículo. Cuadre exacto:
 * almacenado + restos + unidades gastadas × energía = almacenado' + restos' + concedido + perdido.
 * `params` debe venir de `normalizeParams`. No modifica `state`.
 */
export function stepSystems(
  state: VehicleSystemsState,
  params: VehicleSystemsParams,
  input: SystemsTickInput = {},
): { state: VehicleSystemsState; report: SystemsTickReport } {
  // orders
  const priority = new Map(state.components.map((c) => [c.id, c.priority]));
  const rejected: string[] = [];
  const sent = input.priorities === undefined ? [] : input.priorities;
  const changes: unknown[] = Array.isArray(sent) ? sent.slice(0, MAX_PRIORITY_CHANGES) : [null];
  for (const change of changes) {
    const o = change as { id?: unknown; priority?: unknown } | null | undefined;
    const id = typeof o?.id === "string" && INSTANCE_ID_PATTERN.test(o.id) ? o.id : INVALID_ENTRY;
    const value = o?.priority;
    const ok = typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= PRIORITY_MAX;
    if (ok && priority.has(id)) priority.set(id, value + 0);
    else rejected.push(id);
  }
  if (Array.isArray(sent) && sent.length > MAX_PRIORITY_CHANGES) rejected.push(INVALID_ENTRY);

  // energy
  const hot = new Set(state.components.filter((c) => c.overheated).map((c) => c.id));
  const works = (id: InstanceId): boolean => !hot.has(id) && id !== input.underRepair && !input.inoperative?.has(id);
  const stored = new Map(state.batteries.map((b) => [b.id, b.storedQ]));
  const buffer = new Map(state.converters.map((c) => [c.id, c.bufferQ]));
  const batteries = params.batteries.filter((b) => works(b.id));

  // El combustible se reparte en orden fijo: primero los consumidores y luego los conversores, cada grupo por id.
  const free = new Map(input.sourceUnits ?? []);
  const sourceUnitsUsed = new Map<string, number>();
  const spend = (source: string, units: number): void => {
    if (units > 0) sourceUnitsUsed.set(source, (sourceUnitsUsed.get(source) ?? 0) + units);
  };
  const running = new Set<InstanceId>();
  let burnedUnits = 0;
  const credit = new Map(state.burners.map((b) => [b.id, b.creditParts]));
  for (const b of params.burners.filter((x) => works(x.id))) {
    const have = free.get(b.source) ?? 0;
    const r = stepFuelUse(credit.get(b.id)!, b.unitsPerSecond, input.loadPermille?.get(b.id) ?? 0, have);
    if (r.runs) running.add(b.id);
    credit.set(b.id, r.creditParts);
    free.set(b.source, have - r.unitsUsed);
    spend(b.source, r.unitsUsed);
    burnedUnits += r.unitsUsed;
  }

  /** Unidades de origen que hay que sacar para entregar `outQ`, contando el resto. */
  const unitsFor = (c: ConverterParams, outQ: number): number =>
    Math.ceil(Math.max(0, sourceCostQ(c, outQ) - buffer.get(c.id)!) / c.sourceUnitQ);
  const converters = params.converters
    .filter((c) => works(c.id))
    .map((c) => {
      const permille = int(input.outputPermille?.get(c.id) ?? 1000, 0, 1000, `${c.id}: rendimiento`);
      const maxOutputQ = Math.floor((c.maxOutputQ * permille) / 1000);
      const units = assertUnits(free.get(c.source) ?? 0, `${c.source}: unidades de origen`);
      // Más unidades que éstas no aumentan la salida: acotarlas mantiene exacto el producto siguiente.
      const useful = Math.min(units, unitsFor(c, maxOutputQ));
      const sourceQ = buffer.get(c.id)! + useful * c.sourceUnitQ;
      const canGiveQ = Math.min(maxOutputQ, Math.floor((sourceQ * c.efficiencyPermille) / 1000));
      free.set(c.source, units - unitsFor(c, canGiveQ)); // lo que éste pueda gastar ya no es del siguiente
      return { ...c, canGiveQ };
    });
  const canProduceQ = sum(converters.map((c) => c.canGiveQ));
  const canDischargeQ = sum(batteries.map((b) => Math.min(stored.get(b.id)!, b.maxDischargeQ)));

  const reservedQ = allocatePower(
    canProduceQ + canDischargeQ,
    params.components.map((c) => {
      const wanted = assertUnits(input.demandQ?.get(c.id) ?? c.demandQ, `${c.id}: demanda`);
      const demandQ = works(c.id) ? wanted : 0;
      // Lo que no admite alimentación parcial tampoco la admite cuando pide más que su ficha.
      const minQ = c.minQ === c.demandQ ? demandQ : Math.min(c.minQ, demandQ);
      return { id: c.id, priority: priority.get(c.id)!, demandQ, minQ };
    }),
  );
  const grantedQ = new Map(reservedQ);
  for (const [id, q] of input.unspentQ ?? []) {
    grantedQ.set(id, reservedQ.get(id)! - int(q, 0, reservedQ.get(id) ?? 0, `${id}: energía devuelta`));
  }
  const usedQ = sum(grantedQ.values());

  // Sólo se produce lo que se consume o cabe en las baterías: lo demás no gasta combustible.
  const roomQ = sum(batteries.map((b) => Math.min(b.maxChargeQ, b.capacityQ - stored.get(b.id)!)));
  const producible = (neededQ: number): number => Math.min(canProduceQ, neededQ + roomQ);
  const producedQ = producible(usedQ);
  const output = new Map<InstanceId, number>();
  let lostQ = 0;
  let toProduce = producedQ;
  let toReserve = producible(sum(reservedQ.values()));
  for (const c of converters) {
    const out = Math.min(toProduce, c.canGiveQ);
    toProduce -= out;
    // El combustible se sacó para lo reservado. Si luego se usa menos, la diferencia queda en el resto del conversor.
    const planned = Math.min(toReserve, c.canGiveQ);
    toReserve -= planned;
    const units = unitsFor(c, planned);
    const spentQ = sourceCostQ(c, out);
    buffer.set(c.id, buffer.get(c.id)! + units * c.sourceUnitQ - spentQ);
    output.set(c.id, out);
    spend(c.source, units);
    lostQ += spentQ - out;
  }

  // Lo que falta sale de las baterías y lo que sobra entra en ellas. Nunca las dos cosas en un mismo tick.
  let balance = producedQ - usedQ;
  for (const b of batteries) {
    const has = stored.get(b.id)!;
    const move =
      balance < 0 ? -Math.min(-balance, has, b.maxDischargeQ) : Math.min(balance, b.maxChargeQ, b.capacityQ - has);
    stored.set(b.id, has + move);
    balance -= move;
  }

  // heat: la desconexión cuenta en el reparto del tick siguiente
  const heatOf = new Map(params.components.map((c) => [c.id, c.heat]));
  const components = state.components.map((c) => {
    const heat = heatOf.get(c.id);
    const next = heat ? stepHeat(c, heat, (grantedQ.get(c.id) ?? 0) + (output.get(c.id) ?? 0)) : c;
    return { id: c.id, priority: priority.get(c.id)!, heatMilli: next.heatMilli, overheated: next.overheated };
  });

  return {
    state: {
      schema: SYSTEMS_STATE_SCHEMA,
      components,
      batteries: state.batteries.map((b) => ({ id: b.id, storedQ: stored.get(b.id)! })),
      converters: state.converters.map((c) => ({ id: c.id, bufferQ: buffer.get(c.id)! })),
      burners: state.burners.map((b) => ({ id: b.id, creditParts: credit.get(b.id)! })),
      domains: state.domains,
    },
    report: { grantedQ, sourceUnitsUsed, running, burnedUnits, producedQ, lostQ, rejected },
  };
}

// ───────────────────────────────────────────── Consumo de recurso ────────────────────────────────────────────────

/** Tope técnico del rendimiento con terreno: diez veces el consumo de la ficha. */
export const MAX_LOAD_PERMILLE = 10_000;

/**
 * Un tick de `ComponentDef.fuelUse`. `creditParts` es el resto pagado de la última unidad y vive en el estado del
 * vehículo, no en el inventario. Se paga por adelantado: sin unidades suficientes no funciona.
 */
export function stepFuelUse(
  creditParts: number,
  unitsPerSecond: number,
  loadPermille: number,
  availableUnits: number,
): { runs: boolean; unitsUsed: number; creditParts: number } {
  const credit = int(creditParts, 0, PARTS_PER_UNIT - 1, "resto de combustible");
  const need =
    int(unitsPerSecond, 0, MAX_Q, "fuelUse.unitsPerSecond") * int(loadPermille, 0, MAX_LOAD_PERMILLE, "rendimiento");
  const unitsUsed = Math.ceil(Math.max(0, need - credit) / PARTS_PER_UNIT);
  if (unitsUsed > assertUnits(availableUnits, "combustible")) return { runs: false, unitsUsed: 0, creditParts: credit };
  return { runs: true, unitsUsed, creditParts: credit + unitsUsed * PARTS_PER_UNIT - need };
}

// ───────────────────────────────────────────── Estado de la batalla ──────────────────────────────────────────────

const sortByContent = <T>(ops: readonly T[]): { op: T; text: string }[] =>
  ops
    .map((op) => ({ op, text: canonicalHashInput(op) }))
    .sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));

/** Operación del motor aún sin número: lo pone `numberEngineOps` al aplicarla. */
export type EngineOp = InventoryOp extends infer O ? (O extends InventoryOp ? Omit<O, "id"> : never) : never;

/**
 * Lo que no es de un solo vehículo: el inventario (todos los vehículos, estaciones y restos) y las operaciones que el
 * motor deja para el `inventory` del tick siguiente (munición disparada, pérdidas, destrucciones y reapariciones). Sin inventario, `undefined`.
 */
export interface BattleSystemsState {
  readonly schema: typeof SYSTEMS_STATE_SCHEMA;
  readonly inventory: InventoryState;
  readonly pendingOps: readonly EngineOp[];
}

/** Añade operaciones pendientes y las deja en su único orden: por contenido, no por quién llegó antes. */
export const addPendingOps = (pending: readonly EngineOp[], more: readonly EngineOp[]): EngineOp[] =>
  sortByContent([...pending, ...more]).map(({ op }) => op);

/** Estado de batalla inicial. `undefined` si nadie guarda nada: así el hash de las batallas de hoy no cambia. */
export const createBattleSystems = (inventory?: InventoryState): BattleSystemsState | undefined =>
  inventory && inventory.holders.length > 0
    ? normalizeBattleSystems({ schema: SYSTEMS_STATE_SCHEMA, inventory, pendingOps: [] })
    : undefined;

export function normalizeBattleSystems(s: BattleSystemsState): BattleSystemsState {
  onlyKeys(s, ["schema", "inventory", "pendingOps"], "estado de batalla");
  if (s.schema !== SYSTEMS_STATE_SCHEMA) fail(`esquema ${JSON.stringify(s.schema)} no admitido`);
  onlyKeys(s.inventory, ["tick", "holders", "reservations", "ledger", "applied"], "inventory");
  if (!Array.isArray(s.pendingOps)) fail("pendingOps debe ser una lista");
  checkStateValue(s.inventory, "inventory");
  checkStateValue(s.pendingOps, "pendingOps");
  const order = s.pendingOps.map((op) => canonicalHashInput(op));
  if (order.some((text, i) => i > 0 && order[i - 1] > text)) fail("pendingOps no está en orden");
  return structuredClone(s);
}
export const serializeBattleSystems = (s: BattleSystemsState): string => canonicalHashInput(normalizeBattleSystems(s));

/**
 * Lee el estado de la batalla y comprueba existencias, límites, contabilidad y operaciones pendientes. Con `initial` (el
 * inventario de salida, rehecho desde la versión congelada) comprueba además que es el de ESTA batalla. Falla con
 * `SystemsStateError`: `invalid_state` si no tiene forma de estado y `state_mismatch` si no cuadra.
 */
export function restoreBattleSystems(
  text: string,
  rules: InventoryRules,
  initial?: InventoryState,
): BattleSystemsState {
  const { s, problems } = readState(() => {
    const s = normalizeBattleSystems(JSON.parse(text));
    const [shape] = auditInventoryShape(rules, s.inventory);
    if (shape) fail(shape);
    return { s, problems: auditInventory(rules, s.inventory, { initial, pendingOps: s.pendingOps }) };
  });
  if (problems.length > 0) mismatch(problems[0]);
  return s;
}

/**
 * Numera las operaciones del motor de un tick. El inventario rechaza un número menor que otro ya usado, así que se sigue
 * desde el último, que forma parte de su estado. El orden en que se reúnen no decide el número: se ordenan por contenido.
 */
export function numberEngineOps(state: InventoryState, ops: readonly EngineOp[]): InventoryOp[] {
  const log = state.applied.find((a) => a.actor === ENGINE_ACTOR);
  const last = log ? Math.max(log.closedSeq, ...log.recent.map((r) => r.seq)) : 0;
  return sortByContent(ops).map(
    ({ op }, i) => ({ ...op, id: { actor: ENGINE_ACTOR, seq: last + 1 + i } }) as InventoryOp,
  );
}

/** Lo que decide cuánto combustible queda. `consume` son los gastos ya pendientes; los de este tick aún no existen. */
const BEFORE_SPENDING: ReadonlySet<InventoryOp["op"]> = new Set(["destroy", "lose", "cancel", "consume"]);

/**
 * Inventario tal como lo encontrarán los gastos de este tick. La fase `energy` lo usa para saber cuánto hay y lo descarta;
 * la fase `inventory` hace después la ÚNICA aplicación real, con todas las operaciones del tick.
 */
export const previewInventory = (
  rules: InventoryRules,
  state: InventoryState,
  tick: number,
  ops: readonly InventoryOp[],
): InventoryState =>
  applyInventoryTick(
    rules,
    state,
    tick,
    ops.filter((o) => BEFORE_SPENDING.has(o.op)),
  ).state;

export interface Feed {
  readonly container: InstanceId;
  /** Recurso sin versión. */
  readonly source: string;
  readonly units: number;
}

/** Recipientes que alimentan a un vehículo, por id, con lo que no está reservado. Destruido o desconocido: ninguno. */
export function feedsOf(state: InventoryState, holder: string): Feed[] {
  const h = state.holders.find((x) => x.id === holder);
  if (!h || h.destroyed) return [];
  return h.containers
    .filter((c) => c.feeds && c.resource !== null)
    .map((c) => ({
      container: c.id,
      source: splitVersioned(c.resource!).base,
      units: availableUnits(state, { holder, container: c.id }),
    }))
    .sort((a, b) => (a.container < b.container ? -1 : 1));
}

/** Total por recurso: la entrada `sourceUnits` de `stepSystems`. */
export function unitsBySource(feeds: readonly Feed[]): Map<string, number> {
  const total = new Map<string, number>();
  for (const f of feeds) total.set(f.source, (total.get(f.source) ?? 0) + f.units);
  return total;
}

/** De qué recipientes salen las unidades gastadas, vaciándolos por id. Falla si no hay bastantes. */
export function drainFeeds(feeds: readonly Feed[], used: ReadonlyMap<string, number>): Omit<Feed, "source">[] {
  const left = new Map(used);
  const out: Omit<Feed, "source">[] = [];
  for (const f of feeds) {
    const units = Math.min(f.units, left.get(f.source) ?? 0);
    if (units === 0) continue;
    left.set(f.source, left.get(f.source)! - units);
    out.push({ container: f.container, units });
  }
  if ([...left.values()].some((n) => n > 0)) fail("se ha gastado más combustible del que hay");
  return out;
}
