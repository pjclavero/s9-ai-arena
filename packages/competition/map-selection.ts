/**
 * Elige el mapa y el bando de cada juego de un enfrentamiento. Función pura: con la misma entrada sale siempre la misma
 * decisión, y `trace` cuenta cómo se llegó a ella. Nadie elige en directo: valen las preferencias ya guardadas.
 */
import type { MapDecision } from "./contracts.js";
import { drawInt, sha256Hex, shuffled } from "./hash.js";
import type { MapPolicyConfig, MapPreferences } from "./map-policy.js";

export interface MapRef {
  mapId: string;
  mapVersion: number;
}
export interface SeriesInput {
  matchId: string;
  config: MapPolicyConfig;
  pool: readonly MapRef[];
  /** Jornada o ronda, desde 1. */
  round: number;
  games: number;
  /** Semilla del torneo: ordena la rotación, igual para todos los enfrentamientos. */
  tournamentSeed: string;
  /** Semilla del enfrentamiento: todos sus sorteos. */
  matchSeed: string;
  home: MapPreferences;
  away: MapPreferences;
  /** El formato ya tiene partido de vuelta con los papeles cambiados (liga). */
  hasReturnMatch: boolean;
}

type Who = "home" | "away";
type Step = MapDecision["trace"][number];
const other = (w: Who): Who => (w === "home" ? "away" : "home");

/** Identificador de un mapa generado: sale de la semilla, no dice nada de ella. */
export const generatedMapId = (seed: string): string => `gen-${sha256Hex(seed).slice(0, 20)}`;

export function decideSeries(input: SeriesInput): MapDecision[] {
  const { config, pool, games, matchSeed: seed } = input;
  const prefs = { home: input.home, away: input.away };
  const byId = new Map(pool.map((m) => [m.mapId, m]));
  const common: Step[] = [];
  const perGame: { map: MapRef; chooser: Who | null; steps: Step[] }[] = [];

  /** Favorito que quede libre; si no dejó ninguno, a sorteo entre lo que no vetó. */
  const choose = (who: Who, left: readonly string[], label: string): { mapId: string; step: string } => {
    const fav = prefs[who].favourites.find((m) => left.includes(m));
    if (fav) return { mapId: fav, step: "pick" };
    const ok = left.filter((m) => !prefs[who].vetoes.includes(m));
    const from = ok.length ? ok : left;
    return { mapId: from[drawInt(seed, label, from.length)], step: "pick_by_draw" };
  };
  /** Su veto más urgente; si no, a sorteo entre lo que no es favorito; si todo lo es, el que menos le gusta. */
  const ban = (who: Who, left: readonly string[], label: string): { mapId: string; step: string } => {
    const v = prefs[who].vetoes.find((m) => left.includes(m));
    if (v) return { mapId: v, step: "veto" };
    const neutral = left.filter((m) => !prefs[who].favourites.includes(m));
    if (neutral.length) return { mapId: neutral[drawInt(seed, label, neutral.length)], step: "veto_by_draw" };
    return { mapId: [...prefs[who].favourites].reverse().find((m) => left.includes(m))!, step: "veto" };
  };

  const ids = pool.map((m) => m.mapId);
  switch (config.policy) {
    case "fixed":
      for (let g = 1; g <= games; g++) perGame.push({ map: byId.get(config.fixedMapId!)!, chooser: null, steps: [] });
      break;
    case "draw": {
      // Sin repetir dentro del enfrentamiento mientras queden mapas.
      const order = shuffled(ids, seed, "draw");
      for (let g = 1; g <= games; g++) {
        const mapId = order[(g - 1) % order.length];
        perGame.push({ map: byId.get(mapId)!, chooser: null, steps: [{ step: "draw", by: "system", mapId }] });
      }
      break;
    }
    case "rotation": {
      // Toda la jornada juega lo mismo, y no se repite hasta dar la vuelta a la lista.
      const order = shuffled(ids, input.tournamentSeed, "rotation");
      for (let g = 1; g <= games; g++) {
        const mapId = order[((input.round - 1) * games + g - 1) % order.length];
        perGame.push({ map: byId.get(mapId)!, chooser: null, steps: [{ step: "rotation", by: "system", mapId }] });
      }
      break;
    }
    case "per_round": {
      const mapId = config.byRound![(input.round - 1) % config.byRound!.length];
      for (let g = 1; g <= games; g++)
        perGame.push({ map: byId.get(mapId)!, chooser: null, steps: [{ step: "round", by: "system", mapId }] });
      break;
    }
    case "home_choice": {
      let left = [...ids];
      for (let g = 1; g <= games; g++) {
        if (left.length === 0) left = [...ids];
        const who: Who = config.chooser === "alternate" && g % 2 === 0 ? "away" : "home";
        const c = choose(who, left, `pick#${g}`);
        left = left.filter((m) => m !== c.mapId);
        perGame.push({ map: byId.get(c.mapId)!, chooser: who, steps: [{ step: c.step, by: who, mapId: c.mapId }] });
      }
      break;
    }
    case "veto": {
      // Nº impar de juegos: vetos, elecciones por turnos, más vetos, y el que queda es el desempate. Con siete mapas
      // y tres juegos: dos vetos, dos elecciones, dos vetos y el último.
      let who: Who = drawInt(seed, "first", 2) === 0 ? "home" : "away";
      common.push({ step: "first_turn", by: who });
      let left = [...ids];
      let n = 0;
      const act = (fn: typeof choose) => {
        const r = fn(who, left, `turn#${++n}`);
        const by = who;
        left = left.filter((m) => m !== r.mapId);
        who = other(who);
        return { mapId: r.mapId, chooser: by, step: { step: r.step, by, mapId: r.mapId } };
      };
      const picks = games % 2 === 1 ? games - 1 : games;
      const vetoes = ids.length - games;
      const early = picks > 0 && games % 2 === 1 ? Math.ceil(vetoes / 2) : vetoes;
      for (let i = 0; i < early; i++) common.push(act(ban).step);
      for (let i = 0; i < picks; i++) {
        const r = act(choose);
        perGame.push({ map: byId.get(r.mapId)!, chooser: r.chooser, steps: [r.step] });
      }
      if (games % 2 === 1) {
        const late: Step[] = [];
        for (let i = early; i < vetoes; i++) late.push(act(ban).step);
        perGame.push({
          map: byId.get(left[0])!,
          chooser: null,
          steps: [...late, { step: "decider", by: "system", mapId: left[0] }],
        });
      }
      break;
    }
    case "generated":
      for (let g = 1; g <= games; g++) {
        const mapId = generatedMapId(`${seed}:${g}`);
        perGame.push({
          map: { mapId, mapVersion: 1 },
          chooser: null,
          steps: [{ step: "generated", by: "system", mapId }],
        });
      }
  }

  return perGame.map(({ map, chooser, steps }, i) => {
    const g = i + 1;
    const side = decideSide(input, g, chooser);
    return {
      matchId: input.matchId,
      gameIndex: g,
      mapId: map.mapId,
      mapVersion: map.mapVersion,
      policy: config.policy,
      sidePolicy: config.sidePolicy,
      homeSide: side.homeSide,
      seed: `${seed}:${g}`,
      trace: [...common, ...steps, ...side.steps],
      secret: config.secret,
    };
  });
}

function decideSide(input: SeriesInput, g: number, chooser: Who | null): { homeSide: "red" | "blue"; steps: Step[] } {
  const by = (red: boolean, step: string, who: Step["by"] = "system") => ({
    homeSide: red ? ("red" as const) : ("blue" as const),
    steps: [{ step: `${step}:${red ? "red" : "blue"}`, by: who }],
  });
  const toss = (step: string) => by(drawInt(input.matchSeed, `side#${g}`, 2) === 0, step);
  switch (input.config.sidePolicy) {
    case "fixed":
      return by(true, "side_fixed");
    case "draw":
      return toss("side_draw");
    case "swap":
      return by(g % 2 === 1, "side_swap");
    case "home_away":
      // Con partido de vuelta, el otro será local entonces. Sin él, media serie en cada bando.
      return by(input.hasReturnMatch || g <= Math.ceil(input.games / 2), "side_home_away");
    case "opponent_of_map_choice": {
      if (!chooser) return toss("side_draw");
      const who = other(chooser);
      const want = (who === "home" ? input.home : input.away).side;
      if (!want) return toss("side_draw");
      return by(who === "home" ? want === "red" : want === "blue", "side_choice", who);
    }
  }
}
