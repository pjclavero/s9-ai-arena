/**
 * TD-041 · Entrar y salir de un equipo sin estados a medias (ADR-035).
 *
 * ORDEN DE BLOQUEO: equipo → torneos abiertos (por id) → bots (por id) → membresía. Es el de la inscripción de equipo y
 * el del cierre (torneo → bots), con el equipo delante. El equipo se bloquea `FOR NO KEY UPDATE`: dos cambios de
 * miembros se esperan entre sí, y una inscripción, que sólo necesita que el equipo exista (`KEY SHARE` de su FK), no.
 *
 * SALIR (por decisión propia o porque lo quita el capitán o un administrador) aplica las reglas que ya había:
 *  - torneo con inscripciones ABIERTAS: es retirar la autorización del dueño (`deleteTeamEntryConsent`): sale la
 *    inscripción del equipo ENTERO y se borran sus autorizaciones;
 *  - torneo ya CERRADO: la alineación es fija. No se toca nada y sus bots terminan el torneo con ese equipo
 *    (`entries.team_id`);
 *  - inscripción antigua sin equipo guardado (anterior a la 022): su equipo se deduce EN VIVO del bot, así que salir
 *    cambiaría un torneo en marcha: 409 hasta que termine o se retire;
 *  - sus bots dejan el equipo y siguen siendo suyos.
 *
 * Quien deja de mandar o sale se queda sin las invitaciones que creó: tiene sus códigos, y con una a su propio correo
 * (o a otra cuenta suya) volvería a entrar.
 */
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { ApiError, conflict, forbidden, notFound } from "../errors.js";
import { ROLE_RANK } from "../openapi.js";

export interface TeamActor {
  userId: string;
  rank: number;
  correlationId?: string;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

export const TEAM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ¿Es el capitán de ESE equipo o un administrador? */
export function managesTeam(actor: { userId: string; rank: number }, team: Row): boolean {
  return team.captain_id === actor.userId || actor.rank >= ROLE_RANK.admin;
}

/** Equipo bloqueado hasta el final de la transacción. Quién manda se mira DESPUÉS: la capitanía pudo cambiar. */
export async function lockTeam(trx: Db, teamId: string): Promise<Row> {
  if (!TEAM_UUID_RE.test(teamId)) throw notFound();
  const team = await trx("teams").where({ id: teamId }).forNoKeyUpdate().first();
  if (!team) throw notFound();
  return team;
}

export async function lockManagedTeam(trx: Db, actor: TeamActor, teamId: string): Promise<Row> {
  const team = await lockTeam(trx, teamId);
  if (!managesTeam(actor, team)) throw forbidden("Solo el capitán del equipo puede hacer esto");
  return team;
}

/** Torneos abiertos en los que el equipo cuenta con algún bot de esa persona (inscrito o autorizado). */
const OPEN_TOURNAMENTS = `
  SELECT t.id FROM tournaments t
   WHERE t.state = 'open' AND (
     EXISTS (SELECT 1 FROM entries e JOIN bots b ON b.id = e.bot_id
              WHERE e.tournament_id = t.id AND e.team_id = :team AND b.owner_id = :user)
     OR EXISTS (SELECT 1 FROM team_entry_consents c
                 WHERE c.tournament_id = t.id AND c.team_id = :team AND c.owner_id = :user))
   ORDER BY t.id`;

/** Mientras tanto entró una inscripción o autorización en un torneo sin bloquear: se deshace y se repite. */
class Retry extends Error {}

async function leaveTournaments(trx: Db, actor: TeamActor, team: Row, userId: string, via: string): Promise<void> {
  const who = { team: team.id, user: userId };
  const open: { rows: { id: string }[] } = await trx.raw(`${OPEN_TOURNAMENTS} FOR UPDATE OF t`, who);
  await trx("bots").where({ team_id: team.id, owner_id: userId }).orderBy("id").forUpdate();

  const live = await trx("entries as e")
    .join("bots as b", "b.id", "e.bot_id")
    .join("tournaments as t", "t.id", "e.tournament_id")
    .where({ "b.team_id": team.id, "b.owner_id": userId, "t.format": "teams" })
    .whereNull("e.team_id")
    .whereNotIn("t.state", ["finished", "cancelled"])
    .first("t.name");
  if (live) {
    throw conflict(
      "team_in_active_tournament",
      `Un bot de esa persona juega con el equipo en el torneo «${live.name}», que aún no ha terminado. ` +
        "Podrá salir cuando termine o cuando se retire esa inscripción.",
    );
  }

  for (const { id: tournamentId } of open.rows) {
    const entered = await trx("entries as e")
      .join("bots as b", "b.id", "e.bot_id")
      .where({ "e.tournament_id": tournamentId, "e.team_id": team.id, "b.owner_id": userId })
      .first("e.id");
    const withdrawn = entered
      ? await trx("entries")
          .where({ tournament_id: tournamentId, team_id: team.id, frozen: false })
          .del()
          .returning(["id", "bot_id", "version", "loadout_revision"])
      : [];
    const consents: Row[] = await trx("team_entry_consents")
      .where({ tournament_id: tournamentId, team_id: team.id, owner_id: userId })
      .del()
      .returning(["bot_id", "version"]);
    if (consents.length + withdrawn.length === 0) continue;
    await audit(trx, {
      actorId: actor.userId,
      action: "tournament.team_consent_revoked",
      target: `tournament:${tournamentId}`,
      detail: {
        teamId: team.id,
        via,
        members: consents.map((c) => ({ botId: c.bot_id, version: c.version })),
        withdrawnEntries: withdrawn,
      },
      correlationId: actor.correlationId,
    });
  }
}

/** Con el equipo bloqueado. Se borran por quién las creó y no por su correo: eso diría de quién es cada uno. */
async function cancelInvitationsBy(trx: Db, actor: TeamActor, teamId: string, userId: string, via: string) {
  const gone: { id: string }[] = await trx("team_invitations")
    .where({ team_id: teamId, invited_by: userId })
    .del()
    .returning("id");
  for (const { id } of gone) {
    await audit(trx, {
      actorId: actor.userId,
      action: "team.invitation_cancelled",
      target: `team:${teamId}`,
      detail: { invitationId: id, via },
      correlationId: actor.correlationId,
    });
  }
}

/** Saca a una persona del equipo con todo lo que eso arrastra, o no hace nada. Devuelve si era miembro. */
async function endMembership(db: Db, actor: TeamActor, teamId: string, userId: string): Promise<boolean> {
  const self = actor.userId === userId;
  const action = self ? "member_left" : "member_removed";
  const attempt = () =>
    db.transaction(async (trx) => {
      const team = self ? await lockTeam(trx, teamId) : await lockManagedTeam(trx, actor, teamId);
      if (!TEAM_UUID_RE.test(userId)) throw notFound();
      if (userId === team.captain_id) {
        throw conflict(
          "captain_required",
          "El capitán no puede salir de su propio equipo: antes hay que nombrar capitán a otro miembro o borrar el equipo",
        );
      }
      if (!(await trx("team_members").where({ team_id: team.id, user_id: userId }).first("user_id"))) return false;
      await leaveTournaments(trx, actor, team, userId, action);
      await trx("team_members").where({ team_id: team.id, user_id: userId }).delete();
      // Un bot de quien ya no está deja el equipo: si no, representaría a uno del que su dueño no forma parte.
      await trx("bots").where({ team_id: team.id, owner_id: userId }).update({ team_id: null });
      await cancelInvitationsBy(trx, actor, team.id, userId, action);
      // Hecho ya todo, no puede quedar nada suyo con este equipo en un torneo abierto.
      const left = await trx.raw(OPEN_TOURNAMENTS, { team: team.id, user: userId });
      if (left.rows.length > 0) throw new Retry();
      await audit(trx, {
        actorId: actor.userId,
        action: `team.${action}`,
        target: `team:${team.id}`,
        detail: { memberId: userId },
        correlationId: actor.correlationId,
      });
      return true;
    });
  for (let i = 0; i < 5; i++) {
    try {
      return await attempt();
    } catch (e) {
      if (!(e instanceof Retry)) throw e;
    }
  }
  throw new ApiError(409, "team_busy", "Las inscripciones del equipo están cambiando ahora mismo: vuelve a intentarlo");
}

export async function leaveTeam(db: Db, actor: TeamActor, teamId: string): Promise<void> {
  if (!(await endMembership(db, actor, teamId, actor.userId))) throw forbidden("No eres miembro de este equipo");
}

/** Quien ya no es miembro no da error: repetirlo no hace nada. Quitarse a uno mismo es abandonar. */
export async function removeMember(db: Db, actor: TeamActor, teamId: string, userId: string): Promise<void> {
  await endMembership(db, actor, teamId, userId.toLowerCase());
}

/** Nombra capitán a otro MIEMBRO. El anterior sigue en el equipo como miembro. */
export async function setCaptain(db: Db, actor: TeamActor, teamId: string, userId: unknown): Promise<Row> {
  const id = typeof userId === "string" ? userId.toLowerCase() : "";
  return db.transaction(async (trx) => {
    const team = await lockManagedTeam(trx, actor, teamId);
    if (team.captain_id === id) return team;
    const member =
      TEAM_UUID_RE.test(id) && (await trx("team_members").where({ team_id: team.id, user_id: id }).first("user_id"));
    if (!member) throw conflict("not_a_member", "Sólo un miembro del equipo puede ser su capitán");
    const [updated] = await trx("teams").where({ id: team.id }).update({ captain_id: id }).returning("*");
    await trx("team_members").where({ team_id: team.id, user_id: team.captain_id }).update({ role: "member" });
    await trx("team_members").where({ team_id: team.id, user_id: id }).update({ role: "captain" });
    await cancelInvitationsBy(trx, actor, team.id, team.captain_id, "captain_changed");
    // Como al crear un equipo: sin el rol, el contrato no le dejaría gestionarlo.
    await trx("user_roles").insert({ user_id: id, role: "team_captain" }).onConflict(["user_id", "role"]).ignore();
    await audit(trx, {
      actorId: actor.userId,
      action: "team.captain_changed",
      target: `team:${team.id}`,
      detail: { from: team.captain_id, to: id },
      correlationId: actor.correlationId,
    });
    return updated;
  });
}
