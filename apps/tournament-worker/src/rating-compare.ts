/**
 * v1x · MB-004 · Compara lo guardado de los tres Elo con su recálculo. SÓLO LECTURA: se ejecuta en una transacción
 * READ ONLY, así que PostgreSQL rechaza cualquier escritura aunque alguien la añada aquí.
 *
 * Qué se recalcula: el cambio de cada apunte con la fórmula y las valoraciones previas guardadas; que cada apunte parte
 * de donde acabó el anterior; la valoración y el V-D-E vigentes a partir de los apuntes no anulados; qué batallas
 * tienen que puntuar; y la clasificación por puntos de la temporada.
 */
import type { Knex } from "knex";
import type { RatingScope } from "../../../packages/competition/contracts.js";
import { battleCounts, isBye, parsed } from "./official-battle.js";
import { EloSystem, INITIAL_RATING } from "./ratings.js";
import { expectedScopes, ratingProfile } from "./scoped-ratings.js";
import { seasonTable } from "./standings.js";

export type DifferenceKind =
  /** El cambio apuntado no es el que da la fórmula. */
  | "delta"
  /** El apunte no parte de donde acabó el anterior. */
  | "chain"
  /** La valoración vigente no es la base más los apuntes. */
  | "rating"
  /** Victorias, derrotas o empates no cuadran con los apuntes. */
  | "record"
  /** Batalla que tenía que puntuar y no tiene apuntes. */
  | "missing_battle"
  /** Apuntes vigentes de una batalla que no puntúa. */
  | "unexpected_battle"
  /** Fila de la clasificación por puntos distinta de la recalculada. */
  | "standings";

export interface RatingDifference {
  kind: DifferenceKind;
  subjectId: string | null;
  battleId: string | null;
  stored: string | null;
  recomputed: string | null;
}

export interface LedgerEntry {
  battleId: string;
  subjectId: string;
  side: string;
  score: number;
  k: number;
  before: number;
  delta: number;
  after: number;
  reverted: boolean;
}
export interface Balance {
  subjectId: string;
  base: number;
  rating: number;
  wins: number;
  losses: number;
  draws: number;
}

/** Margen del redondeo de coma flotante; muy por debajo del decimal que se enseña. */
const TOLERANCE = 1e-6;
const near = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE;

/** Recálculo puro de un ámbito. `entries` en el orden en que se apuntaron. */
export function compareLedger(entries: LedgerEntry[], balances: Balance[]): RatingDifference[] {
  const out: RatingDifference[] = [];
  const add = (
    kind: DifferenceKind,
    subjectId: string,
    battleId: string | null,
    stored: number | string,
    re: number | string,
  ) => out.push({ kind, subjectId, battleId, stored: String(stored), recomputed: String(re) });

  const byBattle = new Map<string, LedgerEntry[]>();
  const bySubject = new Map<string, LedgerEntry[]>();
  const push = (m: Map<string, LedgerEntry[]>, key: string, e: LedgerEntry) => {
    const list = m.get(key);
    if (list) list.push(e);
    else m.set(key, [e]);
  };
  for (const e of entries) {
    push(byBattle, e.battleId, e);
    push(bySubject, e.subjectId, e);
  }

  for (const list of byBattle.values()) {
    const deltas = EloSystem.deltas(
      list.map((e) => ({ botId: e.subjectId, team: e.side, rating: e.before, score: e.score })),
      list[0].k,
    );
    for (const e of list) {
      const delta = deltas.get(e.subjectId)!;
      if (!near(delta, e.delta)) add("delta", e.subjectId, e.battleId, e.delta, delta);
      else if (!near(e.before + e.delta, e.after)) add("delta", e.subjectId, e.battleId, e.after, e.before + e.delta);
    }
  }

  const known = new Map(balances.map((b) => [b.subjectId, b]));
  for (const subjectId of new Set([...bySubject.keys(), ...known.keys()])) {
    const list = bySubject.get(subjectId) ?? [];
    const b = known.get(subjectId);
    if (!b) {
      add("rating", subjectId, null, "sin valoración", list.length);
      continue;
    }
    // Una anulación no dice cuándo ocurrió: con alguna de por medio, los apuntes posteriores parten de otro valor.
    if (list.every((e) => !e.reverted)) {
      let running = b.base;
      for (const e of list) {
        if (!near(running, e.before)) add("chain", subjectId, e.battleId, e.before, running);
        running = e.after;
      }
    }
    const live = list.filter((e) => !e.reverted);
    const rating = live.reduce((sum, e) => sum + e.delta, b.base);
    if (!near(rating, b.rating)) add("rating", subjectId, null, b.rating, rating);
    const count = (score: number) => live.filter((e) => e.score === score).length;
    const record = `${count(1)}-${count(0)}-${count(0.5)}`;
    const stored = `${b.wins}-${b.losses}-${b.draws}`;
    if (record !== stored) add("record", subjectId, null, stored, record);
  }
  return out;
}

export interface ScopeComparison {
  scope: RatingScope;
  battles: number;
  subjects: number;
  differences: RatingDifference[];
}
export interface SeasonComparison {
  scopes: ScopeComparison[];
  /** Batallas sin Elo de versión ni de equipo porque se jugaron antes de que existieran. No es una diferencia. */
  beforeScopes: number;
  /** Batallas que el perfil de la temporada deja fuera de esos dos Elo. Tampoco lo es. */
  outsideProfile: number;
}

/** Los Elo de versión y de equipo existen desde que se aplicó su migración: lo anterior no se rellenó. */
const SCOPES_MIGRATION = "041_scoped_ratings";

/** Batallas de la temporada y modo que tienen que puntuar. `pending`: todavía en cola. */
async function expectedBattles(trx: Knex.Transaction, seasonId: string, mode: string) {
  const rows = await trx("battles as b")
    .join("tournaments as t", "t.id", "b.tournament_id")
    .leftJoin("matches as m", "m.id", "b.match_id")
    .where({ "t.season_id": seasonId, "b.mode": mode, "b.status": "finished" })
    .select(
      "b.id",
      "b.mode",
      "b.game_index",
      trx.raw("to_jsonb(b)->>'home_team' AS home_team"),
      "b.status",
      "b.official",
      "b.result",
      "b.reverted_at",
      "t.id as tournament_id",
      "t.format",
      "t.state",
      "t.purpose",
      "m.pairing",
      trx.raw(
        "COALESCE(b.finished_at, b.created_at) < (SELECT migration_time FROM knex_migrations WHERE name = ?) AS before_scopes",
        [SCOPES_MIGRATION],
      ),
      trx.raw("(SELECT count(*)::int FROM participants p WHERE p.battle_id = b.id) AS bots"),
      trx.raw(
        "EXISTS (SELECT 1 FROM jobs j WHERE j.status IN ('queued','running') AND j.payload->>'battleId' = b.id::text) AS pending",
      ),
    );
  const scored = rows.filter(
    (r) => battleCounts(r, { purpose: r.purpose, state: r.state }) && !isBye(r.pairing) && r.bots >= 2,
  );
  return {
    all: new Set(scored.map((r) => r.id as string)),
    settled: scored.filter((r) => !r.pending),
  };
}

/** A qué batallas ya aplicadas les falta su apunte de versión o de equipo, y cuáles no tenían que llevarlo. */
async function missingScopes(
  trx: Knex.Transaction,
  seasonId: string,
  settled: Record<string, any>[],
  noted: Record<"bot_version" | "team", Set<string>>,
) {
  const missing: Record<"bot_version" | "team", string[]> = { bot_version: [], team: [] };
  let [beforeScopes, outsideProfile] = [0, 0];
  const profile = await ratingProfile(trx, seasonId);
  for (const b of settled) {
    const has = { bot_version: noted.bot_version.has(b.id), team: noted.team.has(b.id) };
    if (has.bot_version && (has.team || b.format !== "teams")) continue;
    if (!has.bot_version && b.before_scopes) {
      beforeScopes++;
      continue;
    }
    const expected = await expectedScopes(
      trx,
      {
        battle: b,
        tournament: { id: b.tournament_id, format: b.format },
        pairing: parsed(b.pairing),
        result: parsed(b.result),
        seasonId,
      },
      profile,
    );
    if (!expected) outsideProfile++;
    else
      for (const scope of ["bot_version", "team"] as const)
        if (expected[scope] && !has[scope]) missing[scope].push(b.id);
  }
  return { missing, beforeScopes, outsideProfile };
}

const numeric = (r: Record<string, unknown>) => ({
  k: Number(r.k),
  before: Number(r.rating_before),
  delta: Number(r.delta),
  after: Number(r.rating_after),
  reverted: r.reverted as boolean,
  battleId: r.battle_id as string,
});
const outcomeScore = (outcome: unknown) => (outcome === "win" ? 1 : outcome === "draw" ? 0.5 : 0);

async function readLedger(
  trx: Knex.Transaction,
  scope: RatingScope,
  where: { season_id: string; mode: string },
): Promise<{ entries: LedgerEntry[]; balances: Balance[] }> {
  const record = (r: Record<string, unknown>) => ({
    rating: Number(r.rating),
    wins: r.wins as number,
    losses: r.losses as number,
    draws: r.draws as number,
  });
  if (scope === "bot") {
    const events = await trx("rating_events as e")
      .join("participants as p", (j) => j.on("p.battle_id", "e.battle_id").andOn("p.bot_id", "e.bot_id"))
      .where({ "e.season_id": where.season_id, "e.mode": where.mode })
      .orderBy("e.id")
      .select("e.*", "p.team", "p.outcome");
    return {
      entries: events.map((e) => ({
        ...numeric(e),
        subjectId: e.bot_id,
        side: e.team,
        score: outcomeScore(e.outcome),
      })),
      balances: (await trx("ratings").where(where)).map((r) => ({
        ...record(r),
        subjectId: r.bot_id,
        base: INITIAL_RATING,
      })),
    };
  }
  const events = await trx("scoped_rating_events as e")
    .leftJoin("participants as p", (j) => j.on("p.battle_id", "e.battle_id").andOn("p.bot_id", "e.bot_id"))
    .where({ "e.season_id": where.season_id, "e.mode": where.mode, "e.scope": scope })
    .orderBy("e.id")
    .select("e.*", "p.team");
  return {
    // En el ámbito de equipo cada sujeto es un bando.
    entries: events.map((e) => ({
      ...numeric(e),
      subjectId: e.subject_id,
      side: scope === "team" ? e.subject_id : e.team,
      score: Number(e.score),
    })),
    balances: (await trx("scoped_ratings").where({ ...where, scope })).map((r) => ({
      ...record(r),
      subjectId: r.subject_id,
      base: Number(r.base),
    })),
  };
}

async function compareStandings(trx: Knex.Transaction, seasonId: string, mode: string): Promise<RatingDifference[]> {
  const ratings = new Map(
    (await trx("ratings").where({ season_id: seasonId, mode })).map((r) => [r.bot_id as string, Number(r.rating)]),
  );
  const line = (rank: number, w: number, l: number, d: number) => `${rank}.º · ${w}-${l}-${d}`;
  const expected = new Map(
    (await seasonTable(trx, seasonId, mode)).map((r, i) => [
      r.id,
      { text: line(i + 1, r.wins, r.losses, r.draws), rating: ratings.get(r.id) ?? INITIAL_RATING },
    ]),
  );
  const stored = new Map(
    (await trx("standings").where({ season_id: seasonId, mode })).map((r) => [
      r.bot_id as string,
      { text: line(r.rank, r.wins, r.losses, r.draws), rating: Number(r.rating) },
    ]),
  );
  const out: RatingDifference[] = [];
  for (const id of new Set([...expected.keys(), ...stored.keys()])) {
    const [a, b] = [stored.get(id), expected.get(id)];
    if (a && b && a.text === b.text && near(a.rating, b.rating)) continue;
    const show = (x: typeof a) => (x ? `${x.text} · ${x.rating}` : null);
    out.push({ kind: "standings", subjectId: id, battleId: null, stored: show(a), recomputed: show(b) });
  }
  return out;
}

/** Una foto única de la base: nada de lo que se juegue mientras tanto puede parecer una diferencia. */
export async function compareSeasonRatings(db: Knex, seasonId: string, mode: string): Promise<SeasonComparison> {
  return db.transaction(
    async (trx) => {
      const { all, settled } = await expectedBattles(trx, seasonId, mode);
      const scopes: ScopeComparison[] = [];
      const noted = { bot: new Set<string>(), bot_version: new Set<string>(), team: new Set<string>() };
      /** Con el Elo individual devuelto (`revertBattleRating`), la batalla no puntúa en ninguno. */
      let returned = new Set<string>();
      for (const scope of ["bot", "bot_version", "team"] as const) {
        const { entries, balances } = await readLedger(trx, scope, { season_id: seasonId, mode });
        const differences = compareLedger(entries, balances);
        const battles = new Set(entries.map((e) => e.battleId));
        noted[scope] = battles;
        const live = new Set(entries.filter((e) => !e.reverted).map((e) => e.battleId));
        const battle = (kind: DifferenceKind, battleId: string) =>
          differences.push({ kind, subjectId: null, battleId, stored: null, recomputed: null });
        for (const id of live) if (!all.has(id)) battle("unexpected_battle", id);
        if (scope === "bot") {
          returned = new Set([...battles].filter((id) => !live.has(id)));
          for (const { id } of settled) if (!battles.has(id)) battle("missing_battle", id);
          differences.push(...(await compareStandings(trx, seasonId, mode)));
        }
        scopes.push({ scope, battles: battles.size, subjects: balances.length, differences });
      }
      const { missing, ...outside } = await missingScopes(
        trx,
        seasonId,
        settled.filter((b) => !returned.has(b.id)),
        noted,
      );
      for (const s of scopes) {
        if (s.scope === "bot") continue;
        for (const battleId of missing[s.scope])
          s.differences.push({ kind: "missing_battle", subjectId: null, battleId, stored: null, recomputed: null });
      }
      return { scopes, ...outside };
    },
    { isolationLevel: "repeatable read", readOnly: true },
  );
}
