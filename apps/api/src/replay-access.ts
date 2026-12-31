/**
 * PRC (TD-004) · Política CANÓNICA de acceso a replays. ÚNICA autoridad.
 *
 * Todo camino que entregue bytes o metadatos de un replay al exterior pasa por
 * aquí ANTES de leer el archivo: `GET /replays` (listado), `GET /replays/{id}`
 * (archivo), `/index`, `/segment`, `POST /verify` y las rutas `/public/replays*`.
 * El gateway ya no enruta `/replays*` al replay-service (responde 404), así que
 * no queda otro camino desde fuera.
 *
 * Quién puede leer el replay de la batalla B (cualquiera de estas):
 *  1. STAFF: rol >= moderator (moderator, admin). Supervisan juego limpio y
 *     ven cualquier partida.
 *  1b. ORGANIZADOR (#306): rol >= organizer SÓLO en las batallas de los torneos que
 *     ÉL creó (`tournaments.created_by`). El rol organizer es global, pero lo que
 *     concede sobre datos ajenos no lo es: ni batallas de práctica, ni torneos de otros.
 *  2. PARTICIPANTE: dueño (`bots.owner_id`) de algún bot que participó en B.
 *  3. EQUIPO: miembro (`team_members`) del equipo (`bots.team_id`) de algún bot
 *     participante cuya visibilidad NO sea `private` (`team` o `public`). Mismo
 *     criterio que TD-005 (`POST /battles`, `rating-history`): un bot `private`
 *     no se comparte ni con su equipo.
 *  3b. CREADOR (V-03): quien creó la batalla de práctica B, aunque ningún bot sea suyo. Consta en su trabajo
 *     `run_battle` (`requestedBy`, routes/battles.ts); las anteriores a ese dato no lo tienen.
 *  4. PÚBLICO (anónimos y ajenos): SÓLO si `S9_PUBLIC_REPLAYS_ENABLED` está
 *     activada explícitamente Y B está `finished` Y B es MOSTRABLE EN PÚBLICO
 *     (`wherePubliclyShowable`): NINGÚN bot participante es no-público
 *     (`private`/`team`), o B pertenece a un torneo AUTORIZADO para retransmisión
 *     (`tournaments.broadcast`, VISIBILIDAD 2026-11). Activar la capability NO
 *     publica todos los ficheros: una batalla suelta con un bot privado sigue
 *     siendo privada (coherente con la visibilidad de bots, TD-005/TD-047).
 *     Mostrar una batalla en público NO publica sus bots: sólo su proyección de
 *     competición (nombre, versión, bando, resultado, stats deportivas); la ficha
 *     (`GET /bots/{id}`) y el código siguen detrás de `canSeeBot`/`canReadSource`.
 *
 * PRE-1 · Esto decide quién LEE. Qué representación recibe (fichero crudo o
 * proyección pública de competición) lo decide `replay-projection.ts`: el crudo
 * sólo para moderator/admin o el dueño de TODOS los bots participantes, con
 * `S9_PUBLIC_REPLAYS_ENABLED` activada o no.
 *
 * En cualquier otro caso: 404 `not_found`, IDÉNTICO al de un id que no existe o
 * de una batalla sin replay (sin enumeración por UUID: ni el código ni el
 * mensaje distinguen «no existe» de «no autorizado»).
 */
import type { Request } from "express";
import type { Db } from "./db/connection.js";
import { ROLE_RANK } from "./openapi.js";
import { notFound } from "./errors.js";

type Auth = Request["auth"];
type Knexish = Db;

/** Mensaje único de denegación: el mismo para inexistente, sin replay y no autorizado. */
export const REPLAY_NOT_FOUND_MESSAGE = "Replay no encontrado";
export const replayNotFound = () => notFound(REPLAY_NOT_FOUND_MESSAGE);

/**
 * STAFF de lectura: moderator o admin. #306: el organizer YA NO lo es (antes
 * `>= organizer`); su alcance es el de `organizerManages*`, acotado a sus torneos.
 */
export function isReplayStaff(auth: Auth): boolean {
  return (auth?.rank ?? 0) >= ROLE_RANK.moderator;
}

/** Rol organizer o superior CON sesión: sólo entonces tiene sentido «mis torneos». */
function organizerUserId(auth: Auth): string | null {
  return auth?.userId && (auth.rank ?? 0) >= ROLE_RANK.organizer ? auth.userId : null;
}

/**
 * #306 · El solicitante es organizador (rol >= organizer) Y creó este torneo. Para los
 * moderator/admin la respuesta es irrelevante (ya son staff). Fail-closed.
 */
export async function organizerCreatedTournament(db: Knexish, auth: Auth, tournamentId: unknown): Promise<boolean> {
  const uid = organizerUserId(auth);
  if (!uid || typeof tournamentId !== "string" || !tournamentId) return false;
  const row = await db("tournaments")
    .where({ id: tournamentId, created_by: uid })
    .first("id")
    .catch(() => null);
  return !!row;
}

/**
 * Restringe una consulta sobre `battles` a las que el solicitante puede leer
 * por las vías 1b-4 (la 1, staff, no filtra). Una sola definición para el
 * listado y para el acceso por id: imposible que diverjan.
 */
export function whereReplayReadable(db: Knexish, q: any, auth: Auth, publicEnabled: boolean): any {
  if (isReplayStaff(auth)) return q;
  const userId = auth?.userId ?? null;
  return q.where((w: any) => {
    let any = false;
    const orgId = organizerUserId(auth);
    if (orgId) {
      // #306 · el organizador lee las batallas de SUS torneos (creados por él), en cualquier estado.
      any = true;
      w.whereExists(
        db("tournaments").whereRaw("tournaments.id = battles.tournament_id").where("tournaments.created_by", orgId),
      );
    }
    if (userId) {
      const own = (x: any) =>
        x.whereExists(
          db("participants")
            .join("bots", "bots.id", "participants.bot_id")
            .whereRaw("participants.battle_id = battles.id")
            .where((p: any) =>
              p
                .where("bots.owner_id", userId)
                .orWhere((t: any) =>
                  t
                    .whereNot("bots.visibility", "private")
                    .whereNotNull("bots.team_id")
                    .whereExists(
                      db("team_members")
                        .whereRaw("team_members.team_id = bots.team_id")
                        .where("team_members.user_id", userId),
                    ),
                ),
            ),
        );
      if (any) w.orWhere(own);
      else w.where(own);
      any = true;
      // V-03 · su creador, por el trabajo que la encoló (clave única: una fila por batalla).
      w.orWhereExists(
        db("jobs")
          .whereRaw("jobs.dedupe_key = 'run_battle:' || battles.id::text")
          .whereRaw("jobs.payload->>'requestedBy' = ?", [userId]),
      );
    }
    if (publicEnabled) {
      const pub = (x: any) => wherePublicReplay(db, x);
      if (any) w.orWhere(pub);
      else w.where(pub);
      any = true;
    }
    // Sin sesión y sin capability pública: nada es legible.
    if (!any) w.whereRaw("false");
  });
}

/**
 * Batalla con replay que el solicitante PUEDE leer, o 404 uniforme. Se llama
 * antes de abrir ningún archivo.
 */
export async function getReadableReplayBattleOr404(
  db: Db,
  battleId: string,
  auth: Auth,
  publicEnabled: boolean,
): Promise<Record<string, any>> {
  let q = db("battles").where("battles.id", battleId).whereNotNull("battles.replay_ref").select("battles.*");
  q = whereReplayReadable(db, q, auth, publicEnabled);
  const battle = await q.first().catch(() => null); // id no-UUID ⇒ mismo 404
  if (!battle) throw replayNotFound();
  return battle;
}

/**
 * VISIBILIDAD (2026-11) · ÚNICA definición de «la batalla se puede MOSTRAR en
 * público» (BROADCAST_VISIBILITY ≠ BOT_VISIBILITY). Cualquiera de:
 *  - ningún bot participante es no-público (la regla histórica), o
 *  - la batalla es de un torneo con `broadcast = true`: el torneo autoriza su
 *    retransmisión pública. Lo fija el organizador al crearlo y no cambia; quien
 *    inscribe un bot lo sabe antes de inscribirlo. La política es del TORNEO,
 *    nunca del bot: participar no cambia `bots.visibility` ni `code_public`.
 * La usan el replay público (vía 4), el directo público (battle-access, vía 5),
 * las rutas `/public/*` y el precheck de streaming: lo que la administración deja
 * emitir es exactamente lo que /broadcast (anónima) puede leer.
 */
export function wherePubliclyShowable(db: Knexish, q: any): any {
  return q.where((w: any) =>
    w
      .whereNotExists(
        db("participants")
          .join("bots", "bots.id", "participants.bot_id")
          .whereRaw("participants.battle_id = battles.id")
          .whereNot("bots.visibility", "public"),
      )
      .orWhereExists(broadcastTournaments(db).whereRaw("tournaments.id = battles.tournament_id")),
  );
}

/**
 * VISIBILIDAD · ÚNICA cláusula «el torneo autoriza la retransmisión»: la comparten
 * `wherePubliclyShowable` (lectura pública, replay, directo, precheck) y
 * `tournamentAuthorizesBroadcast` (cuadro, vía `hiddenBotIds`).
 */
function broadcastTournaments(db: Knexish): any {
  return db("tournaments").where("tournaments.broadcast", true);
}

/** El torneo existe y autoriza su retransmisión pública (cuadro: `hiddenBotIds`). */
export async function tournamentAuthorizesBroadcast(db: Knexish, tournamentId: unknown): Promise<boolean> {
  if (typeof tournamentId !== "string" || !tournamentId) return false;
  const row = await broadcastTournaments(db)
    .where("tournaments.id", tournamentId)
    .first("tournaments.id")
    .catch(() => null);
  return !!row;
}

/**
 * Motivos REALES por los que una batalla no se puede mostrar (ni emitir) en público.
 *  - `battle_not_public`: batalla suelta (sin torneo) con bots no públicos. Sólo un torneo
 *    autoriza mostrar bots privados o de equipo; no hay autorización por batalla.
 *  - `tournament_not_broadcastable`: batalla de un torneo creado sin `broadcast` con bots
 *    no públicos.
 */
export type BroadcastBlockedReason = "battle_not_public" | "tournament_not_broadcastable";

/**
 * Veredicto de `wherePubliclyShowable` para UNA batalla, con su motivo. null = no existe.
 * Lo usa el precheck de streaming: lo que se deja emitir es lo que /broadcast puede leer.
 */
export async function publicShowabilityOf(
  db: Knexish,
  battleId: string,
): Promise<{ showable: boolean; reason: BroadcastBlockedReason | null; tournamentBroadcast: boolean | null } | null> {
  const b = await db("battles")
    .where({ id: battleId })
    .first("id", "tournament_id")
    .catch(() => null);
  if (!b) return null;
  const showable = !!(await wherePubliclyShowable(db, db("battles").where("battles.id", battleId)).first("battles.id"));
  const tournamentBroadcast = b.tournament_id ? await tournamentAuthorizesBroadcast(db, b.tournament_id) : null;
  const reason: BroadcastBlockedReason | null = showable
    ? null
    : b.tournament_id
      ? "tournament_not_broadcastable"
      : "battle_not_public";
  return { showable, reason, tournamentBroadcast };
}

/**
 * Predicado de replay PÚBLICO (vía 4) para las rutas `/public/replays*`, que no
 * miran la sesión: finished + capability + mostrable en público.
 */
export function wherePublicReplay(db: Knexish, q: any): any {
  return wherePubliclyShowable(db, q.where("battles.status", "finished"));
}
