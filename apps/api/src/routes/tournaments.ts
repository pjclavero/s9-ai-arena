/**
 * T7.5 · Torneos: creación (organizador), inscripción que congela código+loadout
 * juntos (cap. 17.2) y cierre de inscripciones (congela versiones y fija las semillas).
 * La generación del calendario y la ejecución son de E9 — pendiente de reconciliación.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db/connection.js";
import { defineOperation, defineExtension } from "../registry.js";
import { battleToJson, loadParticipants } from "./battles.js";
import { audit } from "../audit.js";
import { assertCatalogSelectable, assertMapPoolSelectable } from "../services/moderation.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import {
  applyCursor,
  cursorTsSql,
  decodeCursor,
  encodeCursor,
  parseIsoDateTime,
  parseLimit,
  runCursorQuery,
} from "../serialize.js";
import {
  assertTournamentEligible,
  assertVersionsEligible,
  assertTeamWithinLimits,
  assertWithinTournamentLimits,
  canonicalUuid,
  eligibilityKey,
  entryBlockReason,
  entryCompetitionGate,
  entryCompetitionIssues,
  excludeTournamentEntry,
  isCompetitionState,
  replaceIneligibleEntry,
  teamSizeOf,
  tournamentLimitsOf,
} from "../services/version-eligibility.js";
import { pathParam } from "../params.js";
import { engineRulesetIdFromRow, platformBudgetChanged } from "../services/battle-ruleset-resolver.js";
import { loadRuleset } from "../../../../packages/game-rules/index.js";
import type { ModuleCategory } from "../../../../packages/module-catalog/types.js";
import {
  TOURNAMENT_ALLOWED_MODES,
  TOURNAMENT_MODE_NOT_ALLOWED,
  isTournamentModeAllowed,
  tournamentModeNotAllowedReason,
} from "../../../tournament-worker/src/tournament-modes.js";
import { getVisibleBot } from "../services/bots.js";
import { ROLE_RANK } from "../openapi.js";
import { assertCanManageTournament, canManageTournament } from "../services/tournament-access.js";
// H6 (issue #10) · La tabla por equipos es la de E9; se importa, no se duplica.
import { frozenRules, tableWithRules } from "../../../tournament-worker/src/frozen-rules.js";
import { rejectTrialCatalog } from "../services/trial-catalog.js"; // v2x:H
import { freezeTournamentRules } from "../services/rule-templates.js";
import { hiddenBotIds, whereBattleReadable, type BattleVisibility } from "../battle-access.js";
import { buildTournamentRules, rulesOf, rulesToJson } from "../services/battle-rules.js";
import { ApiError } from "../errors.js";
import { openSeasonFor, purposeOf } from "../services/seasons.js"; // v1x:A
import { publicChampion } from "../services/champion-review.js"; // v1x:A
import {
  assertBattlesWithinLimit,
  assertTournamentCreatable,
  battlePlanOf,
  countParticipants,
  tournamentCreationLimits,
} from "../services/tournament-size.js";
import { tournamentSeedFields } from "../seed-disclosure.js";
import { sharedRateLimit, type RateLimiterLike } from "../middleware/shared-rate-limit.js";
import {
  ENROLLMENT_EDITABLE_STATES,
  ENROLLMENT_MODES,
  activeInvitation,
  assertInvitationForEntry,
  enrollmentOf,
  hashInvitationToken,
  isEnrollmentMode,
  newInvitationToken,
  revokeActiveInvitation,
  validInvitationId,
} from "../services/tournament-invitations.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * #288 · Estados desde los que se puede cancelar un torneo: los que aún no tienen
 * calendario ni batallas. `closed` (versiones congeladas, calendario encolado),
 * `running` (batallas oficiales ya jugadas: Elo y clasificación aplicados) y
 * `finished` (terminal) se rechazan; ninguna cancelación es destructiva.
 */
export const CANCELLABLE_TOURNAMENT_STATES = ["draft", "open"] as const;

/**
 * B (0.5.0, hallazgo 5) · Mínimo de participantes para cerrar inscripciones: ≥2 inscripciones (≥2
 * EQUIPOS con algún bot inscrito en formato `teams`). Antes sólo lo comprobaba el worker y el
 * torneo se quedaba `closed` para siempre.
 *
 * Se llama DENTRO de la transacción de `closeEntries`, con el torneo bloqueado FOR UPDATE, las
 * inscripciones ya leídas, sus bots FOR SHARE y DESPUÉS de `entryCompetitionGate`: así cuenta
 * exactamente lo que va a competir (el gate rechaza antes cualquier inscripción que no compite,
 * equipo incompleto o sin autorización incluidos, de modo que nada que la revalidación vaya a
 * excluir infla el recuento) y es atómico con el resto del cierre: una retirada/exclusión
 * concurrente espera al cierre (bloquean el torneo o los bots) y ve el torneo cerrado. Sólo
 * LEE; se ejecuta antes de cualquier efecto (congelado, semillas, calendario).
 */
async function assertMinimumParticipants(
  db: Db,
  t: Record<string, unknown>,
  entries: Record<string, unknown>[],
): Promise<void> {
  const isTeams = t.format === "teams";
  const count = await countParticipants(db, t, entries);
  if (count < 2) {
    throw conflict(
      "not_enough_participants",
      isTeams
        ? "Un torneo por equipos necesita al menos 2 equipos con bots inscritos para cerrar inscripciones"
        : "Un torneo necesita al menos 2 inscritos para cerrar inscripciones",
      { required: 2, current: count, unit: isTeams ? "teams" : "entries" },
    );
  }
}

const FORMATS = ["league", "round_robin", "single_elimination", "double_elimination", "swiss", "teams"];
const MODES = ["deathmatch", "team_deathmatch", "capture_the_flag", "zone_control"];

/** B3 · 400 `tournament_mode_not_allowed` con el motivo y la lista (misma fuente que worker y web). */
function rejectTournamentMode(mode: unknown, extra: Record<string, unknown> = {}): void {
  if (isTournamentModeAllowed(mode)) return;
  throw new ApiError(400, TOURNAMENT_MODE_NOT_ALLOWED, tournamentModeNotAllowedReason(mode), {
    mode,
    allowedModes: [...TOURNAMENT_ALLOWED_MODES],
    ...extra,
  });
}

/** v2x:H · los límites de masa y de equipo, con la misma forma que al crearlo; ausentes si no fijó ninguno. */
function limitsToJson(t: Record<string, unknown>) {
  const { botMassKg, teamCredits, teamMassKg } = tournamentLimitsOf(t).composition;
  const limits = { botMassKg, teamCredits, teamMassKg };
  return Object.values(limits).some((x) => x !== null) ? limits : undefined;
}

function tournamentToJson(t: Record<string, unknown>) {
  return {
    id: t.id,
    name: t.name,
    format: t.format,
    mode: t.mode,
    rulesetId: t.ruleset_id,
    budgetCredits: t.budget_credits ?? undefined,
    limits: limitsToJson(t),
    catalogVersion: t.catalog_version ?? undefined,
    mapPool: t.map_pool ?? [],
    roundsPerPairing: t.rounds_per_pairing ?? undefined,
    entriesCloseAt: t.entries_close_at ? (t.entries_close_at as Date).toISOString() : undefined,
    // #264 · el compromiso siempre; el lote, sólo con el torneo terminado o cancelado (seed-disclosure.ts).
    ...tournamentSeedFields(t),
    state: t.state,
    // VISIBILIDAD · el torneo autoriza su retransmisión pública (fijado al crearlo).
    broadcast: t.broadcast === true,
    // V1 · INVITACIÓN (D-OP-43) · modalidad de inscripción; NO cambia la visibilidad. Nunca lleva
    // el token ni su hash (esos sólo viven en tournament_invitations).
    enrollment: enrollmentOf(t),
    // ADR-022 · copia inmutable de las reglas (ausente en torneos anteriores).
    rules: rulesToJson(rulesOf(t)),
    // v1x:A · dónde cuenta y para qué es. Un amistoso o una prueba no mueven ninguna clasificación.
    seasonId: t.season_id,
    purpose: t.purpose,
    championshipId: t.championship_id ?? null,
    stage: t.stage ?? null,
  };
}

/** v1x:A · los torneos como los ve quien pregunta: un campeonato en borrador sólo existe para un administrador. */
export async function tournamentsFor(db: Db, auth: Request["auth"], rows: Record<string, unknown>[]) {
  const ids = rows.flatMap((t) => (t.championship_id ? [t.championship_id as string] : []));
  const hidden = new Set<unknown>(
    ids.length === 0 || (auth?.rank ?? 0) >= ROLE_RANK.admin
      ? []
      : await db("championships").whereIn("id", ids).where({ state: "draft" }).pluck("id"),
  );
  return rows.map((t) =>
    tournamentToJson(hidden.has(t.championship_id) ? { ...t, championship_id: null, stage: null } : t),
  );
}

/**
 * R12 (slice 1) · Mapper explícito de una fila de `matches` (proyección pública del cuadro).
 *
 * UX-F (DEF-R3) · `hidden` = bots que el solicitante NO puede identificar
 * (battle-access.ts). Un bot privado ajeno sale como `null` en el emparejamiento
 * y en el ganador, con `winnerPrivate: true` para que el cuadro diga «bot
 * privado» sin revelar quién es. Sin `hidden` (llamadas internas), todo tal cual.
 * En torneos de equipos `home`/`away` son equipos, no bots: no se tocan.
 */
export function tournamentMatchToJson(
  m: Record<string, unknown>,
  hidden?: Set<string>,
  isTeams = false,
  names?: Map<string, string>,
) {
  const hide = (id: unknown) => hidden !== undefined && typeof id === "string" && hidden.has(id);
  let pairing = (m.pairing ?? {}) as Record<string, unknown>;
  if (typeof pairing === "string") pairing = JSON.parse(pairing);
  if (!isTeams && (hide(pairing.home) || hide(pairing.away))) {
    pairing = {
      ...pairing,
      ...(hide(pairing.home) ? { home: null, homePrivate: true } : {}),
      ...(hide(pairing.away) ? { away: null, awayPrivate: true } : {}),
    };
  }
  const winnerHidden = hide(m.winner_bot_id);
  // VISIBILIDAD-3 (P3-6) · «bracket con nombre» (§13): nombre ACTUAL del bot (no hay
  // instantánea, §25), sólo si el solicitante puede identificarlo; oculto ⇒ nada.
  const winnerName = !winnerHidden && typeof m.winner_bot_id === "string" ? names?.get(m.winner_bot_id) : undefined;
  return {
    id: m.id,
    round: m.round,
    slot: m.slot ?? null,
    pairing,
    state: m.state,
    // B · un match `failed` (sin resultado) NO tiene ganador: `winnerBotId` va a null y quien
    // avanza «por seed» en una eliminatoria se expone aparte en `advancedBotId`.
    winnerBotId: winnerHidden || m.state === "failed" ? null : (m.winner_bot_id ?? null),
    ...(m.state === "failed" && !winnerHidden ? { advancedBotId: m.winner_bot_id ?? null } : {}),
    ...(winnerHidden ? { winnerPrivate: true } : {}),
    ...(winnerName !== undefined ? { winnerBotName: winnerName } : {}),
    winnerTeamId: m.winner_team_id ?? null,
    final: m.final,
  };
}

/** Ids de bot que nombra una fila de `matches` (emparejamiento y ganador). */
function botIdsOfMatch(m: Record<string, unknown>): unknown[] {
  let pairing = (m.pairing ?? {}) as Record<string, unknown>;
  if (typeof pairing === "string") pairing = JSON.parse(pairing);
  return [pairing.home, pairing.away, m.winner_bot_id];
}

const NO_STORE = "private, no-store";
/** W-08 · estado del trabajo de simulación, en palabras de la API. Uno que quedó por revisar no dará informe. */
const DRY_RUN_STATUS: Record<string, string> = { queued: "queued", running: "running", done: "done", failed: "failed" };
/** Máximo de `integer` en PostgreSQL (`tournaments.rounds_per_pairing`). */
const MAX_INT4 = 2_147_483_647;

export function tournamentRoutes(
  db: Db,
  // MG · visibilidad fija (tests) o getter de los ajustes de runtime: se lee por petición.
  visibility: BattleVisibility | (() => BattleVisibility) = { publicReplays: false, publicSpectate: false },
  // V1 · INVITACIÓN (P3-1 de la revisión de #350) · limitador compartido (api_usage) por usuario (va tras
  // el RBAC: un anónimo recibe 401 antes, así que la clave por IP de sharedRateLimit no se usa aquí)
  // de la comprobación del invitado y de las inscripciones que presentan un token. Sin él (tests
  // antiguos que montan el router a mano) no se limita.
  opts: { invitationLimiter?: RateLimiterLike } = {},
): Router {
  const router = Router();
  const limitInvitation = opts.invitationLimiter ? sharedRateLimit(opts.invitationLimiter) : null;
  /** Sólo cuenta las peticiones que presentan un token (una inscripción normal no se limita aquí). */
  const limitInvitationAttempts = (req: Request, res: Response, next: NextFunction) =>
    limitInvitation && req.body?.invitationToken !== undefined ? limitInvitation(req, res, next) : next();
  const vis = (): BattleVisibility => (typeof visibility === "function" ? visibility() : visibility);

  defineOperation(router, "listTournaments", async (req, res) => {
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor as string | undefined);
    let q = db("tournaments")
      .select("tournaments.*", db.raw(cursorTsSql("tournaments.created_at")))
      .orderBy([
        { column: "created_at", order: "desc" },
        { column: "id", order: "desc" },
      ])
      .limit(limit + 1);
    q = applyCursor(q, cursor, "tournaments.created_at", ["tournaments.id"]);
    const rows = await runCursorQuery(q, cursor);
    const page = rows.slice(0, limit);
    res.json({
      items: await tournamentsFor(db, req.auth, page),
      nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1], [page[page.length - 1].id]) : undefined,
      // TD-085 · lo que aplicará `createTournament`: el formulario lo enseña antes de enviar.
      creationLimits: await tournamentCreationLimits(db),
    });
  });

  defineOperation(router, "createTournament", async (req, res) => {
    rejectTrialCatalog(req.body); // v2x:H
    const {
      name,
      format,
      mode,
      rulesetId,
      budgetCredits,
      limits,
      catalogVersion,
      mapPool,
      roundsPerPairing,
      entriesCloseAt,
      seedCommitment,
      rules,
      broadcast,
      enrollment,
      seasonId,
      purpose: rawPurpose,
    } = req.body ?? {};
    if (typeof name !== "string" || !name || name.length > 64)
      throw badRequest("Escribe un nombre para el torneo, de hasta 64 caracteres");
    if (!FORMATS.includes(format)) throw badRequest(`format debe ser uno de ${FORMATS.join(", ")}`);
    if (!MODES.includes(mode)) throw badRequest(`mode debe ser uno de ${TOURNAMENT_ALLOWED_MODES.join(", ")}`);
    // B3 (V1, D-OP-9) · CTF y control de zona quedan FUERA de los torneos: 400 estable, antes de
    // mirar nada más. Es la ÚNICA vía de alta de torneos (no hay edición, clonado ni plantillas).
    rejectTournamentMode(mode);
    const rulesetRow = await db("rulesets").where({ id: rulesetId }).first();
    if (!rulesetRow) throw badRequest("rulesetId desconocido");
    // Un ruleset de plataforma cuyo `config.engineRulesetId` juega CTF/zona no sirve como «clásico» de un
    // torneo de un modo permitido: se mira el modo REAL del ruleset del motor, no sólo el campo `mode`.
    const engineId = engineRulesetIdFromRow(rulesetRow);
    if (engineId) {
      let engineMode: string | undefined;
      try {
        engineMode = loadRuleset(engineId).mode;
      } catch {
        engineMode = undefined;
      }
      if (engineMode !== undefined) rejectTournamentMode(engineMode, { rulesetId, engineRulesetId: engineId });
    }
    // ADR-000/D7: presupuesto por competición dentro de [200, 5000]; si se omite, manda el ruleset.
    if (
      budgetCredits !== undefined &&
      !(Number.isInteger(budgetCredits) && budgetCredits >= 200 && budgetCredits <= 5000)
    ) {
      throw badRequest("budgetCredits debe ser un entero en [200, 5000]");
    }
    // Lo que el contrato ya exige: sin esto, un valor inválido llegaba a PostgreSQL y respondía 500.
    if (mapPool != null && !(Array.isArray(mapPool) && mapPool.every((m) => typeof m === "string"))) {
      throw badRequest("mapPool debe ser una lista de identificadores de mapa");
    }
    if (
      roundsPerPairing != null &&
      !(Number.isInteger(roundsPerPairing) && roundsPerPairing >= 1 && roundsPerPairing <= MAX_INT4)
    ) {
      throw badRequest("roundsPerPairing debe ser un entero de 1 o más");
    }
    const entriesCloseDate = entriesCloseAt != null ? parseIsoDateTime(entriesCloseAt) : null;
    if (entriesCloseAt != null && !entriesCloseDate) {
      throw badRequest("entriesCloseAt debe ser una fecha y hora ISO 8601 que exista, con zona horaria");
    }
    // VISIBILIDAD · autorización de retransmisión: del TORNEO, nunca del bot. Se fija aquí y
    // no cambia (no hay edición de torneos): quien inscribe un bot lo sabe de antemano.
    if (broadcast !== undefined && typeof broadcast !== "boolean") throw badRequest("broadcast debe ser true o false");
    // V1 · INVITACIÓN · modalidad de inscripción (por defecto, abierta como hasta ahora).
    if (enrollment !== undefined && !isEnrollmentMode(enrollment)) {
      throw badRequest(`enrollment debe ser uno de ${ENROLLMENT_MODES.join(", ")}`);
    }
    const purpose = purposeOf(rawPurpose);
    // V1 MOD-WEB · un catálogo o un mapa RETIRADOS no se eligen para torneos NUEVOS (409 catalog_retired / map_retired).
    await assertCatalogSelectable(db, catalogVersion);
    await assertMapPoolSelectable(db, mapPool);
    const t = await db.transaction(async (trx) => {
      // TD-085 · antes de escribir nada.
      const sizeLimits = await tournamentCreationLimits(trx);
      assertTournamentCreatable(format, roundsPerPairing ?? 1, sizeLimits);
      // W-19 (ADR-031) · un torneo nace con las reglas de plataforma de este momento y las conserva. FOR SHARE: si un
      // administrador las está cambiando, uno de los dos espera, y ninguno se queda con valores mezclados.
      const platform = await trx("rulesets").where({ id: rulesetId }).forShare().first();
      if (!platform) throw badRequest("rulesetId desconocido");
      // De fábrica no se fija nada, como siempre: lo fija el primer cambio (services/platform-rules.ts).
      const budget: number | null =
        budgetCredits ?? (platformBudgetChanged(platform) ? (platform.budget_credits as number) : null);
      const forbidden = (platform.forbidden_categories ?? []) as ModuleCategory[];
      // ADR-022 · COPIA INMUTABLE de las reglas del torneo (preset, personalizado o clásico).
      // El scheduler la copia en cada batalla: nada posterior la reinterpreta.
      const snapshot = await buildTournamentRules(trx, {
        mode,
        rulesetId,
        format,
        rules,
        limits,
        budgetCredits: budget,
        catalogVersion: catalogVersion ?? null,
      });
      if (forbidden.length > 0) snapshot.forbiddenCategories = forbidden;
      // TD-085 · nace con el límite vigente y lo conserva: cambiar el ajuste no toca los torneos ya creados.
      snapshot.tournamentMaxBattles = sizeLimits.maxBattles;
      // v1x:A · la temporada se queda abierta hasta que el torneo existe (o el alta espera a su cierre y se rechaza).
      const season = await openSeasonFor(trx, seasonId, req.auth!.rank);
      const [row] = await trx("tournaments")
        .insert({
          name,
          season_id: season.id,
          purpose,
          format,
          mode,
          rules: JSON.stringify(snapshot),
          ruleset_id: rulesetId,
          budget_credits: budget,
          catalog_version: catalogVersion ?? null,
          map_pool: JSON.stringify(mapPool ?? []),
          rounds_per_pairing: roundsPerPairing ?? null,
          entries_close_at: entriesCloseDate,
          seed_commitment: seedCommitment ?? null,
          state: "open",
          broadcast: broadcast === true,
          enrollment: enrollment ?? "open",
          created_by: req.auth!.userId,
        })
        .returning("*");
      await audit(trx, {
        actorId: req.auth!.userId,
        action: "tournament.created",
        target: `tournament:${row.id}`,
        detail: { broadcast: row.broadcast === true, enrollment: enrollmentOf(row), seasonId: season.id, purpose },
        correlationId: req.correlationId,
      });
      return row;
    });
    res.status(201).json(tournamentToJson(t));
  });

  /** v1x:A · nombres de la temporada y del campeonato, y si todavía se puede cambiar de temporada. */
  async function competitionOf(t: Record<string, unknown>) {
    const season = await db("seasons").where({ id: t.season_id }).first("id", "name", "kind", "state");
    const championship = t.championship_id
      ? await db("championships").where({ id: t.championship_id }).whereNot({ state: "draft" }).first("id", "name")
      : undefined;
    return {
      season,
      championship: championship ?? null,
      seasonLocked:
        ["finished", "cancelled"].includes(t.state as string) ||
        t.championship_id != null ||
        (await db("battles").where({ tournament_id: t.id }).first("id")) !== undefined,
    };
  }

  /**
   * Inscripciones que NO compiten y bloquean el cierre, para quien puede excluirlas en la ficha. Sale del MISMO
   * predicado y con los MISMOS motivos a grandes rasgos que el 409 del cierre (`entryBlockReason`): nunca el
   * detalle del loadout ni del estado de la versión, que son del dueño. El nombre del bot sigue la regla de su
   * ficha (`hiddenBotIds` sin contexto de torneo): uno privado ajeno sale con `botName: null`. El nombre del
   * equipo ya es público (GET /teams).
   */
  async function nonCompetingEntries(t: Record<string, unknown>, auth: Request["auth"]) {
    const rows = (await db("entries")
      .join("bots", "bots.id", "entries.bot_id")
      .leftJoin("teams", "teams.id", "entries.team_id")
      .where("entries.tournament_id", t.id)
      .orderBy([{ column: "teams.name" }, { column: "entries.created_at" }, { column: "entries.id" }])
      .select("entries.*", "bots.name as bot_name", "teams.name as team_name")) as Record<string, unknown>[];
    const issues = await entryCompetitionIssues(db, t, rows);
    const blocked = rows.flatMap((e) => {
      const reason = entryBlockReason(issues.get(String(e.id)) ?? []);
      return reason ? [{ e, reason }] : [];
    });
    const hidden = await hiddenBotIds(
      db,
      auth,
      blocked.map(({ e }) => e.bot_id),
    );
    return blocked.map(({ e, reason }) => ({
      entryId: String(e.id),
      reason,
      botName: hidden.has(String(e.bot_id)) ? null : String(e.bot_name),
      teamName: (e.team_name as string | null) ?? null,
    }));
  }

  /**
   * Inscripciones del torneo cuyo bot es de `userId`: bot, versión y si su versión se puede CAMBIAR
   * (`replaceable`, O-3/H8): la misma regla que `replaceIneligibleEntry` (pendiente y que ya no compite,
   * `entryCompetitionIssues`). Una inscripción válida no se sustituye: la web no ofrece el cambio.
   */
  async function ownEntries(t: Record<string, unknown>, userId: string) {
    const rows = (await db("entries")
      .join("bots", "bots.id", "entries.bot_id")
      .where("entries.tournament_id", t.id)
      .where("bots.owner_id", userId)
      .orderBy("entries.created_at")
      .select("entries.*")) as Record<string, unknown>[];
    const issues = await entryCompetitionIssues(db, t, rows);
    return rows.map((e) => ({
      botId: String(e.bot_id),
      version: Number(e.version),
      replaceable: e.frozen !== true && (issues.get(String(e.id)) ?? []).length > 0,
    }));
  }

  /**
   * R3.7 (ERR-VIS-02) · Extensiones de lectura para el panel: el contrato de E1
   * no tenía ni el detalle de un torneo ni sus batallas, así que la UI no podía
   * "seguir" un torneo (cola, en curso, cuadro) sin teclear UUIDs a mano.
   */
  defineExtension(
    router,
    { operationId: "getTournament", method: "get", path: "/tournaments/{tournamentId}", minRole: "visitor" },
    async (req, res) => {
      const t = await db("tournaments")
        .where({ id: req.params.tournamentId })
        .first()
        .catch(() => null);
      if (!t) throw notFound();
      const entries = await db("entries").where({ tournament_id: t.id }).count("* as n").first();
      // #291 · `viewerCanManage` depende de quién pregunta: nunca en una caché compartida.
      res.setHeader("Cache-Control", NO_STORE);
      res.json({
        ...(await tournamentsFor(db, req.auth, [t]))[0],
        entryCount: Number(entries?.n ?? 0),
        ...(await competitionOf(t)), // v1x:A
        championReview: await publicChampion(db, req.auth, t), // v1x:A
        battlePlan: await battlePlanOf(db, t),
        viewerCanManage: canManageTournament(req.auth, t),
        // V1 · INVITACIÓN (P2-1 de la revisión de #350) · inscripciones de bots PROPIOS de quien pregunta
        // (sólo con sesión; nunca de otros): la web ofrece con ellas cambiar la versión sin enlace (TI-02).
        ...(req.auth ? { viewerEntries: await ownEntries(t, req.auth.userId) } : {}),
        // Sólo a quien puede excluirlas (la misma regla que la vía de organizador de excludeTournamentEntry:
        // rol organizer Y gestionar ESTE torneo) y mientras se puede (inscripciones abiertas).
        ...(t.state === "open" && (req.auth?.rank ?? 0) >= ROLE_RANK.organizer && canManageTournament(req.auth, t)
          ? { nonCompetingEntries: await nonCompetingEntries(t, req.auth) }
          : {}),
      });
    },
  );

  defineExtension(
    router,
    {
      operationId: "listTournamentBattles",
      method: "get",
      path: "/tournaments/{tournamentId}/battles",
      minRole: "visitor",
    },
    async (req, res) => {
      const t = await db("tournaments")
        .where({ id: req.params.tournamentId })
        .first()
        .catch(() => null);
      if (!t) throw notFound();
      // UX-F (DEF-R3) · la MISMA política que GET /battles (battle-access.ts): antes
      // un anónimo veía aquí botId, versión, resultado y nombre de bots privados.
      const battles = await whereBattleReadable(
        db,
        db("battles").where("battles.tournament_id", t.id).select("battles.*"),
        req.auth,
        vis(),
      ).orderBy("battles.created_at", "asc");
      const matches = await db("matches").where({ tournament_id: t.id });
      const roundByMatch = new Map(matches.map((m: Record<string, unknown>) => [m.id as string, Number(m.round)]));
      const items = await Promise.all(
        battles.map(async (b: Record<string, unknown>) => ({
          // UX-D · con nombre de bot (la UI no enseña UUIDs). Sin `viewer`: el
          // listado del torneo nunca lleva CPU ni diagnóstico.
          ...battleToJson(b, await loadParticipants(db, b.id as string)),
          round: b.match_id ? (roundByMatch.get(b.match_id as string) ?? 1) : 1,
        })),
      );
      // Depende de quién pregunta: nunca en una caché compartida.
      res.setHeader("Cache-Control", NO_STORE);
      res.json({ items });
    },
  );

  /**
   * V1 · TORNEOS POR INVITACIÓN (D-OP-43). Gestión de la modalidad y del enlace: SÓLO quien gestiona
   * el torneo (canManageTournament, #291/#311: dueño o staff), además del rol mínimo del contrato.
   * El torneo se bloquea FOR UPDATE: generar, revocar e inscribir se serializan sobre la misma fila.
   */
  async function lockManagedTournament(trx: Db, req: Request, lock = true) {
    const id = pathParam(req, "tournamentId");
    if (!UUID_RE.test(id)) throw notFound();
    const q = trx("tournaments").where({ id });
    const t = await (lock ? q.forUpdate() : q).first();
    if (!t) throw notFound();
    assertCanManageTournament(req.auth, t);
    return t as Record<string, unknown>;
  }

  function assertEnrollmentEditable(t: Record<string, unknown>, what: string): void {
    if (!(ENROLLMENT_EDITABLE_STATES as readonly string[]).includes(String(t.state))) {
      throw conflict("tournament_enrollment_locked", `${what} sólo es posible con el torneo en borrador o abierto`, {
        currentState: t.state,
        editableStates: [...ENROLLMENT_EDITABLE_STATES],
      });
    }
  }

  defineOperation(router, "setTournamentEnrollment", async (req, res) => {
    const { enrollment } = req.body ?? {};
    if (!isEnrollmentMode(enrollment)) throw badRequest(`enrollment debe ser uno de ${ENROLLMENT_MODES.join(", ")}`);
    const t = await db.transaction(async (trx) => {
      const t = await lockManagedTournament(trx, req);
      assertEnrollmentEditable(t, "Cambiar la modalidad de inscripción");
      const from = enrollmentOf(t);
      if (from === enrollment) return t;
      // Volver a «abierto» revoca el enlace: si luego se vuelve a «por invitación», el viejo no revive.
      const revoked = enrollment === "open" ? await revokeActiveInvitation(trx, String(t.id), req.auth!.userId) : 0;
      const [u] = await trx("tournaments").where({ id: t.id }).update({ enrollment }).returning("*");
      await audit(trx, {
        actorId: req.auth!.userId,
        action: "tournament.enrollment_changed",
        target: `tournament:${t.id}`,
        detail: { from, to: enrollment, revokedInvitations: revoked },
        correlationId: req.correlationId,
      });
      return u as Record<string, unknown>;
    });
    res.json((await tournamentsFor(db, req.auth, [t]))[0]);
  });

  defineOperation(router, "getTournamentInvitation", async (req, res) => {
    const t = await lockManagedTournament(db, req, false);
    const inv = await activeInvitation(db, String(t.id));
    res.setHeader("Cache-Control", NO_STORE);
    // Nunca el token (no se guarda) ni su hash: sólo si hay un enlace vigente y desde cuándo.
    res.json({
      enrollment: enrollmentOf(t),
      active: !!inv,
      ...(inv ? { createdAt: (inv.created_at as Date).toISOString() } : {}),
    });
  });

  defineOperation(router, "createTournamentInvitation", async (req, res) => {
    const out = await db.transaction(async (trx) => {
      const t = await lockManagedTournament(trx, req);
      assertEnrollmentEditable(t, "Generar un enlace de invitación");
      if (enrollmentOf(t) !== "invitation") {
        throw conflict(
          "tournament_not_invitation",
          "Este torneo es de inscripción abierta: cambia la modalidad a «por invitación» antes de generar un enlace",
        );
      }
      // Generar = enlace NUEVO; el anterior queda revocado en la misma transacción.
      const revoked = await revokeActiveInvitation(trx, String(t.id), req.auth!.userId);
      const token = newInvitationToken();
      const [inv] = await trx("tournament_invitations")
        .insert({ tournament_id: t.id, token_sha256: hashInvitationToken(token), created_by: req.auth!.userId })
        .returning(["id", "created_at"]);
      await audit(trx, {
        actorId: req.auth!.userId,
        action: "tournament.invitation_created",
        target: `tournament:${t.id}`,
        detail: { invitationId: inv.id, revokedPrevious: revoked },
        correlationId: req.correlationId,
      });
      return { token, inv, revoked };
    });
    // El token en claro SÓLO aquí, una vez y sólo al organizador: nunca en una caché.
    res.setHeader("Cache-Control", NO_STORE);
    res.status(201).json({
      invitationToken: out.token,
      createdAt: (out.inv.created_at as Date).toISOString(),
      revokedPrevious: out.revoked > 0,
    });
  });

  defineOperation(router, "revokeTournamentInvitation", async (req, res) => {
    const revoked = await db.transaction(async (trx) => {
      const t = await lockManagedTournament(trx, req);
      const n = await revokeActiveInvitation(trx, String(t.id), req.auth!.userId);
      if (n > 0) {
        await audit(trx, {
          actorId: req.auth!.userId,
          action: "tournament.invitation_revoked",
          target: `tournament:${t.id}`,
          detail: { revoked: n },
          correlationId: req.correlationId,
        });
      }
      return n;
    });
    res.setHeader("Cache-Control", NO_STORE);
    res.json({ active: false, revoked: revoked > 0 });
  });

  /**
   * El invitado (con sesión) comprueba si su enlace sirve ANTES de ver el formulario. El token va en
   * el CUERPO (nunca en la URL: no queda en logs del gateway). No inscribe nada.
   */
  defineOperation(
    router,
    "checkTournamentInvitation",
    async (req, res) => {
      const id = pathParam(req, "tournamentId");
      if (!UUID_RE.test(id)) throw notFound();
      const t = await db("tournaments").where({ id }).first();
      if (!t) throw notFound();
      const { invitationToken } = req.body ?? {};
      const valid =
        enrollmentOf(t) === "invitation" && (await validInvitationId(db, String(t.id), invitationToken)) !== null;
      res.setHeader("Cache-Control", NO_STORE);
      res.json({ enrollment: enrollmentOf(t), valid, entriesOpen: t.state === "open" });
    },
    limitInvitationAttempts,
  );

  defineOperation(
    router,
    "enterTournament",
    async (req, res) => {
      // #287 (ronda 2, H1) · Alta y sustitución en UNA transacción con la fila del torneo
      // bloqueada (FOR UPDATE) y el estado revalidado DESPUÉS del bloqueo: una inscripción
      // concurrente con el cierre (o una cancelación) espera y ve el torneo cerrado; nunca
      // queda una inscripción sin congelar dentro de un torneo cerrado.
      const out = await db.transaction(async (db) => {
        const t = await db("tournaments")
          .where({ id: req.params.tournamentId })
          .forUpdate()
          .first()
          .catch(() => null);
        if (!t) throw notFound();
        if (t.state !== "open") throw conflict("entries_closed", "Las inscripciones no están abiertas");
        const { botId, version, invitationToken } = req.body ?? {};
        if (typeof botId !== "string" || botId === "") throw badRequest("botId obligatorio");
        // #247 · la regla de la ficha (404 uniforme): un bot inexistente, un id mal formado y uno que quien
        // pide no puede ver responden igual. El 403 queda para el bot que SÍ ve (público, de su equipo o
        // staff) y no es suyo: ahí no se revela nada que GET /bots/{id} no diga ya.
        const bot = await getVisibleBot(db, req.auth, botId);
        if (bot.owner_id !== req.auth!.userId) throw forbidden("Solo el dueño inscribe su bot");
        // V1 · INVITACIÓN (D-OP-43; decisión del coordinador sobre TI-02) · en un torneo por invitación,
        // un ALTA nueva exige la invitación activa (con el torneo bloqueado). Una inscripción YA admitida
        // de este bot (su dueño es quien llama: comprobado arriba) no es un alta: cambiar su versión
        // pendiente no exige el enlace, aunque se haya revocado, y sigue sujeto a TODAS las reglas de abajo.
        const alreadyAdmitted = await db("entries").where({ tournament_id: t.id, bot_id: botId }).first();
        if (!alreadyAdmitted) await assertInvitationForEntry(db, t, invitationToken);
        const v = await db("bot_versions").where({ bot_id: botId, version }).first();
        // FROZEN-REUSE (B2-B4) · `published` o `frozen` (congelada por un torneo anterior:
        // inmutable, NO «usada una vez») y elegible con el validador actual. La versión se
        // inscribe TAL CUAL: ni se clona, ni se republica, ni se descongela.
        // OLA 2 (EQUIPMENT_PRIVATE) · sólo el dueño llega aquí: ve el motivo real de su loadout.
        await assertTournamentEligible(db, v, { userId: req.auth!.userId, staff: false }, tournamentLimitsOf(t));
        // ELIG · H8: publicada ≠ elegible; y una inscripción pendiente que ya no compite se
        // puede cambiar por otra versión válida (nunca se sustituye sola).
        const replaced = await replaceIneligibleEntry(db, req.auth!.userId, t, v, req.correlationId);
        if (replaced) return { status: 200, body: replaced };
        if (await db("entries").where({ tournament_id: t.id, bot_id: botId }).first()) {
          throw conflict("already_entered", "El bot ya está inscrito en este torneo");
        }
        // #287 · En un torneo por equipos con tamaño (NvN) la unidad de inscripción es el EQUIPO
        // completo (enterTournamentTeam, atómica): un bot suelto montaría equipos a medias. La
        // sustitución de una versión pendiente que no compite (arriba) sí sigue valiendo aquí.
        if (teamSizeOf(t) !== null) {
          throw conflict(
            "team_enrollment_required",
            "En este torneo por equipos se inscribe el equipo completo (Inscribir equipo), no bot a bot",
          );
        }
        // Congela la COMBINACIÓN exacta código+loadout (cap. 17.2).
        const [entry] = await db("entries")
          .insert({
            tournament_id: t.id,
            bot_id: botId,
            version,
            loadout_revision: v.loadout_revision,
            frozen: false,
          })
          .returning("*");
        await assertBattlesWithinLimit(db, t, "entry"); // TD-085
        return {
          status: 201,
          body: {
            id: entry.id,
            tournamentId: t.id,
            botId,
            version,
            loadoutRevision: entry.loadout_revision,
            frozen: entry.frozen,
          },
        };
      });
      res.status(out.status).json(out.body);
    },
    limitInvitationAttempts,
  );

  /**
   * #287 · Inscripción de un EQUIPO COMPLETO en un torneo `teams` con reglas NvN.
   * `{ teamId, members: [{ botId, version }] }`. TODO en UNA transacción, con el torneo
   * bloqueado (`FOR UPDATE`: serializa con otras inscripciones y con el cierre) y los bots
   * del roster bloqueados (un `removeTeamBot` concurrente espera): o entran los N bots o no
   * entra ninguno. Comprobaciones, en este orden:
   *  - torneo abierto, formato `teams` y tamaño definido por sus reglas;
   *  - quien pide es miembro del equipo;
   *  - exactamente N bots distintos;
   *  - cada bot pertenece DE VERDAD al equipo (`bots.team_id`) y no está retirado;
   *  - ronda 2 (H5) · cada bot es del solicitante o su DUEÑO autorizó EXPLÍCITAMENTE esa versión
   *    para este equipo y este torneo (`team_entry_consents`, PUT …/team-consents/{botId}); sin
   *    ella, 409 `team_consent_required` y no entra nadie. Los bots propios reciben la
   *    autorización implícita en la misma transacción. Nadie ve código ajeno: la autorización
   *    sólo nombra bot y versión;
   *  - cada versión está en estado de competición (`isCompetitionState`: published|frozen) y su
   *    loadout es elegible (`assertVersionsEligible`): la regla ÚNICA de #283, sin duplicar;
   *  - ni el equipo ni ninguno de sus bots están ya inscritos.
   * Cada entrada congela su combinación exacta código+loadout (cap. 17.2) y guarda el equipo
   * (`entries.team_id`, migración 022) para revalidar la pertenencia al cerrar. No cambia la
   * visibilidad del bot, la de su código ni su dueño.
   */
  defineOperation(
    router,
    "enterTournamentTeam",
    async (req, res) => {
      const userId = req.auth!.userId;
      const tournamentId = pathParam(req, "tournamentId");
      if (!UUID_RE.test(tournamentId)) throw notFound();
      const { teamId: rawTeamId, members, invitationToken } = req.body ?? {};
      if (typeof rawTeamId !== "string" || !UUID_RE.test(rawTeamId)) throw badRequest("teamId obligatorio");
      // H7 · forma canónica, igual que los botId (PostgreSQL acepta MAYÚSCULAS como uuid).
      const teamId = canonicalUuid(rawTeamId);
      if (
        !Array.isArray(members) ||
        members.length === 0 ||
        members.length > 16 ||
        members.some(
          (m: unknown) =>
            !m ||
            typeof (m as { botId?: unknown }).botId !== "string" ||
            !UUID_RE.test((m as { botId: string }).botId) ||
            !Number.isInteger((m as { version?: unknown }).version),
        )
      ) {
        throw badRequest("members debe ser una lista de { botId, version }");
      }
      const roster = (members as { botId: string; version: number }[]).map((m) => ({
        botId: canonicalUuid(m.botId),
        version: m.version,
      }));
      const ids = roster.map((m) => m.botId);
      if (new Set(ids).size !== ids.length) throw badRequest("members repite un bot");

      const out = await db.transaction(async (trx) => {
        const t = await trx("tournaments").where({ id: tournamentId }).forUpdate().first();
        if (!t) throw notFound();
        if (t.state !== "open") throw conflict("entries_closed", "Las inscripciones no están abiertas");
        // V1 · INVITACIÓN (D-OP-43) · misma puerta que la inscripción individual, con el torneo bloqueado.
        const invitationId = await assertInvitationForEntry(trx, t, invitationToken);
        if (t.format !== "teams") {
          throw conflict(
            "not_a_team_tournament",
            "La inscripción por equipos sólo existe en torneos de formato 'teams'",
          );
        }
        const n = teamSizeOf(t);
        if (n === null) {
          throw conflict(
            "team_size_undefined",
            "Las reglas de este torneo no fijan un tamaño de equipo: la inscripción por equipo no está disponible",
          );
        }
        const team = await trx("teams").where({ id: teamId }).first();
        if (!team) throw notFound("Equipo no encontrado");
        const member = await trx("team_members").where({ team_id: teamId, user_id: userId }).first();
        if (!member) throw forbidden("Sólo un miembro del equipo puede inscribirlo");
        if (roster.length !== n) {
          throw new ApiError(
            409,
            "rules_team_size",
            `${n} contra ${n}: el equipo debe inscribir exactamente ${n} bots (se enviaron ${roster.length})`,
            { teamSize: n, got: roster.length },
          );
        }
        // R3-2 · orden de id: el orden común de bloqueo de bots (cierre, equipos).
        const bots = (await trx("bots").whereIn("id", ids).orderBy("id").forUpdate()) as Record<string, unknown>[];
        const byId = new Map(bots.map((b) => [String(b.id), b]));
        // Un bot inexistente o de otro equipo se responde igual: no se revela si existe.
        const notMember = ids.filter((id) => byId.get(id)?.team_id !== teamId);
        if (notMember.length > 0) {
          throw new ApiError(409, "team_bot_not_member", "Algún bot no pertenece a este equipo", { botIds: notMember });
        }
        // H5 · bots de OTROS dueños: sólo con su autorización explícita de ESA versión para ESTE
        // equipo y torneo. La del propio solicitante es implícita (se registra abajo).
        const foreign = roster.filter((m) => byId.get(m.botId)!.owner_id !== userId);
        const consents = (await trx("team_entry_consents")
          .where({ tournament_id: t.id })
          .whereIn(
            "bot_id",
            foreign.map((m) => m.botId),
          )) as Record<string, unknown>[];
        const consentOf = new Map(consents.map((c) => [String(c.bot_id), c]));
        const unauthorized = foreign
          .filter((m) => {
            const c = consentOf.get(m.botId);
            return (
              !c ||
              c.team_id !== teamId ||
              Number(c.version) !== m.version ||
              c.owner_id !== byId.get(m.botId)!.owner_id
            );
          })
          .map((m) => m.botId);
        if (unauthorized.length > 0) {
          throw new ApiError(
            409,
            "team_consent_required",
            "Algún bot es de otro miembro y su dueño no ha autorizado esa versión para este equipo en este torneo",
            { botIds: unauthorized },
          );
        }
        const retired = ids.filter((id) => !!byId.get(id)!.retired_at);
        if (retired.length > 0) {
          throw new ApiError(409, "bot_retired", "Un bot retirado no se inscribe: reactívalo o elige otro", {
            botIds: retired,
          });
        }
        const vrows = (await trx("bot_versions").where((q) => {
          for (const m of roster) q.orWhere({ bot_id: m.botId, version: m.version });
        })) as Record<string, unknown>[];
        const vByKey = new Map(vrows.map((v) => [eligibilityKey(String(v.bot_id), Number(v.version)), v]));
        const notPublished = roster
          .map((m) => ({ ...m, v: vByKey.get(eligibilityKey(m.botId, m.version)) }))
          .filter((x) => !x.v || !isCompetitionState(x.v.state));
        if (notPublished.length > 0) {
          throw new ApiError(
            409,
            "bot_not_published",
            "Sólo se inscriben versiones publicadas o congeladas (frozen); algún miembro no tiene esa versión",
            {
              notPublished: notPublished.map((x) => ({
                botId: x.botId,
                version: x.version,
                ...(x.v ? { currentState: String(x.v.state) } : {}),
              })),
            },
          );
        }
        // OLA 2 (EQUIPMENT_PRIVATE) · el detalle del 409 sólo para los bots propios del solicitante.
        await assertVersionsEligible(trx, roster, { userId, staff: false });
        const limits = tournamentLimitsOf(t);
        const viewer = { userId, staff: false };
        await assertWithinTournamentLimits(trx, roster, limits, viewer); // B4
        await assertTeamWithinLimits(trx, roster, String(team.name), limits, viewer);
        if (await trx("entries").where({ tournament_id: t.id, team_id: teamId }).first()) {
          throw conflict("team_already_entered", "El equipo ya está inscrito en este torneo");
        }
        const already = (await trx("entries").where({ tournament_id: t.id }).whereIn("bot_id", ids)) as {
          bot_id: string;
        }[];
        if (already.length > 0) {
          throw new ApiError(409, "already_entered", "Algún bot del equipo ya está inscrito en este torneo", {
            botIds: already.map((e) => e.bot_id),
          });
        }
        // Una sola sentencia: o entran las N filas o ninguna (y la transacción envuelve el resto).
        const rows = (await trx("entries")
          .insert(
            roster.map((m) => ({
              tournament_id: t.id,
              bot_id: m.botId,
              version: m.version,
              loadout_revision: vByKey.get(eligibilityKey(m.botId, m.version))!.loadout_revision,
              team_id: teamId,
              frozen: false,
            })),
          )
          .returning("*")) as Record<string, unknown>[];
        await assertBattlesWithinLimit(trx, t, "entry"); // TD-085
        // H5 · autorización implícita de los bots del propio solicitante (las ajenas ya existen):
        // al cerrar, cada inscripción de equipo exige la autorización vigente de su dueño.
        const own = roster.filter((m) => byId.get(m.botId)!.owner_id === userId);
        if (own.length > 0) {
          await trx("team_entry_consents")
            .insert(
              own.map((m) => ({
                tournament_id: t.id,
                bot_id: m.botId,
                team_id: teamId,
                version: m.version,
                owner_id: userId,
              })),
            )
            .onConflict(["tournament_id", "bot_id"])
            .merge(["team_id", "version", "owner_id"]);
        }
        await audit(trx, {
          actorId: userId,
          action: "tournament.team_entered",
          target: `tournament:${t.id}`,
          // V1 · INVITACIÓN · sólo el id de la invitación usada (nunca el token).
          detail: { teamId, members: roster, ...(invitationId ? { invitationId } : {}) },
          correlationId: req.correlationId,
        });
        return { t, team, rows };
      });
      const order = new Map(ids.map((id, i) => [id, i]));
      res.status(201).json({
        tournamentId: out.t.id,
        teamId,
        teamName: out.team.name,
        entries: out.rows
          .sort((a, b) => order.get(String(a.bot_id))! - order.get(String(b.bot_id))!)
          .map((e) => ({
            id: e.id,
            tournamentId: out.t.id,
            botId: e.bot_id,
            version: e.version,
            loadoutRevision: e.loadout_revision,
            teamId: e.team_id,
            frozen: e.frozen,
          })),
      });
    },
    limitInvitationAttempts,
  );

  // ELIG · H8: excluir una inscripción pendiente (organizador: sólo no elegibles; dueño: la suya). Auditado.
  defineOperation(router, "excludeTournamentEntry", async (req, res) => {
    res.json(
      await excludeTournamentEntry(
        db,
        { userId: req.auth!.userId, rank: req.auth!.rank },
        pathParam(req, "tournamentId"),
        pathParam(req, "entryId"),
        req.body?.reason,
        req.correlationId,
      ),
    );
  });

  defineOperation(router, "closeEntries", async (req, res) => {
    // #287 · El cierre entero va en UNA transacción con la fila del torneo bloqueada
    // (FOR UPDATE): una inscripción concurrente (individual o de equipo, que también bloquea
    // el torneo) espera y ve el torneo cerrado, y un 409 tardío (p. ej. seeds_required) no
    // deja entradas ni versiones congeladas con el torneo abierto. Misma estructura que el
    // cierre de #288 (`db` sombreado por la transacción) para fusionar sin fricción.
    const updated = await db.transaction(async (db) => {
      const t = await db("tournaments")
        .where({ id: pathParam(req, "tournamentId") })
        .forUpdate()
        .first()
        .catch(() => null);
      if (!t) throw notFound();
      assertCanManageTournament(req.auth, t); // #291 · dueño del torneo o staff (tras el cerrojo, antes de tocar nada)
      if (t.state !== "open") {
        throw conflict("illegal_transition", `El torneo está en estado ${t.state}`, {
          currentState: t.state,
          allowedTransitions: t.state === "draft" ? ["open"] : [],
        });
      }
      // B3 (O1) · un torneo ANTIGUO con modo excluido no se cierra: fallo rápido y claro ANTES de congelar
      // nada (si no, quedaría `closed` sin calendario). Se cancela desde `open`.
      if (!isTournamentModeAllowed(t.mode)) {
        throw conflict(TOURNAMENT_MODE_NOT_ALLOWED, tournamentModeNotAllowedReason(t.mode), {
          mode: t.mode,
          allowedModes: [...TOURNAMENT_ALLOWED_MODES],
        });
      }

      const entries = (await db("entries").where({ tournament_id: t.id })) as Record<string, unknown>[];
      // #287 (ronda 3, R2-3) · lo que se valida no puede cambiar antes del commit: bots de las
      // inscripciones FOR SHARE (un removeTeamBot/removeTeamMember/retirada concurrente espera
      // al cierre) y sus versiones FOR NO KEY UPDATE en orden estable (un suspend/retire
      // concurrente espera; dos cierres que comparten versión no se bloquean en ciclo). Las
      // inscripciones ya no cambian: todas sus mutaciones bloquean antes el torneo.
      if (entries.length > 0) {
        await db("bots")
          .whereIn("id", [...new Set(entries.map((e) => String(e.bot_id)))])
          .orderBy("id")
          .forShare();
        await db("bot_versions")
          .where((q) => {
            for (const e of entries) q.orWhere({ bot_id: e.bot_id, version: e.version });
          })
          .orderBy("id")
          .forNoKeyUpdate();
      }
      // #287 (ronda 2) · PREDICADO ÚNICO «compite» (estado + loadout + equipo + autorización
      // + tamaño), el mismo que permite al organizador excluir y al dueño sustituir: lo que
      // bloquea el cierre siempre se puede desbloquear.
      await entryCompetitionGate(db, t, entries);
      // B · mínimo de participantes, tras el gate (cuenta sólo lo que compite) y antes de cualquier efecto.
      await assertMinimumParticipants(db, t, entries);
      // TD-085 · y el máximo de batallas, con el límite con el que nació el torneo.
      await assertBattlesWithinLimit(db, t, "close", entries);
      await db("entries").where({ tournament_id: t.id }).update({ frozen: true });
      // Congela las versiones inscritas (published → frozen, cap. 17.1), auditado.
      // FROZEN-REUSE (B3) · IDEMPOTENTE: una versión que ya llegó `frozen` (de un torneo
      // anterior) no se toca — ni transición, ni auditoría, ni «descongelar y volver a
      // congelar». Nada en la plataforma descongela una versión al terminar un torneo.
      // #287 (ronda 2, H3) = #288 (ronda 2, H-1) · El freeze es CONDICIONAL (`WHERE
      // state='published'`) y sólo se audita si de verdad transicionó: otro cierre concurrente
      // de OTRO torneo que comparta la versión puede haberla congelado ya (la lectura de arriba
      // es MVCC); al desbloquearse, el UPDATE re-evalúa el WHERE y no toca nada.
      for (const e of entries) {
        const v = await db("bot_versions").where({ bot_id: e.bot_id, version: e.version }).first();
        if (v.state !== "published") continue;
        const [frozen] = await db("bot_versions")
          .where({ id: v.id, state: "published" })
          .update({ state: "frozen" })
          .returning("id");
        if (frozen) {
          await audit(db, {
            actorId: req.auth?.userId ?? null,
            action: "bot.version.freeze",
            target: `bot:${v.bot_id}@${v.version}`,
            detail: { from: "published", to: "frozen" },
            correlationId: req.correlationId,
          });
        }
      }
      // Commit-reveal de semillas (E9/T9.4): si el organizador publicó el hash
      // del lote ANTES del cierre (seedCommitment al crear el torneo), ahora
      // debe ENTREGAR las semillas que casan con él; ambos quedan en la BD. El
      // compromiso es público desde ya; el lote se publica al terminar el torneo
      // (#264, seed-disclosure.ts). Sin compromiso previo, el servidor genera lote
      // y compromiso juntos (auto-commit).
      const revealed: string[] | null = Array.isArray(req.body?.seeds) ? req.body.seeds.map(String) : null;
      let seeds: string[];
      let commitment: string;
      if (t.seed_commitment) {
        if (!revealed || revealed.length === 0) {
          throw conflict("seeds_required", "El torneo publicó un compromiso: el cierre debe entregar las semillas");
        }
        commitment = t.seed_commitment;
        const proof = createHash("sha256").update(revealed.join("|")).digest("hex");
        if (proof !== commitment) {
          throw conflict("seed_reveal_mismatch", "Las semillas entregadas no casan con el compromiso publicado");
        }
        seeds = revealed;
      } else {
        seeds = Array.from({ length: 8 }, () => randomBytes(16).toString("hex"));
        commitment = createHash("sha256").update(seeds.join("|")).digest("hex");
      }
      // v1x:B · desde aquí las reglas de puntos no cambian (null = las de V1).
      const rules = await freezeTournamentRules(db, t.id);
      // Transición condicional: doble barrera además del bloqueo de fila.
      const [updated] = await db("tournaments")
        .where({ id: t.id, state: "open" })
        .update({ state: "closed", seeds_revealed: JSON.stringify(seeds), seed_commitment: commitment })
        .returning("*");
      if (!updated) throw conflict("illegal_transition", "El torneo cambió de estado durante el cierre");
      await db("jobs").insert({
        kind: "generate_schedule",
        payload: JSON.stringify({ tournamentId: t.id, seedProof: commitment }),
        dedupe_key: `generate_schedule:${t.id}`,
      });
      await audit(db, {
        actorId: req.auth!.userId,
        action: "tournament.entries_closed",
        target: `tournament:${t.id}`,
        detail: { entries: entries.length, ...(rules ? { rulesHash: rules.hash } : {}) },
        correlationId: req.correlationId,
      });
      return updated;
    });
    res.json((await tournamentsFor(db, req.auth, [updated]))[0]);
  });

  // ------------------------------------------------------------------------------------
  // #287 (ronda 2, H5) · AUTORIZACIÓN del dueño para la inscripción de su equipo.
  //
  // Un equipo de varios dueños se inscribe en DOS pasos: (1) cada dueño de un bot que NO sea
  // el solicitante autoriza su bot con UNA versión concreta para ESE equipo y ESE torneo
  // (PUT); (2) un miembro inscribe el equipo completo (enterTournamentTeam), que sólo entra
  // —atómicamente— si cada bot ajeno tiene su autorización con la versión pedida. Retirar la
  // autorización (DELETE) con el equipo ya inscrito retira el equipo ENTERO (todo o nada) en
  // la misma transacción. Nadie ve código ajeno: la autorización sólo nombra bot y versión, y
  // la listan únicamente los miembros del equipo.
  // ------------------------------------------------------------------------------------

  /** Torneo abierto `teams` con tamaño, bloqueado; si no, el error del caso. */
  async function lockTeamTournament(tx: Db, tournamentId: string): Promise<Record<string, unknown>> {
    if (!UUID_RE.test(tournamentId)) throw notFound();
    const t = await tx("tournaments").where({ id: tournamentId }).forUpdate().first();
    if (!t) throw notFound();
    if (t.state !== "open") throw conflict("entries_closed", "Las inscripciones no están abiertas");
    if (teamSizeOf(t) === null) {
      throw conflict("not_a_team_tournament", "La autorización sólo existe en torneos por equipos con tamaño");
    }
    return t;
  }

  defineOperation(router, "listTeamEntryConsents", async (req, res) => {
    const tournamentId = pathParam(req, "tournamentId");
    const raw = req.query.teamId;
    if (typeof raw !== "string" || !UUID_RE.test(raw)) throw badRequest("teamId obligatorio");
    const teamId = canonicalUuid(raw);
    if (!UUID_RE.test(tournamentId) || !(await db("tournaments").where({ id: tournamentId }).first())) {
      throw notFound();
    }
    const member = await db("team_members").where({ team_id: teamId, user_id: req.auth!.userId }).first();
    if (!member) throw forbidden("Sólo los miembros del equipo ven sus autorizaciones");
    const rows = (await db("team_entry_consents")
      .where({ tournament_id: tournamentId, team_id: teamId })
      .orderBy("created_at", "asc")) as Record<string, unknown>[];
    res.setHeader("Cache-Control", NO_STORE);
    res.json({
      items: rows.map((c) => ({
        botId: c.bot_id,
        version: c.version,
        mine: c.owner_id === req.auth!.userId,
      })),
    });
  });

  defineOperation(router, "putTeamEntryConsent", async (req, res) => {
    const userId = req.auth!.userId;
    const botId = canonicalUuid(pathParam(req, "botId"));
    const { teamId: rawTeamId, version } = req.body ?? {};
    if (typeof rawTeamId !== "string" || !UUID_RE.test(rawTeamId)) throw badRequest("teamId obligatorio");
    if (!Number.isInteger(version)) throw badRequest("version obligatoria");
    const teamId = canonicalUuid(rawTeamId);
    if (!UUID_RE.test(botId)) throw notFound();
    const done = await db.transaction(async (tx) => {
      const t = await lockTeamTournament(tx, pathParam(req, "tournamentId"));
      const bot = await tx("bots").where({ id: botId }).forUpdate().first();
      // Sólo el DUEÑO autoriza su bot; uno ajeno o inexistente es 404 (no se revela).
      if (!bot || bot.owner_id !== userId) throw notFound("Bot no encontrado entre los tuyos");
      const member = await tx("team_members").where({ team_id: teamId, user_id: userId }).first();
      if (!member || bot.team_id !== teamId) {
        throw conflict("team_bot_not_member", "El bot no pertenece a ese equipo, o no eres miembro de él");
      }
      if (bot.retired_at) throw conflict("bot_retired", "Un bot retirado no se autoriza: reactívalo o elige otro");
      if (await tx("entries").where({ tournament_id: t.id, bot_id: botId }).first()) {
        throw conflict("already_entered", "El bot ya está inscrito: retira antes la autorización para cambiarla");
      }
      const v = await tx("bot_versions").where({ bot_id: botId, version }).first();
      await assertTournamentEligible(tx, v, { userId, staff: false }, tournamentLimitsOf(t)); // la regla única de #283 (estado + loadout)
      await tx("team_entry_consents")
        .insert({ tournament_id: t.id, bot_id: botId, team_id: teamId, version, owner_id: userId })
        .onConflict(["tournament_id", "bot_id"])
        .merge(["team_id", "version", "owner_id"]);
      await audit(tx, {
        actorId: userId,
        action: "tournament.team_consent_granted",
        target: `tournament:${t.id}`,
        detail: { teamId, botId, version },
        correlationId: req.correlationId,
      });
      return { tournamentId: t.id, teamId, botId, version };
    });
    res.json(done);
  });

  defineOperation(router, "deleteTeamEntryConsent", async (req, res) => {
    const userId = req.auth!.userId;
    const botId = canonicalUuid(pathParam(req, "botId"));
    if (!UUID_RE.test(botId)) throw notFound();
    const done = await db.transaction(async (tx) => {
      const t = await lockTeamTournament(tx, pathParam(req, "tournamentId"));
      const c = await tx("team_entry_consents").where({ tournament_id: t.id, bot_id: botId }).first();
      if (!c || c.owner_id !== userId) throw notFound("No hay ninguna autorización tuya para ese bot");
      // Con el equipo ya inscrito (pendiente), sale el equipo ENTERO: todo o nada.
      const entry = await tx("entries").where({ tournament_id: t.id, bot_id: botId }).first();
      let withdrawn: Record<string, unknown>[] = [];
      if (entry?.team_id) {
        withdrawn = await tx("entries")
          .where({ tournament_id: t.id, team_id: entry.team_id, frozen: false })
          .del()
          .returning(["id", "bot_id", "version", "loadout_revision"]);
      }
      await tx("team_entry_consents").where({ tournament_id: t.id, bot_id: botId }).del();
      await audit(tx, {
        actorId: userId,
        action: "tournament.team_consent_revoked",
        target: `tournament:${t.id}`,
        detail: { teamId: c.team_id, botId, version: c.version, withdrawnEntries: withdrawn },
        correlationId: req.correlationId,
      });
      return { tournamentId: t.id, teamId: c.team_id, botId, revoked: true, withdrawnEntries: withdrawn.length };
    });
    res.json(done);
  });

  /**
   * #288 · Cancelar un torneo que aún no tiene calendario (`draft`/`open`). Dueño o
   * staff. Sólo cambia el estado a `cancelled` (terminal): entries, matches, batallas,
   * clasificación y auditoría se conservan. Auditado en la misma transacción.
   * Idempotente: cancelar uno ya cancelado devuelve 200 sin otra entrada de auditoría.
   */
  defineOperation(router, "cancelTournament", async (req, res) => {
    const reason = req.body?.reason;
    if (reason !== undefined && (typeof reason !== "string" || reason.length > 256)) {
      throw badRequest("reason debe ser un texto de hasta 256 caracteres");
    }
    const result = await db.transaction(async (trx) => {
      const t = await trx("tournaments")
        .where({ id: pathParam(req, "tournamentId") })
        .forUpdate()
        .first()
        .catch(() => null);
      if (!t) throw notFound();
      assertCanManageTournament(req.auth, t); // #291 · predicado único (dueño del torneo o staff)
      if (t.state === "cancelled") return t; // idempotente: ni cambio ni auditoría
      // B3 (O1) · un torneo `closed` con modo excluido nunca generará calendario: se puede cancelar
      // (sólo ese caso amplía los estados cancelables).
      const cancellableStates: string[] = [...CANCELLABLE_TOURNAMENT_STATES];
      if (t.state === "closed" && !isTournamentModeAllowed(t.mode)) cancellableStates.push("closed");
      if (!cancellableStates.includes(t.state)) {
        throw conflict(
          "tournament_not_cancellable",
          t.state === "finished"
            ? "El torneo ya ha terminado: no se puede cancelar"
            : "Las inscripciones ya están cerradas y el calendario generado o en juego: no se puede cancelar",
          { currentState: t.state, allowedTransitions: [] },
        );
      }
      const [cancelled] = await trx("tournaments")
        .where({ id: t.id })
        .whereIn("state", cancellableStates)
        .update({ state: "cancelled" })
        .returning("*");
      if (!cancelled) throw conflict("tournament_not_cancellable", "El torneo cambió de estado: no se puede cancelar");
      const entries = await trx("entries").where({ tournament_id: t.id }).count("* as n").first();
      await audit(trx, {
        actorId: req.auth!.userId,
        action: "tournament.cancelled",
        target: `tournament:${t.id}`,
        detail: {
          from: t.state,
          entries: Number(entries?.n ?? 0),
          by: req.auth!.userId === t.created_by ? "owner" : "staff",
          ...(reason ? { reason } : {}),
        },
        correlationId: req.correlationId,
      });
      return cancelled;
    });
    res.json((await tournamentsFor(db, req.auth, [result]))[0]);
  });

  defineOperation(router, "dryRunTournament", async (req, res) => {
    const t = await db("tournaments")
      .where({ id: req.params.tournamentId })
      .first()
      .catch(() => null);
    if (!t) throw notFound();
    assertCanManageTournament(req.auth, t); // #291 · dueño del torneo o staff
    // Simulacro con bots de ejemplo (E9.M): lo consume el tournament-worker de E9.
    await db("jobs").insert({ kind: "tournament_dry_run", payload: JSON.stringify({ tournamentId: t.id }) });
    res.status(202).json({ status: "queued" });
  });

  /**
   * W-08 · La última simulación del torneo y, cuando acaba, su informe. El worker lo deja en el propio trabajo
   * (`payload.report`); aquí sale campo a campo.
   */
  defineOperation(router, "getTournamentDryRun", async (req, res) => {
    const t = await db("tournaments")
      .where({ id: req.params.tournamentId })
      .first()
      .catch(() => null);
    if (!t) throw notFound();
    assertCanManageTournament(req.auth, t);
    res.setHeader("Cache-Control", NO_STORE);
    const job = await db("jobs")
      .where({ kind: "tournament_dry_run" })
      .whereRaw("payload->>'tournamentId' = ?", [t.id])
      .orderBy([
        { column: "created_at", order: "desc" },
        { column: "id", order: "desc" },
      ])
      .first("status", "created_at", "payload");
    if (!job) {
      res.json({ run: null });
      return;
    }
    const r = (typeof job.payload === "string" ? JSON.parse(job.payload) : job.payload).report;
    const status = DRY_RUN_STATUS[job.status as string] ?? "failed";
    let report: Record<string, unknown> | undefined;
    if (status === "done" && r) {
      const champion = typeof r.champion === "string" ? r.champion : null;
      const isBot = champion !== null && !r.usedExampleBots;
      // Quien llega aquí (quien creó el torneo o el staff) ya identifica a los inscritos en el cuadro.
      const bot = isBot ? await db("bots").where({ id: champion }).first("name") : undefined;
      report = {
        complete: r.ok === true,
        entrants: Number(r.entrants),
        usedExampleBots: r.usedExampleBots === true,
        matches: Number(r.matches),
        simulatedBattles: Number(r.simulatedBattles),
        champion: champion === null ? null : isBot ? (bot?.name ?? "un bot que ya no existe") : "un bot de ejemplo",
        finishedAt: r.at,
      };
    }
    res.json({ run: { status, requestedAt: (job.created_at as Date).toISOString(), report } });
  });

  /**
   * R12 (slice 1, solo lectura) · Cuadro del torneo: matches ordenados por
   * ronda/slot con su emparejamiento y ganador si ya lo tienen. Proyección
   * EXPLÍCITA de columnas (nada de SELECT *): sin seeds ni seed_commitment,
   * eso vive en `tournaments`, no en `matches`, y esta ruta no lo toca.
   */
  defineOperation(router, "listTournamentMatches", async (req, res) => {
    const t = await db("tournaments")
      .where({ id: req.params.tournamentId })
      .first()
      .catch(() => null);
    if (!t) throw notFound();
    const rows = await db("matches")
      .where({ tournament_id: t.id })
      .orderBy([
        { column: "round", order: "asc" },
        { column: "slot", order: "asc" },
      ])
      .select("id", "round", "slot", "pairing", "state", "winner_bot_id", "winner_team_id", "final");
    const isTeams = t.format === "teams";
    // VISIBILIDAD · en un torneo retransmisible los inscritos se identifican EN SU CUADRO
    // (BROADCAST_VISIBILITY): id y ganador de competición, nunca la ficha ni el código. En
    // los demás, un bot privado ajeno sigue saliendo como «Bot privado» (UX-F).
    // El contexto del torneo entra en `hiddenBotIds`: la regla vive en replay-access.ts.
    const hidden = await hiddenBotIds(
      db,
      req.auth,
      isTeams ? rows.map((m: Record<string, unknown>) => m.winner_bot_id) : rows.flatMap(botIdsOfMatch),
      { tournamentId: t.id },
    );
    // VISIBILIDAD-3 (P3-6) · nombres sólo de los ganadores que el solicitante puede
    // identificar (la misma `hidden`): la proyección de competición, nunca la ficha.
    const visibleWinners = [
      ...new Set(
        rows
          .map((m: Record<string, unknown>) => m.winner_bot_id)
          .filter((id: unknown): id is string => typeof id === "string" && !hidden.has(id)),
      ),
    ];
    const names = new Map<string, string>(
      visibleWinners.length === 0
        ? []
        : (await db("bots").whereIn("id", visibleWinners).select("id", "name")).map(
            (b: { id: string; name: string }) => [b.id, b.name] as [string, string],
          ),
    );
    res.setHeader("Cache-Control", NO_STORE);
    res.json({
      matches: rows.map((m: Record<string, unknown>) => tournamentMatchToJson(m, hidden, isTeams, names)),
    });
  });

  /**
   * H6 (issue #10) · Clasificación por EQUIPOS de un torneo `teams`: la tabla
   * de liga REAL de E9 (leagueTable con isTeams, desempates documentados en
   * formats.ts), que E7 dejó "pendiente de reconciliación si la API pública
   * quiere tabla por equipos". No se reimplementa: se importa.
   */
  defineOperation(router, "getTeamStandings", async (req, res) => {
    const t = await db("tournaments")
      .where({ id: req.params.tournamentId })
      .first()
      .catch(() => null);
    if (!t) throw notFound();
    if (t.format !== "teams") {
      throw conflict("not_a_team_tournament", "La clasificación por equipos solo existe en torneos de formato 'teams'");
    }
    // v1x:B · con las reglas congeladas del torneo, si eligió plantilla.
    const table = await tableWithRules(db, t, await frozenRules(db, t.id as string));
    const teamIds = table.map((r) => r.id).filter((id) => id !== null && id !== undefined);
    const teams = teamIds.length > 0 ? await db("teams").whereIn("id", teamIds) : [];
    const nameById = new Map(teams.map((row: Record<string, unknown>) => [row.id as string, row.name as string]));
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json(
      table.map((row, i) => ({
        rank: i + 1,
        teamId: row.id,
        teamName: nameById.get(row.id),
        points: row.points,
        wins: row.wins,
        losses: row.losses,
        draws: row.draws,
        // D-OP-24 · partidas disputadas = V+E+D (el bye no cuenta); byes y técnicos van aparte.
        played: row.wins + row.draws + row.losses,
        byes: row.byes,
        technical: row.technical,
        scoreDiff: row.scoreDiff,
        seed: row.seed,
      })),
    );
  });

  return router;
}
