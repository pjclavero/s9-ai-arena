/**
 * v1x:A · Ratificar o rectificar al campeón de un torneo terminado (docs/technical/champion-review.md). Sólo cambia quién
 * consta como campeón: ni puntos, ni Elo, ni clasificación. Por eso vale también con la temporada cerrada.
 */
import type { Db } from "../db/connection.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { audit } from "../audit.js";
import { isUuid } from "../params.js";
import { PRIVATE_BOT_LABEL, hiddenBotIds } from "../battle-access.js";
import { championColumn, type ChampionStatus } from "../../../tournament-worker/src/champion.js";
import { loadCompetitors } from "../../../tournament-worker/src/match-outcomes.js";
import { lockTournament, tournamentChampion } from "../../../tournament-worker/src/results.js";
import { namesOf } from "./battle-annulment.js";
import { championshipPoints } from "./championships.js";
import { reasonOf, type SeasonCtx } from "./seasons.js";
import { requirePhrase } from "./admin-battle-queue.js";

type Row = Record<string, any>;
type Auth = Parameters<typeof hiddenBotIds>[1];

export const DECISIONS = ["ratify", "rectify"] as const;
type DecisionKind = (typeof DECISIONS)[number];
const VERB: Record<DecisionKind, string> = { ratify: "RATIFICAR", rectify: "RECTIFICAR" };
export const championPhrase = (d: DecisionKind, tournamentId: string) =>
  `${VERB[d]} CAMPEÓN ${tournamentId.slice(0, 8)}`;

const participantsOf = async (db: Db, t: Row): Promise<string[]> =>
  (await loadCompetitors(db, t as never)).map((c) => (c.ref.kind === "team" ? c.ref.teamId : c.ref.botId));

async function tournamentRow(db: Db, id: string, lock = false): Promise<Row> {
  const t = isUuid(id)
    ? await db("tournaments")
        .where({ id })
        .modify((q) => {
          if (lock) q.forUpdate();
        })
        .first()
    : undefined;
  if (!t) throw notFound();
  return t;
}

/** Cuántos pasos lleva: quien decide manda el que leyó, y si entre medias hubo otro, 409. */
const versionOf = async (db: Db, tournamentId: string): Promise<number> =>
  Number((await db("tournament_champion_events").where({ tournament_id: tournamentId }).count("id as n").first())!.n);

/** Para el público: el estado y el nombre, sin motivo ni quién lo decidió. `null` mientras sea firme. */
export async function publicChampion(db: Db, auth: Auth, t: Row) {
  if (t.champion_status === "firm") return null;
  const teams = t.format === "teams";
  const id = t[championColumn(t.format)] as string | null;
  if (!id) return null;
  const hidden = !teams && (await hiddenBotIds(db, auth, [id], { tournamentId: t.id })).has(id);
  return {
    status: t.champion_status as Exclude<ChampionStatus, "firm">,
    champion: hidden ? { id: null, name: PRIVATE_BOT_LABEL } : (await namesOf(db, teams, [id]))(id),
  };
}

export async function championReview(db: Db, auth: Auth, tournamentId: string) {
  const t = await tournamentRow(db, tournamentId);
  const { stored, computed } = await tournamentChampion(db, t as never);
  const events = (await db("tournament_champion_events as e")
    .leftJoin("users", "users.id", "e.actor_id")
    .where({ tournament_id: t.id })
    .orderBy("e.id", "desc")
    .select("e.*", "users.display_name as actor")) as Row[];
  const participants = t.state === "finished" ? await participantsOf(db, t) : [];
  const name = await namesOf(db, t.format === "teams", [
    stored,
    computed,
    ...participants,
    ...events.flatMap((e) => [e.previous_id, e.champion_id, e.computed_id]),
  ]);
  const named = (id: string | null) => (id === null ? null : name(id));
  const season = await db("seasons").where({ id: t.season_id }).first("state");
  return {
    tournament: { id: t.id as string, name: t.name as string, state: t.state as string },
    status: t.champion_status as ChampionStatus,
    version: events.length,
    champion: named(stored),
    /** El que sale hoy de los resultados, sin las batallas anuladas. */
    computed: named(computed),
    participants: participants.map(name),
    canRatify: t.champion_status === "provisional",
    canRectify: t.champion_status !== "firm",
    seasonClosed: season?.state === "closed",
    championship: await championshipPoints(db, auth, t as never),
    history: events.map((e) => ({
      id: String(e.id),
      status: e.status as Exclude<ChampionStatus, "firm">,
      at: (e.at as Date).toISOString(),
      by: (e.actor as string | null) ?? null,
      reason: e.reason as string,
      battleId: e.battle_id as string | null,
      previous: name(e.previous_id),
      champion: name(e.champion_id),
      computed: named(e.computed_id),
    })),
    confirmPhrases: { ratify: championPhrase("ratify", t.id), rectify: championPhrase("rectify", t.id) },
  };
}

export async function decideChampion(db: Db, ctx: SeasonCtx, auth: Auth, tournamentId: string, body: Row) {
  const decision = body.decision as DecisionKind;
  if (!DECISIONS.includes(decision)) throw badRequest("decision debe ser ratify o rectify");
  const reason = reasonOf(body.reason);
  await db.transaction(async (trx) => {
    const { id } = await tournamentRow(trx, tournamentId);
    await lockTournament(trx, id); // el mismo orden que la anulación
    const t = await tournamentRow(trx, id, true);
    requirePhrase(body.confirmPhrase, championPhrase(decision, id));
    if (!Number.isInteger(body.version)) throw badRequest("Falta version: la de la revisión que se leyó");
    if ((await versionOf(trx, id)) !== body.version)
      throw conflict("version_conflict", "El campeón ha cambiado desde que abriste la revisión: vuelve a cargarla");
    if (t.champion_status === "firm")
      throw conflict("champion_not_in_doubt", "El campeón de ese torneo es firme: no hay nada que decidir");
    if (decision === "ratify" && t.champion_status !== "provisional")
      throw conflict("champion_not_in_doubt", "El campeón ya está decidido: sólo se puede rectificar");
    const column = championColumn(t.format);
    const last = await trx("tournament_champion_events").where({ tournament_id: id }).orderBy("id", "desc").first();
    const previous = last.champion_id as string;
    if (decision === "ratify" && !t[column])
      throw conflict("champion_not_in_doubt", "Ese equipo ya no existe: elige a otro participante");
    const champion = decision === "ratify" ? previous : body.championId;
    if (decision === "rectify") {
      if (!(await participantsOf(trx, t)).includes(champion))
        throw badRequest("El campeón tiene que ser un participante de ese torneo");
      if (champion === previous) throw badRequest("Ése ya es el campeón: para dejarlo, ratifícalo");
    }
    const { computed } = await tournamentChampion(trx, t as never);
    const status = decision === "ratify" ? "ratified" : "rectified";
    await trx("tournaments")
      .where({ id })
      .update({ champion_status: status, [column]: champion });
    await trx("tournament_champion_events").insert({
      tournament_id: id,
      status,
      previous_id: previous,
      champion_id: champion,
      computed_id: computed,
      reason,
      actor_id: ctx.actorId,
    });
    const name = await namesOf(trx, t.format === "teams", [previous, champion]);
    await audit(trx, {
      ...ctx,
      action: `tournament.champion_${status}`,
      target: `tournament:${id}`,
      detail: { reason, previousName: name(previous).name, newName: name(champion).name },
    });
  });
  return championReview(db, auth, tournamentId);
}
