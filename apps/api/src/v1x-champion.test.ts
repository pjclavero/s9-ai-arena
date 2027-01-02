/**
 * v1x:A · Anular un resultado y revisar al campeón, con PostgreSQL real, la API con su rol y el worker con el suyo
 * (docs/technical/champion-review.md). Cada torneo lo juega el worker de verdad antes de anular nada.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Knex } from "knex";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { tokenFor } from "./testing/helpers.js";
import { DEFAULT_RULESET_ID, DEV_PASSWORD, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { createApp } from "./app.js";
import type { JobRow } from "../../tournament-worker/src/queue.js";
import { handleProcessResult, lockTournament } from "../../tournament-worker/src/results.js";
import {
  annulBattleInTrx,
  handleUpdateStandings,
  revertOfficialBattle,
} from "../../tournament-worker/src/standings.js";
import { createBots, registerSeason, type TestBot } from "../../tournament-worker/src/testing/fixtures.js";

type Body = Record<string, any>;
let h: TestDbHandle;
let app: Express;
let worker: Knex;
let bots: TestBot[];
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

interface Side {
  id: string;
  bots: TestBot[];
}
const solo = (i: number): Side => ({ id: bots[i].botId, bots: [bots[i]] });

/** Enfrentamiento de una sola batalla que gana el local, ya jugada pero sin procesar. */
async function played(t: string, round: number, home: Side, away: Side, extra: Body = {}): Promise<string> {
  const { mode } = await h.db("tournaments").where({ id: t }).first("mode");
  const pairing = {
    slot: extra.slot ?? `S${round}-${++seq}`,
    round,
    bracket: extra.bracket ?? "main",
    home: home.id,
    away: away.id,
  };
  const same = extra.sameMatchAs && (await h.db("battles").where({ id: extra.sameMatchAs }).first("match_id"));
  const [m] = same
    ? [{ id: same.match_id }]
    : await h
        .db("matches")
        .insert({
          tournament_id: t,
          round,
          slot: pairing.slot,
          state: "running",
          final: extra.final === true,
          pairing: JSON.stringify(pairing),
        })
        .returning("id");
  const [b] = await h
    .db("battles")
    .insert({
      tournament_id: t,
      match_id: m.id,
      status: "finished",
      official: true,
      mode,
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
async function newTournament(extra: Body = {}, sides = [solo(0), solo(1), solo(2)]): Promise<string> {
  const [{ id }] = await h
    .db("tournaments")
    .insert({
      name: `Torneo ${++seq}`,
      format: "league",
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      state: "running",
      ...extra,
    })
    .returning("id");
  for (const [i, s] of sides.entries())
    for (const b of s.bots)
      await h.db("entries").insert({
        tournament_id: id,
        bot_id: b.botId,
        version: 1,
        loadout_revision: 1,
        frozen: true,
        team_id: extra.format === "teams" ? s.id : null,
        created_at: new Date(1e12 + i),
      });
  return id;
}
/** Liga de tres: Ana gana a los dos y Blas a Ciro. Devuelve Ana–Blas, Ana–Ciro y Blas–Ciro. */
async function league(extra: Body = {}): Promise<{ id: string; battles: string[] }> {
  const id = await newTournament(extra);
  const battles = [
    await played(id, 1, solo(0), solo(1)),
    await played(id, 2, solo(0), solo(2)),
    await played(id, 3, solo(1), solo(2)),
  ];
  await settle(battles);
  expect(await champ(id)).toEqual(["firm", bots[0].botId]);
  return { id, battles };
}
const champ = async (id: string) => {
  const t = await h.db("tournaments").where({ id }).first();
  return [t.champion_status, t.format === "teams" ? t.champion_team_id : t.champion_bot_id];
};
const preview = (battle: string) => ok("post", `/admin/battles/${battle}/annul/preview`);
const annul = (battle: string, body: Body = {}, who = "admin") =>
  call(
    "post",
    `/admin/battles/${battle}/annul`,
    {
      reason: "El mapa estaba mal",
      confirmPhrase: `ANULAR RESULTADO ${battle.slice(0, 8)}`,
      password: DEV_PASSWORD,
      ...body,
    },
    who,
  );
const annulled = async (battle: string) => {
  const r = await annul(battle);
  expect([r.status, r.body]).toMatchObject([200, { battleId: battle, annulled: true }]);
  await settle([]); // el Elo lo devuelve el worker, con su rol
  return r.body.championStatus;
};
const review = (id: string) => ok("get", `/admin/tournaments/${id}/champion`);
async function decide(id: string, decision: string, body: Body = {}) {
  const { version, confirmPhrases } = await review(id);
  return call("post", `/admin/tournaments/${id}/champion`, {
    decision,
    version,
    reason: "Visto en la revisión",
    confirmPhrase: confirmPhrases[decision],
    password: DEV_PASSWORD,
    ...body,
  });
}
/** Todo lo que se puntúa o se guarda, para comprobar que algo no ha cambiado nada. */
const everything = async () =>
  JSON.stringify(
    await Promise.all(
      [
        "ratings",
        "rating_events",
        "scoped_ratings",
        "scoped_rating_events",
        "standings",
        "battles",
        "matches",
        "tournaments",
        "tournament_champion_events",
      ].map(async (t) =>
        (await h.db(t).orderByRaw("1, 2, 3")).map(({ updated_at: _u, ...r }: Body) => r).sort((a, b) => cmp(a, b)),
      ),
    ),
  );
const cmp = (a: Body, b: Body) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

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
  bots = await createBots(h.db, 4, "campeon");
  teams = [];
  for (const i of [0, 2])
    teams.push(
      (
        await h
          .db("teams")
          .insert({ name: `Equipo ${i}`, captain_id: bots[i].ownerId })
          .returning("id")
      )[0].id,
    );
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

describe("anular un resultado", () => {
  it("sólo un administrador, con contraseña, frase y motivo; y sin ellos no cambia nada", async () => {
    const { battles } = await league();
    const before = await everything();
    for (const who of ["organizer", "user"]) {
      expect((await annul(battles[0], {}, who)).status).toBe(403);
      expect((await call("post", `/admin/battles/${battles[0]}/annul/preview`, undefined, who)).status).toBe(403);
    }
    expect((await annul(battles[0], {}, "anon")).status).toBe(401);
    expect((await annul(battles[0], { password: "otra" })).status).toBe(401);
    for (const bad of [{ confirmPhrase: "ANULAR" }, { reason: " " }, { reason: "a\u0000" }, { reason: undefined }])
      expect((await annul(battles[0], bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await call("post", "/admin/battles/no-es-un-id/annul/preview")).status).toBe(404);
    expect(await everything()).toBe(before);
  });

  it("la vista previa acierta en todo y no cambia nada; anular devuelve los Elo y deja al campeón provisional", async () => {
    const { id, battles } = await league();
    const before = await everything();
    // Ana pierde su victoria sobre Blas y empata a 3 con él: el directo ya no existe, y manda la diferencia.
    await annulled(battles[1]); // Ana–Ciro: sigue primera por su directo con Blas
    expect(await champ(id)).toEqual(["firm", bots[0].botId]);
    const half = await everything();
    expect(half).not.toBe(before);

    const plan = await preview(battles[0]);
    expect(await everything()).toBe(half);
    expect(plan).toMatchObject({
      tournament: { id, state: "finished" },
      champion: { current: { id: bots[0].botId }, computed: { id: bots[1].botId }, status: "provisional" },
      championship: null,
      laterMatches: [],
    });
    expect(plan.table.map((r: Body) => [r.id, r.before, r.after])).toEqual([
      [bots[1].botId, { rank: 2, total: 3 }, { rank: 1, total: 3 }],
      [bots[0].botId, { rank: 1, total: 3 }, { rank: 2, total: 0 }],
    ]);
    expect(plan.ratings.map((r: Body) => r.scope)).toEqual(["bot", "bot", "bot_version", "bot_version"]);

    expect(await annulled(battles[0])).toBe("provisional");
    for (const r of plan.ratings.filter((x: Body) => x.scope === "bot")) {
      const bot = await h.db("bots").where({ name: r.name }).first("id");
      expect(Number((await h.db("ratings").where({ bot_id: bot.id }).first("rating")).rating)).toBeCloseTo(r.to, 9);
    }
    expect(await h.db("scoped_rating_events").where({ battle_id: battles[0], reverted: false })).toEqual([]);
    expect(await champ(id)).toEqual(["provisional", bots[0].botId]);

    const log = await h.db("audit_log").where({ target: `battle:${battles[0]}`, action: "battle.annulled" });
    const admin = await h.db("users").where({ email: DEV_USERS.admin }).first("id");
    expect(log.map((r: Body) => [r.actor_id, r.detail])).toEqual([
      [admin.id, { reason: "El mapa estaba mal", tournamentId: id }],
    ]);
    // La clasificación de la temporada ya no cuenta esas dos victorias.
    const compare = await ok("get", "/admin/ratings/compare?seasonId=season-1&mode=deathmatch");
    expect(compare.scopes.map((s: Body) => s.total)).toEqual([0, 0, 0]);
  });

  it("dos veces no: ni seguidas ni a la vez", async () => {
    const { battles } = await league();
    const both = await Promise.all([annul(battles[0]), annul(battles[0])]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const after = await everything();
    for (const r of [await annul(battles[0]), await call("post", `/admin/battles/${battles[0]}/annul/preview`)])
      expect([r.status, r.body.error]).toEqual([409, "battle_already_annulled"]);
    expect(await everything()).toBe(after);
    expect(await h.db("audit_log").where({ target: `battle:${battles[0]}`, action: "battle.annulled" })).toHaveLength(
      1,
    );
  });

  it("ni una de práctica, ni una sin resultado deportivo", async () => {
    const { battles } = await league();
    await h.db("battles").where({ id: battles[0] }).update({ official: false });
    await h
      .db("battles")
      .where({ id: battles[1] })
      .update({ result: JSON.stringify({ winner: null, endReason: "technical_limit" }) });
    for (const b of battles.slice(0, 2)) expect((await annul(b)).body.error).toBe("battle_not_annullable");
  });

  it("en una temporada cerrada se rechaza y no cambia nada, también si la batalla no es de un torneo", async () => {
    await registerSeason(h.db, "pasada");
    const { battles } = await league({ season_id: "pasada" });
    // Sin torneo no se ofrece en la web; por consola, la temporada la dice su apunte de Elo.
    await h.db("battles").where({ id: battles[2] }).update({ tournament_id: null, match_id: null });
    expect((await annul(battles[2])).body.error).toBe("battle_not_annullable");
    await h.db("seasons").where({ id: "pasada" }).update({ state: "closed", closed_at: new Date() });
    const before = await everything();
    expect((await annul(battles[0])).body.error).toBe("season_closed");
    expect(await revertOfficialBattle(h.db, battles[2])).toBe("season_closed");
    expect(await everything()).toBe(before);
  });

  it("la temporada no se cierra hasta que el worker devuelve el Elo", async () => {
    await registerSeason(h.db, "cierre");
    const { id, battles } = await league({ season_id: "cierre" });
    const closing = async () => (await ok("post", "/admin/seasons/cierre/preview", { action: "close" })).blockers;
    expect(await closing()).toEqual([]);
    expect((await annul(battles[0])).status).toBe(200);
    expect(await closing()).toMatchObject([{ kind: "annulment", id: battles[0], battles: 1 }]);
    // Descartado el trabajo, el Elo sigue sin volver: ni se cierra ni se queda sin arreglo.
    const jobs = () =>
      h.db("jobs").whereRaw("payload->>'battleId' = ?", [battles[0]]).where({ kind: "update_standings" });
    const retry = (who = "admin") => call("post", `/admin/battles/${battles[0]}/annul/retry`, undefined, who);
    const pending = async (who: string) =>
      (await ok("get", `/battles/${battles[0]}`, undefined, who)).ratingReturnPending;
    for (const status of ["queued", "needs_review"]) {
      await jobs().whereNot({ status: "done" }).update({ status });
      expect((await retry()).body.error).toBe("rating_return_queued");
    }
    await jobs().where({ status: "needs_review" }).update({ status: "failed" });
    expect(await closing()).toMatchObject([{ kind: "annulment", id: battles[0] }]);
    expect((await retry("organizer")).status).toBe(403);
    const organizer = await h.db("users").where({ email: DEV_USERS.organizer }).first("id");
    await h.db("tournaments").where({ id }).update({ created_by: organizer.id });
    expect([await pending("admin"), await pending("organizer")]).toEqual([true, undefined]);
    expect((await Promise.all([retry(), retry()])).map((r) => r.status).sort()).toEqual([202, 409]);
    await settle([]);
    expect(await pending("admin")).toBe(false);
    expect((await retry()).body.error).toBe("rating_already_returned");
    expect(
      await h.db("audit_log").where({ action: "battle.rating_return_retried", target: `battle:${battles[0]}` }),
    ).toHaveLength(1);
    expect(await closing()).toEqual([]);
    expect(await h.db("rating_events").where({ battle_id: battles[0], reverted: false })).toEqual([]);
  });

  it("el worker devuelve el Elo de una anulada, pero no puede anular ni volver a ponerlo", async () => {
    const { battles } = await league();
    await annulled(battles[0]);
    for (const book of ["rating_events", "scoped_rating_events"])
      for (const [battle_id, reverted] of [
        [battles[1], true], // sin anular
        [battles[0], false], // ya devuelto
      ] as const)
        await expect(worker(book).where({ battle_id }).update({ reverted }), book).rejects.toMatchObject({
          code: "42501",
        });
    // La guarda no se fía del search_path de quien llama.
    await expect(
      worker.transaction(async (trx) => {
        await trx.raw("SET LOCAL search_path = pg_catalog");
        await trx.raw("UPDATE public.rating_events SET reverted = true WHERE battle_id = ?", [battles[1]]);
      }),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("los puestos de la vista previa son los de la ficha, en cualquier formato", async () => {
    const table = async (id: string) =>
      (await ok("get", `/tournaments/${id}/points-table`)).rows.map((r: Body) => [r.participantId, r.rank, r.total]);
    for (const format of ["league", "single_elimination", "double_elimination"]) {
      const id = await newTournament({ format }, [solo(0), solo(1), solo(2), solo(3)]);
      const bracket = format === "league" ? "main" : "winners";
      const games = [
        await played(id, 1, solo(0), solo(3), { bracket }),
        await played(id, 1, solo(1), solo(2), { bracket }),
        await played(id, 2, solo(1), solo(0), { bracket, final: format !== "league" }),
      ];
      await settle(games);
      const before = new Map((await table(id)).map((r: unknown[]) => [r[0], r.slice(1)]));
      const plan = await preview(games[2]);
      await annulled(games[2]);
      const moved = (await table(id)).filter((r: unknown[]) => `${before.get(r[0])}` !== `${r.slice(1)}`);
      expect(moved, format).not.toEqual([]);
      expect(
        plan.table.map((r: Body) => [r.id, r.after.rank, r.after.total]),
        format,
      ).toEqual(moved);
      for (const r of plan.table) expect([r.before.rank, r.before.total], format).toEqual(before.get(r.id));
    }
  });

  it("repetir el trabajo de una batalla normal ya puntuada no cambia nada", async () => {
    const { id, battles } = await league();
    const before = await everything();
    const job = { payload: { tournamentId: id, battleId: battles[0] } } as unknown as JobRow;
    await handleUpdateStandings(job, { db: worker, workerId: "w" } as never);
    const scored = (dump: string) => JSON.stringify((JSON.parse(dump) as unknown[]).filter((_, i) => i !== 4));
    expect(scored(await everything())).toBe(scored(before)); // la 4 es `standings`, que se rehace entera
    expect(await h.db("rating_events").where({ battle_id: battles[0], reverted: true })).toEqual([]);
  });

  it("con la temporada ya cerrada la devolución no toca el Elo", async () => {
    await registerSeason(h.db, "tarde");
    const { battles } = await league({ season_id: "tarde" });
    expect((await annul(battles[0])).status).toBe(200);
    await h.db("seasons").where({ id: "tarde" }).update({ state: "closed", closed_at: new Date() });
    const before = [await h.db("ratings").orderBy("bot_id"), await h.db("scoped_ratings").orderBy("subject_id")];
    await settle([]);
    expect([await h.db("ratings").orderBy("bot_id"), await h.db("scoped_ratings").orderBy("subject_id")]).toEqual(
      before,
    );
    expect(await h.db("rating_events").where({ battle_id: battles[0], reverted: true })).toEqual([]);
  });

  /** Hace `work` con el torneo cerrado a los demás y `request` ya esperando a que se suelte. */
  async function crossing(id: string, request: () => Promise<Body>, work: (trx: Knex.Transaction) => Promise<unknown>) {
    let waiting!: Promise<Body>;
    await h.db.transaction(async (trx) => {
      await lockTournament(trx, id);
      let answered = false;
      waiting = request().finally(() => (answered = true));
      const queued = async () =>
        (await h.db.raw("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows.length > 0;
      while (!(await queued())) {
        if (answered) throw new Error("no ha esperado al cerrojo del torneo");
        await new Promise((r) => setTimeout(r, 20));
      }
      await work(trx);
    });
    return waiting;
  }

  it("anular espera a que el torneo acabe de cerrarse, y ve a su campeón", async () => {
    const { id, battles } = await league();
    await annulled(battles[1]);
    await h.db("tournaments").where({ id }).update({ state: "running", champion_bot_id: null });
    const r = await crossing(
      id,
      () => annul(battles[0]),
      (trx) => trx("tournaments").where({ id }).update({ state: "finished", champion_bot_id: bots[0].botId }),
    );
    expect([r.status, r.body.championStatus]).toEqual([200, "provisional"]);
  });

  it("decidir espera a una anulación en marcha, y entonces ya no vale lo que se leyó", async () => {
    const { id, battles } = await league();
    await annulled(battles[1]);
    await annulled(battles[0]);
    const { version, confirmPhrases } = await review(id);
    const r = await crossing(
      id,
      () => decide(id, "ratify", { version, confirmPhrase: confirmPhrases.ratify }),
      (trx) => annulBattleInTrx(trx, battles[2], { actorId: null, reason: "otra" }),
    );
    expect(r.body.error).toBe("version_conflict");
    expect(await champ(id)).toEqual(["provisional", bots[0].botId]);
  });

  it("no avisa de ningún cruce si el ganador del enfrentamiento no cambia", async () => {
    const id = await newTournament({ format: "single_elimination" }, [solo(0), solo(1), solo(2), solo(3)]);
    const semi = await played(id, 1, solo(1), solo(0), { bracket: "winners" });
    const second = await played(id, 1, solo(1), solo(0), { bracket: "winners", sameMatchAs: semi });
    const other = await played(id, 1, solo(2), solo(3), { bracket: "winners" });
    const final = await played(id, 2, solo(1), solo(2), { bracket: "winners", final: true });
    await settle([semi, second, other, final]);
    expect((await preview(semi)).laterMatches).toEqual([]); // le queda la otra partida
    await annulled(semi);
    expect((await preview(second)).laterMatches).toHaveLength(1);
  });

  it("avisa de los cruces que salieron de ese resultado, y no los rehace", async () => {
    const id = await newTournament({ format: "single_elimination" }, [solo(0), solo(1), solo(2), solo(3)]);
    const semi = await played(id, 1, solo(1), solo(0), { bracket: "winners" });
    const other = await played(id, 1, solo(2), solo(3), { bracket: "winners" });
    const final = await played(id, 2, solo(1), solo(2), { bracket: "winners", final: true });
    await settle([semi, other, final]);
    expect(await champ(id)).toEqual(["firm", bots[1].botId]);
    const matches = await h.db("matches").where({ tournament_id: id }).orderBy("id");

    const names = async (i: number) => (await h.db("bots").where({ id: bots[i].botId }).first("name")).name;
    expect((await preview(semi)).laterMatches).toMatchObject([
      { round: 2, home: await names(1), away: await names(2), played: true },
    ]);
    expect((await preview(final)).laterMatches).toEqual([]);
    expect(await annulled(semi)).toBe("firm"); // la final sigue siendo suya
    expect(await h.db("matches").where({ tournament_id: id }).orderBy("id")).toEqual(matches);

    // Sin su única batalla, la final no tiene ganador: no se propone ninguno.
    expect(await annulled(final)).toBe("provisional");
    expect(await review(id)).toMatchObject({ champion: { id: bots[1].botId }, computed: null });
  });

  it("doble eliminación: anulada la gran final, la segunda que se cerró sin jugarse tampoco da campeón", async () => {
    const id = await newTournament({ format: "double_elimination" }, [solo(0), solo(1)]);
    const upper = await played(id, 1, solo(0), solo(1), { bracket: "winners", slot: "W1M1" });
    const pairing = { slot: "GF2", round: 3, bracket: "grand_final", home: null, away: null, conditionalOn: "W1M1" };
    const sources = { homeSource: { slot: "GF", take: "winner" }, awaySource: { slot: "GF", take: "loser" } };
    await h.db("matches").insert({
      tournament_id: id,
      round: 3,
      slot: "GF2",
      state: "scheduled",
      final: true,
      pairing: JSON.stringify({ ...pairing, ...sources }),
    });
    const gf = await played(id, 2, solo(0), solo(1), { bracket: "grand_final", slot: "GF" });
    await settle([upper, gf]);
    expect(await champ(id)).toEqual(["firm", bots[0].botId]);
    const second = await h.db("matches").where({ tournament_id: id, slot: "GF2" }).first();
    expect([second.state, await h.db("battles").where({ match_id: second.id })]).toEqual(["finished", []]);

    expect((await preview(gf)).champion).toMatchObject({
      current: { id: bots[0].botId },
      computed: null,
      status: "provisional",
    });
    expect(await annulled(gf)).toBe("provisional");
    expect(await champ(id)).toEqual(["provisional", bots[0].botId]);
  });

  it("se ve que está anulada, sin el motivo", async () => {
    const { id, battles } = await league({ broadcast: true });
    await annulled(battles[0]);
    const shown = async (b: string) => (await ok("get", `/battles/${b}`)).annulled;
    expect([await shown(battles[0]), await shown(battles[1])]).toEqual([true, undefined]);
    for (const path of [`/battles/${battles[0]}`, `/tournaments/${id}`])
      expect(JSON.stringify(await ok("get", path))).not.toContain("El mapa estaba mal");
  });
});

describe("el campeón", () => {
  /** Liga en la que Ana ya no es la primera: queda provisional y sale Blas. */
  async function doubtful(extra: Body = {}) {
    const t = await league(extra);
    await annulled(t.battles[1]);
    await annulled(t.battles[0]);
    return t;
  }
  const publicly = async (id: string) => (await ok("get", `/tournaments/${id}`, undefined, "anon")).championReview;

  it("firme, no se toca; provisional, se ratifica con motivo y queda quién, cuándo y por qué", async () => {
    const firm = await league();
    expect(await publicly(firm.id)).toBeNull();
    expect((await decide(firm.id, "ratify")).body.error).toBe("champion_not_in_doubt");
    expect((await decide(firm.id, "rectify", { championId: bots[1].botId })).body.error).toBe("champion_not_in_doubt");

    const { id, battles } = await doubtful();
    expect(await publicly(id)).toMatchObject({ status: "provisional", champion: { id: bots[0].botId } });
    const scored = async () =>
      JSON.stringify([await h.db("ratings").orderBy("bot_id"), await h.db("standings").orderBy("bot_id")]);
    const before = await scored();
    for (const bad of [{ reason: "" }, { confirmPhrase: "RATIFICAR" }, { version: undefined }, { decision: "otra" }])
      expect((await decide(id, "ratify", bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await decide(id, "ratify", { password: "otra" })).status).toBe(401);
    expect((await decide(id, "ratify", { version: 0 })).body.error).toBe("version_conflict");
    const r = await decide(id, "ratify");
    expect([r.status, r.body]).toMatchObject([200, { status: "ratified", champion: { id: bots[0].botId } }]);
    expect(r.body.history).toMatchObject([
      {
        status: "ratified",
        reason: "Visto en la revisión",
        battleId: null,
        previous: { id: bots[0].botId },
        champion: { id: bots[0].botId },
        computed: { id: bots[1].botId },
      },
      { status: "provisional", reason: "El mapa estaba mal", battleId: battles[0] },
    ]);
    const { display_name } = await h.db("users").where({ email: DEV_USERS.admin }).first("display_name");
    for (const e of r.body.history) expect([e.by, Date.parse(e.at) > 0]).toEqual([display_name, true]);
    expect(await scored()).toBe(before);
    expect(await publicly(id)).toEqual({
      status: "ratified",
      champion: { id: bots[0].botId, name: expect.any(String) },
    });
    expect((await decide(id, "ratify")).body.error).toBe("champion_not_in_doubt");
  });

  it("se rectifica sólo hacia un participante, con el calculado como propuesta, y queda en la auditoría", async () => {
    const { id } = await doubtful();
    const r = await review(id);
    expect([r.computed.id, r.participants.map((p: Body) => p.id).sort()]).toEqual([
      bots[1].botId,
      [0, 1, 2].map((i) => bots[i].botId).sort(),
    ]);
    for (const championId of [bots[3].botId, bots[0].botId, undefined, "x"])
      expect((await decide(id, "rectify", { championId })).status, String(championId)).toBe(400);
    expect(await champ(id)).toEqual(["provisional", bots[0].botId]);
    expect((await decide(id, "rectify", { championId: bots[1].botId })).status).toBe(200);
    expect(await champ(id)).toEqual(["rectified", bots[1].botId]);
    expect(await publicly(id)).toMatchObject({ status: "rectified", champion: { id: bots[1].botId } });
    const names = Object.fromEntries((await h.db("bots").select("id", "name")).map((b: Body) => [b.id, b.name]));
    const log = await h.db("audit_log").where({ action: "tournament.champion_rectified" }).first();
    expect([log.target, log.detail]).toEqual([
      `tournament:${id}`,
      { reason: "Visto en la revisión", previousName: names[bots[0].botId], newName: names[bots[1].botId] },
    ]);
    // Un error al rectificar tiene arreglo, y el historial guarda los dos pasos.
    expect((await decide(id, "rectify", { championId: bots[0].botId })).status).toBe(200);
    expect((await review(id)).history.map((e: Body) => e.status)).toEqual(["rectified", "rectified", "provisional"]);
  });

  it("si después de decidirlo se anula otra batalla, vuelve a provisional y no cambia solo", async () => {
    const { id, battles } = await doubtful();
    await decide(id, "ratify");
    expect(await annulled(battles[2])).toBe("provisional");
    expect(await champ(id)).toEqual(["provisional", bots[0].botId]);
    expect((await review(id)).history.map((e: Body) => e.status)).toEqual(["provisional", "ratified", "provisional"]);
  });

  it("de dos decisiones a la vez sólo vale una", async () => {
    const { id } = await doubtful();
    const both = await Promise.all([decide(id, "ratify"), decide(id, "rectify", { championId: bots[1].botId })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await review(id)).history).toHaveLength(2);
  });

  it("sólo lo lleva un administrador, y al público no le llega ni el motivo ni quién", async () => {
    const { id } = await doubtful();
    for (const who of ["organizer", "user"]) {
      expect((await call("get", `/admin/tournaments/${id}/champion`, undefined, who)).status).toBe(403);
      expect((await call("post", `/admin/tournaments/${id}/champion`, {}, who)).status).toBe(403);
    }
    await decide(id, "rectify", { championId: bots[1].botId, reason: "motivo interno" });
    for (const path of [`/tournaments/${id}`, `/tournaments/${id}/points-table`]) {
      const shown = JSON.stringify(await ok("get", path, undefined, "anon"));
      expect(shown).toContain("rectified");
      expect(shown).not.toContain("motivo interno");
      expect(shown).not.toContain("El mapa estaba mal");
    }
  });

  it("un campeón con el bot privado sale sin identificar", async () => {
    const { id } = await doubtful();
    await h.db("bots").where({ id: bots[0].botId }).update({ visibility: "private" });
    expect(await publicly(id)).toEqual({ status: "provisional", champion: { id: null, name: "Bot privado" } });
    await h.db("bots").where({ id: bots[0].botId }).update({ visibility: "public" });
  });

  it("con la temporada cerrada se decide el que ya era provisional, sin mover Elo ni clasificación", async () => {
    await registerSeason(h.db, "cerrada");
    const { id, battles } = await doubtful({ season_id: "cerrada" });
    await h.db("seasons").where({ id: "cerrada" }).update({ state: "closed", closed_at: new Date() });
    const scored = async () =>
      JSON.stringify(
        await Promise.all(
          ["ratings", "rating_events", "scoped_ratings", "scoped_rating_events", "standings"].map((t) =>
            h.db(t).where({ season_id: "cerrada" }).orderByRaw("1, 2, 3, 4"),
          ),
        ),
      );
    const before = await scored();
    expect((await annul(battles[2])).body.error).toBe("season_closed");
    expect((await review(id)).seasonClosed).toBe(true);
    expect((await decide(id, "rectify", { championId: bots[1].botId })).status).toBe(200);
    expect(await champ(id)).toEqual(["rectified", bots[1].botId]);
    expect(await scored()).toBe(before);
  });

  it("por equipos igual; y en uno de la V1, que no lo guardaba, se conserva el que se enseñaba", async () => {
    const sides: Side[] = [
      { id: teams[0], bots: [bots[0], bots[1]] },
      { id: teams[1], bots: [bots[2], bots[3]] },
    ];
    for (const old of [false, true]) {
      const id = await newTournament({ format: "teams", mode: "team_deathmatch" }, sides);
      const games = [
        await played(id, 1, sides[0], sides[1]),
        await played(id, 2, sides[0], sides[1]),
        await played(id, 3, sides[1], sides[0]),
      ];
      await settle(games);
      expect(await champ(id)).toEqual(["firm", teams[0]]);
      if (old) await h.db("tournaments").where({ id }).update({ champion_team_id: null });
      const plan = await preview(games[0]);
      expect(plan.ratings.filter((r: Body) => r.scope === "team").map((r: Body) => r.name)).toEqual([
        "Equipo 0",
        "Equipo 2",
      ]);
      // Una a una: el directo queda igualado, y también la diferencia; manda el orden de inscripción.
      expect(await annulled(games[0])).toBe("firm");
      expect(await champ(id)).toEqual(["firm", old ? null : teams[0]]);
      expect(await annulled(games[1])).toBe("provisional");
      expect(await champ(id)).toEqual(["provisional", teams[0]]);
      expect((await review(id)).computed).toEqual({ id: teams[1], name: "Equipo 2" });
      expect((await decide(id, "rectify", { championId: teams[1] })).status).toBe(200);
      expect(await champ(id)).toEqual(["rectified", teams[1]]);
    }
  });

  it("en un campeonato: la vista previa dice cómo queda, con sus reglas fijadas, y decidir no mueve sus puntos", async () => {
    const t = (await ok("get", "/rule-templates")).items.find(
      (x: Body) => x.kind === "championship" && x.scope === "platform",
    );
    const a = await newTournament({ state: "open" });
    const c = await ok("post", "/championships", { name: "Copa", participantKind: "bot" });
    let cup = await ok("put", `/championships/${c.id}/tournaments`, { version: c.version, tournamentIds: [a] });
    cup = await ok("put", `/championships/${c.id}/rules`, {
      version: cup.version,
      templateId: t.templateId,
      templateVersion: t.version,
    });
    await ok("post", `/championships/${c.id}/state`, { version: cup.version, state: "active" });
    // Con una versión nueva de la plantilla: manda la copia.
    await ok("post", `/rule-templates/${t.templateId}/versions`, {
      expectedVersion: t.version,
      scoring: { ...t.scoring, byPosition: [7, 5, 3] },
    });
    await h.db("tournaments").where({ id: a }).update({ state: "running" });
    const games = [await played(a, 1, solo(0), solo(1)), await played(a, 2, solo(2), solo(1))];
    const extra = await played(a, 3, solo(0), solo(1)); // se anula antes de cerrar: no merece aviso
    await settle([...games, extra]);
    const points = async () =>
      (await ok("get", `/championships/${c.id}/table`)).rows.map((r: Body) => [r.participantId, r.total]);
    const was = await points();
    expect(was.map((r: unknown[]) => r[1])).toEqual([25, 18, 15]);
    expect(was[0][0]).toBe(bots[0].botId);

    // Cerrado también cambia: la vista previa lo dice, y después se le avisa a un administrador y a nadie más.
    const late = async (who: string) => [
      (await ok("get", `/championships/${c.id}`, undefined, who)).annulledAfterClose,
      (await ok("get", "/championships", undefined, who)).items.find((x: Body) => x.id === c.id).annulledAfterClose,
    ];
    expect(await late("admin")).toEqual([undefined, undefined]);
    await annulled(extra);
    const open = await ok("get", `/championships/${c.id}`);
    await ok("post", `/championships/${c.id}/state`, { version: open.version, state: "closed" });
    expect(await late("admin")).toEqual([[], []]);

    const plan = await preview(games[0]);
    expect(await points()).toEqual(was);
    expect(plan.championship).toMatchObject({ id: c.id, name: "Copa", state: "closed" });
    await annulled(games[0]);
    const one = [{ battleId: games[0], tournamentId: a, at: expect.any(String) }];
    expect(await late("admin")).toEqual([one, one]);
    expect(await late("organizer")).toEqual([undefined, undefined]);
    const now = await points();
    expect(now[0]).toEqual([bots[2].botId, 25]);
    for (const x of plan.championship.changes)
      expect([x.id, x.after.total]).toEqual(now.find((r: unknown[]) => r[0] === x.id));
    expect(plan.championship.changes.map((x: Body) => x.id)).toContain(bots[2].botId);

    const r = await decide(a, "ratify");
    expect(r.body.championship).toMatchObject({ name: "Copa" });
    expect(r.body.championship.rows[0]).toMatchObject({ id: bots[2].botId, fromTournament: 25 });
    expect(await points()).toEqual(now);
  });
});
