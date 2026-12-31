/**
 * TD-085 · La fórmula compartida del número de batallas (packages/game-rules/tournament-size.ts) contra el calendario
 * REAL: el que dan los generadores de formats.ts, jugado entero, para muchos tamaños. La persistencia y las rondas
 * que crea el worker están en tournament-size-worker.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  generateInitialSchedule,
  generateSwissRound,
  generateTeams,
  recommendedSwissRounds,
  type Entrant,
  type Pairing,
  type SwissStanding,
  type TournamentFormat,
} from "./formats.js";
import {
  DEFAULT_MAX_TOURNAMENT_BATTLES,
  TOURNAMENT_BATTLES_CEILING,
  maxParticipantsWithin,
  measuredBattles,
  tournamentBattleLimit,
  tournamentBattles,
} from "../../../packages/game-rules/tournament-size.js";

const FORMATS: TournamentFormat[] = [
  "league",
  "round_robin",
  "single_elimination",
  "double_elimination",
  "swiss",
  "teams",
];
const SIZES = [...Array.from({ length: 39 }, (_, i) => i + 2), 63, 64, 65, 100];
const entrants = (n: number): Entrant[] => Array.from({ length: n }, (_, i) => ({ id: `b${i + 1}`, seed: i + 1 }));

type HomeWins = (p: Pairing, k: number) => boolean;
/** Resultados guionizados. «Sorpresa»: gana siempre el local menos en la gran final, que pierde el invicto. */
const SCRIPTS: Record<string, HomeWins> = {
  local: () => true,
  visitante: () => false,
  sorpresa: (p) => p.slot !== "GF",
  alterno: (_p, k) => k % 2 === 0,
  revuelto: (_p, k) => (k * 7919) % 13 < 6,
};

/** Juega un calendario entero y devuelve los enfrentamientos disputados (sin descansos ni formalidades). */
function played(format: TournamentFormat, n: number, homeWins: HomeWins): number {
  if (format === "swiss") return playedSwiss(n, homeWins);
  const pending =
    format === "teams"
      ? generateTeams(entrants(n).map((e) => ({ teamId: e.id, roster: [e.id] })))
      : generateInitialSchedule(format, entrants(n));
  const done = new Map<string, { winner: string | null; loser: string | null }>();
  let count = 0;
  let guard = pending.length ** 2 + 10;
  while (pending.length > 0) {
    if (guard-- <= 0) throw new Error("calendario sin resolver");
    const p = pending.shift()!;
    if ((p.homeSource && !done.has(p.homeSource.slot)) || (p.awaySource && !done.has(p.awaySource.slot))) {
      pending.push(p);
      continue;
    }
    const home = p.home ?? (p.homeSource ? done.get(p.homeSource.slot)![p.homeSource.take] : null);
    const away = p.away ?? (p.awaySource ? done.get(p.awaySource.slot)![p.awaySource.take] : null);
    const formality = p.conditionalOn !== undefined && done.get(p.conditionalOn)!.winner === home;
    if (p.bye || home === null || away === null || formality) {
      done.set(p.slot, { winner: home ?? away, loser: null });
      continue;
    }
    const w = homeWins(p, count++);
    done.set(p.slot, { winner: w ? home : away, loser: w ? away : home });
  }
  return count;
}

function playedSwiss(n: number, homeWins: HomeWins): number {
  const table: SwissStanding[] = entrants(n).map((e) => ({ id: e.id, seed: e.seed, points: 0, byes: 0 }));
  const met = new Set<string>();
  let count = 0;
  for (let round = 1; round <= recommendedSwissRounds(n); round++) {
    for (const p of generateSwissRound(table, met, round)) {
      if (p.bye) {
        table.find((s) => s.id === p.home)!.byes!++;
        continue;
      }
      met.add([p.home!, p.away!].sort().join("|"));
      table.find((s) => s.id === (homeWins(p, count) ? p.home : p.away))!.points += 3;
      count++;
    }
  }
  return count;
}

describe("TD-085 · número de batallas de un torneo", () => {
  it.each(FORMATS)("TD085_FORMULA %s: coincide con el calendario real en todos los tamaños", (format) => {
    for (const n of SIZES) {
      const { min, max } = tournamentBattles(format, n);
      // El emparejador del suizo explora combinaciones: con marcadores revueltos y muchos inscritos tarda de más.
      const scripts = format === "swiss" && n > 16 ? { local: SCRIPTS.local } : SCRIPTS;
      const seen = Object.values(scripts).map((s) => played(format, n, s));
      expect([Math.min(...seen), Math.max(...seen)], `${format} con ${n}`).toEqual([min, max]);
    }
  });

  it("TD085_COTA sólo la doble eliminación depende de los resultados, y en un enfrentamiento", () => {
    for (const format of FORMATS) {
      for (const n of SIZES) {
        const { min, max } = tournamentBattles(format, n, 3);
        expect(max - min).toBe(format === "double_elimination" ? 3 : 0);
      }
    }
  });

  it("TD085_PARTIDAS cada enfrentamiento multiplica por sus partidas; sin indicarlas, 1", () => {
    for (const format of FORMATS) {
      const one = tournamentBattles(format, 7);
      expect(tournamentBattles(format, 7, 1)).toEqual(one);
      expect(tournamentBattles(format, 7, 10)).toEqual({ min: one.min * 10, max: one.max * 10 });
    }
  });

  it("TD085_CABEN el máximo de participantes es el último que no pasa del límite", () => {
    for (const format of FORMATS) {
      for (const rounds of [1, 3, 10]) {
        for (const limit of [10, 150, 500]) {
          const n = maxParticipantsWithin(format, rounds, limit);
          if (n > 0) expect(tournamentBattles(format, n, rounds).max).toBeLessThanOrEqual(limit);
          expect(tournamentBattles(format, Math.max(n, 1) + 1, rounds).max).toBeGreaterThan(limit);
          expect(n).not.toBe(1);
        }
      }
    }
    // Los de la documentación (docs/user/tournaments.md), con el límite de fábrica.
    const caben = (rounds: number) => FORMATS.map((f) => maxParticipantsWithin(f, rounds, 150));
    expect(caben(1)).toEqual([12, 17, 151, 75, 51, 17]);
    expect(caben(10)).toEqual([4, 6, 16, 8, 8, 6]);
  });

  it("TD085_PEQUENO con menos de 2 no hay batallas, y un formato desconocido no se calcula a ciegas", () => {
    for (const format of FORMATS) {
      for (const n of [0, 1]) expect(tournamentBattles(format, n, 5)).toEqual({ min: 0, max: 0 });
    }
    expect(() => tournamentBattles("copa" as TournamentFormat, 4)).toThrow(/desconocido/);
  });

  it("TD085_LIMITE_PROPIO sin límite guardado, o ilegible, vale el techo fijo; nunca más que él", () => {
    expect(tournamentBattleLimit(150)).toBe(150);
    for (const bad of [undefined, null, 0, -1, 2.5, "150", Number.NaN, 10_000]) {
      expect(tournamentBattleLimit(bad)).toBe(TOURNAMENT_BATTLES_CEILING);
    }
  });

  it("TD085_MEDIDA 150 batallas caben en un día aunque todas duren como la más larga medida", () => {
    const hours = (mode: string, k: "mean" | "longest") =>
      Number(((DEFAULT_MAX_TOURNAMENT_BATTLES * measuredBattles(mode)![k]) / 3600).toFixed(1));
    expect([hours("deathmatch", "mean"), hours("deathmatch", "longest")]).toEqual([6.5, 14.5]);
    expect([hours("team_deathmatch", "mean"), hours("team_deathmatch", "longest")]).toEqual([14.3, 21.8]);
    expect(measuredBattles("__proto__")).toBeUndefined();
  });
});
