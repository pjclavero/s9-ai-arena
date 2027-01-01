/**
 * Mapa y bando de cada enfrentamiento, guardados. Lo usan el worker, al programar y al empezar, y la API, al enseñarlos.
 *
 * Mapa secreto: `battles.map_id` queda vacío hasta que la batalla empieza, así que ninguna consulta de la API puede
 * enseñarlo por descuido. La decisión vive en `map_decisions`, que la API sólo lee en `listMapDecisions`.
 */
import { createHash } from "node:crypto";
import type { Knex } from "knex";
import type { CompetitionPorts, MapDecision, ResolvedDeployment } from "../../../../packages/competition/contracts.js";
import { mapPolicyProblems, NO_PREFERENCES } from "../../../../packages/competition/map-policy.js";
import type { MapPolicyConfig, MapPreferences } from "../../../../packages/competition/map-policy.js";
import { decideSeries, type MapRef } from "../../../../packages/competition/map-selection.js";
import { withChecksum } from "../../../map-service/src/canonical.js";
import { generateMap } from "../../../map-service/src/generate/index.js";
import type { GameModeId, InternalMap } from "../../../map-service/src/types.js";
import { isPublishable, validateMap } from "../../../map-service/src/validate/index.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface StoredMapPolicy {
  config: MapPolicyConfig;
  nonce: string;
  commitment: string;
  version: number;
}
export const mapPolicyOf = (db: Knex, tournamentId: string): Promise<StoredMapPolicy | undefined> =>
  db("tournament_map_policies").where({ tournament_id: tournamentId }).first();

/**
 * Mapa generado: sale entero de su identificador, que no dice nada de los demás juegos. Si el generador no da con uno
 * publicable, falla antes de programar nada.
 */
export function generatedMap(mapId: string, config: MapPolicyConfig, mode: string): InternalMap {
  const { widthM, heightM, wallDensity } = config.generated!;
  const { map } = generateMap({ mapId, widthM, heightM, wallDensity, modes: [mode as GameModeId] }, mapId);
  if (!isPublishable(validateMap(map))) throw new Error("mapa generado no válido para este modo");
  const { checksum: _, ...rest } = map;
  return withChecksum({ ...rest, version: 1, meta: { ...map.meta, name: "Mapa generado" } });
}

async function storeGeneratedMap(tx: Knex, tournamentId: string, map: InternalMap): Promise<void> {
  await tx("maps").insert({ id: map.mapId, name: "Mapa generado" }).onConflict("id").ignore();
  await tx("map_versions")
    .insert({
      map_id: map.mapId,
      version: 1,
      state: "validated",
      checksum: map.checksum,
      width_m: map.widthM,
      height_m: map.heightM,
      supported_modes: JSON.stringify(map.meta.supportedModes),
      generation: JSON.stringify({ tournamentId, seed: map.mapId }),
      content: JSON.stringify(map),
    })
    .onConflict(["map_id", "version"])
    .ignore();
}

export interface MatchToDecide {
  tournament: { id: string; mode: string; format: string };
  matchId: string;
  slot: string;
  round: number;
  games: number;
  pool: readonly MapRef[];
  /** Bot o equipo. */
  home: string;
  away: string;
}

/** Decide y guarda mapa y bando de todos los juegos. `null` si el torneo no tiene política: se juega como en la V1. */
export async function decideMatchMaps(tx: Knex, m: MatchToDecide): Promise<MapDecision[] | null> {
  const policy = await mapPolicyOf(tx, m.tournament.id);
  if (!policy) return null;
  const { config, nonce } = policy;
  const pool = [...new Map(m.pool.map((x) => [x.mapId, x])).values()];
  const problems = mapPolicyProblems(config, { pool: pool.map((x) => x.mapId), games: m.games });
  if (problems.length) throw new Error(`política de mapas no válida: ${problems.join("; ")}`);

  const rows = (await tx("tournament_setups")
    .where({ tournament_id: m.tournament.id })
    .whereIn("participant_id", [m.home, m.away])
    .select("participant_id", "preferences")) as { participant_id: string; preferences: MapPreferences }[];
  const prefs = (id: string) => rows.find((r) => r.participant_id === id)?.preferences ?? NO_PREFERENCES;

  const decisions = decideSeries({
    matchId: m.matchId,
    config,
    pool,
    round: m.round,
    games: m.games,
    tournamentSeed: sha(`${nonce}:tournament`),
    matchSeed: sha(`${nonce}:match:${m.slot}`),
    home: prefs(m.home),
    away: prefs(m.away),
    hasReturnMatch: m.tournament.format === "league",
  });
  if (config.policy === "generated")
    for (const d of decisions) {
      // Se genera siempre, para fallar ahora y no al empezar; el secreto no se guarda todavía.
      const map = generatedMap(d.mapId, config, m.tournament.mode);
      if (!config.secret) await storeGeneratedMap(tx, m.tournament.id, map);
    }
  await tx("map_decisions").insert(
    decisions.map((d) => ({ match_id: m.matchId, game_index: d.gameIndex, decision: JSON.stringify(d) })),
  );
  return decisions;
}

/**
 * Pone en la batalla el mapa secreto que le tocaba. Va en la misma transacción que la reserva: o empieza con su mapa, o
 * sigue sin empezar y sin él.
 */
export async function revealSecretMap(tx: Knex, battleId: string): Promise<MapRef | null> {
  const b = await tx("battles")
    .join("map_decisions as d", function () {
      this.on("d.match_id", "battles.match_id").andOn("d.game_index", "battles.game_index");
    })
    .where("battles.id", battleId)
    .first("battles.tournament_id", "battles.mode", "d.decision");
  if (!b) return null;
  const d = b.decision as MapDecision;
  if (d.policy === "generated") {
    const policy = await mapPolicyOf(tx, b.tournament_id);
    await storeGeneratedMap(tx, b.tournament_id, generatedMap(d.mapId, policy!.config, b.mode));
  }
  return { mapId: d.mapId, mapVersion: d.mapVersion };
}

/**
 * Puertos del equipo E. Son para el servidor: devuelven también lo que aún es secreto, así que su respuesta no se enseña
 * sin pasar por `listMapDecisions`.
 */
export const deploymentPorts: Pick<CompetitionPorts<Knex>, "mapDecision" | "deployment"> = {
  async mapDecision(tx, matchId, gameIndex) {
    const r = await tx("map_decisions").where({ match_id: matchId, game_index: gameIndex }).first("decision");
    return (r?.decision as MapDecision | undefined) ?? null;
  },
  async deployment(tx, battleId) {
    const r = await tx("battle_deployments").where({ battle_id: battleId }).first("deployment");
    return (r?.deployment as ResolvedDeployment | undefined) ?? null;
  },
};
