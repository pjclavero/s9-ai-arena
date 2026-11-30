#!/usr/bin/env node
/**
 * Mutantes de calibración de #327 (streamer a 3 CPU, D-OP-26/29) tras R327-01 y R327-02.
 *
 * Cada mutante rompe UNA garantía y debe morir por un test concreto y NOMBRADO de
 * `infrastructure/tests/streamer-limits.test.ts`. Sin `-t`: fichero entero con reporter JSON y búsqueda del test por
 * nombre literal; línea base con el test nombrado en `passed` (un `skipped` NO vale: sin `docker compose` el harness
 * falla en la línea base en vez de dar un verde vacío). El fichero se restaura desde memoria y se comprueba el árbol.
 *
 *   node scripts/v1-streamer-limits-mutants.mjs [prefijo|--check]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T = "infrastructure/tests/streamer-limits.test.ts";
const F = "infrastructure/docker-compose.yml";

export const MUTANTES = [
  {
    // R327-01: `docker compose config` falla (valor inválido). Con el antiguo `catch { return; }` el test salía verde.
    id: "M-327-compose-config-falla",
    fichero: F,
    de: "    cpu_shares: 128\n",
    a: "    cpu_shares: no-es-un-numero\n",
    test: T,
    nombre: "[R327-01-compose-config]",
  },
  {
    // R327-02: la memoria del streamer sube por encima de la de main (4G).
    id: "M-327-memoria-sube",
    fichero: F,
    de: 'limits: { cpus: "3.0", memory: 4G, pids: 512 }',
    a: 'limits: { cpus: "3.0", memory: 6G, pids: 512 }',
    test: T,
    nombre: "el techo de CPU es 3",
  },
  {
    id: "M-327-cpu-4",
    fichero: F,
    de: 'limits: { cpus: "3.0", memory: 4G, pids: 512 }',
    a: 'limits: { cpus: "4.0", memory: 4G, pids: 512 }',
    test: T,
    nombre: "el techo de CPU es 3",
  },
  {
    id: "M-327-oom-0",
    fichero: F,
    de: "    oom_score_adj: 500\n",
    a: "    oom_score_adj: 0\n",
    test: T,
    nombre: "oom_score_adj del streamer es positivo",
  },
];

function guard() {
  const pg = process.env.S9_PRODGUARD;
  if (!pg) return;
  for (;;) {
    const r = spawnSync("bash", [pg], { encoding: "utf8" });
    if (/PRODGUARD_OK/.test(r.stdout ?? "")) return;
    console.error("PRODGUARD no está en OK: espero 60 s");
    spawnSync("sleep", ["60"]);
  }
}

/** Ejecuta un fichero de test (sin -t) y devuelve { rc, tests: [{ name, status }] }. */
function runFile(file) {
  guard();
  const dir = mkdtempSync(join(tmpdir(), "v1-streamer-limits-mut-"));
  const out = join(dir, "r.json");
  const r = spawnSync(
    "nice",
    ["-n", "19", "npx", "vitest", "run", "--maxWorkers=1", "--reporter=json", `--outputFile=${out}`, file],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  let tests = [];
  try {
    const j = JSON.parse(readFileSync(out, "utf8"));
    for (const f of j.testResults ?? []) {
      for (const a of f.assertionResults ?? []) tests.push({ name: a.fullName ?? a.title, status: a.status });
    }
  } catch {
    tests = [];
  }
  rmSync(dir, { recursive: true, force: true });
  return { rc: r.status, tests };
}

const find = (tests, nombre) => tests.filter((t) => String(t.name).includes(nombre));

const hashTree = () =>
  createHash("sha256")
    .update(spawnSync("git", ["diff", "HEAD"], { encoding: "utf8" }).stdout ?? "")
    .update(spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" }).stdout ?? "")
    .digest("hex");

// `--check`: sólo verifica que cada patrón aparece exactamente una vez (barato, sin ejecutar tests).
/** Sustituciones del mutante: `de`→`a` y, si las hay, las de `mas` (mismo fichero, una MISMA garantía). */
function pares(m) {
  return [[m.de, m.a], ...(m.mas ?? [])];
}

if (process.argv[2] === "--check") {
  let bad = 0;
  for (const m of MUTANTES) {
    const text = readFileSync(m.fichero, "utf8");
    for (const [de] of pares(m)) {
      const n = text.split(de).length - 1;
      if (n !== 1) {
        console.log(`PATRÓN ${m.id}: ${n} apariciones en ${m.fichero}`);
        bad++;
      }
    }
  }
  console.log(`PATRONES: ${MUTANTES.length - bad}/${MUTANTES.length} únicos`);
  process.exit(bad === 0 ? 0 : 1);
}

const prefix = process.argv[2] ?? "";
const selected = MUTANTES.filter((m) => m.id.startsWith(prefix));
if (selected.length === 0) {
  console.error(`ningún mutante empieza por «${prefix}»`);
  process.exit(2);
}
const before = hashTree();

// Línea base: cada fichero implicado una vez, en verde, y cada test nombrado presente y verde.
const baseline = new Map();
let fail = 0;
for (const file of [...new Set(selected.map((m) => m.test))]) {
  const r = runFile(file);
  const passed = r.tests.filter((t) => t.status === "passed").length;
  const failed = r.tests.filter((t) => t.status === "failed").length;
  baseline.set(file, r);
  const ok = r.rc === 0 && passed >= 1 && failed === 0;
  console.log(`BASE ${ok ? "OK  " : "FAIL"} ${file} rc=${r.rc} passed=${passed} failed=${failed}`);
  if (!ok) fail++;
}
for (const m of selected) {
  const hits = find(baseline.get(m.test).tests, m.nombre);
  if (hits.length !== 1 || hits[0].status !== "passed") {
    console.log(`BASE FAIL ${m.id}: el test «${m.nombre}» no está (exactamente una vez) en verde en ${m.test}`);
    fail++;
  }
}
if (fail > 0) {
  console.log(`MUTANTES: línea base inválida (${fail}); no se lanza ningún mutante.`);
  process.exit(1);
}

let killed = 0;
for (const m of selected) {
  const original = readFileSync(m.fichero, "utf8");
  let mutated = original;
  let badPattern = false;
  for (const [de, a] of pares(m)) {
    const n = mutated.split(de).length - 1;
    if (n !== 1) {
      console.log(`MUT  ERROR ${m.id}: el patrón aparece ${n} veces en ${m.fichero} (debe ser 1)`);
      badPattern = true;
      break;
    }
    mutated = mutated.replace(de, a);
  }
  if (badPattern) {
    fail++;
    continue;
  }
  writeFileSync(m.fichero, mutated);
  let r;
  try {
    r = runFile(m.test);
  } finally {
    writeFileSync(m.fichero, original);
  }
  const hits = find(r.tests, m.nombre);
  const red = hits.length === 1 && hits[0].status === "failed";
  const totalRed = r.tests.filter((t) => t.status === "failed").length;
  console.log(
    `MUT  ${red ? "KILLED  " : "SURVIVED"} ${m.id} ← «${m.nombre}» (${m.test}) rc=${r.rc} rojos=${totalRed} estado=${hits[0]?.status ?? "ausente"}`,
  );
  if (red) killed++;
  else fail++;
}
const after = hashTree();
if (after !== before) {
  console.log("ÁRBOL ALTERADO tras los mutantes: revisa git status");
  fail++;
}
console.log(
  `MUTANTES: ${killed}/${selected.length} muertos por su test nombrado; árbol ${after === before ? "intacto" : "ALTERADO"}.`,
);
process.exit(fail === 0 ? 0 : 1);
