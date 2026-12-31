/**
 * TD-085 · El tournament-worker y el tamaño de los torneos, con PostgreSQL real: el total de la fórmula compartida es el
 * de las batallas que acaban existiendo, y un calendario que no cabe en el límite del torneo no crea NADA.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { seedDev, DEFAULT_RULESET_ID, DEV_USERS } from "../../api/src/db/seeds/dev.js";
import { buildTournamentRules } from "../../api/src/services/battle-rules.js";
import { tournamentBattles, type TournamentFormat } from "../../../packages/game-rules/tournament-size.js";
import { TournamentWorker } from "./worker.js";
import { makeRunBattleHandler } from "./battle-runner.js";
import { commitSeedBatch, handleGenerateSchedule } from "./scheduler.js";
import { handleProcessResult } from "./results.js";
import { createBots, type TestBot } from "./testing/fixtures.js";
import type { JobRow } from "./queue.js";

let h: TestDbHandle;
let bots: TestBot[];
let teams: string[];
let organizerId: string;
let seq = 0;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  organizerId = (await h.db("users").where({ email: DEV_USERS.organizer }).first()).id;
  bots = await createBots(h.db, 9, "size");
  teams = [];
  for (let i = 0; i < 4; i++) {
    const [t] = await h
      .db("teams")
      .insert({ name: `size-${i}`, captain_id: organizerId })
      .returning("id");
    teams.push(t.id);
  }
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

/** Torneo ya cerrado, con `count` inscritos (equipos de 2 en `teams`), listo para generar su calendario. */
async function closed(
  format: TournamentFormat,
  count: number,
  o: { rounds?: number | null; limit?: number | null } = {},
): Promise<string> {
  const rules = await buildTournamentRules(h.db, {
    mode: "deathmatch",
    rulesetId: DEFAULT_RULESET_ID,
    format: "round_robin",
    rules: undefined,
    budgetCredits: null,
    catalogVersion: null,
  });
  if (o.limit) rules!.tournamentMaxBattles = o.limit;
  const seeds = ["una", "dos"];
  const [t] = await h
    .db("tournaments")
    .insert({
      name: `size-${++seq}`,
      format,
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      rules: o.limit === null ? null : JSON.stringify(rules),
      rounds_per_pairing: o.rounds ?? null,
      state: "closed",
      seeds_revealed: JSON.stringify(seeds),
      seed_commitment: commitSeedBatch(seeds),
      created_by: organizerId,
    })
    .returning("id");
  const list = format === "teams" ? bots.slice(0, count * 2) : bots.slice(0, count);
  for (const [i, b] of list.entries()) {
    await h.db("entries").insert({
      tournament_id: t.id,
      bot_id: b.botId,
      version: 1,
      loadout_revision: 1,
      frozen: true,
      team_id: format === "teams" ? teams[Math.floor(i / 2)] : null,
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
    });
  }
  return t.id as string;
}

const generate = (tournamentId: string) =>
  handleGenerateSchedule({ id: "0", payload: { tournamentId } } as unknown as JobRow, {
    db: h.db,
    workerId: "size-sched",
  });

async function traces(tid: string) {
  const battles = (await h.db("battles").where({ tournament_id: tid }).select("id")).map((b: { id: string }) => b.id);
  const jobs = await h.db("jobs").whereRaw("payload->>'battleId' = ANY(?)", [battles]);
  const t = await h.db("tournaments").where({ id: tid }).first();
  return {
    state: t.state,
    catalog: t.catalog_version,
    matches: (await h.db("matches").where({ tournament_id: tid })).length,
    battles: battles.length,
    jobs: jobs.length,
  };
}

/** Juega todo lo encolado; `winner` decide cada batalla (en la partida 1 el bando A es el local). */
async function playAll(winner: (slot: string) => "A" | "B"): Promise<void> {
  const w = new TournamentWorker({
    db: h.db,
    workerId: `size-${++seq}`,
    handlers: {
      run_battle: makeRunBattleHandler({
        executor: async ({ battle }) => {
          const { match_id } = battle as unknown as { match_id: string };
          const m = await h.db("matches").where({ id: match_id }).first("slot");
          const win = winner(m.slot);
          return {
            winner: win,
            ticks: 100,
            score: { A: win === "A" ? 1 : 0, B: win === "B" ? 1 : 0 },
            finalStateHash: "h",
            disqualified: [],
            versions: { engine: "0.5.0" },
          };
        },
      }),
      process_result: handleProcessResult,
      update_standings: async () => {},
    },
  });
  for (let i = 0; i < 60; i++) if ((await w.drain(1000, new Date(Date.now() + 3_600_000 * (i + 1)))) === 0) return;
  throw new Error("la cola no se vació");
}

describe("TD-085 · el total calculado es el que se juega", () => {
  const cases: [TournamentFormat, number][] = [
    ["round_robin", 5],
    ["league", 4],
    ["teams", 4],
    ...[2, 3, 5, 6, 9].flatMap((n): [TournamentFormat, number][] => [
      ["single_elimination", n],
      ["double_elimination", n],
      ["swiss", n],
    ]),
  ];
  it.each(cases)(
    "TD085_REAL %s con %i: tantas batallas en la BD como dice la fórmula",
    async (format, n) => {
      const seen: number[] = [];
      // El invicto gana la gran final, o la pierde (y entonces se juega la segunda).
      const scripts: ((slot: string) => "A" | "B")[] = [() => "A", (slot) => (slot === "GF" ? "B" : "A")];
      for (const winner of scripts) {
        const tid = await closed(format, n);
        await generate(tid);
        await playAll(winner);
        const t = await traces(tid);
        expect(t.state).toBe("finished");
        seen.push(t.battles);
      }
      const { min, max } = tournamentBattles(format, n);
      expect([Math.min(...seen), Math.max(...seen)]).toEqual([min, max]);
    },
    120_000,
  );
});

describe("TD-085 · un calendario que no cabe no se crea", () => {
  const NOTHING = { state: "closed", catalog: null, matches: 0, battles: 0, jobs: 0 };

  it("TD085_WORKER_RECHAZA uno más que el límite: error claro y ni una escritura; justo en el límite, se genera", async () => {
    const over = await closed("round_robin", 4, { limit: 5 }); // 6 batallas
    await expect(generate(over)).rejects.toThrow(/tournament_too_many_battles: con 4 participantes serían 6 batallas/);
    expect(await traces(over)).toEqual(NOTHING);
    const fits = await closed("round_robin", 4, { limit: 6 });
    await generate(fits);
    const t = await traces(fits);
    expect(t).toMatchObject({ state: "running", matches: 6, battles: 6, jobs: 6 });
    expect(t.catalog).toBeTruthy();
  });

  it("TD085_WORKER_TOTAL cuenta las rondas que aún no existen y las partidas de cada enfrentamiento", async () => {
    // Suizo de 4: la primera ronda son 2 batallas, pero el torneo entero son 4.
    const swiss = await closed("swiss", 4, { limit: 3 });
    await expect(generate(swiss)).rejects.toThrow(/tournament_too_many_battles/);
    expect(await traces(swiss)).toEqual(NOTHING);
    const rounds = await closed("single_elimination", 4, { limit: 8, rounds: 3 }); // 3 × 3
    await expect(generate(rounds)).rejects.toThrow(/serían 9 batallas/);
    expect(await traces(rounds)).toEqual(NOTHING);
  });

  it("TD085_WORKER_EQUIPOS en un torneo por equipos cuenta equipos, no bots", async () => {
    const tid = await closed("teams", 3, { limit: 3 }); // 3 equipos, 6 bots
    await generate(tid);
    expect(await traces(tid)).toMatchObject({ state: "running", battles: 3 });
  });

  it("TD085_WORKER_ANTIGUO sin límite propio vale el techo fijo, haya o no copia de reglas", async () => {
    for (const limit of [undefined, null]) {
      const huge = await closed("round_robin", 4, { limit, rounds: 2_147_483_647 });
      await expect(generate(huge)).rejects.toThrow(/el límite del torneo es 500/);
      expect(await traces(huge)).toEqual(NOTHING);
      const big = await closed("round_robin", 4, { limit, rounds: 26 }); // 156: más que el límite de fábrica
      await generate(big);
      expect(await traces(big)).toMatchObject({ state: "running", battles: 156 });
    }
  });

  it("TD085_WORKER_AJUSTE bajar el ajuste después no impide generar un torneo que ya se cerró", async () => {
    await h.db("system_settings").insert({ key: "tournaments.max_battles", value: JSON.stringify(10) });
    try {
      const tid = await closed("round_robin", 6, { limit: 150 }); // 15
      await generate(tid);
      expect(await traces(tid)).toMatchObject({ state: "running", battles: 15 });
    } finally {
      await h.db("system_settings").where({ key: "tournaments.max_battles" }).delete();
    }
  });
});
