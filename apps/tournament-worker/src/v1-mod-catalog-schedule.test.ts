/**
 * V1 MOD-WEB (REV362-7) · Un torneo creado desde la web llega sin `catalogVersion` y el worker lo CONGELA al generar el
 * calendario con el catálogo vigente. Ese vigente debe ser el último importado NO RETIRADO (regla única
 * `latestActiveCatalogVersion` de apps/api/src/services/catalog.ts): retirar un catálogo impide que lo usen los torneos
 * nuevos, también los de la web. Contra PostgreSQL REAL, la API real y el worker real.
 *
 * Mutantes en `scripts/mod-sessions-mutants.py` (N55 filtro de la función compartida, N57 uso en el worker).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { seedDev, DEV_USERS, DEFAULT_RULESET_ID } from "../../api/src/db/seeds/dev.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { createApp } from "../../api/src/app.js";
import { FakeBotManager } from "../../api/src/services/bot-manager.js";
import { TournamentWorker } from "./worker.js";
import { handleGenerateSchedule } from "./scheduler.js";
import { createBots, type TestBot } from "./testing/fixtures.js";

let h: TestDbHandle;
let app: Express;
let organizer: string;
let bots: TestBot[];
let n = 0;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, botManager: new FakeBotManager(h.db), anonQuota: { max: 10_000, windowMs: 3600_000 } });
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
  bots = await createBots(h.db, 4, "modcat");
}, 180_000);

afterAll(async () => {
  await h.stop();
});

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function drain(): Promise<void> {
  const w = new TournamentWorker({
    db: h.db,
    workerId: `modcat-${++n}`,
    kinds: ["generate_schedule"],
    handlers: { generate_schedule: handleGenerateSchedule },
  });
  for (let i = 0; i < 20; i++) {
    if ((await w.drain(100, new Date(Date.now() + 3600_000 * (i + 1)))) === 0) return;
  }
  throw new Error("la cola de calendarios no se vació");
}

/** Torneo round robin de 4 creado COMO LA WEB (sin catalogVersion) y cerrado: su `generate_schedule` queda en cola. */
async function closedWebTournament(): Promise<string> {
  const t = await request(app)
    .post("/tournaments")
    .set(auth(organizer))
    .send({ name: `modcat-${++n}`, format: "round_robin", mode: "deathmatch", rulesetId: DEFAULT_RULESET_ID });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  const tid = t.body.id as string;
  expect((await h.db("tournaments").where({ id: tid }).first()).catalog_version).toBeNull();
  for (const b of bots) {
    await h.db("entries").insert({
      tournament_id: tid,
      bot_id: b.botId,
      version: b.version,
      loadout_revision: b.loadoutRevision,
      frozen: false,
    });
  }
  const close = await request(app).post(`/tournaments/${tid}/actions/close-entries`).set(auth(organizer));
  expect(close.status, JSON.stringify(close.body)).toBe(200);
  return tid;
}

describe("V1 MOD-WEB · el calendario no congela un catálogo retirado (REV362-7)", () => {
  it("MOD_CAT_SCHEDULE_NO_RETIRADO: torneo sin catalogVersion + último importado RETIRADO ⇒ se congela con uno activo", async () => {
    // El último importado es una copia real del catálogo base, y está RETIRADO.
    await h.db("catalog_versions").insert({
      catalog_version: "modcat-ret@9",
      module_count: 0,
      imported_at: new Date(Date.now() + 60_000),
      retired_at: h.db.fn.now(),
    });
    await h.db.raw(
      `INSERT INTO module_definitions (catalog_version, module_id, module_version, category, definition, content_hash)
       SELECT 'modcat-ret@9', module_id, module_version, category, definition, content_hash
       FROM module_definitions WHERE catalog_version = 'mvp@1'`,
    );
    const tid = await closedWebTournament();
    await drain();
    const t = await h.db("tournaments").where({ id: tid }).first();
    expect(t.state).toBe("running"); // el calendario se generó
    expect(t.catalog_version).not.toBe("modcat-ret@9");
    const frozen = await h.db("catalog_versions").where({ catalog_version: t.catalog_version }).first();
    expect(frozen).toBeTruthy();
    expect(frozen.retired_at).toBeNull();
  });
});
