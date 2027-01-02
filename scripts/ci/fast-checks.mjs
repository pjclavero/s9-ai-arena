#!/usr/bin/env node
/**
 * Comprobaciones rápidas antes de entregar: `npm run check:fast`.
 *
 * Caza en un par de minutos lo que más veces ha puesto la CI en rojo sin ser un fallo del producto:
 * formato, tipos, determinismo del motor, enlaces y textos de la documentación, y listas de migraciones.
 * NO sustituye a las pruebas del cambio ni a la CI completa.
 *
 *   --base <ref>   compara con esa referencia (por defecto origin/main): el formato mira sólo lo cambiado
 *   --solo <x>     formato | determinismo | tipos | pruebas
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = fileURLToPath(new URL("../..", import.meta.url));

/** Pruebas baratas: leen la documentación o comparan listas cerradas. Con --solo pruebas van todas. */
export const DOC_TESTS = [
  "tests/acceptance",
  "packages/game-rules/user-docs-current.test.ts",
  "packages/game-rules/rules-doc.test.ts",
];
export const MIGRATION_TESTS = ["apps/api/src/db"];

/** Las de migraciones arrancan PostgreSQL: en local, sólo si se ha tocado el esquema. */
export function testsFor(changed, all) {
  const schema = all || changed.some((f) => f.startsWith("apps/api/src/db/"));
  return schema ? [...DOC_TESTS, ...MIGRATION_TESTS] : DOC_TESTS;
}

function git(...args) {
  const r = spawnSync("git", args, { cwd: REPO, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim()}`);
  return r.stdout.split("\n").filter(Boolean);
}

function main(argv) {
  const arg = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
  const only = arg("--solo");
  const base = arg("--base", "origin/main");
  const changed =
    only && only !== "formato"
      ? []
      : [
          ...new Set([
            ...git("diff", "--name-only", `${base}...HEAD`),
            ...git("diff", "--name-only", "HEAD"),
            ...git("ls-files", "-o", "--exclude-standard"),
          ]),
        ].filter((f) => existsSync(`${REPO}/${f}`));
  const bin = (p) => `${REPO}/node_modules/${p}`;
  const node = process.execPath;
  const steps = {
    formato: changed.length
      ? [[node, bin("prettier/bin/prettier.cjs"), "--check", "--ignore-unknown", ...changed]]
      : [],
    determinismo: [[node, "apps/arena-engine/scripts/lint-determinism.mjs"]],
    tipos: [
      [node, bin("typescript/bin/tsc"), "--noEmit"],
      [node, bin("typescript/bin/tsc"), "--noEmit", "-p", "apps/web"],
    ],
    pruebas: [[node, bin("vitest/vitest.mjs"), "run", "--maxWorkers=2", ...testsFor(changed, Boolean(only))]],
  };
  if (only && !steps[only]) throw new Error(`--solo no conoce «${only}»: ${Object.keys(steps).join(", ")}`);
  const red = [];
  for (const [name, cmds] of Object.entries(steps)) {
    if (only && name !== only) continue;
    const t = Date.now();
    // Sin parar en el primero: se ven y se corrigen todos a la vez.
    const ok = cmds.map(([c, ...a]) => spawnSync(c, a, { cwd: REPO, stdio: "inherit" }).status === 0).every(Boolean);
    console.log(`${ok ? "BIEN" : "MAL "} ${name} (${Math.round((Date.now() - t) / 1000)} s)`);
    if (!ok) red.push(name);
  }
  if (red.length) console.error(`\nA corregir antes de entregar: ${red.join(", ")}`);
  return red.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main(process.argv.slice(2)));
