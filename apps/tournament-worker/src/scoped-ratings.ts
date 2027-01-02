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
import type { CompetitionPorts, RatingProfile } from "../../../packages/competition/contracts.js";
import { homeTeamOf, type SidedBattle } from "../../../packages/competition/sides.js";
import { lockScorableBattle, type ScorableBattle } from "./official-battle.js";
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

interface BattleDetail {
  seasonId: string;
  mode: string;
  /** K del torneo (V1); un perfil de temporada manda sobre ella. */
  k: number;
  winner: string | null;
  participants: BattleParticipant[];
  /** Equipo inscrito en cada bando; `null` si no tiene identidad persistente. */
  teams: Record<string, string | null>;
}

/** Bandos, equipos y resultado de una batalla que puntúa (lo decide `official-battle.ts`, como en el individual). */
async function battleDetail(
  trx: Knex.Transaction,
  { battle, tournament, pairing, result, seasonId }: ScorableBattle,
): Promise<BattleDetail | null> {
  const battleId = battle.id as string;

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
    const homeSide = homeTeamOf(battle as SidedBattle);
    teams[homeSide] = entered.has(pairing.home) ? pairing.home : null;
    teams[homeSide === "A" ? "B" : "A"] = entered.has(pairing.away) ? pairing.away : null;
  }
  return {
    seasonId,
    mode: battle.mode as string,
    k: (tournament?.elo_k as number | undefined) ?? DEFAULT_K,
    winner: (result?.winner as string | null | undefined) ?? null,
    participants: rows.map((p) => ({
      botId: p.bot_id as string,
      version: p.version as number,
      side: p.team as string,
      score: p.outcome === "win" ? 1 : p.outcome === "draw" ? 0.5 : 0,
    })),
    teams,
  };
}

/** Sujetos que mueve una batalla en cada ámbito. `null`: el perfil de su temporada la deja fuera. */
function sidesOf(b: BattleDetail, profile: RatingProfile | null): Record<ScopedRatingScope, ScopeSide[]> | null {
  if (!profileAccepts(profile, b.mode, b.participants)) return null;
  return { bot_version: versionSides(b.participants), team: teamSides(b.participants, b.teams, b.winner) };
}

/** Lo mismo, sin escribir ni bloquear nada: para saber si a una batalla le falta su apunte (`rating-compare.ts`). */
export async function expectedScopes(
  trx: Knex.Transaction,
  battle: ScorableBattle,
  profile: RatingProfile | null,
): Promise<Record<ScopedRatingScope, boolean> | null> {
  const detail = await battleDetail(trx, battle);
  const sides = detail && sidesOf(detail, profile);
  return sides && { bot_version: sides.bot_version.length > 0, team: sides.team.length > 0 };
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
    const official = await lockScorableBattle(trx, battleId);
    const b = official && (await battleDetail(trx, official));
    if (!b) return none;
    if (await trx("scoped_rating_events").where({ battle_id: battleId }).first("id")) return none;
    await lockRatingSeason(trx, b.seasonId, "shared");
    const profile = await ratingProfile(trx, b.seasonId);
    const subjects = sidesOf(b, profile);
    if (!subjects) return none;
    const k = profile?.k ?? b.k;

    const { bot_version: versions, team: teams } = subjects;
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

/** Devuelve los dos ámbitos de una batalla anulada. Repetirlo no cambia nada. Lo llama `revertScorableBattle`. */
export async function revertScopedRatingsInTrx(trx: Knex.Transaction, battleId: string): Promise<number> {
  const events = await trx("scoped_rating_events").where({ battle_id: battleId, reverted: false }).forUpdate();
  for (const e of inLockOrder(events, (x) => ({ scope: x.scope, subjectId: x.subject_id }))) {
    const key = { scope: e.scope, subject_id: e.subject_id, season_id: e.season_id, mode: e.mode };
    await moveSubject(trx, key, Number(e.delta), Number(e.score), -1);
    await trx("scoped_rating_events").where({ id: e.id }).update({ reverted: true });
  }
  return events.length;
}
