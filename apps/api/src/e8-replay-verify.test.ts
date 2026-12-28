/**
 * E8/T8.1 · La operación `verifyReplay` del contrato (pendiente declarada por E7)
 * implementada de verdad: replay REAL del motor de E2, almacenado por el
 * replay-service, referenciado por battles.replay_ref en PostgreSQL real (embebido,
 * ADR-E7-002) y verificado por re-simulación a través de la API pública.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEFAULT_RULESET_ID, DEV_USERS } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { record, type Replay } from "../../arena-engine/src/replay.js";
import { emptyArena, gunnerLoadout, scoutLoadout } from "../../arena-engine/src/fixtures.js";
import { HunterBot } from "../../arena-engine/src/stubs.js";
import type { S9rFixture as StoredReplay } from "../../replay-service/src/testing/s9r-fixture.js";
import { writeS9rReplay } from "../../replay-service/src/testing/s9r-fixture.js";
import { YIELD_EVERY_TICKS, verifyRecipePath } from "../../replay-service/src/recipe-verify.js";
import { implementedOperations } from "./registry.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

let h: TestDbHandle;
let app: Express;
let replay: Replay;
let stored: StoredReplay;
let battleId: string;
let dir: string;
/** PRC (TD-004) · verifyReplay sigue la política de acceso: aquí, staff (admin). */
let staff: string;

async function insertBattle(db: TestDbHandle["db"], replayRef: string | null, extra: Record<string, unknown> = {}) {
  const [row] = await db("battles")
    .insert({
      status: "finished",
      official: true,
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      map_id: "mvp-arena-01",
      map_version: 1,
      seed: "e8-verify",
      replay_ref: replayRef,
      ...extra,
    })
    .returning("*");
  return row.id as string;
}

beforeAll(async () => {
  await initPhysics();
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, botManager: new FakeBotManager(h.db), anonQuota: { max: 1000, windowMs: 3600_000 } });
  staff = await tokenFor(h.db, DEV_USERS.admin);

  // Batalla REAL de E2, almacenada por el replay-service (política 23.1: archivo + ref).
  replay = await record(
    {
      battleId: "e8_verify_api",
      seed: "e8_verify_api",
      ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 240 }),
      map: emptyArena(),
      participants: [
        { id: "v_red", botId: "bot_red", team: "red", spec: gunnerLoadout() },
        { id: "v_blue", botId: "bot_blue", team: "blue", spec: scoutLoadout() },
      ],
    },
    (b) => {
      b.attachBot("v_red", new HunterBot("bot_red"));
      b.attachBot("v_blue", new HunterBot("bot_blue"));
    },
  );
  dir = mkdtempSync(join(tmpdir(), "e8-api-replays-"));
  stored = await writeS9rReplay(dir, replay);
  battleId = await insertBattle(h.db, stored.path, {
    replay_hash: stored.sha256,
    final_state_hash: replay.result.finalStateHash,
    engine_versions: JSON.stringify(replay.header.versions),
    result: JSON.stringify({ score: replay.result.score, ticks: replay.result.ticks }),
  });
}, 180000);

afterAll(async () => {
  await h.stop();
});

describe("verifyReplay (operación 53/53 del contrato de E1)", () => {
  it("verifyReplay está registrada como operación implementada del contrato", () => {
    expect(implementedOperations.some((o) => o.operationId === "verifyReplay")).toBe(true);
  });

  it("PRC (TD-004): un anónimo NO verifica un replay no público (404, como inexistente)", async () => {
    const r = await request(app).post(`/replays/${battleId}/verify`);
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("not_found");
  });

  it("un usuario autorizado verifica un replay oficial: matches=true con hashes", async () => {
    const r = await request(app).post(`/replays/${battleId}/verify`).set("Authorization", `Bearer ${staff}`);
    expect(r.status).toBe(200);
    expect(r.body.matches).toBe(true);
    expect(r.body.valid).toBe(true);
    expect(r.body.officialHash).toBe(replay.result.finalStateHash);
    expect(r.body.recomputedHash).toBe(replay.result.finalStateHash);
  }, 120000);

  it("VERIFY_YIELD la re-simulación cede el turno cada pocos ticks y da el mismo resultado", async () => {
    const turns = vi.spyOn(globalThis, "setImmediate");
    try {
      const out = await verifyRecipePath(stored.path);
      expect(out.verification.matches).toBe(true);
      expect(out.verification.recomputedHash).toBe(replay.result.finalStateHash);
      expect(replay.result.ticks).toBeGreaterThan(2 * YIELD_EVERY_TICKS);
      expect(turns.mock.calls.length).toBeGreaterThanOrEqual(Math.floor(replay.result.ticks / YIELD_EVERY_TICKS));
    } finally {
      turns.mockRestore();
    }
  }, 120000);

  it("replay manipulado en disco ⇒ matches=false por checksum, sin re-simular", async () => {
    const tampered = readFileSync(stored.path);
    tampered[Math.floor(tampered.length / 2)] ^= 0xff;
    const tPath = join(dir, "tampered.s9r");
    writeFileSync(tPath, tampered);
    const id = await insertBattle(h.db, tPath, { replay_hash: stored.sha256 });

    const r = await request(app).post(`/replays/${id}/verify`).set("Authorization", `Bearer ${staff}`);
    expect(r.status).toBe(200);
    expect(r.body.matches).toBe(false);
    expect(r.body.valid).toBe(false);
    expect(r.body.reason).toBe("checksum_mismatch");
  });

  it("si la BD registra otro final_state_hash que el archivo, no cuela", async () => {
    const id = await insertBattle(h.db, stored.path, {
      replay_hash: stored.sha256,
      final_state_hash: "f".repeat(64), // resultado oficial distinto del archivo
    });
    const r = await request(app).post(`/replays/${id}/verify`).set("Authorization", `Bearer ${staff}`);
    expect(r.status).toBe(200);
    expect(r.body.matches).toBe(false);
    expect(r.body.reason).toBe("final_state_hash_mismatch_with_db");
  }, 120000);

  it("V1 REPLAYS PR-4 (corte D-OP-30): un replay de formato ANTERIOR (v1 real en disco) es «sin replay»: 404 uniforme, nunca «manipulado» ni 500", async () => {
    const fixture = join(
      __dirname,
      "..",
      "..",
      "replay-service",
      "tests",
      "fixtures",
      "engine-0.1.0-sin-perimetro.replay.jsonl.gz",
    );
    // El fixture es un replay v1 REAL, dejado en disco tal cual (como quedaría uno histórico).
    const bytes = readFileSync(fixture);
    expect(JSON.parse(gunzipSync(bytes).toString("utf8").split("\n")[0]).formatVersion).toBe(1);
    const path = join(dir, "old-v1.replay");
    writeFileSync(path, bytes);
    const id = await insertBattle(h.db, path, {
      replay_hash: createHash("sha256").update(bytes).digest("hex"),
    });
    const auth = { Authorization: `Bearer ${staff}` };
    const r = await request(app).post(`/replays/${id}/verify`).set(auth);
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("not_found");
    expect(JSON.stringify(r.body)).not.toMatch(/manipulad|checksum|corrupt/);
    // Igual que una batalla SIN replay: ni índice, ni segmento, ni crudo.
    for (const p of [`/replays/${id}/index`, `/replays/${id}/segment`, `/replays/${id}`]) {
      expect((await request(app).get(p).set(auth)).status, p).toBe(404);
    }
  }, 120000);

  it("batalla sin replay ⇒ 404; batalla inexistente ⇒ 404", async () => {
    const sinReplay = await insertBattle(h.db, null);
    const auth = { Authorization: `Bearer ${staff}` };
    expect((await request(app).post(`/replays/${sinReplay}/verify`).set(auth)).status).toBe(404);
    expect((await request(app).post(`/replays/00000000-0000-4000-8000-000000000000/verify`).set(auth)).status).toBe(
      404,
    );
  });
});
