/**
 * v1x:B · De las filas de un torneo (matches y battles) a sus `MatchOutcome`. ÚNICO sitio que lo hace para
 * los puntos. El Elo no pasa por aquí: va por batalla, no por enfrentamiento (`official-battle.ts`).
 *
 * Mismas reglas que `leagueTableDetailed`, y con la misma función (`countedInTournament`): las partidas `failed`, las anuladas
 * y las que no tienen resultado deportivo no cuentan, y un descanso no es una victoria.
 */
import type { Knex } from "knex";
import type { MatchOutcome, ParticipantRef, ScoringRules } from "../../../packages/competition/contracts.js";
import {
  scoreTournament,
  type CompetitionFormat,
  type Competitor,
  type TournamentMatch,
  type TournamentTable,
} from "../../../packages/competition/scoring.js";
import { homeTeamOf, type SidedBattle } from "../../../packages/competition/sides.js";
import { addBotToTeam, emptyTeamStats } from "../../replay-service/src/team-stats.js";
import { countedInTournament, isTechnicalLimit, pairingOf } from "./results.js";

type Row = Record<string, any>;

/** Por partida: bando (`A`/`B`) de cada bot y sus estadísticas, si ya se calcularon. */
export type BattleDetail = Map<string, { botId: string; team: string; stats: Row | null }[]>;

const parsed = (x: unknown): Row => (typeof x === "string" ? JSON.parse(x) : x) ?? {};

/** Enfrentamientos CERRADOS de un torneo. Puro. Sin `detail` no hay objetivos ni descalificados por bando. */
export function toTournamentMatches(
  tournament: { id: string; format: string },
  matches: Row[],
  battles: Row[],
  detail: BattleDetail = new Map(),
): TournamentMatch[] {
  const ref = (id: string): ParticipantRef =>
    tournament.format === "teams" ? { kind: "team", teamId: id } : { kind: "bot", botId: id };
  const byMatch = new Map<string, Row[]>();
  for (const b of battles) byMatch.set(b.match_id, [...(byMatch.get(b.match_id) ?? []), b]);

  const out: TournamentMatch[] = [];
  for (const m of matches) {
    if (m.state !== "finished" && m.state !== "failed") continue;
    const p = pairingOf(m as never);
    const all = byMatch.get(m.id) ?? [];
    const ends = all.map((b) => b.finished_at).filter(Boolean);
    const finishedAt = new Date(
      ends.length ? Math.max(...ends.map((d) => new Date(d).getTime())) : m.created_at,
    ).toISOString();
    const base = { matchId: m.id as string, tournamentId: tournament.id, scoreHome: 0, scoreAway: 0, finishedAt };
    const where = { round: m.round as number, bracket: p.bracket ?? "main", final: m.final === true };

    if (p.bye || !p.home || !p.away) {
      const alone = p.home ?? p.away;
      // En un cuadro, un cruce sin nadie (descansos en cascada) no es de nadie.
      if (alone) out.push({ ...where, outcome: { ...base, kind: "bye", home: ref(alone), away: null, winner: null } });
      continue;
    }
    const sides = { home: ref(p.home), away: ref(p.away) };
    const sideOf = (id: string | null) => (id === p.home ? "home" : id === p.away ? "away" : null);
    const isTeams = tournament.format === "teams";
    const closedWith = sideOf(isTeams ? m.winner_team_id : m.winner_bot_id);
    const counted = countedInTournament(m as never, matches as never, byMatch, isTeams);
    const { games, annulled } = counted;
    if (counted.noResult) {
      out.push({ ...where, advances: closedWith, outcome: { ...base, ...sides, kind: "no_result", winner: null } });
      continue;
    }
    const winner = sideOf(counted.winner);
    const outcome: MatchOutcome = { ...base, ...sides, kind: winner ? "decided" : "draw", winner };
    const disqualified = { home: 0, away: 0 };
    const objectives = { home: emptyTeamStats("home", 0), away: emptyTeamStats("away", 0) };
    for (const b of games) {
      const result = parsed(b.result);
      if (isTechnicalLimit(result)) continue;
      const team = homeTeamOf(b as SidedBattle) === "A" ? { home: "A", away: "B" } : { home: "B", away: "A" };
      outcome.scoreHome += Number(result.score?.[team.home] ?? 0);
      outcome.scoreAway += Number(result.score?.[team.away] ?? 0);
      const expelled: unknown[] = Array.isArray(result.disqualified) ? result.disqualified : [];
      for (const bot of detail.get(b.id) ?? []) {
        const side = bot.team === team.home ? "home" : "away";
        if (expelled.includes(bot.botId)) disqualified[side]++;
        if (bot.stats) addBotToTeam(objectives[side], bot.stats);
      }
    }
    if (detail.size > 0) {
      outcome.objectives = (["home", "away"] as const).flatMap((side) => [
        { side, objective: "enemy_kills", count: objectives[side].kills },
        { side, objective: "survivors", count: objectives[side].survivors },
      ]);
    }
    const formality = all.length === 0 && where.bracket !== "main";
    out.push({
      ...where,
      outcome,
      disqualified,
      ...(annulled ? { advances: closedWith } : {}),
      ...(formality ? { formality } : {}),
    });
  }
  return out;
}

/** Lee los enfrentamientos cerrados de un torneo. `detail` añade objetivos y descalificados. */
export async function loadTournamentMatches(
  db: Knex,
  tournament: { id: string; format: string },
  o: { detail?: boolean } = {},
): Promise<{ matches: TournamentMatch[]; battlesWithoutStats: number }> {
  const matches = (await db("matches").where({ tournament_id: tournament.id })) as Row[];
  const battles = (await db("battles").where({ tournament_id: tournament.id }).whereNotNull("match_id")) as Row[];
  const detail: BattleDetail = new Map();
  let battlesWithoutStats = 0;
  if (o.detail && battles.length > 0) {
    const rows = (await db("participants")
      .leftJoin("battle_stats", function () {
        this.on("battle_stats.battle_id", "participants.battle_id").on("battle_stats.bot_id", "participants.bot_id");
      })
      .whereIn(
        "participants.battle_id",
        battles.map((b) => b.id),
      )
      .select("participants.battle_id", "participants.bot_id", "participants.team", "battle_stats.stats")) as Row[];
    for (const r of rows) {
      const list = detail.get(r.battle_id) ?? [];
      list.push({ botId: r.bot_id, team: r.team, stats: r.stats ? parsed(r.stats) : null });
      detail.set(r.battle_id, list);
    }
    // Una incomparecencia no tiene replay ni estadísticas; una batalla jugada sí, aunque lleguen un poco después.
    battlesWithoutStats = battles.filter(
      (b) =>
        b.status === "finished" &&
        b.replay_ref &&
        !b.reverted_at &&
        !isTechnicalLimit(b.result) &&
        (detail.get(b.id) ?? []).every((x) => x.stats === null),
    ).length;
  }
  return { matches: toTournamentMatches(tournament, matches, battles, detail), battlesWithoutStats };
}

/** Inscritos (bots o equipos) con su cabeza de serie: el orden de inscripción, como en V1. */
export async function loadCompetitors(db: Knex, tournament: { id: string; format: string }): Promise<Competitor[]> {
  const entries = (await db("entries")
    .join("bots", "bots.id", "entries.bot_id")
    .where({ tournament_id: tournament.id })
    .orderBy("entries.created_at", "asc")
    .select("entries.bot_id", db.raw("COALESCE(entries.team_id, bots.team_id) AS team_id"))) as Row[];
  const teams = tournament.format === "teams";
  const ids = [...new Set(entries.map((e) => (teams ? e.team_id : e.bot_id) as string | null))];
  return ids.flatMap((id, i) =>
    id === null ? [] : [{ seed: i + 1, ref: teams ? { kind: "team", teamId: id } : { kind: "bot", botId: id } }],
  );
}

/** Tabla de un torneo con las reglas dadas, calculada en el momento. */
export async function computeTournamentTable(
  db: Knex,
  tournament: { id: string; format: string; state: string },
  rules: ScoringRules,
): Promise<TournamentTable & { battlesWithoutStats: number }> {
  const detail = rules.bonuses.length > 0 || rules.penalties.length > 0;
  const { matches, battlesWithoutStats } = await loadTournamentMatches(db, tournament, { detail });
  const table = scoreTournament({
    format: tournament.format as CompetitionFormat,
    competitors: await loadCompetitors(db, tournament),
    matches,
    rules,
    finished: tournament.state === "finished",
  });
  return { ...table, battlesWithoutStats: rules.bonuses.length > 0 ? battlesWithoutStats : 0 };
}
