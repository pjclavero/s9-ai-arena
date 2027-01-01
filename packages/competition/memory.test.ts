import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalHashInput } from "./contracts.js";
import {
  buildExchange,
  checkData,
  battleOrder,
  contributionOrder,
  diffData,
  environmentDifferences,
  foldContributions,
  MEMORY_LIMITS,
  MEMORY_OFF,
  MemoryError,
  parseExchange,
  parsePolicy,
  parseWrite,
  sha256Hex,
  foldBase,
  MemoryCollector,
  type FoldPoint,
  welcomeMemory,
  type Contribution,
  type MemoryOffer,
} from "./memory.js";

const VECTORS: { cases: { name: string; json: string[]; canonical: string; sha256: string }[] } = JSON.parse(
  readFileSync(new URL("../../sdks/shared-contract-tests/memory-hash-vectors.json", import.meta.url), "utf8"),
);
const MAX = 65_536;
const code = (f: () => unknown) => {
  try {
    f();
    return "ok";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const nested = (n: number): unknown => (n === 0 ? 1 : { a: nested(n - 1) });

describe("datos admitidos", () => {
  it("sólo objetos JSON: ni listas sueltas, ni clases, ni funciones, ni números que no caben", () => {
    expect(checkData({ a: [1, "x", null, true] }, MAX).data).toEqual({ a: [1, "x", null, true] });
    for (const bad of [null, [], "x", 1, { f: () => 1 }, { d: new Date() }, { n: Infinity }, { u: undefined }]) {
      expect(code(() => checkData(bad, MAX))).toBe("memory_invalid");
    }
    expect(code(() => checkData(JSON.parse('{"n":1e999}'), MAX))).toBe("memory_invalid");
  });

  it.each(["__proto__", "constructor", "prototype"])("rechaza la clave %s a cualquier profundidad", (k) => {
    expect(code(() => checkData(JSON.parse(`{"${k}":{"x":1}}`), MAX))).toBe("memory_invalid");
    expect(code(() => checkData(JSON.parse(`{"a":[{"b":{"${k}":1}}]}`), MAX))).toBe("memory_invalid");
    expect(code(() => parseWrite({ team: { add: JSON.parse(`{"${k}":1}`) } }))).toBe("memory_invalid");
    expect(code(() => parseWrite({ team: { remove: [k] } }))).toBe("memory_invalid");
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it("topes de profundidad, clave y tamaño, justo en el límite y uno más allá", () => {
    expect(code(() => checkData(nested(MEMORY_LIMITS.maxDepth), MAX))).toBe("ok");
    expect(code(() => checkData(nested(MEMORY_LIMITS.maxDepth + 1), MAX))).toBe("memory_invalid");
    expect(code(() => checkData({ [`k`.repeat(128)]: 1 }, MAX))).toBe("ok");
    expect(code(() => checkData({ [`k`.repeat(129)]: 1 }, MAX))).toBe("memory_invalid");
    // {"a":"…"} son 8 bytes más el texto; la eñe ocupa dos.
    expect(checkData({ a: "ñ".repeat(46) }, 100).bytes).toBe(100);
    expect(code(() => checkData({ a: "ñ".repeat(46) + "x" }, 100))).toBe("memory_quota_exceeded");
  });
});

describe("política", () => {
  it("apagada por defecto y sin campos desconocidos ni fuera de rango", () => {
    expect(MEMORY_OFF.enabled).toBe(false);
    expect(parsePolicy({})).toEqual(MEMORY_OFF);
    expect(parsePolicy({ enabled: true, maxBytes: 2048 })).toMatchObject({ enabled: true, maxBytes: 2048 });
    for (const bad of [
      null,
      { enabled: "si" },
      { maxBytes: MEMORY_LIMITS.maxBytes + 1 },
      { maxBytes: 2048.5 },
      { maxWritesPerBattle: 0 },
      { keepSnapshots: 0 },
      { start: "otra" },
      { otra: 1 },
      JSON.parse('{"__proto__":{"enabled":true}}'),
    ]) {
      expect(
        code(() => parsePolicy(bad)),
        JSON.stringify(bad),
      ).toBe("memory_invalid");
    }
  });
});

describe("fusión de aportaciones", () => {
  const at = (battle: string, slot: number, changes: Contribution["changes"], schema = "v1"): Contribution => ({
    order: contributionOrder(battleOrder("2027-01-01T10:00:00Z", battle), slot, 1),
    schema,
    changes,
  });
  const permutations = <T>(xs: T[]): T[][] =>
    xs.length < 2 ? [xs] : xs.flatMap((x, i) => permutations(xs.filter((_, j) => j !== i)).map((r) => [x, ...r]));

  it("da lo mismo en cualquier orden de llegada, también con conflictos y con decimales", () => {
    const list = [
      at("b1", 1, { set: { plan: "a" }, add: { n: 0.1 } }),
      at("b1", 2, { set: { plan: "b" }, add: { n: 0.2 } }),
      at("b1", 3, { remove: ["plan"], add: { n: 0.3 } }),
      at("b2", 1, { set: { plan: "c" }, add: { n: 1e16 } }),
    ];
    const results = permutations(list).map((p) =>
      canonicalHashInput(foldContributions({ data: { n: 1 }, schema: "v1" }, p, MAX).data),
    );
    expect(new Set(results).size).toBe(1);
    expect(JSON.parse(results[0]).plan).toBe("c");
  });

  it("en la misma clave vale la última del orden; «add» suma y parte de 0 si no había número", () => {
    const r = foldContributions(
      { data: { texto: "x", n: 2 }, schema: "v1" },
      [at("b", 2, { set: { k: "segundo" }, add: { texto: 1, n: 1, nuevo: 5 } }), at("b", 1, { set: { k: "primero" } })],
      MAX,
    );
    expect(r.data).toEqual({ k: "segundo", texto: 1, n: 3, nuevo: 5 });
  });

  it("una aportación entra entera o no entra: la que no cabe o usa otro esquema no estropea a las demás", () => {
    const big = at("b", 1, { set: { grande: "x".repeat(200) }, add: { n: 1 } });
    const other = at("b", 2, { add: { n: 1 } }, "v2");
    const good = at("b", 3, { add: { n: 1 } });
    const over = at("b", 4, { add: { m: 1e308 } });
    const base = { data: { m: 1.7e308 }, schema: "v1" };
    const r = foldContributions(base, [big, other, good, over], 150);
    expect(r.data).toEqual({ n: 1, m: 1.7e308 });
    expect([big, other, good, over].map((c) => r.outcomes.get(c.order))).toEqual([
      "too_big",
      "incompatible",
      "applied",
      "invalid",
    ]);
    expect(base.data).toEqual({ m: 1.7e308 });
  });

  it("valida la aportación: campos, números, líneas de registro y caracteres de control", () => {
    expect(parseWrite({ log: ["  hola\u0000\u202emundo ", "\n"] })).toEqual({
      individual: null,
      team: null,
      log: ["hola  mundo"],
    });
    expect(parseWrite({ team: { set: {} } }).team).toBeNull();
    for (const bad of [
      null,
      [],
      { rival: {} },
      { team: { set: [] } },
      { team: { add: { n: "1" } } },
      { team: { replace: {} } },
      { log: "x" },
      { log: ["x".repeat(201)] },
      { log: Array(51).fill("x") },
      { individual: { remove: Array(1001).fill("k") } },
    ]) {
      expect(
        code(() => parseWrite(bad)),
        JSON.stringify(bad),
      ).toBe("memory_invalid");
    }
  });
});

describe("lo que aporta un bot al acabar", () => {
  const collect = (writes: unknown[], maxBytes = 1000, maxWrites = 10, bots = 1) => {
    const c = new MemoryCollector("v1", { maxBytes, maxWrites }, bots);
    for (const w of writes) c.add(w);
    return c.collected;
  };
  const set = (v: unknown) => ({ individual: { set: { v } } });

  it("medio emoji en el registro no llega a la base: PostgreSQL lo rechazaría", () => {
    const lines = ["\ud800", "corte \ud83d", "entero 😀"];
    expect(parseWrite({ log: lines }).log).toEqual(["\ufffd", "corte \ufffd", "entero 😀"]);
  });

  it("retiene texto canónico, no objetos, y todo lo del bot sumado cabe en una memoria", () => {
    expect(collect([set(1)]).writes).toEqual(['{"individual":{"set":{"v":1}},"log":[],"team":null}']);
    expect(collect([set("x".repeat(500)), set("x".repeat(400))]).problem).toBeNull();
    expect(collect([set("x".repeat(500)), set("x".repeat(500))])).toMatchObject({ writes: [], problem: "too_big" });
    // Entre todos los de la batalla tampoco pasan del tope común.
    expect(collect([set("x".repeat(60_000))], 131_072, 1, 64).problem).toBe("too_big");
    expect(new MemoryCollector("con espacio", { maxBytes: 1000, maxWrites: 1 }).collected.problem).toBe("invalid");
  });

  it("uno mal hecho invalida los demás, los que sobran no cuentan y el registro tiene un tope común", () => {
    expect(collect([set(1), "no es un objeto", set(2)])).toMatchObject({ writes: [], problem: "invalid" });
    expect(collect([set(1), set(2), "de más"], 1000, 2)).toMatchObject({ problem: null, writes: { length: 2 } });
    const many = collect([1, 2].map(() => ({ log: Array(40).fill("x") })));
    expect(many.writes.flatMap((w) => JSON.parse(w).log)).toHaveLength(50);
  });
});

describe("desde dónde se vuelve a fundir", () => {
  const points = (...orders: (string | null)[]) => orders.map((order, i) => ({ n: i + 1, order }));
  it.each<[string, FoldPoint[], string, number]>([
    ["todo es anterior: basta la última", points("a", "b"), "c", 2],
    ["una posterior al final", points("a", "c"), "b", 1],
    ["la última es anterior, pero lleva dentro una posterior", points("c", "a"), "b", 0],
    ["rehacer una obliga a rehacer las que van después en el orden", points("b", "d", "a"), "c", 0],
    ["no se pasa de una puesta a mano", points("c", null, "d"), "b", 2],
    [
      "ni de la que sigue a una borrada",
      [
        { n: 1, order: "c" },
        { n: 3, order: "d" },
        { n: 4, order: "e" },
      ],
      "b",
      2,
    ],
    ["sin historial", [], "a", 0],
  ])("%s", (_name, list, order, expected) => {
    expect(foldBase(list, order)).toBe(expected);
  });
});

describe("lo que recibe un bot al empezar", () => {
  const mem = (schema: string, v: number) => ({ snapshotId: `s${v}`, schema, json: `{"v":${v}}` });
  const offer: MemoryOffer = { maxBytes: MAX, maxWrites: 1, own: null, inherit: [], hasTeam: false, team: null };

  it("hereda de la versión más nueva que declare el mismo esquema, y sólo si no tiene nada propio", () => {
    const inherit = [mem("v2", 3), mem("v1", 2), mem("v1", 1)];
    expect(welcomeMemory({ ...offer, inherit }, "v1").individual).toEqual({ v: 2 });
    expect(welcomeMemory({ ...offer, inherit }, "v3").individual).toBeNull();
    expect(welcomeMemory({ ...offer, inherit, own: mem("v1", 9) }, "v1").individual).toEqual({ v: 9 });
    // Lo suyo es de otro esquema: no se salta a una versión anterior.
    expect(welcomeMemory({ ...offer, inherit, own: mem("v9", 9) }, "v1").individual).toBeNull();
  });

  it("sin memoria de equipo el campo no aparece; con ella vacía o de otro esquema, es null", () => {
    expect(welcomeMemory(offer, "v1")).not.toHaveProperty("team");
    expect(welcomeMemory({ ...offer, hasTeam: true }, "v1").team).toBeNull();
    expect(welcomeMemory({ ...offer, hasTeam: true, team: mem("v2", 1) }, "v1").team).toBeNull();
    expect(welcomeMemory({ ...offer, hasTeam: true, team: mem("v1", 1) }, "v1").team).toEqual({ v: 1 });
  });
});

describe("fichero de intercambio", () => {
  const file = () =>
    buildExchange({
      exportedAt: "2027-01-01T10:00:00.000Z",
      space: { scope: "bot_version", subjectId: "b@1" },
      bot: { botId: "b", version: 1 },
      memorySchema: "v1",
      environment: { engineVersion: "0.5.0", rulesHash: "r", mapChecksum: null, seed: "s" },
      data: { b: 1, a: ["ñ", 0.5] },
    });

  it("lo exportado se importa igual, aunque cambie el orden de las claves", () => {
    const f = file();
    const back = JSON.parse(JSON.stringify(f));
    expect(parseExchange(back, MAX).exchange).toEqual(f);
    expect(parseExchange(Object.fromEntries(Object.entries(back).reverse()), MAX).checked.sha256).toBe(
      sha256Hex('{"a":["ñ",0.5],"b":1}'),
    );
  });

  it("rechaza textos que la base no puede guardar, aunque la huella cuadre", () => {
    for (const engineVersion of ["0.5\u0000", "0.5\ud800"]) {
      const { sha256: _s, ...body } = file();
      const bad = { ...body, environment: { ...body.environment, engineVersion } };
      expect(() => parseExchange({ ...bad, sha256: sha256Hex(canonicalHashInput(bad)) }, MAX)).toThrow(/mal escritos/);
    }
  });

  it("sólo JSON puro: lo demás se rechaza en vez de convertirse", () => {
    const list = [1, 2];
    delete list[0];
    const others = [
      undefined,
      1n,
      Number.NaN,
      Infinity,
      new Date(0),
      new Map(),
      new (class A {})(),
      () => 1,
      Symbol("s"),
      list,
    ];
    for (const x of others) expect(() => checkData({ x }, MAX), String(typeof x)).toThrow(MemoryError);
  });

  it.each(VECTORS.cases)("vector común con Python: $name", ({ json, canonical, sha256 }) => {
    for (const text of json) {
      expect(canonicalHashInput(JSON.parse(text))).toBe(canonical);
      expect(sha256Hex(canonicalHashInput(JSON.parse(text)))).toBe(sha256);
    }
  });

  it("cualquier cambio en el fichero, también fuera de los datos, rompe la huella", () => {
    const changes: ((f: any) => void)[] = [
      (f) => (f.data.b = 2),
      (f) => (f.memorySchema = "v2"),
      (f) => (f.space.subjectId = "otro@1"),
      (f) => (f.environment.seed = "t"),
      (f) => (f.sha256 = "0".repeat(64)),
      (f) => delete f.sha256,
    ];
    for (const change of changes) {
      const f = JSON.parse(JSON.stringify(file()));
      change(f);
      expect(
        code(() => parseExchange(f, MAX)),
        change.toString(),
      ).toBe("memory_invalid");
    }
  });

  it("rechaza otro formato, otra versión, campos de más y lo que no cabe, aunque la huella cuadre", () => {
    const signed = (patch: object) => {
      const { sha256: _s, ...body } = { ...file(), ...patch };
      return { ...body, sha256: sha256Hex(canonicalHashInput(body)) };
    };
    expect(code(() => parseExchange(signed({}), MAX))).toBe("ok");
    for (const patch of [
      { format: "otro" },
      { formatVersion: 2 },
      { codigo: "x" },
      { bot: { botId: "b", version: 0 } },
      { bot: undefined },
      { exportedAt: "ayer" },
      { memorySchema: "con espacios" },
      { space: { scope: "user", subjectId: "x" } },
      { environment: { engineVersion: "1" } },
      { data: [1] },
    ]) {
      expect(
        code(() => parseExchange(signed(patch), MAX)),
        JSON.stringify(patch),
      ).toBe("memory_invalid");
    }
    expect(code(() => parseExchange(signed({ data: { a: "x".repeat(200) } }), 100))).toBe("memory_quota_exceeded");
  });
});

describe("comparación", () => {
  it("dice qué claves cambian y por qué dos pruebas no son comparables; lo desconocido no cuenta como igual", () => {
    expect(diffData({ a: 1, b: { x: 1, y: 2 }, c: 1 }, { b: { y: 2, x: 1 }, c: 2, d: 1 })).toEqual({
      added: ["d"],
      removed: ["a"],
      changed: ["c"],
      same: 1,
    });
    const env = { engineVersion: "1", rulesHash: "r", mapChecksum: "m", seed: "s" };
    expect(environmentDifferences(env, { ...env })).toEqual([]);
    expect(environmentDifferences(env, { ...env, seed: "t", mapChecksum: null })).toEqual(["mapChecksum", "seed"]);
    expect(environmentDifferences({ ...env, rulesHash: null }, { ...env, rulesHash: null })).toEqual(["rulesHash"]);
  });
});
