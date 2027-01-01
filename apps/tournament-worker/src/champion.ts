/**
 * v1x:A · El campeón proclamado de un torneo terminado, cuando se anula una de sus batallas
 * (docs/technical/champion-review.md). Nunca cambia solo: queda PROVISIONAL hasta que un administrador lo ratifica o lo
 * rectifica. Cada paso deja una fila en `tournament_champion_events`.
 */
import type { Knex } from "knex";
import { tournamentChampion, type ChampionCheck } from "./results.js";

type Row = Record<string, any>;

export const CHAMPION_STATUSES = ["firm", "provisional", "ratified", "rectified"] as const;
export type ChampionStatus = (typeof CHAMPION_STATUSES)[number];

/** Quién anula o decide, y por qué. */
export interface Decision {
  actorId: string | null;
  reason: string;
}

/** Columna del campeón según el formato. */
export const championColumn = (format: string) => (format === "teams" ? "champion_team_id" : "champion_bot_id");

/**
 * Tras anular `battleId`. `before` es lo que había justo antes de anularla. Un campeón firme sólo pasa a provisional si
 * deja de ser el que sale; uno ya revisado, siempre: la decisión se tomó sin contar con esta anulación.
 *
 * Un torneo por equipos anterior a la 040 no lo tiene guardado: se guarda ahora el que se estaba enseñando.
 */
export async function reviewChampion(
  trx: Knex.Transaction,
  t: Row,
  before: ChampionCheck,
  battleId: string,
  by: Decision,
): Promise<ChampionStatus> {
  const status = t.champion_status as ChampionStatus;
  const champion = before.stored ?? before.computed;
  if (champion === null) return status;
  const { computed } = await tournamentChampion(trx, t as never);
  if (status === "firm" && computed === champion) return status;
  await trx("tournaments")
    .where({ id: t.id })
    .update({ champion_status: "provisional", [championColumn(t.format)]: champion });
  await trx("tournament_champion_events").insert({
    tournament_id: t.id,
    status: "provisional",
    previous_id: champion,
    champion_id: champion,
    computed_id: computed,
    battle_id: battleId,
    reason: by.reason,
    actor_id: by.actorId,
  });
  return "provisional";
}
