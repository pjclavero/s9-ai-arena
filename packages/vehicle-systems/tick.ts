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
import { assertUnits, INSTANCE_ID_PATTERN, UnitError, type InstanceId } from "./units.js";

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
  /** Por debajo de esto no funciona y no recibe nada. Igual a `demandQ` si no admite alimentación parcial. */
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
  /** Energía de una unidad de origen (por ejemplo, de 1 ml de combustible). */
  readonly sourceUnitQ: number;
}

export interface VehicleSystemsParams {
  readonly components: readonly ComponentParams[];
  readonly batteries: readonly BatteryParams[];
  readonly converters: readonly ConverterParams[];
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
  /** `bufferQ`: resto ya extraído de la última unidad de origen. */
  readonly converters: readonly { id: InstanceId; bufferQ: number }[];
  /** Parte de cada equipo (inventario, reparación…). K la guarda y la incluye en el hash sin interpretarla. */
  readonly domains: { readonly [domain: string]: StateValue };
}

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
  // El hash redondea a 1e-5 y JSON pierde NaN y -0: sólo enteros.
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) fail(`${path} debe ser un entero`);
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
  }
  return { components, batteries, converters };
}

/** Estado inicial: baterías llenas y todo frío. `undefined` si el vehículo no lleva nada nuevo. */
export function createSystems(
  params: VehicleSystemsParams,
  domains: VehicleSystemsState["domains"] = {},
): VehicleSystemsState | undefined {
  const p = normalizeParams(params);
  if (!p.components.length && !p.batteries.length && !p.converters.length && !Object.keys(domains).length) {
    return undefined;
  }
  return normalizeSystems({
    schema: SYSTEMS_STATE_SCHEMA,
    components: p.components.map((c) => ({ id: c.id, priority: c.priority, heatMilli: 0, overheated: false })),
    batteries: p.batteries.map((b) => ({ id: b.id, storedQ: b.capacityQ })),
    converters: p.converters.map((c) => ({ id: c.id, bufferQ: 0 })),
    domains,
  });
}

/** Valida y ordena un estado. Lo que no encaja se rechaza: nunca se corrige en silencio. */
export function normalizeSystems(s: VehicleSystemsState): VehicleSystemsState {
  onlyKeys(s, ["schema", "components", "batteries", "converters", "domains"], "estado");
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
  if (s.domains === null || typeof s.domains !== "object" || Array.isArray(s.domains)) {
    fail("domains debe ser un objeto");
  }
  checkStateValue(s.domains, "domains");
  return { schema: SYSTEMS_STATE_SCHEMA, components, batteries, converters, domains: structuredClone(s.domains) };
}

/** Texto único para cada estado: mismo estado, mismos bytes. */
export const serializeSystems = (s: VehicleSystemsState): string => canonicalHashInput(normalizeSystems(s));
export const restoreSystems = (text: string): VehicleSystemsState => normalizeSystems(JSON.parse(text));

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

/** Calor de una actividad puntual (un disparo). No desconecta: eso se decide una vez por tick, en `stepHeat`. */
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
  /** Cambios de prioridad del bot. Si repite componente, vale el último. */
  readonly priorities?: readonly { id: InstanceId; priority: number }[];
  /** Demanda de este tick si difiere de la ficha (un disparo, una torreta quieta). */
  readonly demandQ?: ReadonlyMap<InstanceId, number>;
  /** Apagados por el bot, destruidos o sin servicio por otro motivo. */
  readonly inoperative?: ReadonlySet<InstanceId>;
  /** Pieza que se está reparando: queda fuera de servicio mientras dura, aunque el bot no la apague. */
  readonly underRepair?: InstanceId;
  /** Unidades de origen que cada conversor puede gastar. Las da el inventario; sin entrada, ninguna. */
  readonly sourceUnits?: ReadonlyMap<InstanceId, number>;
}

export interface SystemsTickReport {
  readonly grantedQ: ReadonlyMap<InstanceId, number>;
  /** Unidades que el inventario debe descontar en este mismo tick. */
  readonly sourceUnitsUsed: ReadonlyMap<InstanceId, number>;
  readonly producedQ: number;
  readonly lostQ: number;
  /** Prioridades rechazadas: componente desconocido o valor fuera de rango. */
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
  for (const o of input.priorities ?? []) {
    const ok = priority.has(o.id) && Number.isInteger(o.priority) && o.priority >= 0 && o.priority <= PRIORITY_MAX;
    if (ok) priority.set(o.id, o.priority + 0);
    else rejected.push(o.id);
  }

  // energy
  const hot = new Set(state.components.filter((c) => c.overheated).map((c) => c.id));
  const works = (id: InstanceId): boolean => !hot.has(id) && id !== input.underRepair && !input.inoperative?.has(id);
  const stored = new Map(state.batteries.map((b) => [b.id, b.storedQ]));
  const buffer = new Map(state.converters.map((c) => [c.id, c.bufferQ]));
  const batteries = params.batteries.filter((b) => works(b.id));

  const converters = params.converters
    .filter((c) => works(c.id))
    .map((c) => {
      const units = assertUnits(input.sourceUnits?.get(c.id) ?? 0, `${c.id}: unidades de origen`);
      // Más unidades que éstas no aumentan la salida: acotarlas mantiene exacto el producto siguiente.
      const useful = Math.min(
        units,
        Math.ceil(Math.ceil((c.maxOutputQ * 1000) / c.efficiencyPermille) / c.sourceUnitQ),
      );
      const sourceQ = buffer.get(c.id)! + useful * c.sourceUnitQ;
      return { ...c, canGiveQ: Math.min(c.maxOutputQ, Math.floor((sourceQ * c.efficiencyPermille) / 1000)) };
    });
  const canProduceQ = sum(converters.map((c) => c.canGiveQ));
  const canDischargeQ = sum(batteries.map((b) => Math.min(stored.get(b.id)!, b.maxDischargeQ)));

  const grantedQ = allocatePower(
    canProduceQ + canDischargeQ,
    params.components.map((c) => {
      const wanted = assertUnits(input.demandQ?.get(c.id) ?? c.demandQ, `${c.id}: demanda`);
      const demandQ = works(c.id) ? wanted : 0;
      return { id: c.id, priority: priority.get(c.id)!, demandQ, minQ: Math.min(c.minQ, demandQ) };
    }),
  );
  const usedQ = sum(grantedQ.values());

  // Sólo se produce lo que se consume o cabe en las baterías: lo demás no gasta combustible.
  const roomQ = sum(batteries.map((b) => Math.min(b.maxChargeQ, b.capacityQ - stored.get(b.id)!)));
  const producedQ = Math.min(canProduceQ, usedQ + roomQ);
  const output = new Map<InstanceId, number>();
  const sourceUnitsUsed = new Map<InstanceId, number>();
  let lostQ = 0;
  let toProduce = producedQ;
  for (const c of converters) {
    const out = Math.min(toProduce, c.canGiveQ);
    toProduce -= out;
    const spent = Math.ceil((out * 1000) / c.efficiencyPermille); // el redondeo va siempre contra el vehículo
    const before = buffer.get(c.id)!;
    const units = Math.ceil(Math.max(0, spent - before) / c.sourceUnitQ);
    buffer.set(c.id, before + units * c.sourceUnitQ - spent);
    output.set(c.id, out);
    sourceUnitsUsed.set(c.id, units);
    lostQ += spent - out;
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
      domains: state.domains,
    },
    report: { grantedQ, sourceUnitsUsed, producedQ, lostQ, rejected },
  };
}

// ───────────────────────────────────────────── Consumo de recurso ────────────────────────────────────────────────

/** Partes de una unidad de recurso: 1/30 de segundo por milésima de rendimiento. */
const PARTS_PER_UNIT = TICK_HZ * 1000;

/**
 * Un tick de `ComponentDef.fuelUse`. `creditParts` es el resto pagado de la última unidad y forma parte del estado
 * (lo guarda el dominio que descuenta el recurso). Se paga por adelantado: sin unidades suficientes no funciona.
 */
export function stepFuelUse(
  creditParts: number,
  unitsPerSecond: number,
  loadPermille: number,
  availableUnits: number,
): { runs: boolean; unitsUsed: number; creditParts: number } {
  const credit = int(creditParts, 0, PARTS_PER_UNIT - 1, "resto de combustible");
  const need = int(unitsPerSecond, 0, MAX_Q, "fuelUse.unitsPerSecond") * int(loadPermille, 0, 1000, "rendimiento");
  const unitsUsed = Math.ceil(Math.max(0, need - credit) / PARTS_PER_UNIT);
  if (unitsUsed > assertUnits(availableUnits, "combustible")) return { runs: false, unitsUsed: 0, creditParts: credit };
  return { runs: true, unitsUsed, creditParts: credit + unitsUsed * PARTS_PER_UNIT - need };
}
