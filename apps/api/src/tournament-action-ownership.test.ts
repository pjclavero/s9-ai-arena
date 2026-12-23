/**
 * #291 · Propiedad de las acciones de torneo (TOURNAMENT_ACTION_OWNERSHIP).
 *
 * Regla única (services/tournament-access.ts · canManageTournament): gestiona un torneo
 * quien lo creó (`created_by`) o el staff (moderator+), además del rol mínimo del
 * contrato. Por acción se prueban: dueño, staff, organizador AJENO, user y anónimo.
 * El rechazo no deja efectos (ni estado, ni congelación, ni jobs, ni auditoría).
 * Las acciones del participante (inscribir / retirar su bot) conservan su regla.
 *
 *  - TAO-C  closeEntries
 *  - TAO-D  dryRunTournament
 *  - TAO-X  excludeTournamentEntry (vía organizador y vía dueño del bot)
 *  - TAO-E  enterTournament (regla del participante, sin cambios)
 *  - TAO-V  getTournament.viewerCanManage (lo que usa la web para ocultar)
 *  - TAO-L  getTournament.nonCompetingEntries (lo que la web ofrece excluir)
 *  - TAO-O  enterTournament no revela la existencia de un bot privado (#247)
 *  - TAO-N  torneo sin created_by (creador borrado): sólo staff
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS, DEFAULT_RULESET_ID } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { createPublishedBot, type TestBot } from "../../tournament-worker/src/testing/fixtures.js";

let h: TestDbHandle;
let app: Express;
const tok: Record<string, string> = {};
let botSeq = 0;

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function newUser(label: string, role: string): Promise<{ token: string; id: string }> {
  const email = `${label}-${randomUUID().slice(0, 8)}@tao291.example.internal`;
  const [u] = await h.db("users").insert({ email, password_hash: "x", display_name: label }).returning("id");
  await h.db("user_roles").insert({ user_id: u.id, role });
  return { token: await tokenFor(h.db, email), id: u.id as string };
}

async function createTournament(token = tok.owner, name = "Copa 291"): Promise<string> {
  const r = await request(app)
    .post("/tournaments")
    .set(bearer(token))
    .send({ name, format: "single_elimination", mode: "deathmatch", rulesetId: DEFAULT_RULESET_ID });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}

async function enterRaw(tournamentId: string, b: TestBot): Promise<string> {
  const [e] = await h
    .db("entries")
    .insert({
      tournament_id: tournamentId,
      bot_id: b.botId,
      version: b.version,
      loadout_revision: b.loadoutRevision,
      frozen: false,
    })
    .returning("id");
  return e.id as string;
}

async function enterBots(tournamentId: string, n: number): Promise<TestBot[]> {
  const bots: TestBot[] = [];
  for (let i = 0; i < n; i++) {
    const b = await createPublishedBot(h.db, `tao291-${++botSeq}`);
    await enterRaw(tournamentId, b);
    bots.push(b);
  }
  return bots;
}

/** Inscripción con una versión NO elegible (loadout que el validador actual rechaza). */
async function ineligibleEntry(tournamentId: string, ownerId?: string): Promise<{ entryId: string; bot: TestBot }> {
  const b = await createPublishedBot(h.db, `tao291-bad-${++botSeq}`, ownerId ? { ownerId } : {});
  await h
    .db("bot_loadouts")
    .where({ bot_id: b.botId, revision: 1 })
    .update({
      catalog_version: "mvp@1",
      chassis: "chassis.heavy@1",
      modules: JSON.stringify([
        { slot: "drive", moduleId: "movement.tracks@1" },
        { slot: "power", moduleId: "power.generator@2" },
        { slot: "sensor_a", moduleId: "sensor.radar@1" },
        { slot: "turret_main", moduleId: "weapon.cannon@1" },
        { slot: "ammo_main", moduleId: "ammo.standard@1" },
        { slot: "radio_a", moduleId: "radio.short@1" },
        { slot: "armor_front", moduleId: "armor.steel_front@1" },
      ]),
    });
  return { entryId: await enterRaw(tournamentId, b), bot: b };
}

const post = (path: string, token?: string, body: Record<string, unknown> = {}) => {
  const r = request(app).post(path);
  return (token ? r.set(bearer(token)) : r).send(body);
};
const close = (id: string, token?: string) => post(`/tournaments/${id}/actions/close-entries`, token);
const dryRun = (id: string, token?: string) => post(`/tournaments/${id}/actions/dry-run`, token);
const exclude = (id: string, entryId: string, token?: string) =>
  post(`/tournaments/${id}/entries/${entryId}/actions/exclude`, token, { reason: "revisión #291" });

/** Huella de TODO lo que closeEntries / dry-run / exclude podrían tocar. */
async function footprint(id: string) {
  const t = await h.db("tournaments").where({ id }).first();
  const entries = await h.db("entries").where({ tournament_id: id }).orderBy("id");
  const versions = await h
    .db("bot_versions")
    .whereIn(
      "bot_id",
      entries.map((e: { bot_id: string }) => e.bot_id),
    )
    .orderBy(["bot_id", "version"])
    .select("bot_id", "version", "state");
  const jobs = await h.db("jobs").whereRaw("payload::jsonb->>'tournamentId' = ?", [id]).select("kind");
  const audits = await h
    .db("audit_log")
    .where({ target: `tournament:${id}` })
    .whereNot({ action: "tournament.created" });
  return {
    state: t.state,
    seeds: t.seeds_revealed ?? null,
    entries: entries.map((e: { id: string; frozen: boolean }) => ({ id: e.id, frozen: e.frozen })),
    versions,
    jobs: jobs.map((j: { kind: string }) => j.kind),
    audits: audits.length,
  };
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, botManager: new FakeBotManager(h.db), anonQuota: { max: 10_000, windowMs: 3600_000 } });
  tok.owner = await tokenFor(h.db, DEV_USERS.organizer);
  tok.otherOrganizer = (await newUser("ajeno", "organizer")).token;
  tok.user = await tokenFor(h.db, DEV_USERS.user);
  tok.moderator = await tokenFor(h.db, DEV_USERS.moderator);
  tok.admin = await tokenFor(h.db, DEV_USERS.admin);
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

describe("TAO-C · closeEntries: dueño o staff", () => {
  it("TAO-C1 el dueño cierra (200, closed, inscripciones y versiones congeladas, calendario encolado)", async () => {
    const id = await createTournament();
    await enterBots(id, 2);
    const r = await close(id, tok.owner);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const f = await footprint(id);
    expect(f.state).toBe("closed");
    expect(f.entries.every((e) => e.frozen)).toBe(true);
    expect(f.versions.every((v: { state: string }) => v.state === "frozen")).toBe(true);
    expect(f.jobs).toContain("generate_schedule");
  });

  for (const who of ["moderator", "admin"] as const) {
    it(`TAO-C2 staff (${who}) cierra el torneo de otro (200)`, async () => {
      const id = await createTournament();
      await enterBots(id, 2);
      const r = await close(id, tok[who]);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect((await footprint(id)).state).toBe("closed");
    });
  }

  it("TAO-C3 organizador AJENO → 403 y nada cambia (estado, congelación, versiones, semillas, jobs, auditoría)", async () => {
    const id = await createTournament();
    await enterBots(id, 2);
    const before = await footprint(id);
    const r = await close(id, tok.otherOrganizer);
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(r.body.error).toBe("forbidden");
    expect(await footprint(id)).toEqual(before);
    expect(before.state).toBe("open");
    // El dueño sigue pudiendo cerrarlo después.
    expect((await close(id, tok.owner)).status).toBe(200);
  });

  it("TAO-C4 user → 403 · anónimo → 401; nada cambia", async () => {
    const id = await createTournament();
    await enterBots(id, 1);
    const before = await footprint(id);
    expect((await close(id, tok.user)).status).toBe(403);
    expect((await close(id)).status).toBe(401);
    expect(await footprint(id)).toEqual(before);
  });

  it("TAO-C5 el 403 va antes que el 409: un organizador ajeno no averigua el estado", async () => {
    const id = await createTournament();
    await h.db("tournaments").where({ id }).update({ state: "running" });
    expect((await close(id, tok.otherOrganizer)).status).toBe(403);
    expect((await close(id, tok.owner)).status).toBe(409);
  });
});

describe("TAO-D · dryRunTournament: dueño o staff", () => {
  it("TAO-D1 el dueño encola el simulacro (202)", async () => {
    const id = await createTournament();
    const r = await dryRun(id, tok.owner);
    expect(r.status).toBe(202);
    expect((await footprint(id)).jobs).toEqual(["tournament_dry_run"]);
  });

  for (const who of ["moderator", "admin"] as const) {
    it(`TAO-D2 staff (${who}) → 202`, async () => {
      const id = await createTournament();
      expect((await dryRun(id, tok[who])).status).toBe(202);
      expect((await footprint(id)).jobs).toEqual(["tournament_dry_run"]);
    });
  }

  it("TAO-D3 organizador AJENO → 403 y no se encola nada", async () => {
    const id = await createTournament();
    const r = await dryRun(id, tok.otherOrganizer);
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect((await footprint(id)).jobs).toEqual([]);
  });

  it("TAO-D4 user → 403 · anónimo → 401; no se encola nada", async () => {
    const id = await createTournament();
    expect((await dryRun(id, tok.user)).status).toBe(403);
    expect((await dryRun(id)).status).toBe(401);
    expect((await footprint(id)).jobs).toEqual([]);
  });
});

describe("TAO-X · excludeTournamentEntry", () => {
  it("TAO-X1 el organizador DUEÑO excluye una inscripción no elegible (200, by=organizer)", async () => {
    const id = await createTournament();
    const { entryId } = await ineligibleEntry(id);
    const r = await exclude(id, entryId, tok.owner);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.by).toBe("organizer");
    expect(await h.db("entries").where({ id: entryId }).first()).toBeUndefined();
  });

  for (const who of ["moderator", "admin"] as const) {
    it(`TAO-X2 staff (${who}) excluye una no elegible del torneo de otro (200)`, async () => {
      const id = await createTournament();
      const { entryId } = await ineligibleEntry(id);
      const r = await exclude(id, entryId, tok[who]);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.by).toBe("organizer");
    });
  }

  it("TAO-X3 organizador AJENO → 403: la inscripción sigue y no hay auditoría", async () => {
    const id = await createTournament();
    const { entryId } = await ineligibleEntry(id);
    const before = await footprint(id);
    const r = await exclude(id, entryId, tok.otherOrganizer);
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(await footprint(id)).toEqual(before);
  });

  it("TAO-X4 user ajeno → 403 · anónimo → 401; la inscripción sigue", async () => {
    const id = await createTournament();
    const { entryId } = await ineligibleEntry(id);
    expect((await exclude(id, entryId, tok.user)).status).toBe(403);
    expect((await exclude(id, entryId)).status).toBe(401);
    expect(await h.db("entries").where({ id: entryId }).first()).toBeDefined();
  });

  it("TAO-X5 regla del participante intacta: el dueño del bot retira la suya en un torneo ajeno (200, by=owner)", async () => {
    const id = await createTournament();
    const u = await newUser("participante", "user");
    const b = await createPublishedBot(h.db, `tao291-own-${++botSeq}`, { ownerId: u.id });
    const entryId = await enterRaw(id, b); // elegible: sólo su dueño puede retirarla
    const r = await exclude(id, entryId, u.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.by).toBe("owner");
  });

  it("TAO-X6 un organizador AJENO dueño del bot también retira la suya (regla del participante)", async () => {
    const other = await newUser("ajeno-con-bot", "organizer");
    const id = await createTournament();
    const { entryId } = await ineligibleEntry(id, other.id);
    const r = await exclude(id, entryId, other.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.by).toBe("owner");
  });

  it("TAO-X7 suelo de rol de main intacto: el creador DEGRADADO a user ya no excluye por la vía de organizador (403)", async () => {
    const creator = await newUser("degradado", "organizer");
    const id = await createTournament(creator.token);
    const { entryId } = await ineligibleEntry(id);
    await h.db("user_roles").where({ user_id: creator.id }).del();
    await h.db("user_roles").insert({ user_id: creator.id, role: "user" });
    const r = await exclude(id, entryId, creator.token);
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(await h.db("entries").where({ id: entryId }).first()).toBeDefined();
  });
});

describe("TAO-E · enterTournament (regla del participante, sin cambios)", () => {
  it("TAO-E1 un user inscribe su bot en un torneo que no es suyo (201); el bot de otro → 403", async () => {
    const id = await createTournament();
    const u = await newUser("inscribe", "user");
    const mine = await createPublishedBot(h.db, `tao291-e-${++botSeq}`, { ownerId: u.id });
    const r = await post(`/tournaments/${id}/entries`, u.token, { botId: mine.botId, version: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const foreign = await createPublishedBot(h.db, `tao291-e-${++botSeq}`);
    expect((await post(`/tournaments/${id}/entries`, u.token, { botId: foreign.botId, version: 1 })).status).toBe(403);
  });
});

describe("TAO-V · detalle: viewerCanManage (la web oculta lo que no se puede hacer)", () => {
  it("TAO-V1 dueño y staff true; organizador ajeno, user y anónimo false; sin caché compartida", async () => {
    const id = await createTournament();
    const get = (token?: string) => {
      const r = request(app).get(`/tournaments/${id}`);
      return token ? r.set(bearer(token)) : r;
    };
    const anon = await get();
    expect(anon.status).toBe(200);
    expect(anon.body.viewerCanManage).toBe(false);
    expect(anon.headers["cache-control"]).toBe("private, no-store");
    expect((await get(tok.owner)).body.viewerCanManage).toBe(true);
    expect((await get(tok.moderator)).body.viewerCanManage).toBe(true);
    expect((await get(tok.admin)).body.viewerCanManage).toBe(true);
    expect((await get(tok.otherOrganizer)).body.viewerCanManage).toBe(false);
    expect((await get(tok.user)).body.viewerCanManage).toBe(false);
  });
});

describe("TAO-L · detalle: inscripciones que no compiten, sólo para quien puede excluirlas", () => {
  const detail = async (id: string, token?: string) => {
    const r = request(app).get(`/tournaments/${id}`);
    const res = await (token ? r.set(bearer(token)) : r);
    expect(res.status).toBe(200);
    return res.body as Record<string, unknown> & {
      nonCompetingEntries?: { entryId: string; reason: string; botName: string | null; teamName: string | null }[];
    };
  };

  it("TAO-L1 la lista coincide con el 409 del cierre; al excluir se vacía y el torneo cierra", async () => {
    const id = await createTournament();
    await enterBots(id, 2);
    expect((await detail(id, tok.owner)).nonCompetingEntries).toEqual([]);
    const { entryId } = await ineligibleEntry(id);
    const listed = (await detail(id, tok.owner)).nonCompetingEntries!;
    const c = await close(id, tok.owner);
    expect(c.status).toBe(409);
    expect(listed.map((e) => ({ entryId: e.entryId }))).toEqual(c.body.notEligibleEntries);
    expect(listed.map((e) => e.reason)).toEqual([c.body.error]);
    // El mensaje habla de la acción de la web, no de una ruta de la API.
    expect(c.body.message).toContain("organizador puede excluirlas en la ficha del torneo (botón «Excluir»)");
    expect(c.body.message).not.toMatch(/POST|\/actions\//);
    expect((await exclude(id, entryId, tok.owner)).status).toBe(200);
    expect((await detail(id, tok.owner)).nonCompetingEntries).toEqual([]);
    expect((await close(id, tok.owner)).status).toBe(200);
    // Cerrado: ya no se puede excluir nada, así que tampoco hay lista.
    expect(await detail(id, tok.owner)).not.toHaveProperty("nonCompetingEntries");
  });

  it("TAO-L2 organizador ajeno, user, anónimo y creador degradado no reciben la lista; el staff sí", async () => {
    const id = await createTournament();
    const { entryId } = await ineligibleEntry(id);
    for (const t of [tok.otherOrganizer, tok.user, undefined]) {
      expect(await detail(id, t)).not.toHaveProperty("nonCompetingEntries");
    }
    for (const t of [tok.moderator, tok.admin]) {
      expect((await detail(id, t)).nonCompetingEntries!.map((e) => e.entryId)).toEqual([entryId]);
    }
    // Quien creó el torneo y perdió el rol no puede excluir (TAO-X7): tampoco ve la lista.
    const creator = await newUser("degradado-lista", "organizer");
    const own = await createTournament(creator.token);
    await ineligibleEntry(own);
    await h.db("user_roles").where({ user_id: creator.id }).update({ role: "user" });
    expect(await detail(own, creator.token)).not.toHaveProperty("nonCompetingEntries");
  });

  it("TAO-L3 un bot privado ajeno sale sin nombre para el organizador; ni él ni nadie recibe el detalle", async () => {
    const id = await createTournament();
    const pub = await ineligibleEntry(id);
    const priv = await ineligibleEntry(id);
    await h.db("bots").where({ id: priv.bot.botId }).update({ visibility: "private" });
    const { name: pubName } = await h.db("bots").where({ id: pub.bot.botId }).first("name");
    const { name: privName } = await h.db("bots").where({ id: priv.bot.botId }).first("name");
    const body = await detail(id, tok.owner);
    const by = new Map(body.nonCompetingEntries!.map((e) => [e.entryId, e]));
    // Forma EXACTA: ni botId, ni versión, ni motivo detallado.
    expect(by.get(pub.entryId)).toEqual({
      entryId: pub.entryId,
      reason: "entries_not_eligible",
      botName: pubName,
      teamName: null,
    });
    expect(by.get(priv.entryId)).toEqual({
      entryId: priv.entryId,
      reason: "entries_not_eligible",
      botName: null,
      teamName: null,
    });
    expect(JSON.stringify(body)).not.toContain(privName);
    expect(JSON.stringify(body)).not.toContain(priv.bot.botId);
  });
});

describe("TAO-O · #247 · inscribir no revela si existe un bot privado ajeno", () => {
  const enter = (id: string, token: string, botId: unknown) =>
    post(`/tournaments/${id}/entries`, token, { botId, version: 1 });
  /** Todo lo que distingue dos respuestas para quien llama, salvo lo propio de cada petición. */
  const seen = (r: request.Response) => {
    const { correlationId: _c, requestId: _r, ...body } = r.body as Record<string, unknown>;
    return { status: r.status, body, type: r.headers["content-type"] };
  };

  it("TAO-O1 inexistente, mal formado, privado ajeno y de un equipo ajeno: la MISMA respuesta 404", async () => {
    const id = await createTournament();
    const priv = await createPublishedBot(h.db, `tao247-${++botSeq}`);
    await h.db("bots").where({ id: priv.botId }).update({ visibility: "private" });
    const team = await createPublishedBot(h.db, `tao247-${++botSeq}`);
    await h.db("bots").where({ id: team.botId }).update({ visibility: "team" });
    // De un equipo de verdad del que quien pide NO es miembro.
    const teamBot = await createPublishedBot(h.db, `tao247-${++botSeq}`);
    const captain = await h.db("bots").where({ id: teamBot.botId }).first("owner_id");
    const [other] = await h
      .db("teams")
      .insert({ name: `tao247-equipo-${botSeq}`, captain_id: captain.owner_id })
      .returning("id");
    await h.db("team_members").insert({ team_id: other.id, user_id: captain.owner_id, role: "captain" });
    await h.db("bots").where({ id: teamBot.botId }).update({ visibility: "team", team_id: other.id });
    const missing = seen(await enter(id, tok.user, randomUUID()));
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("not_found");
    for (const botId of [priv.botId, team.botId, teamBot.botId, "no-es-un-uuid"]) {
      expect(seen(await enter(id, tok.user, botId)), botId).toEqual(missing);
    }
    expect(await h.db("entries").where({ tournament_id: id })).toHaveLength(0);
  });

  it("TAO-O2 un bot ajeno que SÍ se ve (público, o staff con uno privado) → 403; sin botId → 400", async () => {
    const id = await createTournament();
    const b = await createPublishedBot(h.db, `tao247-${++botSeq}`);
    expect((await enter(id, tok.user, b.botId)).status).toBe(403);
    await h.db("bots").where({ id: b.botId }).update({ visibility: "private" });
    expect((await enter(id, tok.moderator, b.botId)).status).toBe(403);
    for (const bad of [undefined, null, "", 7, {}]) expect((await enter(id, tok.user, bad)).status).toBe(400);
    expect(await h.db("entries").where({ tournament_id: id })).toHaveLength(0);
  });
});

describe("TAO-N · torneo sin created_by (creador borrado): sólo staff", () => {
  it("TAO-N1 organizador → 403 en close y dry-run; moderador → 200/202", async () => {
    const id = await createTournament();
    await enterBots(id, 2); // B (0.5.0): close-entries exige >=2 inscritos
    await h.db("tournaments").where({ id }).update({ created_by: null });
    expect((await close(id, tok.owner)).status).toBe(403);
    expect((await dryRun(id, tok.owner)).status).toBe(403);
    expect((await dryRun(id, tok.moderator)).status).toBe(202);
    expect((await close(id, tok.moderator)).status).toBe(200);
  });
});
