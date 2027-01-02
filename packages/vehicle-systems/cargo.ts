/**
 * Bloque 27 · LA CARGA EN CADA TICK: gasto de combustible y munición, derrame por daño y masa. Dueño: equipo J.
 *
 * El motor llama dos veces por tick y no toca el inventario por otro camino:
 *  - `stepCargo` (fases `energy` e `inventory`): previsión, gasto de cada vehículo, UNA aplicación y masas nuevas.
 *  - `queueDamage` (al cerrar `damage`): anota disparos y derrames, que se descuentan en el `stepCargo` siguiente.
 * Todo son enteros y nada depende del orden en que lleguen vehículos, disparos o impactos.
 */
import type { VehicleCatalog } from "./catalog.js";
import type { ImpactEffect } from "./control.js";
import { stepSupply, type SupplyInput, type SupplyStep } from "./exchange.js";
import { stepHandling, type HandlingInput, type HandlingStep } from "./handling.js";
import {
  applyInventoryTick,
  availableUnits,
  massByZone,
  settleInventory,
  type InventoryErrorCode,
  type InventoryOp,
  type InventoryResult,
  type InventoryRules,
  type InventoryState,
} from "./inventory.js";
import {
  addPendingOps,
  drainFeeds,
  feedsOf,
  numberEngineOps,
  previewInventory,
  unitsBySource,
  type BattleSystemsState,
  type EngineOp,
  type Feed,
} from "./tick.js";
import type { InstanceId } from "./units.js";

export type VehicleMass = ReturnType<typeof massByZone>;

/** Masa de cada vehículo, también los destruidos, en miligramos enteros: total y por zona. */
export const massesOf = (rules: InventoryRules, state: InventoryState): Map<string, VehicleMass> =>
  new Map(state.holders.filter((h) => h.kind === "vehicle").map((h) => [h.id, massByZone(rules, h)]));

/** Lo que alimenta a un vehículo, descontado lo que ya espera en `pendingOps`. */
function feedsLeft(battle: BattleSystemsState, vehicle: string): Feed[] {
  return feedsOf(battle.inventory, vehicle).map((f) => {
    let units = f.units;
    for (const op of battle.pendingOps) {
      if (op.op !== "consume" && op.op !== "lose") continue;
      if (op.from.holder === vehicle && op.from.container === f.container) units -= op.units;
    }
    return { ...f, units: Math.max(0, units) };
  });
}

/** Unidades por recurso que aún se pueden disparar. Los disparos que salgan en este mismo tick los resta quien llama. */
export const ammoLeft = (battle: BattleSystemsState, vehicle: string): Map<string, number> =>
  unitsBySource(feedsLeft(battle, vehicle));

export interface CargoInput {
  /** Lo que decide el motor en este tick (`cancel`, `deploy`…). Sin `pendingOps`: los añade la función. */
  engine?: readonly EngineOp[];
  /** Peticiones de los bots, con su número. */
  bots?: readonly InventoryOp[];
  /**
   * Una llamada por vehículo, por id: recibe lo disponible por recurso y devuelve lo gastado. Un vehículo destruido recibe
   * un mapa vacío.
   */
  spend: (vehicle: string, sourceUnits: ReadonlyMap<string, number>) => ReadonlyMap<string, number>;
  /** Reparar y mover carga propia, por vehículo. Hay que mandarlo en TODOS los ticks mientras haya algo abierto. */
  handling?: { catalog: VehicleCatalog; vehicles: ReadonlyMap<string, HandlingInput> };
  /** Estaciones, restos y cesiones entre compañeros. Hay que mandarlo en TODOS los ticks si la batalla los tiene. */
  supply?: SupplyInput;
}

export interface CargoStep {
  /** Inventario ya aplicado y `pendingOps` vacío. */
  battle: BattleSystemsState;
  masses: Map<string, VehicleMass>;
  /** `botResults[i]` responde a `bots[i]`. Al bot sólo le llega a través de `errorForBot`. */
  botResults: InventoryResult[];
  /** Operaciones del motor que el inventario no admitió. Siempre vacío salvo fallo del motor. */
  engineRejected: { op: EngineOp; code: InventoryErrorCode }[];
  /** Una por cada vehículo de `input.handling`. */
  handling: Map<string, HandlingStep>;
  /** Sólo con `input.supply`. */
  supply?: SupplyStep;
}

export function stepCargo(
  rules: InventoryRules,
  battle: BattleSystemsState,
  tick: number,
  input: CargoInput,
): CargoStep {
  const { inventory } = battle;
  const bots = input.bots ?? [];
  const engine: EngineOp[] = [...battle.pendingOps, ...(input.engine ?? [])];
  // Lo reservado se cumple una vez; las tres aplicaciones de abajo parten de aquí.
  const settled = settleInventory(inventory, tick);
  // Lo que cada uno puede gastar se mira DESPUÉS de fugas y cancelaciones: un depósito vaciado ya no mueve a nadie.
  const numberedNow = numberEngineOps(inventory, engine);
  const seen = previewInventory(rules, settled, tick, [...bots, ...numberedNow]);
  // …pero el gasto se aplica ANTES que ellas: lo que liberan al interrumpir una cesión no se puede gastar hasta el siguiente.
  const spent = numberedNow.filter((op) => op.op === "consume");
  const before = applyInventoryTick(rules, settled, tick, spent).state;
  for (const { id: holder } of inventory.holders.filter((h) => h.kind === "vehicle")) {
    const feeds = feedsOf(seen, holder).map((f) => ({
      ...f,
      units: Math.min(f.units, availableUnits(before, { holder, container: f.container })),
    }));
    for (const { container, units } of drainFeeds(feeds, input.spend(holder, unitsBySource(feeds)))) {
      engine.push({ op: "consume", from: { holder, container }, units });
    }
  }
  const numbered = numberEngineOps(inventory, engine);
  const { state, results } = applyInventoryTick(rules, settled, tick, [...bots, ...numbered]);
  const engineRejected: CargoStep["engineRejected"] = [];
  results.slice(bots.length).forEach((r, i) => {
    // Cancelar lo que se cumplió justo al empezar el tick no es un fallo: ya no queda nada que cancelar.
    if (r.ok === true || (numbered[i].op === "cancel" && r.code === "reservation_not_active")) return;
    const { id: _number, ...op } = numbered[i];
    engineRejected.push({ op: op as EngineOp, code: r.code });
  });

  let after = state;
  const handling = new Map<string, HandlingStep>();
  if (input.handling) {
    const { catalog, vehicles } = input.handling;
    for (const { id } of inventory.holders) {
      const own = vehicles.get(id);
      if (!own) continue;
      const r = stepHandling(rules, catalog, id, tick, own, settled, after);
      after = r.inventory;
      handling.set(id, r.step);
    }
  }
  // Después de la manipulación propia: quien acaba de empezar una no puede además intercambiar.
  const supply = input.supply && stepSupply(rules, tick, input.supply, settled, after);
  if (supply) after = supply.inventory;
  return {
    battle: { ...battle, inventory: after, pendingOps: [] },
    masses: massesOf(rules, after),
    handling,
    ...(supply ? { supply: supply.step } : {}),
    botResults: results.slice(0, bots.length),
    engineRejected,
  };
}

/** Un disparo que SALIÓ. `source`: recurso sin versión. */
export interface ShotSpent {
  vehicle: string;
  source: string;
  units: number;
}
export type CargoImpact = Pick<ImpactEffect, "vehicleId" | "component" | "integrityBefore" | "integrityAfter">;

export interface DamageInput {
  shots?: readonly ShotSpent[];
  impacts?: readonly CargoImpact[];
  /** Lo demás que deja la fase: `destroy`… */
  engine?: readonly EngineOp[];
}

/** La salud llega como fracción de 0 a 1; se cuenta en millonésimas para que el derrame sea entero. */
const HEALTH_PARTS = 1_000_000;
const healthParts = (x: number): number => Math.min(HEALTH_PARTS, Math.max(0, Math.round(x * HEALTH_PARTS)));

/**
 * ENSAYO: se pierde la misma parte del contenido que de la salud que quedaba, hacia abajo. Pieza rota, todo; un roce
 * menor que una unidad, nada.
 */
export function spillUnits(units: number, integrityBefore: number, integrityAfter: number): number {
  const before = healthParts(integrityBefore);
  const after = integrityAfter <= 0 ? 0 : Math.max(1, healthParts(integrityAfter));
  if (after === 0) return units;
  if (after >= before) return 0;
  return Number((BigInt(units) * BigInt(before - after)) / BigInt(before));
}

/** Añade a los pendientes lo que ha dejado el daño de `tick`, en orden canónico. Lanza si se disparó más de lo que había. */
export function queueDamage(
  rules: InventoryRules,
  battle: BattleSystemsState,
  tick: number,
  input: DamageInput,
): BattleSystemsState {
  const pending: EngineOp[] = [...battle.pendingOps, ...(input.engine ?? [])];

  const fired = new Map<string, Map<string, number>>();
  for (const { vehicle, source, units } of input.shots ?? []) {
    const own = fired.get(vehicle) ?? new Map<string, number>();
    fired.set(vehicle, own.set(source, (own.get(source) ?? 0) + units));
  }
  for (const [holder, used] of fired) {
    for (const { container, units } of drainFeeds(feedsLeft(battle, holder), used)) {
      pending.push({ op: "consume", from: { holder, container }, units });
    }
  }

  // Varios impactos en la misma pieza son uno: de la salud más alta a la más baja, sin importar cómo se reparten.
  const hits = new Map<string, { holder: string; container: InstanceId; before: number; after: number }>();
  for (const { vehicleId: holder, component, integrityBefore, integrityAfter } of input.impacts ?? []) {
    if (component === null) continue;
    const key = JSON.stringify([holder, component]);
    const h = hits.get(key) ?? { holder, container: component, before: integrityBefore, after: integrityAfter };
    h.before = Math.max(h.before, integrityBefore);
    h.after = Math.min(h.after, integrityAfter);
    hits.set(key, h);
  }
  if (hits.size > 0) {
    // Como estará al aplicarlo: con los disparos, destrucciones y cesiones que se cumplen hasta el comienzo del siguiente.
    const next = previewInventory(rules, battle.inventory, tick + 1, numberEngineOps(battle.inventory, pending));
    for (const { holder, container, before, after } of hits.values()) {
      // Un destruido ya no tiene recipientes (`destroy` da cuenta de lo que llevaba) y una pieza que no guarda no derrama.
      const held = next.holders.find((x) => x.id === holder)?.containers.find((c) => c.id === container);
      const units = held ? spillUnits(held.units, before, after) : 0;
      if (units > 0) pending.push({ op: "lose", from: { holder, container }, units });
    }
  }

  // `destroy` se aplica antes que `lose` y ya cuenta todo el contenido, aunque el daño se anotara en otra llamada.
  const destroyed = new Set(pending.flatMap((op) => (op.op === "destroy" ? [op.holder] : [])));
  const kept = pending.filter((op) => op.op !== "lose" || !destroyed.has(op.from.holder));
  return { ...battle, pendingOps: addPendingOps([], kept) };
}
