// scripts/lab/lab.py: aforo, exclusividad, reparto, presión y limpieza. Sin systemd (LAB_SIN_SYSTEMD):
// en la CI no hay sesión de usuario. Lo que depende del cgroup está medido en docs/testing/concurrencia-de-pruebas.md.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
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
    // Sin los LAB_* heredados: estas pruebas también se lanzan desde la propia cola.
    ...(Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("LAB_"))) as Record<
      string,
      string
    >),
    LAB_DIR: join(dir, "estado"),
    LAB_REGISTRO: join(dir, "registro.jsonl"),
    LAB_SIN_SYSTEMD: "1",
    LAB_NIVEL_MAX: "3",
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
  it("con el tope en dos, las ligeras también cuentan", async () => {
    const dos = { LAB_NIVEL_MAX: "2" };
    await Promise.all([1, 2, 3, 4].map((i) => lab(["--clase", "ligera", ...marca(`l${i}`)], dos).fin));
    expect(maximoALaVez()).toBe(2);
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
  for (const [cede, orden] of [
    ["90,600", ["+a", "+b", "-b", "-a", "+x", "-x"]],
    ["90,0", ["+a", "-a", "+x", "-x", "+b", "-b"]],
  ] as const)
    it(`una exclusiva en espera cede el paso sólo un rato (${cede})`, async () => {
      const c = { LAB_CEDE: cede };
      const a = lab(["--clase", "media", "--equipo", "a", ...marca("a", 5)], c);
      await hasta(() => traza().length === 1);
      const x = lab(["--clase", "exclusiva", "--equipo", "x", ...marca("x", 0.2)], c);
      await new Promise((r) => setTimeout(r, 500));
      const b = lab(["--clase", "ligera", "--equipo", "b", ...marca("b", 0.2)], c);
      await Promise.all([a.fin, x.fin, b.fin]);
      expect(traza()).toEqual(orden);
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

describe("lo que encontró la revisión", () => {
  /** Ejecuta Python con el módulo cargado como `lab`. */
  const py = (codigo: string, extra: Record<string, string> = {}) =>
    execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `import sys; sys.path.insert(0, ${JSON.stringify(dirname(LAB))}); import lab, time, json\n${codigo}`,
      ],
      { env: { ...env, ...extra }, encoding: "utf8" },
    ).trim();
  const t = (clase: string) => `dict(clase="${clase}", disco=False)`;
  const n = `dict(nivel=3, cuando=time.time())`;

  it("una ráfaga de turnos: todos ejecutan su orden y nadie es dado por abandonado", async () => {
    const r = await Promise.all(
      Array.from({ length: 40 }, (_, i) => lab(["--clase", "ligera", ...marca(`r${i}`, 0)]).fin),
    );
    expect(r.filter((x) => x.rc !== 0)).toEqual([]);
    expect(traza()).toHaveLength(80);
    expect(registro().filter((x: { motivo: string }) => x.motivo !== "")).toEqual([]);
  }, 120_000);
  it("no empieza nada con una lectura vieja mientras otro consulta la guardia", async () => {
    nivel(2);
    const lento = { LAB_GUARD: "sleep 4; echo PRODGUARD_PRESSURE", LAB_WAIT: "8" };
    const consulta = lab(["--estado"], lento);
    await new Promise((r) => setTimeout(r, 700));
    const r = await lab(["--clase", "ligera", ...marca("x")], lento).fin;
    await consulta.fin;
    expect(r.rc).toBe(75);
    expect(traza()).toEqual([]);
  });
  it("si su turno desaparece de la cola, sale con 75: no espera para siempre", async () => {
    const r = lab(["--clase", "ligera", ...marca("x")], { LAB_GUARD: "echo PRODGUARD_PRESSURE" });
    const suyo = () => readdirSync(join(dir, "estado")).find((f) => f.startsWith("t-"));
    await hasta(() => suyo() !== undefined);
    rmSync(join(dir, "estado", suyo()!));
    const fin = await r.fin;
    expect(fin.rc).toBe(75);
    expect(fin.salida).toContain("ha desaparecido");
  });
  it("PRODGUARD_OK vale como palabra entera", async () => {
    const r = await lab(["--clase", "ligera", ...marca("x")], { LAB_GUARD: "echo NO_PRODGUARD_OK", LAB_WAIT: "2" }).fin;
    expect(r.rc).toBe(75);
  });
  it("por debajo de 2500 MB libres no empieza ninguna clase, tampoco la exclusiva", () => {
    for (const clase of ["ligera", "media", "pesada", "exclusiva"]) {
      const con = (mb: number) => py(`lab.memoria = lambda: ${mb}\nprint(lab.cabe(${t(clase)}, [], ${n}))`);
      expect(con(2499)).toContain("poca memoria");
      expect(con(3000)).toBe("None");
    }
  });
  it("si no se puede parar un turno abandonado, no se olvida: sigue ocupando sitio", () => {
    writeFileSync(
      join(dir, "estado/t-1"),
      JSON.stringify({ id: "1", estado: "corre", equipo: "e", clase: "media", disco: false, llega: 0, empieza: 0 }),
    );
    expect(py(`lab.parar = lambda t: False\nprint(len(lab.trabajos()))`)).toBe("1");
    expect(existsSync(join(dir, "estado/t-1"))).toBe(true);
    expect(py(`lab.parar = lambda t: True\nprint(len(lab.trabajos()))`)).toBe("0");
    expect(existsSync(join(dir, "estado/t-1"))).toBe(false);
  });
  it("un número de proceso reutilizado no se mata", async () => {
    const ajeno = spawn("setsid", ["sleep", "30"], { stdio: "ignore" });
    hijos.push(ajeno);
    await hasta(() => readFileSync(`/proc/${ajeno.pid}/comm`, "utf8").trim() === "sleep");
    py(`lab.parar(dict(id="1", pgid=${ajeno.pid}, arranque="1"))`);
    expect(existsSync(`/proc/${ajeno.pid}`)).toBe(true);
    py(`lab.parar(dict(id="1", pgid=${ajeno.pid}, arranque=lab.arranque(${ajeno.pid})))`);
    await new Promise((ok) => (ajeno.exitCode !== null || ajeno.signalCode ? ok(0) : ajeno.on("exit", ok)));
  });
  it("un fallo interno de la cola para la orden y sale con 75, no con 1", () => {
    const sal = py(`
def roto(): raise RuntimeError("roto")
lab.vigilar_de_verdad = lab.vigilar
llamadas = []
def vigilar():
    llamadas.append(1)
    return lab.vigilar_de_verdad() if len(llamadas) < 3 else roto()
lab.vigilar = vigilar
print(lab.main(["--clase", "ligera", "bash", "-c", "echo $$ >${dir}/pid; exec sleep 60"]))`);
    expect(sal).toMatch(/fallo interno.*roto/);
    expect(sal.endsWith("75")).toBe(true);
    const pid = readFileSync(join(dir, "pid"), "utf8").trim();
    expect(existsSync(`/proc/${pid}`)).toBe(false);
  });
});
