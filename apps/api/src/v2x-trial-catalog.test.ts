/**
 * v2x:H · Catálogo de ensayo de punta a punta en el servidor, con PostgreSQL real y cada servicio con su rol
 * (docs/technical/trial-catalog.md).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Knex } from "knex";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { tokenFor } from "./testing/helpers.js";
import { DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { frozenTrialBattle, TRIAL_LIMITS } from "./services/trial-catalog.js";
import { createPublishedBot, type TestBot } from "../../tournament-worker/src/testing/fixtures.js";
import { TRIAL_CATALOG_ENABLED } from "../../../packages/system-settings/operation-settings.js";
import { canonicalHashInput } from "../../../packages/competition/contracts.js";
import { sha256Hex } from "../../../packages/competition/memory.js";
import { EXAMPLE_CATALOG, EXAMPLE_TOTALS, VEHICLE_HOLD } from "../../../packages/vehicle-systems/examples/vehicles.js";
import type { VehicleCatalog } from "../../../packages/vehicle-systems/catalog.js";

type Body = Record<string, any>;
type Who = "user" | "developer" | "admin" | "moderator" | "organizer" | "none";
let h: TestDbHandle;
let app: Express;
let worker: Knex;
let mine: TestBot[];
let alien: TestBot;
let userId: string;
const tok: Record<string, string> = {};
let seq = 0;

async function call(method: "get" | "post", path: string, body?: Body, who: Who = "user") {
  let r = request(app)[method](path);
  if (who !== "none") r = r.set("Authorization", `Bearer ${tok[who]}`);
  return body ? r.send(body) : r;
}
async function ok(method: "get" | "post", path: string, body?: Body, who: Who = "user"): Promise<Body> {
  const r = await call(method, path, body, who);
  expect([method, path, r.status < 300 ? "bien" : [r.status, r.body]]).toEqual([method, path, "bien"]);
  return r.body;
}
const fails = async (p: ReturnType<typeof call>, status: number, code: string) => {
  const r = await p;
  expect([r.status, r.body.error]).toEqual([status, code]);
  return r.body as Body;
};
const turn = (on: boolean) =>
  h
    .db("system_settings")
    .insert({ key: TRIAL_CATALOG_ENABLED, value: JSON.stringify(on) })
    .onConflict("key")
    .merge();

const { chassis, modules, carried, stock } = VEHICLE_HOLD;
const PARTS = { chassis, modules, carried, stock };
const variant = (name = `v${++seq}`) => ok("post", "/trial/catalogs", { name });
const mount = (bot: TestBot, c: Body, extra: Body = {}, who: Who = "user") =>
  call("post", `/bots/${bot.botId}/vehicles`, { catalogId: c.id, catalogVersion: c.version, ...PARTS, ...extra }, who);
const battle = (bots: TestBot[], trial?: Body, extra: Body = {}): Body => ({
  mode: "deathmatch",
  rulesetId: "deathmatch-mvp",
  mapId: "mvp-arena-02",
  rules: { preset: "duel", teamSize: 1 }, // sin reaparición
  participants: bots.map((b, i) => ({ botId: b.botId, version: 1, team: `t${i}` })),
  ...(trial ? { trial } : {}),
  ...extra,
});
const withVehicles = (bots: TestBot[], revisions: number[]) => ({
  vehicles: bots.map((b, i) => ({ botId: b.botId, revision: revisions[i] })),
});
const edited = (c: Body, change: (c: VehicleCatalog) => void) => {
  const content = structuredClone(c.content) as VehicleCatalog;
  change(content);
  return content;
};

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: await h.as("s9_api"),
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
  });
  worker = await h.as("s9_worker");
  for (const who of ["user", "developer", "admin", "moderator", "organizer"] as const)
    tok[who] = await tokenFor(h.db, DEV_USERS[who]);
  const idOf = async (who: "user" | "developer") => (await h.db("users").where({ email: DEV_USERS[who] }).first()).id;
  userId = await idOf("user");
  mine = [
    await createPublishedBot(h.db, "ens-1", { ownerId: userId }),
    await createPublishedBot(h.db, "ens-2", { ownerId: userId }),
  ];
  alien = await createPublishedBot(h.db, "ens-3", { ownerId: await idOf("developer") });
}, 180_000);
afterAll(async () => {
  await h?.stop();
});
beforeEach(() => turn(true));

describe("interruptor", () => {
  it("[ENS_APAGADO] de fábrica está apagado: las rutas no existen, la práctica se rechaza y lo de siempre funciona", async () => {
    const c = await variant();
    await ok("post", `/bots/${mine[0].botId}/vehicles`, { catalogId: c.id, catalogVersion: 1, ...PARTS });
    expect((await ok("get", "/users/me")).trialCatalogAvailable).toBe(true);
    await h.db("system_settings").where({ key: TRIAL_CATALOG_ENABLED }).delete();
    expect(await ok("get", "/users/me")).not.toHaveProperty("trialCatalogAvailable");
    const routes: ["get" | "post", string, Body?][] = [
      ["get", "/trial/base-catalog"],
      ["get", "/trial/catalogs"],
      ["post", "/trial/catalogs", { name: "x" }],
      ["get", `/trial/catalogs/${c.id}`],
      ["post", `/trial/catalogs/${c.id}/versions`, { basedOn: 1, content: c.content }],
      ["get", `/bots/${mine[0].botId}/vehicles`],
      ["post", `/bots/${mine[0].botId}/vehicles`, PARTS],
    ];
    for (const [method, path, body] of routes)
      for (const who of ["user", "admin"] as const) await fails(call(method, path, body, who), 404, "not_found");
    await fails(call("post", "/battles", battle(mine, withVehicles(mine, [1, 1]))), 400, "trial_disabled");
    await fails(call("post", "/battles/rules-check", battle(mine, withVehicles(mine, [1, 1]))), 400, "trial_disabled");

    const b = await ok("post", "/battles", battle([mine[0], alien]));
    expect(b).not.toHaveProperty("trial");
    expect(b.rules.catalogVersion).toBe("mvp@1");
    expect(await h.db("battle_systems").where({ battle_id: b.id })).toEqual([]);
    expect(await frozenTrialBattle(worker, b.id, [mine[0].botId, alien.botId])).toBeNull();
    // Un valor que no se entiende cuenta como apagado.
    await h.db("system_settings").insert({ key: TRIAL_CATALOG_ENABLED, value: JSON.stringify("true") });
    await fails(call("get", "/trial/catalogs"), 404, "not_found");
  });

  it("[ENS_SESION] sin sesión no hay nada que ver", async () => {
    await fails(call("get", "/trial/catalogs", undefined, "none"), 401, "unauthorized");
    await fails(call("post", `/bots/${mine[0].botId}/vehicles`, PARTS, "none"), 401, "unauthorized");
  });
});

describe("variantes", () => {
  it("[ENS_VARIANTE] parte del catálogo base, cada cambio es otra versión y la anterior no cambia", async () => {
    const c = await variant("Depósito ligero");
    expect(c).toMatchObject({ name: "Depósito ligero", version: 1, latestVersion: 1 });
    expect(c.content).toEqual({ ...structuredClone(EXAMPLE_CATALOG), version: `trial.${c.id}@1` });
    const content = edited(c, (x) => void (x.chassis[0].massKg = 1400));
    const v2 = await ok("post", `/trial/catalogs/${c.id}/versions`, { basedOn: 1, content });
    expect([v2.version, v2.content.version, v2.content.chassis[0].massKg]).toEqual([2, `trial.${c.id}@2`, 1400]);
    expect((await ok("get", `/trial/catalogs/${c.id}?version=1`)).content).toEqual(c.content);
    expect((await ok("get", `/trial/catalogs/${c.id}`)).version).toBe(2);
    expect((await ok("get", "/trial/catalogs")).items).toContainEqual(
      expect.objectContaining({ id: c.id, latestVersion: 2 }),
    );
    for (const v of ["3", "0", "1.5", "x", "99999999999"])
      await fails(call("get", `/trial/catalogs/${c.id}?version=${v}`), 404, "not_found");
  });

  it("[ENS_CATALOGO_MALO] se rechaza diciendo qué ficha y qué campo", async () => {
    const c = await variant();
    const save = (content: unknown) => call("post", `/trial/catalogs/${c.id}/versions`, { basedOn: 1, content });
    const bad = await fails(save(edited(c, (x) => void (x.chassis[0].massKg = -1))), 422, "catalog_invalid");
    expect(bad.issues.length).toBeGreaterThan(0);
    await fails(save(edited(c, (x) => void (x.profile = "official"))), 422, "catalog_invalid");
    await fails(save({ ...c.content, sorpresa: 1 }), 422, "catalog_invalid");
    for (const no of [undefined, null, [], "x"]) await fails(save(no), 400, "bad_request");
    const text = (s: string) => edited(c, (x) => void (x.chassis[0].name = s));
    await fails(save(text("a\0b")), 400, "bad_request");
    await fails(save(text("a\ud800b")), 400, "bad_request");
    await fails(save({ ...c.content, x: "y".repeat(TRIAL_LIMITS.catalogBytes) }), 400, "bad_request");
    for (const name of [undefined, "", "  ", "x".repeat(61), 3, "a\0"])
      await fails(call("post", "/trial/catalogs", { name }), 400, "bad_request");
    await fails(call("post", "/trial/catalogs", { name: "x", content: null }), 400, "bad_request");
    for (const name of ["a\\u0000", "a\\\\ud800"]) expect((await variant(name)).name).toBe(name);
    await fails(call("post", "/trial/catalogs", { name: "a\\\0" }), 400, "bad_request");
    expect((await ok("get", `/trial/catalogs/${c.id}`)).latestVersion).toBe(1);
  });

  it("[ENS_CONCURRENCIA] dos cambios a la vez sobre la misma versión: entra uno", async () => {
    const c = await variant();
    const all = await Promise.all(
      [1, 2, 3, 4].map(() => call("post", `/trial/catalogs/${c.id}/versions`, { basedOn: 1, content: c.content })),
    );
    expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(all.find((r) => r.status === 409)!.body).toMatchObject({ error: "version_conflict", latestVersion: 2 });
  });

  it("[ENS_AJENO] la variante de otra persona no existe; un administrador la lee, pero no la cambia", async () => {
    const c = await variant();
    const path = `/trial/catalogs/${c.id}`;
    const unknown = await fails(call("get", "/trial/catalogs/no-es-un-id", undefined, "developer"), 404, "not_found");
    const other = await fails(call("get", path, undefined, "developer"), 404, "not_found");
    expect(other.message).toBe(unknown.message);
    const change = { basedOn: 1, content: c.content };
    for (const who of ["developer", "admin"] as const)
      await fails(call("post", `${path}/versions`, change, who), 404, "not_found");
    expect((await ok("get", path, undefined, "admin")).id).toBe(c.id);
    expect((await ok("get", "/trial/catalogs", undefined, "developer")).items).toEqual([]);
    await fails(mount(alien, c, {}, "developer"), 404, "not_found"); // ni montando con ella
  });
});

describe("vehículos", () => {
  it("[ENS_VEHICULO] guarda masa, coste y zonas calculados por el servidor; otra revisión no cambia la anterior", async () => {
    const c = await variant();
    const r = await mount(mine[0], c, { name: " Con bidón ", loadoutId: "trampa", revision: 99, catalogVersion: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.totals).toMatchObject(EXAMPLE_TOTALS);
    expect(r.body.config).toMatchObject({ name: "Con bidón", catalogVersion: `trial.${c.id}@1`, ...PARTS });
    expect(r.body.config.revision).toBe(r.body.revision);
    const lighter = await mount(mine[0], c, { carried: [], stock: stock.filter((s) => s.container !== "jerry_1") });
    expect(lighter.body.revision).toBe(r.body.revision + 1);
    expect(lighter.body.totals.massKg).toBeLessThan(EXAMPLE_TOTALS.massKg);
    const { items } = await ok("get", `/bots/${mine[0].botId}/vehicles`);
    expect(items.slice(0, 2)).toEqual([lighter.body, r.body]);
  });

  it("[ENS_VEHICULO_MALO] sobrepeso, referencia con dos nombres, campos de más y tipos raros: se rechaza entero", async () => {
    const c = await variant();
    const codes = async (extra: Body) =>
      (await fails(mount(mine[0], c, extra), 422, "vehicle_invalid")).issues.map((i: Body) => i.code);
    const heavy = [...modules, { instanceId: "armor_rear", slot: "armor_rear", moduleId: "armor.steel_rear@1" }];
    expect(await codes({ modules: heavy })).toContain("mass_exceeded");
    expect(await codes({ chassis: chassis.replace("@1", "@01") })).toEqual(["malformed_config"]);
    expect(await codes({ sorpresa: 1 })).toEqual(["malformed_config"]);
    for (const no of [null, 3, "x", {}]) expect(await codes({ modules: no })).toEqual(["malformed_config"]);
    await fails(mount(mine[0], { id: c.id, version: 7 }), 404, "not_found");
    await fails(mount(mine[0], { id: "x", version: 1 }), 404, "not_found");
  });

  it("[ENS_EQUIPAMIENTO] el vehículo sólo lo ven su dueño y el staff, y sólo lo monta su dueño", async () => {
    const c = await variant();
    await mount(mine[1], c);
    const path = `/bots/${mine[1].botId}/vehicles`;
    await fails(call("get", path, undefined, "developer"), 404, "not_found");
    expect((await ok("get", path, undefined, "moderator")).items.length).toBeGreaterThan(0);
    for (const who of ["developer", "admin"] as const) await fails(mount(mine[1], c, {}, who), 403, "forbidden");
  });

  it("[ENS_CHASIS] el bot conserva el chasis de su último vehículo, y una versión nueva, el de la publicada", async () => {
    const c = await variant();
    const two = edited(c, (x) => void x.chassis.push({ ...structuredClone(x.chassis[0]), id: "chassis.trial_otro" }));
    const v2 = await ok("post", `/trial/catalogs/${c.id}/versions`, { basedOn: 1, content: two });
    const bot = await createPublishedBot(h.db, `ens-ch-${++seq}`, { ownerId: userId });
    expect((await mount(bot, v2)).status).toBe(201);
    const other = await fails(mount(bot, v2, { chassis: "chassis.trial_otro@1" }), 422, "vehicle_invalid");
    expect(other.issues.map((i: Body) => i.code)).toEqual(["chassis_identity_changed"]);

    // Montaje clásico de otro chasis: se puede guardar, pero con él no se crea una versión nueva.
    const dev = alien;
    const [row] = await h.db("bot_loadouts").where({ bot_id: dev.botId, revision: 1 });
    const light = await ok(
      "post",
      `/bots/${dev.botId}/loadouts`,
      {
        chassis: "chassis.light@1",
        modules: [
          { slot: "drive", moduleId: "movement.wheels@1" },
          { slot: "power", moduleId: "power.battery@1" },
        ],
      },
      "developer",
    );
    expect(row.chassis).not.toBe("chassis.light@1");
    const upload = (rev: number) =>
      request(app)
        .post(`/bots/${dev.botId}/versions`)
        .set("Authorization", `Bearer ${tok.developer}`)
        .field("runtime", "python")
        .field("loadoutRevision", String(rev))
        .attach("source", Buffer.from("print(1)"), "bot.py");
    const no = await upload(light.revision);
    expect([no.status, no.body.error]).toEqual([422, "chassis_identity_changed"]);
    expect((await upload(1)).status).toBe(201);
    await turn(false);
    expect((await upload(light.revision)).status).toBe(201); // apagado, como siempre
  });
});

describe("batalla de práctica", () => {
  async function ready() {
    const c = await variant();
    const revs: number[] = [];
    for (const b of mine) revs.push((await mount(b, c)).body.revision);
    return { c, trial: withVehicles(mine, revs), revs };
  }

  it("[ENS_CONGELADA] juega su copia: editar después la variante o el vehículo no la cambia", async () => {
    const { c, trial, revs } = await ready();
    const check = await ok("post", "/battles/rules-check", battle(mine, trial));
    expect(check.composition.teams.flatMap((t: Body) => t.bots).map((b: Body) => b.massKg)).toEqual([3370, 3370]);
    const b = await ok("post", "/battles", battle(mine, trial));
    expect(b).toMatchObject({ trial: true, official: false, rules: { catalogVersion: `trial.${c.id}@1` } });
    const ids = mine.map((x) => x.botId);
    const before = await frozenTrialBattle(worker, b.id, ids);
    expect(before!.catalog).toEqual(c.content);
    expect(before!.vehicles.map((v) => v.botId)).toEqual([...ids].sort());
    for (const v of before!.vehicles) expect(v.config).toMatchObject(PARTS);

    const content = edited(c, (x) => void (x.chassis[0].massKg = 1200));
    const v2 = await ok("post", `/trial/catalogs/${c.id}/versions`, { basedOn: 1, content });
    const newer = await mount(mine[0], v2);
    expect(newer.status).toBe(201);
    expect(await frozenTrialBattle(worker, b.id, ids)).toEqual(before);
    expect((await ok("get", `/battles/${b.id}/vehicles`)).hash).toBe(sha256Hex(canonicalHashInput(before)));
    // Y una práctica con los vehículos de dos versiones no se crea.
    const mixed = withVehicles(mine, [newer.body.revision, revs[1]]);
    await fails(call("post", "/battles", battle(mine, mixed)), 409, "trial_catalog_mismatch");
  });

  it("[ENS_HUELLA] una copia que no cuadra con su huella, o con otros bots, no se juega", async () => {
    const { trial } = await ready();
    const b = await ok("post", "/battles", battle(mine, trial));
    await expect(frozenTrialBattle(worker, b.id, [mine[0].botId])).rejects.toThrow("participantes");
    await h.db.raw("ALTER TABLE battle_systems DISABLE TRIGGER battle_systems_immutable");
    await h
      .db("battle_systems")
      .where({ battle_id: b.id })
      .update({ input: h.db.raw("jsonb_set(input, '{catalog,chassis,0,massKg}', '1')") });
    await h.db.raw("ALTER TABLE battle_systems ENABLE TRIGGER battle_systems_immutable");
    await expect(
      frozenTrialBattle(
        worker,
        b.id,
        mine.map((x) => x.botId),
      ),
    ).rejects.toThrow("huella");
  });

  it("[ENS_PETICION] un vehículo por bot, existente y propio", async () => {
    const { trial, revs } = await ready();
    const send = (t: unknown, bots = mine) => call("post", "/battles", battle(bots, t as Body));
    const [a, b] = trial.vehicles;
    for (const bad of [
      1,
      {},
      { vehicles: null },
      { vehicles: "" },
      { vehicles: [] },
      { vehicles: [a] },
      { vehicles: [a, a] },
      { vehicles: [a, b, { botId: alien.botId, revision: 1 }] },
      { vehicles: [a, { ...b, revision: "1" }] },
      { vehicles: [a, { ...b, revision: 2 ** 31 }] },
      { vehicles: [a, null] },
    ])
      await fails(send(bad), 400, "bad_request");
    await fails(call("post", "/battles", { ...battle(mine), trial: null }), 400, "bad_request");
    await fails(send({ vehicles: [a, { ...b, revision: 9999 }] }), 404, "vehicle_not_found");
    // El bot público de otra persona se puede usar en una práctica normal, pero no aquí.
    const withAlien = [mine[0], alien];
    await fails(send(withVehicles(withAlien, [revs[0], 1]), withAlien), 409, "trial_own_bots_only");
  });

  it("[ENS_REGLAS] los topes de la práctica cuentan el vehículo de ensayo; con reaparición no se crea", async () => {
    const { trial } = await ready();
    const rules = (params: Body) => ({ rules: { preset: "custom", teamSize: 1, params } });
    const base = { respawn: { mode: "none" }, victory: "elimination", timeLimitMinutes: 5 };
    const custom = (params: Body) => battle(mine, trial, rules(params));
    const over = await call("post", "/battles", custom({ ...base, botCredits: EXAMPLE_TOTALS.costCredits - 1 }));
    expect([over.status, over.body.error], JSON.stringify(over.body)).toEqual([422, "composition_invalid"]);
    await ok("post", "/battles", custom({ ...base, botCredits: EXAMPLE_TOTALS.costCredits }));
    const respawn = { ...base, respawn: { mode: "limited", maxRespawns: 2, delaySeconds: 5 } };
    for (const path of ["/battles", "/battles/rules-check"])
      await fails(call("post", path, custom(respawn)), 409, "trial_rules_unsupported");
  });

  it("[ENS_SUELO] un terreno de la variante cubre todo el mapa y queda en la copia; otro, o uno mal escrito, no vale", async () => {
    const { trial } = await ready();
    const copy = async (b: Body) => (await h.db("battle_systems").where({ battle_id: b.id }).first()).input.terrain;
    expect(await copy(await ok("post", "/battles", battle(mine, trial)))).toBeUndefined();
    const terrain = "terrain.trial_mud@1";
    const size = await h.db("map_versions").where({ map_id: "mvp-arena-02" }).first("width_m", "height_m");
    expect(await copy(await ok("post", "/battles", battle(mine, { ...trial, terrain })))).toEqual([
      { terrain, min: { x: 0, y: 0 }, max: { x: size.width_m, y: size.height_m } },
    ]);
    for (const bad of ["terrain.trial_mud@2", "", 7, [terrain], { terrain }])
      await fails(call("post", "/battles", battle(mine, { ...trial, terrain: bad })), 400, "bad_request");
  });

  it("[ENS_NOMBRE] la batalla dice cómo se llama la variante sólo a quien puede leerla, también con esto apagado", async () => {
    const { trial } = await ready();
    const b = await ok("post", "/battles", battle(mine, trial));
    await h.db("battles").where({ id: b.id }).update({ status: "running" });
    await turn(false);
    const name = async (who: Who) => (await call("get", `/battles/${b.id}`, undefined, who)).body.trialCatalogName;
    expect(await name("user")).toEqual(expect.any(String));
    expect(await name("admin")).toBe(await name("user"));
    for (const who of ["moderator", "organizer", "developer", "none"] as const)
      expect(await name(who), who).toBeUndefined();
    const plain = await ok("post", "/battles", battle(mine));
    expect(await ok("get", `/battles/${plain.id}`)).not.toHaveProperty("trialCatalogName");
  });

  it("[ENS_SECRETO] con qué se jugó lo ve cada dueño y el staff; nadie más, ni si la batalla es visible", async () => {
    const { trial } = await ready();
    const b = await ok("post", "/battles", battle(mine, trial));
    const path = `/battles/${b.id}/vehicles`;
    expect((await ok("get", path)).vehicles).toHaveLength(2);
    expect((await ok("get", path, undefined, "moderator")).vehicles).toHaveLength(2);
    await fails(call("get", path, undefined, "developer"), 404, "not_found");
    await fails(call("get", path, undefined, "none"), 401, "unauthorized");
    // Con un bot de otra persona dentro (hoy no se puede crear), su dueño ve sólo el suyo.
    await h.db("bots").where({ id: mine[1].botId }).update({ owner_id: alien.ownerId });
    try {
      const seen = await ok("get", path, undefined, "developer");
      expect(seen.vehicles.map((v: Body) => v.botId)).toEqual([mine[1].botId]);
      expect(JSON.stringify(seen)).not.toContain(mine[0].botId);
    } finally {
      await h.db("bots").where({ id: mine[1].botId }).update({ owner_id: userId });
    }
    const plain = await ok("post", "/battles", battle(mine));
    await fails(call("get", `/battles/${plain.id}/vehicles`), 404, "not_found");
  });
});

describe("[ENS_TORNEO] torneos, Elo y catálogo de juego", () => {
  it("el servidor rechaza el catálogo de ensayo aunque la opción esté encendida", async () => {
    const c = await variant();
    const t = { name: "Copa", format: "round_robin", mode: "deathmatch", rulesetId: "deathmatch-mvp" };
    const post = (extra: Body) => call("post", "/tournaments", { ...t, ...extra }, "organizer");
    await fails(post({ catalogVersion: c.content.version }), 422, "trial_catalog_forbidden");
    await fails(post({ trial: { vehicles: [] } }), 422, "trial_catalog_forbidden");
    expect((await post({})).status).toBe(201);
    // Tampoco como montaje normal, que es lo único que se inscribe.
    await fails(
      call("post", `/bots/${mine[0].botId}/loadouts`, { catalogVersion: c.content.version, chassis, modules }),
      422,
      "loadout_invalid",
    );
    expect((await ok("get", "/catalog/versions")).map((v: Body) => v.catalogVersion)).not.toContain(c.content.version);
  });
});
