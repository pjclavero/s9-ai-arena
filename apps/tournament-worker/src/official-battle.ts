/**
 * v1x · ¿Cuenta esta batalla? ÚNICO criterio de los tres Elo, de la clasificación de la temporada y de la comparación con
 * el recálculo (MB-004). Decide `countsForOfficial`; aquí se le dan los datos de las filas.
 *
 * Una temporada de pruebas se trata igual que una oficial: sus batallas mueven los tres Elo y la clasificación DE ESA
 * temporada. No llegan al ranking público porque éste enseña la oficial, y cada apunte lleva la suya.
 */
import type { Knex } from "knex";
import { countsForOfficial, type TournamentPurpose } from "../../../packages/competition/contracts.js";
import { isNoSportingResultEndReason } from "./battle-end-reasons.js";
import { activeSeasonId, seasonAcceptsResults } from "./season.js";

type Row = Record<string, any>;

/** Sin torneo cuenta como V1: la batalla oficial suelta mueve el Elo de la temporada vigente. */
export function battleCounts(
  battle: { status: string; official: boolean; result: unknown; reverted_at?: unknown },
  tournament: { purpose: TournamentPurpose; state: string } | null,
): boolean {
  return (
    battle.status === "finished" &&
    countsForOfficial({
      purpose: tournament?.purpose ?? "official",
      battleOfficial: battle.official === true,
      tournamentState: tournament?.state ?? "none",
      reverted: Boolean(battle.reverted_at),
      sportingResult: !isNoSportingResultEndReason(parsed(battle.result)?.endReason),
    })
  );
}

/** Un descanso es un avance administrativo, no una batalla jugada (D-OP-24). */
export const isBye = (pairing: unknown): boolean => parsed(pairing)?.bye === true;

export function parsed(v: unknown): Row | null {
  if (typeof v !== "string") return (v as Row | null) ?? null;
  try {
    return JSON.parse(v) as Row;
  } catch {
    return null;
  }
}

export interface ScorableBattle {
  battle: Row;
  tournament: Row | null;
  pairing: Row | null;
  result: Row | null;
  seasonId: string;
}

/**
 * Bloquea la batalla (serializa con otra aplicación y con su anulación) y la devuelve si tiene que puntuar; `null` si no.
 * Toma también el cerrojo compartido de su temporada: una cerrada no cambia, ni en un Elo ni en otro.
 */
export async function lockScorableBattle(trx: Knex.Transaction, battleId: string): Promise<ScorableBattle | null> {
  const battle = (await trx("battles").where({ id: battleId }).forUpdate().first()) as Row | undefined;
  if (!battle) return null;
  const tournament = battle.tournament_id
    ? (((await trx("tournaments").where({ id: battle.tournament_id }).first()) as Row | undefined) ?? null)
    : null;
  if (!battleCounts(battle as never, tournament as never)) return null;
  const match = battle.match_id ? await trx("matches").where({ id: battle.match_id }).first("pairing") : null;
  const pairing = parsed(match?.pairing);
  if (isBye(pairing)) return null;
  // Anulación sólo del Elo (`revertBattleRating`), sin marca en la batalla: no vuelve a puntuar en ninguno.
  const noted = await trx("rating_events").where({ battle_id: battleId }).select("reverted");
  if (noted.length > 0 && noted.every((e) => e.reverted)) return null;
  // TD-029 · STAT_SEASON: la del torneo; sin torneo, la vigente (season.ts).
  const seasonId = (tournament?.season_id as string | undefined) ?? (await activeSeasonId(trx));
  if (!seasonId || !(await seasonAcceptsResults(trx, seasonId))) return null;
  return { battle, tournament, pairing, result: parsed(battle.result), seasonId };
}
