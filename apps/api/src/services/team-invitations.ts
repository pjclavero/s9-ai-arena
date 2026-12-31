/**
 * TD-041 · Invitaciones a un equipo (ADR-032). Nadie entra en un equipo sin aceptar.
 *
 *  - SIN ORÁCULO. Invitar no consulta `users`: hace lo mismo, tarda lo mismo y responde lo mismo tenga el correo cuenta
 *    o no, esté bloqueada o ya sea miembro. Lo que el capitán ve después tampoco cambia solo: que alguien la rechace
 *    demostraría que hay una cuenta, así que una invitación RECHAZADA le sigue saliendo pendiente, cuenta para el tope y
 *    se puede cancelar como cualquier otra. Sólo aceptar (que es decisión de la persona) se nota.
 *  - CÓDIGO. La plataforma no comprueba que un correo sea de quien lo registra. Por eso ver la invitación no basta para
 *    entrar: hace falta el código que el capitán recibe UNA vez y entrega en mano. En la BD sólo queda su huella.
 *  - CADUCA a los 14 días, con 20 vivas como mucho por equipo: sin tope, una cuenta podría llenar la plataforma de
 *    invitaciones a correos ajenos. El correo se borra al aceptar, al cancelar o, ya caducada, con la siguiente
 *    invitación de cualquier equipo. La auditoría guarda identificadores, nunca el correo ni el código.
 *  - Todo cambio bloquea antes el equipo: de dos respuestas a la vez sólo vale una.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { hashToken } from "../auth/tokens.js";
import { ApiError, badRequest, conflict, notFound } from "../errors.js";
import { TEAM_UUID_RE, lockManagedTeam, lockTeam, type TeamActor } from "./team-membership.js";

export const TEAM_INVITATION_DAYS = 14;
export const TEAM_INVITATIONS_MAX = 20;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX = 254;
/** Base 32 de Crockford (sin I, L, O ni U): 12 símbolos son 60 bits. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

export interface SentInvitation {
  id: string;
  email: string;
  createdAt: string;
  expiresAt: string;
}
export interface ReceivedInvitation {
  id: string;
  teamId: string;
  teamName: string;
  invitedBy: string | null;
  createdAt: string;
  expiresAt: string;
}

const iso = (d: unknown) => new Date(d as string).toISOString();
const sentView = (r: Row): SentInvitation => ({
  id: r.id,
  email: r.email,
  createdAt: iso(r.created_at),
  expiresAt: iso(r.expires_at),
});

function newCode(): string {
  const s = [...randomBytes(12)].map((b) => ALPHABET[b & 31]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

/** Tolera minúsculas, espacios y guiones, y las letras que se confunden al dictarlo. */
const hashCode = (code: string) =>
  hashToken(
    code
      .toUpperCase()
      .replace(/[\s-]/g, "")
      .replace(/O/g, "0")
      .replace(/[IL]/g, "1"),
  );

function codeMatches(code: unknown, stored: string): boolean {
  if (typeof code !== "string" || code.length > 64) return false;
  return timingSafeEqual(Buffer.from(hashCode(code), "hex"), Buffer.from(stored, "hex"));
}

export async function createTeamInvitation(
  db: Db,
  actor: TeamActor,
  teamId: string,
  rawEmail: unknown,
): Promise<{ invitation: SentInvitation; code: string }> {
  const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > EMAIL_MAX || email.includes("\0")) throw badRequest("email inválido");
  const code = newCode();
  return db.transaction(async (trx) => {
    const team = await lockManagedTeam(trx, actor, teamId);
    // Las caducadas, de cualquier equipo. SKIP LOCKED: dos altas a la vez no se esperan en círculo.
    await trx.raw(`
      DELETE FROM team_invitations WHERE id IN (
        SELECT id FROM team_invitations WHERE expires_at <= now() FOR UPDATE SKIP LOCKED)`);
    const [{ n }] = await trx("team_invitations").where({ team_id: team.id }).count("* as n");
    if (Number(n) >= TEAM_INVITATIONS_MAX) {
      throw conflict(
        "team_invitations_limit",
        `El equipo ya tiene ${TEAM_INVITATIONS_MAX} invitaciones pendientes: cancela alguna o espera a que caduque`,
      );
    }
    const [row] = await trx("team_invitations")
      .insert({
        team_id: team.id,
        email,
        code_hash: hashCode(code),
        invited_by: actor.userId,
        expires_at: trx.raw("now() + ?::int * interval '1 day'", [TEAM_INVITATION_DAYS]),
      })
      .onConflict(["team_id", "email"])
      .ignore()
      .returning(["id", "email", "created_at", "expires_at"]);
    if (!row) {
      throw conflict(
        "invitation_pending",
        "Ese correo ya tiene una invitación pendiente de este equipo: cancélala si quieres enviar otra",
      );
    }
    await audit(trx, {
      actorId: actor.userId,
      action: "team.invitation_created",
      target: `team:${team.id}`,
      detail: { invitationId: row.id },
      correlationId: actor.correlationId,
    });
    return { invitation: sentView(row), code };
  });
}

/** Las que ve quien gestiona el equipo. No distingue las rechazadas: tampoco lo dice en ningún campo. */
export async function listSentInvitations(db: Db, teamId: string): Promise<SentInvitation[]> {
  const rows = await db("team_invitations")
    .where({ team_id: teamId })
    .where("expires_at", ">", db.fn.now())
    .orderBy([
      { column: "created_at", order: "desc" },
      { column: "id", order: "desc" },
    ])
    .select("id", "email", "created_at", "expires_at");
  return rows.map(sentView);
}

export async function cancelTeamInvitation(db: Db, actor: TeamActor, teamId: string, id: string): Promise<void> {
  await db.transaction(async (trx) => {
    const team = await lockManagedTeam(trx, actor, teamId);
    const gone =
      TEAM_UUID_RE.test(id) &&
      (await trx("team_invitations").where({ id, team_id: team.id }).where("expires_at", ">", trx.fn.now()).delete());
    if (!gone) throw notFound("Esa invitación ya no está pendiente");
    await audit(trx, {
      actorId: actor.userId,
      action: "team.invitation_cancelled",
      target: `team:${team.id}`,
      detail: { invitationId: id },
      correlationId: actor.correlationId,
    });
  });
}

/**
 * Invitaciones que esa persona puede responder: las vivas a SU correo, sin rechazar y de equipos en los que no está. A
 * quien ya es miembro no se le enseña: si la aceptara, desaparecería sin entrar nadie y eso diría de quién es el correo.
 */
const answerable = (db: Db, userId: string) =>
  db("team_invitations as i")
    .join("users as u", "u.email", "i.email")
    .where("u.id", userId)
    .whereNull("i.declined_at")
    .where("i.expires_at", ">", db.fn.now())
    .whereNotExists(
      db("team_members as m").select("m.user_id").whereRaw("m.team_id = i.team_id").where("m.user_id", userId),
    );

export async function listReceivedInvitations(db: Db, userId: string): Promise<ReceivedInvitation[]> {
  const rows: Row[] = await answerable(db, userId)
    .join("teams as t", "t.id", "i.team_id")
    .leftJoin("users as c", "c.id", "i.invited_by")
    .orderBy([
      { column: "i.created_at", order: "desc" },
      { column: "i.id", order: "desc" },
    ])
    .limit(100)
    .select("i.id", "i.team_id", "t.name", "c.display_name", "i.created_at", "i.expires_at");
  return rows.map((r) => ({
    id: r.id,
    teamId: r.team_id,
    teamName: r.name,
    invitedBy: r.display_name ?? null,
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
  }));
}

/** Responde con el equipo bloqueado. Ajena, inexistente, caducada o ya respondida: el mismo 404. */
async function answer<T>(
  db: Db,
  actor: TeamActor,
  id: string,
  fn: (trx: Db, team: Row, invitation: Row) => Promise<T>,
): Promise<T> {
  const missing = () => notFound("Esa invitación ya no está disponible");
  if (!TEAM_UUID_RE.test(id)) throw missing();
  const found = await answerable(db, actor.userId).where("i.id", id).first("i.team_id");
  if (!found) throw missing();
  return db.transaction(async (trx) => {
    const team = await lockTeam(trx, found.team_id);
    const invitation = await answerable(trx, actor.userId).where("i.id", id).first("i.id", "i.code_hash");
    if (!invitation) throw missing();
    return fn(trx, team, invitation);
  });
}

export async function acceptTeamInvitation(db: Db, actor: TeamActor, id: string, code: unknown): Promise<Row> {
  return answer(db, actor, id, async (trx, team, invitation) => {
    if (!codeMatches(code, invitation.code_hash)) {
      throw new ApiError(
        403,
        "invitation_code_invalid",
        "El código no es el de esta invitación: pídeselo a quien te ha invitado",
      );
    }
    await trx("team_invitations").where({ id: invitation.id }).delete();
    await trx("team_members").insert({ team_id: team.id, user_id: actor.userId, role: "member" });
    await audit(trx, {
      actorId: actor.userId,
      action: "team.invitation_accepted",
      target: `team:${team.id}`,
      detail: { invitationId: invitation.id },
      correlationId: actor.correlationId,
    });
    return team;
  });
}

export async function declineTeamInvitation(db: Db, actor: TeamActor, id: string): Promise<void> {
  await answer(db, actor, id, async (trx, team, invitation) => {
    await trx("team_invitations").where({ id: invitation.id }).update({ declined_at: trx.fn.now() });
    await audit(trx, {
      actorId: actor.userId,
      action: "team.invitation_declined",
      target: `team:${team.id}`,
      detail: { invitationId: invitation.id },
      correlationId: actor.correlationId,
    });
  });
}
