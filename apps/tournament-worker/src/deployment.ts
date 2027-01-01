/** Salida de una batalla de torneo: junta las formaciones guardadas de los dos bandos y las adapta al mapa. */
import type { Knex } from "knex";
import {
  V1_DEFAULTS,
  type CompetitionPorts,
  type FormationSlot,
  type ResolvedDeployment,
} from "../../../packages/competition/contracts.js";
import { resolveDeployment, type DeploySide } from "../../../packages/competition/deployment.js";
import { homeTeamOf } from "../../../packages/competition/sides.js";
import { Battle, type BattleConfig } from "../../arena-engine/src/sim/battle.js";
import { resolveSpawnGroups } from "../../arena-engine/src/sim/modes.js";
import type { StoredFormations } from "../../api/src/services/formations.js";
import type { BattleRow } from "./battle-runner.js";
import { InfrastructureFailure } from "./errors.js";

type LineupPort = Pick<CompetitionPorts<Knex>, "lockedLineup">;

/** Puestos y orden de los bots de un participante. Manda la alineación, si eligió formación. */
async function planOf(
  db: Knex,
  battle: BattleRow,
  participantId: string,
  ports: LineupPort,
): Promise<{ slots: FormationSlot[]; order: string[] } | null> {
  const lineup = await ports.lockedLineup(db, battle.match_id!, participantId);
  const order = lineup
    ? [...lineup.starters].sort((a, b) => a.slot - b.slot).map((s) => s.bot.botId)
    : (
        await db("entries")
          .where({ tournament_id: battle.tournament_id })
          .where((q) => q.where({ bot_id: participantId }).orWhere({ team_id: participantId }))
          .orderBy([{ column: "created_at" }, { column: "id" }])
          .select("bot_id")
      ).map((e: { bot_id: string }) => e.bot_id);
  if (lineup?.formationId) {
    const f = await db("formations").where({ id: lineup.formationId }).first("slots");
    // La alineación eligió una y no está: salir con otra sería cambiarla sin decirlo.
    if (!f) throw new InfrastructureFailure("engine_start_failure", "falta la formación que eligió la alineación");
    return { slots: f.slots, order };
  }
  const setup = await db("tournament_setups")
    .where({ tournament_id: battle.tournament_id, participant_id: participantId })
    .first("formations");
  if (!setup) return null;
  const saved = setup.formations as StoredFormations;
  const policy = await db("tournament_map_policies").where({ tournament_id: battle.tournament_id }).first("config");
  // Con mapa secreto no valen las formaciones pensadas para un mapa, aunque se guardaran antes de hacerlo secreto.
  const chosen = (policy?.config.secret ? undefined : saved.byMap[battle.map_id]) ?? saved.default;
  return chosen ? { slots: chosen.slots, order } : null;
}

/**
 * Resuelve y guarda la salida, o `null` si nadie trae formación (batalla idéntica a la de la V1). Repetir la batalla da
 * la misma salida y la escribe encima.
 */
export async function deployBattle(
  db: Knex,
  battle: BattleRow,
  config: BattleConfig,
  ports: LineupPort = V1_DEFAULTS as LineupPort,
): Promise<ResolvedDeployment | null> {
  if (!battle.match_id || !battle.tournament_id) return null;
  const match = await db("matches").where({ id: battle.match_id }).first("pairing");
  const pairing = (typeof match?.pairing === "string" ? JSON.parse(match.pairing) : match?.pairing) as
    { home: string | null; away: string | null } | undefined;
  if (!pairing?.home || !pairing.away) return null;

  const homeTeam = homeTeamOf(battle);
  const teams = [...new Set(config.participants.map((p) => p.team))].sort();
  const plans = new Map<string, Awaited<ReturnType<typeof planOf>>>();
  for (const team of teams)
    plans.set(team, await planOf(db, battle, team === homeTeam ? pairing.home : pairing.away, ports));
  if ([...plans.values()].every((p) => !p)) return null;

  const groups = resolveSpawnGroups(teams, config.map);
  const starts = new Map((await Battle.defaultStarts(config)).map((s) => [s.botId, s]));
  const sides = teams.map((team): DeploySide => {
    const plan = plans.get(team) ?? null;
    return {
      group: groups.get(team) ?? team,
      slots: plan?.slots ?? null,
      vehicles: config.participants
        .filter((p) => p.team === team)
        .map((p) => {
          const s = starts.get(p.botId)!;
          const place = plan ? plan.order.indexOf(p.botId) : -1;
          return {
            botId: p.botId,
            // 0 = no estaba en el orden guardado: sin puesto propio, se le busca hueco.
            slot: place + 1,
            radiusM: p.spec.radiusM,
            turretArcRad: s.turretArcRad,
            v1: { x: s.x, y: s.y, heading: s.heading },
          };
        }),
    };
  });
  const resolved = resolveDeployment(config.map, sides);
  if (resolved)
    await db("battle_deployments")
      .insert({ battle_id: battle.id, deployment: JSON.stringify(resolved) })
      .onConflict("battle_id")
      .merge(["deployment"]);
  return resolved;
}
