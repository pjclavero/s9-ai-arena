/**
 * V1 · Administración web, lote D (W-13, ADR-030), contra PostgreSQL REAL y la API real (HTTP).
 *
 *  - LOTED_REG_*  · registro abierto o cerrado: defecto, cambio inmediato, valor corrupto, y qué vías no toca.
 *  - LOTED_NEW_*  · cuentas creadas por un administrador: antes de activarse no existen para nada más.
 *  - LOTED_LINK_* · el enlace: un solo uso, regenerar, revocar, caducidad y dos activaciones a la vez.
 *  - LOTED_LEAK   · ni el token ni el enlace salen en listados, auditoría ni registros.
 *  - LOTED_RBAC   · sólo un administrador; un moderador o un organizador, no.
 * La migración 037 se prueba en db/migration-037.test.ts.
 */
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { hashToken } from "./auth/tokens.js";
import { createPasswordReset } from "./services/account-recovery.js";

/** Se ejecuta una vez, justo antes de calcular la huella de una contraseña: abre la ventana de las carreras. */
const race = vi.hoisted(() => ({ beforeHash: null as (() => Promise<unknown>) | null }));
vi.mock("./auth/passwords.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./auth/passwords.js")>();
  return {
    ...real,
    hashPassword: async (plain: string) => {
      const hook = race.beforeHash;
      race.beforeHash = null;
      await hook?.();
      return real.hashPassword(plain);
    },
  };
});

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = `clave-${randomUUID()}`;
const freshEmail = () => `d-${randomUUID().slice(0, 8)}@example.test`;
const pass = { hit: () => true };

let h: TestDbHandle;
let app: Express;
let admin: string;
let adminId: string;

const signUp = (email: string, target = app) =>
  request(target).post("/auth/register").send({ email, password: PASSWORD, displayName: "Nueva" });
const signIn = (email: string, password = PASSWORD) => request(app).post("/auth/login").send({ email, password });
const activate = (token: unknown, password: unknown = PASSWORD) =>
  request(app).post("/auth/activate").send({ token, password });
const create = (email: string, displayName = "Persona Nueva") =>
  request(app).post("/admin/pending-accounts").set(auth(admin)).send({ email, displayName });
const regenerate = (id: string) => request(app).post(`/admin/pending-accounts/${id}/link`).set(auth(admin)).send({});
const revoke = (id: string) => request(app).delete(`/admin/pending-accounts/${id}/link`).set(auth(admin));
const list = async () => (await request(app).get("/admin/pending-accounts?limit=100").set(auth(admin))).body.items;

async function setSetting(key: string, value: unknown) {
  const all = (await request(app).get("/admin/settings").set(auth(admin))).body.settings;
  const expectedVersion = all.find((s: { key: string }) => s.key === key).version;
  const r = await request(app)
    .patch("/admin/settings")
    .set(auth(admin))
    .send({ changes: [{ key, value, expectedVersion }] });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
const setOpen = (open: boolean) => setSetting("accounts.registration_open", open);

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, registerLimiter: pass, loginLimiter: pass, activationLimiter: pass });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  adminId = (await h.db("users").where({ email: DEV_USERS.admin }).first()).id;
}, 180_000);
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  await h.db("pending_accounts").delete();
  await h.db("system_settings").where("key", "like", "accounts.%").delete();
});

describe("W-13 · registro abierto o cerrado", () => {
  it("LOTED_REG_DEFAULT sin nada guardado, el registro sigue abierto como siempre", async () => {
    expect((await request(app).get("/auth/registration")).body).toEqual({ open: true });
    const email = freshEmail();
    expect((await signUp(email)).status).toBe(201);
    expect((await signIn(email)).status).toBe(200);
  });

  it("LOTED_REG_IMMEDIATE cerrar y abrir vale para la petición siguiente, también en otra réplica, y se audita", async () => {
    const replica = createApp({ db: h.db, registerLimiter: pass });
    await setOpen(false);
    for (const target of [app, replica]) {
      expect((await request(target).get("/auth/registration")).body).toEqual({ open: false });
      const r = await signUp(freshEmail(), target);
      expect([r.status, r.body.error]).toEqual([403, "registration_closed"]);
    }
    const audited = await h.db("audit_log").where({ target: "setting:accounts.registration_open" }).first();
    expect(audited?.actor_id).toBe(adminId);
    await setOpen(true);
    expect((await signUp(freshEmail(), replica)).status).toBe(201);
  });

  it("LOTED_REG_NO_ORACLE cerrado, la respuesta es la misma exista o no el correo y sean o no válidos los datos", async () => {
    await setOpen(false);
    const answers = await Promise.all([signUp(DEV_USERS.user), signUp(freshEmail()), signUp("no-es-un-correo")]);
    const seen = answers.map((r) => ({ status: r.status, error: r.body.error, message: r.body.message }));
    expect(seen[0].status).toBe(403);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });

  it("LOTED_REG_RACE cerrado, o el correo reservado, mientras se registraba: no crea la cuenta", async () => {
    const late = freshEmail();
    race.beforeHash = () => setOpen(false);
    const closed = await signUp(late);
    expect([closed.status, closed.body.error]).toEqual([403, "registration_closed"]);
    await setOpen(true);
    race.beforeHash = () => create(late);
    const reserved = await signUp(late);
    expect([reserved.status, reserved.body.error]).toEqual([409, "email_taken"]);
    expect(await h.db("users").where({ email: late }).first()).toBeUndefined();
    expect(await list()).toHaveLength(1);
  });

  it("LOTED_REG_CORRUPT un valor guardado que no se entiende cuenta como cerrado", async () => {
    for (const value of ["true", 1, null, { open: true }]) {
      await h.db("system_settings").where({ key: "accounts.registration_open" }).delete();
      await h.db("system_settings").insert({ key: "accounts.registration_open", value: JSON.stringify(value) });
      expect((await request(app).get("/auth/registration")).body, JSON.stringify(value)).toEqual({ open: false });
      expect((await signUp(freshEmail())).status, JSON.stringify(value)).toBe(403);
    }
  });

  it("LOTED_REG_OTHER_WAYS cerrado: se sigue entrando, se crean y activan cuentas, y nada más da de alta", async () => {
    await setOpen(false);
    const email = freshEmail();
    const created = await create(email);
    expect(created.status).toBe(201);
    expect((await activate(created.body.token)).status).toBe(200);
    expect((await signIn(email)).status).toBe(200);
    // El primer arranque con el registro cerrado se prueba en setup-web.test.ts ([T11-registro-cerrado]).
    expect((await signUp(freshEmail())).status).toBe(403);
  });
});

describe("W-13 · cuentas creadas por un administrador", () => {
  it("LOTED_NEW_FLOW crear → activar → entrar, con el mismo id, los roles de siempre y auditado", async () => {
    const email = freshEmail();
    const r = await create(`  ${email.toUpperCase()} `, "  Persona  ");
    expect(r.status).toBe(201);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.body.account).toMatchObject({ email, displayName: "Persona", linkState: "active" });
    const hours = (Date.parse(r.body.account.linkExpiresAt) - Date.now()) / 3600e3;
    expect(hours).toBeGreaterThan(71.9);
    expect(hours).toBeLessThan(72.1);

    const done = await activate(r.body.token);
    expect([done.status, done.body]).toEqual([200, { email }]);
    const user = await h.db("users").where({ email }).first();
    expect(user.id).toBe(r.body.account.id);
    const roles = (await h.db("user_roles").where({ user_id: user.id }).orderBy("role")).map((x) => x.role);
    expect(roles).toEqual(["developer", "user"]);
    expect((await signIn(email)).status).toBe(200);
    expect(await list()).toEqual([]);

    const actions = await h
      .db("audit_log")
      .where({ target: `user:${user.id}` })
      .orderBy("id");
    expect(actions.map((a) => [a.action, a.actor_id])).toEqual(
      expect.arrayContaining([
        ["admin.account.created", adminId],
        ["auth.account.activated", user.id],
      ]),
    );
  });

  it("LOTED_NEW_INERT una pendiente no entra, no recupera la contraseña y no tiene roles, ni se distingue de no existir", async () => {
    const email = freshEmail();
    const { body } = await create(email);
    const unknown = await signIn(freshEmail());
    const pending = await signIn(email);
    expect(pending.status).toBe(401);
    expect(pending.body.message).toBe(unknown.body.message);
    // Ni la recuperación que genera un administrador, ni el token de activación usado como token de recuperación.
    await expect(createPasswordReset(h.db, body.account.id)).rejects.toThrow();
    const reset = await request(app).post("/auth/reset").send({ token: body.token, newPassword: PASSWORD });
    expect(reset.status).toBeGreaterThanOrEqual(400);
    expect(await h.db("users").where({ email }).first()).toBeUndefined();
    expect(await h.db("user_roles").where({ user_id: body.account.id })).toEqual([]);
  });

  it("LOTED_NEW_EXISTING correo con cuenta o ya pendiente ⇒ 409, y no se toca lo que había", async () => {
    const taken = await create(DEV_USERS.user);
    expect([taken.status, taken.body.error]).toEqual([409, "email_taken"]);
    const email = freshEmail();
    const first = await create(email);
    const again = await create(email, "Otro nombre");
    expect([again.status, again.body.error]).toEqual([409, "account_pending"]);
    expect(await list()).toHaveLength(1);
    expect((await activate(first.body.token)).status).toBe(200);
  });

  it("LOTED_NEW_VALIDATION correo y nombre obligatorios y acotados", async () => {
    for (const body of [
      {},
      { email: "sin-arroba", displayName: "A" },
      { email: `${"a".repeat(250)}@example.test`, displayName: "A" },
      { email: freshEmail() },
      { email: freshEmail(), displayName: "   " },
      { email: freshEmail(), displayName: "x".repeat(49) },
      { email: freshEmail(), displayName: "a\0b" },
    ]) {
      const r = await request(app).post("/admin/pending-accounts").set(auth(admin)).send(body);
      expect(r.status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect(await list()).toEqual([]);
  });

  it("LOTED_NEW_RESERVED un enlace vivo reserva el correo frente al registro; revocado, ya no, y la pendiente sobra", async () => {
    const email = freshEmail();
    const { body } = await create(email);
    const early = await signUp(email);
    expect([early.status, early.body.error]).toEqual([409, "email_taken"]);
    expect((await revoke(body.account.id)).status).toBe(200);
    expect((await signUp(email)).status).toBe(201);
    expect(await list()).toEqual([]);
    const again = await regenerate(body.account.id);
    expect([again.status, again.body.error]).toEqual([409, "email_taken"]);
  });

  it("LOTED_NEW_PAGES el listado se recorre entero, de la más reciente a la más antigua", async () => {
    const emails: string[] = [];
    for (let i = 0; i < 5; i++) {
      emails.unshift(freshEmail());
      expect((await create(emails[0])).status).toBe(201);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const qs = `limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const r = await request(app).get(`/admin/pending-accounts?${qs}`).set(auth(admin));
      expect(r.status).toBe(200);
      seen.push(...r.body.items.map((a: { email: string }) => a.email));
      cursor = r.body.nextCursor;
    } while (cursor);
    expect(seen).toEqual(emails);
  });
});

describe("W-13 · el enlace de activación", () => {
  it("LOTED_LINK_ONCE sirve una vez, y una contraseña rechazada no lo gasta", async () => {
    const email = freshEmail();
    const { body } = await create(email, "Persona Nueva");
    expect((await activate(body.token, "corta")).status).toBe(400);
    expect((await activate(body.token, "x".repeat(129))).status).toBe(400);
    expect((await activate(body.token)).status).toBe(200);
    expect((await activate(body.token, `otra-${randomUUID()}`)).status).toBe(401);
    expect((await signIn(email)).status).toBe(200);
  });

  it("LOTED_LINK_RACE dos activaciones a la vez: gana una, y vale SU contraseña", async () => {
    const email = freshEmail();
    const { body } = await create(email);
    const passwords = [`uno-${randomUUID()}`, `dos-${randomUUID()}`];
    const results = await Promise.all(passwords.map((p) => activate(body.token, p)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner = results.findIndex((r) => r.status === 200);
    expect((await signIn(email, passwords[winner])).status).toBe(200);
    expect((await signIn(email, passwords[1 - winner])).status).toBe(401);
  });

  it("LOTED_LINK_CHANGED si se cambia el enlace mientras alguien lo está usando, el viejo no activa", async () => {
    const email = freshEmail();
    const { body } = await create(email);
    const trx = await h.db.transaction();
    let inFlight: Promise<{ status: number }> | undefined;
    try {
      // La activación ya ha dado el enlace por bueno y espera esta fila para consumirlo.
      await trx("pending_accounts").where({ id: body.account.id }).forUpdate().first("id");
      inFlight = activate(body.token).then((r) => r);
      await vi.waitFor(
        async () => {
          const waiting = await h.db("pg_stat_activity").where({ wait_event_type: "Lock" }).count({ n: "*" }).first();
          expect(Number(waiting?.n)).toBeGreaterThan(0);
        },
        { timeout: 20_000, interval: 50 },
      );
      await trx("pending_accounts")
        .where({ id: body.account.id })
        .update({ token_hash: hashToken(randomUUID()) });
    } finally {
      await trx.commit();
    }
    expect((await inFlight)?.status).toBe(401);
    expect(await h.db("users").where({ email }).first()).toBeUndefined();
  });

  it("LOTED_LINK_REGENERATE el enlace nuevo vale y el anterior deja de valer en el acto", async () => {
    const { body } = await create(freshEmail());
    const next = await regenerate(body.account.id);
    expect(next.status).toBe(201);
    expect(next.headers["cache-control"]).toBe("no-store");
    expect(next.body.token).not.toBe(body.token);
    expect((await activate(body.token)).status).toBe(401);
    expect((await activate(next.body.token)).status).toBe(200);
    expect((await regenerate(body.account.id)).status).toBe(404);
  });

  it("LOTED_LINK_REVOKE revocado no vale, la cuenta sigue en la lista, repetirlo no audita y se puede regenerar", async () => {
    const { body } = await create(freshEmail());
    const id = body.account.id as string;
    expect((await revoke(id)).body).toMatchObject({ id, linkState: "revoked", linkExpiresAt: null });
    expect((await activate(body.token)).status).toBe(401);
    expect((await list()).map((a: { linkState: string }) => a.linkState)).toEqual(["revoked"]);
    expect((await revoke(id)).status).toBe(200);
    const audited = await h.db("audit_log").where({ action: "admin.account.link_revoked", target: `user:${id}` });
    expect(audited).toHaveLength(1);
    const next = await regenerate(id);
    expect((await activate(next.body.token)).status).toBe(200);
    expect((await revoke(id)).status).toBe(404);
  });

  it("LOTED_LINK_EXPIRY caduca; la caducidad se cambia por la web y no toca los enlaces ya entregados", async () => {
    const old = await create(freshEmail());
    await setSetting("accounts.activation_link_hours", 2);
    const fresh = await create(freshEmail());
    const hoursLeft = (r: { body: { account: { linkExpiresAt: string } } }) =>
      Math.round((Date.parse(r.body.account.linkExpiresAt) - Date.now()) / 3600e3);
    expect(hoursLeft(fresh)).toBe(2);
    const stored = (await list()).find((a: { id: string }) => a.id === old.body.account.id);
    expect(stored.linkExpiresAt).toBe(old.body.account.linkExpiresAt);
    expect(hoursLeft(old)).toBe(72);

    await h
      .db("pending_accounts")
      .where({ id: fresh.body.account.id })
      .update({ link_expires_at: new Date(Date.now() - 1000) });
    expect((await activate(fresh.body.token)).status).toBe(401);
    const expired = (await list()).find((a: { id: string }) => a.id === fresh.body.account.id);
    expect(expired.linkState).toBe("expired");
    // Caducado, el correo deja de estar reservado y se puede generar otro enlace.
    expect((await regenerate(fresh.body.account.id)).status).toBe(201);
  });

  it("LOTED_LINK_HOURS_CORRUPT una caducidad guardada que no se entiende vuelve a 72 h: nunca un enlace eterno", async () => {
    await h.db("system_settings").insert({ key: "accounts.activation_link_hours", value: JSON.stringify(999999) });
    const r = await create(freshEmail());
    expect(Math.round((Date.parse(r.body.account.linkExpiresAt) - Date.now()) / 3600e3)).toBe(72);
  });

  it("LOTED_LINK_BAD sin token es 400; uno inventado, el mismo 401 que uno usado", async () => {
    expect((await activate(undefined)).status).toBe(400);
    const { body } = await create(freshEmail());
    await activate(body.token);
    const used = await activate(body.token);
    const invented = await activate("a".repeat(32));
    expect([invented.status, invented.body.message]).toEqual([used.status, used.body.message]);
    expect(used.status).toBe(401);
  });

  it("LOTED_LINK_LIMIT hay límite de intentos por dirección", async () => {
    const limited = createApp({ db: h.db, activationLimiter: { hit: () => false } });
    expect((await request(limited).post("/auth/activate").send({ token: "x", password: PASSWORD })).status).toBe(429);
  });
});

describe("W-13 · secretos y permisos", () => {
  it("LOTED_LEAK el token sólo sale en la respuesta que lo genera: ni listado, ni auditoría, ni registros, ni en claro en la BD", async () => {
    const written: string[] = [];
    const spies = [
      vi.spyOn(process.stdout, "write").mockImplementation((c) => (written.push(String(c)), true)),
      vi.spyOn(process.stderr, "write").mockImplementation((c) => (written.push(String(c)), true)),
      ...(["log", "info", "warn", "error"] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void written.push(inspect(a))),
      ),
    ];
    const secrets: string[] = [];
    let listed = "";
    try {
      const { body } = await create(freshEmail());
      const next = await regenerate(body.account.id);
      secrets.push(body.token, next.body.token);
      listed = JSON.stringify(await list());
      await activate(body.token);
      await activate(next.body.token, "corta");
      await revoke(body.account.id);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const audited = JSON.stringify(await h.db("audit_log").select("*"));
    const web = JSON.stringify((await request(app).get("/admin/audit-log").set(auth(admin))).body);
    const stored = JSON.stringify(await h.db("pending_accounts").select("*"));
    for (const s of secrets) {
      expect(s.length).toBeGreaterThanOrEqual(32);
      for (const where of [listed, audited, web, stored, written.join("\n")]) {
        expect(where).not.toContain(s);
        expect(where).not.toContain(hashToken(s));
      }
    }
    expect(audited).toContain("admin.account.link_regenerated");
  });

  it("LOTED_LEAK_ERROR un fallo de la base de datos deja rastro, pero sin el correo ni la huella", async () => {
    const written: string[] = [];
    const email = freshEmail();
    await h.db.raw("ALTER TABLE pending_accounts ADD CONSTRAINT loted_fallo CHECK (display_name <> 'Falla')");
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void written.push(inspect(a)));
    try {
      const r = await create(email, "Falla");
      expect(r.status).toBe(500);
      expect(JSON.stringify(r.body)).not.toContain(email);
    } finally {
      spy.mockRestore();
      await h.db.raw("ALTER TABLE pending_accounts DROP CONSTRAINT loted_fallo");
    }
    const log = written.join("\n");
    expect(log).toContain("loted_fallo");
    expect(log).toContain("$1");
    expect(log).not.toContain(email);
    expect(log).not.toMatch(/[0-9a-f]{64}/);
  });

  it("LOTED_LEAK_HASHED mientras vale, en la base de datos sólo está su huella", async () => {
    const { body } = await create(freshEmail());
    const row = await h.db("pending_accounts").where({ id: body.account.id }).first();
    expect(row.token_hash).toBe(hashToken(body.token));
    expect(JSON.stringify(row)).not.toContain(body.token);
  });

  it("LOTED_RBAC sólo un administrador las lista, crea, regenera o revoca", async () => {
    const { body } = await create(freshEmail());
    const link = `/admin/pending-accounts/${body.account.id}/link`;
    const calls = (t: string | null) => {
      const h2 = t ? auth(t) : {};
      return [
        request(app).get("/admin/pending-accounts").set(h2),
        request(app).post("/admin/pending-accounts").set(h2).send({ email: freshEmail(), displayName: "X" }),
        request(app).post(link).set(h2).send({}),
        request(app).delete(link).set(h2),
      ];
    };
    for (const who of ["moderator", "organizer", "user"] as const) {
      const token = await tokenFor(h.db, DEV_USERS[who]);
      for (const r of await Promise.all(calls(token))) expect(r.status, who).toBe(403);
    }
    for (const r of await Promise.all(calls(null))) expect(r.status).toBe(401);
    expect(await list()).toHaveLength(1);
    expect((await activate(body.token)).status).toBe(200);
  });

  it("LOTED_BAD_ID un identificador que no existe o no es válido es 404", async () => {
    for (const id of ["no-es-uuid", randomUUID()]) {
      expect((await regenerate(id)).status).toBe(404);
      expect((await revoke(id)).status).toBe(404);
    }
  });
});
