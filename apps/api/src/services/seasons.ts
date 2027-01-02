/**
 * v1x:A · Gestión de temporadas desde la web (docs/technical/seasons.md).
 *
 * Reglas: una sola oficial activa; una temporada con torneos sin terminar no se cierra; cerrada, no cambia; pasar de
 * oficial a pruebas se hace una vez y no tiene vuelta; nada de esto borra Elo, resultados ni temporadas.
 *
 * `planOf` decide qué se puede hacer y por qué no. La vista previa lo enseña y la ejecución lo repite dentro de la
 * transacción, con las temporadas bloqueadas: lo que se ve antes de confirmar es lo que se comprueba.
 *
 * Cerrojos, siempre en este orden: el de gestión (uno a la vez en toda la plataforma), el consultivo de la temporada que
 * se cierra (espera a los resultados que se estén escribiendo, season.ts) y las filas. Crear un torneo bloquea su
 * temporada `FOR SHARE`, así que o entra antes del cierre, y lo impide, o ve la temporada cerrada.
 */
import type { Knex } from "knex";
import type { Db } from "../db/connection.js";
import { ApiError, badRequest, conflict } from "../errors.js";
import { audit } from "../audit.js";
import { ROLE_RANK } from "../openapi.js";
import { parseIsoDateTime } from "../serialize.js";
import { invalidateStandingsCache } from "./standings.js";
import { assertCanManageTournament } from "./tournament-access.js";
import type { Auth } from "./bots.js";
import {
  COMPETITION_ERRORS,
  SEASON_KINDS,
  TOURNAMENT_PURPOSES,
  type CompetitionErrorCode,
  type Season,
  type TournamentPurpose,
} from "../../../../packages/competition/contracts.js";
import { DEFAULT_K, INITIAL_RATING } from "../../../tournament-worker/src/ratings.js";
import { STANDINGS_POINTS, STANDINGS_TIEBREAKERS } from "../../../tournament-worker/src/standings.js";
import { activeSeasonId, resolveSeasonId, seasonLockKey } from "../../../tournament-worker/src/season.js";

type Row = Record<string, any>;
export interface SeasonCtx {
  actorId: string | null;
  correlationId?: string;
}

export const SEASON_ACTIONS = ["activate", "close", "convert"] as const;
export type SeasonAction = (typeof SEASON_ACTIONS)[number];

export const fail = (code: CompetitionErrorCode, message: string, extra: Record<string, unknown> = {}) =>
  new ApiError(COMPETITION_ERRORS[code], code, message, extra);
export const seasonNotFound = () => fail("season_not_found", "Esa temporada no existe");

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

/** El perfil de Elo se guarda en un solo sitio, `rating_season_profiles`, con la copia que puntúa (rating-profiles.ts). */
export async function seasonToJson(db: Db, s: Row): Promise<Season> {
  const profile = await db("rating_season_profiles").where({ season_id: s.id }).first("profile_id");
  return {
    id: s.id,
    name: s.name,
    kind: s.kind,
    state: s.state,
    startsAt: iso(s.starts_at),
    closedAt: iso(s.closed_at),
    rulesSummary: s.rules_summary ?? null,
    ratingProfileId: (profile?.profile_id as string | undefined) ?? null,
    version: s.version,
  };
}

/** Con qué reglas puntúa una temporada que se abre hoy. Se copian en ella y no cambian después (MB-005). */
export const currentRulesSummary = () => ({
  initial: INITIAL_RATING,
  k: DEFAULT_K,
  points: STANDINGS_POINTS,
  tiebreakers: STANDINGS_TIEBREAKERS,
});

// ------------------------------------------------------------------ lectura

/**
 * Temporadas que ve cada uno: cualquiera, las oficiales abiertas o cerradas; quien organiza, también las de pruebas, para
 * poder elegirlas al crear un torneo. Los borradores sólo salen en Administración.
 */
export async function listSeasons(db: Db, o: { staff: boolean }) {
  const rows = (await db("seasons")
    .whereNot({ state: "draft" })
    .modify((q) => {
      if (!o.staff) q.where({ kind: "official" });
    })
    .orderBy([{ column: "starts_at", order: "desc" }, { column: "id" }])) as Row[];
  return { currentSeasonId: await activeSeasonId(db), items: await Promise.all(rows.map((s) => seasonToJson(db, s))) };
}

/** PostgreSQL no admite el carácter nulo en un texto: sin esto, un identificador con él acababa en 500. */
export function seasonIdOf(v: string): string {
  if (v.includes("\0")) throw badRequest("El identificador de la temporada no es válido");
  return v;
}

/** La temporada de una consulta pública: 404 si no existe o es un borrador; `null` si se pide la vigente y no hay. */
export async function seasonForQuery(db: Db, raw: unknown): Promise<string | null> {
  const id = await resolveSeasonId(db, typeof raw === "string" ? seasonIdOf(raw) : raw);
  if (id && !(await db("seasons").where({ id }).whereNot({ state: "draft" }).first("id"))) throw seasonNotFound();
  return id;
}

const countOf = async (q: Knex.QueryBuilder): Promise<number> => Number((await q.count({ n: "*" }))[0].n);

async function usage(db: Db, id: string) {
  return {
    tournaments: await countOf(db("tournaments").where({ season_id: id })),
    battles: await countOf(
      db("battles").join("tournaments", "tournaments.id", "battles.tournament_id").where({ season_id: id }),
    ),
    rankedBots: Number((await db("ratings").where({ season_id: id }).countDistinct({ n: "bot_id" }))[0].n),
  };
}

const adminJson = async (db: Db, s: Row) => ({
  ...(await seasonToJson(db, s)),
  ...(await usage(db, s.id)),
  convertedAt: iso(s.converted_at),
  closeReason: (s.close_reason as string | null) ?? null,
});

export async function listAdminSeasons(db: Db) {
  const rows = (await db("seasons").orderBy([{ column: "created_at", order: "desc" }, { column: "id" }])) as Row[];
  return {
    currentSeasonId: await activeSeasonId(db),
    items: await Promise.all(rows.map((s) => adminJson(db, s))),
  };
}

// ------------------------------------------------------------- crear y editar

function nameOf(v: unknown): string {
  if (typeof v !== "string" || !v.trim() || v.trim().length > 64 || v.includes("\0"))
    throw badRequest("Escribe un nombre para la temporada, de hasta 64 caracteres");
  return v.trim();
}
function kindOf(v: unknown): Season["kind"] {
  if (!(SEASON_KINDS as readonly unknown[]).includes(v)) throw badRequest("kind debe ser official o test");
  return v as Season["kind"];
}
function startOf(v: unknown): Date | null {
  if (v === null) return null;
  const d = parseIsoDateTime(v);
  if (!d) throw badRequest("startsAt debe ser una fecha y hora ISO 8601 que exista, con zona horaria");
  return d;
}

/** Una operación de gestión a la vez en toda la plataforma. */
const lockManagement = (trx: Knex.Transaction) =>
  trx.raw("SELECT pg_advisory_xact_lock(hashtext('seasons-management'))");

async function lockSeason(trx: Knex.Transaction, id: string, version: unknown): Promise<Row> {
  const s = (await trx("seasons").where({ id }).forUpdate().first()) as Row | undefined;
  if (!s) throw seasonNotFound();
  if (!Number.isInteger(version)) throw badRequest("Falta version: la de la temporada que se leyó");
  if (s.version !== version) throw changed();
  return s;
}
const changed = () =>
  fail("season_version_conflict", "Las temporadas han cambiado desde que las abriste: vuelve a cargarlas");

const touch = (trx: Knex.Transaction) => ({ version: trx.raw("version + 1"), updated_at: trx.fn.now() });

/** Para la auditoría: el nombre anterior y el nuevo, si cambia. */
export const renamed = (previousName: string, newName: string) =>
  previousName === newName ? {} : { previousName, newName };

export async function createSeason(db: Db, ctx: SeasonCtx, body: Row) {
  const name = nameOf(body.name);
  const kind = kindOf(body.kind);
  const startsAt = body.startsAt === undefined ? null : startOf(body.startsAt);
  return db.transaction(async (trx) => {
    await lockManagement(trx);
    const { rows } = await trx.raw(
      "SELECT COALESCE(max(substring(id from '^season-([0-9]{1,9})$')::int), 0) + 1 AS n FROM seasons",
    );
    const [s] = await trx("seasons")
      .insert({ id: `season-${rows[0].n}`, name, kind, starts_at: startsAt, created_by: ctx.actorId })
      .returning("*");
    await audit(trx, { ...ctx, action: "season.created", target: `season:${s.id}`, detail: { kind } });
    return adminJson(trx, s);
  });
}

/** El nombre se corrige siempre. El tipo y la fecha prevista, sólo en borrador: después describen lo que pasó. */
export async function updateSeason(db: Db, ctx: SeasonCtx, id: string, body: Row) {
  const patch: Row = {};
  if (body.name !== undefined) patch.name = nameOf(body.name);
  if (body.kind !== undefined) patch.kind = kindOf(body.kind);
  if (body.startsAt !== undefined) patch.starts_at = startOf(body.startsAt);
  if (Object.keys(patch).length === 0) throw badRequest("Indica qué quieres cambiar: name, kind o startsAt");
  return db.transaction(async (trx) => {
    await lockManagement(trx);
    const s = await lockSeason(trx, id, body.version);
    if (s.state !== "draft" && (patch.kind !== undefined || patch.starts_at !== undefined))
      throw fail("season_not_empty", "El tipo y la fecha de una temporada sólo se cambian mientras es un borrador");
    const [u] = await trx("seasons")
      .where({ id })
      .update({ ...patch, ...touch(trx) })
      .returning("*");
    await audit(trx, {
      ...ctx,
      action: "season.updated",
      target: `season:${id}`,
      detail: { kind: u.kind, ...renamed(s.name, u.name) },
    });
    return adminJson(trx, u);
  });
}

// ------------------------------------------------- activar, cerrar y pasar a pruebas

/** Condición SQL sobre `battles b`: anulada, pero con apuntes de Elo sin devolver. No depende de la cola. */
export const RATING_NOT_RETURNED = `b.reverted_at IS NOT NULL AND (
  EXISTS (SELECT 1 FROM rating_events e WHERE e.battle_id = b.id AND NOT e.reverted)
  OR EXISTS (SELECT 1 FROM scoped_rating_events e WHERE e.battle_id = b.id AND NOT e.reverted))`;

export interface SeasonBlocker {
  /** Torneo sin terminar, resultado sin aplicar, batalla anulada con su Elo sin devolver o campeonato en juego. */
  kind: "tournament" | "result" | "annulment" | "championship";
  /** Del torneo, de la batalla anulada o del campeonato. */
  id: string;
  name: string;
  state: string;
  battles: number;
}
export interface SeasonPlan {
  action: SeasonAction;
  season: Season;
  allowed: boolean;
  /** Código y motivo si no se puede. */
  problem: { error: CompetitionErrorCode; message: string } | null;
  /** Lo que impide el cierre de la temporada que se cerraría. */
  blockers: SeasonBlocker[];
  /** Al pasar a pruebas: torneos y campeonatos sin terminar, que siguen en ella. No lo impiden. */
  unfinished: SeasonBlocker[];
  /** La oficial que se cierra al activar ésta. */
  closes: Season | null;
  tournaments: number;
  battles: number;
  rankedBots: number;
  /** El ranking público se quedaría sin temporada vigente. */
  leavesNoOfficial: boolean;
  /** Hay que escribirla para confirmar. */
  confirmPhrase: string;
}

/**
 * Torneos sin terminar y, después, resultados que faltan en los terminados o cancelados: batallas aún en marcha y las que
 * el worker no ha aplicado (o están por revisar). Sin esto se perderían: una temporada cerrada no los admite.
 */
async function blockersOf(db: Db, id: string, championshipStates = ["active"]): Promise<SeasonBlocker[]> {
  const { rows } = (await db.raw(
    `SELECT 'tournament' AS kind, t.id, t.name, t.state,
            (SELECT count(*)::int FROM battles b WHERE b.tournament_id = t.id) AS battles
       FROM tournaments t
      WHERE t.season_id = :id AND t.state NOT IN ('finished','cancelled')
      ORDER BY t.created_at, t.id`,
    { id },
  )) as { rows: Row[] };
  // En una sentencia POSTERIOR: un torneo termina en la misma transacción que encola su último resultado.
  const pending = (await db.raw(
    `SELECT 'result' AS kind, t.id, t.name, t.state, count(*)::int AS battles
       FROM battles b
       JOIN tournaments t ON t.id = b.tournament_id
      WHERE t.season_id = :id AND t.state IN ('finished','cancelled')
        AND (b.status = 'running' OR b.id::text IN (
              SELECT j.payload->>'battleId' FROM jobs j
               WHERE j.kind IN ('process_result','update_standings') AND j.status IN ('queued','running','needs_review')))
        AND NOT (${RATING_NOT_RETURNED})
      GROUP BY t.id, t.name, t.state ORDER BY t.name, t.id`,
    { id },
  )) as { rows: Row[] };
  const annulments = (await db.raw(
    `SELECT 'annulment' AS kind, b.id, t.name, t.state, 1 AS battles
       FROM battles b
       JOIN tournaments t ON t.id = b.tournament_id
      WHERE t.season_id = :id AND ${RATING_NOT_RETURNED}
      ORDER BY t.name, b.id`,
    { id },
  )) as { rows: Row[] };
  const championships = (await db("championships")
    .where({ season_id: id })
    .whereIn("state", championshipStates)
    .orderBy("name")
    .select(db.raw("'championship' AS kind"), "id", "name", "state", db.raw("0 AS battles"))) as Row[];
  return [...rows, ...pending.rows, ...annulments.rows, ...championships].map((r) => ({
    kind: r.kind,
    id: r.id,
    name: r.name,
    state: r.state,
    battles: r.battles,
  }));
}

const VERB: Record<SeasonAction, string> = { activate: "ACTIVAR", close: "CERRAR", convert: "PASAR A PRUEBAS" };
export const seasonPhrase = (action: SeasonAction, name: string) => `${VERB[action]} ${name}`;

const currentOfficial = (db: Db): Promise<Row | undefined> =>
  db("seasons").where({ kind: "official", state: "active" }).first();

async function planOf(db: Db, s: Row, action: SeasonAction): Promise<SeasonPlan> {
  const current = await currentOfficial(db);
  const closes = action === "activate" && s.kind === "official" ? (current ?? null) : null;
  const closing = action === "close" ? s : closes;
  const blockers = closing ? await blockersOf(db, closing.id) : [];
  let problem: SeasonPlan["problem"] = null;
  if (action === "activate" && s.state !== "draft")
    problem = {
      error: s.state === "closed" ? "season_closed" : "season_version_conflict",
      message: s.state === "closed" ? "Una temporada cerrada no se vuelve a abrir" : "Esa temporada ya está activa",
    };
  else if (action === "close" && s.state !== "active")
    problem = {
      error: "season_closed",
      message:
        s.state === "closed" ? "Esa temporada ya está cerrada" : "Un borrador no se cierra: todavía no se ha abierto",
    };
  else if (action === "convert" && (s.kind !== "official" || s.state === "draft"))
    problem = {
      error: "season_not_empty",
      message:
        s.kind === "test"
          ? "Esa temporada ya es de pruebas, y no puede volver a ser oficial"
          : "En un borrador, cambia el tipo al editarlo",
    };
  else if (blockers.length > 0)
    problem = {
      error: "season_has_live_tournaments",
      message: `«${closing!.name}» no se puede cerrar: tiene torneos o campeonatos sin terminar, o resultados por aplicar`,
    };
  return {
    action,
    season: await seasonToJson(db, s),
    allowed: problem === null,
    problem,
    blockers,
    unfinished:
      action === "convert" && !problem
        ? (await blockersOf(db, s.id, ["draft", "active"])).filter(
            (b) => b.kind === "tournament" || b.kind === "championship",
          )
        : [],
    closes: closes ? await seasonToJson(db, closes) : null,
    ...(await usage(db, s.id)),
    leavesNoOfficial: action !== "activate" && current?.id === s.id,
    confirmPhrase: seasonPhrase(action, s.name),
  };
}

export async function previewSeason(db: Db, id: string, action: unknown): Promise<SeasonPlan> {
  if (!(SEASON_ACTIONS as readonly unknown[]).includes(action))
    throw badRequest(`action debe ser uno de ${SEASON_ACTIONS.join(", ")}`);
  const s = (await db("seasons").where({ id }).first()) as Row | undefined;
  if (!s) throw seasonNotFound();
  return planOf(db, s, action as SeasonAction);
}

export function reasonOf(v: unknown): string {
  if (typeof v !== "string" || !v.trim() || v.trim().length > 256 || v.includes("\0"))
    throw badRequest("Escribe el motivo, de hasta 256 caracteres");
  return v.trim();
}

/**
 * Ejecuta la acción en una transacción. Quien confirma manda lo que vio: la `version` de la temporada y, al activar una
 * oficial, cuál se cierra (`closesSeasonId`, `null` si ninguna). Si entre tanto alguien activó otra, 409 y no cambia
 * nada: de dos activaciones a la vez sólo vale una.
 */
export async function runSeasonAction(db: Db, ctx: SeasonCtx, id: string, action: SeasonAction, body: Row) {
  const reason = action === "activate" ? null : reasonOf(body.reason);
  const rename = action === "convert" && body.name !== undefined ? nameOf(body.name) : null;
  const touched = new Set([id]);
  const result = await db.transaction(async (trx) => {
    await lockManagement(trx);
    const s = await lockSeason(trx, id, body.version);
    const replaces = action === "activate" && s.kind === "official" ? await currentOfficial(trx) : undefined;
    if (action === "activate" && s.kind === "official" && (body.closesSeasonId ?? null) !== (replaces?.id ?? null))
      throw changed();
    const closing = action === "close" ? s : replaces;
    if (closing) {
      await trx.raw("SELECT pg_advisory_xact_lock(hashtext(?))", [seasonLockKey(closing.id)]);
      await trx("seasons").where({ id: closing.id }).forUpdate().first("id");
      touched.add(closing.id);
    }
    const plan = await planOf(trx, s, action);
    if (plan.problem) throw conflict(plan.problem.error, plan.problem.message, { blockers: plan.blockers });
    if (typeof body.confirmPhrase !== "string" || body.confirmPhrase.trim() !== plan.confirmPhrase)
      throw badRequest(`Falta la confirmación explícita: confirmPhrase debe ser «${plan.confirmPhrase}»`);

    if (closing) {
      await trx("seasons")
        .where({ id: closing.id })
        .update({
          state: "closed",
          closed_at: trx.fn.now(),
          closed_by: ctx.actorId,
          close_reason: reason ?? `Se abre «${s.name}»`,
          ...touch(trx),
        });
      await audit(trx, {
        ...ctx,
        action: "season.closed",
        target: `season:${closing.id}`,
        detail: { kind: closing.kind, ...(reason ? { reason } : { to: s.id }) },
      });
    }
    if (action === "activate") {
      await trx("seasons")
        .where({ id })
        .update({
          state: "active",
          starts_at: trx.fn.now(),
          rules_summary: JSON.stringify(currentRulesSummary()),
          ...touch(trx),
        });
      await audit(trx, {
        ...ctx,
        action: "season.activated",
        target: `season:${id}`,
        detail: { kind: s.kind, ...(closing ? { from: closing.id } : {}) },
      });
    }
    if (action === "convert") {
      await trx("seasons")
        .where({ id })
        .update({ kind: "test", converted_at: trx.fn.now(), ...(rename ? { name: rename } : {}), ...touch(trx) });
      await audit(trx, {
        ...ctx,
        action: "season.converted",
        target: `season:${id}`,
        detail: { from: "official", to: "test", reason, ...renamed(s.name, rename ?? s.name) },
      });
    }
    return adminJson(trx, (await trx("seasons").where({ id }).first()) as Row);
  });
  for (const s of touched) invalidateStandingsCache(s);
  return result;
}

// ------------------------------------------------------------------ torneos

/**
 * Temporada abierta en la que nace un torneo o a la que se cambia: la pedida o, si no se dice, la oficial activa. La
 * deja bloqueada `FOR SHARE` hasta el final de la transacción: nadie la cierra entre medias. Un borrador sólo existe para
 * un administrador: a los demás no se les dice ni su nombre.
 */
export async function openSeasonFor(trx: Knex.Transaction, requested: unknown, rank = 0): Promise<Row> {
  if (requested !== undefined && (typeof requested !== "string" || !requested))
    throw badRequest("seasonId debe ser el identificador de una temporada");
  if (typeof requested === "string") seasonIdOf(requested);
  const where = requested === undefined ? { kind: "official", state: "active" } : { id: requested };
  const find = async () => (await trx("seasons").where(where).forShare().first()) as Row | undefined;
  // Si la vigente se estaba cerrando, al soltarse su fila ya no encaja: la segunda lectura ve la que la sustituye.
  const s = (await find()) ?? (await find());
  if (!s && requested === undefined)
    throw fail("season_closed", "No hay ninguna temporada oficial abierta: un administrador tiene que activar una");
  if (!s || (s.state === "draft" && rank < ROLE_RANK.admin)) throw seasonNotFound();
  if (s.state === "closed") throw fail("season_closed", `«${s.name}» está cerrada: no admite torneos`);
  if (s.state === "draft") throw badRequest(`«${s.name}» todavía no está abierta`);
  return s;
}

export function purposeOf(v: unknown): TournamentPurpose {
  if (v === undefined) return "official";
  if (!(TOURNAMENT_PURPOSES as readonly unknown[]).includes(v))
    throw badRequest(`purpose debe ser uno de ${TOURNAMENT_PURPOSES.join(", ")}`);
  return v as TournamentPurpose;
}

/** Cambia de temporada un torneo que no ha jugado: después, su Elo y su tabla quedarían en temporadas distintas. */
export async function setTournamentSeason(
  db: Db,
  ctx: SeasonCtx,
  auth: Auth,
  tournamentId: string,
  seasonId: unknown,
): Promise<Row | null> {
  if (typeof seasonId !== "string" || !seasonId) throw badRequest("Falta seasonId");
  return db.transaction(async (trx) => {
    const t = (await trx("tournaments").where({ id: tournamentId }).forUpdate().first()) as Row | undefined;
    if (!t) return null;
    assertCanManageTournament(auth, t);
    if (t.season_id === seasonId) return t;
    const locked = (message: string) => fail("tournament_season_locked", message);
    if (["finished", "cancelled"].includes(t.state))
      throw locked("Ese torneo ya ha terminado: se queda en su temporada");
    if (await trx("battles").where({ tournament_id: t.id }).first("id"))
      throw locked("Ese torneo ya tiene batallas: se queda en su temporada");
    if (t.championship_id) throw locked("Ese torneo es de un campeonato: sácalo de él antes de cambiarlo de temporada");
    const s = await openSeasonFor(trx, seasonId, auth?.rank);
    const [u] = await trx("tournaments").where({ id: t.id }).update({ season_id: s.id }).returning("*");
    await audit(trx, {
      ...ctx,
      action: "tournament.season_changed",
      target: `tournament:${t.id}`,
      detail: { from: t.season_id, to: s.id },
    });
    return u as Row;
  });
}
