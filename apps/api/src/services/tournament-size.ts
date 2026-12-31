/**
 * TD-085 · Tamaño de un torneo en la API: los límites vigentes al crearlo, cuántos participantes tiene y si su calendario
 * cabe en el límite CON EL QUE NACIÓ (`rules.tournamentMaxBattles`). La fórmula es la de packages/game-rules; el
 * tournament-worker la vuelve a aplicar antes de generar el calendario. Decisiones: ADR-032.
 */
import type { Db } from "../db/connection.js";
import { ApiError, conflict } from "../errors.js";
import { rulesOf } from "./battle-rules.js";
import { storedSetting } from "./registration.js";
import {
  tournamentBattleLimit,
  tournamentBattles,
  type TournamentFormat,
} from "../../../../packages/game-rules/tournament-size.js";
import {
  TOURNAMENT_MAX_BATTLES,
  TOURNAMENT_MAX_ROUNDS,
} from "../../../../packages/system-settings/tournament-settings.js";

type Row = Record<string, unknown>;

export interface TournamentCreationLimits {
  maxRoundsPerPairing: number;
  maxBattles: number;
}

/** Límites vigentes para un torneo NUEVO, leídos ahora. */
export async function tournamentCreationLimits(db: Db): Promise<TournamentCreationLimits> {
  return {
    maxRoundsPerPairing: Number((await storedSetting(db, TOURNAMENT_MAX_ROUNDS)).value),
    maxBattles: Number((await storedSetting(db, TOURNAMENT_MAX_BATTLES)).value),
  };
}

/** Al crear: las partidas por enfrentamiento, y que quepa al menos el torneo más pequeño (2 participantes). */
export function assertTournamentCreatable(format: string, rounds: number, limits: TournamentCreationLimits): void {
  if (rounds > limits.maxRoundsPerPairing) {
    throw new ApiError(
      400,
      "rounds_per_pairing_too_high",
      `roundsPerPairing no puede pasar de ${limits.maxRoundsPerPairing} partidas por enfrentamiento`,
      { roundsPerPairing: rounds, maxRoundsPerPairing: limits.maxRoundsPerPairing },
    );
  }
  const battles = tournamentBattles(format as TournamentFormat, 2, rounds).max;
  if (battles > limits.maxBattles) {
    throw new ApiError(
      400,
      "tournament_too_many_battles",
      `Sólo con 2 participantes el torneo tendría ${battles} batallas y el límite es ${limits.maxBattles}: ` +
        "baja las partidas por enfrentamiento",
      { participants: 2, battles, maxBattles: limits.maxBattles },
    );
  }
}

/**
 * Participantes del calendario: inscripciones o, en `teams`, equipos. El equipo EFECTIVO es el de la inscripción (022)
 * o, en altas previas, el del bot (#290), como en el scheduler del worker.
 */
export async function countParticipants(db: Db, t: Row, entries: Row[]): Promise<number> {
  if (t.format !== "teams") return entries.length;
  const botIds = [...new Set(entries.map((e) => String(e.bot_id)))];
  const bots = botIds.length
    ? ((await db("bots").whereIn("id", botIds).select("id", "team_id")) as { id: string; team_id: string | null }[])
    : [];
  const teamOfBot = new Map(bots.map((b) => [String(b.id), b.team_id]));
  const teams = new Set<string>();
  for (const e of entries) {
    const team = (e.team_id as string | null) ?? teamOfBot.get(String(e.bot_id)) ?? null;
    if (team) teams.add(team);
  }
  return teams.size;
}

export interface BattlePlan {
  /** Inscritos (equipos en un torneo por equipos). */
  participants: number;
  minBattles: number;
  /** Lo que se compara con `limit`. */
  maxBattles: number;
  /** Límite de batallas de ESTE torneo. */
  limit: number;
}

/** Tamaño del torneo con las inscripciones que tiene ahora. */
export async function battlePlanOf(db: Db, t: Row, entries?: Row[]): Promise<BattlePlan> {
  const rows = entries ?? ((await db("entries").where({ tournament_id: t.id }).select("bot_id", "team_id")) as Row[]);
  const participants = await countParticipants(db, t, rows);
  const size = tournamentBattles(t.format as TournamentFormat, participants, Number(t.rounds_per_pairing ?? 1));
  return {
    participants,
    minBattles: size.min,
    maxBattles: size.max,
    limit: tournamentBattleLimit(rulesOf(t)?.tournamentMaxBattles),
  };
}

/**
 * 409 si el torneo, con lo que tiene inscrito EN ESTA TRANSACCIÓN (con su fila bloqueada), pasa de su límite. Al
 * inscribir se llama tras insertar: el error deshace la inscripción. Nunca quita a quien ya estaba.
 */
export async function assertBattlesWithinLimit(db: Db, t: Row, when: "entry" | "close", entries?: Row[]) {
  const plan = await battlePlanOf(db, t, entries);
  if (plan.maxBattles <= plan.limit) return;
  const unit = t.format === "teams" ? "equipos" : "participantes";
  const size =
    `con ${plan.participants} ${unit} el torneo tendría ${plan.maxBattles} batallas ` +
    `y su límite es ${plan.limit}`;
  throw conflict(
    "tournament_too_many_battles",
    when === "entry"
      ? `El torneo está completo: ${size}`
      : `No se puede cerrar: ${size}. Cancélalo y crea otro con menos partidas por enfrentamiento o menos ${unit}`,
    { participants: plan.participants, battles: plan.maxBattles, maxBattles: plan.limit },
  );
}
