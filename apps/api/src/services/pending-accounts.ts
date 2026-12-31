/**
 * W-13 · Cuentas creadas por un administrador (ADR-030). No hay correo: el administrador recibe UNA vez el token del
 * enlace de activación y lo entrega a mano; la persona elige su contraseña y la cuenta nace en ese momento.
 *
 *  - Una cuenta pendiente vive en `pending_accounts`, no en `users`: no hay contraseña, sesión, rol, bot ni
 *    recuperación que valga hasta activarla, y tampoco hace falta acordarse de excluirla en ninguna parte.
 *  - Token de 192 bits; en la BD sólo su huella. Regenerar la sustituye y revocar la borra: el enlace anterior muere en
 *    el acto. No sale en los listados, en la auditoría ni en ninguna URL que llegue al servidor.
 *  - Activar borra la fila (`DELETE … RETURNING`) y crea el usuario, con el mismo id, en una transacción: de dos
 *    activaciones a la vez sólo gana una, y si algo falla el enlace sigue valiendo.
 *  - Cada enlace conserva la fecha con la que se generó: cambiar la caducidad no toca los ya entregados.
 */
import { randomBytes } from "node:crypto";
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { hashPassword, passwordPolicyViolation } from "../auth/passwords.js";
import { hashToken } from "../auth/tokens.js";
import { badRequest, conflict, notFound, unauthorized } from "../errors.js";
import { applyCursor, cursorTsSql, decodeCursor, encodeCursor, runCursorQuery } from "../serialize.js";
import { requireActorStillAdmin, type Ctx } from "./account-recovery.js";
import { activationLinkHours } from "./registration.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX = 254;
const DISPLAY_NAME_MAX = 48;
const INVALID_LINK = "El enlace de activación no vale: ha caducado, ya se usó o se cambió por otro";
const EMAIL_TAKEN = "Ya existe una cuenta con ese email";

export interface PendingAccountView {
  id: string;
  email: string;
  displayName: string;
  createdAt: string;
  /** `revoked`: no hay ningún enlace que valga hasta que se genere otro. */
  linkState: "active" | "expired" | "revoked";
  linkExpiresAt: string | null;
}

/** Lo único que sale con el token en claro, y sólo en la respuesta que lo genera. */
export interface IssuedActivationLink {
  account: PendingAccountView;
  token: string;
}

type Row = Record<string, any>;

const COLUMNS = ["id", "email", "display_name", "created_at", "link_expires_at"];
const LINK_STATE = `CASE WHEN token_hash IS NULL THEN 'revoked' WHEN link_expires_at > now() THEN 'active'
  ELSE 'expired' END AS link_state`;

const view = (r: Row): PendingAccountView => ({
  id: r.id,
  email: r.email,
  displayName: r.display_name,
  createdAt: new Date(r.created_at).toISOString(),
  linkState: r.link_state,
  linkExpiresAt: r.link_expires_at ? new Date(r.link_expires_at).toISOString() : null,
});

const newLinkToken = (): string => randomBytes(24).toString("base64url");
export const isUniqueViolation = (e: unknown): boolean => (e as { code?: string }).code === "23505";
export const emailTaken = () => conflict("email_taken", EMAIL_TAKEN);

/** Alta de un usuario normal, con los roles de siempre. La usan el registro y la activación. */
export async function insertUserAccount(
  db: Db,
  a: { id?: string; email: string; passwordHash: string; displayName: string },
): Promise<Row> {
  const [user] = await db("users")
    .insert({
      ...(a.id ? { id: a.id } : {}),
      email: a.email,
      password_hash: a.passwordHash,
      display_name: a.displayName,
    })
    .returning("*");
  // Una cuenta nueva es usuario y desarrolladora: puede crear bots y subir código.
  await db("user_roles").insert([
    { user_id: user.id, role: "user" },
    { user_id: user.id, role: "developer" },
  ]);
  return user;
}

/** Correo reservado por un enlace VIVO: nadie se adelanta con el registro abierto. Caducado o revocado, no reserva. */
export async function emailReservedByLink(db: Db, email: string): Promise<boolean> {
  return !!(await db("pending_accounts").where({ email }).where("link_expires_at", ">", db.fn.now()).first("id"));
}

/** Pendientes de verdad: si el correo ya tiene cuenta (se registró por su lado), no queda nada que activar. */
export async function listPendingAccounts(
  db: Db,
  p: { limit: number; cursor?: string },
): Promise<{ items: PendingAccountView[]; nextCursor?: string }> {
  const cursor = decodeCursor(p.cursor);
  const q = applyCursor(
    db("pending_accounts as p")
      .select(...COLUMNS, db.raw(LINK_STATE), db.raw(cursorTsSql("p.created_at")))
      .whereNotExists(db("users as u").select("u.id").whereRaw("u.email = p.email"))
      .orderBy([
        { column: "p.created_at", order: "desc" },
        { column: "p.id", order: "desc" },
      ])
      .limit(p.limit + 1),
    cursor,
    "p.created_at",
    ["p.id"],
  );
  const rows = await runCursorQuery(q, cursor);
  const page = rows.slice(0, p.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(view),
    nextCursor: rows.length > p.limit ? encodeCursor(last, [last.id]) : undefined,
  };
}

async function readPending(t: Db, id: string): Promise<PendingAccountView> {
  const [row] = await t("pending_accounts")
    .where({ id })
    .select(...COLUMNS, t.raw(LINK_STATE));
  return view(row);
}

const linkFields = (db: Db, token: string, hours: number) => ({
  token_hash: hashToken(token),
  link_expires_at: db.raw("now() + ?::int * interval '1 hour'", [hours]),
});

export async function createPendingAccount(
  db: Db,
  ctx: Ctx,
  input: { email?: unknown; displayName?: unknown },
): Promise<IssuedActivationLink> {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > EMAIL_MAX || email.includes("\0")) throw badRequest("email inválido");
  const displayName = typeof input.displayName === "string" ? input.displayName.trim() : "";
  if (!displayName || displayName.length > DISPLAY_NAME_MAX || displayName.includes("\0")) {
    throw badRequest(`displayName obligatorio (máx. ${DISPLAY_NAME_MAX})`);
  }
  const token = newLinkToken();
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    await requireActorStillAdmin(t, ctx.actorId);
    if (await t("users").where({ email }).first("id")) throw emailTaken();
    const hours = await activationLinkHours(t);
    const [row] = await t("pending_accounts")
      .insert({ email, display_name: displayName, created_by: ctx.actorId, ...linkFields(t, token, hours) })
      .onConflict("email")
      .ignore()
      .returning(["id"]);
    if (!row) {
      throw conflict(
        "account_pending",
        "Ya hay una cuenta pendiente con ese email: genera un enlace nuevo desde la lista",
      );
    }
    await audit(t, {
      actorId: ctx.actorId,
      action: "admin.account.created",
      target: `user:${row.id}`,
      detail: { expiresInHours: hours },
      correlationId: ctx.correlationId,
    });
    return { account: await readPending(t, row.id), token };
  });
}

/** Fila de la cuenta, bloqueada hasta el final de la transacción (se serializa con la activación). */
async function lockPending(t: Db, id: string): Promise<Row> {
  const row = await t("pending_accounts").where({ id }).forUpdate().first("id", "email", "token_hash");
  if (!row) throw notFound("Esa cuenta ya no está pendiente: puede que se haya activado");
  return row;
}

export async function regenerateActivationLink(db: Db, ctx: Ctx, id: string): Promise<IssuedActivationLink> {
  const token = newLinkToken();
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    await requireActorStillAdmin(t, ctx.actorId);
    const before = await lockPending(t, id);
    if (await t("users").where({ email: before.email }).first("id")) throw emailTaken();
    const hours = await activationLinkHours(t);
    await t("pending_accounts")
      .where({ id })
      .update(linkFields(t, token, hours));
    await audit(t, {
      actorId: ctx.actorId,
      action: "admin.account.link_regenerated",
      target: `user:${id}`,
      detail: { expiresInHours: hours, previousLinkVoided: before.token_hash !== null },
      correlationId: ctx.correlationId,
    });
    return { account: await readPending(t, id), token };
  });
}

/** Deja la cuenta pendiente y sin enlace. Repetirlo no hace nada (ni audita otra vez). */
export async function revokeActivationLink(db: Db, ctx: Ctx, id: string): Promise<PendingAccountView> {
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    await requireActorStillAdmin(t, ctx.actorId);
    const before = await lockPending(t, id);
    await t("pending_accounts").where({ id }).update({ token_hash: null, link_expires_at: null });
    if (before.token_hash !== null) {
      await audit(t, {
        actorId: ctx.actorId,
        action: "admin.account.link_revoked",
        target: `user:${id}`,
        correlationId: ctx.correlationId,
      });
    }
    return readPending(t, id);
  });
}

/** Canje del enlace. Devuelve el correo con el que se entra: lo escribió el administrador, no quien activa. */
export async function activateAccount(
  db: Db,
  ctx: { correlationId?: string; ip?: string },
  token: unknown,
  password: unknown,
): Promise<{ email: string }> {
  if (typeof token !== "string" || token === "" || token.length > 256) throw badRequest("token obligatorio");
  const live = (d: Db) =>
    d("pending_accounts")
      .where({ token_hash: hashToken(token) })
      .where("link_expires_at", ">", d.fn.now());
  const found = await live(db).first("email", "display_name");
  if (!found) throw unauthorized(INVALID_LINK);
  const violation = passwordPolicyViolation(password, undefined, {
    email: found.email,
    displayName: found.display_name,
  });
  if (violation) throw badRequest(violation);
  const passwordHash = await hashPassword(password as string);
  try {
    return await db.transaction(async (trx) => {
      const t = trx as unknown as Db;
      // El enlace se vuelve a comprobar AQUÍ: pudo usarse, regenerarse, revocarse o caducar mientras tanto.
      const [p] = await live(t).delete().returning(["id", "email", "display_name", "created_by"]);
      if (!p) throw unauthorized(INVALID_LINK);
      await insertUserAccount(t, { id: p.id, email: p.email, passwordHash, displayName: p.display_name });
      await audit(t, {
        actorId: p.id,
        action: "auth.account.activated",
        target: `user:${p.id}`,
        detail: { issuedBy: p.created_by ?? null, ip: ctx.ip ?? null },
        correlationId: ctx.correlationId,
      });
      return { email: p.email as string };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw emailTaken();
    throw e;
  }
}
