/**
 * TD-069/TD-073 · Empates en círculo (a gana a b, b a c, c a a, con los mismos puntos): el orden de la tabla está bien
 * definido, no depende del orden de entrada y, sin círculo, es el de siempre. Un torneo anterior a la regla no cambia.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fc from "fast-check";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { seedDev, DEV_USERS, DEFAULT_RULESET_ID } from "../../api/src/db/seeds/dev.js";
import { CYCLE_TIEBREAK_SINCE, leagueTable, sortTable, type TableRow } from "./results.js";
import { createBots } from "./testing/fixtures.js";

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
const order = (rows: TableRow[], h2h: Map<string, number>, legacyCycles = false) =>
  sortTable(rows, h2h, { legacyCycles })
    .map((r) => r.id)
    .join("");
const permutations = <T>(xs: T[]): T[][] =>
  xs.length < 2 ? [xs] : xs.flatMap((x, i) => permutations(xs.filter((_, k) => k !== i)).map((p) => [x, ...p]));

describe("TD073_CIRCULO · orden dentro de un círculo", () => {
  it("círculo de tres: decide la diferencia, igual con las seis permutaciones de entrada", () => {
    const rows = [row("a", 3, 1, 1), row("b", 3, 5, 2), row("c", 3, 3, 3)];
    const h2h = wins("a|b", "b|c", "c|a");
    for (const p of permutations(rows)) expect(order(p, h2h)).toBe("bca");
    // Control: el orden anterior SÍ depende de la entrada (si no, este test no probaría nada).
    expect(new Set(permutations(rows).map((p) => order(p, h2h, true))).size).toBeGreaterThan(1);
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
        if (order(rows, h2h, true) !== order(rows, h2h)) cycles++;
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
        expect(order(rows, h2h)).toBe(order(rows, h2h, true));
      }),
      { numRuns: 2000, seed: 69 },
    );
    expect(checked).toBeGreaterThan(200);
  });
});

describe("TD073_ANTERIORES · la regla no cambia los torneos creados antes", () => {
  let h: TestDbHandle;
  beforeAll(async () => {
    h = await startTestDb();
    await seedDev(h.db);
  }, 120_000);
  afterAll(async () => {
    await h?.stop();
  });

  /** Liguilla de tres con un círculo a→b→c→a, sin batallas: la diferencia es 0 y decide la inscripción. */
  async function cyclicTournament(createdAt: Date, tag: string) {
    const bots = await createBots(h.db, 3, `circ-${tag}`);
    const admin = await h.db("users").where({ email: DEV_USERS.admin }).first();
    const [t] = await h
      .db("tournaments")
      .insert({
        name: `circulo-${tag}`,
        format: "round_robin",
        mode: "deathmatch",
        ruleset_id: DEFAULT_RULESET_ID,
        state: "finished",
        created_by: admin.id,
        season_id: "Scirculo",
        created_at: createdAt,
      })
      .returning("id");
    for (const [i, b] of bots.entries()) {
      await h.db("entries").insert({
        tournament_id: t.id,
        bot_id: b.botId,
        version: b.version,
        loadout_revision: 1,
        frozen: true,
        created_at: new Date(createdAt.getTime() + i * 1000),
      });
    }
    // Orden de inscripción 0, 1, 2; el círculo va al revés: 0 pierde con 1, 1 con 2 y 2 con 0.
    for (const [home, away] of [
      [1, 0],
      [2, 1],
      [0, 2],
    ]) {
      await h.db("matches").insert({
        tournament_id: t.id,
        round: 1,
        slot: `M${home}${away}`,
        state: "finished",
        pairing: JSON.stringify({ home: bots[home].botId, away: bots[away].botId }),
        winner_bot_id: bots[home].botId,
      });
    }
    const table = await leagueTable(h.db, t.id, false);
    expect(table.map((r) => r.points)).toEqual([3, 3, 3]);
    return table.map((r) => bots.findIndex((b) => b.botId === r.id));
  }

  it("creado justo antes: conserva el orden anterior; creado desde el corte: regla nueva", async () => {
    const at = CYCLE_TIEBREAK_SINCE.getTime();
    // Lo que daba el código anterior con estos datos: la ordenación por parejas sobre el orden de inscripción.
    const rows = ["0", "1", "2"].map((id, i) => row(id, 3, 0, i + 1));
    const legacy = [...order(rows, wins("1|0", "2|1", "0|2"), true)].map(Number);
    expect(legacy).not.toEqual([0, 1, 2]); // control: aquí las dos reglas difieren
    expect(await cyclicTournament(new Date(at - 1), "antes")).toEqual(legacy);
    expect(await cyclicTournament(new Date(at), "desde")).toEqual([0, 1, 2]);
  });
});
