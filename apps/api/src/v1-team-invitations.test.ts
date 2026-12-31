/**
 * TD-041 · Invitaciones a equipos, salida y capitanía, con la API real sobre PostgreSQL. Cada `it` lleva una etiqueta
 * `TD041_*`: es la que tiene que caer cuando se quita la regla que nombra.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { createLoadoutRevision } from "./services/bots.js";

interface Person {
  id: string;
  email: string;
  tok: string;
}
interface Issued {
  id: string;
  code: string;
}

let h: TestDbHandle;
let app: Express;
let admin: Person;
let organizer: Person;
let seq = 0;

const allow = { hit: () => true };
const as = (p: Person) => ({ Authorization: `Bearer ${p.tok}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const newApp = (extra: object = {}) =>
  createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
    ...extra,
  });

const post = (who: Person, path: string, body: object = {}, on = app) => request(on).post(path).set(as(who)).send(body);
const get = (who: Person, path: string) => request(app).get(path).set(as(who));
const del = (who: Person, path: string) => request(app).delete(path).set(as(who));

async function person(extra: Record<string, unknown> = {}): Promise<Person> {
  const email = `td041-${++seq}@example.test`;
  const [{ id }] = await h
    .db("users")
    .insert({ email, password_hash: "x", display_name: `P${seq}`, ...extra })
    .returning("id");
  await h.db("user_roles").insert([
    { user_id: id, role: "user" },
    { user_id: id, role: "developer" },
  ]);
  return { id, email, tok: await tokenFor(h.db, email) };
}
const seeded = async (email: string): Promise<Person> => ({
  id: (await h.db("users").where({ email }).first("id")).id,
  email,
  tok: await tokenFor(h.db, email),
});

/** Equipo creado por la API: quien lo crea es su capitán. */
async function newTeam(captain: Person): Promise<string> {
  const r = await post(captain, "/teams", { name: `TD041 ${++seq}` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
}
const invite = (by: Person, team: string, email: string, on = app) =>
  post(by, `/teams/${team}/invitations`, { email }, on);
async function invited(by: Person, team: string, email: string): Promise<Issued> {
  const r = await invite(by, team, email);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { id: r.body.invitation.id, code: r.body.code };
}
const accept = (who: Person, i: Issued, on = app) =>
  post(who, `/users/me/team-invitations/${i.id}/accept`, { code: i.code }, on);
const decline = (who: Person, i: Issued) => post(who, `/users/me/team-invitations/${i.id}/decline`);
const cancel = (who: Person, team: string, i: Issued) => del(who, `/teams/${team}/invitations/${i.id}`);
const sent = async (who: Person, team: string) => (await get(who, `/teams/${team}/invitations`)).body.items;
const inbox = async (who: Person) => (await get(who, "/users/me/team-invitations")).body.items;
const isMember = async (team: string, p: Person) =>
  (await h.db("team_members").where({ team_id: team, user_id: p.id }).first()) !== undefined;
async function join(captain: Person, team: string, who: Person): Promise<void> {
  expect((await accept(who, await invited(captain, team, who.email))).status).toBe(200);
}
const auditOf = (target: string, action: string) => h.db("audit_log").where({ target, action }).orderBy("id");

/** Mientras corre `fn`, `when` en `table` tarda 1 s: da tiempo a que llegue la otra petición. */
async function slowly<T>(table: string, op: string, when: string, fn: () => Promise<T>): Promise<T> {
  await h.db.raw(`
    CREATE FUNCTION td041_slow() RETURNS trigger AS $$
    BEGIN IF ${when} THEN PERFORM pg_sleep(1); END IF; RETURN COALESCE(NEW, OLD); END $$ LANGUAGE plpgsql;
    CREATE TRIGGER td041_slow BEFORE ${op} ON ${table} FOR EACH ROW EXECUTE FUNCTION td041_slow();`);
  try {
    return await fn();
  } finally {
    await h.db.raw(`DROP TRIGGER td041_slow ON ${table}; DROP FUNCTION td041_slow();`);
  }
}
/** Mientras corre `fn`, la auditoría de `action` falla: lo anterior de la misma transacción debe deshacerse. */
async function auditFails<T>(action: string, fn: () => Promise<T>): Promise<T> {
  await h.db.raw(`
    CREATE FUNCTION td041_fail() RETURNS trigger AS $$
    BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'td041'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER td041_fail BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION td041_fail();`);
  try {
    return await fn();
  } finally {
    await h.db.raw(`DROP TRIGGER td041_fail ON audit_log; DROP FUNCTION td041_fail();`);
  }
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = newApp({ teamLimiters: { invite: allow, accept: allow }, registerLimiter: allow });
  admin = await seeded(DEV_USERS.admin);
  organizer = await seeded(DEV_USERS.organizer);
}, 180_000);
afterAll(async () => {
  await h.stop();
});

describe("TD-041 · no se revela si un correo tiene cuenta", () => {
  it("TD041_NO_ORACLE misma respuesta, mismo listado y mismas consultas con cuenta, sin ella, bloqueada o ya miembro", async () => {
    const captain = await person();
    const outsider = await person();
    const elsewhere = await person();
    await join(outsider, await newTeam(outsider), elsewhere);
    const blocked = await person({ status: "blocked", blocked_at: new Date() });
    const pending = "td041-pendiente@example.test";
    await h.db("pending_accounts").insert({ email: pending, display_name: "P" });
    const mate = await person();

    const emails: Record<string, string> = {
      "sin cuenta": "td041-nadie@example.test",
      "con cuenta": (await person()).email,
      bloqueada: blocked.email,
      "de otro equipo": elsewhere.email,
      "ya miembro": mate.email,
      "quien invita": captain.email,
      "sin activar": pending,
    };

    /** Todo lo que el capitán puede observar con ese correo, sin los datos que cambian en cada alta. */
    const observe = async (email: string) => {
      const team = await newTeam(captain);
      await join(captain, team, mate);
      const sql: string[] = [];
      const onQuery = (q: { sql: string }) => sql.push(q.sql);
      h.db.on("query", onQuery);
      const first = await invite(captain, team, email.toUpperCase());
      h.db.removeListener("query", onQuery);
      const again = await invite(captain, team, email);
      const list = await sent(captain, team);
      const gone = await cancel(captain, team, { id: first.body.invitation?.id, code: "" });
      const mask = (v: unknown) =>
        JSON.stringify(v)
          .replaceAll(email, "<correo>")
          .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>")
          .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<fecha>")
          .replace(/"code":"[0-9A-Z]{4}(-[0-9A-Z]{4}){2}"/, '"code":"<código>"');
      return {
        first: [first.status, mask(first.body), first.headers["cache-control"]],
        again: [again.status, mask(again.body)],
        list: mask(list),
        gone: gone.status,
        after: await sent(captain, team),
        sql,
      };
    };

    const reference = await observe(emails["sin cuenta"]);
    expect(reference.first[0]).toBe(201);
    expect(reference.first[1]).toContain('"code":"<código>"');
    expect(reference.first[2]).toContain("no-store");
    expect(reference.again[0]).toBe(409);
    expect(reference.list).toBe('[{"id":"<id>","email":"<correo>","createdAt":"<fecha>","expiresAt":"<fecha>"}]');
    expect(reference.gone).toBe(204);
    // Control: se han visto de verdad las consultas del alta.
    expect(reference.sql.some((q) => /insert into "team_invitations"/.test(q))).toBe(true);
    for (const [who, email] of Object.entries(emails)) expect(await observe(email), who).toEqual(reference);
  });

  it("TD041_DECLINE_HIDDEN rechazar no cambia nada de lo que ve el capitán", async () => {
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    const i = await invited(captain, team, guest.email);
    const before = await get(captain, `/teams/${team}/invitations`);
    expect((await decline(guest, i)).status).toBe(204);
    const after = await get(captain, `/teams/${team}/invitations`);
    expect(after.body).toEqual(before.body);
    expect(after.body.items).toHaveLength(1);
    expect((await invite(captain, team, guest.email)).body.error).toBe("invitation_pending");
    // Quien rechazó ya no la ve ni puede cambiar de idea, ni con el código.
    expect(await inbox(guest)).toEqual([]);
    expect((await accept(guest, i)).status).toBe(404);
    expect((await decline(guest, i)).status).toBe(404);
    expect(await isMember(team, guest)).toBe(false);
    // Cancelada, se le puede volver a invitar.
    expect((await cancel(captain, team, i)).status).toBe(204);
    expect((await accept(guest, await invited(captain, team, guest.email))).status).toBe(200);
  });

  it("TD041_ALREADY_MEMBER invitar a quien ya está no le llega ni desaparece del listado", async () => {
    const [captain, mate] = [await person(), await person()];
    const team = await newTeam(captain);
    await join(captain, team, mate);
    const i = await invited(captain, team, mate.email);
    expect(await inbox(mate)).toEqual([]);
    expect((await accept(mate, i)).status).toBe(404);
    expect((await decline(mate, i)).status).toBe(404);
    expect(await sent(captain, team)).toHaveLength(1);
  });

  it("TD041_RATE_LIMIT 30 invitaciones por hora y 20 códigos cada 15 min, tenga cuenta el correo o no", async () => {
    const real = newApp();
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    const i = await invited(captain, team, guest.email);
    for (let n = 0; n < 30; n++) {
      const email = n % 2 ? guest.email : "td041-nadie@example.test";
      expect((await invite(captain, team, email, real)).status, `intento ${n + 1}`).not.toBe(429);
    }
    for (const email of [guest.email, "td041-nadie@example.test", "td041-otro@example.test"]) {
      expect((await invite(captain, team, email, real)).status).toBe(429);
    }
    for (let n = 0; n < 20; n++) {
      expect((await accept(guest, { ...i, code: "0000-0000-0000" }, real)).status, `código ${n + 1}`).toBe(403);
    }
    expect((await accept(guest, i, real)).status).toBe(429);
    expect(await isMember(team, guest)).toBe(false);
  });
});

describe("TD-041 · nadie entra sin aceptar", () => {
  it("TD041_CONSENT invitar no mete a nadie, tampoco si invita un administrador, y no hay alta directa", async () => {
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    for (const who of [captain, admin]) {
      expect((await post(who, `/teams/${team}/members`, { email: guest.email })).status).toBe(404);
      expect((await post(who, `/teams/${team}/members`, { userId: guest.id })).status).toBe(404);
    }
    const i = await invited(admin, team, guest.email);
    expect(await isMember(team, guest)).toBe(false);
    expect((await get(guest, `/teams/${team}`)).body.isMember).toBe(false);
    const items = await inbox(guest);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: i.id, teamId: team });
    expect(JSON.stringify(items)).not.toContain(i.code);
    const r = await accept(guest, i);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: team, isMember: true, isCaptain: false, memberCount: 2 });
    expect(await inbox(guest)).toEqual([]);
    expect(await sent(captain, team)).toEqual([]);
  });

  it("TD041_ADDRESSEE sólo la acepta o rechaza la cuenta de ese correo: para las demás no existe", async () => {
    const [captain, guest, other] = [await person(), await person(), await person()];
    const team = await newTeam(captain);
    const i = await invited(captain, team, guest.email);
    const missing = await accept(other, { id: randomUUID(), code: i.code });
    for (const who of [other, captain, admin]) {
      const r = await accept(who, i);
      expect(r.status).toBe(404);
      expect({ ...r.body, correlationId: 0 }).toEqual({ ...missing.body, correlationId: 0 });
      expect((await decline(who, i)).status).toBe(404);
    }
    expect(await isMember(team, other)).toBe(false);
    expect((await accept(guest, i)).status).toBe(200);
  });

  it("TD041_REGISTER_LATER invitado sin cuenta: le aparece al registrarse y entra con el código", async () => {
    const captain = await person();
    const team = await newTeam(captain);
    const email = "td041-futura@example.test";
    const i = await invited(captain, team, "TD041-Futura@example.test");
    const reg = await request(app)
      .post("/auth/register")
      .send({ email, password: "una-frase-larga-y-rara-41", displayName: "Futura" });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    const later: Person = { id: reg.body.id, email, tok: await tokenFor(h.db, email) };
    expect(await inbox(later)).toHaveLength(1);
    expect((await accept(later, i)).status).toBe(200);
    expect(await isMember(team, later)).toBe(true);
  });

  it("TD041_CODE sin el código no se entra, aunque la cuenta tenga ese correo; se tolera al teclearlo", async () => {
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    const i = await invited(captain, team, guest.email);
    expect(i.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$/);
    for (const code of [undefined, "", "0000-0000-0000", 7, { a: 1 }, "x".repeat(65)]) {
      const r = await post(guest, `/users/me/team-invitations/${i.id}/accept`, { code });
      expect(r.status, String(code)).toBe(403);
      expect(r.body.error).toBe("invitation_code_invalid");
    }
    expect(await isMember(team, guest)).toBe(false);
    // En la base de datos sólo está la huella.
    const row = await h.db("team_invitations").where({ id: i.id }).first();
    expect(JSON.stringify(row)).not.toContain(i.code);
    expect(JSON.stringify(row)).not.toContain(i.code.replaceAll("-", ""));
    const typed = ` ${i.code.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l")} `;
    expect((await accept(guest, { ...i, code: typed })).status).toBe(200);
  });
});

describe("TD-041 · cancelar, caducar y tope", () => {
  it("TD041_CANCEL el capitán la cancela y ya no se puede aceptar; un ajeno no puede", async () => {
    const [captain, guest, other] = [await person(), await person(), await person()];
    const team = await newTeam(captain);
    const otherTeam = await newTeam(other);
    const i = await invited(captain, team, guest.email);
    expect((await cancel(other, team, i)).status).toBe(403);
    expect((await cancel(other, otherTeam, i)).status).toBe(404);
    expect((await invite(other, team, guest.email)).status).toBe(403);
    expect((await get(other, `/teams/${team}/invitations`)).status).toBe(403);
    expect(await sent(captain, team)).toHaveLength(1);
    expect((await cancel(captain, team, i)).status).toBe(204);
    expect((await cancel(captain, team, i)).status).toBe(404);
    expect(await inbox(guest)).toEqual([]);
    expect((await accept(guest, i)).status).toBe(404);
    expect(await isMember(team, guest)).toBe(false);
  });

  it("TD041_EXPIRY caduca a los 14 días: no se ve ni se acepta, y el correo se borra con la siguiente", async () => {
    const [captain, guest, other] = [await person(), await person(), await person()];
    const team = await newTeam(captain);
    const r = await invite(captain, team, guest.email);
    const { createdAt, expiresAt } = r.body.invitation;
    expect(Date.parse(expiresAt) - Date.parse(createdAt)).toBe(14 * 86400e3);
    const i = { id: r.body.invitation.id, code: r.body.code };
    await h
      .db("team_invitations")
      .where({ id: i.id })
      .update({ expires_at: new Date(Date.now() - 1000) });
    expect(await inbox(guest)).toEqual([]);
    expect(await sent(captain, team)).toEqual([]);
    expect((await accept(guest, i)).status).toBe(404);
    expect((await cancel(captain, team, i)).status).toBe(404);
    expect(await isMember(team, guest)).toBe(false);
    // La invitación de OTRO equipo limpia las caducadas de todos.
    await invited(other, await newTeam(other), "td041-x@example.test");
    expect(await h.db("team_invitations").where({ id: i.id }).first()).toBeUndefined();
  });

  it("TD041_LIMIT como mucho 20 pendientes por equipo; una rechazada sigue contando", async () => {
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    const first = await invited(captain, team, guest.email);
    for (let n = 1; n < 20; n++) await invited(captain, team, `td041-tope-${n}@example.test`);
    expect((await decline(guest, first)).status).toBe(204);
    const over = await invite(captain, team, "td041-tope-20@example.test");
    expect([over.status, over.body.error]).toEqual([409, "team_invitations_limit"]);
    expect((await cancel(captain, team, first)).status).toBe(204);
    expect((await invite(captain, team, "td041-tope-20@example.test")).status).toBe(201);
  });

  it("TD041_BAD_EMAIL un correo mal escrito es 400 y no guarda nada", async () => {
    const captain = await person();
    const team = await newTeam(captain);
    for (const email of [undefined, 7, "", "sin-arroba", "a b@example.test", `${"a".repeat(250)}@example.test`]) {
      expect((await post(captain, `/teams/${team}/invitations`, { email })).status, String(email)).toBe(400);
    }
    expect(await sent(captain, team)).toEqual([]);
  });
});

describe("TD-041 · a la vez y sin estados a medias", () => {
  it("TD041_DOUBLE_ACCEPT dos aceptaciones a la vez: una entra, la otra es 404 y hay una sola membresía", async () => {
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    const i = await invited(captain, team, guest.email);
    const both = await slowly("team_members", "INSERT", `NEW.user_id = '${guest.id}'`, () =>
      Promise.all([accept(guest, i), accept(guest, i)]),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(await h.db("team_members").where({ team_id: team, user_id: guest.id })).toHaveLength(1);
    expect(await auditOf(`team:${team}`, "team.invitation_accepted")).toHaveLength(1);
  });

  it("TD041_ACCEPT_VS_CANCEL aceptar y cancelar a la vez: gana una sola", async () => {
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    const i = await invited(captain, team, guest.email);
    const [a, c] = await slowly("team_invitations", "DELETE", `OLD.id = '${i.id}'`, async () => {
      const cancelling = cancel(captain, team, i).then((r) => r);
      await sleep(300);
      return [await accept(guest, i), await cancelling];
    });
    expect([a.status, c.status]).toEqual([404, 204]);
    expect(await isMember(team, guest)).toBe(false);
  });

  it("TD041_ATOMIC si falla el último paso, ni se entra ni se sale a medias", async () => {
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    const i = await invited(captain, team, guest.email);
    expect((await auditFails("team.invitation_accepted", () => accept(guest, i))).status).toBe(500);
    expect(await isMember(team, guest)).toBe(false);
    expect(await sent(captain, team)).toHaveLength(1);
    expect((await accept(guest, i)).status).toBe(200);
    const bot = await mkBot(guest, team);
    expect((await auditFails("team.member_left", () => post(guest, `/teams/${team}/leave`))).status).toBe(500);
    expect(await isMember(team, guest)).toBe(true);
    expect((await h.db("bots").where({ id: bot }).first()).team_id).toBe(team);
  });

  it("TD041_BOT_RACE asignar un bot mientras su dueño sale del equipo no lo deja dentro", async () => {
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    await join(captain, team, guest);
    const bot = await mkBot(guest, null);
    const [added, left] = await slowly("team_members", "DELETE", `OLD.user_id = '${guest.id}'`, async () => {
      const leaving = post(guest, `/teams/${team}/leave`).then((r) => r);
      await sleep(300);
      return [await post(guest, `/teams/${team}/bots`, { botId: bot }), await leaving];
    });
    expect([added.status, left.status]).toEqual([403, 204]);
    expect((await h.db("bots").where({ id: bot }).first()).team_id).toBeNull();
  });
});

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
async function mkBot(owner: Person, teamId: string | null): Promise<string> {
  const name = `TD041-bot-${++seq}`;
  const [{ id }] = await h.db("bots").insert({ name, owner_id: owner.id, team_id: teamId }).returning("id");
  await createLoadoutRevision(h.db, id, LOADOUT as never, { massKg: 0, costCredits: 0, energyBalanceEUs: 0 });
  await h.db("bot_versions").insert({
    bot_id: id,
    version: 1,
    state: "published",
    runtime: "python",
    loadout_revision: 1,
    source: Buffer.from(`# ${name}\n`),
    source_filename: "bot.py",
    artifact_hash: `sha256:${name}`,
    published_at: h.db.fn.now(),
  });
  return id;
}
async function tournament(body: object): Promise<string> {
  const r = await post(organizer, "/tournaments", { name: `TD041 ${++seq}`, ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
}
const teamTournament = () =>
  tournament({
    format: "teams",
    mode: "team_deathmatch",
    rulesetId: "team-deathmatch-mvp",
    rules: { preset: "team_deathmatch", teamSize: 2 },
  });
const entriesOf = (t: string, team: string) => h.db("entries").where({ tournament_id: t, team_id: team });
const consentsOf = (t: string, p: Person) =>
  h.db("team_entry_consents").where({ tournament_id: t, owner_id: p.id }).select("bot_id", "version");
const consent = (who: Person, t: string, teamId: string, botId: string) =>
  request(app).put(`/tournaments/${t}/team-consents/${botId}`).set(as(who)).send({ teamId, version: 1 });

/** Equipo de dos: capitán y miembro, con un bot cada uno, inscrito en un torneo 2v2 con la autorización del miembro. */
async function enteredTeam(t: string) {
  const [captain, mate] = [await person(), await person()];
  const team = await newTeam(captain);
  await join(captain, team, mate);
  const [own, theirs] = [await mkBot(captain, team), await mkBot(mate, team)];
  expect((await consent(mate, t, team, theirs)).status).toBe(200);
  const r = await post(captain, `/tournaments/${t}/team-entries`, {
    teamId: team,
    members: [own, theirs].map((botId) => ({ botId, version: 1 })),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { captain, mate, team, own, theirs };
}

describe("TD-041 · abandonar y quitar miembros", () => {
  it("TD041_LEAVE_OPEN con inscripciones abiertas sale la inscripción del equipo entero y sus autorizaciones", async () => {
    const t = await teamTournament();
    const [x, other] = [await enteredTeam(t), await enteredTeam(t)];
    const captainConsents = await consentsOf(t, x.captain);
    expect((await post(x.mate, `/teams/${x.team}/leave`)).status).toBe(204);
    expect(await isMember(x.team, x.mate)).toBe(false);
    expect(await entriesOf(t, x.team)).toEqual([]);
    expect(await consentsOf(t, x.mate)).toEqual([]);
    // Lo del capitán y el otro equipo no se tocan.
    expect(await consentsOf(t, x.captain)).toEqual(captainConsents);
    expect(await entriesOf(t, other.team)).toHaveLength(2);
    // El bot deja el equipo y sigue siendo suyo.
    const bot = await h.db("bots").where({ id: x.theirs }).first();
    expect([bot.team_id, bot.owner_id]).toEqual([null, x.mate.id]);
    expect((await h.db("bots").where({ id: x.own }).first()).team_id).toBe(x.team);
    const revoked = await auditOf(`tournament:${t}`, "tournament.team_consent_revoked");
    expect(revoked).toHaveLength(1);
    expect(revoked[0].actor_id).toBe(x.mate.id);
    expect(revoked[0].detail).toMatchObject({
      teamId: x.team,
      via: "member_left",
      members: [{ botId: x.theirs, version: 1 }],
    });
    expect(revoked[0].detail.withdrawnEntries).toHaveLength(2);
    expect((await post(x.mate, `/teams/${x.team}/leave`)).status).toBe(403);
  });

  it("TD041_LEAVE_CONSENT_ONLY una autorización sin inscribir también se retira", async () => {
    const t = await teamTournament();
    const [captain, mate] = [await person(), await person()];
    const team = await newTeam(captain);
    await join(captain, team, mate);
    const bot = await mkBot(mate, team);
    expect((await consent(mate, t, team, bot)).status).toBe(200);
    expect((await del(captain, `/teams/${team}/members/${mate.id}`)).status).toBe(204);
    expect(await consentsOf(t, mate)).toEqual([]);
    const [a] = await auditOf(`tournament:${t}`, "tournament.team_consent_revoked");
    expect(a.detail).toMatchObject({ via: "member_removed", withdrawnEntries: [] });
  });

  it("TD041_LEAVE_CLOSED con el torneo ya cerrado, la alineación no cambia", async () => {
    const t = await teamTournament();
    const [x] = [await enteredTeam(t), await enteredTeam(t)];
    const closed = await post(organizer, `/tournaments/${t}/actions/close-entries`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    const before = await entriesOf(t, x.team).orderBy("id");
    const consents = await consentsOf(t, x.mate);
    expect((await post(x.mate, `/teams/${x.team}/leave`)).status).toBe(204);
    expect(await isMember(x.team, x.mate)).toBe(false);
    expect(before).toHaveLength(2);
    expect(await entriesOf(t, x.team).orderBy("id")).toEqual(before);
    expect(await consentsOf(t, x.mate)).toEqual(consents);
    expect(await auditOf(`tournament:${t}`, "tournament.team_consent_revoked")).toEqual([]);
  });

  it("TD041_LEAVE_LEGACY inscrito sin equipo guardado: no sale hasta que el torneo termine", async () => {
    const t = await teamTournament();
    const [captain, mate] = [await person(), await person()];
    const team = await newTeam(captain);
    await join(captain, team, mate);
    const bot = await mkBot(mate, team);
    await h.db("entries").insert({ tournament_id: t, bot_id: bot, version: 1, loadout_revision: 1, frozen: true });
    await h.db("tournaments").where({ id: t }).update({ state: "running" });
    const tries = [() => post(mate, `/teams/${team}/leave`), () => del(admin, `/teams/${team}/members/${mate.id}`)];
    for (const go of tries) {
      const r = await go();
      expect([r.status, r.body.error]).toEqual([409, "team_in_active_tournament"]);
    }
    expect(await isMember(team, mate)).toBe(true);
    expect((await h.db("bots").where({ id: bot }).first()).team_id).toBe(team);
    await h.db("tournaments").where({ id: t }).update({ state: "finished" });
    expect((await post(mate, `/teams/${team}/leave`)).status).toBe(204);
  });

  it("TD041_LEAVE_INDIVIDUAL una inscripción individual no depende del equipo y se conserva", async () => {
    const t = await tournament({ format: "round_robin", mode: "deathmatch", rulesetId: "mvp-default" });
    const [captain, mate] = [await person(), await person()];
    const team = await newTeam(captain);
    await join(captain, team, mate);
    const bot = await mkBot(mate, team);
    const e = await post(mate, `/tournaments/${t}/entries`, { botId: bot, version: 1 });
    expect(e.status, JSON.stringify(e.body)).toBe(201);
    expect((await post(mate, `/teams/${team}/leave`)).status).toBe(204);
    expect(await h.db("entries").where({ tournament_id: t, bot_id: bot })).toHaveLength(1);
  });

  it("TD041_LEAVE_RACE una autorización que entra mientras sale también se retira, sin interbloqueo", async () => {
    const t = await teamTournament();
    const [captain, mate] = [await person(), await person()];
    const team = await newTeam(captain);
    await join(captain, team, mate);
    const bot = await mkBot(mate, team);
    // Como autorizar por la API, parado entre bloquear el bot y guardar.
    const trx = await h.db.transaction();
    await trx("bots").where({ id: bot }).forUpdate();
    const leaving = post(mate, `/teams/${team}/leave`).then((r) => r);
    await sleep(500);
    await trx("team_entry_consents").insert({
      tournament_id: t,
      bot_id: bot,
      team_id: team,
      version: 1,
      owner_id: mate.id,
    });
    await trx.commit();
    expect((await leaving).status).toBe(204);
    expect(await consentsOf(t, mate)).toEqual([]);
    expect(await isMember(team, mate)).toBe(false);
  });

  it("TD041_REMOVE quitar aplica las mismas reglas; repetirlo no hace ni audita nada", async () => {
    const t = await teamTournament();
    const x = await enteredTeam(t);
    const other = await person();
    expect((await del(other, `/teams/${x.team}/members/${x.mate.id}`)).status).toBe(403);
    expect((await del(x.mate, `/teams/${x.team}/members/${x.captain.id}`)).status).toBe(403);
    expect((await del(admin, `/teams/${x.team}/members/${x.mate.id}`)).status).toBe(204);
    expect(await entriesOf(t, x.team)).toEqual([]);
    expect((await del(x.captain, `/teams/${x.team}/members/${x.mate.id}`)).status).toBe(204);
    const rows = await auditOf(`team:${x.team}`, "team.member_removed");
    expect(rows.map((r) => [r.actor_id, r.detail])).toEqual([[admin.id, { memberId: x.mate.id }]]);
  });
});

describe("TD-041 · capitán y administrador", () => {
  const setCaptain = (who: Person, team: string, userId: unknown) =>
    request(app).put(`/teams/${team}/captain`).set(as(who)).send({ userId });

  it("TD041_CAPTAIN_LEAVE el capitán no sale sin nombrar a otro; después, sí", async () => {
    const [captain, mate, other] = [await person(), await person(), await person()];
    const team = await newTeam(captain);
    await join(captain, team, mate);
    for (const r of [
      await post(captain, `/teams/${team}/leave`),
      await del(admin, `/teams/${team}/members/${captain.id}`),
    ]) {
      expect([r.status, r.body.error]).toEqual([409, "captain_required"]);
    }
    expect((await setCaptain(mate, team, mate.id)).status).toBe(403);
    for (const bad of [other.id, "nadie", undefined]) {
      expect((await setCaptain(captain, team, bad)).body.error, String(bad)).toBe("not_a_member");
    }
    const r = await setCaptain(captain, team, mate.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ isCaptain: false, isMember: true });
    const roles = await h.db("team_members").where({ team_id: team }).select("user_id", "role");
    expect(new Map(roles.map((m) => [m.user_id, m.role]))).toEqual(
      new Map([
        [captain.id, "member"],
        [mate.id, "captain"],
      ]),
    );
    // Manda el nuevo, también si nunca había tenido un equipo; el anterior ya no, y puede salir.
    expect((await invite(captain, team, other.email)).status).toBe(403);
    expect((await invite(mate, team, other.email)).status).toBe(201);
    expect((await post(captain, `/teams/${team}/leave`)).status).toBe(204);
    const [a] = await auditOf(`team:${team}`, "team.captain_changed");
    expect([a.actor_id, a.detail]).toEqual([captain.id, { from: captain.id, to: mate.id }]);
  });

  it("TD041_NO_RETURN quien cede y es expulsado no vuelve con una invitación suya, ni a su correo ni a otra cuenta", async () => {
    const [old, next, alt, friend] = [await person(), await person(), await person(), await person()];
    const team = await newTeam(old);
    await join(old, team, next);
    const own = await invited(old, team, old.email);
    const second = await invited(old, team, alt.email);
    const kept = await invited(admin, team, friend.email);
    expect((await setCaptain(old, team, next.id)).status).toBe(200);
    // Ya al ceder: no manda, así que tampoco puede meter a nadie.
    expect((await sent(next, team)).map((i: { id: string }) => i.id)).toEqual([kept.id]);
    expect((await accept(alt, second)).status).toBe(404);
    expect((await del(next, `/teams/${team}/members/${old.id}`)).status).toBe(204);
    expect((await accept(old, own)).status).toBe(404);
    expect((await accept(alt, second)).status).toBe(404);
    expect([await isMember(team, old), await isMember(team, alt)]).toEqual([false, false]);
    const gone = await auditOf(`team:${team}`, "team.invitation_cancelled");
    expect(gone.map((r) => r.detail.via)).toEqual(["captain_changed", "captain_changed"]);
    expect(gone.map((r) => r.detail.invitationId).sort()).toEqual([own.id, second.id].sort());
    // Las de otra persona siguen valiendo.
    expect((await accept(friend, kept)).status).toBe(200);
  });

  it("TD041_LEAVE_INVITES al salir se cancelan las invitaciones que creó, aunque no fuera capitán", async () => {
    // Un miembro administrador invita sin ser capitán, y sale; después deja de ser administrador.
    const [captain, mate, alt] = [await person(), await person(), await person()];
    const team = await newTeam(captain);
    await join(captain, team, mate);
    await h.db("user_roles").insert({ user_id: mate.id, role: "admin" });
    const own = await invited(mate, team, mate.email);
    const second = await invited(mate, team, alt.email);
    const other = await invited(captain, team, "td041-sigue@example.test");
    await h.db("user_roles").where({ user_id: mate.id, role: "admin" }).delete();
    expect((await del(captain, `/teams/${team}/members/${mate.id}`)).status).toBe(204);
    expect((await accept(mate, own)).status).toBe(404);
    expect((await accept(alt, second)).status).toBe(404);
    expect((await sent(captain, team)).map((i: { id: string }) => i.id)).toEqual([other.id]);
    const gone = await auditOf(`team:${team}`, "team.invitation_cancelled");
    expect(gone.map((r) => [r.actor_id, r.detail.via])).toEqual(gone.map(() => [captain.id, "member_removed"]));
    expect(gone).toHaveLength(2);
  });

  it("TD041_MANAGE_RACE renombrar o borrar mientras se cede la capitanía: quien ya no manda, 403", async () => {
    for (const how of ["rename", "delete"]) {
      const [old, next] = [await person(), await person()];
      const team = await newTeam(old);
      await join(old, team, next);
      const [r, c] = await slowly("teams", "UPDATE", `NEW.captain_id = '${next.id}'`, async () => {
        const ceding = setCaptain(old, team, next.id).then((x) => x);
        await sleep(300);
        const path = `/teams/${team}`;
        const late = how === "delete" ? del(old, path) : request(app).patch(path).set(as(old)).send({ name: "Tarde" });
        return [await late, await ceding];
      });
      expect([r.status, c.status], how).toEqual([403, 200]);
      expect(await h.db("teams").where({ id: team, captain_id: next.id }).first()).toBeTruthy();
    }
  });

  it("TD041_ADMIN gestiona un equipo del que no es miembro; un moderador no", async () => {
    const moderator = await seeded(DEV_USERS.moderator);
    const [captain, mate] = [await person(), await person()];
    const team = await newTeam(captain);
    await join(captain, team, mate);
    const i = await invited(captain, team, "td041-admin@example.test");
    expect((await get(moderator, `/teams/${team}/invitations`)).status).toBe(403);
    expect((await cancel(moderator, team, i)).status).toBe(403);
    expect(await sent(admin, team)).toHaveLength(1);
    expect((await cancel(admin, team, i)).status).toBe(204);
    expect(
      (
        await request(app)
          .patch(`/teams/${team}`)
          .set(as(admin))
          .send({ name: `Otro ${++seq}` })
      ).status,
    ).toBe(200);
    expect((await setCaptain(admin, team, mate.id)).status).toBe(200);
    expect((await del(admin, `/teams/${team}/members/${captain.id}`)).status).toBe(204);
    expect((await del(admin, `/teams/${team}`)).status).toBe(204);
  });

  it("TD041_AUDIT todo queda en la auditoría, con identificadores y sin correos ni códigos", async () => {
    const [captain, guest] = [await person(), await person()];
    const team = await newTeam(captain);
    const a = await invited(captain, team, guest.email);
    await cancel(captain, team, a);
    const b = await invited(captain, team, guest.email);
    await decline(guest, b);
    await cancel(captain, team, b);
    const c = await invited(captain, team, guest.email);
    await accept(guest, c);
    await post(guest, `/teams/${team}/leave`);
    const rows = await h
      .db("audit_log")
      .where({ target: `team:${team}` })
      .orderBy("id");
    expect(rows.slice(1).map((r) => [r.action, r.actor_id, r.detail])).toEqual([
      ["team.invitation_created", captain.id, { invitationId: a.id }],
      ["team.invitation_cancelled", captain.id, { invitationId: a.id }],
      ["team.invitation_created", captain.id, { invitationId: b.id }],
      ["team.invitation_declined", guest.id, { invitationId: b.id }],
      ["team.invitation_cancelled", captain.id, { invitationId: b.id }],
      ["team.invitation_created", captain.id, { invitationId: c.id }],
      ["team.invitation_accepted", guest.id, { invitationId: c.id }],
      ["team.member_left", guest.id, { memberId: guest.id }],
    ]);
    const all = JSON.stringify(await h.db("audit_log").select("*"));
    for (const secret of [guest.email, a.code, b.code, c.code]) expect(all).not.toContain(secret);
    // Y la pantalla de auditoría los enseña: no se quedan como campos ocultos.
    const seen = await get(admin, "/admin/audit-log?action=team.member_left&limit=1");
    expect(seen.status).toBe(200);
    expect(seen.body[0].detailFields).toEqual(expect.arrayContaining([expect.objectContaining({ value: guest.id })]));
  });
});
