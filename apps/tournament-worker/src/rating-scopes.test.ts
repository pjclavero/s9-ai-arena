/** v1x · Elo de versión y de equipo, parte pura. Con la fórmula de V1, que se prueba en ratings.test.ts. */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { RatingProfile } from "../../../packages/competition/contracts.js";
import { EXAMPLES, IDS } from "../../../packages/competition/examples.js";
import {
  ladderStatus,
  openingBase,
  profileAccepts,
  scopeDeltas,
  teamSides,
  versionSides,
  type BattleParticipant,
  type ScopeSide,
} from "./rating-scopes.js";
import { EloSystem, expectedScore } from "./ratings.js";

const TEAMS = { A: IDS.teamRed, B: IDS.teamBlue };
const side = (name: "A" | "B", bots: readonly string[], score: number): BattleParticipant[] =>
  bots.map((botId) => ({ botId, version: 1, side: name, score }));
const battle = (n: number, a = 1, b = 0) => [
  ...side("A", IDS.redBots.slice(0, n), a),
  ...side("B", IDS.blueBots.slice(0, n), b),
];
const even = (sides: ScopeSide[], r = 1000) => new Map(sides.map((s) => [s.subjectId, r]));
const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

describe("Elo de equipo", () => {
  it("[ELO-UN-INTERCAMBIO] un 4v4 mueve lo mismo que un 1v1: no se multiplica por integrantes", () => {
    for (const n of [1, 2, 4]) {
      const sides = teamSides(battle(n), TEAMS, "A");
      expect(sides).toHaveLength(2);
      const d = scopeDeltas(sides, even(sides), 24);
      expect(d.get(IDS.teamRed)).toBe(12);
      expect(d.get(IDS.teamBlue)).toBe(-12);
    }
  });

  it("registra quién jugó en cada bando", () => {
    const [red, blue] = teamSides(battle(2), TEAMS, "A");
    expect(red.members).toEqual(IDS.redBots.slice(0, 2).map((botId) => ({ botId, version: 1 })));
    expect(blue.members).toHaveLength(2);
  });

  it("el resultado es el del equipo: un descalificado del que gana no lo cambia", () => {
    const p = battle(2);
    p[0].score = 0;
    expect(teamSides(p, TEAMS, "A").map((s) => s.score)).toEqual([1, 0]);
    expect(teamSides(p, TEAMS, "draw").map((s) => s.score)).toEqual([0.5, 0.5]);
  });

  it.each([
    ["falta la identidad de uno", { A: IDS.teamRed, B: null }, "A"],
    ["faltan las dos", { A: null, B: null }, "A"],
    ["el mismo equipo en los dos bandos", { A: IDS.teamRed, B: IDS.teamRed }, "A"],
    ["no hay ganador ni empate", TEAMS, null],
    ["gana un bando que no jugó", TEAMS, "C"],
  ])("[ELO-SIN-IDENTIDAD] no puntúa nadie si %s", (_n, teams, winner) => {
    expect(teamSides(battle(2), teams, winner)).toEqual([]);
  });

  it("tampoco con tres bandos", () => {
    expect(teamSides([...battle(1), { botId: "x", version: 1, side: "C", score: 0 }], TEAMS, "A")).toEqual([]);
  });
});

describe("Elo de versión", () => {
  it("dos versiones del mismo bot son sujetos distintos", () => {
    const [a] = versionSides([{ botId: "b", version: 1, side: "A", score: 1 }]);
    const [b] = versionSides([{ botId: "b", version: 2, side: "A", score: 1 }]);
    expect([a.subjectId, b.subjectId]).toEqual(["b@1", "b@2"]);
  });

  it("es la fórmula de V1 con las valoraciones del ámbito", () => {
    const sides = versionSides(battle(1));
    const r = new Map([
      [sides[0].subjectId, 1100],
      [sides[1].subjectId, 900],
    ]);
    expect(scopeDeltas(sides, r, 32).get(sides[0].subjectId)).toBe(32 * (1 - expectedScore(1100, 900)));
  });
});

it("[ELO-SUMA-CERO] en los dos ámbitos, con cualquier tamaño, resultado y K", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 6 }),
      fc.constantFrom("A", "B", "draw"),
      fc.integer({ min: 1, max: 100 }),
      fc.array(fc.integer({ min: 100, max: 3000 }), { minLength: 12, maxLength: 12 }),
      (n, winner, k, rs) => {
        const p = battle(
          n,
          winner === "A" ? 1 : winner === "B" ? 0 : 0.5,
          winner === "B" ? 1 : winner === "A" ? 0 : 0.5,
        );
        for (const sides of [versionSides(p), teamSides(p, TEAMS, winner)]) {
          const ratings = new Map(sides.map((s, i) => [s.subjectId, rs[i]]));
          const d = scopeDeltas(sides, ratings, k);
          expect(d.size).toBe(sides.length);
          expect(Math.abs(sum(d))).toBeLessThan(1e-9);
        }
      },
    ),
  );
});

describe("perfil", () => {
  const profile: RatingProfile = { ...EXAMPLES.profile, initial: 1200, teamSizes: [2], modes: ["team_deathmatch"] };
  const from = (policy: RatingProfile["carry"]["policy"], fraction?: number): RatingProfile => ({
    ...profile,
    carry: { policy, fraction, fromSeasonId: "season-1" },
  });

  it("sin perfil entra todo; con él, sólo sus modalidades y tamaños, en los dos bandos", () => {
    expect(profileAccepts(null, "deathmatch", battle(3))).toBe(true);
    expect(profileAccepts(profile, "team_deathmatch", battle(2))).toBe(true);
    expect(profileAccepts(profile, "deathmatch", battle(2))).toBe(false);
    expect(profileAccepts(profile, "team_deathmatch", battle(3))).toBe(false);
    expect(profileAccepts(profile, "team_deathmatch", battle(2).slice(1))).toBe(false);
  });

  it("base de partida: V1, reinicio, continuidad y herencia parcial, con su origen", () => {
    const reset = { base: 1200, policy: "reset", fromSeasonId: null, inherited: null };
    expect(openingBase(null, 1500)).toEqual({ ...reset, base: 1000 });
    expect(openingBase(from("reset"), 1500)).toEqual(reset);
    expect(openingBase(from("keep"), 1500.125)).toEqual({
      base: 1500.125,
      policy: "keep",
      fromSeasonId: "season-1",
      inherited: 1500.125,
    });
    expect(openingBase(from("partial", 0.5), 1500)).toMatchObject({ base: 1350, inherited: 1500 });
    // Quien no jugó la temporada de origen empieza con el valor inicial.
    expect(openingBase(from("keep"), null)).toEqual({ ...reset, policy: "keep" });
  });
});

it("la fórmula es la misma función de V1, no una copia", () => {
  const sides = versionSides(battle(2));
  const ratings = new Map(sides.map((s, i) => [s.subjectId, 900 + i * 70]));
  expect(scopeDeltas(sides, ratings, 24)).toEqual(
    EloSystem.deltas(
      sides.map((s) => ({ botId: s.subjectId, team: s.side, rating: ratings.get(s.subjectId)!, score: s.score })),
      24,
    ),
  );
});

it("[ELO-PUESTO] provisional hasta el mínimo, inactivo pasado el plazo; sin perfil, siempre con puesto", () => {
  const rules = { minBattles: 3, inactivityDays: 10 };
  const now = new Date("2027-02-01T00:00:00Z");
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);
  expect(ladderStatus(null, 1, daysAgo(900), now)).toBe("ranked");
  expect(ladderStatus(rules, 2, daysAgo(1), now)).toBe("provisional");
  expect(ladderStatus(rules, 3, daysAgo(10), now)).toBe("ranked");
  expect(ladderStatus(rules, 3, daysAgo(11), now)).toBe("inactive");
  expect(ladderStatus({ ...rules, inactivityDays: null }, 3, daysAgo(900), now)).toBe("ranked");
});
