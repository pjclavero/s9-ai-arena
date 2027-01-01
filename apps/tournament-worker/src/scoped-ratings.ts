/**
 * v1x · Libro mayor del Elo de versión y del Elo de equipo (`scoped_ratings`, `scoped_rating_events`).
 *
 * Va aparte del Elo individual de V1: ni lee ni escribe `ratings`, y de `rating_events` sólo mira si la batalla se
 * anuló. Garantías, las mismas que en V1:
 *  - repetir el trabajo no duplica nada: clave única por batalla, ámbito y sujeto;
 *  - dos resultados a la vez no se pisan: se bloquea la batalla y después las valoraciones, siempre en el mismo orden;
 *  - anular devuelve el cambio exacto y deja el apunte marcado.
 */
import type { Knex } from "knex";
import {
  countsForOfficial,
  type CompetitionPorts,
  type RatingProfile,
  type TournamentPurpose,
} from "../../../packages/competition/contracts.js";
import { isNoSportingResultEndReason } from "./battle-end-reasons.js";
import {
  openingBase,
  profileAccepts,
  scopeDeltas,
  teamSides,
  versionSides,
  type BattleParticipant,
  type RatingBase,
  type ScopedRatingScope,
  type ScopeSide,
} from "./rating-scopes.js";
import { DEFAULT_K } from "./ratings.js";
import { resolveSeasonId } from "./season.js";

/** jsonb ya leído, o texto. */
function json<T>(v: unknown): T | null {
  if (typeof v !== "string") return (v as T) ?? null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}

/** Puerto `ratingProfile`: copia congelada del perfil de la temporada. `null` = reglas de V1. */
export const ratingProfile: CompetitionPorts<Knex>["ratingProfile"] = async (db, seasonId) => {
  const row = await db("rating_season_profiles").where({ season_id: seasonId }).first("body");
  return row ? json<RatingProfile>(row.body) : null;
};

/**
 * Cerrojo de la temporada. Quien puntúa lo toma compartido; quien le asigna un perfil, en exclusiva: así una temporada
 * no puede estrenar reglas mientras se está guardando su primer apunte.
 */
export async function lockRatingSeason(
  trx: Knex.Transaction,
  seasonId: string,
  how: "shared" | "exclusive",
): Promise<void> {
  const fn = how === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
  await trx.raw(`SELECT ${fn}(hashtext(?))`, [`rating-season|${seasonId}`]);
}

interface ScorableBattle {
  seasonId: string;
  mode: string;
  /** K del torneo (V1); un perfil de temporada manda sobre ella. */
  k: number;
  winner: string | null;
  participants: BattleParticipant[];
  /** Equipo inscrito en cada bando; `null` si no tiene identidad persistente. */
  teams: Record<string, string | null>;
}

/** Mismos filtros que `applyBattleRating` (V1), más el propósito del torneo. `null` = no puntúa. */
async function scorableBattle(trx: Knex.Transaction, battleId: string): Promise<ScorableBattle | null> {
  // Bloquea la batalla: serializa con otra aplicación y con su anulación.
  const battle = await trx("battles").where({ id: battleId }).forUpdate().first();
  if (!battle || battle.status !== "finished" || battle.reverted_at) return null;
  const result = json<{ endReason?: string; winner?: string | null }>(battle.result);
  if (isNoSportingResultEndReason(result?.endReason)) return null;

  const tournament = battle.tournament_id ? await trx("tournaments").where({ id: battle.tournament_id }).first() : null;
  const counts = countsForOfficial({
    // Sin la columna (o sin torneo) es `official`: así puntúan los torneos anteriores.
    purpose: (tournament?.purpose as TournamentPurpose | undefined) ?? "official",
    battleOfficial: battle.official === true,
    tournamentState: (tournament?.state as string | undefined) ?? "none",
  });
  if (!counts) return null;

  const match = battle.match_id ? await trx("matches").where({ id: battle.match_id }).first("pairing") : null;
  const pairing = json<{ bye?: boolean; home?: string | null; away?: string | null }>(match?.pairing);
  if (pairing?.bye === true) return null;

  // Anulación sólo del Elo individual (`revertBattleRating`), sin marca en la batalla: aquí tampoco puntúa.
  const v1 = await trx("rating_events").where({ battle_id: battleId }).select("reverted");
  if (v1.length > 0 && v1.every((e) => e.reverted)) return null;

  const rows = await trx("participants")
    .where({ battle_id: battleId })
    .orderBy("bot_id")
    .select("bot_id", "version", "team", "outcome");
  if (rows.length < 2) return null;

  const teams: Record<string, string | null> = { A: null, B: null };
  if (tournament?.format === "teams" && pairing?.home && pairing.away) {
    // Identidad persistente = el equipo con el que se INSCRIBIÓ, no el equipo actual de cada bot.
    const entered = new Set(
      (
        await trx("entries")
          .where({ tournament_id: tournament.id })
          .whereIn("team_id", [pairing.home, pairing.away])
          .distinct("team_id")
      ).map((e) => e.team_id as string),
    );
    // Juego impar: el local es el bando A (T9.4).
    const homeSide = battle.game_index % 2 === 1 ? "A" : "B";
    teams[homeSide] = entered.has(pairing.home) ? pairing.home : null;
    teams[homeSide === "A" ? "B" : "A"] = entered.has(pairing.away) ? pairing.away : null;
  }
  return {
    seasonId: resolveSeasonId(tournament?.season_id),
    mode: battle.mode as string,
    k: (tournament?.elo_k as number | undefined) ?? DEFAULT_K,
    winner: result?.winner ?? null,
    participants: rows.map((p) => ({
      botId: p.bot_id as string,
      version: p.version as number,
      side: p.team as string,
      score: p.outcome === "win" ? 1 : p.outcome === "draw" ? 0.5 : 0,
    })),
    teams,
  };
}

interface SubjectKey {
  scope: ScopedRatingScope;
  subject_id: string;
  season_id: string;
  mode: string;
}

/** Abre la valoración si es la primera vez y la bloquea. Devuelve la vigente. */
async function lockSubject(
  trx: Knex.Transaction,
  s: ScopeSide,
  key: SubjectKey,
  profile: RatingProfile | null,
): Promise<number> {
  const locked = () => trx("scoped_ratings").where(key).forUpdate().first("rating");
  const existing = await locked();
  if (existing) return Number(existing.rating);
  const from = profile && profile.carry.policy !== "reset" ? profile.carry.fromSeasonId : undefined;
  const previous = from
    ? await trx("scoped_ratings")
        .where({ ...key, season_id: from })
        .first("rating")
    : undefined;
  const base: RatingBase = openingBase(profile, previous ? Number(previous.rating) : null);
  await trx("scoped_ratings")
    .insert({
      ...key,
      bot_id: s.bot?.botId ?? null,
      bot_version: s.bot?.version ?? null,
      team_id: s.teamId,
      base: base.base,
      base_policy: base.policy,
      base_season_id: base.fromSeasonId,
      base_inherited: base.inherited,
      rating: base.base,
    })
    // Otra batalla simultánea pudo abrirla antes: se espera a la suya y se lee.
    .onConflict(["scope", "subject_id", "season_id", "mode"])
    .ignore();
  return Number((await locked())!.rating);
}

/** Orden fijo de cerrojos: dos batallas con sujetos en común no se interbloquean, tampoco con una anulación. */
function inLockOrder<T>(list: T[], of: (x: T) => { scope: string; subjectId: string }): T[] {
  const text = (x: T) => `${of(x).scope}|${of(x).subjectId}`;
  return [...list].sort((a, b) => (text(a) < text(b) ? -1 : 1));
}

/** Apunta la batalla en los dos ámbitos. Devuelve cuántos apuntes nuevos hay en cada uno (0 y 0 = no cambia nada). */
export async function applyScopedRatings(db: Knex, battleId: string): Promise<Record<ScopedRatingScope, number>> {
  const none = { bot_version: 0, team: 0 };
  return db.transaction(async (trx) => {
    const b = await scorableBattle(trx, battleId);
    if (!b) return none;
    if (await trx("scoped_rating_events").where({ battle_id: battleId }).first("id")) return none;
    await lockRatingSeason(trx, b.seasonId, "shared");
    const profile = await ratingProfile(trx, b.seasonId);
    if (!profileAccepts(profile, b.mode, b.participants)) return none;
    const k = profile?.k ?? b.k;

    const versions = versionSides(b.participants);
    const teams = teamSides(b.participants, b.teams, b.winner);
    const keyOf = (s: ScopeSide): SubjectKey => ({
      scope: s.scope,
      subject_id: s.subjectId,
      season_id: b.seasonId,
      mode: b.mode,
    });
    const current = new Map<string, number>();
    for (const s of inLockOrder([...versions, ...teams], (x) => x)) {
      current.set(s.subjectId, await lockSubject(trx, s, keyOf(s), profile));
    }
    for (const sides of [versions, teams]) {
      const deltas = scopeDeltas(sides, current, k);
      for (const s of sides) {
        const before = current.get(s.subjectId)!;
        const delta = deltas.get(s.subjectId)!;
        await trx("scoped_rating_events").insert({
          ...keyOf(s),
          battle_id: battleId,
          bot_id: s.bot?.botId ?? null,
          bot_version: s.bot?.version ?? null,
          team_id: s.teamId,
          members: s.members ? JSON.stringify(s.members) : null,
          score: s.score,
          k,
          rating_before: before,
          delta,
          rating_after: before + delta,
        });
        await moveSubject(trx, keyOf(s), delta, s.score, 1);
      }
    }
    return { bot_version: versions.length, team: teams.length };
  });
}

/** Suma (o devuelve, con `sign` −1) un apunte a la valoración vigente, ya bloqueada. */
async function moveSubject(
  trx: Knex.Transaction,
  key: SubjectKey,
  delta: number,
  score: number,
  sign: 1 | -1,
): Promise<void> {
  await trx("scoped_ratings")
    .where(key)
    .update({
      rating: trx.raw("rating + ?", [sign * delta]),
      wins: trx.raw("wins + ?", [score === 1 ? sign : 0]),
      losses: trx.raw("losses + ?", [score === 0 ? sign : 0]),
      draws: trx.raw("draws + ?", [score === 0.5 ? sign : 0]),
      updated_at: trx.fn.now(),
    });
}

/** Devuelve los dos ámbitos de una batalla anulada. Repetirlo no cambia nada. Lo llama `revertOfficialBattle`. */
export async function revertScopedRatingsInTrx(trx: Knex.Transaction, battleId: string): Promise<number> {
  const events = await trx("scoped_rating_events").where({ battle_id: battleId, reverted: false }).forUpdate();
  for (const e of inLockOrder(events, (x) => ({ scope: x.scope, subjectId: x.subject_id }))) {
    const key = { scope: e.scope, subject_id: e.subject_id, season_id: e.season_id, mode: e.mode };
    await moveSubject(trx, key, Number(e.delta), Number(e.score), -1);
    await trx("scoped_rating_events").where({ id: e.id }).update({ reverted: true });
  }
  return events.length;
}
