/**
 * v1x:B · Puntos deportivos: cálculo PURO (sin BD, red ni reloj) de la tabla de un torneo y de un campeonato.
 * Guía y decisiones: docs/technical/competition-scoring.md.
 *
 * Dos niveles que nunca se suman entre sí:
 *  1. `scoreTournament`: puntos por enfrentamiento, bonificaciones y penalizaciones de UN torneo.
 *  2. `scoreChampionship`: cada torneo terminado aporta UN resultado por participante. Con `byPosition`, los puntos de su
 *     puesto (más bonificaciones, menos penalizaciones); sin él, su total. Nunca las dos cosas: un enfrentamiento no
 *     puede contar dos veces.
 *
 * Orden fijo del campeonato: resultado del torneo → multiplicador → mejores N → suma → desempate. El multiplicador va
 * ANTES de elegir: una final doble vale lo que vale de verdad al decidir qué se descarta.
 */
import {
  canonicalHashInput,
  countsForOfficial,
  type MatchOutcome,
  type ParticipantRef,
  type PointsRow,
  type ScoringRules,
  type TIEBREAKERS,
  type TournamentPurpose,
} from "./contracts.js";

type Rule = (typeof TIEBREAKERS)[number];
type Side = "home" | "away";

export interface Competitor {
  ref: ParticipantRef;
  /** 1 = mejor cabeza de serie (orden de inscripción). Único dentro de una competición. */
  seed: number;
}

/** Un enfrentamiento cerrado, con lo que hace falta del cuadro para saber hasta dónde llegó cada uno. */
export interface TournamentMatch {
  outcome: MatchOutcome;
  round: number;
  bracket: "main" | "winners" | "losers" | "grand_final";
  final: boolean;
  /** Se cerró sin jugarse (segunda gran final innecesaria): dice quién es campeón, pero no es una victoria. */
  formality?: boolean;
  /** Eliminatoria sin resultado, o con partidas anuladas después: quién siguió adelante de verdad. */
  advances?: Side | null;
  /** Descalificaciones de cada lado, sumadas las partidas de la serie. */
  disqualified?: { home: number; away: number };
}

export const TOURNAMENT_FORMATS = [
  "league",
  "round_robin",
  "swiss",
  "teams",
  "single_elimination",
  "double_elimination",
] as const;
export type CompetitionFormat = (typeof TOURNAMENT_FORMATS)[number];

interface Stats {
  wins: number;
  draws: number;
  losses: number;
  scoreDiff: number;
  scoreFor: number;
  penaltyPoints: number;
}

export interface TournamentRow extends PointsRow, Stats {
  seed: number;
  byes: number;
  /** Enfrentamientos sin resultado deportivo. */
  technical: number;
  bonusPoints: number;
}

/** `a|b` → victorias de a sobre b. */
export type HeadToHead = Map<string, number>;

export interface TournamentTable {
  /** En orden. En una eliminatoria, quienes cayeron en la misma ronda comparten puesto. */
  rows: TournamentRow[];
  champion: ParticipantRef | null;
  headToHead: HeadToHead;
}

export function participantKey(p: ParticipantRef): string {
  return p.kind === "team" ? `team:${p.teamId}` : `bot:${p.botId}`;
}

/** Un trabajo repetido puede traer el mismo elemento dos veces: cuenta una. Si no coinciden, no se adivina cuál vale. */
function uniqueBy<T>(items: readonly T[], id: (x: T) => string, what: string): T[] {
  const seen = new Map<string, T>();
  for (const x of items) {
    const prev = seen.get(id(x));
    if (prev && canonicalHashInput(prev) !== canonicalHashInput(x)) {
      throw new Error(`${what} ${id(x)} llega dos veces con datos distintos`);
    }
    if (!prev) seen.set(id(x), x);
  }
  return [...seen.values()];
}

// ───────────────────────────────────────── Orden y desempate ─────────────────────────────────────────

interface Ranked {
  key: string;
  /** Valor de cada criterio, mayor = mejor. `head_to_head` no está: depende de contra quién se compare. */
  values: Record<Exclude<Rule, "head_to_head">, number>;
}

/**
 * Ordena con los criterios dados y dice cuál separó a cada fila empatada a puntos.
 *
 * Es `sortTable` de V1 (apps/tournament-worker/src/results.ts) con el orden configurable. Los directos se miran por
 * parejas; si forman un círculo (a gana a b, b a c y c a a), sólo los del círculo se ordenan por su balance dentro de
 * él. Lo que siga igualado pasa a los criterios siguientes. No depende del orden de entrada.
 */
export function rankRows<T extends Ranked>(
  rows: readonly T[],
  tiebreakers: readonly Rule[],
  headToHead: HeadToHead,
): { row: T; tiebreak: PointsRow["tiebreak"] }[] {
  const at = tiebreakers.indexOf("head_to_head");
  const scalar = (rules: readonly Rule[]) => rules as Exclude<Rule, "head_to_head">[];
  const before = scalar(at < 0 ? tiebreakers : tiebreakers.slice(0, at));
  const after = scalar(at < 0 ? [] : tiebreakers.slice(at + 1));
  const by = (rules: Exclude<Rule, "head_to_head">[], a: T, b: T) => {
    for (const r of rules) if (a.values[r] !== b.values[r]) return b.values[r] - a.values[r];
    return 0;
  };
  const byKey = (a: T, b: T) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const balance = (a: T, b: T) =>
    (headToHead.get(`${a.key}|${b.key}`) ?? 0) - (headToHead.get(`${b.key}|${a.key}`) ?? 0);
  const afterDirect = (a: T, b: T) => by(after, a, b) || byKey(a, b);

  const out: T[] = [];
  /** Círculo de directos al que pertenece cada fila y su balance dentro de él. */
  const circleOf = new Map<T, { id: number; balance: number }>();
  const sorted = [...rows].sort((a, b) => by(before, a, b) || byKey(a, b));
  for (let i = 0; i < sorted.length;) {
    let j = i + 1;
    while (j < sorted.length && by(before, sorted[i]!, sorted[j]!) === 0) j++;
    const group = sorted.slice(i, j);
    const beats = (a: T, b: T) => (at < 0 ? 0 : balance(b, a)) || afterDirect(a, b);
    const beaten = new Map(group.map((r) => [r, group.filter((o) => beats(r, o) < 0).length]));
    group.sort((a, b) => beaten.get(b)! - beaten.get(a)!);
    let sum = 0;
    let done = 0;
    for (let k = 1; k <= group.length; k++) {
      sum += beaten.get(group[k - 1]!)!;
      // Las k primeras superan a TODAS las demás: ahí termina un grupo (una fila o un círculo).
      if (sum !== (k * (k - 1)) / 2 + k * (group.length - k)) continue;
      const circle = group.slice(done, k);
      const inside = new Map(circle.map((r) => [r, circle.reduce((n, o) => n + balance(r, o), 0)]));
      circle.sort((a, b) => inside.get(b)! - inside.get(a)! || afterDirect(a, b));
      for (const r of circle) circleOf.set(r, { id: i + done, balance: inside.get(r)! });
      out.push(...circle);
      done = k;
    }
    i = j;
  }

  /** Qué criterio puso a una fila por delante de la otra (vecinas en la tabla), con el valor de `self`. */
  const decided = (self: T, other: T): PointsRow["tiebreak"] => {
    const value = (r: Exclude<Rule, "head_to_head">) => shownValue(r, self.values[r]);
    for (const r of before) if (self.values[r] !== other.values[r]) return { rule: r, value: value(r) };
    if (at >= 0) {
      const mine = circleOf.get(self)!;
      const theirs = circleOf.get(other)!;
      const sameCircle = mine.id === theirs.id;
      if (sameCircle ? mine.balance !== theirs.balance : balance(self, other) !== 0) {
        return { rule: "head_to_head", value: sameCircle ? mine.balance : balance(self, other) };
      }
    }
    for (const r of after) if (self.values[r] !== other.values[r]) return { rule: r, value: value(r) };
    return null;
  };
  return out.map((row, i) => {
    const tied = (o: T | undefined) => o !== undefined && o.values.points === row.values.points;
    const rival = tied(out[i - 1]) ? out[i - 1] : tied(out[i + 1]) ? out[i + 1] : undefined;
    return { row, tiebreak: rival ? decided(row, rival) : null };
  });
}

/** Los criterios en los que gana el menor se comparan en negativo; se enseñan como son. */
function shownValue(rule: Rule, value: number): number {
  return rule === "seed" || rule === "best_position" || rule === "fewer_penalties" ? -value || 0 : value;
}

// ───────────────────────────────────────────── Torneo ─────────────────────────────────────────────

const RESULT_LABEL = { win: "victoria", draw: "empate", loss: "derrota" } as const;

function emptyRow(c: Competitor): TournamentRow {
  return {
    participant: c.ref,
    rank: 0,
    total: 0,
    contributions: [],
    tiebreak: null,
    seed: c.seed,
    wins: 0,
    draws: 0,
    losses: 0,
    byes: 0,
    technical: 0,
    scoreDiff: 0,
    scoreFor: 0,
    bonusPoints: 0,
    penaltyPoints: 0,
  };
}

/**
 * Tabla de un torneo, terminado o en juego. El multiplicador NO se aplica aquí: es el peso del torneo dentro de su
 * campeonato. Con las reglas de V1 da la misma tabla que `leagueTable`.
 */
export function scoreTournament(input: {
  format: CompetitionFormat;
  competitors: readonly Competitor[];
  matches: readonly TournamentMatch[];
  rules: ScoringRules;
  /** Sólo un torneo terminado tiene campeón. */
  finished: boolean;
}): TournamentTable {
  const { rules } = input;
  const rows = new Map(input.competitors.map((c) => [participantKey(c.ref), emptyRow(c)]));
  const headToHead: HeadToHead = new Map();
  const counts = new Map<string, { objectives: Map<string, number>; disqualified: number }>();
  for (const key of rows.keys()) counts.set(key, { objectives: new Map(), disqualified: 0 });
  const matches = uniqueBy(input.matches, (m) => m.outcome.matchId, "el enfrentamiento").sort(
    (a, b) => a.round - b.round || (a.outcome.matchId < b.outcome.matchId ? -1 : 1),
  );

  for (const m of matches) {
    const o = m.outcome;
    const home = rows.get(participantKey(o.home));
    if (!home) continue;
    const add = (row: TournamentRow, points: number, what: string) => {
      row.total += points;
      row.contributions.push({
        ref: o.matchId,
        label: `Ronda ${m.round}: ${what}`,
        raw: points,
        multiplied: points,
        counted: true,
      });
    };
    if (o.kind === "bye") {
      home.byes++;
      add(home, rules.perMatch.bye, "descanso");
      continue;
    }
    const away = o.away && rows.get(participantKey(o.away));
    if (!away || m.formality) continue;
    if (o.kind === "no_result") {
      for (const row of [home, away]) {
        row.technical++;
        add(row, 0, "sin resultado");
      }
      continue;
    }
    const keys = { home: participantKey(o.home), away: participantKey(o.away!) };
    for (const side of ["home", "away"] as const) {
      const row = side === "home" ? home : away;
      const rival = side === "home" ? keys.away : keys.home;
      const result = o.kind === "draw" ? "draw" : o.winner === side ? "win" : "loss";
      row[result === "win" ? "wins" : result === "draw" ? "draws" : "losses"]++;
      add(row, rules.perMatch[result], RESULT_LABEL[result]);
      const [mine, theirs] = side === "home" ? [o.scoreHome, o.scoreAway] : [o.scoreAway, o.scoreHome];
      row.scoreFor += mine;
      row.scoreDiff += mine - theirs;
      if (result === "win") {
        const pair = `${keys[side]}|${rival}`;
        headToHead.set(pair, (headToHead.get(pair) ?? 0) + 1);
      }
      const c = counts.get(keys[side])!;
      for (const x of o.objectives ?? []) {
        if (x.side === side) c.objectives.set(x.objective, (c.objectives.get(x.objective) ?? 0) + x.count);
      }
      c.disqualified += m.disqualified?.[side] ?? 0;
    }
  }

  for (const [key, row] of rows) {
    const c = counts.get(key)!;
    for (const b of rules.bonuses) {
      const n = c.objectives.get(b.objective) ?? 0;
      if (n === 0) continue;
      const points = Math.min(n * b.points, b.max ?? Infinity);
      row.bonusPoints += points;
      row.total += points;
      const label = `Bonificación · ${OBJECTIVE_LABELS[b.objective] ?? b.objective}: ${n}`;
      row.contributions.push({ ref: `bonus:${b.objective}`, label, raw: points, multiplied: points, counted: true });
    }
    for (const p of rules.penalties) {
      const n = p.reason === "disqualification" ? c.disqualified : 0;
      if (n === 0) continue;
      const points = n * p.points;
      row.penaltyPoints += points;
      row.total -= points;
      const label = `Penalización · ${PENALTY_LABELS[p.reason] ?? p.reason}: ${n}`;
      row.contributions.push({ ref: `penalty:${p.reason}`, label, raw: -points, multiplied: -points, counted: true });
    }
  }

  const ranked = rankRows(
    [...rows].map(([key, row]) => ({ key, row, values: rankValues(row.total, row, row.seed) })),
    rules.tiebreakers,
    headToHead,
  );
  if (input.format === "single_elimination" || input.format === "double_elimination") {
    return { ...bracketTable(ranked, matches, input.format === "double_elimination", input.finished), headToHead };
  }
  const table = ranked.map(({ row, tiebreak }, i) => ({ ...row.row, rank: i + 1, tiebreak }));
  const leader = table[0];
  const played = leader !== undefined && leader.wins + leader.draws + leader.losses > 0;
  return { rows: table, champion: input.finished && played ? leader.participant : null, headToHead };
}

function rankValues(points: number, s: Stats, seed: number, bestPosition = 0): Ranked["values"] {
  return {
    points,
    wins: s.wins,
    score_difference: s.scoreDiff,
    score_for: s.scoreFor,
    fewer_penalties: -s.penaltyPoints,
    best_position: -bestPosition,
    seed: -seed,
  };
}

/**
 * Puestos de una eliminatoria: manda la ronda en la que cayó cada uno, no los puntos. Quienes caen en la misma ronda
 * comparten puesto (dos semifinalistas son terceros los dos). Con la final sin resultado no hay campeón y los dos
 * finalistas son segundos.
 */
function bracketTable(
  ranked: { row: { key: string; row: TournamentRow } }[],
  matches: TournamentMatch[],
  double: boolean,
  finished: boolean,
): Pick<TournamentTable, "rows" | "champion"> {
  const ALIVE = Infinity;
  const reached = new Map<string, number>();
  let champion: string | null = null;
  let finalists: string[] = [];
  for (const m of matches) {
    const o = m.outcome;
    const home = participantKey(o.home);
    const away = o.away && participantKey(o.away);
    const winner = o.kind === "bye" ? "home" : o.winner;
    if (m.final) {
      if (winner) champion = winner === "home" ? home : away;
      if (away) finalists = [home, away];
      continue;
    }
    // En la doble eliminación, caer del cuadro de ganadores no elimina; y la gran final la cierra la segunda.
    if (!away || m.bracket === "grand_final" || (double && m.bracket === "winners")) continue;
    const goesOn = m.advances ?? winner;
    if (goesOn) reached.set(goesOn === "home" ? away : home, m.round);
  }
  const stage = (key: string) => (key === champion ? ALIVE : (reached.get(key) ?? (champion ? 1e9 : ALIVE)));
  const noChampion = finished && champion === null;
  const rows = ranked
    .map(({ row }) => ({ ...row, stage: stage(row.key) }))
    .sort((a, b) => (a.stage === b.stage ? 0 : b.stage - a.stage));
  return {
    champion: finished && champion !== null ? (rows.find((r) => r.key === champion)?.row.participant ?? null) : null,
    rows: rows.map((r) => {
      const better = rows.filter((o) => o.stage > r.stage).length;
      return { ...r.row, rank: noChampion && finalists.includes(r.key) ? 2 : better + 1, tiebreak: null };
    }),
  };
}

// ─────────────────────────────────────────── Campeonato ───────────────────────────────────────────

export interface ChampionshipStage {
  tournamentId: string;
  label: string;
  /** Orden dentro del campeonato. */
  stage: number;
  purpose: TournamentPurpose;
  state: string;
  /** El de las reglas congeladas de ESE torneo: así una final puede valer doble. */
  multiplier: number;
  table: TournamentTable;
}

export interface ChampionshipRow extends PointsRow, Stats {
  /** Torneos en los que jugó al menos un enfrentamiento. */
  participations: number;
  /** false = no llega a la participación mínima: va detrás de todos los clasificados. */
  classified: boolean;
  bestPosition: number | null;
}

export const SKIP_REASONS = ["not_official", "not_finished"] as const;
export interface ChampionshipTable {
  rows: ChampionshipRow[];
  skipped: { tournamentId: string; label: string; reason: (typeof SKIP_REASONS)[number] }[];
}

/**
 * Tabla de un campeonato. Sólo aportan los torneos OFICIALES y TERMINADOS: en uno a medias el puesto todavía no existe.
 * Los directos, la diferencia y las victorias del desempate son los de todos esos torneos, también los descartados.
 */
export function scoreChampionship(input: {
  stages: readonly ChampionshipStage[];
  rules: ScoringRules;
  /** Inscritos en el campeonato, si se conocen; el resto entra por orden de aparición. */
  competitors?: readonly Competitor[];
}): ChampionshipTable {
  const { rules } = input;
  const stages = uniqueBy(
    input.stages.map((s) => ({ ...s, headToHead: [...s.table.headToHead] })),
    (s) => s.tournamentId,
    "el torneo",
  ).sort((a, b) => a.stage - b.stage || (a.tournamentId < b.tournamentId ? -1 : 1));
  const skipped: ChampionshipTable["skipped"] = [];
  const rows = new Map<string, ChampionshipRow & { seed: number }>();
  const rowOf = (ref: ParticipantRef, seed?: number) => {
    const key = participantKey(ref);
    let row = rows.get(key);
    if (!row) {
      row = {
        participant: ref,
        rank: 0,
        total: 0,
        contributions: [],
        tiebreak: null,
        wins: 0,
        draws: 0,
        losses: 0,
        scoreDiff: 0,
        scoreFor: 0,
        penaltyPoints: 0,
        participations: 0,
        classified: true,
        bestPosition: null,
        seed: seed ?? rows.size + 1,
      };
      rows.set(key, row);
    }
    return row;
  };
  for (const c of [...(input.competitors ?? [])].sort((a, b) => a.seed - b.seed)) rowOf(c.ref, c.seed);

  const headToHead: HeadToHead = new Map();
  for (const s of stages) {
    const skip = !countsForOfficial({ purpose: s.purpose, battleOfficial: true, tournamentState: s.state })
      ? "not_official"
      : s.state !== "finished"
        ? "not_finished"
        : null;
    if (skip) {
      skipped.push({ tournamentId: s.tournamentId, label: s.label, reason: skip });
      continue;
    }
    for (const [pair, n] of s.table.headToHead) headToHead.set(pair, (headToHead.get(pair) ?? 0) + n);
    for (const r of [...s.table.rows].sort((a, b) => a.seed - b.seed)) {
      const row = rowOf(r.participant);
      // Inscribirse no es participar: sin ningún enfrentamiento jugado no hay puntos de puesto.
      if (r.wins + r.draws + r.losses === 0) continue;
      const raw = rules.byPosition.length
        ? (rules.byPosition[r.rank - 1] ?? 0) + r.bonusPoints - r.penaltyPoints
        : r.total;
      row.contributions.push({
        ref: s.tournamentId,
        label: `${s.label} · puesto ${r.rank}${s.multiplier === 1 ? "" : ` · ×${s.multiplier}`}`,
        raw,
        multiplied: raw * s.multiplier,
        counted: true,
      });
      row.participations++;
      row.bestPosition = Math.min(row.bestPosition ?? r.rank, r.rank);
      for (const k of ["wins", "draws", "losses", "scoreDiff", "scoreFor", "penaltyPoints"] as const) row[k] += r[k];
    }
  }

  for (const row of rows.values()) {
    if (rules.bestResults !== null) {
      // Se elige por el valor YA multiplicado. A igualdad se queda el primero que se jugó: no cambia el total.
      const best = [...row.contributions].sort((a, b) => b.multiplied - a.multiplied).slice(0, rules.bestResults);
      for (const c of row.contributions) c.counted = best.includes(c);
    }
    row.total = row.contributions.reduce((n, c) => n + (c.counted ? c.multiplied : 0), 0);
    row.classified = row.participations >= rules.minParticipation;
  }

  const order = (classified: boolean) =>
    rankRows(
      [...rows]
        .filter(([, r]) => r.classified === classified)
        .map(([key, row]) => ({ key, row, values: rankValues(row.total, row, row.seed, row.bestPosition ?? 1e9) })),
      rules.tiebreakers,
      headToHead,
    );
  return {
    skipped,
    rows: [...order(true), ...order(false)].map(({ row, tiebreak }, i) => {
      const { seed: _seed, ...rest } = row.row;
      return { ...rest, rank: i + 1, tiebreak };
    }),
  };
}

// ──────────────────────────────── Lo que el motor entrega de verdad ────────────────────────────────

/**
 * Objetivos que se pueden bonificar: los que las estadísticas de batalla calculan HOY en los modos permitidos en
 * torneos (combate a muerte, solo y por equipos). Banderas y zonas no están: esos modos siguen fuera de los torneos.
 */
export const OBJECTIVE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  enemy_kills: "bajas de rivales",
  survivors: "bots en pie al terminar",
});
/** Motivos de penalización que constan en el resultado de la batalla. */
export const PENALTY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  disqualification: "bots descalificados",
});
