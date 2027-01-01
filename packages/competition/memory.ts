/**
 * Memoria persistente de los bots · reglas puras (MB-201): qué datos se admiten, cómo se funden las aportaciones, qué
 * recibe un bot al empezar y el fichero de intercambio. Sin BD, red ni reloj. Guía: docs/technical/bot-memory.md.
 *
 * La memoria son DATOS JSON y nada más: un objeto cuyas claves elige el autor del bot. Nunca se evalúa ni se
 * deserializa código. Un bot no sustituye la memoria entera: aporta cambios (`set`, `add`, `remove`), y por eso dos
 * bots, o dos batallas a la vez, pueden aprender sin pisarse.
 */
import { createHash } from "node:crypto";
import { canonicalHashInput, type BotVersionRef, type MemoryExchange, type MemoryPolicy } from "./contracts.js";

export type MemoryData = Record<string, unknown>;

/** Topes que ninguna política puede superar. */
export const MEMORY_LIMITS = Object.freeze({
  minBytes: 1024,
  maxBytes: 131_072,
  maxDepth: 16,
  maxKeyLength: 128,
  maxKeysPerWrite: 1000,
  maxWritesPerBattle: 10,
  maxSnapshots: 1000,
  maxLogLines: 50,
  maxLogLineLength: 200,
  /** Ramas por cuenta. */
  maxBranches: 50,
  /** Cuota por cuenta. Con más, refundir la historia de un espacio puede agotar la memoria del worker. */
  maxAccountBytes: 33_554_432,
});

/** Lo que el servidor espera a las aportaciones al terminar la batalla, para todos los bots a la vez. */
export const MEMORY_SAVE_WINDOW_MS = 2000;

/** Claves que en JavaScript tocan el prototipo del objeto. Se rechazan a cualquier profundidad. */
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const MEMORY_SCHEMA_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class MemoryError extends Error {
  constructor(
    readonly code: "memory_invalid" | "memory_quota_exceeded" | "memory_incompatible",
    message: string,
  ) {
    super(message);
    this.name = "MemoryError";
  }
}
const invalid = (message: string) => new MemoryError("memory_invalid", message);

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function checkKey(key: string): void {
  if (key.length === 0 || key.length > MEMORY_LIMITS.maxKeyLength) {
    throw invalid(`Cada clave lleva entre 1 y ${MEMORY_LIMITS.maxKeyLength} caracteres`);
  }
  if (DANGEROUS_KEYS.has(key)) throw invalid(`La clave «${key}» no está permitida`);
}

function checkValue(value: unknown, depth: number): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalid("Hay un número que no cabe en JSON");
    return;
  }
  if (depth >= MEMORY_LIMITS.maxDepth) throw invalid(`Hay más de ${MEMORY_LIMITS.maxDepth} niveles anidados`);
  if (Array.isArray(value)) {
    for (const v of value) checkValue(v, depth + 1);
    return;
  }
  if (!isPlainObject(value)) throw invalid("Sólo se admiten datos JSON");
  for (const key of Object.keys(value)) {
    checkKey(key);
    checkValue(value[key], depth + 1);
  }
}

export interface CheckedData {
  data: MemoryData;
  /** JSON canónico: lo que se guarda y de donde sale la huella. */
  json: string;
  bytes: number;
  sha256: string;
}

/** Valida unos datos completos. Lanza `MemoryError`; nunca los recorta. */
export function checkData(value: unknown, maxBytes: number): CheckedData {
  if (!isPlainObject(value)) throw invalid("La memoria tiene que ser un objeto JSON");
  checkValue(value, 0);
  const json = canonicalHashInput(value);
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > maxBytes) {
    throw new MemoryError("memory_quota_exceeded", `La memoria ocupa ${bytes} bytes y el tope es ${maxBytes}`);
  }
  return { data: value, json, bytes, sha256: sha256Hex(json) };
}

// ───────────────────────────────────────── Política ─────────────────────────────────────────

export const MEMORY_OFF: Readonly<MemoryPolicy> = Object.freeze({
  enabled: false,
  start: "previous",
  inherit: true,
  allowImport: true,
  allowExport: true,
  maxBytes: 65_536,
  maxWritesPerBattle: 1,
  keepSnapshots: 100,
});

const POLICY_RANGES = {
  maxBytes: [MEMORY_LIMITS.minBytes, MEMORY_LIMITS.maxBytes],
  maxWritesPerBattle: [1, MEMORY_LIMITS.maxWritesPerBattle],
  keepSnapshots: [1, MEMORY_LIMITS.maxSnapshots],
} as const;

/** Política completa a partir de lo que manda la web. Un campo desconocido o fuera de rango es un error. */
export function parsePolicy(raw: unknown): MemoryPolicy {
  if (!isPlainObject(raw)) throw invalid("Falta la configuración de la memoria");
  const out: Record<string, unknown> = { ...MEMORY_OFF };
  for (const key of Object.keys(raw)) {
    const v = raw[key];
    if (!Object.hasOwn(MEMORY_OFF, key)) throw invalid(`La configuración no admite «${key}»`);
    if (Object.hasOwn(POLICY_RANGES, key)) {
      const [min, max] = POLICY_RANGES[key as keyof typeof POLICY_RANGES];
      if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) {
        throw invalid(`«${key}» tiene que ser un entero entre ${min} y ${max}`);
      }
    } else if (key === "start") {
      if (v !== "empty" && v !== "previous") throw invalid("«start» sólo admite «empty» o «previous»");
    } else if (typeof v !== "boolean") {
      throw invalid(`«${key}» tiene que ser verdadero o falso`);
    }
    out[key] = v;
  }
  return out as unknown as MemoryPolicy;
}

// ────────────────────────────────── Aportaciones y fusión ──────────────────────────────────

/** Cambios sobre una memoria. Se aplican en este orden: `remove`, `set`, `add`. */
export interface MemoryChanges {
  set?: Record<string, unknown>;
  /** Suma a un contador. Si la clave no existe o no es un número, parte de 0. */
  add?: Record<string, number>;
  remove?: string[];
}

/** Un mensaje del bot al acabar: lo suyo, lo del equipo y unas líneas para que las lea una persona. */
export interface MemoryWrite {
  individual: MemoryChanges | null;
  team: MemoryChanges | null;
  log: string[];
}

function onlyKeys(o: Record<string, unknown>, allowed: string[], what: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw invalid(`${what} no admite «${k}»`);
}

function parseChanges(raw: unknown): MemoryChanges | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) throw invalid("Los cambios tienen que ser un objeto");
  onlyKeys(raw, ["set", "add", "remove"], "Un cambio");
  const out: MemoryChanges = {};
  let keys = 0;
  if (raw.set !== undefined) {
    if (!isPlainObject(raw.set)) throw invalid("«set» tiene que ser un objeto");
    checkValue(raw.set, 0);
    keys += Object.keys(raw.set).length;
    out.set = raw.set;
  }
  if (raw.add !== undefined) {
    if (!isPlainObject(raw.add)) throw invalid("«add» tiene que ser un objeto de números");
    for (const k of Object.keys(raw.add)) {
      checkKey(k);
      if (typeof raw.add[k] !== "number" || !Number.isFinite(raw.add[k])) throw invalid("«add» sólo admite números");
    }
    keys += Object.keys(raw.add).length;
    out.add = raw.add as Record<string, number>;
  }
  if (raw.remove !== undefined) {
    if (!Array.isArray(raw.remove) || raw.remove.some((k) => typeof k !== "string")) {
      throw invalid("«remove» tiene que ser una lista de claves");
    }
    for (const k of raw.remove) checkKey(k);
    keys += raw.remove.length;
    out.remove = raw.remove as string[];
  }
  if (keys > MEMORY_LIMITS.maxKeysPerWrite) {
    throw invalid(`Una aportación cambia como mucho ${MEMORY_LIMITS.maxKeysPerWrite} claves`);
  }
  return keys === 0 ? null : out;
}

/** Texto para personas: sin caracteres de control ni marcas que cambian el sentido de la lectura. */
function cleanLine(line: string): string {
  return (
    line
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
      .replace(/[\ud800-\udfff]/gu, "\ufffd") // medio emoji, p. ej. de un texto recortado: PostgreSQL lo rechaza
      .trim()
  );
}

export function parseWrite(raw: unknown): MemoryWrite {
  if (!isPlainObject(raw)) throw invalid("La aportación tiene que ser un objeto");
  onlyKeys(raw, ["individual", "team", "log"], "La aportación");
  const log = raw.log ?? [];
  if (!Array.isArray(log) || log.length > MEMORY_LIMITS.maxLogLines || log.some((l) => typeof l !== "string")) {
    throw invalid(`El registro admite hasta ${MEMORY_LIMITS.maxLogLines} líneas de texto`);
  }
  if ((log as string[]).some((l) => l.length > MEMORY_LIMITS.maxLogLineLength)) {
    throw invalid(`Cada línea del registro admite ${MEMORY_LIMITS.maxLogLineLength} caracteres`);
  }
  return {
    individual: parseChanges(raw.individual),
    team: parseChanges(raw.team),
    log: (log as string[]).map(cleanLine).filter((l) => l.length > 0),
  };
}

/** Lo que pueden aportar entre TODOS los bots de una batalla. */
const MAX_BATTLE_BYTES = 2_097_152;

/** Lo que aporta un bot al acabar. Ver `MemoryCollector`. */
export interface CollectedMemory {
  memorySchema: string;
  /** JSON canónico de cada `MemoryWrite`, ya validado. */
  writes: string[];
  /** Si no es null, no se guarda nada de este bot. */
  problem: "invalid" | "too_big" | null;
}

/**
 * Recoge lo que aporta un bot sin pasarse nunca de su tope: valida y mide cada mensaje al llegar y sólo retiene texto,
 * porque un JSON ya interpretado puede ocupar muchas veces más. Todo lo suyo, sumado, cabe en una memoria.
 */
export class MemoryCollector {
  readonly collected: CollectedMemory;
  /** Más de esto no lo ocupa ningún mensaje legítimo, tampoco con los acentos escapados y el registro lleno. */
  readonly maxMessageBytes: number;
  private received = 0;
  private bytes = 0;
  private lines = 0;
  private readonly maxBytes: number;
  private readonly maxWrites: number;

  constructor(memorySchema: string, offer: Pick<MemoryOffer, "maxBytes" | "maxWrites">, botsInBattle = 1) {
    const valid = MEMORY_SCHEMA_RE.test(memorySchema);
    this.collected = { memorySchema, writes: [], problem: valid ? null : "invalid" };
    this.maxBytes = Math.min(offer.maxBytes, Math.floor(MAX_BATTLE_BYTES / botsInBattle));
    this.maxMessageBytes = this.maxBytes * 4 + 65_536;
    this.maxWrites = offer.maxWrites;
  }

  /** Nada de lo que mande ya cuenta: no hace falta ni leerlo. */
  get closed(): boolean {
    return this.collected.problem !== null || this.received >= this.maxWrites;
  }

  reject(problem: "invalid" | "too_big"): void {
    this.collected.writes = [];
    this.collected.problem ??= problem;
  }

  add(raw: unknown): void {
    if (this.closed) return;
    this.received++;
    try {
      const w = parseWrite(raw);
      this.bytes += Buffer.byteLength(canonicalHashInput([w.individual, w.team]), "utf8");
      if (this.bytes > this.maxBytes) return this.reject("too_big");
      w.log = w.log.slice(0, MEMORY_LIMITS.maxLogLines - this.lines);
      this.lines += w.log.length;
      this.collected.writes.push(canonicalHashInput(w));
    } catch (e) {
      if (!(e instanceof MemoryError)) throw e;
      this.reject("invalid");
    }
  }
}

export interface Contribution {
  /** Posición en el orden de fusión (`contributionOrder`). Nunca depende de quién acabó antes. */
  order: string;
  schema: string;
  changes: MemoryChanges;
}

const pad = (n: number) => String(n).padStart(4, "0");

/**
 * Puesto de una batalla en el orden de fusión: fecha de creación, número de juego e identificador. Los juegos de una
 * serie nacen a la vez: sin el número, el primero podría fundirse encima del segundo.
 */
export const battleOrder = (createdAt: Date | string, battleId: string, game = 1): string =>
  `${new Date(createdAt).toISOString()}#${pad(game)}|${battleId}`;

/** Orden de fusión: la batalla (`battleOrder`), el puesto del bot en ella y su mensaje. */
export const contributionOrder = (battle: string, slot: number, write: number): string =>
  `${battle}|${pad(slot)}|${pad(write)}`;

export type FoldOutcome = "applied" | "incompatible" | "too_big" | "invalid";

function applyChanges(base: MemoryData, c: MemoryChanges): MemoryData {
  const next: MemoryData = { ...base };
  for (const k of c.remove ?? []) delete next[k];
  for (const [k, v] of Object.entries(c.set ?? {})) next[k] = v;
  for (const [k, v] of Object.entries(c.add ?? {})) {
    const prev = Object.hasOwn(next, k) ? next[k] : 0;
    next[k] = (typeof prev === "number" ? prev : 0) + v;
  }
  return next;
}

/**
 * Funde las aportaciones sobre `base`. El resultado es el mismo para el mismo conjunto, lleguen en el orden que
 * lleguen: se ordenan por `order`. Cada una entra entera o no entra. Si dos escriben la misma clave, vale la última
 * del orden. Una aportación con otro `memorySchema` se descarta; sin memoria previa, manda la primera.
 */
export function foldContributions(
  base: { data: MemoryData; schema: string } | null,
  contributions: readonly Contribution[],
  maxBytes: number,
): { data: MemoryData; schema: string | null; outcomes: Map<string, FoldOutcome> } {
  let data: MemoryData = base?.data ?? {};
  let schema = base?.schema ?? null;
  const outcomes = new Map<string, FoldOutcome>();
  const sorted = [...contributions].sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  for (const c of sorted) {
    if (schema !== null && c.schema !== schema) {
      outcomes.set(c.order, "incompatible");
      continue;
    }
    const next = applyChanges(data, c.changes);
    try {
      checkData(next, maxBytes);
    } catch (e) {
      outcomes.set(c.order, e instanceof MemoryError && e.code === "memory_quota_exceeded" ? "too_big" : "invalid");
      continue;
    }
    data = next;
    schema = c.schema;
    outcomes.set(c.order, "applied");
  }
  return { data, schema, outcomes };
}

/** Una instantánea de un espacio, de más antigua a más nueva. `order` = `battleOrder`; null = puesta a mano. */
export interface FoldPoint {
  n: number;
  order: string | null;
}

/**
 * Cuántas instantáneas del principio ya sirven como base para fundir `order`: la última cuyo contenido es anterior,
 * en el orden de fusión, a todo lo que falta. Así el resultado es siempre el de fundirlo todo desde el principio, sin
 * que influya cuándo empezó ni cuándo acabó cada batalla. Una instantánea puesta a mano, o la que sigue a una borrada,
 * no se puede rehacer: es siempre base.
 */
export function foldBase(points: readonly FoldPoint[], order: string): number {
  let floor = 0;
  points.forEach((p, i) => {
    if (p.order === null || (p.n > 1 && points[i - 1]?.n !== p.n - 1)) floor = i + 1;
  });
  // `max[i]`: la aportación más tardía ya contada en la instantánea i, desde la última que no se puede rehacer.
  const max: string[] = [];
  for (let i = floor; i < points.length; i++) {
    const o = points[i].order!;
    max[i] = i > floor && max[i - 1] > o ? max[i - 1] : o;
  }
  let pending = order;
  let base = points.length;
  while (base > floor && max[base - 1] > pending) {
    base--;
    if (points[base].order! < pending) pending = points[base].order!;
  }
  return base;
}

// ───────────────────────────────── Lo que recibe un bot al empezar ─────────────────────────────────

export interface StoredMemory {
  snapshotId: string;
  schema: string;
  /** JSON canónico. Como texto: lo que guardó un bot no multiplica la memoria del proceso mientras dura la batalla. */
  json: string;
}

/** Lo que el servidor tiene preparado para un bot, antes de saber qué esquema declara. */
export interface MemoryOffer {
  maxBytes: number;
  maxWrites: number;
  /** Lo suyo. */
  own: StoredMemory | null;
  /** Versiones anteriores del mismo bot, de la más nueva a la más antigua. Sólo se miran si no hay nada suyo. */
  inherit: StoredMemory[];
  /** Hay memoria de equipo en esta batalla, aunque todavía esté vacía. */
  hasTeam: boolean;
  team: StoredMemory | null;
}

/** La herencia exige el mismo `memorySchema`: dos versiones que no se entienden no comparten nada. */
export function inheritedFor(offer: Pick<MemoryOffer, "own" | "inherit">, schema: string): StoredMemory | null {
  return offer.own ? null : (offer.inherit.find((m) => m.schema === schema) ?? null);
}

/** Campo `memory` del WELCOME. `null` = no hay nada guardado que este bot pueda entender. */
export interface WelcomeMemory {
  memorySchema: string;
  individual: MemoryData | null;
  /** Ausente si en esta batalla no hay memoria de equipo. */
  team?: MemoryData | null;
  maxBytes: number;
  maxWrites: number;
}

export function welcomeMemory(offer: MemoryOffer, schema: string): WelcomeMemory {
  const mine = offer.own ?? inheritedFor(offer, schema);
  const fit = (m: StoredMemory | null) => (m && m.schema === schema ? (JSON.parse(m.json) as MemoryData) : null);
  return {
    memorySchema: schema,
    individual: fit(mine),
    ...(offer.hasTeam ? { team: fit(offer.team) } : {}),
    maxBytes: offer.maxBytes,
    maxWrites: offer.maxWrites,
  };
}

// ─────────────────────────────────── Fichero de intercambio ───────────────────────────────────

type ExchangeBody = Omit<MemoryExchange, "sha256">;
const exchangeHash = (body: ExchangeBody): string => sha256Hex(canonicalHashInput(body));

export function buildExchange(input: Omit<ExchangeBody, "format" | "formatVersion">): MemoryExchange {
  const body: ExchangeBody = { format: "s9-arena-memory", formatVersion: 1, ...input };
  return { ...body, sha256: exchangeHash(body) };
}

const EXCHANGE_KEYS = [
  "format",
  "formatVersion",
  "exportedAt",
  "space",
  "bot",
  "memorySchema",
  "environment",
  "data",
  "sha256",
];
/** Controles y medios pares sustitutos: PostgreSQL no los guarda en `text` ni en `jsonb`. */
const UNSTORABLE_RE = /[\u0000-\u001f\ud800-\udfff]/u;
export const isPlainText = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && !UNSTORABLE_RE.test(v);
const shortText = (v: unknown, max = 200): v is string => isPlainText(v, max);

/** Lee un fichero de intercambio. La huella cubre TODO el fichero, no sólo los datos. */
export function parseExchange(raw: unknown, maxBytes: number): { exchange: MemoryExchange; checked: CheckedData } {
  if (!isPlainObject(raw)) throw invalid("El fichero no es una memoria exportada");
  if (raw.format !== "s9-arena-memory") throw invalid("El fichero no es una memoria de S9 AI Arena");
  if (raw.formatVersion !== 1) throw invalid("El fichero es de una versión de formato que no se conoce");
  onlyKeys(raw, EXCHANGE_KEYS, "El fichero");
  // Primero la forma de los datos: la huella recorre el fichero entero y no debe hacerlo con cualquier cosa.
  const checked = checkData(raw.data, maxBytes);
  const { space, bot, environment: env } = raw;
  const wellFormed =
    shortText(raw.exportedAt, 40) &&
    !Number.isNaN(Date.parse(raw.exportedAt)) &&
    typeof raw.memorySchema === "string" &&
    MEMORY_SCHEMA_RE.test(raw.memorySchema) &&
    isPlainObject(space) &&
    Object.keys(space).length === 2 &&
    (space.scope === "bot_version" || space.scope === "team") &&
    shortText(space.subjectId) &&
    isExchangeBot(bot) &&
    isPlainObject(env) &&
    Object.keys(env).length === 4 &&
    shortText(env.engineVersion, 64) &&
    [env.rulesHash, env.mapChecksum, env.seed].every((v) => v === null || shortText(v));
  if (!wellFormed) throw invalid("Al fichero le faltan datos o están mal escritos");
  const { sha256, ...body } = raw as unknown as MemoryExchange;
  if (sha256 !== exchangeHash(body)) throw invalid("El fichero está dañado o se ha modificado: la huella no coincide");
  return { exchange: raw as unknown as MemoryExchange, checked };
}

function isExchangeBot(bot: unknown): bot is BotVersionRef | null {
  if (bot === null) return true;
  if (!isPlainObject(bot)) return false;
  const int = (v: unknown) => Number.isInteger(v) && (v as number) >= 1;
  return (
    Object.keys(bot).every((k) => ["botId", "version", "loadoutRevision"].includes(k)) &&
    shortText(bot.botId, 64) &&
    int(bot.version) &&
    (bot.loadoutRevision === undefined || int(bot.loadoutRevision))
  );
}

// ─────────────────────────────────────── Comparación ───────────────────────────────────────

export type MemoryEnvironment = MemoryExchange["environment"];

/** Lo que difiere entre dos pruebas. Vacío = comparables: mismas condiciones, no el mismo resultado garantizado. */
export function environmentDifferences(a: MemoryEnvironment, b: MemoryEnvironment): (keyof MemoryEnvironment)[] {
  return (["engineVersion", "rulesHash", "mapChecksum", "seed"] as const).filter((k) => a[k] !== b[k] || a[k] === null);
}

export interface DataDiff {
  added: string[];
  removed: string[];
  changed: string[];
  same: number;
}
export function diffData(a: MemoryData, b: MemoryData): DataDiff {
  const out: DataDiff = { added: [], removed: [], changed: [], same: 0 };
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    if (!Object.hasOwn(a, k)) out.added.push(k);
    else if (!Object.hasOwn(b, k)) out.removed.push(k);
    else if (canonicalHashInput(a[k]) !== canonicalHashInput(b[k])) out.changed.push(k);
    else out.same++;
  }
  return out;
}
