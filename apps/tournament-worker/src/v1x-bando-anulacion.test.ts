/**
 * Equipo G · Bando local y anulación, contra PostgreSQL con los roles de la API y del worker.
 *  [V1X_BANDO]        el local puede jugar en cualquiera de los dos bandos: puntos, serie, tabla, clasificación, objetivos
 *                     y los tres Elo dan lo mismo, y recalcular no duplica.
 *  [V1X_EQUIVALENTE]  anular una batalla deja lo mismo que si no hubiera tenido resultado. El Elo devuelve el cambio exacto
 *                     de esa batalla y no rehace las posteriores (docs/technical/rating-scopes.md).
 * El reparto de bandos se fija en la base; el motor es de mentira, para que el marcador sea el que dice cada caso.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Express } from "express";
import type { Knex } from "knex";
import request from "supertest";
import { createApp } from "../../api/src/app.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "../../api/src/db/seeds/dev.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { sideResults } from "../../web/src/battle-result.js";
import { makeRunBattleHandler } from "./battle-runner.js";
import { handleProcessResult, leagueTable, settleFailedBattle } from "./results.js";
import { handleGenerateSchedule } from "./scheduler.js";
import { handleUpdateStandings, revertOfficialBattle } from "./standings.js";
import { createPublishedBot, registerSeason } from "./testing/fixtures.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
type Side = "A" | "B";
/** Puntos del local y del visitante en un juego. */
type Score = [number, number];
interface Team {
  id: string;
  bots: string[];
  captain: string;
}

let h: TestDbHandle;
let app: Express;
let worker: Knex;
let organizer: string;
let admin: string;
let teams: Team[];
let n = 0;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  worker = await h.as("s9_worker");
  app = createApp({ db: await h.as("s9_api") });
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  admin = await tokenFor(h.db, DEV_USERS.admin);
  teams = [];
  for (const name of ["ana", "blas", "ciro"]) {
    const first = await createPublishedBot(h.db, `${name}-0`);
    const { ownerId } = first;
    const bots = [first.botId];
    for (let i = 1; i < 4; i++) bots.push((await createPublishedBot(h.db, `${name}-${i}`, { ownerId })).botId);
    const [{ id }] = await h.db("teams").insert({ name, captain_id: ownerId }).returning("id");
    await h.db("team_members").insert({ team_id: id, user_id: ownerId, role: "captain" });
    await h.db("bots").whereIn("id", bots).update({ team_id: id });
    await h.db("user_roles").insert({ user_id: ownerId, role: "team_captain" });
    teams.push({ id, bots, captain: await tokenFor(h.db, `${name}-0@test.local`) });
  }
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

async function send(method: "get" | "post" | "put", path: string, body?: object, token = organizer): Promise<Row> {
  const r = request(app)[method](path).set("Authorization", `Bearer ${token}`);
  const res = await (body ? r.send(body) : r);
  expect([path, res.status < 300 ? "bien" : res.body]).toEqual([path, "bien"]);
  return res.body;
}

/** Un campeonato con ese torneo solo, abierto. */
async function cup(id: string, season: string): Promise<string> {
  const { items } = await send("get", "/rule-templates", undefined, admin);
  const t = items.find((x: Row) => x.kind === "championship" && x.scope === "platform");
  let c = await send("post", "/championships", { name: season, participantKind: "team", seasonId: season }, admin);
  const step = async (method: "put" | "post", what: string, body: object) =>
    (c = await send(method, `/championships/${c.id}/${what}`, { version: c.version, ...body }, admin));
  await step("put", "tournaments", { tournamentIds: [id] });
  await step("put", "rules", { templateId: t.templateId, templateVersion: t.version });
  await step("post", "state", { state: "active" });
  return c.id;
}

interface World {
  id: string;
  /** Campeonato con ese torneo solo, si se pide. */
  cup: string;
  season: string;
  mode: string;
  battles: Row[];
}
/** Torneo con su calendario, en una temporada para él solo: dos mundos se comparan sin que uno mueva el Elo del otro. */
async function open(o: {
  teams?: Team[];
  bots?: string[];
  games: number;
  scoring?: object;
  cup?: boolean;
}): Promise<World> {
  const season = await registerSeason(h.db, `mundo-${++n}`);
  const byTeams = o.teams !== undefined;
  const mode = byTeams ? "team_deathmatch" : "deathmatch";
  const { id } = await send("post", "/tournaments", {
    name: season,
    format: byTeams ? "teams" : "round_robin",
    mode,
    rulesetId: byTeams ? "team-deathmatch-mvp" : DEFAULT_RULESET_ID,
    ...(byTeams ? { rules: { preset: "team_deathmatch", teamSize: 4 } } : {}),
    roundsPerPairing: o.games,
  });
  await h.db("tournaments").where({ id }).update({ season_id: season });
  if (o.scoring) {
    const { items } = await send("get", "/rule-templates");
    const t = items.find((x: Row) => x.kind === "teams" && x.scope === "platform");
    await send("put", `/tournaments/${id}/rules`, {
      templateId: t.templateId,
      templateVersion: t.version,
      expectedVersion: 0,
      scoring: { ...t.scoring, ...o.scoring },
    });
  }
  for (const t of o.teams ?? []) {
    const members = t.bots.map((botId) => ({ botId, version: 1 }));
    await send("post", `/tournaments/${id}/team-entries`, { teamId: t.id, members }, t.captain);
  }
  for (const [i, bot_id] of (o.bots ?? []).entries()) {
    const at = new Date(1e12 + i);
    await h.db("entries").insert({ tournament_id: id, bot_id, version: 1, loadout_revision: 1, created_at: at });
  }
  const championship = o.cup ? await cup(id, season) : "";
  await send("post", `/tournaments/${id}/actions/close-entries`, {});
  await handleGenerateSchedule({ payload: { tournamentId: id } } as never, { db: worker, workerId: "g" });
  const battles: Row[] = await h
    .db("battles")
    .join("matches", "matches.id", "battles.match_id")
    .where({ "battles.tournament_id": id })
    .orderBy(["matches.round", "matches.slot", "battles.game_index"])
    .select("battles.id", "battles.match_id", "battles.game_index", "matches.pairing");
  return { id, cup: championship, season, mode, battles };
}
const botsOf = (id: string) => teams.find((t) => t.id === id)?.bots ?? [id];
const other = (s: Side): Side => (s === "A" ? "B" : "A");

/** Reparte los bandos: `null` es una batalla anterior a la columna, con el intercambio de siempre. */
async function seat(b: Row, home: Side | null): Promise<void> {
  const side = home ?? (b.game_index % 2 === 1 ? "A" : "B");
  await h.db("battles").where({ id: b.id }).update({ home_team: home });
  for (const [id, team] of [
    [b.pairing.home, side],
    [b.pairing.away, other(side)],
  ])
    await h.db("participants").where({ battle_id: b.id }).whereIn("bot_id", botsOf(id)).update({ team });
}
async function settle(battleId: string): Promise<void> {
  const ctx = { db: worker, workerId: "g" };
  await handleProcessResult({ payload: { battleId } } as never, ctx);
  await standings(battleId);
}
async function standings(battleId: string): Promise<void> {
  const { tournament_id } = await h.db("battles").where({ id: battleId }).first("tournament_id");
  const payload = { tournamentId: tournament_id, battleId };
  await handleUpdateStandings({ payload } as never, { db: worker, workerId: "g" });
}
/** Juega con el worker de verdad y cierra. Cada bot del local mata tantos enemigos como puntos tenga su lado. */
async function play(b: Row, [home, away]: Score): Promise<void> {
  const { home_team } = await h.db("battles").where({ id: b.id }).first("home_team");
  const side: Side = home_team ?? (b.game_index % 2 === 1 ? "A" : "B");
  const score = { [side]: home, [other(side)]: away } as Record<Side, number>;
  const winner = home === away ? "draw" : home > away ? side : other(side);
  const executor = async () => ({
    winner,
    ticks: 1,
    score: { A: score.A, B: score.B },
    finalStateHash: "h",
    disqualified: [],
    versions: { engine: "prueba" },
  });
  await makeRunBattleHandler({ executor } as never)(
    { id: b.id, kind: "run_battle", payload: { battleId: b.id }, attempts: 1 } as never,
    { db: worker, workerId: "g" },
  );
  for (const [id, kills] of [
    [b.pairing.home, home],
    [b.pairing.away, away],
  ] as const)
    for (const bot_id of botsOf(id))
      await h.db("battle_stats").insert({ battle_id: b.id, bot_id, stats: JSON.stringify({ kills, died: true }) });
  await settle(b.id);
}
/** Sin resultado: agotó sus intentos por un fallo técnico. */
async function lose(b: Row): Promise<void> {
  await h.db("battles").where({ id: b.id }).update({ status: "failed", failure_kind: "infrastructure" });
  await settleFailedBattle(worker, b.id);
}

const points = (w: World) => send("get", `/tournaments/${w.id}/points-table`);
/** Sus filas con la cuenta de cada total, sin el id del enfrentamiento, que es de cada mundo. */
const rowsOf = async (w: World): Promise<Row[]> =>
  (await points(w)).rows.map((r: Row) => ({
    ...r,
    contributions: r.contributions.map(({ ref: _ref, ...c }: Row) => c),
  }));
/** Los tres Elo de su temporada: sujeto → valor y victorias, derrotas y empates. */
async function elo(w: World): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = {};
  const row = (k: string, r: Row) =>
    (out[k] = [Number(Number(r.rating).toFixed(7)), r.wins, r.losses, r.draws].map(Number));
  for (const r of await h.db("ratings").where({ season_id: w.season })) row(`bot ${r.bot_id}`, r);
  for (const r of await h.db("scoped_ratings").where({ season_id: w.season })) row(`${r.scope} ${r.subject_id}`, r);
  return out;
}
/** «Comparar» de la administración: rehace los tres Elo y la clasificación con las batallas y dice en qué difieren. */
async function agrees(w: World) {
  const path = `/admin/ratings/compare?seasonId=${w.season}&mode=${w.mode}`;
  const { scopes } = await send("get", path, undefined, admin);
  expect(scopes.map((s: Row) => [s.scope, s.differences])).toEqual([
    ["bot", []],
    ["bot_version", []],
    ["team", []],
  ]);
}
/** Un sujeto que volvió a su base está igual que uno que no ha jugado. */
const moved = (x: Record<string, number[]>) =>
  Object.fromEntries(Object.entries(x).filter(([, v]) => v.join() !== "1000,0,0,0"));
const record = (x: Record<string, number[]>) =>
  Object.fromEntries(Object.entries(moved(x)).map(([k, [, ...wld]]) => [k, wld]));
/** Clasificación de la temporada, sin el Elo, que se mira aparte, ni quien no tiene nada. */
const season = async (w: World) =>
  (await h.db("standings").where({ season_id: w.season, mode: w.mode }).orderBy("rank"))
    .filter((r: Row) => r.wins + r.losses + r.draws > 0)
    .map((r: Row) => [r.bot_id, r.wins, r.losses, r.draws]);
const champion = async (w: World) =>
  h.db("tournaments").where({ id: w.id }).first("state", "champion_team_id", "champion_status");
const of = (x: Record<string, number[]>, subject: string) =>
  Object.entries(x)
    .filter(([k]) => k.includes(subject))
    .map(([, v]) => v);

describe("[V1X_BANDO] el local juega en cualquiera de los dos bandos", () => {
  const BONUS = { bonuses: [{ objective: "enemy_kills", points: 1 }] };
  const WIN = { rows: { total: 15, wins: 1, draws: 0, losses: 0, scoreDiff: 3 }, elo: 1012, wld: [1, 0, 0] };
  const LOSS = { rows: { total: 0, wins: 0, draws: 0, losses: 1, scoreDiff: -3 }, elo: 988, wld: [0, 1, 0] };
  const DRAW = { rows: { total: 9, wins: 0, draws: 1, losses: 0, scoreDiff: 0 }, elo: 1000, wld: [0, 0, 1] };

  it.each<[string, number, Side | null, Side, Score]>([
    ["impar, local en B: el motor entrega A=0 y B=3", 1, "B", "B", [3, 0]],
    ["impar, local en B, y gana el visitante", 1, "B", "B", [0, 3]],
    ["par, local en A: el motor entrega A=3 y B=0", 2, "A", "A", [3, 0]],
    ["par, local en A, y gana el visitante", 2, "A", "A", [0, 3]],
    ["empate con el local en B", 1, "B", "B", [2, 2]],
    ["empate en un juego par con el local en A", 2, "A", "A", [2, 2]],
    ["antigua sin bando, impar: el local es A", 1, null, "A", [3, 0]],
    ["antigua sin bando, par: el local es B", 2, null, "B", [3, 0]],
  ])("%s", async (_name, game, column, side, score) => {
    const w = await open({ teams: teams.slice(0, 2), games: 2, scoring: BONUS });
    for (const b of w.battles)
      if (b.game_index === game) {
        await seat(b, column);
        await play(b, score);
      } else await lose(b);
    const b = w.battles.find((x) => x.game_index === game)!;
    const { home, away } = b.pairing as { home: string; away: string };
    const [mine, theirs] = score[0] === score[1] ? [DRAW, DRAW] : score[0] > score[1] ? [WIN, LOSS] : [LOSS, WIN];
    const winner = mine === theirs ? null : mine === WIN ? home : away;

    const check = async () => {
      const table = await points(w);
      const row = (id: string) => table.rows.find((r: Row) => r.participantId === id);
      // Tres o cero puntos del enfrentamiento, y uno por cada baja de los cuatro bots de su lado: 3 + 4·3, o 1 + 4·2.
      expect(row(home)).toMatchObject(mine.rows);
      expect(row(away)).toMatchObject(theirs.rows);
      const [match] = (await send("get", `/tournaments/${w.id}/matches`)).matches;
      expect(match.winnerTeamId).toBe(winner);
      if (winner) expect((await champion(w)).champion_team_id).toBe(winner);
      const standing = await season(w);
      for (const [id, x] of [
        [home, mine],
        [away, theirs],
      ] as const) {
        for (const bot of botsOf(id)) expect(standing.find((r) => r[0] === bot)?.slice(1)).toEqual(x.wld);
        // Un apunte de equipo, y por cada bot el suyo y el de su versión.
        const ratings = await elo(w);
        expect(of(ratings, `team ${id}`)).toEqual([[x.elo, ...x.wld]]);
        for (const bot of botsOf(id)) {
          const own = of(ratings, bot);
          expect(own).toHaveLength(2);
          for (const [r, ...wld] of own) {
            expect(wld).toEqual(x.wld);
            expect(Math.sign(r! - 1000)).toBe(x.wld[0]! - x.wld[1]!);
          }
        }
      }
      await agrees(w);
      return { table, ratings: await elo(w) };
    };
    const first = await check();

    // Lo que enseña la ficha de la batalla: los bots del local, en su bando, con su marcador.
    const shown = await send("get", `/battles/${b.id}`);
    expect(shown.result.score).toEqual({ [side]: score[0], [other(side)]: score[1] });
    const sides = sideResults(shown as never);
    const seen = (s: Side) => sides.find((x) => x.team === s)!;
    const says = (x: typeof WIN) => (x === WIN ? "gana" : x === LOSS ? "pierde" : "empate");
    expect([seen(side).score, seen(side).outcome]).toEqual([score[0], says(mine)]);
    expect([seen(other(side)).score, seen(other(side)).outcome]).toEqual([score[1], says(theirs)]);
    const inSide = shown.participants.filter((p: Row) => p.team === side).map((p: Row) => p.botId);
    expect(inSide.sort()).toEqual([...botsOf(home)].sort());

    await settle(b.id);
    await settle(b.id);
    expect(await check()).toEqual(first);
  });

  it("individual: el local en B gana 3 a 0, también en la clasificación y en los dos Elo", async () => {
    const w = await open({ bots: teams.slice(0, 2).map((t) => t.bots[0]!), games: 1 });
    const [b] = w.battles as [Row];
    await seat(b, "B");
    await play(b, [3, 0]);
    const [top, last] = (await points(w)).rows;
    expect([top.participantId, top.total, top.scoreDiff]).toEqual([b.pairing.home, 3, 3]);
    expect([last.participantId, last.total, last.scoreDiff]).toEqual([b.pairing.away, 0, -3]);
    expect((await h.db("tournaments").where({ id: w.id }).first()).champion_bot_id).toBe(b.pairing.home);
    const ratings = await elo(w);
    expect(of(ratings, b.pairing.home)).toEqual(Array(2).fill([1012, 1, 0, 0]));
    expect(of(ratings, b.pairing.away)).toEqual(Array(2).fill([988, 0, 1, 0]));
    expect(await season(w)).toEqual([
      [b.pairing.home, 1, 0, 0],
      [b.pairing.away, 0, 1, 0],
    ]);
  });

  it("una serie da lo mismo con cualquier reparto de bandos, también mezclado con batallas antiguas", async () => {
    const scores: Score[] = [
      [3, 0],
      [0, 1],
      [2, 1],
    ];
    const seen: unknown[] = [];
    for (const order of ["---", "AAA", "BBB", "ABA", "BAB", "BBA", "AAB", "B-A"]) {
      const w = await open({ teams: teams.slice(0, 2), games: 3, scoring: BONUS });
      for (const [i, b] of w.battles.entries()) {
        await seat(b, order[i] === "-" ? null : (order[i] as Side));
        await play(b, scores[i]!);
      }
      const rows = await rowsOf(w);
      seen.push({ rows, elo: await elo(w), season: await season(w) });
      const { home, away } = w.battles[0]!.pairing;
      // Dos juegos a uno y 5 a 2: un enfrentamiento ganado, no dos.
      expect(rows.map((r: Row) => [r.participantId, r.wins, r.losses, r.scoreDiff])).toEqual([
        [home, 1, 0, 3],
        [away, 0, 1, -3],
      ]);
      expect((await champion(w)).champion_team_id).toBe(home);
    }
    for (const x of seen) expect(x).toEqual(seen[0]);
  }, 120_000);
});

/** Liguilla de tres equipos a dos juegos, con victorias, empates de juego y de serie. */
const SCORES: Score[] = [
  [2, 1],
  [0, 1],
  [3, 0],
  [1, 1],
  [1, 2],
  [2, 2],
];
/** Otros puntos, bonificación, multiplicador y otro orden de desempate. */
const NEW_TEMPLATE = {
  perMatch: { win: 2, draw: 1, loss: 0.5, bye: 0 },
  multiplier: 2,
  bonuses: [{ objective: "enemy_kills", points: 0.5 }],
  tiebreakers: ["points", "score_difference", "head_to_head", "seed"],
};
const SIDES: (Side | null)[] = ["B", "B", null, "A", "A", null];

describe.each([
  ["reglas de la V1", undefined],
  ["plantilla nueva", NEW_TEMPLATE],
])("[V1X_EQUIVALENTE] anular frente a una ejecución sin esa batalla · %s", (_name, scoring) => {
  const world = async () => {
    const w = await open({ teams, games: 2, scoring, cup: true });
    for (const [i, b] of w.battles.entries()) await seat(b, SIDES[i]!);
    return w;
  };
  const cupRows = async (id: string) =>
    (await send("get", `/championships/${id}/table`)).rows.map((r: Row) => [r.participantId, r.rank, r.total]);
  /** La ejecución de referencia: las batallas de `without` no llegaron a tener resultado. */
  async function reference(without: number[]) {
    const w = await world();
    for (const [i, b] of w.battles.entries()) await (without.includes(i) ? lose(b) : play(b, SCORES[i]!));
    return { w, rows: await rowsOf(w), cup: await cupRows(w.cup), elo: moved(await elo(w)) };
  }
  const changedTitles: boolean[] = [];

  it.each([[[0]], [[1]], [[2]], [[3]], [[4]], [[5]], [[0, 1]], [[2, 3]], [[4, 5]]])(
    "sin los juegos %j",
    async (without) => {
      const ref = await reference(without);
      const same = async (w: World) => {
        expect(await rowsOf(w)).toEqual(ref.rows);
        expect(await cupRows(w.cup)).toEqual(ref.cup);
        expect(await season(w)).toEqual(await season(ref.w));
        expect(record(await elo(w))).toEqual(record(ref.elo));
      };

      // Con el torneo en marcha, antes de jugar la siguiente: todo igual, también el Elo.
      const live = await world();
      for (const [i, b] of live.battles.entries()) {
        await play(b, SCORES[i]!);
        if (!without.includes(i)) continue;
        expect(await revertOfficialBattle(h.db, b.id)).toBe("reverted");
        await standings(b.id);
      }
      await same(live);
      const last = without.includes(5);
      if (!last) expect(await champion(live)).toEqual(await champion(ref.w));
      expect(moved(await elo(live))).toEqual(ref.elo);

      // Con el torneo terminado.
      const w = await world();
      for (const [i, b] of w.battles.entries()) await play(b, SCORES[i]!);
      const title = (await champion(w)).champion_team_id;
      const before = await elo(w);
      const events: Row[] = [];
      let doubted = false;
      for (const i of without) {
        const { id } = w.battles[i]!;
        const plan = await send("post", `/admin/battles/${id}/annul/preview`, {}, admin);
        for (const table of ["rating_events", "scoped_rating_events"])
          events.push(...(await h.db(table).where({ battle_id: id })));
        expect(await revertOfficialBattle(h.db, id)).toBe("reverted");
        await standings(id);
        await standings(id);
        // La vista previa decía cómo iba a quedar cada fila que cambia.
        const now = (await points(w)).rows;
        doubted ||= plan.champion.computed?.id !== title;
        for (const x of plan.table) {
          const r = now.find((y: Row) => y.participantId === x.id);
          expect(x.after).toEqual({ rank: r.rank, total: r.total });
        }
      }
      await same(w);
      await agrees(w);

      // Cada Elo pierde exactamente lo que movió esa batalla.
      const expected = { ...before };
      for (const e of events) {
        const key = e.scope ? `${e.scope} ${e.subject_id}` : `bot ${e.bot_id}`;
        expected[key] = [expected[key]![0]! - Number(e.delta), 0, 0, 0];
      }
      const after = await elo(w);
      for (const [k, [rating]] of Object.entries(after)) expect(rating, k).toBeCloseTo(expected[k]![0]!, 5);
      // Si nadie jugó después, es además el de la ejecución sin ella.
      if (without[0] === 6 - without.length) expect(moved(after)).toEqual(ref.elo);

      // El título no cambia solo: si deja de salir de la tabla queda provisional, y así sigue hasta que alguien decide,
      // aunque otra anulación lo vuelva a dejar primero.
      const computed = (await champion(ref.w)).champion_team_id;
      const now = await champion(w);
      expect(now.champion_team_id).toBe(title);
      expect(now.champion_status).toBe(doubted ? "provisional" : "firm");
      const shown = await points(w);
      expect([shown.champion.id, shown.championDiffers]).toEqual([title, computed !== title]);
      const { championReview } = await send("get", `/tournaments/${w.id}`);
      if (doubted) expect(championReview).toMatchObject({ status: "provisional", champion: { id: title } });
      else expect(championReview).toBeNull();
      changedTitles.push(computed !== title);

      // Una serie entera sin resultado no es un empate: nadie suma ni tiene una E de más.
      if (without.length === 2) {
        const { home, away } = w.battles[without[0]!]!.pairing;
        for (const id of [home, away]) {
          const r = shown.rows.find((x: Row) => x.participantId === id);
          expect(r.wins + r.losses + r.draws).toBe(1);
        }
      }
    },
    120_000,
  );

  it("entre esos casos los hay que cambian de campeón y que no", () => {
    expect(new Set(changedTitles).size).toBe(2);
  });

  if (!scoring)
    it("la plantilla clásica da la tabla del código de la V1, también con una anulada", async () => {
      const plain = await world();
      const classic = await open({ teams, games: 2, scoring: {} });
      for (const [i, b] of classic.battles.entries()) await seat(b, SIDES[i]!);
      for (const w of [plain, classic]) for (const [i, b] of w.battles.entries()) await play(b, SCORES[i]!);
      const compare = async () => {
        const v1 = (await leagueTable(h.db, plain.id, true)).map((r) => [r.id, r.points, r.wins, r.draws, r.scoreDiff]);
        for (const w of [plain, classic])
          expect(
            (await points(w)).rows.map((r: Row) => [r.participantId, r.total, r.wins, r.draws, r.scoreDiff]),
          ).toEqual(v1);
      };
      await compare();
      for (const w of [plain, classic]) await revertOfficialBattle(h.db, w.battles[0]!.id);
      await compare();
    }, 60_000);
});
