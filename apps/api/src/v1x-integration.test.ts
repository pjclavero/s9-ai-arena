/**
 * v1x · Aceptación conjunta de temporadas, reglamento y Elo, con PostgreSQL real, la API con su rol y los manejadores
 * reales del worker con el suyo: un campeonato de ocho torneos con seis computables y final doble, un amistoso que no
 * mueve nada, un torneo por equipos, el cambio de temporada, y que sin nada de lo nuevo todo sale como en la V1.
 *
 * Las pruebas van en orden: cada una sigue con lo que dejó la anterior.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Knex } from "knex";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { tokenFor } from "./testing/helpers.js";
import { DEFAULT_RULESET_ID, DEV_PASSWORD, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { createApp } from "./app.js";
import { V1_RULES } from "../../../packages/competition/templates.js";
import type { JobRow } from "../../tournament-worker/src/queue.js";
import { applyBattleRating } from "../../tournament-worker/src/ratings.js";
import { handleProcessResult, tournamentChampion } from "../../tournament-worker/src/results.js";
import { applyScopedRatings } from "../../tournament-worker/src/scoped-ratings.js";
import { handleUpdateStandings } from "../../tournament-worker/src/standings.js";
import { createBots, registerSeason, type TestBot } from "../../tournament-worker/src/testing/fixtures.js";

type Body = Record<string, any>;
let h: TestDbHandle;
let app: Express;
let worker: Knex;
/** Ana, Blas y Ciro; el bot de Ciro es privado. */
let bots: TestBot[];
let rivals: TestBot[];
let teams: string[];
const tok: Record<string, string> = {};
let seq = 0;

async function call(method: "get" | "post" | "put", path: string, body?: Body, who = "admin") {
  let r = request(app)[method](path);
  if (tok[who]) r = r.set("Authorization", `Bearer ${tok[who]}`);
  return body ? r.send(body) : r;
}
async function ok(method: "get" | "post" | "put", path: string, body?: Body, who = "admin"): Promise<Body> {
  const r = await call(method, path, body, who);
  expect([method, path, r.status < 300 ? "bien" : [r.status, r.body]]).toEqual([method, path, "bien"]);
  return r.body;
}
const factory = async (kind: string): Promise<Body> =>
  (await ok("get", "/rule-templates")).items.find((t: Body) => t.kind === kind && t.scope === "platform");

const newTournament = async (extra: Body = {}): Promise<string> =>
  (
    await ok("post", "/tournaments", {
      name: `Torneo ${++seq}`,
      format: "league",
      mode: "deathmatch",
      rulesetId: DEFAULT_RULESET_ID,
      ...extra,
    })
  ).id;
const chooseRules = async (id: string, kind: string, scoring: Body = {}) => {
  const t = await factory(kind);
  return call("put", `/tournaments/${id}/rules`, {
    templateId: t.templateId,
    templateVersion: t.version,
    expectedVersion: 0,
    scoring: { ...V1_RULES, ...scoring },
  });
};

interface Side {
  id: string;
  bots: TestBot[];
}
/** Batalla oficial terminada, a falta de procesar su resultado. Gana siempre el local. */
async function battleOver(tournamentId: string, round: number, home: Side, away: Side): Promise<string> {
  const t = await h.db("tournaments").where({ id: tournamentId }).first("mode");
  const slot = `S${round}`;
  const pairing = JSON.stringify({ slot, round, bracket: "main", home: home.id, away: away.id });
  const [m] = await h
    .db("matches")
    .insert({ tournament_id: tournamentId, round, slot, state: "running", pairing })
    .returning("id");
  const [b] = await h
    .db("battles")
    .insert({
      tournament_id: tournamentId,
      match_id: m.id,
      status: "finished",
      official: true,
      mode: t.mode,
      ruleset_id: DEFAULT_RULESET_ID,
      map_id: "mvp-arena-01",
      map_version: 1,
      finished_at: h.db.fn.now(),
      result: JSON.stringify({ winner: "A", score: { A: 2, B: 1 }, endReason: "completed" }),
    })
    .returning("id");
  for (const [side, team, outcome] of [
    [home, "A", "win"],
    [away, "B", "loss"],
  ] as const)
    for (const x of side.bots)
      await h.db("participants").insert({ battle_id: b.id, bot_id: x.botId, version: 1, team, outcome });
  return b.id as string;
}
/** El worker, con su rol, hasta que no le queda nada. */
async function settle(battles: string[]): Promise<void> {
  const ctx = { db: worker, workerId: "w" } as never;
  for (const battleId of battles) await handleProcessResult({ payload: { battleId } } as unknown as JobRow, ctx);
  for (const job of (await h
    .db("jobs")
    .where({ kind: "update_standings", status: "queued" })
    .orderBy("created_at")) as JobRow[]) {
    await handleUpdateStandings(job, ctx);
    await h.db("jobs").where({ id: job.id }).update({ status: "done" });
  }
}
/** Inscribe, cierra inscripciones por la API y juega todos contra todos: el que va antes en `order` gana. */
async function play(tournamentId: string, order: number[]): Promise<string[]> {
  for (const [i, b] of bots.entries())
    await h.db("entries").insert({
      tournament_id: tournamentId,
      bot_id: b.botId,
      version: 1,
      loadout_revision: 1,
      created_at: new Date(1e12 + i),
    });
  await ok("post", `/tournaments/${tournamentId}/actions/close-entries`, {});
  await h.db("tournaments").where({ id: tournamentId }).update({ state: "running" });
  const [x, y, z] = order.map((i): Side => ({ id: bots[i].botId, bots: [bots[i]] }));
  const battles: string[] = [];
  for (const [i, [home, away]] of [
    [x, y],
    [x, z],
    [y, z],
  ].entries())
    battles.push(await battleOver(tournamentId, i + 1, home, away));
  await settle(battles);
  expect((await h.db("tournaments").where({ id: tournamentId }).first("state")).state).toBe("finished");
  return battles;
}

const SCORED = ["ratings", "rating_events", "standings", "scoped_ratings", "scoped_rating_events"];
/** Todo lo que puntúa en una temporada, sin horas ni identificadores propios. */
const scored = async (seasonId: string, tables = SCORED): Promise<Body[][]> =>
  Promise.all(
    tables.map(async (t) =>
      (await h.db(t).where({ season_id: seasonId }).orderByRaw("1, 2, 3, 4")).map(
        ({ updated_at: _u, created_at: _c, ...row }: Body) => row,
      ),
    ),
  );
const ratingsOf = async (scope: string, seasonId = "current", mode = "deathmatch"): Promise<Body> =>
  ok("get", `/ratings?scope=${scope}&seasonId=${seasonId}&mode=${mode}`);
const tableOf = (id: string, who = "admin") => ok("get", `/championships/${id}/table`, undefined, who);
/** El recálculo de MB-004 no encuentra ninguna diferencia, ni en los tres Elo ni en la clasificación. */
const sane = async (seasonId: string, mode = "deathmatch") =>
  expect((await ok("get", `/admin/ratings/compare?seasonId=${seasonId}&mode=${mode}`)).scopes).toMatchObject(
    ["bot", "bot_version", "team"].map((scope) => ({ scope, total: 0 })),
  );

const [A, B, C] = [0, 1, 2];
/** Puestos de los ocho torneos. Con 25-18-15, lo peor de cada uno son dos resultados que se descartan. */
const ORDERS = [
  [A, B, C],
  [A, B, C],
  [A, B, C],
  [A, B, C],
  [A, B, C],
  [B, C, A],
  [C, B, A],
  [C, A, B],
];
let cup: Body;
let stages: string[];

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: await h.as("s9_api"),
    adminUsersLimiter: { hit: () => true } as never,
    anonQuota: { max: 100_000, windowMs: 3_600_000 },
  });
  worker = await h.as("s9_worker");
  for (const role of ["admin", "organizer", "user"] as const) tok[role] = await tokenFor(h.db, DEV_USERS[role]);
  bots = await createBots(h.db, 3, "copa");
  rivals = await createBots(h.db, 1, "rival");
  await h.db("bots").where({ id: bots[C].botId }).update({ visibility: "private" });
  tok.owner = await tokenFor(h.db, "copa-3@test.local");
  teams = [];
  for (const [i, captain] of [bots[A], rivals[0]].entries())
    teams.push(
      (
        await h
          .db("teams")
          .insert({ name: `Equipo ${i + 1}`, captain_id: captain.ownerId })
          .returning("id")
      )[0].id,
    );
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

describe("campeonato", () => {
  it("se prepara: ocho torneos, plantilla de campeonato y final doble; sólo lo toca un administrador", async () => {
    stages = [];
    for (let i = 0; i < 8; i++) stages.push(await newTournament());
    expect((await chooseRules(stages[7], "league", { multiplier: 2 })).status).toBe(200);
    const c = await ok("post", "/championships", { name: "Copa", participantKind: "bot" });
    cup = await ok("put", `/championships/${c.id}/tournaments`, { version: c.version, tournamentIds: stages });
    const [good, league] = [await factory("championship"), await factory("league")];
    const choose = (t: Body, extra: Body = {}, who = "admin") =>
      call(
        "put",
        `/championships/${cup.id}/rules`,
        { version: cup.version, templateId: t.templateId, templateVersion: t.version, ...extra },
        who,
      );
    expect((await choose(good, {}, "organizer")).status).toBe(403);
    expect((await choose(good, {}, "anon")).status).toBe(401);
    expect((await choose(league)).body.error).toBe("template_invalid");
    const own = await ok("post", `/rule-templates/${good.templateId}/duplicate`, { name: "Mía" }, "organizer");
    expect((await choose(own)).body.error).toBe("template_invalid");
    expect((await choose(good, { templateVersion: 9 })).body.error).toBe("template_version_conflict");
    expect((await choose({ templateId: cup.id, version: 1 })).body.error).toBe("template_not_found");
    expect((await call("get", `/championships/${cup.id}/table`, undefined, "organizer")).status).toBe(404);

    const both = await Promise.all([choose(good), choose(good, { templateId: null })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    cup = await ok("get", `/championships/${cup.id}`);
    cup = (await choose(good)).body;
    expect(cup).toMatchObject({
      template: { templateId: good.templateId, version: 1 },
      templateName: "Campeonato por posiciones",
      rules: null,
    });
    expect(await tableOf(cup.id)).toMatchObject({ frozen: false, rows: [], scoring: { bestResults: 6 } });
  });

  it("al abrirlo se guarda la copia: ni otra plantilla ni una versión nueva la cambian", async () => {
    cup = await ok("post", `/championships/${cup.id}/state`, { version: cup.version, state: "active" });
    expect(cup.rules).toMatchObject({ schema: 1, source: cup.template, scoring: { bestResults: 6 } });
    expect(cup.rules.hash).toMatch(/^[0-9a-f]{64}$/);
    const no = await call("put", `/championships/${cup.id}/rules`, { version: cup.version, templateId: null });
    expect([no.status, no.body.error]).toEqual([409, "rules_frozen"]);
    const t = await factory("championship");
    await ok("post", `/rule-templates/${t.templateId}/versions`, {
      expectedVersion: t.version,
      scoring: { ...t.scoring, bestResults: 1 },
    });
    expect((await ok("get", `/championships/${cup.id}`)).rules).toEqual(cup.rules);
    expect((await tableOf(cup.id, "anon")).scoring.bestResults).toBe(6);
  });

  it("ocho torneos, seis computables y final doble: el multiplicador va antes de descartar", async () => {
    for (const [i, id] of stages.entries()) {
      await play(id, ORDERS[i]);
      if (i === 3) {
        // A medias: sólo suman los terminados, y los demás se nombran.
        const t = await tableOf(cup.id);
        expect(t.rows.map((r: Body) => r.total)).toEqual([100, 72, 60]);
        expect(t.skipped.map((s: Body) => [s.reason, s.state])).toEqual(Array(4).fill(["not_finished", "open"]));
      }
    }
    const t = await tableOf(cup.id);
    expect(t.rows.map((r: Body) => [r.rank, r.participantId, r.total, r.participations])).toEqual([
      [1, bots[A].botId, 161, 8], // 5 × 25 + 18 × 2
      [2, bots[C].botId, 138, 8], // 25 × 2 + 25 + 18 + 3 × 15
      [3, bots[B].botId, 127, 8], // 15 × 2 + 25 + 4 × 18; descartando antes de multiplicar serían 115
    ]);
    const blas = t.rows[2].contributions;
    expect(blas.at(-1)).toMatchObject({ raw: 15, multiplied: 30, counted: true });
    expect(blas.filter((c: Body) => !c.counted).map((c: Body) => c.raw)).toEqual([18, 18]);
    for (const r of t.rows) expect(r.contributions.filter((c: Body) => c.counted)).toHaveLength(6);
    expect(t.skipped).toEqual([]);
  }, 120_000);

  it("una batalla anulada deja de sumar en su torneo, con plantilla o sin ella, y en el campeonato", async () => {
    const points = async (id: string) =>
      (await ok("get", `/tournaments/${id}/points-table`)).rows.map((r: Body) => [r.participantId, r.total]);
    const undo: (() => Promise<unknown>)[] = [];
    const annul = async (tournament_id: string, home: number, round = 1) => {
      const b = await h
        .db("battles")
        .join("matches", "matches.id", "battles.match_id")
        .where({ "battles.tournament_id": tournament_id, "matches.round": round })
        .whereRaw("matches.pairing->>'home' = ?", [bots[home].botId])
        .first("battles.id");
      const mark = (reverted_at: Date | null) => h.db("battles").where({ id: b.id }).update({ reverted_at });
      await mark(new Date());
      undo.push(() => mark(null));
    };
    await annul(stages[0], A); // Ana–Blas, sin plantilla
    await annul(stages[0], A, 2); // Ana–Ciro: a Ana no le queda nada
    await annul(stages[7], C); // Ciro–Ana, en la final, con reglas congeladas
    expect(await points(stages[0])).toEqual([
      [bots[B].botId, 3],
      [bots[A].botId, 0],
      [bots[C].botId, 0],
    ]);
    // El campeón guardado se conserva, y la tabla lo dice.
    expect(await ok("get", `/tournaments/${stages[0]}/points-table`)).toMatchObject({
      champion: { id: bots[A].botId },
      championDiffers: true,
    });
    expect((await points(stages[7])).map((r: unknown[]) => r[1])).toEqual([3, 3, 0]);
    const t = await tableOf(cup.id);
    const won = (i: number, ref: string) =>
      t.rows.find((r: Body) => r.participantId === bots[i].botId).contributions.find((c: Body) => c.ref === ref)
        ?.multiplied;
    // El primero lo ganaba Ana. Sólo queda Blas–Ciro.
    expect([won(A, stages[0]), won(B, stages[0])]).toEqual([undefined, 25]);
    expect([won(A, stages[7]), won(C, stages[7])].sort()).toEqual([36, 50]);
    for (const u of undo) await u();
    expect((await tableOf(cup.id)).rows.map((r: Body) => r.total)).toEqual([161, 138, 127]);
  });

  it("el bot privado conserva su puesto, sin nombre, identificador ni cuenta; su dueño sí la ve", async () => {
    // Ni siquiera si uno de los torneos se emite: la fila los junta todos.
    await h.db("tournaments").where({ id: stages[0] }).update({ broadcast: true });
    const { name } = await h.db("bots").where({ id: bots[C].botId }).first("name");
    for (const who of ["anon", "user"]) {
      const t = await tableOf(cup.id, who);
      expect(JSON.stringify(t)).not.toContain(bots[C].botId);
      expect(JSON.stringify(t)).not.toContain(name);
      expect(t.rows[1]).toMatchObject({ rank: 2, name: "Bot privado", total: 138, contributions: [] });
      expect(t.rows[0].contributions).toHaveLength(8);
    }
    expect((await tableOf(cup.id, "owner")).rows[1]).toMatchObject({ name, participantId: bots[C].botId });
    expect((await tableOf(cup.id, "owner")).rows[1].contributions).toHaveLength(8);
  });

  it("los tres Elo y los puntos salen separados: un campeonato no suma en ninguno", async () => {
    const before = await scored("season-1");
    const totals = (await tableOf(cup.id)).rows.map((r: Body) => r.total);
    cup = await ok("post", `/championships/${cup.id}/state`, { version: cup.version, state: "closed" });
    expect(await scored("season-1")).toEqual(before);
    expect((await tableOf(cup.id)).rows.map((r: Body) => r.total)).toEqual(totals);

    // Clasificación de la temporada: enfrentamientos, 3-1-0, sin multiplicar. Cada uno juega 16.
    const standings = (await ok("get", "/standings?mode=deathmatch")) as unknown as Body[];
    expect(standings.map((r) => [r.botId, r.wins, r.losses])).toEqual([
      [bots[A].botId, 11, 5],
      [bots[B].botId, 8, 8],
      [bots[C].botId, 5, 11],
    ]);
    // Una sola versión por bot: el Elo de versión coincide con el individual, pero en su propio libro.
    const [bot, version, team] = [await ratingsOf("bot"), await ratingsOf("bot_version"), await ratingsOf("team")];
    expect(version.rows.map((r: Body) => [r.botId, r.rating])).toEqual(bot.rows.map((r: Body) => [r.botId, r.rating]));
    expect(bot.rows.reduce((n: number, r: Body) => n + r.rating, 0)).toBeCloseTo(3000, 6);
    expect(team.rows).toEqual([]);
    const first = await h.db("rating_events").where({ season_id: "season-1" }).orderBy("id").first();
    expect([Number(first.rating_before), Math.abs(Number(first.delta)), Number(first.k)]).toEqual([1000, 12, 24]);
    await sane("season-1");
  });

  it("el worker puntúa con su rol y no ve los campeonatos", async () => {
    await expect(worker("championships").select("id")).rejects.toMatchObject({ code: "42501" });
    await expect(worker("seasons").update({ name: "x" })).rejects.toMatchObject({ code: "42501" });
    await expect(worker("tournament_rules").delete()).rejects.toMatchObject({ code: "42501" });
    await expect(worker("rule_templates").select("id")).rejects.toMatchObject({ code: "42501" });
  });
});

describe("amistosos y pruebas", () => {
  it.each([
    ["friendly", "friendly"],
    ["test", "training"],
  ])("un torneo %s se juega con su plantilla y no mueve nada de la temporada", async (purpose, kind) => {
    const before = await scored("season-1");
    const id = await newTournament({ purpose });
    expect((await chooseRules(id, kind, { perMatch: { win: 4, draw: 1, loss: 0, bye: 0 } })).status).toBe(200);
    await play(id, [C, B, A]);
    expect(await scored("season-1")).toEqual(before);
    const own = await ok("get", `/tournaments/${id}/points-table`);
    expect(own.rows.map((r: Body) => [r.participantId, r.total])).toEqual([
      [bots[C].botId, 8],
      [bots[B].botId, 4],
      [bots[A].botId, 0],
    ]);
    const c = await ok("post", "/championships", { name: "Otra", participantKind: "bot" });
    const put = await call("put", `/championships/${c.id}/tournaments`, { version: c.version, tournamentIds: [id] });
    expect(put.status).toBe(400);
  });

  it("un torneo oficial no admite esas plantillas", async () => {
    const id = await newTournament();
    for (const kind of ["friendly", "training"])
      expect((await chooseRules(id, kind)).body.error, kind).toBe("template_invalid");
    await h.db("tournaments").where({ id }).update({ state: "cancelled" });
  });
});

describe("equipos", () => {
  /** Equipo 1 (Ana y Blas) gana al Equipo 2 (Ciro y el rival). */
  async function teamTournament(seasonId: string, purpose = "official"): Promise<string> {
    const [t] = await h
      .db("tournaments")
      .insert({
        name: `Equipos ${++seq}`,
        format: "teams",
        mode: "team_deathmatch",
        ruleset_id: DEFAULT_RULESET_ID,
        state: "running",
        season_id: seasonId,
        purpose,
      })
      .returning("id");
    const sides: Side[] = [
      { id: teams[0], bots: [bots[A], bots[B]] },
      { id: teams[1], bots: [bots[C], rivals[0]] },
    ];
    for (const [i, s] of sides.entries())
      for (const b of s.bots)
        await h.db("entries").insert({
          tournament_id: t.id,
          bot_id: b.botId,
          version: 1,
          loadout_revision: 1,
          frozen: true,
          team_id: s.id,
          created_at: new Date(1e12 + i),
        });
    await settle([await battleOver(t.id, 1, sides[0], sides[1])]);
    return t.id as string;
  }
  const counts = async (seasonId: string) =>
    Object.fromEntries(
      await Promise.all(
        ["bot", "bot_version", "team"].map(async (scope) => [
          scope,
          (await ratingsOf(scope, seasonId, "team_deathmatch")).rows.length,
        ]),
      ),
    );

  it("una temporada de pruebas mueve los tres Elo suyos y ninguno de la oficial", async () => {
    await registerSeason(h.db, "pruebas");
    const before = await scored("season-1");
    await teamTournament("pruebas");
    expect(await counts("pruebas")).toEqual({ bot: 4, bot_version: 4, team: 2 });
    expect((await ratingsOf("team", "pruebas", "team_deathmatch")).rows.map((r: Body) => r.rating)).toEqual([
      1012, 988,
    ]);
    await teamTournament("pruebas", "friendly");
    expect((await ratingsOf("team", "pruebas", "team_deathmatch")).rows.map((r: Body) => r.rating)).toEqual([
      1012, 988,
    ]);
    expect(await scored("season-1")).toEqual(before);
    await sane("pruebas", "team_deathmatch");
  });

  it("el campeón de un torneo por equipos se guarda, y se sabe si una anulación lo cambia", async () => {
    const id = await teamTournament("pruebas");
    const check = async () => tournamentChampion(h.db, await h.db("tournaments").where({ id }).first());
    expect(await check()).toEqual({ stored: teams[0], computed: teams[0], differs: false });
    await h.db("battles").where({ tournament_id: id }).update({ reverted_at: new Date() });
    expect(await check()).toEqual({ stored: teams[0], computed: null, differs: true });
  });

  it("una batalla anulada antes de cerrar el enfrentamiento lo deja sin resultado", async () => {
    const id = await newTournament({ purpose: "friendly" });
    await h.db("tournaments").where({ id }).update({ state: "running" });
    const [x, y] = [A, B].map((i): Side => ({ id: bots[i].botId, bots: [bots[i]] }));
    const battle = await battleOver(id, 1, x, y);
    await h.db("battles").where({ id: battle }).update({ reverted_at: new Date() });
    await settle([battle]);
    expect(await h.db("matches").where({ tournament_id: id }).first("state", "winner_bot_id")).toEqual({
      state: "failed",
      winner_bot_id: null,
    });
    expect(await h.db("tournaments").where({ id }).first("state", "champion_bot_id")).toEqual({
      state: "finished",
      champion_bot_id: null,
    });
  });

  it("un campeonato por equipos suma por equipo", async () => {
    const id = await teamTournament("season-1");
    // El torneo ya ha jugado: se une por debajo, sólo para comprobar la tabla.
    const c = await ok("post", "/championships", { name: "De equipos", participantKind: "team" });
    await h.db("tournaments").where({ id }).update({ championship_id: c.id, stage: 1 });
    const t = await tableOf(c.id);
    expect(t.unit).toBe("team");
    expect(t.rows.map((r: Body) => [r.name, r.total])).toEqual([
      ["Equipo 1", 3],
      ["Equipo 2", 0],
    ]);
    expect(await counts("season-1")).toEqual({ bot: 4, bot_version: 4, team: 2 });
    await sane("season-1", "team_deathmatch");
  });
});

describe("lo que no usa nada nuevo sale como en la V1", () => {
  it("las mismas batallas con y sin campeonato, plantillas y perfil: mismo Elo y misma clasificación", async () => {
    // `season-1` se jugó con todo; aquí, los mismos ocho resultados en torneos sueltos.
    await registerSeason(h.db, "sueltos");
    for (const order of ORDERS) await play(await newTournament({ seasonId: "sueltos" }), order);
    const V1 = ["ratings", "rating_events", "standings"];
    const clean = (tables: Body[][]) =>
      tables.map((rows) =>
        rows
          .filter((r) => r.mode === "deathmatch")
          .map(({ id: _i, battle_id: _b, season_id: _s, ...r }) => r)
          .map((r) => JSON.stringify(r))
          .sort(),
      );
    const plain = clean(await scored("sueltos", V1));
    expect(plain.map((rows) => rows.length)).toEqual([3, 48, 3]);
    expect(clean(await scored("season-1", V1))).toEqual(plain);
  }, 120_000);
});

describe("cambio de temporada", () => {
  let next: string;
  const action = async (id: string, what: string) => {
    const p = await ok("post", `/admin/seasons/${id}/preview`, { action: what });
    return call("post", `/admin/seasons/${id}/${what}`, {
      version: p.season.version,
      closesSeasonId: p.closes?.id ?? null,
      reason: "prueba",
      confirmPhrase: p.confirmPhrase,
      password: DEV_PASSWORD,
    });
  };
  const seasonOf = async (id: string) => (await ok("get", "/admin/seasons")).items.find((s: Body) => s.id === id);

  it("el perfil de Elo se elige en el borrador y la temporada lo dice", async () => {
    next = (await ok("post", "/admin/seasons", { name: "Primavera", kind: "official" })).id;
    expect((await seasonOf(next)).ratingProfileId).toBeNull();
    const p = await ok("post", "/admin/rating-profiles", {
      name: "Primavera",
      initial: 1500,
      k: 10,
      modes: ["deathmatch"],
      teamSizes: [1],
      minBattles: 0,
      inactivityDays: null,
      carry: { policy: "reset" },
    });
    const assign = (id: string) =>
      call("put", `/admin/rating-seasons/${id}`, { profileId: p.id, profileVersion: p.version });
    const view = (await assign(next)).body;
    expect(view.seasons.find((s: Body) => s.seasonId === next)).toMatchObject({
      name: "Primavera",
      state: "draft",
      active: false,
      locked: false,
    });
    expect(view.seasons.find((s: Body) => s.seasonId === "season-1")).toMatchObject({ active: true, locked: true });
    expect((await seasonOf(next)).ratingProfileId).toBe(p.id);
    const missing = await assign("no-existe");
    expect([missing.status, missing.body.error]).toEqual([404, "season_not_found"]);
  });

  it("al abrir la nueva, los tres Elo parten de cero en ella y la anterior queda fija", async () => {
    const before = await scored("season-1");
    const opened = await action(next, "activate");
    expect([opened.status, opened.body.state]).toEqual([200, "active"]);
    await play(await newTournament(), [B, A, C]);
    expect(await scored("season-1")).toEqual(before);
    // El individual sigue las reglas de V1; el de versión, el perfil. «Vigente» ya es la nueva.
    const first = (table: string) => h.db(table).where({ season_id: next }).orderBy("id").first();
    expect(await first("rating_events")).toMatchObject({ k: 24, rating_before: 1000 });
    expect(await first("scoped_rating_events")).toMatchObject({ k: 10, rating_before: 1500 });
    const [bot, version] = [await ratingsOf("bot"), await ratingsOf("bot_version")];
    expect([bot.seasonId, bot.rows[0].botId]).toEqual([next, bots[B].botId]);
    expect(version.profile).toMatchObject({ name: "Primavera", initial: 1500 });
    await sane(next);
    await sane("season-1");
  });

  it("un resultado que llega tarde a la cerrada no entra en ninguno de los tres, y su perfil no se toca", async () => {
    const before = await scored("season-1");
    const t = await h.db("tournaments").where({ season_id: "season-1", format: "teams" }).first("id");
    const late = await battleOver(
      t.id,
      9,
      { id: teams[0], bots: [bots[A], bots[B]] },
      { id: teams[1], bots: [bots[C], rivals[0]] },
    );
    expect(await applyBattleRating(h.db, late)).toBe(false);
    expect(await applyScopedRatings(h.db, late)).toEqual({ bot_version: 0, team: 0 });
    expect(await scored("season-1")).toEqual(before);
    const r = await call("put", "/admin/rating-seasons/season-1", { profileId: null });
    expect([r.status, r.body.error]).toEqual([409, "season_closed"]);
  });

  it("sin ninguna oficial abierta, las listas de Elo salen vacías y no inventan una vigente", async () => {
    await h.db("tournaments").whereNotIn("state", ["finished", "cancelled"]).update({ state: "cancelled" });
    const closed = await action(next, "close");
    expect([closed.status, closed.body.state]).toEqual([200, "closed"]);
    expect(await ratingsOf("bot")).toMatchObject({ seasonId: null, rows: [], total: 0 });
    const history = `/ratings/history?scope=bot&subjectId=${bots[A].botId}&mode=deathmatch`;
    expect(await ok("get", history)).toMatchObject({ seasonId: null, rating: null, events: [] });
    expect((await ok("get", `${history}&seasonId=season-1`)).events).toHaveLength(16);
    expect((await call("get", "/admin/ratings/compare")).body.error).toBe("season_not_found");
    expect((await call("get", "/ratings?scope=bot&seasonId=no-existe")).body.error).toBe("season_not_found");
  });
});
