/** Ejemplos del contrato de control: datos ficticios de ENSAYO, para pruebas y para avanzar sin esperar al motor. */
import type { InternalWorld, Order, OrderCode, OwnComponent, SelfView } from "../control.js";

const part = (
  p: Pick<OwnComponent, "instanceId" | "moduleId" | "zone" | "capabilities"> & Partial<OwnComponent>,
): OwnComponent => ({
  slot: p.instanceId,
  enabled: true,
  state: "operational",
  hpMax: 100,
  integrity: 1,
  readyInTicks: 0,
  ...p,
});

/** Torreta con dos armas vinculadas, montura trasera de arco limitado, kit, depósito y una pieza en cada estado. */
export const OWN_COMPONENTS: OwnComponent[] = [
  part({ instanceId: "drive", moduleId: "movement.trial@1", zone: "center", capabilities: ["move", "toggle"] }),
  part({ instanceId: "battery", moduleId: "power.trial@1", zone: "center", capabilities: ["power", "toggle"] }),
  part({
    instanceId: "turret",
    moduleId: "mount.trial@1",
    zone: "front",
    capabilities: ["aim", "toggle"],
    mount: { facingRad: 0, turretArcRad: Math.PI * 2, turretRateRads: 1, offsetRad: 0 },
  }),
  part({
    instanceId: "gun_a",
    moduleId: "weapon.trial@1",
    zone: "front",
    capabilities: ["fire", "toggle"],
    linkedTo: "turret",
    supplyUnits: 12,
    actionCostEU: 5,
  }),
  part({
    instanceId: "gun_b",
    moduleId: "weapon.trial@1",
    zone: "front",
    capabilities: ["fire", "toggle"],
    linkedTo: "turret",
    supplyUnits: 0,
    actionCostEU: 5,
  }),
  part({
    instanceId: "rear_gun",
    moduleId: "weapon.trial@1",
    zone: "rear",
    capabilities: ["aim", "fire", "toggle"],
    mount: { facingRad: Math.PI, turretArcRad: Math.PI / 2, turretRateRads: 1, offsetRad: 0 },
    supplyUnits: 30,
    actionCostEU: 2,
    readyInTicks: 4,
  }),
  part({
    instanceId: "radar",
    moduleId: "sensor.radar_trial@1",
    zone: "center",
    capabilities: ["sense", "toggle"],
    channel: "radar",
  }),
  part({
    instanceId: "receiver",
    moduleId: "sensor.emissions_trial@1",
    zone: "center",
    capabilities: ["sense", "toggle"],
    channel: "emissions",
  }),
  part({
    instanceId: "camera",
    moduleId: "sensor.optical_trial@1",
    zone: "front",
    capabilities: ["sense", "toggle"],
    channel: "optical",
    enabled: false,
    state: "offline",
    readyInTicks: 6,
  }),
  part({ instanceId: "radio", moduleId: "radio.trial@1", zone: "center", capabilities: ["transmit", "toggle"] }),
  part({
    instanceId: "kit",
    moduleId: "repair.trial@1",
    zone: "center",
    capabilities: ["repair", "toggle"],
    supplyUnits: 40,
  }),
  part({
    instanceId: "kit_spare",
    moduleId: "repair.trial@1",
    zone: "center",
    capabilities: ["repair", "toggle"],
    enabled: false,
    state: "offline",
    supplyUnits: 40,
  }),
  part({
    instanceId: "tank_left",
    moduleId: "storage.trial@1",
    zone: "left",
    capabilities: ["store"],
    integrity: 0.5,
    state: "damaged",
    repairLeft: 0.25,
  }),
  part({
    instanceId: "old_launcher",
    moduleId: "weapon.trial@1",
    zone: "rear",
    capabilities: ["fire", "toggle"],
    integrity: 0,
    state: "destroyed",
  }),
];

const SELF: Omit<SelfView, "status"> = {
  alive: true,
  position: { x: 10, y: 20 },
  headingRad: 0,
  stopped: true,
  hullIntegrity: 0.8,
  energy: { storedEU: 50, capacityEU: 100 },
  components: OWN_COMPONENTS,
  activeOrders: [{ orderId: "aim_1", action: "aim", component: "turret", progress: 0.4 }],
};

/** Un dato secreto reconocible: si aparece en una observación ajena, hay una fuga. */
export const RIVAL_SECRETS = ["veh_9", "azul_secreto", "plasma_secreto", "memoria_secreta", "formacion_secreta"];
/** Pieza que sólo tiene el rival. */
export const RIVAL_COMPONENT = "plasma_secreto";

/** Estado completo del motor en un tick: dos bandos, una estación con baliza y lecturas con toda la verdad. */
export const WORLD: InternalWorld = {
  tick: 300,
  score: { rojo: 2, azul: 1 },
  places: [
    { id: "base_norte", kind: "base", position: { x: 0, y: 0 }, visibility: "public", team: null },
    { id: "deposito_rojo", kind: "station", position: { x: 5, y: 5 }, visibility: "team", team: "rojo" },
    { id: "deposito_azul", kind: "station", position: { x: 91.25, y: 92.5 }, visibility: "team", team: "azul" },
    { id: "estacion_oculta", kind: "station", position: { x: 71.75, y: 72.5 }, visibility: "secret", team: null },
  ],
  vehicles: [
    {
      id: "veh_1",
      team: "rojo",
      self: SELF,
      readings: [
        {
          sensor: "receiver",
          channel: "emissions",
          kind: "beacon",
          bearingRad: 0.7,
          // El canal no mide distancia: aunque el motor la sepa, no debe salir.
          distanceM: 81.5,
          intensity: 0.3,
          sourceId: "estacion_oculta",
          sourceTeam: null,
          sourcePosition: { x: 71.75, y: 72.5 },
          sourceVelocity: { x: 0, y: 0 },
        },
        {
          sensor: "radar",
          channel: "radar",
          kind: "echo",
          bearingRad: 1.2,
          distanceM: 40,
          errorM: 2,
          intensity: 0.6,
          sourceId: "veh_9",
          sourceTeam: "azul_secreto",
          sourcePosition: { x: 24.125, y: 57.25 },
          sourceVelocity: { x: 3.125, y: -4.375 },
        },
        {
          // La cámara está apagada: esta lectura no llega.
          sensor: "camera",
          channel: "optical",
          kind: "shape",
          bearingRad: 1.21,
          intensity: 0.9,
          sourceId: "veh_9",
          sourceTeam: "azul_secreto",
          sourcePosition: { x: 24.125, y: 57.25 },
          sourceVelocity: { x: 3.125, y: -4.375 },
        },
      ],
      inbox: [
        { from: "veh_2", data: "aG9sYQ==", sentTick: 297, team: "rojo" },
        { from: "veh_9", data: "c2VjcmV0bw==", sentTick: 297, team: "azul" },
      ],
      results: [{ orderId: "aim_1", tick: 299, status: "in_progress" }],
    },
    {
      id: "veh_9",
      team: "azul",
      self: {
        ...SELF,
        position: { x: 24.125, y: 57.25 },
        components: [
          part({
            instanceId: RIVAL_COMPONENT,
            moduleId: "weapon.plasma_secreto@1",
            zone: "front",
            capabilities: ["fire", "toggle"],
            supplyUnits: 7,
          }),
        ],
        activeOrders: [],
      },
      readings: [],
      inbox: [],
      results: [{ orderId: "plan_azul_secreto", tick: 299, status: "rejected", code: "no_ammo" }],
      // Campos que el motor guarda y el contrato no declara: el filtro no puede copiarlos.
      ...{ memory: "memoria_secreta", formation: "formacion_secreta" },
    },
  ],
};

export const VALID_ORDERS: Order[] = [
  { orderId: "o1", action: "aim", component: "turret", mode: "angle", angleRad: 1.2, frame: "world" },
  { orderId: "o2", action: "aim", component: "rear_gun", mode: "rate", rateRads: -0.5 },
  { orderId: "o3", action: "fire", component: "gun_a" },
  { orderId: "o4", action: "set_enabled", component: "radar", enabled: false },
  { orderId: "o5", action: "repair", component: "kit", target: "tank_left" },
  { orderId: "o6", action: "cancel", cancelOrderId: "aim_1" },
];

/** Cada caso se juzga por separado con el vehículo de `WORLD`. */
export const REJECTED_ORDERS: { name: string; order: unknown; code: OrderCode }[] = [
  {
    name: "pieza de otro vehículo",
    order: { orderId: "r1", action: "fire", component: RIVAL_COMPONENT },
    code: "unknown_component",
  },
  {
    name: "pieza que no existe",
    order: { orderId: "r1", action: "fire", component: "no_existe" },
    code: "unknown_component",
  },
  {
    name: "sensor apagado que no se puede encender aún",
    order: { orderId: "r1", action: "set_enabled", component: "camera", enabled: true },
    code: "reactivating",
  },
  {
    name: "pieza apagada",
    order: { orderId: "r1", action: "repair", component: "kit_spare", target: "tank_left" },
    code: "component_inactive",
  },
  {
    name: "pieza rota",
    order: { orderId: "r1", action: "fire", component: "old_launcher" },
    code: "module_destroyed",
  },
  {
    name: "hacia delante con una montura que mira atrás",
    order: { orderId: "r1", action: "aim", component: "rear_gun", mode: "angle", angleRad: 0, frame: "hull" },
    code: "out_of_arc",
  },
  {
    name: "más deprisa de lo que gira",
    order: { orderId: "r1", action: "aim", component: "turret", mode: "rate", rateRads: 1.5 },
    code: "rate_exceeded",
  },
  {
    name: "disparar con el radar",
    order: { orderId: "r1", action: "fire", component: "radar" },
    code: "missing_capability",
  },
  { name: "arma recargando", order: { orderId: "r1", action: "fire", component: "rear_gun" }, code: "cooldown" },
  { name: "arma sin munición", order: { orderId: "r1", action: "fire", component: "gun_b" }, code: "no_ammo" },
  {
    name: "reparar lo que está sano",
    order: { orderId: "r1", action: "repair", component: "kit", target: "radio" },
    code: "nothing_to_repair",
  },
  {
    name: "cancelar lo que no está en curso",
    order: { orderId: "r1", action: "cancel", cancelOrderId: "otra" },
    code: "order_not_found",
  },
  {
    name: "identificador ya en uso",
    order: { orderId: "aim_1", action: "fire", component: "gun_a" },
    code: "duplicate_order_id",
  },
  {
    name: "ángulo que no es un número",
    order: { orderId: "r1", action: "aim", component: "turret", mode: "angle", angleRad: null, frame: "hull" },
    code: "invalid_order",
  },
  {
    name: "campo desconocido",
    order: { orderId: "r1", action: "fire", component: "gun_a", vehicle: "veh_9" },
    code: "invalid_order",
  },
];
