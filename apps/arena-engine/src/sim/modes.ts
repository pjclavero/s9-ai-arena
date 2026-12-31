/**
 * Modos de juego (T2.5). Motor de reglas conectable: GameMode con hooks en los pasos
 * 5–6 del bucle. Las condiciones de victoria, límites y respawn se leen del RULESET,
 * nunca están cableadas aquí.
 */
import {
  safeLookup,
  emptyDict,
  type Ruleset,
  type TimeoutTiebreakCriterion,
} from "../../../../packages/game-rules/index.js";
import { OVERTIME_TECHNICAL_LIMIT_TICKS, respawnRearmPolicyProblems } from "../../../../packages/game-rules/index.js";
import type { Vec2 } from "./physics.js";

/**
 * Motor 0.4.0 (ADR-022) · valor INTERNO que `winner()` devuelve cuando salta la
 * salvaguarda técnica de la prórroga. Nunca llega al resultado: `Battle.finish` lo
 * traduce a `winner: null` + `endReason: "technical_limit"`. Contiene «:», que ninguna
 * etiqueta de bando admite (API: [A-Za-z0-9_-]), así que no puede confundirse con un equipo.
 */
export const TECHNICAL_LIMIT = "technical_limit:";
import type { Vehicle } from "./vehicle.js";

export interface ModeContext {
  tick: number;
  ruleset: Ruleset;
  vehicles: Vehicle[];
  poses: Map<string, { position: Vec2; heading: number; velocity: Vec2; angularVelocity: number }>;
  map: ArenaMap;
  emit: (ev: any) => void;
  /**
   * Motor 0.4.0 (ADR-022) · bajas de vehículos ENEMIGOS por equipo (sin fuego amigo
   * ni muertes ambientales). Sólo lo lee el criterio de desempate `kills`.
   */
  kills?: Readonly<Record<string, number>>;
  /**
   * Motor 0.6.0 (ADR-036) · bandos con TODOS sus vehículos descalificados: no pueden ganar.
   * Ausente = regla de 0.5.0 (re-simulación de un replay anterior).
   */
  forfeited?: ReadonlySet<string>;
}

export interface ArenaMap {
  mapId: string;
  version: number;
  checksum: string;
  widthM: number;
  heightM: number;
  walls: { id: string; position: Vec2; halfW: number; halfH: number; rotation?: number }[];
  destructibles: { id: string; position: Vec2; halfW: number; halfH: number; hp: number }[];
  spawns: { team: string; position: Vec2; heading: number }[];
  bases: { team: string; position: Vec2; radiusM: number }[];
  flags: { team: string; position: Vec2 }[];
  zones: { id: string; position: Vec2; radiusM: number; kind: "damage" | "capture"; damagePerSecond?: number }[];
}

/** Estados de bandera del capítulo 13.1. La FSM completa, sin atajos. */
export type FlagState = "at_base" | "carried" | "dropped" | "returning" | "captured";

export interface FlagRuntime {
  team: string;
  state: FlagState;
  position: Vec2;
  basePosition: Vec2;
  carrierId: string | null;
  droppedAtTick: number;
}

export interface GameMode {
  readonly id: string;
  /** Puntuación pública por equipo. */
  score: Record<string, number>;
  /** Se ejecuta en el paso 6 del bucle, tras resolver el combate. */
  tick(ctx: ModeContext): void;
  /** Objetivos visibles públicamente (van en la observación de todos). */
  objectives(): any[];
  /**
   * Motor 0.4.0 (ADR-022) · tick en que empezó la PRÓRROGA (null si no la hay). Sólo
   * existe con `ruleset.overtime`; la batalla lo usa para el evento público.
   */
  overtimeSince?: number | null;
  /** ¿Ha terminado? Devuelve el ganador o "draw". */
  winner(ctx: ModeContext): string | "draw" | null;
  /** Un vehículo ha muerto: el modo decide qué implica. */
  onKill?(victim: Vehicle, killerTeam: string | null, ctx: ModeContext): void;
  /** Punto de reaparición. */
  spawnFor(v: Vehicle, ctx: ModeContext): Vec2;
}

// ---------------------------------------------------------------------------
abstract class BaseMode implements GameMode {
  abstract readonly id: string;
  /**
   * B8 (hallazgo BLOQUEANTE del supervisor) · `emptyDict()`, NO `{}`.
   *
   * Es el acumulador que decide QUIÉN GANA, y sufría el mismo fallo que
   * `roundWins` en match.ts — que sí se arregló en este bloque — solo que un
   * eslabón MÁS ARRIBA: `roundWins` consume `result.winner`, y `result.winner`
   * sale de `winner()`, que lee este `score`. Arreglar el de abajo sin este no
   * arreglaba nada.
   *
   * Con `{}`, `this.score["__proto__"] = n` NO crea una propiedad propia:
   * reemplaza el prototipo. Consecuencias medidas por el supervisor sobre un
   * equipo llamado `__proto__`:
   *   - nunca puntúa (`Object.entries(this.score)` no lo ve) ⇒ pierde una
   *     partida que ha ganado;
   *   - ni siquiera se crea su entrada a 0 en el bucle del constructor;
   *   - el comparador de desempate de LastManStanding devuelve `NaN`.
   *
   * Es alcanzable por cualquier usuario autenticado: `createPracticeBattle`
   * tiene `x-min-role: user` y acepta `team` como string sin restricción.
   */
  score: Record<string, number> = emptyDict<number>();

  constructor(protected teams: string[]) {
    for (const t of teams) this.score[t] = 0;
  }

  abstract tick(ctx: ModeContext): void;
  objectives(): any[] {
    return [];
  }

  /** Motor 0.4.0 (ADR-022) · prórroga: tick de inicio y marcador al final del tiempo reglamentario. */
  overtimeSince: number | null = null;
  private overtimeBaseline: Record<string, number> | null = null;

  winner(ctx: ModeContext): string | "draw" | null {
    const score = eligibleScore(this.score, ctx);
    for (const [team, pts] of Object.entries(score)) {
      if (pts >= ctx.ruleset.scoreToWin) return team;
    }
    // Motor 0.4.0 (ADR-022) · PRÓRROGA en curso: gana el primero que supere su marcador
    // del final del tiempo reglamentario; sin límite competitivo (sólo la salvaguarda
    // técnica, que detiene la batalla SIN resultado deportivo). El
    // estado (bots, banderas, posiciones) NO se reinicia: la simulación sigue igual.
    const overtime = ctx.ruleset.overtime;
    if (overtime && this.overtimeBaseline) {
      const base = this.overtimeBaseline;
      const ahead = Object.keys(score)
        .sort()
        .filter((t) => (score[t] ?? 0) > (base[t] ?? 0));
      if (ahead.length === 1) return ahead[0];
      if (ahead.length > 1) {
        // Dos equipos puntúan en el MISMO tick (no ocurre en CTF con 2 banderas, pero
        // se define): más puntos; si empatan, tablas.
        const sorted = ahead.map((t) => [t, score[t] ?? 0] as const).sort((a, b) => b[1] - a[1]);
        return sorted[0][1] === sorted[1][1] ? "draw" : sorted[0][0];
      }
      // Salvaguarda TÉCNICA (no deportiva): detención sin resultado.
      if (ctx.tick >= ctx.ruleset.timeLimitTicks + OVERTIME_TECHNICAL_LIMIT_TICKS) return TECHNICAL_LIMIT;
      return null;
    }
    // R-RULES (revisión PR #204) · con reglas R-RULES (`timeoutTiebreak` declarado) la
    // ELIMINACIÓN se resuelve ANTES que el tiempo: una eliminación mutua en el tick del
    // límite es tablas, como un tick antes, y no la decide el desempate. Los rulesets de
    // 0.3.0 (sin el campo) conservan EXACTAMENTE su orden (tiempo, luego eliminación).
    const tiebreak = ctx.ruleset.timeoutTiebreak;
    if (tiebreak) {
      const byElimination = this.eliminationWinner(ctx);
      if (byElimination !== null) return byElimination;
    }
    if (ctx.tick >= ctx.ruleset.timeLimitTicks) {
      // Motor 0.4.0 (ADR-022) · empate a puntos entre los dos primeros ⇒ prórroga.
      if (overtime && this.overtimeSince === null) {
        const top = Object.values(score).sort((a, b) => b - a);
        if (top.length > 1 && top[0] === top[1]) {
          this.overtimeSince = ctx.tick;
          this.overtimeBaseline = Object.assign(emptyDict<number>(), this.score);
          return null;
        }
      }
      // R-RULES (ADR-021) · desempate DECLARADO por el ruleset. Sin el campo, el
      // código de 0.3.0 tal cual (los rulesets del catálogo no lo declaran).
      if (tiebreak) return resolveTimeoutTiebreak(tiebreak, Object.keys(score), score, ctx);
      const sorted = Object.entries(score).sort((a, b) => b[1] - a[1]);
      if (sorted.length > 1 && sorted[0][1] === sorted[1][1]) return "draw";
      return sorted[0]?.[0] ?? "draw";
    }
    if (!tiebreak) return this.eliminationWinner(ctx);
    return null;
  }

  /**
   * Eliminación: sin respawn (0.3.0) o con respawn LIMITADO (R-RULES). Gana el único
   * equipo con algún vehículo aún en juego; ninguno ⇒ empate; null si sigue abierta.
   */
  protected eliminationWinner(ctx: ModeContext): string | "draw" | null {
    if (!eliminationActive(ctx.ruleset)) return null;
    const alive = new Set(ctx.vehicles.filter((v) => inGame(v, ctx.ruleset)).map((v) => v.team));
    if (alive.size === 1) return [...alive][0];
    if (alive.size === 0) return "draw";
    return null;
  }

  spawnFor(v: Vehicle, ctx: ModeContext): Vec2 {
    // 4v4 (motor 0.3.0) · El grupo de spawns sale de resolveSpawnGroups: un bando cuya
    // etiqueta no está en el mapa (torneos A/B) recibe un grupo propio y estable, en
    // vez de compartir TODO el pool con el rival.
    const teams = [...new Set(ctx.vehicles.map((o) => o.team))].sort();
    const pool = spawnPoolFor(v.team, teams, ctx.map);
    // Determinista: el índice de partida depende del id del vehículo, no de
    // aleatoriedad. Es el mismo punto que antes del 0.3.0 cuando está libre.
    const start = hashId(v.id) % pool.length;
    // Ocupación: todo vehículo con cuerpo en la física salvo él mismo. Los restos de
    // un vehículo destruido SIGUEN siendo un collider hasta que reaparece, así que se
    // evitan igual que un vehículo vivo (reaparecer encima es el mismo solape).
    const occupied: SpawnDisk[] = [];
    for (const o of ctx.vehicles) {
      if (o.id === v.id) continue;
      const p = ctx.poses.get(o.id);
      if (p) occupied.push({ position: p.position, radiusM: o.spec.radiusM });
    }
    const radiusMaxM = Math.max(v.spec.radiusM, ...ctx.vehicles.map((o) => o.spec.radiusM));
    const chosen = chooseSpawn({
      pool,
      startIndex: start,
      radiusM: v.spec.radiusM,
      radiusMaxM,
      occupied,
      reserved: [],
      map: ctx.map,
    });
    return { ...(chosen ?? pool[start]).position };
  }
}

// ------------------------------------------------- colocación de spawns (4v4)
//
// Los mapas publicados traen POCOS spawns por bando (mvp-arena-01: 2). Antes del
// motor 0.3.0 el reparto era cíclico (`pool[idx % pool.length]`), así que con 4 por
// lado nacían pares EXACTAMENTE superpuestos y Rapier tardaba ~30 ticks en separarlos
// a empujones; y un bando cuya etiqueta no estaba en el mapa (A/B) usaba el pool
// completo, con lo que A y B nacían uno encima del otro en spawns[0].
//
// Regla nueva, sin tocar los mapas:
//   1. Los spawns del mapa se usan primero y en su orden: 1v1 y 2v2 red/blue nacen
//      exactamente donde nacían.
//   2. Si están todos ocupados, se generan POSICIONES AUXILIARES alrededor de cada
//      spawn base: una rejilla orientada con el heading del spawn, sólo hacia los
//      lados y hacia atrás (nunca hacia delante: un auxiliar no nace más cerca del
//      rival que el spawn base), con paso 2·radioMáx + margen.
//   3. Un auxiliar se acepta sólo si cae dentro del mapa, lejos de muros,
//      destructibles y zonas de daño, y no solapa a ningún vehículo ya colocado ni a
//      un spawn del mapa aún libre (que queda reservado para quien le toque).
// Todo es aritmética sobre datos ordenados: determinista, sin RNG.

/** Holgura (m) entre dos vehículos, o entre un vehículo y un obstáculo, al nacer. */
export const SPAWN_MARGIN_M = 1;
/** Anillos de la rejilla auxiliar alrededor de cada spawn base. */
export const SPAWN_AUX_MAX_RING = 4;
/** Tolerancia de coma flotante: un hueco de exactamente `margen` cuenta como libre. */
const SPAWN_EPS_M = 1e-6;

export interface SpawnPoint {
  position: Vec2;
  heading: number;
}
export interface SpawnDisk {
  position: Vec2;
  radiusM: number;
}

/** Etiquetas de grupo de spawns del mapa, en orden de primera aparición. */
export function spawnGroupsOf(map: Pick<ArenaMap, "spawns">): string[] {
  const out: string[] = [];
  for (const s of map.spawns) if (!out.includes(s.team)) out.push(s.team);
  return out;
}

/**
 * Bando → grupo de spawns del mapa. Un bando con etiqueta del mapa usa la suya. Los
 * bandos desconocidos (en el orden dado, que el motor pasa ORDENADO) se reparten
 * cíclicamente entre los grupos que ningún bando conocido reclama; si todos están
 * reclamados, entre todos. Así A/B sobre un mapa red/blue da A→red, B→blue.
 */
export function resolveSpawnGroups(teams: readonly string[], map: Pick<ArenaMap, "spawns">): Map<string, string> {
  const groups = spawnGroupsOf(map);
  const out = new Map<string, string>();
  const unknown: string[] = [];
  for (const t of teams) {
    if (groups.includes(t)) out.set(t, t);
    else unknown.push(t);
  }
  const claimed = new Set(out.values());
  let free = groups.filter((g) => !claimed.has(g));
  if (free.length === 0) free = groups;
  unknown.forEach((t, i) => {
    if (free.length > 0) out.set(t, free[i % free.length]);
  });
  return out;
}

/** Spawns del mapa que le tocan a un bando (su grupo, en orden de mapa). */
export function spawnPoolFor(team: string, teams: readonly string[], map: Pick<ArenaMap, "spawns">): SpawnPoint[] {
  if (map.spawns.length === 0) throw new Error("el mapa no declara spawns");
  const group = resolveSpawnGroups(teams.includes(team) ? teams : [...teams, team].sort(), map).get(team);
  const pool = map.spawns.filter((s) => s.team === group);
  return (pool.length > 0 ? pool : map.spawns).map((s) => ({ position: s.position, heading: s.heading }));
}

/**
 * Rejilla auxiliar en el marco del spawn: `b` filas hacia atrás, `j` columnas a los
 * lados. Orden: anillo (Chebyshev) creciente, luego fila, luego |columna|, izquierda
 * antes que derecha; y dentro de cada posición de la rejilla, los spawns base en su
 * orden. Nunca hay filas hacia delante.
 */
export function auxSpawnCandidates(
  pool: readonly SpawnPoint[],
  stepM: number,
  maxRing = SPAWN_AUX_MAX_RING,
): SpawnPoint[] {
  const out: SpawnPoint[] = [];
  for (let k = 1; k <= maxRing; k++) {
    const offsets: [number, number][] = [];
    for (let b = 0; b <= k; b++) {
      const cols = b === k ? range(-k, k) : [-k, k];
      cols.sort((x, y) => Math.abs(x) - Math.abs(y) || x - y);
      for (const j of cols) offsets.push([b, j]);
    }
    for (const [b, j] of offsets) {
      for (const s of pool) {
        const fx = Math.cos(s.heading);
        const fy = Math.sin(s.heading);
        // lateral = forward girado +90°
        const lx = -fy;
        const ly = fx;
        out.push({
          position: {
            x: s.position.x - b * stepM * fx + j * stepM * lx,
            y: s.position.y - b * stepM * fy + j * stepM * ly,
          },
          heading: s.heading,
        });
      }
    }
  }
  return out;
}

function range(a: number, b: number): number[] {
  const r: number[] = [];
  for (let i = a; i <= b; i++) r.push(i);
  return r;
}

/** Distancia de un punto a un rectángulo orientado (0 si está dentro). */
function distToBox(p: Vec2, c: Vec2, halfW: number, halfH: number, rotation: number): number {
  const dx = p.x - c.x;
  const dy = p.y - c.y;
  const cr = Math.cos(-rotation);
  const sr = Math.sin(-rotation);
  const lx = dx * cr - dy * sr;
  const ly = dx * sr + dy * cr;
  return Math.hypot(Math.max(Math.abs(lx) - halfW, 0), Math.max(Math.abs(ly) - halfH, 0));
}

/** ¿Un disco de radio r en p cabe en el mapa sin tocar muros, cajas ni zonas de daño? */
export function isClearOfMap(p: Vec2, radiusM: number, map: ArenaMap, marginM = SPAWN_MARGIN_M): boolean {
  const need = radiusM + marginM - SPAWN_EPS_M;
  if (p.x < need || p.y < need || p.x > map.widthM - need || p.y > map.heightM - need) return false;
  for (const w of map.walls) if (distToBox(p, w.position, w.halfW, w.halfH, w.rotation ?? 0) < need) return false;
  for (const d of map.destructibles) if (distToBox(p, d.position, d.halfW, d.halfH, 0) < need) return false;
  for (const z of map.zones) {
    if (z.kind !== "damage") continue;
    if (distance(p, z.position) < z.radiusM + need) return false;
  }
  return true;
}

function overlapsAny(p: Vec2, radiusM: number, disks: readonly SpawnDisk[], marginM = SPAWN_MARGIN_M): boolean {
  for (const d of disks) if (distance(p, d.position) < radiusM + d.radiusM + marginM - SPAWN_EPS_M) return true;
  return false;
}

/** Anillos de la búsqueda AMPLIA (4v4-FIX), cuando la rejilla atrás/lados no basta. */
export const SPAWN_AUX_WIDE_MAX_RING = 8;

/**
 * 4v4-FIX · Anillos COMPLETOS (Chebyshev) en el marco del spawn, también por
 * delante: `b > 0` atrás, `b < 0` delante. Orden: anillo creciente; dentro, de más
 * atrás a más adelante; luego |columna| e izquierda antes que derecha; y dentro de
 * cada posición, los spawns base en su orden. Cada candidato lleva su base.
 */
export function wideSpawnCandidates(
  pool: readonly SpawnPoint[],
  stepM: number,
  maxRing = SPAWN_AUX_WIDE_MAX_RING,
): (SpawnPoint & { base: SpawnPoint })[] {
  const out: (SpawnPoint & { base: SpawnPoint })[] = [];
  for (let k = 1; k <= maxRing; k++) {
    const offsets: [number, number][] = [];
    for (let b = k; b >= -k; b--) {
      const cols = Math.abs(b) === k ? range(-k, k) : [-k, k];
      cols.sort((x, y) => Math.abs(x) - Math.abs(y) || x - y);
      for (const j of cols) offsets.push([b, j]);
    }
    for (const [b, j] of offsets) {
      for (const s of pool) {
        const fx = Math.cos(s.heading);
        const fy = Math.sin(s.heading);
        out.push({
          position: {
            x: s.position.x - b * stepM * fx + j * stepM * -fy,
            y: s.position.y - b * stepM * fy + j * stepM * fx,
          },
          heading: s.heading,
          base: s,
        });
      }
    }
  }
  return out;
}

/** Distancia mínima de p a los spawns RIVALES (Infinity si el mapa no tiene). */
function nearestRivalM(p: Vec2, rivals: readonly Vec2[]): number {
  let d = Infinity;
  for (const r of rivals) d = Math.min(d, distance(p, r));
  return d;
}

/**
 * Elige el punto de aparición: primero los spawns del mapa (desde `startIndex`,
 * cíclico) que no solapen a nadie; luego los auxiliares válidos atrás/lados (0.3.0
 * original: si encuentra hueco aquí, el resultado es idéntico al de antes). Si no
 * hay (spawn en esquina con heading diagonal, junto a un borde…), 4v4-FIX:
 *   a) anillos completos, aceptando sólo puntos NO más cercanos a un spawn rival
 *      que su spawn base;
 *   b) como último recurso, anillos completos también hacia delante.
 * null sólo si nada cabe (el llamante conserva entonces el reparto cíclico).
 */
export function chooseSpawn(opts: {
  pool: readonly SpawnPoint[];
  startIndex: number;
  radiusM: number;
  radiusMaxM: number;
  occupied: readonly SpawnDisk[];
  /** Spawns del mapa aún libres: los auxiliares no los pisan. */
  reserved: readonly SpawnDisk[];
  map: ArenaMap;
}): SpawnPoint | null {
  const { pool, startIndex, radiusM, radiusMaxM, occupied, reserved, map } = opts;
  for (let i = 0; i < pool.length; i++) {
    const s = pool[(startIndex + i) % pool.length];
    if (!overlapsAny(s.position, radiusM, occupied)) return { position: { ...s.position }, heading: s.heading };
  }
  const step = 2 * radiusMaxM + SPAWN_MARGIN_M;
  for (const c of auxSpawnCandidates(pool, step)) {
    if (!isClearOfMap(c.position, radiusM, map)) continue;
    if (overlapsAny(c.position, radiusM, occupied)) continue;
    if (overlapsAny(c.position, radiusM, reserved)) continue;
    return c;
  }
  // Spawns rivales: los del mapa que no son de este pool.
  const rivals = map.spawns
    .filter((m) => !pool.some((p) => distance(p.position, m.position) < 1e-6))
    .map((m) => m.position);
  const wide = wideSpawnCandidates(pool, step);
  const free = (c: SpawnPoint) =>
    isClearOfMap(c.position, radiusM, map) &&
    !overlapsAny(c.position, radiusM, occupied) &&
    !overlapsAny(c.position, radiusM, reserved);
  for (const c of wide) {
    if (nearestRivalM(c.position, rivals) < nearestRivalM(c.base.position, rivals) - SPAWN_EPS_M) continue;
    if (free(c)) return { position: c.position, heading: c.heading };
  }
  for (const c of wide) if (free(c)) return { position: c.position, heading: c.heading };
  return null;
}

// ---------------------------------------------------------------- deathmatch
export class DeathmatchMode extends BaseMode {
  readonly id = "deathmatch";

  constructor(teams: string[], participants?: { id: string; team: string }[]) {
    super(teams);
    // La premisa del modo es "cada vehículo es su propio equipo" y hay que FORZARLA
    // en construcción (ERR-ENG-07): con dos vehículos del mismo equipo, onKill filtra
    // por killerTeam !== victim.team y nadie puntúa nunca — una batalla de 5 minutos
    // condenada a tablas desde el tick 0, sin ningún error visible.
    if (participants) {
      const byTeam = new Map<string, string[]>();
      for (const p of participants) {
        if (!byTeam.has(p.team)) byTeam.set(p.team, []);
        byTeam.get(p.team)!.push(p.id);
      }
      const shared = [...byTeam.entries()].filter(([, ids]) => ids.length > 1);
      if (shared.length > 0) {
        const detail = shared.map(([t, ids]) => `${t}: ${ids.join(", ")}`).join(" · ");
        throw new Error(
          `deathmatch exige que cada vehículo sea su propio equipo; equipos compartidos → ${detail}. ` +
            `Usa team_deathmatch para jugar por equipos.`,
        );
      }
    }
  }

  tick(_ctx: ModeContext): void {
    // Toda la puntuación ocurre en onKill.
  }

  onKill(victim: Vehicle, killerTeam: string | null, ctx: ModeContext): void {
    // En DM cada vehículo es su propio "equipo".
    if (killerTeam && killerTeam !== victim.team) {
      this.score[killerTeam] = (this.score[killerTeam] ?? 0) + 1;
      ctx.emit({ kind: "score_changed", team: killerTeam, score: { ...this.score } });
    }
  }
}

// ----------------------------------------------------------- team deathmatch
export class TeamDeathmatchMode extends BaseMode {
  readonly id = "team_deathmatch";

  tick(_ctx: ModeContext): void {}

  onKill(victim: Vehicle, killerTeam: string | null, ctx: ModeContext): void {
    if (!killerTeam) return;
    // Fuego amigo: si está activo y matas a un compañero, PUNTÚA EL RIVAL. Si está
    // desactivado, este caso no puede ocurrir (el daño se filtra antes).
    if (killerTeam === victim.team) {
      for (const t of this.teams) {
        if (t !== victim.team) this.score[t] = (this.score[t] ?? 0) + 1;
      }
    } else {
      this.score[killerTeam] = (this.score[killerTeam] ?? 0) + 1;
    }
    ctx.emit({ kind: "score_changed", team: killerTeam, score: { ...this.score } });
  }
}

// -------------------------------------------------------- capture the flag
export class CaptureTheFlagMode extends BaseMode {
  readonly id = "capture_the_flag";
  flags = new Map<string, FlagRuntime>();

  constructor(teams: string[], map: ArenaMap) {
    super(teams);
    for (const f of map.flags) {
      this.flags.set(f.team, {
        team: f.team,
        state: "at_base",
        position: { ...f.position },
        basePosition: { ...f.position },
        carrierId: null,
        droppedAtTick: 0,
      });
    }
  }

  tick(ctx: ModeContext): void {
    const rules = ctx.ruleset.ctf!;

    for (const flag of this.flags.values()) {
      // --- carried: la bandera sigue al portador
      if (flag.state === "carried") {
        const carrier = ctx.vehicles.find((v) => v.id === flag.carrierId);
        const pose = carrier ? ctx.poses.get(carrier.id) : null;

        // El portador murió o fue descalificado ⇒ la bandera CAE donde estaba.
        if (!carrier || !carrier.alive || carrier.disqualified) {
          flag.state = "dropped";
          flag.carrierId = null;
          flag.droppedAtTick = ctx.tick;
          ctx.emit({ kind: "flag_dropped", team: flag.team, position: flag.position });
          continue;
        }
        if (pose) flag.position = { ...pose.position };

        // ¿Ha llegado a su base con la bandera enemiga? → intento de captura.
        const homeBase = ctx.map.bases.find((b) => b.team === carrier.team);
        if (homeBase && distance(flag.position, homeBase.position) <= homeBase.radiusM) {
          const ownFlag = this.flags.get(carrier.team);
          // Regla configurable: ¿hace falta la bandera propia en base para capturar?
          if (rules.requireOwnFlagAtBase && ownFlag && ownFlag.state !== "at_base") {
            continue; // no puede capturar todavía; la bandera se queda con él
          }
          flag.state = "captured";
          flag.carrierId = null;
          carrier.carryingFlag = null;
          this.score[carrier.team] = (this.score[carrier.team] ?? 0) + 1;
          ctx.emit({
            kind: "flag_captured",
            team: carrier.team,
            score: { ...this.score },
          });
          // Tras capturar, la bandera vuelve a su base y queda de nuevo en juego.
          flag.state = "at_base";
          flag.position = { ...flag.basePosition };
        }
        continue;
      }

      // --- dropped: cuenta atrás de retorno automático
      if (flag.state === "dropped") {
        if (ctx.tick - flag.droppedAtTick >= rules.flagReturnTicks) {
          flag.state = "returning";
          ctx.emit({ kind: "flag_returned", team: flag.team });
          continue;
        }
      }

      // --- returning: vuelve a base (instantáneo en el MVP) y pasa a at_base
      if (flag.state === "returning") {
        flag.position = { ...flag.basePosition };
        flag.state = "at_base";
        continue;
      }

      // --- at_base / dropped: alguien puede recogerla o devolverla al tocarla
      for (const v of ctx.vehicles) {
        if (!v.alive || v.disqualified || v.carryingFlag) continue;
        const pose = ctx.poses.get(v.id);
        if (!pose) continue;
        if (distance(pose.position, flag.position) > 2.0) continue;

        if (v.team === flag.team) {
          // Toco MI bandera: si está caída, la devuelvo a base. Si está en base, nada.
          if (flag.state === "dropped") {
            flag.state = "at_base";
            flag.position = { ...flag.basePosition };
            ctx.emit({ kind: "flag_returned", team: flag.team });
          }
        } else {
          // Toco la bandera ENEMIGA: me la llevo.
          flag.state = "carried";
          flag.carrierId = v.id;
          v.carryingFlag = flag.team;
          ctx.emit({ kind: "flag_taken", team: flag.team, sourceId: v.id });
          break;
        }
      }
    }
  }

  onKill(victim: Vehicle, _killerTeam: string | null, ctx: ModeContext): void {
    // El drop lo gestiona tick() al detectar que el portador ha muerto; así hay
    // un único camino de código para "la bandera cae" y no dos que puedan divergir.
    void victim;
    void ctx;
  }

  objectives(): any[] {
    return [...this.flags.values()].map((f) => ({
      kind: "flag",
      team: f.team,
      state: f.state,
      // La posición de la bandera solo es pública si está EN BASE (todos saben dónde
      // está una base). Si la lleva alguien o está caída en campo abierto, hay que verla.
      ...(f.state === "at_base" ? { position: f.position } : {}),
    }));
  }
}

// ------------------------------------------------------------- zone control
//
// También sirve de King of the Hill: KotH es exactamente este modo con UNA sola zona
// y puntuación por presencia (ruleset koth_mvp@1). No hay lógica duplicada.
export class ZoneControlMode extends BaseMode {
  readonly id = "zone_control";
  /**
   * Zonas de captura del mapa (id + posición). La posición de una zona de captura es
   * PÚBLICA por definición del modo —igual que una base—: por eso objectives() la revela.
   */
  private readonly zones: { id: string; position: Vec2 }[] = [];
  /** zoneId → equipo que la controla (o null). Propiedad, separada de la puntuación. */
  private control = new Map<string, string | null>();

  constructor(teams: string[], map: ArenaMap) {
    super(teams);
    for (const z of map.zones.filter((z) => z.kind === "capture")) {
      this.zones.push({ id: z.id, position: { ...z.position } });
      this.control.set(z.id, null);
    }
  }

  tick(ctx: ModeContext): void {
    const pts = ctx.ruleset.zone?.pointsPerTickHeld ?? 1;

    for (const z of ctx.map.zones) {
      if (z.kind !== "capture") continue;

      const inside = ctx.vehicles.filter((v) => {
        if (!v.alive || v.disqualified) return false;
        const p = ctx.poses.get(v.id);
        return p ? distance(p.position, z.position) <= z.radiusM : false;
      });

      const teamsInside = new Set(inside.map((v) => v.team));
      const prev = this.control.get(z.id) ?? null;

      // PROPIEDAD y PUNTUACIÓN están separadas (ERR-ENG-03). Solo con UN equipo realmente
      // dentro se toma (o mantiene) la propiedad Y se puntúa. Con la zona VACÍA (size 0)
      // o DISPUTADA (size >= 2) NO puntúa nadie: la propiedad no basta, hace falta presencia
      // real. Así, "tocar la zona y marcharse" ya no gana la partida sin oposición.
      if (teamsInside.size === 1) {
        const owner = [...teamsInside][0];
        if (owner !== prev) {
          this.control.set(z.id, owner);
          ctx.emit({ kind: "zone_captured", team: owner, position: z.position });
        }
        this.score[owner] = (this.score[owner] ?? 0) + pts;
      }
    }
  }

  objectives(): any[] {
    // id + posición de CADA zona: un bot con más de una zona necesita ambos para decidir
    // a cuál ir. Nada de esto es privado: la posición de una zona de captura es pública
    // (como una base) y su dueño forma parte del marcador, también público.
    return this.zones.map((z) => {
      const team = this.control.get(z.id) ?? null;
      return {
        kind: "zone",
        id: z.id,
        team: team ?? "neutral",
        state: team ? "held" : "neutral",
        position: { ...z.position },
      };
    });
  }
}

// ------------------------------------------------- last man standing (R3.8)
//
// Eliminación: sin respawn (el registro lo EXIGE), gana la ronda el último equipo con
// vehículos vivos. El marcador de kills existe solo como desempate al agotarse el tiempo;
// scoreToWin NO termina la ronda. El nivel "match" (N rondas, semillas por rng.fork,
// cambio de lado) vive en el MatchRunner (src/match.ts), no aquí: una batalla = una ronda.
export class LastManStandingMode extends BaseMode {
  readonly id = "last_man_standing";

  tick(_ctx: ModeContext): void {}

  onKill(victim: Vehicle, killerTeam: string | null, ctx: ModeContext): void {
    if (killerTeam && killerTeam !== victim.team) {
      this.score[killerTeam] = (this.score[killerTeam] ?? 0) + 1;
      ctx.emit({ kind: "score_changed", team: killerTeam, score: { ...this.score } });
    }
  }

  winner(ctx: ModeContext): string | "draw" | null {
    // Vivos por equipo, en orden estable de equipos (this.teams está ordenado por el caller).
    const alive = new Map<string, number>();
    for (const t of this.teams) alive.set(t, 0);
    for (const v of ctx.vehicles) {
      if (v.alive && !v.disqualified) alive.set(v.team, (alive.get(v.team) ?? 0) + 1);
    }
    const standing = this.teams.filter((t) => (alive.get(t) ?? 0) > 0);
    if (standing.length === 1) return standing[0];
    if (standing.length === 0) return "draw";

    if (ctx.tick >= ctx.ruleset.timeLimitTicks) {
      // Desempate por metadatos del modo: más vivos; a igualdad, más kills; si no, empate.
      const sorted = [...standing].sort((a, b) => {
        const byAlive = (alive.get(b) ?? 0) - (alive.get(a) ?? 0);
        if (byAlive !== 0) return byAlive;
        return (this.score[b] ?? 0) - (this.score[a] ?? 0);
      });
      const [first, second] = sorted;
      if (
        second !== undefined &&
        (alive.get(first) ?? 0) === (alive.get(second) ?? 0) &&
        (this.score[first] ?? 0) === (this.score[second] ?? 0)
      ) {
        return "draw";
      }
      return first;
    }
    return null;
  }
}

// --------------------------------------------------------- domination (R3.8)
//
// Varias zonas PERMANENTES; el ritmo de puntuación es proporcional al nº de zonas en
// propiedad. Reutiliza la semántica de captura de zone_control corregido (ERR-ENG-03):
// tomar una zona exige ser el ÚNICO equipo dentro; vacía o disputada, no cambia de dueño.
// La diferencia deliberada con zone_control es que la PROPIEDAD persiste al marcharse y
// sigue puntuando: es la definición de Domination, no una regresión del fix (la puntuación
// aquí depende de la propiedad, y la propiedad solo se gana con presencia real).
export class DominationMode extends BaseMode {
  readonly id = "domination";
  private readonly zones: { id: string; position: Vec2; radiusM: number }[] = [];
  /** zoneId → equipo propietario (o null). Entra en el hash vía objectives(). */
  private control = new Map<string, string | null>();

  constructor(teams: string[], map: ArenaMap) {
    super(teams);
    for (const z of map.zones.filter((z) => z.kind === "capture")) {
      this.zones.push({ id: z.id, position: { ...z.position }, radiusM: z.radiusM });
      this.control.set(z.id, null);
    }
  }

  tick(ctx: ModeContext): void {
    const pts = ctx.ruleset.domination?.pointsPerTickPerZone ?? 1;

    // 1) Capturas: un único equipo dentro toma la propiedad.
    for (const z of this.zones) {
      const teamsInside = new Set<string>();
      for (const v of ctx.vehicles) {
        if (!v.alive || v.disqualified) continue;
        const p = ctx.poses.get(v.id);
        if (p && distance(p.position, z.position) <= z.radiusM) teamsInside.add(v.team);
      }
      if (teamsInside.size === 1) {
        const owner = [...teamsInside][0];
        if (owner !== this.control.get(z.id)) {
          this.control.set(z.id, owner);
          ctx.emit({ kind: "zone_captured", team: owner, position: z.position });
        }
      }
    }

    // 2) Puntuación por PROPIEDAD: pts × nº de zonas de cada equipo, cada tick.
    for (const t of this.teams) {
      let owned = 0;
      for (const z of this.zones) if (this.control.get(z.id) === t) owned++;
      if (owned > 0) this.score[t] = (this.score[t] ?? 0) + pts * owned;
    }
  }

  objectives(): any[] {
    return this.zones.map((z) => {
      const team = this.control.get(z.id) ?? null;
      return {
        kind: "zone",
        id: z.id,
        team: team ?? "neutral",
        state: team ? "held" : "neutral",
        position: { ...z.position },
      };
    });
  }
}

// --------------------------------------------------------- juggernaut (R3.8)
//
// Un vehículo MARCADO (campo Vehicle.juggernaut, al estilo carryingFlag) al que el resto
// puntúa destruir. Al caer el marcado, la marca rota al primer vehículo vivo (orden
// estable por id) del equipo que lo mató; sin autor (daño ambiental), al primer vivo.
// El marcado también puntúa por sus kills (pointsPerKillAsJuggernaut). Respawn obligatorio
// por metadatos: sin respawn el modo degenera en LMS con un objetivo pintado.
export class JuggernautMode extends BaseMode {
  readonly id = "juggernaut";

  tick(ctx: ModeContext): void {
    // Asignación inicial (y red de seguridad si la marca se pierde): primer vivo por id.
    // Es determinista: el orden de vehículos es estable y la elección no consume RNG.
    if (!ctx.vehicles.some((v) => v.juggernaut && v.alive && !v.disqualified)) {
      this.assign(this.aliveSorted(ctx)[0], ctx);
    }
    this.refreshObjective(ctx);
  }

  private aliveSorted(ctx: ModeContext): Vehicle[] {
    return ctx.vehicles.filter((v) => v.alive && !v.disqualified).sort((a, b) => a.id.localeCompare(b.id));
  }

  private assign(next: Vehicle | undefined, ctx: ModeContext): void {
    for (const v of ctx.vehicles) v.juggernaut = false;
    if (!next) return;
    next.juggernaut = true;
    ctx.emit({ kind: "juggernaut_assigned", targetId: next.id, team: next.team });
  }

  onKill(victim: Vehicle, killerTeam: string | null, ctx: ModeContext): void {
    const rules = ctx.ruleset.juggernaut ?? { pointsPerJuggernautKill: 3, pointsPerKillAsJuggernaut: 1 };

    if (victim.juggernaut) {
      victim.juggernaut = false;
      if (killerTeam && killerTeam !== victim.team) {
        this.score[killerTeam] = (this.score[killerTeam] ?? 0) + rules.pointsPerJuggernautKill;
        ctx.emit({ kind: "juggernaut_down", targetId: victim.id, team: killerTeam, score: { ...this.score } });
      }
      const pool = this.aliveSorted(ctx);
      this.assign(pool.find((v) => v.team === killerTeam) ?? pool[0], ctx);
      this.refreshObjective(ctx);
      return;
    }

    // Kill de un no-marcado: solo puntúa si la hizo el EQUIPO del marcado vivo.
    const jug = ctx.vehicles.find((v) => v.juggernaut && v.alive && !v.disqualified);
    if (jug && killerTeam === jug.team && killerTeam !== victim.team) {
      this.score[killerTeam] = (this.score[killerTeam] ?? 0) + rules.pointsPerKillAsJuggernaut;
      ctx.emit({ kind: "score_changed", team: killerTeam, score: { ...this.score } });
    }
  }

  objectives(): any[] {
    // El marcado es información PÚBLICA (quién es, no dónde está): sin esto el modo no
    // se puede jugar. La posición sigue exigiendo sensores, como una bandera transportada.
    return this.jugObjective ? [this.jugObjective] : [];
  }

  /** Cache del objetivo publicado; lo refrescan tick() y onKill() (tras reasignar). */
  private jugObjective: any = null;

  /** Refresca el objetivo público con el marcado vivo actual. */
  private refreshObjective(ctx: ModeContext): void {
    const jug = ctx.vehicles.find((v) => v.juggernaut && v.alive && !v.disqualified);
    this.jugObjective = jug ? { kind: "juggernaut", id: jug.id, team: jug.team, state: "held" } : null;
  }
}

// ------------------------------------------------- registro de modos (R3.8)
//
// METADATOS por modo: qué necesita del mapa, equipos mín/máx, política de respawn y
// desempate. createMode los aplica SIEMPRE: una combinación mapa/modo incompatible no
// crea la batalla (falla cerrado), en vez de degenerar en una partida imposible de ganar.
export interface ModeMetadata {
  id: string;
  minTeams: number;
  maxTeams: number;
  /** required = el ruleset debe traer respawn activado; forbidden = debe traerlo apagado. */
  respawn: "required" | "forbidden" | "any";
  /** Requisitos del mapa. flagsAndBases = una bandera Y una base por equipo. */
  requires: { flagsAndBases?: boolean; captureZones?: number };
  /** Desempate al agotar el tiempo. */
  tiebreak: "draw" | "most_score" | "most_alive_then_kills";
}

export const MODE_REGISTRY: Record<string, ModeMetadata> = {
  // minTeams: 1 en dm/tdm por compatibilidad: el motor admite batallas de un solo
  // equipo (entrenamiento, slalom golden, tests de radio) desde T2.1 y el registro
  // no puede romperlas. Los modos nuevos sí exigen 2 equipos: sin rival no hay modo.
  deathmatch: {
    id: "deathmatch",
    minTeams: 1,
    maxTeams: Number.POSITIVE_INFINITY,
    respawn: "any",
    requires: {},
    tiebreak: "most_score",
  },
  team_deathmatch: {
    id: "team_deathmatch",
    minTeams: 1,
    maxTeams: Number.POSITIVE_INFINITY,
    respawn: "any",
    requires: {},
    tiebreak: "most_score",
  },
  capture_the_flag: {
    id: "capture_the_flag",
    minTeams: 2,
    maxTeams: 2,
    respawn: "any",
    requires: { flagsAndBases: true },
    tiebreak: "most_score",
  },
  zone_control: {
    id: "zone_control",
    minTeams: 2,
    maxTeams: Number.POSITIVE_INFINITY,
    respawn: "any",
    requires: { captureZones: 1 },
    tiebreak: "most_score",
  },
  last_man_standing: {
    id: "last_man_standing",
    minTeams: 2,
    maxTeams: Number.POSITIVE_INFINITY,
    respawn: "forbidden",
    requires: {},
    tiebreak: "most_alive_then_kills",
  },
  domination: {
    id: "domination",
    minTeams: 2,
    maxTeams: Number.POSITIVE_INFINITY,
    respawn: "any",
    requires: { captureZones: 2 },
    tiebreak: "most_score",
  },
  juggernaut: {
    id: "juggernaut",
    minTeams: 2,
    maxTeams: Number.POSITIVE_INFINITY,
    respawn: "required",
    requires: {},
    tiebreak: "most_score",
  },
};

/** Incompatibilidades mapa/modo/ruleset. Lista vacía = combinación válida. */
export function modeMapIncompatibilities(ruleset: Ruleset, teams: string[], map: ArenaMap): string[] {
  // safeLookup, no indexación directa (barrido del supervisor de B2; defensa en
  // profundidad — hoy ruleset.mode solo puede venir de RULESETS, ya con safeLookup).
  const meta = safeLookup(MODE_REGISTRY, ruleset.mode);
  if (!meta) return [`modo desconocido: ${ruleset.mode}`];
  const errs: string[] = [];

  if (teams.length < meta.minTeams) errs.push(`equipos insuficientes: ${teams.length} < ${meta.minTeams}`);
  if (teams.length > meta.maxTeams) errs.push(`demasiados equipos: ${teams.length} > ${meta.maxTeams}`);

  if (meta.respawn === "required" && !ruleset.respawn.enabled) {
    errs.push(`el modo ${meta.id} exige respawn activado en el ruleset`);
  }
  if (meta.respawn === "forbidden" && ruleset.respawn.enabled) {
    errs.push(`el modo ${meta.id} exige respawn DESACTIVADO en el ruleset`);
  }
  // OLA2-G3 · RESPAWN_REARM_POLICY: valor conocido y sólo con respawn (falla cerrado).
  errs.push(...respawnRearmPolicyProblems(ruleset));

  if (meta.requires.flagsAndBases) {
    for (const t of teams) {
      if (!map.flags.some((f) => f.team === t)) errs.push(`el mapa ${map.mapId} no tiene bandera para el equipo ${t}`);
      if (!map.bases.some((b) => b.team === t)) errs.push(`el mapa ${map.mapId} no tiene base para el equipo ${t}`);
    }
  }
  const captureZones = map.zones.filter((z) => z.kind === "capture").length;
  if ((meta.requires.captureZones ?? 0) > captureZones) {
    errs.push(
      `el mapa ${map.mapId} tiene ${captureZones} zona(s) de captura y el modo ${meta.id} exige ${meta.requires.captureZones}`,
    );
  }
  return errs;
}

// ---------------------------------------------------------------------------
export function createMode(
  ruleset: Ruleset,
  teams: string[],
  map: ArenaMap,
  /** Lista completa de participantes: permite al modo rechazar configuraciones inválidas. */
  participants?: { id: string; team: string }[],
): GameMode {
  const problems = modeMapIncompatibilities(ruleset, teams, map);
  if (problems.length > 0) {
    throw new Error(`Combinación mapa/modo incompatible (${map.mapId} / ${ruleset.mode}): ${problems.join("; ")}`);
  }
  switch (ruleset.mode) {
    case "deathmatch":
      return new DeathmatchMode(teams, participants);
    case "team_deathmatch":
      return new TeamDeathmatchMode(teams);
    case "capture_the_flag":
      return new CaptureTheFlagMode(teams, map);
    case "zone_control":
      return new ZoneControlMode(teams, map);
    case "last_man_standing":
      return new LastManStandingMode(teams);
    case "domination":
      return new DominationMode(teams, map);
    case "juggernaut":
      return new JuggernautMode(teams);
    default:
      throw new Error(`Modo desconocido: ${(ruleset as any).mode}`);
  }
}

// ---------------------------------------------------- descalificación (ADR-036)

/** Bandos que tienen vehículos y los tienen TODOS descalificados. */
export function forfeitedTeams(vehicles: readonly Pick<Vehicle, "team" | "disqualified">[]): Set<string> {
  const out = new Set<string>();
  for (const v of vehicles) if (v.disqualified) out.add(v.team);
  for (const v of vehicles) if (!v.disqualified) out.delete(v.team);
  return out;
}

/** Marcador de los bandos que aún pueden ganar (el mismo objeto si nadie está descalificado). */
function eligibleScore(score: Record<string, number>, ctx: ModeContext): Record<string, number> {
  if (!ctx.forfeited?.size) return score;
  const out = emptyDict<number>();
  for (const [team, pts] of Object.entries(score)) if (!ctx.forfeited.has(team)) out[team] = pts;
  return out;
}

/**
 * Fin de la batalla en este tick (PASO 9). La descalificación manda sobre el marcador, el
 * tiempo y la eliminación: si de varios bandos sólo queda uno sin descalificar, gana ya; si no
 * queda ninguno, tablas. Con dos o más, decide el modo entre ellos.
 */
export function battleWinner(mode: GameMode, ctx: ModeContext): string | "draw" | null {
  if (ctx.forfeited?.size) {
    const teams = new Set(ctx.vehicles.map((v) => v.team));
    const left = [...teams].filter((t) => !ctx.forfeited!.has(t));
    if (teams.size > 1 && left.length < 2) return left[0] ?? "draw";
  }
  return mode.winner(ctx);
}

// ------------------------------------------------ vidas y desempate (ADR-021)

/** ¿El ruleset limita las reapariciones? (campo opcional; ausente = 0.3.0). */
export function respawnLimited(ruleset: Ruleset): boolean {
  return ruleset.respawn.enabled && typeof ruleset.respawn.maxRespawns === "number";
}

/** ¿Se puede ganar por eliminación? Sin respawn (0.3.0) o con respawn limitado. */
export function eliminationActive(ruleset: Ruleset): boolean {
  return !ruleset.respawn.enabled || respawnLimited(ruleset);
}

/** Reapariciones que le quedan a un vehículo (0 sin respawn; Infinity si es ilimitado). */
export function respawnsLeft(v: Vehicle, ruleset: Ruleset): number {
  if (!ruleset.respawn.enabled) return 0;
  if (!respawnLimited(ruleset)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (ruleset.respawn.maxRespawns as number) - v.respawnsUsed);
}

/**
 * ¿Sigue en juego? No descalificado y vivo, o muerto con reapariciones pendientes.
 * Sin respawn se reduce EXACTAMENTE a `alive && !disqualified` (la regla de 0.3.0).
 */
export function inGame(v: Vehicle, ruleset: Ruleset): boolean {
  if (v.disqualified) return false;
  return v.alive || respawnsLeft(v, ruleset) > 0;
}

/** ¿Esta muerte lo elimina definitivamente? (sólo tiene sentido tras morir). */
export function eliminatedByDeath(v: Vehicle, ruleset: Ruleset): boolean {
  return respawnsLeft(v, ruleset) === 0;
}

/** Valor de un criterio de desempate para un equipo. Tabla: añadir uno = una entrada. */
const TIEBREAK_VALUE: Record<
  TimeoutTiebreakCriterion,
  (team: string, score: Record<string, number>, ctx: ModeContext) => number
> = {
  score: (team, score) => score[team] ?? 0,
  alive: (team, _s, ctx) => ctx.vehicles.filter((v) => v.team === team && v.alive && !v.disqualified).length,
  respawns_left: (team, _s, ctx) => {
    let left = 0;
    for (const v of ctx.vehicles) {
      if (v.team !== team || v.disqualified) continue;
      const n = respawnsLeft(v, ctx.ruleset);
      // Ilimitado: no hay recuento que comparar; cada vehículo cuenta igual (1).
      left += Number.isFinite(n) ? n : 1;
    }
    return left;
  },
  kills: (team, _s, ctx) => ctx.kills?.[team] ?? 0,
  lives: (team, _s, ctx) => {
    let lives = 0;
    for (const v of ctx.vehicles) {
      if (v.team !== team || v.disqualified) continue;
      const left = respawnsLeft(v, ctx.ruleset);
      // Ilimitado: cada vehículo no descalificado cuenta 1 (todos igual de «en juego»).
      lives += Number.isFinite(left) ? (v.alive ? 1 : 0) + left : 1;
    }
    return lives;
  },
  hull: (team, _s, ctx) => {
    let hull = 0;
    for (const v of ctx.vehicles) {
      if (v.team !== team || v.disqualified || !v.alive) continue;
      hull += v.hullHp / (v.spec.hullHp || 1);
    }
    return Math.round(hull * 1e4) / 1e4;
  },
};

/**
 * Desempate al acabar el tiempo: vector de criterios por equipo, orden lexicográfico
 * descendente. Si los dos primeros empatan en TODO ⇒ `draw`. Determinista: sólo
 * aritmética sobre el estado y equipos en orden estable.
 */
export function resolveTimeoutTiebreak(
  criteria: readonly TimeoutTiebreakCriterion[],
  teams: readonly string[],
  score: Record<string, number>,
  ctx: ModeContext,
): string | "draw" {
  const known = criteria.filter((c) => Object.prototype.hasOwnProperty.call(TIEBREAK_VALUE, c));
  const rows = [...teams].sort().map((team) => ({ team, key: known.map((c) => TIEBREAK_VALUE[c](team, score, ctx)) }));
  const cmp = (a: number[], b: number[]) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] - a[i];
    return 0;
  };
  rows.sort((a, b) => cmp(a.key, b.key));
  if (rows.length === 0) return "draw";
  if (rows.length > 1 && cmp(rows[0].key, rows[1].key) === 0) return "draw";
  return rows[0].team;
}

function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function hashId(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
