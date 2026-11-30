/**
 * V1 ADM-7 · Modo mantenimiento manual (motivo, duración máxima, caducidad automática) y reset previo a V1 desde la
 * web como operación IRREVERSIBLE del marco admin_operations, con UN admin, contra PostgreSQL REAL y la API real.
 * La EJECUCIÓN es sobre una BD de test efímera con datos sintéticos (nunca datos reales).
 *
 * Cada caso lleva su mutante en scripts/adm7-mutants.py (ROJO con él, VERDE en la base). El orden importa: el reset
 * se aplica UNA sola vez, en el último caso de su bloque.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS, DEV_PASSWORD } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { SlidingWindowLimiter } from "./middleware/rate-limit.js";
import { AUDIT_ACTION } from "./services/competitive-reset.js";

let h: TestDbHandle;
let app: Express;
let admin: string;
let admin2: string;
let adminId: string;
let moderator: string;
let user: string;
let T1: string;
let BA1: string;
let SNAP = "d4".repeat(32);
const seenTokens: string[] = [];

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function setMaint(active: boolean) {
  await h.db("maintenance_state").update(
    active
      ? {
          active: true,
          reason: "manual",
          message: "ventana",
          started_by: adminId,
          started_at: h.db.fn.now(),
          expires_at: h.db.raw("now() + interval '1 hour'"),
          operation_id: null,
        }
      : {
          active: false,
          reason: null,
          operation_id: null,
          message: null,
          started_by: null,
          started_at: null,
          expires_at: null,
        },
  );
}

/** Deja en admin_operations una copia de ADM-6 (como la escribe el ejecutor) y, si se pide, su verificación. */
async function backup(opts: { verified?: boolean; outcome?: string; startedAgo?: string } = {}) {
  // Cada copia, su snapshot (como restic): una verificación sólo vale para el snapshot que verifica.
  SNAP = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  const [run] = await h.db("admin_operations").insert({ kind: "backup.run", status: "pending" }).returning("id");
  await h
    .db("admin_operations")
    .where({ id: run.id })
    .update({
      status: "running",
      lease_owner: "backup-executor:test:1",
      lease_expires_at: h.db.raw("now() + interval '5 minutes'"),
      attempts: 1,
      started_at: opts.startedAgo ? h.db.raw(`now() - interval '${opts.startedAgo}'`) : h.db.fn.now(),
    });
  await h
    .db("admin_operations")
    .where({ id: run.id })
    .update({
      status: "done",
      result: JSON.stringify({
        exitCode: 0,
        outcome: opts.outcome ?? "success",
        snapshotId: SNAP,
        shortId: SNAP.slice(0, 8),
      }),
      finished_at: h.db.fn.now(),
      lease_expires_at: null,
    });
  if (opts.verified === false) return;
  const [v] = await h
    .db("admin_operations")
    .insert({
      kind: "backup.verify",
      status: "pending",
      params: JSON.stringify({ readDataPercent: 5, snapshotId: SNAP }),
    })
    .returning("id");
  await h
    .db("admin_operations")
    .where({ id: v.id })
    .update({
      status: "running",
      lease_owner: "backup-executor:test:1",
      lease_expires_at: h.db.raw("now() + interval '5 minutes'"),
      attempts: 1,
      started_at: h.db.fn.now(),
    });
  await h
    .db("admin_operations")
    .where({ id: v.id })
    .update({
      status: "done",
      result: JSON.stringify({ check: "ok", manifest: "ok", readDataPercent: 5, snapshotId: SNAP }),
      finished_at: h.db.fn.now(),
      lease_expires_at: null,
    });
}

async function preview(token = admin) {
  const r = await request(app).post("/admin/maintenance/reset").set(auth(token)).send({});
  if (typeof r.body?.confirmToken === "string") seenTokens.push(r.body.confirmToken);
  return r;
}

function confirmBody(p: request.Response, o: Record<string, unknown> = {}) {
  return {
    confirmToken: p.body.confirmToken,
    phrase: p.body.confirmPhrase,
    fingerprint: p.body.operation.impact.planFingerprint,
    password: DEV_PASSWORD,
    ...o,
  };
}

const countOf = async (t: string) => Number((await h.db.raw(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n);

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
    adminUsersLimiter: new SlidingWindowLimiter(10_000, 60_000),
    adminConfirmLimiter: new SlidingWindowLimiter(10_000, 60_000),
  });
  const a = await h.db("users").where({ email: DEV_USERS.admin }).first();
  adminId = a.id;
  admin = await tokenFor(h.db, DEV_USERS.admin);
  moderator = await tokenFor(h.db, DEV_USERS.moderator);
  user = await tokenFor(h.db, DEV_USERS.user);
  // Un segundo admin con permisos idénticos (sólo para comprobar «el MISMO admin que hizo el dry-run»).
  const [a2] = await h
    .db("users")
    .insert({ email: "admin2@dev.arena.local", password_hash: a.password_hash, display_name: "dev-admin2" })
    .returning("id");
  await h.db("user_roles").insert({ user_id: a2.id, role: "admin" });
  admin2 = await tokenFor(h.db, "admin2@dev.arena.local");
  // Historial competitivo sintético: un torneo, una batalla terminada y su trabajo.
  const rs = await h.db("rulesets").first("id");
  const mv = await h.db("map_versions").first("map_id", "version");
  T1 = randomUUID();
  BA1 = randomUUID();
  await h.db("tournaments").insert({
    id: T1,
    name: "Torneo de prueba",
    format: "league",
    mode: "deathmatch",
    ruleset_id: rs.id,
    state: "finished",
    created_by: adminId,
  });
  await h.db("battles").insert({
    id: BA1,
    tournament_id: T1,
    mode: "deathmatch",
    ruleset_id: rs.id,
    map_id: mv.map_id,
    map_version: mv.version,
    status: "finished",
    replay_ref: `legacy/${BA1}.replay`,
  });
  await h.db("jobs").insert({ kind: "run_battle", status: "done", payload: JSON.stringify({ battleId: BA1 }) });
  await h.db("audit_log").insert({ actor_id: adminId, action: "battle.create", target: `battle:${BA1}` });
}, 180_000);

afterAll(async () => {
  await h.stop();
});

beforeEach(async () => {
  await h
    .db("admin_operations")
    .whereIn("status", ["awaiting_confirmation", "pending"])
    .update({ status: "cancelled", finished_at: h.db.fn.now() });
  await setMaint(false);
});

describe("ADM-7 · modo mantenimiento manual desde la web", () => {
  it("[ADM7_MANT_MOTIVO] entrar exige motivo y una duración dentro del máximo; se ve en el panel y en el aviso público", async () => {
    const put = (b: Record<string, unknown>) => request(app).put("/admin/maintenance").set(auth(admin)).send(b);
    expect((await put({ active: true, password: DEV_PASSWORD })).status).toBe(400);
    expect((await put({ active: true, password: DEV_PASSWORD, message: "corte", durationMinutes: 481 })).status).toBe(
      400,
    );
    expect((await put({ active: true, password: DEV_PASSWORD, message: "corte", durationMinutes: 2 })).status).toBe(
      400,
    );
    expect((await h.db("maintenance_state").first()).active).toBe(false);
    const on = await put({ active: true, password: DEV_PASSWORD, message: "Reset previo a V1", durationMinutes: 30 });
    expect(on.status).toBe(200);
    expect(on.body.changed).toBe(true);
    const exp = Date.parse(on.body.maintenance.expiresAt);
    expect(exp - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(exp - Date.now()).toBeLessThan(31 * 60_000);
    const pub = await request(app).get("/maintenance");
    expect(pub.body).toMatchObject({ active: true, reason: "manual", message: "Reset previo a V1" });
    expect(pub.body.expiresAt).toBe(on.body.maintenance.expiresAt);
    const panel = await request(app).get("/admin/maintenance/reset").set(auth(admin));
    expect(panel.status).toBe(200);
    expect(panel.body.maintenance).toMatchObject({ active: true, reason: "manual", expiresAt: pub.body.expiresAt });
    // Volver a entrar renueva motivo y caducidad (auditado como extend).
    const again = await put({ active: true, password: DEV_PASSWORD, message: "más tiempo", durationMinutes: 120 });
    expect(again.body).toMatchObject({ changed: false, extended: true });
    expect(Date.parse(again.body.maintenance.expiresAt) - Date.now()).toBeGreaterThan(119 * 60_000);
    const acts = (await h.db("audit_log").where({ target: "maintenance" }).orderBy("id")).slice(-2);
    expect(acts.map((x) => x.action)).toEqual(["maintenance.enter", "maintenance.extend"]);
    expect(acts[0].detail.durationMinutes).toBe(30);
  });

  it("[ADM7_MANT_CADUCA] el mantenimiento caduca SOLO: deja de bloquear al vencer y queda maintenance.expired", async () => {
    await setMaint(true);
    const w = () =>
      request(app)
        .post("/teams")
        .set(auth(user))
        .send({ name: `adm7-${randomUUID().slice(0, 8)}` });
    expect((await w()).status).toBe(503);
    await h.db("maintenance_state").update({
      started_at: h.db.raw("now() - interval '2 minutes'"),
      expires_at: h.db.raw("now() - interval '1 second'"),
    });
    // Vencido, sin que nadie lo haya cerrado todavía: ya no bloquea.
    expect((await h.db("maintenance_state").first()).active).toBe(true);
    expect((await w()).status).toBe(201);
    // El aviso público lo materializa (también el temporizador de la API).
    const pub = await request(app).get("/maintenance");
    expect(pub.body.active).toBe(false);
    const row = await h.db("maintenance_state").first();
    expect(row).toMatchObject({ active: false, reason: null, expires_at: null });
    const last = await h.db("audit_log").where({ target: "maintenance" }).orderBy("id", "desc").first();
    expect(last.action).toBe("maintenance.expired");
    expect(last.actor_id).toBeNull();
  });
});

describe("ADM-7 · reset previo a V1: permisos y precondiciones", () => {
  it("[ADM7_RESET_403] un no-admin no ve ni pide el reset (403)", async () => {
    for (const t of [moderator, user]) {
      expect((await request(app).get("/admin/maintenance/reset").set(auth(t))).status).toBe(403);
      expect((await request(app).post("/admin/maintenance/reset").set(auth(t)).send({})).status).toBe(403);
      expect(
        (
          await request(app)
            .post(`/admin/maintenance/reset/${randomUUID()}/confirm`)
            .set(auth(t))
            .send({ password: DEV_PASSWORD })
        ).status,
      ).toBe(403);
    }
  });

  it("[ADM7_RESET_SIN_MANT] sin modo mantenimiento (o caducado) se rechaza y no se crea orden", async () => {
    await backup();
    const r = await preview();
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("reset_preconditions");
    expect(r.body.failures.map((f: { code: string }) => f.code)).toContain("maintenance_required");
    await setMaint(true);
    await h.db("maintenance_state").update({
      started_at: h.db.raw("now() - interval '2 minutes'"),
      expires_at: h.db.raw("now() - interval '1 second'"),
    });
    expect((await preview()).body.error).toBe("reset_preconditions");
    expect(await h.db("admin_operations").where({ kind: "maintenance.reset_v1" })).toHaveLength(0);
  });

  it("[ADM7_RESET_SIN_BACKUP] sin una copia de ADM-6 hecha en esta ventana Y verificada se rechaza", async () => {
    await setMaint(true);
    // Copia anterior al mantenimiento (aunque verificada): no vale.
    await backup({ startedAgo: "10 minutes" });
    let r = await preview();
    expect(r.status).toBe(409);
    expect(r.body.failures.map((f: { code: string }) => f.code)).toEqual(["verified_backup_required"]);
    // Copia de esta ventana SIN verificar: no vale.
    await backup({ verified: false });
    expect((await preview()).body.failures.map((f: { code: string }) => f.code)).toEqual(["verified_backup_required"]);
    // Copia parcial (exit 2) aunque se verifique: no vale.
    await backup({ outcome: "partial" });
    expect((await preview()).status).toBe(409);
    // Copia completa de esta ventana y verificada: pasa.
    await backup();
    r = await preview();
    expect(r.status).toBe(201);
    expect(r.body.backup).toMatchObject({ snapshotId: SNAP, verifiedBy: "backup.verify" });
  });

  it("[ADM7_RESET_BATALLA] con una batalla en curso se rechaza (y también dentro de la transacción del apply)", async () => {
    await setMaint(true);
    await backup();
    await h.db("battles").where({ id: BA1 }).update({ status: "running" });
    try {
      const r = await preview();
      expect(r.status).toBe(409);
      expect(r.body.failures.map((f: { code: string }) => f.code)).toContain("battles_running");
    } finally {
      await h.db("battles").where({ id: BA1 }).update({ status: "finished" });
    }
    // Empieza una batalla ENTRE el dry-run y la confirmación: la transacción del apply la ve y no toca nada.
    const p = await preview();
    expect(p.status).toBe(201);
    await h.db("battles").where({ id: BA1 }).update({ status: "running" });
    try {
      const c = await request(app)
        .post(`/admin/maintenance/reset/${p.body.operation.id}/confirm`)
        .set(auth(admin))
        .send(confirmBody(p));
      expect(c.status).toBe(409);
      expect(c.body.error).toBe("reset_rejected");
      expect(await countOf("battles")).toBe(1);
      expect((await h.db("admin_operations").where({ id: p.body.operation.id }).first()).status).toBe("failed");
    } finally {
      await h.db("battles").where({ id: BA1 }).update({ status: "finished" });
    }
  });
});

describe("ADM-7 · reset previo a V1: confirmación y ejecución", () => {
  it("[ADM7_RESET_DRYRUN] el dry-run da recuentos por tabla y huella, no borra nada y deja la orden por confirmar", async () => {
    await setMaint(true);
    await backup();
    const before = { battles: await countOf("battles"), tournaments: await countOf("tournaments") };
    const p = await preview();
    expect(p.status).toBe(201);
    expect(p.body.operation).toMatchObject({ kind: "maintenance.reset_v1", status: "awaiting_confirmation" });
    expect(p.body.operation.impact.planFingerprint).toMatch(/^s9rp-[0-9a-f]{32}$/);
    expect(p.body.operation.impact.counts).toMatchObject({ battles: 1, tournaments: 1, jobs: 1 });
    expect(p.body.dryRun.counts.battles).toEqual({ before: 1, after: 0 });
    expect(p.body.confirmPhrase).toMatch(/^RESETEAR \d+ FILAS [0-9a-f]{8}$/);
    expect(p.body.confirmToken).toEqual(expect.any(String));
    expect({ battles: await countOf("battles"), tournaments: await countOf("tournaments") }).toEqual(before);
  });

  it("[ADM7_RESET_SIN_DRYRUN] sin dry-run, con otra huella o con los datos cambiados desde el dry-run se rechaza", async () => {
    await setMaint(true);
    await backup();
    // Sin dry-run: no hay orden que confirmar.
    const none = await request(app)
      .post(`/admin/maintenance/reset/${randomUUID()}/confirm`)
      .set(auth(admin))
      .send({ confirmToken: "x", phrase: "RESETEAR", fingerprint: "s9rp-x", password: DEV_PASSWORD });
    expect(none.status).toBe(404);
    // Huella distinta de la del dry-run.
    const p = await preview();
    const bad = await request(app)
      .post(`/admin/maintenance/reset/${p.body.operation.id}/confirm`)
      .set(auth(admin))
      .send(confirmBody(p, { fingerprint: "s9rp-00000000000000000000000000000000" }));
    expect(bad.status).toBe(409);
    expect(bad.body.error).toBe("fingerprint_mismatch");
    // Datos cambiados entre el dry-run y la confirmación (una batalla nueva): la huella recalculada no casa.
    const p2 = await preview();
    const rs = await h.db("rulesets").first("id");
    const mv = await h.db("map_versions").first("map_id", "version");
    const [nb] = await h
      .db("battles")
      .insert({ mode: "deathmatch", ruleset_id: rs.id, map_id: mv.map_id, map_version: mv.version, status: "finished" })
      .returning("id");
    try {
      const c = await request(app)
        .post(`/admin/maintenance/reset/${p2.body.operation.id}/confirm`)
        .set(auth(admin))
        .send(confirmBody(p2));
      expect(c.status).toBe(409);
      expect(c.body.error).toBe("reset_rejected");
      expect(c.body.status).toBe("CONFIRM_MISSING");
      expect(await countOf("battles")).toBe(2);
      const op = await h.db("admin_operations").where({ id: p2.body.operation.id }).first();
      expect(op.status).toBe("failed");
      expect(await h.db("audit_log").where({ action: AUDIT_ACTION })).toHaveLength(0);
    } finally {
      await h.db("battles").where({ id: nb.id }).del();
    }
  });

  it("[ADM7_RESET_REAUTH] sin reautenticación 401; sin frase 400; otro admin 403; el marco genérico no la confirma", async () => {
    await setMaint(true);
    await backup();
    const p = await preview();
    const url = `/admin/maintenance/reset/${p.body.operation.id}/confirm`;
    const noPw = await request(app)
      .post(url)
      .set(auth(admin))
      .send(confirmBody(p, { password: undefined }));
    expect(noPw.status).toBe(401);
    const wrongPw = await request(app)
      .post(url)
      .set(auth(admin))
      .send(confirmBody(p, { password: "otra-cosa-123" }));
    expect(wrongPw.status).toBe(401);
    const noPhrase = await request(app)
      .post(url)
      .set(auth(admin))
      .send(confirmBody(p, { phrase: undefined }));
    expect(noPhrase.status).toBe(400);
    const badPhrase = await request(app)
      .post(url)
      .set(auth(admin))
      .send(confirmBody(p, { phrase: "RESETEAR 1 FILAS x" }));
    expect(badPhrase.status).toBe(400);
    const other = await request(app).post(url).set(auth(admin2)).send(confirmBody(p));
    expect(other.status).toBe(403);
    const generic = await request(app)
      .post(`/admin/operations/${p.body.operation.id}/confirm`)
      .set(auth(admin))
      .send({ confirmToken: p.body.confirmToken, phrase: p.body.confirmPhrase, password: DEV_PASSWORD });
    expect([409, 503]).toContain(generic.status);
    // Nada ha cambiado: la orden sigue por confirmar y los datos intactos.
    expect((await h.db("admin_operations").where({ id: p.body.operation.id }).first()).status).toBe(
      "awaiting_confirmation",
    );
    expect(await countOf("battles")).toBe(1);
  });

  it("[ADM7_RESET_GENERICO] el marco genérico (fuera de mantenimiento) responde 409 dedicated_operation", async () => {
    await setMaint(true);
    await backup();
    const p = await preview();
    await setMaint(false);
    const generic = await request(app)
      .post(`/admin/operations/${p.body.operation.id}/confirm`)
      .set(auth(admin))
      .send({ confirmToken: p.body.confirmToken, phrase: p.body.confirmPhrase, password: DEV_PASSWORD });
    expect(generic.status).toBe(409);
    expect(generic.body.error).toBe("dedicated_operation");
    expect((await h.db("admin_operations").where({ id: p.body.operation.id }).first()).status).toBe(
      "awaiting_confirmation",
    );
  });

  it("[ADM7_RESET_ATOMICO] un fallo a MITAD del borrado no deja nada borrado (una sola transacción)", async () => {
    await setMaint(true);
    await backup();
    // Fallo inyectado en PostgreSQL al borrar torneos, DESPUÉS de haber borrado jobs, batallas y partidas.
    await h.db.raw(`
      CREATE FUNCTION adm7_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fallo inyectado'; END $$;
      CREATE TRIGGER adm7_fail BEFORE DELETE ON tournaments FOR EACH ROW EXECUTE FUNCTION adm7_fail();
    `);
    try {
      const before = {
        battles: await countOf("battles"),
        jobs: await countOf("jobs"),
        tournaments: await countOf("tournaments"),
      };
      const p = await preview(); // el dry-run también falla (mismo plan) ⇒ se rechaza sin orden
      expect(p.status).toBe(409);
      expect({
        battles: await countOf("battles"),
        jobs: await countOf("jobs"),
        tournaments: await countOf("tournaments"),
      }).toEqual(before);
      // Fallo SÓLO en la ejecución: el trigger se desactiva para el dry-run y se reactiva antes de confirmar
      // (activar/desactivar no cambia la definición, así que la huella del esquema es la misma).
      await h.db.raw(`ALTER TABLE tournaments DISABLE TRIGGER adm7_fail`);
      const p2 = await preview();
      expect(p2.status, JSON.stringify(p2.body)).toBe(201);
      await h.db.raw(`ALTER TABLE tournaments ENABLE TRIGGER adm7_fail`);
      const c = await request(app)
        .post(`/admin/maintenance/reset/${p2.body.operation.id}/confirm`)
        .set(auth(admin))
        .send(confirmBody(p2));
      expect(c.status).toBe(409);
      expect({
        battles: await countOf("battles"),
        jobs: await countOf("jobs"),
        tournaments: await countOf("tournaments"),
      }).toEqual(before);
      expect(await h.db("audit_log").where({ action: AUDIT_ACTION })).toHaveLength(0);
      expect((await h.db("admin_operations").where({ id: p2.body.operation.id }).first()).status).toBe("failed");
    } finally {
      await h.db.raw(`DROP TRIGGER IF EXISTS adm7_fail ON tournaments; DROP FUNCTION IF EXISTS adm7_fail();`);
    }
  });

  it("[ADM7_RESET_APPLY] con todo en regla borra lo competitivo en una transacción y conserva cuentas, bots, versiones y auditoría", async () => {
    await setMaint(true);
    await backup();
    const keep = {
      users: await countOf("users"),
      user_roles: await countOf("user_roles"),
      bots: await countOf("bots"),
      bot_versions: await countOf("bot_versions"),
      maps: await countOf("maps"),
    };
    const auditBefore = await h.db("audit_log").orderBy("id").select("id", "action", "target");
    const p = await preview();
    expect(p.status).toBe(201);
    const c = await request(app)
      .post(`/admin/maintenance/reset/${p.body.operation.id}/confirm`)
      .set(auth(admin))
      .send(confirmBody(p));
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.operation.status).toBe("done");
    expect(c.body.report.status).toBe("APPLIED");
    for (const t of ["battles", "tournaments", "participants", "matches", "entries", "ratings", "standings"]) {
      expect(await countOf(t), t).toBe(0);
    }
    expect(await h.db("jobs").whereNot({ kind: "bot_build" })).toHaveLength(0);
    for (const [t, n] of Object.entries(keep)) expect(await countOf(t), t).toBe(n);
    // audit_log conservado entero (mismas filas previas) + la marca con su autor y la orden.
    const auditAfter = await h.db("audit_log").orderBy("id").select("id", "action", "target");
    expect(auditAfter.slice(0, auditBefore.length)).toEqual(auditBefore);
    const mark = await h.db("audit_log").where({ action: AUDIT_ACTION }).first();
    expect(mark.actor_id).toBe(adminId);
    expect(mark.detail).toMatchObject({ operationId: p.body.operation.id, via: "web" });
    // El modo mantenimiento sigue activo (se sale a mano tras validar).
    expect((await h.db("maintenance_state").first()).active).toBe(true);
    // Una sola vez: otro dry-run se rechaza.
    const again = await preview();
    expect(again.status).toBe(409);
    expect(again.body.failures.map((f: { code: string }) => f.code)).toContain("already_applied");
  });

  it("[ADM7_AUDIT_SIN_SECRETOS] la auditoría y las órdenes no contienen contraseña, TOTP ni token de confirmación", async () => {
    expect(seenTokens.length).toBeGreaterThan(3);
    const text = JSON.stringify(await h.db("audit_log").select("detail", "target", "action"));
    const ops = JSON.stringify(await h.db("admin_operations").where({ kind: "maintenance.reset_v1" }));
    for (const s of [text, ops]) {
      expect(s).not.toContain(DEV_PASSWORD);
      for (const t of seenTokens) expect(s).not.toContain(t);
      expect(s).not.toMatch(/"(password|totp|confirmToken)"/);
    }
  });
});
