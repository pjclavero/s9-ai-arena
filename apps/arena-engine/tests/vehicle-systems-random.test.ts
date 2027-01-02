/**
 * Bloques 26 y 27 · partidas al azar sobre el MOTOR COMPLETO: física, disparos, daño, destrucción y reaparición reales, con
 * cesiones, traslados, gastos en el tiempo y cancelaciones metidos en la única puerta del inventario (`stepCargo`).
 * Buscan lo que apareció en la tanda 1 con la carga aislada: ceder, recibir daño y gastar en el mismo tick.
 * La segunda tanda no mete nada por ahí: son los bots quienes reparan, mueven carga y cancelan con sus órdenes.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { battleSystemsInput, vehicleSpecOf } from "../../../packages/vehicle-systems/battle-input.js";
import type { CargoInput, CargoStep } from "../../../packages/vehicle-systems/cargo.js";
import type { VehicleConfig } from "../../../packages/vehicle-systems/catalog.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "../../../packages/vehicle-systems/examples/vehicles.js";
import { auditHandling } from "../../../packages/vehicle-systems/handling.js";
import {
  auditInventory,
  availableUnits,
  createInventory,
  vehicleHolder,
  type InventoryOp,
} from "../../../packages/vehicle-systems/inventory.js";
import type { BattleSystemsState } from "../../../packages/vehicle-systems/tick.js";
import { mgToKg } from "../../../packages/vehicle-systems/units.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { emptyArena } from "../src/fixtures.js";
import { Battle, type BattleConfig } from "../src/sim/battle.js";
import { initPhysics } from "../src/sim/physics.js";

/** Lo que la prueba mete en la siguiente llamada, y lo que salió de ella. */
const door = vi.hoisted(() => ({
  ops: null as null | ((b: BattleSystemsState, tick: number) => Pick<CargoInput, "bots" | "engine">),
  after: null as null | ((r: CargoStep, before: BattleSystemsState, bots: readonly InventoryOp[]) => void),
}));
vi.mock("../../../packages/vehicle-systems/cargo.js", async (original) => {
  const real = await original<typeof import("../../../packages/vehicle-systems/cargo.js")>();
  return {
    ...real,
    stepCargo: (...[rules, battle, tick, input]: Parameters<typeof real.stepCargo>) => {
      const extra = door.ops?.(battle, tick) ?? {};
      const bots = [...(input.bots ?? []), ...(extra.bots ?? [])];
      const r = real.stepCargo(rules, battle, tick, {
        ...input,
        bots,
        engine: [...(input.engine ?? []), ...(extra.engine ?? [])],
      });
      door.after?.(r, battle, bots);
      return r;
    },
  };
});

const DIESEL = "fuel.trial_diesel@1";
/** Con sitio para recibir: con los depósitos llenos, ninguna cesión grande se aceptaría. */
const partlyFilled = (c: VehicleConfig): VehicleConfig => ({
  ...c,
  stock: c.stock.map((s) => (s.resourceRef === DIESEL ? { ...s, units: s.container === "tank" ? 40_000 : 10_000 } : s)),
});
const HOLD = partlyFilled(VEHICLE_HOLD);
const RACK = partlyFilled(VEHICLE_RACK);
const CARS = ["veh_1", "veh_2"] as const;
const BATTLES = 30;
const TICKS = 150;
const rules = { resources: EXAMPLE_CATALOG.resources, seed: "azar" };

const config = (): BattleConfig => {
  const systems = battleSystemsInput(EXAMPLE_CATALOG, [
    { botId: "b1", config: HOLD },
    { botId: "b2", config: RACK },
  ]);
  return {
    battleId: "azar",
    seed: "azar",
    ruleset: loadRuleset("tdm_mvp@1", {
      timeLimitTicks: TICKS,
      respawn: { enabled: true, delayTicks: 5, rearmPolicy: "self" },
    }),
    map: emptyArena(),
    participants: CARS.map((id, i) => ({
      id,
      botId: `b${i + 1}`,
      team: i ? "blue" : "red",
      spec: vehicleSpecOf(systems.vehicles[i].config, EXAMPLE_CATALOG),
    })),
    hashEveryNTicks: 1,
    systems,
  } as BattleConfig;
};

const random = (seed: number) => {
  let x = seed;
  return (max: number) => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return Math.floor((x / 2 ** 32) * max);
  };
};

/** Operaciones al azar de los dos vehículos: dentro de cada uno y entre ellos. */
function opsFor(next: (max: number) => number) {
  let seq = 0;
  return (b: BattleSystemsState): Pick<CargoInput, "bots" | "engine"> => {
    const bots: InventoryOp[] = [];
    for (const actor of CARS) {
      const other = actor === "veh_1" ? "veh_2" : "veh_1";
      const id = { actor, seq: ++seq };
      const tank = { holder: actor, container: "tank" };
      const can = { holder: actor, container: "jerry_1" };
      const units = 1 + next(60_000);
      const roll = next(24);
      if (roll < 3) {
        const to = { holder: other, container: "tank" };
        // Ceder TODO deja el depósito entero reservado: ahí es donde interrumpir y gastar a la vez se pisaban.
        const all = b.inventory.holders.some((h) => h.id === actor && !h.destroyed)
          ? availableUnits(b.inventory, tank)
          : 0;
        const given = all > 0 && next(3) > 0 ? all : units;
        bots.push({ id, op: "transfer", from: tank, to, resource: DIESEL, units: given, acceptedBy: other });
      } else if (roll < 6) {
        const [from, to] = next(2) ? [tank, can] : [can, tank];
        bots.push({ id, op: "transfer", from, to, resource: DIESEL, units });
      } else if (roll === 6) {
        const from = { holder: actor, container: "repair_kit" };
        bots.push({ id, op: "use", from, units: 1 + next(5), ticks: 1 + next(30) });
      } else if (roll === 7) {
        const carrier = next(2) ? "hold" : "rack";
        bots.push({ id, op: "haul", from: can, to: { holder: actor, carrier, as: "jerry_1" } });
      }
    }
    const open = b.inventory.reservations;
    const cancel = open.length > 0 && next(8) === 0;
    return { bots, engine: cancel ? [{ op: "cancel", reservation: open[next(open.length)].id }] : [] };
  };
}

/** Un bot que a ratos se para, y entonces repara, mueve carga o cancela lo que tenga abierto. */
function handler(next: (max: number) => number, note: (what: string) => void) {
  let still = false;
  let n = 0;
  return (o: any) => {
    for (const r of o.systems.results) note(r.status);
    if (next(still ? 20 : 4) === 0) still = !still;
    const open = o.systems.activeOrders[0]?.orderId;
    const component = "jerry_1";
    const orders: object[] = [];
    if (next(3) === 0) {
      const orderId = `o${++n}`;
      const roll = next(8);
      if (roll < 4) {
        const target = ["cannon", "radar_front", "tank"][next(3)];
        orders.push({ orderId, action: "repair", component: "repair_kit", target });
      } else if (roll === 4) orders.push({ orderId, action: "stow", component, target: next(2) ? "hold" : "rack" });
      else if (roll < 7) {
        const [from, target] = next(2) ? ["tank", component] : [component, "tank"];
        orders.push({ orderId, action: "transfer", component: from, target, units: 1 + next(20_000) });
      } else if (open) orders.push({ orderId, action: "cancel", cancelOrderId: open });
    }
    const move = still ? { throttle: 0, steer: 0 } : { throttle: next(3) - 1, steer: next(3) - 1 };
    return { forTick: o.tick, move, fire: next(4) ? [] : ["turret_main"], ...(orders.length ? { orders } : {}) };
  };
}

async function play(seed: number, seen: Map<string, number>, byBots = false) {
  const note = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
  const next = random(seed);
  const initial = createInventory(rules, [
    vehicleHolder(EXAMPLE_CATALOG, HOLD, "veh_1"),
    vehicleHolder(EXAMPLE_CATALOG, RACK, "veh_2"),
  ]);
  const b = await Battle.create(config());
  for (const id of CARS) {
    const decide = byBots && handler(next, note);
    if (decide) {
      b.attachBot(id, { botId: id, decide } as any);
      continue;
    }
    b.attachBot(id, {
      botId: id,
      decide: (o: any) => ({
        forTick: o.tick,
        move: { throttle: next(3) - 1, steer: next(3) - 1 },
        fire: next(2) ? ["turret_main"] : [],
      }),
    } as any);
  }
  door.ops = byBots ? null : opsFor(next);
  door.after = (r, before, bots) => {
    if (byBots) {
      const had = new Set(before.inventory.reservations.map((x) => x.id));
      for (const x of r.battle.inventory.reservations) if (!had.has(x.id)) note(x.kind);
    } else r.botResults.forEach((x, i) => x.ok && note(bots[i].op));
    const spilt = before.pendingOps.some((op) => op.op === "lose");
    if (spilt) note("lose");
    if (spilt && before.inventory.reservations.some((x) => x.kind === "transfer")) note("ceder+daño");
    // El caso de la tanda 1: un depósito entero reservado que se suelta en este mismo tick.
    for (const id of CARS) {
      const gone = (x: { from: { holder: string; container: string } }) =>
        x.from.holder === id && x.from.container === "tank";
      if (!before.inventory.reservations.some(gone) || r.battle.inventory.reservations.some(gone)) continue;
      if (availableUnits(before.inventory, { holder: id, container: "tank" }) === 0) note("soltar todo");
    }
  };
  for (let t = 0; t < TICKS && !b.isFinished(); t++) {
    b.step();
    for (const id of CARS) {
      const v = b.getVehicle(id)!;
      if (!v.alive || next(byBots ? 60 : 10) > 0) continue;
      // Daño de verdad, por la puerta del motor; a veces mortal.
      const { position } = b.getPhysics().pose(id)!;
      const other = id === "veh_1" ? "veh_2" : "veh_1";
      const from = { x: position.x + next(3) - 1, y: position.y + next(3) - 1 };
      const amount = next(12) === 0 ? 1e6 : 10 + next(60);
      (b as any).damageVehicle(v, amount, from, (b as any).poses(), other, other === "veh_1" ? "red" : "blue");
      // Hecho fuera de `step`: se cierra aquí, como haría la fase `damage`.
      (b as any).systems.close((b as any).tick);
      note(v.alive ? "daño" : "destroy");
    }
    const { battle } = (b as any).systems as { battle: BattleSystemsState };
    const problems = auditInventory(rules, battle.inventory, { initial, pendingOps: battle.pendingOps });
    expect(problems, `semilla ${seed}, tick ${t}`).toEqual([]);
    for (const id of CARS) {
      const v = b.getVehicle(id)!;
      const own = id === "veh_1" ? HOLD : RACK;
      const wrong = auditHandling(EXAMPLE_CATALOG, own, id, v.systems!.handling, battle.inventory);
      expect(wrong, `semilla ${seed}, tick ${t}`).toEqual([]);
      if (!v.alive) continue;
      const mass = b.getPhysics().get(id)!.rb.mass();
      // Rapier guarda la inversa de la masa en float32: a esta escala, menos de un gramo.
      expect(Math.abs(mass - mgToKg(v.systems!.massMg)), `semilla ${seed}, tick ${t}`).toBeLessThan(1e-3);
    }
  }
  const hash = b.stateHashes.at(-1);
  b.free();
  return hash;
}

describe("partidas al azar sobre el motor completo", () => {
  beforeAll(async () => initPhysics());

  it(`[AZAR] ${BATTLES} partidas: el motor nunca pide algo imposible, el inventario cuadra y se repiten`, async () => {
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= BATTLES; seed++) {
      const hash = await play(seed, seen);
      if (seed <= 3) expect(await play(seed, new Map()), `semilla ${seed}`).toEqual(hash);
    }
    // Sin esto la prueba podría pasar porque no ocurrió nada.
    for (const what of ["transfer", "haul", "use", "lose", "daño", "destroy", "ceder+daño", "soltar todo"]) {
      expect(seen.get(what) ?? 0, `${what} en ${JSON.stringify([...seen])}`).toBeGreaterThanOrEqual(5);
    }
  }, 120_000);

  it(`[AZAR-ORDENES] ${BATTLES} partidas en las que sólo los bots reparan, mueven carga y cancelan`, async () => {
    const seen = new Map<string, number>();
    for (let seed = 101; seed <= 100 + BATTLES; seed++) {
      const hash = await play(seed, seen, true);
      if (seed <= 103) expect(await play(seed, new Map(), true), `semilla ${seed}`).toEqual(hash);
    }
    const all = ["accepted", "rejected", "completed", "interrupted", "cancelled", "transfer", "haul", "use", "destroy"];
    for (const what of all) {
      expect(seen.get(what) ?? 0, `${what} en ${JSON.stringify([...seen])}`).toBeGreaterThanOrEqual(5);
    }
  }, 120_000);
});
