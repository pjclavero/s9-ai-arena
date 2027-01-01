/**
 * E9 · T9.2 — Handler de `update_standings`: materializa la clasificación de
 * la temporada llamando al punto de entrada REAL de E7 (updateStandings, caché
 * ≤60 s con invalidación inmediata; no se duplica).
 *
 * EQ2 · La clasificación de (temporada, modo) es el AGREGADO de todos los torneos de esa
 * temporada y modo (antes, sólo el del último torneo actualizado: P2 del EQ6, #220), con
 * la POLÍTICA del operador `STANDINGS_POLICY = official_played_not_reverted`: sólo cuentan
 * batallas oficiales, terminadas, no técnicas y no revertidas (ver `seasonTable`). Draft
 * no aporta; open/running/finished/cancelled aportan lo ya disputado; inscribirse no hace
 * aparecer a nadie a 0-0-0.
 *
 * Determinista e idempotente: no depende del orden de procesamiento. Concurrencia: dos
 * recálculos de la misma (temporada, modo) se serializan con un cerrojo consultivo de
 * transacción, y cada uno lee lo ya confirmado: el último en entrar ve todos los torneos.
 *
 * El rating es el Elo del libro mayor rating_events (T9.3), ya por temporada y modo;
 * mientras un bot no tenga eventos, su rating es el inicial (1000).
 */
import { homeTeamOf, type SidedBattle } from "../../../packages/competition/sides.js";
import type { Knex } from "knex";
import { invalidateStandingsCache, updateStandings } from "../../api/src/services/standings.js";
import {
  isTechnicalLimit,
  lockTournament,
  pairingOf,
  seriesOutcome,
  sortTable,
  tournamentChampion,
  type TableRow,
} from "./results.js";
import { reviewChampion, type ChampionStatus, type Decision } from "./champion.js";
import { applyBattleRating, revertBattleRatingInTrx, seasonRatings, INITIAL_RATING } from "./ratings.js";
import { applyScopedRatings, revertScopedRatingsInTrx } from "./scoped-ratings.js";
import type { JobRow } from "./queue.js";
import type { HandlerContext } from "./worker.js";
import { seasonAcceptsResults } from "./season.js";
import { battleCounts } from "./official-battle.js";
import { maintenanceActive } from "./maintenance.js";

export async function handleUpdateStandings(job: JobRow, ctx: HandlerContext): Promise<void> {
  const db = ctx.db;
  const tournamentId = String(job.payload.tournamentId ?? "");
  const battleId = String(job.payload.battleId ?? "");
  const t = await db("tournaments").where({ id: tournamentId }).first();
  if (!t) throw new Error(`update_standings: torneo ${tournamentId} inexistente`);

  // T9.3: rating Elo de la batalla OFICIAL (idempotente por battle_id) o, si se ha anulado, su devolución.
  if (battleId) {
    await returnAnnulledRatings(db, battleId);
    await applyBattleRating(db, battleId);
  }

  await recomputeSeasonStandings(db, t.season_id as string, t.mode as string);

  // v1x:C · Elo de versión y de equipo, al final y en su propia transacción: si falla, el Elo y la clasificación de V1
  // ya están guardados y el reintento sólo repite esto.
  if (battleId) await applyScopedRatings(db, battleId);
}

/**
 * Política de clasificación del operador (2026-11-02). La clasificación y el Elo dependen
 * de resultados OFICIALES realmente DISPUTADOS, no del estado administrativo del torneo.
 */
export const STANDINGS_POLICY = "official_played_not_reverted" as const;

/** Puntos por enfrentamiento de la clasificación de una temporada. */
export const STANDINGS_POINTS = { win: 3, draw: 1, loss: 0 } as const;
/** Y sus desempates, en orden (`sortTable`). Los dos se copian en la temporada al activarla. */
export const STANDINGS_TIEBREAKERS = ["points", "head_to_head", "score_difference", "seed"] as const;

/**
 * ¿Batalla REVERTIDA? La autoridad es la marca propia de la batalla (`battles.reverted_at`,
 * migración 018, puesta por `revertOfficialBattle`), que existe aunque la batalla aún no
 * tuviera Elo. Esta función cubre además la reversión SÓLO de Elo (`revertBattleRating`,
 * ratings.ts, sin marca): tiene eventos de rating y TODOS están revertidos. Así una batalla
 * con su Elo devuelto nunca sigue contando en V-D-E.
 */
async function revertedBattleIds(db: Knex, battleIds: string[]): Promise<Set<string>> {
  if (battleIds.length === 0) return new Set();
  const rows = (await db("rating_events")
    .whereIn("battle_id", battleIds)
    .groupBy("battle_id")
    .havingRaw("bool_and(reverted)")
    .select("battle_id")) as { battle_id: string }[];
  return new Set(rows.map((r) => r.battle_id));
}

/**
 * Tabla de (temporada, modo) según `STANDINGS_POLICY`, sin escribir. SÓLO cuentan batallas:
 *  - OFICIALES, TERMINADAS, del modo y de un torneo de esa temporada;
 *  - de torneos que no estén en `draft` (open/running/finished/cancelled sí: cancelar NO
 *    borra lo disputado);
 *  - de torneos OFICIALES: ni amistosos ni de prueba (v1x:A, `battleCounts`, el mismo criterio que los tres Elo);
 *  - que no terminaron por la salvaguarda técnica (`technical_limit`, ADR-022);
 *  - que no estén REVERTIDAS (`battles.reverted_at`; ver `revertedBattleIds`).
 * Unidad de V-D-E: el ENFRENTAMIENTO, resuelto con SUS juegos que cuentan
 * (`seriesOutcome`, el mismo criterio que el cierre del match): 3/1/0. Un bot sólo aparece
 * si tiene al menos un enfrentamiento que cuente: inscribirse no suma, y pasar ronda sin
 * rival (bye) no es un enfrentamiento disputado. La tabla es POR BOT: en un torneo de equipos
 * el emparejamiento lleva ids de EQUIPO, así que el resultado del enfrentamiento se anota, una
 * sola vez, a cada bot que lo jugó (`sidesByMatch`). La tabla por equipos es otra
 * (`leagueTable`, ficha del torneo). Orden: puntos, directos, diferencia de
 * puntuación, mejor seed de inscripción, id. Determinista e independiente del orden.
 */
export async function seasonTable(db: Knex, seasonId: string, mode: string): Promise<TableRow[]> {
  const played = (await db("battles")
    .join("tournaments", "tournaments.id", "battles.tournament_id")
    .where({
      "tournaments.season_id": seasonId,
      "battles.mode": mode,
      "battles.official": true,
      "battles.status": "finished",
    })
    .whereNot("tournaments.state", "draft")
    .whereNull("battles.reverted_at")
    .whereNotNull("battles.match_id")
    .orderBy([{ column: "battles.match_id" }, { column: "battles.game_index" }, { column: "battles.id" }])
    .select(
      "battles.id",
      "battles.match_id",
      "battles.game_index",
      // Por el nombre de la clave: así vale también antes de la migración que añade la columna.
      db.raw("to_jsonb(battles)->>'home_team' AS home_team"),
      "battles.result",
      "battles.official",
      "battles.status",
      "battles.reverted_at",
      "tournaments.format",
      "tournaments.purpose",
      "tournaments.state",
    )) as Record<string, any>[];
  const battles = played.filter((b) => battleCounts(b as never, { purpose: b.purpose, state: b.state }));
  const reverted = await revertedBattleIds(
    db,
    battles.map((b) => b.id as string),
  );
  const byMatch = new Map<string, Record<string, any>[]>();
  for (const b of battles) {
    if (reverted.has(b.id)) continue;
    const list = byMatch.get(b.match_id) ?? [];
    list.push(b);
    byMatch.set(b.match_id, list);
  }
  const teamSides = await sidesByMatch(
    db,
    [...byMatch.values()].flat().filter((b) => b.format === "teams"),
  );
  const matches = byMatch.size
    ? ((await db("matches")
        .whereIn("id", [...byMatch.keys()])
        .orderBy("id", "asc")) as Record<string, any>[])
    : [];
  // Seed = posición de inscripción en su torneo (la mejor si juega varios).
  const seeds = new Map<string, number>();
  const tids = [...new Set(matches.map((m) => m.tournament_id as string))].sort();
  for (const tid of tids) {
    const entries = (await db("entries")
      .where({ tournament_id: tid })
      .orderBy([{ column: "created_at" }, { column: "bot_id" }]) // un equipo se inscribe de una vez
      .select("bot_id")) as {
      bot_id: string;
    }[];
    entries.forEach((e, i) => seeds.set(e.bot_id, Math.min(seeds.get(e.bot_id) ?? Infinity, i + 1)));
  }
  const rows = new Map<string, TableRow>();
  const row = (id: string) => {
    let r = rows.get(id);
    if (!r) {
      r = {
        id,
        points: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        scoreDiff: 0,
        seed: seeds.get(id) ?? Number.MAX_SAFE_INTEGER,
        byes: 0,
        technical: 0,
      };
      rows.set(id, r);
    }
    return r;
  };
  const h2h = new Map<string, number>();
  for (const m of matches) {
    const p = pairingOf(m as never);
    if (p.bye || !p.home || !p.away) continue;
    // Una serie que sigue en juego (match no cerrado) no recibe el desempate por seed.
    const series = seriesOutcome(byMatch.get(m.id)!, p, { closed: m.state === "finished" });
    const sides = teamSides.get(m.id) ?? { home: new Set([p.home]), away: new Set([p.away]) };
    const diff = series.homeScore - series.awayScore;
    const add = (bots: Set<string>, rivals: Set<string>, won: boolean, scoreDiff: number) => {
      for (const id of bots) {
        const r = row(id);
        r.scoreDiff += scoreDiff;
        if (series.draw) {
          r.points += STANDINGS_POINTS.draw;
          r.draws++;
        } else if (won) {
          r.points += STANDINGS_POINTS.win;
          r.wins++;
          for (const o of rivals) h2h.set(`${id}|${o}`, (h2h.get(`${id}|${o}`) ?? 0) + 1);
        } else {
          r.losses++;
        }
      }
    };
    add(sides.home, sides.away, series.winner === p.home, diff);
    add(sides.away, sides.home, series.winner === p.away, -diff);
  }
  return sortTable(rows.values(), h2h);
}

/** Bots de cada bando (`home`/`away`) en los juegos dados, por match. */
async function sidesByMatch(
  db: Knex,
  battles: Record<string, any>[],
): Promise<Map<string, { home: Set<string>; away: Set<string> }>> {
  const out = new Map<string, { home: Set<string>; away: Set<string> }>();
  if (battles.length === 0) return out;
  const byId = new Map(battles.map((b) => [b.id as string, b]));
  const parts = (await db("participants")
    .whereIn("battle_id", [...byId.keys()])
    .orderBy([{ column: "battle_id" }, { column: "bot_id" }])
    .select("battle_id", "bot_id", "team")) as { battle_id: string; bot_id: string; team: string }[];
  for (const p of parts) {
    const b = byId.get(p.battle_id)!;
    const sides = out.get(b.match_id) ?? { home: new Set<string>(), away: new Set<string>() };
    sides[p.team === homeTeamOf(b as SidedBattle) ? "home" : "away"].add(p.bot_id);
    out.set(b.match_id, sides);
  }
  return out;
}

/**
 * Recalcula y ESCRIBE la clasificación de (temporada, modo) dentro de una transacción con
 * cerrojo consultivo por (temporada, modo). Idempotente. Una temporada CERRADA no se toca: queda como se cerró.
 */
export async function recomputeSeasonStandings(db: Knex, seasonId: string, mode: string): Promise<void> {
  await db.transaction(async (trx) => {
    if (!(await seasonAcceptsResults(trx, seasonId))) return;
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext(?))", [`standings|${seasonId}|${mode}`]);
    const table = await seasonTable(trx, seasonId, mode);
    const ratings = await seasonRatings(trx, seasonId, mode);
    await updateStandings(
      trx,
      seasonId,
      mode,
      table.map((row, i) => ({
        botId: row.id,
        rank: i + 1,
        rating: ratings.get(row.id) ?? INITIAL_RATING,
        wins: row.wins,
        losses: row.losses,
        draws: row.draws,
      })),
    );
  });
  // Tras el COMMIT: una lectura entre la invalidación interna y el commit no deja en caché
  // la tabla anterior durante 60 s.
  invalidateStandingsCache(seasonId);
}

/**
 * Recalcula las clasificaciones con torneos de EQUIPOS ya jugados: antes no se escribían y sólo
 * aparecerían al terminar otra batalla oficial del modo. Idempotente. Devuelve los modos
 * recalculados, o null si hay mantenimiento y no ha escrito nada.
 */
export async function backfillTeamStandings(db: Knex): Promise<string[] | null> {
  if (await maintenanceActive(db)) return null;
  const rows = (await db("battles")
    .join("tournaments", "tournaments.id", "battles.tournament_id")
    .where({ "tournaments.format": "teams", "battles.official": true, "battles.status": "finished" })
    .distinct("tournaments.season_id", "battles.mode")
    .orderBy([{ column: "tournaments.season_id" }, { column: "battles.mode" }])) as {
    season_id: string;
    mode: string;
  }[];
  for (const r of rows) await recomputeSeasonStandings(db, r.season_id, r.mode);
  return rows.map((r) => `${r.season_id}|${r.mode}`);
}

/** Lo intenta al arrancar y, si hay mantenimiento o falla, cada `everyMs` hasta lograrlo una vez. */
export function startTeamStandingsBackfill(
  db: Knex,
  onReport: (done: string[], err?: unknown) => void,
  everyMs = 60_000,
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const retry = () => {
    if (stopped) return;
    timer = setTimeout(tick, everyMs);
    timer.unref?.();
  };
  const tick = () => {
    backfillTeamStandings(db).then(
      (done) => (done ? onReport(done) : retry()),
      (err) => {
        onReport([], err);
        retry();
      },
    );
  };
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** Resultado de `revertOfficialBattle`. */
export type RevertOutcome =
  /** Se ha revertido ahora: marca puesta, Elo devuelto (si lo tenía) y clasificación recalculada. */
  | "reverted"
  /** Ya estaba revertida: no cambia nada (idempotente). */
  | "already_reverted"
  /** Su temporada está cerrada: no cambia nada. */
  | "season_closed"
  /** No había nada que revertir: no existe, no es oficial, no ha terminado o es técnica. */
  | "nothing_to_revert";

/**
 * Anula a efectos competitivos una batalla OFICIAL terminada, esté o no puntuada ya, dentro de la transacción de quien
 * llama: pone la marca propia `battles.reverted_at` y, si el torneo había terminado, revisa a su campeón (champion.ts).
 * Desde ahí no cuenta en ninguna tabla. Falta devolver su Elo (`returnAnnulledRatings`). No rehace ningún cruce ni toca
 * una temporada cerrada.
 *
 * Cerrojos, en este orden: el torneo (el consultivo de su cierre y su fila), la batalla y la temporada.
 */
export async function annulBattleInTrx(
  trx: Knex.Transaction,
  battleId: string,
  by: Decision,
): Promise<{ outcome: RevertOutcome; championStatus: ChampionStatus | null }> {
  const not = (outcome: RevertOutcome) => ({ outcome, championStatus: null });
  const tournamentId = (await trx("battles").where({ id: battleId }).first("tournament_id"))?.tournament_id;
  if (tournamentId) await lockTournament(trx, tournamentId);
  const t = tournamentId ? await trx("tournaments").where({ id: tournamentId }).forUpdate().first() : undefined;
  const b = await trx("battles").where({ id: battleId }).forUpdate().first();
  if (!b || !b.official || b.status !== "finished" || isTechnicalLimit(b.result)) return not("nothing_to_revert");
  if (b.reverted_at) return not("already_reverted");
  // Una oficial sin torneo puntuó en la temporada vigente entonces: la dice su apunte.
  const seasonId = (t ?? (await trx("rating_events").where({ battle_id: battleId }).first("season_id")))?.season_id;
  if (seasonId && !(await seasonAcceptsResults(trx, seasonId))) return not("season_closed");
  const champion = t?.state === "finished" ? await tournamentChampion(trx, t) : null;
  await trx("battles").where({ id: battleId }).update({ reverted_at: trx.fn.now() });
  return {
    outcome: "reverted",
    championStatus: champion ? await reviewChampion(trx, t, champion, battleId, by) : null,
  };
}

/** Devuelve los tres Elo de una batalla ya anulada. Idempotente; sobre una sin anular no hace nada. */
export async function returnAnnulledRatings(db: Knex, battleId: string): Promise<void> {
  await db.transaction(async (trx) => {
    const b = await trx("battles").where({ id: battleId }).forUpdate().first("reverted_at");
    if (!b?.reverted_at) return;
    const event = await trx("rating_events").where({ battle_id: battleId }).first("season_id");
    if (event && !(await seasonAcceptsResults(trx, event.season_id))) return;
    await revertBattleRatingInTrx(trx, battleId);
    await revertScopedRatingsInTrx(trx, battleId); // v1x:C
  });
}

/**
 * La anulación entera, de una vez: marca, campeón, Elo y clasificación. Idempotente. La web la hace en dos pasos, porque
 * la API no tiene permiso sobre el Elo: marca ella y el Elo lo devuelve el worker en `update_standings`.
 */
export async function revertOfficialBattle(
  db: Knex,
  battleId: string,
  by: Decision = { actorId: null, reason: "Anulada fuera de la web" },
): Promise<RevertOutcome> {
  const outcome = await db.transaction(async (trx) => {
    const done = await annulBattleInTrx(trx, battleId, by);
    if (done.outcome === "reverted") await returnAnnulledRatings(trx, battleId);
    return done.outcome;
  });
  if (outcome === "nothing_to_revert" || outcome === "season_closed") return outcome;
  const t = await db("battles")
    .join("tournaments", "tournaments.id", "battles.tournament_id")
    .where({ "battles.id": battleId })
    .first("tournaments.season_id", "battles.mode");
  if (t) await recomputeSeasonStandings(db, t.season_id as string, t.mode as string);
  return outcome;
}
