/**
 * Lote C · Migración 036_build_worker_heartbeat contra PostgreSQL REAL:
 *  [MIG036_APLICADA]     el CHECK admite los dos workers y sigue cerrado; no toca la fila que ya hubiera;
 *  [MIG036_CODIGO_ANTERIOR] el latido del worker de torneos se escribe igual con y sin ella: volver al código anterior
 *                        no obliga a deshacerla;
 *  [MIG036_SIN_ELLA]     un worker de builds nuevo sin la migración no falla: lo registra una vez y sigue;
 *  [MIG036_VUELTA_ATRAS] rollback por nombre (borra sólo el latido del worker de builds) y se reaplica.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { BUILD_WORKER_HEARTBEAT_NAME, makeDbHeartbeat } from "../../../tournament-worker/src/service-heartbeat.js";
import { NAMED_ROLLBACK_ALLOWED, NAMED_ROLLBACK_DEPENDENTS, migrateNamed, rollbackNamed } from "./migrations.js";

let h: TestDbHandle;
const NAME = "036_build_worker_heartbeat";
const services = async () => (await h.db("service_heartbeats").orderBy("service")).map((r) => r.service);

beforeAll(async () => {
  h = await startTestDb();
}, 120_000);
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  await h.db("service_heartbeats").delete();
});

describe("migración 036_build_worker_heartbeat", () => {
  it("[MIG036_APLICADA] admite los dos workers y sigue cerrado", async () => {
    for (const service of ["tournament-worker", "bot-build-worker"]) {
      const result = await h
        .db("service_heartbeats")
        .insert({ service })
        .then(
          () => "admitido",
          (e: { code?: string }) => e.code,
        );
      expect(result, service).toBe("admitido");
    }
    await expect(h.db("service_heartbeats").insert({ service: "otro" })).rejects.toThrow(
      /service_heartbeats_service_check/,
    );
    expect(await services()).toEqual(["bot-build-worker", "tournament-worker"]);
  });

  it("[MIG036_VUELTA_ATRAS][MIG036_SIN_ELLA][MIG036_CODIGO_ANTERIOR] se revierte, se convive sin ella y se reaplica", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    expect(NAMED_ROLLBACK_DEPENDENTS["033_service_heartbeats"]).toEqual([NAME]);
    const logs: [string, unknown][] = [];
    const buildBeat = makeDbHeartbeat({
      db: h.db,
      service: BUILD_WORKER_HEARTBEAT_NAME,
      commit: "abc1234",
      log: (m, extra) => logs.push([m, extra?.code]),
    });
    const oldBeat = makeDbHeartbeat({ db: h.db, commit: "abc1234" });
    expect(await buildBeat()).toBe(true);
    expect(await oldBeat()).toBe(true);

    await rollbackNamed(h.db, NAME);
    expect(await services()).toEqual(["tournament-worker"]);
    expect(await buildBeat()).toBe(false);
    expect(await buildBeat()).toBe(false);
    expect(logs).toEqual([["service_heartbeat_error", "23514"]]);
    expect(await oldBeat()).toBe(true);

    await migrateNamed(h.db, NAME);
    expect(await services()).toEqual(["tournament-worker"]);
    expect(await buildBeat()).toBe(true);
    expect(logs.at(-1)![0]).toBe("service_heartbeat_restored");
    expect(await oldBeat()).toBe(true);
    expect(await services()).toEqual(["bot-build-worker", "tournament-worker"]);
  });
});
