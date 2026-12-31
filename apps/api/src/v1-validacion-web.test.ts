/**
 * Defectos de la validación funcional de la V1, en la API:
 *  V-01 · un bot público cuya única versión publicada está congelada por un torneo se puede elegir como rival;
 *  V-03 · quien crea una batalla de práctica sólo con bots públicos ajenos puede verla; nadie más gana acceso;
 *  V-06 · un formulario mal formado al subir un mapa o el código de un bot es un 400, no un 500;
 *  V-11 · moderación ve el dueño de cada bot y busca por él; el resto sólo busca por nombre lo que ya puede ver;
 *  V-12 · los avisos de nombre obligatorio se dicen en claro.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { PUBLIC_PROJECTION_FORMAT } from "./replay-projection.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { record } from "../../arena-engine/src/replay.js";
import { gunnerLoadout, mvpArena, scoutLoadout } from "../../arena-engine/src/fixtures.js";
import { HunterBot } from "../../arena-engine/src/stubs.js";
import { registerS9rReplay, writeS9rReplay } from "../../replay-service/src/testing/s9r-fixture.js";
import { createPublishedBot, type TestBot } from "../../tournament-worker/src/testing/fixtures.js";

let h: TestDbHandle;
let app: Express;
const tok: Record<string, string> = {};
let devId: string;
let one: TestBot;
let two: TestBot;
let hidden: TestBot;

const as = (who?: string): Record<string, string> => (who ? { Authorization: `Bearer ${tok[who]}` } : {});
const get = (path: string, who?: string) => request(app).get(path).set(as(who));

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
    publicReplaysEnabled: false,
    publicSpectateEnabled: false,
  });
  for (const who of ["user", "developer", "organizer", "moderator"] as const)
    tok[who] = await tokenFor(h.db, DEV_USERS[who]);
  devId = (await h.db("users").where({ email: DEV_USERS.developer }).first()).id;
  one = await createPublishedBot(h.db, "vweb-Uno", { ownerId: devId });
  two = await createPublishedBot(h.db, "vweb-Dos", { ownerId: devId });
  hidden = await createPublishedBot(h.db, "vweb-Oculto", { ownerId: devId });
  await h.db("bots").where({ id: hidden.botId }).update({ visibility: "private" });
}, 120_000);

afterAll(async () => {
  await h.stop();
});

describe("V-01 · última versión publicada", () => {
  const latest = async () => {
    const list = await get(`/bots?ownerId=${devId}&limit=100`, "user");
    const card = await get(`/bots/${one.botId}`, "user");
    const inList = list.body.items.find((b: { id: string }) => b.id === one.botId);
    expect(inList.latestPublishedVersion).toBe(card.body.latestPublishedVersion);
    return card.body.latestPublishedVersion;
  };
  const setState = (state: string) => h.db("bot_versions").where({ bot_id: one.botId, version: 1 }).update({ state });

  it("una versión congelada cuenta como publicada; una suspendida o retirada, no", async () => {
    try {
      await setState("frozen");
      expect(await latest()).toBe(1);
      for (const state of ["suspended", "retired", "validated"]) {
        await setState(state);
        expect(await latest(), state).toBeUndefined();
      }
    } finally {
      await setState("published");
    }
  });
});

describe("V-03 · el creador de una batalla de práctica la ve", () => {
  /** El usuario crea una batalla de práctica entre dos bots públicos que no son suyos. */
  const createForeign = () =>
    request(app)
      .post("/battles")
      .set(as("user"))
      .send({
        mode: "deathmatch",
        rulesetId: DEFAULT_RULESET_ID,
        mapId: "mvp-arena-02",
        participants: [
          { botId: one.botId, version: 1, team: "red" },
          { botId: two.botId, version: 1, team: "blue" },
        ],
      });

  it("con dos bots públicos ajenos: el creador sí; un tercero, un anónimo y quien pulsa /run, no", async () => {
    const created = await createForeign();
    expect(created.status, JSON.stringify(created.body)).toBe(202);
    const id = created.body.id as string;
    await request(app).post(`/battles/${id}/run`).set(as("organizer")).send({});
    const result = { schema: "battle-result/v1", winner: "red", ticks: 900, endReason: "completed", disqualified: [] };
    await h
      .db("battles")
      .where({ id })
      .update({ status: "finished", result: JSON.stringify(result), finished_at: h.db.fn.now() });
    await h.db("participants").where({ battle_id: id }).update({ cpu_ms: 1234.5 });

    const listed = async (who: string) =>
      (await get("/battles?limit=100", who)).body.items.some((b: { id: string }) => b.id === id);
    const card = await get(`/battles/${id}`, "user");
    expect(card.status).toBe(200);
    expect(card.body.status).toBe("finished");
    expect(await listed("user")).toBe(true);
    // Ver la batalla no abre las tripas de los bots ajenos.
    expect(JSON.stringify(card.body)).not.toContain("1234.5");

    for (const who of ["organizer", undefined]) {
      expect((await get(`/battles/${id}`, who)).status, String(who)).toBe(404);
      expect((await get(`/battles/${id}/stats`, who)).status, String(who)).toBe(404);
    }
    expect(await listed("organizer")).toBe(false);
  });

  it("del replay recibe el índice y los segmentos proyectados; el fichero y la exportación, 404", async () => {
    const id = (await createForeign()).body.id as string;
    const SEED = "vweb-semilla-7c1";
    await initPhysics();
    const replay = await record(
      {
        battleId: id,
        seed: SEED,
        ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 60 }),
        map: mvpArena(),
        participants: [
          { id: "veh_1", botId: one.botId, team: "red", spec: gunnerLoadout() },
          { id: "veh_2", botId: two.botId, team: "blue", spec: scoutLoadout() },
        ],
      },
      (b) => {
        b.attachBot("veh_1", new HunterBot(one.botId));
        b.attachBot("veh_2", new HunterBot(two.botId));
      },
    );
    const dir = mkdtempSync(join(tmpdir(), "vweb-replay-"));
    try {
      const stored = await writeS9rReplay(dir, replay);
      await h
        .db("battles")
        .where({ id })
        .update({
          status: "finished",
          seed: SEED,
          replay_ref: stored.path,
          replay_hash: stored.sha256,
          final_state_hash: replay.result.finalStateHash,
          result: JSON.stringify({ score: replay.result.score, ticks: replay.result.ticks }),
          finished_at: h.db.fn.now(),
        });
      await registerS9rReplay(h.db, id, stored);

      const segment = `/replays/${id}/segment?fromTick=0&toTick=30`;
      const raw = await get(segment, "moderator");
      expect(raw.status).toBe(200);
      expect(raw.body.commands.length).toBeGreaterThan(0); // control: el crudo sí lleva las órdenes

      const index = await get(`/replays/${id}/index`, "user");
      const part = await get(segment, "user");
      for (const r of [index, part]) {
        expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
        expect(JSON.stringify(r.body)).not.toContain(SEED);
      }
      expect([index.body.projection, part.body.projection]).toEqual([PUBLIC_PROJECTION_FORMAT, PUBLIC_PROJECTION_FORMAT]);
      expect(part.body.snapshots.length).toBeGreaterThan(0);
      expect(part.body.commands).toBeUndefined();

      expect((await get(`/replays/${id}`, "user")).status).toBe(404);
      expect((await get(`/replays/${id}/export`, "user")).status).toBe(404);
      for (const who of ["organizer", undefined])
        expect((await get(`/replays/${id}/index`, who)).status, String(who)).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("la batalla de otro sigue sin verse, aunque el solicitante haya creado una", async () => {
    const [b] = await h
      .db("battles")
      .insert({
        status: "finished",
        official: false,
        mode: "deathmatch",
        ruleset_id: DEFAULT_RULESET_ID,
        map_id: "mvp-arena-01",
        map_version: 1,
        seed: "vweb",
      })
      .returning("id");
    await h.db("participants").insert([
      { battle_id: b.id, bot_id: one.botId, version: 1, team: "red" },
      { battle_id: b.id, bot_id: two.botId, version: 1, team: "blue" },
    ]);
    await h.db("jobs").insert({
      kind: "run_battle",
      payload: JSON.stringify({ battleId: b.id, requestedBy: devId }),
      dedupe_key: `run_battle:${b.id}`,
    });
    expect((await get(`/battles/${b.id}`, "user")).status).toBe(404);
  });
});

describe("V-06 · formulario mal formado", () => {
  const PART = 'Content-Disposition: form-data; name="file"; filename="m.json"\r\n\r\n{}\r\n';
  const BAD: [string, string, string][] = [
    ["sin delimitador en la cabecera", "multipart/form-data", `--x\r\n${PART}--x--\r\n`],
    ["con otro delimitador en el cuerpo", "multipart/form-data; boundary=x", `--y\r\n${PART}--y--\r\n`],
    ["cortado", "multipart/form-data; boundary=x", `--x\r\n${PART}`],
  ];
  for (const [label, type, body] of BAD) {
    it(`${label}: 400 en los mapas y en el código de un bot`, async () => {
      for (const path of ["/maps", `/bots/${one.botId}/versions`]) {
        const r = await request(app).post(path).set(as("developer")).set("Content-Type", type).send(body);
        expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(400);
        expect(r.body.error).toBe("bad_request");
      }
    });
  }

  it("un mapa de más de 20 MB: 413", async () => {
    const r = await request(app)
      .post("/maps")
      .set(as("developer"))
      .attach("file", Buffer.alloc(20 * 1024 * 1024 + 1, 32), "m.json");
    expect(r.status).toBe(413);
    expect(r.body.error).toBe("file_too_large");
  });
});

describe("V-11 · dueño y búsqueda en el listado de bots", () => {
  const names = (r: { body: { items: { name: string }[] } }) => r.body.items.map((b) => b.name).sort();

  it("moderación recibe el nombre del dueño y busca por bot o por dueño, sin distinguir mayúsculas", async () => {
    const byBot = await get("/bots?q=VWEB-ocul", "moderator");
    expect(names(byBot)).toEqual(["vweb-Oculto"]);
    const owner = (await h.db("users").where({ id: devId }).first()).display_name as string;
    expect(byBot.body.items[0].ownerName).toBe(owner);
    const byOwner = await get(`/bots?limit=100&q=${encodeURIComponent(owner.toUpperCase())}`, "moderator");
    expect(names(byOwner)).toEqual(expect.arrayContaining(["vweb-Uno", "vweb-Dos", "vweb-Oculto"]));
    // El texto es literal: un comodín de SQL no casa con todo.
    expect(names(await get(`/bots?q=${encodeURIComponent("%")}`, "moderator"))).toEqual([]);
  });

  it("los demás buscan sólo por nombre entre lo que ya ven, y nunca reciben el nombre del dueño", async () => {
    await h.db("users").where({ id: devId }).update({ display_name: "Dueño Irrepetible" });
    for (const who of ["user", "organizer", undefined]) {
      const r = await get("/bots?limit=100&q=vweb", who);
      expect(names(r), String(who)).toEqual(["vweb-Dos", "vweb-Uno"]);
      expect(JSON.stringify(r.body)).not.toContain("ownerName");
      expect(names(await get("/bots?q=irrepetible", who)), String(who)).toEqual([]);
    }
    expect(names(await get("/bots?limit=100&q=irrepetible", "moderator"))).toContain("vweb-Oculto");
  });

  it("q en blanco no filtra; repetido, demasiado largo o con NUL, 400", async () => {
    expect((await get("/bots?q=%20", "user")).body.items.length).toBeGreaterThan(0);
    for (const bad of ["q=a&q=b", `q=${"a".repeat(101)}`, "q=%00"])
      expect((await get(`/bots?${bad}`, "moderator")).status, bad.slice(0, 12)).toBe(400);
  });
});

describe("V-12 · nombre obligatorio", () => {
  it("equipo y torneo lo dicen en una frase, sin el nombre técnico del campo", async () => {
    const team = await request(app).post("/teams").set(as("user")).send({ name: " " });
    expect(team.status).toBe(400);
    expect(team.body.message).toBe("Escribe un nombre para el equipo, de hasta 48 caracteres");
    const cup = await request(app).post("/tournaments").set(as("organizer")).send({ name: "" });
    expect(cup.status).toBe(400);
    expect(cup.body.message).toBe("Escribe un nombre para el torneo, de hasta 64 caracteres");
  });
});
