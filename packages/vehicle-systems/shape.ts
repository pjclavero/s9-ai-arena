/**
 * Bloques 26 y 27 · FORMA exacta de lo que llega de fuera: catálogo y configuración. Dueño: equipo H.
 *
 * Se mira ANTES que ninguna regla: tipos, listas, campos desconocidos y topes. Lo que pasa por aquí se puede leer, comparar
 * y sumar sin lanzar; por eso las reglas no llevan red de seguridad. Cada descripción va atada a su tipo: un campo nuevo sin
 * describir no compila.
 *
 * Los topes no son equilibrio: garantizan que toda suma de una configuración legal cabe en un entero exacto.
 */
import {
  DRIVE_ROLES,
  RESOURCE_FAMILIES,
  VEHICLE_ZONES,
  type BatteryDef,
  type CarriedContainerEntry,
  type CarrierSpec,
  type ChassisDef,
  type ChassisZoneDef,
  type ComponentDef,
  type ContainerSpec,
  type ConverterDef,
  type InitialStockEntry,
  type PortableContainerDef,
  type RepairKitDef,
  type ResourceDef,
  type RotatingMountDef,
  type TerrainDef,
  type VehicleCatalog,
  type VehicleConfig,
  type VehicleModuleEntry,
  type VehicleSlotDef,
} from "./catalog.js";
import type { SignalChannel, SignalSignature } from "./control.js";
import type { TerrainArea } from "./battle-input.js";
import type { HeatParams } from "./tick.js";

export interface ShapeIssue {
  code: "malformed" | "invalid_number";
  /** Camino hasta el dato, con puntos: `components.3.massKg`. */
  path: string;
  message: string;
}
type Report = (code: ShapeIssue["code"], path: string, message: string) => void;
type Shape = (v: unknown, path: string, report: Report) => void;
/** Obliga a describir todos los campos de `T`, también los opcionales. */
type Fields<T> = { [K in keyof T]-?: Shape };

export const SHAPE_LIMITS = {
  number: 1e9,
  /** En miligramos tiene que caber en lo que distingue el hash del motor (`STATE_INT_MAX`). */
  massKg: 5e4,
  credits: 1e5,
  volumeMl: 1e8,
  /** Lo más que admite en números enteros el reparto de energía del tick. */
  energyEU: 3e5,
  text: 500,
  /** Entradas de cada lista de una configuración. */
  entries: 64,
  /** Zonas de terreno de una batalla y terrenos de un catálogo. */
  terrains: 64,
} as const;

// ─────────────────────────────────────── Piezas ─────────────────────────────────────────────────

const at = (path: string, key: string | number) => (path === "" ? String(key) : `${path}.${key}`);

const text: Shape = (v, path, report) => {
  if (typeof v !== "string" || v === "" || v.length > SHAPE_LIMITS.text) {
    report("malformed", path, `debe ser un texto de 1 a ${SHAPE_LIMITS.text} caracteres`);
  }
};
/** Con la versión escrita de UNA sola forma: `x@01` y `x@1` serían la misma ficha con dos nombres. */
const versionedRef: Shape = (v, path, report) => {
  text(v, path, report);
  if (typeof v === "string" && !/^[^@]+@[1-9][0-9]{0,8}$/.test(v)) {
    report("malformed", path, "debe ser una referencia con su versión, como radio.short@1");
  }
};
const flag: Shape = (v, path, report) => {
  if (typeof v !== "boolean") report("malformed", path, "debe ser sí o no");
};
const number =
  (max: number = SHAPE_LIMITS.number, min = 0): Shape =>
  (v, path, report) => {
    if (typeof v !== "number" || !(v >= min && v <= max) || (min === 0 && Object.is(v, -0))) {
      report("invalid_number", path, `debe ser un número de ${min} a ${max}`);
    }
  };
/** Cualquier número: que sea una cantidad válida lo decide su regla, con código propio. */
const anyNumber: Shape = (v, path, report) => {
  if (typeof v !== "number") report("malformed", path, "debe ser un número");
};
const oneOf =
  <T extends string>(...values: readonly T[]): Shape =>
  (v, path, report) => {
    if (!values.includes(v as T)) report("malformed", path, `debe ser uno de: ${values.join(", ")}`);
  };
const list =
  (item: Shape, max = Infinity): Shape =>
  (v, path, report) => {
    if (!Array.isArray(v)) return report("malformed", path, "debe ser una lista");
    if (v.length > max) return report("malformed", path, `admite ${max} entradas como mucho`);
    for (let i = 0; i < v.length; i++) item(v[i], at(path, i), report);
  };
const optional =
  (shape: Shape): Shape =>
  (v, path, report) => {
    if (v !== undefined) shape(v, path, report);
  };
const record =
  <T>(fields: Fields<T>): Shape =>
  (v, path, report) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return report("malformed", path, "debe ser una ficha");
    for (const key of Object.keys(v)) {
      if (!Object.hasOwn(fields, key)) report("malformed", at(path, key.slice(0, 40)), "campo desconocido");
    }
    for (const key of Object.keys(fields))
      fields[key as keyof T]((v as Record<string, unknown>)[key], at(path, key), report);
  };

const num = number();
const massKg = number(SHAPE_LIMITS.massKg);
const credits = number(SHAPE_LIMITS.credits);
const volumeMl = number(SHAPE_LIMITS.volumeMl);
const energy = number(SHAPE_LIMITS.energyEU);
const coordinate = number(SHAPE_LIMITS.number, -SHAPE_LIMITS.number);
const point = record<{ x: number; y: number }>({ x: coordinate, y: coordinate });

// ─────────────────────────────────────── Catálogo ───────────────────────────────────────────────

const SECTORS = ["front", "left", "right", "rear"] as const;
const CHANNELS = [
  "lidar",
  "radar",
  "proximity",
  "acoustic",
  "optical",
  "thermal",
  "emissions",
] as const satisfies readonly SignalChannel[];
const COMPONENT_CATEGORIES = [
  "movement",
  "power",
  "sensor",
  "weapon",
  "ammo",
  "mine",
  "armor",
  "radio",
  "utility",
  "mount",
  "storage",
  "repair",
] as const satisfies readonly ComponentDef["category"][];

const signature = record<SignalSignature>({
  lidar: optional(num),
  radar: optional(num),
  proximity: optional(num),
  acoustic: optional(num),
  optical: optional(num),
  thermal: optional(num),
  emissions: optional(num),
});
const container = record<ContainerSpec>({ acceptsResources: list(text), capacityMl: volumeMl, feeds: flag });

const resource = record<ResourceDef>({
  id: text,
  version: num,
  name: text,
  family: oneOf(...RESOURCE_FAMILIES),
  displayUnit: text,
  unitsPerDisplay: num,
  massMgPerUnit: num,
  volumeMlPerUnit: volumeMl,
  cost: record<ResourceDef["cost"]>({ units: num, credits }),
  handling: record<ResourceDef["handling"]>({ units: num, ticks: num }),
  recoverablePermille: num,
  signature: optional(signature),
  ammoRef: optional(versionedRef),
});

const portable = record<PortableContainerDef>({
  id: text,
  version: num,
  name: text,
  massKg,
  costCredits: credits,
  hp: num,
  outerVolumeMl: volumeMl,
  handlingTicks: num,
  container,
  signature: optional(signature),
});

/** Campos de `ModuleDefinition` que comparten chasis y componentes. */
const COMMON = {
  id: text,
  version: num,
  name: text,
  description: optional(text),
  massKg,
  costCredits: credits,
  size: optional(oneOf("S", "M", "L", "XL")),
  maxPerVehicle: optional(num),
  requiresChassis: optional(list(text)),
  hp: optional(num),
  tags: optional(list(text)),
  hullHp: optional(num),
  radiusM: optional(num),
  maxLoadKg: optional(massKg),
  maxSpeedMs: optional(num),
  accelerationMs2: optional(num),
  turnRateRads: optional(num),
  ratedLoadKg: optional(num),
  capacityEU: optional(energy),
  generationEUs: optional(energy),
  sensorType: optional(oneOf(...CHANNELS)),
  rangeM: optional(num),
  fovRad: optional(num),
  rays: optional(num),
  errorM: optional(num),
  damage: optional(num),
  cooldownTicks: optional(num),
  projectileSpeedMs: optional(num),
  spreadRad: optional(num),
  acceptsAmmo: optional(list(text)),
  rounds: optional(num),
  damageMultiplier: optional(num),
  explosionRadiusM: optional(num),
  charges: optional(num),
  triggerRadiusM: optional(num),
  armDelayTicks: optional(num),
  lifetimeTicks: optional(num),
  sector: optional(oneOf(...SECTORS)),
  reduction: optional(num),
  maxMessageBytes: optional(num),
  maxMessagesPerSecond: optional(num),
};

const component = record<ComponentDef>({
  ...COMMON,
  category: oneOf(...COMPONENT_CATEGORIES),
  power: optional(
    record<ComponentDef["power"]>({
      passiveEUs: optional(energy),
      perActionEU: optional(energy),
      minEUs: optional(energy),
      priority: optional(num),
    }),
  ),
  signature: optional(signature),
  container: optional(container),
  carrier: optional(
    record<CarrierSpec>({
      exposure: oneOf("internal", "external"),
      acceptsContainers: list(text),
      maxMassKg: massKg,
      capacityMl: volumeMl,
    }),
  ),
  mount: optional(record<RotatingMountDef>({ turretRateRads: num, turretArcRad: num, maxLinked: num })),
  repairKit: optional(
    record<RepairKitDef>({ resource: text, unitsPerHp: num, ticksPerHp: num, maxPerPartPermille: num }),
  ),
  battery: optional(record<BatteryDef>({ maxChargeEUs: energy, maxDischargeEUs: energy })),
  converter: optional(
    record<ConverterDef>({ source: oneOf("fuel"), resource: text, efficiencyPermille: num, euPerUnit: energy }),
  ),
  heat: optional(record<HeatParams>({ milliPerEU: num, coolMilliPerTick: num, shutdownMilli: num, restartMilli: num })),
  fuelUse: optional(record<ComponentDef["fuelUse"]>({ resource: text, unitsPerSecond: num })),
  driveRole: optional(oneOf(...DRIVE_ROLES)),
  penetration: optional(num),
});

const obstruction: Shape = (v, path, report) => {
  const limitsArc = (v as { kind?: unknown } | null | undefined)?.kind === "limits_arc";
  record<{ kind: string; slot: string; arcRad?: number }>({
    kind: oneOf("blocks_sensor", "limits_arc", "disables"),
    slot: text,
    arcRad: limitsArc ? num : optional(() => report("malformed", at(path, "arcRad"), "sólo lo lleva limits_arc")),
  })(v, path, report);
};

const chassis = record<ChassisDef>({
  ...COMMON,
  category: oneOf("chassis"),
  power: optional(record<ChassisDef["power"]>({ passiveEUs: optional(energy), perActionEU: optional(energy) })),
  hullHp: num,
  radiusM: num,
  structuralMaxMassKg: massKg,
  signature: optional(signature),
  slots: list(
    record<VehicleSlotDef>({
      id: text,
      accepts: list(oneOf(...COMPONENT_CATEGORIES)),
      maxSize: oneOf("S", "M", "L", "XL"),
      sector: optional(oneOf(...SECTORS)),
      mount: optional(record<VehicleSlotDef["mount"]>({ turretRateRads: num, turretArcRad: num })),
      zone: oneOf(...VEHICLE_ZONES),
      positionM: point,
      facingRad: coordinate,
      exposure: oneOf("internal", "external"),
    }),
  ),
  zones: list(
    record<ChassisZoneDef>({
      zone: oneOf(...VEHICLE_ZONES),
      centerM: point,
      externalLoad: optional(
        record<ChassisZoneDef["externalLoad"]>({
          maxMassKg: massKg,
          maxVolumeMl: volumeMl,
          obstructions: list(obstruction),
        }),
      ),
    }),
  ),
});

const catalogShape = record<VehicleCatalog>({
  version: text,
  model: oneOf("classic", "systems"),
  profile: oneOf("trial", "official"),
  chassis: list(chassis),
  components: list(component),
  resources: list(resource),
  containers: list(portable),
  terrains: optional(
    list(
      record<TerrainDef>({
        id: text,
        version: num,
        name: text,
        gripPermille: num,
        dragPermille: num,
        fuelPermille: num,
        noisePermille: num,
      }),
      SHAPE_LIMITS.terrains,
    ),
  ),
});

const terrainShape = list(
  record<TerrainArea>({ terrain: versionedRef, min: point, max: point }),
  SHAPE_LIMITS.terrains,
);

// ─────────────────────────────────────── Configuración ──────────────────────────────────────────

const configShape = record<VehicleConfig>({
  loadoutId: text,
  revision: num,
  name: optional(text),
  catalogVersion: text,
  chassis: versionedRef,
  modules: list(
    record<VehicleModuleEntry>({
      instanceId: text,
      slot: text,
      moduleId: versionedRef,
      ammo: optional(versionedRef),
      linkedTo: optional(text),
    }),
    SHAPE_LIMITS.entries,
  ),
  carried: list(
    record<CarriedContainerEntry>({ instanceId: text, containerRef: versionedRef, carrier: text }),
    SHAPE_LIMITS.entries,
  ),
  // Como mucho una por recipiente, que puede ser pieza montada o bidón.
  stock: list(
    record<InitialStockEntry>({ container: text, resourceRef: versionedRef, units: anyNumber }),
    2 * SHAPE_LIMITS.entries,
  ),
});

const issuesOf = (shape: Shape, v: unknown): ShapeIssue[] => {
  const out: ShapeIssue[] = [];
  shape(v, "", (code, path, message) => out.push({ code, path, message }));
  return out;
};
/** Lista vacía = tiene la forma exacta de un catálogo. */
export const catalogShapeIssues = (v: unknown): ShapeIssue[] => issuesOf(catalogShape, v);
/** Lista vacía = tiene la forma exacta de una configuración. */
export const configShapeIssues = (v: unknown): ShapeIssue[] => issuesOf(configShape, v);
/** Lista vacía = tiene la forma exacta de las zonas de terreno de una batalla. */
export const terrainShapeIssues = (v: unknown): ShapeIssue[] => issuesOf(terrainShape, v);
