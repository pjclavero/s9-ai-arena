/**
 * v1x · Lectura de los tres Elo: listas ordenadas por Elo e historial de un sujeto. Nada de esto son puntos deportivos:
 * ésos siguen en `standings`. Un bot que quien pregunta no puede identificar sale como «Bot privado», igual que en la
 * clasificación, también entre los integrantes de un equipo.
 */
import type { RatingProfile, RatingScope } from "../../../../packages/competition/contracts.js";
import { ladderStatus, type LadderStatus } from "../../../tournament-worker/src/rating-scopes.js";
import { ratingHistory, INITIAL_RATING } from "../../../tournament-worker/src/ratings.js";
import { compareSeasonRatings } from "../../../tournament-worker/src/rating-compare.js";
import { ratingProfile } from "../../../tournament-worker/src/scoped-ratings.js";
import { PRIVATE_BOT_LABEL, hiddenBotIds } from "../battle-access.js";
import type { Db } from "../db/connection.js";
import { notFound } from "../errors.js";

type Auth = Parameters<typeof hiddenBotIds>[1];
export interface RatingQuery {
  scope: RatingScope;
  /** `null`: se pide la vigente y no hay ninguna oficial abierta. */
  seasonId: string | null;
  mode: string;
}
/** Filas que se devuelven; `total` dice cuántas hay. */
export const LADDER_ROWS = 200;

interface LadderRow {
  rank: number | null;
  subjectId: string | null;
  name: string;
  botId: string | null;
  version: number | null;
  rating: number;
  wins: number;
  losses: number;
  draws: number;
  status: LadderStatus;
}

const publicProfile = (p: RatingProfile | null) =>
  p && {
    name: p.name,
    initial: p.initial,
    k: p.k,
    modes: p.modes,
    teamSizes: p.teamSizes,
    minBattles: p.minBattles,
    inactivityDays: p.inactivityDays,
  };

/** Última batalla que cuenta de cada sujeto. */
const LAST_BATTLE = `(SELECT max(b.finished_at) FROM scoped_rating_events e JOIN battles b ON b.id = e.battle_id
  WHERE e.scope = s.scope AND e.subject_id = s.subject_id AND e.season_id = s.season_id AND e.mode = s.mode
    AND NOT e.reverted) AS last_battle_at`;

export async function listRatings(db: Db, auth: Auth, q: RatingQuery, now = new Date()) {
  if (q.seasonId === null) return { ...q, profile: null, total: 0, rows: [] };
  const where = { season_id: q.seasonId, mode: q.mode };
  const profile = q.scope === "bot" ? null : await ratingProfile(db, q.seasonId);
  const rows =
    q.scope === "bot"
      ? await db("ratings as s")
          .join("bots as n", "n.id", "s.bot_id")
          .where(where)
          .select("s.*", "n.name", db.raw("s.bot_id::text AS subject_id"))
      : await db("scoped_ratings as s")
          .leftJoin("bots as n", "n.id", "s.bot_id")
          .leftJoin("teams as t", "t.id", "s.team_id")
          .where({ ...where, scope: q.scope })
          .select("s.*", db.raw("COALESCE(n.name, t.name) AS name"), db.raw(LAST_BATTLE));
  const played = rows
    .map((r) => ({ r, battles: r.wins + r.losses + r.draws }))
    // Con todo anulado no hay nada que enseñar.
    .filter((x) => x.battles > 0)
    .map(({ r, battles }) => ({ r, status: ladderStatus(profile, battles, r.last_battle_at ?? null, now) }));
  const order: LadderStatus[] = ["ranked", "provisional", "inactive"];
  played.sort(
    (a, b) =>
      order.indexOf(a.status) - order.indexOf(b.status) ||
      Number(b.r.rating) - Number(a.r.rating) ||
      (a.r.subject_id < b.r.subject_id ? -1 : 1),
  );
  const shown = played.slice(0, LADDER_ROWS);
  const hidden = await hiddenBotIds(
    db,
    auth,
    shown.map((x) => x.r.bot_id),
  );
  return {
    ...q,
    profile: publicProfile(profile),
    total: played.length,
    rows: shown.map(({ r, status }, i): LadderRow => {
      const secret = hidden.has(r.bot_id);
      return {
        rank: status === "ranked" ? i + 1 : null,
        subjectId: secret ? null : r.subject_id,
        name: secret ? PRIVATE_BOT_LABEL : r.name,
        botId: secret ? null : (r.bot_id ?? null),
        version: secret ? null : (r.bot_version ?? null),
        rating: Number(r.rating),
        wins: r.wins,
        losses: r.losses,
        draws: r.draws,
        status,
      };
    }),
  };
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SUBJECT: Record<RatingScope, RegExp> = {
  bot: new RegExp(`^(${UUID})$`),
  bot_version: new RegExp(`^(${UUID})@([1-9][0-9]{0,8})$`),
  team: new RegExp(`^(${UUID})$`),
};

interface Member {
  botId: string | null;
  name: string;
  version: number | null;
}
interface HistoryEvent {
  battleId: string;
  before: number;
  delta: number;
  after: number;
  reverted: boolean;
  at: Date;
  /** Sólo en el individual: con qué versión jugó. */
  botVersion: number | null;
  /** Sólo en el de equipo. */
  rival: { teamId: string; name: string } | null;
  members: Member[] | null;
}

/** Historial de un bot, una versión o un equipo. 404 si no existe o no es visible: no se distingue. */
export async function ratingHistoryOf(db: Db, auth: Auth, q: RatingQuery & { subjectId: string }) {
  const m = SUBJECT[q.scope].exec(q.subjectId);
  if (!m) throw notFound();
  const entity = await db(q.scope === "team" ? "teams" : "bots")
    .where({ id: m[1] })
    .first("id", "name");
  if (!entity) throw notFound();
  if (q.scope !== "team" && (await hiddenBotIds(db, auth, [m[1]])).has(m[1])) throw notFound();
  const version = q.scope === "bot_version" ? Number(m[2]) : null;
  if (version !== null && !(await db("bot_versions").where({ bot_id: m[1], version }).first("version")))
    throw notFound();
  const subject = { subjectId: q.subjectId, name: entity.name as string, version };
  if (q.seasonId === null) return { ...q, subject, rating: null, base: null, events: [] };

  if (q.scope === "bot") {
    const current = await db("ratings").where({ bot_id: m[1], season_id: q.seasonId, mode: q.mode }).first();
    const events = (await ratingHistory(db, m[1], q.seasonId, q.mode)).map((e): HistoryEvent => ({
      battleId: e.battleId as string,
      before: e.before,
      delta: e.delta,
      after: e.after,
      reverted: e.reverted,
      at: e.at,
      botVersion: e.botVersion as number,
      rival: null,
      members: null,
    }));
    return {
      ...q,
      subject,
      rating: current ? Number(current.rating) : null,
      base: { value: INITIAL_RATING, fromSeasonId: null, inherited: null },
      events,
    };
  }

  const where = { scope: q.scope, subject_id: q.subjectId, season_id: q.seasonId, mode: q.mode };
  const current = await db("scoped_ratings").where(where).first();
  const rows = await db("scoped_rating_events as e")
    .where({
      "e.scope": q.scope,
      "e.subject_id": q.subjectId,
      "e.season_id": q.seasonId,
      "e.mode": q.mode,
    })
    .leftJoin("scoped_rating_events as o", (j) =>
      j
        .on("o.battle_id", "e.battle_id")
        .andOn("o.scope", "e.scope")
        .andOn("o.subject_id", "<>", "e.subject_id")
        .andOnVal("o.scope", "team"),
    )
    .leftJoin("teams as t", "t.id", "o.team_id")
    .orderBy("e.id")
    .select("e.*", "t.id as rival_id", "t.name as rival_name");
  const played = rows.flatMap((r) => (r.members as { botId: string; version: number }[] | null) ?? []);
  const ids = [...new Set(played.map((x) => x.botId))];
  const names = new Map((await db("bots").whereIn("id", ids).select("id", "name")).map((b) => [b.id, b.name]));
  const hidden = await hiddenBotIds(db, auth, ids);
  return {
    ...q,
    subject,
    rating: current ? Number(current.rating) : null,
    base: current && {
      value: Number(current.base),
      fromSeasonId: current.base_season_id as string | null,
      inherited: current.base_inherited === null ? null : Number(current.base_inherited),
    },
    events: rows.map((r): HistoryEvent => ({
      battleId: r.battle_id,
      before: Number(r.rating_before),
      delta: Number(r.delta),
      after: Number(r.rating_after),
      reverted: r.reverted,
      at: r.created_at,
      botVersion: null,
      rival: r.rival_id ? { teamId: r.rival_id, name: r.rival_name } : null,
      members:
        (r.members as { botId: string; version: number }[] | null)?.map((x) =>
          hidden.has(x.botId)
            ? { botId: null, name: PRIVATE_BOT_LABEL, version: null }
            : { botId: x.botId, name: names.get(x.botId) ?? "Bot", version: x.version },
        ) ?? null,
    })),
  };
}

/** Diferencias que se enseñan por ámbito; `total` dice cuántas hay. */
export const COMPARE_ROWS = 100;

/** MB-004 · Comparación con el recálculo, con nombres para el administrador. No escribe nada. */
export async function compareRatings(db: Db, seasonId: string, mode: string) {
  const { scopes, beforeScopes, outsideProfile } = await compareSeasonRatings(db, seasonId, mode);
  const shown = scopes.map((s) => ({
    ...s,
    total: s.differences.length,
    differences: s.differences.slice(0, COMPARE_ROWS),
  }));
  const idOf = (subjectId: string) => subjectId.split("@")[0];
  const ids = [
    ...new Set(shown.flatMap((s) => s.differences.flatMap((d) => (d.subjectId ? [idOf(d.subjectId)] : [])))),
  ];
  const names = new Map<string, string>();
  for (const table of ["bots", "teams"]) {
    for (const r of await db(table).whereIn("id", ids).select("id", "name")) names.set(r.id, r.name);
  }
  return {
    seasonId,
    mode,
    ok: shown.every((s) => s.total === 0),
    beforeScopes,
    outsideProfile,
    scopes: shown.map((s) => ({
      ...s,
      differences: s.differences.map((d) => {
        const [id, version] = (d.subjectId ?? "").split("@");
        return { ...d, name: d.subjectId ? `${names.get(id) ?? id}${version ? ` v${version}` : ""}` : null };
      }),
    })),
  };
}
