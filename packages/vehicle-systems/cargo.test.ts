import { describe, expect, it } from "vitest";
import {
  ammoLeft,
  massesOf,
  queueDamage,
  spillUnits,
  stepCargo,
  type CargoImpact,
  type CargoInput,
  type DamageInput,
} from "./cargo.js";
import { FUEL_REF, exampleHolder, exampleInventory, exampleInventoryRules as rules } from "./examples/inventory.js";
import { EXAMPLE_CATALOG } from "./examples/vehicles.js";
import { auditInventory, type InventoryOp } from "./inventory.js";
import {
  createBattleSystems,
  restoreBattleSystems,
  serializeBattleSystems,
  type BattleSystemsState,
  type EngineOp,
} from "./tick.js";

const FUEL = "fuel.trial_diesel";
const start = () => createBattleSystems(exampleInventory())!;
const box = (b: BattleSystemsState, holder: string, id: string) =>
  b.inventory.holders.find((h) => h.id === holder)!.containers.find((c) => c.id === id)!;
/** Recurso que dispara el cañón del ejemplo: el que hay en el cargador. */
const AMMO = box(start(), "alfa", "magazine").resource!.split("@")[0];
const SHOT_MG = EXAMPLE_CATALOG.resources.find((r) => r.id === AMMO)!.massMgPerUnit;
const FUEL_MG = EXAMPLE_CATALOG.resources.find((r) => r.id === FUEL)!.massMgPerUnit;

const idle: CargoInput["spend"] = () => new Map();
const burn =
  (units: Record<string, number>): CargoInput["spend"] =>
  (vehicle, have) =>
    new Map([[FUEL, Math.min(have.get(FUEL) ?? 0, units[vehicle] ?? 0)]]);

/** Un tick sin fallos del motor y con el libro cuadrado. */
function step(b: BattleSystemsState, tick: number, spend = idle, more: Omit<CargoInput, "spend"> = {}) {
  const r = stepCargo(rules, b, tick, { ...more, spend });
  expect(r.engineRejected).toEqual([]);
  expect(auditInventory(rules, r.battle.inventory, { initial: exampleInventory() })).toEqual([]);
  return r;
}
const queue = (b: BattleSystemsState, tick: number, input: DamageInput) => queueDamage(rules, b, tick, input);
const hit = (vehicleId: string, component: string | null, from: number, to: number): CargoImpact => ({
  vehicleId,
  component,
  integrityBefore: from,
  integrityAfter: to,
});
const zone = (m: ReturnType<typeof massesOf>, id: string, z: string) =>
  m.get(id)!.zones.find((x) => x.zone === z)!.massMg;

describe("carga · gasto y masa", () => {
  it("lo quemado sale del depósito en el mismo tick y quita su masa, en su zona y en ninguna otra", () => {
    const before = massesOf(rules, start().inventory);
    const { battle, masses } = step(start(), 1, burn({ alfa: 250 }));
    expect(box(battle, "alfa", "tank").units).toBe(99_750);
    expect(before.get("alfa")!.totalMg - masses.get("alfa")!.totalMg).toBe(250 * FUEL_MG);
    for (const { zone: z, massMg } of before.get("alfa")!.zones) {
      const lost = z === box(battle, "alfa", "tank").zone ? 250 * FUEL_MG : 0;
      expect(massMg - zone(masses, "alfa", z), z).toBe(lost);
    }
    expect(masses.get("bravo")).toEqual(before.get("bravo"));
    expect([...masses.keys()]).toEqual(["alfa", "bravo"]);
  });

  it("el depósito se vacía hasta cero, el bidón no alimenta y con cero no se gasta nada", () => {
    let b = start();
    const offered: number[] = [];
    for (let t = 1; t <= 12; t++) {
      b = step(b, t, (v, have) => {
        if (v === "alfa") offered.push(have.get(FUEL) ?? 0);
        return burn({ alfa: 9_000 })(v, have);
      }).battle;
    }
    expect(offered).toEqual([...Array.from({ length: 12 }, (_, i) => 100_000 - 9_000 * i)]);
    b = step(b, 13, burn({ alfa: 9_000 })).battle;
    expect([box(b, "alfa", "tank").units, box(b, "alfa", "tank").resource]).toEqual([0, null]);
    expect(box(b, "alfa", "jerry_1").units).toBe(50_000 - 0);
    expect(step(b, 14, burn({ alfa: 9_000 })).battle.inventory.ledger).toEqual(b.inventory.ledger);
  });

  it("gastar más de lo ofrecido se rechaza en el acto", () => {
    expect(() => stepCargo(rules, start(), 1, { spend: () => new Map([[FUEL, 100_001]]) })).toThrow();
  });

  it("el disparo se anota en su tick y pesa menos en el siguiente; mientras, ya no se puede disparar otra vez", () => {
    const b = start();
    expect(ammoLeft(b, "alfa").get(AMMO)).toBe(40);
    const shot = { vehicle: "alfa", source: AMMO, units: 1 };
    const queued = queue(b, 0, { shots: [shot, { ...shot, units: 2 }] });
    expect(queued.inventory).toBe(b.inventory);
    expect([ammoLeft(queued, "alfa").get(AMMO), ammoLeft(queued, "bravo").get(AMMO)]).toEqual([37, 40]);
    const { battle, masses } = step(queued, 1);
    expect([box(battle, "alfa", "magazine").units, battle.pendingOps]).toEqual([37, []]);
    expect(ammoLeft(battle, "alfa").get(AMMO)).toBe(37);
    const full = massesOf(rules, b.inventory).get("alfa")!.totalMg;
    expect(full - masses.get("alfa")!.totalMg).toBe(3 * SHOT_MG);
  });

  it("disparar más de lo que queda, contando lo pendiente, lanza", () => {
    const b = queue(start(), 0, { shots: [{ vehicle: "alfa", source: AMMO, units: 39 }] });
    expect(() => queue(b, 0, { shots: [{ vehicle: "alfa", source: AMMO, units: 2 }] })).toThrow();
    expect(() => queue(b, 0, { shots: [{ vehicle: "nadie", source: AMMO, units: 1 }] })).toThrow();
  });
});

describe("carga · derrame por daño (ENSAYO)", () => {
  it("se pierde la misma parte que de la salud que quedaba; rota, todo; un roce menor que una unidad, nada", () => {
    expect(spillUnits(100_000, 1, 0.75)).toBe(25_000);
    expect(spillUnits(75_000, 0.75, 0.25)).toBe(50_000);
    expect(spillUnits(40, 1, 0.98)).toBe(0);
    expect(spillUnits(40, 0.5, 0)).toBe(40);
    expect(spillUnits(100_000, 1, 1e-9)).toBeLessThan(100_000); // sigue viva: no lo pierde todo
    expect([spillUnits(100, 0.5, 0.5), spillUnits(100, 0.4, 0.6), spillUnits(0, 1, 0)]).toEqual([0, 0, 0]);
    expect(spillUnits(Number.MAX_SAFE_INTEGER, 1, 0.5)).toBe(4_503_599_627_370_495);
  });

  it("el tick siguiente ya pesa menos, y quien conduce sólo cuenta con lo que queda", () => {
    const b = queue(start(), 5, { impacts: [hit("alfa", "tank", 1, 0.75)] });
    let offered = 0;
    const { battle, masses } = step(b, 6, (v, have) => {
      if (v === "alfa") offered = have.get(FUEL)!;
      return new Map();
    });
    expect([offered, box(battle, "alfa", "tank").units]).toEqual([75_000, 75_000]);
    expect(battle.inventory.ledger.find((l) => l.resource === FUEL_REF)!.lostUnits).toBe(25_000);
    expect(massesOf(rules, start().inventory).get("alfa")!.totalMg - masses.get("alfa")!.totalMg).toBe(
      25_000 * FUEL_MG,
    );
  });

  it("el derrame sale de lo que queda tras los disparos del mismo tick", () => {
    const shots = [{ vehicle: "alfa", source: AMMO, units: 10 }];
    const b = queue(start(), 5, { shots, impacts: [hit("alfa", "magazine", 1, 0)] });
    const { battle } = step(b, 6);
    const l = battle.inventory.ledger.find((x) => x.resource.startsWith(AMMO))!;
    expect([box(battle, "alfa", "magazine").units, l.consumedUnits, l.lostUnits]).toEqual([0, 10, 30]);
  });

  it("si una cesión se cumple antes de aplicarlo, el derrame cuenta lo que de verdad queda", () => {
    const gift: InventoryOp = {
      id: { actor: "alfa", seq: 1 },
      op: "transfer",
      from: { holder: "alfa", container: "tank" },
      to: { holder: "bravo", container: "tank" },
      resource: FUEL_REF,
      units: 20_000,
      acceptedBy: "bravo",
    };
    let b = step(start(), 0, idle, { bots: [gift] }).battle;
    b = queue(step(b, 100).battle, 100, { impacts: [hit("alfa", "tank", 1, 0)] });
    b = step(b, 101).battle;
    expect([box(b, "alfa", "tank").units, b.inventory.reservations]).toEqual([0, []]);
  });

  it("dos impactos en la misma pieza suman igual lleguen como lleguen; motor, casco o desconocidos no derraman", () => {
    const hits = [hit("alfa", "tank", 1, 0.8), hit("alfa", "tank", 0.8, 0.5)];
    const noise = [hit("alfa", "cannon", 1, 0), hit("alfa", null, 1, 0), hit("nadie", "tank", 1, 0)];
    const one = queue(start(), 5, { impacts: [...hits, ...noise] });
    expect(one.pendingOps).toEqual([{ op: "lose", from: { holder: "alfa", container: "tank" }, units: 50_000 }]);
    expect(queue(start(), 5, { impacts: [...noise, ...hits].reverse() })).toEqual(one);
  });

  it("destruido en el mismo tick: lo lleva todo `destroy`, sin derrame ni fallo del motor, y sin masa de carga", () => {
    const destroy: EngineOp = { op: "destroy", holder: "alfa", wreckId: "alfa_resto", storagePermille: 0 };
    const shots = [{ vehicle: "alfa", source: AMMO, units: 1 }];
    const b = queue(start(), 5, { shots, impacts: [hit("alfa", "tank", 1, 0)], engine: [destroy] });
    const called: [string, number][] = [];
    const { battle, masses } = step(b, 6, (v, have) => {
      called.push([v, have.size]);
      return new Map();
    });
    expect(called[0]).toEqual(["alfa", 0]);
    expect(battle.inventory.holders.map((h) => h.id)).toEqual(["alfa", "bravo", "posta"]);
    expect(battle.inventory.ledger.find((x) => x.resource.startsWith(AMMO))).toMatchObject({
      consumedUnits: 1,
      lostUnits: 39,
    });
    const fixed = battle.inventory.holders[0].fixed.reduce((n, f) => n + f.massMg, 0);
    expect(masses.get("alfa")!.totalMg).toBe(fixed);
  });
});

describe("carga · lo ofrecido siempre se puede gastar", () => {
  const cede = (units: number): InventoryOp => ({
    id: { actor: "bravo", seq: 1 },
    op: "transfer",
    from: { holder: "bravo", container: "tank" },
    to: { holder: "alfa", container: "tank" },
    resource: FUEL_REF,
    units,
    acceptedBy: "alfa",
  });
  /** `bravo` cede todo su depósito. */
  const ceding = () => {
    const b = step(start(), 1, burn({ alfa: 90_000 })).battle;
    const r = step(b, 2, idle, { bots: [cede(100_000)] });
    expect(r.botResults[0].ok).toBe(true);
    return r.battle;
  };

  it("un impacto que interrumpe una cesión no deja gastar en ese tick lo que estaba reservado", () => {
    const b = queue(ceding(), 2, { impacts: [hit("bravo", "tank", 1, 0.5)] });
    const after = step(b, 3, burn({ bravo: 10 })).battle; // `step` exige que el motor no tenga rechazos
    expect(after.inventory.reservations).toEqual([]);
    const left = box(after, "bravo", "tank").units;
    expect(box(step(after, 4, burn({ bravo: 10 })).battle, "bravo", "tank").units).toBe(left - 10);
  });

  it("cancelar una cesión, lo mismo", () => {
    const engine: EngineOp[] = [{ op: "cancel", reservation: "bravo#1" }];
    const after = step(ceding(), 3, burn({ bravo: 10 }), { engine }).battle;
    expect(after.inventory.reservations).toEqual([]);
    expect(step(after, 4, burn({ bravo: 10 })).battle.inventory.ledger).not.toEqual(after.inventory.ledger);
  });

  it("daño y destrucción anotados en dos llamadas no dejan una pérdida imposible", () => {
    const destroy: EngineOp = { op: "destroy", holder: "alfa", wreckId: "alfa_resto", storagePermille: 0 };
    const b = queue(start(), 5, { impacts: [hit("alfa", "tank", 1, 0.5)] });
    step(queue(b, 5, { engine: [destroy] }), 6);
  });

  it("100 batallas al azar con disparos, daño, destrucción, reaparición y cesiones: el motor nunca pide algo imposible", () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 100; seed++) {
      let x = seed;
      const next = (max: number) => {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        return Math.floor((x / 2 ** 32) * max);
      };
      let b = start();
      let seq = 0;
      const health = new Map<string, number>();
      for (let t = 1; t <= 40; t++) {
        const bots: InventoryOp[] = [];
        for (const actor of ["alfa", "bravo"]) {
          const other = actor === "alfa" ? "bravo" : "alfa";
          const id = { actor, seq: ++seq };
          const from = { holder: actor, container: "tank" };
          const to = next(2) ? { holder: other, container: "tank" } : { holder: "posta", container: "tanque" };
          const resource = FUEL_REF;
          if (next(3) === 0) {
            bots.push({ id, op: "transfer", from, to, resource, units: 1 + next(99_999), acceptedBy: other });
          } else if (next(8) === 0) {
            bots.push({ id, op: "use", from, units: 1 + next(50_000), ticks: 1 + next(30) });
          }
        }
        const open = b.inventory.reservations;
        const engine: EngineOp[] =
          open.length > 0 && next(6) === 0 ? [{ op: "cancel", reservation: open[next(open.length)].id }] : [];
        const r = stepCargo(rules, b, t, { bots, engine, spend: burn({ alfa: next(20_000), bravo: next(20_000) }) });
        expect(r.engineRejected, `semilla ${seed}, tick ${t}`).toEqual([]);
        r.botResults.forEach((res, i) => res.ok && seen.add(bots[i].op));
        b = r.battle;
        for (const vehicle of ["alfa", "bravo"]) {
          const dead = b.inventory.holders.find((h) => h.id === vehicle)!.destroyed;
          if (dead) {
            if (next(4) === 0) {
              const holder = exampleHolder(vehicle as "alfa" | "bravo");
              b = queue(b, t, { engine: [{ op: "deploy", holder }] });
              health.delete(vehicle);
              seen.add("deploy");
            }
            continue;
          }
          const shots =
            (ammoLeft(b, vehicle).get(AMMO) ?? 0) > 0 && next(2) ? [{ vehicle, source: AMMO, units: 1 }] : [];
          const from = health.get(vehicle) ?? 1;
          const to = next(4) === 0 ? 0 : from * (next(100) / 100);
          const impacts = from > 0 && next(4) === 0 ? [hit(vehicle, "tank", from, to)] : [];
          if (impacts.length) health.set(vehicle, to);
          b = queue(b, t, { shots, impacts });
          if (b.pendingOps.some((op) => op.op === "lose")) seen.add("lose");
          if (next(15) === 0) {
            b = queue(b, t, { engine: [{ op: "destroy", holder: vehicle, wreckId: `r${++seq}`, storagePermille: 0 }] });
            seen.add("destroy");
          }
        }
        expect(auditInventory(rules, b.inventory, { initial: exampleInventory(), pendingOps: b.pendingOps })).toEqual(
          [],
        );
      }
    }
    expect([...seen].sort()).toEqual(["deploy", "destroy", "lose", "transfer", "use"]);
  });
});

describe("carga · estado", () => {
  const shots = [
    { vehicle: "bravo", source: AMMO, units: 1 },
    { vehicle: "alfa", source: AMMO, units: 2 },
  ];
  const impacts = [hit("bravo", "tank", 1, 0.9), hit("alfa", "tank", 1, 0.5)];

  it("los pendientes salen en el mismo orden lleguen como lleguen, y se añaden a los que había", () => {
    const one = queue(start(), 5, { shots, impacts });
    expect(queue(start(), 5, { shots: [...shots].reverse(), impacts: [...impacts].reverse() })).toEqual(one);
    expect(one.pendingOps).toHaveLength(4);
    const split = queue(queue(start(), 5, { shots }), 5, { impacts });
    expect(split).toEqual(one);
  });

  it("guardar entre el daño y el tick siguiente, restaurar y seguir da el mismo final", () => {
    const play = (b: BattleSystemsState, from: number, save: number) => {
      for (let t = from; t <= 60; t++) {
        b = step(b, t, burn({ alfa: 300, bravo: 700 })).battle;
        if (t % 10 === 3) b = queue(b, t, { shots });
        if (t === 23) b = queue(b, t, { impacts });
        if (t === save) b = restoreBattleSystems(serializeBattleSystems(b), rules);
      }
      return serializeBattleSystems(b);
    };
    const end = play(start(), 1, -1);
    for (const save of [1, 22, 23, 24, 33]) expect(play(start(), 1, save), `tick ${save}`).toBe(end);
  });

  it("una operación del motor que no se admite no pasa en silencio", () => {
    const op: EngineOp = { op: "consume", from: { holder: "alfa", container: "jerry_1" }, units: 1 };
    const r = stepCargo(rules, start(), 1, { engine: [op], spend: idle });
    expect(r.engineRejected).toEqual([{ op, code: "not_feeding" }]);
  });

  it("la respuesta de cada bot va en su sitio, mezclada con las del motor", () => {
    const bots: InventoryOp[] = [
      { id: { actor: "bravo", seq: 1 }, op: "cancel", reservation: "nada#1" },
      { id: { actor: "alfa", seq: 1 }, op: "use", from: { holder: "alfa", container: "tank" }, units: 5, ticks: 5 },
    ];
    const r = stepCargo(rules, start(), 1, { bots, spend: burn({ alfa: 10 }) });
    expect(r.botResults.map((x) => x.ok)).toEqual([false, true]);
  });
});
