/**
 * Los DOS vehículos que comparten H, I, J y K, y los que hay que rechazar.
 *
 * NÚMEROS DE ENSAYO: todo lo que lleva `trial` en el id (masas, costes, tiempos, volúmenes, topes) está elegido para
 * que las pruebas se lean bien. No es una propuesta de equilibrio y el validador lo rechaza para competir. El resto
 * son las fichas reales de `mvp@1`, leídas de su fichero.
 */
import ammoAp from "../../module-catalog/data/ammo.ap@1.json" with { type: "json" };
import steelFront from "../../module-catalog/data/armor.steel_front@1.json" with { type: "json" };
import steelRear from "../../module-catalog/data/armor.steel_rear@1.json" with { type: "json" };
import tracks from "../../module-catalog/data/movement.tracks@1.json" with { type: "json" };
import generator from "../../module-catalog/data/power.generator@1.json" with { type: "json" };
import radio from "../../module-catalog/data/radio.short@1.json" with { type: "json" };
import radar from "../../module-catalog/data/sensor.radar@1.json" with { type: "json" };
import cannon from "../../module-catalog/data/weapon.cannon@1.json" with { type: "json" };
import {
  DRIVE_ROLES,
  type ChassisDef,
  type ComponentDef,
  type DriveRole,
  type PortableContainerDef,
  type ResourceDef,
  type VehicleCatalog,
  type VehicleConfig,
} from "../catalog.js";
import { kgToMg } from "../units.js";
import type { VehicleIssueCode, VehicleRules } from "../validate.js";

const existing = (def: unknown) => def as ComponentDef;
const at = (x: number, y = 0) => ({ x, y });

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    Object.values(v).forEach(deepFreeze);
    Object.freeze(v);
  }
  return v;
}

const chassis: ChassisDef = {
  id: "chassis.trial_hauler",
  version: 1,
  category: "chassis",
  name: "Portador de ensayo",
  massKg: 1500,
  costCredits: 300,
  hullHp: 300,
  radiusM: 1.6,
  maxLoadKg: 2100,
  structuralMaxMassKg: 4000,
  signature: { radar: 1, optical: 1, thermal: 0.3, proximity: 1 },
  slots: [
    {
      id: "drive",
      accepts: ["movement"],
      maxSize: "L",
      zone: "center",
      positionM: at(0),
      facingRad: 0,
      exposure: "internal",
    },
    {
      id: "power",
      accepts: ["power"],
      maxSize: "M",
      zone: "center",
      positionM: at(-0.5),
      facingRad: 0,
      exposure: "internal",
    },
    {
      id: "sensor_a",
      accepts: ["sensor"],
      maxSize: "M",
      zone: "front",
      positionM: at(1.2),
      facingRad: 0,
      exposure: "external",
    },
    {
      id: "sensor_b",
      accepts: ["sensor"],
      maxSize: "M",
      zone: "rear",
      positionM: at(-1.2),
      facingRad: Math.PI,
      exposure: "external",
    },
    {
      id: "ring",
      accepts: ["mount"],
      maxSize: "M",
      zone: "center",
      positionM: at(0.2),
      facingRad: 0,
      exposure: "external",
    },
    {
      id: "turret_main",
      accepts: ["weapon"],
      maxSize: "L",
      zone: "center",
      positionM: at(0.2),
      facingRad: 0,
      exposure: "external",
    },
    {
      id: "magazine",
      accepts: ["storage"],
      maxSize: "M",
      zone: "center",
      positionM: at(0.1),
      facingRad: 0,
      exposure: "internal",
    },
    {
      id: "tank",
      accepts: ["storage"],
      maxSize: "M",
      zone: "left",
      positionM: at(0, 1),
      facingRad: 0,
      exposure: "internal",
    },
    {
      id: "hold",
      accepts: ["storage"],
      maxSize: "L",
      zone: "center",
      positionM: at(-0.3),
      facingRad: 0,
      exposure: "internal",
    },
    {
      id: "rack_rear",
      accepts: ["storage"],
      maxSize: "M",
      zone: "rear",
      positionM: at(-1.4),
      facingRad: Math.PI,
      exposure: "external",
    },
    {
      id: "repair_bay",
      accepts: ["repair"],
      maxSize: "S",
      zone: "right",
      positionM: at(0, -1),
      facingRad: 0,
      exposure: "internal",
    },
    {
      id: "radio_a",
      accepts: ["radio"],
      maxSize: "S",
      zone: "center",
      positionM: at(0),
      facingRad: 0,
      exposure: "internal",
    },
    {
      id: "armor_front",
      accepts: ["armor"],
      maxSize: "L",
      sector: "front",
      zone: "front",
      positionM: at(1.5),
      facingRad: 0,
      exposure: "external",
    },
    {
      id: "armor_rear",
      accepts: ["armor"],
      maxSize: "M",
      sector: "rear",
      zone: "rear",
      positionM: at(-1.5),
      facingRad: Math.PI,
      exposure: "external",
    },
  ],
  zones: [
    { zone: "center", centerM: at(0) },
    { zone: "front", centerM: at(1.2) },
    { zone: "left", centerM: at(0, 1) },
    { zone: "right", centerM: at(0, -1) },
    {
      zone: "rear",
      centerM: at(-1.2),
      externalLoad: {
        maxMassKg: 150,
        maxVolumeMl: 300_000,
        obstructions: [
          { kind: "blocks_sensor", slot: "sensor_b" },
          { kind: "limits_arc", slot: "turret_main", arcRad: 4.7124 },
        ],
      },
    },
  ],
};

/** El mismo portador con el tren en cinco ranuras, para dañar un lado, el motor, la dirección o la transmisión. */
const splitChassis: ChassisDef = {
  // Copia entera: si compartieran objetos, cambiar un chasis cambiaría el otro.
  ...structuredClone(chassis),
  id: "chassis.trial_split",
  name: "Portador de ensayo con el tren por partes",
  slots: [
    ...(
      [
        ["drive_left", "left", at(0, 1.2)],
        ["drive_right", "right", at(0, -1.2)],
        ["drive_engine", "rear", at(-0.8)],
        ["drive_steering", "front", at(0.8)],
        ["drive_transmission", "center", at(-0.2)],
      ] as const
    ).map(([id, zone, positionM]) => ({
      ...chassis.slots[0],
      accepts: ["movement" as const],
      id,
      zone,
      positionM,
    })),
    ...structuredClone(chassis.slots.slice(1)),
  ],
};

/** Entre las cinco pesan y cuestan lo que las orugas enteras. Sólo el motor lleva los números de marcha. */
const trainPart = (role: DriveRole, name: string, massKg: number, costCredits: number, hp: number): ComponentDef => ({
  id: `movement.trial_${role}`,
  version: 1,
  category: "movement",
  name,
  massKg,
  costCredits,
  size: "M",
  hp,
  maxPerVehicle: 1,
  driveRole: role,
  ...(role === "engine"
    ? {
        power: { passiveEUs: tracks.power.passiveEUs },
        maxSpeedMs: tracks.maxSpeedMs,
        accelerationMs2: tracks.accelerationMs2,
        turnRateRads: tracks.turnRateRads,
        ratedLoadKg: tracks.ratedLoadKg,
        fuelUse: { resource: "fuel.trial_diesel", unitsPerSecond: 30 },
      }
    : {}),
});

/** Pesa, cuesta y gasta como el radar: cambiar uno por otro no mueve las cuentas. */
const trialSensor = (
  id: string,
  name: string,
  sensorType: "optical" | "thermal" | "emissions",
  rangeM: number,
  fovRad: number,
): ComponentDef => ({
  id,
  version: 1,
  category: "sensor",
  name,
  massKg: radar.massKg,
  costCredits: radar.costCredits,
  size: "M",
  hp: radar.hp,
  power: { passiveEUs: radar.power.passiveEUs },
  sensorType,
  rangeM,
  fovRad,
});

const components: ComponentDef[] = [
  ...[steelFront, steelRear, tracks, radar].map(existing),
  // Las fichas reales con lo que se nota de ellas, que es de ensayo.
  { ...existing(ammoAp), signature: { radar: 0.1, acoustic: 0.5 }, penetration: 0.15 },
  { ...existing(radio), signature: { emissions: 1 } },
  {
    ...existing(cannon),
    signature: { thermal: 0.5 },
    // A su cadencia máxima se enfría entre un disparo y el siguiente.
    heat: { milliPerEU: 500, coolMilliPerTick: 300, shutdownMilli: 90_000, restartMilli: 50_000 },
  },
  trialSensor("sensor.trial_camera", "Cámara de ensayo", "optical", 60, 1.5708),
  trialSensor("sensor.trial_thermal", "Sensor térmico de ensayo", "thermal", 45, 2.0944),
  trialSensor("sensor.trial_emissions", "Detector de emisiones de ensayo", "emissions", 80, 6.2832),
  trainPart("left", "Oruga izquierda de ensayo", 130, 30, 60),
  trainPart("right", "Oruga derecha de ensayo", 130, 30, 60),
  trainPart("engine", "Motor de ensayo", 90, 40, 80),
  trainPart("steering", "Dirección de ensayo", 20, 10, 40),
  trainPart("transmission", "Transmisión de ensayo", 30, 10, 50),
  {
    ...existing(tracks),
    id: "movement.trial_tracks_fuel",
    name: "Orugas de ensayo con consumo",
    fuelUse: { resource: "fuel.trial_diesel", unitsPerSecond: 30 },
  },
  {
    // El generador real da energía sin gastar nada; en el catálogo nuevo todo generador exige combustible.
    ...existing(generator),
    id: "power.trial_generator",
    name: "Generador de ensayo con consumo",
    // Un disparo del cañón pide 12 EU en UN tick, que son 360 EU/s.
    battery: { maxChargeEUs: 10, maxDischargeEUs: 600 },
    converter: { source: "fuel", resource: "fuel.trial_diesel", efficiencyPermille: 350, euPerUnit: 3 },
  },
  {
    id: "mount.trial_ring",
    version: 1,
    category: "mount",
    name: "Anillo giratorio de ensayo",
    massKg: 60,
    costCredits: 40,
    size: "M",
    hp: 80,
    power: { passiveEUs: 0.5 },
    mount: { turretRateRads: 1, turretArcRad: 6.2832, maxLinked: 2 },
  },
  {
    id: "storage.trial_tank",
    version: 1,
    category: "storage",
    name: "Depósito de ensayo",
    massKg: 35,
    costCredits: 30,
    size: "M",
    hp: 50,
    container: { acceptsResources: ["fuel.trial_diesel"], capacityMl: 120_000, feeds: true },
  },
  {
    id: "storage.trial_magazine",
    version: 1,
    category: "storage",
    name: "Santabárbara de ensayo",
    massKg: 20,
    costCredits: 15,
    size: "M",
    hp: 40,
    container: { acceptsResources: ["shells.trial_ap"], capacityMl: 100_000, feeds: true },
  },
  {
    id: "storage.trial_hold",
    version: 1,
    category: "storage",
    name: "Bodega de ensayo",
    massKg: 50,
    costCredits: 40,
    size: "L",
    hp: 60,
    carrier: {
      exposure: "internal",
      acceptsContainers: ["can.trial_jerry"],
      maxMassKg: 250,
      capacityMl: 300_000,
    },
  },
  {
    id: "storage.trial_rack",
    version: 1,
    category: "storage",
    name: "Soporte exterior de ensayo",
    massKg: 15,
    costCredits: 15,
    size: "M",
    hp: 30,
    carrier: {
      exposure: "external",
      acceptsContainers: ["can.trial_jerry"],
      maxMassKg: 250,
      capacityMl: 300_000,
    },
  },
  {
    id: "repair.trial_kit",
    version: 1,
    category: "repair",
    name: "Kit de reparación de ensayo",
    massKg: 25,
    costCredits: 60,
    size: "S",
    hp: 30,
    maxPerVehicle: 1,
    container: { acceptsResources: ["parts.trial_universal"], capacityMl: 20_000, feeds: true },
    repairKit: { resource: "parts.trial_universal", unitsPerHp: 1, ticksPerHp: 6, maxPerPartPermille: 500 },
  },
];

const resources: ResourceDef[] = [
  {
    id: "fuel.trial_diesel",
    version: 1,
    name: "Combustible de ensayo",
    family: "fuel",
    displayUnit: "L",
    unitsPerDisplay: 1000,
    massMgPerUnit: 800,
    volumeMlPerUnit: 1,
    cost: { units: 10_000, credits: 1 },
    // 0,2 s por litro y operación, el caso del encargo.
    handling: { units: 1000, ticks: 6 },
    recoverablePermille: 500,
  },
  {
    id: "shells.trial_ap",
    version: 1,
    name: "Disparos perforantes de ensayo",
    family: "ammo",
    displayUnit: "disparo",
    unitsPerDisplay: 1,
    // Masa y coste por disparo de la ficha real: el cargador de 40 pesa y cuesta lo mismo por las dos formas.
    massMgPerUnit: kgToMg(ammoAp.massKg) / ammoAp.rounds,
    volumeMlPerUnit: 2000,
    cost: { units: ammoAp.rounds, credits: ammoAp.costCredits },
    handling: { units: 1, ticks: 6 },
    recoverablePermille: 500,
    ammoRef: "ammo.ap@1",
  },
  {
    id: "parts.trial_universal",
    version: 1,
    name: "Repuestos de ensayo",
    family: "repair",
    displayUnit: "pieza",
    unitsPerDisplay: 1,
    massMgPerUnit: kgToMg(0.5),
    volumeMlPerUnit: 400,
    cost: { units: 2, credits: 1 },
    handling: { units: 1, ticks: 6 },
    recoverablePermille: 500,
  },
];

const containers: PortableContainerDef[] = [
  {
    id: "can.trial_jerry",
    version: 1,
    name: "Bidón de ensayo",
    massKg: 5,
    costCredits: 5,
    hp: 20,
    outerVolumeMl: 60_000,
    handlingTicks: 90,
    container: { acceptsResources: ["fuel.trial_diesel"], capacityMl: 50_000, feeds: false },
  },
];

export const EXAMPLE_CATALOG: VehicleCatalog = deepFreeze({
  version: "trial_vehicle_systems@1",
  model: "systems",
  profile: "trial",
  chassis: [chassis, splitChassis],
  components,
  resources,
  containers,
  terrains: [
    {
      id: "terrain.trial_mud",
      version: 1,
      name: "Barro de ensayo",
      gripPermille: 500,
      dragPermille: 250,
      fuelPermille: 1500,
      noisePermille: 800,
    },
  ],
});

const JERRY = "can.trial_jerry@1";
const DIESEL = "fuel.trial_diesel@1";

const inHold: VehicleConfig = {
  loadoutId: "ldt_trialhold",
  revision: 1,
  name: "Portador con el bidón en la bodega",
  catalogVersion: EXAMPLE_CATALOG.version,
  chassis: "chassis.trial_hauler@1",
  modules: [
    { instanceId: "tracks", slot: "drive", moduleId: "movement.trial_tracks_fuel@1" },
    { instanceId: "generator", slot: "power", moduleId: "power.trial_generator@1" },
    { instanceId: "radar_front", slot: "sensor_a", moduleId: "sensor.radar@1" },
    // Componente redundante: misma ficha, otra instancia.
    { instanceId: "radar_rear", slot: "sensor_b", moduleId: "sensor.radar@1" },
    { instanceId: "ring", slot: "ring", moduleId: "mount.trial_ring@1" },
    { instanceId: "cannon", slot: "turret_main", moduleId: "weapon.cannon@1", linkedTo: "ring" },
    { instanceId: "magazine", slot: "magazine", moduleId: "storage.trial_magazine@1" },
    { instanceId: "tank", slot: "tank", moduleId: "storage.trial_tank@1" },
    { instanceId: "hold", slot: "hold", moduleId: "storage.trial_hold@1" },
    { instanceId: "rack", slot: "rack_rear", moduleId: "storage.trial_rack@1" },
    { instanceId: "repair_kit", slot: "repair_bay", moduleId: "repair.trial_kit@1" },
    { instanceId: "radio", slot: "radio_a", moduleId: "radio.short@1" },
    { instanceId: "armor_front", slot: "armor_front", moduleId: "armor.steel_front@1" },
  ],
  carried: [{ instanceId: "jerry_1", containerRef: JERRY, carrier: "hold" }],
  stock: [
    { container: "tank", resourceRef: DIESEL, units: 100_000 },
    { container: "jerry_1", resourceRef: DIESEL, units: 50_000 },
    { container: "magazine", resourceRef: "shells.trial_ap@1", units: 40 },
    { container: "repair_kit", resourceRef: "parts.trial_universal@1", units: 20 },
  ],
};

const edited = (from: VehicleConfig, change: (c: VehicleConfig) => void): VehicleConfig => {
  const c = structuredClone(from);
  change(c);
  return deepFreeze(c);
};
/** Copia del vehículo de la bodega con un cambio. */
const variant = (change: (c: VehicleConfig) => void): VehicleConfig => edited(inHold, change);

/** Bidón en la bodega: sin estorbo. */
export const VEHICLE_HOLD: VehicleConfig = variant(() => {});
/** El MISMO vehículo con el bidón en el soporte trasero: misma masa total, distinta zona y con estorbo. */
export const VEHICLE_RACK: VehicleConfig = variant((c) => {
  c.loadoutId = "ldt_trialrack";
  c.name = "Portador con el bidón fuera";
  c.carried[0].carrier = "rack";
});

/** El de la bodega con el tren por partes. Pesa y cuesta lo mismo. */
export const VEHICLE_SPLIT: VehicleConfig = variant((c) => {
  c.loadoutId = "ldt_trialsplit";
  c.name = "Portador con el tren por partes";
  c.chassis = "chassis.trial_split@1";
  c.modules = [
    ...DRIVE_ROLES.map((role) => ({
      instanceId: role,
      slot: `drive_${role}`,
      moduleId: `movement.trial_${role}@1`,
    })),
    ...c.modules.slice(1),
  ];
});

/** Cifras de salida de todos, escritas a mano: 1500 de chasis + 1655 de piezas + 5 de bidón + 210 de contenido. */
export const EXAMPLE_TOTALS = { massKg: 3370, costCredits: 1380 } as const;

export interface RejectedVehicle {
  name: string;
  config: VehicleConfig;
  rules: VehicleRules;
  /** Único código que debe salir. */
  code: VehicleIssueCode;
}

const free: VehicleRules = { budgetCredits: null };
const jerries = (n: number, carrier: string, units: number) => (c: VehicleConfig) => {
  c.carried = Array.from({ length: n }, (_, i) => ({ instanceId: `jerry_${i + 1}`, containerRef: JERRY, carrier }));
  c.stock = c.stock.filter((s) => s.container !== "jerry_1");
  if (units > 0) for (const j of c.carried) c.stock.push({ container: j.instanceId, resourceRef: DIESEL, units });
};

export const REJECTED_VEHICLES: readonly RejectedVehicle[] = [
  {
    name: "masa: el blindaje trasero pasa de la carga de salida",
    config: variant((c) => {
      c.modules.push({ instanceId: "armor_rear", slot: "armor_rear", moduleId: "armor.steel_rear@1" });
    }),
    rules: free,
    code: "mass_exceeded",
  },
  {
    name: "coste: un crédito por encima",
    config: VEHICLE_HOLD,
    rules: { budgetCredits: EXAMPLE_TOTALS.costCredits - 1 },
    code: "budget_exceeded",
  },
  {
    name: "ranura: una radio donde va blindaje",
    config: variant((c) => {
      c.modules.push({ instanceId: "radio_b", slot: "armor_rear", moduleId: "radio.short@1" });
    }),
    rules: free,
    code: "slot_type_mismatch",
  },
  {
    name: "zona: un soporte exterior dentro de la bodega",
    config: variant((c) => {
      c.modules.find((m) => m.slot === "hold")!.moduleId = "storage.trial_rack@1";
    }),
    rules: free,
    code: "zone_not_allowed",
  },
  {
    name: "zona: cuatro bidones llenos detrás pesan más de lo que admite",
    config: variant(jerries(4, "rack", 50_000)),
    rules: free,
    code: "zone_mass_exceeded",
  },
  {
    name: "volumen: seis bidones vacíos no caben en la bodega",
    config: variant(jerries(6, "hold", 0)),
    rules: free,
    code: "volume_exceeded",
  },
  {
    name: "munición contada dos veces: con el arma y en la santabárbara",
    config: variant((c) => {
      c.modules.find((m) => m.instanceId === "cannon")!.ammo = "ammo.ap@1";
    }),
    rules: free,
    code: "ammo_counted_twice",
  },
  {
    name: "identidad: el bot nació con otro chasis",
    config: VEHICLE_HOLD,
    rules: { ...free, identityChassis: "chassis.heavy@1" },
    code: "chassis_identity_changed",
  },
  {
    name: "unidades: medio mililitro no existe",
    config: variant((c) => {
      c.stock.find((s) => s.container === "tank")!.units = 99_999.5;
    }),
    rules: free,
    code: "invalid_units",
  },
  {
    name: "tren por partes: falta la transmisión",
    config: edited(VEHICLE_SPLIT, (c) => {
      c.modules = c.modules.filter((m) => m.slot !== "drive_transmission");
    }),
    rules: free,
    code: "drive_incomplete",
  },
  {
    name: "competir con un catálogo de ensayo",
    config: VEHICLE_HOLD,
    rules: { ...free, official: true },
    code: "trial_catalog_forbidden",
  },
];
