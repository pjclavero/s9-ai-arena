/**
 * V1 ADM-7 · `cli.ts reset-v1` (último recurso): el MISMO reset con las MISMAS precondiciones que la web, contra
 * PostgreSQL REAL y una BD de test efímera con datos sintéticos.
 *  [ADM7_CLI_PRECONDICIONES] sin mantenimiento o sin copia verificada ⇒ 2 sin tocar nada;
 *  [ADM7_CLI_HUELLA]         apply sin huella del plan en el entorno, o con otra, ⇒ 2 sin tocar nada;
 *  [ADM7_CLI_APPLY]          con la huella del dry-run ⇒ 0, borra lo competitivo; la segunda vez ⇒ 3.
 * Mutantes en scripts/adm7-mutants.py.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev } from "./db/seeds/dev.js";
import { resetCli } from "./services/v1-reset.js";
import { AUDIT_ACTION } from "./services/competitive-reset.js";

let h: TestDbHandle;
const countOf = async (t: string) => Number((await h.db.raw(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n);

async function run(argv: string[], env: Record<string, string> = {}) {
  const lines: string[] = [];
  const code = await resetCli(await h.as("s9_api"), argv, env, (l) => lines.push(l));
  return { code, out: lines.join("\n") };
}

async function op(kind: string, params: object, result: object) {
  const [r] = await h
    .db("admin_operations")
    .insert({ kind, status: "pending", params: JSON.stringify(params) })
    .returning("id");
  await h
    .db("admin_operations")
    .where({ id: r.id })
    .update({
      status: "running",
      lease_owner: "backup-executor:test:1",
      lease_expires_at: h.db.raw("now() + interval '5 minutes'"),
      attempts: 1,
      started_at: h.db.fn.now(),
    });
  await h
    .db("admin_operations")
    .where({ id: r.id })
    .update({ status: "done", result: JSON.stringify(result), finished_at: h.db.fn.now(), lease_expires_at: null });
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  const rs = await h.db("rulesets").first("id");
  const mv = await h.db("map_versions").first("map_id", "version");
  await h.db("battles").insert({
    id: randomUUID(),
    mode: "deathmatch",
    ruleset_id: rs.id,
    map_id: mv.map_id,
    map_version: mv.version,
    status: "finished",
  });
}, 180_000);
afterAll(async () => {
  await h.stop();
});

describe("ADM-7 · cli.ts reset-v1", () => {
  it("[ADM7_CLI_PRECONDICIONES] sin mantenimiento o sin copia verificada ⇒ 2 sin tocar nada", async () => {
    expect((await run([])).code).toBe(2);
    const a = await run(["dry-run"]);
    expect(a.code).toBe(2);
    expect(a.out).toMatch(/PRECONDICIÓN maintenance_required/);
    await h.db("maintenance_state").update({
      active: true,
      reason: "manual",
      message: "cli",
      started_at: h.db.fn.now(),
      expires_at: h.db.raw("now() + interval '1 hour'"),
    });
    const b = await run(["apply"], { S9_RESET_CONFIRM: "s9rp-x" });
    expect(b.code).toBe(2);
    expect(b.out).toMatch(/PRECONDICIÓN verified_backup_required/);
    expect(await countOf("battles")).toBe(1);
  });

  it("[ADM7_CLI_HUELLA] apply sin la huella del plan en el entorno, o con otra, ⇒ 2 sin tocar nada", async () => {
    const snap = "e5".repeat(32);
    await op("backup.run", {}, { exitCode: 0, outcome: "success", snapshotId: snap });
    await op(
      "backup.verify",
      { snapshotId: snap, readDataPercent: 5 },
      { check: "ok", manifest: "ok", snapshotId: snap },
    );
    const dry = await run(["dry-run"]);
    expect(dry.code, dry.out).toBe(0);
    for (const env of [{}, { S9_RESET_CONFIRM: "s9rp-00000000000000000000000000000000" }]) {
      const r = await run(["apply"], env);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/CONFIRM_MISSING/);
    }
    expect(await countOf("battles")).toBe(1);
    expect(await h.db("audit_log").where({ action: AUDIT_ACTION })).toHaveLength(0);
  });

  it("[ADM7_CLI_APPLY] con la huella del dry-run ⇒ 0 y borra; la segunda vez ⇒ 3", async () => {
    const dry = await run(["dry-run"]);
    const fp = /"planFingerprint":"(s9rp-[0-9a-f]{32})"/.exec(dry.out)![1]!;
    const users = await countOf("users");
    const r = await run(["apply"], { S9_RESET_CONFIRM: fp });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/"status":"APPLIED"/);
    expect(await countOf("battles")).toBe(0);
    expect(await countOf("users")).toBe(users);
    const mark = await h.db("audit_log").where({ action: AUDIT_ACTION }).first();
    expect(mark.detail.via).toBe("cli");
    expect((await run(["dry-run"])).code).toBe(3);
  });
});
