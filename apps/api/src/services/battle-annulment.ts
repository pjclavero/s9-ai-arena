/**
 * v1x:A · «Anular resultado» de una batalla oficial terminada (docs/technical/champion-review.md). Aquí se marca la
 * batalla y se revisa al campeón (`annulBattleInTrx`, tournament-worker); el Elo lo devuelve el worker, en el trabajo que
 * se encola en la misma transacción. Hasta que lo haga, la temporada no se puede cerrar.
 *
 * La vista previa ANULA DE VERDAD dentro de una transacción y la deshace: las tablas y el campeón que enseña son los que
 * quedarán, no una cuenta aparte que pueda equivocarse.
 */
import type { Knex } from "knex";
import type { Db } from "../db/connection.js";
import { conflict, notFound } from "../errors.js";
import { audit } from "../audit.js";
import { isUuid } from "../params.js";
import type { Pairing } from "../../../tournament-worker/src/formats.js";
import { enqueueJob } from "../../../tournament-worker/src/queue.js";
import type { ChampionStatus, Decision } from "../../../tournament-worker/src/champion.js";
import { frozenRules, tableWithRules } from "../../../tournament-worker/src/frozen-rules.js";
import { countedMatch, lockTournament, pairingOf, tournamentChampion } from "../../../tournament-worker/src/results.js";
import { annulBattleInTrx } from "../../../tournament-worker/src/standings.js";
import { championshipPoints } from "./championships.js";
import { reasonOf, type SeasonCtx } from "./seasons.js";
import { requirePhrase } from "./admin-battle-queue.js";

type Row = Record<string, any>;
type Auth = Parameters<typeof championshipPoints>[1];

export interface Named {
  id: string;
  name: string;
}
interface TableLine extends Named {
  rank: number;
  total: number;
}
/** Una fila que cambia: cómo está y cómo quedará. */
export interface TableChange extends Named {
  before: { rank: number; total: number };
  after: { rank: number; total: number };
}
export interface RatingReturn {
  scope: "bot" | "bot_version" | "team";
  name: string;
  from: number;
  to: number;
}
export interface AnnulmentPlan {
  battleId: string;
  tournament: Named & { state: string };
  /** Vacío: no había movido ningún Elo, y ya no lo moverá. */
  ratings: RatingReturn[];
  table: TableChange[];
  /** Sólo con el torneo terminado. `status` es el estado en que queda. */
  champion: { current: Named | null; computed: Named | null; status: ChampionStatus } | null;
  championship: (Named & { state: string; changes: TableChange[] }) | null;
  /** Cruces que salieron de este resultado. No se rehacen. */
  laterMatches: { id: string; round: number; home: string; away: string; played: boolean }[];
  confirmPhrase: string;
}

export const annulPhrase = (battleId: string) => `ANULAR RESULTADO ${battleId.slice(0, 8)}`;

/** Nombres de bots o equipos, tal cual: esto sólo lo ve un administrador. */
export async function namesOf(db: Db, teams: boolean, ids: readonly (string | null)[]): Promise<(id: string) => Named> {
  const wanted = [...new Set(ids.filter((x): x is string => x !== null))];
  const rows = await db(teams ? "teams" : "bots")
    .whereIn("id", wanted)
    .select("id", "name");
  const names = new Map(rows.map((x: Row) => [x.id as string, x.name as string]));
  return (id) => ({ id, name: names.get(id) ?? "Sin nombre" });
}

function changes(before: TableLine[], after: TableLine[]): TableChange[] {
  const was = new Map(before.map((r) => [r.id, r]));
  return after.flatMap(({ id, name, rank, total }) => {
    const old = was.get(id) ?? { rank: 0, total: 0 };
    return old.rank === rank && old.total === total
      ? []
      : [{ id, name, before: { rank: old.rank, total: old.total }, after: { rank, total } }];
  });
}

async function tableOf(trx: Db, t: Row): Promise<TableLine[]> {
  const rows = await tableWithRules(trx, t as never, await frozenRules(trx, t.id));
  const name = await namesOf(
    trx,
    t.format === "teams",
    rows.map((r) => r.id),
  );
  return rows.map((r, i) => ({ ...name(r.id), rank: i + 1, total: r.points }));
}

/** Lo que se va a devolver: los apuntes vigentes de la batalla en los tres Elo. */
async function ratingsToReturn(trx: Db, battleId: string): Promise<RatingReturn[]> {
  const bots = await trx("rating_events as e")
    .join("ratings as r", function () {
      this.on("r.bot_id", "e.bot_id").on("r.season_id", "e.season_id").on("r.mode", "e.mode");
    })
    .join("bots", "bots.id", "e.bot_id")
    .where({ "e.battle_id": battleId, "e.reverted": false })
    .orderBy("bots.name")
    .select("bots.name", "r.rating", "e.delta");
  const scoped = await trx("scoped_rating_events as e")
    .join("scoped_ratings as r", function () {
      this.on("r.scope", "e.scope")
        .on("r.subject_id", "e.subject_id")
        .on("r.season_id", "e.season_id")
        .on("r.mode", "e.mode");
    })
    .leftJoin("bots", "bots.id", "e.bot_id")
    .leftJoin("teams", "teams.id", "e.team_id")
    .where({ "e.battle_id": battleId, "e.reverted": false })
    .orderBy([{ column: "e.scope" }, { column: "bots.name" }, { column: "teams.name" }])
    .select("e.scope", "bots.name as bot", "e.bot_version", "teams.name as team", "r.rating", "e.delta");
  const line = (scope: RatingReturn["scope"], name: string, r: Row): RatingReturn => ({
    scope,
    name,
    from: Number(r.rating),
    to: Number(r.rating) - Number(r.delta),
  });
  return [
    ...bots.map((r: Row) => line("bot", r.name, r)),
    ...scoped.map((r: Row) =>
      r.scope === "team" ? line("team", r.team, r) : line("bot_version", `${r.bot} v${r.bot_version}`, r),
    ),
  ];
}

/**
 * Cruces que se emparejaron a partir de este enfrentamiento: en un suizo, los de las rondas siguientes; en una
 * eliminatoria, los de sus dos participantes cuyas batallas nacieron después. Ninguno si el ganador no cambia.
 */
async function laterMatches(trx: Db, t: Row, battle: Row): Promise<AnnulmentPlan["laterMatches"]> {
  const bracket = t.format === "single_elimination" || t.format === "double_elimination";
  if (!battle.match_id || (!bracket && t.format !== "swiss")) return [];
  const teams = t.format === "teams";
  const m = await trx("matches").where({ id: battle.match_id }).first();
  if (m.state !== "finished" && m.state !== "failed") return [];
  const p = pairingOf(m);
  const games = (await trx("battles").where({ match_id: m.id })) as Row[];
  const counted = (list: Row[]) => {
    const c = countedMatch(m, p, list, teams);
    return `${c.noResult}|${c.winner}`;
  };
  const before = games.map((g) => (g.id === battle.id ? { ...g, reverted_at: null } : g));
  if (counted(before) === counted(games)) return [];
  const born = new Map(
    (
      await trx("battles").where({ tournament_id: t.id }).groupBy("match_id").select("match_id").min("created_at as at")
    ).map((r: Row) => [r.match_id as string, new Date(r.at).getTime()]),
  );
  const after = (await trx("matches").where({ tournament_id: t.id }).orderBy(["round", "slot"])) as Row[];
  const later = after
    .map((x) => ({ x, q: pairingOf(x as never) as Pairing }))
    .filter(({ x, q }) => {
      if (x.id === m.id || !q.home || !q.away) return false;
      if (!bracket) return x.round > m.round;
      const mine = [q.home, q.away].some((id) => id === p.home || id === p.away);
      return mine && (born.get(x.id) ?? 0) > born.get(m.id)!;
    });
  const name = await namesOf(
    trx,
    teams,
    later.flatMap(({ q }) => [q.home, q.away]),
  );
  return later.map(({ x, q }) => ({
    id: x.id,
    round: x.round,
    home: name(q.home!).name,
    away: name(q.away!).name,
    played: x.state === "finished" || x.state === "failed",
  }));
}

const notAnnullable = () =>
  conflict(
    "battle_not_annullable",
    "Sólo se anula una batalla oficial de un torneo, terminada y con resultado: ésta no cuenta en ningún sitio",
  );

async function annul(trx: Knex.Transaction, battleId: string, by: Decision) {
  const { outcome, championStatus } = await annulBattleInTrx(trx, battleId, by);
  if (outcome === "already_reverted") throw conflict("battle_already_annulled", "Ese resultado ya está anulado");
  if (outcome === "season_closed")
    throw conflict("season_closed", "La temporada de esa batalla está cerrada: sus resultados ya no cambian");
  if (outcome === "nothing_to_revert") throw notAnnullable();
  return championStatus;
}

async function battleRow(db: Db, id: string): Promise<Row> {
  const b = isUuid(id) ? await db("battles").where({ id }).first() : undefined;
  if (!b) throw notFound();
  if (!b.tournament_id) throw notAnnullable();
  return b;
}

class Undo extends Error {
  constructor(readonly plan: AnnulmentPlan) {
    super("vista previa");
  }
}

export async function previewAnnulment(db: Db, auth: Auth, battleId: string): Promise<AnnulmentPlan> {
  const b = await battleRow(db, battleId);
  try {
    return await db.transaction(async (trx): Promise<never> => {
      // El mismo cerrojo que toma la anulación: entre el antes y el después no se cuela otra.
      await lockTournament(trx, b.tournament_id);
      const t = (await trx("tournaments").where({ id: b.tournament_id }).first()) as Row;
      const snapshot = async () => ({
        table: await tableOf(trx, t),
        championship: await championshipPoints(trx, auth, t as never),
      });
      const ratings = await ratingsToReturn(trx, b.id);
      const before = await snapshot();
      const status = await annul(trx, b.id, { actorId: null, reason: "vista previa" });
      const after = await snapshot();
      let champion: AnnulmentPlan["champion"] = null;
      if (status) {
        const row = (await trx("tournaments").where({ id: t.id }).first()) as Row;
        const { stored, computed } = await tournamentChampion(trx, row as never);
        const name = await namesOf(trx, t.format === "teams", [stored, computed]);
        // Por equipos puede no estar guardado (antes de la 040): si no cambia, es el que sale.
        const current = stored ?? computed;
        champion = { current: current && name(current), computed: computed && name(computed), status };
      }
      throw new Undo({
        battleId: b.id,
        tournament: { id: t.id, name: t.name, state: t.state },
        ratings,
        table: changes(before.table, after.table),
        champion,
        championship: after.championship && {
          id: after.championship.id,
          name: after.championship.name,
          state: after.championship.state,
          changes: changes(before.championship!.rows, after.championship.rows),
        },
        laterMatches: await laterMatches(trx, t, b),
        confirmPhrase: annulPhrase(b.id),
      });
    });
  } catch (e) {
    if (e instanceof Undo) return e.plan;
    throw e;
  }
}

/** Anula. De dos a la vez sólo vale una; la segunda recibe 409 y no cambia nada. */
export async function annulBattle(db: Db, ctx: SeasonCtx, battleId: string, body: Row) {
  const b = await battleRow(db, battleId);
  const reason = reasonOf(body.reason);
  requirePhrase(body.confirmPhrase, annulPhrase(b.id));
  const championStatus = await db.transaction(async (trx) => {
    const status = await annul(trx, b.id, { actorId: ctx.actorId, reason });
    await audit(trx, {
      ...ctx,
      action: "battle.annulled",
      target: `battle:${b.id}`,
      detail: { reason, tournamentId: b.tournament_id },
    });
    await enqueueJob(
      trx,
      "update_standings",
      { tournamentId: b.tournament_id, battleId: b.id },
      { dedupeKey: `update_standings:${b.id}:annulled` },
    );
    return status;
  });
  return { battleId: b.id as string, annulled: true as const, championStatus };
}
