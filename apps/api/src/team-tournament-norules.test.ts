/**
 * V1-T1, #310 · Un torneo `teams` sin tamaño de equipo no se puede crear: 400 `rules_required` sin `rules` y
 * `rules_invalid`/`rules_team_size` con reglas que no lo fijan. Antes nacía sin tamaño y se inscribía bot a bot. Los que
 * se crearon así se conservan: se leen, se cierran y se cancelan. La web envía siempre las reglas NvN
 * (apps/web/tests/team-tournament-create.test.tsx).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { createLoadoutRevision } from "./services/bots.js";

let h: TestDbHandle;
let app: Express;
let devTok: string;
let orgTok: string;
let devId: string;
const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const GOOD = {
  catalogVersion: "mvp@1",
  chassis: "chassis.medium@2",
  modules: [
    { slot: "drive", moduleId: "movement.wheels@1" },
    { slot: "power", moduleId: "power.generator@2" },
    { slot: "sensor_a", moduleId: "sensor.radar@1" },
    { slot: "turret_main", moduleId: "weapon.cannon@1" },
    { slot: "ammo_main", moduleId: "ammo.ap@1" },
    { slot: "radio_a", moduleId: "radio.short@1" },
    { slot: "armor_front", moduleId: "armor.steel_front@1" },
  ],
};

let seq = 0;
async function mkBot(): Promise<string> {
  const n = ++seq;
  const [bot] = await h
    .db("bots")
    .insert({ name: `V1T1-bot-${n}`, owner_id: devId, visibility: "private" })
    .returning("*");
  await createLoadoutRevision(h.db, bot.id, GOOD as never, { massKg: 0, costCredits: 0, energyBalanceEUs: 0 });
  await h.db("bot_versions").insert({
    bot_id: bot.id,
    version: 1,
    state: "published",
    runtime: "python",
    loadout_revision: 1,
    source: Buffer.from("print(1)\n"),
    source_filename: "bot.py",
    artifact_hash: `sha256:v1t1-${n}`,
    code_public: false,
    published_at: h.db.fn.now(),
  });
  return bot.id as string;
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, botManager: new FakeBotManager(h.db), anonQuota: { max: 10_000, windowMs: 3600_000 } });
  devTok = await tokenFor(h.db, DEV_USERS.developer);
  orgTok = await tokenFor(h.db, DEV_USERS.organizer);
  devId = (await h.db("users").where({ email: DEV_USERS.developer }).first()).id;
}, 180_000);
afterAll(async () => {
  await h.stop();
});

describe("V1-T1 · torneo teams con y sin reglas NvN", () => {
  const count = async () => Number((await h.db("tournaments").count("* as n").first())!.n);
  const create = (body: Record<string, unknown>) =>
    request(app)
      .post("/tournaments")
      .set(as(orgTok))
      .send({ name: `V1T1-${++seq}`, format: "teams", ...body });

  it("V1T1_API_NORULES · un torneo por equipos sin `rules` se rechaza con 400 rules_required y no crea nada", async () => {
    const before = await count();
    for (const body of [
      { mode: "deathmatch", rulesetId: "mvp-default" }, // lo que enviaba la web antes de #309
      { mode: "team_deathmatch", rulesetId: "team-deathmatch-mvp" },
      { mode: "team_deathmatch", rulesetId: "team-deathmatch-mvp", rules: null },
      { mode: "team_deathmatch", rulesetId: "deathmatch-mvp" }, // ruleset de otro modo: antes, reglas nulas
    ]) {
      const c = await create(body);
      expect(c.status, JSON.stringify([body, c.body])).toBe(400);
      expect(c.body.error).toBe("rules_required");
      expect(c.body.format).toBe("teams");
      expect(c.body.message).toContain("teamSize");
    }
    expect(await count()).toBe(before);
  });

  it("V1T1_API_NOSIZE · con reglas pero sin un tamaño de equipo válido tampoco se crea", async () => {
    const before = await count();
    const tdm = { mode: "team_deathmatch", rulesetId: "team-deathmatch-mvp" };
    const custom = { preset: "custom", params: { respawn: { mode: "none" }, victory: "elimination" } };
    const noSize = { preset: "team_deathmatch" };
    for (const rules of [noSize, { ...noSize, teamSize: null }, custom, {}, []]) {
      const c = await create({ ...tdm, rules });
      expect(c.status, JSON.stringify([rules, c.body])).toBe(400);
      expect(c.body.error).toBe("rules_invalid");
    }
    const solo = await create({ mode: "deathmatch", rulesetId: "mvp-default", rules: { preset: "duel", teamSize: 1 } });
    expect(solo.status).toBe(400);
    expect(solo.body.error).toBe("rules_team_size");
    expect(await count()).toBe(before);
  });

  it("V1T1_API_INDIVIDUAL · los formatos individuales siguen creándose sin `rules` (control positivo)", async () => {
    for (const format of ["league", "round_robin", "single_elimination", "double_elimination", "swiss"]) {
      const c = await create({ format, mode: "deathmatch", rulesetId: "mvp-default" });
      expect(c.status, JSON.stringify([format, c.body])).toBe(201);
    }
  });

  it("V1T1_API_HISTORIC · un torneo por equipos antiguo sin tamaño se lee, admite inscripciones, se cierra y se cancela", async () => {
    // Las dos formas que existen: copia clásica sin `params` y, antes de ADR-022, `rules` a NULL.
    for (const rules of ["clásicas", null]) {
      const mk = async () => {
        const c = await create({ format: "league", mode: "team_deathmatch", rulesetId: "team-deathmatch-mvp" });
        expect(c.status, JSON.stringify(c.body)).toBe(201);
        await h
          .db("tournaments")
          .where({ id: c.body.id })
          .update({ format: "teams", ...(rules === null ? { rules: null } : {}) });
        return c.body.id as string;
      };
      const id = await mk();
      const detail = await request(app).get(`/tournaments/${id}`);
      expect(detail.status).toBe(200);
      expect(detail.body.format).toBe("teams");
      expect(detail.body.rules?.params ?? null).toBeNull();
      const list = await request(app).get("/tournaments?limit=100");
      expect(list.body.items.map((t: { id: string }) => t.id)).toContain(id);
      for (let i = 0; i < 2; i++) {
        const [team] = await h
          .db("teams")
          .insert({ name: `V1T1-team-${++seq}`, captain_id: devId })
          .returning("id");
        const botId = await mkBot();
        await h.db("bots").where({ id: botId }).update({ team_id: team.id });
        const e = await request(app).post(`/tournaments/${id}/entries`).set(as(devTok)).send({ botId, version: 1 });
        expect(e.status, JSON.stringify(e.body)).toBe(201);
      }
      const closed = await request(app).post(`/tournaments/${id}/actions/close-entries`).set(as(orgTok)).send({});
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      const cancelled = await request(app)
        .post(`/tournaments/${await mk()}/actions/cancel`)
        .set(as(orgTok))
        .send({});
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(cancelled.body.state).toBe("cancelled");
    }
  });

  it("V1T1_API_NVN · con el preset team_deathmatch el torneo lleva params.teamSize y rechaza el bot suelto", async () => {
    const c = await request(app)
      .post("/tournaments")
      .set(as(orgTok))
      .send({
        name: "nvn",
        format: "teams",
        mode: "team_deathmatch",
        rulesetId: "team-deathmatch-mvp",
        rules: { preset: "team_deathmatch", teamSize: 4 },
      });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.rules?.params?.teamSize).toBe(4);
    const botId = await mkBot();
    const e = await request(app).post(`/tournaments/${c.body.id}/entries`).set(as(devTok)).send({ botId, version: 1 });
    expect(e.status).toBe(409);
    expect(e.body.error).toBe("team_enrollment_required");
  });
});
