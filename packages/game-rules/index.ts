/**
 * game-rules · Las reglas son DATOS, no código disperso (exigencia de T2.3).
 * Todas las constantes proceden del ADR-000. No se modifican sin un ADR nuevo.
 */
export * from "./constants.js";
export * from "./art-direction.js";
export { safeLookup, emptyDict } from "./safe-lookup.js";
export * from "./battle-timing.js";
import {
  MODULE_STATE_PERFORMANCE,
  MODULE_STATE_THRESHOLDS,
  BUDGET_CREDITS_MVP,
  type ModuleState,
} from "./constants.js";
import { safeLookup } from "./safe-lookup.js";

// ---------------------------------------------------------------------------
// Degradación por estado de módulo (cap. 12.2 · D6)
// ---------------------------------------------------------------------------

/** Estado que corresponde a una salud dada. Umbrales del ADR-000. */
export function stateFromHealth(healthFraction: number): ModuleState {
  if (healthFraction <= MODULE_STATE_THRESHOLDS.destroyed) return "destroyed";
  if (healthFraction < MODULE_STATE_THRESHOLDS.critical) return "critical";
  if (healthFraction < MODULE_STATE_THRESHOLDS.damaged) return "damaged";
  return "operational";
}

/** Multiplicador de prestaciones. 0 = el módulo no hace nada. */
export function performanceOf(state: ModuleState): number {
  // B8 · `safeLookup` + valor seguro por defecto (defensa en profundidad: hoy
  // `state` solo puede salir de `stateFromHealth`, pero es una clave de string
  // indexando un objeto plano y el tipo no lo garantiza en runtime). Un estado
  // desconocido rinde 0 (el módulo no hace nada), nunca `Object.prototype`.
  return safeLookup(MODULE_STATE_PERFORMANCE, state) ?? 0;
}

/**
 * Un módulo en estado crítico funciona de forma INTERMITENTE: falla algunos ciclos.
 * Se consulta con el RNG del motor, así que es determinista por semilla.
 */
export const CRITICAL_FAILURE_CHANCE = 0.35;

/** Un módulo destruido o apagado no actúa jamás; uno crítico, a veces. */
export function moduleActs(state: ModuleState, roll: number): boolean {
  if (state === "destroyed" || state === "offline") return false;
  if (state === "critical") return roll >= CRITICAL_FAILURE_CHANCE;
  return true;
}

// ---------------------------------------------------------------------------
// Rulesets (D7: budgetCredits es del ruleset, no del motor)
// ---------------------------------------------------------------------------

export type GameModeId =
  | "deathmatch"
  | "team_deathmatch"
  | "capture_the_flag"
  | "zone_control"
  | "last_man_standing"
  | "domination"
  | "juggernaut";

/**
 * R-RULES · Criterios de desempate al acabar el tiempo (datos, no `if` por modo).
 * Motor 0.4.0 (ADR-022). Cada criterio da un número por equipo; gana el mayor:
 *  - `score`: más puntos del modo;
 *  - `alive`: más vehículos VIVOS y no descalificados en el tick final;
 *  - `lives`: más vidas en juego (vivos + reapariciones restantes; sin respawn = vivos);
 *  - `respawns_left`: más reapariciones restantes (suma del bando; sin respawn = 0);
 *  - `kills`: más bajas de vehículos ENEMIGOS (el fuego amigo y la muerte ambiental no cuentan);
 *  - `hull`: más integridad (suma de casco/casco máximo de los vivos, redondeo 1e-4).
 *    Se conserva en el motor pero ningún preset lo usa desde 0.4.0.
 * Si todos los criterios empatan ⇒ `draw`.
 */
export type TimeoutTiebreakCriterion = "score" | "alive" | "lives" | "respawns_left" | "kills" | "hull";
export const TIMEOUT_TIEBREAK_CRITERIA: readonly TimeoutTiebreakCriterion[] = [
  "score",
  "alive",
  "lives",
  "respawns_left",
  "kills",
  "hull",
];

/**
 * OLA2-G3 · `RESPAWN_REARM_POLICY`: regla EXPLÍCITA de rearme al reaparecer (decisión del
 * usuario, 2026-11-12). La munición es por vehículo (rondas de los módulos `ammo` y cargas
 * de los módulos `mine`) y no hay otro reabastecimiento en la arena:
 *  - `self`: sólo el vehículo que reaparece recupera su munición (comportamiento anterior);
 *  - `all_alive_participants`: cuando uno o más vehículos reaparecen en un tick, al final del
 *    PASO 7 (respawn) y antes del PASO 8 (hash), TODOS los participantes vivos y no
 *    descalificados (incluidos los que acaban de reaparecer) vuelven a su munición MÁXIMA de
 *    catálogo. Es un relleno AL MÁXIMO, no una suma: idempotente, nunca por encima del máximo,
 *    y se aplica una sola vez por tick aunque reaparezcan varios.
 * El rearme NO repara módulos, no recarga energía ni toca cooldowns: sólo munición.
 * Existe para que una batalla válida con respawn no quede estancada por agotamiento
 * irreversible de munición de los supervivientes. Sin respawn no aplica: la munición es finita.
 */
export type RespawnRearmPolicy = "self" | "all_alive_participants";
export const RESPAWN_REARM_POLICIES: readonly RespawnRearmPolicy[] = ["self", "all_alive_participants"];
/** Política de los rulesets CON respawn del catálogo y de las reglas de batalla (presets y personalizado). */
export const DEFAULT_RESPAWN_REARM_POLICY: RespawnRearmPolicy = "all_alive_participants";

/** Política efectiva de un ruleset: sin respawn o sin declarar ⇒ `self`. */
export function respawnRearmPolicyOf(r: Pick<Ruleset, "respawn">): RespawnRearmPolicy {
  if (!r.respawn.enabled) return "self";
  return r.respawn.rearmPolicy ?? "self";
}

/** Validación ESTRICTA de `respawn.rearmPolicy`. Lista vacía = válido. */
export function respawnRearmPolicyProblems(r: Pick<Ruleset, "respawn">): string[] {
  const p = (r.respawn as { rearmPolicy?: unknown }).rearmPolicy;
  if (p === undefined) return [];
  if (typeof p !== "string" || !(RESPAWN_REARM_POLICIES as readonly string[]).includes(p)) {
    return [`respawn.rearmPolicy desconocida: ${JSON.stringify(p)} (admitidas: ${RESPAWN_REARM_POLICIES.join(", ")})`];
  }
  if (!r.respawn.enabled) return ["respawn.rearmPolicy sólo se admite con respawn activado"];
  return [];
}

/**
 * #232 · `sharedTeamVision` no existe en la simulación: un ruleset que la pida se rechaza al
 * CREARLO (`loadRuleset`). No se comprueba al leer un replay, un checkpoint o una copia de reglas ya
 * guardada: se siguen cargando y jugando igual, porque el motor nunca leyó el campo.
 */
export function sharedTeamVisionProblems(r: { sharedTeamVision?: unknown }): string[] {
  if (r.sharedTeamVision === undefined || r.sharedTeamVision === false) return [];
  return [
    `sharedTeamVision: ${JSON.stringify(r.sharedTeamVision)} no se admite: la visión compartida de equipo ` +
      "no está implementada (sólo false)",
  ];
}

export interface Ruleset {
  rulesetId: string;
  mode: GameModeId;
  /** D7 · perilla de dificultad. Si no se declara, BUDGET_CREDITS_MVP. */
  budgetCredits: number;
  timeLimitTicks: number;
  scoreToWin: number;
  friendlyFire: boolean;
  /**
   * `maxRespawns` (R-RULES, ADR-021) · REAPARICIONES por vehículo (no vidas: vidas =
   * 1 + maxRespawns). Agotadas, el vehículo queda ELIMINADO y la batalla puede
   * terminar por eliminación aunque haya respawn. Ausente = respawn ilimitado,
   * exactamente el comportamiento de 0.3.0 (ningún ruleset del catálogo lo declara).
   */
  /**
   * `rearmPolicy` (OLA2-G3, `RESPAWN_REARM_POLICY`) · qué se rearma cuando un vehículo
   * reaparece. Ver `RespawnRearmPolicy`. Ausente = `"self"` (comportamiento anterior a
   * G3: sólo el que reaparece). Sólo se admite con `enabled: true`.
   */
  respawn: { enabled: boolean; delayTicks: number; maxRespawns?: number; rearmPolicy?: RespawnRearmPolicy };
  /**
   * R-RULES (ADR-021) · Desempate al agotarse el tiempo: criterios en orden; si todos
   * empatan, `draw`. Ausente = el desempate de 0.3.0 (más puntos; si no, empate).
   */
  timeoutTiebreak?: TimeoutTiebreakCriterion[];
  /**
   * Motor 0.4.0 (ADR-022) · PRÓRROGA. Si al agotar `timeLimitTicks` los dos primeros
   * equipos empatan a puntos, la batalla NO termina: sigue con el MISMO estado (bots,
   * banderas, posiciones, reapariciones) y gana el primer equipo que supere su
   * puntuación del final del tiempo reglamentario («la siguiente captura gana»). SIN
   * límite competitivo (decisión del operador, 2026-11-02): sólo la salvaguarda TÉCNICA
   * global `OVERTIME_TECHNICAL_LIMIT_TICKS`, que no es un resultado deportivo.
   * Ausente = sin prórroga (0.3.0).
   */
  overtime?: { kind: "next_score_wins" };
  /**
   * NO implementada: sólo se admite `false` (`sharedTeamVisionProblems`, #232). El campo se conserva
   * porque viaja en la cabecera de los replays y en las copias de reglas ya guardadas.
   */
  sharedTeamVision: boolean;
  /** Ticks de gracia tras desconexión antes de descalificar (D2). */
  disconnectGraceTicks: number;
  maxConsecutiveTimeouts: number;
  /** Solo CTF. */
  ctf?: {
    /** ¿Hace falta tener la bandera propia en base para capturar? */
    requireOwnFlagAtBase: boolean;
    /** Ticks que una bandera caída tarda en volver sola a su base. */
    flagReturnTicks: number;
  };
  /** Solo zone_control: puntos por segundo y por zona controlada. */
  zone?: { pointsPerTickHeld: number };
  /**
   * Cada cuántos ticks emite el motor un hash de estado (ERR-ENG-04). Por defecto 30
   * (1 hash/segundo). Para auditar una impugnación, un ruleset con hashEveryNTicks: 1
   * produce hash POR TICK y verify() señala el tick exacto de divergencia, no el
   * múltiplo de 30 más cercano. Viaja en la cabecera del replay (ruleset completo),
   * así que la re-simulación usa la misma cadencia que la grabación.
   */
  hashEveryNTicks?: number;
  /**
   * R3.8 · Nivel MATCH (rondas). Lo consume el MatchRunner del motor, no la batalla:
   * una batalla individual sigue siendo una ronda. Las semillas de cada ronda se
   * derivan de la del match con rng.fork(), y con swapSides los equipos cambian de
   * lado en las rondas pares (solo mapas de 2 equipos).
   */
  match?: { rounds: number; swapSides: boolean };
  /**
   * R3.8 · Solo domination: puntos por tick y por zona EN PROPIEDAD. A diferencia de
   * zone_control (presencia real, fix ERR-ENG-03), en Domination la propiedad persiste
   * al abandonar la zona —es la definición del modo, no una regresión del fix— pero
   * CAPTURAR exige ser el único equipo dentro, igual que en zone_control corregido.
   */
  domination?: { pointsPerTickPerZone: number };
  /** R3.8 · Solo juggernaut: puntos por destruir al marcado / por matar siendo el marcado. */
  juggernaut?: { pointsPerJuggernautKill: number; pointsPerKillAsJuggernaut: number };
  /** Categorías de módulo prohibidas en esta competición (usado por el validador de E3). */
  forbiddenCategories?: string[];
  /**
   * E8/T8.2 · Modo espectador. Opcional y aditivo: si no se declara, el visor no
   * permite la vista con niebla de guerra y el directo va sin retardo.
   */
  spectator?: {
    /** ¿Puede el espectador activar la vista con niebla de guerra (perspectiva de equipo)? */
    allowFogView?: boolean;
    /** Retardo del directo en segundos (anti-coaching en torneos, mejora E8.M). */
    delaySeconds?: number;
  };
}

const base: Omit<Ruleset, "rulesetId" | "mode"> = {
  budgetCredits: BUDGET_CREDITS_MVP,
  timeLimitTicks: 9000, // 5 min a 30 Hz
  scoreToWin: 3,
  friendlyFire: false,
  respawn: { enabled: true, delayTicks: 150, rearmPolicy: DEFAULT_RESPAWN_REARM_POLICY },
  sharedTeamVision: false,
  disconnectGraceTicks: 60,
  maxConsecutiveTimeouts: 20,
};

export const RULESETS: Record<string, Ruleset> = {
  "dm_practice@1": {
    ...base,
    rulesetId: "dm_practice@1",
    mode: "deathmatch",
    scoreToWin: 5,
    respawn: { enabled: false, delayTicks: 0 },
  },
  "tdm_mvp@1": {
    ...base,
    rulesetId: "tdm_mvp@1",
    mode: "team_deathmatch",
    scoreToWin: 8,
  },
  "ctf_mvp@1": {
    ...base,
    rulesetId: "ctf_mvp@1",
    mode: "capture_the_flag",
    scoreToWin: 3,
    ctf: { requireOwnFlagAtBase: true, flagReturnTicks: 300 },
  },
  "zc_mvp@1": {
    ...base,
    rulesetId: "zc_mvp@1",
    mode: "zone_control",
    scoreToWin: 500,
    zone: { pointsPerTickHeld: 1 },
  },
  /**
   * King of the Hill: zone_control con UNA sola zona (la aporta el mapa) y puntuación solo
   * por presencia real (comportamiento por defecto del modo ya corregido). Reutiliza
   * ZoneControlMode sin lógica nueva; solo cambia la meta a una duración de control razonable
   * (100 ticks ≈ 3,3 s controlando la colina sin oposición).
   */
  "koth_mvp@1": {
    ...base,
    rulesetId: "koth_mvp@1",
    mode: "zone_control",
    scoreToWin: 100,
    zone: { pointsPerTickHeld: 1 },
  },
  /**
   * R3.8 · Eliminación por rondas (Last Man Standing) al mejor de 3. Sin respawn por
   * definición del modo (el registro de modos lo EXIGE); scoreToWin no aplica: se gana
   * la ronda por eliminación y el match por rondas ganadas. Las kills son solo desempate.
   */
  "lms_bo3@1": {
    ...base,
    rulesetId: "lms_bo3@1",
    mode: "last_man_standing",
    scoreToWin: Number.MAX_SAFE_INTEGER,
    timeLimitTicks: 6000,
    respawn: { enabled: false, delayTicks: 0 },
    match: { rounds: 3, swapSides: true },
  },
  /** R3.8 · Domination: varias zonas permanentes; ritmo de puntuación ∝ zonas en propiedad. */
  "dom_mvp@1": {
    ...base,
    rulesetId: "dom_mvp@1",
    mode: "domination",
    scoreToWin: 300,
    domination: { pointsPerTickPerZone: 1 },
  },
  /** R3.8 · Juggernaut/VIP: un vehículo marcado; el resto puntúa destruirlo. Respawn obligatorio. */
  "jugg_mvp@1": {
    ...base,
    rulesetId: "jugg_mvp@1",
    mode: "juggernaut",
    scoreToWin: 3,
    juggernaut: { pointsPerJuggernautKill: 3, pointsPerKillAsJuggernaut: 1 },
  },
  /** D7 · demostración de la perilla de presupuesto: misma partida, menos créditos. */
  "skirmish_low@1": {
    ...base,
    rulesetId: "skirmish_low@1",
    mode: "team_deathmatch",
    budgetCredits: 600,
    timeLimitTicks: 4500,
    scoreToWin: 5,
  },
};

export function loadRuleset(id: string, overrides: Partial<Ruleset> = {}): Ruleset {
  // safeLookup, NO indexación directa `RULESETS[id]` (hallazgo del supervisor de
  // B2, cuarto sitio con el mismo patrón que FIXTURE_MAP_EQUIVALENTS/MAPS/
  // ARCHETYPES): con id="__proto__" la indexación directa resolvía a
  // Object.prototype (truthy), así que `if (!rs) throw` no se disparaba.
  const rs = safeLookup(RULESETS, id);
  if (!rs) throw new Error(`Ruleset desconocido: ${id}`);
  const ruleset = { ...rs, ...overrides };
  const problems = sharedTeamVisionProblems(ruleset);
  if (problems.length > 0) throw new Error(`Ruleset ${id} no válido: ${problems.join("; ")}`);
  return ruleset;
}

/**
 * Motor 0.4.0 (ADR-022) · SALVAGUARDA TÉCNICA de la prórroga: 20 minutos (36 000 ticks)
 * más allá del tiempo reglamentario. NO es una regla de juego: si salta, la batalla se
 * DETIENE sin resultado deportivo (`endReason: "technical_limit"`, `winner: null`), no
 * cuenta como empate, victoria ni derrota, ni en V-D-E, clasificaciones ni Elo. Es 4
 * veces la duración de una partida CTF base (5 min) y existe sólo para que ninguna
 * batalla quede abierta para siempre (temporizadores de contenedor y HTTP necesitan una
 * cota). Cambiar el valor cambia la simulación de esas batallas: exige versión de motor.
 */
export const OVERTIME_TECHNICAL_LIMIT_TICKS = 20 * 60 * 30;

/**
 * Motor 0.4.0 (ADR-022) · Ticks MÁXIMOS que puede durar una batalla con este ruleset:
 * tiempo reglamentario + salvaguarda técnica si hay prórroga. Es la cifra que deben
 * usar los temporizadores de pared (contenedores, HTTP).
 */
export function maxBattleTicks(ruleset: Pick<Ruleset, "timeLimitTicks" | "overtime">): number {
  return ruleset.timeLimitTicks + (ruleset.overtime ? OVERTIME_TECHNICAL_LIMIT_TICKS : 0);
}
