/** Formaciones de una persona o de un equipo, y lo que cada participante deja preparado para un torneo. */
import type { Db } from "../db/connection.js";
import { ApiError, conflict, forbidden } from "../errors.js";
import { isUuid } from "../params.js";
import { COMPETITION_ERRORS, type CompetitionErrorCode } from "../../../../packages/competition/contracts.js";
import type { Formation, FormationSlot } from "../../../../packages/competition/contracts.js";
import {
  cleanSlot,
  deployMapOf,
  isMapRef,
  validateFormation,
  validateOnMap,
  type FormationProblem,
  type MapDocument,
} from "../../../../packages/competition/formation.js";
import { preferenceProblems, type MapPreferences } from "../../../../packages/competition/map-policy.js";
import { findModule } from "../../../../packages/module-catalog/types.js";
import { hiddenBotIds, PRIVATE_BOT_LABEL } from "../battle-access.js";
import { getCatalog } from "./catalog.js";
import { formationChanged } from "./lineups.js";
import { mapPolicyOf } from "./map-decisions.js";
import { managesTeam } from "./team-membership.js";

type Viewer = { userId: string; rank: number };
export const competitionError = (code: CompetitionErrorCode, message: string, extra: Record<string, unknown> = {}) =>
  new ApiError(COMPETITION_ERRORS[code], code, message, extra);

/** Por persona y por equipo. */
export const MAX_FORMATIONS = 100;

interface FormationRow {
  id: string;
  owner_id: string | null;
  team_id: string | null;
  name: string;
  shape: Formation["shape"];
  slots: FormationSlot[];
  map: Formation["map"];
  version: number;
}
export const formationToJson = (f: FormationRow): Formation => ({
  id: f.id,
  ownerTeamId: f.team_id,
  name: f.name,
  shape: f.shape,
  slots: f.slots,
  map: f.map,
  version: f.version,
});

const teamIdsOf = (db: Db, userId: string) => db("team_members").where({ user_id: userId }).select("team_id");

export const listFormations = (db: Db, userId: string): Promise<FormationRow[]> =>
  db("formations")
    .where({ owner_id: userId })
    .orWhereIn("team_id", teamIdsOf(db, userId))
    .orderBy([{ column: "name" }, { column: "id" }]);

/** Una formación ajena responde igual que una que no existe. */
async function ownFormation(tx: Db, id: unknown, userId: string, lock = false): Promise<FormationRow> {
  const q = tx("formations")
    .where({ id: typeof id === "string" && isUuid(id) ? id : null })
    .where((w) => w.where({ owner_id: userId }).orWhereIn("team_id", teamIdsOf(tx, userId)));
  const f = await (lock ? q.forUpdate() : q).first();
  if (!f) throw competitionError("formation_not_found", "La formación no existe o no es tuya");
  return f;
}

const fail = (problems: { message: string }[]) =>
  competitionError("formation_invalid", problems[0].message, { problems: problems.map((p) => p.message) });

async function cleanFormation(db: Db, body: unknown) {
  const b = (body ?? {}) as Partial<Formation>;
  const errors = validateFormation(b).filter((p) => p.severity === "error");
  if (errors.length) throw fail(errors);
  const map = b.map ?? null;
  if (map) {
    const ok =
      isMapRef(map) &&
      (await db("map_versions")
        .where({ map_id: map.mapId, version: map.mapVersion, state: "published" })
        .first("version"));
    if (!ok) throw fail([{ message: "El mapa de la formación no existe o no está publicado" }]);
  }
  return {
    name: b.name!.trim(),
    shape: b.shape!,
    slots: JSON.stringify(b.slots!.map(cleanSlot)),
    map: map ? JSON.stringify({ mapId: map.mapId, mapVersion: map.mapVersion }) : null,
  };
}

export async function createFormation(db: Db, userId: string, body: unknown): Promise<FormationRow> {
  const teamId = (body as { teamId?: unknown } | null)?.teamId ?? null;
  const row = await cleanFormation(db, body);
  return db.transaction(async (tx) => {
    let owner: { owner_id: string } | { team_id: string };
    if (teamId === null) {
      // La fila de quien guarda serializa el recuento: dos peticiones a la vez no pasan del límite.
      await tx("users").where({ id: userId }).forUpdate().first("id");
      owner = { owner_id: userId };
    } else {
      const member =
        typeof teamId === "string" &&
        isUuid(teamId) &&
        (await tx("teams").where({ id: teamId }).forUpdate().first("id")) &&
        (await tx("team_members").where({ team_id: teamId, user_id: userId }).first("user_id"));
      if (!member) throw forbidden("Sólo un miembro del equipo guarda formaciones del equipo");
      owner = { team_id: teamId as string };
    }
    const [{ n }] = await tx("formations").where(owner).count("* as n");
    if (Number(n) >= MAX_FORMATIONS)
      throw fail([{ message: `Ya hay ${MAX_FORMATIONS} formaciones guardadas: borra alguna antes` }]);
    const [f] = await tx("formations")
      .insert({ ...row, ...owner })
      .returning("*");
    return f;
  });
}

const staleVersion = (current: number) =>
  conflict("version_conflict", "Alguien lo cambió mientras lo editabas: vuelve a cargar y repite el cambio", {
    currentVersion: current,
  });

export async function updateFormation(db: Db, userId: string, id: string, body: unknown): Promise<FormationRow> {
  await ownFormation(db, id, userId);
  const row = await cleanFormation(db, body);
  return db.transaction(async (tx) => {
    const cur = await ownFormation(tx, id, userId, true);
    if ((body as { version?: unknown }).version !== cur.version) throw staleVersion(cur.version);
    const [f] = await tx("formations")
      .where({ id: cur.id })
      .update({ ...row, version: cur.version + 1, updated_at: tx.fn.now() })
      .returning("*");
    await formationChanged(tx, f);
    return f;
  });
}

/** Los torneos y las alineaciones que ya la usan guardan su copia: borrarla no les afecta. */
export async function deleteFormation(db: Db, userId: string, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const f = await ownFormation(tx, id, userId, true);
    await tx("formations").where({ id: f.id }).delete();
  });
}

// ───────────────────────────── Preparación de un torneo ─────────────────────────────

/** Copia de una formación en el momento de elegirla. */
export interface ChosenFormation {
  formationId: string;
  name: string;
  version: number;
  slots: FormationSlot[];
}
export interface StoredFormations {
  default: ChosenFormation | null;
  byMap: Record<string, ChosenFormation>;
  /** Bots en el orden de sus puestos, tal como se guardó. */
  order?: string[];
}
type Row = Record<string, unknown>;

export const poolOf = (t: Row): string[] => {
  const ids = (typeof t.map_pool === "string" ? JSON.parse(t.map_pool) : (t.map_pool ?? [])) as string[];
  // El mismo mapa por defecto que usa el calendario.
  return ids.length ? [...new Set(ids)] : ["mvp-arena-01"];
};
export const canPrepare = (t: Row) => t.state === "open" || t.state === "draft";
export const lockedError = () =>
  competitionError("deployment_locked", "Las inscripciones están cerradas: la preparación ya no se puede cambiar");

/**
 * Puestos: el orden guardado y, detrás, quien se inscribiera después. ÚNICA regla: la usan esta pantalla y el worker. Los
 * bots de un equipo se inscriben a la vez, así que la fecha sola no los ordena.
 */
export async function entriesInOrder(
  db: Db,
  tournamentId: string,
  participantId: string,
  order: readonly string[] = [],
) {
  const rows = (await db("entries")
    .where({ tournament_id: tournamentId })
    .where((w) => w.where({ bot_id: participantId }).orWhere({ team_id: participantId }))
    .orderBy([{ column: "created_at" }, { column: "bot_id" }])
    .select("bot_id", "loadout_revision")) as { bot_id: string; loadout_revision: number | null }[];
  const at = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  return rows.sort((a, b) => at(a.bot_id) - at(b.bot_id));
}

interface SetupBot {
  slot: number;
  botId: string;
  radiusM: number | null;
}

/** Bots inscritos de un participante, en el orden de sus puestos, con el radio de su chasis. */
async function botsOf(db: Db, t: Row, participantId: string, order?: readonly string[]): Promise<SetupBot[]> {
  const entries = await entriesInOrder(db, String(t.id), participantId, order);
  const loadouts = (await db("bot_loadouts")
    .whereIn(
      "bot_id",
      entries.map((e) => e.bot_id),
    )
    .select("bot_id", "revision", "chassis", "catalog_version")) as Row[];
  const rows = entries.map((e) => ({
    ...loadouts.find((l) => l.bot_id === e.bot_id && l.revision === e.loadout_revision),
    bot_id: e.bot_id,
  })) as Row[];
  const catalogs = new Map<string, Awaited<ReturnType<typeof getCatalog>>>();
  const out: SetupBot[] = [];
  for (const r of rows) {
    const version = r.catalog_version as string | undefined;
    if (version && !catalogs.has(version)) catalogs.set(version, await getCatalog(db, version));
    const chassis = version ? findModule(catalogs.get(version)!, String(r.chassis)) : undefined;
    out.push({ slot: out.length + 1, botId: String(r.bot_id), radiusM: chassis?.radiusM ?? null });
  }
  return out;
}

interface Participant {
  id: string;
  name: string;
  /** Lo ve, pero no lo cambia: del equipo decide su capitán, igual que en la alineación. */
  captainOnly: boolean;
}

/** Participantes de este torneo que ve esta persona: sus bots, o sus equipos si es por equipos. */
async function ownParticipants(db: Db, t: Row, viewer: Viewer): Promise<Participant[]> {
  if (t.format === "teams") {
    const teams = (await db("teams")
      .whereIn("id", db("entries").where({ tournament_id: t.id }).whereNotNull("team_id").select("team_id"))
      .whereIn("id", teamIdsOf(db, viewer.userId))
      .orderBy("name")
      .select("id", "name", "captain_id")) as Row[];
    return teams.map((x) => ({
      id: String(x.id),
      name: String(x.name),
      captainOnly: !managesTeam(viewer, x),
    }));
  }
  const bots = (await db("bots")
    .whereIn("id", db("entries").where({ tournament_id: t.id }).select("bot_id"))
    .where({ owner_id: viewer.userId })
    .orderBy("name")
    .select("id", "name")) as { id: string; name: string }[];
  return bots.map((b) => ({ ...b, captainOnly: false }));
}

const radiiOf = (bots: readonly SetupBot[]) =>
  Object.fromEntries(bots.flatMap((b) => (b.radiusM === null ? [] : [[b.slot, b.radiusM]])));

/** Qué se adaptará en cada mapa CONOCIDO. Con mapa secreto no se llama. */
async function mapWarnings(db: Db, t: Row, saved: StoredFormations, bots: readonly SetupBot[]) {
  const out: { mapId: string; side: string; message: string }[] = [];
  for (const mapId of poolOf(t)) {
    const chosen = saved.byMap[mapId] ?? saved.default;
    if (!chosen) continue;
    const versions = (await db("map_versions")
      .where({ map_id: mapId, state: "published" })
      .orderBy("version", "desc")
      .select("content", "retired_at")) as { content: MapDocument; retired_at: Date | null }[];
    const v = versions.find((x) => x.retired_at === null) ?? versions[0];
    if (!v) continue;
    const map = deployMapOf(v.content);
    const used = chosen.slots.filter((s) => s.slot <= bots.length);
    for (const side of [...new Set(map.spawns.map((s) => s.team))])
      for (const p of validateOnMap(used, map, side, radiiOf(bots))) out.push({ mapId, side, message: p.message });
  }
  return out;
}

export async function setupToJson(db: Db, t: Row, viewer: Viewer, p: Participant) {
  const row = await db("tournament_setups").where({ tournament_id: t.id, participant_id: p.id }).first();
  const saved = (row?.formations ?? { default: null, byMap: {} }) as StoredFormations;
  const bots = await botsOf(db, t, p.id, saved.order);
  const ids = bots.map((b) => b.botId);
  const hidden = await hiddenBotIds(db, viewer as Parameters<typeof hiddenBotIds>[1], ids, { tournamentId: t.id });
  const names = new Map(
    (await db("bots").whereIn("id", ids).select("id", "name")).map((b: Row) => [b.id as string, b.name as string]),
  );
  const config = (await mapPolicyOf(db, String(t.id)))?.config;
  const mapsKnown = !config?.secret && config?.policy !== "generated";
  const brief = (c: ChosenFormation) => ({ formationId: c.formationId, name: c.name, version: c.version });
  return {
    participantId: p.id,
    name: p.name,
    bots: bots.map((b) => ({ ...b, name: hidden.has(b.botId) ? PRIVATE_BOT_LABEL : (names.get(b.botId) ?? "") })),
    preferences: (row?.preferences ?? { favourites: [], vetoes: [], side: null }) as MapPreferences,
    formation: saved.default ? brief(saved.default) : null,
    formationByMap: Object.fromEntries(Object.entries(saved.byMap).map(([m, c]) => [m, brief(c)])),
    // Con mapa secreto, `null`: no se ha comprobado nada sobre ningún mapa, y la respuesta es la misma con cualquiera.
    mapWarnings: mapsKnown ? await mapWarnings(db, t, saved, bots) : null,
    editable: canPrepare(t) && !p.captainOnly,
    captainOnly: p.captainOnly,
    version: (row?.version as number | undefined) ?? 0,
  };
}

export async function listSetups(db: Db, t: Row, viewer: Viewer) {
  const out = [];
  for (const p of await ownParticipants(db, t, viewer)) out.push(await setupToJson(db, t, viewer, p));
  return out;
}

/** Guarda la preparación de un participante. `null` si no es de quien pregunta: se responde como si no existiera. */
export async function saveSetup(db: Db, tournamentId: string, participantId: string, viewer: Viewer, body: unknown) {
  const b = (body ?? {}) as {
    version?: unknown;
    preferences?: unknown;
    formationId?: unknown;
    formationByMap?: unknown;
    botOrder?: unknown;
  };
  return db.transaction(async (tx) => {
    // El mismo cerrojo que el cierre: lo que se guarda antes vale para todo el torneo; lo de después se rechaza.
    const t = await tx("tournaments").where({ id: tournamentId }).forUpdate().first();
    const p = t && (await ownParticipants(tx, t, viewer)).find((x) => x.id === participantId);
    if (!p) return null;
    if (p.captainOnly) throw forbidden("Sólo el capitán del equipo puede hacer esto");
    if (!canPrepare(t)) throw lockedError();
    const cur = await tx("tournament_setups").where({ tournament_id: t.id, participant_id: p.id }).first();
    if (b.version !== (cur?.version ?? 0)) throw staleVersion(cur?.version ?? 0);

    const pool = poolOf(t);
    const prefProblems = preferenceProblems(b.preferences, pool);
    if (prefProblems.length) throw competitionError("map_policy_invalid", prefProblems[0], { problems: prefProblems });
    const { favourites, vetoes, side } = b.preferences as MapPreferences;

    const secret = (await mapPolicyOf(tx, t.id))?.config.secret === true;
    const byMap = (b.formationByMap ?? {}) as Record<string, unknown>;
    if (typeof byMap !== "object" || Array.isArray(byMap) || Object.keys(byMap).some((m) => !pool.includes(m)))
      throw fail([{ message: "Sólo puedes elegir formación para los mapas del torneo" }]);
    if (secret && Object.keys(byMap).length)
      throw fail([{ message: "Con mapa secreto sólo se admite una formación que valga para cualquier mapa" }]);

    const before = (cur?.formations ?? { default: null, byMap: {} }) as StoredFormations;
    const enrolled = (await entriesInOrder(tx, t.id, p.id, before.order)).map((e) => e.bot_id);
    const order = (b.botOrder ?? enrolled) as string[];
    if (!Array.isArray(order) || order.length !== enrolled.length || enrolled.some((id) => !order.includes(id)))
      throw fail([{ message: "El orden de los puestos tiene que llevar cada bot inscrito una sola vez" }]);
    const bots = await botsOf(tx, t, p.id, order);
    const pick = async (id: unknown, mapId: string | null): Promise<ChosenFormation> => {
      const kept = mapId === null ? before.default : before.byMap[mapId];
      const exists = typeof id === "string" && isUuid(id) && (await tx("formations").where({ id }).first("id"));
      // Ya elegida y después borrada: sigue valiendo la copia.
      if (!exists && kept?.formationId === id) return kept;
      const f = await ownFormation(tx, id, viewer.userId);
      if (f.map && f.map.mapId !== mapId)
        throw fail([
          {
            message: mapId
              ? `«${f.name}» está hecha para otro mapa`
              : `«${f.name}» está hecha para un mapa concreto: aquí hace falta una que valga para cualquiera`,
          },
        ]);
      const used = f.slots.filter((s) => s.slot <= bots.length);
      const errors: FormationProblem[] = validateFormation({ ...f, slots: used }, radiiOf(bots)).filter(
        (x) => x.severity === "error",
      );
      if (f.slots.length < bots.length)
        throw fail([{ message: `«${f.name}» tiene ${f.slots.length} puestos y hacen falta ${bots.length}` }]);
      if (errors.length) throw fail(errors);
      return { formationId: f.id, name: f.name, version: f.version, slots: f.slots };
    };
    const formations: StoredFormations = {
      default: b.formationId == null ? null : await pick(b.formationId, null),
      byMap: {},
      order,
    };
    for (const [m, id] of Object.entries(byMap)) formations.byMap[m] = await pick(id, m);

    await tx("tournament_setups")
      .insert({
        tournament_id: t.id,
        participant_id: p.id,
        preferences: JSON.stringify({ favourites, vetoes, side }),
        formations: JSON.stringify(formations),
        version: (cur?.version ?? 0) + 1,
      })
      .onConflict(["tournament_id", "participant_id"])
      .merge(["preferences", "formations", "version"]);
    return setupToJson(tx, t, viewer, p);
  });
}
