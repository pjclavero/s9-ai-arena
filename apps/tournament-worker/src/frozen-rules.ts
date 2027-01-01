/**
 * v1x:B · Reglas congeladas: puerto `frozenRules` y quien lo usa. Sin reglas congeladas, todo es exactamente V1.
 */
import { createHash } from "node:crypto";
import type { Knex } from "knex";
import {
  canonicalHashInput,
  type FrozenRules,
  type ScoringRules,
  type TemplateRef,
  type TournamentPurpose,
} from "../../../packages/competition/contracts.js";
import {
  scoreChampionship,
  type ChampionshipStage,
  type ChampionshipTable,
} from "../../../packages/competition/scoring.js";
import { V1_RULES } from "../../../packages/competition/templates.js";
import { computeTournamentTable } from "./match-outcomes.js";
import { leagueTable, type TableRow } from "./results.js";

const digest = (body: Omit<FrozenRules, "hash">) => createHash("sha256").update(canonicalHashInput(body)).digest("hex");

/** Copia con huella. La usan el cierre de inscripciones de un torneo y la activación de un campeonato. */
export function buildFrozenRules(source: TemplateRef | null, scoring: ScoringRules, at = new Date()): FrozenRules {
  const body = { schema: 1 as const, source, scoring: structuredClone(scoring), frozenAt: at.toISOString() };
  return { ...body, hash: digest(body) };
}

/** Devuelve la copia si su huella casa. Puntuar con unas reglas alteradas sería peor que no puntuar. */
export function verifyFrozenRules(frozen: FrozenRules, what: string): FrozenRules {
  const { hash, ...body } = frozen;
  if (digest(body) !== hash) throw new Error(`Las reglas congeladas de ${what} no casan con su huella`);
  return frozen;
}

/** Puerto de `CompetitionPorts`: `null` = el torneo puntúa como en V1. */
export async function frozenRules(db: Knex, tournamentId: string): Promise<FrozenRules | null> {
  const row = await db("tournament_rules").where({ tournament_id: tournamentId }).first("frozen");
  return row?.frozen ? verifyFrozenRules(row.frozen as FrozenRules, `el torneo ${tournamentId}`) : null;
}

/** Tabla de un torneo con SUS reglas: las congeladas si eligió plantilla y, si no, `leagueTable` de V1. */
export async function tableWithRules(
  db: Knex,
  tournament: { id: string; format: string; state: string },
  frozen: FrozenRules | null,
): Promise<TableRow[]> {
  if (!frozen) return leagueTable(db, tournament.id, tournament.format === "teams");
  const { rows } = await computeTournamentTable(db, tournament, frozen.scoring, { excludeReverted: true });
  return rows.map((r) => ({
    id: r.participant.kind === "team" ? r.participant.teamId : r.participant.botId,
    points: r.total,
    wins: r.wins,
    losses: r.losses,
    draws: r.draws,
    scoreDiff: r.scoreDiff,
    seed: r.seed,
    byes: r.byes,
    technical: r.technical,
  }));
}

const NO_TABLE: Awaited<ReturnType<typeof computeTournamentTable>> = {
  rows: [],
  champion: null,
  headToHead: new Map(),
  battlesWithoutStats: 0,
};

/**
 * Tabla de un campeonato a partir de sus torneos. Cada uno aporta con SUS reglas congeladas y su multiplicador; `rules`
 * son las del campeonato. Las batallas anuladas no suman en ninguno. Los amistosos, las pruebas y los torneos sin terminar salen en `skipped`.
 */
export async function championshipTable(
  db: Knex,
  tournaments: readonly {
    id: string;
    name: string;
    format: string;
    state: string;
    purpose: TournamentPurpose;
    stage: number;
  }[],
  rules: ScoringRules,
): Promise<ChampionshipTable & { battlesWithoutStats: number }> {
  const stages: ChampionshipStage[] = [];
  let battlesWithoutStats = 0;
  for (const t of tournaments) {
    const scoring = (await frozenRules(db, t.id))?.scoring ?? V1_RULES;
    // El de un torneo sin terminar no se usa: no se calcula.
    const table =
      t.state === "finished" ? await computeTournamentTable(db, t, scoring, { excludeReverted: true }) : NO_TABLE;
    battlesWithoutStats += table.battlesWithoutStats;
    stages.push({
      tournamentId: t.id,
      label: t.name,
      stage: t.stage,
      purpose: t.purpose,
      state: t.state,
      multiplier: scoring.multiplier,
      table,
    });
  }
  return { ...scoreChampionship({ stages, rules }), battlesWithoutStats };
}
