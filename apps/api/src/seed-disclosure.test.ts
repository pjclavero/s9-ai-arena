/**
 * #264 · Cuándo sale la semilla de una batalla. Expectativas desde la decisión, no desde el código:
 *  - la semilla, sólo con la batalla en estado terminal, para cualquier rol (también staff y quien organiza);
 *  - el lote del torneo y la prueba de cada batalla (que lo lleva dentro), sólo con el torneo terminado o cancelado:
 *    con el lote se derivan las semillas de las batallas que faltan;
 *  - el compromiso, siempre.
 * El recorrido completo con el worker y la verificación externa están en tournament-worker/src/justice.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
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
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 100_000, windowMs: 3600_000 },
    publicReplaysEnabled: true,
    publicSpectateEnabled: true,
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
}, 180_000);
afterAll(async () => {
  await h.stop();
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
  it("SEED264_SWEEP · ninguna lectura de la API lleva el lote ni la semilla de una batalla sin terminar", async () => {
    const paths = [
      "/battles?limit=100",
      "/tournaments?limit=100",
      `/tournaments/${running}`,
      `/tournaments/${running}/battles`,
      `/tournaments/${running}/matches`,
      "/public/battles/live",
      "/public/replays",
      "/replays",
      "/admin/battles?limit=100",
      "/admin/jobs?limit=100",
      "/admin/audit-log",
      "/admin/overview",
      `/admin/tournaments/${running}/stuck`,
      ...Object.values(B).flatMap((id) => [
        `/battles/${id}`,
        `/battles/${id}/stats`,
        `/battles/${id}/audit`,
        `/public/battles/${id}`,
        `/public/replays/${id}`,
        `/replays/${id}`,
        `/replays/${id}/index`,
      ]),
    ];
    await h.db("jobs").insert({
      kind: "generate_schedule",
      payload: JSON.stringify({ tournamentId: running, seedProof: COMMITMENT }),
      dedupe_key: `generate_schedule:${running}`,
    });
    const answered = new Set<string>();
    for (const role of ROLES) {
      for (const path of paths) {
        const r = await get(role, path);
        const text = JSON.stringify(r.body) + String(r.text ?? "");
        expect(text, `${role} ${path}`).not.toMatch(/S264-LOTE|S264-SEMILLA-[pt]-(scheduled|running)/);
        if (r.status === 200) answered.add(path);
      }
    }
    // El barrido no es vacío: cada listado y cada vista de batalla o torneo contestó a alguien.
    for (const p of paths.filter((p) => !/replays/.test(p) && !/^\/public\/battles\/[0-9a-f]/.test(p))) {
      expect([...answered], p).toContain(p);
    }
    const ticket = await request(app).post(`/battles/${B.p_running}/spectate-ticket`);
    expect(ticket.status).toBe(201);
    const payload = Buffer.from(String(ticket.body.ticket).split(".")[1], "base64url").toString("utf8");
    expect(payload).toContain(B.p_running);
    expect(payload).not.toContain("S264-SEMILLA");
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
          mapId: "mvp-arena-01",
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
