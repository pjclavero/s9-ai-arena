/**
 * Bloques 26 y 27 · Sistemas de vehículo dentro del tick: energía por prioridades, calor, existencias, masa y monturas.
 *
 * Aquí sólo se CONECTA: el reparto es de `tick.ts`, la carga de `cargo.ts` y lo que ve y pide el bot de `bot-adapter.ts`
 * (packages/vehicle-systems). Lo crea `Battle` sólo si la batalla trae `systems`; sin ese campo nada de esto existe.
 *
 * Dónde vive el estado (todo entra en el hash):
 *  - por vehículo, en `Vehicle.systems`;
 *  - de la batalla entera, en `BattleSystems.battle` (inventario y operaciones pendientes), dentro del componente `mode`.
 * Lo demás de esta clase es configuración inmutable o dura un solo tick.
 *
 * Orden de llamadas en un tick: sense y observe → orders → supply → turnMounts → (física y disparos) → close → respawn.
 */
import type { BattleSystemsInput } from "../../../../packages/vehicle-systems/battle-input.js";
import {
  botSelf,
  botSystems,
  judgeOrders,
  nextAims,
  type BotSelf,
  type PartRuntime,
} from "../../../../packages/vehicle-systems/bot-adapter.js";
import {
  ammoLeft,
  massesOf,
  queueDamage,
  stepCargo,
  type VehicleMass,
} from "../../../../packages/vehicle-systems/cargo.js";
import type { VehicleConfig, VehicleZone } from "../../../../packages/vehicle-systems/catalog.js";
import {
  mountHeading,
  mountedParts,
  ownComponents,
  stepMount,
  type AimTarget,
  type HandlingOrder,
  type MountState,
  type MountedPart,
  type OrderResult,
} from "../../../../packages/vehicle-systems/control.js";
import {
  activeOrdersOf,
  createHandling,
  repairLeftOf,
  type HandlingInput,
  type HandlingState,
  type HandlingStop,
} from "../../../../packages/vehicle-systems/handling.js";
import { inZone, obstructionsOf } from "../../../../packages/vehicle-systems/load.js";
import { readSignals, signatureOf, type SignalSource } from "../../../../packages/vehicle-systems/perception.js";
import {
  applyInventoryTick,
  createInventory,
  vehicleHolder,
  type InventoryRules,
} from "../../../../packages/vehicle-systems/inventory.js";
import {
  createBattleSystems,
  createSystems,
  euToQuanta,
  MAX_LOAD_PERMILLE,
  normalizeParams,
  numberEngineOps,
  QUANTA_PER_EU,
  stepSystems,
  systemsParamsOf,
  type BattleSystemsState,
  type EngineOp,
  type SystemsTickInput,
  type VehicleSystemsParams,
  type VehicleSystemsState,
} from "../../../../packages/vehicle-systems/tick.js";
import {
  driveEffect,
  driveOrder,
  massLayout,
  motionReading,
  PLAIN_GROUND,
  surfaceAt,
  WHOLE_DRIVE,
  type DriveHealth,
  type DriveOrder,
  type MassLayout,
  type SurfaceEffect,
} from "../../../../packages/vehicle-systems/motion.js";
import { mgToKg } from "../../../../packages/vehicle-systems/units.js";
import { findChassis, findComponent } from "../../../../packages/vehicle-systems/validate.js";
import { splitVersioned } from "../../../../packages/module-catalog/types.js";
import { performanceOf, stateFromHealth } from "../../../../packages/game-rules/index.js";
import { normalizeAngle } from "../../../../packages/game-rules/damage-contract.js";
import type { EngineDamageRecord } from "./damage.js";
import { clamp, type PhysicsWorld, type Vec2 } from "./physics.js";
import type { ModuleRuntime, ModuleSpec, Vehicle } from "./vehicle.js";

/** Estado propio de un vehículo con sistemas. Entra entero en el hash, dentro del vehículo. */
export interface VehicleSystemsRuntime {
  /** Energía, calor y restos de combustible. */
  energy: VehicleSystemsState;
  /** Ranuras sin servicio en el último reparto: sin energía, sobrecalentadas o sin combustible. En orden. */
  unpowered: string[];
  /** Masa de verdad, con lo que queda dentro. */
  massMg: number;
  /** Dónde está esa masa: centro, inercia y cuánto cuesta girar. */
  layout: Omit<MassLayout, "massKg">;
  /** Combustible que gastó la marcha en el último tick. */
  burnedUnits: number;
  /** Último objetivo de cada montura y cuánto ha girado respecto a su ranura, por id de instancia. */
  aims: Record<string, AimTarget>;
  offsets: Record<string, number>;
  /** Respuestas que el bot aún no ha recibido. */
  orderResults: OrderResult[];
  /** Reparación o carga propia en marcha, y lo ya reparado en la batalla. */
  handling: HandlingState;
  /** Un impacto de este tick ha alcanzado al vehículo mientras reparaba: la para en el siguiente. */
  repairHit: boolean;
  /** Radios, por id, que han emitido desde la última observación. En orden. */
  transmitting: string[];
}

/** Disparo o mina que se intenta este tick. */
interface Action {
  slot: string;
  id: string;
  costQ: number;
  /** Recurso (sin versión) y ficha de la munición; una mina lleva la carga en su propia pieza. */
  ammo: { source: string; spec: ModuleSpec } | null;
}

interface Car {
  readonly v: Vehicle & { systems: VehicleSystemsRuntime };
  readonly config: VehicleConfig;
  readonly params: VehicleSystemsParams;
  readonly idAt: ReadonlyMap<string, string>;
  readonly slotOf: ReadonlyMap<string, string>;
  /** Munición que admite cada arma, por ranura: recurso y ficha, en orden de recurso. */
  readonly ammoAt: ReadonlyMap<string, readonly { source: string; spec: ModuleSpec }[]>;
  /** Montura que apunta cada arma, por ranura. */
  readonly mountAt: ReadonlyMap<string, string>;
  /** Zona de cada ranura. */
  readonly zoneAt: ReadonlyMap<string, VehicleZone>;
  readonly hasKit: boolean;
  /** Parte fija de las piezas propias, leída de sus fichas una sola vez. */
  readonly fixedParts: readonly MountedPart[];
  /** Ranura de cada parte de la movilidad; `null` si una sola pieza lo hace todo. */
  readonly driveAt: Readonly<Record<keyof DriveHealth, string>> | null;
  /** Fichas de montura ya calculadas para la carga `key`. */
  readonly fixedMounts: { key: string | null; list: (readonly [string, MountState])[] };
}

/** Lo que hay en el campo para quien lo pueda captar. */
export interface FieldView {
  projectiles: readonly {
    id: string;
    ownerId: string;
    team: string;
    position: Vec2;
    velocity: Vec2;
    ammoRef?: string;
  }[];
  mines: readonly { id: string; ownerId: string; team: string; position: Vec2; detectable: boolean }[];
  sounds: readonly {
    position: Vec2;
    kind: "gunshot" | "engine" | "explosion";
    intensity: number;
    ownerId?: string;
  }[];
}

/** Una ronda de observaciones: cada ficha y cada firma se calculan una vez para todos. No es estado. */
export interface Sensing {
  tick: number;
  selves: ReadonlyMap<string, BotSelf>;
  sources: readonly SignalSource[];
}

/** Lo que dura un tick: de `supply` a `close`. No es estado. */
interface Turn {
  before: VehicleSystemsState;
  input: SystemsTickInput;
  /** Lo que se intenta, por ranura, y lo que de eso tiene su energía y aún no ha salido. */
  wanted: ReadonlyMap<string, Action>;
  actions: Map<string, Action>;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Por debajo de esto un cuerpo está parado: la física nunca llega a cero exacto. */
const STOPPED = 1e-3;
interface Pose {
  position: Vec2;
  heading: number;
  velocity: Vec2;
  angularVelocity: number;
}
const isStopped = (pose: Pose): boolean =>
  Math.hypot(pose.velocity.x, pose.velocity.y) < STOPPED && Math.abs(pose.angularVelocity) < STOPPED;
/** Ruidos y minas no tienen ficha: se notan lo normal, el alcance entero del sensor, como en la batalla clásica. */
const NORMAL = 1;
const STILL = { x: 0, y: 0 };

export class BattleSystems {
  /** Inventario de todos y operaciones pendientes: estado, va en el hash. */
  battle: BattleSystemsState;
  private readonly rules: InventoryRules;
  private readonly cars = new Map<string, Car>();
  private readonly terrains: ReadonlyMap<string, SurfaceEffect>;
  private readonly turns = new Map<string, Turn>();
  private shots: { vehicle: string; source: string; units: number }[] = [];
  private impacts: { vehicleId: string; component: string; integrityBefore: number; integrityAfter: number }[] = [];
  private engineOps: EngineOp[] = [];
  /** Peticiones y cancelaciones de este tick: de `orders` a `supply`. */
  private requests = new Map<string, HandlingOrder[]>();
  private cancelled = new Set<string>();

  /** `vehicles`, en el orden estable de la batalla. Les pone `systems`. */
  constructor(
    private readonly input: BattleSystemsInput,
    seed: string,
    vehicles: readonly Vehicle[],
  ) {
    const { catalog } = input;
    this.rules = { resources: catalog.resources, seed };
    this.terrains = new Map((catalog.terrains ?? []).map((t) => [`${t.id}@${t.version}`, t]));
    const configOf = (v: Vehicle) => input.vehicles.find((x) => x.botId === v.botId)!.config;
    const inventory = createInventory(
      this.rules,
      vehicles.map((v) => vehicleHolder(catalog, configOf(v), v.id)),
    );
    this.battle = createBattleSystems(inventory)!;
    const masses = massesOf(this.rules, inventory);
    for (const v of vehicles) {
      const config = configOf(v);
      const params = normalizeParams(systemsParamsOf(config, catalog));
      v.systems = { ...this.fresh(params), massMg: 0, layout: { center: { x: 0, y: 0 }, inertia: 0, turnFactor: 1 } };
      const car: Car = {
        v: v as Car["v"],
        config,
        params,
        idAt: new Map(config.modules.map((m) => [m.slot, m.instanceId])),
        slotOf: new Map(config.modules.map((m) => [m.instanceId, m.slot])),
        ammoAt: new Map(v.modulesOf("weapon").map((w) => [w.spec.slot, this.ammoFor(w.spec)])),
        mountAt: new Map(config.modules.map((m) => [m.slot, m.linkedTo ?? m.instanceId])),
        zoneAt: new Map(this.chassisOf(config).slots.map((x) => [x.id, x.zone])),
        hasKit: config.modules.some((m) => findComponent(catalog, m.moduleId)!.repairKit !== undefined),
        fixedParts: mountedParts(config, catalog),
        driveAt: this.drivePartsOf(config),
        fixedMounts: { key: null, list: [] },
      };
      this.cars.set(v.id, car);
      this.setMass(car, masses.get(v.id)!);
      this.mirrorEnergy(car);
    }
  }

  private chassisOf(config: VehicleConfig) {
    return findChassis(this.input.catalog, config.chassis)!;
  }

  private drivePartsOf(config: VehicleConfig): Car["driveAt"] {
    const parts = config.modules.flatMap((m) => {
      const role = findComponent(this.input.catalog, m.moduleId)!.driveRole;
      return role ? [[role, m.slot] as const] : [];
    });
    return parts.length === 0 ? null : (Object.fromEntries(parts) as Record<keyof DriveHealth, string>);
  }

  /** Masa y reparto de ahora. Devuelve si han cambiado: mover carga dentro cambia el reparto y no el total. */
  private setMass({ v, config }: Car, { zones, totalMg }: VehicleMass): boolean {
    const { massKg: _total, ...layout } = massLayout(zones, this.chassisOf(config).zones, v.spec.radiusM);
    const old = v.systems;
    const same =
      old.massMg === totalMg &&
      old.layout.inertia === layout.inertia &&
      old.layout.center.x === layout.center.x &&
      old.layout.center.y === layout.center.y;
    v.systems.massMg = totalMg;
    v.systems.layout = layout;
    return !same;
  }

  /** Lleva a la física la masa y el reparto de todos. Al crear la batalla, cuando los cuerpos ya existen. */
  settle(physics: PhysicsWorld): void {
    for (const { v } of this.cars.values()) physics.setVehicleMass(v.id, mgToKg(v.systems.massMg), v.systems.layout);
  }

  private fresh(params: VehicleSystemsParams): Omit<VehicleSystemsRuntime, "massMg" | "layout"> {
    return {
      energy: createSystems(params)!,
      unpowered: [],
      burnedUnits: 0,
      aims: {},
      offsets: {},
      orderResults: [],
      handling: createHandling(),
      repairHit: false,
      transmitting: [],
    };
  }

  /** Fichas de munición (daño y explosión) de los recursos que admite un arma. */
  private ammoFor(weapon: ModuleSpec): { source: string; spec: ModuleSpec }[] {
    const accepts = weapon.acceptsAmmo ?? [];
    return this.input.catalog.resources
      .filter((r) => r.ammoRef !== undefined && accepts.includes(splitVersioned(r.ammoRef).base))
      .sort((a, b) => byText(a.id, b.id))
      .map((r) => {
        const def = findComponent(this.input.catalog, r.ammoRef!)!;
        const spec: ModuleSpec = {
          slot: "",
          moduleId: r.ammoRef!,
          category: "ammo",
          hp: 1,
          massKg: 0,
          costCredits: 0,
          damageMultiplier: def.damageMultiplier,
          explosionRadiusM: def.explosionRadiusM,
          penetration: def.penetration,
        };
        return { source: r.id, spec };
      });
  }

  /** `energyEU` deja de ser una cuenta: sólo enseña la suma de las baterías. */
  private mirrorEnergy({ v }: Car): void {
    v.energyEU = v.systems.energy.batteries.reduce((n, b) => n + b.storedQ, 0) / QUANTA_PER_EU;
  }

  // ─────────────────────────────────── observe y orders ───────────────────────────────────

  private holderOf(v: Vehicle) {
    return this.battle.inventory.holders.find((h) => h.id === v.id)!;
  }
  /** Qué estorba la carga exterior que lleva ahora. */
  private obstructions({ v, config }: Car) {
    return obstructionsOf(this.chassisOf(config), this.holderOf(v));
  }

  private selfOf(car: Car, pose: Pose, tick: number): BotSelf {
    const { v, config, params } = car;
    const { handling } = v.systems;
    const parts: Record<string, PartRuntime> = {};
    for (const [slot, id] of car.idAt) {
      const m = v.modules.get(slot)!;
      const wait = Math.max(m.cooldownUntilTick, m.offline ? m.reactivateAtTick : 0) - tick;
      parts[id] = {
        enabled: !m.offline,
        state: v.stateOf(slot),
        integrity: m.hp / m.spec.hp,
        readyInTicks: Math.max(0, wait),
        offsetRad: v.systems.offsets[id] ?? 0,
        ...(car.hasKit ? { repairLeft: repairLeftOf(this.input.catalog, config, handling, id, m.spec.hp) } : {}),
      };
    }
    const runtime = {
      alive: v.alive,
      position: pose.position,
      headingRad: pose.heading,
      stopped: isStopped(pose),
      hullIntegrity: v.hullHp / v.spec.hullHp,
      energy: {
        storedEU: v.energyEU,
        capacityEU: params.batteries.reduce((n, b) => n + b.capacityQ, 0) / QUANTA_PER_EU,
      },
      activeOrders: activeOrdersOf(handling, this.battle.inventory, tick),
      motion: { ...motionReading(pose.velocity, pose.heading), fuelUnits: v.systems.burnedUnits },
      parts,
    };
    return botSelf(config, this.input.catalog, this.battle.inventory, v.id, runtime, car.fixedParts);
  }

  /** Prepara una ronda de observaciones. Se llama una vez por ciclo, antes de la primera. */
  sense(tick: number, poses: ReadonlyMap<string, any>, field: FieldView): Sensing {
    const { catalog } = this.input;
    const selves = new Map<string, BotSelf>();
    const sources: SignalSource[] = [];
    for (const car of this.cars.values()) {
      const { v, config, params } = car;
      const pose = poses.get(v.id)!;
      const self = this.selfOf(car, pose, tick);
      selves.set(v.id, self);
      if (!v.alive) continue;
      const heatPermille: Record<string, number> = {};
      v.systems.energy.components.forEach((c) => {
        const heat = params.components.find((x) => x.id === c.id)?.heat;
        if (heat) heatPermille[c.id] = Math.min(1000, Math.round((1000 * c.heatMilli) / heat.shutdownMilli));
      });
      const signature = signatureOf(config.chassis, self.components, catalog, {
        heatPermille,
        transmitting: v.systems.transmitting,
      });
      const { position, velocity } = pose;
      sources.push({ id: v.id, kind: "vehicle", ownerId: v.id, team: v.team, position, velocity, signature });
    }
    for (const { id, ownerId, team, position, velocity, ammoRef } of field.projectiles) {
      const signature = (ammoRef && findComponent(catalog, ammoRef)?.signature) || {};
      sources.push({ id, kind: "projectile", ownerId, team, position, velocity, signature });
    }
    for (const { id, ownerId, team, position, detectable } of field.mines) {
      if (!detectable) continue;
      const signature = { proximity: NORMAL };
      sources.push({ id, kind: "mine", ownerId, team, position, velocity: STILL, signature });
    }
    field.sounds.forEach(({ kind, position, intensity, ownerId = null }, i) => {
      // Dos explosiones son dos cosas; un motor que suena tres ticks seguidos, una.
      const id = kind === "explosion" || ownerId === null ? `${kind}_${i}` : ownerId;
      const signature = { acoustic: NORMAL * intensity };
      sources.push({ id, kind, ownerId, team: null, position, velocity: STILL, signature });
    });
    return { tick, selves, sources };
  }

  /** ¿Tapa la carga exterior a esa ranura en esa dirección, respecto al morro? */
  blockedOf(v: Vehicle): (slot: string, bearingRad: number) => boolean {
    const { blockedSensors } = this.obstructions(this.cars.get(v.id)!);
    return (slot, bearing) => blockedSensors.some((b) => b.slot === slot && inZone(b.zone, bearing));
  }

  /** Bloque `systems` de la observación. No cambia nada: entregar las respuestas lo confirma `delivered`. */
  observe(
    v: Vehicle,
    { tick, selves, sources }: Sensing,
    blocked: (slot: string, bearingRad: number) => boolean,
    physics: PhysicsWorld,
    roll: () => number,
  ): unknown {
    const car = this.cars.get(v.id)!;
    const self = selves.get(v.id)!;
    const readings = !v.alive
      ? []
      : readSignals({
          observer: {
            id: v.id,
            chassis: car.config.chassis,
            position: self.position,
            headingRad: self.headingRad,
            components: self.components,
          },
          catalog: this.input.catalog,
          sources,
          blocked,
          lineOfSight: (from, to) => physics.hasLineOfSight(from, to, v.id),
          roll,
        });
    return botSystems(tick, self, car.v.systems.orderResults, readings);
  }
  /** Todos han observado ya: lo que emitan desde ahora cuenta para la ronda siguiente. */
  sensed(): void {
    for (const { v } of this.cars.values()) v.systems.transmitting = [];
  }
  /** Ha emitido por la radio de esa ranura. */
  transmitted(v: Vehicle, slot: string): void {
    const { v: own, idAt } = this.cars.get(v.id)!;
    own.systems.transmitting = [...new Set([...own.systems.transmitting, idAt.get(slot)!])].sort(byText);
  }
  delivered(v: Vehicle): void {
    this.cars.get(v.id)!.v.systems.orderResults = [];
  }

  /** Órdenes nuevas del bot. El mando clásico `turret` apunta la montura de la primera arma; un `aim` del mismo ciclo gana. */
  orders(v: Vehicle, cmd: any, pose: any, tick: number): void {
    const car = this.cars.get(v.id)!;
    const s = car.v.systems;
    if (cmd.turret && v.lastTurretTarget !== null) {
      const slot = this.mainSlot(car);
      const mount = slot === undefined ? undefined : car.mountAt.get(slot);
      if (mount) s.aims = { ...s.aims, [mount]: { mode: "angle", angleRad: v.lastTurretTarget, frame: "world" } };
    }
    if (cmd.orders === undefined) return;
    const { results, accepted, requests } = judgeOrders(cmd.orders, this.selfOf(car, pose, tick), tick);
    s.orderResults = [...s.orderResults, ...results];
    s.aims = nextAims(s.aims, accepted);
    if (requests.length > 0) this.requests.set(v.id, requests);
    const { open } = s.handling;
    if (open && accepted.some((o) => o.action === "cancel" && o.cancelOrderId === open.orderId)) {
      this.cancelled.add(v.id);
    }
  }

  // ─────────────────────────────────── energy, heat e inventory ───────────────────────────────────

  /** Reparte la energía de cada vehículo y aplica el inventario UNA vez para toda la batalla. Actualiza masas. */
  supply(
    tick: number,
    commands: ReadonlyMap<string, any>,
    poses: ReadonlyMap<string, any>,
    physics: PhysicsWorld,
  ): void {
    const wanted = new Map(
      [...this.cars.values()].map((car) => [car.v.id, this.wanted(car, commands.get(car.v.id), tick)]),
    );
    const handlings = new Map(
      [...this.cars.values()].map((car) => [car.v.id, this.handlingOf(car, poses.get(car.v.id))]),
    );
    const { battle, masses, engineRejected, handling } = stepCargo(this.rules, this.battle, tick, {
      handling: { catalog: this.input.catalog, vehicles: handlings },
      spend: (id, sourceUnits) =>
        this.share(this.cars.get(id)!, wanted.get(id)!, sourceUnits, this.surfaceOf(poses.get(id))),
    });
    if (engineRejected.length > 0) {
      throw new Error(`sistemas de vehículo: el inventario rechazó ${JSON.stringify(engineRejected)}`);
    }
    this.battle = battle;
    this.requests.clear();
    this.cancelled.clear();
    for (const car of this.cars.values()) {
      const { state, healed, results } = handling.get(car.v.id)!;
      const s = car.v.systems;
      s.handling = state;
      s.repairHit = false;
      if (results.length > 0) s.orderResults = [...s.orderResults, ...results];
      if (healed) {
        const m = car.v.modules.get(car.slotOf.get(healed.component)!)!;
        m.hp = Math.min(m.spec.hp, m.hp + healed.hp);
      }
      const mass = masses.get(car.v.id);
      if (!mass || !this.setMass(car, mass)) continue;
      physics.setVehicleMass(car.v.id, mgToKg(mass.totalMg), car.v.systems.layout);
    }
  }

  private handlingOf(car: Car, pose: Pose): HandlingInput {
    const { v, config, slotOf } = car;
    return {
      config,
      state: v.systems.handling,
      requests: this.requests.get(v.id) ?? [],
      stop: this.stopOf(car, pose),
      part: (id) => {
        const m = v.modules.get(slotOf.get(id) ?? "");
        return m && { hp: m.hp, hpMax: m.spec.hp };
      },
    };
  }

  /** Por qué se para este tick lo que tenga abierto. Salvo la cancelación, todo lo demás sólo para una reparación. */
  private stopOf({ v, slotOf }: Car, pose: Pose): HandlingStop | undefined {
    const { open } = v.systems.handling;
    if (!open) return undefined;
    if (open.action === "repair") {
      const slot = slotOf.get(open.component)!;
      const kit = v.modules.get(slot)!;
      if (v.systems.repairHit || kit.hp <= 0) return "interrupted_by_damage";
      if (kit.offline || v.lastMove.throttle !== 0 || v.lastMove.steer !== 0) return "cancelled";
      if (!isStopped(pose)) return "not_stopped";
      // Un descalificado sigue en el campo, pero ya no alimenta nada.
      if (v.disqualified || v.systems.unpowered.includes(slot)) return "component_inactive";
    }
    return this.cancelled.has(v.id) ? "cancelled" : undefined;
  }

  // ─────────────────────────────────── marcha y terreno ───────────────────────────────────

  private surfaceOf(pose: { position: Vec2 } | undefined): SurfaceEffect {
    return pose && this.input.terrain ? surfaceAt(this.input.terrain, this.terrains, pose.position) : PLAIN_GROUND;
  }

  /** Con qué mando y límites se mueve este tick: piezas, masa, reparto y terreno. `null` = no se mueve. */
  drive(v: Vehicle, pose: any): (DriveOrder & { noise: number }) | null {
    const { driveAt, v: own } = this.cars.get(v.id)!;
    let rated = null;
    let effect: ReturnType<typeof driveEffect> = WHOLE_DRIVE;
    if (!driveAt) rated = v.movementCaps();
    else {
      const perf = (role: keyof DriveHealth) => v.performanceOf(driveAt[role]);
      effect = driveEffect({
        left: perf("left"),
        right: perf("right"),
        engine: perf("engine"),
        steering: perf("steering"),
        transmission: perf("transmission"),
      });
      const { spec } = v.modules.get(driveAt.engine)!;
      const f = v.massFactor(spec.ratedLoadKg);
      rated = {
        maxSpeedMs: (spec.maxSpeedMs ?? 0) * f,
        accelerationMs2: (spec.accelerationMs2 ?? 0) * f,
        turnRateRads: (spec.turnRateRads ?? 0) * f,
      };
    }
    if (!rated || !effect) return null;
    const surface = this.surfaceOf(pose);
    const order = driveOrder(v.lastMove, rated, effect, surface, own.systems.layout.turnFactor);
    return { ...order, noise: surface.noisePermille / 1000 };
  }

  /** Disparos y minas que se intentan este tick y no están descartados ya por recarga, avería o falta de munición. */
  private wanted(car: Car, cmd: any, tick: number): Action[] {
    const { v } = car;
    if (!cmd || !v.alive || v.disqualified) return [];
    const fire: unknown[] = Array.isArray(cmd.fire) ? cmd.fire : [];
    const slots = new Set([...fire, cmd.deployMine?.slot].filter((s): s is string => typeof s === "string"));
    const left = new Map(ammoLeft(this.battle, v.id));
    const out: Action[] = [];
    for (const slot of slots) {
      const m = v.modules.get(slot);
      const category = m?.spec.category;
      if (!m || (category !== "weapon" && category !== "mine")) continue;
      if (!this.serviceable(m) || tick < m.cooldownUntilTick) continue;
      let ammo: Action["ammo"] = null;
      if (category === "weapon") {
        ammo = car.ammoAt.get(slot)!.find((a) => (left.get(a.source) ?? 0) > 0) ?? null;
        if (!ammo) continue;
        left.set(ammo.source, left.get(ammo.source)! - 1);
      } else if (m.charges <= 0) continue;
      out.push({ slot, id: car.idAt.get(slot)!, costQ: euToQuanta(m.spec.perActionEU ?? 0), ammo });
    }
    return out;
  }

  /** Encendida por el bot y no rota. No mira si tiene energía: eso es lo que se está repartiendo. */
  private serviceable(m: ModuleRuntime): boolean {
    return m.hp > 0 && !m.offline;
  }

  /** Reparto de un vehículo. Un disparo que no recibe toda su energía se retira y el arma sigue encendida. */
  private share(
    car: Car,
    wanted: readonly Action[],
    sourceUnits: ReadonlyMap<string, number>,
    surface: SurfaceEffect,
  ): ReadonlyMap<string, number> {
    const { v, params } = car;
    const before = v.systems.energy;
    const active = v.alive && !v.disqualified;
    const ids = [...params.components, ...params.batteries, ...params.converters, ...params.burners].map((x) => x.id);
    // Estorbada por la carga exterior, o en reparación: fuera de servicio aunque esté entera y encendida.
    const { open } = v.systems.handling;
    const underRepair = open?.action === "repair" ? open.target : undefined;
    const unusable = new Set(this.obstructions(car).disabledSlots.filter((slot) => v.modules.has(slot)));
    if (underRepair !== undefined) unusable.add(car.slotOf.get(underRepair)!);
    const works = (id: string) => {
      const slot = car.slotOf.get(id)!;
      return active && !unusable.has(slot) && this.serviceable(v.modules.get(slot)!);
    };
    const inoperative = new Set(ids.filter((id) => !works(id)));
    const effort = Math.max(Math.abs(v.lastMove.throttle), Math.abs(v.lastMove.steer));
    const load = Math.min(MAX_LOAD_PERMILLE, Math.round(effort * surface.fuelPermille));
    // Un generador dañado rinde menos, como cualquier otra pieza.
    const outputOf = (id: string) => {
      const m = v.modules.get(car.slotOf.get(id)!)!;
      return Math.round(1000 * performanceOf(stateFromHealth(m.hp / m.spec.hp)));
    };
    const base = {
      inoperative,
      ...(underRepair === undefined ? {} : { underRepair }),
      sourceUnits,
      loadPermille: new Map(params.burners.map((b) => [b.id, load])),
      outputPermille: new Map(params.converters.map((c) => [c.id, outputOf(c.id)])),
    };
    const passive = new Map(params.components.map((c) => [c.id, c.demandQ]));

    let actions = [...wanted];
    for (;;) {
      const input = { ...base, demandQ: new Map(actions.map((a) => [a.id, passive.get(a.id)! + a.costQ])) };
      const { state, report } = stepSystems(before, params, input);
      const fed = actions.filter((a) => a.costQ === 0 || report.grantedQ.get(a.id)! > 0);
      if (fed.length < actions.length) {
        actions = fed;
        continue;
      }
      const bySlot = (list: readonly Action[]) => new Map(list.map((a) => [a.slot, a]));
      this.turns.set(v.id, { before, input, wanted: bySlot(wanted), actions: bySlot(actions) });
      const off = new Set(unusable);
      for (const c of params.components) {
        // El calor con el que empezó el tick: el que deja un disparo cuenta en el siguiente y no anula ese mismo disparo.
        const hot = before.components.find((x) => x.id === c.id)!.overheated;
        const starved = (input.demandQ.get(c.id) ?? c.demandQ) > 0 && report.grantedQ.get(c.id) === 0;
        if (!inoperative.has(c.id) && (hot || starved)) off.add(car.slotOf.get(c.id)!);
      }
      for (const b of params.burners) {
        if (!inoperative.has(b.id) && !report.running.has(b.id)) off.add(car.slotOf.get(b.id)!);
      }
      v.systems.unpowered = [...off].sort(byText);
      v.systems.energy = state;
      v.systems.burnedUnits = report.burnedUnits;
      this.mirrorEnergy(car);
      return report.sourceUnitsUsed;
    }
  }

  // ─────────────────────────────────── monturas y disparo ───────────────────────────────────

  private mainSlot(car: Car): string | undefined {
    const weapons = car.v.modulesOf("weapon").map((w) => w.spec.slot);
    return weapons.sort(byText)[0];
  }

  /** Salida con la torreta ya girada (despliegue): la primera montura empieza ahí, dentro de su arco. */
  placed(v: Vehicle): void {
    const car = this.cars.get(v.id)!;
    const slot = this.mainSlot(car);
    const id = slot === undefined ? undefined : car.mountAt.get(slot);
    const mount = id === undefined ? undefined : this.mounts(car).get(id);
    if (!mount) return;
    const half = mount.turretArcRad / 2;
    const offset = clamp(normalizeAngle(v.turretHeading - mountHeading(mount, v.heading)), -half, half);
    if (offset !== 0) car.v.systems.offsets = { [id!]: offset };
  }

  /**
   * Montura con el arco de ahora mismo: la carga exterior que lleve puede estorbarla. La ficha sólo depende de qué
   * recipientes lleva y dónde, que casi nunca cambia: se guarda con esa clave. No es estado, se puede rehacer siempre.
   */
  private mounts({ v, config, fixedMounts }: Car): Map<string, MountState> {
    const holder = this.battle.inventory.holders.find((h) => h.id === v.id)!;
    let key = "";
    for (const c of holder.containers) if (c.portable) key += `${c.id}>${c.portable.carrier};`;
    if (fixedMounts.key !== key) {
      const carried = holder.containers.flatMap((c) =>
        c.portable ? [{ instanceId: c.id, containerRef: c.portable.ref, carrier: c.portable.carrier }] : [],
      );
      fixedMounts.list = ownComponents({ ...config, carried }, this.input.catalog, []).flatMap((c) =>
        c.mount ? [[c.instanceId, c.mount] as const] : [],
      );
      fixedMounts.key = key;
    }
    const { offsets } = v.systems;
    return new Map(fixedMounts.list.map(([id, mount]) => [id, { ...mount, offsetRad: offsets[id] ?? 0 }]));
  }

  private headingOf(car: Car, slot: string, mounts: ReadonlyMap<string, MountState>): number {
    const mount = mounts.get(car.mountAt.get(slot)!);
    return mount ? mountHeading(mount, car.v.heading) : car.v.heading;
  }

  /** Un tick de giro de cada montura hacia su último objetivo. Sin objetivo, acompaña al casco. */
  turnMounts(v: Vehicle): void {
    const car = this.cars.get(v.id)!;
    const s = car.v.systems;
    const mounts = this.mounts(car);
    const offsets = { ...s.offsets };
    for (const [id, mount] of mounts) {
      const aim = Object.hasOwn(s.aims, id) ? s.aims[id] : undefined;
      if (!aim) continue;
      const next = stepMount(mount, aim, v.heading, v.performanceOf(car.slotOf.get(id)!));
      offsets[id] = next.offsetRad;
      mounts.set(id, next);
    }
    s.offsets = offsets;
    const main = this.mainSlot(car);
    v.turretHeading = main === undefined ? v.heading : this.headingOf(car, main, mounts);
  }

  /**
   * El mismo vehículo tal como lo ven las reglas de combate de siempre (`canFire`, `fire`, `canDeployMine`, `deployMine`)
   * para UNA ranura: munición del inventario, energía ya apartada y dirección de la montura de esa arma. Los cambios de
   * munición y energía se quedan aquí; la recarga, que es de la pieza, sí llega al vehículo.
   */
  actingView(v: Vehicle, slot: string): Vehicle {
    const car = this.cars.get(v.id)!;
    const turn = this.turns.get(v.id)!;
    const action = turn.wanted.get(slot);
    const ammo = action?.ammo
      ? [
          {
            spec: action.ammo.spec,
            hp: 1,
            offline: false,
            reactivateAtTick: 0,
            cooldownUntilTick: 0,
            ammo: 1,
            charges: 0,
          },
        ]
      : [];
    const view = Object.create(v) as Vehicle;
    view.energyEU = turn.actions.has(slot) ? Number.POSITIVE_INFINITY : 0;
    view.turretHeading = this.headingOf(car, slot, this.mounts(car));
    view.modulesOf = (category) => (category === "ammo" ? ammo : v.modulesOf(category));
    // El arco ya lo impone el giro de la montura.
    view.mountArcOf = () => Math.PI * 2;
    return view;
  }

  /**
   * La acción de una ranura salió; devuelve la munición que gastó. Lo que no pase por aquí devuelve su energía y su calor al
   * cerrar.
   */
  acted(v: Vehicle, slot: string): string | undefined {
    const turn = this.turns.get(v.id)!;
    const { ammo } = turn.actions.get(slot)!;
    turn.actions.delete(slot);
    if (ammo) this.shots.push({ vehicle: v.id, source: ammo.source, units: 1 });
    return ammo?.spec.moduleId;
  }

  // ─────────────────────────────────── daño, cierre y reaparición ───────────────────────────────────

  /** En qué zona va cada ranura: un impacto sólo alcanza a las piezas de su lado y a las del centro. */
  zonesOf(v: Vehicle): (slot: string) => VehicleZone {
    const { zoneAt } = this.cars.get(v.id)!;
    return (slot) => zoneAt.get(slot)!;
  }

  /** Se llama tras cada daño, con el vehículo ya dañado. */
  damaged(v: Vehicle, r: EngineDamageRecord): void {
    const car = this.cars.get(v.id)!;
    if (r.effective > 0 && car.v.systems.handling.open?.action === "repair") car.v.systems.repairHit = true;
    if (r.moduleSlot !== null) {
      const m = v.modules.get(r.moduleSlot)!;
      const component = car.idAt.get(r.moduleSlot)!;
      const integrityBefore = (m.hp + r.moduleDamage) / m.spec.hp;
      this.impacts.push({ vehicleId: v.id, component, integrityBefore, integrityAfter: m.hp / m.spec.hp });
    }
    // Sin restos en la tanda 1: aún no tienen sitio en el mapa. Lo que llevaba se pierde.
    if (r.killed) this.engineOps.push({ op: "destroy", holder: v.id, wreckId: `wreck_${v.id}`, storagePermille: 0 });
  }

  /** Cierra `damage`: devuelve lo que no se usó y deja anotado lo que el inventario aplicará en el tick siguiente. */
  close(tick: number): void {
    for (const [id, turn] of this.turns) {
      const car = this.cars.get(id)!;
      // Rechazado al final, o sin intentar porque el vehículo cayó antes: no se gasta.
      const unspentQ = new Map([...turn.actions.values()].map((a) => [a.id, a.costQ]));
      if (unspentQ.size === 0) continue;
      const { state } = stepSystems(turn.before, car.params, { ...turn.input, unspentQ });
      car.v.systems.energy = state;
      this.mirrorEnergy(car);
    }
    const { shots, impacts, engineOps: engine } = this;
    this.battle = queueDamage(this.rules, this.battle, tick, { shots, impacts, engine });
    this.turns.clear();
    this.shots = [];
    this.impacts = [];
    this.engineOps = [];
  }

  /**
   * Vehículo que reaparece: sistemas, existencias y masa de salida en el acto, porque el bot puede decidir en el tick
   * siguiente antes de `supply`. Su `destroy` ya está aplicado: entre caer y volver pasa al menos un tick.
   */
  respawned(v: Vehicle, tick: number, physics: PhysicsWorld): void {
    const car = this.cars.get(v.id)!;
    const op: EngineOp = { op: "deploy", holder: vehicleHolder(this.input.catalog, car.config, v.id) };
    const { inventory } = this.battle;
    const { state, results } = applyInventoryTick(this.rules, inventory, tick, numberEngineOps(inventory, [op]));
    if (results[0].ok !== true)
      throw new Error(`sistemas de vehículo: ${v.id} no puede reaparecer (${results[0].code})`);
    this.battle = { ...this.battle, inventory: state };
    car.v.systems = { ...car.v.systems, ...this.fresh(car.params), orderResults: car.v.systems.orderResults };
    this.setMass(car, massesOf(this.rules, state).get(v.id)!);
    physics.setVehicleMass(v.id, mgToKg(car.v.systems.massMg), car.v.systems.layout);
    this.mirrorEnergy(car);
  }
}
