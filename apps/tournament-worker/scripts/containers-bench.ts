/**
 * Un 4v4 clásico y otro con sistemas de vehículo, a ritmo real y con sus ocho bots en contenedores de verdad. El mismo bot
 * (`sentinel`) juega los dos. Mide contenedores, este proceso (que hace de worker, motor y proxy de Docker), observaciones y
 * puntualidad. Lo lanza a mano .github/workflows/engine-cost.yml, plan `containers`, con las imágenes y la red que prepara
 * tests/sdk-containers/run.sh y los límites del worker puestos por fuera. Guía: docs/testing/engine-performance.md.
 *
 *   npx tsx apps/tournament-worker/scripts/containers-bench.ts [--ticks 9000] [--out carpeta]
 *
 * Cada batalla va en un proceso nuevo: clásica, sistemas, sistemas, clásica y, al final, una de cada con bots pesados, que gastan
 * casi todo su límite de CPU.
 *
 * Mide, no decide. Sólo falla si la batalla no llega al final, si un bot no juega o si no se pudo leer algún contenedor.
 */
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { promisify } from "node:util";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { CATALOG_VERSION, loadCatalog } from "../../../packages/module-catalog/loadCatalog.js";
import { ARCHETYPES } from "../../../packages/module-catalog/resolve/archetypes.js";
import { resolveVehicle } from "../../../packages/module-catalog/resolve/index.js";
import { battleSystemsInput, vehicleSpecOf } from "../../../packages/vehicle-systems/battle-input.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "../../../packages/vehicle-systems/examples/vehicles.js";
import { emptyArena } from "../../arena-engine/src/fixtures.js";
import { Battle } from "../../arena-engine/src/sim/battle.js";
import { packArtifact } from "../../bot-manager/src/artifact.js";
import type { ContainerHandle, ContainerRunner } from "../../bot-manager/src/container-runner.js";
import { launchSpecForBot, loadRuntimeImages } from "../../bot-manager/src/bot-launch.js";
import { ProxyContainerRunner } from "../../bot-manager/src/docker-proxy.js";
import { SandboxHost } from "../../bot-manager/src/sandbox-host.js";
import { startDockerSandboxEnv } from "../../bot-manager/tests/docker-sandbox-env.js";
import { containerAgents, type BotLaunchProvider } from "../src/container-agents.js";

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, "../../..");
const NETWORK = "arena";
const PER_SIDE = 4;
const TICK_HZ = 30;
const SAMPLE_MS = 2000;
const PARTS = 10;
const MiB = 2 ** 20;
const bots = Array.from({ length: PER_SIDE * 2 }, (_, i) => `bot_${i + 1}`);

type Kind = "classic" | "systems";
type Runtime = "python" | "node";
/** La mitad de cada equipo en cada lenguaje. */
const runtimeOf = (botId: string): Runtime => (Math.floor(bots.indexOf(botId) / 2) % 2 ? "node" : "python");
const read = (file: string) => readFileSync(join(ROOT, "example-bots", file), "utf8");
/** CPU que gasta un bot pesado en cada turno de 100 ms. Su límite, 0,5 CPU, son 50 ms. */
const HEAVY_MS = 45;
function put(source: string, after: string, line: string): string {
  if (source.split(after).length !== 2) throw new Error(`el bot de ejemplo ya no tiene «${after}»`);
  return source.replace(after, after + line);
}
function artifactsOf(heavy: boolean) {
  let [py, js] = [read("python/sentinel.py"), read("javascript/sentinel.js")];
  if (heavy) {
    const burn = HEAVY_MS / 1000;
    py = put(
      py,
      "    def on_observation(self, observation):\n",
      `        import time\n        until = time.process_time() + ${burn}\n        while time.process_time() < until:\n            pass\n`,
    );
    js = put(
      js,
      "  onObservation(observation) {\n",
      `    const from = process.cpuUsage();\n    for (let u = from; u.user + u.system - from.user - from.system < ${HEAVY_MS * 1000}; ) u = process.cpuUsage();\n`,
    );
  }
  return {
    python: packArtifact([{ path: "bot.py", content: py }]),
    node: packArtifact([
      { path: "bot.js", content: js },
      { path: "package.json", content: JSON.stringify({ type: "module", main: "bot.js" }) },
    ]),
  };
}

const quantile = (xs: readonly number[], q: number): number =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))] ?? NaN;
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

async function createBattle(kind: Kind, ticks: number): Promise<Battle> {
  const systems =
    kind === "systems"
      ? battleSystemsInput(
          EXAMPLE_CATALOG,
          bots.map((botId, i) => ({ botId, config: i % 4 < 2 ? VEHICLE_HOLD : VEHICLE_RACK })),
        )
      : undefined;
  const map = emptyArena();
  map.spawns = ["red", "blue"].flatMap((team, side) =>
    Array.from({ length: PER_SIDE }, (_, i) => ({
      team,
      position: { x: side ? 100 : 20, y: 16 + 16 * i },
      heading: side ? Math.PI : 0,
    })),
  );
  return Battle.create({
    battleId: `bench_${kind}`,
    seed: "containers-bench",
    ruleset: loadRuleset("tdm_mvp@1", {
      timeLimitTicks: ticks,
      scoreToWin: 1_000_000,
      respawn: { enabled: true, delayTicks: 90, rearmPolicy: "self" },
    }),
    map,
    participants: bots.map((botId, i) => ({
      id: `veh_${i + 1}`,
      botId,
      team: i % 2 ? "blue" : "red",
      spec: systems
        ? vehicleSpecOf(systems.vehicles[i].config, EXAMPLE_CATALOG)
        : resolveVehicle(ARCHETYPES.gunner, loadCatalog()),
    })),
    recordReplay: true,
    ...(systems ? { systems } : {}),
  });
}

/** Lo que se ve en el cable: bytes de cada observación y cuánto tarda su orden. */
class Wire {
  bytes: number[] = [];
  answerMs: number[] = [];
  unanswered = 0;
  watch(host: SandboxHost): void {
    host.wss.on("connection", (ws) => {
      let sentAt: number | null = null;
      const send = ws.send.bind(ws) as (...args: unknown[]) => void;
      (ws as { send: unknown }).send = (...args: unknown[]) => {
        const text = String(args[0]);
        if (/"type":\s*"OBSERVATION"/.test(text.slice(0, 400))) {
          if (sentAt !== null) this.unanswered++;
          this.bytes.push(Buffer.byteLength(text));
          sentAt = performance.now();
        }
        send(...args);
      };
      ws.on("message", (data) => {
        if (sentAt === null || !/"type":\s*"COMMAND"/.test(String(data).slice(0, 400))) return;
        this.answerMs.push(performance.now() - sentAt);
        sentAt = null;
      });
    });
  }
}

interface Snapshot {
  /** Un valor por contenedor de bot vivo. */
  memMiB: number[];
  rssMiB: number;
  availableMiB: number;
}
const available = (): number => Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))![1]) / 1024;
const UNIT: Record<string, number> = { B: 1 / MiB, KiB: 1 / 1024, MiB: 1, GiB: 1024 };

async function snapshot(): Promise<Snapshot> {
  const { stdout: ids } = await run("docker", ["ps", "-q", "--filter", "name=^bot-"]);
  const list = ids.split("\n").filter(Boolean);
  const stats = list.length
    ? (await run("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", ...list])).stdout
    : "";
  const memMiB = [...stats.matchAll(/^([\d.]+)([KMG]i)?B \//gm)].map((m) => Number(m[1]) * UNIT[`${m[2] ?? ""}B`]);
  return { memMiB, rssMiB: process.memoryUsage().rss / MiB, availableMiB: available() };
}

/** Metros recorridos y proyectiles vistos en cada décima de la batalla: un bot parado no da la misma carga. */
function activity(battle: Battle, ticks: number) {
  const parts = Array.from({ length: PARTS }, () => ({ distanceM: 0, shots: 0 }));
  const last = new Map<string, { x: number; y: number }>();
  const known = new Set<string>();
  const look = () => {
    if (battle.tick === 0 || battle.isFinished()) return;
    const part = parts[Math.min(PARTS - 1, Math.floor((battle.tick / ticks) * PARTS))];
    for (const v of battle.getVehicles()) {
      const { position } = battle.getPhysics().pose(v.id)!;
      const old = last.get(v.id);
      const d = old ? Math.hypot(position.x - old.x, position.y - old.y) : 0;
      // Más de 10 m de golpe es una reaparición.
      if (d < 10) part.distanceM += d;
      last.set(v.id, { ...position });
    }
    for (const { id } of (battle as any).projectiles as { id: string }[]) {
      if (!known.has(id)) part.shots++;
      known.add(id);
    }
  };
  return { parts, timer: setInterval(look, 100) };
}

async function play(kind: Kind, heavy: boolean, ticks: number, proxyUrl: string, advertiseHost: string) {
  const images = loadRuntimeImages();
  const artifacts = artifactsOf(heavy);
  const before = available();
  const battle = await createBattle(kind, ticks);
  const wire = new Wire();
  const provider: BotLaunchProvider = {
    async openBattle(battleId) {
      const host = await SandboxHost.start({ advertiseHost });
      wire.watch(host);
      return {
        wss: host.wss,
        port: host.port,
        async plan(bot) {
          const runtime = runtimeOf(bot.botId);
          const artifact = artifacts[runtime];
          const offer = host.offerArtifact(artifact.bytes, artifact.hash);
          const spec = launchSpecForBot({
            runtime,
            imageDigest: images[runtime],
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

  const shots: Snapshot[] = [];
  let sampling = true;
  // Al cerrar, `docker stats` falla si un contenedor ya no está. Una lectura perdida no importa; demasiadas, sí (abajo).
  let lostSamples = 0;
  const sampler = (async () => {
    while (sampling) {
      if (battle.tick > 0) {
        await snapshot().then(
          (s) => shots.push(s),
          () => lostSamples++,
        );
      }
      await new Promise((r) => setTimeout(r, SAMPLE_MS));
    }
  })();
  const moved = activity(battle, ticks);
  const loop = monitorEventLoopDelay({ resolution: 5 });
  const mark = () => ({ cpu: process.cpuUsage(), at: performance.now() });
  let start: ReturnType<typeof mark> | undefined;
  let end: ReturnType<typeof mark> | undefined;
  // El contador de un contenedor incluye su arranque: se lee al empezar la batalla y se resta.
  const handles = new Map<string, ContainerHandle>();
  let startupMs: Promise<(readonly [string, number | null])[]> | undefined;
  const edges = setInterval(() => {
    if (!start && battle.tick > 0) {
      start = mark();
      loop.enable();
      startupMs = Promise.all([...handles].map(async ([id, h]) => [id, (await h.cpuMs?.()) ?? null] as const));
      startupMs.catch(() => undefined);
    }
    if (!end && battle.isFinished()) {
      end = mark();
      loop.disable();
    }
  }, 5);
  try {
    const inner = new ProxyContainerRunner(proxyUrl);
    const runner: ContainerRunner = {
      async launch(spec) {
        const handle = await inner.launch(spec);
        handles.set(spec.botId, handle);
        return handle;
      },
    };
    const out = await containerAgents({ runner, provider, network: NETWORK, engineHost: advertiseHost }).run({
      battleId: battle.config.battleId,
      engine: battle,
      vehicles: battle.getVehicles().map((v) => ({ vehicleId: v.id, botId: v.botId, version: 1, team: v.team })),
      ruleset: battle.config.ruleset,
      catalogVersion: kind === "systems" ? EXAMPLE_CATALOG.version : CATALOG_VERSION,
    });
    end ??= mark();
    const seconds = (end.at - start!.at) / 1000;
    const processMs = (end.cpu.user + end.cpu.system - start!.cpu.user - start!.cpu.system) / 1000;
    sampling = false;
    await sampler;

    if (out.result.ticks < ticks) throw new Error(`${kind}: acabó en el tick ${out.result.ticks}`);
    // Con bots pesados, un descalificado es un resultado; con los normales, una medida que no vale.
    if (!heavy && out.result.disqualified.length > 0)
      throw new Error(`${kind}: descalificados ${out.result.disqualified}`);
    const full = shots.filter((s) => s.memMiB.length === bots.length);
    if (full.length < (ticks / TICK_HZ / (SAMPLE_MS / 1000)) * 0.3)
      throw new Error(`${kind}: ${lostSamples} lecturas perdidas`);
    const startup = new Map(await startupMs!);
    const cpuMs = bots.map((id) => (out.cpuMsByBot![id] ?? NaN) - (startup.get(id) ?? NaN));
    if (cpuMs.some((x) => !(x > 0))) throw new Error(`${kind}: contenedor sin CPU medida: ${cpuMs}`);
    const protocol = bots.map((id) => out.diagnosticsByBot![id].protocol!);
    if (
      protocol.some(
        (p) => p.invalidCommands + p.invalidJson + p.reconnects > 0 || (!heavy && p.commandsReceived < ticks / 10),
      )
    ) {
      throw new Error(`${kind}: un bot no jugó bien: ${JSON.stringify(protocol)}`);
    }
    return {
      kind,
      heavy,
      disqualified: out.result.disqualified.length,
      lostSamples,
      startupCpuMs: bots.map((id) => startup.get(id)!),
      ticks: out.result.ticks,
      seconds,
      idealSeconds: ticks / TICK_HZ,
      botsCpu: sum(cpuMs) / 1000 / seconds,
      botCpuMax: Math.max(...cpuMs) / 1000 / seconds,
      botsMemMiB: Math.max(...full.map((s) => sum(s.memMiB))),
      botMemMaxMiB: Math.max(...full.flatMap((s) => s.memMiB)),
      processCpu: processMs / 1000 / seconds,
      processRssMiB: Math.max(...shots.map((s) => s.rssMiB)),
      machineMemMiB: before - Math.min(...shots.map((s) => s.availableMiB)),
      observations: wire.bytes.length,
      observationBytes: {
        p50: quantile(wire.bytes, 0.5),
        p95: quantile(wire.bytes, 0.95),
        max: quantile(wire.bytes, 1),
      },
      answerMs: {
        p50: quantile(wire.answerMs, 0.5),
        p95: quantile(wire.answerMs, 0.95),
        p99: quantile(wire.answerMs, 0.99),
      },
      unanswered: wire.unanswered,
      lateCommands: sum(protocol.map((p) => p.lateCommands)),
      loopDelayMs: { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 },
      activity: moved.parts,
    };
  } finally {
    sampling = false;
    clearInterval(edges);
    clearInterval(moved.timer);
    loop.disable();
    battle.free();
  }
}

const argv = process.argv.slice(2);
const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const ticks = Number(option("--ticks") ?? 9000);
if (!Number.isInteger(ticks) || ticks < 900) throw new Error("--ticks debe ser un entero de 900 o más");
const MARK = "CONTAINERS_BENCH ";
type Sample = Awaited<ReturnType<typeof play>>;
/** Orden de las batallas: las cuatro primeras se compensan entre sí si la máquina cambia de ritmo. */
const RUNS = ["classic", "systems", "systems", "classic", "classic-heavy", "systems-heavy"] as const;

const only = option("--only");
if (only) {
  const env = await startDockerSandboxEnv();
  try {
    const kind = only.startsWith("systems") ? "systems" : "classic";
    console.log(
      MARK + JSON.stringify(await play(kind, only.endsWith("heavy"), ticks, env.proxyUrl, env.advertiseHost)),
    );
  } finally {
    await env.stop();
  }
} else {
  const alone = (name: string): Sample => {
    const args = [...process.execArgv, import.meta.filename, "--only", name, "--ticks", String(ticks)];
    const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 1_200_000, maxBuffer: 64 * MiB });
    const line = r.stdout?.split("\n").find((l) => l.startsWith(MARK));
    if (r.status !== 0 || !line) throw new Error(`no se pudo medir ${name}: ${r.stderr?.slice(-3000)}`);
    console.error(`${name}: medida`);
    return JSON.parse(line.slice(MARK.length));
  };
  const out = option("--out");
  if (out) mkdirSync(out, { recursive: true });
  const all: Sample[] = [];
  for (const name of RUNS) {
    all.push(alone(name));
    // Tras cada batalla: si otra falla, lo medido no se pierde.
    if (out) writeFileSync(join(out, "containers.json"), JSON.stringify(all, null, 1));
  }
  const columns = [all[0], all[3], all[1], all[2], all[4], all[5]];
  const f = (x: number, digits = 2) => x.toFixed(digits);
  const ms = (x: object) =>
    Object.values(x)
      .map((v) => f(v, 1))
      .join(" / ");
  const row = (name: string, of: (x: Sample) => string) => `| ${name} | ${columns.map(of).join(" | ")} |`;
  const text = [
    `### 4v4 a ritmo real con 8 bots en contenedores, ${ticks} ticks, máquina de ${cpus().length} núcleos`,
    "",
    "| Medida | Clásica 1 | Clásica 2 | Sistemas 1 | Sistemas 2 | Clásica, bots pesados | Sistemas, bots pesados |",
    "|---|---|---|---|---|---|---|",
    row(`Duración (s); ideal, ${f(all[0].idealSeconds, 0)}`, (x) => f(x.seconds, 1)),
    row("CPU de los 8 contenedores (núcleos)", (x) => f(x.botsCpu, 3)),
    row("CPU del contenedor que más gasta", (x) => f(x.botCpuMax, 3)),
    row("RAM de los 8 contenedores, máxima (MiB)", (x) => f(x.botsMemMiB, 0)),
    row("RAM del contenedor que más gasta (MiB)", (x) => f(x.botMemMaxMiB, 0)),
    row("CPU de worker, motor y proxy (núcleos)", (x) => f(x.processCpu, 3)),
    row("RAM de worker, motor y proxy, máxima (MiB)", (x) => f(x.processRssMiB, 0)),
    row("RAM disponible que perdió la máquina, máxima (MiB)", (x) => f(x.machineMemMiB, 0)),
    row("Observación, bytes p50 / p95 / máx.", (x) => Object.values(x.observationBytes).join(" / ")),
    row("Respuesta del bot, ms p50 / p95 / p99", (x) => ms(x.answerMs)),
    row("Observaciones enviadas", (x) => String(x.observations)),
    row("Turnos sin responder", (x) => String(x.unanswered)),
    row("Bots descalificados", (x) => String(x.disqualified)),
    row("Órdenes tarde", (x) => String(x.lateCommands)),
    row("Retraso del bucle, ms p50 / p99 / máx.", (x) => ms(x.loopDelayMs)),
    row("Metros por décima de batalla", (x) => x.activity.map((p) => f(p.distanceM, 0)).join(" · ")),
    row("Proyectiles por décima", (x) => x.activity.map((p) => p.shots).join(" · ")),
    "",
  ].join("\n");
  console.log(text);
  if (out) writeFileSync(join(out, "containers.md"), text);
}
