/**
 * V1 · Administración web, lote E, contra PostgreSQL REAL y la API real (HTTP).
 *
 *  - LOTEE_NAME_*   · W-22 · cambiar el nombre de un bot: recorte, 409 legible, sólo el dueño y carrera con el alta.
 *  - LOTEE_RATING_* · W-06 · temporadas que ofrece la ficha del bot.
 *  - LOTEE_DRY_*    · W-08 · informe de la simulación: sólo quien administra el torneo, y sin identificadores.
 *  - LOTEE_RULES_*  · W-19 · reglas de plataforma: vista previa, conflicto, auditoría y qué no cambia.
 *  - LOTEE_PIN_*    · W-19 · un torneo conserva el presupuesto y las categorías con que nació, también en carrera.
 *  - LOTEE_LIMIT_*  · W-20 · límites de uso: defecto, cambio inmediato, márgenes y valor corrupto.
 * La exportación e importación del panel (W-18) se prueba en portable-panel.test.ts.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { auditDetailView } from "./services/audit-detail.js";
import { limitFrom } from "./services/limits.js";
import { buildBattleRules } from "./services/battle-rules.js";
import { getPlatformRules } from "./services/platform-rules.js";
import { legacyBudgetOf } from "./services/battle-ruleset-resolver.js";
import { LIMIT_SETTING_DEFS } from "../../../packages/system-settings/limit-settings.js";
import { createPublishedBot, registerSeason } from "../../tournament-worker/src/testing/fixtures.js";

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const pass = { hit: () => true };
let h: TestDbHandle;
let app: Express;
let admin: string;
let seq = 0;

async function newUser(role: string): Promise<{ id: string; token: string }> {
  const email = `e-${randomUUID().slice(0, 8)}@example.test`;
  const [u] = await h.db("users").insert({ email, password_hash: "x", display_name: "e" }).returning("id");
  await h.db("user_roles").insert({ user_id: u.id, role });
  return { id: u.id, token: await tokenFor(h.db, email) };
}
const newBot = (token: string, name: string) => request(app).post("/bots").set(auth(token)).send({ name });
const rename = (token: string, id: string, name: unknown) =>
  request(app).patch(`/bots/${id}`).set(auth(token)).send({ name });

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, botManager: new FakeBotManager(h.db), anonQuota: { max: 100_000, windowMs: 3_600_000 } });
  admin = await tokenFor(h.db, DEV_USERS.admin);
}, 180_000);
afterAll(async () => {
  await h.stop();
});

describe("W-22 · cambiar el nombre de un bot", () => {
  it("LOTEE_NAME_OK recorta el nombre y no toca nada más del bot", async () => {
    const u = await newUser("developer");
    const bot = (await newBot(u.token, "Antiguo")).body;
    const r = await rename(u.token, bot.id, "  Nuevo  ");
    expect([r.status, r.body.name]).toEqual([200, "Nuevo"]);
    const row = await h.db("bots").where({ id: bot.id }).first();
    expect([row.name, row.owner_id, row.visibility, row.retired_at]).toEqual(["Nuevo", u.id, "private", null]);
    // Guardar el mismo nombre no choca consigo mismo.
    expect((await rename(u.token, bot.id, "Nuevo")).status).toBe(200);
  });

  it("LOTEE_NAME_TAKEN un nombre que ya tiene otro bot del mismo dueño da 409; el de otra persona, no", async () => {
    const [u, other] = [await newUser("developer"), await newUser("developer")];
    await newBot(u.token, "Uno");
    const dos = (await newBot(u.token, "Dos")).body;
    const r = await rename(u.token, dos.id, "Uno ");
    expect([r.status, r.body.error]).toEqual([409, "bot_name_taken"]);
    expect((await h.db("bots").where({ id: dos.id }).first()).name).toBe("Dos");
    const ajeno = (await newBot(other.token, "Tres")).body;
    expect((await rename(other.token, ajeno.id, "Uno")).status).toBe(200);
  });

  it("LOTEE_NAME_INVALID vacío, de espacios, largo o de otro tipo: 400 y sin cambios", async () => {
    const u = await newUser("developer");
    const bot = (await newBot(u.token, "Firme")).body;
    for (const bad of ["", "   ", "x".repeat(49), 7, null]) {
      expect((await rename(u.token, bot.id, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await h.db("bots").where({ id: bot.id }).first()).name).toBe("Firme");
  });

  it("LOTEE_NAME_OWNER sólo el dueño: ni otra persona ni un administrador", async () => {
    const [u, other] = [await newUser("developer"), await newUser("developer")];
    const bot = (await newBot(u.token, "Mío")).body;
    for (const t of [other.token, admin])
      expect((await rename(t, bot.id, "Robado")).status).toBeGreaterThanOrEqual(403);
    expect((await request(app).patch(`/bots/${bot.id}`).send({ name: "Robado" })).status).toBe(401);
    expect((await h.db("bots").where({ id: bot.id }).first()).name).toBe("Mío");
  });

  it("LOTEE_NAME_RACE cambiar y crear a la vez con el mismo nombre: uno gana y el otro recibe 409, nunca 500", async () => {
    const u = await newUser("developer");
    const bot = (await newBot(u.token, "Base")).body;
    for (let i = 0; i < 5; i++) {
      const name = `Disputado ${i}`;
      const [a, b] = await Promise.all([rename(u.token, bot.id, name), newBot(u.token, name)]);
      expect([a.status, b.status].filter((s) => s === 409)).toHaveLength(1);
      expect([a.status, b.status].filter((s) => s < 300)).toHaveLength(1);
    }
  });
});

describe("W-06 · temporadas del historial de puntuación", () => {
  it("LOTEE_RATING_SEASONS ofrece la vigente aunque esté vacía y las que tienen algo de ESE bot", async () => {
    const [a, b] = [await createPublishedBot(h.db, "rat-a"), await createPublishedBot(h.db, "rat-b")];
    const history = (id: string, q = "") => request(app).get(`/bots/${id}/rating-history${q}`).set(auth(admin));
    const current = (await history(a.botId)).body.seasons;
    expect(current).toHaveLength(1);
    await registerSeason(h.db, "2025"); // v1x:A
    const [battle] = await h
      .db("battles")
      .insert({
        status: "finished",
        official: true,
        mode: "deathmatch",
        ruleset_id: DEFAULT_RULESET_ID,
        map_id: "mvp-arena-01",
        map_version: 1,
        seed: "a".repeat(64),
      })
      .returning("id");
    await h.db("rating_events").insert({
      battle_id: battle.id,
      bot_id: a.botId,
      bot_version: 1,
      season_id: "2025",
      mode: "deathmatch",
      k: 32,
      rating_before: 1500,
      delta: 12,
      rating_after: 1512,
    });
    expect((await history(a.botId)).body.seasons).toEqual([...current, "2025"]);
    expect((await history(b.botId)).body.seasons).toEqual(current);
    const past = (await history(a.botId, "?seasonId=2025&mode=deathmatch")).body;
    expect(past.events.map((e: { after: number }) => e.after)).toEqual([1512]);
  });
});

describe("W-08 · informe de la simulación de un torneo", () => {
  const dry = (id: string, token?: string) => {
    const r = request(app).get(`/tournaments/${id}/actions/dry-run`);
    return token ? r.set(auth(token)) : r;
  };
  async function tournament(token: string): Promise<string> {
    const r = await request(app)
      .post("/tournaments")
      .set(auth(token))
      .send({ name: `sim ${++seq}`, format: "single_elimination", mode: "deathmatch", rulesetId: DEFAULT_RULESET_ID });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id;
  }
  const finish = (id: string, report: Record<string, unknown> | undefined, status = "done") =>
    h
      .db("jobs")
      .where({ kind: "tournament_dry_run" })
      .whereRaw("payload->>'tournamentId' = ?", [id])
      .update({ status, payload: JSON.stringify({ tournamentId: id, report }) });
  const REPORT = {
    ok: true,
    entrants: 4,
    usedExampleBots: false,
    matches: 3,
    simulatedBattles: 3,
    champion: null as string | null,
    at: "2026-12-20T10:00:00.000Z",
    interno: "no debe salir",
  };

  it("LOTEE_DRY_FLOW sin simular, pedida, terminada y fallida", async () => {
    const org = await newUser("organizer");
    const id = await tournament(org.token);
    const empty = await dry(id, org.token);
    expect([empty.status, empty.body]).toEqual([200, { run: null }]);
    expect(empty.headers["cache-control"]).toContain("no-store");
    await request(app).post(`/tournaments/${id}/actions/dry-run`).set(auth(org.token)).expect(202);
    expect((await dry(id, org.token)).body.run.status).toBe("queued");
    await finish(id, REPORT);
    const done = (await dry(id, org.token)).body.run;
    expect(done.status).toBe("done");
    expect(done.report).toEqual({
      complete: true,
      entrants: 4,
      usedExampleBots: false,
      matches: 3,
      simulatedBattles: 3,
      champion: null,
      finishedAt: "2026-12-20T10:00:00.000Z",
    });
    await finish(id, undefined, "needs_review");
    expect((await dry(id, org.token)).body.run).toMatchObject({ status: "failed" });
  });

  it("LOTEE_DRY_RBAC ni un organizador ajeno, ni un usuario, ni un anónimo; un administrador sí", async () => {
    const [org, other, user] = [await newUser("organizer"), await newUser("organizer"), await newUser("user")];
    const id = await tournament(org.token);
    expect((await dry(id, other.token)).status).toBe(403);
    expect((await dry(id, user.token)).status).toBe(403);
    expect((await dry(id)).status).toBe(401);
    expect((await dry(id, admin)).status).toBe(200);
    expect((await dry(randomUUID(), admin)).status).toBe(404);
  });

  it("LOTEE_DRY_CHAMPION el ganador sale con su nombre, no con su identificador", async () => {
    const org = await newUser("organizer");
    const id = await tournament(org.token);
    await request(app).post(`/tournaments/${id}/actions/dry-run`).set(auth(org.token)).expect(202);
    const bot = await createPublishedBot(h.db, "ganador-inventado");
    await finish(id, { ...REPORT, champion: bot.botId });
    const r = await dry(id, org.token);
    expect(r.body.run.report.champion).toBe("ganador-inventado");
    expect(JSON.stringify(r.body)).not.toContain(bot.botId);
    await finish(id, { ...REPORT, usedExampleBots: true, champion: "example-1" });
    expect((await dry(id, org.token)).body.run.report.champion).toBe("un bot de ejemplo");
  });
});

describe("W-19 · reglas de plataforma", () => {
  const PATH = "/admin/platform-rules";
  const read = async () => (await request(app).get(PATH).set(auth(admin)).expect(200)).body;
  const preview = (body: unknown) =>
    request(app)
      .post(`${PATH}/preview`)
      .set(auth(admin))
      .send(body as object);
  const save = (body: unknown, token = admin) =>
    request(app)
      .put(PATH)
      .set(auth(token))
      .send(body as object);
  const change = async (budgetCredits: number, forbiddenCategories: string[] = []) =>
    save({ budgetCredits, forbiddenCategories, expectedRevision: (await read()).revision });
  let factory: Record<string, unknown>[];

  beforeEach(async () => {
    factory = await h.db("rulesets").select("id", "budget_credits", "forbidden_categories", "config");
  });
  afterEach(async () => {
    for (const r of factory) {
      await h
        .db("rulesets")
        .where({ id: r.id })
        .update({
          budget_credits: r.budget_credits,
          forbidden_categories: JSON.stringify(r.forbidden_categories),
          config: JSON.stringify(r.config),
        });
    }
  });

  it("LOTEE_RULES_DEFAULT de fábrica: 1000 créditos, nada prohibido y todas las filas iguales", async () => {
    expect(await read()).toMatchObject({
      budgetCredits: 1000,
      forbiddenCategories: [],
      uniform: true,
      limits: { min: 200, max: 5000 },
    });
  });

  it("LOTEE_RULES_RBAC sólo un administrador lee, prueba o guarda", async () => {
    const before = await read();
    for (const role of ["user", "developer", "organizer", "moderator"]) {
      const { token } = await newUser(role);
      const body = { budgetCredits: 900, forbiddenCategories: [], expectedRevision: before.revision };
      expect((await request(app).get(PATH).set(auth(token))).status, role).toBe(403);
      expect((await request(app).post(`${PATH}/preview`).set(auth(token)).send(body)).status, role).toBe(403);
      expect((await save(body, token)).status, role).toBe(403);
    }
    expect((await request(app).get(PATH)).status).toBe(401);
    expect(await read()).toEqual(before);
  });

  it("LOTEE_RULES_PREVIEW dice qué bots dejarían de valer y no guarda nada", async () => {
    const before = await read();
    const bot = await createPublishedBot(h.db, "afectado");
    const retired = await createPublishedBot(h.db, "retirado");
    await h.db("bots").where({ id: retired.botId }).update({ retired_at: new Date() });
    const r = await preview({ budgetCredits: 200, forbiddenCategories: ["weapon"] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      changes: true,
      before: { budgetCredits: 1000, forbiddenCategories: [] },
      after: { budgetCredits: 200, forbiddenCategories: ["weapon"] },
    });
    const ids = r.body.affectedBots.items.map((b: { botId: string }) => b.botId);
    expect(ids).toContain(bot.botId);
    expect(ids).not.toContain(retired.botId);
    expect(r.body.affectedBots.items[0].reasons.length).toBeGreaterThan(0);
    expect(await read()).toEqual(before);
    // Con los valores de hoy no cambia nada ni se ve afectado nadie.
    const same = (await preview({ budgetCredits: 1000, forbiddenCategories: [] })).body;
    expect(same).toMatchObject({ changes: false, affectedBots: { total: 0 } });
  });

  it("LOTEE_RULES_APPLY vale para todos los modos y para el siguiente equipamiento, y queda auditado", async () => {
    const dev = await newUser("developer");
    const bot = (await newBot(dev.token, "Equipable")).body;
    const loadout = {
      catalogVersion: "mvp@1",
      chassis: "chassis.medium@1",
      modules: [
        { slot: "drive", moduleId: "movement.tracks@1" },
        { slot: "power", moduleId: "power.battery@1" },
        { slot: "sensor_a", moduleId: "sensor.lidar360@1" },
        { slot: "turret_main", moduleId: "weapon.cannon@1", ammo: "ammo.ap@1" },
        { slot: "armor_front", moduleId: "armor.steel_front@1" },
      ],
    };
    const equip = () => request(app).post(`/bots/${bot.id}/loadouts`).set(auth(dev.token)).send(loadout);
    expect((await equip()).status).toBe(201);

    const r = await change(900, ["armor"]);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ budgetCredits: 900, forbiddenCategories: ["armor"], uniform: true });
    for (const row of await h.db("rulesets")) {
      expect([row.budget_credits, row.forbidden_categories], row.id).toEqual([900, ["armor"]]);
    }
    const rejected = await equip();
    expect(rejected.status).toBe(422);
    expect(JSON.stringify(rejected.body)).toContain("category_forbidden_by_ruleset");

    const row = await h.db("audit_log").where({ action: "rules.platform.update" }).orderBy("id", "desc").first();
    const view = auditDetailView(row.detail);
    expect(view.hidden).toBe(0);
    const fields = Object.fromEntries(view.fields.map((f) => [f.field, f.value]));
    // Lo que tenía CADA fila sobrescrita, con sus valores.
    for (const f of factory) expect(fields.overwritten).toContain(`${f.id}: 1000 créditos; prohibidas: ninguna`);
    expect(fields).toMatchObject({
      "before.budgetCredits": 1000,
      "before.forbiddenCategories": "ninguna",
      "after.budgetCredits": 900,
      "after.forbiddenCategories": "armor",
    });
  });

  it("LOTEE_RULES_CONFLICT con una revisión vieja no se guarda; de dos a la vez, gana uno", async () => {
    const { revision } = await read();
    const answers = await Promise.all(
      [800, 700].map((budgetCredits) => save({ budgetCredits, forbiddenCategories: [], expectedRevision: revision })),
    );
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)!.body.error).toBe("version_conflict");
    const winner = answers.find((a) => a.status === 200)!.body.budgetCredits;
    expect((await read()).budgetCredits).toBe(winner);
    expect((await save({ budgetCredits: 900, forbiddenCategories: [] })).status).toBe(400);
  });

  it("LOTEE_RULES_INVALID fuera de margen o categorías que no existen: 400 y sin cambios", async () => {
    const before = await read();
    for (const [budget, forbidden] of [
      [199, []],
      [5001, []],
      [900.5, []],
      ["900", []],
      [900, ["chassis"]],
      [900, ["inventada"]],
      [900, "weapon"],
    ]) {
      const body = { budgetCredits: budget, forbiddenCategories: forbidden, expectedRevision: before.revision };
      expect((await preview(body)).status, JSON.stringify(body)).toBe(400);
      expect((await save(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await read()).toEqual(before);
  });

  it("LOTEE_RULES_LEGACY lo anterior sin copia de reglas conserva el presupuesto de antes del PRIMER cambio", async () => {
    const row = () => h.db("rulesets").where({ id: DEFAULT_RULESET_ID }).first();
    expect(legacyBudgetOf(await row())).toBe(1000);
    await change(800);
    await change(600);
    const now = await row();
    expect(now.budget_credits).toBe(600);
    expect(legacyBudgetOf(now)).toBe(1000);
    // El resto de `config` (modo y reglas del motor) sigue como estaba.
    const { legacyBudgetCredits, ...rest } = now.config;
    expect(legacyBudgetCredits).toBe(1000);
    expect(rest).toEqual(factory.find((r) => r.id === DEFAULT_RULESET_ID)!.config);
  });
});

describe("W-19 · los torneos conservan las reglas con las que nacieron", () => {
  let org: { id: string; token: string };
  let factory: Record<string, unknown>[];
  const setRows = (budget: number) => h.db("rulesets").update({ budget_credits: budget });
  const change = async (budgetCredits: number, forbiddenCategories: string[] = []) => {
    const { revision } = await getPlatformRules(h.db);
    const body = { budgetCredits, forbiddenCategories, expectedRevision: revision };
    const r = await request(app).put("/admin/platform-rules").set(auth(admin)).send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  };
  const create = (extra = {}) =>
    request(app)
      .post("/tournaments")
      .set(auth(org.token))
      .send({
        name: `reglas ${++seq}`,
        format: "round_robin",
        mode: "deathmatch",
        rulesetId: DEFAULT_RULESET_ID,
        ...extra,
      })
      .then((r) => {
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        return r.body;
      });
  const sheet = async (id: string) => (await request(app).get(`/tournaments/${id}`).set(auth(org.token))).body;
  /** Bot publicado de 900 créditos, con blindaje, que intenta entrar en el torneo. */
  async function enter(id: string) {
    const u = await newUser("user");
    const bot = await createPublishedBot(h.db, `entra-${++seq}`, { ownerId: u.id });
    return request(app).post(`/tournaments/${id}/entries`).set(auth(u.token)).send({ botId: bot.botId, version: 1 });
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeEach(async () => {
    org = await newUser("organizer");
    factory = await h.db("rulesets").select("id", "budget_credits", "forbidden_categories", "config");
  });
  afterEach(async () => {
    for (const r of factory) {
      await h
        .db("rulesets")
        .where({ id: r.id })
        .update({
          budget_credits: r.budget_credits,
          forbidden_categories: JSON.stringify(r.forbidden_categories),
          config: JSON.stringify(r.config),
        });
    }
  });

  it("LOTEE_PIN_BUDGET subir el presupuesto no deja entrar bots más caros en un torneo ya abierto", async () => {
    await setRows(800); // como si fuera el valor de fábrica: todavía no hubo ningún cambio
    const open = await create();
    expect(open.budgetCredits).toBeUndefined();
    const own = await create({ budgetCredits: 950 });
    // Sin altas no hay nada que impedir: fijarlo sólo descalificaría a quien ya está inscrito.
    const others: string[] = [];
    for (const state of ["closed", "running", "finished", "cancelled"]) {
      const t = await create();
      await h.db("tournaments").where({ id: t.id }).update({ state });
      others.push(t.id);
    }
    const draft = await create();
    await h.db("tournaments").where({ id: draft.id }).update({ state: "draft" });
    await change(1200);
    const r = await enter(open.id);
    expect([r.status, r.body.error, r.body.details?.reason ?? r.body.reason]).toEqual([
      409,
      "bot_version_not_eligible",
      "exceeds_tournament_budget",
    ]);
    // La ficha dice con cuánto se juega de verdad; lo que tenía presupuesto propio o no admite altas, como estaba.
    expect((await sheet(open.id)).budgetCredits).toBe(800);
    expect((await sheet(draft.id)).budgetCredits).toBe(800);
    expect((await sheet(own.id)).budgetCredits).toBe(950);
    for (const id of others) expect((await sheet(id)).budgetCredits).toBeUndefined();
    const audit = await h.db("audit_log").where({ action: "rules.platform.update" }).orderBy("id", "desc").first();
    expect(audit.detail.pinnedTournaments).toBeGreaterThan(0);
    // Uno nuevo nace con las de ahora.
    const later = await create();
    expect([later.budgetCredits, (await enter(later.id)).status]).toEqual([1200, 201]);
  });

  it("LOTEE_PIN_LOWER bajarlo no fija nada, y la subida posterior fija el de nacimiento de cada fila", async () => {
    const other = String(factory.find((r) => r.id !== DEFAULT_RULESET_ID)!.id);
    await h.db("rulesets").where({ id: other }).update({ budget_credits: 700 });
    const a = (await create()).id as string;
    const [{ id: b }] = await h
      .db("tournaments")
      .insert({ name: "otra fila", format: "round_robin", mode: "deathmatch", ruleset_id: other, state: "open" })
      .returning("id");
    const budgets = async () => [(await sheet(a)).budgetCredits, (await sheet(b)).budgetCredits];
    await change(500);
    expect(await budgets()).toEqual([undefined, undefined]);
    expect((await enter(a)).status).toBe(201); // 900 créditos: cabía cuando nació el torneo
    await change(600);
    expect(await budgets()).toEqual([undefined, undefined]);
    await change(900); // más que ahora, menos que al nacer el primero; más que al nacer el segundo
    expect(await budgets()).toEqual([undefined, 700]);
    await change(3000);
    expect(await budgets()).toEqual([1000, 700]);
    expect((await enter(a)).status).toBe(201);
  });

  it("LOTEE_PIN_UNBLOCK si al subir ya había un inscrito que no cabe, el organizador puede excluirlo", async () => {
    await setRows(800);
    const t = await create();
    const dear = (await enter(t.id)).body; // sin presupuesto propio entran con 900
    await enter(t.id);
    await change(1200);
    const post = (path: string, body = {}) =>
      request(app).post(`/tournaments/${t.id}/${path}`).set(auth(org.token)).send(body);
    expect((await post("actions/close-entries")).body.error).toBe("entries_not_eligible");
    const entry = await h.db("entries").where({ tournament_id: t.id, bot_id: dear.botId }).first();
    const r = await post(`entries/${entry.id}/actions/exclude`, { reason: "supera el presupuesto" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it("LOTEE_PIN_BORN un torneo creado tras un cambio conserva el suyo en el siguiente", async () => {
    await change(800);
    const t = await create();
    expect(t.budgetCredits).toBe(800);
    await change(1200);
    expect((await enter(t.id)).status).toBe(409);
    expect((await sheet(t.id)).budgetCredits).toBe(800);
  });

  it("LOTEE_PIN_CATEGORY una categoría prohibida al crearlo sigue prohibida en él aunque se levante", async () => {
    const before = await create();
    await change(1000, ["armor"]);
    const t = await create();
    expect(t.rules.forbiddenCategories).toEqual(["armor"]);
    await change(1000, []);
    const r = await enter(t.id);
    expect([r.status, r.body.error]).toEqual([409, "bot_version_not_eligible"]);
    expect(JSON.stringify(r.body)).toContain("forbidden_in_tournament");
    expect((await sheet(t.id)).rules.forbiddenCategories).toEqual(["armor"]);
    // El que nació sin ella y el que nace después la admiten.
    expect(before.rules.forbiddenCategories).toBeUndefined();
    for (const id of [before.id, (await create()).id]) expect((await enter(id)).status).toBe(201);
  });

  it("LOTEE_PIN_CLOSE el cierre aplica la misma categoría prohibida a lo ya inscrito", async () => {
    await change(1000, ["armor"]);
    const t = await create();
    for (const bot of [await createPublishedBot(h.db, `c-${++seq}`), await createPublishedBot(h.db, `c-${++seq}`)]) {
      await h
        .db("entries")
        .insert({ tournament_id: t.id, bot_id: bot.botId, version: 1, loadout_revision: 1, frozen: false });
    }
    const r = await request(app).post(`/tournaments/${t.id}/actions/close-entries`).set(auth(org.token)).send({});
    expect([r.status, r.body.error]).toEqual([409, "entries_not_eligible"]);
  });

  it("LOTEE_PIN_RACE_CHANGE el cambio espera al torneo que se está creando y también lo fija", async () => {
    let id = "";
    let changing: Promise<void> | undefined;
    let finished = false;
    await h.db.transaction(async (trx) => {
      const row = await trx("rulesets").where({ id: DEFAULT_RULESET_ID }).forShare().first();
      changing = change(1300).then(() => {
        finished = true;
      });
      await wait(300);
      expect(finished).toBe(false);
      [{ id }] = await trx("tournaments")
        .insert({
          name: "a la vez",
          format: "round_robin",
          mode: "deathmatch",
          ruleset_id: row.id,
          state: "open",
          created_by: org.id,
        })
        .returning("id");
    });
    await changing;
    expect((await sheet(id)).budgetCredits).toBe(1000);
  });

  it("LOTEE_PIN_RACE_CREATE el torneo que se crea durante un cambio espera y nace con el valor nuevo", async () => {
    let creating: Promise<{ budgetCredits?: number }> | undefined;
    await h.db.transaction(async (trx) => {
      const rows = await trx("rulesets").forNoKeyUpdate();
      for (const r of rows) {
        await trx("rulesets")
          .where({ id: r.id })
          .update({ budget_credits: 1300, config: JSON.stringify({ ...r.config, legacyBudgetCredits: 1000 }) });
      }
      creating = create();
      await wait(300);
    });
    expect((await creating!).budgetCredits).toBe(1300);
  });

  it("LOTEE_RULES_OVERWRITES la vista previa y la auditoría dicen lo que tenía cada fila, no sólo la que manda", async () => {
    const other = String(factory.find((r) => r.id !== DEFAULT_RULESET_ID)!.id);
    await h
      .db("rulesets")
      .where({ id: other })
      .update({ budget_credits: 700, forbidden_categories: JSON.stringify(["mine"]) });
    const r = await request(app)
      .post("/admin/platform-rules/preview")
      .set(auth(admin))
      .send({ budgetCredits: 1000, forbiddenCategories: [] });
    expect(r.body.overwrites).toEqual([
      { id: other, name: expect.any(String), budgetCredits: 700, forbiddenCategories: ["mine"] },
    ]);
    await change(1000);
    const row = await h.db("audit_log").where({ action: "rules.platform.update" }).orderBy("id", "desc").first();
    expect(row.detail.overwritten).toEqual([`${other}: 700 créditos; prohibidas: mine`]);
  });

  it("LOTEE_RULES_ANNOUNCED una batalla con preajuste anuncia el presupuesto vigente, no 1000 fijo", async () => {
    const input = {
      mode: "deathmatch",
      rulesetId: DEFAULT_RULESET_ID,
      rules: { preset: "duel", teamSize: 1 },
      participants: [
        { botId: (await createPublishedBot(h.db, `p-${++seq}`)).botId, version: 1, team: "A" },
        { botId: (await createPublishedBot(h.db, `p-${++seq}`)).botId, version: 1, team: "B" },
      ],
    };
    const announced = async () => (await buildBattleRules(h.db, input)).snapshot!.engineRuleset.budgetCredits;
    expect(await announced()).toBe(1000);
    await change(1300);
    expect(await announced()).toBe(1300);
  });
});

describe("W-20 · límites de uso", () => {
  const def = (key: string) => LIMIT_SETTING_DEFS.find((d) => d.key === key)!;
  async function patch(key: string, value: unknown) {
    const all = (await request(app).get("/admin/settings").set(auth(admin))).body.settings;
    const expectedVersion = all.find((s: { key: string }) => s.key === key).version;
    return request(app)
      .patch("/admin/settings")
      .set(auth(admin))
      .send({ changes: [{ key, value, expectedVersion }] });
  }
  const signIn = (email: string, target: Express) =>
    request(target).post("/auth/login").send({ email, password: "no-es-esta-clave" });
  // Los límites cuentan por ventana fija de reloj (minuto u hora en punto): si la prueba cruzaba el cambio de
  // minuto, el contador volvía a cero y el último intento no se rechazaba. El reloj se para durante cada prueba.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }));
  afterEach(async () => {
    vi.useRealTimers();
    await h.db("system_settings").where("key", "like", "limits.%").delete();
    await h.db("api_usage").delete();
  });

  it("LOTEE_LIMIT_DEFAULT los valores de fábrica son los de siempre", () => {
    expect(Object.fromEntries(LIMIT_SETTING_DEFS.map((d) => [d.key, d.default]))).toEqual({
      "limits.registrations_per_minute": 30,
      "limits.logins_per_minute": 60,
      "limits.login_failures": 20,
      "limits.bot_versions_per_hour": 60,
      "limits.spectators_per_battle": 100,
    });
  });

  it("LOTEE_LIMIT_REGISTER bajar el tope de registros vale para la petición siguiente", async () => {
    const signUp = () => request(app).post("/auth/register").send({ email: "no-es-un-correo" });
    expect((await signUp()).status).toBe(400);
    expect((await signUp()).status).toBe(400);
    expect((await patch("limits.registrations_per_minute", 2)).status).toBe(200);
    expect((await signUp()).status).toBe(429);
  });

  it("LOTEE_LIMIT_FAILURES el bloqueo por contraseñas falladas usa el tope guardado", async () => {
    expect((await patch("limits.login_failures", 5)).status).toBe(200);
    const target = createApp({ db: h.db, loginLimiter: pass });
    for (let i = 0; i < 5; i++) expect((await signIn(DEV_USERS.user, target)).status).toBe(401);
    expect((await signIn(DEV_USERS.user, target)).status).toBe(429);
  });

  it("LOTEE_LIMIT_LOGINS y LOTEE_LIMIT_VERSIONS cada contador usa su ajuste", async () => {
    expect((await patch("limits.logins_per_minute", 10)).status).toBe(200);
    const seen: number[] = [];
    for (let i = 0; i < 11; i++) seen.push((await signIn(`nadie-${i}@example.test`, app)).status);
    expect(seen.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(seen[10]).toBe(429);

    const dev = await newUser("developer");
    const bot = (await newBot(dev.token, "Prolífico")).body;
    expect((await patch("limits.bot_versions_per_hour", 5)).status).toBe(200);
    const upload = () => request(app).post(`/bots/${bot.id}/versions`).set(auth(dev.token)).field("runtime", "python");
    for (let i = 0; i < 5; i++) expect((await upload()).status).not.toBe(429);
    expect((await upload()).status).toBe(429);
  });

  it("LOTEE_LIMIT_RANGE fuera de los márgenes no se guarda", async () => {
    for (const d of LIMIT_SETTING_DEFS) {
      for (const value of [Number(d.min) - 1, Number(d.max) + 1]) {
        expect((await patch(d.key, value)).status, `${d.key}=${value}`).toBe(400);
      }
    }
    expect(await h.db("system_settings").where("key", "like", "limits.%")).toHaveLength(0);
  });

  it("LOTEE_LIMIT_CORRUPT un valor guardado que no se entiende vuelve al de fábrica, no a «sin límite»", async () => {
    const key = "limits.logins_per_minute";
    for (const value of ["muchos", 1e9, null]) {
      await h.db("system_settings").where({ key }).delete();
      await h.db("system_settings").insert({ key, value: JSON.stringify(value) });
      expect(await limitFrom(h.db, key)()).toBe(def(key).default);
    }
  });
});
