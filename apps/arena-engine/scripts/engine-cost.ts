/**
 * Coste del motor, base contra candidato, en la MISMA máquina y alternados A-B-B-A: así una máquina compartida afecta igual a
 * los dos y se compara el cociente, no el valor absoluto. Cada medición va en un proceso nuevo.
 *
 *   npx tsx apps/arena-engine/scripts/engine-cost.ts --base <raíz de otra copia del repositorio> [--rounds 3] [--out fichero]
 *
 * Mide, no decide: informa y termina bien. Sólo falla si una medición no se puede hacer o si la batalla clásica deja de dar el
 * mismo hash final que la base. Los sistemas de vehículo sólo existen en el candidato: se comparan con su batalla clásica.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface Sample {
  cpuUsPerTick: number;
  p50Us: number;
  p95Us: number;
  p99Us: number;
  rssMb: number;
  replayBytesPerTick: number;
  ticks: number;
  finalHash: string;
}
type Scenario = "classic" | "systems";
const WARMUP_TICKS = 300;
const TICKS = 3000;

async function worker(root: string, scenario: Scenario): Promise<Sample> {
  const load = (path: string) => import(pathToFileURL(join(root, path)).href);
  const { Battle } = await load("apps/arena-engine/src/sim/battle.ts");
  const { initPhysics } = await load("apps/arena-engine/src/sim/physics.ts");
  const { emptyArena, gunnerLoadout } = await load("apps/arena-engine/src/fixtures.ts");
  const { HunterBot } = await load("apps/arena-engine/src/stubs.ts");
  const { loadRuleset } = await load("packages/game-rules/index.ts");
  await initPhysics();
  let systems: any;
  let specs: any[] = [gunnerLoadout(), gunnerLoadout()];
  if (scenario === "systems") {
    const { battleSystemsInput, vehicleSpecOf } = await load("packages/vehicle-systems/battle-input.ts");
    const { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } = await load("packages/vehicle-systems/examples/vehicles.ts");
    systems = battleSystemsInput(EXAMPLE_CATALOG, [
      { botId: "b1", config: VEHICLE_HOLD },
      { botId: "b2", config: VEHICLE_RACK },
    ]);
    specs = systems.vehicles.map((v: any) => vehicleSpecOf(v.config, EXAMPLE_CATALOG));
  }
  const config = {
    battleId: "cost",
    seed: "cost",
    // Reaparecer mantiene a los dos en marcha toda la medición.
    ruleset: loadRuleset("tdm_mvp@1", {
      timeLimitTicks: WARMUP_TICKS + TICKS + 10,
      scoreLimit: 1_000_000,
      respawn: { enabled: true, delayTicks: 30, rearmPolicy: "self" },
    }),
    map: emptyArena(),
    participants: specs.map((spec, i) => ({ id: `veh_${i + 1}`, botId: `b${i + 1}`, team: i ? "blue" : "red", spec })),
    recordReplay: true,
    ...(systems ? { systems } : {}),
  };
  const b = await Battle.create(config);
  b.attachBot("veh_1", new HunterBot("b1"));
  b.attachBot("veh_2", new HunterBot("b2"));
  for (let i = 0; i < WARMUP_TICKS; i++) b.step();
  const times = new Float64Array(TICKS);
  const cpu = process.cpuUsage();
  for (let i = 0; i < TICKS; i++) {
    const t = process.hrtime.bigint();
    b.step();
    times[i] = Number(process.hrtime.bigint() - t) / 1000;
  }
  const used = process.cpuUsage(cpu);
  times.sort();
  const at = (p: number) => times[Math.min(TICKS - 1, Math.floor(TICKS * p))];
  const recorded = JSON.stringify([b.replayCommands, b.snapshots, b.publicEvents, b.stateHashes]);
  const sample: Sample = {
    cpuUsPerTick: (used.user + used.system) / TICKS,
    p50Us: at(0.5),
    p95Us: at(0.95),
    p99Us: at(0.99),
    rssMb: process.memoryUsage().rss / 2 ** 20,
    replayBytesPerTick: Buffer.byteLength(recorded) / (WARMUP_TICKS + TICKS),
    ticks: b.tick,
    finalHash: createHash("sha256").update(JSON.stringify(b.stateHashes)).digest("hex"),
  };
  b.free();
  return sample;
}

const MARK = "ENGINE_COST ";
function measure(root: string, scenario: Scenario): Sample {
  const args = [...process.execArgv, import.meta.filename, "--worker", root, scenario];
  const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 300_000 });
  const line = r.stdout?.split("\n").find((l) => l.startsWith(MARK));
  if (r.status !== 0 || !line) throw new Error(`no se pudo medir ${scenario}: ${r.stderr?.slice(-2000)}`);
  return JSON.parse(line.slice(MARK.length));
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2;
};
const METRICS = ["cpuUsPerTick", "p50Us", "p95Us", "p99Us", "rssMb", "replayBytesPerTick"] as const;

/** Compara A con B en rondas A-B-B-A. El cociente se saca ronda a ronda: la deriva de la máquina se anula dentro de cada una. */
function compare(title: string, a: () => Sample, b: () => Sample, rounds: number) {
  const all: { a: Sample[]; b: Sample[] }[] = [];
  for (let i = 0; i < rounds; i++) {
    const [a1, b1, b2, a2] = [a(), b(), b(), a()];
    all.push({ a: [a1, a2], b: [b1, b2] });
  }
  const rows = METRICS.map((m) => {
    const ratios = all.map((r) => (r.b[0][m] + r.b[1][m]) / (r.a[0][m] + r.a[1][m]));
    const mid = (side: "a" | "b") => median(all.flatMap((r) => r[side].map((s) => s[m])));
    return {
      metric: m,
      a: mid("a"),
      b: mid("b"),
      ratio: median(ratios),
      min: Math.min(...ratios),
      max: Math.max(...ratios),
    };
  });
  const hashes = (side: "a" | "b") => [...new Set(all.flatMap((r) => r[side].map((s) => s.finalHash)))];
  return { title, rounds, rows, hashesA: hashes("a"), hashesB: hashes("b") };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--worker") {
    console.log(MARK + JSON.stringify(await worker(argv[1], argv[2] as Scenario)));
    return;
  }
  const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const base = option("--base");
  if (!base) throw new Error("falta --base");
  const rounds = Number(option("--rounds") ?? 3);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds debe ser un entero positivo");
  const A = resolve(base);
  const B = resolve(import.meta.dirname, "../../..");
  const reports = [
    compare(
      "ruido: base contra base",
      () => measure(A, "classic"),
      () => measure(A, "classic"),
      rounds,
    ),
    compare(
      "clásica: base → candidato",
      () => measure(A, "classic"),
      () => measure(B, "classic"),
      rounds,
    ),
    compare(
      "candidato: clásica → con sistemas",
      () => measure(B, "classic"),
      () => measure(B, "systems"),
      rounds,
    ),
  ];
  const n = (x: number) => x.toFixed(x < 10 ? 2 : 1);
  const text = reports.flatMap((r) => [
    `### ${r.title} (${r.rounds} rondas A-B-B-A)`,
    "",
    "| Medida | A | B | B/A (mín–máx) |",
    "|---|---|---|---|",
    ...r.rows.map(
      (x) =>
        `| ${x.metric} | ${n(x.a)} | ${n(x.b)} | ${x.ratio.toFixed(3)} (${x.min.toFixed(3)}–${x.max.toFixed(3)}) |`,
    ),
    "",
  ]);
  console.log(text.join("\n"));
  const out = option("--out");
  if (out) writeFileSync(out, text.join("\n"));
  const classic = reports[1];
  const same =
    classic.hashesA.length === 1 && classic.hashesB.length === 1 && classic.hashesA[0] === classic.hashesB[0];
  if (!same) throw new Error("la batalla clásica no da el mismo hash en la base y en el candidato");
}

await main();
