/**
 * TD-069/TD-073 · Empates en círculo (a gana a b, b a c, c a a, con los mismos puntos): el orden de la tabla está bien
 * definido, no depende del orden de entrada y, sin círculo, es el de siempre.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { sortTable, type TableRow } from "./results.js";

const row = (id: string, points: number, scoreDiff: number, seed: number): TableRow => ({
  id,
  points,
  wins: 0,
  losses: 0,
  draws: 0,
  scoreDiff,
  seed,
  byes: 0,
  technical: 0,
});
const wins = (...pairs: string[]) => {
  const m = new Map<string, number>();
  for (const p of pairs) m.set(p, (m.get(p) ?? 0) + 1);
  return m;
};
const ids = (rows: TableRow[]) => rows.map((r) => r.id).join("");
const order = (rows: TableRow[], h2h: Map<string, number>) => ids(sortTable(rows, h2h));
/** El orden anterior al arreglo, sólo por parejas: la referencia de «el de siempre». */
const orderByPairs = (rows: TableRow[], h2h: Map<string, number>) =>
  ids(
    [...rows].sort(
      (a, b) =>
        b.points - a.points ||
        (h2h.get(`${b.id}|${a.id}`) ?? 0) - (h2h.get(`${a.id}|${b.id}`) ?? 0) ||
        b.scoreDiff - a.scoreDiff ||
        a.seed - b.seed ||
        (a.id < b.id ? -1 : 1),
    ),
  );
const permutations = <T>(xs: T[]): T[][] =>
  xs.length < 2 ? [xs] : xs.flatMap((x, i) => permutations(xs.filter((_, k) => k !== i)).map((p) => [x, ...p]));

describe("TD073_CIRCULO · orden dentro de un círculo", () => {
  it("círculo de tres: decide la diferencia, igual con las seis permutaciones de entrada", () => {
    const rows = [row("a", 3, 1, 1), row("b", 3, 5, 2), row("c", 3, 3, 3)];
    const h2h = wins("a|b", "b|c", "c|a");
    for (const p of permutations(rows)) expect(order(p, h2h)).toBe("bca");
    // Control: el orden anterior SÍ depende de la entrada (si no, este test no probaría nada).
    expect(new Set(permutations(rows).map((p) => orderByPairs(p, h2h))).size).toBeGreaterThan(1);
  });

  it("a igualdad de diferencia, el orden de inscripción", () => {
    const rows = [row("a", 3, 0, 2), row("b", 3, 0, 3), row("c", 3, 0, 1)];
    for (const p of permutations(rows)) expect(order(p, wins("a|b", "b|c", "c|a"))).toBe("cab");
  });

  it("el balance de directos dentro del círculo va antes que la diferencia, y no cuenta los de fuera", () => {
    // Círculo a→b→c→d→a, y además a gana a c: a tiene balance +1 y c −1. Los de x (con más puntos) no cuentan.
    const rows = [row("a", 6, -9, 4), row("b", 6, 1, 1), row("c", 6, 9, 2), row("d", 6, 2, 3), row("x", 9, 0, 5)];
    const h2h = wins("a|b", "b|c", "c|d", "d|a", "a|c", "c|x", "c|x", "c|x", "x|a");
    for (const p of permutations(rows)) expect(order(p, h2h)).toBe("xadbc");
  });

  it("quien gana a todos los del círculo queda delante de él, y quien pierde con todos, detrás", () => {
    const rows = [row("a", 3, 1, 1), row("b", 3, 5, 2), row("c", 3, 3, 3), row("p", 3, -9, 4), row("u", 3, 9, 5)];
    const h2h = wins("a|b", "b|c", "c|a", "p|a", "p|b", "p|c", "p|u", "a|u", "b|u", "c|u");
    for (const p of permutations(rows)) expect(order(p, h2h)).toBe("pbcau");
  });

  /** Tablas al azar con muchos empates: puntos, diferencias y directos de rango pequeño. */
  const pointsAndDiff = fc.tuple(fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: 2 }));
  const table = fc.integer({ min: 2, max: 7 }).chain((n) =>
    fc.record({
      cells: fc.array(pointsAndDiff, { minLength: n, maxLength: n }),
      duels: fc.array(fc.integer({ min: -1, max: 1 }), { minLength: n * n, maxLength: n * n }),
      keys: fc.array(fc.integer(), { minLength: n, maxLength: n }),
    }),
  );
  const rowsOf = (cells: [number, number][]) =>
    cells.map(([points, diff], i) => row(String.fromCharCode(97 + i), points, diff, i + 1));
  const h2hOf = (rows: TableRow[], duels: number[]) => {
    const m = new Map<string, number>();
    rows.forEach((a, i) =>
      rows.forEach((b, k) => {
        const d = duels[i * rows.length + k];
        if (i < k && d) m.set(d > 0 ? `${a.id}|${b.id}` : `${b.id}|${a.id}`, 1);
      }),
    );
    return m;
  };
  const before = (a: TableRow, b: TableRow, h2h: Map<string, number>) => order([a, b], h2h)[0] === a.id;

  it("TD069_PROPIEDAD: cualquier permutación de entrada da el mismo orden", () => {
    let cycles = 0;
    fc.assert(
      fc.property(table, ({ cells, duels, keys }) => {
        const rows = rowsOf(cells);
        const h2h = h2hOf(rows, duels);
        const shuffled = rows.map((r, i) => ({ r, k: keys[i] })).sort((x, y) => x.k - y.k);
        const input = shuffled.map((x) => x.r);
        if (orderByPairs(rows, h2h) !== order(rows, h2h)) cycles++;
        expect(order(input, h2h)).toBe(order(rows, h2h));
      }),
      { numRuns: 2000, seed: 73 },
    );
    expect(cycles, "la muestra no contiene círculos").toBeGreaterThan(0);
  });

  it("TD069_SIN_CIRCULO: sin círculos, el orden es exactamente el de siempre", () => {
    let checked = 0;
    fc.assert(
      fc.property(table, ({ cells, duels }) => {
        const rows = rowsOf(cells);
        const h2h = h2hOf(rows, duels);
        const cyclic = rows.some((a) =>
          rows.some((b) => rows.some((c) => before(a, b, h2h) && before(b, c, h2h) && before(c, a, h2h))),
        );
        if (cyclic) return;
        checked++;
        expect(order(rows, h2h)).toBe(orderByPairs(rows, h2h));
      }),
      { numRuns: 2000, seed: 69 },
    );
    expect(checked).toBeGreaterThan(200);
  });
});
