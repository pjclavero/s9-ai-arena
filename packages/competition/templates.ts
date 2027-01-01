/**
 * v1x:B · Plantillas de reglamento: las de fábrica, su validación y los límites del administrador. Puro.
 * Guía: docs/technical/competition-scoring.md.
 *
 * Qué regla se usa dónde. En un TORNEO: puntos por enfrentamiento, bonificaciones, penalizaciones, desempate y
 * multiplicador. En un CAMPEONATO: puntos por puesto, mejores N, participación mínima y desempate. Una plantilla que
 * mezcle los dos niveles se rechaza en vez de guardar un valor que nadie leería.
 */
import { TEMPLATE_KINDS, TIEBREAKERS, canonicalHashInput, type RuleTemplate, type ScoringRules } from "./contracts.js";
import { OBJECTIVE_LABELS, PENALTY_LABELS, type CompetitionFormat } from "./scoring.js";

export type TemplateKind = (typeof TEMPLATE_KINDS)[number];
export type OrganizerLimits = RuleTemplate["organizerLimits"];
/** `field` es la ruta del valor (`perMatch.win`), para señalarlo en el formulario. */
export interface RuleProblem {
  field: string;
  message: string;
}

export const MAX_POINTS = 1000;
export const MAX_POSITIONS = 64;
export const MAX_MULTIPLIER = 10;

/** Exactamente lo de V1: 3, 1 y 0; el descanso no suma; directo, diferencia y cabeza de serie. */
export const V1_RULES: ScoringRules = {
  perMatch: { win: 3, draw: 1, loss: 0, bye: 0 },
  byPosition: [],
  multiplier: 1,
  bonuses: [],
  penalties: [],
  bestResults: null,
  minParticipation: 0,
  tiebreakers: ["points", "head_to_head", "score_difference", "seed"],
};

export const KIND_FORMATS: Readonly<Record<TemplateKind, readonly CompetitionFormat[]>> = Object.freeze({
  league: ["league", "round_robin", "swiss"],
  championship: [],
  cup: ["single_elimination", "double_elimination"],
  friendly: ["league", "round_robin", "swiss", "teams", "single_elimination", "double_elimination"],
  training: ["league", "round_robin", "swiss", "teams", "single_elimination", "double_elimination"],
  teams: ["teams"],
});

const TIEBREAK_LIMIT = { allowed: [...TIEBREAKERS] };
const MATCH_LIMITS: OrganizerLimits = {
  "perMatch.win": { min: 1, max: 5 },
  "perMatch.draw": { min: 0, max: 3 },
  "perMatch.loss": { min: 0, max: 1 },
  "perMatch.bye": { min: 0, max: 3 },
  bonuses: { min: 0.5, max: 10, allowed: Object.keys(OBJECTIVE_LABELS) },
  penalties: { min: 0.5, max: 10, allowed: Object.keys(PENALTY_LABELS) },
  tiebreakers: TIEBREAK_LIMIT,
};

export interface FactoryTemplate {
  kind: TemplateKind;
  name: string;
  scoring: ScoringRules;
  organizerLimits: OrganizerLimits;
}

/**
 * Versión 1 de las plantillas de plataforma. La migración 040 la copia en la base: no se edita. Un cambio posterior se
 * hace desde la web, como versión nueva.
 */
export const FACTORY_TEMPLATES: readonly FactoryTemplate[] = Object.freeze([
  {
    kind: "league",
    name: "Liga clásica",
    scoring: V1_RULES,
    organizerLimits: { ...MATCH_LIMITS, multiplier: { min: 0.5, max: 2 } },
  },
  {
    kind: "championship",
    name: "Campeonato por posiciones",
    scoring: {
      ...V1_RULES,
      byPosition: [25, 18, 15, 12, 10, 8, 6, 4, 2, 1],
      bestResults: 6,
      minParticipation: 1,
      tiebreakers: ["points", "best_position", "wins", "head_to_head", "score_difference", "seed"],
    },
    organizerLimits: {
      byPosition: { min: 0, max: 100 },
      bestResults: { min: 1, max: 50 },
      minParticipation: { min: 0, max: 50 },
      tiebreakers: TIEBREAK_LIMIT,
    },
  },
  {
    kind: "cup",
    name: "Copa",
    scoring: V1_RULES,
    organizerLimits: {
      multiplier: { min: 0.5, max: 2 },
      bonuses: MATCH_LIMITS.bonuses!,
      penalties: MATCH_LIMITS.penalties!,
    },
  },
  { kind: "friendly", name: "Amistoso", scoring: V1_RULES, organizerLimits: MATCH_LIMITS },
  { kind: "training", name: "Entrenamiento", scoring: V1_RULES, organizerLimits: MATCH_LIMITS },
  {
    kind: "teams",
    name: "Liga de equipos",
    scoring: V1_RULES,
    organizerLimits: { ...MATCH_LIMITS, multiplier: { min: 0.5, max: 2 } },
  },
]);

// ───────────────────────────────────────── Validación ─────────────────────────────────────────

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
/** Múltiplos exactos en binario: las sumas y los productos no arrastran decimales. */
const isStep = (x: unknown, step: number): x is number =>
  typeof x === "number" && Number.isFinite(x) && Number.isInteger(x / step);
const isPoints = (x: unknown): x is number => isStep(x, 0.5) && x >= 0 && x <= MAX_POINTS;

function onlyKeys(o: Record<string, unknown>, keys: string[], field: string, out: RuleProblem[]): void {
  for (const k of Object.keys(o)) {
    if (!keys.includes(k)) out.push({ field: field ? `${field}.${k}` : k, message: `Campo desconocido: ${k}` });
  }
}

/**
 * Comprueba unas reglas venidas de fuera (formulario o fichero) para un tipo de plantilla. Devuelve una copia limpia o
 * los problemas, nunca las dos cosas.
 */
export function parseScoring(
  kind: TemplateKind,
  input: unknown,
): { scoring: ScoringRules; problems: [] } | { scoring: null; problems: RuleProblem[] } {
  const problems: RuleProblem[] = [];
  const bad = (field: string, message: string) => problems.push({ field, message });
  if (!isObject(input)) return { scoring: null, problems: [{ field: "", message: "Faltan las reglas" }] };
  onlyKeys(input, Object.keys(V1_RULES), "", problems);

  const champ = kind === "championship";
  const pm = isObject(input.perMatch) ? input.perMatch : {};
  onlyKeys(pm, ["win", "draw", "loss", "bye"], "perMatch", problems);
  for (const k of ["win", "draw", "loss", "bye"] as const) {
    if (!isPoints(pm[k])) bad(`perMatch.${k}`, `Entre 0 y ${MAX_POINTS}, de medio en medio punto`);
  }
  const { win, draw, loss, bye } = pm as unknown as ScoringRules["perMatch"];
  if (win <= loss) bad("perMatch.win", "Ganar tiene que valer más que perder");
  else if (win < draw || draw < loss) bad("perMatch.draw", "El empate va entre la derrota y la victoria");
  if (bye > win) bad("perMatch.bye", "Descansar no puede valer más que ganar");

  const byPosition = input.byPosition;
  if (!Array.isArray(byPosition) || byPosition.length > MAX_POSITIONS || !byPosition.every(isPoints)) {
    bad("byPosition", `Hasta ${MAX_POSITIONS} puestos, cada uno entre 0 y ${MAX_POINTS} puntos`);
  } else if (byPosition.some((p, i) => i > 0 && p > (byPosition[i - 1] as number))) {
    bad("byPosition", "Un puesto peor no puede dar más puntos que uno mejor");
  } else if (byPosition.length > 0 && !(byPosition[0] > 0)) {
    bad("byPosition", "El primer puesto tiene que dar puntos");
  }

  if (!isStep(input.multiplier, 0.25) || input.multiplier <= 0 || input.multiplier > MAX_MULTIPLIER) {
    bad("multiplier", `Entre 0,25 y ${MAX_MULTIPLIER}, de cuarto en cuarto`);
  } else if (input.multiplier !== 1 && (champ || kind === "friendly" || kind === "training")) {
    bad(
      "multiplier",
      champ
        ? "El multiplicador se pone en cada torneo del campeonato, no en el campeonato"
        : "Un amistoso o un entrenamiento no aporta puntos a ningún campeonato: no lleva multiplicador",
    );
  }

  const bonuses = parseItems(input.bonuses, "bonuses", "objective", OBJECTIVE_LABELS, problems);
  const penalties = parseItems(input.penalties, "penalties", "reason", PENALTY_LABELS, problems);

  const best = input.bestResults;
  if (best !== null && !(Number.isInteger(best) && (best as number) >= 1 && (best as number) <= 100)) {
    bad("bestResults", "Entre 1 y 100 resultados, o todos");
  }
  const min = input.minParticipation;
  if (!(Number.isInteger(min) && (min as number) >= 0 && (min as number) <= 100)) {
    bad("minParticipation", "Entre 0 y 100 torneos");
  }

  const ties = input.tiebreakers as ScoringRules["tiebreakers"];
  if (!Array.isArray(ties) || !ties.every((t) => TIEBREAKERS.includes(t)) || new Set(ties).size !== ties.length) {
    bad("tiebreakers", "Hay un criterio de desempate desconocido o repetido");
  } else {
    if (ties[0] !== "points") bad("tiebreakers", "El primer criterio son siempre los puntos");
    if (ties.length < 2 || ties[ties.length - 1] !== "seed") {
      bad("tiebreakers", "El último criterio es siempre la cabeza de serie: es el único que nunca empata");
    }
    if (!champ && ties.includes("best_position")) {
      bad("tiebreakers", "«Mejor puesto» compara torneos: sólo sirve en un campeonato");
    }
    if (!champ && ties.includes("fewer_penalties") && penalties.length === 0) {
      bad("tiebreakers", "«Menos penalizaciones» no decide nada si no hay penalizaciones");
    }
  }

  if (champ) {
    if (bonuses.length > 0) bad("bonuses", "Las bonificaciones se ponen en cada torneo del campeonato");
    if (penalties.length > 0) bad("penalties", "Las penalizaciones se ponen en cada torneo del campeonato");
    if ((["win", "draw", "loss", "bye"] as const).some((k) => pm[k] !== V1_RULES.perMatch[k])) {
      bad("perMatch", "Los puntos de cada enfrentamiento los fija cada torneo, no el campeonato");
    }
  } else {
    // En un torneo, descartar derrotas haría que perder no costara nada y dejaría sin sentido los directos.
    if (best !== null) bad("bestResults", "«Mejores resultados» elige entre torneos: sólo sirve en un campeonato");
    if (min !== 0) bad("minParticipation", "La participación mínima cuenta torneos: sólo sirve en un campeonato");
    if (Array.isArray(byPosition) && byPosition.length > 0) {
      bad("byPosition", "Los puntos por puesto los reparte el campeonato, no el torneo");
    }
  }

  if (problems.length > 0) return { scoring: null, problems };
  return {
    problems: [],
    scoring: {
      perMatch: { win, draw, loss, bye },
      byPosition: [...(byPosition as number[])],
      multiplier: input.multiplier as number,
      bonuses: bonuses as ScoringRules["bonuses"],
      penalties: penalties as unknown as ScoringRules["penalties"],
      bestResults: best as number | null,
      minParticipation: min as number,
      tiebreakers: [...ties],
    },
  };
}

function parseItems(
  input: unknown,
  field: "bonuses" | "penalties",
  idKey: "objective" | "reason",
  known: Readonly<Record<string, string>>,
  problems: RuleProblem[],
): Record<string, unknown>[] {
  if (!Array.isArray(input)) {
    problems.push({ field, message: "Falta la lista" });
    return [];
  }
  const seen = new Set<unknown>();
  return input.map((raw, i) => {
    const at = `${field}.${i}`;
    const o = isObject(raw) ? raw : {};
    onlyKeys(o, field === "bonuses" ? [idKey, "points", "max"] : [idKey, "points"], at, problems);
    const id = o[idKey];
    if (typeof id !== "string" || !Object.hasOwn(known, id)) {
      problems.push({
        field: `${at}.${idKey}`,
        message: `El juego no entrega ese dato en los torneos. Disponibles: ${Object.values(known).join(", ")}`,
      });
    } else if (seen.has(id)) problems.push({ field: `${at}.${idKey}`, message: "Está repetido" });
    seen.add(id);
    if (!isPoints(o.points) || o.points === 0) {
      problems.push({ field: `${at}.points`, message: `Más de 0 y hasta ${MAX_POINTS}, de medio en medio punto` });
    }
    if (o.max !== undefined && !(isPoints(o.max) && o.max >= (o.points as number))) {
      problems.push({ field: `${at}.max`, message: "El tope no puede ser menor que lo que vale uno" });
    }
    return { [idKey]: id, points: o.points, ...(o.max === undefined ? {} : { max: o.max }) };
  });
}

/** Campos a los que el administrador puede poner límites. */
export const LIMITABLE_FIELDS = [
  "perMatch.win",
  "perMatch.draw",
  "perMatch.loss",
  "perMatch.bye",
  "byPosition",
  "multiplier",
  "bonuses",
  "penalties",
  "bestResults",
  "minParticipation",
  "tiebreakers",
] as const;
type LimitableField = (typeof LIMITABLE_FIELDS)[number];

export function parseLimits(
  input: unknown,
): { limits: OrganizerLimits; problems: [] } | { limits: null; problems: RuleProblem[] } {
  const problems: RuleProblem[] = [];
  const limits: OrganizerLimits = {};
  if (!isObject(input))
    return { limits: null, problems: [{ field: "organizerLimits", message: "Faltan los límites" }] };
  for (const [field, raw] of Object.entries(input)) {
    const at = `organizerLimits.${field}`;
    if (!(LIMITABLE_FIELDS as readonly string[]).includes(field)) {
      problems.push({ field: at, message: `Campo desconocido: ${field}` });
      continue;
    }
    const o = isObject(raw) ? raw : {};
    if (!isObject(raw)) problems.push({ field: at, message: "Falta el límite" });
    onlyKeys(o, ["min", "max", "allowed"], at, problems);
    for (const k of ["min", "max"] as const) {
      if (o[k] !== undefined && !(isStep(o[k], 0.25) && o[k] >= 0 && o[k] <= MAX_POINTS)) {
        problems.push({ field: `${at}.${k}`, message: `Entre 0 y ${MAX_POINTS}` });
      }
    }
    if (typeof o.min === "number" && typeof o.max === "number" && o.min > o.max) {
      problems.push({ field: at, message: "El mínimo no puede ser mayor que el máximo" });
    }
    const options = ALLOWED_OPTIONS[field as LimitableField];
    if (
      o.allowed !== undefined &&
      !(options && Array.isArray(o.allowed) && o.allowed.every((x) => options.includes(x)))
    ) {
      problems.push({ field: `${at}.allowed`, message: "Hay una opción desconocida" });
    }
    limits[field] = o as OrganizerLimits[string];
  }
  return problems.length ? { limits: null, problems } : { limits: structuredClone(limits), problems: [] };
}
const ALLOWED_OPTIONS: Partial<Record<LimitableField, readonly string[]>> = {
  bonuses: Object.keys(OBJECTIVE_LABELS),
  penalties: Object.keys(PENALTY_LABELS),
  tiebreakers: TIEBREAKERS,
};

/** Números y opciones que hay en un campo, para compararlos con su límite. */
function fieldContent(
  s: ScoringRules,
  field: LimitableField,
): { value: unknown; numbers: number[]; options: string[] } {
  if (field.startsWith("perMatch.")) {
    const value = s.perMatch[field.slice("perMatch.".length) as keyof ScoringRules["perMatch"]];
    return { value, numbers: [value], options: [] };
  }
  switch (field) {
    case "byPosition":
      return { value: s.byPosition, numbers: s.byPosition, options: [] };
    case "bonuses":
      return { value: s.bonuses, numbers: s.bonuses.map((b) => b.points), options: s.bonuses.map((b) => b.objective) };
    case "penalties":
      return {
        value: s.penalties,
        numbers: s.penalties.map((p) => p.points),
        options: s.penalties.map((p) => p.reason),
      };
    case "tiebreakers":
      return { value: s.tiebreakers, numbers: [], options: s.tiebreakers };
    case "bestResults":
      // «Todos» es más que cualquier número: sólo cabe si no hay máximo.
      return { value: s.bestResults, numbers: [s.bestResults ?? Infinity], options: [] };
    default: {
      const value = s[field as "multiplier" | "minParticipation"];
      return { value, numbers: [value], options: [] };
    }
  }
}

/**
 * Lo que un organizador ha cambiado respecto a la plantilla de plataforma de la que parte y no le está permitido. Un
 * campo sin límite declarado queda fijo; dejar el valor de la plantilla siempre vale.
 */
export function limitProblems(scoring: ScoringRules, base: ScoringRules, limits: OrganizerLimits): RuleProblem[] {
  const problems: RuleProblem[] = [];
  const num = (n: number) => String(n).replace(".", ",");
  for (const field of LIMITABLE_FIELDS) {
    const { value, numbers, options } = fieldContent(scoring, field);
    if (canonicalHashInput(value) === canonicalHashInput(fieldContent(base, field).value)) continue;
    const limit = Object.hasOwn(limits, field) ? limits[field] : undefined;
    if (!limit) {
      problems.push({ field, message: "La administración no permite cambiar este valor" });
      continue;
    }
    const { min = -Infinity, max = Infinity, allowed } = limit;
    if (numbers.some((n) => n < min || n > max)) {
      const range = max === Infinity ? `como mínimo ${num(min)}` : `entre ${num(Math.max(min, 0))} y ${num(max)}`;
      problems.push({ field, message: `La administración lo limita: ${range}` });
    }
    if (allowed && options.some((x) => !allowed.includes(x))) {
      problems.push({ field, message: "La administración no permite una de las opciones elegidas" });
    }
  }
  return problems;
}
