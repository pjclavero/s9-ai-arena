#!/usr/bin/env node
/**
 * V1-OPS · mutantes de calibración del aviso del nightly (AUD2-01 / D-OP-13).
 *
 * Estropea `nightly-alert.sh` o `nightly.yml` DE VERDAD y exige que un test concreto y NOMBRADO de
 * `infrastructure/tests/nightly-alert.test.ts` se ponga ROJO. M1-M8 son los de la primera versión (M2 adaptado al
 * cierre de TODOS los issues); M9-M11 cubren la revisión (P2-1 `concurrency` y cierre de todos).
 *
 * Sin `-t`: fichero entero con el reporter JSON y búsqueda del test por nombre literal. Línea base con cada test
 * nombrado presente una vez y en `passed`; un mutante cuenta como muerto sólo si su test está en `failed` (un fallo
 * de entorno deja el test «ausente» = SUPERVIVIENTE). Los ficheros se restauran desde memoria y se comprueba que el
 * árbol queda byte a byte igual. Commitea antes de lanzarlo.
 *
 *   node infrastructure/scripts/nightly-alert-mutations.mjs [prefijo|--check]   (rc=0 si TODOS mueren)
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SH = ".github/scripts/nightly-alert.sh";
const YML = ".github/workflows/nightly.yml";
const T = "infrastructure/tests/nightly-alert.test.ts";

export const MUTANTES = [
  {
    id: "M1-error-api-como-vacio",
    fichero: SH,
    de: '  echo "gh issue list falló: no se puede decidir; abortando" >&2\n  exit 1',
    a: '  lista=""',
    test: T,
    nombre: "un error de la API al listar NO se toma por",
  },
  {
    id: "M2-verde-no-cierra",
    fichero: SH,
    de: '      gh issue close "$n" || exit 1',
    a: "      :",
    test: T,
    nombre: "verde con issue abierto: comenta y CIERRA",
  },
  {
    id: "M3-fallo-crea-otro",
    fichero: SH,
    de: '  if [ -n "$numero" ]; then\n    gh issue comment "$numero" --body "$cuerpo"',
    a: '  if false; then\n    gh issue comment "$numero" --body "$cuerpo"',
    test: T,
    nombre: "lo ACTUALIZA con un comentario, no abre otro",
  },
  {
    id: "M4-result-desconocido",
    fichero: SH,
    de: "  failure | success) ;;\n  *)",
    a: "  failure | success | cancelled | '') ;;\n  *)",
    test: T,
    nombre: "RESULT ausente o raro: rc=2",
  },
  {
    id: "M5-aviso-solo-si-exito",
    fichero: YML,
    de: "    if: ${{ always() }}",
    a: "    if: ${{ success() }}",
    test: T,
    nombre: "depende de TODOS los jobs de pruebas y corre siempre",
  },
  {
    id: "M6-permisos-amplios",
    fichero: YML,
    de: "      contents: read\n      issues: write",
    a: "      contents: write\n      issues: write",
    test: T,
    nombre: "permisos mínimos",
  },
  {
    id: "M7-verde-con-un-job",
    fichero: YML,
    de: '[ "$R_DET" = success ] && [ "$R_SLOW" = success ]',
    a: '[ "$R_DET" = success ]',
    test: T,
    nombre: "un job cancelado, saltado o con tiempo agotado cuenta como rojo",
  },
  {
    id: "M8-sin-slow-suites",
    fichero: YML,
    de: "needs: [determinism-1000, slow-suites]",
    a: "needs: [determinism-1000]",
    test: T,
    nombre: "depende de TODOS los jobs de pruebas",
  },
  {
    id: "M9-sin-concurrency",
    fichero: YML,
    de: "    concurrency:\n      group: nightly-aviso\n      cancel-in-progress: false\n",
    a: "",
    test: T,
    nombre: "[NA-concurrency]",
  },
  {
    id: "M10-cierra-solo-el-primero",
    fichero: SH,
    de: '    for n in "${numeros[@]}"; do',
    a: '    for n in "${numeros[0]}"; do',
    test: T,
    nombre: "[NA-cierra-todos]",
  },
  {
    id: "M11-acepta-basura",
    fichero: SH,
    de: "      echo \"gh issue list devolvió algo que no es un número ('$n'): abortando\" >&2\n      exit 1",
    a: "      :",
    test: T,
    nombre: "[NA-lista-basura]",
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
  const dir = mkdtempSync(join(tmpdir(), "nightly-alert-mut-"));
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
