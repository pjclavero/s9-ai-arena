/**
 * v1x:B · Resultados de EJEMPLO para ver una plantilla antes de usarla: los calcula el mismo código que las tablas de
 * verdad. Los participantes son inventados y los resultados, fijos: dos plantillas se comparan con los mismos datos.
 */
import type { MatchOutcome, ParticipantRef, ScoringRules } from "./contracts.js";
import {
  scoreChampionship,
  scoreTournament,
  type ChampionshipStage,
  type ChampionshipTable,
  type Competitor,
  type TournamentMatch,
  type TournamentTable,
} from "./scoring.js";
import { V1_RULES, type TemplateKind } from "./templates.js";

export const PREVIEW_NAMES = ["Alfa", "Bravo", "Cobra", "Delta", "Eco"] as const;
const ref = (i: number): ParticipantRef => ({ kind: "bot", botId: PREVIEW_NAMES[i]! });
const competitors: Competitor[] = PREVIEW_NAMES.map((_, i) => ({ ref: ref(i), seed: i + 1 }));
const AT = "2027-01-01T00:00:00Z";

function match(
  tournamentId: string,
  slot: string,
  round: number,
  home: number,
  away: number | null,
  score: [number, number],
  more: Partial<TournamentMatch> = {},
): TournamentMatch {
  const [h, a] = score;
  const outcome: MatchOutcome = {
    matchId: `${tournamentId}-${slot}`,
    tournamentId,
    kind: away === null ? "bye" : h === a ? "draw" : "decided",
    home: ref(home),
    away: away === null ? null : ref(away),
    winner: away === null || h === a ? null : h > a ? "home" : "away",
    scoreHome: h,
    scoreAway: a,
    objectives:
      away === null
        ? []
        : [
            { side: "home", objective: "enemy_kills", count: h },
            { side: "away", objective: "enemy_kills", count: a },
            { side: h >= a ? "home" : "away", objective: "survivors", count: 1 },
          ],
    finishedAt: AT,
  };
  return { outcome, round, bracket: "main", final: false, ...more };
}

/** Cinco participantes a una vuelta: descansos, un empate, una descalificación y un círculo de directos. */
export function previewLeague(rules: ScoringRules, id = "ejemplo"): TournamentTable {
  const matches = [
    match(id, "1", 1, 0, 1, [2, 1]),
    match(id, "2", 1, 2, 3, [3, 0]),
    match(id, "3", 1, 4, null, [0, 0]),
    match(id, "4", 2, 1, 2, [2, 0]),
    match(id, "5", 2, 3, 4, [1, 1]),
    match(id, "6", 2, 0, null, [0, 0]),
    match(id, "7", 3, 2, 0, [1, 0]),
    match(id, "8", 3, 1, 4, [2, 1]),
    match(id, "9", 3, 3, null, [0, 0]),
    match(id, "10", 4, 0, 3, [3, 1], { disqualified: { home: 0, away: 1 } }),
    match(id, "11", 4, 4, 2, [0, 1]),
    match(id, "12", 4, 1, null, [0, 0]),
    match(id, "13", 5, 0, 4, [1, 0]),
    match(id, "14", 5, 1, 3, [2, 0]),
    match(id, "15", 5, 2, null, [0, 0]),
  ];
  return scoreTournament({ format: "round_robin", competitors, matches, rules, finished: true });
}

/** Cinco participantes: dos pasan la primera ronda y el resto entra en semifinales. */
export function previewCup(rules: ScoringRules): TournamentTable {
  const id = "ejemplo";
  const cup = (slot: string, round: number, h: number, a: number | null, score: [number, number], final = false) =>
    match(id, slot, round, h, a, score, { bracket: "winners", final });
  const matches = [
    cup("W1M1", 1, 0, null, [0, 0]),
    cup("W1M2", 1, 3, 4, [2, 1]),
    cup("W1M3", 1, 1, null, [0, 0]),
    cup("W1M4", 1, 2, null, [0, 0]),
    cup("W2M1", 2, 0, 3, [2, 0]),
    cup("W2M2", 2, 1, 2, [1, 2]),
    cup("W3M1", 3, 0, 2, [1, 3], true),
  ];
  return scoreTournament({ format: "single_elimination", competitors, matches, rules, finished: true });
}

/** Orden de llegada (índices de `PREVIEW_NAMES`) de cada torneo del campeonato de ejemplo. Delta falta a cuatro. */
const FINISHES = [
  [0, 1, 2, 3, 4],
  [1, 0, 2, 4],
  [0, 2, 1, 3, 4],
  [2, 1, 0, 4],
  [0, 1, 4, 2, 3],
  [1, 2, 0, 4],
  [2, 0, 1, 4, 3],
  [1, 4, 2, 0],
];

/** Ocho torneos; el octavo es la final y vale doble. */
export function previewStages(): ChampionshipStage[] {
  return FINISHES.map((order, t) => {
    const id = `torneo-${t + 1}`;
    const matches: TournamentMatch[] = [];
    order.forEach((home, i) =>
      order.slice(i + 1).forEach((away, j) => matches.push(match(id, `${i}-${j}`, 1, home, away, [2, 1]))),
    );
    const table = scoreTournament({
      format: "round_robin",
      competitors: competitors.filter((_, i) => order.includes(i)),
      matches,
      rules: V1_RULES,
      finished: true,
    });
    const final = t === FINISHES.length - 1;
    return {
      tournamentId: id,
      label: final ? "Final" : `Torneo ${t + 1}`,
      stage: t + 1,
      purpose: "official" as const,
      state: "finished",
      multiplier: final ? 2 : 1,
      table,
    };
  });
}

/** La tabla de ejemplo que corresponde a cada tipo de plantilla. */
export function previewTemplate(kind: TemplateKind, rules: ScoringRules): TournamentTable | ChampionshipTable {
  if (kind === "championship") return scoreChampionship({ stages: previewStages(), rules, competitors });
  return kind === "cup" ? previewCup(rules) : previewLeague(rules);
}
