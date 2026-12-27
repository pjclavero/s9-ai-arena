/**
 * Administración web, lote A · lo que las pantallas nuevas piden a la API, contra PostgreSQL real:
 *  - W-16: la cola se recorre entera con el cursor, sin repetir ni saltar filas del mismo milisegundo ni las que
 *    entran mientras tanto;
 *  - W-02: sólo el dueño retira una versión; deja de poder elegirse y las batallas pasadas no cambian;
 *  - W-05: cada cuenta cambia SU nombre visible, y los demás lo ven;
 *  - W-21: los cuatro campos se validan (400, nunca 500) y el torneo los conserva.
 * (W-03 y W-04 ya tienen su prueba de API: version-eligibility-api.test.ts y h6-public-routes.test.ts.)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import {
  createPublishedBot,
  insertScheduledBattle,
  type TestBot,
} from "../../tournament-worker/src/testing/fixtures.js";

let h: TestDbHandle;
let app: Express;
let admin: string;
let organizer: string;
let developer: string;
let developerId: string;
let user: string;
let rival: TestBot;
let rival2: TestBot;

const as = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, anonQuota: { max: 10_000, windowMs: 3600_000 } });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  developer = await tokenFor(h.db, DEV_USERS.developer);
  developerId = (await h.db("users").where({ email: DEV_USERS.developer }).first()).id;
  user = await tokenFor(h.db, DEV_USERS.user);
  rival = await createPublishedBot(h.db, "lote-a-rival");
  rival2 = await createPublishedBot(h.db, "lote-a-rival-2");
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

/** Doce instantes del MISMO milisegundo: seis microsegundos distintos y seis idénticos. */
const SAME_MS = [
  ...["001", "200", "400", "600", "800", "999"].map((us) => `2026-03-01T10:00:00.123${us}Z`),
  ...Array.from({ length: 6 }, () => "2026-03-01T10:00:00.123500Z"),
];

/** Recorre el listado con páginas de 5; `between` se ejecuta una vez, tras la primera página. */
async function walk(path: string, between: () => Promise<unknown>): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const r = await request(app)
      .get(path)
      .query({ limit: 5, ...(cursor ? { cursor } : {}) })
      .set(as(admin));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    ids.push(...r.body.items.map((x: { id: string }) => x.id));
    cursor = r.body.nextCursor;
    if (pages++ === 0) await between();
  } while (cursor && pages < 50);
  return ids;
}

describe("W-16 · Batallas y cola: recorrido completo con cursor", () => {
  it("W16_API_BATALLAS cada batalla sale una vez aunque compartan milisegundo y entren otras", async () => {
    const mine: string[] = [];
    for (const created_at of SAME_MS) {
      const id = await insertScheduledBattle(h.db, rival, rival2);
      await h.db("battles").where({ id }).update({ created_at });
      mine.push(id);
    }
    const ids = await walk("/admin/battles", () => insertScheduledBattle(h.db, rival, rival2));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => mine.includes(id)).sort()).toEqual([...mine].sort());
  });

  it("W16_API_TRABAJOS cada trabajo sale una vez aunque compartan milisegundo y entren otros", async () => {
    const insert = async (created_at?: string) =>
      (
        await h
          .db("jobs")
          .insert({ kind: "settle_tournament", payload: "{}", status: "done", ...(created_at ? { created_at } : {}) })
          .returning("id")
      )[0].id as string;
    const mine: string[] = [];
    for (const t of SAME_MS) mine.push(await insert(t));
    const ids = await walk("/admin/jobs", () => insert());
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => mine.includes(id)).sort()).toEqual([...mine].sort());
  });

  it("W16_API_CURSOR_MALO un cursor antiguo o mal formado es 400, nunca datos ni 500", async () => {
    const old = Buffer.from("2026-03-01T10:00:00.123Z|00000000-0000-4000-8000-000000000000").toString("base64url");
    for (const path of ["/admin/battles", "/admin/jobs"]) {
      for (const cursor of [old, "no-es-un-cursor"]) {
        expect((await request(app).get(path).query({ cursor }).set(as(admin))).status, `${path} ${cursor}`).toBe(400);
      }
    }
  });

  it("W16_API_PERMISOS sin ser administrador no se lista la cola", async () => {
    for (const path of ["/admin/battles", "/admin/jobs"]) {
      expect((await request(app).get(path).set(as(organizer))).status).toBe(403);
      expect((await request(app).get(path)).status).toBe(401);
    }
  });
});

describe("W-02 · retirar una versión publicada", () => {
  const retire = (botId: string, token: string) =>
    request(app).post(`/bots/${botId}/versions/1/actions/retire`).set(as(token)).send({});
  const battleWith = (bot: TestBot) =>
    request(app)
      .post("/battles")
      .set(as(developer))
      .send({
        mode: "deathmatch",
        rulesetId: DEFAULT_RULESET_ID,
        mapId: "mvp-arena-02",
        participants: [
          { botId: bot.botId, version: 1, team: "red" },
          { botId: rival.botId, version: 1, team: "blue" },
        ],
      });

  it("W02_API_AJENO quien no es el dueño, ni siquiera un organizador, no la retira", async () => {
    const bot = await createPublishedBot(h.db, "lote-a-ajeno", { ownerId: developerId });
    for (const t of [user, organizer]) expect((await retire(bot.botId, t)).status).toBe(403);
    expect((await h.db("bot_versions").where({ bot_id: bot.botId }).first()).state).toBe("published");
  });

  it("W02_API_RETIRA deja de poder elegirse; la batalla pasada no cambia y queda auditado", async () => {
    const bot = await createPublishedBot(h.db, "lote-a-propio", { ownerId: developerId });
    expect((await battleWith(bot)).status).toBe(202); // antes de retirarla sí se puede elegir
    const past = await insertScheduledBattle(h.db, bot, rival);
    await h
      .db("battles")
      .where({ id: past })
      .update({
        status: "finished",
        finished_at: h.db.fn.now(),
        result: JSON.stringify({ winner: "A", ticks: 10, score: { A: 1, B: 0 } }),
      });
    const snapshot = async () => [
      await h.db("battles").where({ id: past }).first(),
      await h.db("participants").where({ battle_id: past }).orderBy("team"),
    ];
    const before = await snapshot();

    const r = await retire(bot.botId, developer);
    expect(r.status).toBe(200);
    expect(r.body.state).toBe("retired");

    expect((await battleWith(bot)).status).toBe(409);
    expect(await snapshot()).toEqual(before);
    const detail = await request(app).get(`/battles/${past}`).set(as(developer));
    expect(detail.status).toBe(200);
    expect(detail.body.status).toBe("finished");
    expect(await h.db("audit_log").where({ action: "bot.version.retire", actor_id: developerId })).toHaveLength(1);
    // Repetir no la vuelve a retirar: el estado manda.
    expect((await retire(bot.botId, developer)).status).toBe(409);
  });
});

describe("W-05 · nombre visible de la cuenta", () => {
  it("W05_API cambia sólo el de quien lo pide, y los demás lo ven", async () => {
    const adminName = (await h.db("users").where({ email: DEV_USERS.admin }).first()).display_name;
    const r = await request(app).patch("/users/me").set(as(developer)).send({ displayName: "Nombre Nuevo" });
    expect(r.status).toBe(200);
    expect(r.body.displayName).toBe("Nombre Nuevo");
    expect((await request(app).get(`/users/${developerId}`).set(as(user))).body.displayName).toBe("Nombre Nuevo");
    expect((await h.db("users").where({ email: DEV_USERS.admin }).first()).display_name).toBe(adminName);
  });

  it("W05_API_NEGATIVA sin sesión 401; vacío o de más de 48 caracteres 400", async () => {
    expect((await request(app).patch("/users/me").send({ displayName: "X" })).status).toBe(401);
    for (const displayName of ["", "x".repeat(49), 7]) {
      expect((await request(app).patch("/users/me").set(as(developer)).send({ displayName })).status).toBe(400);
    }
  });
});

describe("W-21 · opciones al crear un torneo", () => {
  const create = (extra: Record<string, unknown>, token = organizer) =>
    request(app)
      .post("/tournaments")
      .set(as(token))
      .send({
        name: "Copa opciones",
        format: "round_robin",
        mode: "deathmatch",
        rulesetId: DEFAULT_RULESET_ID,
        ...extra,
      });

  it("W21_API_CONSERVA los cuatro campos se guardan y la ficha los devuelve", async () => {
    const options = {
      mapPool: ["mvp-arena-02", "mvp-arena-01"],
      budgetCredits: 750,
      roundsPerPairing: 3,
      entriesCloseAt: "2027-01-15T18:30:00.000Z",
    };
    const r = await create(options);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await request(app).get(`/tournaments/${r.body.id}`)).body).toMatchObject(options);
  });

  it("W21_API_SIN_CAMPOS sin ellos el torneo nace como siempre", async () => {
    const r = await create({});
    expect(r.status).toBe(201);
    expect(r.body.mapPool).toEqual([]);
    for (const f of ["budgetCredits", "roundsPerPairing", "entriesCloseAt"]) expect(r.body).not.toHaveProperty(f);
  });

  it("W21_API_VALIDA un valor fuera del contrato es 400 y no crea nada", async () => {
    const count = async () => Number((await h.db("tournaments").count({ n: "*" }))[0].n);
    const before = await count();
    for (const bad of [
      { budgetCredits: 199 },
      { budgetCredits: 5001 },
      { roundsPerPairing: 0 },
      { roundsPerPairing: 1.5 },
      { roundsPerPairing: "3" },
      { roundsPerPairing: 2_147_483_648 },
      { entriesCloseAt: "mañana" },
      { entriesCloseAt: 12 },
      { entriesCloseAt: "hola 5" },
      { entriesCloseAt: "2027-01-15" },
      { entriesCloseAt: "2027-01-15T10:00:00" },
      { entriesCloseAt: "2027-02-30T10:00:00Z" },
      { entriesCloseAt: "2027-01-15T24:00:00Z" },
      { entriesCloseAt: "+275760-09-13T00:00:00Z" },
      { entriesCloseAt: "0000-01-01T00:00:00Z" },
      { entriesCloseAt: "9999-12-31T23:59:59-10:00" },
      { mapPool: "mvp-arena-01" },
      { mapPool: [7] },
    ]) {
      expect((await create(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await count()).toBe(before);
  });

  it("W21_API_FECHA una fecha con zona horaria, sin milisegundos o en año bisiesto se acepta y se guarda en UTC", async () => {
    for (const [sent, stored] of [
      ["2028-02-29T23:30:00-02:00", "2028-03-01T01:30:00.000Z"],
      ["2027-01-15T18:30:00Z", "2027-01-15T18:30:00.000Z"],
      ["9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z"],
    ]) {
      const r = await create({ entriesCloseAt: sent });
      expect(r.status, sent).toBe(201);
      expect(r.body.entriesCloseAt).toBe(stored);
    }
  });

  it("W21_API_PERMISOS un jugador no crea torneos, con o sin opciones", async () => {
    expect((await create({ roundsPerPairing: 3 }, user)).status).toBe(403);
  });
});
