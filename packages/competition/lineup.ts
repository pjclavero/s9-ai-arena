/**
 * v1x:D · Plantilla inscrita y alineaciones: reglas PURAS (sin BD, red ni reloj; el instante llega como dato).
 *
 * Qué decide cada pieza:
 *  - `parseRosterPolicy`: si la política que escribe el organizador es coherente;
 *  - `componentOpen` / `changedComponents`: qué parte de un bot cambió y si hoy se puede actualizar;
 *  - `validateLineup`: si la alineación que guarda el capitán vale;
 *  - `resolveLineup`: quién juega de verdad al llegar el plazo, sin esperar a nadie;
 *  - `matchTimes`: cuándo empieza y cuándo se bloquea un enfrentamiento.
 *
 * Guía: docs/technical/lineups.md.
 */
import { ROSTER_POLICIES, type BotVersionRef, type Lineup, type LineupSlot, type RosterPolicy } from "./contracts.js";

/** Partes de un bot que se pueden actualizar por separado. */
export const COMPONENTS = ["code", "chassis", "weapons", "equipment"] as const;
export type Component = (typeof COMPONENTS)[number];

/** Periodo en que se admite actualizar una parte. `null` = sin límite por ese lado. */
export interface UpdateWindow {
  from: string | null;
  until: string | null;
}

/** Qué puede preparar el capitán: sólo la alineación por defecto, la próxima jornada o cualquier enfrentamiento. */
export const LINEUP_SCOPES = ["default_only", "next_round", "any_match"] as const;
export type LineupScope = (typeof LINEUP_SCOPES)[number];

/** `RosterPolicy` del contrato más lo que hace falta para aplicarla sin esperas. */
export interface RosterPolicyConfig extends RosterPolicy {
  scope: LineupScope;
  windows: Partial<Record<Component, UpdateWindow>>;
  /** Primer enfrentamiento previsto; `null` = en cuanto haya calendario. */
  firstMatchAt: string | null;
  /** Minutos entre el inicio previsto de una jornada y el de la siguiente. */
  roundIntervalMinutes: number;
}

export const POLICY_LIMITS = Object.freeze({
  maxReserves: 12,
  lockMinutesBefore: 7 * 24 * 60,
  maxChanges: 16,
  roundIntervalMinutes: 30 * 24 * 60,
});

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const intIn = (v: unknown, min: number, max: number): v is number =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
/** ISO 8601 con zona horaria, en UTC normalizado; `undefined` si no vale. */
function instant(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/.test(v))
    return undefined;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

const SCOPE_OF: Record<Exclude<RosterPolicy["policy"], "custom">, LineupScope> = {
  closed: "default_only",
  evolving: "any_match",
  per_round: "next_round",
  strategic: "any_match",
};

/**
 * Valida y normaliza la política. `starters` lo fijan las reglas del torneo: aquí no se elige. Devuelve TODOS los
 * errores, en frases para quien la escribe.
 */
export function parseRosterPolicy(
  raw: unknown,
  starters: number,
): { policy: RosterPolicyConfig; errors: [] } | { policy: null; errors: string[] } {
  if (!isObject(raw)) return { policy: null, errors: ["La política no tiene la forma esperada"] };
  const errors: string[] = [];
  const kind = raw.policy as RosterPolicy["policy"];
  if (!(ROSTER_POLICIES as readonly unknown[]).includes(kind)) errors.push("Elige un tipo de inscripción de la lista");
  const number = (key: keyof typeof POLICY_LIMITS, label: string) => {
    const v = raw[key] ?? 0;
    if (intIn(v, 0, POLICY_LIMITS[key])) return v;
    errors.push(`${label} debe ser un número entero entre 0 y ${POLICY_LIMITS[key]}`);
    return 0;
  };
  const maxReserves = number("maxReserves", "El máximo de suplentes");
  const lockMinutesBefore = number("lockMinutesBefore", "El plazo de bloqueo en minutos");
  const roundIntervalMinutes = number("roundIntervalMinutes", "Los minutos entre jornadas");
  const maxChanges = raw.maxChanges == null ? null : number("maxChanges", "El máximo de cambios");

  const rawAllow = raw.allow ?? {};
  const allow = { code: false, chassis: false, weapons: false, equipment: false };
  const rawWindows = raw.windows ?? {};
  const windows: RosterPolicyConfig["windows"] = {};
  if (!isObject(rawAllow) || !isObject(rawWindows)) errors.push("Las actualizaciones permitidas no son válidas");
  else
    for (const c of COMPONENTS) {
      if (rawAllow[c] !== undefined && typeof rawAllow[c] !== "boolean") errors.push(`«${LABEL[c]}» debe ser sí o no`);
      allow[c] = rawAllow[c] === true;
      const w = rawWindows[c];
      if (w === undefined || w === null) continue;
      const from = isObject(w) ? instant(w.from) : undefined;
      const until = isObject(w) ? instant(w.until) : undefined;
      if (from === undefined || until === undefined) errors.push(`Las fechas de «${LABEL[c]}» no son válidas`);
      else if (from && until && from >= until) errors.push(`El periodo de «${LABEL[c]}» termina antes de empezar`);
      else if (!allow[c]) errors.push(`«${LABEL[c]}» tiene fechas pero no se permite actualizar`);
      else if (from || until) windows[c] = { from, until };
    }

  const reveal = raw.reveal ?? "at_start";
  if (reveal !== "at_lock" && reveal !== "at_start") errors.push("Elige cuándo se ve la alineación rival");
  const firstMatchAt = instant(raw.firstMatchAt);
  if (firstMatchAt === undefined) errors.push("La fecha del primer enfrentamiento no es válida");

  const scope = kind === "custom" ? (raw.scope as LineupScope) : SCOPE_OF[kind];
  if (kind === "custom" && !LINEUP_SCOPES.includes(scope)) errors.push("Elige qué puede preparar el capitán");
  const anyUpdate = COMPONENTS.some((c) => allow[c]);
  if ((kind === "closed" || kind === "strategic") && anyUpdate)
    errors.push("Con este tipo de inscripción los bots no se actualizan: elige otro o quita las actualizaciones");
  if (kind === "evolving" && !anyUpdate) errors.push("Una inscripción evolutiva permite actualizar al menos una parte");
  // Sin margen antes del primer enfrentamiento ni entre jornadas, el calendario nacería ya bloqueado: el capitán nunca
  // podría elegir. Se dice al configurarlo, no cuando ya no tiene remedio.
  if (scope && scope !== "default_only" && !firstMatchAt && roundIntervalMinutes === 0)
    errors.push(
      "Para elegir alineación en cada enfrentamiento, indica la fecha del primero o los minutos entre jornadas",
    );
  else if (scope === "next_round" && roundIntervalMinutes === 0)
    errors.push("Por jornadas hacen falta minutos entre jornadas: sin ellos se bloquean todas a la vez");

  if (errors.length > 0) return { policy: null, errors };
  return {
    policy: {
      policy: kind,
      starters,
      maxReserves,
      lockMinutesBefore,
      maxChanges,
      allow,
      reveal: reveal as RosterPolicy["reveal"],
      scope,
      windows,
      firstMatchAt: firstMatchAt ?? null,
      roundIntervalMinutes,
    },
    errors: [],
  };
}

const LABEL: Record<Component, string> = {
  code: "código",
  chassis: "chasis",
  weapons: "armas",
  equipment: "equipamiento",
};

/** La alineación por defecto deja de poder cambiarse al cerrar inscripciones: si no, sería un atajo del límite. */
export function defaultFrozenAfterClose(p: Pick<RosterPolicyConfig, "scope" | "maxChanges">): boolean {
  return p.scope === "default_only" || p.maxChanges !== null;
}

// ------------------------------------------------------------------ actualizaciones de un bot

/** Huella de cada parte de una versión. La calcula el servidor; aquí sólo se comparan. */
export type VersionParts = Record<Component, string>;

export function changedComponents(a: VersionParts, b: VersionParts): Component[] {
  return COMPONENTS.filter((c) => a[c] !== b[c]);
}

export function componentOpen(p: Pick<RosterPolicyConfig, "allow" | "windows">, c: Component, now: Date): boolean {
  if (!p.allow[c]) return false;
  const w = p.windows[c];
  if (!w) return true;
  const t = now.getTime();
  return (w.from === null || t >= Date.parse(w.from)) && (w.until === null || t < Date.parse(w.until));
}

/**
 * Partes que impiden añadir `next`. Se compara con cada versión ya admitida y manda la más favorable: un cambio de
 * código admitido en su periodo no impide después un cambio de armas.
 */
export function updateBlockers(p: RosterPolicyConfig, admitted: VersionParts[], next: VersionParts, now: Date) {
  const options = admitted.map((v) => changedComponents(v, next).filter((c) => !componentOpen(p, c, now)));
  return options.sort((a, b) => a.length - b.length)[0] ?? [...COMPONENTS];
}

// ------------------------------------------------------------------------ alineación

export interface LineupChoice {
  starters: LineupSlot[];
  /** En orden de entrada. */
  reserves: BotVersionRef[];
}
export interface RosterBot {
  botId: string;
  /** Versiones con las que puede jugar; la primera es la inscrita. `unavailable` = motivo, o `null` si puede. */
  versions: { version: number; unavailable: string | null }[];
}
export interface LineupIssue {
  code:
    | "slots"
    | "repeated_bot"
    | "not_in_roster"
    | "version_not_admitted"
    | "bot_unavailable"
    | "too_many_reserves"
    | "too_many_changes";
  message: string;
  botId?: string;
  reason?: string;
}

const refKey = (r: BotVersionRef) => `${r.botId}@${r.version}`;

/** Titulares de `next` que no eran titulares, con esa versión, en `base`. Cambiar de puesto no cuenta. */
export function countChanges(base: LineupChoice, next: LineupChoice): number {
  const before = new Set(base.starters.map((s) => refKey(s.bot)));
  return next.starters.filter((s) => !before.has(refKey(s.bot))).length;
}

/** `base`: alineación de referencia para el límite de cambios; sin ella no se cuenta (es la propia referencia). */
export function validateLineup(
  p: Pick<RosterPolicyConfig, "starters" | "maxReserves" | "maxChanges">,
  roster: RosterBot[],
  choice: LineupChoice,
  base?: LineupChoice,
): LineupIssue[] {
  const issues: LineupIssue[] = [];
  const slots = choice.starters.map((s) => s.slot).sort((a, b) => a - b);
  if (slots.length !== p.starters || slots.some((s, i) => s !== i + 1))
    issues.push({ code: "slots", message: `Hacen falta ${p.starters} titulares, uno por puesto` });
  if (choice.reserves.length > p.maxReserves)
    issues.push({ code: "too_many_reserves", message: `Como máximo ${p.maxReserves} suplentes` });
  const byBot = new Map(roster.map((b) => [b.botId, b]));
  const seen = new Set<string>();
  for (const ref of [...choice.starters.map((s) => s.bot), ...choice.reserves]) {
    const { botId } = ref;
    if (seen.has(botId)) {
      issues.push({ code: "repeated_bot", message: "Un bot sólo puede aparecer una vez", botId });
      continue;
    }
    seen.add(botId);
    const bot = byBot.get(botId);
    const version = bot?.versions.find((v) => v.version === ref.version);
    if (!bot) issues.push({ code: "not_in_roster", message: "Ese bot no está en la plantilla inscrita", botId });
    else if (!version)
      issues.push({ code: "version_not_admitted", message: "Esa versión no está admitida en este torneo", botId });
    else if (version.unavailable)
      issues.push({
        code: "bot_unavailable",
        message: "Ese bot no puede jugar ahora con esa versión",
        botId,
        reason: version.unavailable,
      });
  }
  if (base && p.maxChanges !== null) {
    const n = countChanges(base, choice);
    if (n > p.maxChanges)
      issues.push({
        code: "too_many_changes",
        message: `Como máximo ${p.maxChanges} cambios respecto a la alineación por defecto (hay ${n})`,
      });
  }
  return issues;
}

export type LineupSource = NonNullable<Lineup["resolution"]>["source"];
export interface ResolvedLineup extends LineupChoice {
  resolution: NonNullable<Lineup["resolution"]>;
  /** `false` = ni con suplentes ni con las alternativas hay equipo completo: decide la regla de V1. */
  complete: boolean;
  /** Alternativas descartadas antes de llegar a ésta, con el motivo. */
  skipped: { source: LineupSource; reason: string }[];
}

/**
 * Quién juega. Recorre las fuentes en orden (elegida, por defecto, inscripción) y se queda con la primera que dé equipo
 * completo: cada titular que no puede jugar lo sustituye el primer suplente disponible de ESA alineación, por orden.
 * Si ninguna llega, devuelve la que más bots disponibles reúne (a igualdad, la primera) con el titular que falla en su
 * puesto: la descalificación y la incomparecencia son las de V1, aquí no se inventan. Sin azar y sin reloj: las mismas
 * entradas dan el mismo resultado.
 */
export function resolveLineup(
  sources: readonly { source: LineupSource; choice: LineupChoice }[],
  unavailable: (ref: BotVersionRef) => string | null,
): ResolvedLineup {
  if (sources.length === 0) throw new Error("resolveLineup: falta al menos la alineación de la inscripción");
  const skipped: ResolvedLineup["skipped"] = [];
  let best: { lineup: ResolvedLineup; missing: number } | null = null;
  for (const { source, choice } of sources) {
    const bench = [...choice.reserves];
    const substitutions: ResolvedLineup["resolution"]["substitutions"] = [];
    let missing = 0;
    const starters = [...choice.starters]
      .sort((a, b) => a.slot - b.slot)
      .map(({ slot, bot }): LineupSlot => {
        const reason = unavailable(bot);
        if (reason === null) return { slot, bot };
        const i = bench.findIndex((r) => unavailable(r) === null);
        if (i < 0) {
          missing++;
          return { slot, bot };
        }
        const [sub] = bench.splice(i, 1);
        substitutions.push({ out: bot.botId, in: sub.botId, reason });
        return { slot, bot: sub };
      });
    const lineup: ResolvedLineup = {
      starters,
      reserves: bench,
      resolution: { source, substitutions },
      complete: missing === 0,
      skipped: [],
    };
    if (missing === 0) return { ...lineup, skipped };
    skipped.push({ source, reason: "not_enough_available_bots" });
    if (!best || missing < best.missing) best = { lineup, missing };
  }
  return { ...best!.lineup, skipped };
}

// ------------------------------------------------------------------------ plazos

/** Minutos que tiene siempre el capitán entre que se crea el calendario y el primer bloqueo. */
export const PREPARATION_MINUTES = 10;

/**
 * Inicio previsto y bloqueo de un enfrentamiento de la jornada `round` (desde 1). Si la primera fecha ya no da margen
 * (se cerró tarde), se retrasa TODO el calendario y se conserva el intervalo entre jornadas. `previous` es una jornada ya
 * programada de ese torneo: las siguientes cuentan desde ella (en un cuadro se crean cuando acaba la anterior).
 */
export function matchTimes(
  p: Pick<RosterPolicyConfig, "scope" | "firstMatchAt" | "roundIntervalMinutes" | "lockMinutesBefore">,
  round: number,
  now: Date,
  previous?: { round: number; startsAt: Date },
): { startsAt: Date; lockAt: Date } {
  const min = 60_000;
  // Con «sólo la de por defecto» no hay nada que preparar en cada enfrentamiento: no se espera.
  const margin = p.scope === "default_only" ? 0 : PREPARATION_MINUTES;
  const earliest = now.getTime() + (margin + p.lockMinutesBefore) * min;
  const from = previous ?? {
    round: 1,
    startsAt: new Date(Math.max(earliest, p.firstMatchAt ? Date.parse(p.firstMatchAt) : 0)),
  };
  const planned = from.startsAt.getTime() + (round - from.round) * p.roundIntervalMinutes * min;
  const startsAt = Math.max(earliest, planned);
  return { startsAt: new Date(startsAt), lockAt: new Date(startsAt - p.lockMinutesBefore * min) };
}
