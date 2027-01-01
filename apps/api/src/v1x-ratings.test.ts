/**
 * v1x · Los tres Elo por la API, contra PostgreSQL REAL: listas e historiales, bots privados, permisos, perfiles por
 * temporada, concurrencia y comparación con el recálculo (MB-004). Las batallas se puntúan con el código del worker.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { handleUpdateStandings, revertOfficialBattle } from "../../tournament-worker/src/standings.js";
import { compareSeasonRatings } from "../../tournament-worker/src/rating-compare.js";
import { createBots, registerSeason, type TestBot } from "../../tournament-worker/src/testing/fixtures.js";
import { createApp } from "./app.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";

let h: TestDbHandle;
let app: Express;
let admin: string;
let organizer: string;
let owner: string;
let red: TestBot[];
let blue: TestBot[];
let teamRed: string;
let teamBlue: string;
const MODE = "team_deathmatch";
const season = () => registerSeason(h.db, `s-${randomUUID().slice(0, 8)}`);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  // La API entra con SU rol: si le faltara un permiso, esto lo diría.
  app = createApp({ db: await h.as("s9_api"), anonQuota: { max: 100_000, windowMs: 3_600_000 } });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  red = await createBots(h.db, 2, "rojo");
  blue = await createBots(h.db, 2, "azul");
  await h.db("bots").where({ id: red[1].botId }).update({ visibility: "private" });
  owner = await tokenFor(h.db, "rojo-2@test.local");
  const team = async (name: string, captain: string) =>
    (await h.db("teams").insert({ name, captain_id: captain }).returning("id"))[0].id as string;
  teamRed = await team("Rojos", red[0].ownerId);
  teamBlue = await team("Azules", blue[0].ownerId);
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

/** Torneo 2 contra 2 con `wins` juegos ganados por los rojos, ya puntuados como lo hace el worker. */
async function play(seasonId: string, wins = 1): Promise<string[]> {
  const [t] = await h
    .db("tournaments")
    .insert({
      name: `t-${randomUUID().slice(0, 8)}`,
      format: "teams",
      mode: MODE,
      ruleset_id: DEFAULT_RULESET_ID,
      state: "running",
      season_id: seasonId,
    })
    .returning("id");
  for (const [bots, team] of [
    [red, teamRed],
    [blue, teamBlue],
  ] as const)
    await h
      .db("entries")
      .insert(
        bots.map((b) => ({ tournament_id: t.id, bot_id: b.botId, version: 1, loadout_revision: 1, team_id: team })),
      );
  const pairing = { slot: "S1", round: 1, bracket: "main", home: teamRed, away: teamBlue };
  const [m] = await h
    .db("matches")
    .insert({ tournament_id: t.id, slot: "S1", state: "finished", pairing: JSON.stringify(pairing) })
    .returning("id");
  const ids: string[] = [];
  for (let i = 0; i < wins; i++) {
    const [b] = await h
      .db("battles")
      .insert({
        tournament_id: t.id,
        match_id: m.id,
        status: "finished",
        official: true,
        mode: MODE,
        ruleset_id: DEFAULT_RULESET_ID,
        map_id: "mvp-arena-01",
        map_version: 1,
        game_index: 2 * i + 1,
        finished_at: h.db.fn.now(),
        result: JSON.stringify({ winner: "A", endReason: "completed", score: { A: 1, B: 0 } }),
      })
      .returning("id");
    await h
      .db("participants")
      .insert([
        ...red.map((x) => ({ battle_id: b.id, bot_id: x.botId, version: 1, team: "A", outcome: "win" })),
        ...blue.map((x) => ({ battle_id: b.id, bot_id: x.botId, version: 1, team: "B", outcome: "loss" })),
      ]);
    await handleUpdateStandings({ payload: { tournamentId: t.id, battleId: b.id } } as never, { db: h.db } as never);
    ids.push(b.id as string);
  }
  return ids;
}
const ladder = (q: string, token?: string) => {
  const r = request(app).get(`/ratings?${q}`);
  return token ? r.set(auth(token)) : r;
};
const history = (q: string, token?: string) => {
  const r = request(app).get(`/ratings/history?${q}`);
  return token ? r.set(auth(token)) : r;
};
const profile = (patch: Record<string, unknown> = {}) => ({
  name: `Perfil ${randomUUID().slice(0, 8)}`,
  initial: 1000,
  k: 24,
  modes: [MODE],
  teamSizes: [2],
  minBattles: 0,
  inactivityDays: null,
  carry: { policy: "reset" },
  ...patch,
});
const create = (body: unknown, token = admin) =>
  request(app)
    .post("/admin/rating-profiles")
    .set(auth(token))
    .send(body as object);
const assign = (seasonId: string, body: unknown, token = admin) =>
  request(app)
    .put(`/admin/rating-seasons/${seasonId}`)
    .set(auth(token))
    .send(body as object);
const compare = (seasonId: string) =>
  request(app).get(`/admin/ratings/compare?seasonId=${seasonId}&mode=${MODE}`).set(auth(admin));

describe("listas e historiales", () => {
  it("los tres ámbitos por separado, sin sesión", async () => {
    const s = await season();
    await play(s);
    const q = `seasonId=${s}&mode=${MODE}`;
    const teams = (await ladder(`scope=team&${q}`)).body;
    expect(teams.rows.map((r: { name: string; rank: number; rating: number }) => [r.rank, r.name, r.rating])).toEqual([
      [1, "Rojos", 1012],
      [2, "Azules", 988],
    ]);
    expect(teams.seasonId).toBe(s);
    expect((await ladder(`scope=bot_version&${q}`)).body.rows).toHaveLength(4);
    expect((await ladder(`scope=bot&${q}`)).body.rows).toHaveLength(4);
    const team = (await history(`scope=team&subjectId=${teamRed}&${q}`)).body;
    expect(team).toMatchObject({ rating: 1012, base: { value: 1000, fromSeasonId: null }, subject: { name: "Rojos" } });
    expect(team.events[0]).toMatchObject({ before: 1000, delta: 12, rival: { name: "Azules" } });
    const version = (await history(`scope=bot_version&subjectId=${red[0].botId}@1&${q}`)).body;
    expect(version.subject).toMatchObject({ name: "rojo-1", version: 1 });
    expect(version.events[0]).toMatchObject({ rival: null, members: null });
    expect((await history(`scope=bot&subjectId=${red[0].botId}&${q}`)).body.events[0].botVersion).toBe(1);
  });

  it("[ELO-PRIVADO] un bot privado no se identifica: ni en las listas, ni entre los integrantes, ni por su historial", async () => {
    const s = await season();
    await play(s);
    const q = `seasonId=${s}&mode=${MODE}`;
    const urls = [`scope=bot&${q}`, `scope=bot_version&${q}`];
    for (const u of urls) {
      const r = await ladder(u);
      expect(JSON.stringify(r.body)).not.toContain(red[1].botId);
      expect(JSON.stringify(r.body)).not.toContain("rojo-2");
      expect(r.headers["cache-control"]).toBe("private, no-store");
      expect(JSON.stringify((await ladder(u, owner)).body)).toContain(red[1].botId);
    }
    const team = await history(`scope=team&subjectId=${teamRed}&${q}`);
    expect(JSON.stringify(team.body)).not.toContain(red[1].botId);
    expect(team.body.events[0].members).toContainEqual({ botId: null, name: "Bot privado", version: null });
    const own = `&${q}`;
    const hidden = [`scope=bot&subjectId=${red[1].botId}${own}`, `scope=bot_version&subjectId=${red[1].botId}@1${own}`];
    const missing = (await history(`scope=bot&subjectId=${randomUUID()}${own}`)).body;
    for (const u of hidden) {
      const r = await history(u);
      expect([r.status, r.body.message]).toEqual([404, missing.message]);
      expect((await history(u, owner)).status).toBe(200);
    }
  });

  it("parámetros que no valen: 400 o 404, nunca 500", async () => {
    expect((await ladder("scope=todos")).status).toBe(400);
    expect((await ladder("mode=deathmatch")).status).toBe(400);
    expect((await ladder("scope=team&mode=ajedrez")).status).toBe(400);
    for (const subject of ["", "x", "../x", `${red[0].botId}@0`, `${red[0].botId}@99999999`, `${red[0].botId}@9`])
      expect((await history(`scope=bot_version&subjectId=${encodeURIComponent(subject)}`)).status, subject).toBe(404);
  });
});

describe("perfiles", () => {
  it("[ELO-PERFIL-PERMISOS] sólo el administrador; los demás ni leen", async () => {
    const calls: [string, string][] = [
      ["get", "/admin/rating-profiles"],
      ["post", "/admin/rating-profiles"],
      ["put", `/admin/rating-profiles/${randomUUID()}`],
      ["delete", `/admin/rating-profiles/${randomUUID()}`],
      ["put", "/admin/rating-seasons/x"],
      ["get", "/admin/ratings/compare"],
    ];
    for (const [method, path] of calls) {
      const call = () => (request(app) as unknown as Record<string, (p: string) => request.Test>)[method](path);
      expect((await call()).status, `${method} ${path}`).toBe(401);
      expect((await call().set(auth(organizer))).status, `${method} ${path}`).toBe(403);
    }
  });

  it.each([
    ["sin nombre", { name: " " }],
    ["con un carácter nulo en el nombre", { name: "a\u0000b" }],
    ["inicial fuera de margen", { initial: 99 }],
    ["K cero", { k: 0 }],
    ["K como texto", { k: "24" }],
    ["sin modalidades", { modes: [] }],
    ["captura de bandera", { modes: ["capture_the_flag"] }],
    ["tamaño que no existe", { teamSizes: [5] }],
    ["mínimo con decimales", { minBattles: 1.5 }],
    ["inactividad cero", { inactivityDays: 0 }],
    ["política desconocida", { carry: { policy: "double" } }],
    ["continuidad sin origen", { carry: { policy: "keep" } }],
    ["parcial sin parte", { carry: { policy: "partial", fromSeasonId: "season-1" } }],
  ])("rechaza un perfil %s", async (_n, patch) => {
    const r = await create(profile(patch));
    expect([r.status, r.body.error]).toEqual([400, "rating_profile_invalid"]);
  });

  it("[ELO-PERFIL-CONGELADO] la temporada guarda su copia: editar el perfil no la cambia y con batallas no se cambia", async () => {
    const s = await season();
    const p = (await create(profile({ initial: 1500, k: 10 }))).body;
    expect((await assign(s, { profileId: p.id, profileVersion: 1 })).status).toBe(200);
    const edited = await request(app)
      .put(`/admin/rating-profiles/${p.id}`)
      .set(auth(admin))
      .send({ ...profile({ name: p.name, initial: 800, k: 50 }), version: 1 });
    expect([edited.status, edited.body.version]).toEqual([200, 2]);
    await play(s);
    const rows = (await ladder(`scope=team&seasonId=${s}&mode=${MODE}`)).body;
    expect(rows.rows[0].rating).toBe(1505);
    expect(rows.profile).toMatchObject({ initial: 1500, k: 10 });
    for (const body of [{ profileId: p.id, profileVersion: 2 }, { profileId: null }]) {
      const r = await assign(s, body);
      expect([r.status, r.body.error]).toEqual([409, "rules_frozen"]);
    }
    const del = await request(app).delete(`/admin/rating-profiles/${p.id}`).set(auth(admin));
    expect([del.status, del.body.error]).toEqual([409, "rules_frozen"]);
    expect((await compare(s)).body.ok).toBe(true);
  });

  it("dos administradores a la vez: gana uno y el otro recibe 409 sin guardar", async () => {
    const p = (await create(profile())).body;
    const save = (k: number) =>
      request(app)
        .put(`/admin/rating-profiles/${p.id}`)
        .set(auth(admin))
        .send({ ...profile({ name: p.name, k }), version: 1 });
    const both = await Promise.all([save(30), save(40)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const row = await h.db("rating_profiles").where({ id: p.id }).first();
    expect([row.version, row.body.k]).toEqual([2, both.find((r) => r.status === 200)!.body.k]);
    expect((await assign(await season(), { profileId: p.id, profileVersion: 1 })).status).toBe(409);
  });

  it("[ELO-PARCIAL-CERRADA] la herencia parcial se guarda y se ve, pero ninguna temporada puede usarla", async () => {
    const origin = await season();
    await play(origin);
    const r = await create(profile({ carry: { policy: "partial", fraction: 0.5, fromSeasonId: origin } }));
    expect(r.body).toMatchObject({ assignable: false, examples: { previous: 1200, opensAt: 1100 } });
    const s = await season();
    const no = await assign(s, { profileId: r.body.id, profileVersion: 1 });
    expect([no.status, no.body.error]).toEqual([400, "rating_profile_invalid"]);
    expect(await h.db("rating_season_profiles").where({ season_id: s })).toEqual([]);
  });

  it("continuidad: hereda de la temporada elegida; de una sin Elo o de sí misma, no", async () => {
    const [origin, next] = [await season(), await season()];
    await play(origin);
    const keep = async (from: string) =>
      (await create(profile({ carry: { policy: "keep", fromSeasonId: from } }))).body;
    const good = await keep(origin);
    const close = (id: string) => h.db("seasons").where({ id }).update({ state: "closed", closed_at: new Date() });
    // Abierta, su Elo todavía puede cambiar.
    const open = await assign(next, { profileId: good.id, profileVersion: 1 });
    expect([open.status, open.body.error]).toEqual([400, "rating_profile_invalid"]);
    expect(open.body.message).toContain("sigue abierta");
    await close(origin);
    const empty = await season();
    await close(empty);
    for (const from of [empty, "no-existe"]) {
      const r = await assign(await season(), { profileId: (await keep(from)).id, profileVersion: 1 });
      expect([r.status, r.body.error], from).toEqual([400, "rating_profile_invalid"]);
    }
    expect((await assign(origin, { profileId: good.id, profileVersion: 1 })).status).toBe(409);
    expect((await assign(next, { profileId: good.id, profileVersion: 1 })).status).toBe(200);
    await play(next);
    const t = (await history(`scope=team&subjectId=${teamRed}&seasonId=${next}&mode=${MODE}`)).body;
    expect(t.base).toEqual({ value: 1012, fromSeasonId: origin, inherited: 1012 });
  });

  it("provisional sin puesto hasta el mínimo de batallas", async () => {
    const s = await season();
    const p = (await create(profile({ minBattles: 2 }))).body;
    await assign(s, { profileId: p.id, profileVersion: 1 });
    await play(s);
    const before = (await ladder(`scope=team&seasonId=${s}&mode=${MODE}`)).body.rows[0];
    expect([before.rank, before.status]).toEqual([null, "provisional"]);
    await play(s);
    expect((await ladder(`scope=team&seasonId=${s}&mode=${MODE}`)).body.rows[0].rank).toBe(1);
  });

  it("queda en la auditoría", async () => {
    const p = (await create(profile())).body;
    const row = await h
      .db("audit_log")
      .where({ target: `rating_profile:${p.id}` })
      .first();
    expect([row.action, row.detail.version]).toEqual(["rating.profile_created", 1]);
  });
});

describe("MB-004 · comparación con el recálculo", () => {
  it("[MB004-SANA] una temporada sana da cero diferencias, también con una batalla anulada por medio", async () => {
    const s = await season();
    const [first] = await play(s, 4);
    await play(s, 2);
    await revertOfficialBattle(h.db, first);
    const r = await compare(s);
    expect(r.body.scopes.flatMap((x: { differences: unknown[] }) => x.differences)).toEqual([]);
    expect(r.body).toMatchObject({ ok: true, beforeScopes: 0, outsideProfile: 0 });
    expect(r.body.scopes.map((x: { battles: number }) => x.battles)).toEqual([6, 6, 6]);
  });

  const kindsOf = async (s: string) => {
    const r = (await compare(s)).body;
    return r.scopes.flatMap((x: { scope: string; differences: { kind: string }[] }) =>
      x.differences.map((d) => `${x.scope}:${d.kind}`),
    ) as string[];
  };
  const tamper: [string, string, (s: string) => Promise<unknown>][] = [
    [
      "el Elo individual cambiado a mano",
      "bot:rating",
      (s) => h.db("ratings").where({ season_id: s, bot_id: red[0].botId }).update({ rating: 2000 }),
    ],
    [
      "un cambio del libro individual",
      "bot:delta",
      (s) => h.db("rating_events").where({ season_id: s, bot_id: red[0].botId }).update({ delta: 50 }),
    ],
    [
      "una batalla individual sin apuntar",
      "bot:missing_battle",
      (s) => h.db("rating_events").where({ season_id: s }).delete(),
    ],
    ["la clasificación", "bot:standings", (s) => h.db("standings").where({ season_id: s }).update({ wins: 9 })],
    [
      "el Elo de un equipo",
      "team:rating",
      (s) => h.db("scoped_ratings").where({ season_id: s, scope: "team", team_id: teamRed }).update({ rating: 1 }),
    ],
    [
      "las victorias de una versión",
      "bot_version:record",
      (s) => h.db("scoped_ratings").where({ season_id: s, bot_id: blue[0].botId }).update({ wins: 3 }),
    ],
    [
      "una base heredada",
      "team:chain",
      (s) => h.db("scoped_ratings").where({ season_id: s, scope: "team", team_id: teamRed }).update({ base: 900 }),
    ],
    [
      "una batalla que ya no cuenta y sigue puntuada",
      "team:unexpected_battle",
      (s) =>
        h
          .db("battles")
          .whereIn("id", h.db("scoped_rating_events").where({ season_id: s }).select("battle_id"))
          .update({ official: false }),
    ],
  ];
  it.each(tamper)("[MB004-ALTERADA] detecta %s", async (_n, expected, change) => {
    const s = await season();
    await play(s, 2);
    expect(await kindsOf(s)).toEqual([]);
    await change(s);
    expect(await kindsOf(s)).toContain(expected);
  });

  it("[MB004-PERDIDA] distingue la batalla anterior a los ámbitos nuevos de la que perdió su apunte", async () => {
    const s = await season();
    const [id] = await play(s);
    const wipe = async () => {
      await h.db("scoped_rating_events").where({ season_id: s }).delete();
      await h.db("scoped_ratings").where({ season_id: s }).delete();
    };
    await h.db("scoped_rating_events").where({ battle_id: id, scope: "team" }).delete();
    await h.db("scoped_ratings").where({ season_id: s, scope: "team" }).delete();
    expect(await kindsOf(s)).toEqual(["team:missing_battle"]);
    await wipe();
    expect(await kindsOf(s)).toEqual(["bot_version:missing_battle", "team:missing_battle"]);
    await h
      .db("battles")
      .where({ id })
      .update({ finished_at: new Date("2026-06-01") });
    expect((await compare(s)).body).toMatchObject({ ok: true, beforeScopes: 1, outsideProfile: 0 });
  });

  it("lo que deja fuera el perfil se cuenta aparte; con el Elo individual devuelto tampoco falta nada", async () => {
    const s = await season();
    const p = (await create(profile({ teamSizes: [1] }))).body;
    expect((await assign(s, { profileId: p.id, profileVersion: 1 })).status).toBe(200);
    await play(s);
    expect((await compare(s)).body).toMatchObject({ ok: true, beforeScopes: 0, outsideProfile: 1 });
  });

  it("una batalla todavía en cola no es una diferencia", async () => {
    const s = await season();
    const [id] = await play(s);
    await h.db("rating_events").where({ battle_id: id }).delete();
    await h.db("ratings").where({ season_id: s }).delete();
    await h.db("standings").where({ season_id: s }).update({ rating: 1000 });
    expect(await kindsOf(s)).toContain("bot:missing_battle");
    await h
      .db("jobs")
      .insert({ kind: "update_standings", status: "queued", payload: JSON.stringify({ battleId: id }) });
    expect(await kindsOf(s)).toEqual([]);
  });

  it("[MB004-SOLO-LECTURA] no escribe ni una fila, y corre en una transacción de sólo lectura", async () => {
    const s = await season();
    await play(s);
    await h.db("ratings").where({ season_id: s }).update({ rating: 1 });
    const dump = async () =>
      JSON.stringify(
        await Promise.all(
          ["ratings", "rating_events", "standings", "scoped_ratings", "scoped_rating_events", "audit_log"].map((t) =>
            h.db.raw(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS m FROM ${t} x`),
          ),
        ).then((rs) => rs.map((r) => r.rows[0].m)),
      );
    const before = await dump();
    expect((await compare(s)).body.ok).toBe(false);
    expect(await dump()).toBe(before);
    const modes: string[] = [];
    const spy = (q: { sql: string }) => modes.push(q.sql);
    h.db.on("query", spy);
    await compareSeasonRatings(h.db, s, MODE);
    h.db.removeListener("query", spy);
    expect(modes[0]).toMatch(/READ ONLY/);
  });
});
