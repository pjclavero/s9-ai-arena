/**
 * TD-085 · Límites de tamaño de los torneos (Administración → Ajustes → Límites). Los lee la API al crear un torneo, que
 * guarda el de batallas en su copia de reglas: un cambio vale para los que se creen después (ADR-032). Un valor guardado
 * que no se entiende vuelve al de fábrica, nunca a «sin límite».
 */
import {
  DEFAULT_MAX_ROUNDS_PER_PAIRING,
  DEFAULT_MAX_TOURNAMENT_BATTLES,
  TOURNAMENT_BATTLES_CEILING,
} from "../game-rules/tournament-size.js";
import type { SettingDef } from "./registry.js";

export const TOURNAMENT_MAX_ROUNDS = "tournaments.max_rounds_per_pairing";
export const TOURNAMENT_MAX_BATTLES = "tournaments.max_battles";

export const TOURNAMENT_SETTING_DEFS: readonly SettingDef[] = [
  {
    key: TOURNAMENT_MAX_ROUNDS,
    type: "integer",
    min: 1,
    max: 50,
    default: DEFAULT_MAX_ROUNDS_PER_PAIRING,
    consumer: "api",
    apply: "hot",
    description: "Máximo de partidas por enfrentamiento al crear un torneo. No cambia los torneos ya creados.",
  },
  {
    key: TOURNAMENT_MAX_BATTLES,
    type: "integer",
    min: 10,
    max: TOURNAMENT_BATTLES_CEILING,
    default: DEFAULT_MAX_TOURNAMENT_BATTLES,
    consumer: "api",
    apply: "hot",
    description:
      "Máximo de batallas de un torneo entero. Cada torneo conserva el que había al crearlo: cambiarlo no afecta a los " +
      "ya creados.",
  },
];
