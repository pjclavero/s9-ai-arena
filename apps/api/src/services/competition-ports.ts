/**
 * Puertos entre equipos (`CompetitionPorts`), con las piezas reales que hay en esta rama: alineación (D), mapa y salida
 * (E) y memoria (F). Los de temporada, reglas y Elo (A, B y C) siguen en los de la V1 hasta unir su rama.
 */
import type { Knex } from "knex";
import { V1_DEFAULTS, type CompetitionPorts } from "../../../../packages/competition/contracts.js";
import { lockedLineup } from "./lineups.js";
import { deploymentPorts } from "./map-decisions.js";
import { memoryPolicy } from "./memory-battles.js";

export const competitionPorts: CompetitionPorts<Knex> = Object.freeze({
  ...V1_DEFAULTS,
  lockedLineup,
  ...deploymentPorts,
  memoryPolicy,
});
