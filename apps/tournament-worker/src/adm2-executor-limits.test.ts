/**
 * V1 ADM-2 · El ejecutor de batallas (`containerAgents`) lee los límites de bots y el factor del tope de tiempo
 * EN CALIENTE: una vez por batalla, al arrancarla (una en curso conserva los suyos). Sin Docker: motor,
 * ProtocolServer y SandboxHost REALES; los contenedores los fabrica `FakeBootstrapRunner` (como OLA2-MF).
 *
 * Mutantes en `scripts/adm2-adm4b-mutants.py`.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadRuleset, maxBattleTicks } from "../../../packages/game-rules/index.js";
import { loadCatalog, CATALOG_VERSION } from "../../../packages/module-catalog/loadCatalog.js";
import { resolveVehicle } from "../../../packages/module-catalog/resolve/index.js";
import { ARCHETYPES } from "../../../packages/module-catalog/resolve/archetypes.js";
import { Battle, type Participant } from "../../arena-engine/src/sim/battle.js";
import { emptyArena } from "../../arena-engine/src/fixtures.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { SandboxHost } from "../../bot-manager/src/sandbox-host.js";
import {
  DEFAULT_LIMITS,
  type ContainerHandle,
  type ContainerLimits,
  type SandboxSpec,
} from "../../bot-manager/src/container-runner.js";
import { FakeBootstrapRunner, type FakeBootstrapBehaviour } from "../../bot-manager/tests/fake-bootstrap-runner.js";
import { containerAgents, type BotLaunchProvider } from "./container-agents.js";
import type { AgentDriverInput } from "./engine-executor.js";
import { BattleResourceRegistry } from "./battle-resources.js";
import { InfrastructureFailure } from "./errors.js";

const IMAGE = `ghcr.io/example/runtime-python@sha256:${"1a".repeat(32)}`;
const BOTS = [
  { botId: "11111111-1111-4111-8111-111111111111", version: 1, vehicleId: "veh_1", team: "red" },
  { botId: "22222222-2222-4222-8222-222222222222", version: 1, vehicleId: "veh_2", team: "blue" },
];

/** Runner falso que apunta los límites con los que se pidió cada contenedor. */
class RecordingRunner extends FakeBootstrapRunner {
  readonly limits: ContainerLimits[] = [];
  constructor(per: (i: number) => FakeBootstrapBehaviour = () => ({})) {
    super((_s, i) => per(i));
  }
  override async launch(spec: SandboxSpec): Promise<ContainerHandle> {
    this.limits.push(spec.limits);
    return super.launch(spec);
  }
}

const runners: RecordingRunner[] = [];
afterEach(() => {
  for (const r of runners.splice(0)) r.closeAll();
});
beforeAll(async () => {
  await initPhysics();
});

function provider(): BotLaunchProvider {
  return {
    async openBattle() {
      const host = await SandboxHost.start({ advertiseHost: "127.0.0.1", bindHost: "127.0.0.1", port: 0 });
      return {
        wss: host.wss,
        port: host.port,
        async plan() {
          const offer = host.offerArtifact(Buffer.from("arena-artifact/v1\n"), "0".repeat(64));
          return {
            imageDigest: IMAGE,
            env: { ARTIFACT_URL: offer.url, ARTIFACT_TOKEN: offer.token, ARTIFACT_SHA256: offer.sha256 },
            cmd: ["-c", "bootstrap"],
            autoRemove: true,
            startup: offer.signals,
          };
        },
        close: () => host.close(),
      };
    },
  };
}

async function input(battleId: string, ticks = 60): Promise<AgentDriverInput> {
  const catalog = loadCatalog();
  const ruleset = loadRuleset("dm_practice@1", { timeLimitTicks: ticks });
  const participants: Participant[] = BOTS.map((b, i) => ({
    id: b.vehicleId,
    botId: `bot_p${i}`,
    team: b.team,
    spec: resolveVehicle(ARCHETYPES.gunner, catalog),
  }));
  const engine = await Battle.create({
    battleId,
    seed: "adm2",
    ruleset,
    map: emptyArena(),
    participants,
    recordReplay: true,
  });
  return { battleId, engine, vehicles: BOTS, ruleset, catalogVersion: CATALOG_VERSION, owner: "w:job:1" };
}

const T = { sandboxStartupMs: 3_000, botExecutionMs: 1_500 };

describe("ADM-2 · límites de batalla en caliente en el ejecutor", () => {
  it("ADM2_LIMITES_BOT_POR_BATALLA: cada batalla usa los límites vigentes AL ARRANCAR, iguales para todos sus bots", async () => {
    let current: ContainerLimits = { ...DEFAULT_LIMITS };
    const runner = new RecordingRunner();
    runners.push(runner);
    const agents = containerAgents({
      runner,
      provider: provider(),
      network: "arena",
      engineHost: "127.0.0.1",
      tickIntervalMs: 5,
      timeouts: T,
      resources: new BattleResourceRegistry(),
      termGraceS: 1,
      limits: () => current,
    });
    await agents.run(await input("adm2-lim-1"));
    expect(runner.limits.map((l) => l.memoryBytes)).toEqual([256 * 1024 * 1024, 256 * 1024 * 1024]);
    current = { ...DEFAULT_LIMITS, cpus: 1, memoryBytes: 512 * 1024 * 1024 };
    await agents.run(await input("adm2-lim-2"));
    expect(runner.limits.slice(2)).toEqual([current, current]);
    expect(runner.limits.slice(2).every((l) => l.cpus === 1)).toBe(true);
  }, 30_000);

  it("ADM2_FACTOR_TOPE_TIEMPO: el factor del tope de tiempo se lee de la función al arrancar la batalla", async () => {
    // 3000 ticks × 5 ms = 15 s teóricos; con factor 2 y esta gracia el tope es EXACTAMENTE 300 ms (como OLA2-MF).
    const inp = await input("adm2-gf", 3000);
    const grace = 300 - 2 * maxBattleTicks(inp.ruleset) * 5;
    let factor = 2;
    const runner = new RecordingRunner(() => ({ idle: true }));
    runners.push(runner);
    const agents = containerAgents({
      runner,
      provider: provider(),
      network: "arena",
      engineHost: "127.0.0.1",
      tickIntervalMs: 5,
      timeouts: T,
      resources: new BattleResourceRegistry(),
      termGraceS: 1,
      graceMs: grace,
      guardFactor: () => factor,
    });
    const err = await agents.run(inp).catch((e) => e);
    expect(err).toBeInstanceOf(InfrastructureFailure);
    expect(err.code).toBe("battle_timeout");
    expect(String(err.message)).toMatch(/tras 300 ms/);
    factor = 2.02; // 15 000 × 2,02 + gracia = 600 ms
    const err2 = await agents.run(await input("adm2-gf2", 3000)).catch((e) => e);
    expect(err2.code).toBe("battle_timeout");
    expect(String(err2.message)).toMatch(/tras 600 ms/);
  }, 30_000);
});
