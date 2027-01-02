/**
 * Bucle de batalla (T2.1, T2.6). Los 9 pasos del capítulo 9.2, en orden estable.
 *
 * DETERMINISMO. Es la propiedad de la que depende todo lo demás (replays, auditoría,
 * torneos justos). Las reglas que lo garantizan:
 *   1. Tick FIJO (TICK_DT). Jamás se lee el reloj del sistema para lógica de juego.
 *   2. Toda aleatoriedad sale del Rng con semilla. Math.random está prohibido por lint.
 *   3. El orden de iteración es SIEMPRE el mismo (arrays ordenados, nunca Set/Map sin orden).
 *   4. Un bot lento no cambia el resultado: si no responde a tiempo, acción segura y a otra cosa.
 * El hash del estado final es la prueba: mismo seed ⇒ mismo hash, siempre.
 */
import {
  DECISION_EVERY_N_TICKS,
  emptyDict,
  maxBattleTicks,
  OVERTIME_TECHNICAL_LIMIT_TICKS,
  RADIO_DELIVERY_DELAY_DECISIONS,
  respawnRearmPolicyOf,
  TICK_DT,
  TICK_HZ,
  type Ruleset,
} from "../../../../packages/game-rules/index.js";
import { RngStreams } from "../rng.js";
import {
  DEFAULT_EVENT_WINDOW,
  DEFAULT_FRAME_WINDOW,
  MemoryReplaySink,
  memoryLimitsFor,
  ReplayNotRetainedError,
  WindowLog,
  type FrameLog,
  type ReplaySink,
} from "./replay-sink.js";
import { computeStateHash, type StateHashBreakdown } from "./state-hash.js";
import deps from "../engine-deps.json" with { type: "json" };
import { canDeployMine, canFire, deployMine, explosionFalloff, fire, type Mine, type Projectile } from "./combat.js";
import { ARENA_BOUNDARY_ID_PREFIX } from "../arena-map.js";
import {
  TECHNICAL_LIMIT,
  battleWinner,
  chooseSpawn,
  createMode,
  eliminatedByDeath,
  forfeitedTeams,
  respawnLimited,
  respawnsLeft,
  spawnPoolFor,
  type ArenaMap,
  type GameMode,
  type SpawnDisk,
} from "./modes.js";
import { PhysicsWorld, finite, finiteClamped, initPhysics, type ImpactSurface, type Vec2 } from "./physics.js";
import { captureInternalFrame } from "./internal-frame.js";
import { buildObservation, radioRangeOf, validateRadio, type RadioMessage } from "./sensors.js";
import { Vehicle, type VehicleSpec } from "./vehicle.js";
import { BattleSystems } from "./vehicle-systems.js";
import { resolveDamage, type EngineDamageRecord, type EnginePacket } from "./damage.js";
import {
  DEFAULT_DIRECT_DAMAGE_TYPE,
  DEFAULT_EXPLOSION_DAMAGE_TYPE,
  ZONE_DAMAGE_TYPE,
} from "../../../../packages/game-rules/damage-contract.js";
import type { DamageSourceKind } from "../../../../packages/module-catalog/contracts/engine-v2.js";
import { canonicalHashInput, type InitialPose } from "../../../../packages/competition/contracts.js";
import {
  battleSystemsProblem,
  vehicleSpecOf,
  type BattleSystemsInput,
} from "../../../../packages/vehicle-systems/battle-input.js";

/** `ownerId`, sólo con sistemas de vehículo: nadie capta su propio ruido. Nunca sale a un bot. */
interface Sound {
  position: Vec2;
  kind: "gunshot" | "engine" | "explosion";
  intensity: number;
  ownerId?: string;
}

const MAX_MINES_PER_VEHICLE = 3;
/** Tope de avisos de `utility` por orden (= `maxItems` del esquema COMMAND; un agente en proceso no pasa por él). */
const MAX_UTILITY_REJECTIONS_PER_COMMAND = 8;
/**
 * Guard de longitud de la cola de radio (ERR-ENG-06). Con el retardo de entrega actual
 * la cola es autopurgante, pero un cambio de reglas (retardos largos, más vehículos)
 * la convertiría en fuga. Techo generoso: a 2 msg/s por vehículo jamás se roza; si se
 * alcanza, el mensaje se rechaza con evento, no se acumula.
 */
const MAX_RADIO_QUEUE = 1024;

/** Centinela interno de `finish()`: el sink falló; la batalla termina sin resultado deportivo. */
const RECORDING_FAULT = "recording_fault:";

export interface Participant {
  id: string;
  botId: string;
  team: string;
  spec: VehicleSpec;
}

export interface BattleConfig {
  battleId: string;
  seed: string;
  ruleset: Ruleset;
  map: ArenaMap;
  participants: Participant[];
  /** Frecuencia de snapshot para espectadores. NO afecta al determinismo (test lo prueba). */
  snapshotEveryNTicks?: number;
  /** Cada cuántos ticks se emite un hash de estado para verificar replays. */
  hashEveryNTicks?: number;
  /** OLA2-MD · cada cuántos ticks se graba un checkpoint con el desglose por componentes (defecto 300). */
  checkpointEveryNTicks?: number;
  recordReplay?: boolean;
  /**
   * V1 REPLAYS · sink externo al que el motor emite comandos, snapshots, eventos, hashes y
   * checkpoints. Ausente = `MemoryReplaySink` acotado interno (comportamiento anterior).
   */
  replaySink?: ReplaySink;
  /** `false` = el sink interno no retiene snapshots ni eventos (verify/estadísticas). Defecto true. */
  retainFrames?: boolean;
  /** Ventana (frames) del directo. Defecto 512. */
  frameWindow?: number;
  /**
   * N2 · Latencia simulada (DETERMINISTA, off por defecto). Cuando está presente, el
   * comando aceptado en un ciclo de decisión no surte efecto en ESE ciclo: se retrasa
   * un número de ciclos de decisión sorteado con el RNG canónico, en [minCycles,
   * maxCycles]. Mientras el comando está "en vuelo" el vehículo sigue con su última
   * acción segura (v.lastMove), igual que la rama de timeout.
   *
   * GARANTÍA: con este campo ausente/undefined no se consume RNG nuevo y la ejecución
   * es byte-idéntica a la de antes de N2 (mismo finalStateHash, mismos stateHashes).
   * El reloj de simulación (tick) NO se altera: solo se difiere QUÉ comando se aplica
   * en cada tick.
   */
  simulatedLatency?: { minCycles: number; maxCycles: number };
  /**
   * Motor 0.6.0 (ADR-036) · SÓLO re-simulación (`configFromHeader`): versión de `engine.reproduces`
   * con cuyas reglas se repite la batalla. Ausente = motor en ejecución.
   */
  reproduceEngine?: string;
  /**
   * Despliegue: salida de CADA participante, por `botId`. Ausente = salidas del mapa, como siempre. Sólo cambia dónde
   * nace cada vehículo en el tick 0; las reapariciones siguen usando el mapa. Viaja en la cabecera del replay.
   */
  initialPoses?: InitialPose[];
  /**
   * Bloques 26 y 27 · catálogo congelado y configuración de cada vehículo: energía por prioridades, calor, existencias y masa
   * variable. Ausente = la batalla de siempre, con el mismo resultado y el mismo hash. Viaja entero en la cabecera del replay.
   */
  systems?: BattleSystemsInput;
}

export interface BattleResult {
  battleId: string;
  /** Equipo ganador, "draw", o null si la batalla se detuvo SIN resultado deportivo. */
  winner: string | "draw" | null;
  /**
   * Motor 0.4.0 (ADR-022) · sólo si la batalla NO terminó por las reglas:
   * `technical_limit` = la salvaguarda técnica de la prórroga la detuvo (sin resultado
   * deportivo). Ausente en toda batalla normal (resultados de 0.3.0 idénticos).
   */
  endReason?: "technical_limit";
  ticks: number;
  score: Record<string, number>;
  finalStateHash: string;
  disqualified: string[];
  versions: {
    engine: string;
    physics: string;
    rules: string;
    protocol: string;
  };
}

/** Un bot: recibe observaciones, devuelve comandos. Los BotStub internos lo implementan. */
export interface BotAgent {
  readonly botId: string;
  /** Devuelve el COMMAND, o null si "no responde" (para probar timeouts). */
  decide(observation: any): any | null;
  onEvent?(event: any): void;
}

/**
 * Grosor (m) de cada muro de perímetro. Sobra con mucho para que un vehículo a
 * velocidad máxima (13 m/s → 0,43 m por tick) no lo atraviese ni sin CCD, y no
 * cuesta nada: son 4 cuerpos fijos por batalla.
 */
export const ARENA_BOUNDARY_THICKNESS_M = 10;

/**
 * Cierra la arena con cuatro muros FUERA del rectángulo [0,widthM]×[0,heightM],
 * con la cara interior exactamente sobre el borde. Los muros norte/sur se alargan
 * el grosor por cada lado para tapar las esquinas.
 *
 * Son muros de verdad (kind "wall"): bloquean el movimiento, la visión y los
 * proyectiles, y los sensores los ven igual que cualquier otro muro (los bots ya
 * reciben solo el tipo de impacto, nunca su id). No se añaden a `config.map`: el
 * mapa de la batalla sigue siendo exactamente el pedido (sameArenaMap).
 */
export function addArenaBoundary(physics: PhysicsWorld, widthM: number, heightM: number): void {
  const t = ARENA_BOUNDARY_THICKNESS_M;
  const half = t / 2;
  physics.addWall(`${ARENA_BOUNDARY_ID_PREFIX}s`, { x: widthM / 2, y: -half }, widthM / 2 + t, half);
  physics.addWall(`${ARENA_BOUNDARY_ID_PREFIX}n`, { x: widthM / 2, y: heightM + half }, widthM / 2 + t, half);
  physics.addWall(`${ARENA_BOUNDARY_ID_PREFIX}w`, { x: -half, y: heightM / 2 }, half, heightM / 2);
  physics.addWall(`${ARENA_BOUNDARY_ID_PREFIX}e`, { x: widthM + half, y: heightM / 2 }, half, heightM / 2);
}

/** Por qué un despliegue no vale para esta batalla, o `null`. El motor no corrige nada: falla cerrado. */
export function initialPosesProblem(
  config: Pick<BattleConfig, "initialPoses" | "participants" | "map">,
): string | null {
  const poses = config.initialPoses;
  if (poses === undefined) return null;
  if (!Array.isArray(poses)) return "no es una lista";
  const bots = new Set(config.participants.map((p) => p.botId));
  if (bots.size !== config.participants.length) return "hay un bot repetido en la batalla";
  if (poses.length !== bots.size || new Set(poses.map((p) => p?.botId)).size !== poses.length)
    return "tiene que haber una salida por bot";
  for (const p of poses) {
    if (!bots.has(p.botId)) return `el bot ${p.botId} no participa`;
    if (![p.x, p.y, p.heading, p.turretHeading].every((n) => typeof n === "number" && Number.isFinite(n)))
      return `la salida de ${p.botId} no es numérica`;
    if (!insideArena(p, config.map)) return `la salida de ${p.botId} está fuera de la arena`;
  }
  return null;
}

/** Por qué estos sistemas de vehículo no valen para esta batalla, o `null`. Nunca lanza ni corrige. */
export function systemsProblem(config: Pick<BattleConfig, "systems" | "participants" | "ruleset">): string | null {
  const { systems, participants, ruleset } = config;
  if (systems === undefined) return null;
  const bad = battleSystemsProblem(
    systems,
    participants.map((p) => p.botId),
  );
  if (bad) return bad;
  if (ruleset.respawn?.enabled && respawnRearmPolicyOf(ruleset) === "all_alive_participants") {
    return "rearmar a todos al reaparecer uno no se admite con sistemas de vehículo";
  }
  // La ficha que usa el motor tiene que salir de esa misma configuración: nunca dos fichas distintas.
  for (const p of participants) {
    const { config: vehicle } = systems.vehicles.find((v) => v.botId === p.botId)!;
    if (canonicalHashInput(p.spec) !== canonicalHashInput(vehicleSpecOf(vehicle, systems.catalog))) {
      return `la ficha de ${p.botId} no es la de su configuración`;
    }
  }
  return null;
}

function insideArena(p: Vec2, map: Pick<ArenaMap, "widthM" | "heightM">): boolean {
  return p.x >= 0 && p.x <= map.widthM && p.y >= 0 && p.y <= map.heightM;
}

export class Battle {
  readonly config: BattleConfig;
  /** OLA2-MD · flujos de RNG con nombre (combat, sensors, effects, guidance, latency). */
  private rng: RngStreams;
  private physics: PhysicsWorld;
  private mode: GameMode;
  private vehicles: Vehicle[] = [];
  private agents = new Map<string, BotAgent>();

  private projectiles: Projectile[] = [];
  private mines: Mine[] = [];
  private radioQueue: RadioMessage[] = [];
  private sounds: Sound[] = [];
  /**
   * DOBLE BÚFER de sonidos (ERR-ENG-01). `observedSounds` conserva los sonidos del ciclo
   * de decisión ANTERIOR, ya congelados: es lo que oyen las observaciones de este tick.
   * `sounds` es el acumulador del ciclo EN CURSO, donde empujan física y combate. Se
   * mantienen separados para que un bot oiga lo que sonó durante el ciclo completo que
   * acaba de terminar, y para que las dos rutas de observación lean el mismo conjunto.
   */
  private observedSounds: Sound[] = [];
  private destructibleHp = new Map<string, number>();
  /** Bloques 26 y 27 · sólo si la batalla trae `systems`. */
  private systems: BattleSystems | undefined;

  private entitySeq = 0;
  /**
   * OLA 2 · MB · Registros EXACTOS de daño del tick en curso (INTERNAL_DAMAGE_STATE), en
   * orden de resolución. Derivados: no entran en el hash ni en el replay; los consume la
   * etapa interna (captureInternalFrame, MA) y el damageLog derivado (MD).
   */
  private tickDamage: EngineDamageRecord[] = [];
  tick = 0;
  private finished = false;
  private result: BattleResult | null = null;

  /** Eventos por bot (niebla de guerra: cada uno solo ve lo suyo) + eventos públicos. */
  private pendingEvents = new Map<string, any[]>();
  /**
   * Motor 0.4.0 (ADR-022) · bajas de vehículos ENEMIGOS por equipo (criterio de
   * desempate `kills`). SÍ entra en el hash (componente `mode`, state-hash v2).
   */
  private teamKills: Record<string, number> = emptyDict<number>();
  /**
   * V1 REPLAYS · PR-1 · el replay NO vive en el motor: se emite a `sink`. Por defecto el
   * sink es un `MemoryReplaySink` con topes (compatibilidad de lectura: `snapshots`,
   * `publicEvents`, `stateHashes`, `checkpoints`, `replayCommands`). Con `config.replaySink`
   * externo esas lecturas lanzan `ReplayNotRetainedError`. El directo lee de las
   * ventanas acotadas `frames` y `events` (índices absolutos), siempre disponibles.
   */
  private sink: ReplaySink;
  private memory: MemoryReplaySink | null;
  readonly frames: FrameLog;
  readonly events: WindowLog<any>;
  private lastSnapshotTick = -1;
  private lastCheckpointTick = -1;
  get snapshots(): any[] {
    return this.mem("snapshots", true).snapshots;
  }
  get publicEvents(): any[] {
    return this.mem("publicEvents", true).events;
  }
  get stateHashes(): { tick: number; hash: string }[] {
    return this.mem("stateHashes").stateHashes;
  }
  /** OLA2-MD · checkpoints del replay v2: hash + desglose por componentes (incluye el final). */
  get checkpoints(): { tick: number; hash: string; components: StateHashBreakdown["components"] }[] {
    return this.mem("checkpoints").checkpoints as any;
  }
  get replayCommands(): { tick: number; vehicleId: string; command: any }[] {
    return this.mem("replayCommands").commands;
  }
  private mem(what: string, needsFrames = false): MemoryReplaySink {
    if (!this.memory || (needsFrames && this.config.retainFrames === false)) throw new ReplayNotRetainedError(what);
    return this.memory;
  }
  /**
   * Primer fallo del sink (tope de memoria, disco…). Ver el contrato en `replay-sink.ts`: el
   * motor lo captura, deja de emitir y termina la batalla limpiamente al final del tick con
   * `winner: null` y sin `endReason`. PR-5 lo mapea a `recording_limit` o `storage_unavailable`.
   */
  recordingFault: { cause: unknown; stream: string; tick: number } | null = null;
  /** Todo acceso al sink pasa por aquí: un sink NUNCA hace fallar `step()`. */
  private toSink(stream: string, fn: () => void): void {
    if (this.recordingFault) return;
    try {
      fn();
    } catch (cause) {
      this.recordingFault = { cause, stream, tick: this.tick };
    }
  }
  private recordCommand(rec: { tick: number; vehicleId: string; command: any }): void {
    this.toSink("commands", () => this.sink.command(rec));
  }
  private recordHash(rec: { tick: number; hash: string }): void {
    this.toSink("hashes", () => this.sink.hash(rec));
  }
  private recordPublicEvent(e: any): void {
    this.events.push(e);
    this.toSink("events", () => this.sink.event(e));
  }
  private recordSnapshot(f: any): void {
    this.lastSnapshotTick = f.tick;
    this.frames.push(f);
    this.toSink("snapshots", () => this.sink.snapshot(f));
  }
  private recordCheckpoint(c: { tick: number; hash: string; components: any }): void {
    this.lastCheckpointTick = c.tick;
    this.toSink("checkpoints", () => this.sink.checkpoint(c));
  }
  /**
   * N2 · Comandos "en vuelo" bajo latencia simulada: readyAtTick es el tick de
   * decisión en el que deben incorporarse al mapa `commands` del step(). Vacía
   * siempre que `simulatedLatency` esté ausente (nunca se empuja nada), así que
   * no afecta a stateHash() ni a ningún camino existente cuando la feature está OFF.
   */
  private pendingLatencyCommands: { readyAtTick: number; vehicleId: string; command: any }[] = [];

  constructor(config: BattleConfig) {
    const badPoses = initialPosesProblem(config);
    if (badPoses) throw new Error(`despliegue no válido: ${badPoses}`);
    const badSystems = systemsProblem(config);
    if (badSystems) throw new Error(`sistemas de vehículo no válidos: ${badSystems}`);
    this.config = config;
    this.frames = new WindowLog<any>(config.frameWindow ?? DEFAULT_FRAME_WINDOW);
    this.events = new WindowLog<any>(DEFAULT_EVENT_WINDOW);
    if (config.replaySink) {
      this.sink = config.replaySink;
      this.memory = null;
    } else {
      this.memory = new MemoryReplaySink({
        limits: memoryLimitsFor({
          maxTicks: maxBattleTicks(config.ruleset),
          vehicles: config.participants.length,
          snapshotEvery: config.snapshotEveryNTicks ?? 3,
          hashEvery: config.hashEveryNTicks ?? config.ruleset.hashEveryNTicks ?? 30,
          checkpointEvery: config.checkpointEveryNTicks ?? 300,
        }),
        retainSnapshots: config.retainFrames !== false,
        retainEvents: config.retainFrames !== false,
      });
      this.sink = this.memory;
    }
    this.rng = new RngStreams(config.seed);
    this.physics = new PhysicsWorld();
    const teams = [...new Set(config.participants.map((p) => p.team))].sort();
    // El modo puede RECHAZAR la lista de participantes (ERR-ENG-07): deathmatch exige
    // que cada vehículo sea su propio equipo, y fallar aquí —en construcción— es lo
    // que evita una batalla de 5 minutos en la que nadie puede puntuar.
    this.mode = createMode(config.ruleset, teams, config.map, config.participants);

    // --- Mundo estático
    // Perímetro IMPLÍCITO (UX-07): la arena se cierra aquí, para TODO mapa, lo declare
    // el documento o no. Antes dependía de que cada mapa trajera sus cuatro muros de
    // borde; el del catálogo no los traía y en producción hubo vehículos a 26-45 m
    // fuera de un mapa de 120×80. Se da de alta ANTES que los muros del mapa: el orden
    // de alta es el orden estable de recorrido del solver (solverFingerprint).
    addArenaBoundary(this.physics, config.map.widthM, config.map.heightM);
    for (const w of config.map.walls) {
      this.physics.addWall(w.id, w.position, w.halfW, w.halfH, w.rotation ?? 0);
    }
    for (const d of config.map.destructibles) {
      this.physics.addDestructible(d.id, d.position, d.halfW, d.halfH);
      this.destructibleHp.set(d.id, d.hp);
    }

    // --- Vehículos. Orden estable: por id, siempre.
    const sorted = [...config.participants].sort((a, b) => a.id.localeCompare(b.id));
    const poses = config.initialPoses && new Map(config.initialPoses.map((p) => [p.botId, p]));
    const built = sorted.map((p) => new Vehicle(p.id, p.team, p.botId, p.spec));
    if (config.systems) this.systems = new BattleSystems(config.systems, config.seed, built);
    for (const [i, p] of sorted.entries()) {
      const v = built[i];
      this.vehicles.push(v);
      const pose = poses?.get(p.botId);
      const spawn = pose ? { position: { x: pose.x, y: pose.y }, heading: pose.heading } : this.spawnFor(v);
      this.physics.addVehicle(p.id, spawn.position, spawn.heading, p.spec.radiusM, v.massKg());
      v.heading = spawn.heading;
      v.turretHeading = pose ? pose.turretHeading : spawn.heading;
      this.systems?.placed(v);
      this.pendingEvents.set(p.id, []);
    }
    this.systems?.settle(this.physics);
  }

  static async create(config: BattleConfig): Promise<Battle> {
    await initPhysics();
    return new Battle(config);
  }

  /**
   * Dónde nacería cada bot sin despliegue y cuánto gira su torreta. Lo pregunta quien prepara el despliegue, para no
   * repetir fuera del motor la colocación de salidas.
   */
  static async defaultStarts(config: BattleConfig): Promise<(InitialPose & { turretArcRad: number })[]> {
    const b = await Battle.create({ ...config, initialPoses: undefined, replaySink: undefined, recordReplay: false });
    try {
      return b.vehicles.map((v) => {
        const p = b.physics.pose(v.id)!;
        return {
          botId: v.botId,
          x: p.position.x,
          y: p.position.y,
          heading: v.heading,
          turretHeading: v.turretHeading,
          turretArcRad: v.turretArc(),
        };
      });
    } finally {
      b.free();
    }
  }

  attachBot(vehicleId: string, agent: BotAgent): void {
    this.agents.set(vehicleId, agent);
  }

  /**
   * Colocación inicial (motor 0.3.0, batallas 4v4). Se llama en orden de id con `v`
   * ya en `this.vehicles` y los anteriores ya en la física. Ver «colocación de
   * spawns» en modes.ts: spawns del mapa primero (1v1 y 2v2 red/blue idénticos a
   * 0.2.0) y, agotados, posiciones auxiliares seguras alrededor del spawn base.
   */
  private spawnFor(v: Vehicle): { position: Vec2; heading: number } {
    const map = this.config.map;
    const teams = [...new Set(this.config.participants.map((p) => p.team))].sort();
    const pool = spawnPoolFor(v.team, teams, map);
    const occupied: SpawnDisk[] = [];
    for (const o of this.vehicles) {
      if (o.id === v.id) continue;
      const p = this.physics.pose(o.id);
      if (p) occupied.push({ position: p.position, radiusM: o.spec.radiusM });
    }
    const radiusMaxM = Math.max(...this.config.participants.map((p) => p.spec.radiusM));
    // Los spawns del mapa aún libres quedan reservados: un auxiliar de un bando no
    // le quita el punto base a quien le toca después.
    const reserved: SpawnDisk[] = map.spawns
      .filter((s) => !occupied.some((d) => Math.hypot(d.position.x - s.position.x, d.position.y - s.position.y) < 1e-3))
      .map((s) => ({ position: s.position, radiusM: radiusMaxM }));
    const chosen = chooseSpawn({ pool, startIndex: 0, radiusM: v.spec.radiusM, radiusMaxM, occupied, reserved, map });
    if (chosen) return chosen;
    // Sin hueco seguro (mapa diminuto o saturado): el reparto cíclico de 0.2.0.
    const idx = this.vehicles.filter((o) => o.team === v.team).indexOf(v);
    const s = pool[Math.max(0, idx) % pool.length];
    return { position: { ...s.position }, heading: s.heading };
  }

  private poses() {
    const m = new Map<string, any>();
    for (const v of this.vehicles) {
      const p = this.physics.pose(v.id);
      if (p) m.set(v.id, p);
    }
    return m;
  }

  private emit(ev: any, toVehicle?: string): void {
    const e = { tick: this.tick, ...ev };
    if (toVehicle) {
      this.pendingEvents.get(toVehicle)?.push(e);
    } else {
      this.recordPublicEvent(e);
      // Los eventos públicos (marcador, bandera) los reciben todos: son públicos por definición.
      for (const v of this.vehicles) this.pendingEvents.get(v.id)?.push(e);
    }
  }

  /**
   * #233 · Hoy no hay utilidades: cada ranura pedida en `utility` se rechaza con `rejected_action`
   * (una vez por ranura y orden, como `fire`). El resto de la orden se aplica igual.
   *
   * El aviso va DIRECTO al agente y NO por `emit()`: `pendingEvents` entra en el `stateHash`
   * (componente `radioQueue`), y un evento nuevo ahí haría divergir la verificación de todo replay ya
   * grabado con `utility` (ADR-026). No toca estado, RNG ni eventos públicos.
   */
  private rejectUtility(agent: BotAgent, cmd: any): void {
    if (!agent.onEvent || !Array.isArray(cmd.utility)) return;
    const slots = new Set<string>();
    for (const u of cmd.utility) {
      if (typeof u?.slot === "string") slots.add(u.slot);
      if (slots.size >= MAX_UTILITY_REJECTIONS_PER_COMMAND) break;
    }
    for (const slot of slots) {
      agent.onEvent({ tick: this.tick, kind: "rejected_action", slot, reason: "utility_unavailable" });
    }
  }

  isDecisionTick(): boolean {
    return this.tick % DECISION_EVERY_N_TICKS === 0;
  }

  // =========================================================================
  //  UN TICK · los 9 pasos del capítulo 9.2, en este orden y no otro
  // =========================================================================
  step(): void {
    if (this.finished) return;
    const poses = this.poses();
    for (const v of this.vehicles) {
      const p = poses.get(v.id);
      if (p) v.heading = p.heading;
    }

    // --- PASO 1 · Recoger comandos de los bots (solo en tick de decisión)
    const commands = new Map<string, any>();
    if (this.isDecisionTick()) {
      // DOBLE BÚFER de sonidos (fix ERR-ENG-01). Durante los 3 ticks del ciclo que ACABA de
      // terminar, física y combate acumularon disparos, impactos, minas y motores en
      // `this.sounds`. Ese acumulador se congela ahora en `observedSounds`: es lo que oyen
      // TODAS las observaciones de este tick (este bucle y observationFor leen el MISMO
      // búfer, así que ninguna ruta ve un conjunto distinto). El acumulador se vacía DESPUÉS
      // de construirlas —nunca antes, que era el bug del doble borrado— para recoger los
      // sonidos del ciclo que arranca ahora.
      this.observedSounds = this.sounds;

      // N2 · Liberar hacia `commands` los comandos ya vencidos de ciclos de decisión
      // anteriores, ANTES de recoger las decisiones nuevas de este ciclo. El array
      // se recorre en orden de inserción (estable: siempre se empujó en el mismo
      // orden que this.vehicles), así que el orden de liberación es determinista
      // aunque procedan de distintos ciclos de origen. Si `simulatedLatency` nunca
      // se activó, este array está y seguirá vacío: coste cero, sin efecto.
      if (this.pendingLatencyCommands.length > 0) {
        const stillPending: typeof this.pendingLatencyCommands = [];
        for (const pc of this.pendingLatencyCommands) {
          if (pc.readyAtTick <= this.tick) {
            commands.set(pc.vehicleId, pc.command);
          } else {
            stillPending.push(pc);
          }
        }
        this.pendingLatencyCommands = stillPending;
      }

      const objectives = this.mode.objectives();
      const sensing = this.systems?.sense(this.tick, poses, this.field());
      for (const v of this.vehicles) {
        if (v.disqualified) continue;
        const agent = this.agents.get(v.id);
        if (!agent) continue;

        const blocked = this.systems?.blockedOf(v);
        const sensors = this.rng.stream("sensors");
        const obs = buildObservation(
          v,
          this.tick,
          {
            vehicles: this.vehicles,
            poses,
            physics: this.physics,
            sounds: this.observedSounds,
            mines: this.mines.map((m) => ({ id: m.id, position: m.position, team: m.team, detectable: m.detectable })),
            ...(blocked ? { systems: { blocked } } : {}),
          },
          this.radioQueue,
          this.mode.score,
          objectives,
          sensors,
        );
        if (this.systems) {
          obs.systems = this.systems.observe(v, sensing!, blocked!, this.physics, () => sensors.next());
          this.systems.delivered(v);
        }

        // Los eventos pendientes de ESTE bot se le entregan y se vacían.
        const evs = this.pendingEvents.get(v.id) ?? [];
        for (const e of evs) agent.onEvent?.(e);
        this.pendingEvents.set(v.id, []);

        const cmd = agent.decide(obs);

        // --- PASO 2 · Acción segura para quien no respondió (D2)
        if (cmd == null) {
          v.consecutiveTimeouts++;
          this.emit({ kind: "decision_timeout" }, v.id);
          if (v.consecutiveTimeouts >= this.config.ruleset.maxConsecutiveTimeouts) {
            v.disqualified = true;
            v.alive = false;
            this.emit({ kind: "rejected_action", reason: "timeout_disqualified" }, v.id);
          }
          // La acción segura ES la última orden de movimiento, con el disparo a false.
          commands.set(v.id, { move: v.lastMove, fire: [] });
        } else {
          v.consecutiveTimeouts = 0;
          // El replay graba SIEMPRE en el tick de decisión, tenga o no latencia: es
          // la "receta" de lo que el bot entregó, no de cuándo surtió efecto. La
          // resimulación (verify()/checkpoint) vuelve a sortear el mismo retardo
          // desde el mismo RNG canónico y en el mismo punto de la secuencia, así
          // que reproduce el mismo tick de efecto sin necesidad de grabarlo aparte.
          if (this.config.recordReplay) {
            this.recordCommand({ tick: this.tick, vehicleId: v.id, command: cmd });
          }

          const latency = this.config.simulatedLatency;
          if (latency) {
            // Draw SOLO cuando la latencia está activada (config presente): con el
            // campo ausente esta rama entera no se ejecuta y no se toca this.rng,
            // que es la garantía de cero-regresión con latencia OFF.
            const span = Math.max(0, latency.maxCycles - latency.minCycles) + 1;
            const d = latency.minCycles + this.rng.stream("latency").int(span);
            if (d <= 0) {
              // Sin retardo efectivo: mismo comportamiento que sin latencia.
              commands.set(v.id, cmd);
            } else {
              this.pendingLatencyCommands.push({
                readyAtTick: this.tick + d * DECISION_EVERY_N_TICKS,
                vehicleId: v.id,
                command: cmd,
              });
              // No se mete en `commands` este ciclo: el vehículo sigue con su
              // última acción segura (v.lastMove), exactamente como el timeout.
            }
          } else {
            commands.set(v.id, cmd);
          }
          if (v.alive) this.rejectUtility(agent, cmd);
        }
      }
      // Intercambio del acumulador: ya servidas TODAS las observaciones con `observedSounds`,
      // el ciclo nuevo arranca con un búfer vacío. `observedSounds` sigue apuntando al array
      // anterior (no se muta), de modo que observationFor() y el snapshot ven lo mismo hasta
      // el próximo tick de decisión.
      this.sounds = [];
      this.systems?.sensed();
    }

    // --- PASO 3 · Validar y aplicar órdenes (energía, munición, cooldown, arco)
    for (const v of this.vehicles) {
      if (!this.systems) v.tickEnergy(TICK_DT);
      if (!v.alive || v.disqualified) continue;
      const cmd = commands.get(v.id);
      if (!cmd) continue;

      // Movimiento: la intención se guarda; el motor decide si el hardware puede.
      // TODO valor que venga de un bot se sanea aquí: NaN, Infinity, strings, null.
      // Es la frontera con código no confiable (ver finite() en physics.ts).
      if (cmd.move) {
        v.lastMove = {
          throttle: finiteClamped(cmd.move.throttle, -1, 1, v.lastMove.throttle),
          steer: finiteClamped(cmd.move.steer, -1, 1, v.lastMove.steer),
        };
      }

      // Torreta: objetivo, no teletransporte.
      if (cmd.turret) {
        const pose = poses.get(v.id)!;
        if (cmd.turret.targetHeading != null) {
          const h = finite(cmd.turret.targetHeading, NaN);
          if (Number.isFinite(h)) v.lastTurretTarget = h;
        } else if (cmd.turret.targetPoint) {
          const tx = finite(cmd.turret.targetPoint.x, NaN);
          const ty = finite(cmd.turret.targetPoint.y, NaN);
          // Un punto imposible no mueve la torreta: se ignora la orden, no se descuadra.
          if (Number.isFinite(tx) && Number.isFinite(ty)) {
            v.lastTurretTarget = Math.atan2(ty - pose.position.y, tx - pose.position.x);
          }
        }
      }

      this.systems?.orders(v, cmd, poses.get(v.id), this.tick);

      // Encender/apagar módulos.
      for (const m of cmd.modules ?? []) {
        const r = v.setModuleEnabled(m.slot, m.enabled, this.tick);
        if (r !== "ok") this.emit({ kind: "rejected_action", slot: m.slot, reason: r }, v.id);
      }

      // Radio. Rate-limit por vehículo con contador que se reinicia al cambiar de
      // segundo (ERR-ENG-06): memoria O(1) por vehículo, sin claves `id:segundo`
      // que se acumulen durante toda la batalla.
      for (const r of cmd.radio ?? []) {
        const second = Math.floor(this.tick / TICK_HZ);
        if (v.radioSecond !== second) {
          v.radioSecond = second;
          v.radioSentThisSecond = 0;
        }
        const rej = validateRadio(v, r.slot, r.data ?? "", v.radioSentThisSecond);
        if (rej) {
          this.emit({ kind: "radio_dropped", slot: r.slot, reason: rej }, v.id);
          continue;
        }
        if (this.radioQueue.length >= MAX_RADIO_QUEUE) {
          this.emit({ kind: "radio_dropped", slot: r.slot, reason: "queue_full" }, v.id);
          continue;
        }
        v.radioSentThisSecond++;
        this.systems?.transmitted(v, r.slot);
        this.radioQueue.push({
          from: v.id,
          // Equipo del estado de batalla, NUNCA del comando: decide los receptores.
          team: v.team,
          data: r.data,
          sentTick: this.tick,
          deliverAtTick: this.tick + RADIO_DELIVERY_DELAY_DECISIONS * DECISION_EVERY_N_TICKS,
          to: r.to,
          // P-2 · alcance real (radio.rangeM), del estado de batalla al emitir.
          origin: { ...poses.get(v.id)!.position },
          rangeM: radioRangeOf(v, r.slot),
        });
      }
    }

    // Fases `energy`, `heat` e `inventory` (docs/technical/vehicle-systems-tick.md): con las órdenes de este tick y antes de
    // mover nada, para que la masa y la falta de combustible cuenten ya en este paso de física.
    this.systems?.supply(this.tick, commands, poses, this.physics);

    // --- PASO 4 · Física (timestep fijo)
    for (const v of this.vehicles) {
      if (!v.alive || v.disqualified) {
        this.physics.driveVehicle(v.id, 0, 0, { maxSpeedMs: 0, accelerationMs2: 100, turnRateRads: 0 });
        continue;
      }
      const order = this.systems?.drive(v, poses.get(v.id));
      const caps = order === undefined ? v.movementCaps() : order?.caps;
      if (caps) {
        const { throttle, steer } = order ?? v.lastMove;
        this.physics.driveVehicle(v.id, throttle, steer, caps, order?.sideSlip);
        if (Math.abs(v.lastMove.throttle) > 0.1) {
          const p = poses.get(v.id)!;
          const intensity = Math.abs(v.lastMove.throttle) * (order?.noise ?? 1);
          this.noise({ position: p.position, kind: "engine", intensity }, v.id);
        }
      } else {
        // Sin módulo de movimiento operativo: INMÓVIL. Pero la torreta sigue viva.
        this.physics.driveVehicle(v.id, 0, 0, { maxSpeedMs: 0, accelerationMs2: 100, turnRateRads: 0 });
      }

      // Giro de torreta hacia el objetivo: tasa y arco de la MONTURA (D-B2), en vehicle.ts.
      if (this.systems) this.systems.turnMounts(v);
      else v.stepTurret(TICK_DT);
    }
    this.physics.step();
    // Perímetro DURO (UX-07): el muro implícito para el movimiento; esta corrección
    // absorbe la penetración residual del contacto blando cuando un vehículo empuja a
    // otro contra el borde. Orden estable: el de this.vehicles.
    const { widthM, heightM } = this.config.map;
    for (const v of this.vehicles) {
      const r = v.spec.radiusM;
      this.physics.clampInsideBox(v.id, r, widthM - r, r, heightM - r);
    }

    const posesAfter = this.poses();
    for (const v of this.vehicles) {
      const p = posesAfter.get(v.id);
      if (p) v.heading = p.heading;
    }

    // --- PASO 5 · Combate: disparos, proyectiles, minas, explosiones, daño
    this.tickDamage = [];
    this.resolveFiring(commands, posesAfter);
    this.resolveProjectiles(posesAfter);
    this.resolveMines(posesAfter);
    this.resolveZoneDamage(posesAfter);
    this.systems?.close(this.tick);

    // --- PASO 6 · Reglas del modo (banderas, zonas, puntuación)
    const ctx = {
      tick: this.tick,
      ruleset: this.config.ruleset,
      vehicles: this.vehicles,
      poses: posesAfter,
      map: this.config.map,
      emit: (ev: any) => this.emit(ev),
    };
    this.mode.tick(ctx);

    // --- PASO 7 · Respawn
    if (this.config.ruleset.respawn.enabled) {
      // Poses vistas por spawnFor: las de este tick, corregidas con quien ya ha
      // reaparecido en este mismo bucle (dos reapariciones simultáneas no pueden
      // elegir el mismo punto). Copia perezosa: sin reapariciones, coste cero.
      let respawnPoses: Map<string, any> | null = null;
      let respawnedThisTick = 0;
      for (const v of this.vehicles) {
        if (v.alive || v.disqualified) continue;
        // R-RULES (ADR-021) · sin reapariciones restantes, se queda fuera. Con respawn
        // ilimitado (0.3.0) `respawnsLeft` es Infinity y esta guarda no actúa.
        if (respawnsLeft(v, this.config.ruleset) === 0) continue;
        if (v.respawnAtTick === 0) {
          v.respawnAtTick = this.tick + this.config.ruleset.respawn.delayTicks;
        } else if (this.tick >= v.respawnAtTick) {
          respawnPoses ??= new Map(posesAfter);
          const sp = this.mode.spawnFor(v, { ...ctx, poses: respawnPoses });
          const prev = respawnPoses.get(v.id);
          respawnPoses.set(v.id, {
            ...(prev ?? { heading: 0, velocity: { x: 0, y: 0 }, angularVelocity: 0 }),
            position: { ...sp },
          });
          v.respawn(sp);
          v.respawnAtTick = 0;
          this.systems?.respawned(v, this.tick, this.physics);
          const body = this.physics.get(v.id);
          body?.rb.setTranslation(sp, true);
          body?.rb.setLinvel({ x: 0, y: 0 }, true);
          this.emit({ kind: "respawned", position: sp }, v.id);
          respawnedThisTick += 1;
        }
      }
      // OLA2-G3 · RESPAWN_REARM_POLICY (regla del ruleset, ver game-rules `RespawnRearmPolicy`).
      // Con `all_alive_participants`, tras TODAS las reapariciones del tick (y antes del hash
      // del PASO 8) cada vivo no descalificado vuelve a su munición máxima. Una sola pasada por
      // tick aunque reaparezcan varios; `rearm()` asigna el máximo, nunca suma.
      if (respawnedThisTick > 0 && respawnRearmPolicyOf(this.config.ruleset) === "all_alive_participants") {
        for (const v of this.vehicles) if (v.alive && !v.disqualified) v.rearm();
      }
    }

    // --- PASO 8 · Snapshots y hash de estado
    const snapEvery = this.config.snapshotEveryNTicks ?? 3;
    if (this.tick % snapEvery === 0) {
      this.recordSnapshot(this.internalFrame(posesAfter));
    }
    // Cadencia del hash: config > ruleset > 30. Va en el ruleset (ERR-ENG-04) para que
    // viaje en la cabecera del replay y una auditoría con hash por tick sea reproducible.
    const hashEvery = this.config.hashEveryNTicks ?? this.config.ruleset.hashEveryNTicks ?? 30;
    const ckptEvery = this.config.checkpointEveryNTicks ?? 300;
    const wantHash = this.tick % hashEvery === 0;
    const wantCkpt = ckptEvery > 0 && this.tick % ckptEvery === 0;
    if (wantHash || wantCkpt) {
      const bd = this.stateHashBreakdown();
      if (wantHash) this.recordHash({ tick: this.tick, hash: bd.hash });
      if (wantCkpt) this.recordCheckpoint({ tick: this.tick, hash: bd.hash, components: bd.components });
    }

    // Purga de radio ya entregada. Solo si hay algo: filter() sobre una cola vacía
    // reasignaba un array nuevo CADA tick (ERR-ENG-06), basura gratuita para el GC.
    if (this.radioQueue.length > 0) {
      this.radioQueue = this.radioQueue.filter((m) => m.deliverAtTick >= this.tick);
    }

    // --- PASO 9 · Condición de fin
    // Fallo del sink (tope/disco): termina limpiamente AL FINAL de este tick, no a mitad de un paso.
    if (this.recordingFault) {
      this.finish(RECORDING_FAULT);
      return;
    }
    // Motor 0.6.0 (ADR-036) · un replay de 0.5.0 se repite con la regla de entonces.
    const forfeited = this.config.reproduceEngine === "0.5.0" ? undefined : forfeitedTeams(this.vehicles);
    const w = battleWinner(this.mode, { ...ctx, kills: this.teamKills, forfeited });
    if (w !== null) {
      this.finish(w);
      return;
    }
    // Motor 0.4.0 (ADR-022) · la prórroga empieza en este tick: evento PÚBLICO (replay
    // y espectador; no va a los bots, el esquema EVENT de arena/1 no lo declara).
    if (this.config.ruleset.overtime && this.mode.overtimeSince === this.tick) {
      this.recordPublicEvent({
        tick: this.tick,
        kind: "overtime_started",
        score: { ...this.mode.score },
        technicalLimitTicks: OVERTIME_TECHNICAL_LIMIT_TICKS,
      });
    }
    this.tick++;
  }

  // ------------------------------------------------------------------ combate
  private resolveFiring(commands: Map<string, any>, poses: Map<string, any>): void {
    for (const v of this.vehicles) {
      if (!v.alive || v.disqualified) continue;
      const cmd = commands.get(v.id);
      if (!cmd) continue;
      const wantsFire = Array.isArray(cmd.fire) && cmd.fire.length > 0;
      if (!wantsFire && !cmd.deployMine) continue; // minar no exige disparar en el mismo comando
      const pose = poses.get(v.id)!;

      // Sanea la lista de ranuras: solo strings, y sin repetidos (un bot que envía la
      // misma arma 100 veces no dispara 100 veces; la cadencia manda igualmente, pero
      // deduplicar evita gastar 100 tiradas del RNG y desplazar la secuencia).
      const slots: string[] = !wantsFire
        ? []
        : [...new Set<string>(cmd.fire.filter((s: unknown): s is string => typeof s === "string"))];

      for (const slot of slots) {
        // Con sistemas, las mismas reglas leen munición, energía y dirección de donde corresponde; sin ellos, es `v`.
        const shooter = this.systems?.actingView(v, slot) ?? v;
        const rejection = canFire(shooter, slot, this.tick, this.rng.stream("combat"));
        if (rejection) {
          this.emit({ kind: "rejected_action", slot, reason: rejection }, v.id);
          continue;
        }
        const muzzle = {
          x: pose.position.x + Math.cos(shooter.turretHeading) * (v.spec.radiusM + 0.3),
          y: pose.position.y + Math.sin(shooter.turretHeading) * (v.spec.radiusM + 0.3),
        };
        const p = fire(shooter, slot, this.tick, muzzle, this.rng.stream("combat"), this.entitySeq++);
        if (p) {
          const ammoRef = this.systems?.acted(v, slot);
          this.projectiles.push(ammoRef === undefined ? p : { ...p, ammoRef });
          this.noise({ position: muzzle, kind: "gunshot", intensity: 1 }, v.id);
        }
      }

      // Minas
      if (cmd.deployMine) {
        const mineCount = this.mines.filter((m) => m.ownerId === v.id).length;
        const mineSlot = cmd.deployMine.slot;
        const layer = this.systems?.actingView(v, mineSlot) ?? v;
        const rej = canDeployMine(
          layer,
          cmd.deployMine.slot,
          this.tick,
          pose.position,
          this.physics,
          mineCount,
          MAX_MINES_PER_VEHICLE,
        );
        if (rej) {
          this.emit({ kind: "rejected_action", slot: cmd.deployMine.slot, reason: rej }, v.id);
        } else {
          const m = deployMine(
            layer,
            cmd.deployMine.slot,
            this.tick,
            pose.position,
            finiteClamped(cmd.deployMine.armDelayTicks, 0, 300, 0),
            this.entitySeq++,
          );
          this.mines.push(m);
          this.systems?.acted(v, mineSlot);
          this.emit({ kind: "mine_deployed", position: m.position }, v.id);
        }
      }
    }
  }

  private resolveProjectiles(poses: Map<string, any>): void {
    const survivors: Projectile[] = [];

    for (const p of this.projectiles) {
      const from = { ...p.position };
      const to = { x: p.position.x + p.velocity.x * TICK_DT, y: p.position.y + p.velocity.y * TICK_DT };
      const dist = Math.hypot(to.x - from.x, to.y - from.y);
      const angle = Math.atan2(to.y - from.y, to.x - from.x);

      // Raycast del segmento recorrido: sin túnel aunque el proyectil sea rápido.
      const hit = this.physics.castRay(from, angle, dist, p.ownerId);

      if (hit && hit.entityId) {
        const impact = hit.point;
        // D-B6 · el vehículo impactado directamente recibe el impacto directo y queda
        // EXCLUIDO de la onda de su propio proyectil: un paquete por vehículo y detonación.
        let directTarget: string | null = null;
        const target = this.vehicles.find((v) => v.id === hit.entityId);

        if (target) {
          // Fuego amigo: si está desactivado, el proyectil ATRAVIESA al aliado.
          const friendly = target.team === p.team;
          if (friendly && !this.config.ruleset.friendlyFire) {
            survivors.push({ ...p, position: to, ttlTicks: p.ttlTicks - 1 });
            continue;
          }
          directTarget = target.id;
          this.damageVehicle(
            target,
            p.damage,
            impact,
            poses,
            p.ownerId,
            p.team,
            DEFAULT_DIRECT_DAMAGE_TYPE,
            "projectile",
            null,
            p.penetration,
          );
        } else if (this.destructibleHp.has(hit.entityId)) {
          const hp = (this.destructibleHp.get(hit.entityId) ?? 0) - p.damage;
          this.destructibleHp.set(hit.entityId, hp);
          if (hp <= 0) {
            this.physics.remove(hit.entityId);
            this.destructibleHp.delete(hit.entityId);
            this.emit({ kind: "vehicle_destroyed", targetId: hit.entityId, position: impact });
          }
        }

        if (p.explosionRadiusM > 0) {
          // G1.5 · impacto contra un sólido (que sigue en pie): la onda sale de su CARA, y la
          // línea de visión se decide con la geometría de esa cara, no con un rayo que nace
          // dentro del muro por el redondeo (physics.hasLineOfSightFromSurface).
          // Ronda 2 (P1-1): el centro de la onda es el punto de la CARA. Sólo difiere de
          // `impact` si el tramo nació dentro del sólido (boca del arma dentro del muro).
          const surface = target ? null : this.physics.impactSurface(from, angle, dist, hit.entityId, impact);
          this.explode(
            surface ? surface.point : impact,
            p.damage,
            p.explosionRadiusM,
            poses,
            p.ownerId,
            p.team,
            "explosion",
            directTarget,
            surface,
          );
        }
        this.noise({ position: impact, kind: "explosion", intensity: 1 }, p.ownerId);
        continue; // el proyectil muere al impactar
      }

      // Fuera del mapa no hay nada que alcanzar: el proyectil DESAPARECE. Con el
      // perímetro implícito el raycast de arriba ya lo hace impactar en el borde; esto
      // es la red por si una geometría degenerada lo dejara pasar.
      if (!insideArena(to, this.config.map)) continue;

      const ttl = p.ttlTicks - 1;
      if (ttl > 0) survivors.push({ ...p, position: to, ttlTicks: ttl });
    }
    this.projectiles = survivors;
  }

  private noise(sound: Sound, ownerId: string): void {
    this.sounds.push(this.systems ? { ...sound, ownerId } : sound);
  }
  private field() {
    return { projectiles: this.projectiles, mines: this.mines, sounds: this.observedSounds };
  }

  private resolveMines(poses: Map<string, any>): void {
    const survivors: Mine[] = [];
    for (const m of this.mines) {
      if (this.tick >= m.expiresAtTick) continue;
      if (this.tick < m.armedAtTick) {
        survivors.push(m);
        continue;
      }

      let triggered = false;
      for (const v of this.vehicles) {
        if (!v.alive || v.disqualified) continue;
        const p = poses.get(v.id);
        if (!p) continue;
        if (Math.hypot(p.position.x - m.position.x, p.position.y - m.position.y) > m.triggerRadiusM) continue;
        // Una mina propia no explota bajo un aliado si el fuego amigo está desactivado.
        if (v.team === m.team && !this.config.ruleset.friendlyFire) continue;
        triggered = true;
        break;
      }

      if (triggered) {
        this.emit({ kind: "mine_triggered", position: m.position });
        this.explode(m.position, m.damage, m.explosionRadiusM, poses, m.ownerId, m.team, "deployable", null);
        this.noise({ position: m.position, kind: "explosion", intensity: 1 }, m.ownerId);
      } else {
        survivors.push(m);
      }
    }
    this.mines = survivors;
  }

  private explode(
    center: Vec2,
    damage: number,
    radius: number,
    poses: Map<string, any>,
    ownerId: string,
    team: string,
    sourceKind: DamageSourceKind,
    excludeId: string | null,
    surface: ImpactSurface | null = null,
  ): void {
    for (const v of this.vehicles) {
      if (!v.alive || v.disqualified) continue;
      if (v.id === excludeId) continue;
      if (v.team === team && !this.config.ruleset.friendlyFire) continue;
      const p = poses.get(v.id);
      if (!p) continue;
      const d = Math.hypot(p.position.x - center.x, p.position.y - center.y);
      const f = explosionFalloff(d, radius);
      if (f <= 0) continue;
      // Una explosión no atraviesa muros.
      const los = surface
        ? this.physics.hasLineOfSightFromSurface(surface, p.position)
        : this.physics.hasLineOfSight(center, p.position);
      if (!los) continue;
      this.damageVehicle(
        v,
        damage * f,
        center,
        poses,
        ownerId,
        team,
        DEFAULT_EXPLOSION_DAMAGE_TYPE,
        sourceKind,
        surface,
      );
    }
  }

  private resolveZoneDamage(poses: Map<string, any>): void {
    for (const z of this.config.map.zones) {
      if (z.kind !== "damage") continue;
      const dps = z.damagePerSecond ?? 0;
      if (dps <= 0) continue;
      for (const v of this.vehicles) {
        if (!v.alive || v.disqualified) continue;
        const p = poses.get(v.id);
        if (!p) continue;
        if (Math.hypot(p.position.x - z.position.x, p.position.y - z.position.y) > z.radiusM) continue;
        // El daño ambiental va directo al chasis (perfil `environmental`: sin blindaje,
        // sin sector, sin módulo, sin RNG), pero por la MISMA puerta que el resto.
        this.damageVehicle(v, dps * TICK_DT, z.position, poses, null, null, ZONE_DAMAGE_TYPE, "zone");
      }
    }
  }

  /**
   * ÚNICA puerta de daño de vehículo del bucle: construye el DamagePacket, lo resuelve
   * (damage.ts) y emite los eventos. Muerte y onKill en UN solo sitio, sea cual sea el
   * origen. La firma posicional (target, amount, from, poses, ownerId, ownerTeam, …) se
   * conserva: replay.ts (resimulateWithEvents) lee `ownerId` en la posición 4.
   */
  private damageVehicle(
    target: Vehicle,
    amount: number,
    from: Vec2,
    poses: Map<string, any>,
    ownerId: string | null,
    ownerTeam: string | null,
    type: EnginePacket["type"] = DEFAULT_DIRECT_DAMAGE_TYPE,
    sourceKind: DamageSourceKind = "projectile",
    blastSurface: ImpactSurface | null = null,
    penetration = 0,
  ): void {
    const packet: EnginePacket = {
      amount,
      type,
      penetration,
      from,
      owner: ownerId,
      ownerTeam,
      sourceKind,
      seq: this.tickDamage.length,
    };
    const tp = poses.get(target.id)!;
    // Integración OLA2 (MD+MB): el sector del impacto se sortea del flujo RNG con nombre "combat"
    // (el mismo que usaba applyDamage en MD).
    const zoneOf = this.systems?.zonesOf(target);
    const res = resolveDamage(packet, target, tp, this.rng.stream("combat"), this.tick, undefined, zoneOf);
    this.tickDamage.push(res);
    this.systems?.damaged(target, res);

    // Daño ambiental (sin atacante): sin hit_taken ni hit_dealt, como siempre.
    if (ownerId !== null) {
      // El objetivo SIEMPRE sabe que le han dado y en qué sector: lo nota.
      // Pero el sourceId solo se revela si podía verlo (D8): un disparo desde la niebla
      // te hiere sin decirte quién ha sido.
      // G1.5 · onda de un impacto contra un sólido: misma geometría de cara que en explode().
      const canSee = blastSurface
        ? this.physics.hasLineOfSightFromSurface(blastSurface, tp.position, target.id)
        : this.physics.hasLineOfSight(tp.position, packet.from, target.id);
      this.emit(
        {
          kind: "hit_taken",
          sector: res.sector,
          damage: round6(res.effective),
          ...(canSee ? { sourceId: ownerId } : {}),
        },
        target.id,
      );
    }

    if (res.moduleSlot && res.moduleDestroyed) {
      this.emit(
        { kind: "module_state_changed", slot: res.moduleSlot, state: target.stateOf(res.moduleSlot) },
        target.id,
      );
    }

    // El atacante sabe que ha acertado (ve el impacto).
    // DEPENDENCIA MD (arena/2): `damage` exacto → `impact` (impactClassOf en damage-contract).
    const attacker = ownerId !== null ? this.vehicles.find((v) => v.id === ownerId) : undefined;
    if (attacker) {
      this.emit({ kind: "hit_dealt", targetId: target.id, damage: round6(res.effective) }, attacker.id);
    }

    if (res.killed) {
      if (ownerTeam !== null && ownerTeam !== target.team) {
        this.teamKills[ownerTeam] = (this.teamKills[ownerTeam] ?? 0) + 1;
      }
      this.emit({ kind: "vehicle_destroyed", targetId: target.id });
      this.mode.onKill?.(target, ownerTeam, {
        tick: this.tick,
        ruleset: this.config.ruleset,
        vehicles: this.vehicles,
        poses,
        map: this.config.map,
        emit: (e: any) => this.emit(e),
      });
      this.noteElimination(target);
    }
  }

  /** OLA 2 · MB · Registros exactos de daño del último tick (INTERNOS; para la etapa interna). */
  damageRecordsOfLastTick(): readonly EngineDamageRecord[] {
    return this.tickDamage;
  }

  /**
   * R-RULES (ADR-021) · Con respawn LIMITADO, la muerte que agota las reapariciones se
   * marca con un evento PÚBLICO `vehicle_eliminated` (va al replay y al espectador).
   * NO se reparte a los bots: el esquema EVENT del protocolo arena/1 no lo declara. Sin
   * `maxRespawns` (todos los rulesets de 0.3.0) no se emite nada: replays idénticos.
   */
  private noteElimination(v: Vehicle): void {
    if (!respawnLimited(this.config.ruleset)) return;
    if (!eliminatedByDeath(v, this.config.ruleset)) return;
    this.recordPublicEvent({ tick: this.tick, kind: "vehicle_eliminated", targetId: v.id, team: v.team });
  }

  // ------------------------------------------------------ frame interno y hash
  /**
   * OLA 2 · MA · INTERNAL FRAME del tick (contrato §2, A2). Ya no hay snapshot «público»
   * fabricado por el motor: cada audiencia lo deriva `projectFrame()` (packages/projection).
   * `this.snapshots` guarda estos frames internos; nunca salen sin proyectar.
   */
  private internalFrame(poses: Map<string, any>): any {
    const limited = respawnLimited(this.config.ruleset);
    return captureInternalFrame({
      battleId: this.config.battleId,
      tick: this.tick,
      // Motor 0.4.0 · sólo con prórroga declarada.
      ...(this.config.ruleset.overtime
        ? { overtime: this.mode.overtimeSince !== null && this.mode.overtimeSince !== undefined }
        : {}),
      vehicles: this.vehicles,
      poses,
      projectiles: this.projectiles,
      mines: this.mines,
      score: this.mode.score,
      objectives: this.mode.objectives(),
      // R-RULES · sólo con respawn limitado.
      ...(limited ? { respawnsLeft: (v: Vehicle) => respawnsLeft(v, this.config.ruleset) } : {}),
    });
  }

  /**
   * Hash canónico del estado de simulación. Es LA prueba de determinismo.
   * OLA2-MD · v2 por componentes (state-hash.ts): cubre TODO el estado vivo que decide el
   * futuro, incluidos los flujos de RNG con nombre. Nada de proyección ni visibilidad.
   */
  stateHash(): string {
    return this.stateHashBreakdown().hash;
  }

  /** OLA2-MD · desglose por componentes (contrato §13). Los campos los nombra stateHashInput(). */
  stateHashBreakdown(): StateHashBreakdown {
    return computeStateHash(this.stateHashInput(), { skipKeys: STATE_HASH_SKIP });
  }

  /**
   * Estado vivo por componente. Regla: todo campo mutable de la simulación entra aquí (los
   * objetos se serializan ENTEROS con canonicalize, así que un campo nuevo de Vehicle,
   * proyectil, mina o modo entra solo). Sólo se omite `spec` (configuración inmutable que
   * ya viaja en la cabecera). `effects`, `effectQueue`, `interference` y `botRefs` están
   * vacíos hasta que MC/MA los rellenen en su fase.
   */
  private stateHashInput() {
    const poses = this.poses();
    // Huella del solver (ERR-ENG-04): cuerpos despiertos + pares de contacto.
    const solver = this.physics.solverFingerprint();
    return {
      tick: this.tick,
      rng: this.rng.getState(),
      allocator: { nextSeq: this.entitySeq, ownCounters: {}, contactCounters: {} },
      solver: [solver.awakeBodies, solver.contactPairs],
      vehicles: this.vehicles.map((v) => ({ pose: poses.get(v.id) ?? null, state: v })),
      projectiles: this.projectiles,
      deployables: this.mines,
      effects: [],
      effectQueue: [],
      interference: [],
      destructibles: this.destructibleHp,
      // Colas de entrega hacia los bots: radio en vuelo, búferes de sonido y eventos
      // privados aún no entregados (deciden la próxima observación).
      radioQueue: {
        radio: this.radioQueue,
        sounds: this.sounds,
        observedSounds: this.observedSounds,
        pendingEvents: this.pendingEvents,
      },
      pendingCommands: this.pendingLatencyCommands,
      botRefs: {},
      mode: {
        state: this.mode,
        objectives: this.mode.objectives(),
        teamKills: this.teamKills,
        // `undefined` sin sistemas: se omite y el hash es el de siempre.
        systems: this.systems?.battle,
      },
    };
  }

  private finish(winner: string | "draw"): void {
    this.finished = true;
    // Snapshot FINAL garantizado: si la batalla acaba en un tick que no toca snapshot
    // (cadencia de 3), el último que veía un espectador o el reproductor era anterior
    // al golpe decisivo y su marcador no coincidía con el resultado (destapado al
    // cambiar las trayectorias con el perímetro de UX-07). Los snapshots no entran en
    // el hash de estado: no altera el determinismo.
    if (this.lastSnapshotTick !== this.tick) this.recordSnapshot(this.internalFrame(this.poses()));
    // Salvaguarda técnica (ADR-022): sin resultado deportivo y con el motivo explícito.
    const technical = winner === TECHNICAL_LIMIT;
    const faulted = winner === RECORDING_FAULT;
    if (technical) {
      this.recordPublicEvent({ tick: this.tick, kind: "technical_limit", score: { ...this.mode.score } });
    }
    // OLA2-MD · checkpoint FINAL garantizado (desglose por componentes del estado final).
    const finalHash = this.stateHashBreakdown();
    if (this.lastCheckpointTick !== this.tick) {
      this.recordCheckpoint({ tick: this.tick, hash: finalHash.hash, components: finalHash.components });
    }
    this.result = {
      battleId: this.config.battleId,
      winner: technical || faulted ? null : winner,
      ...(technical ? { endReason: "technical_limit" as const } : {}),
      ticks: this.tick,
      score: { ...this.mode.score },
      finalStateHash: finalHash.hash,
      disqualified: this.vehicles.filter((v) => v.disqualified).map((v) => v.id),
      versions: {
        engine: this.config.reproduceEngine ?? deps.engine.version,
        physics: `${deps.physics.package}@${deps.physics.version}`,
        rules: this.config.ruleset.rulesetId,
        protocol: deps.protocol,
      },
    };
  }

  /** Corre hasta el final o hasta maxTicks. Devuelve el resultado. */
  run(maxTicks = 100000): BattleResult {
    while (!this.finished && this.tick < maxTicks) this.step();
    if (!this.finished) this.finish("draw");
    return this.result!;
  }

  getResult(): BattleResult | null {
    return this.result;
  }

  isFinished(): boolean {
    return this.finished;
  }

  /**
   * Frame INTERNO del estado actual, on-demand: lo mismo que se guarda periódicamente en
   * `this.snapshots`. Sólo para proyectarlo (inspector, tests); nunca se publica tal cual.
   */
  getInternalFrame(): any {
    return this.internalFrame(this.poses());
  }

  /** Observación de un bot concreto: la usan el servidor de protocolo (E5) y los tests. */
  observationFor(vehicleId: string): any {
    // OLA2-MD · GUARDA (review MD P2): los raycasts de Rapier fuera del bucle (y el step
    // dt=0 de syncQueries tras un alta/baja de cuerpo) alteran contactos/sueño y por tanto
    // la física posterior. En una batalla GRABADA (oficial) eso rompería verify(), así que
    // no se admite. Residual: batallas sin recordReplay (tests, spectator) no son verificables.
    if (this.config.recordReplay) {
      throw new Error(
        "observationFor() no se puede llamar fuera del bucle en una batalla grabada (recordReplay): altera la física y rompe verify()",
      );
    }
    const v = this.vehicles.find((x) => x.id === vehicleId);
    if (!v) throw new Error(`Vehículo desconocido: ${vehicleId}`);
    const blocked = this.systems?.blockedOf(v);
    const poses = this.poses();
    // OLA2-MD · COPIA del flujo de sensores: una observación pedida fuera del bucle no
    // avanza el RNG de la simulación (cierra R1). Ver residual en el informe MD.
    const sensors = this.rng.stream("sensors").clone();
    const obs: any = buildObservation(
      v,
      this.tick,
      {
        // Mismo búfer de sonidos que sirve el bucle de decisión (ERR-ENG-01): las dos rutas
        // de observación leen EXACTAMENTE el mismo conjunto para el mismo tick.
        vehicles: this.vehicles,
        poses,
        physics: this.physics,
        sounds: this.observedSounds,
        mines: this.mines.map((m) => ({ id: m.id, position: m.position, team: m.team, detectable: m.detectable })),
        ...(blocked ? { systems: { blocked } } : {}),
      },
      this.radioQueue,
      this.mode.score,
      this.mode.objectives(),
      sensors,
    );
    // Consultar no entrega: las respuestas pendientes siguen esperando al bucle.
    if (this.systems) {
      const sensing = this.systems.sense(this.tick, poses, this.field());
      obs.systems = this.systems.observe(v, sensing, blocked!, this.physics, () => sensors.next());
    }
    return obs;
  }

  getVehicle(id: string): Vehicle | undefined {
    return this.vehicles.find((v) => v.id === id);
  }

  getVehicles(): Vehicle[] {
    return this.vehicles;
  }

  getPhysics(): PhysicsWorld {
    return this.physics;
  }

  getMines(): Mine[] {
    return this.mines;
  }

  free(): void {
    this.physics.free();
  }
}

/** OLA2-MD · configuración inmutable (ya en la cabecera del replay): fuera del hash. */
const STATE_HASH_SKIP: ReadonlySet<string> = new Set(["spec"]);
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
