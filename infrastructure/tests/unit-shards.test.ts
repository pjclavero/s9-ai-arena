import { execFileSync } from "node:child_process";
// El reparto de las unitarias en la CI no pierde, repite ni esconde ninguna prueba.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
// @ts-expect-error módulo .mjs sin tipos
import { plan, UNIT_EXCLUDES, UNIT_ROOTS, verify, listFiles } from "../../scripts/ci/unit-shards.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CI = parse(readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8"));
const WEIGHTS = JSON.parse(readFileSync(join(REPO, "scripts/ci/unit-weights.json"), "utf8"));
type Shard = { files: string[]; weight: number };

const files = [...Object.keys(WEIGHTS), ...Array.from({ length: 300 }, (_, i) => `apps/x/nuevo-${i}.test.ts`)];

describe("plan", () => {
  it("cada fichero va a una parte y sólo a una, también los que no tienen tiempo medido", () => {
    for (const n of [1, 2, 3, 5]) {
      const all = (plan(files, WEIGHTS, n) as Shard[]).flatMap((s) => s.files);
      expect([...all].sort()).toEqual([...files].sort());
    }
  });
  it("es el mismo en todos los ejecutores, venga como venga la lista", () => {
    expect(plan([...files].reverse(), WEIGHTS, 3)).toEqual(plan(files, WEIGHTS, 3));
  });
  it("reparte el tiempo: ninguna parte pasa del 10 % sobre la media", () => {
    const w = (plan(files, WEIGHTS, 3) as Shard[]).map((s) => s.weight);
    expect(Math.max(...w)).toBeLessThan((w.reduce((a, b) => a + b) / 3) * 1.1);
  });
  it("«a.test.ts» y «a.test.tsx» van juntas: el filtro de vitest elige las dos", () => {
    const shards = plan(["a.test.tsx", "a.test.ts", "b.test.ts"], {}, 2) as Shard[];
    expect(shards.some((s) => s.files.includes("a.test.ts") && s.files.includes("a.test.tsx"))).toBe(true);
  });
});

describe("verify falla cerrado", () => {
  const t = (name: string, status = "passed") => ({ name, status, assertionResults: [{ status }] });
  const rep = (...testResults: unknown[]) => ({ success: true, numFailedTests: 0, testResults });
  const F = ["a.test.ts", "b.test.ts"];

  it("control positivo", () => {
    const v = verify(F, [rep(t("a.test.ts")), rep(t("b.test.ts", "skipped"))]);
    expect(v).toMatchObject({ ok: true, ficheros: 2, pruebas: { passed: 1, skipped: 1 } });
  });
  const casos: [string, unknown[]][] = [
    ["falta el informe de una parte", [rep(t("a.test.ts"), t("b.test.ts")), null]],
    ["un fichero no se ejecutó", [rep(t("a.test.ts")), rep()]],
    ["un fichero se ejecutó dos veces", [rep(t("a.test.ts"), t("b.test.ts")), rep(t("a.test.ts"))]],
    ["un fichero ajeno al conjunto", [rep(t("a.test.ts"), t("b.test.ts")), rep(t("c.test.ts"))]],
    ["una parte en rojo", [rep(t("a.test.ts")), { ...rep(t("b.test.ts")), success: false }]],
    ["un fichero en rojo", [rep(t("a.test.ts")), rep(t("b.test.ts", "failed"))]],
    ["un fichero sin pruebas", [rep(t("a.test.ts")), rep({ ...t("b.test.ts"), assertionResults: [] })]],
  ];
  for (const [nombre, reports] of casos) it(nombre, () => expect(verify(F, reports).ok).toBe(false));
  it("más pruebas saltadas de las aceptadas: rojo", () => {
    const con = (max: number) => verify(F, [rep(t("a.test.ts")), rep(t("b.test.ts", "skipped"))], max);
    expect(con(1).ok).toBe(true);
    expect(con(0).ok).toBe(false);
  });
  it("conjunto vacío", () => expect(verify([], [rep()]).ok).toBe(false));
});

describe("ci.yml", () => {
  const shard = CI.jobs["unit-shard"];
  const unit = CI.jobs.unit;
  const runs = (job: { steps: { run?: string }[] }) => job.steps.map((s) => s.run ?? "").join("\n");

  it("el número de partes es el mismo en la matriz, al ejecutar y al comprobar", () => {
    const n = shard.strategy.matrix.parte.length;
    expect(shard.strategy.matrix.parte).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    expect(runs(shard)).toContain(`unit-shards.mjs run \${{ matrix.parte }} ${n} `);
    expect(runs(unit)).toContain(`unit-shards.mjs verify ${n} `);
  });
  it("`unit` corre siempre y cae si una parte no está en verde: saltado no es aprobado", () => {
    expect(unit.if).toBe("always()");
    expect(unit.needs).toEqual(["unit-shard"]);
    expect(unit.steps[0].env.RESULTADO).toBe("${{ needs.unit-shard.result }}");
    expect(unit.steps[0].run).toBe('test "$RESULTADO" = success');
    for (const s of [...unit.steps.slice(0, -1), ...shard.steps.slice(0, -1)]) {
      expect(s.if).toBeUndefined();
      expect(s["continue-on-error"]).toBeUndefined();
    }
    expect(CI.jobs.semaforo.needs).toContain("unit");
  });
  it("lo excluido tiene su propio trabajo, y el conjunto cubre las cinco raíces", () => {
    expect(UNIT_ROOTS).toEqual(["apps", "packages", "infrastructure", "tests/acceptance", "tests/gamedays"]);
    const rest = Object.entries(CI.jobs as Record<string, { steps?: { run?: string }[] }>)
      .filter(([id]) => !id.startsWith("unit"))
      .map(([, j]) => (j.steps ? runs(j as { steps: { run?: string }[] }) : ""))
      .join("\n");
    for (const e of UNIT_EXCLUDES) expect(rest).toContain(`vitest run infrastructure/tests/${e.replace("**/", "")}`);
  });
});

it("el listado real coincide con los ficheros de prueba que hay en git", () => {
  const git = execFileSync("git", ["ls-files", ...UNIT_ROOTS], { encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\n")
    .filter((f) => /\.test\.tsx?$/.test(f) && !UNIT_EXCLUDES.some((e: string) => f.endsWith(e.replace("**/", "/"))));
  const lista = new Set(listFiles());
  expect(git.length).toBeGreaterThan(700);
  expect(git.filter((f) => !lista.has(f))).toEqual([]);
}, 60_000);
