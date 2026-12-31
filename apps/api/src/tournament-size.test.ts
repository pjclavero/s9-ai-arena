/**
 * TD-085 · Límites de tamaño de los torneos en la API, con PostgreSQL real: se rechaza antes de escribir (al crear,
 * inscribir y cerrar), y cambiar un ajuste no toca los torneos que ya existen (ADR-032).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { tournamentBattles, type TournamentFormat } from "../../../packages/game-rules/tournament-size.js";
import { TOURNAMENT_SETTING_DEFS } from "../../../packages/system-settings/tournament-settings.js";
import { createPublishedBot } from "../../tournament-worker/src/testing/fixtures.js";

const ROUNDS = "tournaments.max_rounds_per_pairing";
const BATTLES = "tournaments.max_battles";

let h: TestDbHandle;
let app: Express;
let admin: string;
let organizer: string;
let organizerId: string;
/** Bots publicados de un mismo dueño: basta para inscribir tantos como haga falta. */
let bots: string[];
let seq = 0;

const as = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, anonQuota: { max: 10_000, windowMs: 3_600_000 } });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  organizerId = (await h.db("users").where({ email: DEV_USERS.organizer }).first()).id;
  bots = [];
  for (let i = 0; i < 8; i++) {
    bots.push((await createPublishedBot(h.db, `tam-${i}`, { ownerId: organizerId })).botId);
  }
}, 180_000);
afterAll(async () => {
  await h?.stop();
});
afterEach(async () => {
  await h.db("system_settings").where("key", "like", "tournaments.%").delete();
});

async function patch(key: string, value: unknown) {
  const all = (await request(app).get("/admin/settings").set(as(admin))).body.settings;
  const expectedVersion = all.find((s: { key: string }) => s.key === key).version;
  return request(app)
    .patch("/admin/settings")
    .set(as(admin))
    .send({ changes: [{ key, value, expectedVersion }] });
}
const save = async (key: string, value: number) => expect((await patch(key, value)).status).toBe(200);

const create = (extra: Record<string, unknown> = {}) =>
  request(app)
    .post("/tournaments")
    .set(as(organizer))
    .send({
      name: `Tamaño ${++seq}`,
      format: "round_robin",
      mode: "deathmatch",
      rulesetId: DEFAULT_RULESET_ID,
      ...extra,
    });
async function created(extra: Record<string, unknown> = {}): Promise<string> {
  const r = await create(extra);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
}
const enter = (id: string, botId: string) =>
  request(app).post(`/tournaments/${id}/entries`).set(as(organizer)).send({ botId, version: 1 });
async function fill(id: string, count: number): Promise<void> {
  for (const b of bots.slice(0, count)) expect((await enter(id, b)).status).toBe(201);
}
const close = (id: string) => request(app).post(`/tournaments/${id}/actions/close-entries`).set(as(organizer)).send({});
const plan = async (id: string) => (await request(app).get(`/tournaments/${id}`)).body.battlePlan;
const entryCount = async (id: string) => (await h.db("entries").where({ tournament_id: id })).length;
const rowsOf = async (table: string) => Number((await h.db(table).count({ n: "*" }))[0].n);

describe("TD-085 · al crear", () => {
  it("TD085_API_DEFECTO de fábrica 10 partidas y 150 batallas, y sin pedir partidas el torneo juega 1", async () => {
    const list = await request(app).get("/tournaments");
    expect(list.body.creationLimits).toEqual({ maxRoundsPerPairing: 10, maxBattles: 150 });
    const id = await created();
    expect((await h.db("tournaments").where({ id }).first()).rounds_per_pairing).toBeNull();
    await fill(id, 4);
    expect(await plan(id)).toEqual({ participants: 4, minBattles: 6, maxBattles: 6, limit: 150 });
  });

  it("TD085_API_PARTIDAS el máximo entra y uno más es 400 sin crear nada", async () => {
    await created({ roundsPerPairing: 10 });
    const before = [await rowsOf("tournaments"), await rowsOf("audit_log")];
    const r = await create({ roundsPerPairing: 11 });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: "rounds_per_pairing_too_high", maxRoundsPerPairing: 10 });
    expect(r.body.message).toContain("10");
    expect([await rowsOf("tournaments"), await rowsOf("audit_log")]).toEqual(before);
  });

  it("TD085_API_AJUSTE el máximo de partidas sale de Ajustes y vale para la petición siguiente", async () => {
    await save(ROUNDS, 2);
    expect((await create({ roundsPerPairing: 3 })).status).toBe(400);
    await created({ roundsPerPairing: 2 });
    await save(ROUNDS, 20);
    await created({ roundsPerPairing: 20 });
    expect((await request(app).get("/tournaments")).body.creationLimits.maxRoundsPerPairing).toBe(20);
  });

  it("TD085_API_MINIMO si ni con 2 participantes cabe, no se crea", async () => {
    await save(BATTLES, 10);
    const before = await rowsOf("tournaments");
    const r = await create({ format: "double_elimination", roundsPerPairing: 4 }); // hasta 3 × 4
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: "tournament_too_many_battles", battles: 12, maxBattles: 10 });
    expect(await rowsOf("tournaments")).toBe(before);
    await created({ format: "double_elimination", roundsPerPairing: 3 });
  });
});

describe("TD-085 · ningún torneo nuevo nace sin su límite", () => {
  const rejected = async (body: Record<string, unknown>, error: string) => {
    const before = [await rowsOf("tournaments"), await rowsOf("audit_log")];
    const r = await create(body);
    expect([r.status, r.body.error], JSON.stringify(body)).toEqual([409, error]);
    expect(r.body.message).toContain(String(body.rulesetId));
    expect([await rowsOf("tournaments"), await rowsOf("audit_log")]).toEqual(before);
  };

  it("TD085_API_RULESET_MODO un ruleset de otro modo es 409 en los dos cruces y no crea nada", async () => {
    await rejected({ mode: "deathmatch", rulesetId: "team-deathmatch-mvp" }, "ruleset_mode_mismatch");
    await rejected({ mode: "team_deathmatch", rulesetId: "deathmatch-mvp" }, "ruleset_mode_mismatch");
    for (const [mode, rulesetId] of [
      ["deathmatch", "deathmatch-mvp"],
      ["team_deathmatch", "team-deathmatch-mvp"],
      ["team_deathmatch", DEFAULT_RULESET_ID], // lo que envía la web sin tocar el ruleset
    ]) {
      expect((await plan(await created({ mode, rulesetId }))).limit).toBe(150);
    }
  });

  it("TD085_API_RULESET_MOTOR un ruleset que el motor no conoce es 409 y no crea nada", async () => {
    const id = "tam-desconocido";
    const [base] = await h.db("rulesets").where({ id: "deathmatch-mvp" });
    const config = JSON.stringify({ mode: "deathmatch", engineRulesetId: "no_existe@1" });
    const forbidden_categories = JSON.stringify(base.forbidden_categories ?? []);
    await h.db("rulesets").insert({ ...base, id, name: id, config, forbidden_categories });
    await rejected({ mode: "deathmatch", rulesetId: id }, "ruleset_unresolvable");
  });
});

describe("TD-085 · al inscribir", () => {
  it("TD085_API_INSCRIBIR el que haría pasar del límite es 409 y no queda inscrito; los demás, sí", async () => {
    await save(BATTLES, 10);
    const id = await created();
    await fill(id, 5); // 10 batallas: justo el límite
    const audits = await rowsOf("audit_log");
    const r = await enter(id, bots[5]);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      error: "tournament_too_many_battles",
      participants: 6,
      battles: 15,
      maxBattles: 10,
    });
    expect(r.body.message).toContain("completo");
    expect([await entryCount(id), await rowsOf("audit_log")]).toEqual([5, audits]);
    expect((await close(id)).status).toBe(200);
  });

  it("TD085_API_CARRERA dos inscripciones a la vez para la última plaza: entra una", async () => {
    await save(BATTLES, 10);
    const id = await created();
    await fill(id, 4);
    const r = await Promise.all([enter(id, bots[4]), enter(id, bots[5])]);
    expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(await entryCount(id)).toBe(5);
  });

  it("TD085_API_EQUIPOS en un torneo por equipos cuentan los equipos, y el que no cabe no deja nada", async () => {
    const id = await created({
      format: "teams",
      mode: "team_deathmatch",
      rulesetId: "team-deathmatch-mvp",
      rules: { preset: "team_deathmatch", teamSize: 2 },
    });
    await h
      .db("tournaments")
      .where({ id })
      .update({ rules: h.db.raw("jsonb_set(rules, '{tournamentMaxBattles}', '1')") });
    const enterTeam = async (roster: string[]) => {
      const [team] = await h
        .db("teams")
        .insert({ name: `tam-eq-${++seq}`, captain_id: organizerId })
        .returning("id");
      await h.db("team_members").insert({ team_id: team.id, user_id: organizerId, role: "captain" });
      await h.db("bots").whereIn("id", roster).update({ team_id: team.id });
      return request(app)
        .post(`/tournaments/${id}/team-entries`)
        .set(as(organizer))
        .send({ teamId: team.id, members: roster.map((botId) => ({ botId, version: 1 })) });
    };
    try {
      for (const roster of [bots.slice(0, 2), bots.slice(2, 4)]) {
        const r = await enterTeam(roster);
        expect(r.status, JSON.stringify(r.body)).toBe(201);
      }
      expect(await plan(id)).toEqual({ participants: 2, minBattles: 1, maxBattles: 1, limit: 1 });
      const third = await enterTeam(bots.slice(4, 6));
      expect([third.status, third.body.error]).toEqual([409, "tournament_too_many_battles"]);
      expect(await entryCount(id)).toBe(4);
      expect(await h.db("team_entry_consents").where({ tournament_id: id })).toHaveLength(4);
    } finally {
      await h.db("bots").whereIn("id", bots).update({ team_id: null });
    }
  });
});

describe("TD-085 · los torneos que ya existen", () => {
  it("TD085_API_BAJAR bajar los límites no toca un torneo abierto: sigue admitiendo y se cierra", async () => {
    const id = await created({ roundsPerPairing: 3 });
    await fill(id, 5); // 30 batallas
    await save(BATTLES, 10);
    await save(ROUNDS, 1);
    expect((await enter(id, bots[5])).status).toBe(201);
    expect(await plan(id)).toEqual({ participants: 6, minBattles: 45, maxBattles: 45, limit: 150 });
    const r = await close(id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await entryCount(id)).toBe(6);
    expect((await plan(await created())).limit).toBe(10); // uno nuevo nace con el de ahora
  });

  it("TD085_API_SUBIR subirlo tampoco lo cambia: conserva el de su creación", async () => {
    await save(BATTLES, 10);
    const id = await created();
    await fill(id, 5);
    await save(BATTLES, 500);
    expect((await enter(id, bots[5])).status).toBe(409);
    expect((await plan(id)).limit).toBe(10);
  });

  it("TD085_API_ANTERIOR sin límite propio vale el techo fijo: hasta 500 se cierra, sea cual sea el ajuste", async () => {
    const id = await created();
    await fill(id, 6);
    await save(BATTLES, 10);
    const old = { rules: h.db.raw("rules - 'tournamentMaxBattles'"), rounds_per_pairing: 20 };
    await h.db("tournaments").where({ id }).update(old); // 15 × 20
    expect(await plan(id)).toEqual({ participants: 6, minBattles: 300, maxBattles: 300, limit: 500 });
    expect((await close(id)).status).toBe(200);
  });

  it("TD085_API_CERRAR uno anterior desmesurado no se cierra ni congela nada, y se puede cancelar", async () => {
    const own = [
      (await createPublishedBot(h.db, `tam-x${++seq}`)).botId,
      (await createPublishedBot(h.db, `tam-x${++seq}`)).botId,
    ];
    const id = await created();
    await h.db("tournaments").where({ id }).update({ rules: null, rounds_per_pairing: 2_147_483_647 });
    for (const bot_id of own) {
      await h.db("entries").insert({ tournament_id: id, bot_id, version: 1, loadout_revision: 1, frozen: false });
    }
    const audits = await rowsOf("audit_log");
    const r = await close(id);
    expect([r.status, r.body.error]).toEqual([409, "tournament_too_many_battles"]);
    expect(r.body.message).toContain("Cancélalo");
    const t = await h.db("tournaments").where({ id }).first();
    expect([t.state, t.seeds_revealed, t.seed_commitment]).toEqual(["open", null, null]);
    expect((await h.db("entries").where({ tournament_id: id })).map((e) => e.frozen)).toEqual([false, false]);
    expect((await h.db("bot_versions").whereIn("bot_id", own)).map((v) => v.state)).toEqual(["published", "published"]);
    expect(await h.db("jobs").where({ dedupe_key: `generate_schedule:${id}` })).toHaveLength(0);
    expect(await rowsOf("audit_log")).toBe(audits);
    const cancel = await request(app).post(`/tournaments/${id}/actions/cancel`).set(as(organizer)).send({});
    expect([cancel.status, cancel.body.state]).toEqual([200, "cancelled"]);
  });
});

describe("TD-085 · notas de despliegue", () => {
  it("TD085_SQL la consulta de upgrades.md da el total de la fórmula y sólo los que pasan de 500", async () => {
    const doc = readFileSync(join(import.meta.dirname, "../../../docs/operations/upgrades.md"), "utf8");
    const sql = /```sql\n(\s+WITH pendientes[\s\S]*?)```/.exec(doc)![1];
    const formats: TournamentFormat[] = ["round_robin", "league", "single_elimination", "double_elimination", "swiss"];
    const expected = new Map<string, number>();
    for (const format of formats) {
      for (const n of [2, 5, 8]) {
        const id = await created({ format });
        await fill(id, n);
        await h.db("tournaments").where({ id }).update({ rounds_per_pairing: 501 });
        expected.set(id, tournamentBattles(format, n, 501).max);
      }
    }
    const small = await created();
    await fill(small, 5);
    const rows: { id: string; batallas: string }[] = (await h.db.raw(sql)).rows;
    const total = new Map(rows.map((r) => [r.id, Number(r.batallas)]));
    for (const [id, battles] of expected) expect(total.get(id)).toBe(battles);
    expect(total.has(small)).toBe(false);
    expect(Math.min(...total.values())).toBeGreaterThan(500);
  });
});

describe("TD-085 · los ajustes", () => {
  it("TD085_API_MARGENES fuera de los márgenes no se guarda; dentro queda auditado", async () => {
    for (const d of TOURNAMENT_SETTING_DEFS) {
      for (const value of [Number(d.min) - 1, Number(d.max) + 1, 12.5, "12"]) {
        expect((await patch(d.key, value)).status, `${d.key}=${value}`).toBe(400);
      }
    }
    expect(await h.db("system_settings").where("key", "like", "tournaments.%")).toHaveLength(0);
    const before = await rowsOf("audit_log");
    await save(BATTLES, 200);
    expect(await rowsOf("audit_log")).toBe(before + 1);
    expect((await patch(BATTLES, 200).then(() => create({ roundsPerPairing: 10 }))).status).toBe(201);
  });

  it("TD085_API_ILEGIBLE un valor guardado que no se entiende vuelve al de fábrica, nunca a «sin límite»", async () => {
    for (const value of ["muchas", 1e9, null]) {
      await h.db("system_settings").where("key", "like", "tournaments.%").delete();
      for (const key of [ROUNDS, BATTLES]) await h.db("system_settings").insert({ key, value: JSON.stringify(value) });
      expect((await create({ roundsPerPairing: 11 })).status).toBe(400);
      expect((await plan(await created())).limit).toBe(150);
    }
  });
});
