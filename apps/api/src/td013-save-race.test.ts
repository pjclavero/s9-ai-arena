/**
 * TD-013 · Guardar a la vez el loadout de un bot, o por primera vez el mismo mapa.
 *
 * La carrera se FUERZA: una transacción retiene la tabla en un modo que deja leer pero no escribir. Las peticiones
 * calculan su número (o ven que el mapa no existe), se paran al escribir y se sueltan todas juntas.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";

const ARENA = JSON.parse(readFileSync(new URL("../../../maps/mvp-arena-01.json", import.meta.url), "utf8"));
const LOADOUT = {
  catalogVersion: "mvp@1",
  chassis: "chassis.heavy@1",
  modules: [
    { slot: "drive", moduleId: "movement.tracks@1" },
    { slot: "power", moduleId: "power.generator@1" },
    { slot: "sensor_a", moduleId: "sensor.radar@1" },
    { slot: "turret_main", moduleId: "weapon.cannon@1" },
    { slot: "ammo_main", moduleId: "ammo.ap@1" },
    { slot: "radio_a", moduleId: "radio.short@1" },
    { slot: "armor_front", moduleId: "armor.steel_front@1" },
  ],
};

let h: TestDbHandle;
let app: Express;
let dev: string;
let organizer: string;

const post = (path: string, token: string) => request(app).post(path).set("Authorization", `Bearer ${token}`);
const freshMapId = () => `td013-${randomUUID().slice(0, 8)}`;
const saveDraft = (mapId: string, token: string) => post("/maps/drafts", token).send({ ...ARENA, mapId });
const importMap = (mapId: string, token: string) =>
  post("/maps", token).attach("file", Buffer.from(JSON.stringify({ ...ARENA, mapId })), `${mapId}.json`);

/** Espera a que haya `n` conexiones de esta base de datos paradas en un cerrojo. */
async function blocked(n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await h.db.raw(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    if (rows[0].n >= n) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no llegaron a esperar ${n} peticiones: la carrera no se ha forzado`);
}

/** Lanza todas las peticiones con la tabla retenida y la suelta cuando todas esperan. */
async function allAtOnce(table: "bot_loadouts" | "maps", sends: (() => request.Test)[]): Promise<request.Response[]> {
  const trx = await h.db.transaction();
  try {
    await trx.raw(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`);
    const pending = Promise.all(sends.map((send) => send().then((r) => r)));
    await blocked(sends.length);
    await trx.commit();
    return await pending;
  } finally {
    if (!trx.isCompleted()) await trx.rollback();
  }
}

const statuses = (all: request.Response[]) => all.map((r) => r.status).sort();
const versionsOf = async (mapId: string) =>
  (await h.db("map_versions").where({ map_id: mapId }).orderBy("version")).map((v) => [v.version, v.state]);

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db });
  dev = await tokenFor(h.db, DEV_USERS.developer);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
}, 180_000);
afterAll(async () => {
  await h.stop();
});

describe("TD-013 · guardados simultáneos", () => {
  it("TD013_LOADOUT: tres guardados a la vez del mismo bot dan tres revisiones distintas", async () => {
    const bot = await post("/bots", dev).send({ name: freshMapId(), visibility: "private" });
    expect(bot.status, JSON.stringify(bot.body)).toBe(201);
    const send = () => post(`/bots/${bot.body.id}/loadouts`, dev).send(LOADOUT);
    const all = await allAtOnce("bot_loadouts", [send, send, send]);
    expect(statuses(all), JSON.stringify(all.map((r) => r.body))).toEqual([201, 201, 201]);
    expect(all.map((r) => r.body.revision).sort()).toEqual([1, 2, 3]);
  });

  it("TD013_MAP_DRAFT: tres primeros guardados a la vez dejan un mapa con un solo borrador", async () => {
    const mapId = freshMapId();
    const send = () => saveDraft(mapId, dev);
    const all = await allAtOnce("maps", [send, send, send]);
    expect(statuses(all), JSON.stringify(all.map((r) => r.body))).toEqual([200, 200, 201]);
    expect(await versionsOf(mapId)).toEqual([[1, "draft"]]);
  });

  it("TD013_MAP_IMPORT: tres primeras importaciones a la vez dan tres versiones", async () => {
    const mapId = freshMapId();
    const send = () => importMap(mapId, dev);
    const all = await allAtOnce("maps", [send, send, send]);
    expect(statuses(all), JSON.stringify(all.map((r) => r.body))).toEqual([201, 201, 201]);
    expect((await versionsOf(mapId)).map(([v]) => v)).toEqual([1, 2, 3]);
  });

  it("TD013_MAP_OWNER: si lo crean dos personas a la vez, uno es el dueño y el otro recibe 403", async () => {
    for (const save of [saveDraft, importMap]) {
      const mapId = freshMapId();
      const all = await allAtOnce("maps", [() => save(mapId, dev), () => save(mapId, organizer)]);
      expect(statuses(all), JSON.stringify(all.map((r) => r.body))).toEqual([201, 403]);
      expect(await versionsOf(mapId)).toHaveLength(1);
    }
  });
});
