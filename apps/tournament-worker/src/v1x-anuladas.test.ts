/**
 * Equipo G · RESULTADOS ANULADOS, los casos que salieron al revisar la unión (docs/testing/v1x-aceptacion.md).
 * Un resultado anulado sale de la clasificación de todos los torneos y el campeón guardado no se cambia solo: se avisa.
 *
 * Esa regla llega con las temporadas (039) y las reglas de torneo (040). Sin ellas rige la de la V1, que cuenta la anulada
 * (`V1_ANULADA` en v1-compat.test.ts), y estos casos salen SALTADOS.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Express } from "express";
import type { Knex } from "knex";
import request from "supertest";
import { createApp } from "../../api/src/app.js";
import { MIGRATIONS } from "../../api/src/db/migrations.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "../../api/src/db/seeds/dev.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { handleProcessResult } from "./results.js";
import { handleGenerateSchedule } from "./scheduler.js";
import { handleUpdateStandings, revertOfficialBattle } from "./standings.js";
import { createPublishedBot } from "./testing/fixtures.js";

const integrated = ["039", "040"].every((n) => MIGRATIONS.some((m) => m.name.startsWith(n)));

describe.skipIf(!integrated)("resultados anulados (necesita las migraciones 039 y 040)", () => {
  let h: TestDbHandle;
  let app: Express;
  let worker: Knex;
  let organizer: string;
  let n = 0;

  beforeAll(async () => {
    h = await startTestDb();
    await seedDev(h.db);
    worker = await h.as("s9_worker");
    app = createApp({ db: await h.as("s9_api") });
    organizer = await tokenFor(h.db, DEV_USERS.organizer);
  }, 180_000);
  afterAll(async () => {
    await h?.stop();
  });

  const post = async (path: string, body: object) => {
    const r = await request(app).post(path).set("Authorization", `Bearer ${organizer}`).send(body);
    expect([path, r.status < 300 ? "bien" : r.body]).toEqual([path, "bien"]);
    return r.body;
  };
  /** Torneo con el calendario generado. Los bots entran en orden: el primero es el cabeza de serie. */
  async function open(format: string, size: number, roundsPerPairing = 1): Promise<string> {
    const name = `anuladas-${++n}`;
    const body = { name, format, mode: "deathmatch", rulesetId: DEFAULT_RULESET_ID, roundsPerPairing };
    const { id } = await post("/tournaments", body);
    for (let i = 0; i < size; i++) {
      const { botId } = await createPublishedBot(h.db, `${name}-${i}`);
      const at = new Date(1e12 + i);
      await h
        .db("entries")
        .insert({ tournament_id: id, bot_id: botId, version: 1, loadout_revision: 1, created_at: at });
    }
    await post(`/tournaments/${id}/actions/close-entries`, {});
    const job = await h
      .db("jobs")
      .where({ dedupe_key: `generate_schedule:${id}` })
      .first();
    await handleGenerateSchedule(job, { db: worker, workerId: "g" });
    return id;
  }
  async function finish(id: string, winner: "A" | "B") {
    const score = winner === "A" ? { A: 2, B: 0 } : { A: 0, B: 2 };
    const result = JSON.stringify({ winner, score, endReason: "completed", disqualified: [] });
    await h.db("battles").where({ id }).update({ status: "finished", finished_at: h.db.fn.now(), result });
    const outcome = h.db.raw("CASE WHEN team = ? THEN 'win' ELSE 'loss' END", [winner]);
    await h.db("participants").where({ battle_id: id }).update({ outcome });
    const ctx = { db: worker, workerId: "g" };
    await handleProcessResult({ payload: { battleId: id } } as never, ctx);
    for (const job of await h.db("jobs").where({ kind: "update_standings", status: "queued" })) {
      await handleUpdateStandings(job, ctx);
      await h.db("jobs").where({ id: job.id }).update({ status: "done" });
    }
  }
  /** Gana siempre el local. */
  async function playAll(id: string) {
    for (;;) {
      const open = await h.db("battles").where({ tournament_id: id, status: "scheduled" }).orderBy("game_index");
      if (open.length === 0) return;
      for (const b of open) await finish(b.id, b.game_index % 2 === 1 ? "A" : "B");
    }
  }
  const champion = async (id: string) => (await h.db("tournaments").where({ id }).first()).champion_bot_id;
  const annulFinal = async (id: string, match: object) => {
    const { id: matchId } = await h
      .db("matches")
      .where({ tournament_id: id, ...match })
      .first();
    const [battle] = await h.db("battles").where({ match_id: matchId });
    expect(await revertOfficialBattle(h.db, battle.id)).toBe("reverted");
  };
  const differs = async (id: string) =>
    (await request(app).get(`/tournaments/${id}/points-table`)).body.championDiffers;

  it("[V1X_ANULADA_SIMPLE] anulada la final de una eliminatoria, se avisa de que el campeón ya no sale de la tabla", async () => {
    const id = await open("single_elimination", 4);
    await playAll(id);
    const crowned = await champion(id);
    expect(crowned).not.toBeNull();
    expect(await differs(id)).toBe(false);
    await annulFinal(id, { final: true });
    expect(await differs(id)).toBe(true);
    expect(await champion(id)).toBe(crowned);
  });

  it("[V1X_ANULADA_DOBLE] P2-1 · lo mismo en doble eliminación, cuando la segunda final no llegó a jugarse", async () => {
    const id = await open("double_elimination", 4);
    await playAll(id);
    const crowned = await champion(id);
    expect(crowned).not.toBeNull();
    const second = await h.db("matches").where({ tournament_id: id, slot: "GF2" }).first();
    expect(await h.db("battles").where({ match_id: second.id })).toEqual([]);
    expect(await differs(id)).toBe(false);
    await annulFinal(id, { slot: "GF" });
    expect(await differs(id)).toBe(true);
    expect(await champion(id)).toBe(crowned);
  });

  it("[V1X_ANULADA_SERIE] P3-3 · anulado un juego con la serie abierta, decide el que queda", async () => {
    const id = await open("round_robin", 2, 2);
    const [first, second] = await h.db("battles").where({ tournament_id: id }).orderBy("game_index");
    await finish(first.id, "A");
    expect(await revertOfficialBattle(h.db, first.id)).toBe("reverted");
    // Con el lado cambiado, el bando A del segundo juego es el visitante. Contando la anulada sería empate a uno.
    await finish(second.id, "A");
    const visitor = await h.db("participants").where({ battle_id: second.id, team: "A" }).first("bot_id");
    const match = await h.db("matches").where({ tournament_id: id }).first();
    expect(match.winner_bot_id).toBe(visitor.bot_id);
    expect(await champion(id)).toBe(visitor.bot_id);
  });
});
