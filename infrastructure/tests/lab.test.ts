// scripts/lab/lab.py: aforo, exclusividad, reparto, presión y limpieza. Sin systemd (LAB_SIN_SYSTEMD):
// en la CI no hay sesión de usuario. Lo que depende del cgroup está medido en docs/testing/concurrencia-de-pruebas.md.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const LAB = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/lab/lab.py");
let dir: string;
let env: Record<string, string>;
let hijos: ChildProcess[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lab-test-"));
  mkdirSync(join(dir, "estado"));
  mkdirSync(join(dir, "tmp"));
  writeFileSync(join(dir, "guardia"), "PRODGUARD_OK");
  hijos = [];
  env = {
    ...(process.env as Record<string, string>),
    LAB_DIR: join(dir, "estado"),
    LAB_REGISTRO: join(dir, "registro.jsonl"),
    LAB_SIN_SYSTEMD: "1",
    LAB_GUARD: `cat ${dir}/guardia`,
    LAB_GUARD_CADA: "0.3",
    TMPDIR: join(dir, "tmp"),
  };
  nivel(3);
});
afterEach(() => {
  for (const h of hijos) h.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

const nivel = (n: number) =>
  writeFileSync(
    join(dir, "estado/nivel.json"),
    JSON.stringify({ nivel: n, malas: 0, buenas: 0, cuando: 0, cortar: [], texto: "" }),
  );
function lab(args: string[], extra: Record<string, string> = {}) {
  const p = spawn("python3", [LAB, ...args], { env: { ...env, ...extra } });
  hijos.push(p);
  let salida = "";
  p.stdout.on("data", (d) => (salida += d));
  p.stderr.on("data", (d) => (salida += d));
  return {
    p,
    fin: new Promise<{ rc: number | null; salida: string }>((ok) => p.on("close", (rc) => ok({ rc, salida }))),
  };
}
/** Un trabajo que apunta cuándo entra y sale. */
const marca = (nombre: string, s = 1) => [
  "bash",
  "-c",
  `echo +${nombre} >>${dir}/traza; sleep ${s}; echo -${nombre} >>${dir}/traza`,
];
const traza = () =>
  existsSync(join(dir, "traza")) ? readFileSync(join(dir, "traza"), "utf8").split("\n").filter(Boolean) : [];
const registro = () =>
  readFileSync(join(dir, "registro.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
async function hasta(cond: () => boolean, ms = 15000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`no ocurrió en ${ms} ms: ${cond}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
function maximoALaVez() {
  let n = 0;
  return Math.max(...traza().map((l) => (n += l[0] === "+" ? 1 : -1)));
}

describe("aforo", () => {
  it("devuelve el código de la orden y no deja nada suyo", async () => {
    expect((await lab(["--clase", "ligera", "bash", "-c", "touch $TMPDIR/x; exit 7"]).fin).rc).toBe(7);
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
    expect(readdirSync(join(dir, "estado")).filter((f) => f.startsWith("t-"))).toEqual([]);
    expect(registro()[0]).toMatchObject({ rc: 7, clase: "ligera", motivo: "" });
  });
  it("tres medias a la vez, y la cuarta espera", async () => {
    await Promise.all(
      [1, 2, 3, 4].map((i) => lab(["--clase", "media", "--equipo", `e${i}`, ...marca(`m${i}`, 2)]).fin),
    );
    expect(maximoALaVez()).toBe(3);
  });
  it("en nivel 1, de una en una", async () => {
    nivel(1);
    await Promise.all([1, 2].map((i) => lab(["--clase", "media", ...marca(`m${i}`)], { LAB_NIVEL_MAX: "1" }).fin));
    expect(maximoALaVez()).toBe(1);
  });
  it("dos trabajos de mucho disco no coinciden", async () => {
    await Promise.all([1, 2].map((i) => lab(["--clase", "media", "--disco", ...marca(`d${i}`)]).fin));
    expect(maximoALaVez()).toBe(1);
  });
  it("la exclusiva corre sola", async () => {
    const a = lab(["--clase", "media", ...marca("a", 2)]);
    await hasta(() => traza().length === 1);
    const x = lab(["--clase", "exclusiva", ...marca("x", 2)]);
    await hasta(() => traza().includes("+x"));
    const b = lab(["--clase", "ligera", ...marca("b")]);
    await Promise.all([a.fin, x.fin, b.fin]);
    expect(traza()).toEqual(["+a", "-a", "+x", "-x", "+b", "-b"]);
  });
  it("pasa antes el equipo que no ocupa nada", async () => {
    const lleno = [1, 2, 3].map((i) => lab(["--clase", "media", "--equipo", "acaparador", ...marca(`a${i}`, 2 + i)]));
    await hasta(() => traza().length === 3);
    const otra = lab(["--clase", "media", "--equipo", "acaparador", ...marca("a4")]);
    await new Promise((r) => setTimeout(r, 500));
    const nuevo = lab(["--clase", "media", "--equipo", "nuevo", ...marca("n")]);
    await Promise.all([...lleno, otra, nuevo].map((x) => x.fin));
    const t = traza();
    expect(t.indexOf("+n")).toBeLessThan(t.indexOf("+a4"));
  });
});

describe("limpieza", () => {
  it("cancelar para la orden y a sus hijos", async () => {
    const a = lab(["--clase", "media", "bash", "-c", `sleep 60 & echo $! >${dir}/hijo; wait`]);
    await hasta(() => existsSync(join(dir, "hijo")) && readFileSync(join(dir, "hijo"), "utf8").trim() !== "");
    const pid = Number(readFileSync(join(dir, "hijo"), "utf8"));
    a.p.kill("SIGTERM");
    expect((await a.fin).rc).toBe(143);
    await hasta(() => !existsSync(`/proc/${pid}`) || readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z "));
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  });
  it("agotar el tiempo devuelve 124", async () => {
    expect((await lab(["--clase", "ligera", "--max", "1", "sleep", "30"]).fin).rc).toBe(124);
  });
  it("si matan al vigilante con SIGKILL, el siguiente recoge su turno", async () => {
    const a = lab(["--clase", "exclusiva", ...marca("a", 60)]);
    await hasta(
      () =>
        traza().length === 1 &&
        readdirSync(join(dir, "estado")).some(
          (f) => f.startsWith("t-") && readFileSync(join(dir, "estado", f), "utf8").includes("pgid"),
        ),
    );
    a.p.kill("SIGKILL");
    await a.fin;
    const b = await lab(["--clase", "ligera", ...marca("b")]).fin;
    expect(b.rc).toBe(0);
    expect(b.salida).toContain("recogido el turno abandonado");
    expect(registro().map((r) => r.motivo)).toEqual(["abandonado", ""]);
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  });
});

describe("presión", () => {
  it("no empieza nada mientras dura, y se recupera sola", async () => {
    writeFileSync(join(dir, "guardia"), "PRODGUARD_PRESSURE");
    const a = lab(["--clase", "ligera", ...marca("a")]);
    await new Promise((r) => setTimeout(r, 2500));
    expect(traza()).toEqual([]);
    writeFileSync(join(dir, "guardia"), "PRODGUARD_OK");
    expect((await a.fin).rc).toBe(0);
  });
  it("si se mantiene, corta el último en entrar y deja seguir al primero", async () => {
    const a = lab(["--clase", "media", ...marca("a", 6)]);
    await hasta(() => traza().length === 1);
    const b = lab(["--clase", "media", ...marca("b", 30)]);
    await hasta(() => traza().length === 2);
    writeFileSync(join(dir, "guardia"), "PRODGUARD_PRESSURE");
    const rb = await b.fin;
    writeFileSync(join(dir, "guardia"), "PRODGUARD_OK");
    expect(rb.rc).toBe(75);
    expect(rb.salida).toContain("cortado por presión");
    expect((await a.fin).rc).toBe(0);
  });
  it("sin turno a tiempo, 75", async () => {
    writeFileSync(join(dir, "guardia"), "PRODGUARD_PRESSURE");
    expect((await lab(["--clase", "ligera", "true"], { LAB_WAIT: "2" }).fin).rc).toBe(75);
  });
  it("en la ventana cerrada, 75", async () => {
    expect((await lab(["true"], { LAB_CIERRE: "0000-2400" }).fin).rc).toBe(75);
  });
});

it("quien ya esperaba con el turno antiguo pasa antes que la cola nueva", async () => {
  const cerrojo = join(dir, "viejo.lock");
  const env = { LAB_CERROJO_VIEJO: cerrojo };
  const viejo = (nombre: string, s: number) =>
    hijos.push(spawn("flock", [cerrojo, ...marca(nombre, s)], { stdio: "ignore" }));
  viejo("v1", 1.5);
  await new Promise((ok) => setTimeout(ok, 300));
  viejo("v2", 0.5);
  await new Promise((ok) => setTimeout(ok, 300));
  const r = await lab(["--clase", "ligera", ...marca("nuevo", 0.1)], env).fin;
  expect(r.rc).toBe(0);
  expect(traza()).toEqual(["+v1", "-v1", "+v2", "-v2", "+nuevo", "-nuevo"]);
}, 30_000);
