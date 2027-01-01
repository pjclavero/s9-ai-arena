/**
 * v1x:A · Campeonatos con PostgreSQL real y la API con su rol (docs/technical/championships.md): quién los gestiona, qué
 * torneos admiten, que lo jugado no se mueve y que dos cambios a la vez no se pisan.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { tokenFor } from "./testing/helpers.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { createApp } from "./app.js";
import { registerSeason } from "../../tournament-worker/src/testing/fixtures.js";

let h: TestDbHandle;
let app: Express;
const tok: Record<string, string> = {};

type Body = Record<string, any>;
async function call(method: "get" | "post" | "patch" | "put", path: string, body?: Body, who = "admin") {
  let r = request(app)[method](path);
  if (tok[who]) r = r.set("Authorization", `Bearer ${tok[who]}`);
  return body ? r.send(body) : r;
}
const tournament = async (extra: Body = {}): Promise<string> =>
  (
    await h
      .db("tournaments")
      .insert({
        name: "t",
        format: "league",
        mode: "deathmatch",
        ruleset_id: DEFAULT_RULESET_ID,
        state: "open",
        ...extra,
      })
      .returning("id")
  )[0].id;
const play = (tournamentId: string) =>
  h.db("battles").insert({
    tournament_id: tournamentId,
    status: "finished",
    official: true,
    mode: "deathmatch",
    ruleset_id: DEFAULT_RULESET_ID,
    map_id: "mvp-arena-01",
    map_version: 1,
  });
const create = async (extra: Body = {}): Promise<Body> =>
  (await call("post", "/championships", { name: "Copa", participantKind: "bot", ...extra })).body;
const put = (c: Body, tournamentIds: unknown) =>
  call("put", `/championships/${c.id}/tournaments`, { version: c.version, tournamentIds });
const state = (c: Body, to: string) => call("post", `/championships/${c.id}/state`, { version: c.version, state: to });
const ids = (c: Body) => c.tournaments.map((t: Body) => t.tournamentId);

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  for (const role of ["admin", "organizer", "user"] as const) tok[role] = await tokenFor(h.db, DEV_USERS[role]);
  app = createApp({ db: await h.as("s9_api") });
}, 120_000);
afterAll(async () => {
  await h.stop();
});

describe("v1x:A · campeonatos", () => {
  it("sólo los gestiona un administrador, y un borrador no lo ve nadie más", async () => {
    const c = await create();
    expect(c).toMatchObject({ seasonId: "season-1", state: "draft", participantKind: "bot", tournaments: [] });
    for (const who of ["organizer", "user"]) {
      expect((await call("post", "/championships", { name: "x", participantKind: "bot" }, who)).status).toBe(403);
      expect((await call("put", `/championships/${c.id}/tournaments`, {}, who)).status).toBe(403);
      expect((await call("post", `/championships/${c.id}/state`, {}, who)).status).toBe(403);
    }
    for (const who of ["anon", "organizer"]) {
      expect((await call("get", "/championships", undefined, who)).body.items).toEqual([]);
      const r = await call("get", `/championships/${c.id}`, undefined, who);
      expect([r.status, r.body.error]).toEqual([404, "championship_not_found"]);
    }
    expect((await call("get", "/championships?seasonId=no-existe")).body.error).toBe("season_not_found");
    expect((await state(c, "active")).status).toBe(400); // vacío no se abre
    expect((await state(c, "closed")).status).toBe(400);
  });

  it("rechaza los torneos que no pueden contar en él, sin cambiar nada", async () => {
    const other = await create({ name: "Otra" });
    const taken = await tournament();
    expect((await put(other, [taken])).status).toBe(200);
    await registerSeason(h.db, "pruebas");
    const c = await create();
    const good = await tournament();
    const bad: Record<string, string> = {
      "de otro campeonato": taken,
      amistoso: await tournament({ purpose: "friendly" }),
      "de otra temporada": await tournament({ season_id: "pruebas" }),
      "por equipos": await tournament({ format: "teams", mode: "team_deathmatch" }),
      cancelado: await tournament({ state: "cancelled" }),
      inexistente: "00000000-0000-4000-8000-000000000000",
    };
    for (const [what, id] of Object.entries(bad)) expect((await put(c, [good, id])).status, what).toBe(400);
    expect((await put(c, [good, good])).status).toBe(400);
    expect((await put(c, "x")).status).toBe(400);
    expect((await call("get", `/championships/${c.id}`)).body).toEqual(c);
  });

  it("un torneo que ya ha jugado ni entra, ni sale, ni cambia de puesto; los demás, sí", async () => {
    const [a, b, d] = [await tournament(), await tournament(), await tournament()];
    let c = (await put(await create(), [a, b])).body;
    expect(c.tournaments.map((t: Body) => [t.tournamentId, t.stage])).toEqual([
      [a, 1],
      [b, 2],
    ]);
    c = (await put(c, [b, a])).body; // intercambio de puestos
    expect(ids(c)).toEqual([b, a]);
    await play(b);
    for (const list of [[a, b], [a], [d, b, a]]) {
      const r = await put(c, list);
      expect([r.status, r.body.error]).toEqual([409, "tournament_season_locked"]);
    }
    await play(d);
    expect((await put(c, [b, a, d])).status).toBe(409);
    c = (await put(c, [b])).body;
    expect(ids(c)).toEqual([b]);
    // Mientras es de un campeonato, no cambia de temporada.
    const e = await tournament();
    c = (await put(c, [b, e])).body;
    const moved = await call("put", `/tournaments/${e}/season`, { seasonId: "pruebas" });
    expect(moved.body.error).toBe("tournament_season_locked");
  });

  it("el de una temporada de pruebas no sale en la lista pública; su ficha se abre y dice que es de pruebas", async () => {
    await registerSeason(h.db, "pruebas");
    const open = async (seasonId: string) => {
      const c = (await put(await create({ seasonId }), [await tournament({ season_id: seasonId })])).body;
      return (await state(c, "active")).body as Body;
    };
    const [test, official] = [await open("pruebas"), await open("season-1")];
    expect([test.seasonKind, official.seasonKind]).toEqual(["test", "official"]);
    const listed = async (who: string, query = "") =>
      (await call("get", `/championships${query}`, undefined, who)).body.items.map((c: Body) => c.id);
    for (const who of ["anon", "user"]) {
      expect(await listed(who)).toContain(official.id);
      expect(await listed(who)).not.toContain(test.id);
      expect(await listed(who, "?seasonId=pruebas")).toEqual([]);
      expect((await call("get", `/championships/${test.id}`, undefined, who)).body).toEqual(test);
    }
    for (const who of ["organizer", "admin"]) expect(await listed(who, "?seasonId=pruebas")).toEqual([test.id]);
    expect(await listed("anon", "?seasonId=current")).toContain(official.id);
    for (const c of [test, official]) expect((await state(c, "cancelled")).status).toBe(200);
  });

  it("nadie más sabe que un torneo está en un campeonato en borrador; abierto, lo dice la ficha", async () => {
    const t = await tournament();
    let c = (await put(await create({ name: "Secreta" }), [t])).body;
    const seen = async (who: string) => {
      const one = (await call("get", `/tournaments/${t}`, undefined, who)).body;
      const row = (await call("get", "/tournaments?limit=100", undefined, who)).body.items.find(
        (x: Body) => x.id === t,
      );
      expect([row.championshipId, row.stage]).toEqual([one.championshipId, one.stage]);
      return [one.championshipId, one.stage, one.championship];
    };
    for (const who of ["anon", "organizer"]) expect(await seen(who)).toEqual([null, null, null]);
    expect(await seen("admin")).toEqual([c.id, 1, null]);
    c = (await state(c, "active")).body;
    for (const who of ["anon", "admin"]) expect(await seen(who)).toEqual([c.id, 1, { id: c.id, name: "Secreta" }]);
    await h.db("tournaments").where({ id: t }).update({ state: "finished" });
    expect((await state(c, "closed")).status).toBe(200);
  });

  it("al cambiarle el nombre, la auditoría guarda el anterior y el nuevo", async () => {
    const c = await create({ name: "Antes" });
    const r = await call("patch", `/championships/${c.id}`, { version: c.version, name: "Después" });
    expect([r.status, r.body.name]).toEqual([200, "Después"]);
    const row = await h
      .db("audit_log")
      .where({ target: `championship:${c.id}`, action: "championship.updated" })
      .first();
    expect(row.detail).toEqual({ previousName: "Antes", newName: "Después" });
  });

  it("de dos cambios a la vez sólo vale uno", async () => {
    const c = await create();
    const [a, b] = [await tournament(), await tournament()];
    const results = await Promise.all([put(c, [a]), put(c, [b])]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.error).toBe("version_conflict");
    // Y un torneo pedido por dos campeonatos acaba en uno.
    const [x, y, t] = [await create(), await create(), await tournament()];
    expect((await Promise.all([put(x, [t]), put(y, [t])])).map((r) => r.status).sort()).toEqual([200, 400]);
  });

  it("no se cierra con torneos sin terminar, impide cerrar su temporada y, cerrado, no cambia", async () => {
    const a = await tournament();
    let c = (await put(await create({ name: "Liga" }), [a])).body;
    c = (await state(c, "active")).body;
    expect(c.state).toBe("active");
    expect((await call("get", "/championships", undefined, "anon")).body.items.map((x: Body) => x.id)).toContain(c.id);
    const live = await state(c, "closed");
    expect([live.status, live.body.blockers]).toMatchObject([409, [{ id: a, state: "open" }]]);
    await h.db("tournaments").update({ state: "finished" });
    const preview = await call("post", "/admin/seasons/season-1/preview", { action: "close" });
    expect(preview.body).toMatchObject({
      allowed: false,
      blockers: [{ kind: "championship", id: c.id, name: "Liga" }],
    });
    c = (await state(c, "closed")).body;
    expect((await call("patch", `/championships/${c.id}`, { version: c.version, name: "x" })).body.error).toBe(
      "championship_closed",
    );
    expect((await put(c, [])).body.error).toBe("championship_closed");
    expect((await state(c, "active")).body.error).toBe("championship_closed");
  });

  it("cancelarlo suelta los torneos sin jugar y conserva los jugados", async () => {
    const [a, b] = [await tournament(), await tournament()];
    const c = (await put(await create(), [a, b])).body;
    await play(a);
    const r = (await state(c, "cancelled")).body;
    expect([r.state, ids(r)]).toEqual(["cancelled", [a]]);
    expect(await h.db("tournaments").where({ id: b }).first()).toMatchObject({ state: "open", championship_id: null });
  });
});
