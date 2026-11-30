#!/usr/bin/env node
/**
 * Mutantes de calibración del carril V1 deploy-prep (preparación del despliegue 0.5.0):
 *   - AUD2-02 (rescate de #321): `restic check` con lectura de datos (`--read-data-subset=n/N` rotativo);
 *   - R-09: `rollbackNamed` se niega mientras siga aplicada una posterior que toca las tablas de la revertida;
 *   - R-10: la API ya no recibe `ARENA_ENGINE_SHARED_SECRET_FILE` (residuo de TD-074) ni el modelo de readiness lo exige.
 *
 * Cada mutante rompe UNA garantía y debe morir por un test concreto y NOMBRADO. No se filtra con `-t` (un filtro que
 * no casa da 0 tests y rc 0, y los nombres llevan `[` `]`): se ejecuta el fichero entero con el reporter JSON y se
 * busca el test por su nombre (subcadena literal). Se exige:
 *   - línea base: cada fichero en verde (rc 0, ≥1 verde, 0 rojos) y cada test nombrado presente UNA vez y en `passed`;
 *   - mutante: el test nombrado en `failed`. Un fichero que no llega a ejecutar tests (beforeAll, entorno) deja el
 *     test «ausente» y cuenta como SUPERVIVIENTE (fallo de calibración), nunca como rojo.
 * El fichero mutado se restaura desde una copia en memoria (no `git checkout`) y al final se comprueba que el árbol
 * queda byte a byte como estaba. Ligero (sin base de datos ni contenedores); con `S9_PRODGUARD` (ruta del script de
 * guarda) espera a PRODGUARD_OK antes de cada ejecución.
 *
 *   node scripts/v1-deploy-prep-mutants.mjs            # todos
 *   node scripts/v1-deploy-prep-mutants.mjs M-R09-     # sólo los que empiezan por el prefijo
 *   node scripts/v1-deploy-prep-mutants.mjs --check    # sólo comprueba que cada patrón aparece una vez
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T_BACKUP = "infrastructure/tests/backup.test.ts";
const T_COMPOSE = "infrastructure/tests/v1-deploy-prep-compose.test.ts";
const T_READY = "packages/readiness/readiness.test.ts";
const T_R09 = "apps/api/src/db/named-rollback-dependents.test.ts";

const F_BACKUP = "infrastructure/backup/backup.sh";
const F_COMPOSE = "infrastructure/docker-compose.yml";
const F_READY = "packages/readiness/config.ts";
const F_MIG = "apps/api/src/db/migrations.ts";

export const MUTANTES = [
  // ---------------------------------------------------------- AUD2-02 · restic check con lectura de datos
  {
    id: "M-CK-sin-lectura",
    fichero: F_BACKUP,
    de: 'restic check "$arg"',
    a: "restic check",
    test: T_BACKUP,
    nombre: "[CK1-subset-rotativo]",
  },
  {
    id: "M-CK-fallo-ignorado",
    fichero: F_BACKUP,
    de: "  run_restic_check || status=1",
    a: "  run_restic_check || true",
    test: T_BACKUP,
    nombre: "[CK4-pack-corrupto]",
  },
  {
    id: "M-CK-sin-rotacion",
    fichero: F_BACKUP,
    de: "$(( ($(date +%s) / 86400) % RESTIC_CHECK_SUBSET_PARTS + 1 ))",
    a: "1",
    test: T_BACKUP,
    nombre: "[CK3-rotacion-7-dias]",
  },
  {
    id: "M-CK-metrica-miente",
    fichero: F_BACKUP,
    de: 'echo "s9_backup_check_ok $CHECK_OK"',
    a: 'echo "s9_backup_check_ok 1"',
    test: T_BACKUP,
    nombre: "[CK4-pack-corrupto]",
  },
  {
    id: "M-CK-una-parte-sin-datos",
    fichero: F_BACKUP,
    de: `printf '%s' "--read-data"\n`,
    a: `printf '%s' "--no-lock"\n`,
    test: T_BACKUP,
    nombre: "[CK5-una-parte-lee-todo]",
  },
  {
    id: "M-CK-parts-sin-validar",
    fichero: F_BACKUP,
    de: 'if ! [[ "$RESTIC_CHECK_SUBSET_PARTS" =~ ^[1-9][0-9]{0,2}$ ]] || [ "$RESTIC_CHECK_SUBSET_PARTS" -gt 365 ]; then',
    a: "if false; then",
    test: T_BACKUP,
    nombre: "[CK6-config-invalida]",
  },
  {
    id: "M-CK-slot-sin-tope",
    fichero: F_BACKUP,
    de: ' || [ "$RESTIC_CHECK_SLOT" -gt "$RESTIC_CHECK_SUBSET_PARTS" ]; }; then',
    a: "; }; then",
    test: T_BACKUP,
    nombre: "[CK6-config-invalida]",
  },
  {
    id: "M-CK-no-ejecutado-miente",
    fichero: F_BACKUP,
    de: "CHECK_OK=-1\n",
    a: "CHECK_OK=1\n",
    test: T_BACKUP,
    nombre: "[CK7-check-no-ejecutado]",
  },
  {
    // Sólo muere donde exista una locale de coma decimal (es_ES.UTF-8); en otro sistema CK8 sale `skipped` y la
    // línea base lo detecta (no está en `passed`), así que el harness falla en vez de dar un verde vacío.
    id: "M-CK-locale",
    fichero: F_BACKUP,
    de: 'CHECK_FRACTION="$(LC_ALL=C awk',
    a: 'CHECK_FRACTION="$(awk',
    test: T_BACKUP,
    nombre: "[CK8-locale-coma]",
  },
  {
    id: "M-CK-compose-sin-variable",
    fichero: F_COMPOSE,
    de: "      RESTIC_CHECK_SUBSET_PARTS: ${RESTIC_CHECK_SUBSET_PARTS:-7}\n",
    a: "",
    test: T_COMPOSE,
    nombre: "[CK-compose-backup]",
  },
  // ---------------------------------------------------------- R-10 · residuo de TD-074
  {
    id: "M-R10-compose-residuo",
    fichero: F_COMPOSE,
    de: "      # V1 deploy-prep (R-10) · SIN ARENA_ENGINE_SHARED_SECRET_FILE",
    a: "      ARENA_ENGINE_SHARED_SECRET_FILE: /run/secrets/arena_engine_internal_secret\n      # V1 deploy-prep (R-10) · SIN ARENA_ENGINE_SHARED_SECRET_FILE",
    test: T_COMPOSE,
    nombre: "[R10-sin-ruta-a-secreto-no-montado]",
  },
  {
    id: "M-R10-readiness-residuo",
    fichero: F_READY,
    de: "  // V1 deploy-prep (R-10) · ARENA_ENGINE_SHARED_SECRET_FILE",
    a: '  { key: "ARENA_ENGINE_SHARED_SECRET_FILE", kind: "required", providedBy: ["api"], secret: true, pathToSecret: true, purpose: "x" },\n  // V1 deploy-prep (R-10) · ARENA_ENGINE_SHARED_SECRET_FILE',
    test: T_READY,
    nombre: "[R10-readiness-sin-residuo]",
  },
  // ---------------------------------------------------------- R-09 · dependencias de rollback:name
  {
    id: "M-R09-sin-guarda",
    fichero: F_MIG,
    de: "    if (blocking.length > 0) {",
    a: "    if (false) {",
    test: T_R09,
    nombre: "[R09-guarda-024-con-028]",
  },
  {
    id: "M-R09-sin-dep-024",
    fichero: F_MIG,
    de: '  "024_replay_artifacts": Object.freeze(["028_replay_janitor"]),\n',
    a: "",
    test: T_R09,
    nombre: "[R09-derivacion-exacta]",
  },
  {
    id: "M-R09-sin-dep-017",
    fichero: F_MIG,
    de: '  "017_streaming_admin": Object.freeze(["020_streaming_ingests"]),\n',
    a: "",
    test: T_R09,
    nombre: "[R09-guarda-017-con-020]",
  },
  {
    id: "M-R09-aplicadas-al-reves",
    fichero: F_MIG,
    de: "const blocking = dependents.filter((d) => applied.has(d));",
    a: "const blocking = dependents.filter((d) => !applied.has(d));",
    test: T_R09,
    nombre: "[R09-guarda-deja-pasar]",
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
  const dir = mkdtempSync(join(tmpdir(), "v1-deploy-prep-mut-"));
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
