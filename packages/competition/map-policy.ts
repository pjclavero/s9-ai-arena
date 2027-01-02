/** Política de mapas de un torneo: tipos y validación. Sin Node: la usa también la web. */
import { MAP_POLICIES, SIDE_POLICIES } from "./contracts.js";

export type MapPolicy = (typeof MAP_POLICIES)[number];
export type SidePolicy = (typeof SIDE_POLICIES)[number];

export interface MapPolicyConfig {
  schema: 1;
  policy: MapPolicy;
  sidePolicy: SidePolicy;
  /** El mapa no se enseña a nadie hasta que empieza la batalla. */
  secret: boolean;
  /** `fixed`: cuál de los mapas del torneo. */
  fixedMapId?: string;
  /** `per_round`: mapa de cada jornada; si hay más jornadas que mapas, se vuelve a empezar. */
  byRound?: string[];
  /** `home_choice`: `alternate` = en los juegos pares elige el visitante. */
  chooser?: "home" | "alternate";
  /** `generated`: medidas del generador. */
  generated?: { widthM: number; heightM: number; wallDensity: number };
}

/** Lo que un participante deja guardado antes de desconectarse. Nadie espera a que conteste. */
export interface MapPreferences {
  /** De más a menos querido. */
  favourites: string[];
  /** De más a menos urgente de quitar. */
  vetoes: string[];
  /** Bando que prefiere cuando le toca elegir; `null` = a sorteo. */
  side: "red" | "blue" | null;
}
export const NO_PREFERENCES: MapPreferences = { favourites: [], vetoes: [], side: null };

/** Las medidas que acepta el generador para que quepan las zonas de salida y los corredores. */
export const GENERATED_LIMITS = { widthM: [60, 200], heightM: [50, 150], wallDensity: [0, 1] } as const;

const KEYS = ["schema", "policy", "sidePolicy", "secret", "fixedMapId", "byRound", "chooser", "generated"];

/** Sólo los campos de la política elegida: lo demás que llegue en una petición no se guarda. Se usa ya validada. */
export function cleanMapPolicy(c: MapPolicyConfig): MapPolicyConfig {
  const out: MapPolicyConfig = { schema: 1, policy: c.policy, sidePolicy: c.sidePolicy, secret: c.secret };
  if (c.policy === "fixed") out.fixedMapId = c.fixedMapId;
  if (c.policy === "per_round") out.byRound = [...c.byRound!];
  if (c.policy === "home_choice") out.chooser = c.chooser ?? "home";
  if (c.policy === "generated") {
    const { widthM, heightM, wallDensity } = c.generated!;
    out.generated = { widthM, heightM, wallDensity };
  }
  return out;
}

/** Con qué otras batallas comparte mapa una secreta: al empezar la primera, el de las demás deja de ser un secreto. */
export function secretWarning(policy: MapPolicy, maps: number): string | null {
  if (maps === 1 && policy !== "generated")
    return "El torneo sólo tiene un mapa: aunque sea secreto, todos saben cuál es.";
  if (policy === "fixed")
    return "Como el mapa es siempre el mismo, al empezar la primera batalla del torneo se sabrá el de todas las demás.";
  if (policy === "rotation" || policy === "per_round")
    return "Como toda la jornada comparte mapas, al empezar sus primeras batallas se sabrán los de las demás de esa jornada.";
  return null;
}

/** Problemas de la política para un torneo con esos mapas y esos juegos por enfrentamiento. Vacío = válida. */
export function mapPolicyProblems(c: unknown, t: { pool: readonly string[]; games: number }): string[] {
  if (!c || typeof c !== "object" || Array.isArray(c)) return ["Falta la política de mapas"];
  const p = c as MapPolicyConfig;
  const out: string[] = [];
  const extra = Object.keys(p).filter((k) => !KEYS.includes(k));
  if (extra.length) out.push(`Hay opciones que no existen: ${extra.join(", ")}`);
  if (p.schema !== 1) out.push("La versión de la política no es válida");
  if (!(MAP_POLICIES as readonly unknown[]).includes(p.policy)) out.push("La forma de elegir el mapa no existe");
  if (!(SIDE_POLICIES as readonly unknown[]).includes(p.sidePolicy)) out.push("El reparto de bandos no existe");
  if (typeof p.secret !== "boolean") out.push("Indica si el mapa es secreto");
  if (out.length) return out;

  const pool = new Set(t.pool);
  if (p.policy !== "generated" && pool.size === 0) out.push("El torneo no tiene mapas entre los que elegir");
  // Lo que venga se comprueba siempre, también si es de otra política; lo obligatorio, sólo en la suya.
  const used = (policy: MapPolicy, v: unknown) => p.policy === policy || v !== undefined;
  if (used("fixed", p.fixedMapId) && !(typeof p.fixedMapId === "string" && pool.has(p.fixedMapId)))
    out.push("Elige como mapa fijo uno de los mapas del torneo");
  if (p.policy === "rotation" && pool.size < 2) out.push("La rotación necesita al menos dos mapas");
  if (p.policy === "veto" && pool.size < Math.max(2, t.games))
    out.push(`Los vetos necesitan al menos ${Math.max(2, t.games)} mapas`);
  if (used("per_round", p.byRound)) {
    if (!Array.isArray(p.byRound) || p.byRound.length === 0 || p.byRound.length > 64)
      out.push("Indica el mapa de cada jornada");
    else if (p.byRound.some((m) => !pool.has(m))) out.push("Hay una jornada con un mapa que no es del torneo");
  }
  if (p.chooser !== undefined && p.chooser !== "home" && p.chooser !== "alternate")
    out.push("Indica quién elige el mapa: el local siempre o por turnos");
  if (used("generated", p.generated)) {
    const g = p.generated;
    for (const k of ["widthM", "heightM", "wallDensity"] as const) {
      const [min, max] = GENERATED_LIMITS[k];
      const v = g?.[k];
      if (typeof v !== "number" || !(v >= min && v <= max)) {
        const what = { widthM: "El ancho", heightM: "El alto", wallDensity: "La cantidad de muros" }[k];
        out.push(`${what} del mapa generado tiene que estar entre ${min} y ${max}`);
      }
    }
  }
  if (p.sidePolicy === "opponent_of_map_choice" && p.policy !== "home_choice" && p.policy !== "veto")
    out.push("Elegir bando a cambio del mapa sólo sirve cuando un participante elige el mapa");
  return out;
}

export function preferenceProblems(p: unknown, pool: readonly string[]): string[] {
  const x = p as MapPreferences | null;
  const list = (v: unknown) =>
    Array.isArray(v) && v.every((m) => typeof m === "string" && pool.includes(m)) && new Set(v).size === v.length;
  const out: string[] = [];
  if (!x || typeof x !== "object" || !list(x.favourites) || !list(x.vetoes))
    return ["Las preferencias sólo pueden nombrar mapas del torneo, sin repetir"];
  if (x.favourites.some((m) => x.vetoes.includes(m))) out.push("Un mapa no puede ser favorito y vetado a la vez");
  if (x.side !== null && x.side !== "red" && x.side !== "blue") out.push("El bando preferido no existe");
  return out;
}
