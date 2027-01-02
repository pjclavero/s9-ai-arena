#!/usr/bin/env node
/**
 * Reparto de las pruebas unitarias de la CI en partes equilibradas, sin perder ninguna.
 *
 * `vitest --shard` reparte por número de ficheros y aquí uno solo tarda 12 min: las partes salían
 * desiguales. Este reparto usa tiempos medidos (`unit-weights.json`); un fichero sin medir lleva un peso
 * por defecto, así que una prueba nueva entra sola. El conjunto lo da SIEMPRE `vitest list`, con
 * los mismos filtros que tenía el trabajo único.
 *
 *   node scripts/ci/unit-shards.mjs run <i> <n> <dir>     ejecuta la parte i de n y deja su informe en <dir>
 *   node scripts/ci/unit-shards.mjs verify <n> <dir>      exige que las n partes sumen el conjunto entero
 *   node scripts/ci/unit-shards.mjs plan <n>              enseña el reparto
 *
 * `verify` falla cerrado: falta un informe, un fichero sin ejecutar, repetido, ajeno al conjunto, en rojo
 * o vacío. Tests: infrastructure/tests/unit-shards.test.ts.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const VITEST = join(REPO, "node_modules/vitest/vitest.mjs");

/** El mismo conjunto que ejecutaba el trabajo único `unit`. Los excluidos tienen su propio trabajo obligatorio. */
export const UNIT_ROOTS = ["apps", "packages", "infrastructure", "tests/acceptance", "tests/gamedays"];
export const UNIT_EXCLUDES = [
  "**/backup-sftp-e2e.test.ts",
  "**/restore-sftp-bootstrap.test.ts",
  "**/admin-executor-e2e.test.ts",
];
const DEFAULT_WEIGHT = 1;

/** Reparto determinista: el más largo primero, a la parte menos cargada. */
export function plan(files, weights, n) {
  if (!Number.isInteger(n) || n < 1) throw new Error(`número de partes no válido: ${n}`);
  // Vitest filtra por subcadena: «a.test.ts» también elige «a.test.tsx». Esas parejas van juntas.
  const groups = new Map();
  for (const f of [...new Set(files)].sort()) {
    const key = f.replace(/\.tsx$/, ".ts");
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const weigh = (g) => g.reduce((s, f) => s + (weights[f] ?? DEFAULT_WEIGHT), 0);
  const order = [...groups.values()].sort((a, b) => weigh(b) - weigh(a) || (a[0] < b[0] ? -1 : 1));
  const shards = Array.from({ length: n }, () => ({ files: [], weight: 0 }));
  for (const g of order) {
    const s = shards.reduce((a, b) => (b.weight < a.weight ? b : a));
    s.files.push(...g);
    s.weight += weigh(g);
  }
  return shards;
}

/** @returns {{ok: boolean, errores: string[], ficheros: number, pruebas: Record<string, number>}} */
/**
 * Pruebas saltadas que se aceptan en todo el conjunto: las que necesitan Docker o nginx y corren en otro
 * trabajo obligatorio. Una más es una prueba que nadie ejecuta: sube este número sólo diciendo dónde corre.
 */
export const SALTADAS_MAX = 76;

export function verify(files, reports, saltadasMax = SALTADAS_MAX) {
  const errores = [];
  const visto = new Map();
  const pruebas = {};
  if (files.length === 0) errores.push("el conjunto de pruebas está vacío");
  reports.forEach((r, k) => {
    const parte = `parte ${k + 1}`;
    if (!r) return void errores.push(`${parte}: falta el informe`);
    if (r.success !== true || Number(r.numFailedTests) !== 0) errores.push(`${parte}: no está en verde`);
    for (const t of r.testResults ?? []) {
      visto.set(t.name, (visto.get(t.name) ?? 0) + 1);
      if (t.status !== "passed" && t.status !== "skipped") errores.push(`${t.name}: ${t.status}`);
      if (!t.assertionResults?.length) errores.push(`${t.name}: sin pruebas`);
      for (const a of t.assertionResults ?? []) pruebas[a.status] = (pruebas[a.status] ?? 0) + 1;
    }
  });
  const saltadas = Object.entries(pruebas).reduce((n, [estado, k]) => n + (estado === "passed" ? 0 : k), 0);
  if (saltadas > saltadasMax) errores.push(`${saltadas} pruebas saltadas; se aceptan ${saltadasMax} (SALTADAS_MAX)`);
  const esperados = new Set(files);
  for (const f of esperados) if (!visto.has(f)) errores.push(`${f}: no se ejecutó`);
  for (const [f, veces] of visto) {
    if (!esperados.has(f)) errores.push(`${f}: no es del conjunto`);
    if (veces > 1) errores.push(`${f}: se ejecutó ${veces} veces`);
  }
  return { ok: errores.length === 0, errores, ficheros: visto.size, pruebas };
}

export function listFiles() {
  // `--json` sin fichero se traga el argumento siguiente (o crea uno llamado «true»): siempre a un fichero propio.
  const tmp = mkdtempSync(join(tmpdir(), "unit-shards-"));
  const out = join(tmp, "files.json");
  const args = [
    "list",
    "--filesOnly",
    `--json=${out}`,
    ...UNIT_ROOTS,
    ...UNIT_EXCLUDES.flatMap((e) => ["--exclude", e]),
  ];
  try {
    const r = spawnSync(process.execPath, [VITEST, ...args], { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error(`vitest list falló (${r.status}): ${r.stderr}`);
    const rows = JSON.parse(readFileSync(out, "utf8"));
    return rows.map((x) => relative(REPO, x.file).split("\\").join("/")).sort();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function main([cmd, ...a]) {
  const weights = JSON.parse(readFileSync(new URL("./unit-weights.json", import.meta.url), "utf8"));
  const files = listFiles();
  if (cmd === "plan") {
    plan(files, weights, Number(a[0])).forEach((s, i) =>
      console.log(`parte ${i + 1}: ${s.files.length} ficheros, peso ${Math.round(s.weight)}`),
    );
    return 0;
  }
  if (cmd === "run") {
    const [i, n, dir] = [Number(a[0]), Number(a[1]), a[2]];
    const shard = plan(files, weights, n)[i - 1];
    if (!shard?.files.length || !dir) throw new Error("uso: unit-shards.mjs run <i> <n> <dir>");
    mkdirSync(dir, { recursive: true });
    console.log(`parte ${i} de ${n}: ${shard.files.length} de ${files.length} ficheros`);
    const r = spawnSync(
      process.execPath,
      [
        ...[VITEST, "run", ...shard.files, ...UNIT_EXCLUDES.flatMap((e) => ["--exclude", e]), "--maxWorkers=2"],
        ...["--reporter=default", "--reporter=json", "--reporter=blob"],
        ...[
          `--outputFile.json=${join(dir, `unit-${i}.json`)}`,
          `--outputFile.blob=${join(dir, "blob", `unit-${i}.json`)}`,
        ],
        ...["--coverage.enabled", "--coverage.provider=v8", "--coverage.reporter=text-summary"],
        `--coverage.reportsDirectory=${join(dir, "coverage")}`,
      ],
      { cwd: REPO, stdio: "inherit" },
    );
    return r.status ?? 1;
  }
  if (cmd === "verify") {
    const [n, dir] = [Number(a[0]), a[1]];
    if (!(n >= 1) || !dir) throw new Error("uso: unit-shards.mjs verify <n> <dir>");
    const reports = Array.from({ length: n }, (_, k) => {
      const p = join(dir, `unit-${k + 1}.json`);
      if (!existsSync(p)) return null;
      const r = JSON.parse(readFileSync(p, "utf8"));
      // Las rutas del informe son absolutas del ejecutor; el conjunto, relativas al repositorio.
      for (const t of r.testResults ?? []) t.name = relative(REPO, t.name).split("\\").join("/");
      return r;
    });
    const v = verify(files, reports);
    const linea = `unitarias: ${v.ok ? "PASS" : "FAIL"} · ${v.ficheros} de ${files.length} ficheros · ${JSON.stringify(v.pruebas)}`;
    console.log(linea);
    for (const e of v.errores) console.log(`::error::${e}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${linea}\n`);
    return v.ok ? 0 : 1;
  }
  throw new Error("uso: unit-shards.mjs run|verify|plan …");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main(process.argv.slice(2)));
