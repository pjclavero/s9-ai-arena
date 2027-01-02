#!/usr/bin/env node
/**
 * Métricas de GitHub Actions (sólo lectura, con `gh api`): espera de ejecutor, ejecución, rutas
 * críticas y trabajo repetido o cancelado.
 *
 * Uso: node scripts/ci/actions-metrics.mjs --repo <dueño/repo> --desde <ISO> [--hasta <ISO>]
 *        [--ramas a,b,c] [--cache <dir>] [--json]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const min = (a, b) => Math.max(0, (Date.parse(b) - Date.parse(a)) / 60000);
const r1 = (x) => Math.round(x * 10) / 10;

/** Familia de un paso, por su nombre: así se separa instalar, construir, navegador y unitarias. */
export function stepKind(job, step) {
  if (/npm ci|^Run npm ci|Dependencias/i.test(step)) return "dependencias";
  if (/^(Set up|Initialize|Complete|Post |Run actions\/(checkout|setup-node)|Stop containers)/i.test(step))
    return "preparación";
  if (/descarg|fijadas por digest|artefacto|artifact|Evidencia|evidencia/i.test(step)) return "imágenes y artefactos";
  if (/golden|navegador/i.test(job)) return "navegador";
  if (/^build-images|image-provenance|runtime/i.test(job) || /build-push|Construir/i.test(step))
    return "construcción de imágenes";
  if (/^unit/i.test(job)) return "unitarias";
  return "otras pruebas";
}

/** Resume los trabajos de UNA ejecución. Ignora los saltados; los cancelados cuentan lo que gastaron. */
export function summarizeRun(run, jobs) {
  const done = jobs.filter((j) => j.conclusion !== "skipped" && j.started_at && j.completed_at);
  const kinds = {};
  let queue = 0;
  let exec = 0;
  for (const j of done) {
    const d = min(j.started_at, j.completed_at);
    if (j.runner_id || j.steps?.length) {
      exec += d;
      queue += min(j.created_at, j.started_at);
    }
    for (const s of j.steps ?? []) {
      if (!s.started_at || !s.completed_at) continue;
      const k = stepKind(j.name, s.name);
      kinds[k] = (kinds[k] ?? 0) + min(s.started_at, s.completed_at);
    }
  }
  const start = Math.min(...jobs.map((j) => Date.parse(j.created_at)));
  const end = Math.max(...done.map((j) => Date.parse(j.completed_at)));
  return {
    id: run.id,
    workflow: run.name,
    rama: run.head_branch,
    sha: run.head_sha.slice(0, 8),
    resultado: run.conclusion ?? run.status,
    reloj: done.length ? r1((end - start) / 60000) : 0,
    espera: r1(queue),
    ejecucion: r1(exec),
    familias: Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, r1(v)])),
    trabajos: done.length,
  };
}

/** Totales por rama y globales. «Repetidas» = ejecuciones del mismo flujo sobre el mismo commit. */
export function totals(rows) {
  const t = {
    ejecuciones: rows.length,
    minutos: 0,
    espera: 0,
    minutosCancelados: 0,
    minutosRojos: 0,
    repetidas: 0,
    familias: {},
  };
  const seen = new Set();
  for (const r of rows) {
    t.minutos += r.ejecucion;
    t.espera += r.espera;
    if (r.resultado === "cancelled") t.minutosCancelados += r.ejecucion;
    if (r.resultado === "failure") t.minutosRojos += r.ejecucion;
    const k = `${r.workflow}@${r.sha}`;
    if (seen.has(k)) t.repetidas++;
    seen.add(k);
    for (const [f, v] of Object.entries(r.familias)) t.familias[f] = (t.familias[f] ?? 0) + v;
  }
  for (const k of ["minutos", "espera", "minutosCancelados", "minutosRojos"]) t[k] = r1(t[k]);
  for (const f of Object.keys(t.familias)) t.familias[f] = r1(t.familias[f]);
  return t;
}

function main(argv) {
  const arg = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
  const repo = arg("--repo");
  const from = arg("--desde");
  if (!repo || !from)
    throw new Error("uso: actions-metrics.mjs --repo <dueño/repo> --desde <ISO> [--hasta <ISO>] [--ramas a,b]");
  const to = arg("--hasta", "");
  const branches = arg("--ramas", "").split(",").filter(Boolean);
  const cache = arg("--cache", "");
  if (cache) mkdirSync(cache, { recursive: true });
  const api = (path, jq) =>
    execFileSync("gh", ["api", "--paginate", path, "--jq", jq], { encoding: "utf8", maxBuffer: 1 << 28 })
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  const runs = api(
    `repos/${repo}/actions/runs?per_page=100&created=${encodeURIComponent(to ? `${from}..${to}` : `>=${from}`)}`,
    ".workflow_runs[] | {id,name,head_branch,head_sha,status,conclusion}",
  ).filter((r) => r.status === "completed" && (branches.length === 0 || branches.includes(r.head_branch)));
  const rows = runs.map((run) => {
    const file = cache && join(cache, `${run.id}.json`);
    let jobs;
    if (file && existsSync(file)) jobs = JSON.parse(readFileSync(file, "utf8"));
    else {
      jobs = api(
        `repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`,
        ".jobs[] | {name,conclusion,created_at,started_at,completed_at,runner_id,steps:[.steps[]?|{name,started_at,completed_at}]}",
      );
      if (file) writeFileSync(file, JSON.stringify(jobs));
    }
    return summarizeRun(run, jobs);
  });
  const byBranch = Object.fromEntries(
    [...new Set(rows.map((r) => r.rama))].map((b) => [b, totals(rows.filter((r) => r.rama === b))]),
  );
  const out = { total: totals(rows), ramas: byBranch, ejecuciones: rows };
  if (argv.includes("--json")) return console.log(JSON.stringify(out, null, 1));
  const line = (n, t) =>
    `| ${n} | ${t.ejecuciones} | ${t.minutos} | ${t.espera} | ${t.minutosCancelados} | ${t.minutosRojos} | ${t.repetidas} |`;
  console.log(
    "| Rama | Ejecuciones | Minutos de ejecutor | Espera | En canceladas | En rojas | Repetidas |\n|---|---|---|---|---|---|---|",
  );
  for (const [b, t] of Object.entries(byBranch)) console.log(line(b, t));
  console.log(line("**Total**", out.total));
  console.log("\nMinutos por familia:", JSON.stringify(out.total.familias));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
