/**
 * v2x:I · Los SDK de ESTA rama, dentro de las imágenes de bots y con el sandbox real (docs/technical/sdk-en-contenedores.md).
 *
 * Opt-in: lo prepara tests/sdk-containers/run.sh, que construye las dos imágenes y deja en RUNTIME_DIGESTS_LOCK sus digests
 * de un registro del propio runner. No publica nada ni toca runtimes/DIGESTS.lock.
 *
 * Es el camino del worker de torneos (containerAgents → proxy → Docker), sin base de datos: el artefacto lo sirve aquí el
 * mismo SandboxHost. La validación y la publicación de un bot las cubre container-battle-e2e.test.ts con la misma lista.
 */
import { execFile, execFileSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { CATALOG_VERSION, loadCatalog } from "../../../packages/module-catalog/loadCatalog.js";
import { ARCHETYPES } from "../../../packages/module-catalog/resolve/archetypes.js";
import { resolveVehicle } from "../../../packages/module-catalog/resolve/index.js";
import { battleSystemsInput, vehicleSpecOf } from "../../../packages/vehicle-systems/battle-input.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "../../../packages/vehicle-systems/examples/vehicles.js";
import { emptyArena } from "../../arena-engine/src/fixtures.js";
import { replayFromBattle, verify, type Replay } from "../../arena-engine/src/replay.js";
import { Battle } from "../../arena-engine/src/sim/battle.js";
import { packArtifact } from "../../bot-manager/src/artifact.js";
import { launchSpecForBot, loadRuntimeImages, type RuntimeImages } from "../../bot-manager/src/bot-launch.js";
import { createSandboxFromEnv } from "../../bot-manager/src/build-worker-wiring.js";
import { withConfig } from "../../bot-manager/src/config.js";
import { ProxyContainerRunner } from "../../bot-manager/src/docker-proxy.js";
import { SandboxHost } from "../../bot-manager/src/sandbox-host.js";
import type { SourceFile } from "../../bot-manager/src/types.js";
import { submission } from "../../bot-manager/tests/fixtures.js";
import type { ContainerRunner } from "../../bot-manager/src/container-runner.js";
import {
  leftoverBotContainers,
  startDockerSandboxEnv,
  type DockerSandboxEnv,
} from "../../bot-manager/tests/docker-sandbox-env.js";
import { containerAgents, type BotLaunchProvider } from "./container-agents.js";
import type { AgentDriverOutput } from "./engine-executor.js";

const ENABLED = process.env.S9_RUN_SDK_CONTAINERS_E2E === "1";
const ROOT = join(import.meta.dirname, "../../..");
/** Las últimas imágenes publicadas sin los sistemas del vehículo en su SDK. */
const OLD_LOCK = join(ROOT, "tests/sdk-containers/SDK-ANTERIOR.lock");
const NETWORK = "arena";
const run = promisify(execFile);

type Runtime = keyof RuntimeImages;
interface BotFile {
  runtime: Runtime;
  file: string;
}
const py = (file: string): BotFile => ({ runtime: "python", file: join("example-bots/python", file) });
const js = (file: string): BotFile => ({ runtime: "node", file: join("example-bots/javascript", file) });

/** El bot tal como lo sube su autor. Un .js sin package.json no sería un módulo ES. */
function filesOf({ runtime, file }: BotFile): SourceFile[] {
  const content = readFileSync(join(ROOT, file), "utf8");
  return runtime === "python"
    ? [{ path: "bot.py", content }]
    : [
        { path: "bot.js", content },
        { path: "package.json", content: JSON.stringify({ type: "module", main: "bot.js" }) },
      ];
}
const artifactOf = (bot: BotFile) => packArtifact(filesOf(bot));

describe.skipIf(!ENABLED)("los SDK de esta rama en contenedores de verdad", () => {
  let env: DockerSandboxEnv;
  let fresh: RuntimeImages;
  let old: RuntimeImages;

  beforeAll(async () => {
    fresh = loadRuntimeImages();
    old = loadRuntimeImages({ RUNTIME_DIGESTS_LOCK: OLD_LOCK });
    env = await startDockerSandboxEnv([process.env.RUNTIME_DIGESTS_LOCK!, OLD_LOCK]);
  });
  afterAll(() => env?.stop());

  /** Lanza los dos bots y juega `battle` hasta el final con el ejecutor del worker. */
  async function play(battle: Battle, bots: readonly BotFile[], images: RuntimeImages) {
    const launched: string[] = [];
    const inner = new ProxyContainerRunner(env.proxyUrl);
    const runner: ContainerRunner = {
      launch: (spec) => {
        launched.push(spec.imageDigest);
        return inner.launch(spec);
      },
    };
    const provider: BotLaunchProvider = {
      async openBattle(battleId) {
        const host = await SandboxHost.start({ advertiseHost: env.advertiseHost });
        return {
          wss: host.wss,
          port: host.port,
          async plan(bot) {
            const source = bots[Number(bot.botId.at(-1)) - 1];
            const artifact = artifactOf(source);
            const offer = host.offerArtifact(artifact.bytes, artifact.hash);
            const spec = launchSpecForBot({
              runtime: source.runtime,
              imageDigest: images[source.runtime],
              botId: bot.botId,
              version: bot.version,
              sessionId: battleId,
              network: NETWORK,
              wsUrl: bot.wsUrl,
              battleToken: bot.battleToken,
              botHandle: bot.wireBotId,
              offer,
              hookPolicy: "warn",
            });
            return { ...spec, startup: offer.signals };
          },
          close: () => host.close(),
        };
      },
    };
    const out = await containerAgents({ runner, provider, network: NETWORK, engineHost: env.advertiseHost }).run({
      battleId: battle.config.battleId,
      engine: battle,
      vehicles: battle.getVehicles().map((v) => ({ vehicleId: v.id, botId: v.botId, version: 1, team: v.team })),
      ruleset: battle.config.ruleset,
      catalogVersion: battle.config.systems ? EXAMPLE_CATALOG.version : CATALOG_VERSION,
    });
    return { out, launched };
  }

  const rules = (timeLimitTicks: number) =>
    loadRuleset("tdm_mvp@1", {
      timeLimitTicks,
      maxConsecutiveTimeouts: 20,
      respawn: { enabled: false, delayTicks: 0 },
    });

  const classicBattle = (archetypes: readonly (keyof typeof ARCHETYPES)[], ticks = 300) =>
    Battle.create({
      battleId: `sdk_${archetypes.join("_")}`,
      seed: "sdk-contenedores",
      ruleset: rules(ticks),
      map: emptyArena(),
      participants: archetypes.map((a, i) => ({
        id: `veh_${i + 1}`,
        botId: `bot_${i + 1}`,
        team: i ? "blue" : "red",
        spec: resolveVehicle(ARCHETYPES[a], loadCatalog()),
      })),
      recordReplay: true,
    });

  const commandsOf = (replay: Replay, vehicleId: string) =>
    replay.commands.filter((c) => c.vehicleId === vehicleId).map((c) => c.command);
  /** Como si viniera de disco. */
  const copy = (replay: Replay): Replay => JSON.parse(JSON.stringify(replay));

  function expectHealthy(out: AgentDriverOutput, botId: string) {
    const d = out.diagnosticsByBot![botId];
    expect(d.startup, botId).toEqual({ ok: true });
    expect(d.protocol, botId).toMatchObject({ helloOk: true, invalidCommands: 0, invalidJson: 0, reconnects: 0 });
    expect(d.protocol!.commandsReceived, botId).toBeGreaterThan(50);
    expect(out.cpuMsByBot![botId], `${botId}: CPU medida en su contenedor`).toBeGreaterThan(0);
  }

  it("la red de los bots no llega a Internet, y al motor sí", async () => {
    const engine = createServer((s) => s.end()).listen(0, "0.0.0.0");
    await once(engine, "listening");
    const connects = (network: string, host: string, port: number) =>
      run("docker", [
        ...["run", "--rm", "--network", network, fresh.python, "-c"],
        `import socket; socket.create_connection(("${host}", ${port}), 4).close()`,
      ]).then(
        () => true,
        (e) => (expect(String(e.stderr)).toMatch(/OSError|TimeoutError|unreachable/), false),
      );
    try {
      // La dirección se busca aquí: así se prueba la red, y no si el contenedor sabe resolver nombres.
      const { address } = await lookup("github.com", { family: 4 });
      expect(await connects(NETWORK, address, 443)).toBe(false);
      // «No llega» es cosa de esta red: el mismo contenedor, en una normal, sí llega. Y en ésta alcanza el motor.
      expect(await connects("bridge", address, 443)).toBe(true);
      expect(await connects(NETWORK, env.advertiseHost, (engine.address() as AddressInfo).port)).toBe(true);
    } finally {
      engine.close();
    }
  }, 60_000);

  it("sentinel.py contra sentinel.js con piezas de ensayo: giran, disparan, gastan y se vuelve a simular igual", async () => {
    const systems = battleSystemsInput(EXAMPLE_CATALOG, [
      { botId: "bot_1", config: VEHICLE_HOLD },
      { botId: "bot_2", config: VEHICLE_RACK },
    ]);
    const battle = await Battle.create({
      battleId: "sdk_sentinel",
      seed: "trial-match",
      ruleset: rules(900),
      map: emptyArena(),
      participants: systems.vehicles.map(({ botId, config }, i) => ({
        id: `veh_${i + 1}`,
        botId,
        team: i ? "blue" : "red",
        spec: vehicleSpecOf(config, EXAMPLE_CATALOG),
      })),
      recordReplay: true,
      systems,
    });
    const stock = () =>
      (battle as any).systems.battle.inventory.holders.map((h: any) =>
        Object.fromEntries(h.containers.map((c: any) => [c.id, c.units])),
      );
    const before = stock();
    // Lo que se va viendo mientras se juega: cuánto ha girado cada montura y qué se responde a sus órdenes.
    const turned = [0, 0];
    const answers = [new Map<string, string>(), new Map<string, string>()];
    const watch = setInterval(() => {
      battle.getVehicles().forEach((v, i) => {
        turned[i] = Math.max(turned[i], Math.abs(v.systems!.offsets.ring ?? 0));
        for (const r of v.systems!.orderResults) if (r.orderId) answers[i].set(r.orderId, r.code ?? r.status);
      });
    }, 10);
    try {
      const { out, launched } = await play(battle, [py("sentinel.py"), js("sentinel.js")], fresh);
      expect(launched).toEqual([fresh.python, fresh.node]);
      expect(out.result.disqualified).toEqual([]);
      const replay = replayFromBattle(battle, out.result);
      const after = stock();
      for (const i of [0, 1]) {
        const who = i ? "sentinel.js" : "sentinel.py";
        expectHealthy(out, `bot_${i + 1}`);
        const orders = commandsOf(replay, `veh_${i + 1}`).flatMap((c) => c.orders ?? []);
        const aims = orders.filter((o: any) => o.action === "aim");
        expect(aims.length, who).toBeGreaterThan(50);
        // Dañado y sin nadie a la vista, también repara: un disparo puede interrumpirlo. Girar, se acepta siempre.
        const replies = aims.flatMap((o: any) => answers[i].get(o.orderId) ?? []);
        expect([...new Set(replies)], who).toEqual(["accepted"]);
        expect(turned[i], `${who}: giro de la montura, en radianes`).toBeGreaterThan(0.2);
        expect(after[i].magazine, `${who}: disparos que le quedan`).toBeLessThan(before[i].magazine);
        expect(after[i].tank, `${who}: combustible que le queda`).toBeLessThan(before[i].tank);
      }

      expect(await verify(copy(replay))).toMatchObject({ matches: true, rejected: null });
      // Y las órdenes cuentan: sin las de un bot, el estado final es otro.
      const without = copy(replay);
      for (const c of without.commands) if (c.vehicleId === "veh_1") delete c.command.orders;
      expect(await verify(without)).toMatchObject({ matches: false, rejected: null });
      console.log(
        `SDK en contenedores: ${JSON.stringify({ before, after, turned, ticks: out.result.ticks, cpuMs: out.cpuMsByBot })}`,
      );
    } finally {
      clearInterval(watch);
      battle.free();
    }
  }, 180_000);

  it("dañados y con un muro entre los dos, los centinelas se paran, reparan la pieza y gastan repuestos", async () => {
    const systems = battleSystemsInput(EXAMPLE_CATALOG, [
      { botId: "bot_1", config: VEHICLE_HOLD },
      { botId: "bot_2", config: VEHICLE_HOLD },
    ]);
    const map = emptyArena();
    map.walls.push({ id: "wall_mid", position: { x: 60, y: 40 }, halfW: 1, halfH: 40 });
    const battle = await Battle.create({
      battleId: "sdk_repair",
      seed: "sdk-contenedores",
      ruleset: rules(300),
      map,
      participants: systems.vehicles.map(({ botId, config }, i) => ({
        id: `veh_${i + 1}`,
        botId,
        team: i ? "blue" : "red",
        spec: vehicleSpecOf(config, EXAMPLE_CATALOG),
      })),
      recordReplay: true,
      systems,
    });
    const cannons = battle.getVehicles().map((v) => v.modules.get("turret_main")!);
    const spares = () =>
      (battle as any).systems.battle.inventory.holders.map(
        (h: any) => h.containers.find((c: any) => c.id === "repair_kit").units,
      );
    const before = spares();
    // El daño se pone a mano, antes de empezar: por eso esta batalla no se vuelve a simular.
    for (const c of cannons) c.hp -= 5;
    try {
      const { out } = await play(battle, [py("sentinel.py"), js("sentinel.js")], fresh);
      expect(out.result.disqualified).toEqual([]);
      const after = spares();
      const replay = replayFromBattle(battle, out.result);
      for (const i of [0, 1]) {
        const who = i ? "sentinel.js" : "sentinel.py";
        expectHealthy(out, `bot_${i + 1}`);
        const orders = commandsOf(replay, `veh_${i + 1}`).flatMap((c) => c.orders ?? []);
        expect(
          orders.filter((o: any) => o.action === "repair"),
          who,
        ).toMatchObject([{ component: "repair_kit", target: "cannon" }]);
        expect(cannons[i].hp, `${who}: salud del cañón`).toBe(cannons[i].spec.hp);
        expect(before[i] - after[i], `${who}: repuestos gastados`).toBe(5);
      }
    } finally {
      battle.free();
    }
  }, 120_000);

  describe("los bots de antes", () => {
    /** Lo que ofrece a un bot el SDK que va dentro de una imagen. */
    const surface = (runtime: Runtime, image: string): Record<string, string[]> =>
      JSON.parse(
        execFileSync("docker", ["run", "--rm", "--network", "none", image, ...SURFACE[runtime]], { encoding: "utf8" }),
      );

    it.each(["python", "node"] as const)(
      "%s: lo que ofrecía el SDK anterior sigue ahí, con sus argumentos obligatorios",
      (rt) => {
        const before = surface(rt, old[rt]);
        const now = surface(rt, fresh[rt]);
        expect(Object.keys(before).length).toBeGreaterThan(10);
        for (const [name, required] of Object.entries(before)) {
          expect(now, name).toHaveProperty([name]);
          // Un argumento nuevo sólo puede ser opcional: no aparece en esta lista.
          expect(now[name], name).toEqual(required);
        }
        // La imagen nueva lleva de verdad el SDK nuevo, y la anterior no.
        const added = rt === "python" ? "find_components" : "findComponents";
        expect([added in now, added in before]).toEqual([true, false]);
      },
    );

    for (const [name, images] of [
      ["anteriores", () => old],
      ["nuevas", () => fresh],
    ] as const)
      it.each([
        ["defender.py contra gunner.js", [py("defender.py"), js("gunner.js")], ["heavy", "gunner"]],
        ["explorer.py contra miner.js", [py("explorer.py"), js("miner.js")], ["scout", "miner"]],
      ] as const)(
        `con las imágenes ${name}, %s juegan una batalla clásica`,
        async (_title, bots, archetypes) => {
          const battle = await classicBattle(archetypes);
          try {
            const { out, launched } = await play(battle, bots, images());
            expect(launched).toEqual(bots.map((b) => images()[b.runtime]));
            expect(out.result.disqualified).toEqual([]);
            const replay = replayFromBattle(battle, out.result);
            for (const i of [1, 2]) {
              expectHealthy(out, `bot_${i}`);
              const moves = commandsOf(replay, `veh_${i}`).filter((c) => c.move && (c.move.throttle || c.move.steer));
              expect(moves.length, `bot_${i} conduce`).toBeGreaterThan(20);
            }
            expect(await verify(copy(replay))).toMatchObject({ matches: true, rejected: null });
          } finally {
            battle.free();
          }
        },
        90_000,
      );
  });

  describe.each([
    [
      "Python",
      py("sentinel.py"),
      /bot\.py, línea \d+: ImportError: cannot import name 'find_components' from 'arena_sdk'/,
    ],
    [
      "JavaScript",
      js("sentinel.js"),
      /bot\.js, línea \d+: SyntaxError: The requested module '@arena\/sdk' does not provide an export named 'findComponents'/,
    ],
  ] as const)("con la imagen anterior, un bot %s que usa el SDK nuevo", (_language, bot, reason) => {
    it("no pasa la validación al subirlo, y el motivo dice qué le falta y en qué línea", async () => {
      const { sandbox } = createSandboxFromEnv({
        DOCKER_PROXY_URL: env.proxyUrl,
        BUILD_SANDBOX_HOST: env.advertiseHost,
        ARENA_NETWORK: NETWORK,
        RUNTIME_DIGESTS_LOCK: OLD_LOCK,
      });
      const artifact = artifactOf(bot);
      const files = filesOf(bot);
      const v = await sandbox!.verify(
        submission(files, { runtime: bot.runtime, archetype: "gunner" }),
        artifact,
        withConfig({}),
      );
      expect(v.protocol.outcome).toBe("failed");
      expect(v.protocol.message).toMatch(reason);
      console.log(`SDK antiguo: ${v.protocol.message}`);
    }, 60_000);

    it("si llega a una batalla, pierde por fallo propio y no se reintenta", async () => {
      const battle = await classicBattle(["gunner", "gunner"]);
      try {
        const failure = await play(battle, [bot, js("gunner.js")], old).then(
          () => null,
          (e) => e,
        );
        expect(failure).toMatchObject({ name: "SportingFailure", code: "bot_crash", botId: "bot_1" });
      } finally {
        battle.free();
      }
    }, 90_000);
  });

  it("no queda ningún contenedor de bot", async () => {
    expect(await leftoverBotContainers(30_000)).toEqual([]);
  }, 60_000);
});

/** Imprime {nombre: argumentos obligatorios} de lo público del paquete y de ArenaBot. */
const SURFACE: Record<Runtime, string[]> = {
  python: [
    "-c",
    `
import inspect, json, arena_sdk
out = {}
def add(name, value):
    if inspect.isfunction(value):
        params = inspect.signature(value).parameters.values()
        out[name] = [p.name for p in params if p.default is p.empty]
    else:
        out[name] = []
for name in arena_sdk.__all__:
    add(name, getattr(arena_sdk, name))
for name, value in vars(arena_sdk.ArenaBot).items():
    if not name.startswith("_"):
        add("ArenaBot." + name, value)
print(json.dumps(out))
`,
  ],
  node: [
    "--input-type=module",
    "-e",
    `
import * as sdk from "@arena/sdk";
// De una función sólo se sabe cuántos argumentos obligatorios tiene.
const need = (f) => (typeof f === "function" && !/^class /.test(f) ? Array.from({ length: f.length }, (_, i) => "arg" + i) : []);
const out = {};
for (const [name, value] of Object.entries(sdk)) out[name] = need(value);
for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(sdk.ArenaBot.prototype)))
  out["ArenaBot." + name] = need(d.value);
console.log(JSON.stringify(out));
`,
  ],
};
