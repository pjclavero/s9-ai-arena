import { describe, expect, it } from "vitest";
import {
  cleanMapPolicy,
  mapPolicyProblems,
  NO_PREFERENCES,
  preferenceProblems,
  secretWarning,
  type MapPolicyConfig,
  type MapPreferences,
} from "./map-policy.js";
import { decideSeries, type SeriesInput } from "./map-selection.js";

const ids = ["a", "b", "c", "d", "e", "f", "g"];
const config = (over: Partial<MapPolicyConfig>): MapPolicyConfig => ({
  schema: 1,
  policy: "draw",
  sidePolicy: "swap",
  secret: false,
  ...over,
});
const series = (c: Partial<MapPolicyConfig>, over: Partial<SeriesInput> = {}) =>
  decideSeries({
    matchId: "m1",
    config: config(c),
    pool: ids.map((mapId) => ({ mapId, mapVersion: 2 })),
    round: 1,
    games: 3,
    tournamentSeed: "torneo",
    matchSeed: "partido",
    home: NO_PREFERENCES,
    away: NO_PREFERENCES,
    hasReturnMatch: false,
    ...over,
  });
const maps = (d: ReturnType<typeof series>) => d.map((x) => x.mapId);
const sides = (d: ReturnType<typeof series>) => d.map((x) => x.homeSide);
const seeds = Array.from({ length: 40 }, (_, i) => `s${i}`);
const prefs = (p: Partial<MapPreferences>): MapPreferences => ({ ...NO_PREFERENCES, ...p });

describe("selección de mapa", () => {
  it("fijo, por jornada y sorteo sin repetir", () => {
    expect(maps(series({ policy: "fixed", fixedMapId: "c" }))).toEqual(["c", "c", "c"]);
    expect(maps(series({ policy: "per_round", byRound: ["a", "b"] }, { round: 2 }))).toEqual(["b", "b", "b"]);
    expect(maps(series({ policy: "per_round", byRound: ["a", "b"] }, { round: 3 }))).toEqual(["a", "a", "a"]);
    for (const matchSeed of seeds) expect(new Set(maps(series({}, { matchSeed }))).size).toBe(3);
    expect(new Set(seeds.map((matchSeed) => maps(series({}, { matchSeed }))[0])).size).toBeGreaterThan(4);
  });

  it("la rotación no repite mapa hasta dar la vuelta, y toda la jornada juega lo mismo", () => {
    const two = (round: number, matchSeed = "x") =>
      maps(series({ policy: "rotation" }, { round, games: 2, matchSeed }));
    const seen = [...two(1), ...two(2), ...two(3), ...two(4)];
    expect(new Set(seen.slice(0, 7)).size).toBe(7);
    expect(seen[7]).toBe(seen[0]);
    expect(two(2, "otro partido")).toEqual(two(2));
  });

  it("mejor de tres con siete mapas: 2 vetos, 2 elecciones, 2 vetos y desempate, según las preferencias", () => {
    const home = prefs({ favourites: ["a", "b"], vetoes: ["g", "f"] });
    const away = prefs({ favourites: ["c", "d"], vetoes: ["a", "e"] });
    for (const matchSeed of seeds) {
      const d = series({ policy: "veto" }, { home, away, matchSeed });
      const t = d[2].trace.filter((s) => !s.step.startsWith("side"));
      const first = t[0].by;
      expect(t.map((s) => s.step)).toEqual(["first_turn", "veto", "veto", "veto", "veto", "decider"]);
      // El visitante veta «a», el favorito del local, que entonces elige «b».
      const byTeam = { home: "b", away: "c" } as const;
      const second = first === "home" ? "away" : "home";
      expect(maps(d)).toEqual([byTeam[first as "home"], byTeam[second], "d"]);
      const out = t.filter((s) => s.step === "veto").map((s) => s.mapId);
      expect(new Set([...out, ...maps(d)]).size).toBe(7);
    }
  });

  it("los vetos funcionan sin preferencias y con cualquier número de juegos y mapas", () => {
    for (const games of [1, 2, 3, 4, 5, 7])
      for (let n = Math.max(2, games); n <= 7; n++) {
        const pool = ids.slice(0, n).map((mapId) => ({ mapId, mapVersion: 1 }));
        const m = maps(series({ policy: "veto" }, { games, pool }));
        expect(m, `${games}/${n}`).toHaveLength(games);
        expect(new Set(m).size).toBe(games);
      }
  });

  it("elige el local, siempre o por turnos", () => {
    const home = prefs({ favourites: ["a", "b", "c"] });
    const away = prefs({ favourites: ["a", "g"] });
    expect(maps(series({ policy: "home_choice" }, { home, away }))).toEqual(["a", "b", "c"]);
    const d = series({ policy: "home_choice", chooser: "alternate" }, { home, away });
    expect(maps(d)).toEqual(["a", "g", "b"]);
    expect(d.map((x) => x.trace[0].by)).toEqual(["home", "away", "home"]);
  });

  it("quien no dejó favoritos no acaba en un mapa que vetó mientras haya otro", () => {
    const home = prefs({ vetoes: ids.slice(0, 6) });
    for (const matchSeed of seeds)
      expect(maps(series({ policy: "home_choice" }, { home, matchSeed, games: 1 }))).toEqual(["g"]);
  });

  it("los mapas generados tienen identificador propio por juego y estable", () => {
    const d = series({ policy: "generated" }, { pool: [] });
    expect(new Set(maps(d)).size).toBe(3);
    for (const id of maps(d)) expect(id).toMatch(/^gen-[0-9a-f]{20}$/);
    expect(series({ policy: "generated" }, { pool: [] })).toEqual(d);
  });

  it("misma entrada, misma decisión; la semilla cambia el resultado", () => {
    expect(series({ policy: "veto" })).toEqual(series({ policy: "veto" }));
    expect(
      new Set(seeds.map((matchSeed) => maps(series({ policy: "veto" }, { matchSeed })).join())).size,
    ).toBeGreaterThan(5);
  });
});

describe("bandos", () => {
  it("fijo, intercambio, e ida y vuelta con y sin partido de vuelta", () => {
    expect(sides(series({ sidePolicy: "fixed" }))).toEqual(["red", "red", "red"]);
    expect(sides(series({ sidePolicy: "swap" }))).toEqual(["red", "blue", "red"]);
    expect(sides(series({ sidePolicy: "home_away" }, { games: 4 }))).toEqual(["red", "red", "blue", "blue"]);
    expect(sides(series({ sidePolicy: "home_away" }, { games: 2, hasReturnMatch: true }))).toEqual(["red", "red"]);
  });

  it("el sorteo da los dos bandos", () => {
    const got = seeds.map((matchSeed) => sides(series({ sidePolicy: "draw" }, { matchSeed, games: 1 }))[0]);
    expect(new Set(got)).toEqual(new Set(["red", "blue"]));
  });

  it("elige bando el rival de quien eligió mapa, y el desempate va a sorteo", () => {
    const home = prefs({ side: "red" });
    const away = prefs({ side: "red" });
    const d = series({ policy: "veto", sidePolicy: "opponent_of_map_choice" }, { home, away });
    for (const x of d.slice(0, 2)) {
      const picker = x.trace.find((s) => s.step.startsWith("pick"))!.by;
      // Los dos quieren el rojo: se lo queda quien NO eligió el mapa.
      expect(x.homeSide).toBe(picker === "home" ? "blue" : "red");
      expect(x.trace.at(-1)).toMatchObject({ by: picker === "home" ? "away" : "home" });
    }
    expect(d[2].trace.at(-1)).toMatchObject({ by: "system" });
  });
});

describe("validación de la política", () => {
  const problems = (c: Partial<MapPolicyConfig>, t = { pool: ids, games: 3 }) => mapPolicyProblems(config(c), t);
  it("acepta lo coherente y rechaza lo que no se podría jugar", () => {
    expect(problems({})).toEqual([]);
    expect(problems({ policy: "veto" })).toEqual([]);
    expect(problems({ policy: "veto" }, { pool: ["a", "b"], games: 3 })).toHaveLength(1);
    expect(problems({ policy: "fixed" })).toHaveLength(1);
    expect(problems({ policy: "fixed", fixedMapId: "z" })).toHaveLength(1);
    expect(problems({ policy: "rotation" }, { pool: ["a", "a"], games: 1 })).toHaveLength(1);
    expect(problems({ policy: "per_round", byRound: [] })).toHaveLength(1);
    expect(problems({ policy: "per_round", byRound: ["z"] })).toHaveLength(1);
    expect(problems({ policy: "generated" })).toHaveLength(3);
    expect(
      problems(
        { policy: "generated", generated: { widthM: 120, heightM: 80, wallDensity: 0.5 } },
        { pool: [], games: 1 },
      ),
    ).toEqual([]);
    expect(problems({ sidePolicy: "opponent_of_map_choice" })).toHaveLength(1);
    expect(problems({ orders: [] } as never)).toHaveLength(1);
    expect(mapPolicyProblems(null, { pool: ids, games: 1 })).toHaveLength(1);
  });
  it("comprueba también las opciones de otra política, y sólo guarda las de la elegida", () => {
    const wrong: Record<string, unknown[]> = {
      fixedMapId: [5, null, {}, "z"],
      byRound: ["a", 5, null, {}, [5], []],
      chooser: [5, null, "away"],
      generated: [null, 5, {}, { widthM: "100", heightM: 80, wallDensity: 0.5 }],
    };
    for (const [key, values] of Object.entries(wrong))
      for (const v of values)
        for (const policy of ["draw", "veto"] as const)
          expect(problems({ policy, [key]: v }), `${policy} ${key}=${JSON.stringify(v)}`).not.toEqual([]);
    const all = {
      fixedMapId: "a",
      byRound: ["a", "b"],
      chooser: "alternate" as const,
      generated: { widthM: 100, heightM: 80, wallDensity: 0.5, extra: 1 },
    };
    expect(problems(all)).toEqual([]);
    const clean = (policy: MapPolicyConfig["policy"]) => {
      const {
        schema: _s,
        policy: _p,
        sidePolicy: _b,
        secret: _x,
        ...rest
      } = cleanMapPolicy(config({ policy, ...all }));
      return rest;
    };
    expect(clean("draw")).toEqual({});
    expect(clean("fixed")).toEqual({ fixedMapId: "a" });
    expect(clean("per_round")).toEqual({ byRound: ["a", "b"] });
    expect(clean("home_choice")).toEqual({ chooser: "alternate" });
    expect(clean("generated")).toEqual({ generated: { widthM: 100, heightM: 80, wallDensity: 0.5 } });
  });
  it("avisa de las políticas en las que una batalla descubre el mapa de otras", () => {
    for (const p of ["fixed", "rotation", "per_round"] as const) expect(secretWarning(p, 2), p).toMatch(/primera/);
    for (const p of ["draw", "home_choice", "veto", "generated"] as const) expect(secretWarning(p, 2), p).toBeNull();
    // Con un solo mapa en el torneo no hay secreto, salvo que se genere.
    for (const p of ["fixed", "draw", "home_choice"] as const)
      expect(secretWarning(p, 1), p).toMatch(/sólo tiene un mapa/);
    expect(secretWarning("generated", 1)).toBeNull();
  });
  it("las preferencias sólo nombran mapas del torneo", () => {
    expect(preferenceProblems(prefs({ favourites: ["a"], vetoes: ["b"] }), ids)).toEqual([]);
    expect(preferenceProblems(prefs({ favourites: ["z"] }), ids)).toHaveLength(1);
    expect(preferenceProblems(prefs({ favourites: ["a"], vetoes: ["a"] }), ids)).toHaveLength(1);
    expect(preferenceProblems({ favourites: [], vetoes: [], side: "green" }, ids)).toHaveLength(1);
  });
});
