/**
 * W-07 · Una comprobación de integridad a la vez por proceso: la segunda recibe 429 `verify_busy`, y el hueco sigue
 * ocupado hasta que la primera acaba DE VERDAD, aunque su cliente se haya ido o la comprobación falle.
 */
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ started: 0, finish: [] as ((fail?: boolean) => void)[] }));
vi.mock("./replay-s9r.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./replay-s9r.js")>()),
  verifyRecipe: () =>
    new Promise((resolve, reject) => {
      gate.started++;
      gate.finish.push((fail) => (fail ? reject(new Error("falló")) : resolve({ matches: true, valid: true })));
    }),
}));

import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";

let h: TestDbHandle;
let server: Server;
let url: string;
let headers: Record<string, string>;
const verify = () => fetch(url, { method: "POST", headers });
const started = (n: number) => vi.waitFor(() => expect(gate.started).toBe(n), { timeout: 10_000 });

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  const [battle] = await h
    .db("battles")
    .insert({
      status: "finished",
      official: true,
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      map_id: "mvp-arena-01",
      map_version: 1,
      seed: "hueco",
      replay_ref: "/no/se/abre.s9r",
    })
    .returning("id");
  server = createServer(createApp({ db: h.db, anonQuota: { max: 1000, windowMs: 3_600_000 } }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/replays/${battle.id}/verify`;
  headers = { Authorization: `Bearer ${await tokenFor(h.db, DEV_USERS.admin)}` };
}, 180_000);
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await h.stop();
});

it("VERIFY_SLOT la segunda recibe 429 aunque el primer cliente se haya ido, y al acabar se libera", async () => {
  const gone = httpRequest(url, { method: "POST", headers });
  gone.on("error", () => {});
  gone.end();
  await started(1);
  gone.destroy();
  await new Promise((r) => setTimeout(r, 100));
  const busy = await verify();
  expect([busy.status, ((await busy.json()) as { error: string }).error]).toEqual([429, "verify_busy"]);
  expect(gate.started).toBe(1);

  gate.finish[0]();
  await new Promise((r) => setTimeout(r, 50));
  const failing = verify();
  await started(2);
  gate.finish[1](true);
  expect((await failing).status).toBe(500);

  // Un fallo también libera el hueco.
  const last = verify();
  await started(3);
  gate.finish[2]();
  expect((await last).status).toBe(200);
});
