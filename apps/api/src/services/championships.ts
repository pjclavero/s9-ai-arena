/**
 * v1x:A · Campeonatos: torneos ordenados de una misma temporada (docs/technical/championships.md). Aquí sólo está su
 * estructura, su ciclo y con qué reglas suma; las cuentas son del reglamento (competition-scoring.md). Un torneo no necesita campeonato, y ninguna acción de aquí toca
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
import { ROLE_RANK } from "../openapi.js";
import { PRIVATE_BOT_LABEL, hiddenBotIds } from "../battle-access.js";
import { V1_RULES } from "../../../../packages/competition/templates.js";
import { buildFrozenRules, championshipTable, verifyFrozenRules } from "../../../tournament-worker/src/frozen-rules.js";
import { championshipTemplate, pointsRowToJson, type Actor } from "./rule-templates.js";
import { fail, openSeasonFor, renamed, type SeasonCtx } from "./seasons.js";
import {
  CHAMPIONSHIP_STATES,
  type Championship,
  type FrozenRules,
  type ScoringRules,
  type Season,
  type TournamentPurpose,
} from "../../../../packages/competition/contracts.js";

type Row = Record<string, any>;

export interface ChampionshipStage {
  tournamentId: string;
  name: string;
  state: string;
  stage: number;
}
export type ChampionshipView = Championship & {
  /** `test`: no es oficial y no sale en la lista pública. */
  seasonKind: Season["kind"];
  /** Para enseñarla: las plantillas sólo las lee quien organiza. */
  templateName: string | null;
  tournaments: ChampionshipStage[];
  /** Sólo para un administrador y con el campeonato cerrado: batallas anuladas después, que han podido mover su tabla. */
  annulledAfterClose?: { battleId: string; tournamentId: string; at: string }[];
};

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
  const names = new Map(
    (
      await db("rule_templates")
        .whereIn("id", rows.map((c) => c.template_id).filter(Boolean))
        .select("id", "name")
    ).map((t) => [t.id, t.name as string]),
  );
  const kinds = new Map(
    (
      await db("seasons")
        .whereIn(
          "id",
          rows.map((c) => c.season_id),
        )
        .select("id", "kind")
    ).map((s) => [s.id, s.kind as Season["kind"]]),
  );
  return rows.map((c) => ({
    id: c.id,
    seasonId: c.season_id,
    seasonKind: kinds.get(c.season_id)!,
    name: c.name,
    state: c.state,
    participantKind: c.participant_kind,
    template: templateOf(c),
    templateName: names.get(c.template_id) ?? null,
    rules: (c.rules as FrozenRules | null) ?? null,
    version: c.version,
    tournaments: stages
      .filter((t) => t.championship_id === c.id)
      .map((t) => ({ tournamentId: t.id, name: t.name, state: t.state, stage: t.stage })),
  }));
}

/** Un campeonato cerrado ya no cambia: su `updated_at` es la hora del cierre. */
async function withLateAnnulments(db: Db, views: ChampionshipView[]): Promise<ChampionshipView[]> {
  const rows = (await db("battles as b")
    .join("tournaments as t", "t.id", "b.tournament_id")
    .join("championships as c", "c.id", "t.championship_id")
    .where("c.state", "closed")
    .whereIn(
      "c.id",
      views.map((v) => v.id),
    )
    .whereRaw("b.reverted_at > c.updated_at")
    .orderBy("b.reverted_at")
    .select("b.id", "b.tournament_id", "b.reverted_at", "c.id as championship")) as Row[];
  return views.map((v) =>
    v.state !== "closed"
      ? v
      : {
          ...v,
          annulledAfterClose: rows
            .filter((r) => r.championship === v.id)
            .map((r) => ({ battleId: r.id, tournamentId: r.tournament_id, at: (r.reverted_at as Date).toISOString() })),
        },
  );
}
const one = async (db: Db, c: Row) => (await toJson(db, [c]))[0];

/**
 * Los borradores sólo los ve quien los prepara. Los de una temporada de pruebas, quien organiza, como la propia temporada;
 * a los demás no se les listan, aunque su ficha se abre con el enlace.
 */
export async function listChampionships(db: Db, o: { seasonId?: string; rank: number }) {
  const rows = (await db("championships")
    .modify((q) => {
      if (o.rank < ROLE_RANK.admin) q.whereNot({ state: "draft" });
      if (o.rank < ROLE_RANK.organizer) q.whereIn("season_id", db("seasons").where({ kind: "official" }).select("id"));
      if (o.seasonId) q.where({ season_id: o.seasonId });
    })
    .orderBy([{ column: "created_at", order: "desc" }, { column: "id" }])) as Row[];
  const items = await toJson(db, rows);
  return { items: o.rank < ROLE_RANK.admin ? items : await withLateAnnulments(db, items) };
}

export async function getChampionship(db: Db, id: string, o: { admin: boolean }): Promise<ChampionshipView> {
  const view = await one(db, await visible(db, id, o));
  return o.admin ? (await withLateAnnulments(db, [view]))[0] : view;
}
async function visible(db: Db, id: string, o: { admin: boolean }): Promise<Row> {
  const c = isUuid(id) ? ((await db("championships").where({ id }).first()) as Row | undefined) : undefined;
  if (!c || (c.state === "draft" && !o.admin)) throw notFound();
  return c;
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
    const season = await openSeasonFor(trx, body.seasonId, ROLE_RANK.admin);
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

const templateOf = (c: Row) =>
  c.template_id ? { templateId: c.template_id as string, version: c.template_version as number } : null;

/** Con qué reglas suma: la copia congelada al abrirlo o, en un borrador, su plantilla. Sin plantilla, las de la V1. */
async function scoringOf(db: Db, c: Row): Promise<ScoringRules> {
  if (c.rules) return verifyFrozenRules(c.rules as FrozenRules, `el campeonato ${c.id}`).scoring;
  if (!c.template_id) return V1_RULES;
  const v = await db("rule_template_versions")
    .where({ template_id: c.template_id, version: c.template_version })
    .first("scoring");
  return v.scoring as ScoringRules;
}

/** Elige la plantilla (`templateId: null` = las de siempre). Sólo en un borrador: al abrirlo se congelan. */
export async function setChampionshipRules(
  db: Db,
  ctx: SeasonCtx,
  actor: Actor,
  id: string,
  body: Row,
): Promise<ChampionshipView> {
  return db.transaction(async (trx) => {
    const c = await lock(trx, id, body.version);
    assertOpen(c);
    if (c.state !== "draft")
      throw fail("rules_frozen", "Las reglas quedaron fijadas al abrir el campeonato: ya no cambian");
    const t = body.templateId === null ? null : await championshipTemplate(trx, actor, body);
    const u = await save(trx, c, { template_id: t?.templateId ?? null, template_version: t?.version ?? null });
    await audit(trx, {
      ...ctx,
      action: "championship.rules_changed",
      target: `championship:${id}`,
      detail: { template: t },
    });
    return one(trx, u);
  });
}

/**
 * Clasificación explicada del campeonato: qué aportó cada torneo, qué se descartó y qué decidió cada empate. Un bot que
 * quien pregunta no puede identificar sale como «Bot privado» y sin su cuenta: con el puesto de cada torneo bastaría para
 * reconocerlo. No vale que uno de los torneos se emita: la fila los junta todos.
 */
export async function getChampionshipTable(
  db: Db,
  auth: Parameters<typeof hiddenBotIds>[1],
  id: string,
  o: { admin: boolean },
) {
  const c = await visible(db, id, o);
  const tournaments = (await db("tournaments")
    .where({ championship_id: id })
    .orderBy("stage")
    .select("id", "name", "format", "state", "purpose", "stage")) as {
    id: string;
    name: string;
    format: string;
    state: string;
    purpose: TournamentPurpose;
    stage: number;
  }[];
  const scoring = await scoringOf(db, c);
  const table = await championshipTable(db, tournaments, scoring);
  const ids = table.rows.map((r) => (r.participant.kind === "team" ? r.participant.teamId : r.participant.botId));
  const teams = c.participant_kind === "team";
  const names = new Map(
    (
      await db(teams ? "teams" : "bots")
        .whereIn("id", ids)
        .select("id", "name")
    ).map((x) => [x.id, x.name as string]),
  );
  const hidden = teams ? new Set<string>() : await hiddenBotIds(db, auth, ids);
  const who = (x: string) =>
    hidden.has(x) ? { id: null, name: PRIVATE_BOT_LABEL } : { id: x, name: names.get(x) ?? "Sin nombre" };
  const state = new Map(tournaments.map((t) => [t.id, t.state]));
  return {
    state: c.state as Championship["state"],
    unit: c.participant_kind as Championship["participantKind"],
    frozen: c.rules !== null,
    scoring,
    rows: table.rows.map((r) => {
      const row = pointsRowToJson(r, who);
      return row.participantId === null ? { ...row, contributions: [], tiebreak: null } : row;
    }),
    skipped: table.skipped.map((s) => ({ ...s, state: state.get(s.tournamentId)! })),
    battlesWithoutStats: table.battlesWithoutStats,
  };
}

/** Lo que aporta hoy un torneo a su campeonato, en orden. `null`: no está en ninguno. Para las vistas previas de un admin. */
export async function championshipPoints(
  db: Db,
  auth: Parameters<typeof hiddenBotIds>[1],
  tournament: { id: string; championship_id: string | null },
) {
  if (!tournament.championship_id) return null;
  const c = (await db("championships").where({ id: tournament.championship_id }).first()) as Row;
  const { rows } = await getChampionshipTable(db, auth, c.id, { admin: true });
  return {
    id: c.id as string,
    name: c.name as string,
    state: c.state as Championship["state"],
    rows: rows.map((r) => {
      const mine = r.contributions.find((x) => x.ref === tournament.id);
      return {
        id: r.participantId!,
        name: r.name,
        rank: r.rank,
        total: r.total,
        /** Lo que le da este torneo; 0 también si se descarta. */
        fromTournament: mine?.counted ? mine.multiplied : 0,
      };
    }),
  };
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
    const patch: Row = { state };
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
      patch.rules = JSON.stringify(buildFrozenRules(templateOf(c), await scoringOf(trx, c)));
    }
    if (state === "cancelled") {
      const mine = await trx("tournaments").where({ championship_id: id }).orderBy("id").forUpdate().pluck("id");
      await trx("tournaments")
        .whereIn("id", mine)
        .whereNotExists(trx("battles").whereRaw("battles.tournament_id = tournaments.id").select(trx.raw("1")))
        .update({ championship_id: null, stage: null });
    }
    const u = await save(trx, c, patch);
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
