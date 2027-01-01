/**
 * v1x · Perfiles de Elo: con qué reglas se calculan el Elo de versión y el de equipo en cada temporada.
 *
 * Un perfil se edita cuando se quiera. Al asignarlo a una temporada se guarda una COPIA, que ya no cambia, y sólo
 * mientras la temporada no tenga apuntes. El Elo individual no usa perfiles: sigue las reglas de V1.
 */
import type { Knex } from "knex";
import { RATING_CARRY, type RatingProfile, type Season } from "../../../../packages/competition/contracts.js";
import { openingBase } from "../../../tournament-worker/src/rating-scopes.js";
import { DEFAULT_K, EloSystem, INITIAL_RATING } from "../../../tournament-worker/src/ratings.js";
import { lockRatingSeason } from "../../../tournament-worker/src/scoped-ratings.js";
import { activeSeasonId } from "../../../tournament-worker/src/season.js";
import { audit } from "../audit.js";
import type { Db } from "../db/connection.js";
import { ApiError, conflict } from "../errors.js";
import { fail, seasonIdOf, seasonNotFound } from "./seasons.js";

/** Márgenes de un perfil. Las modalidades son las que se juegan en torneos: sin captura de bandera ni zonas. */
export const PROFILE_LIMITS = {
  name: 64,
  initial: { min: 100, max: 3000 },
  k: { min: 1, max: 100 },
  modes: ["deathmatch", "team_deathmatch"],
  teamSizes: [1, 2, 3, 4],
  minBattles: { min: 0, max: 1000 },
  inactivityDays: { min: 1, max: 3650 },
  fraction: { min: 0.05, max: 0.95 },
} as const;
export const V1_PROFILE_VALUES = { initial: INITIAL_RATING, k: DEFAULT_K } as const;
const SEASON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ProfileBody = Omit<RatingProfile, "id" | "name" | "version">;
type Actor = { actorId: string; correlationId?: string };

const invalid = (message: string) => new ApiError(400, "rating_profile_invalid", message);
const profileNotFound = () => new ApiError(404, "rating_profile_not_found", "Ese perfil de Elo no existe");
const inRange = (v: unknown, r: { min: number; max: number }): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= r.min && v <= r.max;

/** Lista sin repetidos, en el orden de `allowed`. Vacía o con algo ajeno, no vale. */
function subset<T>(v: unknown, allowed: readonly T[], what: string): T[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => allowed.includes(x as T)))
    throw invalid(`${what}: elige al menos uno de ${allowed.join(", ")}`);
  return allowed.filter((x) => v.includes(x));
}

export function parseRatingProfile(input: unknown): { name: string; body: ProfileBody } {
  const b = (input ?? {}) as Record<string, unknown>;
  const L = PROFILE_LIMITS;
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (name.length < 1 || name.length > L.name || name.includes("\0"))
    throw invalid(`El nombre tiene que tener de 1 a ${L.name} caracteres`);
  if (!inRange(b.initial, L.initial))
    throw invalid(`El Elo inicial tiene que estar entre ${L.initial.min} y ${L.initial.max}`);
  if (!inRange(b.k, L.k)) throw invalid(`La K tiene que estar entre ${L.k.min} y ${L.k.max}`);
  const modes = subset<string>(b.modes, L.modes, "Modalidades");
  const teamSizes = subset<number>(b.teamSizes, L.teamSizes, "Tamaños de equipo");
  if (!inRange(b.minBattles, L.minBattles) || !Number.isInteger(b.minBattles))
    throw invalid(`El mínimo de batallas es un entero entre ${L.minBattles.min} y ${L.minBattles.max}`);
  const days = b.inactivityDays ?? null;
  if (days !== null && (!inRange(days, L.inactivityDays) || !Number.isInteger(days)))
    throw invalid(`Los días de inactividad son un entero entre ${L.inactivityDays.min} y ${L.inactivityDays.max}`);

  const c = (b.carry ?? {}) as Record<string, unknown>;
  const policy = RATING_CARRY.find((p) => p === c.policy);
  if (!policy) throw invalid(`Al empezar temporada: elige ${RATING_CARRY.join(", ")}`);
  const carry: RatingProfile["carry"] = { policy };
  if (policy !== "reset") {
    if (typeof c.fromSeasonId !== "string" || !SEASON_ID.test(c.fromSeasonId))
      throw invalid("Di de qué temporada se hereda el Elo");
    carry.fromSeasonId = c.fromSeasonId;
  }
  if (policy === "partial") {
    if (!inRange(c.fraction, L.fraction))
      throw invalid(`La parte que se hereda tiene que estar entre ${L.fraction.min} y ${L.fraction.max}`);
    carry.fraction = c.fraction;
  }
  return {
    name,
    body: {
      initial: b.initial,
      k: b.k,
      modes,
      teamSizes,
      minBattles: b.minBattles as number,
      inactivityDays: days as number | null,
      carry,
      formula: "elo_v1",
    },
  };
}

const parsed = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
const profileOf = (r: Record<string, unknown>): RatingProfile => ({
  id: r.id as string,
  name: r.name as string,
  version: r.version as number,
  ...parsed<ProfileBody>(r.body),
});

/** Para la auditoría: `summary` y `version` son campos que su pantalla sabe enseñar. */
const auditOf = (p: RatingProfile) => ({
  summary: `${p.name}: inicial ${p.initial}, K ${p.k}, al empezar temporada ${p.carry.policy}`,
  version: p.version,
});

/** Herencia parcial: propuesta, sin revisión deportiva. La base de datos tampoco la admite en una temporada. */
const assignable = (p: RatingProfile) => p.carry.policy !== "partial";

/** Lo que se enseña de un perfil, con dos ejemplos calculados con las mismas funciones que puntúan. */
const EXAMPLE_PREVIOUS = 1200;
function describe(p: RatingProfile) {
  const even = EloSystem.deltas(
    [
      { botId: "a", team: "A", rating: p.initial, score: 1 },
      { botId: "b", team: "B", rating: p.initial, score: 0 },
    ],
    p.k,
  );
  return {
    ...p,
    assignable: assignable(p),
    examples: {
      evenWin: even.get("a")!,
      previous: EXAMPLE_PREVIOUS,
      opensAt: openingBase(p, EXAMPLE_PREVIOUS).base,
    },
  };
}

export async function listRatingProfiles(db: Db) {
  const [profiles, frozen, started, seasons, active] = await Promise.all([
    db("rating_profiles").orderBy("name"),
    db("rating_season_profiles").select("season_id", "body", "assigned_at"),
    db("scoped_rating_events").distinct("season_id"),
    // También los borradores: el perfil se elige antes de que la temporada empiece.
    db("seasons")
      .orderBy([{ column: "created_at", order: "desc" }, { column: "id" }])
      .select("id", "name", "kind", "state"),
    activeSeasonId(db),
  ]);
  const copies = new Map(frozen.map((f) => [f.season_id as string, f]));
  const locked = new Set(started.map((s) => s.season_id as string));
  return {
    profiles: profiles.map((p) => describe(profileOf(p))),
    seasons: seasons.map((s) => {
      const f = copies.get(s.id);
      return {
        seasonId: s.id as string,
        name: s.name as string,
        kind: s.kind as Season["kind"],
        state: s.state as Season["state"],
        /** La oficial abierta. */
        active: s.id === active,
        /** Cerrada o ya con apuntes: sus reglas no cambian. */
        locked: s.state === "closed" || locked.has(s.id),
        profile: f ? describe(parsed<RatingProfile>(f.body)) : null,
        assignedAt: f?.assigned_at ?? null,
      };
    }),
    limits: PROFILE_LIMITS,
    defaults: V1_PROFILE_VALUES,
  };
}

const nameTaken = (e: unknown): never => {
  if ((e as { code?: string }).code === "23505") throw invalid("Ya hay un perfil con ese nombre");
  throw e;
};

export async function createRatingProfile(db: Db, input: unknown, actor: Actor) {
  const { name, body } = parseRatingProfile(input);
  return db.transaction(async (trx) => {
    const [row] = await trx("rating_profiles")
      .insert({ name, body: JSON.stringify(body), created_by: actor.actorId })
      .returning("*")
      .catch(nameTaken);
    await audit(trx, {
      ...actor,
      action: "rating.profile_created",
      target: `rating_profile:${row.id}`,
      detail: auditOf(profileOf(row)),
    });
    return describe(profileOf(row));
  });
}

async function lockProfile(trx: Knex.Transaction, id: string, version: unknown) {
  const row = UUID.test(id) ? await trx("rating_profiles").where({ id }).forUpdate().first() : undefined;
  if (!row) throw profileNotFound();
  if (row.version !== version)
    throw conflict("version_conflict", "El perfil cambió mientras lo mirabas: recarga y revísalo", {
      currentVersion: row.version,
    });
  return profileOf(row);
}

export async function updateRatingProfile(db: Db, id: string, input: unknown, actor: Actor) {
  const { name, body } = parseRatingProfile(input);
  return db.transaction(async (trx) => {
    const before = await lockProfile(trx, id, (input as { version?: unknown }).version);
    const [row] = await trx("rating_profiles")
      .where({ id })
      .update({ name, body: JSON.stringify(body), version: before.version + 1, updated_at: trx.fn.now() })
      .returning("*")
      .catch(nameTaken);
    await audit(trx, {
      ...actor,
      action: "rating.profile_updated",
      target: `rating_profile:${id}`,
      detail: auditOf(profileOf(row)),
    });
    return describe(profileOf(row));
  });
}

export async function deleteRatingProfile(db: Db, id: string, actor: Actor): Promise<void> {
  await db.transaction(async (trx) => {
    const row = UUID.test(id) ? await trx("rating_profiles").where({ id }).forUpdate().first() : undefined;
    if (!row) throw profileNotFound();
    const used = await trx("rating_season_profiles").where({ profile_id: id }).first("season_id");
    if (used) throw conflict("rules_frozen", `La temporada ${used.season_id} usa este perfil: no se puede borrar`);
    await trx("rating_profiles").where({ id }).delete();
    await audit(trx, {
      ...actor,
      action: "rating.profile_deleted",
      target: `rating_profile:${id}`,
      detail: auditOf(profileOf(row)),
    });
  });
}

/** Copia el perfil en la temporada, o la devuelve a las reglas de V1 con `profileId: null`. */
export async function assignRatingProfile(db: Db, seasonId: string, input: unknown, actor: Actor): Promise<void> {
  const b = (input ?? {}) as { profileId?: unknown; profileVersion?: unknown };
  if (b.profileId !== null && typeof b.profileId !== "string") throw invalid("Falta el perfil");
  seasonIdOf(seasonId);
  await db.transaction(async (trx) => {
    // Primero la fila y después el cerrojo del Elo, para no cruzarse con quien cierra la temporada (seasons.ts).
    const season = await trx("seasons").where({ id: seasonId }).forShare().first("name", "state");
    if (!season) throw seasonNotFound();
    if (season.state === "closed") throw fail("season_closed", `«${season.name}» está cerrada: no cambia`);
    await lockRatingSeason(trx, seasonId, "exclusive");
    if (await trx("scoped_rating_events").where({ season_id: seasonId }).first("id"))
      throw conflict("rules_frozen", "Esa temporada ya tiene batallas puntuadas: sus reglas de Elo no cambian");
    let detail: Record<string, unknown> = { summary: "Reglas de V1" };
    if (b.profileId === null) {
      await trx("rating_season_profiles").where({ season_id: seasonId }).delete();
    } else {
      const profile = await lockProfile(trx, b.profileId as string, b.profileVersion);
      if (!assignable(profile))
        throw invalid("La herencia parcial está pendiente de revisión deportiva y todavía no se puede usar");
      const from = profile.carry.fromSeasonId;
      if (from === seasonId) throw invalid("Una temporada no puede heredar de sí misma");
      const origin = from && (await trx("seasons").where({ id: from }).first("name", "state"));
      if (from && !origin) throw invalid("La temporada de la que se hereda no existe");
      if (origin && origin.state !== "closed")
        throw invalid(`«${origin.name}» sigue abierta: su Elo aún puede cambiar. Ciérrala antes de heredar de ella`);
      if (from && !(await trx("scoped_ratings").where({ season_id: from }).first("scope")))
        throw invalid(`En «${origin.name}» no hay Elo de versión ni de equipo que heredar`);
      await trx("rating_season_profiles")
        .insert({
          season_id: seasonId,
          profile_id: profile.id,
          body: JSON.stringify(profile),
          assigned_by: actor.actorId,
          assigned_at: trx.fn.now(),
        })
        .onConflict("season_id")
        .merge();
      detail = auditOf(profile);
    }
    await audit(trx, {
      ...actor,
      action: "rating.season_profile_set",
      target: `season:${seasonId}`,
      detail,
    });
  });
}
