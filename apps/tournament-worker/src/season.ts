/**
 * v1x:A · Temporadas: ÚNICA fuente de «¿qué temporada es?» (TD-029), para la API y el worker.
 *
 * La temporada vigente es la fila OFICIAL y ACTIVA de `seasons` (migración 039), y como mucho hay una. Se lee de la base
 * de datos cada vez: activar otra desde la web vale en el acto, sin desplegar ni reiniciar.
 * `"current"` es un alias público de la vigente; nunca se escribe en la base de datos.
 */
import type { Knex } from "knex";
import type { TournamentCompetition, TournamentPurpose } from "../../../packages/competition/contracts.js";

/** La temporada de la V1, y el DEFAULT de `tournaments.season_id` (hay un test que los compara). */
export const V1_SEASON_ID = "season-1";

/** Alias público de la temporada vigente (parámetro `seasonId` de la API). */
export const CURRENT_SEASON_ALIAS = "current";

/** La oficial activa, o `null` si no hay ninguna (entre el cierre de una y la apertura de la siguiente). */
export async function activeSeasonId(db: Knex): Promise<string | null> {
  const row = await db("seasons").where({ kind: "official", state: "active" }).first("id");
  return (row?.id as string | undefined) ?? null;
}

/** Ausente, vacío o `"current"` ⇒ la vigente (`null` si no hay); otro valor, tal cual. */
export async function resolveSeasonId(db: Knex, raw: unknown): Promise<string | null> {
  const v = typeof raw === "string" ? raw.trim() : "";
  return v === "" || v === CURRENT_SEASON_ALIAS ? activeSeasonId(db) : v;
}

/** Cerrojo consultivo de una temporada: lo comparten los resultados y lo toma en exclusiva su cierre. */
export const seasonLockKey = (seasonId: string) => `season|${seasonId}`;

/**
 * ¿Admite resultados? Dentro de la transacción que los escribe: el cierre espera a que termine, y lo que llegue después
 * ve la temporada cerrada. Una cerrada no cambia nunca más, ni su Elo ni su clasificación. Cerrojo consultivo y no de
 * fila porque el worker sólo tiene permiso de lectura sobre `seasons`.
 */
export async function seasonAcceptsResults(trx: Knex.Transaction, seasonId: string): Promise<boolean> {
  await trx.raw("SELECT pg_advisory_xact_lock_shared(hashtext(?))", [seasonLockKey(seasonId)]);
  const row = await trx("seasons").where({ id: seasonId }).first("state");
  return row !== undefined && row.state !== "closed";
}

/** Puerto `tournamentCompetition` del contrato: para qué es un torneo y dónde cuenta. `null` = no existe. */
export async function tournamentCompetition(db: Knex, tournamentId: string): Promise<TournamentCompetition | null> {
  const t = await db("tournaments")
    .where({ id: tournamentId })
    .first("id", "purpose", "season_id", "championship_id", "stage");
  if (!t) return null;
  return {
    tournamentId: t.id as string,
    purpose: t.purpose as TournamentPurpose,
    seasonId: t.season_id as string,
    championshipId: (t.championship_id as string | null) ?? null,
    stage: (t.stage as number | null) ?? null,
  };
}
