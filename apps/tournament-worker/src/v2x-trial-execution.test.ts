/** v2x:H · La práctica de ensayo que se crea por la API la juega el worker con su copia congelada, y se repite igual. */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../../api/src/app.js";
import { DEV_USERS, seedDev } from "../../api/src/db/seeds/dev.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { FakeBotManager } from "../../api/src/services/bot-manager.js";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { computeBattleStatsFrom, recipeStatsSource } from "../../replay-service/src/stats.js";
import type { BotAgent } from "../../arena-engine/src/sim/battle.js";
import { TRIAL_CATALOG_ENABLED } from "../../../packages/system-settings/operation-settings.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "../../../packages/vehicle-systems/examples/vehicles.js";
import { InfrastructureFailure } from "./errors.js";
import { makeEngineExecutor } from "./engine-executor.js";
import { createPublishedBot } from "./testing/fixtures.js";

let h: TestDbHandle;
let dir: string;
let post: (path: string, body: object) => Promise<any>;
let bots: string[];

const turn = (on: boolean) =>
  h
    .db("system_settings")
    .insert({ key: TRIAL_CATALOG_ENABLED, value: JSON.stringify(on) })
    .onConflict("key")
    .merge();

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  dir = mkdtempSync(join(tmpdir(), "v2x-trial-"));
  const app = createApp({ db: h.db, botManager: new FakeBotManager(h.db) });
  const token = await tokenFor(h.db, DEV_USERS.user);
  post = async (path, body) => {
    const r = await request(app).post(path).set("Authorization", `Bearer ${token}`).send(body);
    expect([path, r.status < 300 ? "bien" : r.body]).toEqual([path, "bien"]);
    return r.body;
  };
  const ownerId = (await h.db("users").where({ email: DEV_USERS.user }).first()).id;
  bots = [];
  for (const name of ["ens-a", "ens-b"]) bots.push((await createPublishedBot(h.db, name, { ownerId })).botId);
}, 180_000);
beforeEach(() => turn(true));
afterAll(async () => {
  await h?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const aim = { orderId: "o1", action: "aim", component: "ring", mode: "angle", angleRad: 1, frame: "world" };
/** Avanza y dispara y, en su primera decisión, gira la montura con una orden nueva. Guarda lo que ve. */
class Driver implements BotAgent {
  seen: any[] = [];
  constructor(readonly botId: string) {}
  decide(obs: any) {
    this.seen.push(structuredClone(obs));
    return {
      forTick: obs.tick,
      move: { throttle: 1, steer: 0 },
      fire: ["turret_main"],
      ...(this.seen.length === 1 ? { orders: [aim] } : {}),
    } as never;
  }
}

let attempt = 0;
async function play(battleId: string, { out = [] as string[], limit = 300 } = {}) {
  const drivers = new Map<string, Driver>();
  const exec = makeEngineExecutor({
    db: await h.as("s9_worker"),
    replaysDir: dir,
    rulesetOverrides: { timeLimitTicks: limit },
    agentResolver: (botId) => {
      const d = new Driver(botId);
      drivers.set(botId, d);
      return d;
    },
  });
  const result = await exec({
    // Cada partida es otro intento: graba en su propio fichero.
    battle: { ...(await h.db("battles").where({ id: battleId }).first()), run_attempts: ++attempt },
    participants: await h.db("participants").where({ battle_id: battleId }).orderBy("team"),
    adminDisqualified: out,
  } as never);
  return { result, drivers };
}

it("[ENS_JUEGA] juega con su vehículo, gasta su depósito, y editar después la variante no cambia el resultado", async () => {
  const c = await post("/trial/catalogs", { name: "v" });
  const parts = ({ chassis, modules, carried, stock }: typeof VEHICLE_HOLD) => ({ chassis, modules, carried, stock });
  const vehicles = [];
  for (const [i, config] of [VEHICLE_HOLD, VEHICLE_RACK].entries()) {
    const body = { catalogId: c.id, catalogVersion: 1, ...parts(config) };
    vehicles.push({ botId: bots[i], revision: (await post(`/bots/${bots[i]}/vehicles`, body)).revision });
  }
  const battle = await post("/battles", {
    mode: "deathmatch",
    rulesetId: "deathmatch-mvp",
    mapId: "mvp-arena-02",
    seed: "ensayo",
    rules: { preset: "duel", teamSize: 1 },
    participants: bots.map((botId, i) => ({ botId, version: 1, team: i === 0 ? "blue" : "red" })),
    trial: { vehicles },
  });

  const first = await play(battle.id);
  expect(first.result.versions.catalog).toBe(`trial.${c.id}@1`);
  // Lo que ve el bot es el vehículo de ensayo: su depósito baja.
  const seen = first.drivers.get(bots[0])!.seen;
  const tank = (obs: any) => obs.systems.components.find((c: any) => c.instanceId === "tank").store.units;
  expect(tank(seen.at(-1))).toBeLessThan(tank(seen[0]));
  expect(seen.at(-1).systems.massKg).toBeLessThan(seen[0].systems.massKg);
  const ring = seen.at(-1).systems.components.find((c: any) => c.instanceId === "ring");
  expect(ring.mount.offsetRad).not.toBe(0);

  // Las estadísticas salen del replay: recorrido, disparos y existencias de cada uno.
  // Sin el runner, la grabación cerrada sigue con su nombre de parcial.
  const partial = join(dir, ".partial");
  const file = readdirSync(partial).find((f) => f.includes(".s9r"))!;
  const stats = await computeBattleStatsFrom(await recipeStatsSource(join(partial, file)));
  for (const s of Object.values(stats.perBot)) {
    expect(s.distanceM).toBeGreaterThan(0);
    expect(s.shotsFired).toBeGreaterThan(0);
    const of = (name: string) => s.supplies!.find((x) => x.resource.startsWith(name))!;
    // 100 L en el depósito y 50 L en el bidón.
    expect(of("fuel.")).toMatchObject({ name: "Combustible de ensayo", unit: "L", start: 150 });
    expect(of("fuel.").end).toBeLessThan(150);
    expect(of("shells.")).toMatchObject({ unit: "disparo", start: 40 });
    expect(of("shells.").end).toBeLessThan(40);
  }

  const edited = structuredClone(EXAMPLE_CATALOG) as any;
  for (const x of edited.components) x.massKg = 1;
  await post(`/trial/catalogs/${c.id}/versions`, { basedOn: 1, content: edited });
  await post(`/bots/${bots[0]}/vehicles`, { catalogId: c.id, catalogVersion: 2, ...parts(VEHICLE_RACK) });
  const again = await play(battle.id);
  expect(again.result.finalStateHash).toBe(first.result.finalStateHash);

  // Un bot descalificado antes de empezar no sale al campo, y el motor no recibe su vehículo.
  await play(battle.id, { out: [bots[1]], limit: 30 });

  await turn(false);
  await expect(play(battle.id)).rejects.toThrow("desactivado en Ajustes");
  await turn(true);
  // Una copia que no cuadra con su huella no se juega. La base impide cambiarla: se cambia por otra.
  const row = await h.db("battle_systems").where({ battle_id: battle.id }).first();
  await h.db("battle_systems").where({ battle_id: battle.id }).delete();
  await h.db("battle_systems").insert({ ...row, input: JSON.stringify(row.input), hash: "0".repeat(64) });
  await expect(play(battle.id)).rejects.toThrow(InfrastructureFailure);
}, 120_000);
