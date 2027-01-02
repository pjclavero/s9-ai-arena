/**
 * Bloques 26 y 27 · FICHAS DE CATÁLOGO y configuración de un vehículo. Dueño: equipo H.
 *
 * Amplía lo que ya existe; no lo sustituye: una ficha nueva es un `ModuleDefinition` con bloques OPCIONALES y una
 * configuración nueva es un `LoadoutInput` ampliado. Un loadout clásico se lee con `fromLoadout` y resuelve como hoy.
 * Guía: docs/technical/vehicle-systems.md.
 */
import type { TurretMountDef, Vec2 } from "../module-catalog/contracts/engine-v2.js";
import type {
  ChassisSlot,
  LoadoutInput,
  LoadoutModuleEntry,
  ModuleCategory,
  ModuleDefinition,
  Sector,
} from "../module-catalog/types.js";
import type { SignalChannel, SignalSignature } from "./control.js";
import type { HeatParams } from "./tick.js";
import { assertUnits, type InstanceId, type VersionedRef } from "./units.js";

// ─────────────────────────────────────── Zonas y ranuras ───────────────────────────────────────

/** Dónde está una pieza. Los cuatro sectores del blindaje más el centro. */
export const VEHICLE_ZONES = ["front", "left", "right", "rear", "center"] as const;
export type VehicleZone = Sector | "center";

/** Categorías de ranura: las del catálogo más montura giratoria, almacenamiento y reparación. */
export type SystemCategory = ModuleCategory | "mount" | "storage" | "repair";

export interface VehicleSlotDef extends Omit<ChassisSlot, "accepts"> {
  accepts: SystemCategory[];
  zone: VehicleZone;
  /** Centro de la ranura en ejes del vehículo: +x hacia el morro, +y a la izquierda; (0,0) es el centro del chasis. */
  positionM: Vec2;
  /** Hacia dónde mira respecto al morro. El arco de la montura se mide desde aquí. */
  facingRad: number;
  exposure: "internal" | "external";
}

/**
 * Estorbo de una zona mientras lleve carga exterior. Señala RANURAS del mismo chasis. Al vaciarse la zona, desaparece.
 *  - blocks_sensor: el sensor de la ranura no ve dentro del sector `zone`.
 *  - limits_arc: el arco de giro útil de la ranura baja a `arcRad`.
 *  - disables: la ranura no puede actuar.
 */
export type LoadObstructionDef =
  | { kind: "blocks_sensor"; slot: string }
  | { kind: "limits_arc"; slot: string; arcRad: number }
  | { kind: "disables"; slot: string };

export interface ChassisZoneDef {
  zone: VehicleZone;
  centerM: Vec2;
  /** Ausente = zona no autorizada para llevar carga por fuera. */
  externalLoad?: { maxMassKg: number; maxVolumeMl: number; obstructions: LoadObstructionDef[] };
}

// ─────────────────────────────────────── Recursos y recipientes ─────────────────────────────────

export const RESOURCE_FAMILIES = ["ammo", "fuel", "repair"] as const;
export type ResourceFamily = (typeof RESOURCE_FAMILIES)[number];

/** Recurso físico. La carga de una batería NO es un recurso: es estado del componente y no pesa. */
export interface ResourceDef {
  id: string;
  version: number;
  name: string;
  family: ResourceFamily;
  /** Cómo se enseña: 1 L = 1000 unidades (ml); 1 disparo = 1 unidad. */
  displayUnit: string;
  unitsPerDisplay: number;
  massMgPerUnit: number;
  volumeMlPerUnit: number;
  /** Coste de salida: `credits` por cada `units`. Lo recogido en batalla no cobra créditos. */
  cost: { units: number; credits: number };
  /** Una operación (extraer o ingresar) de `units` tarda `ticks`. Entre dos bots son dos operaciones. */
  handling: { units: number; ticks: number };
  /** Fracción máxima recuperable de los restos. 0 = no se recupera. */
  recoverablePermille: number;
  /** Cuánto se nota por cada canal. */
  signature?: SignalSignature;
  /** Sólo `ammo`: ficha de munición existente, que pone daño y explosión. Aquí no se repiten. */
  ammoRef?: VersionedRef;
}

/** Un recipiente lleva UN recurso a la vez. */
export interface ContainerSpec {
  /** Recursos admitidos, sin versión (`fuel.diesel`). */
  acceptsResources: string[];
  capacityMl: number;
  /** true = alimenta a armas, motor o kit directamente. false = hay que transferir antes. */
  feeds: boolean;
}

/** Bidón o caja que se lleva entera: pesa vacía, ocupa su volumen exterior y es indivisible al moverla. */
export interface PortableContainerDef {
  id: string;
  version: number;
  name: string;
  massKg: number;
  costCredits: number;
  hp: number;
  outerVolumeMl: number;
  /** Una operación (recogerlo o dejarlo). Entre dos bots son dos, como en `ResourceDef.handling`. */
  handlingTicks: number;
  container: ContainerSpec;
  /** Cuánto se nota por cada canal. */
  signature?: SignalSignature;
}

/** Bodega (`internal`) o soporte (`external`): aloja recipientes enteros. Sólo se monta en una ranura de su mismo tipo. */
export interface CarrierSpec {
  exposure: VehicleSlotDef["exposure"];
  /** Recipientes admitidos, sin versión. */
  acceptsContainers: string[];
  maxMassKg: number;
  capacityMl: number;
}

/** Masa y volumen de unas existencias: SIEMPRE derivados, nunca guardados aparte. */
export const contentMassMg = (r: ResourceDef, units: number): number => assertUnits(units, r.id) * r.massMgPerUnit;
export const contentVolumeMl = (r: ResourceDef, units: number): number => assertUnits(units, r.id) * r.volumeMlPerUnit;

// ─────────────────────────────────────── Componentes y chasis ───────────────────────────────────

/** Kit de reparación. Su suministro sale de un recipiente que lo alimente. */
export interface RepairKitDef {
  resource: string;
  unitsPerHp: number;
  ticksPerHp: number;
  /** Tope de vida recuperable por pieza en toda la batalla, sobre su máximo. */
  maxPerPartPermille: number;
}

/** Montura giratoria montable. Sustituye, para lo que se le vincule, a la montura fija de la ranura. */
export interface RotatingMountDef extends TurretMountDef {
  maxLinked: number;
}

/** Batería o acumulador. Lo que guarda (`capacityEU`, ya existente) no es lo que puede dar por segundo. */
export interface BatteryDef {
  maxChargeEUs: number;
  maxDischargeEUs: number;
}

/** Generador que gasta un combustible. Entrega como mucho `generationEUs` y nunca más de lo que gasta. */
export interface ConverterDef {
  source: "fuel";
  resource: string;
  efficiencyPermille: number;
  /** Energía de una unidad mínima del combustible (1 ml). */
  euPerUnit: number;
}

/**
 * Papel de una pieza de movimiento cuando el tren va por partes. Sin papel, la pieza lo hace todo. Con papeles hacen falta
 * los cinco, uno de cada; los números de marcha y el consumo van sólo en `engine`.
 */
export const DRIVE_ROLES = ["left", "right", "engine", "steering", "transmission"] as const;
export type DriveRole = (typeof DRIVE_ROLES)[number];

/** Terreno, en milésimas del suelo normal (1000, 0, 1000, 1000). Dónde está lo dice la batalla, no el catálogo. */
export interface TerrainDef {
  id: string;
  version: number;
  name: string;
  gripPermille: number;
  /** Resistencia añadida. */
  dragPermille: number;
  fuelPermille: number;
  noisePermille: number;
}

/** Ficha de un componente. Los bloques nuevos son opcionales: una ficha `mvp@1` ya es válida. */
export interface ComponentDef extends Omit<ModuleDefinition, "category" | "slots" | "sensorType" | "power"> {
  category: Exclude<SystemCategory, "chassis">;
  sensorType?: SignalChannel;
  /** `minEUs`: por debajo no funciona (ausente = `passiveEUs`). `priority`: 0 es lo primero que se alimenta. */
  power?: ModuleDefinition["power"] & { minEUs?: number; priority?: number };
  signature?: SignalSignature;
  container?: ContainerSpec;
  carrier?: CarrierSpec;
  mount?: RotatingMountDef;
  repairKit?: RepairKitDef;
  battery?: BatteryDef;
  converter?: ConverterDef;
  heat?: HeatParams;
  /** Consumo a pleno rendimiento, en unidades enteras. Ausente = no gasta recurso (como hoy). */
  fuelUse?: { resource: string; unitsPerSecond: number };
  /** Sólo `movement`. */
  driveRole?: DriveRole;
  /** Sólo `ammo`, de 0 a 1: lo que se resta a la reducción del blindaje. */
  penetration?: number;
}

export interface ChassisDef extends Omit<ModuleDefinition, "category" | "slots"> {
  category: "chassis";
  slots: VehicleSlotDef[];
  zones: ChassisZoneDef[];
  /**
   * Masa total máxima, chasis incluido, en TODO momento. `maxLoadKg` (ya existente) es la carga útil de SALIDA:
   * todo menos el chasis.
   */
  structuralMaxMassKg: number;
  /** Lo que se nota del vehículo vacío; se suma a lo de sus piezas y su carga exterior. */
  signature?: SignalSignature;
}

/** `trial` = números de ensayo; nunca vale para competir. */
export type CatalogProfile = "trial" | "official";

/**
 * `classic` = el catálogo de hoy: genera energía sin combustible y no lleva ninguno de los bloques nuevos.
 * `systems` = el nuevo: toda generación gasta combustible. No se mezclan en un mismo catálogo.
 */
export type CatalogModel = "classic" | "systems";

export interface VehicleCatalog {
  version: string;
  model: CatalogModel;
  profile: CatalogProfile;
  chassis: ChassisDef[];
  components: ComponentDef[];
  resources: ResourceDef[];
  containers: PortableContainerDef[];
  /** Ausente = sólo suelo normal. */
  terrains?: TerrainDef[];
}

// ─────────────────────────────────────── Configuración del vehículo ─────────────────────────────

export interface VehicleModuleEntry extends LoadoutModuleEntry {
  instanceId: InstanceId;
  /** Instancia de la montura giratoria a la que va vinculado. Ausente = montura de la ranura o fijo. */
  linkedTo?: InstanceId;
}

export interface CarriedContainerEntry {
  instanceId: InstanceId;
  containerRef: VersionedRef;
  /** Bodega o soporte que lo aloja. */
  carrier: InstanceId;
}

export interface InitialStockEntry {
  /** Componente con `container` o recipiente transportado. */
  container: InstanceId;
  resourceRef: VersionedRef;
  units: number;
}

/**
 * Configuración inscrita. Es un `LoadoutInput` ampliado. La munición entra por UN solo camino: o `ammo` del arma (forma
 * clásica, su masa ya incluye los disparos) o `stock` en un recipiente.
 */
export interface VehicleConfig extends Omit<LoadoutInput, "modules"> {
  modules: VehicleModuleEntry[];
  carried: CarriedContainerEntry[];
  stock: InitialStockEntry[];
}

/** Lo que un loadout clásico significa en el contrato nuevo: cada ranura es su instancia y no hay carga. */
export function fromLoadout(loadout: LoadoutInput): VehicleConfig {
  return { ...loadout, modules: loadout.modules.map((m) => ({ ...m, instanceId: m.slot })), carried: [], stock: [] };
}
