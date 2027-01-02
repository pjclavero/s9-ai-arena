/**
 * v1x:F · La memoria en el camino REAL de una batalla: `run_battle` (reserva, reintento, cierre) con PostgreSQL, y el
 * driver de contenedores con WebSocket y motor reales (contenedor simulado).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryCollector, parsePolicy, type MemoryOffer } from "../../../packages/competition/memory.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { CATALOG_VERSION, loadCatalog } from "../../../packages/module-catalog/loadCatalog.js";
import { ARCHETYPES } from "../../../packages/module-catalog/resolve/archetypes.js";
import { resolveVehicle } from "../../../packages/module-catalog/resolve/index.js";
import { seedDev } from "../../api/src/db/seeds/dev.js";
import { freezePracticeMemory, unpackJson } from "../../api/src/services/memory-battles.js";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { emptyArena } from "../../arena-engine/src/fixtures.js";
import { Battle } from "../../arena-engine/src/sim/battle.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { SandboxHost } from "../../bot-manager/src/sandbox-host.js";
import { FakeBootstrapRunner } from "../../bot-manager/tests/fake-bootstrap-runner.js";
import { makeRunBattleHandler, type BattleContext, type BattleExecution } from "./battle-runner.js";
import { containerAgents } from "./container-agents.js";
import { InfrastructureFailure, SportingFailure } from "./errors.js";
import type { JobRow } from "./queue.js";
import { createBots, insertScheduledBattle, type TestBot } from "./testing/fixtures.js";

let h: TestDbHandle;
let bots: TestBot[];
beforeAll(async () => {
  await initPhysics();
  h = await startTestDb();
  await seedDev(h.db);
  bots = await createBots(h.db, 2, "mem");
}, 120_000);
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  await h.db("memory_spaces").delete();
  await h.db("memory_settings").update({ practice: JSON.stringify(parsePolicy({ enabled: true })) });
});

async function practice(): Promise<string> {
  const id = await insertScheduledBattle(h.db, bots[0], bots[1]);
  await freezePracticeMemory(h.db, id, bots[0].ownerId);
  return id;
}
const execution = (more: Partial<BattleExecution> = {}): BattleExecution => ({
  winner: "A",
  ticks: 42,
  score: { A: 1, B: 0 },
  finalStateHash: "h",
  disqualified: [],
  versions: { engine: "0.5.0", mapChecksum: "sha256:m" },
  memoryByBot: {
    [bots[0].botId]: collected({ individual: { add: { batallas: 1 } } }),
  },
  ...more,
});
let job = 0;
/** Lo que recoge el servidor de un bot. */
function collected(write: object) {
  const c = new MemoryCollector("v1", { maxBytes: 1024, maxWrites: 1 });
  c.add(write);
  return c.collected;
}
async function run(id: string, executor: (ctx: BattleContext) => Promise<BattleExecution>) {
  const n = String(++job).padStart(12, "0");
  await makeRunBattleHandler({ executor })(
    {
      id: `00000000-0000-0000-0000-${n}`,
      kind: "run_battle",
      payload: { battleId: id },
      attempts: 1,
    } as unknown as JobRow,
    { db: h.db, workerId: `w${job}` },
  );
}
const saved = async () => {
  const rows = await h.db("memory_snapshots").orderBy("n");
  return rows.map((r) => unpackJson(r.data));
};
const reason = async (id: string) =>
  (await h.db("memory_journal").where({ battle_id: id, bot_id: bots[0].botId }).first())?.individual;

describe("run_battle con memoria", () => {
  it("la segunda batalla recibe lo que dejó la primera, con las condiciones en que se aprendió", async () => {
    const offers: (MemoryOffer | undefined)[] = [];
    const play = async (ctx: BattleContext) => {
      offers.push(ctx.memory?.[bots[0].botId]);
      expect(ctx.memory).not.toHaveProperty(bots[1].botId); // el rival es de otra cuenta
      return execution();
    };
    const first = await practice();
    await run(first, play);
    await run(await practice(), play);
    expect(offers.map((o) => o?.own?.json ?? null)).toEqual([null, '{"batallas":1}']);
    expect(await saved()).toEqual([{ batallas: 1 }, { batallas: 2 }]);
    const row = await h.db("memory_snapshots").where({ battle_id: first }).first();
    const { seed } = await h.db("battles").where({ id: first }).first();
    expect(row.environment).toMatchObject({ engineVersion: "0.5.0", mapChecksum: "sha256:m", seed });
    expect(row.environment.rulesHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("un fallo técnico no enseña nada; el reintento parte de lo mismo y aprende una vez", async () => {
    const id = await practice();
    const offers: unknown[] = [];
    await expect(
      run(id, async (ctx) => {
        offers.push(ctx.memory);
        throw new InfrastructureFailure("storage_unavailable", "corte");
      }),
    ).rejects.toThrow();
    expect(await saved()).toEqual([]);
    await run(id, async (ctx) => {
      offers.push(ctx.memory);
      return execution();
    });
    expect(offers[1]).toEqual(offers[0]);
    expect(await saved()).toEqual([{ batallas: 1 }]);
  });

  it("límite técnico, derrota por fallo del bot y descalificación no enseñan nada", async () => {
    const limit = await practice();
    await run(limit, async () => execution({ winner: null, endReason: "technical_limit" }));
    expect(await reason(limit)).toBe("not_counted");

    const crash = await practice();
    await run(crash, async () => {
      throw new SportingFailure("bot_crash", bots[1].botId, "revienta", "container");
    }).catch(() => undefined);
    expect(await reason(crash)).toBe("not_counted");

    const dq = await practice();
    await run(dq, async () => execution({ winner: "B", disqualified: [bots[0].botId] }));
    expect(await reason(dq)).toBe("disqualified");
    expect(await saved()).toEqual([]);
  });

  it("si otro trabajador se quedó la batalla, lo que trae el primero se tira", async () => {
    const id = await practice();
    await expect(
      run(id, async () => {
        await h.db("battles").where({ id }).update({ claimed_by: "otro" });
        return execution();
      }),
    ).rejects.toThrow(/battle_busy/);
    expect(await saved()).toEqual([]);
  });

  it("apagada, el ejecutor no recibe nada y no se escribe ninguna fila", async () => {
    await h.db("memory_settings").update({ practice: JSON.stringify(parsePolicy({})) });
    const id = await practice();
    await run(id, async (ctx) => {
      expect(ctx).not.toHaveProperty("memory");
      return execution();
    });
    expect(await saved()).toEqual([]);
    expect(await reason(id)).toBeUndefined();
  });
});

describe("driver de contenedores con memoria", () => {
  const runners: FakeBootstrapRunner[] = [];
  afterEach(() => {
    for (const r of runners.splice(0)) r.closeAll();
  });

  it("entrega a cada contenedor lo de SU bot y devuelve lo aportado por botId", async () => {
    const vehicles = ["1", "2"].map((n) => ({
      botId: `${n.repeat(8)}-1111-4111-8111-111111111111`,
      version: 1,
      vehicleId: `veh_${n}`,
      team: n === "1" ? "red" : "blue",
    }));
    const ruleset = loadRuleset("dm_practice@1", { timeLimitTicks: 30 });
    const engine = await Battle.create({
      battleId: "memdriver",
      seed: "memdriver",
      ruleset,
      map: emptyArena(),
      participants: vehicles.map((v, i) => ({
        id: v.vehicleId,
        botId: `bot_p${i}`,
        team: v.team,
        spec: resolveVehicle(ARCHETYPES.gunner, loadCatalog()),
      })),
      recordReplay: true,
    });
    const runner = new FakeBootstrapRunner((_s, i) => ({
      memory: { schema: "v1", saves: { individual: { set: { soy: i + 1 } } } },
    }));
    runners.push(runner);
    const agents = containerAgents({
      runner,
      provider: {
        async openBattle() {
          const host = await SandboxHost.start({ advertiseHost: "127.0.0.1", bindHost: "127.0.0.1", port: 0 });
          return {
            wss: host.wss,
            port: host.port,
            async plan() {
              const offer = host.offerArtifact(Buffer.from("arena-artifact/v1\n"), "0".repeat(64));
              return {
                imageDigest: `ghcr.io/example/runtime-python@sha256:${"1a".repeat(32)}`,
                env: { ARTIFACT_URL: offer.url, ARTIFACT_TOKEN: offer.token, ARTIFACT_SHA256: offer.sha256 },
                cmd: ["-c", "bootstrap"],
                autoRemove: true,
                startup: offer.signals,
              };
            },
            close: () => host.close(),
          };
        },
      },
      network: "arena",
      engineHost: "127.0.0.1",
      tickIntervalMs: 5,
    });
    const offer = (n: number): MemoryOffer => ({
      maxBytes: 1024,
      maxWrites: 1,
      own: { snapshotId: "s", schema: "v1", json: `{"de":${n}}` },
      inherit: [],
      hasTeam: false,
      team: null,
    });
    const out = await agents.run({
      battleId: "memdriver",
      engine,
      vehicles,
      ruleset,
      catalogVersion: CATALOG_VERSION,
      memory: { [vehicles[0].botId]: offer(1), [vehicles[1].botId]: offer(2) },
    });
    expect(runner.launches.map((l) => (l.welcomeMemory as { individual: unknown } | undefined)?.individual)).toEqual([
      { de: 1 },
      { de: 2 },
    ]);
    expect(out.memoryByBot).toEqual({
      [vehicles[0].botId]: collected({ individual: { set: { soy: 1 } } }),
      [vehicles[1].botId]: collected({ individual: { set: { soy: 2 } } }),
    });
  }, 30_000);
});
