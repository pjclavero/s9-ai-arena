/**
 * v1x:B · La plantilla «V1» da EXACTAMENTE la tabla que calcula el código de V1 (`leagueTable`), con torneos al azar
 * generados por los formatos de verdad: empates, series, descansos, partidas fallidas, anuladas y límites técnicos.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { Knex } from "knex";
import { V1_RULES } from "../../../packages/competition/templates.js";
import { computeTournamentTable, toTournamentMatches } from "./match-outcomes.js";
import { generateInitialSchedule, generateTeams, type Pairing } from "./formats.js";
import { leagueTable, seriesOutcome, swissStandings, tournamentChampion } from "./results.js";

type Row = Record<string, any>;

/** Knex de mentira con lo justo que usan `leagueTable` y el cargador: filtra por igualdad y conserva el orden. */
function fakeDb(tables: Record<string, Row[]>): Knex {
  const query = (rows: Row[]) => {
    const q: Row = {
      where: (w: Row) => query(rows.filter((r) => Object.entries(w).every(([k, v]) => r[k] === v))),
      whereNotNull: (k: string) => query(rows.filter((r) => r[k] !== null)),
      join: () => q,
      orderBy: () => q,
      select: () => q,
      first: () => Promise.resolve(rows[0]),
      then: (ok: (r: Row[]) => unknown, ko: (e: unknown) => unknown) => Promise.resolve(rows).then(ok, ko),
    };
    return q;
  };
  return Object.assign((t: string) => query(tables[t] ?? []), { raw: (s: string) => s }) as unknown as Knex;
}

interface Game {
  kind: "ok" | "failed" | "technical";
  /** Anulada después de cerrarse el enfrentamiento. */
  reverted: boolean;
  a: number;
  b: number;
}
const game = fc.record<Game>({
  kind: fc.constantFrom("ok", "ok", "ok", "ok", "failed", "technical"),
  reverted: fc.constantFrom(false, false, false, true),
  a: fc.integer({ min: 0, max: 2 }),
  b: fc.integer({ min: 0, max: 2 }),
});

const T = "t1";
/** Filas como las deja el worker: el ganador sale de `seriesOutcome`, y sin ninguna partida válida queda `failed`. */
function tablesOf(format: string, pairings: Pairing[], ids: string[], series: Game[][]): Record<string, Row[]> {
  const teams = format === "teams";
  const matches: Row[] = [];
  const battles: Row[] = [];
  pairings.forEach((p, i) => {
    const id = `m${String(i).padStart(3, "0")}`;
    const games = p.bye
      ? []
      : series[i % series.length]!.map((g, k) => ({
          id: `${id}-${k}`,
          tournament_id: T,
          match_id: id,
          game_index: k + 1,
          status: g.kind === "failed" ? "failed" : "finished",
          finished_at: new Date(1_800_000_000_000 + i * 1000),
          result:
            g.kind === "failed"
              ? null
              : {
                  winner: g.kind === "technical" ? null : g.a === g.b ? "draw" : g.a > g.b ? "A" : "B",
                  score: { A: g.a, B: g.b },
                  ...(g.kind === "technical" ? { endReason: "technical_limit" } : {}),
                },
        }));
    const failed = !p.bye && series[i % series.length]!.every((g) => g.kind !== "ok");
    const winner = p.bye ? p.home : failed ? null : seriesOutcome(games, p).winner;
    battles.push(
      ...games.map((b, k) => ({ ...b, reverted_at: series[i % series.length]![k]!.reverted ? new Date() : null })),
    );
    matches.push({
      id,
      tournament_id: T,
      round: p.round,
      state: failed ? "failed" : "finished",
      final: false,
      pairing: p,
      winner_bot_id: teams ? null : winner,
      winner_team_id: teams ? winner : null,
      created_at: new Date(1_800_000_000_000),
    });
  });
  const entries = ids.map((x) => ({ tournament_id: T, bot_id: `bot-${x}`, team_id: x }));
  return { matches, battles, entries: teams ? entries : entries.map((e) => ({ ...e, bot_id: e.team_id })) };
}

describe("plantilla V1 frente al código de V1", () => {
  const formats = ["league", "round_robin", "swiss", "teams"] as const;
  it.each(formats)("%s: misma tabla, fila a fila, en torneos al azar", async (format) => {
    let ties = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 7 }),
        fc.array(fc.array(game, { minLength: 1, maxLength: 3 }), { minLength: 3, maxLength: 20 }),
        async (n, series) => {
          const ids = Array.from({ length: n }, (_, i) => `p${(i * 5) % 7}`);
          const entrants = ids.map((id, i) => ({ id, seed: i + 1 }));
          const pairings =
            format === "teams"
              ? generateTeams(ids.map((teamId) => ({ teamId, roster: [] })))
              : generateInitialSchedule(format, entrants);
          const db = fakeDb(tablesOf(format, pairings, ids, series));
          const v1 = await leagueTable(db, T, format === "teams");
          const mine = await computeTournamentTable(db, { id: T, format, state: "finished" }, V1_RULES);
          expect(
            mine.rows.map((r) => ({
              id: r.participant.kind === "team" ? r.participant.teamId : r.participant.botId,
              points: r.total,
              wins: r.wins,
              losses: r.losses,
              draws: r.draws,
              scoreDiff: r.scoreDiff,
              seed: r.seed,
              byes: r.byes,
              technical: r.technical,
            })),
          ).toEqual(v1);
          expect(mine.rows.map((r) => r.rank)).toEqual(v1.map((_, i) => i + 1));
          // El campeón de V1: el primero, si ha jugado algo.
          const top = v1[0]!;
          const champion = top.wins + top.draws + top.losses > 0 ? top.id : null;
          const c = mine.champion;
          expect(c && (c.kind === "team" ? c.teamId : c.botId)).toBe(champion);
          for (const r of mine.rows) expect(r.contributions.reduce((s, x) => s + x.multiplied, 0)).toBe(r.total);
          if (new Set(v1.map((r) => r.points)).size < v1.length) ties++;
        },
      ),
      { numRuns: 300 },
    );
    // Sin empates a puntos, esto no probaría el desempate.
    expect(ties).toBeGreaterThan(30);
  });
});

describe("de las filas a los enfrentamientos", () => {
  const m = (extra: Row) => ({
    id: "m1",
    round: 1,
    state: "finished",
    final: false,
    created_at: "2027-01-01T00:00:00Z",
    winner_bot_id: null,
    pairing: { slot: "W1M1", round: 1, bracket: "winners", home: "x", away: "y" },
    ...extra,
  });
  const t = { id: T, format: "single_elimination" };

  it("lo que sigue en juego no cuenta", () => {
    expect(toTournamentMatches(t, [m({ state: "scheduled" }), m({ state: "running" })], [])).toEqual([]);
  });

  it("un cruce fallido no tiene ganador, pero se sabe quién siguió", () => {
    const [x] = toTournamentMatches(t, [m({ state: "failed", winner_bot_id: "x" })], []);
    expect(x).toMatchObject({ advances: "home", outcome: { kind: "no_result", winner: null } });
  });

  it("la segunda gran final que no hizo falta jugar es una formalidad", () => {
    const [x] = toTournamentMatches(t, [m({ winner_bot_id: "x", final: true })], []);
    expect(x).toMatchObject({ formality: true, final: true, outcome: { winner: "home" } });
  });

  it("el local es el que guardó la batalla; sin dato, la paridad", () => {
    const score = (home_team?: string | null) => {
      const b = { id: "b1", match_id: "m1", game_index: 1, status: "finished", home_team };
      const [x] = toTournamentMatches(
        t,
        [m({ winner_bot_id: "x" })],
        [{ ...b, result: { winner: "B", score: { A: 1, B: 4 } } }],
        new Map([["b1", [{ botId: "x", team: "B", stats: { kills: 4 } }]]]),
      );
      return [x!.outcome.scoreHome, x!.outcome.scoreAway, x!.outcome.objectives![0]!.count];
    };
    expect(score("B")).toEqual([4, 1, 4]);
    for (const none of [undefined, null]) expect(score(none)).toEqual([1, 4, 0]);
  });

  const at = "2027-01-02T00:00:00Z";
  const g = (i: number, winner: string, reverted_at: string | null = null) => ({
    id: `b${i}`,
    tournament_id: T,
    match_id: "m1",
    game_index: i,
    status: "finished",
    reverted_at,
    result: { winner, score: { A: winner === "A" ? 1 : 0, B: winner === "B" ? 1 : 0 } },
  });

  it("anuladas: decide el resto de la serie y se recuerda quién siguió; sin ninguna válida, sin resultado", () => {
    // x ganó la serie 2-1; anuladas sus dos victorias, queda la de y.
    const match = [m({ winner_bot_id: "x" })];
    const [x] = toTournamentMatches(t, match, [g(1, "A", at), g(2, "A"), g(3, "A", at)]);
    expect(x).toMatchObject({ advances: "home", outcome: { winner: "away", scoreHome: 0, scoreAway: 1 } });
    const [none] = toTournamentMatches(t, match, [g(1, "A", at)]);
    expect(none).toMatchObject({ advances: "home", outcome: { kind: "no_result", winner: null } });
  });

  it("anuladas: la tabla sin plantilla y los emparejamientos del suizo tampoco las cuentan", async () => {
    const tables = (battles: Row[]) =>
      fakeDb({
        matches: [
          m({ tournament_id: T, winner_bot_id: "x", pairing: { round: 1, bracket: "main", home: "x", away: "y" } }),
        ],
        battles,
        entries: ["x", "y"].map((bot_id) => ({ tournament_id: T, bot_id, team_id: null })),
      });
    const points = async (battles: Row[]) => {
      const db = tables(battles);
      const league = (await leagueTable(db, T, false)).sort((a, b) => a.seed - b.seed);
      const swiss = (await swissStandings(db, T)).standings.sort((a, b) => a.seed - b.seed);
      return [league.map((r) => r.points), swiss.map((r) => r.points), league.map((r) => r.technical)];
    };
    expect(await points([g(1, "A")])).toEqual([
      [3, 0],
      [3, 0],
      [0, 0],
    ]);
    expect(await points([g(1, "A", at), g(2, "A")])).toEqual([
      [0, 3],
      [0, 3],
      [0, 0],
    ]);
    expect(await points([g(1, "A", at)])).toEqual([
      [0, 0],
      [0, 0],
      [1, 1],
    ]);
  });

  it("doble eliminación: la segunda final sin jugar sólo vale mientras el invicto siga ganando la primera", async () => {
    const final = (id: string, round: number, extra: Row = {}) =>
      m({
        id,
        tournament_id: T,
        round,
        slot: id,
        winner_bot_id: "x",
        pairing: { slot: id, round, bracket: "grand_final", home: "x", away: "y" },
        ...extra,
      });
    const gf2: Row = final("GF2", 4, { final: true });
    gf2.pairing.conditionalOn = "W1M1";
    const matches = [final("GF", 3), gf2];
    const gf = (i: number, winner: string, annulled = false) => ({
      ...g(i, winner, annulled ? at : null),
      match_id: "GF",
    });
    const check = async (battles: Row[]) => {
      const db = fakeDb({
        matches,
        battles,
        entries: ["x", "y"].map((bot_id) => ({ tournament_id: T, bot_id, team_id: null })),
      });
      const of = { id: T, format: "double_elimination", state: "finished" };
      const champion = await tournamentChampion(db, { ...of, champion_bot_id: "x", champion_team_id: null });
      const table = await computeTournamentTable(db, of, V1_RULES);
      const points = (await leagueTable(db, T, false)).sort((a, b) => a.seed - b.seed).map((r) => r.points);
      return [champion.computed, champion.differs, table.champion, table.rows.map((r) => r.rank), points];
    };
    expect(await check([gf(1, "A")])).toEqual(["x", false, { kind: "bot", botId: "x" }, [1, 2], [6, 0]]);
    // Anulada la primera, nadie ha ganado la final.
    expect(await check([gf(1, "A", true)])).toEqual([null, true, null, [2, 2], [0, 0]]);
    // Con lo que queda la gana el otro: habría que jugar la segunda, así que tampoco hay campeón.
    expect(await check([gf(1, "A", true), gf(2, "A")])).toEqual([null, true, null, [2, 2], [0, 3]]);
    // Si la segunda se jugó, decide ella.
    const played = [gf(1, "A", true), { ...g(3, "A"), match_id: "GF2" }];
    expect((await check(played)).slice(0, 2)).toEqual(["x", false]);
  });

  it("anuladas: una serie a medias sigue con los juegos que valen", () => {
    const p = { slot: "W1M1", round: 1, bracket: "winners", home: "x", away: "y" } as Pairing;
    const open = (...battles: Row[]) => seriesOutcome(battles, p, { closed: false });
    expect(open(g(1, "A", at), g(2, "A"))).toMatchObject({ winner: "y", homeScore: 0, awayScore: 1 });
    // Sin ninguno válido todavía, empate: el desempate por cabeza de serie es de una serie cerrada.
    expect(open(g(1, "A", at))).toMatchObject({ winner: null, draw: true, homeScore: 0, awayScore: 0 });
  });

  it("bajas, supervivientes y descalificados van al lado correcto también en la vuelta", () => {
    const battle = (i: number, result: Row) => ({
      id: `b${i}`,
      match_id: "m1",
      game_index: i,
      status: "finished",
      result,
    });
    const detail = new Map([
      [
        "b1",
        [
          { botId: "x", team: "A", stats: { kills: 2, aliveAtEnd: true } },
          { botId: "y", team: "B", stats: { kills: 1, aliveAtEnd: false } },
        ],
      ],
      [
        "b2",
        [
          { botId: "x", team: "B", stats: { kills: 3, aliveAtEnd: true } },
          { botId: "y", team: "A", stats: null },
        ],
      ],
    ]);
    const [x] = toTournamentMatches(
      t,
      [m({ winner_bot_id: "x" })],
      [
        battle(1, { winner: "A", score: { A: 2, B: 1 }, disqualified: [] }),
        battle(2, { winner: "B", score: { A: 0, B: 3 }, disqualified: ["y"] }),
      ],
      detail,
    );
    expect(x!.outcome).toMatchObject({ scoreHome: 5, scoreAway: 1, winner: "home" });
    expect(x!.disqualified).toEqual({ home: 0, away: 1 });
    expect(x!.outcome.objectives).toEqual([
      { side: "home", objective: "enemy_kills", count: 5 },
      { side: "home", objective: "survivors", count: 2 },
      { side: "away", objective: "enemy_kills", count: 1 },
      { side: "away", objective: "survivors", count: 0 },
    ]);
  });
});
