/**
 * V1 MOD-WEB + sesiones contra PostgreSQL REAL (supertest sobre `createApp`).
 *
 * Cada caso lleva un identificador (MOD_*, CAT_*, MAP_*, SES_*) y su mutante en `scripts/mod-sessions-mutants.py`: el
 * mutante quita (o rompe) la garantía que el caso prueba y el caso se pone en ROJO.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS, DEV_PASSWORD, DEFAULT_RULESET_ID, MVP_ARENA_02_ID } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FailedLoginGuard, SlidingWindowLimiter } from "./middleware/rate-limit.js";
import { createLoadoutRevision } from "./services/bots.js";
import { getCatalog } from "./services/catalog.js";
import { entryCompetitionIssues } from "./services/version-eligibility.js";
import { checkBattleContent } from "./routes/catalog.js";
import { resolveBattleMap } from "./services/battle-map-resolver.js";
import { redactUserAgent, truncateIp } from "./auth/session-view.js";
import { practiceCatalogVersion } from "./services/battle-rules.js";
import { buildMaterializeContext } from "../../tournament-worker/src/scheduler.js";

let h: TestDbHandle;
let app: Express;
let devTok: string;
let modTok: string;
let orgTok: string;
let adminTok: string;
let devId: string;

const SUMMARY = { massKg: 0, costCredits: 0, energyBalanceEUs: 0 };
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

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: h.db,
    loginGuard: new FailedLoginGuard(1000, 60_000),
    loginLimiter: new SlidingWindowLimiter(1000, 60_000),
    registerLimiter: new SlidingWindowLimiter(1000, 60_000),
    refreshLimiter: new SlidingWindowLimiter(1000, 60_000),
    adminConfirmLimiter: new SlidingWindowLimiter(1000, 60_000),
    adminUsersLimiter: new SlidingWindowLimiter(1000, 60_000),
  });
  devTok = await tokenFor(h.db, DEV_USERS.developer);
  modTok = await tokenFor(h.db, DEV_USERS.moderator);
  orgTok = await tokenFor(h.db, DEV_USERS.organizer);
  adminTok = await tokenFor(h.db, DEV_USERS.admin);
  devId = (await h.db("users").where({ email: DEV_USERS.developer }).first()).id;
}, 120_000);
afterAll(async () => {
  await h.stop();
});

const as = (tok: string) => ({ Authorization: `Bearer ${tok}` });
let seq = 0;

/** Bot del developer con UNA versión v1 en `state` (publicada si es published/frozen). */
async function mkBot(state: string, extra: Record<string, unknown> = {}) {
  const name = `mod-bot-${++seq}`;
  const [bot] = await h.db("bots").insert({ name, owner_id: devId, visibility: "public" }).returning("*");
  await createLoadoutRevision(h.db, bot.id, GOOD as never, SUMMARY);
  const published = state === "published" || state === "frozen";
  await h.db("bot_versions").insert({
    bot_id: bot.id,
    version: 1,
    state,
    runtime: "python",
    loadout_revision: 1,
    source: Buffer.from(`# ${name}\nprint("hola")\n`),
    source_filename: "bot.py",
    artifact_hash: published ? `sha256:${name}` : null,
    code_public: false,
    published_at: published ? h.db.fn.now() : null,
    ...extra,
  });
  return { id: bot.id as string, name };
}
const version = (botId: string) => h.db("bot_versions").where({ bot_id: botId, version: 1 }).first();
const suspend = (tok: string, b: { id: string; name: string }, body: Record<string, unknown> = {}) =>
  request(app)
    .post(`/bots/${b.id}/versions/1/actions/suspend`)
    .set(as(tok))
    .send({ reason: "trampa", password: DEV_PASSWORD, confirmPhrase: `SUSPENDER ${b.name} v1`, ...body });
const reinstate = (tok: string, b: { id: string }, body: Record<string, unknown> = {}) =>
  request(app)
    .post(`/bots/${b.id}/versions/1/actions/reinstate`)
    .set(as(tok))
    .send({ reason: "revisado", password: DEV_PASSWORD, ...body });
async function openTournament(extra: Record<string, unknown> = {}) {
  return request(app)
    .post("/tournaments")
    .set(as(orgTok))
    .send({
      name: `mod-t-${++seq}`,
      format: "round_robin",
      mode: "deathmatch",
      rulesetId: DEFAULT_RULESET_ID,
      ...extra,
    });
}

// ===================================================================== versiones de bot
describe("V1 MOD-WEB · suspender y reactivar versiones de bot", () => {
  it("MOD_SUSPEND_REAUTH_401: sin contraseña (o con una mala) 401 y la versión no cambia", async () => {
    const b = await mkBot("published");
    const none = await suspend(modTok, b, { password: undefined });
    expect(none.status).toBe(401);
    const bad = await suspend(modTok, b, { password: "no-es-la-contraseña" });
    expect(bad.status).toBe(401);
    expect((await version(b.id)).state).toBe("published");
  });

  it("MOD_SUSPEND_403: un no moderador (también el dueño) recibe 403", async () => {
    const b = await mkBot("published");
    const r = await suspend(devTok, b);
    expect(r.status).toBe(403);
    expect((await version(b.id)).state).toBe("published");
  });

  it("MOD_SUSPEND_FRASE_400: sin la frase literal del servidor 400 y nada cambia", async () => {
    const b = await mkBot("published");
    const r = await suspend(modTok, b, { confirmPhrase: `SUSPENDER otro v1` });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain(`SUSPENDER ${b.name} v1`);
    expect((await version(b.id)).state).toBe("published");
  });

  it("MOD_SUSPEND_NO_ELEGIBLE: suspendida ⇒ no se inscribe en torneos nuevos; motivo y estado previo guardados", async () => {
    const b = await mkBot("published");
    const r = await suspend(modTok, b);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.state).toBe("suspended");
    const v = await version(b.id);
    expect(v.suspended_from).toBe("published");
    expect(v.suspend_reason).toBe("trampa");
    const t = await openTournament();
    const e = await request(app)
      .post(`/tournaments/${t.body.id}/entries`)
      .set(as(devTok))
      .send({ botId: b.id, version: 1 });
    expect(e.status).toBe(409);
    expect(e.body.error).toBe("bot_not_published");
    const a = await h
      .db("audit_log")
      .where({ action: "bot.version.suspend", target: `bot:${b.id}@1` })
      .first();
    expect(a.detail.reason).toBe("trampa");
    expect(JSON.stringify(a.detail)).not.toContain(DEV_PASSWORD);
  });

  it("MOD_SUSPEND_PENDIENTE_NO_COMPITE: su inscripción pendiente deja de competir (regla existente, sin resultados)", async () => {
    const b = await mkBot("published");
    const t = await openTournament();
    const e = await request(app)
      .post(`/tournaments/${t.body.id}/entries`)
      .set(as(devTok))
      .send({ botId: b.id, version: 1 });
    expect(e.status, JSON.stringify(e.body)).toBe(201);
    expect((await suspend(modTok, b)).status).toBe(200);
    const tour = await h.db("tournaments").where({ id: t.body.id }).first();
    const entry = await h.db("entries").where({ tournament_id: t.body.id, bot_id: b.id }).first();
    const issues = await entryCompetitionIssues(h.db, tour, [entry]);
    expect(issues.get(String(entry.id))).toContain("version_not_competing");
    // Ningún resultado inventado: la inscripción sigue ahí, sin congelar, y no hay batallas del torneo.
    expect(entry.frozen).toBe(false);
    expect(await h.db("battles").where({ tournament_id: t.body.id })).toHaveLength(0);
  });

  it("MOD_SUSPEND_EN_CURSO_INTACTA: suspender no toca una batalla en curso ni sus participantes", async () => {
    const b = await mkBot("frozen");
    const [battle] = await h
      .db("battles")
      .insert({
        status: "running",
        official: false,
        mode: "deathmatch",
        map_id: "mvp-arena-01",
        map_version: 1,
        claimed_by: "worker-x",
        started_at: h.db.fn.now(),
      })
      .returning("*");
    await h.db("participants").insert({ battle_id: battle.id, bot_id: b.id, version: 1, team: "a" });
    const r = await suspend(modTok, b);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const after = await h.db("battles").where({ id: battle.id }).first();
    expect(after.status).toBe("running");
    expect(after.claimed_by).toBe("worker-x");
    expect(after.result ?? null).toBeNull();
    expect(after.failure_kind).toBe(battle.failure_kind);
    const p = await h.db("participants").where({ battle_id: battle.id, bot_id: b.id }).first();
    expect(p.outcome).toBeNull();
  });

  it("MOD_REINSTATE_ESTADO_PREVIO: vuelve al estado que tenía (published, frozen) y validating ⇒ rejected", async () => {
    for (const [from, to] of [
      ["published", "published"],
      ["frozen", "frozen"],
      ["validating", "rejected"],
    ] as const) {
      const b = await mkBot(from);
      expect((await suspend(modTok, b)).status).toBe(200);
      const r = await reinstate(modTok, b);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.state, `${from} → ${to}`).toBe(to);
      const v = await version(b.id);
      expect(v.suspended_from).toBeNull();
      const a = await h
        .db("audit_log")
        .where({ action: "bot.version.reinstate", target: `bot:${b.id}@1` })
        .first();
      expect(a.detail).toMatchObject({ from: "suspended", to, reason: "revisado" });
    }
  });

  it("MOD_REINSTATE_LEGADO: una suspensión anterior a la 034 (sin estado previo) se infiere de la fila", async () => {
    const pub = await mkBot("suspended", { published_at: h.db.fn.now(), artifact_hash: "sha256:legado" });
    expect((await reinstate(modTok, pub)).body.state).toBe("published");
    const never = await mkBot("suspended");
    expect((await reinstate(modTok, never)).body.state).toBe("rejected");
  });

  it("MOD_REINSTATE_REAUTH_401_Y_403: sin reautenticación 401; un no moderador 403; no suspendida 409", async () => {
    const b = await mkBot("published");
    expect((await suspend(modTok, b)).status).toBe(200);
    expect((await reinstate(modTok, b, { password: "mala-contraseña-x" })).status).toBe(401);
    expect((await reinstate(devTok, b)).status).toBe(403);
    expect((await version(b.id)).state).toBe("suspended");
    const ok = await reinstate(modTok, b);
    expect(ok.status).toBe(200);
    const again = await reinstate(modTok, b);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("illegal_transition");
  });
});

// ============================================================================ catálogo
describe("V1 MOD-WEB · catálogo desde la web", () => {
  async function someModules(n = 4) {
    return (await getCatalog(h.db, "mvp@1")).slice(0, n);
  }
  const importCat = (tok: string, body: Record<string, unknown>) =>
    request(app)
      .post("/catalog/versions")
      .set(as(tok))
      .send({ password: DEV_PASSWORD, ...body });
  const setStatus = (tok: string, cv: string, body: Record<string, unknown>) =>
    request(app)
      .put(`/admin/catalog/${encodeURIComponent(cv)}/status`)
      .set(as(tok))
      .send({ reason: "fin de temporada", password: DEV_PASSWORD, ...body });

  it("CAT_IMPORT_REAUTH_401: importar sin reautenticación 401 y no crea nada", async () => {
    const r = await importCat(adminTok, {
      catalogVersion: "mod-cat-noauth",
      modules: await someModules(),
      password: "mala",
    });
    expect(r.status).toBe(401);
    expect(await h.db("catalog_versions").where({ catalog_version: "mod-cat-noauth" }).first()).toBeUndefined();
  });

  it("CAT_IMPORT_ESQUEMA_400: un módulo que no cumple module.schema.json se rechaza (nada se importa)", async () => {
    const mods = await someModules();
    const r = await importCat(adminTok, {
      catalogVersion: "mod-cat-bad",
      modules: [
        ...mods,
        { id: "weapon.fake", version: 1, category: "inventada", name: "x", massKg: 1, costCredits: 1 },
      ],
    });
    expect(r.status).toBe(400);
    expect(await h.db("catalog_versions").where({ catalog_version: "mod-cat-bad" }).first()).toBeUndefined();
  });

  it("CAT_IMPORT_403: un moderador no importa", async () => {
    expect((await importCat(modTok, { catalogVersion: "mod-cat-mod", modules: await someModules() })).status).toBe(403);
  });

  it("CAT_RETIRAR_EFECTO: retirado ⇒ 409 catalog_retired en loadouts y torneos nuevos; reactivar lo devuelve", async () => {
    const r = await importCat(adminTok, { catalogVersion: "mod-cat@1", modules: await someModules(40) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const off = await setStatus(adminTok, "mod-cat@1", { status: "retired" });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body).toMatchObject({ retired: true, changed: true });
    const list = await request(app).get("/catalog/versions");
    expect(list.body.find((c: { catalogVersion: string }) => c.catalogVersion === "mod-cat@1").retired).toBe(true);
    const b = await mkBot("draft");
    const lo = await request(app)
      .post(`/bots/${b.id}/loadouts`)
      .set(as(devTok))
      .send({ ...GOOD, catalogVersion: "mod-cat@1" });
    expect(lo.status).toBe(409);
    expect(lo.body.error).toBe("catalog_retired");
    const t = await openTournament({ catalogVersion: "mod-cat@1" });
    expect(t.status).toBe(409);
    expect(t.body.error).toBe("catalog_retired");
    const a = await h.db("audit_log").where({ action: "admin.catalog.retired", target: "catalog:mod-cat@1" }).first();
    expect(a.detail.reason).toBe("fin de temporada");
    const on = await setStatus(adminTok, "mod-cat@1", { status: "active" });
    expect(on.body).toMatchObject({ retired: false, changed: true });
    expect((await openTournament({ catalogVersion: "mod-cat@1" })).status).toBe(201);
  });

  it("CAT_RETIRAR_GUARDAS: el catálogo por defecto no se retira (409); sin reautenticación 401; moderador 403", async () => {
    const def = await setStatus(adminTok, "mvp@1", { status: "retired" });
    expect(def.status).toBe(409);
    expect(def.body.error).toBe("catalog_default");
    expect((await setStatus(adminTok, "mvp@1", { status: "retired", password: "mala" })).status).toBe(401);
    expect((await setStatus(modTok, "mvp@1", { status: "retired" })).status).toBe(403);
    expect((await h.db("catalog_versions").where({ catalog_version: "mvp@1" }).first()).retired_at).toBeNull();
  });

  it("CAT_PRACTICA_NO_USA_RETIRADO: las batallas nuevas no se anclan a un catálogo retirado aunque sea el último importado (REV362-2)", async () => {
    const r = await importCat(adminTok, { catalogVersion: "mod-cat-prac@1", modules: await someModules(40) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await practiceCatalogVersion(h.db)).toBe("mod-cat-prac@1"); // línea base: es el último importado
    expect((await setStatus(adminTok, "mod-cat-prac@1", { status: "retired" })).status).toBe(200);
    try {
      const used = await practiceCatalogVersion(h.db);
      expect(used).not.toBe("mod-cat-prac@1");
      expect((await h.db("catalog_versions").where({ catalog_version: used }).first()).retired_at).toBeNull();
    } finally {
      expect((await setStatus(adminTok, "mod-cat-prac@1", { status: "active" })).status).toBe(200);
    }
  });

  it("CAT_PRACTICA_DEFECTO: si todos los importados están retirados, se cae al catálogo por defecto (REV362-2)", async () => {
    // El defecto no se retira por la API: se fuerza en BD para probar la caída, y se deshace al final.
    const before = await h.db("catalog_versions").select("catalog_version", "retired_at");
    await h.db("catalog_versions").update({ retired_at: h.db.fn.now() });
    try {
      expect(await practiceCatalogVersion(h.db)).toBe("mvp@1");
    } finally {
      for (const c of before) {
        await h
          .db("catalog_versions")
          .where({ catalog_version: c.catalog_version })
          .update({ retired_at: c.retired_at });
      }
    }
  });
});

// =============================================================================== mapas
describe("V1 MOD-WEB · retirar mapas", () => {
  const MAP = MVP_ARENA_02_ID; // publicado y compatible con deathmatch en el seed
  const retire = (tok: string, mapId: string, v: number, body: Record<string, unknown> = {}) =>
    request(app)
      .put(`/maps/${mapId}/versions/${v}/retirement`)
      .set(as(tok))
      .send({ retired: true, reason: "geometría injusta", password: DEV_PASSWORD, ...body });

  it("MAP_RETIRAR_EFECTO: retirada ⇒ 409 map_retired en batallas y torneos nuevos; las existentes la siguen resolviendo", async () => {
    const before = await checkBattleContent(h.db, {
      mode: "deathmatch",
      rulesetId: DEFAULT_RULESET_ID,
      mapId: MAP,
      mapVersion: 1,
    });
    expect(before.ok, JSON.stringify(before)).toBe(true); // línea base: seleccionable antes de retirarla
    const r = await retire(adminTok, MAP, 1);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ retired: true, changed: true });
    try {
      const row = await h.db("map_versions").where({ map_id: MAP, version: 1 }).first();
      expect(row.state).toBe("published"); // no se archiva ni se borra
      const content = await checkBattleContent(h.db, {
        mode: "deathmatch",
        rulesetId: DEFAULT_RULESET_ID,
        mapId: MAP,
        mapVersion: 1,
      });
      expect(content).toMatchObject({ ok: false, status: 409, code: "map_retired" });
      const b = await request(app)
        .post("/battles")
        .set(as(devTok))
        .send({
          mode: "deathmatch",
          rulesetId: DEFAULT_RULESET_ID,
          mapId: MAP,
          mapVersion: 1,
          participants: [{ botId: devId, version: 1, team: "a" }],
        });
      expect(b.status).toBe(409);
      expect(b.body.error).toBe("map_retired");
      const t = await openTournament({ mapPool: [MAP] });
      expect(t.status).toBe(409);
      expect(t.body.error).toBe("map_retired");
      // Batallas ya agendadas / en curso / replays: el resolvedor del motor la sigue encontrando.
      expect((await resolveBattleMap(h.db, MAP, 1)).ok).toBe(true);
      const listed = await request(app).get("/maps?limit=100");
      const found = listed.body.items.find(
        (m: { mapId: string; version: number }) => m.mapId === MAP && m.version === 1,
      );
      expect(found.retired).toBe(true);
    } finally {
      const back = await retire(adminTok, MAP, 1, { retired: false });
      expect(back.body).toMatchObject({ retired: false, changed: true });
    }
    const ok = await checkBattleContent(h.db, {
      mode: "deathmatch",
      rulesetId: DEFAULT_RULESET_ID,
      mapId: MAP,
      mapVersion: 1,
    });
    expect(ok.ok).toBe(true);
    const audits = await h
      .db("audit_log")
      .whereIn("action", ["map.retired", "map.reinstated"])
      .where({ target: `map:${MAP}@1` });
    expect(audits.map((a: { action: string }) => a.action).sort()).toEqual(["map.reinstated", "map.retired"]);
  });

  it("MAP_POOL_VERSION_ACTIVA: v1 activa y v2 retirada ⇒ el calendario de un torneo nuevo usa la v1; todas retiradas ⇒ la última (REV362-1)", async () => {
    const v1 = await h.db("map_versions").where({ map_id: MAP, version: 1 }).first();
    await h.db("map_versions").insert({
      ...v1,
      version: 2,
      retired_at: null,
      retired_reason: null,
      content: JSON.stringify(v1.content),
      supported_modes: JSON.stringify(v1.supported_modes),
      generation: v1.generation ? JSON.stringify(v1.generation) : null,
    });
    try {
      expect((await retire(adminTok, MAP, 2)).status).toBe(200);
      const t = await openTournament({ mapPool: [MAP] });
      expect(t.status, JSON.stringify(t.body)).toBe(201); // queda una versión activa: el torneo se crea
      expect((await buildMaterializeContext(h.db as never, t.body.id)).mapPool).toEqual([{ mapId: MAP, version: 1 }]);
      // D-MOD-1 · torneo YA creado y después se retiran todas: se conserva la última publicada (no se rompe).
      expect((await retire(adminTok, MAP, 1)).status).toBe(200);
      expect((await buildMaterializeContext(h.db as never, t.body.id)).mapPool).toEqual([{ mapId: MAP, version: 2 }]);
    } finally {
      await h.db("map_versions").where({ map_id: MAP, version: 1 }).update({ retired_at: null, retired_reason: null });
      await h.db("map_versions").where({ map_id: MAP, version: 2 }).delete();
    }
  });

  it("MAP_RETIRAR_GUARDAS: sin reautenticación 401; un organizer o moderador 403; un borrador 409", async () => {
    expect((await retire(adminTok, "mvp-arena-01", 1, { password: "mala" })).status).toBe(401);
    expect((await retire(orgTok, "mvp-arena-01", 1)).status).toBe(403);
    expect((await retire(modTok, "mvp-arena-01", 1)).status).toBe(403);
    const row = await h.db("map_versions").where({ map_id: "mvp-arena-01", version: 1 }).first();
    await h.db("map_versions").insert({
      ...row,
      version: 99,
      state: "draft",
      retired_at: null,
      content: JSON.stringify(row.content),
      supported_modes: JSON.stringify(row.supported_modes),
      generation: row.generation ? JSON.stringify(row.generation) : null,
    });
    const d = await retire(adminTok, "mvp-arena-01", 99);
    expect(d.status).toBe(409);
    expect((await h.db("map_versions").where({ map_id: "mvp-arena-01", version: 1 }).first()).retired_at).toBeNull();
  });
});

// ============================================================================ sesiones
describe("V1 · sesiones: lista redactada y revocación", () => {
  const RAW_UA = "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0 device-id/SECRETO-123";
  async function mkUser(label: string) {
    const email = `ses-${label}-${++seq}@test.local`;
    const pw = (await h.db("users").where({ email: DEV_USERS.developer }).first()).password_hash;
    const [u] = await h
      .db("users")
      .insert({ email, password_hash: pw, display_name: `Ses ${label} ${seq}` })
      .returning("id");
    await h.db("user_roles").insert([{ user_id: u.id, role: "user" }]);
    return { id: u.id as string, email };
  }
  const login = (email: string) =>
    request(app).post("/auth/login").set("User-Agent", RAW_UA).send({ email, password: DEV_PASSWORD });
  const me = (tok: string) => request(app).get("/users/me").set(as(tok));
  const refresh = (rt: string) => request(app).post("/auth/refresh").send({ refreshToken: rt });

  it("SES_REDACTADA: agente y IP redactados (nunca el texto crudo); `current` marca la del token", async () => {
    const u = await mkUser("red");
    const s1 = await login(u.email);
    expect(s1.status).toBe(200);
    const sid = (await h.db("sessions").where({ user_id: u.id }).first()).id;
    await h.db("sessions").where({ id: sid }).update({ ip: "203.0.113.77" });
    const [other] = await h
      .db("sessions")
      .insert({
        user_id: u.id,
        refresh_token_hash: `x-${seq}`,
        user_agent: "curl/8.5.0",
        ip: "2001:db8:85a3::8a2e:370:7334",
        expires_at: new Date(Date.now() + 3600_000),
      })
      .returning("id");
    const r = await request(app).get("/auth/sessions").set(as(s1.body.accessToken));
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    const raw = JSON.stringify(r.body);
    expect(raw).not.toContain("SECRETO");
    expect(raw).not.toContain("rv:128.0");
    expect(raw).not.toContain("203.0.113.77");
    expect(raw).not.toContain("8a2e");
    const mine = r.body.find((s: { id: string }) => s.id === sid);
    expect(mine).toMatchObject({ userAgent: "Firefox · Linux", ip: "203.0.113.*", current: true });
    const o = r.body.find((s: { id: string }) => s.id === other.id);
    expect(o).toMatchObject({ userAgent: "curl", ip: "2001:db8:85a3:*", current: false });
  });

  it("SES_REDACCION_UNIDAD: truncado de IP y familias de agente", () => {
    expect(truncateIp("::ffff:10.1.2.3")).toBe("10.1.2.*");
    expect(truncateIp("2001:0db8:0001:0002::1")).toBe("2001:db8:1:*");
    expect(truncateIp("::1")).toBe("0:0:0:*");
    expect(truncateIp("999.1.1.1")).toBeNull();
    expect(truncateIp("no-es-ip")).toBeNull();
    expect(truncateIp(null)).toBeNull();
    expect(
      redactUserAgent("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0"),
    ).toBe("Edge · Windows");
    expect(
      redactUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit Version/17.0 Mobile Safari/604.1"),
    ).toBe("Safari · iOS");
    expect(redactUserAgent("algo-raro/1.0 ID=abc")).toBe("Desconocido");
    expect(redactUserAgent("")).toBe("Desconocido");
  });

  it("SES_IDOR: un usuario no ve ni revoca las sesiones de otro", async () => {
    const a = await mkUser("idor-a");
    const b = await mkUser("idor-b");
    const sa = await login(a.email);
    const sb = await login(b.email);
    const listB = await request(app).get("/auth/sessions").set(as(sb.body.accessToken));
    const aIds = (await h.db("sessions").where({ user_id: a.id })).map((s: { id: string }) => s.id);
    expect(listB.body.map((s: { id: string }) => s.id).some((id: string) => aIds.includes(id))).toBe(false);
    const del = await request(app).delete(`/auth/sessions/${aIds[0]}`).set(as(sb.body.accessToken));
    expect(del.status).toBe(403);
    const others = await request(app).post("/auth/sessions/revoke-others").set(as(sb.body.accessToken)).send({});
    expect(others.status).toBe(200);
    // La de A sigue viva: su access token y su refresh valen.
    expect((await me(sa.body.accessToken)).status).toBe(200);
    expect((await refresh(sa.body.refreshToken)).status).toBe(200);
  });

  it("SES_REVOCAR_OTRAS: cierra todas menos la actual; el siguiente refresh de las cerradas da 401", async () => {
    const u = await mkUser("otras");
    const s1 = await login(u.email);
    const s2 = await login(u.email);
    const s3 = await login(u.email);
    const r = await request(app).post("/auth/sessions/revoke-others").set(as(s1.body.accessToken)).send({});
    expect(r.status).toBe(200);
    expect(r.body.revoked).toBe(2);
    expect((await refresh(s2.body.refreshToken)).status).toBe(401);
    expect((await me(s3.body.accessToken)).status).toBe(401); // el access token en vigor también deja de valer
    expect((await me(s1.body.accessToken)).status).toBe(200);
    expect((await refresh(s1.body.refreshToken)).status).toBe(200);
    const a = await h
      .db("audit_log")
      .where({ action: "auth.sessions.revoked_others", target: `user:${u.id}` })
      .first();
    expect(a.detail.revoked).toBe(2);
  });

  it("SES_REVOCAR_UNA: revocar una sesión propia invalida su refresh y su access token", async () => {
    const u = await mkUser("una");
    const s1 = await login(u.email);
    const s2 = await login(u.email);
    const list = await request(app).get("/auth/sessions").set(as(s1.body.accessToken));
    const target = list.body.find((s: { current: boolean }) => !s.current);
    expect((await request(app).delete(`/auth/sessions/${target.id}`).set(as(s1.body.accessToken))).status).toBe(204);
    expect((await refresh(s2.body.refreshToken)).status).toBe(401);
    expect((await me(s2.body.accessToken)).status).toBe(401);
  });

  it("SES_ADMIN_REVOCAR: el admin cierra TODAS las sesiones de una cuenta con reautenticación, frase y auditoría", async () => {
    const u = await mkUser("adm");
    const s1 = await login(u.email);
    const s2 = await login(u.email);
    const call = (tok: string, body: Record<string, unknown>) =>
      request(app).post(`/admin/users/${u.id}/sessions/revoke`).set(as(tok)).send(body);
    const phrase = `CERRAR SESIONES ${u.email}`;
    expect((await call(adminTok, { confirmPhrase: phrase })).status).toBe(401);
    expect((await call(adminTok, { password: DEV_PASSWORD, confirmPhrase: "otra" })).status).toBe(400);
    expect((await call(modTok, { password: DEV_PASSWORD, confirmPhrase: phrase })).status).toBe(403);
    expect((await me(s1.body.accessToken)).status).toBe(200); // nada cambió todavía
    const ok = await call(adminTok, { password: DEV_PASSWORD, confirmPhrase: phrase });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.revoked).toBe(2);
    for (const s of [s1, s2]) {
      expect((await refresh(s.body.refreshToken)).status).toBe(401);
      expect((await me(s.body.accessToken)).status).toBe(401);
    }
    const a = await h
      .db("audit_log")
      .where({ action: "auth.sessions.revoked_by_admin", target: `user:${u.id}` })
      .first();
    expect(a.detail).toMatchObject({ revoked: 2, keptCurrent: false });
    expect(JSON.stringify(a.detail)).not.toContain(DEV_PASSWORD);
    // La cuenta NO queda bloqueada: puede volver a entrar.
    expect((await login(u.email)).status).toBe(200);
  });

  // ------------------------------------------------ durante el modo mantenimiento (ADM-6)
  // Decisión del coordinador: cerrar sesiones sólo QUITA acceso (como logout) ⇒ se permite con el mantenimiento activo.
  async function withMaintenance(fn: () => Promise<void>) {
    await h.db("maintenance_state").update({ active: true, reason: "manual", started_at: h.db.fn.now() });
    try {
      await fn();
    } finally {
      await h.db("maintenance_state").update({ active: false, reason: null, started_at: null });
    }
  }

  it("SES_MANT_REVOCAR_OTRAS: con mantenimiento, «cerrar las demás» responde 200 y la otra sesión deja de valer", async () => {
    const u = await mkUser("mant-otras");
    const s1 = await login(u.email);
    const s2 = await login(u.email);
    await withMaintenance(async () => {
      const r = await request(app).post("/auth/sessions/revoke-others").set(as(s1.body.accessToken)).send({});
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.revoked).toBe(1);
      expect((await refresh(s2.body.refreshToken)).status).toBe(401);
      expect((await me(s2.body.accessToken)).status).toBe(401);
    });
  });

  it("SES_MANT_REVOCAR_UNA: con mantenimiento, cerrar UNA sesión propia responde 204 y deja de valer", async () => {
    const u = await mkUser("mant-una");
    const s1 = await login(u.email);
    const s2 = await login(u.email);
    const list = await request(app).get("/auth/sessions").set(as(s1.body.accessToken));
    const target = list.body.find((s: { current: boolean }) => !s.current);
    await withMaintenance(async () => {
      const r = await request(app).delete(`/auth/sessions/${target.id}`).set(as(s1.body.accessToken));
      expect(r.status, JSON.stringify(r.body)).toBe(204);
      expect((await refresh(s2.body.refreshToken)).status).toBe(401);
      expect((await me(s2.body.accessToken)).status).toBe(401);
    });
  });

  it("SES_MANT_ADMIN_REVOCAR: con mantenimiento, el admin cierra las sesiones de otra cuenta (200) y dejan de valer", async () => {
    const u = await mkUser("mant-adm");
    const s1 = await login(u.email);
    await withMaintenance(async () => {
      const r = await request(app)
        .post(`/admin/users/${u.id}/sessions/revoke`)
        .set(as(adminTok))
        .send({ password: DEV_PASSWORD, confirmPhrase: `CERRAR SESIONES ${u.email}` });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.revoked).toBe(1);
      expect((await refresh(s1.body.refreshToken)).status).toBe(401);
      expect((await me(s1.body.accessToken)).status).toBe(401);
    });
  });

  it("SES_MANT_OTRAS_503: con mantenimiento, cualquier otra escritura de sesiones o de la cuenta sigue en 503", async () => {
    const u = await mkUser("mant-neg");
    const s1 = await login(u.email);
    const tok = s1.body.accessToken as string;
    await withMaintenance(async () => {
      const calls = [
        request(app).put("/auth/sessions/revoke-others").set(as(tok)).send({}),
        request(app).delete("/auth/sessions/revoke-others").set(as(tok)),
        request(app)
          .post(`/auth/sessions/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`)
          .set(as(tok))
          .send({}),
        request(app).post(`/admin/users/${u.id}/sessions`).set(as(adminTok)).send({}),
        request(app).put(`/admin/users/${u.id}/sessions/revoke`).set(as(adminTok)).send({}),
        // REV362-6 · las escrituras de MODERACIÓN siguen bloqueadas (sólo se abrieron las de revocar sesiones).
        request(app).post(`/bots/${u.id}/versions/1/actions/suspend`).set(as(adminTok)).send({}),
        request(app).post(`/bots/${u.id}/versions/1/actions/reinstate`).set(as(adminTok)).send({}),
        request(app).post("/catalog/versions").set(as(adminTok)).send({}),
        request(app).put("/admin/catalog/mvp@1/status").set(as(adminTok)).send({}),
        request(app).put(`/maps/${MVP_ARENA_02_ID}/versions/1/retirement`).set(as(adminTok)).send({}),
        // Variantes que no deben colarse por la lista: barra final e id que no es uuid.
        request(app).post("/auth/sessions/revoke-others/").set(as(tok)).send({}),
        request(app).delete("/auth/sessions/no-es-uuid").set(as(tok)),
        request(app).post(`/admin/users/${u.id}/sessions/revoke/`).set(as(adminTok)).send({}),
        request(app)
          .post("/auth/password")
          .set(as(tok))
          .send({ currentPassword: DEV_PASSWORD, newPassword: "otra-contraseña-larga-1" }),
      ];
      const results = await Promise.all(calls);
      results.forEach((r, i) => {
        expect(r.status, `escritura #${i + 1}`).toBe(503);
        expect(r.body.error, `escritura #${i + 1}`).toBe("maintenance");
      });
    });
    // Nada cambió: la sesión sigue viva.
    expect((await me(tok)).status).toBe(200);
  });
});
