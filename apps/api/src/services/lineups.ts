/**
 * v1x:D · Plantilla inscrita y alineaciones. Lo comparten la API (preparar, leer) y tournament-worker (fijar quién juega);
 * las reglas son puras y están en packages/competition/lineup.ts.
 *
 * SECRETO. Antes de revelarse, lo que prepara un equipo sólo lo leen sus miembros y un administrador. Por eso:
 *  - la alineación no está en `participants` hasta que la batalla empieza: ninguna lectura de V1 puede enseñarla;
 *  - no pasa por `audit_log` ni por los trabajos de la cola: su rastro es `lineup_history`;
 *  - quien no es del equipo recibe siempre el mismo 404, haya o no algo guardado.
 *
 * BLOQUEO. No hay ninguna tarea que tenga que llegar a tiempo: una alineación deja de poder cambiarse porque el reloj de
 * la BASE pasó el plazo (`lock_at`), y quien llegue después —una lectura, otro cambio o el inicio— deja escrito el
 * resultado de los DOS bandos en una sola transacción. Todo lo que escribe toma el mismo cerrojo por torneo.
 *
 * Guía: docs/technical/lineups.md.
 */
import type { Knex } from "knex";
import type { Lineup, LineupSlot, BotVersionRef, RosterPolicy } from "../../../../packages/competition/contracts.js";
import { homeTeamOf } from "../../../../packages/competition/sides.js";
import {
  countChanges,
  defaultFrozenAfterClose,
  matchTimes,
  parseRosterPolicy,
  resolveLineup,
  updateBlockers,
  validateLineup,
  type LineupChoice,
  type LineupIssue,
  type LineupSource,
  type ResolvedLineup,
  type RosterBot,
  type VersionParts,
} from "../../../../packages/competition/lineup.js";
import { audit } from "../audit.js";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.js";
import { isUuid } from "../params.js";
import { hiddenBotIds, PRIVATE_BOT_LABEL } from "../battle-access.js";
import { ROLE_RANK } from "../openapi.js";
import { getMaintenance } from "./admin-backups.js";
import type { Auth } from "./bots.js";
import { getCatalog } from "./catalog.js";
import type { ChosenFormation } from "./formations.js";
import { managesTeam, type TeamActor } from "./team-membership.js";
import { assertCanManageTournament } from "./tournament-access.js";
import {
  assertVersionsEligible,
  assertWithinTournamentLimits,
  canonicalUuid,
  eligibilityKey,
  eligibilityOf,
  evaluateTournamentLimits,
  evaluateVersionsEligibility,
  isCompetitionState,
  teamFigures,
  teamLimitText,
  teamReport,
  teamReportFor,
  teamSizeOf,
  tournamentLimitsOf,
  type BudgetRef,
} from "./version-eligibility.js";

type Db = Knex;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const MAX_PRESETS = 20;
const keyOf = (r: BotVersionRef) => eligibilityKey(r.botId, r.version);
const iso = (d: unknown): string | null => (d ? new Date(d as string).toISOString() : null);
const json = (v: unknown) => JSON.stringify(v);
const lineupHidden = () => new ApiError(404, "lineup_not_visible", "No existe o no es visible para el solicitante");
const isLive = (t: Row) => t.state !== "finished" && t.state !== "cancelled";

/** Hora de la BASE: la única que decide un plazo. */
async function dbNow(db: Db): Promise<Date> {
  const { rows } = await db.raw("SELECT clock_timestamp() AS now");
  return new Date(rows[0].now);
}

/** Cerrojo único de las alineaciones de un torneo, hasta el final de la transacción. */
async function lockTournamentLineups(trx: Db, tournamentId: string): Promise<void> {
  await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 42))", [`lineups:${tournamentId}`]);
}

/**
 * P3-2 · Un administrador lo ve todo (D-OP-44), también la alineación de un rival suyo. Si compite en ese torneo, queda
 * en la auditoría ANTES de enseñarle o cambiar nada. Es el ÚNICO sitio donde se decide: para prohibirlo, aquí se lanza
 * `lineupHidden()`. Con las inscripciones abiertas basta con que tenga equipo: aún puede inscribirlo después de mirar.
 * Sin `tournamentId` (configuraciones del equipo) se miran todos los torneos en los que coinciden.
 */
async function auditRivalAccess(
  db: Db,
  actor: TeamActor,
  teamId: string,
  access: "read" | "write",
  tournamentId?: string,
): Promise<void> {
  if (actor.rank < ROLE_RANK.admin || !isUuid(teamId) || (tournamentId !== undefined && !isUuid(tournamentId))) return;
  if (await db("team_members").where({ team_id: teamId, user_id: actor.userId }).first("user_id")) return;
  const entered = (condition: string) => `EXISTS (
    SELECT 1 FROM entries e JOIN bots b ON b.id = e.bot_id
     WHERE e.tournament_id = t.id AND COALESCE(e.team_id, b.team_id) ${condition})`;
  const shared: string[] = await db("tournaments as t")
    .join("tournament_roster_policies as p", "p.tournament_id", "t.id")
    .whereNotIn("t.state", ["finished", "cancelled"])
    .modify((q) => void (tournamentId && q.where("t.id", tournamentId)))
    .whereRaw(entered("= ?"), [teamId])
    .where((q) =>
      q
        .whereRaw(entered("IN (SELECT team_id FROM team_members WHERE user_id = ?)"), [actor.userId])
        .orWhere((w) =>
          w.where("t.state", "open").whereRaw("EXISTS (SELECT 1 FROM team_members WHERE user_id = ?)", [actor.userId]),
        ),
    )
    .pluck("t.id");
  for (const id of shared)
    await audit(db, {
      actorId: actor.userId,
      action: "lineup.rival_access",
      target: `tournament:${id}`,
      detail: { teamId, access },
    });
}

async function addHistory(
  db: Db,
  h: {
    tournamentId: string;
    teamId: string;
    matchId?: string | null;
    actorId?: string;
    action: string;
    detail: unknown;
  },
): Promise<void> {
  await db("lineup_history").insert({
    tournament_id: h.tournamentId,
    team_id: h.teamId,
    match_id: h.matchId ?? null,
    actor_id: h.actorId ?? null,
    action: h.action,
    detail: json(h.detail),
  });
}

// ------------------------------------------------------------------------ política

export async function rosterPolicyOf(
  db: Db,
  tournamentId: string,
): Promise<{ policy: RosterPolicy; version: number } | null> {
  const row = await db("tournament_roster_policies").where({ tournament_id: tournamentId }).first("policy", "version");
  return row ? { policy: row.policy as RosterPolicy, version: Number(row.version) } : null;
}

async function tournamentOr404(db: Db, tournamentId: string, lock?: "share" | "update"): Promise<Row> {
  if (!isUuid(tournamentId)) throw notFound();
  const q = db("tournaments").where({ id: tournamentId });
  const t = await (lock === "update" ? q.forUpdate() : lock === "share" ? q.forShare() : q).first();
  if (!t) throw notFound();
  return t;
}

export async function readRosterPolicy(db: Db, tournamentId: string) {
  const t = await tournamentOr404(db, tournamentId);
  const current = await rosterPolicyOf(db, t.id);
  return {
    tournamentId: t.id,
    teamSize: teamSizeOf(t),
    policy: current?.policy ?? null,
    version: current?.version ?? 0,
    editable: await policyEditable(db, t),
  };
}

/** Las reglas no cambian con equipos ya inscritos: habrían aceptado otras. */
async function policyEditable(db: Db, t: Row): Promise<boolean> {
  if (teamSizeOf(t) === null || !["draft", "open"].includes(t.state)) return false;
  return !(await db("entries").where({ tournament_id: t.id }).first("id"));
}

/** `policy: null` vuelve al comportamiento de V1. */
export async function saveRosterPolicy(
  db: Db,
  auth: NonNullable<Auth>,
  tournamentId: string,
  body: Row,
  correlationId?: string,
) {
  await db.transaction(async (trx) => {
    const t = await tournamentOr404(trx, tournamentId, "update");
    assertCanManageTournament(auth, t);
    const size = teamSizeOf(t);
    if (size === null) {
      throw conflict(
        "not_a_team_tournament",
        "Las alineaciones sólo existen en torneos por equipos con un tamaño de equipo fijado en sus reglas",
      );
    }
    if (!(await policyEditable(trx, t))) {
      throw conflict(
        "rules_frozen",
        "Ya hay equipos inscritos o las inscripciones están cerradas: no se puede cambiar",
      );
    }
    const current = await rosterPolicyOf(trx, t.id);
    assertVersion(body.version, current?.version ?? 0);
    const where = { tournament_id: t.id };
    if (body.policy === null) {
      await trx("tournament_reserves").where(where).delete();
      await trx("team_lineups").where(where).delete();
      await trx("tournament_roster_policies").where(where).delete();
    } else {
      const parsed = parseRosterPolicy(body.policy, size);
      if (!parsed.policy)
        throw new ApiError(400, "lineup_invalid", parsed.errors.join(". "), { errors: parsed.errors });
      // Tras quitarla no se vuelve a empezar: quien tenía la pantalla abierta no puede pisar la nueva.
      const target = `tournament:${t.id}`;
      const [{ n }] = await trx("audit_log").where({ action: "tournament.roster_policy_set", target }).count("* as n");
      const row = { policy: json(parsed.policy), version: Number(n) + 1, updated_at: trx.fn.now() };
      await trx("tournament_roster_policies")
        .insert({ ...where, ...row })
        .onConflict("tournament_id")
        .merge(row);
    }
    await audit(trx, {
      actorId: auth.userId,
      action: "tournament.roster_policy_set",
      target: `tournament:${t.id}`,
      detail: { kind: body.policy === null ? "none" : body.policy.policy },
      correlationId,
    });
  });
  return readRosterPolicy(db, tournamentId);
}

function assertVersion(sent: unknown, current: number): void {
  if (!Number.isInteger(sent)) throw badRequest("version obligatoria: la que leíste, o 0 si no había nada guardado");
  if (sent !== current) {
    throw conflict("version_conflict", "Otra persona lo cambió mientras lo editabas: revisa lo de ahora", {
      currentVersion: current,
    });
  }
}

// ------------------------------------------------------------------------ plantilla

interface RosterMember extends RosterBot {
  name: string;
  ownerId: string;
  reserve: boolean;
}
interface TeamRoster {
  bots: RosterMember[];
  /** La inscripción como alineación: titulares de `entries` y suplentes registrados, en orden. */
  entry: LineupChoice;
  /** Límites de equipo del torneo: si esos bots, juntos, caben; y por qué no, sin cifras que `actor` no pueda ver. */
  fits: (playing: BotVersionRef[]) => boolean;
  overLimits: (actor: TeamActor) => (starters: BotVersionRef[]) => string | null;
}
const viewerOf = (actor: TeamActor) => ({ userId: actor.userId, staff: actor.rank >= ROLE_RANK.moderator });

/** Por qué no puede jugar cada referencia, con las mismas reglas que la inscripción y el inicio de V1. */
async function unavailableReasons(db: Db, t: Row, refs: BudgetRef[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (refs.length === 0) return out;
  const versions: Row[] = await db("bot_versions")
    .where((q) => {
      for (const r of refs) q.orWhere({ bot_id: r.botId, version: r.version });
    })
    .select("bot_id", "version", "state");
  const playable = new Set(
    versions
      .filter((v) => isCompetitionState(v.state))
      .map((v) => keyOf({ botId: v.bot_id, version: Number(v.version) })),
  );
  const eligible = await evaluateVersionsEligibility(db, refs);
  const budget = await evaluateTournamentLimits(db, refs, tournamentLimitsOf(t));
  for (const r of refs) {
    if (!playable.has(keyOf(r))) out.set(keyOf(r), "version_not_playable");
    else if (!eligibilityOf(eligible, r).eligible) out.set(keyOf(r), "loadout_not_eligible");
    else if (budget.get(keyOf(r))?.over) out.set(keyOf(r), "over_budget");
  }
  return out;
}

async function teamRoster(db: Db, t: Row, teamId: string): Promise<TeamRoster> {
  const cols = ["b.id as bot_id", "b.name", "b.owner_id"];
  const entries: Row[] = await db("entries as e")
    .join("bots as b", "b.id", "e.bot_id")
    .where({ "e.tournament_id": t.id })
    // Equipo EFECTIVO, como el calendario (#287).
    .whereRaw("COALESCE(e.team_id, b.team_id) = ?", [teamId])
    .orderBy(["e.created_at", "e.bot_id"])
    .select(...cols, "e.version", "e.loadout_revision");
  const starting = new Set(entries.map((e) => e.bot_id));
  const reserves: Row[] = (
    await db("tournament_reserves as r")
      .join("bots as b", "b.id", "r.bot_id")
      .where({ "r.tournament_id": t.id, "r.team_id": teamId })
      .orderBy("r.position")
      .select(...cols, "r.version")
  ).filter((r: Row) => !starting.has(r.bot_id));
  const extra: Row[] = await db("tournament_bot_versions")
    .where({ tournament_id: t.id, team_id: teamId })
    .orderBy("version")
    .select("bot_id", "version");

  const members = [...entries, ...reserves].map((m) => ({
    botId: String(m.bot_id),
    name: String(m.name),
    ownerId: String(m.owner_id),
    reserve: !starting.has(m.bot_id),
    refs: [
      {
        botId: String(m.bot_id),
        version: Number(m.version),
        ...(m.loadout_revision == null ? {} : { loadoutRevision: Number(m.loadout_revision) }),
      },
      ...extra
        .filter((x) => x.bot_id === m.bot_id && Number(x.version) !== Number(m.version))
        .map((x) => ({ botId: String(x.bot_id), version: Number(x.version) })),
    ] as BudgetRef[],
  }));
  const refs = members.flatMap((m) => m.refs);
  const reasons = await unavailableReasons(db, t, refs);
  const limits = tournamentLimitsOf(t);
  const figures = await teamFigures(db, refs, limits);
  const team = figures && String((await db("teams").where({ id: teamId }).first("name"))?.name);
  const reportOf = (list: BotVersionRef[]) => teamReport(figures, team, list, limits.composition);
  return {
    fits: (playing) => !figures || reportOf(playing).ok,
    overLimits: (actor) => (starters) => {
      const report = figures && reportOf(starters);
      if (!report || report.ok) return null;
      return teamLimitText(teamReportFor(report, figures, viewerOf(actor)).violations);
    },
    bots: members.map(({ refs, ...m }) => ({
      ...m,
      versions: refs.map((r) => ({ version: r.version, unavailable: reasons.get(keyOf(r)) ?? null })),
    })),
    entry: {
      starters: entries.map((e, i) => ({
        slot: i + 1,
        bot: { botId: String(e.bot_id), version: Number(e.version) },
      })),
      reserves: reserves.map((r) => ({ botId: String(r.bot_id), version: Number(r.version) })),
    },
  };
}

/** Motivo por el que una referencia no puede jugar; también si ya no está en la plantilla. */
function unavailableIn(roster: TeamRoster, extra: ReadonlyMap<string, string> = new Map()) {
  const known = new Map(
    roster.bots.flatMap((b) =>
      b.versions.map((v) => [keyOf({ botId: b.botId, version: v.version }), v.unavailable] as const),
    ),
  );
  return (ref: BotVersionRef): string | null => {
    const reason = known.get(keyOf(ref));
    return reason === undefined ? "not_in_roster" : (reason ?? extra.get(keyOf(ref)) ?? null);
  };
}

const choiceOf = (row: Row): LineupChoice => ({
  starters: row.starters as LineupSlot[],
  reserves: row.reserves as BotVersionRef[],
});

// ------------------------------------------------------------------------ formación

const formationCols = (f: ChosenFormation | null) => ({
  formation_id: f?.formationId ?? null,
  formation: f ? json(f) : null,
});

/** Por qué una formación no vale para una alineación de `starters` bots. Los mapas concretos van en la preparación. */
const formationProblem = (f: Row, starters: number): string | null =>
  f.map
    ? `«${f.name}» está hecha para un mapa concreto: aquí hace falta una que valga para cualquiera`
    : f.slots.length < starters
      ? `«${f.name}» tiene ${f.slots.length} puestos y hacen falta ${starters}`
      : null;

const copyOf = (f: Row): ChosenFormation => ({
  formationId: f.id,
  name: f.name,
  version: Number(f.version),
  slots: f.slots,
});

/**
 * Una formación del equipo ha cambiado, en la misma transacción. Las alineaciones cuyo plazo ya pasó se escriben antes,
 * con la copia que tenían; las abiertas pasan a la nueva, si les sigue valiendo.
 */
export async function formationChanged(trx: Db, f: Row): Promise<void> {
  const ids: string[] = await trx("team_lineups")
    .where({ formation_id: f.id, state: "draft" })
    .distinct("tournament_id")
    .orderBy("tournament_id")
    .pluck("tournament_id");
  for (const id of ids) {
    await lockTournamentLineups(trx, id);
    await lockDue(trx, await trx("tournaments").where({ id }).first());
    const policy = (await rosterPolicyOf(trx, id))!.policy;
    if (formationProblem(f, policy.starters)) continue;
    await trx("team_lineups")
      .where({ tournament_id: id, formation_id: f.id, state: "draft" })
      .update(formationCols(copyOf(f)));
  }
}

// ------------------------------------------------------------------------ bloqueo

const sidesOf = (match: Row): string[] => [match.pairing?.home, match.pairing?.away].filter((x) => !!x) as string[];

/**
 * Deja escritas las alineaciones cuyo plazo ya pasó. Con el cerrojo del torneo tomado. Los dos bandos de cada
 * enfrentamiento, a la vez; quien no preparó nada juega con la de por defecto o con su inscripción.
 */
async function lockDue(trx: Db, t: Row, matchId?: string): Promise<void> {
  const due: Row[] = await trx("match_lineup_windows as w")
    .join("matches as m", "m.id", "w.match_id")
    .where({ "w.tournament_id": t.id })
    .modify((q) => void (matchId && q.where({ "w.match_id": matchId })))
    .whereNull("w.locked_at")
    .whereRaw("w.lock_at <= clock_timestamp()")
    .orderBy(["w.lock_at", "w.match_id"])
    .select("w.match_id", "m.pairing");
  if (due.length === 0) return;
  const rosters = new Map<string, TeamRoster>();
  for (const match of due) {
    const now = await dbNow(trx);
    for (const teamId of sidesOf(match)) {
      if (!rosters.has(teamId)) rosters.set(teamId, await teamRoster(trx, t, teamId));
      const roster = rosters.get(teamId)!;
      const where = { tournament_id: t.id, team_id: teamId };
      const chosen = await trx("team_lineups")
        .where({ ...where, match_id: match.match_id })
        .first();
      const byDefault = await trx("team_lineups").where(where).whereNull("match_id").first();
      const sources: { source: LineupSource; choice: LineupChoice }[] = [];
      if (chosen) sources.push({ source: "chosen", choice: choiceOf(chosen) });
      if (byDefault) sources.push({ source: "default", choice: choiceOf(byDefault) });
      sources.push({ source: "entry", choice: roster.entry });
      const r = resolveLineup(sources, unavailableIn(roster), roster.fits);
      const row = {
        starters: json(r.starters),
        reserves: json(r.reserves),
        ...formationCols({ chosen, default: byDefault, entry: null }[r.resolution.source]?.formation ?? null),
        state: "locked",
        locked_at: now,
        resolution: json(r.resolution),
        updated_at: now,
      };
      if (chosen)
        await trx("team_lineups")
          .where({ id: chosen.id })
          .update({ ...row, version: chosen.version + 1 });
      else await trx("team_lineups").insert({ ...where, match_id: match.match_id, ...row });
      await addHistory(trx, {
        tournamentId: t.id,
        teamId,
        matchId: match.match_id,
        action: r.complete ? "locked" : "no_valid_lineup",
        detail: resultDetail(r),
      });
    }
    await trx("match_lineup_windows").where({ match_id: match.match_id }).update({ locked_at: now });
  }
}

const resultDetail = (r: ResolvedLineup) => ({
  ...r.resolution,
  ...(r.skipped.length > 0 ? { skipped: r.skipped } : {}),
});

/** Antes de leer: si algún plazo ya pasó, su resultado queda escrito. En mantenimiento no se escribe nada. */
async function lockDueForReading(db: Db, t: Row): Promise<void> {
  const due = await db("match_lineup_windows")
    .where({ tournament_id: t.id })
    .whereNull("locked_at")
    .whereRaw("lock_at <= clock_timestamp()")
    .first("match_id");
  if (!due || (await getMaintenance(db)).active) return;
  await db.transaction(async (trx) => {
    await lockTournamentLineups(trx, t.id);
    await lockDue(trx, t);
  });
}

// ------------------------------------------------------------------------ tournament-worker

/** Calendario: plazo del enfrentamiento, o `null` si el torneo no tiene política (V1). */
export async function openLineupWindow(
  trx: Db,
  tournamentId: string,
  matchId: string,
  round: number,
): Promise<{ startsAt: Date } | null> {
  const current = await rosterPolicyOf(trx, tournamentId);
  if (!current) return null;
  const before = await trx("match_lineup_windows as w")
    .join("matches as m", "m.id", "w.match_id")
    .where({ "w.tournament_id": tournamentId })
    .where("m.round", "<=", round)
    .orderBy([
      { column: "m.round", order: "desc" },
      { column: "w.starts_at", order: "desc" },
    ])
    .first("m.round", "w.starts_at");
  const previous = before && { round: Number(before.round), startsAt: new Date(before.starts_at) };
  // `now()` es la de la transacción: todos los enfrentamientos de una misma tanda salen con la misma hora.
  const { rows } = await trx.raw("SELECT now() AS now");
  const { startsAt, lockAt } = matchTimes(current.policy, round, new Date(rows[0].now), previous);
  await trx("match_lineup_windows").insert({
    match_id: matchId,
    tournament_id: tournamentId,
    starts_at: startsAt,
    lock_at: lockAt,
  });
  return { startsAt };
}

export interface BattleToSettle {
  id: string;
  tournament_id: string | null;
  match_id: string | null;
  game_index: number;
  home_team?: string | null;
}

/**
 * ¿Ya es la hora de esta batalla? Manda el reloj de la BASE, el mismo con el que se puso la hora: `waitMs` es lo que
 * falta. `no_window`: el torneo usa alineaciones y a esta batalla le falta el plazo; no se puede jugar como en V1.
 */
export async function lineupStart(
  db: Db,
  battle: Pick<BattleToSettle, "tournament_id" | "match_id">,
): Promise<"ready" | "no_window" | { waitMs: number }> {
  if (!battle.tournament_id) return "ready";
  const window = battle.match_id && (await db("match_lineup_windows").where({ match_id: battle.match_id }).first());
  // Sin plazo sólo se juega como en V1 si el torneo no tiene política: que falte no quiere decir que no se use.
  if (!window) return (await rosterPolicyOf(db, battle.tournament_id)) ? "no_window" : "ready";
  const waitMs = new Date(window.starts_at).getTime() - (await dbNow(db)).getTime();
  return waitMs > 0 ? { waitMs } : "ready";
}

/**
 * Inicio de una batalla: fija quién juega y crea sus participantes. Un torneo sin política no se toca (V1). Un reintento
 * de la misma batalla encuentra `battle_lineups` y no vuelve a elegir: una batalla empezada no cambia.
 *
 * `disqualify` es la comprobación administrativa de V1 (suspensiones, firma del artefacto): un titular que no la pasa
 * se sustituye igual que los demás. Nada se fija antes de su hora (`lineupStart`).
 */
export async function settleBattleLineups(
  db: Db,
  battle: BattleToSettle,
  disqualify: (trx: Db, bot: { bot_id: string; version: number }) => Promise<string[]>,
): Promise<"ready" | "no_window" | { waitMs: number }> {
  const due = await lineupStart(db, battle);
  const window = { match_id: battle.match_id };
  if (due !== "ready" || !battle.match_id || !(await db("match_lineup_windows").where(window).first("match_id")))
    return due;
  return db.transaction(async (trx): Promise<"ready"> => {
    await lockTournamentLineups(trx, battle.tournament_id!);
    if (await trx("battle_lineups").where({ battle_id: battle.id }).first("team_id")) return "ready";
    const t = await trx("tournaments").where({ id: battle.tournament_id }).first();
    await lockDue(trx, t, battle.match_id!);
    const { started_at: startedAt } = await trx("match_lineup_windows").where(window).first("started_at");
    const match = await trx("matches").where({ id: battle.match_id }).first("pairing");
    const [home, away] = sidesOf(match);
    const homeIsA = homeTeamOf(battle) === "A";
    for (const teamId of [home, away]) {
      const locked = await trx("team_lineups").where({ match_id: battle.match_id, team_id: teamId }).first();
      const roster = await teamRoster(trx, t, teamId);
      const sources: { source: LineupSource; choice: LineupChoice }[] = [
        { source: locked.resolution.source, choice: choiceOf(locked) },
        // La de por defecto pudo cambiar después del bloqueo: sólo la inscripción sigue siendo la misma.
        { source: "entry", choice: roster.entry },
      ];
      const refs = new Map(
        sources
          .flatMap(({ choice }) => [...choice.starters.map((s) => s.bot), ...choice.reserves])
          .map((r) => [keyOf(r), r]),
      );
      const extra = new Map<string, string>();
      for (const [key, r] of refs) {
        // Una a una: la comprobación de V1 contesta por bot, y aquí importa la versión.
        if ((await disqualify(trx, { bot_id: r.botId, version: r.version })).length > 0) extra.set(key, "disqualified");
      }
      const r = resolveLineup(sources, unavailableIn(roster, extra), roster.fits);
      const side = (teamId === home) === homeIsA ? "A" : "B";
      await trx("participants").insert(
        r.starters.map((s) => ({ battle_id: battle.id, bot_id: s.bot.botId, version: s.bot.version, team: side })),
      );
      await trx("battle_lineups").insert({
        battle_id: battle.id,
        team_id: teamId,
        starters: json(r.starters),
        substitutions: json(r.resolution.substitutions),
      });
      await addHistory(trx, {
        tournamentId: t.id,
        teamId,
        matchId: battle.match_id,
        action: r.complete ? "played" : "no_valid_lineup",
        detail: { battleId: battle.id, ...resultDetail(r) },
      });
    }
    if (!startedAt)
      await trx("match_lineup_windows")
        .where(window)
        .update({ started_at: trx.raw("clock_timestamp()") });
    return "ready";
  });
}

// ------------------------------------------------------------------------ puertos para otros equipos

/**
 * Puerto `CompetitionPorts.lockedLineup`. `null` es SÓLO «este torneo no usa alineaciones» (V1). Si las usa y aún no hay
 * una bloqueada, falla: quien llama no puede seguir como si no existieran.
 */
export async function lockedLineup(db: Db, matchId: string, teamId: string): Promise<Lineup | null> {
  const row = await db("team_lineups").where({ match_id: matchId, team_id: teamId, state: "locked" }).first();
  if (!row) {
    const match = await db("matches").where({ id: matchId }).first("tournament_id");
    if (match && (await rosterPolicyOf(db, match.tournament_id)))
      throw new Error(`lineup_pending: el enfrentamiento ${matchId} aún no tiene alineación bloqueada`);
    return null;
  }
  return {
    id: row.id,
    tournamentId: row.tournament_id,
    teamId: row.team_id,
    matchId: row.match_id,
    ...choiceOf(row),
    formationId: row.formation_id,
    state: "locked",
    lockedAt: iso(row.locked_at),
    resolution: row.resolution,
    version: Number(row.version),
  };
}

/** Copia de la formación con la que se bloqueó, o `null` si no eligió ninguna. */
export async function lockedFormation(db: Db, matchId: string, teamId: string): Promise<ChosenFormation | null> {
  const row = await db("team_lineups")
    .where({ match_id: matchId, team_id: teamId, state: "locked" })
    .first("formation");
  return row?.formation ?? null;
}

/** Puesto real de cada bot en una batalla, tras las sustituciones de última hora. Vacío en un torneo de V1. */
export async function battleStarters(db: Db, battleId: string): Promise<{ teamId: string; starters: LineupSlot[] }[]> {
  const rows: Row[] = await db("battle_lineups").where({ battle_id: battleId }).orderBy("team_id");
  return rows.map((r) => ({ teamId: r.team_id, starters: r.starters }));
}

// ------------------------------------------------------------------------ equipo: permisos

interface TeamContext {
  t: Row;
  team: Row;
  policy: RosterPolicy;
  canEdit: boolean;
}

/** El mismo 404 para todo lo que no sea «miembro de este equipo, inscrito, en un torneo con política». */
async function teamContext(
  db: Db,
  actor: TeamActor,
  tournamentId: string,
  teamId: string,
  lock?: "share" | "update",
): Promise<TeamContext> {
  if (!isUuid(tournamentId) || !isUuid(teamId)) throw lineupHidden();
  const team = await db("teams").where({ id: teamId }).first();
  const member = team && (await db("team_members").where({ team_id: team.id, user_id: actor.userId }).first("user_id"));
  if (!team || (!member && actor.rank < ROLE_RANK.admin)) throw lineupHidden();
  const q = db("tournaments").where({ id: tournamentId });
  const t = await (lock === "update" ? q.forUpdate() : lock === "share" ? q.forShare() : q).first();
  const current = t && (await rosterPolicyOf(db, t.id));
  if (!current) throw lineupHidden();
  const entered = await db("entries as e")
    .join("bots as b", "b.id", "e.bot_id")
    .where({ "e.tournament_id": t.id })
    .whereRaw("COALESCE(e.team_id, b.team_id) = ?", [team.id])
    .first("e.id");
  if (!entered) throw lineupHidden();
  return { t, team, policy: current.policy, canEdit: managesTeam(actor, team) };
}

/** Versión de los suplentes: cuántas veces se han guardado. Con el cerrojo, dos ediciones no pueden ver la misma. */
async function reservesVersion(db: Db, tournamentId: string, teamId: string): Promise<number> {
  const saved = { tournament_id: tournamentId, team_id: teamId, action: "reserves_saved" };
  return Number((await db("lineup_history").where(saved).count("* as n"))[0].n);
}

/**
 * Lo mismo, para escribir: sólo el capitán o un administrador. Primero se rechaza lo que no procede, sin sujetar nada.
 * Después, SIEMPRE el cerrojo antes que la fila del torneo: el bloqueo y el inicio la tocan (claves ajenas) con el
 * cerrojo ya tomado, y al revés se interbloquean. Con todo sujeto se vuelve a mirar.
 */
async function captainContext(
  trx: Db,
  actor: TeamActor,
  tournamentId: string,
  teamId: string,
  opts: { lock?: "share" | "update"; check?: (t: Row) => void } = {},
): Promise<TeamContext> {
  const allowed = async (lock?: "share" | "update") => {
    const ctx = await teamContext(trx, actor, tournamentId, teamId, lock);
    if (!ctx.canEdit) throw forbidden("Solo el capitán del equipo puede hacer esto");
    if (!isLive(ctx.t)) throw conflict("lineup_locked", "El torneo ya ha terminado");
    opts.check?.(ctx.t);
    return ctx;
  };
  const { t } = await allowed();
  await lockTournamentLineups(trx, t.id);
  return allowed(opts.lock ?? "share");
}

// ------------------------------------------------------------------------ equipo: lectura

const lineupJson = (row: Row | undefined, issues: LineupIssue[] = []) =>
  row
    ? {
        ...choiceOf(row),
        formationId: row.formation_id ?? null,
        // La copia que se usará, aunque la formación se haya borrado.
        formation: row.formation
          ? { formationId: row.formation.formationId, name: row.formation.name, version: row.formation.version }
          : null,
        state: row.state,
        lockedAt: iso(row.locked_at),
        resolution: row.resolution ?? null,
        version: Number(row.version),
        issues,
      }
    : null;

/** Todo lo que necesita la pantalla del equipo. Sólo suyo: del rival, únicamente el nombre y el calendario públicos. */
export async function readTeamLineups(db: Db, actor: TeamActor, tournamentId: string, teamId: string) {
  await auditRivalAccess(db, actor, teamId, "read", tournamentId);
  return teamView(db, actor, tournamentId, teamId);
}

async function teamView(db: Db, actor: TeamActor, tournamentId: string, teamId: string) {
  const ctx = await teamContext(db, actor, tournamentId, teamId);
  const { t, team, policy } = ctx;
  await lockDueForReading(db, t);
  const now = await dbNow(db);
  const roster = await teamRoster(db, t, team.id);
  const overLimits = roster.overLimits(actor);
  const limits = tournamentLimitsOf(t);
  const rows: Row[] = await db("team_lineups").where({ tournament_id: t.id, team_id: team.id });
  const byDefault = rows.find((r) => r.match_id === null);
  const base = byDefault ? choiceOf(byDefault) : roster.entry;
  const matches = await teamMatches(db, t, team.id);
  const names = new Map<string, string>(
    (await db("teams").whereIn("id", matches.flatMap(sidesOf)).select("id", "name")).map((x: Row) => [x.id, x.name]),
  );
  const history: Row[] = await db("lineup_history as h")
    .leftJoin("users as u", "u.id", "h.actor_id")
    .where({ "h.tournament_id": t.id, "h.team_id": team.id })
    .orderBy("h.id", "desc")
    .limit(100)
    // Su número DENTRO del equipo: el de la tabla es común, y sus saltos dirían cuánto ha cambiado el rival.
    .select(
      db.raw("row_number() OVER (ORDER BY h.id) AS n"),
      "h.match_id",
      "h.action",
      "h.detail",
      "h.at",
      "u.display_name",
    );
  return {
    tournament: { id: t.id, name: t.name, state: t.state, mode: t.mode },
    team: { id: team.id, name: team.name },
    serverTime: now.toISOString(),
    policy,
    limits: { ...limits.composition, botCredits: limits.budgetCredits },
    canEdit: ctx.canEdit && isLive(t),
    roster: roster.bots.map((b) => ({
      botId: b.botId,
      name: b.name,
      reserve: b.reserve,
      own: b.ownerId === actor.userId,
      versions: b.versions,
    })),
    reservesEditable: ctx.canEdit && t.state === "open",
    reservesVersion: await reservesVersion(db, t.id, team.id),
    default: {
      editable: ctx.canEdit && isLive(t) && !defaultIsFrozen(t, policy),
      lineup: lineupJson(
        byDefault,
        byDefault ? validateLineup(policy, roster.bots, choiceOf(byDefault), undefined, overLimits) : [],
      ),
      fallback: roster.entry,
    },
    matches: matches.map((m) => {
      const row = rows.find((r) => r.match_id === m.match_id);
      const home = m.pairing.home === team.id;
      return {
        matchId: m.match_id,
        round: m.round,
        side: home ? "home" : "away",
        opponent: names.get(home ? m.pairing.away : m.pairing.home) ?? null,
        startsAt: iso(m.starts_at),
        lockAt: iso(m.lock_at),
        locked: now >= new Date(m.lock_at),
        started: !!m.started_at,
        editable: ctx.canEdit && isLive(t) && matchClosedReason(policy, matches, m, now) === null,
        lineup: lineupJson(
          row,
          row?.state === "draft" ? validateLineup(policy, roster.bots, choiceOf(row), base, overLimits) : [],
        ),
      };
    }),
    history: history.map((h) => ({
      id: String(h.n),
      matchId: h.match_id,
      action: h.action,
      detail: h.detail,
      by: h.display_name ?? null,
      at: iso(h.at),
    })),
  };
}

async function teamMatches(db: Db, t: Row, teamId: string): Promise<Row[]> {
  return db("match_lineup_windows as w")
    .join("matches as m", "m.id", "w.match_id")
    .where({ "w.tournament_id": t.id })
    .whereRaw("? IN (m.pairing->>'home', m.pairing->>'away')", [teamId])
    .orderBy(["w.lock_at", "m.round", "m.slot"])
    .select("w.*", "m.round", "m.pairing");
}

const defaultIsFrozen = (t: Row, p: RosterPolicy) =>
  t.state !== "draft" && t.state !== "open" && defaultFrozenAfterClose(p);

/** Por qué no se puede preparar ahora un enfrentamiento; `null` si se puede. `matches` en orden de plazo. */
function matchClosedReason(p: RosterPolicy, matches: Row[], match: Row, now: Date): string | null {
  if (match.locked_at || now >= new Date(match.lock_at)) return "El plazo ya ha pasado: la alineación está bloqueada";
  if (p.scope === "default_only") return "En este torneo sólo se prepara la alineación por defecto";
  if (p.scope === "next_round") {
    const next = matches.find((m) => !m.locked_at && now < new Date(m.lock_at));
    if (next?.match_id !== match.match_id) return "Todavía no: antes se juega otra jornada";
  }
  return null;
}

// ------------------------------------------------------------------------ equipo: escritura

function refList(raw: unknown, name: string, max: number): BotVersionRef[] {
  if (!Array.isArray(raw) || raw.length > max) throw badRequest(`${name} debe ser una lista de { botId, version }`);
  return raw.map((r) => {
    if (!r || typeof r.botId !== "string" || !isUuid(r.botId) || !Number.isInteger(r.version) || r.version < 1)
      throw badRequest(`${name} debe ser una lista de { botId, version }`);
    return { botId: canonicalUuid(r.botId), version: r.version };
  });
}

function parseChoice(body: Row): LineupChoice & { formationId: string | null } {
  const starters = refList(body.starters, "starters", 16);
  const slots = (body.starters as Row[]).map((s) => s.slot);
  if (slots.some((s) => !Number.isInteger(s))) throw badRequest("Cada titular lleva su puesto (slot)");
  const formationId = body.formationId ?? null;
  if (formationId !== null && (typeof formationId !== "string" || !isUuid(formationId)))
    throw badRequest("formationId no es válido");
  return {
    starters: starters.map((bot, i) => ({ slot: slots[i], bot })).sort((a, b) => a.slot - b.slot),
    reserves: refList(body.reserves ?? [], "reserves", 16),
    formationId,
  };
}

/** Guarda la alineación por defecto (`matchId` nulo) o la de un enfrentamiento. */
export async function saveTeamLineup(
  db: Db,
  actor: TeamActor,
  tournamentId: string,
  teamId: string,
  matchId: string | null,
  body: Row,
) {
  await auditRivalAccess(db, actor, teamId, "write", tournamentId);
  await db.transaction(async (trx) => {
    const choice = parseChoice(body);
    // Antes que el cerrojo del torneo, en el mismo orden que quien cambia la formación.
    const live: Row | undefined =
      choice.formationId && isUuid(teamId)
        ? await trx("formations").where({ id: choice.formationId, team_id: teamId }).forShare().first()
        : undefined;
    const { t, team, policy } = await captainContext(trx, actor, tournamentId, teamId);
    const where = { tournament_id: t.id, team_id: team.id };
    await assertOpenForChanges(trx, t, team.id, policy, matchId);
    const current = await trx("team_lineups")
      .where({ ...where, match_id: matchId })
      .first();
    assertVersion(body.version, Number(current?.version ?? 0));

    const roster = await teamRoster(trx, t, team.id);
    const saved = matchId && (await trx("team_lineups").where(where).whereNull("match_id").first());
    const base = matchId ? (saved ? choiceOf(saved) : roster.entry) : undefined;
    assertValid(validateLineup(policy, roster.bots, choice, base, roster.overLimits(actor)));
    let formation: ChosenFormation | null = null;
    if (choice.formationId) {
      const problem = live && formationProblem(live, policy.starters);
      if (problem) throw new ApiError(400, "formation_invalid", problem);
      // Ya elegida y después borrada: sigue valiendo la copia.
      const kept = [current, saved].find((r) => r && r.formation_id === choice.formationId)?.formation;
      formation = live ? copyOf(live) : (kept ?? null);
      // Inexistente o de otra persona o equipo: la misma respuesta.
      if (!formation) throw new ApiError(404, "formation_not_found", "La formación no existe o no es de tu equipo");
    }

    const row = {
      starters: json(choice.starters),
      reserves: json(choice.reserves),
      ...formationCols(formation),
      updated_at: trx.fn.now(),
    };
    if (current)
      await trx("team_lineups")
        .where({ id: current.id })
        .update({ ...row, version: current.version + 1 });
    else {
      // Tras quitarla, la versión sigue contando: quien leyó la anterior no puede pisar la nueva creyendo que es la suya.
      const [{ n }] = await trx("lineup_history")
        .where({ ...where, match_id: matchId })
        .whereIn("action", ["match_saved", "match_cleared", "default_saved"])
        .count("* as n");
      await trx("team_lineups").insert({ ...where, match_id: matchId, ...row, version: Number(n) + 1 });
    }
    await addHistory(trx, {
      tournamentId: t.id,
      teamId: team.id,
      matchId,
      actorId: actor.userId,
      action: matchId ? "match_saved" : "default_saved",
      detail: {
        starters: choice.starters,
        reserves: choice.reserves,
        ...(base ? { changes: countChanges(base, choice) } : {}),
      },
    });
  });
  return teamView(db, actor, tournamentId, teamId);
}

/** Con el cerrojo: primero se escribe lo ya vencido (un cambio tardío no puede alcanzarlo) y luego se mira el plazo. */
async function assertOpenForChanges(trx: Db, t: Row, teamId: string, policy: RosterPolicy, matchId: string | null) {
  await lockDue(trx, t);
  if (matchId === null) {
    if (defaultIsFrozen(t, policy))
      throw conflict("lineup_locked", "La alineación por defecto quedó fijada al cerrar las inscripciones");
    return;
  }
  const matches = await teamMatches(trx, t, teamId);
  const match = matches.find((m) => m.match_id === matchId.toLowerCase());
  if (!match) throw lineupHidden();
  const closed = matchClosedReason(policy, matches, match, await dbNow(trx));
  if (closed) throw conflict("lineup_locked", closed);
}

function assertValid(issues: LineupIssue[]): void {
  if (issues.length === 0) return;
  const limit = issues.find((i) => i.code === "too_many_changes");
  if (issues.length === 1 && limit) throw new ApiError(409, "lineup_change_limit", limit.message);
  throw new ApiError(400, "lineup_invalid", [...new Set(issues.map((i) => i.message))].join(". "), { issues });
}

/** Quita la alineación de un enfrentamiento: vuelve a valer la de por defecto. */
export async function deleteMatchLineup(
  db: Db,
  actor: TeamActor,
  tournamentId: string,
  teamId: string,
  matchId: string,
  version: number,
) {
  await auditRivalAccess(db, actor, teamId, "write", tournamentId);
  await db.transaction(async (trx) => {
    const { t, team, policy } = await captainContext(trx, actor, tournamentId, teamId);
    await assertOpenForChanges(trx, t, team.id, policy, matchId);
    const draft = { tournament_id: t.id, team_id: team.id, match_id: matchId, state: "draft" };
    const current = await trx("team_lineups").where(draft).first("version");
    assertVersion(version, Number(current?.version ?? 0));
    const gone = await trx("team_lineups").where(draft).delete();
    if (gone > 0) {
      await addHistory(trx, {
        tournamentId: t.id,
        teamId: team.id,
        matchId,
        actorId: actor.userId,
        action: "match_cleared",
        detail: {},
      });
    }
  });
  return teamView(db, actor, tournamentId, teamId);
}

/** Suplentes, en orden. Mismas condiciones que un titular de V1: del equipo, autorizado por su dueño y que pueda jugar. */
export async function saveReserves(db: Db, actor: TeamActor, tournamentId: string, teamId: string, body: Row) {
  const reserves = refList(body.reserves, "reserves", 16);
  const ids = reserves.map((r) => r.botId);
  if (new Set(ids).size !== ids.length) throw badRequest("reserves repite un bot");
  const check = (t: Row) => {
    if (t.state !== "open")
      throw conflict("entries_closed", "Los suplentes se registran con las inscripciones abiertas");
  };
  await auditRivalAccess(db, actor, teamId, "write", tournamentId);
  await db.transaction(async (trx) => {
    const { t, team, policy } = await captainContext(trx, actor, tournamentId, teamId, { lock: "update", check });
    assertVersion(body.version, await reservesVersion(trx, t.id, team.id));
    if (reserves.length > policy.maxReserves)
      throw new ApiError(400, "lineup_invalid", `Como máximo ${policy.maxReserves} suplentes`);
    const bots: Row[] = await trx("bots").whereIn("id", ids).orderBy("id").forUpdate();
    const byId = new Map(bots.map((b) => [String(b.id), b]));
    // Inexistente o de otro equipo: la misma respuesta (como enterTournamentTeam).
    const foreign = ids.filter((id) => byId.get(id)?.team_id !== team.id);
    if (foreign.length > 0)
      throw conflict("team_bot_not_member", "Algún bot no pertenece a este equipo", { botIds: foreign });
    const retired = ids.filter((id) => byId.get(id)!.retired_at);
    if (retired.length > 0) throw conflict("bot_retired", "Un bot retirado no se inscribe", { botIds: retired });
    const starting: string[] = await trx("entries")
      .where({ tournament_id: t.id })
      .whereIn("bot_id", ids)
      .pluck("bot_id");
    if (starting.length > 0)
      throw conflict("already_entered", "Algún bot ya está inscrito como titular", { botIds: starting });

    const consents: Row[] = await trx("team_entry_consents").where({ tournament_id: t.id }).whereIn("bot_id", ids);
    const pending = reserves
      .filter((r) => {
        const owner = byId.get(r.botId)!.owner_id;
        return (
          owner !== actor.userId &&
          !consents.some(
            (c) =>
              c.bot_id === r.botId && c.team_id === team.id && Number(c.version) === r.version && c.owner_id === owner,
          )
        );
      })
      .map((r) => r.botId);
    if (pending.length > 0) {
      throw conflict("team_consent_required", "Algún bot es de otro miembro y su dueño no ha autorizado esa versión", {
        botIds: pending,
      });
    }
    await assertPlayable(trx, t, reserves, actor.userId);

    // La autorización de los propios es implícita, como al inscribir el equipo.
    for (const r of reserves.filter((x) => byId.get(x.botId)!.owner_id === actor.userId)) {
      const consent = { team_id: team.id, version: r.version, owner_id: actor.userId };
      await trx("team_entry_consents")
        .insert({ tournament_id: t.id, bot_id: r.botId, ...consent })
        .onConflict(["tournament_id", "bot_id"])
        .merge(consent);
    }
    await trx("tournament_reserves").where({ tournament_id: t.id, team_id: team.id }).delete();
    if (reserves.length > 0) {
      await trx("tournament_reserves").insert(
        reserves.map((r, i) => ({
          tournament_id: t.id,
          team_id: team.id,
          bot_id: r.botId,
          version: r.version,
          position: i + 1,
        })),
      );
    }
    await addHistory(trx, {
      tournamentId: t.id,
      teamId: team.id,
      actorId: actor.userId,
      action: "reserves_saved",
      detail: { reserves },
    });
  });
  return teamView(db, actor, tournamentId, teamId);
}

async function assertPlayable(trx: Db, t: Row, refs: BotVersionRef[], userId: string): Promise<void> {
  if (refs.length === 0) return;
  const published: Row[] = await trx("bot_versions")
    .where((q) => {
      for (const r of refs) q.orWhere({ bot_id: r.botId, version: r.version });
    })
    .select("bot_id", "version", "state");
  const ok = new Set(published.filter((v) => isCompetitionState(v.state)).map((v) => `${v.bot_id}@${v.version}`));
  const missing = refs.filter((r) => !ok.has(`${r.botId}@${r.version}`));
  if (missing.length > 0)
    throw conflict("bot_not_published", "Sólo juegan versiones publicadas", { notPublished: missing });
  // El detalle del equipamiento, sólo para los bots de quien pregunta.
  const viewer = { userId, staff: false };
  await assertVersionsEligible(trx, refs, viewer);
  await assertWithinTournamentLimits(trx, refs, tournamentLimitsOf(t), viewer);
}

/** Huella de cada parte de un bot. Munición y minas cuentan como armas; el resto de módulos, como equipamiento. */
async function versionParts(db: Db, botId: string, versions: number[]): Promise<Map<number, VersionParts>> {
  const rows: Row[] = await db("bot_versions as v")
    .join("bot_loadouts as l", (j) => j.on("l.bot_id", "v.bot_id").andOn("l.revision", "v.loadout_revision"))
    .where({ "v.bot_id": botId })
    .whereIn("v.version", versions)
    .select(
      "v.version",
      "v.runtime",
      "v.source_sha256",
      "v.artifact_hash",
      "l.catalog_version",
      "l.chassis",
      "l.modules",
    );
  const out = new Map<number, VersionParts>();
  for (const r of rows) {
    const category = new Map((await getCatalog(db, r.catalog_version)).map((m) => [m.id, m.category]));
    const mods = (r.modules as { slot: string; moduleId: string; ammo?: unknown }[]).map((m) => ({
      weapon: ["weapon", "ammo", "mine"].includes(category.get(m.moduleId) ?? ""),
      key: json([m.slot, m.moduleId, m.ammo ?? null]),
    }));
    const part = (weapon: boolean) =>
      json(
        mods
          .filter((m) => m.weapon === weapon)
          .map((m) => m.key)
          .sort(),
      );
    out.set(Number(r.version), {
      code: json([r.runtime, r.source_sha256 ?? r.artifact_hash]),
      chassis: String(r.chassis),
      weapons: part(true),
      equipment: part(false),
    });
  }
  return out;
}

/** El DUEÑO de un bot de la plantilla añade una versión, si sólo cambia lo que la política permite hoy. */
export async function admitBotVersion(
  db: Db,
  actor: TeamActor,
  tournamentId: string,
  teamId: string,
  rawBotId: string,
  version: unknown,
) {
  if (!Number.isInteger(version) || (version as number) < 1) throw badRequest("version debe ser un número de versión");
  const next = version as number;
  await auditRivalAccess(db, actor, teamId, "write", tournamentId);
  await db.transaction(async (trx) => {
    // El cerrojo, antes que la fila (ver captainContext).
    await lockTournamentLineups(trx, (await teamContext(trx, actor, tournamentId, teamId)).t.id);
    const { t, team, policy } = await teamContext(trx, actor, tournamentId, teamId, "share");
    if (!isLive(t)) throw conflict("lineup_locked", "El torneo ya ha terminado");
    const botId = canonicalUuid(rawBotId);
    const bot = (await teamRoster(trx, t, team.id)).bots.find((b) => b.botId === botId);
    if (!bot) throw lineupHidden();
    if (bot.ownerId !== actor.userId) throw forbidden("Solo el dueño del bot puede añadir una versión");
    const admitted = bot.versions.map((v) => v.version);
    if (admitted.includes(next)) return;
    await assertPlayable(trx, t, [{ botId, version: next }], actor.userId);
    const parts = await versionParts(trx, botId, [...admitted, next]);
    const wanted = parts.get(next);
    if (!wanted) throw conflict("bot_not_published", "Esa versión no se puede comprobar");
    const blocked = updateBlockers(
      policy,
      admitted.flatMap((v) => parts.get(v) ?? []),
      wanted,
      await dbNow(trx),
    );
    if (blocked.length > 0) {
      const names = { code: "el código", chassis: "el chasis", weapons: "las armas", equipment: "el equipamiento" };
      throw conflict(
        "rules_frozen",
        `Este torneo no permite cambiar ahora ${blocked.map((c) => names[c]).join(", ")} de un bot inscrito`,
        { components: blocked },
      );
    }
    await trx("tournament_bot_versions").insert({
      tournament_id: t.id,
      team_id: team.id,
      bot_id: botId,
      version: next,
    });
    await addHistory(trx, {
      tournamentId: t.id,
      teamId: team.id,
      actorId: actor.userId,
      action: "version_added",
      detail: { botId, version: next },
    });
  });
  return teamView(db, actor, tournamentId, teamId);
}

// ------------------------------------------------------------------------ configuraciones del equipo

async function presetTeam(db: Db, actor: TeamActor, teamId: string, write: boolean): Promise<Row> {
  const team = isUuid(teamId) ? await db("teams").where({ id: teamId }).first() : undefined;
  const member = team && (await db("team_members").where({ team_id: team.id, user_id: actor.userId }).first("user_id"));
  if (!team || (!member && actor.rank < ROLE_RANK.admin)) throw lineupHidden();
  if (write && !managesTeam(actor, team)) throw forbidden("Solo el capitán del equipo puede hacer esto");
  return team;
}

export async function listPresets(db: Db, actor: TeamActor, teamId: string) {
  await auditRivalAccess(db, actor, teamId, "read");
  return presetsOf(db, await presetTeam(db, actor, teamId, false));
}

async function presetsOf(db: Db, team: Row) {
  const rows: Row[] = await db("team_lineup_presets").where({ team_id: team.id }).orderByRaw("lower(name)");
  return {
    items: rows.map((r) => ({
      id: r.id,
      name: r.name,
      mode: r.mode,
      mapId: r.map_id,
      side: r.side,
      starters: r.starters,
      reserves: r.reserves,
    })),
  };
}

/** Crea o sustituye la configuración con ese nombre. Guarda bots, no versiones: cada torneo admite las suyas. */
export async function savePreset(db: Db, actor: TeamActor, teamId: string, body: Row) {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length < 1 || name.length > 48) throw badRequest("El nombre debe tener entre 1 y 48 caracteres");
  const tag = (v: unknown, label: string): string | null => {
    if (v == null || v === "") return null;
    if (typeof v !== "string" || !/^[\w.-]{1,64}$/.test(v)) throw badRequest(`${label} no es válido`);
    return v;
  };
  const bots = (v: unknown, label: string): string[] => {
    if (!Array.isArray(v) || v.length > 16 || v.some((x) => typeof x !== "string" || !isUuid(x)))
      throw badRequest(`${label} debe ser una lista de bots`);
    return v.map((x) => canonicalUuid(x));
  };
  const starters = bots(body.starters, "starters");
  const reserves = bots(body.reserves ?? [], "reserves");
  const ids = [...starters, ...reserves];
  if (starters.length === 0 || new Set(ids).size !== ids.length)
    throw badRequest("Hace falta al menos un titular y ningún bot repetido");
  if (body.side != null && body.side !== "home" && body.side !== "away") throw badRequest("side no es válido");
  const row = {
    name,
    mode: tag(body.mode, "mode"),
    map_id: tag(body.mapId, "mapId"),
    side: body.side ?? null,
    starters: json(starters),
    reserves: json(reserves),
    updated_at: db.fn.now(),
  };
  await auditRivalAccess(db, actor, teamId, "write");
  const team = await presetTeam(db, actor, teamId, true);
  await db.transaction(async (trx) => {
    await trx("teams").where({ id: team.id }).forNoKeyUpdate().first("id");
    const own = await trx("bots").where({ team_id: team.id }).whereIn("id", ids).pluck("id");
    if (own.length !== ids.length) throw conflict("team_bot_not_member", "Algún bot no pertenece a este equipo");
    const mine = () => trx("team_lineup_presets").where({ team_id: team.id });
    if ((await mine().whereRaw("lower(name) = lower(?)", [name]).update(row)) > 0) return;
    if ((await mine().pluck("id")).length >= MAX_PRESETS)
      throw conflict("lineup_presets_limit", `Como máximo ${MAX_PRESETS} configuraciones por equipo`);
    await trx("team_lineup_presets").insert({ team_id: team.id, ...row });
  });
  return presetsOf(db, team);
}

export async function deletePreset(db: Db, actor: TeamActor, teamId: string, presetId: string): Promise<void> {
  await auditRivalAccess(db, actor, teamId, "write");
  const team = await presetTeam(db, actor, teamId, true);
  const gone = isUuid(presetId)
    ? await db("team_lineup_presets").where({ id: presetId, team_id: team.id }).delete()
    : 0;
  if (gone === 0) throw notFound();
}

// ------------------------------------------------------------------------ público

/**
 * Lo que ve cualquiera de un enfrentamiento: los plazos y, sólo cuando toca, quién juega. Antes no dice ni si alguien ha
 * preparado algo. Ni suplentes ni motivos de las sustituciones salen nunca por aquí.
 */
export async function readMatchLineups(db: Db, auth: Auth, tournamentId: string, matchId: string) {
  const t = await tournamentOr404(db, tournamentId);
  if (!isUuid(matchId)) throw notFound();
  await lockDueForReading(db, t);
  const w = await db("match_lineup_windows as w")
    .join("matches as m", "m.id", "w.match_id")
    .where({ "w.match_id": matchId, "w.tournament_id": t.id })
    .first("w.*", "m.pairing");
  const current = w && (await rosterPolicyOf(db, t.id));
  if (!current) throw notFound();
  const { reveal } = current.policy;
  const revealed = !!w.started_at || (reveal === "at_lock" && !!w.locked_at);
  const base = { matchId: w.match_id, startsAt: iso(w.starts_at), lockAt: iso(w.lock_at), reveal, revealed };
  if (!revealed) return { ...base, teams: [] };

  const teams: Row[] = await db("teams").whereIn("id", sidesOf(w)).select("id", "name");
  // Con la batalla empezada, quien juega de verdad (pudo haber una sustitución); antes, lo bloqueado.
  const played: Row[] = await db("battle_lineups as l")
    .join("battles as b", "b.id", "l.battle_id")
    .where({ "b.match_id": w.match_id })
    .orderBy("b.game_index", "desc")
    .select("l.team_id", "l.starters");
  const locked: Row[] = await db("team_lineups").where({ match_id: w.match_id, state: "locked" });
  const startersOf = (id: string): LineupSlot[] =>
    (played.find((r) => r.team_id === id) ?? locked.find((r) => r.team_id === id))?.starters ?? [];
  const ids = teams.flatMap((x) => startersOf(x.id).map((s) => s.bot.botId));
  const hidden = await hiddenBotIds(db, auth, ids, { tournamentId: t.id });
  const names = new Map<string, string>(
    (await db("bots").whereIn("id", ids).select("id", "name")).map((b: Row) => [b.id, b.name]),
  );
  return {
    ...base,
    teams: sidesOf(w).map((id) => ({
      teamId: id,
      name: teams.find((x) => x.id === id)?.name ?? null,
      starters: startersOf(id).map(({ slot, bot }) =>
        hidden.has(bot.botId)
          ? { slot, botId: null, name: PRIVATE_BOT_LABEL, version: null }
          : { slot, botId: bot.botId, name: names.get(bot.botId) ?? null, version: bot.version },
      ),
    })),
  };
}
