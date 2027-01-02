/**
 * Un 4v4 clásico y otro con sistemas de vehículo, a ritmo real y con sus ocho bots en contenedores de verdad. El mismo bot
 * (`sentinel`) juega los dos. Mide contenedores, este proceso (que hace de worker, motor y proxy de Docker), observaciones y
 * puntualidad. Lo lanza a mano .github/workflows/engine-cost.yml, plan `containers`, con las imágenes y la red que prepara
 * tests/sdk-containers/run.sh y los límites del worker puestos por fuera. Guía: docs/testing/engine-performance.md.
 *
 *   npx tsx apps/tournament-worker/scripts/containers-bench.ts [--ticks 9000] [--out carpeta]
 *
 * Mide, no decide. Sólo falla si la batalla no llega al final, si un bot no juega o si no se pudo leer algún contenedor.
 */
import { execFile } from "node:child_process";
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
const ARTIFACTS = {
  python: packArtifact([{ path: "bot.py", content: read("python/sentinel.py") }]),
  node: packArtifact([
    { path: "bot.js", content: read("javascript/sentinel.js") },
    { path: "package.json", content: JSON.stringify({ type: "module", main: "bot.js" }) },
  ]),
};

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

async function play(kind: Kind, ticks: number, proxyUrl: string, advertiseHost: string) {
  const images = loadRuntimeImages();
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
          const artifact = ARTIFACTS[runtime];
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
  let sampleError: unknown;
  const sampler = (async () => {
    while (sampling) {
      if (battle.tick > 0) shots.push(await snapshot());
      await new Promise((r) => setTimeout(r, SAMPLE_MS));
    }
  })().catch((e) => (sampleError = e));
  const moved = activity(battle, ticks);
  const loop = monitorEventLoopDelay({ resolution: 5 });
  let start: { cpu: NodeJS.CpuUsage; at: number } | undefined;
  const firstTick = setInterval(() => {
    if (start || battle.tick === 0) return;
    start = { cpu: process.cpuUsage(), at: performance.now() };
    loop.enable();
  }, 5);
  try {
    const runner = new ProxyContainerRunner(proxyUrl);
    const out = await containerAgents({ runner, provider, network: NETWORK, engineHost: advertiseHost }).run({
      battleId: battle.config.battleId,
      engine: battle,
      vehicles: battle.getVehicles().map((v) => ({ vehicleId: v.id, botId: v.botId, version: 1, team: v.team })),
      ruleset: battle.config.ruleset,
      catalogVersion: kind === "systems" ? EXAMPLE_CATALOG.version : CATALOG_VERSION,
    });
    const seconds = (performance.now() - start!.at) / 1000;
    const used = process.cpuUsage(start!.cpu);
    loop.disable();
    sampling = false;
    await sampler;
    if (sampleError) throw sampleError;

    if (out.result.ticks < ticks) throw new Error(`${kind}: acabó en el tick ${out.result.ticks}`);
    if (out.result.disqualified.length > 0) throw new Error(`${kind}: descalificados ${out.result.disqualified}`);
    const full = shots.filter((s) => s.memMiB.length === bots.length);
    if (full.length < (ticks / TICK_HZ / (SAMPLE_MS / 1000)) * 0.3) throw new Error(`${kind}: faltan lecturas`);
    const cpuMs = bots.map((id) => out.cpuMsByBot![id] ?? NaN);
    if (cpuMs.some((x) => !(x > 0))) throw new Error(`${kind}: contenedor sin CPU medida: ${cpuMs}`);
    const protocol = bots.map((id) => out.diagnosticsByBot![id].protocol!);
    if (protocol.some((p) => p.invalidCommands + p.invalidJson + p.reconnects > 0 || p.commandsReceived < ticks / 10)) {
      throw new Error(`${kind}: un bot no jugó bien: ${JSON.stringify(protocol)}`);
    }
    return {
      kind,
      ticks: out.result.ticks,
      seconds,
      idealSeconds: ticks / TICK_HZ,
      botsCpu: sum(cpuMs) / 1000 / seconds,
      botCpuMax: Math.max(...cpuMs) / 1000 / seconds,
      botsMemMiB: Math.max(...full.map((s) => sum(s.memMiB))),
      botMemMaxMiB: Math.max(...full.flatMap((s) => s.memMiB)),
      processCpu: (used.user + used.system) / 1e6 / seconds,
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
    clearInterval(firstTick);
    clearInterval(moved.timer);
    loop.disable();
    battle.free();
  }
}

const argv = process.argv.slice(2);
const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const ticks = Number(option("--ticks") ?? 9000);
if (!Number.isInteger(ticks) || ticks < 900) throw new Error("--ticks debe ser un entero de 900 o más");
const env = await startDockerSandboxEnv();
try {
  const a = await play("classic", ticks, env.proxyUrl, env.advertiseHost);
  const b = await play("systems", ticks, env.proxyUrl, env.advertiseHost);
  const f = (x: number, digits = 2) => x.toFixed(digits);
  const ms = (x: object) =>
    Object.values(x)
      .map((v) => f(v, 1))
      .join(" / ");
  const row = (name: string, of: (x: typeof a) => string) => `| ${name} | ${of(a)} | ${of(b)} |`;
  const text = [
    `### 4v4 a ritmo real con 8 bots en contenedores, ${ticks} ticks, máquina de ${cpus().length} núcleos`,
    "",
    "| Medida | Clásica | Con sistemas |",
    "|---|---|---|",
    row(`Duración (s); ideal, ${f(a.idealSeconds, 0)}`, (x) => f(x.seconds, 1)),
    row("CPU de los 8 contenedores (núcleos)", (x) => f(x.botsCpu)),
    row("CPU del contenedor que más gasta", (x) => f(x.botCpuMax, 3)),
    row("RAM de los 8 contenedores, máxima (MiB)", (x) => f(x.botsMemMiB, 0)),
    row("RAM del contenedor que más gasta (MiB)", (x) => f(x.botMemMaxMiB, 0)),
    row("CPU de worker, motor y proxy (núcleos)", (x) => f(x.processCpu)),
    row("RAM de worker, motor y proxy, máxima (MiB)", (x) => f(x.processRssMiB, 0)),
    row("RAM disponible que perdió la máquina, máxima (MiB)", (x) => f(x.machineMemMiB, 0)),
    row("Observación, bytes p50 / p95 / máx.", (x) => Object.values(x.observationBytes).join(" / ")),
    row("Respuesta del bot, ms p50 / p95 / p99", (x) => ms(x.answerMs)),
    row("Observaciones enviadas", (x) => String(x.observations)),
    row("Turnos sin responder", (x) => String(x.unanswered)),
    row("Órdenes tarde", (x) => String(x.lateCommands)),
    row("Retraso del bucle, ms p50 / p99 / máx.", (x) => ms(x.loopDelayMs)),
    row("Metros por décima de batalla", (x) => x.activity.map((p) => f(p.distanceM, 0)).join(" · ")),
    row("Proyectiles por décima", (x) => x.activity.map((p) => p.shots).join(" · ")),
    "",
  ].join("\n");
  console.log(text);
  const out = option("--out");
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "containers.json"), JSON.stringify([a, b], null, 1));
    writeFileSync(join(out, "containers.md"), text);
  }
} finally {
  await env.stop();
}
