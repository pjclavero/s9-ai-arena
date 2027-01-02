/**
 * v1x:A · Temporadas de principio a fin, con PostgreSQL real, la API con su rol y los manejadores reales del worker con el
 * suyo (docs/technical/seasons.md). Sigue el orden que seguirá el propietario: pasar la V1 a pruebas, abrir la primera
 * oficial, jugar un torneo de prueba y otro oficial, cerrar y consultar el histórico.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Knex } from "knex";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { tokenFor } from "./testing/helpers.js";
import { DEFAULT_RULESET_ID, DEV_PASSWORD, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { createApp } from "./app.js";
import { openSeasonFor } from "./services/seasons.js";
import { clearStandingsCache } from "./services/standings.js";
import type { JobRow } from "../../tournament-worker/src/queue.js";
import { applyBattleRating } from "../../tournament-worker/src/ratings.js";
import { handleProcessResult } from "../../tournament-worker/src/results.js";
import { seasonAcceptsResults } from "../../tournament-worker/src/season.js";
import {
  handleUpdateStandings,
  recomputeSeasonStandings,
  revertOfficialBattle,
} from "../../tournament-worker/src/standings.js";
import { createBots, type TestBot } from "../../tournament-worker/src/testing/fixtures.js";

let h: TestDbHandle;
let app: Express;
let worker: Knex;
let bots: TestBot[];
const tok: Record<string, string> = {};

type Body = Record<string, any>;
async function call(method: "get" | "post" | "patch" | "put", path: string, body?: Body, who = "admin") {
  let r = request(app)[method](path);
  if (tok[who]) r = r.set("Authorization", `Bearer ${tok[who]}`);
  return body ? r.send(body) : r;
}
const seasonOf = async (id: string): Promise<Body> =>
  (await call("get", "/admin/seasons")).body.items.find((s: Body) => s.id === id);
const draft = async (name: string, kind: string): Promise<Body> =>
  (await call("post", "/admin/seasons", { name, kind })).body;
const preview = async (id: string, action: string): Promise<Body> =>
  (await call("post", `/admin/seasons/${id}/preview`, { action })).body;
/** Confirma lo que dice la vista previa (la de ahora, si no se da otra). */
async function run(id: string, action: string, extra: Body = {}, seen?: Body) {
  const p = seen ?? (await preview(id, action));
  return call("post", `/admin/seasons/${id}/${action}`, {
    version: p.season.version,
    closesSeasonId: p.closes?.id ?? null,
    reason: "prueba",
    confirmPhrase: p.confirmPhrase,
    password: DEV_PASSWORD,
    ...extra,
  });
}
const newTournament = (extra: Body = {}, who = "organizer") =>
  call(
    "post",
    "/tournaments",
    { name: "t", format: "league", mode: "deathmatch", rulesetId: DEFAULT_RULESET_ID, ...extra },
    who,
  );

/** Deja el torneo en juego con una batalla oficial ya terminada, a falta de procesar su resultado. */
async function battleOver(tournamentId: string): Promise<string> {
  const [a, b] = bots;
  for (const x of [a, b])
    await h
      .db("entries")
      .insert({ tournament_id: tournamentId, bot_id: x.botId, version: 1, loadout_revision: 1, frozen: true });
  await h.db("tournaments").where({ id: tournamentId }).update({ state: "running" });
  const pairing = JSON.stringify({ slot: "S1", round: 1, bracket: "main", home: a.botId, away: b.botId });
  const [m] = await h
    .db("matches")
    .insert({ tournament_id: tournamentId, round: 1, slot: "S1", state: "running", pairing })
    .returning("id");
  const [battle] = await h
    .db("battles")
    .insert({
      tournament_id: tournamentId,
      match_id: m.id,
      status: "finished",
      official: true,
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      map_id: "mvp-arena-01",
      map_version: 1,
      result: JSON.stringify({ winner: "A", score: { A: 1, B: 0 }, endReason: "completed" }),
    })
    .returning("id");
  await h.db("participants").insert([
    { battle_id: battle.id, bot_id: a.botId, version: 1, team: "A", outcome: "win" },
    { battle_id: battle.id, bot_id: b.botId, version: 1, team: "B", outcome: "loss" },
  ]);
  return battle.id as string;
}
const settle = (battleId: string) =>
  handleProcessResult({ payload: { battleId } } as unknown as JobRow, { db: worker, workerId: "w" });
async function applyPending() {
  for (const job of (await h.db("jobs").where({ kind: "update_standings", status: "queued" })) as JobRow[]) {
    await handleUpdateStandings(job, { db: worker, workerId: "w" });
    await h.db("jobs").where({ id: job.id }).update({ status: "done" });
  }
}
async function play(tournamentId: string): Promise<string> {
  const battleId = await battleOver(tournamentId);
  await settle(battleId);
  await applyPending();
  return battleId;
}
const table = async (seasonId?: string): Promise<Body[]> => {
  clearStandingsCache();
  return (await call("get", `/standings?mode=deathmatch${seasonId ? `&seasonId=${seasonId}` : ""}`, undefined, "anon"))
    .body;
};
/** Todo lo que puntúa, para comprobar que no cambia ni una fila. */
const scored = async (seasonId: string) =>
  Promise.all(
    ["ratings", "rating_events", "standings"].map((t) => h.db(t).where({ season_id: seasonId }).orderByRaw("1, 2")),
  );
/** Sin la hora en que se reescribió la tabla: recalcularla no es cambiarla. */
const rowsOnly = (tables: Body[][]) => tables.map((rows) => rows.map(({ updated_at: _, ...r }) => r));
/** La petición sigue esperando a que se suelte un cerrojo. */
const waits = async (p: Promise<unknown>) =>
  (await Promise.race([p.then(() => false), new Promise((r) => setTimeout(() => r(true), 400))])) as boolean;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  for (const role of ["admin", "organizer", "user"] as const) tok[role] = await tokenFor(h.db, DEV_USERS[role]);
  app = createApp({ db: await h.as("s9_api"), adminUsersLimiter: { hit: () => true } as never });
  worker = await h.as("s9_worker");
  bots = await createBots(h.db, 2, "temporada");
}, 180_000);
afterAll(async () => {
  await h.stop();
});

describe("v1x:A · temporadas", () => {
  let v1Table: Body[];
  let v1Scored: unknown;
  let season: Body;

  it("recién desplegada: la V1 es la oficial, los torneos nacen en ella y puntúan como siempre", async () => {
    const list = (await call("get", "/seasons", undefined, "anon")).body;
    expect(list.currentSeasonId).toBe("season-1");
    expect(list.items).toHaveLength(1);
    const t = await newTournament();
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body).toMatchObject({ seasonId: "season-1", purpose: "official", championshipId: null, stage: null });
    await play(t.body.id);
    v1Table = await table();
    expect(v1Table.map((r) => [r.rank, r.rating, r.wins, r.losses])).toEqual([
      [1, 1012, 1, 0],
      [2, 988, 0, 1],
    ]);
    v1Scored = await scored("season-1");
  });

  it("sólo un administrador gestiona, y las tres acciones delicadas exigen contraseña, versión y frase", async () => {
    for (const who of ["organizer", "user"]) {
      expect((await call("post", "/admin/seasons", { name: "x", kind: "test" }, who)).status).toBe(403);
      expect((await call("post", "/admin/seasons/season-1/close", { password: DEV_PASSWORD }, who)).status).toBe(403);
    }
    for (const action of ["activate", "close", "convert"]) {
      expect((await run("season-1", action, { password: "otra" })).status).toBe(401);
    }
    expect((await run("season-1", "convert", { confirmPhrase: "sí" })).status).toBe(400);
    expect((await run("season-1", "convert", { reason: " " })).status).toBe(400);
    expect((await run("season-1", "convert", { version: 99 })).body.error).toBe("season_version_conflict");
    expect((await call("post", "/admin/seasons/no-existe/preview", { action: "close" })).body.error).toBe(
      "season_not_found",
    );
    expect(await seasonOf("season-1")).toMatchObject({ kind: "official", state: "active", version: 1 });
  });

  it("la V1 pasa a pruebas una sola vez, sin tocar lo jugado, y sus torneos abiertos siguen en ella", async () => {
    const open = (await newTournament({ name: "abierto" })).body.id as string;
    const [cup] = await h
      .db("championships")
      .insert({ season_id: "season-1", name: "Copa", participant_kind: "bot" })
      .returning("id");
    // Lo que sigue sin terminar se enseña, y no lo impide.
    expect(await preview("season-1", "convert")).toMatchObject({
      allowed: true,
      leavesNoOfficial: true,
      battles: 1,
      blockers: [],
      unfinished: [
        { kind: "tournament", id: open, name: "abierto", state: "open" },
        { kind: "championship", id: cup.id, name: "Copa", state: "draft" },
      ],
    });
    const r = await run("season-1", "convert", { name: "Pruebas de la V1" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ name: "Pruebas de la V1", kind: "test", state: "active" });
    expect((await run("season-1", "convert")).body.error).toBe("season_not_empty");
    expect((await call("patch", "/admin/seasons/season-1", { version: 2, kind: "official" })).body.error).toBe(
      "season_not_empty",
    );
    expect(await scored("season-1")).toEqual(v1Scored);
    expect(await h.db("tournaments").where({ id: open }).first()).toMatchObject({
      state: "open",
      season_id: "season-1",
    });
    // Sin oficial: el ranking vigente está vacío, no se crean torneos sin decir dónde y el visitante no ve las de pruebas.
    expect(await table()).toEqual([]);
    expect((await call("get", "/seasons", undefined, "user")).body).toEqual({ currentSeasonId: null, items: [] });
    expect((await call("get", "/seasons", undefined, "organizer")).body.items).toHaveLength(1);
    expect((await newTournament()).body.error).toBe("season_closed");
    await call("post", `/tournaments/${open}/actions/cancel`, {}, "organizer");
  });

  it("un carácter nulo es una petición mal hecha, no un fallo del servidor", async () => {
    const bad = "a\u0000b";
    for (const [method, path, body] of [
      ["post", "/admin/seasons", { name: bad, kind: "test" }],
      ["patch", "/admin/seasons/season-1", { version: 2, name: bad }],
      ["patch", "/admin/seasons/a%00b", { version: 1, name: "x" }],
      ["get", "/standings?mode=deathmatch&seasonId=a%00b", undefined],
      ["get", "/championships?seasonId=a%00b", undefined],
      ["post", "/championships", { name: bad, participantKind: "bot", seasonId: "season-1" }],
      ["post", "/championships", { name: "x", participantKind: "bot", seasonId: bad }],
      ["put", "/admin/rating-seasons/a%00b", { profileId: null }],
    ] as const)
      expect((await call(method, path, body)).status, `${method} ${path}`).toBe(400);
    expect((await run("season-1", "close", { reason: bad })).status).toBe(400);
    expect((await newTournament({ seasonId: bad })).status).toBe(400);
  });

  it("de dos activaciones a la vez sólo vale una, y la otra no cambia nada", async () => {
    const [a, b] = [await draft("Temporada A", "official"), await draft("Temporada B", "official")];
    expect([a.id, b.id]).toEqual(["season-2", "season-3"]);
    // Un borrador no admite torneos, y a quien organiza no se le dice ni que existe.
    const own = (await newTournament({ seasonId: "season-1" })).body.id as string;
    const move = (who: string) => call("put", `/tournaments/${own}/season`, { seasonId: a.id }, who);
    for (const r of [await newTournament({ seasonId: a.id }), await move("organizer")]) {
      expect([r.status, r.body.error]).toEqual([404, "season_not_found"]);
      expect(JSON.stringify(r.body)).not.toContain("Temporada A");
    }
    expect((await move("admin")).body.message).toContain("«Temporada A» todavía no está abierta");
    await call("post", `/tournaments/${own}/actions/cancel`, {}, "organizer");
    const seen = [await preview(a.id, "activate"), await preview(b.id, "activate")];
    const results = await Promise.all(seen.map((p) => run(p.season.id, "activate", {}, p)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.error).toBe("season_version_conflict");
    const items = (await call("get", "/admin/seasons")).body.items as Body[];
    expect(items.filter((s) => s.kind === "official").map((s) => s.state)).toHaveLength(2);
    const active = items.filter((s) => s.kind === "official" && s.state === "active");
    expect(active).toHaveLength(1);
    season = active[0];
    expect(season.rulesSummary).toMatchObject({ initial: 1000, k: 24, points: { win: 3, draw: 1, loss: 0 } });
    expect((await call("get", "/seasons", undefined, "anon")).body.currentSeasonId).toBe(season.id);
    expect(await table()).toEqual([]); // empieza vacía
  });

  it("un amistoso, una prueba y una temporada de pruebas no cambian ni una fila oficial", async () => {
    await play((await newTournament()).body.id);
    const official = await scored(season.id);
    expect((await table()).map((r) => r.rating)).toEqual([1012, 988]); // desde 1000, no desde la V1
    for (const purpose of ["friendly", "test"]) {
      const t = await newTournament({ purpose });
      expect(t.body).toMatchObject({ purpose, seasonId: season.id });
      const battleId = await play(t.body.id);
      expect(await h.db("rating_events").where({ battle_id: battleId })).toEqual([]);
      expect((await h.db("tournaments").where({ id: t.body.id }).first()).state).toBe("finished");
    }
    expect((await newTournament({ purpose: "otro" })).status).toBe(400);
    await play((await newTournament({ seasonId: "season-1" })).body.id);
    expect(rowsOnly(await scored(season.id))).toEqual(rowsOnly(official));
    expect((await table("season-1"))[0].wins).toBe(2); // la de pruebas lleva su propia cuenta
  });

  it("ni un límite técnico o de grabación, ni una batalla anulada, ni una no oficial cuentan en nada", async () => {
    const official = rowsOnly(await scored(season.id));
    const ended = (endReason: string) => ({
      result: JSON.stringify({ winner: null, score: { A: 0, B: 0 }, endReason }),
    });
    for (const change of [
      ended("technical_limit"),
      ended("recording_limit"),
      { reverted_at: new Date() },
      { official: false },
    ]) {
      const t = (await newTournament()).body.id as string;
      const battleId = await battleOver(t);
      await h.db("battles").where({ id: battleId }).update(change);
      await h.db("tournaments").where({ id: t }).update({ state: "finished" });
      expect(await applyBattleRating(worker, battleId)).toBe(false);
      await recomputeSeasonStandings(worker, season.id, "deathmatch");
      expect(rowsOnly(await scored(season.id)), JSON.stringify(change)).toEqual(official);
    }
  });

  it("un torneo cambia de temporada mientras no haya jugado, y sólo lo cambia quien lo gestiona", async () => {
    const id = (await newTournament({ seasonId: "season-1" })).body.id as string;
    const move = (seasonId: unknown, who = "organizer") =>
      call("put", `/tournaments/${id}/season`, { seasonId } as Body, who);
    expect((await move(season.id, "user")).status).toBe(403);
    expect((await move("no-existe")).body.error).toBe("season_not_found");
    expect((await move(season.id)).body.seasonId).toBe(season.id);
    await h.db("tournaments").where({ id }).update({ created_by: null });
    expect((await move("season-1")).status).toBe(403);
    await battleOver(id);
    expect((await move("season-1", "admin")).body.error).toBe("tournament_season_locked");
    expect((await h.db("tournaments").where({ id }).first()).season_id).toBe(season.id);
  });

  it("no se cierra con un torneo en juego ni con un resultado por aplicar, y dice cuáles son", async () => {
    const live = (await preview(season.id, "close")).blockers;
    expect(live).toMatchObject([{ kind: "tournament", state: "running", battles: 1 }]);
    expect((await run(season.id, "close")).body).toMatchObject({
      error: "season_has_live_tournaments",
      blockers: live,
    });
    // La última batalla acaba: el torneo está terminado, pero su Elo aún no se ha aplicado.
    const battle = await h.db("battles").where({ tournament_id: live[0].id }).first();
    await settle(battle.id);
    expect((await run(season.id, "close")).body.blockers).toMatchObject([{ kind: "result", state: "finished" }]);
    await applyPending();
    expect(await preview(season.id, "close")).toMatchObject({ allowed: true, blockers: [] });
    // Un torneo cancelado con una batalla aún en marcha: su resultado también contaría.
    const cancelled = (await newTournament()).body.id as string;
    const running = await battleOver(cancelled);
    await h.db("battles").where({ id: running }).update({ status: "running" });
    await h.db("tournaments").where({ id: cancelled }).update({ state: "cancelled" });
    expect((await preview(season.id, "close")).blockers).toMatchObject([{ kind: "result", state: "cancelled" }]);
    await h.db("battles").where({ id: running }).update({ status: "failed" });
    expect((await preview(season.id, "close")).allowed).toBe(true);
  });

  it("el cierre espera al resultado que se está escribiendo, y el que llega después ya no cuenta", async () => {
    const late = (await newTournament({ purpose: "official" })).body.id as string;
    const battleId = await battleOver(late);
    await h.db("tournaments").where({ id: late }).update({ state: "finished" });

    const writing = await worker.transaction();
    expect(await seasonAcceptsResults(writing, season.id)).toBe(true);
    const closing = run(season.id, "close");
    expect(await waits(closing)).toBe(true);
    // El worker, que es otro proceso, escribe mientras la API tiene la tabla en su caché: el cierre la vacía.
    const cached = async (): Promise<Body[]> =>
      (await call("get", `/standings?mode=deathmatch&seasonId=${season.id}`, undefined, "anon")).body;
    clearStandingsCache();
    const before = (await cached())[0];
    const top = () => writing("standings").where({ season_id: season.id, mode: "deathmatch", rank: 1 });
    const [row] = await top().delete().returning("*");
    await writing("standings").insert({ ...row, rating: before.rating + 5 });
    await writing.commit();
    expect((await closing).status).toBe(200);
    expect((await cached())[0].rating).toBe(before.rating + 5);

    const closed = await scored(season.id);
    expect(await applyBattleRating(worker, battleId)).toBe(false);
    await recomputeSeasonStandings(worker, season.id, "deathmatch");
    expect(await scored(season.id)).toEqual(closed);
  });

  it("en una cerrada tampoco se anula una batalla: ni la marca, ni el Elo, ni la tabla", async () => {
    const closed = await scored(season.id);
    const e = await h.db("rating_events").where({ season_id: season.id }).first();
    expect(await revertOfficialBattle(h.db, e.battle_id)).toBe("season_closed");
    expect((await h.db("battles").where({ id: e.battle_id }).first()).reverted_at).toBeNull();
    expect(await scored(season.id)).toEqual(closed);
  });

  it("cerrada, no admite torneos ni se reabre, y se consulta igual que quedó; la V1, también", async () => {
    expect((await newTournament({ seasonId: season.id })).body.error).toBe("season_closed");
    expect((await run(season.id, "activate")).body.error).toBe("season_closed");
    expect((await table(season.id)).map((r) => r.wins)).toEqual([2, 0]);
    expect((await table("season-1")).map((r) => r.botId)).toEqual(v1Table.map((r) => r.botId));
    const items = (await call("get", "/seasons", undefined, "anon")).body.items;
    expect(items).toMatchObject([{ id: season.id, state: "closed", rulesSummary: { k: 24 } }]);
  });

  it("activar la siguiente cierra la anterior en la misma operación, salvo que tenga un torneo naciendo", async () => {
    const first = await draft("Primera", "official");
    expect((await run(first.id, "activate")).status).toBe(200);
    const next = await draft("Segunda", "official");
    // Un torneo que se está creando retiene su temporada: el cierre espera y, al verlo, se niega.
    const creating = await h.db.transaction();
    await openSeasonFor(creating, undefined);
    // Todavía sin insertar: sólo la retiene la lectura, no la clave ajena.
    const activating = run(next.id, "activate");
    expect(await waits(activating)).toBe(true);
    await creating("tournaments").insert({
      name: "naciendo",
      format: "league",
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      state: "open",
      season_id: first.id,
    });
    await creating.commit();
    expect((await activating).body.error).toBe("season_has_live_tournaments");
    expect(await seasonOf(next.id)).toMatchObject({ state: "draft" });
    await h.db("tournaments").where({ name: "naciendo" }).update({ state: "cancelled" });
    expect((await run(next.id, "activate")).status).toBe(200);
    expect(await seasonOf(first.id)).toMatchObject({ state: "closed", closeReason: "Se abre «Segunda»" });
  });

  it("una temporada que no existe, o que aún es un borrador, no se confunde con una vacía", async () => {
    const d = await draft("Sin abrir", "official");
    for (const id of ["no-existe", d.id]) {
      const r = await call("get", `/standings?mode=deathmatch&seasonId=${id}`, undefined, "anon");
      expect([r.status, r.body.error]).toEqual([404, "season_not_found"]);
      expect((await call("get", `/bots/${bots[0].botId}/rating-history?seasonId=${id}`)).status).toBe(404);
      expect((await call("get", `/championships?seasonId=${id}`, undefined, "anon")).body.error).toBe(
        "season_not_found",
      );
    }
  });

  it("el historial del bot y la ficha del torneo dicen el nombre, el tipo y el estado de la temporada", async () => {
    const h1 = (await call("get", `/bots/${bots[0].botId}/rating-history?seasonId=season-1`)).body;
    expect(h1.events.length).toBe(2);
    expect(h1.seasonDetails.map((s: Body) => s.id)).toEqual(h1.seasons);
    expect(h1.seasonDetails[0]).toMatchObject({ name: "Segunda", state: "active" });
    expect(h1.seasonDetails).toContainEqual({
      id: "season-1",
      name: "Pruebas de la V1",
      kind: "test",
      state: "active",
    });
    const t = await h.db("tournaments").where({ season_id: season.id, state: "finished" }).first();
    expect((await call("get", `/tournaments/${t.id}`, undefined, "anon")).body).toMatchObject({
      season: { id: season.id, state: "closed" },
      championship: null,
      seasonLocked: true,
    });
  });

  it("queda en la auditoría, sin la contraseña", async () => {
    const rows = (await h.db("audit_log").where("action", "like", "%season%").orderBy("id")) as Body[];
    for (const a of ["season.created", "season.converted", "season.activated", "season.closed"])
      expect(rows.map((r) => r.action)).toContain(a);
    expect(rows.find((r) => r.action === "tournament.season_changed")!.detail).toEqual({
      from: "season-1",
      to: season.id,
    });
    expect(rows.find((r) => r.action === "season.converted")!.detail).toMatchObject({
      previousName: "Temporada de la V1",
      newName: "Pruebas de la V1",
    });
    expect(JSON.stringify(rows)).not.toContain(DEV_PASSWORD);
  });
});
