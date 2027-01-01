/**
 * v1x:E · Mapas, bandos y despliegue de punta a punta: API, PostgreSQL, cola, worker y motor reales, cada servicio con su
 * rol de base de datos. Lo único simulado es quién gana: los bots no hacen nada y el ganador lo fija `winner`, para poder
 * comprobar que la serie se la lleva quien ganó y no quien diga la paridad del juego.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MapDecision, ResolvedDeployment } from "../../../packages/competition/contracts.js";
import { misfit, presetSlots } from "../../../packages/competition/formation.js";
import { createApp } from "../../api/src/app.js";
import { DEV_USERS, seedDev } from "../../api/src/db/seeds/dev.js";
import { FakeBotManager } from "../../api/src/services/bot-manager.js";
import { mapPolicyOf } from "../../api/src/services/map-decisions.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { verify, type Replay } from "../../arena-engine/src/replay.js";
import { IdleBot } from "../../arena-engine/src/stubs.js";
import { toEngineMap } from "../../map-service/src/to-engine-map.js";
import type { InternalMap } from "../../map-service/src/types.js";
import { readS9rReplay } from "../../replay-service/src/testing/s9r-fixture.js";
import { claimBattle, type BattleRow } from "./battle-runner.js";
import { deployBattle } from "./deployment.js";
import { makeDefaultHandlers, type AgentDriver } from "./engine-executor.js";
import { leagueTableDetailed } from "./results.js";
import { createPublishedBot, type TestBot } from "./testing/fixtures.js";
import { TournamentWorker } from "./worker.js";

type Row = Record<string, any>;
let h: TestDbHandle;
let app: Express;
let worker: TournamentWorker;
let scheduler: TournamentWorker;
let workerDb: TestDbHandle["db"];
let organizer: string;
let dev: string;
let admin: string;
let devId: string;
let dir: string;
let base: InternalMap;
let seq = 0;
/** Bot que gana todas sus batallas. */
const winner = new Set<string>();
/** Lo que se pregunta con la batalla en marcha. */
let during: (() => Promise<void>) | null = null;
const MAPS = ["e-uno", "e-dos", "e-tres", "e-cuatro", "e-cinco", "e-seis", "e-siete"];

const driver: AgentDriver = {
  kind: "in_process_stub",
  async run({ engine, vehicles }) {
    for (const v of vehicles) engine.attachBot(v.vehicleId, new IdleBot(v.botId));
    const result = engine.run(200);
    await during?.();
    const best = vehicles.find((v) => winner.has(v.botId));
    return { result: best ? { ...result, winner: best.team, score: { [best.team]: 3 } } : result };
  },
};

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  workerDb = await h.as("s9_worker");
  app = createApp({
    db: await h.as("s9_api"),
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
  });
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  admin = await tokenFor(h.db, DEV_USERS.admin);
  dev = await tokenFor(h.db, DEV_USERS.developer);
  devId = (await h.db("users").where({ email: DEV_USERS.developer }).first()).id;
  const row = await h.db("map_versions").where({ map_id: "mvp-arena-01", version: 1 }).first();
  base = row.content;
  for (const id of MAPS) await addMap({ ...base, mapId: id });
  dir = mkdtempSync(join(tmpdir(), "v1x-e-"));
  const wired = await makeDefaultHandlers({
    db: workerDb,
    agents: driver,
    rulesetOverrides: { timeLimitTicks: 60 },
    replaysDir: dir,
  });
  worker = new TournamentWorker({ db: workerDb, workerId: "e", handlers: wired.handlers });
  scheduler = new TournamentWorker({
    db: workerDb,
    workerId: "e-calendario",
    handlers: { generate_schedule: wired.handlers.generate_schedule! },
    kinds: ["generate_schedule"],
  } as ConstructorParameters<typeof TournamentWorker>[0]);
}, 180_000);
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await h.stop();
});

async function addMap(doc: InternalMap) {
  const row = await h.db("map_versions").where({ map_id: "mvp-arena-01", version: 1 }).first();
  await h.db("maps").insert({ id: doc.mapId, name: `Mapa ${doc.mapId}` });
  await h.db("map_versions").insert({
    map_id: doc.mapId,
    version: 1,
    state: "published",
    supported_modes: JSON.stringify(row.supported_modes),
    width_m: doc.widthM,
    height_m: doc.heightM,
    content: JSON.stringify(doc),
  });
}

type Method = "get" | "post" | "put" | "delete";
async function call(method: Method, path: string, token: string | null, body?: object, status = 200): Promise<any> {
  const r = request(app)[method](path);
  if (token) void r.set({ Authorization: `Bearer ${token}` });
  const res = await (body ? r.send(body) : r);
  expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(status);
  return res.body;
}

async function tournament(opts: { maps: string[]; games?: number; config?: object; bots?: number; format?: string }) {
  const t = await call(
    "post",
    "/tournaments",
    organizer,
    {
      name: `E ${++seq}`,
      format: opts.format ?? "round_robin",
      mode: "deathmatch",
      rulesetId: "mvp-default",
      mapPool: opts.maps,
      roundsPerPairing: opts.games ?? 1,
    },
    201,
  );
  const bots: TestBot[] = [];
  for (let i = 0; i < (opts.bots ?? 2); i++) {
    const b = await createPublishedBot(h.db, `e-${seq}-${i}`, { ownerId: devId });
    await call("post", `/tournaments/${t.id}/entries`, dev, { botId: b.botId, version: 1 }, 201);
    bots.push(b);
  }
  if (opts.config)
    await call("put", `/tournaments/${t.id}/map-policy`, organizer, {
      version: 0,
      config: { schema: 1, secret: false, ...opts.config },
    });
  return { id: t.id as string, bots };
}
const prepare = (tid: string, bot: TestBot, body: object, status = 200) =>
  call(
    "put",
    `/tournaments/${tid}/setups/${bot.botId}`,
    dev,
    { version: 0, preferences: { favourites: [], vetoes: [], side: null }, ...body },
    status,
  );
const close = (tid: string) => call("post", `/tournaments/${tid}/actions/close-entries`, organizer, {});
async function drain(w = worker) {
  for (let i = 0; i < 40; i++) if ((await w.drain()) === 0) return;
  throw new Error("la cola no se vacía");
}
const battlesOf = (tid: string): Promise<Row[]> =>
  h
    .db("battles")
    .join("matches", "matches.id", "battles.match_id")
    .where("battles.tournament_id", tid)
    .orderBy([{ column: "matches.slot" }, { column: "battles.game_index" }])
    .select("battles.*", "matches.pairing", "matches.winner_bot_id", "matches.slot");
const decisionsOf = async (tid: string): Promise<MapDecision[]> =>
  (
    await h
      .db("map_decisions")
      .join("matches", "matches.id", "map_decisions.match_id")
      .where({ tournament_id: tid })
      .orderBy([{ column: "slot" }, { column: "game_index" }])
      .select("decision")
  ).map((r: Row) => r.decision);
const replayOf = async (b: Row) => (await readS9rReplay(b.replay_ref)) as unknown as Replay;

describe("sin política ni formaciones", () => {
  it("[E_V1] el torneo se juega como siempre: sin decisiones, sin despliegue y con el replay de siempre", async () => {
    const t = await tournament({ maps: ["e-uno", "e-dos"], games: 2 });
    winner.add(t.bots[0].botId);
    await close(t.id);
    await drain();
    const battles = await battlesOf(t.id);
    expect(battles.map((b) => [b.status, b.home_team])).toEqual([
      ["finished", null],
      ["finished", null],
    ]);
    expect(await decisionsOf(t.id)).toEqual([]);
    expect(
      await h.db("battle_deployments").whereIn(
        "battle_id",
        battles.map((b) => b.id),
      ),
    ).toEqual([]);
    const { header } = await replayOf(battles[0]);
    expect(header.formatVersion).toBe(2);
    expect(header).not.toHaveProperty("initialPoses");
    expect(battles[0].winner_bot_id).toBe(t.bots[0].botId);
    await call("get", `/battles/${battles[0].id}/deployment`, organizer, undefined, 404);
  });
});

describe("política de mapas", () => {
  it("[E_VETOS] mejor de tres con siete mapas: se respetan vetos y favoritos, y la traza se puede repetir", async () => {
    const t = await tournament({
      maps: MAPS,
      games: 3,
      config: { policy: "veto", sidePolicy: "opponent_of_map_choice" },
    });
    const [a, b] = t.bots;
    const pref = (favourites: string[], vetoes: string[], side: string) => ({
      preferences: { favourites, vetoes, side },
    });
    await prepare(t.id, a, pref(["e-uno"], ["e-dos", "e-tres"], "red"));
    await prepare(t.id, b, pref(["e-cuatro"], ["e-cinco", "e-seis"], "blue"));
    await close(t.id);
    await drain();
    const battles = await battlesOf(t.id);
    const maps = battles.map((x) => x.map_id);
    expect(new Set(maps).size).toBe(3);
    expect(maps.slice(0, 2).sort()).toEqual(["e-cuatro", "e-uno"]);
    expect(maps[2]).toBe("e-siete");
    const { items } = await call("get", `/tournaments/${t.id}/map-decisions`, organizer);
    expect(items.map((i: Row) => [i.gameIndex, i.map.mapId, i.homeTeam])).toEqual(
      battles.map((x) => [x.game_index, x.map_id, x.home_team]),
    );
    expect(items[2].trace.filter((s: Row) => s.step === "veto")).toHaveLength(4);
    // El torneo ha terminado: se publica la semilla, y casa con la huella que se vio desde el principio.
    const policy = await call("get", `/tournaments/${t.id}/map-policy`, null);
    expect(policy.nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(policy.commitment).toBe((await mapPolicyOf(h.db, t.id))!.commitment);
  });

  it("[E_BANDO] quien gana los dos juegos gana la serie aunque no cambie de bando", async () => {
    const t = await tournament({ maps: ["e-uno"], games: 2, config: { policy: "draw", sidePolicy: "fixed" } });
    for (const b of t.bots) winner.delete(b.botId);
    winner.add(t.bots[1].botId);
    await close(t.id);
    await drain();
    const battles = await battlesOf(t.id);
    expect(battles.map((b) => b.home_team)).toEqual(["A", "A"]);
    // Con la regla antigua (par = local en B) esto sería un empate a uno.
    expect(battles.map((b) => b.winner_bot_id)).toEqual([t.bots[1].botId, t.bots[1].botId]);
  });

  it("[E_BANDO] con cualquier reparto, el bando cambia una sola vez y gana quien ganó, en la serie y en la tabla", async () => {
    const expected: Record<string, string[] | null> = {
      "sin política": ["A", "B", "A"],
      fixed: ["A", "A", "A"],
      swap: ["A", "B", "A"],
      draw: null,
      home_away: null,
      opponent_of_map_choice: null,
    };
    for (const [side, teams] of Object.entries(expected)) {
      const t = await tournament({
        maps: ["e-uno", "e-dos", "e-tres"],
        games: 3,
        format: "league",
        config:
          side === "sin política"
            ? undefined
            : { policy: side === "opponent_of_map_choice" ? "veto" : "draw", sidePolicy: side },
      });
      const [loser, champion] = t.bots.map((b) => b.botId);
      winner.delete(loser);
      winner.add(champion);
      await close(t.id);
      await drain();
      const battles = await battlesOf(t.id);
      // Ida y vuelta: quien gana es local en un enfrentamiento y visitante en el otro.
      expect(new Set(battles.map((b) => b.pairing.home)).size, side).toBe(2);
      for (const b of battles) {
        const parts = await h.db("participants").where({ battle_id: b.id });
        const home = parts.find((p: Row) => p.bot_id === b.pairing.home)!.team;
        if (side !== "sin política") expect(b.home_team, side).toBe(home);
        if (teams) expect(home, `${side}, juego ${b.game_index}`).toBe(teams[b.game_index - 1]);
        expect([b.winner_bot_id, parts.find((p: Row) => p.outcome === "win")?.bot_id], side).toEqual([
          champion,
          champion,
        ]);
      }
      const { rows } = await leagueTableDetailed(h.db, t.id, false);
      const diff = 3 * battles.length;
      expect([rows.get(champion)!.scoreDiff, rows.get(loser)!.scoreDiff], side).toEqual([diff, -diff]);
    }
  });

  it("[E_BANDO] cambio de bando: cada uno juega una vez en cada lado", async () => {
    const t = await tournament({ maps: ["e-uno"], games: 2, config: { policy: "draw", sidePolicy: "swap" } });
    await close(t.id);
    await drain();
    const battles = await battlesOf(t.id);
    expect(battles.map((b) => b.home_team)).toEqual(["A", "B"]);
    for (const b of battles) {
      const home = await h.db("participants").where({ battle_id: b.id, team: b.home_team }).first();
      expect(home.bot_id).toBe(b.pairing.home);
    }
  });

  it("[E_GENERADO] un mapa generado existe al programar, se juega y no llena el catálogo", async () => {
    const t = await tournament({
      maps: [],
      config: { policy: "generated", sidePolicy: "draw", generated: { widthM: 120, heightM: 80, wallDensity: 0.4 } },
    });
    await close(t.id);
    await drain();
    const [b] = await battlesOf(t.id);
    expect(b.status).toBe("finished");
    expect(b.map_id).toMatch(/^gen-/);
    await call("get", `/maps/${b.map_id}/versions/1/content`, null);
    const list = await call("get", "/maps?limit=100", null);
    expect(list.items.some((m: Row) => m.mapId === b.map_id)).toBe(false);
  });
});

describe("mapa secreto", () => {
  /** Todo lo que la API dice de un torneo, a quien juega, a quien organiza y a cualquiera. */
  async function everything(tid: string, token: string | null) {
    const out: unknown[] = [];
    for (const p of ["", "/battles", "/map-policy", "/map-decisions"])
      out.push(await call("get", `/tournaments/${tid}${p}`, token));
    if (token === admin)
      for (const p of ["/admin/battles?limit=100", "/admin/jobs?limit=100", "/admin/audit-log?limit=100"]) {
        const r = await call("get", p, token);
        const mine = (r.items ?? r).filter((i: Row) => JSON.stringify(i).includes(tid));
        expect(mine.length, p).toBeGreaterThan(0);
        out.push(mine);
      }
    if (token) {
      out.push(await call("get", "/battles?status=scheduled&limit=100", token));
      out.push(await call("get", `/tournaments/${tid}/setups`, token));
      for (const b of await battlesOf(tid)) {
        out.push(await call("get", `/battles/${b.id}`, token));
        out.push(await call("get", `/battles/${b.id}/audit`, token));
        // Respondan lo que respondan antes de empezar, sin el mapa.
        for (const p of [`/battles/${b.id}/stats`, `/battles/${b.id}/deployment`, "/public/battles/live"])
          out.push(
            (
              await request(app)
                .get(p)
                .set({ Authorization: `Bearer ${token}` })
            ).body,
          );
      }
    }
    return out;
  }

  it("[E_SECRETO] no sale por ninguna respuesta hasta que empieza, y entonces sale", async () => {
    const t = await tournament({ maps: MAPS, games: 2, config: { policy: "draw", sidePolicy: "draw", secret: true } });
    await close(t.id);
    await drain(scheduler);
    const before = await battlesOf(t.id);
    expect(before.map((b) => [b.status, b.map_id, b.map_version])).toEqual([
      ["scheduled", null, null],
      ["scheduled", null, null],
    ]);
    const planned = await decisionsOf(t.id);
    for (const token of [dev, organizer, admin, null]) {
      const said = await everything(t.id, token);
      // La lista de mapas posibles es pública; fuera de ella no aparece ninguno.
      const text = JSON.stringify(said).replaceAll(JSON.stringify(MAPS), "");
      for (const m of MAPS) expect(text, `${m} a ${token ? "sesión" : "anónimo"}`).not.toContain(m);
      expect(text).not.toContain('nonce":');
    }
    const visible = await call("get", `/tournaments/${t.id}/map-decisions`, organizer);
    expect(visible.items.map((i: Row) => [i.map, i.trace])).toEqual([
      [null, null],
      [null, null],
    ]);

    // Empieza sólo el primer juego: se ve su mapa, pero no los pasos, que dirían el del segundo.
    expect(await claimBattle(workerDb, before[0].id, "e")).toMatchObject({ map_id: planned[0].mapId });
    const half = await call("get", `/tournaments/${t.id}/map-decisions`, organizer);
    expect(half.items.map((i: Row) => [i.map?.mapId ?? null, i.trace])).toEqual([
      [planned[0].mapId, null],
      [null, null],
    ]);
    await h
      .db("battles")
      .where({ id: before[0].id })
      .update({ status: "scheduled", claimed_by: null, lease_expires_at: null });
    await drain();
    const after = await battlesOf(t.id);
    expect(after.map((b) => [b.status, b.map_id])).toEqual(planned.map((d) => ["finished", d.mapId]));
    const done = await call("get", `/tournaments/${t.id}/map-decisions`, organizer);
    expect(done.items.map((i: Row) => i.trace.length > 0)).toEqual([true, true]);
  });

  it("[E_SECRETO] con los mismos datos públicos sale otro sorteo; en la V1 saldría el mismo", async () => {
    const plan = async (config?: object) => {
      const t = await tournament({ maps: MAPS, games: 3, bots: 4, config });
      await close(t.id);
      await drain(scheduler);
      const planned: Row[] = config ? await decisionsOf(t.id) : await battlesOf(t.id);
      await h.db("tournaments").where({ id: t.id }).update({ state: "cancelled" });
      return planned.map((d) => d.mapId ?? d.map_id);
    };
    const secret = { policy: "draw", sidePolicy: "draw", secret: true };
    const v1 = await plan();
    expect(v1).toHaveLength(18);
    expect(await plan()).toEqual(v1);
    const a = await plan(secret);
    expect(a).not.toEqual(v1);
    expect(await plan(secret)).not.toEqual(a);
  });

  it("[E_PENDIENTE] sin mapa decidido la batalla no empieza, ni con otro mapa", async () => {
    const t = await tournament({ maps: MAPS, config: { policy: "draw", sidePolicy: "draw", secret: true } });
    await close(t.id);
    await drain(scheduler);
    const [b] = await battlesOf(t.id);
    await h.db("map_decisions").where({ match_id: b.match_id }).delete();
    await expect(claimBattle(workerDb, b.id, "e")).rejects.toThrow(/map_unavailable/);
    const [after] = await battlesOf(t.id);
    expect([after.status, after.map_id, after.run_attempts]).toEqual(["scheduled", null, b.run_attempts]);
    await h.db("tournaments").where({ id: t.id }).update({ state: "cancelled" });
  });

  it("[E_SECRETO] si la batalla no llega a reservarse, el mapa sigue oculto", async () => {
    const t = await tournament({
      maps: [],
      config: {
        policy: "generated",
        sidePolicy: "fixed",
        secret: true,
        generated: { widthM: 120, heightM: 80, wallDensity: 0.4 },
      },
    });
    await close(t.id);
    await drain(scheduler);
    const [b] = await battlesOf(t.id);
    const [d] = await decisionsOf(t.id);
    await h.db("tournaments").where({ id: t.id }).update({ state: "cancelled" });
    expect(await claimBattle(workerDb, b.id, "e")).toBeNull();
    expect((await battlesOf(t.id))[0].map_id).toBeNull();
    await call("get", `/maps/${d.mapId}/versions/1`, organizer, undefined, 404);
    // Dos reservas a la vez: una sola empieza, con su mapa.
    await h.db("tournaments").where({ id: t.id }).update({ state: "running" });
    const both = await Promise.all([claimBattle(workerDb, b.id, "x"), claimBattle(workerDb, b.id, "y")]);
    expect(both.filter(Boolean).map((x) => x!.map_id)).toEqual([d.mapId]);
    await h.db("battles").where({ id: b.id }).update({ status: "scheduled", claimed_by: null, lease_expires_at: null });
    await drain();
  });

  it("[E_SECRETO] un juego anulado sin empezar no deja ocultos para siempre los pasos de los demás", async () => {
    const t = await tournament({ maps: MAPS, games: 2, config: { policy: "draw", sidePolicy: "swap", secret: true } });
    await close(t.id);
    await drain(scheduler);
    const [one, two] = await battlesOf(t.id);
    const traces = async () => {
      const { items } = await call("get", `/tournaments/${t.id}/map-decisions`, organizer);
      return items.map((i: Row) => [Boolean(i.map), Boolean(i.trace)]);
    };
    await h.db("battles").where({ id: two.id }).update({ status: "failed", failure_kind: "cancelled" });
    expect(await traces()).toEqual([
      [false, false],
      [false, false],
    ]);
    // Fallo técnico con el enfrentamiento abierto: se puede reencolar, así que sigue siendo un secreto.
    await h.db("battles").where({ id: one.id }).update({ status: "failed", failure_kind: "infrastructure" });
    expect((await traces())[0]).toEqual([false, false]);
    await h.db("battles").where({ id: one.id }).update({ status: "scheduled", failure_kind: "none" });
    await drain();
    expect((await battlesOf(t.id)).map((b) => b.status)).toEqual(["finished", "failed"]);
    expect(await traces()).toEqual([
      [true, true],
      [false, true],
    ]);
  });

  it("[E_SECRETO] si el torneo pasa a secreto, una formación ya guardada para un mapa deja de usarse", async () => {
    const map = { mapId: "e-uno", mapVersion: 1 };
    const f = await call(
      "post",
      "/formations",
      dev,
      { name: "Sólo uno", shape: "line", slots: presetSlots("line", 1), map },
      201,
    );
    const policy = (secret: boolean) => ({ schema: 1, policy: "draw", sidePolicy: "swap", secret });
    const deployments = [];
    for (const secret of [false, true]) {
      const t = await tournament({ maps: ["e-uno"], config: policy(false) });
      await prepare(t.id, t.bots[0], { formationByMap: { "e-uno": f.id } });
      if (secret) await call("put", `/tournaments/${t.id}/map-policy`, organizer, { version: 1, config: policy(true) });
      await close(t.id);
      await drain();
      const [b] = await battlesOf(t.id);
      expect([b.status, b.map_id]).toEqual(["finished", "e-uno"]);
      deployments.push((await h.db("battle_deployments").where({ battle_id: b.id })).length);
    }
    expect(deployments).toEqual([1, 0]);
  });

  it("[E_SECRETO] la validación responde lo mismo sea cual sea el mapa, y no admite formaciones de un mapa", async () => {
    const slots = presetSlots("line", 1);
    const f = await call("post", "/formations", dev, { name: "Suelta", shape: "line", slots }, 201);
    const onMap = { name: "De uno", shape: "line", slots, map: { mapId: "e-uno", mapVersion: 1 } };
    const g = await call("post", "/formations", dev, onMap, 201);
    const answers = [];
    for (const fixedMapId of ["e-uno", "e-dos"]) {
      const t = await tournament({
        maps: MAPS,
        config: { policy: "fixed", sidePolicy: "fixed", secret: true, fixedMapId },
      });
      const ok = await prepare(t.id, t.bots[0], { formationId: f.id });
      const bad = await prepare(
        t.id,
        t.bots[0],
        { version: 1, formationId: f.id, formationByMap: { "e-uno": g.id } },
        400,
      );
      const policy = await call("get", `/tournaments/${t.id}/map-policy`, dev);
      answers.push([ok.mapWarnings, ok.formation, ok.version, bad.error, bad.message, policy.config]);
      expect((await call("get", `/tournaments/${t.id}/map-policy`, organizer)).config.fixedMapId).toBe(fixedMapId);
      await prepare(t.id, t.bots[0], { version: 1, formationId: g.id }, 400);
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0][0]).toBeNull();
    expect(answers[0][5]).not.toHaveProperty("fixedMapId");
  });
});

describe("formaciones", () => {
  it("[E_REPLAY] mapa asimétrico: cada bando sale en su zona y el replay guarda la salida real", async () => {
    const doc = structuredClone(base);
    doc.mapId = "e-torcido";
    doc.layers.walls.push({
      objectId: "extra",
      shape: "rect",
      position: { x: doc.widthM * 0.3, y: doc.heightM * 0.2 },
      widthM: 6,
      heightM: 3,
    } as InternalMap["layers"]["walls"][number]);
    await addMap(doc);
    const slots = [{ slot: 1, forward: 1, right: -1.5, heading: 0.3, turretHeading: -0.4 }];
    const f = await call("post", "/formations", dev, { name: "Torcida", shape: "custom", slots }, 201);
    const t = await tournament({ maps: ["e-torcido"], games: 2, config: { policy: "draw", sidePolicy: "swap" } });
    await prepare(t.id, t.bots[0], { formationId: f.id });
    await call("delete", `/formations/${f.id}`, dev, undefined, 204); // la copia del torneo sigue valiendo
    await close(t.id);
    await drain();
    const map = toEngineMap(doc);
    const seen = [];
    for (const b of await battlesOf(t.id)) {
      expect(b.status).toBe("finished");
      const d: ResolvedDeployment = await call("get", `/battles/${b.id}/deployment`, dev);
      const r = await replayOf(b);
      expect(r.header.formatVersion).toBe(3);
      expect(r.header.initialPoses).toEqual(d.poses);
      expect((await verify(r)).rejected).toBeNull();
      const mine = d.poses.find((p) => p.botId === t.bots[0].botId)!;
      expect(misfit(mine, 1.2, map)).toBeNull();
      seen.push(mine);
    }
    // Un juego en cada lado del mapa.
    expect(seen[0].x < map.widthM / 2).not.toBe(seen[1].x < map.widthM / 2);
  });

  it("[E_PENDIENTE] con alineación y sin puestos fijados no se sale con los de la inscripción", async () => {
    const slots = presetSlots("line", 1);
    const f = await call("post", "/formations", dev, { name: "Del torneo", shape: "line", slots }, 201);
    const t = await tournament({ maps: ["e-uno"] });
    await prepare(t.id, t.bots[0], { formationId: f.id });
    await close(t.id);
    await drain(scheduler);
    const [b] = await battlesOf(t.id);
    const config = { participants: [{ team: "A" }, { team: "B" }] } as Parameters<typeof deployBattle>[2];
    const ports = {
      lockedLineup: async () => ({ starters: [] }),
    } as unknown as Parameters<typeof deployBattle>[3];
    await expect(deployBattle(workerDb, b as BattleRow, config, ports)).rejects.toThrow(/lineup_pending/);
    expect(await h.db("battle_deployments").where({ battle_id: b.id })).toEqual([]);
    await drain();
  });

  it("[E_IMPOSIBLE] lo que no cabe se adapta solo, queda anotado y la batalla se juega", async () => {
    const slots = [{ slot: 1, forward: -12, right: 0, heading: 0, turretHeading: 0 }];
    const f = await call("post", "/formations", dev, { name: "Fuera", shape: "custom", slots }, 201);
    const t = await tournament({ maps: ["e-uno"] });
    const saved = await prepare(t.id, t.bots[0], { formationId: f.id });
    expect(saved.mapWarnings.length).toBeGreaterThan(0);
    await close(t.id);
    await drain(scheduler);
    const [b] = await battlesOf(t.id);
    await call("get", `/battles/${b.id}/deployment`, dev, undefined, 404);
    // Con la batalla en marcha la salida ya está guardada, y no se enseña a nadie: diría dónde está el rival.
    let asked = 0;
    during = async () => {
      expect(await h.db("battle_deployments").where({ battle_id: b.id })).toHaveLength(1);
      expect((await battlesOf(t.id))[0].status).toBe("running");
      for (const token of [dev, organizer, admin, null]) {
        await call("get", `/battles/${b.id}/deployment`, token, undefined, 404);
        asked++;
      }
    };
    await drain().finally(() => (during = null));
    expect(asked).toBe(4);
    const d: ResolvedDeployment = await call("get", `/battles/${b.id}/deployment`, dev);
    expect(d.adjustments.map((a) => a.botId)).toEqual([t.bots[0].botId]);
    expect((await battlesOf(t.id))[0].status).toBe("finished");
  });
});

describe("permisos y concurrencia", () => {
  it("[E_PERMISOS] lo ajeno no existe, la política es de quien organiza, y cerrado el torneo no se toca nada", async () => {
    const other = await tokenFor(h.db, DEV_USERS.user ?? DEV_USERS.organizer);
    const slots = presetSlots("line", 1);
    const f = await call("post", "/formations", dev, { name: "Mía", shape: "line", slots }, 201);
    const edit = { name: "Robada", shape: "line", slots, version: 1 };
    expect((await call("put", `/formations/${f.id}`, other, edit, 404)).error).toBe("formation_not_found");
    await call("delete", `/formations/${f.id}`, other, undefined, 404);
    // Lo que la base no puede guardar se rechaza, no revienta.
    for (const bad of [
      { name: "a\u0000b" },
      { map: { mapId: "e-uno", mapVersion: 2 ** 31 } },
      { map: { mapId: "e-uno", mapVersion: 1e300 } },
      { map: { mapId: "e\u0000uno", mapVersion: 1 } },
    ])
      expect(
        (await call("post", "/formations", dev, { name: "F", shape: "line", slots, ...bad }, 400)).error,
        JSON.stringify(bad),
      ).toBe("formation_invalid");
    await call("get", "/formations", null, undefined, 401);

    const t = await tournament({ maps: ["e-uno", "e-dos"] });
    const path = `/tournaments/${t.id}/setups`;
    expect((await call("get", path, other)).items).toEqual([]);
    const body = { version: 0, preferences: { favourites: [], vetoes: [], side: null }, formationId: null };
    await call("put", `${path}/${t.bots[0].botId}`, other, body, 404);
    const config = { schema: 1, policy: "draw", sidePolicy: "draw", secret: false };
    await call("put", `/tournaments/${t.id}/map-policy`, dev, { version: 0, config }, 403);
    const bad = { ...config, policy: "fixed", fixedMapId: "e-tres" };
    const r = await call("put", `/tournaments/${t.id}/map-policy`, organizer, { version: 0, config: bad }, 400);
    expect(r.error).toBe("map_policy_invalid");
    // Opciones de otra política: con un tipo equivocado no entran; correctas, no se guardan.
    const wrong = { ...config, byRound: "e-uno" };
    await call("put", `/tournaments/${t.id}/map-policy`, organizer, { version: 0, config: wrong }, 400);
    const extra = { ...config, byRound: ["e-uno"], fixedMapId: "e-dos" };
    expect(
      (await call("put", `/tournaments/${t.id}/map-policy`, organizer, { version: 0, config: extra })).config,
    ).toEqual(config);
    await close(t.id);
    for (const [p, tok, b] of [
      [`/tournaments/${t.id}/map-policy`, organizer, { version: 1, config }],
      [`${path}/${t.bots[0].botId}`, dev, body],
    ] as const)
      expect((await call("put", p, tok, b, 409)).error).toBe("deployment_locked");
    await drain();
  });

  it("[E_CONCURRENCIA] dos cambios a la vez sobre la misma versión: entra uno", async () => {
    const t = await tournament({ maps: ["e-uno", "e-dos"] });
    const put = (path: string, token: string, body: object) =>
      request(app)
        .put(path)
        .set({ Authorization: `Bearer ${token}` })
        .send(body)
        .then((r) => r.status);
    const config = (policy: string) => ({
      version: 0,
      config: { schema: 1, policy, sidePolicy: "draw", secret: false },
    });
    const policy = `/tournaments/${t.id}/map-policy`;
    const two = await Promise.all([put(policy, organizer, config("draw")), put(policy, organizer, config("rotation"))]);
    expect(two.sort()).toEqual([200, 409]);
    const setup = `/tournaments/${t.id}/setups/${t.bots[0].botId}`;
    const body = (side: string) => ({ version: 0, preferences: { favourites: [], vetoes: [], side } });
    expect((await Promise.all([put(setup, dev, body("red")), put(setup, dev, body("blue"))])).sort()).toEqual([
      200, 409,
    ]);
  });
});
