/**
 * Banco de rendimiento del motor: 1v1, 2v2 y 4v4, batallas cortas y de 45.000 ticks, clásicas y con sistemas de vehículo, con el
 * grabador de replays de verdad. Cada medición va en un proceso nuevo y TODAS en serie.
 *
 *   npx tsx apps/arena-engine/scripts/engine-bench.ts --plan short|long|systems|bisect|release [--base <otra copia>]
 *     [--rounds 3] [--sizes 1,2,4] [--also <copia>,<copia>] [--out carpeta]
 *
 * Los cocientes entre dos versiones medidas aquí, alternadas A-B-B-A en la misma máquina, valen entre ejecuciones; los
 * microsegundos sueltos, no. Guía: docs/testing/engine-performance.md.
 *
 * Mide, no decide. Sólo falla si una medición no es válida: la batalla no llegó a su último tick, los bots dejaron de moverse o
 * de disparar, o una batalla que no debía cambiar da otro hash.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Kind = "classic" | "systems";
interface Job {
  root: string;
  kind: Kind;
  perSide: number;
  ticks: number;
}
interface Sample {
  ticks: number;
  cpuUsPerTick: number;
  p50Us: number;
  p95Us: number;
  p99Us: number;
  maxUs: number;
  /** Ticks que pasaron de los 33,3 ms de un tick real. */
  overBudget: number;
  rssStartMb: number;
  rssPeakMb: number;
  /** Cada décima parte de la batalla: memoria viva tras recoger basura (`externalMb`: WASM y búferes), RAM del proceso y actividad. */
  curve: {
    tick: number;
    heapMb: number;
    externalMb: number;
    rssMb: number;
    distanceM: number;
    shots: number;
    deaths: number;
  }[];
  recipeBytes: number;
  viewBytes: number;
  released: {
    heapMb: number;
    externalMb: number;
    rssMb: number;
    descriptors: number;
    tempFiles: number;
    physicsFreed: boolean;
  };
  finalHash: string;
}

const SEED = "engine-bench";
const MB = 2 ** 20;
const BUDGET_US = 1e6 / 30;
const WARMUP_TICKS = 300;
const PARTS = 10;

const CENTER = { x: 60, y: 40 };
/**
 * Patrulla, apunta al contacto enemigo más cercano y dispara. Sólo depende de lo que ve: es igual en todas las versiones.
 * La munición sólo vuelve al reaparecer, así que tras un rato vivo se mete en la zona de daño del centro. Sin eso, una batalla
 * larga acaba con todos dando vueltas sin munición y mide otra cosa.
 */
function benchBot(botId: string, index: number) {
  let born = 0;
  let last: { x: number; y: number } | undefined;
  const turn = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
  return {
    botId,
    decide(obs: any) {
      const me = obs.self;
      if (last && Math.hypot(me.position.x - last.x, me.position.y - last.y) > 10) born = obs.tick;
      last = { ...me.position };
      const range = (c: any) => Math.hypot(c.position.x - me.position.x, c.position.y - me.position.y);
      const enemy = (obs.sensors?.radar ?? [])
        .flatMap((r: any) => r.contacts ?? [])
        .filter((c: any) => !c.team)
        .sort((a: any, b: any) => range(a) - range(b))[0];
      // Cada uno da vueltas a su propio ritmo alrededor del centro: siempre hay marcha y encuentros.
      const phase = obs.tick / 600 + index * 0.9;
      const spent = obs.tick - born > 1800 + 150 * index;
      const goal = spent ? CENTER : { x: CENTER.x + 28 * Math.cos(phase), y: CENTER.y + 18 * Math.sin(phase * 1.3) };
      const bearing = Math.atan2(goal.y - me.position.y, goal.x - me.position.x);
      const cmd: any = {
        forTick: obs.tick,
        move: { throttle: 0.8, steer: Math.max(-1, Math.min(1, 1.5 * turn(me.heading, bearing))) },
      };
      if (!enemy) return cmd;
      const aim = Math.atan2(enemy.position.y - me.position.y, enemy.position.x - me.position.x);
      cmd.turret = { targetPoint: enemy.position };
      if (Math.abs(turn(me.turretHeading ?? 0, aim)) < 0.15) cmd.fire = ["turret_main"];
      return cmd;
    },
  };
}

const descriptors = () => readdirSync("/proc/self/fd").length;
const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => join(f.parentPath, f.name));

async function battle(job: Job, dir: string): Promise<Sample> {
  const { root, kind, perSide, ticks } = job;
  const gc = (globalThis as any).gc as () => void;
  const load = (path: string) => import(pathToFileURL(join(root, path)).href);
  const { Battle } = await load("apps/arena-engine/src/sim/battle.ts");
  const { initPhysics } = await load("apps/arena-engine/src/sim/physics.ts");
  const { emptyArena, gunnerLoadout } = await load("apps/arena-engine/src/fixtures.ts");
  const { buildHeaderV2, runningVersions } = await load("apps/arena-engine/src/replay.ts");
  const { loadRuleset } = await load("packages/game-rules/index.ts");
  const { ReplayRecorder } = await load("apps/replay-service/src/s9r/recorder.ts");
  await initPhysics();

  const bots = Array.from({ length: perSide * 2 }, (_, i) => `b${i + 1}`);
  let systems: any;
  let specs: any[] = bots.map(() => gunnerLoadout());
  if (kind === "systems") {
    const { battleSystemsInput, vehicleSpecOf } = await load("packages/vehicle-systems/battle-input.ts");
    const examples = await load("packages/vehicle-systems/examples/vehicles.ts");
    systems = battleSystemsInput(
      examples.EXAMPLE_CATALOG,
      bots.map((botId, i) => ({ botId, config: i % 4 < 2 ? examples.VEHICLE_HOLD : examples.VEHICLE_RACK })),
    );
    specs = systems.vehicles.map((v: any) => vehicleSpecOf(v.config, examples.EXAMPLE_CATALOG));
  }
  const map = emptyArena();
  map.zones = [{ id: "rearm", position: CENTER, radiusM: 6, kind: "damage", damagePerSecond: 200 }];
  map.spawns = ["red", "blue"].flatMap((team, side) =>
    Array.from({ length: perSide }, (_, i) => ({
      team,
      position: { x: side ? 100 : 20, y: 16 + 16 * i },
      heading: side ? Math.PI : 0,
    })),
  );
  const config: any = {
    battleId: "bench",
    seed: SEED,
    ruleset: loadRuleset("tdm_mvp@1", {
      timeLimitTicks: ticks,
      scoreToWin: 1_000_000,
      // Reaparecer repone munición y mantiene a todos en la batalla hasta el final.
      respawn: { enabled: true, delayTicks: 90, rearmPolicy: "self" },
    }),
    map,
    participants: bots.map((botId, i) => ({
      id: `veh_${i + 1}`,
      botId,
      team: i % 2 ? "blue" : "red",
      spec: specs[i],
    })),
    recordReplay: true,
    ...(systems ? { systems } : {}),
  };

  gc();
  const before = { heap: process.memoryUsage().heapUsed, fd: descriptors() };
  const recorder = await ReplayRecorder.create({
    dir,
    battleId: "bench",
    attempt: 1,
    owner: "bench",
    recipeHeader: buildHeaderV2(config, runningVersions("tdm_mvp@1")),
    viewHeader: { battleId: "bench", map },
    checkpointEveryNTicks: 300,
  });
  let b: any = await Battle.create({ ...config, replaySink: recorder });
  for (const [i, p] of config.participants.entries()) b.attachBot(p.id, benchBot(p.botId, i));
  const rssStartMb = process.memoryUsage().rss / MB;

  const times = new Float64Array(ticks + 1);
  const last = new Map<string, { x: number; y: number }>();
  const alive = new Map<string, boolean>();
  const inFlight = new Set<string>();
  const curve: Sample["curve"] = [];
  const part = Math.ceil(ticks / PARTS);
  let [timed, peak, cpuUs, distanceM, shots, deaths] = [0, 0, 0, 0, 0, 0];
  let cpu = process.cpuUsage();
  while (!b.isFinished()) {
    const warm = b.tick >= WARMUP_TICKS;
    if (warm && timed === 0) cpu = process.cpuUsage();
    const t = process.hrtime.bigint();
    b.step();
    if (warm) times[timed++] = Number(process.hrtime.bigint() - t) / 1000;
    // Como el ejecutor de verdad: cede el bucle para que la grabación llegue al disco.
    if (b.tick % 25 === 0) {
      await new Promise((r) => setImmediate(r));
      await recorder.drain();
    }
    if (b.tick % 15 !== 0 && !b.isFinished()) continue;
    // Lo que sigue es observación del banco: fuera de la CPU medida.
    const used = process.cpuUsage(cpu);
    if (timed > 0) cpuUs += used.user + used.system;
    for (const v of b.getVehicles()) {
      const { position } = b.getPhysics().pose(v.id);
      const old = last.get(v.id);
      const d = old ? Math.hypot(position.x - old.x, position.y - old.y) : 0;
      // Más de 10 m en medio segundo no es marcha: es una reaparición.
      if (d < 10) distanceM += d;
      last.set(v.id, { ...position });
      if (alive.get(v.id) && !v.alive) deaths++;
      alive.set(v.id, v.alive);
    }
    const now = new Set<string>(b.projectiles.map((p: any) => p.id));
    for (const id of now) if (!inFlight.has(id)) shots++;
    inFlight.clear();
    for (const id of now) inFlight.add(id);
    peak = Math.max(peak, process.memoryUsage().rss);
    if (b.tick >= part * (curve.length + 1) || b.isFinished()) {
      gc();
      const m = process.memoryUsage();
      // La batalla se da por acabada en un paso que ya no avanza el tick: es parte de la última décima, no una más.
      const closing = curve.length === PARTS ? curve.pop()! : { distanceM: 0, shots: 0, deaths: 0 };
      curve.push({
        tick: b.tick,
        heapMb: m.heapUsed / MB,
        externalMb: m.external / MB,
        rssMb: m.rss / MB,
        distanceM: distanceM + closing.distanceM,
        shots: shots + closing.shots,
        deaths: deaths + closing.deaths,
      });
      [distanceM, shots, deaths] = [0, 0, 0];
    }
    cpu = process.cpuUsage();
  }
  const result = b.run(ticks);
  await recorder.finish(result, { ...result, winner: null, endReason: "recording_limit" });
  const size = (end: string) =>
    files(dir)
      .filter((f) => f.includes(end))
      .reduce((n, f) => n + statSync(f).size, 0);
  const [recipeBytes, viewBytes] = [size(".s9r"), size(".s9v")];
  const physics = b.getPhysics();
  b.free();
  const physicsFreed = !physics.world?.bodies?.raw;
  const finalTick = b.tick;
  const finalHash = result.finalStateHash;
  b = null;
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setImmediate(r));
    gc();
  }
  const sorted = times.slice(0, timed).sort();
  const at = (p: number) => sorted[Math.min(timed - 1, Math.floor(timed * p))];
  return {
    ticks: finalTick,
    cpuUsPerTick: cpuUs / timed,
    p50Us: at(0.5),
    p95Us: at(0.95),
    p99Us: at(0.99),
    maxUs: sorted[timed - 1],
    overBudget: sorted.reduce((n, x) => n + (x > BUDGET_US ? 1 : 0), 0),
    rssStartMb,
    rssPeakMb: peak / MB,
    curve,
    recipeBytes,
    viewBytes,
    released: {
      heapMb: (process.memoryUsage().heapUsed - before.heap) / MB,
      externalMb: process.memoryUsage().external / MB,
      rssMb: process.memoryUsage().rss / MB,
      descriptors: descriptors() - before.fd,
      tempFiles: files(dir).filter((f) => !/\.s9[rv](\.part)?$/.test(f)).length,
      physicsFreed,
    },
    finalHash,
  };
}

async function worker(job: Job & { repeat: number }): Promise<Sample[]> {
  const out: Sample[] = [];
  for (let i = 0; i < job.repeat; i++) {
    const dir = mkdtempSync(join(tmpdir(), "s9-bench-"));
    try {
      out.push(await battle(job, dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return out;
}

// ───────────────────────────────────────────── Orquestación ─────────────────────────────────────────────

const MARK = "ENGINE_BENCH ";
function measure(job: Job, repeat = 1): Sample[] {
  const payload = JSON.stringify({ ...job, repeat });
  const args = ["--expose-gc", ...process.execArgv, import.meta.filename, "--worker", payload];
  const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 3_600_000, maxBuffer: 64 * MB });
  const line = r.stdout?.split("\n").find((l) => l.startsWith(MARK));
  const name = `${job.kind} ${job.perSide}v${job.perSide} de ${job.ticks} ticks`;
  if (r.status !== 0 || !line) throw new Error(`no se pudo medir ${name}: ${r.stderr?.slice(-3000)}`);
  const samples: Sample[] = JSON.parse(line.slice(MARK.length));
  for (const s of samples) {
    if (s.ticks !== job.ticks) throw new Error(`${name}: acabó en el tick ${s.ticks}`);
    if (s.curve.length !== PARTS) throw new Error(`${name}: ${s.curve.length} partes en vez de ${PARTS}`);
    const idle = s.curve.findIndex((c) => c.distanceM < (job.ticks / PARTS / 30) * job.perSide);
    if (idle >= 0) throw new Error(`${name}: bots parados en la parte ${idle + 1}: ${JSON.stringify(s.curve)}`);
    // En una batalla corta puede haber una décima sin encuentros; en una larga, no.
    const quiet = job.ticks > 10_000 ? s.curve.some((c) => c.shots === 0) : s.curve.every((c) => c.shots === 0);
    if (quiet) throw new Error(`${name}: sin disparos: ${JSON.stringify(s.curve)}`);
  }
  console.error(`${name}: ${samples[0].cpuUsPerTick.toFixed(0)} µs/tick`);
  return samples;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2;
};
const METRICS = [
  "cpuUsPerTick",
  "p50Us",
  "p95Us",
  "p99Us",
  "maxUs",
  "rssStartMb",
  "rssPeakMb",
  "recipeBytes",
  "viewBytes",
] as const;

interface Comparison {
  title: string;
  rounds: number;
  rows: { metric: string; a: number; b: number; ratio: number; min: number; max: number }[];
  hashes: string[][];
  /** Una muestra entera de cada lado: curva, recursos liberados y actividad. */
  a: Sample;
  b: Sample;
}

/** A-B-B-A: el cociente se saca dentro de cada ronda, donde la deriva de la máquina se anula. */
function compare(title: string, a: Job, b: Job, rounds: number): Comparison {
  const all = Array.from({ length: rounds }, () => {
    const [a1, b1, b2, a2] = [a, b, b, a].map((j) => measure(j)[0]);
    return { a: [a1, a2], b: [b1, b2] };
  });
  const rows = METRICS.map((metric) => {
    const ratios = all.map((r) => (r.b[0][metric] + r.b[1][metric]) / (r.a[0][metric] + r.a[1][metric]));
    const mid = (side: "a" | "b") => median(all.flatMap((r) => r[side].map((s) => s[metric])));
    const [min, max] = [Math.min(...ratios), Math.max(...ratios)];
    return { metric, a: mid("a"), b: mid("b"), ratio: median(ratios), min, max };
  });
  const hashes = (["a", "b"] as const).map((side) => [...new Set(all.flatMap((r) => r[side].map((s) => s.finalHash)))]);
  return { title, rounds, rows, hashes, a: all[0].a[0], b: all[0].b[0] };
}

const n = (x: number): string => (x >= 1000 ? Math.round(x).toString() : x.toFixed(Math.abs(x) < 10 ? 2 : 1));
function table(c: Comparison): string {
  const total = (s: Sample, k: "distanceM" | "shots" | "deaths") => Math.round(s.curve.reduce((t, p) => t + p[k], 0));
  const side = (name: string, s: Sample) => [
    `- ${name}: memoria viva por décimas (MB): ${s.curve.map((p) => n(p.heapMb)).join(" · ")}`,
    `  - fuera del heap (WASM y búferes): ${s.curve.map((p) => n(p.externalMb)).join(" · ")}; RAM del proceso: ${s.curve.map((p) => n(p.rssMb)).join(" · ")}`,
    `  - ${s.ticks} ticks, ${total(s, "distanceM")} m, al menos ${total(s, "shots")} disparos y ${total(s, "deaths")} bajas; ${s.overBudget} ticks por encima de 33,3 ms`,
    `  - al acabar quedan ${n(s.released.heapMb)} MB, ${s.released.descriptors} descriptores y ${s.released.tempFiles} temporales; física ${s.released.physicsFreed ? "liberada" : "SIN LIBERAR"}`,
  ];
  return [
    `### ${c.title} (${c.rounds} rondas A-B-B-A)`,
    "",
    "| Medida | A | B | B/A (mín–máx) |",
    "|---|---|---|---|",
    ...c.rows.map(
      (r) =>
        `| ${r.metric} | ${n(r.a)} | ${n(r.b)} | ${r.ratio.toFixed(3)} (${r.min.toFixed(3)}–${r.max.toFixed(3)}) |`,
    ),
    "",
    ...side("A", c.a),
    ...side("B", c.b),
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--worker") {
    console.log(MARK + JSON.stringify(await worker(JSON.parse(argv[1]))));
    return;
  }
  const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const plan = option("--plan");
  const rounds = Number(option("--rounds") ?? 3);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds debe ser un entero positivo");
  const here = resolve(import.meta.dirname, "../../..");
  const base = resolve(option("--base") ?? here);
  const out = option("--out");
  const sizes = (option("--sizes") ?? "1,2,4").split(",").map(Number);
  const done: unknown[] = [];
  const text: string[] = [];
  const say = (data: unknown, md: string) => {
    done.push(data);
    text.push(md);
    console.log(md);
    if (!out) return;
    // Tras cada bloque: si algo se corta, lo medido no se pierde.
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, `${plan}.json`), JSON.stringify(done, null, 1));
    writeFileSync(join(out, `${plan}.md`), text.join("\n"));
  };
  const versus = (title: string, a: Job, b: Job, sameBattle = true) => {
    const c = compare(title, a, b, rounds);
    say(c, table(c));
    if (sameBattle && new Set(c.hashes.flat()).size !== 1) throw new Error(`${title}: cambia el hash de la batalla`);
  };

  if (plan === "short" || plan === "long") {
    const ticks = plan === "short" ? 3000 : 45_000;
    for (const perSide of sizes) {
      const job = (root: string, kind: Kind): Job => ({ root, kind, perSide, ticks });
      const name = `${perSide}v${perSide}, ${ticks} ticks`;
      if (plan === "short") versus(`${name} · ruido: base contra base`, job(base, "classic"), job(base, "classic"));
      versus(`${name} · clásica: base → candidato`, job(base, "classic"), job(here, "classic"));
      versus(`${name} · candidato: clásica → con sistemas`, job(here, "classic"), job(here, "systems"), false);
    }
  } else if (plan === "systems") {
    // Antes y después de un cambio que no debe alterar ninguna batalla.
    for (const perSide of sizes) {
      for (const kind of ["classic", "systems"] as const) {
        const job = (root: string): Job => ({ root, kind, perSide, ticks: 3000 });
        versus(`${perSide}v${perSide}, 3000 ticks · ${kind}: base → candidato`, job(base), job(here));
      }
    }
  } else if (plan === "bisect") {
    const job = (root: string): Job => ({ root, kind: "classic", perSide: 1, ticks: 12_000 });
    versus("ruido: base contra base", job(base), job(base));
    for (const copy of (option("--also") ?? "").split(",").filter(Boolean)) {
      versus(`base → ${copy.split("/").at(-1)}`, job(base), job(resolve(copy)));
    }
  } else if (plan === "release") {
    for (const kind of ["classic", "systems"] as const) {
      // El worker es un proceso duradero: una fuga es lo que suma cada batalla, no lo que crece la primera.
      const runs = measure({ root: here, kind, perSide: 4, ticks: 45_000 }, 12);
      const rows = runs.map(
        ({ rssPeakMb, curve, released: r }, i) =>
          `| ${i + 1} | ${n(curve[0].rssMb)} | ${n(rssPeakMb)} | ${n(r.rssMb)} | ${n(r.heapMb)} | ${n(r.externalMb)} | ${r.descriptors} | ${r.tempFiles} | ${r.physicsFreed ? "sí" : "NO"} |`,
      );
      const head = [
        `### 12 batallas 4v4 de 45.000 ticks seguidas en el mismo proceso · ${kind}`,
        "",
        "| Batalla | RAM en la primera décima MB | RAM máx. MB | RAM al liberarla MB | Heap que añade MB | Fuera del heap MB | Descriptores | Temporales | Física liberada |",
        "|---|---|---|---|---|---|---|---|---|",
      ];
      say({ kind, runs }, [...head, ...rows, ""].join("\n"));
    }
  } else throw new Error("--plan debe ser short, long, systems, bisect o release");
}

await main();
