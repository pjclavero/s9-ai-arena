/**
 * Ejemplos del contrato de control, sobre los dos vehículos comunes de `vehicles.ts`. Situaciones ficticias de ENSAYO,
 * para pruebas y para avanzar sin esperar al motor.
 */
import {
  ownComponents,
  type InternalWorld,
  type Order,
  type OrderCode,
  type OwnComponent,
  type SelfView,
} from "../control.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./vehicles.js";

export type PartChanges = Record<string, Partial<OwnComponent>>;
export const withParts = (components: readonly OwnComponent[], changes: PartChanges): OwnComponent[] =>
  components.map((c) => ({ ...c, ...changes[c.instanceId] }));

/** Receptor de emisiones: el catálogo de ejemplo aún no tiene sensores de los canales nuevos. */
const RECEIVER: OwnComponent = {
  instanceId: "receiver",
  moduleId: "sensor.trial_emissions@1",
  zone: "center",
  capabilities: ["sense", "toggle"],
  enabled: true,
  state: "operational",
  hpMax: 20,
  integrity: 1,
  readyInTicks: 0,
  channel: "emissions",
};

/** El vehículo con el bidón fuera, a media batalla: radar trasero apagado y depósito tocado. */
export const OWN_COMPONENTS: OwnComponent[] = withParts([...ownComponents(VEHICLE_RACK, EXAMPLE_CATALOG), RECEIVER], {
  radar_rear: { enabled: false, state: "offline", readyInTicks: 6 },
  tank: { integrity: 0.9, repairLeft: 0.5 },
});
/** El mismo vehículo con el bidón en la bodega, recién salido. */
export const HOLD_COMPONENTS: OwnComponent[] = ownComponents(VEHICLE_HOLD, EXAMPLE_CATALOG);

const SELF: Omit<SelfView, "status"> = {
  alive: true,
  position: { x: 10, y: 20 },
  headingRad: 0,
  stopped: true,
  hullIntegrity: 0.8,
  energy: { storedEU: 50, capacityEU: 100 },
  components: OWN_COMPONENTS,
  activeOrders: [{ orderId: "aim_1", action: "aim", component: "ring", progress: 0.4 }],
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
          sensor: "radar_front",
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
          // Este radar está apagado: la lectura no llega.
          sensor: "radar_rear",
          channel: "radar",
          kind: "echo",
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
          {
            ...RECEIVER,
            instanceId: RIVAL_COMPONENT,
            moduleId: "weapon.plasma_secreto@1",
            capabilities: ["fire", "toggle"],
            supplyUnits: 7,
          },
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
  { orderId: "o1", action: "aim", component: "ring", mode: "angle", angleRad: 1.2, frame: "world" },
  { orderId: "o2", action: "fire", component: "cannon" },
  { orderId: "o3", action: "set_enabled", component: "radar_front", enabled: false },
  { orderId: "o4", action: "repair", component: "repair_kit", target: "tank" },
  { orderId: "o5", action: "cancel", cancelOrderId: "aim_1" },
];

export interface RejectedOrder {
  name: string;
  order: unknown;
  code: OrderCode;
  /** Cambio previo en las piezas de `OWN_COMPONENTS`. */
  given?: PartChanges;
}

const fire = (component: string, orderId = "r1") => ({ orderId, action: "fire", component });
const aim = (order: object) => ({ orderId: "r1", action: "aim", component: "ring", ...order });

/** Cada caso se juzga por separado con el primer vehículo de `WORLD`. */
export const REJECTED_ORDERS: RejectedOrder[] = [
  { name: "pieza de otro vehículo", order: fire(RIVAL_COMPONENT), code: "unknown_component" },
  { name: "pieza que no existe", order: fire("no_existe"), code: "unknown_component" },
  {
    name: "arma apagada",
    given: { cannon: { enabled: false, state: "offline" } },
    order: fire("cannon"),
    code: "component_inactive",
  },
  {
    name: "sensor apagado que no se puede encender aún",
    order: { orderId: "r1", action: "set_enabled", component: "radar_rear", enabled: true },
    code: "reactivating",
  },
  {
    name: "arma rota",
    given: { cannon: { integrity: 0, state: "destroyed" } },
    order: fire("cannon"),
    code: "module_destroyed",
  },
  {
    name: "hacia atrás con el bidón estorbando",
    order: aim({ mode: "angle", angleRad: Math.PI, frame: "hull" }),
    code: "out_of_arc",
  },
  { name: "más deprisa de lo que gira", order: aim({ mode: "rate", rateRads: 1.5 }), code: "rate_exceeded" },
  { name: "disparar con el radar", order: fire("radar_front"), code: "missing_capability" },
  { name: "arma recargando", given: { cannon: { readyInTicks: 4 } }, order: fire("cannon"), code: "cooldown" },
  { name: "arma sin munición", given: { cannon: { supplyUnits: 0 } }, order: fire("cannon"), code: "no_ammo" },
  {
    name: "un kit que se repara a sí mismo",
    given: { repair_kit: { integrity: 0.5, state: "damaged" } },
    order: { orderId: "r1", action: "repair", component: "repair_kit", target: "repair_kit" },
    code: "invalid_target",
  },
  {
    name: "reparar lo que está sano",
    order: { orderId: "r1", action: "repair", component: "repair_kit", target: "radio" },
    code: "nothing_to_repair",
  },
  {
    name: "cancelar lo que no está en curso",
    order: { orderId: "r1", action: "cancel", cancelOrderId: "otra" },
    code: "order_not_found",
  },
  { name: "identificador ya en uso", order: fire("cannon", "aim_1"), code: "duplicate_order_id" },
  {
    name: "ángulo que no es un número",
    order: aim({ mode: "angle", angleRad: null, frame: "hull" }),
    code: "invalid_order",
  },
  { name: "campo desconocido", order: { ...fire("cannon"), vehicle: "veh_9" }, code: "invalid_order" },
];
