/**
 * Puertos entre equipos (`CompetitionPorts`), con las piezas reales de todos: temporada (A), reglas (B), Elo (C),
 * alineación (D), mapa y salida (E) y memoria (F).
 */
import type { Knex } from "knex";
import type { CompetitionPorts } from "../../../../packages/competition/contracts.js";
import { frozenRules } from "../../../tournament-worker/src/frozen-rules.js";
import { ratingProfile } from "../../../tournament-worker/src/scoped-ratings.js";
import { tournamentCompetition } from "../../../tournament-worker/src/season.js";
import { lockedLineup } from "./lineups.js";
import { deploymentPorts } from "./map-decisions.js";
import { memoryPolicy } from "./memory-battles.js";

export const competitionPorts: CompetitionPorts<Knex> = Object.freeze({
  tournamentCompetition,
  frozenRules,
  ratingProfile,
  lockedLineup,
  ...deploymentPorts,
  memoryPolicy,
});
