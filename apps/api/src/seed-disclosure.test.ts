/**
 * #264 · Cuándo sale la semilla de una batalla. Expectativas desde la decisión, no desde el código:
 *  - la semilla, sólo con la batalla en estado terminal, para cualquier rol (también staff y quien organiza);
 *  - el lote del torneo y la prueba de cada batalla (que lo lleva dentro), sólo con el torneo terminado o cancelado:
 *    con el lote se derivan las semillas de las batallas que faltan;
 *  - el compromiso, siempre.
 * El recorrido completo con el worker y la verificación externa están en tournament-worker/src/justice.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import type { Express, Request } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS, DEFAULT_RULESET_ID } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { createLoadoutRevision } from "./services/bots.js";
import { rawReplayAllowed } from "./replay-projection.js";
import { battleSeedRevealed, seedBatchRevealed } from "./seed-disclosure.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { record } from "../../arena-engine/src/replay.js";
import { emptyArena, gunnerLoadout } from "../../arena-engine/src/fixtures.js";
import { HunterBot } from "../../arena-engine/src/stubs.js";
import { registerS9rReplay, writeS9rReplay } from "../../replay-service/src/testing/s9r-fixture.js";

const ROLES = ["anon", "user", "developer", "organizer", "moderator", "admin"] as const;
type Role = (typeof ROLES)[number];

const BATCH = ["S264-LOTE-a", "S264-LOTE-b"];
const COMMITMENT = createHash("sha256").update(BATCH.join("|")).digest("hex");
const LOADOUT = {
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

let h: TestDbHandle;
let app: Express;
let devId: string;
let orgId: string;
let bots: string[];
const tok: Partial<Record<Role, string>> = {};
/** Batallas por estado: sueltas (`p_`) y del torneo en juego (`t_`). */
const B: Record<string, string> = {};
let running: string;
let dir: string;

const get = (role: Role, path: string) => {
  const r = request(app).get(path);
  return role === "anon" ? r : r.set("Authorization", `Bearer ${tok[role]}`);
};

async function mkBot(name: string): Promise<string> {
  const [bot] = await h.db("bots").insert({ name, owner_id: devId, visibility: "public" }).returning("id");
  await createLoadoutRevision(h.db, bot.id, LOADOUT as never, { massKg: 0, costCredits: 0, energyBalanceEUs: 0 });
  await h.db("bot_versions").insert({
    bot_id: bot.id,
    version: 1,
    state: "published",
    runtime: "python",
    loadout_revision: 1,
    source: Buffer.from("print(1)\n"),
    source_filename: "bot.py",
    artifact_hash: `sha256:${name}`,
    code_public: false,
    published_at: h.db.fn.now(),
  });
  return bot.id as string;
}

async function mkBattle(status: string, seed: string, extra: Record<string, unknown> = {}): Promise<string> {
  const [b] = await h
    .db("battles")
    .insert({
      status,
      official: false,
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      map_id: "mvp-arena-01",
      map_version: 1,
      seed,
      ...extra,
    })
    .returning("id");
  await h.db("participants").insert(bots.map((id, i) => ({ battle_id: b.id, bot_id: id, version: 1, team: "AB"[i] })));
  return b.id as string;
}

/** Replay REAL (motor) publicado para una batalla, con SU semilla dentro del crudo. */
async function attachReplay(battleId: string, seed: string): Promise<void> {
  const players = bots.map((botId, i) => ({ id: `v_${i}`, botId, team: ["red", "blue"][i], spec: gunnerLoadout() }));
  const replay = await record(
    {
      battleId,
      seed,
      ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 120 }),
      map: emptyArena(40, 30),
      participants: players,
    },
    (b) => players.forEach((p) => b.attachBot(p.id, new HunterBot(p.botId))),
  );
  expect(replay.header.seed).toBe(seed);
  const stored = await writeS9rReplay(dir, replay);
  await h
    .db("battles")
    .where({ id: battleId })
    .update({
      replay_ref: stored.path,
      replay_hash: stored.sha256,
      final_state_hash: replay.result.finalStateHash,
      result: JSON.stringify({ score: replay.result.score, ticks: replay.result.ticks }),
    });
  await registerS9rReplay(h.db, battleId, stored);
}

async function mkTournament(state: string): Promise<string> {
  const [t] = await h
    .db("tournaments")
    .insert({
      name: `S264-${state}`,
      format: "round_robin",
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      state,
      created_by: orgId,
      broadcast: true,
      seed_commitment: COMMITMENT,
      seeds_revealed: JSON.stringify(BATCH),
    })
    .returning("id");
  return t.id as string;
}

const ofTournament = (id: string, slot: string) => ({
  tournament_id: id,
  official: true,
  seed_commitment: COMMITMENT,
  seed_reveal_proof: JSON.stringify({ batch: BATCH, slot, gameIndex: 1 }),
});

beforeAll(async () => {
  await initPhysics();
  dir = mkdtempSync(join(tmpdir(), "s264-replays-"));
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 100_000, windowMs: 3600_000 },
    publicReplaysEnabled: true,
    publicSpectateEnabled: true,
    replayCleanup: { secret: () => Buffer.alloc(32, 9), replaysDir: dir },
  });
  for (const r of ROLES) if (r !== "anon") tok[r] = await tokenFor(h.db, DEV_USERS[r]);
  devId = (await h.db("users").where({ email: DEV_USERS.developer }).first()).id;
  orgId = (await h.db("users").where({ email: DEV_USERS.organizer }).first()).id;
  bots = [await mkBot("s264-uno"), await mkBot("s264-dos")];
  running = await mkTournament("running");
  for (const status of ["scheduled", "running", "finished", "failed"]) {
    B[`p_${status}`] = await mkBattle(status, `S264-SEMILLA-p-${status}`);
    B[`t_${status}`] = await mkBattle(status, `S264-SEMILLA-t-${status}`, ofTournament(running, status));
  }
  // Una terminada con replay (control) y una SIN terminar con replay: hoy no ocurre, pero la regla no debe depender de eso.
  for (const status of ["running", "finished"]) await attachReplay(B[`p_${status}`], `S264-SEMILLA-p-${status}`);
}, 180_000);
afterAll(async () => {
  await h?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("#264 · auditoría de batalla", () => {
  it("SEED264_LIVE · en cola o en juego no hay semilla ni prueba para NINGÚN rol; el compromiso sí", async () => {
    let read = 0;
    for (const key of ["p_scheduled", "p_running", "t_scheduled", "t_running"]) {
      for (const role of ROLES) {
        const r = await get(role, `/battles/${B[key]}/audit`);
        if (r.status === 404) continue; // sin permiso para leer la batalla
        read++;
        expect(r.status).toBe(200);
        expect(r.body, `${key} ${role}`).not.toHaveProperty("seed");
        expect(r.body, `${key} ${role}`).not.toHaveProperty("seedRevealProof");
        expect(r.body.seedCommitment, `${key} ${role}`).toBe(key.startsWith("t_") ? COMMITMENT : undefined);
      }
    }
    // En juego la leen todos (directo público); en cola, al menos el dueño, la organización del torneo y el staff.
    expect(read).toBeGreaterThanOrEqual(2 * ROLES.length + 6);
  });

  it("SEED264_OVER · terminada o fallida, la semilla sale (control positivo)", async () => {
    for (const key of ["p_finished", "p_failed", "t_finished", "t_failed"]) {
      const r = await get("developer", `/battles/${B[key]}/audit`);
      expect(r.status, key).toBe(200);
      expect(r.body.seed, key).toBe(`S264-SEMILLA-${key.replace("_", "-")}`);
    }
  });

  it("SEED264_PROOF · terminada pero con el torneo en juego: la prueba espera, porque lleva el lote entero", async () => {
    for (const role of ROLES) {
      const r = await get(role, `/battles/${B.t_finished}/audit`);
      expect(r.status, role).toBe(200);
      expect(r.body.seedCommitment, role).toBe(COMMITMENT);
      expect(r.body, role).not.toHaveProperty("seedRevealProof");
    }
  });
});

describe("#264 · torneo", () => {
  it("SEED264_BATCH · el lote sólo sale con el torneo terminado o cancelado, y casa con el compromiso", async () => {
    for (const state of ["open", "closed", "running", "finished", "cancelled"]) {
      const id = await mkTournament(state);
      const battle = await mkBattle("finished", "S264-SEMILLA-x", ofTournament(id, "R1-M1"));
      const over = state === "finished" || state === "cancelled";
      for (const role of ["anon", "organizer", "admin"] as const) {
        const detail = (await get(role, `/tournaments/${id}`)).body;
        const listed = (await get(role, "/tournaments?limit=100")).body.items.find((t: { id: string }) => t.id === id);
        for (const t of [detail, listed]) {
          expect(t.seedCommitment, `${state} ${role}`).toBe(COMMITMENT);
          expect(t.seedsRevealed, `${state} ${role}`).toEqual(over ? BATCH : undefined);
        }
        const audit = (await get(role, `/battles/${battle}/audit`)).body;
        expect(audit.seedRevealProof, `${state} ${role}`).toBe(
          over ? JSON.stringify({ batch: BATCH, slot: "R1-M1", gameIndex: 1 }) : undefined,
        );
      }
      await h.db("battles").where({ id: battle }).del();
      await h.db("tournaments").where({ id }).del();
    }
  });
});

describe("#264 · ninguna otra vía", () => {
  /** Cuerpo entero como texto, sea JSON o binario. */
  const read = async (role: Role, path: string) => {
    const r = await get(role, path)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    return { status: r.status, text: (r.body as Buffer).toString("utf8") };
  };
  const LEAK = /S264-LOTE|S264-SEMILLA-[pt]-(scheduled|running)/;

  it("SEED264_SWEEP · ninguna lectura de la API lleva el lote ni la semilla de una batalla sin terminar", async () => {
    const mkJob = async (kind: string, payload: Record<string, unknown>, key: string) => {
      const row = { kind, payload: JSON.stringify(payload), dedupe_key: `${kind}:${key}` };
      return (await h.db("jobs").insert(row).returning("id"))[0].id as string;
    };
    const jobs = [
      await mkJob("generate_schedule", { tournamentId: running, seedProof: COMMITMENT }, running),
      await mkJob("run_battle", { battleId: B.p_running }, B.p_running),
      await mkJob("run_battle", { battleId: B.t_scheduled, tournamentId: running }, B.t_scheduled),
    ];
    const plan = await request(app)
      .post("/admin/replays/cleanup")
      .set("Authorization", `Bearer ${tok.admin}`)
      .send({ mode: "dry_run" });
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(JSON.stringify(plan.body)).not.toMatch(LEAK);
    const adminOnly = [
      "/admin/battles?limit=100",
      "/admin/jobs?limit=100",
      ...jobs.map((id) => `/admin/jobs/${id}`),
      "/admin/audit-log",
      "/admin/overview",
      `/admin/tournaments/${running}/stuck`,
      "/admin/replays",
      "/admin/replays/usage",
      "/admin/replays/janitor",
      `/admin/replays/cleanup/plans/${plan.body.planId}/items`,
    ];
    const open = [
      "/battles?limit=100",
      "/tournaments?limit=100",
      `/tournaments/${running}`,
      `/tournaments/${running}/battles`,
      `/tournaments/${running}/matches`,
      "/public/battles/live",
      "/public/replays",
      "/replays",
      ...Object.values(B).flatMap((id) => [`/battles/${id}`, `/battles/${id}/stats`, `/battles/${id}/audit`]),
    ];
    const other = Object.values(B).map((id) => `/public/battles/${id}`);
    const answered = new Set<string>();
    for (const role of ROLES) {
      for (const path of [...adminOnly, ...open, ...other]) {
        const r = await read(role, path);
        expect(r.text, `${role} ${path}`).not.toMatch(LEAK);
        if (r.status === 200) answered.add(path);
        if (role === "admin" && adminOnly.includes(path)) expect(r.status, `${path} ${r.text}`).toBe(200);
      }
    }
    // El barrido no es vacío: cada listado y cada vista de batalla o torneo contestó a alguien.
    for (const p of open) expect([...answered], p).toContain(p);
    // Y la batalla sin terminar con replay está de verdad en lo que se ha mirado.
    expect((await read("admin", "/admin/replays")).text).toContain(B.p_running);
    expect((await read("admin", `/admin/jobs/${jobs[1]}`)).text).toContain(B.p_running);
    const ticket = await request(app).post(`/battles/${B.p_running}/spectate-ticket`);
    expect(ticket.status).toBe(201);
    const payload = Buffer.from(String(ticket.body.ticket).split(".")[1], "base64url").toString("utf8");
    expect(payload).toContain(B.p_running);
    expect(payload).not.toContain("S264-SEMILLA");
  });

  it("SEED264_REPLAY_ROUTES · cada ruta de replay contesta lo suyo: el crudo, sólo con la batalla terminada", async () => {
    const segment = "segment?fromTick=0&toTick=60";
    // [ruta, terminada con replay, sin terminar con replay] para el staff y el dueño de todos los bots.
    const routes: [(id: string) => string, number, number][] = [
      [(id) => `/replays/${id}`, 200, 404],
      [(id) => `/replays/${id}/export`, 200, 404],
      [(id) => `/replays/${id}/index`, 200, 200],
      [(id) => `/replays/${id}/${segment}`, 200, 200],
      [(id) => `/public/replays/${id}`, 200, 404],
      [(id) => `/public/replays/${id}/download`, 200, 404],
    ];
    for (const role of ["developer", "moderator", "admin"] as const) {
      for (const [path, over, live] of routes) {
        const done = await read(role, path(B.p_finished));
        expect(done.status, `${role} ${path("terminada")}`).toBe(over);
        const r = await read(role, path(B.p_running));
        expect(r.status, `${role} ${path("sin-terminar")}`).toBe(live);
        expect(r.text, `${role} ${path("sin-terminar")}`).not.toMatch(LEAK);
        // Sin replay, 404 (no un 200 vacío que diera el barrido por bueno).
        expect((await read(role, path(B.t_running))).status, `${role} ${path("sin-replay")}`).toBe(404);
      }
      // Sin terminar llega la PROYECCIÓN, también al staff: ni comandos ni metadatos del almacén.
      const seg = JSON.parse((await read(role, `/replays/${B.p_running}/${segment}`)).text);
      expect(seg.snapshots.length, role).toBeGreaterThan(0);
      expect(seg, role).not.toHaveProperty("commands");
      const index = JSON.parse((await read(role, `/replays/${B.p_running}/index`)).text);
      expect(index, role).not.toHaveProperty("sha256");
      expect(JSON.parse((await read(role, `/replays/${B.p_finished}/index`)).text), role).toHaveProperty("sha256");
    }
    // Sin sesión: nada de la que no ha terminado; de la terminada, sólo lo público.
    for (const [path] of routes) expect((await read("anon", path(B.p_running))).status, path("anon")).toBe(404);
    expect((await read("anon", `/replays/${B.p_finished}`)).status).toBe(404);
    expect((await read("anon", `/replays/${B.p_finished}/${segment}`)).status).toBe(200);
    expect((await read("anon", `/replays/${randomUUID()}/index`)).status).toBe(404);
  });

  it("SEED264_RAW · el replay crudo (lleva la semilla) no se entrega con la batalla sin terminar, ni al staff", async () => {
    const auths = {
      admin: { userId: orgId, sessionId: "s", roles: ["admin"], rank: 100 },
      dueño: { userId: devId, sessionId: "s", roles: ["developer"], rank: 0 },
    } as Record<string, Request["auth"]>;
    for (const [who, auth] of Object.entries(auths)) {
      for (const st of ["scheduled", "running"])
        expect(await rawReplayAllowed(h.db, B[`p_${st}`], auth), `${who} ${st}`).toBe(false);
      for (const st of ["finished", "failed"])
        expect(await rawReplayAllowed(h.db, B[`p_${st}`], auth), `${who} ${st}`).toBe(true);
    }
  });

  it("SEED264_RANDOM · sin semilla pedida se sortea una (antes valía el id de la batalla, que es público)", async () => {
    const create = (extra: Record<string, unknown>) =>
      request(app)
        .post("/battles")
        .set("Authorization", `Bearer ${tok.developer}`)
        .send({
          mode: "deathmatch",
          rulesetId: "deathmatch-mvp",
          mapId: "mvp-arena-02",
          participants: bots.map((botId, i) => ({ botId, version: 1, team: ["red", "blue"][i] })),
          ...extra,
        });
    const seeds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const r = await create({});
      expect(r.status, JSON.stringify(r.body)).toBe(202);
      const { seed } = await h.db("battles").where({ id: r.body.id }).first("seed");
      expect(seed).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.stringify(r.body)).not.toContain(seed);
      seeds.push(seed);
    }
    expect(seeds[0]).not.toBe(seeds[1]);
    // La semilla que se pide se respeta (control positivo).
    const own = await create({ seed: "mi-semilla" });
    expect(own.status, JSON.stringify(own.body)).toBe(202);
    expect((await h.db("battles").where({ id: own.body.id }).first("seed")).seed).toBe("mi-semilla");
  });

  it("SEED264_CLOSED_RULE · un estado desconocido o ausente nunca revela", () => {
    for (const x of [null, undefined, {}, { status: "nuevo" }, { state: "nuevo" }]) {
      expect(battleSeedRevealed(x)).toBe(false);
      expect(seedBatchRevealed(x)).toBe(false);
    }
  });
});
