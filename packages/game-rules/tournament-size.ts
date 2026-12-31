/**
 * TD-085 · CUÁNTAS batallas tiene un torneo: la ÚNICA fórmula, para la web (previsualización), la API (crear, inscribir
 * y cerrar) y el tournament-worker (antes de generar el calendario). Sin dependencias: también corre en el navegador.
 *
 * `tournament-size.test.ts` (apps/tournament-worker/src) la compara con el calendario que generan de verdad los
 * formatos de `formats.ts`, que toma de aquí las vueltas de la liga y las rondas del suizo.
 */
export type TournamentFormat =
  "league" | "round_robin" | "single_elimination" | "double_elimination" | "swiss" | "teams";

/** Vueltas de una liga: ida y vuelta. */
export const LEAGUE_LEGS = 2;

/** Rondas de un suizo de `n` participantes. */
export function recommendedSwissRounds(n: number): number {
  return Math.max(1, Math.ceil(Math.log2(Math.max(2, n))));
}

export interface TournamentSize {
  min: number;
  /** Lo que se compara con el límite. Igual a `min` salvo en la doble eliminación. */
  max: number;
}

/**
 * Batallas del torneo completo con `participants` inscritos (EQUIPOS en `teams`). Los descansos no cuentan: no se
 * juegan. En la doble eliminación depende de los resultados: la segunda gran final sólo se juega si quien llegaba
 * invicto pierde la primera, así que `max` es una cota superior que supera al mínimo en un enfrentamiento.
 */
export function tournamentBattles(
  format: TournamentFormat,
  participants: number,
  roundsPerPairing: number = 1,
): TournamentSize {
  const n = participants;
  if (n < 2) return { min: 0, max: 0 };
  const exactly = (pairings: number) => ({ min: pairings * roundsPerPairing, max: pairings * roundsPerPairing });
  switch (format) {
    case "round_robin":
    case "teams":
      return exactly((n * (n - 1)) / 2);
    case "league":
      return exactly(((n * (n - 1)) / 2) * LEAGUE_LEGS);
    case "single_elimination":
      return exactly(n - 1);
    case "double_elimination":
      // Cada batalla da una derrota: todos menos el campeón acumulan dos, y el campeón, una como mucho.
      return { min: (2 * n - 2) * roundsPerPairing, max: (2 * n - 1) * roundsPerPairing };
    case "swiss":
      return exactly(Math.floor(n / 2) * recommendedSwissRounds(n));
    default:
      throw new Error(`formato de torneo desconocido: ${JSON.stringify(format)}`);
  }
}

/** Participantes que caben en `maxBattles`; 0 si no cabe ni un torneo de 2. */
export function maxParticipantsWithin(format: TournamentFormat, roundsPerPairing: number, maxBattles: number): number {
  let n = 1;
  while (tournamentBattles(format, n + 1, roundsPerPairing).max <= maxBattles) n++;
  return n < 2 ? 0 : n;
}

// ------------------------------------------------------------------- límites

/** De fábrica (Administración → Ajustes → Límites los cambia). Cómo se midieron: docs/adr/ADR-032. */
export const DEFAULT_MAX_ROUNDS_PER_PAIRING = 10;
export const DEFAULT_MAX_TOURNAMENT_BATTLES = 150;

/**
 * Techo fijo: lo más que admite el ajuste y lo que se aplica a un torneo que no lleva límite propio (los creados antes
 * de que existiera). No depende del ajuste a propósito: bajarlo no puede impedir cerrar un torneo ya abierto.
 */
export const TOURNAMENT_BATTLES_CEILING = 500;

/** Límite de UN torneo, dado el que se guardó al crearlo en su copia de reglas. */
export function tournamentBattleLimit(storedAtCreation: unknown): number {
  return typeof storedAtCreation === "number" && Number.isInteger(storedAtCreation) && storedAtCreation >= 1
    ? Math.min(storedAtCreation, TOURNAMENT_BATTLES_CEILING)
    : TOURNAMENT_BATTLES_CEILING;
}

// ------------------------------------------------------------------ duración

/** Duraciones medidas en el servidor, en segundos, con una batalla a la vez. */
export interface MeasuredBattles {
  battles: number;
  mean: number;
  longest: number;
}

const MEASURED: ReadonlyMap<string, MeasuredBattles> = new Map([
  ["deathmatch", { battles: 23, mean: 157, longest: 349 }],
  ["team_deathmatch", { battles: 11, mean: 343, longest: 522 }],
]);

export const measuredBattles = (mode: string): MeasuredBattles | undefined => MEASURED.get(mode);
