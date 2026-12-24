/**
 * #264 · ÚNICA regla de cuándo sale una semilla de la API. Nadie la recibe antes, tampoco el staff ni quien organiza:
 * la operación no la necesita (el worker y el motor la leen de la BD).
 *
 *  - BATALLA: `seed` sólo con la batalla en estado terminal (`finished` o `failed`).
 *  - LOTE del torneo (`seeds_revealed`): sólo con el torneo terminado o cancelado. Con el lote cualquiera deriva la
 *    semilla de TODAS sus batallas, `sha256(lote|slot|juego)` (`deriveBattleSeed`), también la de las que faltan. La
 *    prueba de cada batalla (`seed_reveal_proof`) lleva el lote dentro: sigue la misma regla.
 *  - El COMPROMISO (`seed_commitment`) es público siempre: es lo que permite comprobar después que nada cambió.
 *
 * No es la defensa contra la re-simulación: lo público no lleva los comandos privados de los bots, y sin ellos la
 * semilla no basta (PRE-1, replay-projection.ts).
 */
type Row = Record<string, unknown>;

const TERMINAL_BATTLE_STATUSES: readonly unknown[] = ["finished", "failed"];
const TERMINAL_TOURNAMENT_STATES: readonly unknown[] = ["finished", "cancelled"];

/** ¿Se puede revelar ya la semilla de esta batalla? Un estado desconocido o ausente ⇒ no. */
export function battleSeedRevealed(battle: Row | null | undefined): boolean {
  return TERMINAL_BATTLE_STATUSES.includes(battle?.status);
}

/** ¿Se puede revelar ya el lote de semillas de este torneo? */
export function seedBatchRevealed(tournament: Row | null | undefined): boolean {
  return TERMINAL_TOURNAMENT_STATES.includes(tournament?.state);
}

/** Campos de semilla de la auditoría de una batalla. `tournament` = su torneo, o null si no tiene. */
export function battleSeedFields(battle: Row, tournament: Row | null) {
  const revealed = battleSeedRevealed(battle);
  const proofRevealed = revealed && (tournament === null || seedBatchRevealed(tournament));
  return {
    seed: revealed ? (battle.seed ?? undefined) : undefined,
    seedCommitment: battle.seed_commitment ?? undefined,
    seedRevealProof: proofRevealed ? (battle.seed_reveal_proof ?? undefined) : undefined,
  };
}

/** Campos de semilla de un torneo (listado, detalle y respuesta de cualquier acción). */
export function tournamentSeedFields(t: Row) {
  return {
    seedCommitment: t.seed_commitment ?? undefined,
    seedsRevealed: seedBatchRevealed(t) ? (t.seeds_revealed ?? undefined) : undefined,
  };
}
