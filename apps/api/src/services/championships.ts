/**
 * v1x:A · Campeonatos: torneos ordenados de una misma temporada (docs/technical/championships.md). Aquí sólo está su
 * estructura y su ciclo; los puntos son del reglamento. Un torneo no necesita campeonato, y ninguna acción de aquí toca
 * sus batallas, su Elo ni la clasificación de la temporada.
 *
 * Un torneo que ya ha jugado ni entra, ni sale, ni cambia de puesto: el orden puede decidir cuánto vale.
 *
 * Cerrojos, siempre en este orden: el campeonato, sus torneos (por id) y la temporada. Es el de `setTournamentSeason`.
 */
import type { Knex } from "knex";
import type { Db } from "../db/connection.js";
import { badRequest, conflict } from "../errors.js";
import { audit } from "../audit.js";
import { isUuid } from "../params.js";
import { fail, openSeasonFor, renamed, seasonIdOf, seasonNotFound, type SeasonCtx } from "./seasons.js";
import {
  CHAMPIONSHIP_STATES,
  type Championship,
  type FrozenRules,
} from "../../../../packages/competition/contracts.js";

type Row = Record<string, any>;

export interface ChampionshipStage {
  tournamentId: string;
  name: string;
  state: string;
  stage: number;
}
export type ChampionshipView = Championship & { tournaments: ChampionshipStage[] };

const notFound = () => fail("championship_not_found", "Ese campeonato no existe");

/** Más torneos no caben en una temporada razonable, y acota la petición. */
const MAX_TOURNAMENTS = 100;

async function toJson(db: Db, rows: Row[]): Promise<ChampionshipView[]> {
  const stages = (await db("tournaments")
    .whereIn(
      "championship_id",
      rows.map((c) => c.id),
    )
    .orderBy("stage")
    .select("id", "name", "state", "stage", "championship_id")) as Row[];
  return rows.map((c) => ({
    id: c.id,
    seasonId: c.season_id,
    name: c.name,
    state: c.state,
    participantKind: c.participant_kind,
    template: c.template_id ? { templateId: c.template_id, version: c.template_version } : null,
    rules: (c.rules as FrozenRules | null) ?? null,
    version: c.version,
    tournaments: stages
      .filter((t) => t.championship_id === c.id)
      .map((t) => ({ tournamentId: t.id, name: t.name, state: t.state, stage: t.stage })),
  }));
}
const one = async (db: Db, c: Row) => (await toJson(db, [c]))[0];

/** Los borradores sólo los ve quien los prepara. */
export async function listChampionships(db: Db, o: { seasonId?: string; admin: boolean }) {
  const rows = (await db("championships")
    .modify((q) => {
      if (!o.admin) q.whereNot({ state: "draft" });
      if (o.seasonId) q.where({ season_id: o.seasonId });
    })
    .orderBy([{ column: "created_at", order: "desc" }, { column: "id" }])) as Row[];
  return { items: await toJson(db, rows) };
}

export async function getChampionship(db: Db, id: string, o: { admin: boolean }): Promise<ChampionshipView> {
  const c = isUuid(id) ? ((await db("championships").where({ id }).first()) as Row | undefined) : undefined;
  if (!c || (c.state === "draft" && !o.admin)) throw notFound();
  return one(db, c);
}

function nameOf(v: unknown): string {
  if (typeof v !== "string" || !v.trim() || v.trim().length > 64 || v.includes("\0"))
    throw badRequest("Escribe un nombre para el campeonato, de hasta 64 caracteres");
  return v.trim();
}
function participantKindOf(v: unknown): Championship["participantKind"] {
  if (v !== "bot" && v !== "team") throw badRequest("participantKind debe ser bot o team");
  return v;
}

export async function createChampionship(db: Db, ctx: SeasonCtx, body: Row): Promise<ChampionshipView> {
  const name = nameOf(body.name);
  const participantKind = participantKindOf(body.participantKind);
  return db.transaction(async (trx) => {
    const season = await openSeasonFor(trx, body.seasonId);
    const [c] = await trx("championships")
      .insert({ name, participant_kind: participantKind, season_id: season.id, created_by: ctx.actorId })
      .returning("*");
    await audit(trx, {
      ...ctx,
      action: "championship.created",
      target: `championship:${c.id}`,
      detail: { kind: participantKind, seasonId: season.id },
    });
    return one(trx, c);
  });
}

async function lock(trx: Knex.Transaction, id: string, version: unknown): Promise<Row> {
  const c = isUuid(id)
    ? ((await trx("championships").where({ id }).forUpdate().first()) as Row | undefined)
    : undefined;
  if (!c) throw notFound();
  if (!Number.isInteger(version)) throw badRequest("Falta version: la del campeonato que se leyó");
  if (c.version !== version)
    throw conflict("version_conflict", "El campeonato ha cambiado desde que lo abriste: vuelve a cargarlo");
  return c;
}
const assertOpen = (c: Row) => {
  if (c.state === "closed" || c.state === "cancelled")
    throw fail("championship_closed", `«${c.name}» está ${c.state === "closed" ? "cerrado" : "cancelado"}: no cambia`);
};
async function save(trx: Knex.Transaction, c: Row, patch: Row): Promise<Row> {
  const [u] = await trx("championships")
    .where({ id: c.id })
    .update({ ...patch, version: trx.raw("version + 1"), updated_at: trx.fn.now() })
    .returning("*");
  return u;
}

export async function renameChampionship(db: Db, ctx: SeasonCtx, id: string, body: Row): Promise<ChampionshipView> {
  const name = nameOf(body.name);
  return db.transaction(async (trx) => {
    const c = await lock(trx, id, body.version);
    assertOpen(c);
    const u = await save(trx, c, { name });
    await audit(trx, {
      ...ctx,
      action: "championship.updated",
      target: `championship:${id}`,
      detail: renamed(c.name, name),
    });
    return one(trx, u);
  });
}

/** Borrador → en juego → cerrado. Cancelar se puede desde los dos primeros: suelta los torneos que no han jugado. */
const NEXT: Record<string, string[]> = { draft: ["active", "cancelled"], active: ["closed", "cancelled"] };

export async function setChampionshipState(db: Db, ctx: SeasonCtx, id: string, body: Row): Promise<ChampionshipView> {
  const state = body.state;
  if (!(CHAMPIONSHIP_STATES as readonly unknown[]).includes(state) || state === "draft")
    throw badRequest("state debe ser active, closed o cancelled");
  return db.transaction(async (trx) => {
    const c = await lock(trx, id, body.version);
    assertOpen(c);
    if (!NEXT[c.state].includes(state))
      throw badRequest(
        state === "active" ? `«${c.name}» ya está en juego` : "Un borrador no se cierra: ábrelo antes o cancélalo",
      );
    const live = (await trx("tournaments")
      .where({ championship_id: id })
      .whereNotIn("state", ["finished", "cancelled"])
      .orderBy("stage")
      .select("id", "name", "state")) as Row[];
    if (state === "closed" && live.length > 0)
      throw fail("season_has_live_tournaments", `«${c.name}» tiene torneos sin terminar`, {
        blockers: live.map((t) => ({ kind: "tournament", id: t.id, name: t.name, state: t.state })),
      });
    if (state === "active") {
      if (!(await trx("tournaments").where({ championship_id: id }).first("id")))
        throw badRequest("Añade al menos un torneo antes de abrir el campeonato");
      await openSeasonFor(trx, c.season_id);
    }
    if (state === "cancelled") {
      const mine = await trx("tournaments").where({ championship_id: id }).orderBy("id").forUpdate().pluck("id");
      await trx("tournaments")
        .whereIn("id", mine)
        .whereNotExists(trx("battles").whereRaw("battles.tournament_id = tournaments.id").select(trx.raw("1")))
        .update({ championship_id: null, stage: null });
    }
    const u = await save(trx, c, { state });
    await audit(trx, {
      ...ctx,
      action: "championship.state_changed",
      target: `championship:${id}`,
      detail: { from: c.state, to: state },
    });
    return one(trx, u);
  });
}

/** Pone la lista entera, en orden: lo que no esté en ella, sale. */
export async function setChampionshipTournaments(
  db: Db,
  ctx: SeasonCtx,
  id: string,
  body: Row,
): Promise<ChampionshipView> {
  const ids = body.tournamentIds as string[];
  if (!Array.isArray(ids) || ids.length > MAX_TOURNAMENTS || !ids.every((x) => typeof x === "string" && isUuid(x)))
    throw badRequest(`tournamentIds debe ser una lista de hasta ${MAX_TOURNAMENTS} torneos, en orden`);
  if (new Set(ids).size !== ids.length) throw badRequest("Un torneo no puede estar dos veces en el campeonato");
  return db.transaction(async (trx) => {
    const c = await lock(trx, id, body.version);
    assertOpen(c);
    const rows = (await trx("tournaments")
      .whereIn("id", ids)
      .orWhere({ championship_id: id })
      .orderBy("id")
      .forUpdate()) as Row[];
    await openSeasonFor(trx, c.season_id);
    const byId = new Map(rows.map((t) => [t.id as string, t]));
    if (ids.some((x) => !byId.has(x))) throw badRequest("Alguno de esos torneos no existe");

    const stageOf = new Map(ids.map((x, i) => [x, i + 1]));
    const moved = rows.filter((t) => t.championship_id !== id || t.stage !== (stageOf.get(t.id) ?? null));
    for (const t of moved.filter((x) => x.championship_id !== id)) {
      if (t.championship_id) throw badRequest(`«${t.name}» ya es de otro campeonato`);
      if (t.season_id !== c.season_id) throw badRequest(`«${t.name}» es de otra temporada`);
      if (t.purpose !== "official")
        throw badRequest(`«${t.name}» es amistoso o de prueba: no puede contar en un campeonato`);
      if ((t.format === "teams") !== (c.participant_kind === "team"))
        throw badRequest(
          c.participant_kind === "team"
            ? `«${t.name}» no es un torneo por equipos`
            : `«${t.name}» es un torneo por equipos, y el campeonato es de bots`,
        );
      if (t.state === "cancelled") throw badRequest(`«${t.name}» está cancelado`);
    }
    const played = (await trx("battles")
      .whereIn(
        "tournament_id",
        moved.map((t) => t.id),
      )
      .first("tournament_id")) as Row | undefined;
    if (played)
      throw fail(
        "tournament_season_locked",
        `«${byId.get(played.tournament_id)!.name}» ya ha jugado: no puede entrar, salir ni cambiar de orden`,
      );

    // En dos pasos: el puesto es único dentro del campeonato y dos torneos pueden intercambiarlo.
    await trx("tournaments")
      .whereIn(
        "id",
        moved.map((t) => t.id),
      )
      .update({ championship_id: null, stage: null });
    for (const t of moved) {
      const stage = stageOf.get(t.id);
      if (stage) await trx("tournaments").where({ id: t.id }).update({ championship_id: id, stage });
    }
    const u = await save(trx, c, {});
    await audit(trx, {
      ...ctx,
      action: "championship.tournaments_changed",
      target: `championship:${id}`,
      detail: { count: ids.length },
    });
    return one(trx, u);
  });
}

/** Comprueba el filtro de la lista: una temporada que no existe no es una lista vacía. */
export async function assertSeasonExists(db: Db, id: string): Promise<void> {
  if (
    !(await db("seasons")
      .where({ id: seasonIdOf(id) })
      .first("id"))
  )
    throw seasonNotFound();
}
