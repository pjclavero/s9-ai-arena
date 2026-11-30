/**
 * V1 REPLAYS · PR-6 · Limpieza manual desde la API (`POST /admin/replays/cleanup`) contra PostgreSQL REAL:
 * dry-run sin efectos, `confirmToken` HMAC de 10 min y un solo uso, reautenticación fuerte (D-OP-44),
 * revalidación de cada elemento, política cambiada, tope por pasada, overrides, validación cruzada de las claves
 * del janitor y estado del janitor. Cada test nombra su mutante (scripts/replay-pr6-mutants.mjs).
 */
import { opaqueOwner } from "../../replay-service/src/janitor-owner.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEV_PASSWORD, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { enable2faFor, freshTotp } from "./testing/totp-codes.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";

const DAY = 86_400_000;
const SHA = "d".repeat(64);
let h: TestDbHandle;
let app: Express;
let admin: string;
let moderator: string;
let clock: Date;
const made: string[] = [];

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    adminConfirmLimiter: { hit: () => true },
    replayCleanup: { now: () => clock, secret: () => Buffer.alloc(32, 7) },
  });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  moderator = await tokenFor(h.db, DEV_USERS.moderator);
}, 180_000);

afterAll(async () => {
  await h.stop();
});

beforeEach(async () => {
  clock = new Date();
  await h.db("replay_artifacts").del();
  if (made.length) await h.db("battles").whereIn("id", made.splice(0)).del();
  await h.db("system_settings").where("key", "like", "replays.%").del();
  await set("replays.janitor.max_fraction_per_run", 0.5);
});

async function set(key: string, value: unknown): Promise<void> {
  await h
    .db("system_settings")
    .insert({ key, value: JSON.stringify(value), version: 1 })
    .onConflict("key")
    .merge({ value: JSON.stringify(value) });
}

async function replay(o: { daysAgo: number; status?: string; cls?: string; protected?: boolean }): Promise<string> {
  const [b] = await h
    .db("battles")
    .insert({
      status: o.status ?? "finished",
      official: false,
      mode: "deathmatch",
      map_id: "mvp-arena-01",
      map_version: 1,
    })
    .returning("id");
  made.push(b.id);
  await h.db("replay_artifacts").insert({
    battle_id: b.id,
    class: o.cls ?? "practice",
    protected: o.protected ?? false,
    attempt: 1,
    owner: "t",
    recipe_path: `/data/replays/${b.id}.1.s9r`,
    recipe_sha256: SHA,
    recipe_bytes: 1000,
    view_path: `/data/replays/${b.id}.1.s9v`,
    view_sha256: SHA,
    view_bytes: 500,
    chain_hash: "c",
    ticks: 60,
    stats_state: "ready",
    created_at: new Date(clock.getTime() - o.daysAgo * DAY),
  });
  await h
    .db("battles")
    .where({ id: b.id })
    .update({ replay_ref: `/data/replays/${b.id}.1.s9r`, replay_hash: SHA });
  return b.id as string;
}

const post = (body: unknown, token = admin) =>
  request(app)
    .post("/admin/replays/cleanup")
    .set("Authorization", `Bearer ${token}`)
    .send(body as object);
const state = async (id: string) => (await h.db("replay_artifacts").where({ battle_id: id }).first()).state as string;

describe("PR-6 · limpieza manual (dry-run + confirmToken + reautenticación)", () => {
  it("[C1-dry-run] simula sin cambiar nada: recuento, bytes, desglose, lista paginada y token", async () => {
    const a = await replay({ daysAgo: 40 });
    const b = await replay({ daysAgo: 35 });
    const keep = await replay({ daysAgo: 5 });
    const prot = await replay({ daysAgo: 400, protected: true });
    const r = await post({ mode: "dry_run", limit: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.total).toBe(2);
    expect(r.body.bytes).toBe(3000);
    expect(r.body.byClass.practice).toEqual({ count: 2, bytes: 3000 });
    expect(r.body.blocked).toBe(false);
    expect(r.body.items.map((i: { battleId: string }) => i.battleId)).toEqual([a]); // más antiguo primero
    expect(typeof r.body.confirmToken).toBe("string");
    const page2 = await request(app)
      .get(`/admin/replays/cleanup/plans/${r.body.planId}/items`)
      .query({ cursor: r.body.nextCursor, limit: 5 })
      .set("Authorization", `Bearer ${admin}`);
    expect(page2.status).toBe(200);
    expect(page2.body.items.map((i: { battleId: string }) => i.battleId)).toEqual([b]);
    for (const id of [a, b, keep, prot]) expect(await state(id)).toBe("published");
    const aud = await h
      .db("audit_log")
      .where({ action: "replay.cleanup.dry_run", target: `replay-cleanup-plan:${r.body.planId}` });
    expect(aud).toHaveLength(1);
  });

  it("[C2-run] con token y reautenticación: a la papelera, replay_ref fuera, auditoría y un solo uso", async () => {
    const a = await replay({ daysAgo: 40 });
    const keep = await replay({ daysAgo: 5 });
    const dry = await post({ mode: "dry_run" });
    const run = await post({ mode: "run", confirmToken: dry.body.confirmToken, password: DEV_PASSWORD });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect(run.body.trashed).toBe(1);
    expect(run.body.janitorEnabled).toBe(false);
    expect(run.body.physicalCleanup).toBe("deferred_until_enabled");
    expect(await state(a)).toBe("trashed");
    expect(await state(keep)).toBe("published");
    expect((await h.db("battles").where({ id: a }).first()).replay_ref).toBeNull();
    const del = await h.db("audit_log").where({ action: "replay.retention.deleted", target: `battle:${a}` });
    expect(del).toHaveLength(1);
    expect(del[0].detail).toMatchObject({ trigger: "manual", planId: dry.body.planId });
    expect(
      await h.db("audit_log").where({ action: "replay.cleanup.run", target: `replay-cleanup-plan:${dry.body.planId}` }),
    ).toHaveLength(1);
    // Un solo uso.
    const again = await post({ mode: "run", confirmToken: dry.body.confirmToken, password: DEV_PASSWORD });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("confirmation_token_invalid");
  });

  it("[C3-reauth] sin contraseña, o con una errónea, 401 y nada cambia; un moderador, 403", async () => {
    const a = await replay({ daysAgo: 40 });
    const dry = await post({ mode: "dry_run" });
    expect((await post({ mode: "run", confirmToken: dry.body.confirmToken })).status).toBe(401);
    expect((await post({ mode: "run", confirmToken: dry.body.confirmToken, password: "mala" })).status).toBe(401);
    expect((await post({ mode: "dry_run" }, moderator)).status).toBe(403);
    expect(await state(a)).toBe("published");
    // El token sigue sin usar: con la contraseña correcta funciona.
    expect((await post({ mode: "run", confirmToken: dry.body.confirmToken, password: DEV_PASSWORD })).status).toBe(200);
  });

  it("[C4-token-caducado] pasados 10 minutos el token caduca (409) y nada cambia", async () => {
    const a = await replay({ daysAgo: 40 });
    const dry = await post({ mode: "dry_run" });
    clock = new Date(clock.getTime() + 10 * 60_000 + 1);
    const r = await post({ mode: "run", confirmToken: dry.body.confirmToken, password: DEV_PASSWORD });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("confirmation_expired");
    expect(await state(a)).toBe("published");
  });

  it("[C5-token-manipulado] un token alterado (cuerpo o firma) es 409 y nada cambia", async () => {
    const a = await replay({ daysAgo: 40 });
    const dry = await post({ mode: "dry_run" });
    const [body, mac] = String(dry.body.confirmToken).split(".");
    const payload = JSON.parse(Buffer.from(body!, "base64url").toString("utf8"));
    payload.e = payload.e + 3_600_000; // alargar la caducidad
    const forged = `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${mac}`;
    const flipped = `${body}.${mac!.slice(0, -2)}${mac!.slice(-2) === "AA" ? "AB" : "AA"}`;
    for (const t of [forged, flipped, "basura", `${body}.`]) {
      const r = await post({ mode: "run", confirmToken: t, password: DEV_PASSWORD });
      expect(r.status, t).toBe(409);
      expect(r.body.error).toBe("confirmation_token_invalid");
    }
    expect(await state(a)).toBe("published");
  });

  it("[C6-lista-cambiada] entre dry-run y run: lo que dejó de ser elegible no se toca; una lista alterada en BD es 409", async () => {
    const a = await replay({ daysAgo: 40 });
    const b = await replay({ daysAgo: 41 });
    const c = await replay({ daysAgo: 42 });
    await replay({ daysAgo: 1 });
    await replay({ daysAgo: 1 });
    await replay({ daysAgo: 1 });
    const dry = await post({ mode: "dry_run" });
    expect(dry.body.total).toBe(3);
    // Entre medias: uno se protege y otro vuelve a jugarse (batalla en curso); aparece un candidato nuevo.
    await h.db("replay_artifacts").where({ battle_id: b }).update({ protected: true });
    await h.db("battles").where({ id: c }).update({ status: "running" });
    const late = await replay({ daysAgo: 50 });
    const r = await post({ mode: "run", confirmToken: dry.body.confirmToken, password: DEV_PASSWORD });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.trashed).toBe(1);
    expect(r.body.skipped).toEqual(
      expect.arrayContaining([
        { battleId: b, reason: "protected" },
        { battleId: c, reason: "battle_active" },
      ]),
    );
    expect(await state(a)).toBe("trashed");
    for (const id of [b, c, late]) expect(await state(id)).toBe("published"); // el nuevo NO estaba en la lista
    // Lista ALTERADA en la BD después de firmar: el hash no casa ⇒ 409.
    const d2 = await post({ mode: "dry_run" });
    await h
      .db("replay_cleanup_plans")
      .where({ id: d2.body.planId })
      .update({ battle_ids: JSON.stringify([b]) });
    const t = await post({ mode: "run", confirmToken: d2.body.confirmToken, password: DEV_PASSWORD });
    expect(t.status).toBe(409);
    expect(t.body.error).toBe("confirmation_token_invalid");
    expect(await state(late)).toBe("published");
  });

  it("[C7-politica-cambiada] cambiar la retención tras el dry-run invalida el token (409 policy_changed)", async () => {
    const a = await replay({ daysAgo: 40 });
    const dry = await post({ mode: "dry_run" });
    await set("replays.retention.practice_days", 60);
    const r = await post({ mode: "run", confirmToken: dry.body.confirmToken, password: DEV_PASSWORD });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("policy_changed");
    expect(await state(a)).toBe("published");
  });

  it("[C14-papelera-firmada] cambiar trash_days tras el dry-run invalida el token (la reversibilidad es parte de lo firmado)", async () => {
    await set("replays.retention.trash_days", 7);
    const a = await replay({ daysAgo: 40 });
    const dry = await post({ mode: "dry_run" });
    expect(dry.body.policy.trashDays).toBe(7);
    await set("replays.retention.trash_days", 0);
    const r = await post({ mode: "run", confirmToken: dry.body.confirmToken, password: DEV_PASSWORD });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("policy_changed");
    expect(await state(a)).toBe("published");
  });

  it("[C8-overrides] la simulación con valores propuestos no es ejecutable y valida los valores", async () => {
    const a = await replay({ daysAgo: 20 });
    await replay({ daysAgo: 1 });
    const prev = await post({ mode: "dry_run", overrides: { "replays.retention.practice_days": 10 } });
    expect(prev.status).toBe(200);
    expect(prev.body.total).toBe(1);
    expect(prev.body.usesOverrides).toBe(true);
    expect(prev.body.confirmToken).toBeNull();
    expect((await post({ mode: "dry_run", overrides: { "replays.retention.practice_days": 0 } })).status).toBe(400);
    expect((await post({ mode: "dry_run", overrides: { "replays.retention.official_days": 10 } })).status).toBe(400);
    expect((await post({ mode: "dry_run", overrides: { "replays.quota.max_bytes": 1 } })).status).toBe(400);
    expect(await state(a)).toBe("published");
  });

  it("[C9-bloqueado] si el plan supera el tope por pasada se informa y no trae token", async () => {
    await set("replays.janitor.max_deletes_per_run", 1);
    await replay({ daysAgo: 40 });
    await replay({ daysAgo: 41 });
    const dry = await post({ mode: "dry_run" });
    expect(dry.body.blocked).toBe(true);
    expect(dry.body.cap).toBe(1);
    expect(dry.body.confirmToken).toBeNull();
  });
});

describe("PR-6 · claves del janitor y estado", () => {
  it("[C11-validacion-cruzada] official_days 1-29 es 400 y no se guarda; 0 y 30 sí", async () => {
    const patch = (value: number, expectedVersion: number) =>
      request(app)
        .patch("/admin/settings")
        .set("Authorization", `Bearer ${admin}`)
        .send({
          changes: [{ key: "replays.retention.official_days", value, expectedVersion }],
          password: DEV_PASSWORD,
        });
    const bad = await patch(10, 0);
    expect(bad.status, JSON.stringify(bad.body)).toBe(400);
    expect(await h.db("system_settings").where({ key: "replays.retention.official_days" }).first()).toBeUndefined();
    expect((await patch(30, 0)).status).toBe(200);
    expect((await patch(0, 1)).status).toBe(200);
    // Una clave del janitor fuera de rango también es 400 (registro).
    const r = await request(app)
      .patch("/admin/settings")
      .set("Authorization", `Bearer ${admin}`)
      .send({
        changes: [{ key: "replays.janitor.interval_minutes", value: 1, expectedVersion: 0 }],
        password: DEV_PASSWORD,
      });
    expect(r.status).toBe(400);
  });

  it("[C13-ajustes-sensibles] cambiar una clave del janitor sin reautenticación es 401 y no se guarda (D-OP-44)", async () => {
    const patch = (body: Record<string, unknown>) =>
      request(app).patch("/admin/settings").set("Authorization", `Bearer ${admin}`).send(body);
    const on = { changes: [{ key: "replays.janitor.enabled", value: true, expectedVersion: 0 }] };
    expect((await patch(on)).status).toBe(401);
    expect((await patch({ ...on, password: "mala" })).status).toBe(401);
    expect(await h.db("system_settings").where({ key: "replays.janitor.enabled" }).first()).toBeUndefined();
    // Mezclada con una clave normal: también exige la reautenticación (todo o nada).
    const mixed = {
      changes: [
        { key: "replays.quota.max_bytes", value: 10 * 1024 ** 3, expectedVersion: 0 },
        { key: "replays.retention.trash_days", value: 0, expectedVersion: 0 },
      ],
    };
    expect((await patch(mixed)).status).toBe(401);
    expect(await h.db("system_settings").where({ key: "replays.quota.max_bytes" }).first()).toBeUndefined();
    // Con contraseña se guarda y la auditoría lo dice.
    const ok = await patch({ ...on, password: DEV_PASSWORD });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const aud = await h
      .db("audit_log")
      .where({ action: "settings.system.update", target: "setting:replays.janitor.enabled" })
      .orderBy("id", "desc")
      .first();
    expect(aud.detail).toMatchObject({ sensitive: true, reauth: true, after: true });
    // Una clave NO sensible sigue sin pedir reautenticación; el listado marca las sensibles.
    expect(
      (await patch({ changes: [{ key: "replays.quota.max_bytes", value: 10 * 1024 ** 3, expectedVersion: 0 }] }))
        .status,
    ).toBe(200);
    const list = await request(app).get("/admin/settings").set("Authorization", `Bearer ${admin}`);
    const byKey = new Map(list.body.settings.map((x: { key: string; sensitive: boolean }) => [x.key, x.sensitive]));
    expect(byKey.get("replays.janitor.enabled")).toBe(true);
    expect(byKey.get("replays.quota.max_bytes")).toBe(false);
  });

  it("[C12-estado] el estado del janitor muestra la configuración, los procesos y las últimas pasadas", async () => {
    await set("replays.janitor.enabled", true);
    await h
      .db("replay_janitor_state")
      .insert({ owner: "replay-service:test", last_outcome: "ok", next_run_at: clock, enabled: true })
      .onConflict("owner")
      .merge();
    await h.db("audit_log").insert({
      action: "replay.retention.run",
      target: "replay-janitor",
      detail: JSON.stringify({ outcome: "ok", purged: 0 }),
    });
    const r = await request(app).get("/admin/replays/janitor").set("Authorization", `Bearer ${admin}`);
    expect(r.status).toBe(200);
    expect(r.body.enabled).toBe(true);
    expect(r.body.intervalMinutes).toBe(60);
    // R361 · el `owner` se publica opaco (una fila antigua sin ese formato sale como su hash).
    expect(
      r.body.instances.find((i: { owner: string }) => i.owner === opaqueOwner("replay-service:test")),
    ).toMatchObject({
      lastOutcome: "ok",
    });
    expect(r.body.lastRuns[0]).toMatchObject({ outcome: "ok" });
    expect((await request(app).get("/admin/replays/janitor").set("Authorization", `Bearer ${moderator}`)).status).toBe(
      403,
    );
  });
});

// VA AL FINAL: activa la 2FA del admin de desarrollo (los tests anteriores se reautentican sólo con contraseña).
describe("PR-6 · reautenticación con 2FA (#351: TOTP de un solo uso)", () => {
  it("[C15-ajustes-2fa] con 2FA, una clave sensible exige TOTP; repetir el mismo código es 401 totp_code_reused", async () => {
    const en = await enable2faFor(app, admin, DEV_PASSWORD);
    expect(en.status, JSON.stringify(en.body)).toBe(200);
    const patch = (body: Record<string, unknown>) =>
      request(app).patch("/admin/settings").set("Authorization", `Bearer ${admin}`).send(body);
    const on = (v: number) => ({ changes: [{ key: "replays.janitor.enabled", value: true, expectedVersion: v }] });
    expect((await patch({ ...on(0), password: DEV_PASSWORD })).status).toBe(401); // falta el TOTP
    const code = await freshTotp(en.body.secret);
    const ok = await patch({ ...on(0), password: DEV_PASSWORD, totp: code });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const again = await patch({ ...on(1), password: DEV_PASSWORD, totp: code });
    expect(again.status).toBe(401);
    expect(again.body.error).toBe("totp_code_reused");
    // La limpieza manual usa la MISMA reautenticación: con un código nuevo funciona.
    const dry = await post({ mode: "dry_run" });
    const run = await post({
      mode: "run",
      confirmToken: dry.body.confirmToken,
      password: DEV_PASSWORD,
      totp: await freshTotp(en.body.secret),
    });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
  });
});
