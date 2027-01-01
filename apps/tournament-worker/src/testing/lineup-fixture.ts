/**
 * v1x:D · Dos equipos de 4 titulares y 2 suplentes, con la API y el worker conectados con SUS roles de PostgreSQL: lo que
 * no tengan concedido falla también aquí. El tiempo se adelanta moviendo los plazos en la base, nunca esperando.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "../../../api/src/testing/test-db.js";
import { DEV_USERS, seedDev } from "../../../api/src/db/seeds/dev.js";
import { tokenFor } from "../../../api/src/testing/helpers.js";
import { createApp } from "../../../api/src/app.js";
import { FakeBotManager } from "../../../api/src/services/bot-manager.js";
import type { BattleContext, BattleExecution, BattleRunnerDeps } from "../battle-runner.js";
import { makeRunBattleHandler } from "../battle-runner.js";
import { handleGenerateSchedule } from "../scheduler.js";
import type { JobRow } from "../queue.js";
import { createPublishedBot } from "./fixtures.js";

export interface FixtureTeam {
  id: string;
  captain: string;
  captainId: string;
  /** 0-3 titulares, 4-5 suplentes. El 5 es de otra persona del equipo (`mate`). */
  bots: string[];
  mate: string;
  mateId: string;
}
export type Call = (
  method: "get" | "put" | "post" | "delete",
  path: string,
  token?: string | null,
  body?: object,
) => request.Test;

export interface LineupFixture {
  h: TestDbHandle;
  app: Express;
  call: Call;
  tokens: { user: string; organizer: string; moderator: string; admin: string };
  red: FixtureTeam;
  blue: FixtureTeam;
  /** Torneo 4v4 abierto, con los dos equipos inscritos con sus suplentes. `policy: null` = como en la V1. */
  openTournament(
    policy: object | null,
    opts?: { games?: number; reserves?: boolean; maps?: string[] },
  ): Promise<string>;
  close(tournamentId: string): Promise<{ matchId: string; battleIds: string[] }>;
  /** Adelanta el reloj de ese torneo: resta minutos a plazos y trabajos. */
  advance(tournamentId: string, minutes: number): Promise<void>;
  /** Ejecuta una batalla con el worker de verdad y un motor de mentira que gana A. */
  play(battleId: string, deps?: Partial<BattleRunnerDeps>): Promise<BattleContext>;
  stop(): Promise<void>;
}

export const pick = (ids: string[], version = 1) => ids.map((botId, i) => ({ slot: i + 1, botId, version }));
export const refs = (ids: string[], version = 1) => ids.map((botId) => ({ botId, version }));
/** El primer enfrentamiento es a las 2 horas; se bloquea 10 minutos antes. */
export const policyOf = (extra: object = {}) => ({
  policy: "strategic",
  maxReserves: 2,
  lockMinutesBefore: 10,
  roundIntervalMinutes: 60,
  firstMatchAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
  reveal: "at_start",
  ...extra,
});

export async function startLineupFixture(): Promise<LineupFixture> {
  const h = await startTestDb();
  await seedDev(h.db);
  const app = createApp({
    db: await h.as("s9_api"),
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
  });
  const call: Call = (method, path, token, body) => {
    const r = request(app)[method](path);
    if (token) void r.set("Authorization", `Bearer ${token}`);
    return body ? r.send(body) : r;
  };
  const person = async (name: string, role: string) => {
    const email = `${name}@example.test`;
    const [{ id }] = await h.db("users").insert({ email, password_hash: "x", display_name: name }).returning("id");
    await h.db("user_roles").insert({ user_id: id, role });
    return { id: id as string, token: await tokenFor(h.db, email) };
  };
  const team = async (name: string): Promise<FixtureTeam> => {
    const captain = await person(`capitan-${name}`, "team_captain");
    const mate = await person(`companero-${name}`, "developer");
    const [{ id }] = await h
      .db("teams")
      .insert({ name: `Equipo ${name}`, captain_id: captain.id })
      .returning("id");
    await h.db("team_members").insert([
      { team_id: id, user_id: captain.id, role: "captain" },
      { team_id: id, user_id: mate.id, role: "member" },
    ]);
    const bots: string[] = [];
    for (let i = 0; i < 6; i++) {
      const b = await createPublishedBot(h.db, `${name}-${i + 1}`, { ownerId: i === 5 ? mate.id : captain.id });
      await h.db("bots").where({ id: b.botId }).update({ team_id: id });
      bots.push(b.botId);
    }
    return { id, captain: captain.token, captainId: captain.id, bots, mate: mate.token, mateId: mate.id };
  };
  const red = await team("rojo");
  const blue = await team("azul");
  const tokens = {
    user: await tokenFor(h.db, DEV_USERS.user),
    organizer: await tokenFor(h.db, DEV_USERS.organizer),
    moderator: await tokenFor(h.db, DEV_USERS.moderator),
    admin: await tokenFor(h.db, DEV_USERS.admin),
  };
  const must = async (r: request.Test, status: number) => {
    const res = await r;
    if (res.status !== status) throw new Error(`${res.status} en vez de ${status}: ${JSON.stringify(res.body)}`);
    return res.body;
  };

  return {
    h,
    app,
    call,
    tokens,
    red,
    blue,
    async openTournament(policy, { games = 1, reserves = policy !== null, maps } = {}) {
      const t = await must(
        call("post", "/tournaments", tokens.organizer, {
          name: `alineaciones-${randomUUID().slice(0, 8)}`,
          format: "teams",
          mode: "team_deathmatch",
          rulesetId: "team-deathmatch-mvp",
          rules: { preset: "team_deathmatch", teamSize: 4 },
          roundsPerPairing: games,
          ...(maps ? { mapPool: maps } : {}),
        }),
        201,
      );
      if (policy)
        await must(call("put", `/tournaments/${t.id}/roster-policy`, tokens.organizer, { policy, version: 0 }), 200);
      for (const side of [red, blue]) {
        const members = refs(side.bots.slice(0, 4));
        await must(call("post", `/tournaments/${t.id}/team-entries`, side.captain, { teamId: side.id, members }), 201);
        if (!reserves) continue;
        const consent = { teamId: side.id, version: 1 };
        await must(call("put", `/tournaments/${t.id}/team-consents/${side.bots[5]}`, side.mate, consent), 200);
        const body = { reserves: refs(side.bots.slice(4)), version: 0 };
        await must(call("put", `/tournaments/${t.id}/teams/${side.id}/roster`, side.captain, body), 200);
      }
      return t.id;
    },
    async close(tournamentId) {
      await must(call("post", `/tournaments/${tournamentId}/actions/close-entries`, tokens.organizer, {}), 200);
      await handleGenerateSchedule({ payload: { tournamentId } } as unknown as JobRow, {
        db: await h.as("s9_worker"),
        workerId: "lineups",
      });
      const match = await h.db("matches").where({ tournament_id: tournamentId }).first("id");
      const battleIds = await h.db("battles").where({ match_id: match.id }).orderBy("game_index").pluck("id");
      return { matchId: match.id, battleIds };
    },
    async advance(tournamentId, minutes) {
      const back = (col: string) => h.db.raw(`?? - ? * interval '1 minute'`, [col, minutes]);
      await h
        .db("match_lineup_windows")
        .where({ tournament_id: tournamentId })
        .update({ lock_at: back("lock_at"), starts_at: back("starts_at") });
      await h
        .db("jobs")
        .whereRaw("payload->>'battleId' IN (SELECT id::text FROM battles WHERE tournament_id = ?)", [tournamentId])
        .update({ run_after: back("run_after") });
    },
    async play(battleId, deps = {}) {
      let seen: BattleContext | undefined;
      const executor = async (ctx: BattleContext): Promise<BattleExecution> => {
        seen = ctx;
        return {
          winner: "A",
          ticks: 1,
          score: { A: 1, B: 0 },
          finalStateHash: "h",
          disqualified: [],
          versions: { engine: "test" },
        };
      };
      await makeRunBattleHandler({ executor, ...deps })(
        { id: randomUUID(), kind: "run_battle", payload: { battleId }, attempts: 1 } as unknown as JobRow,
        { db: await h.as("s9_worker"), workerId: "lineups" },
      );
      return seen!;
    },
    stop: () => h.stop(),
  };
}
