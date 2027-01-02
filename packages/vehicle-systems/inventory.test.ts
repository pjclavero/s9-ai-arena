import { describe, expect, it } from "vitest";
import { CATALOG_VERSION, loadCatalog } from "../module-catalog/loadCatalog.js";
import { ARCHETYPES } from "../module-catalog/resolve/archetypes.js";
import { resolveVehicle } from "../module-catalog/resolve/index.js";
import { fromLoadout } from "./catalog.js";
import {
  FUEL_REF,
  PARTS_REF,
  REJECTED_HOLDERS,
  exampleHolder,
  exampleInventory,
  exampleInventoryRules as rules,
  exampleStation,
} from "./examples/inventory.js";
import { EXAMPLE_CATALOG, EXAMPLE_TOTALS, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import {
  INVENTORY_ERRORS,
  applyInventoryOp,
  applyInventoryTick,
  auditInventory,
  availableUnits,
  createInventory,
  disputeTurn,
  errorForBot,
  externallyLoadedZones,
  massByZone,
  settleInventory,
  vehicleHolder,
  type HolderState,
  type InventoryOp,
  type InventoryState,
} from "./inventory.js";
import { kgToMg, mgToKg } from "./units.js";
import { catalogFromModules, vehicleLedger } from "./validate.js";

const at = (holder: string, container: string) => ({ holder, container });
const holder = (s: InventoryState, id: string) => s.holders.find((h) => h.id === id)!;
const units = (s: InventoryState, id: string, container: string) =>
  holder(s, id)?.containers.find((c) => c.id === container)?.units;
const kg = (s: InventoryState, id: string) => mgToKg(massByZone(rules, holder(s, id)).totalMg);
const ledger = (s: InventoryState, r: string) => s.ledger.find((l) => l.resource === r)!;

const TANK_A = at("alfa", "tank");
const TANK_B = at("bravo", "tank");
let n = 0;
const id = (actor: string) => ({ actor, seq: ++n });
const give = (qty = 20_000): InventoryOp => ({
  id: id("alfa"),
  op: "transfer",
  from: TANK_A,
  to: TANK_B,
  resource: FUEL_REF,
  units: qty,
  acceptedBy: "bravo",
});

/** Aplica y exige que salga bien y que todo siga cuadrando. */
function ok(s: InventoryState, tick: number, op: InventoryOp): InventoryState {
  const r = applyInventoryOp(rules, s, tick, op);
  expect(r.ok === true ? "ok" : (r as { code: string }).code).toBe("ok");
  expect(auditInventory(rules, r.state)).toEqual([]);
  return r.state;
}
/** Exige ese fallo y que el estado sea EL MISMO, sin tocar. */
function fails(s: InventoryState, tick: number, op: InventoryOp, code: string): void {
  const before = JSON.stringify(s);
  const r = applyInventoryOp(rules, s, tick, op);
  expect(r).toMatchObject({ ok: false, code });
  expect(r.state).toBe(s);
  expect(JSON.stringify(s)).toBe(before);
}

describe("inventario · transferencia en el tiempo", () => {
  it("20 litros entre bots a 0,2 s/litro: 10 litros a los 4 s y 20 a los 8 s", () => {
    const s = ok(exampleInventory(), 0, give());
    const half = settleInventory(s, 120);
    expect([units(half, "alfa", "tank"), units(half, "bravo", "tank")]).toEqual([90_000, 110_000]);
    expect(units(settleInventory(s, 239), "bravo", "tank")).toBeLessThan(120_000);
    const end = settleInventory(s, 240);
    expect([units(end, "alfa", "tank"), units(end, "bravo", "tank")]).toEqual([80_000, 120_000]);
    expect(end.reservations).toEqual([]);
    expect(auditInventory(rules, end)).toEqual([]);
  });

  it("recoger de una estación es UNA operación: la mitad de tiempo", () => {
    const s = ok(exampleInventory(), 0, {
      id: id("bravo"),
      op: "transfer",
      from: at("posta", "tanque"),
      to: TANK_B,
      resource: FUEL_REF,
      units: 20_000,
    });
    expect(units(settleInventory(s, 119), "bravo", "tank")).toBeLessThan(120_000);
    expect(units(settleInventory(s, 120), "bravo", "tank")).toBe(120_000);
  });

  it("da igual avanzar tick a tick, a saltos o tras guardar y restaurar a mitad", () => {
    const start = ok(exampleInventory(), 0, give(19_999));
    let step = start;
    for (let t = 1; t <= 77; t++) step = settleInventory(step, t);
    const restored = JSON.parse(JSON.stringify(step)) as InventoryState;
    expect(settleInventory(start, 77)).toEqual(step);
    for (let t = 78; t <= 240; t++) step = settleInventory(step, t);
    expect(settleInventory(restored, 240)).toEqual(step);
    expect(units(step, "bravo", "tank")).toBe(119_999);
    expect(() => settleInventory(step, 239)).toThrow("tick_in_past");
  });

  it("carga interrumpida a los 4 s: 10 litros pasados, el resto en origen y nada apartado", () => {
    const s = ok(exampleInventory(), 0, give());
    const cut = ok(s, 120, { id: id("engine"), op: "cancel", reservation: s.reservations[0].id });
    expect([units(cut, "alfa", "tank"), units(cut, "bravo", "tank")]).toEqual([90_000, 110_000]);
    expect(availableUnits(cut, TANK_A)).toBe(90_000);
    expect(settleInventory(cut, 500).holders).toEqual(cut.holders);
  });

  it("los dos cancelan a la vez: sólo una surte efecto y el final no depende del orden", () => {
    const s = ok(exampleInventory(), 0, give());
    const reservation = s.reservations[0].id;
    const a: InventoryOp = { id: id("alfa"), op: "cancel", reservation };
    const b: InventoryOp = { id: id("bravo"), op: "cancel", reservation };
    const one = applyInventoryTick(rules, s, 60, [a, b]);
    const two = applyInventoryTick(rules, s, 60, [b, a]);
    expect(one.state).toEqual(two.state);
    expect(one.results.filter((r) => r.ok)).toHaveLength(1);
    expect(one.results.find((r) => !r.ok)).toMatchObject({ code: "reservation_not_active" });
    expect(units(one.state, "bravo", "tank")).toBe(105_000);
    expect(auditInventory(rules, one.state)).toEqual([]);
  });

  it("una pieza indivisible sigue en origen hasta completarse", () => {
    const s = ok(exampleInventory(), 0, {
      id: id("alfa"),
      op: "transfer",
      from: at("alfa", "repair_kit"),
      to: at("bravo", "repair_kit"),
      resource: PARTS_REF,
      units: 2,
      acceptedBy: "bravo",
    });
    const seen = [11, 12, 23, 24].map((t) => units(settleInventory(s, t), "bravo", "repair_kit"));
    expect(seen).toEqual([20, 21, 21, 22]);
    const cut = ok(s, 23, { id: id("bravo"), op: "cancel", reservation: s.reservations[0].id });
    expect([units(cut, "alfa", "repair_kit"), units(cut, "bravo", "repair_kit")]).toEqual([19, 21]);
  });
});

describe("inventario · reservas y duplicados", () => {
  it("lo reservado no se gasta ni se reserva otra vez, y el hueco del destino tampoco", () => {
    const s = ok(exampleInventory(), 0, give(15_000));
    fails(s, 0, { id: id("alfa"), op: "consume", from: TANK_A, units: 85_001 }, "insufficient_units");
    ok(s, 0, { id: id("alfa"), op: "consume", from: TANK_A, units: 85_000 });
    fails(exampleInventory(), 0, give(100_001), "insufficient_units");
    const supply = (qty: number, resource = FUEL_REF): InventoryOp => ({
      id: id("engine"),
      op: "supply",
      to: TANK_B,
      resource,
      units: qty,
    });
    fails(s, 0, supply(5_001), "container_full");
    fails(s, 0, supply(1, PARTS_REF), "mixed_resources");
    ok(s, 0, supply(5_000));
  });

  it("repetir una operación no la aplica dos veces, ni en el mismo tick ni después", () => {
    const op: InventoryOp = { id: id("alfa"), op: "consume", from: TANK_A, units: 1_000 };
    const s = ok(exampleInventory(), 5, op);
    const again = applyInventoryOp(rules, s, 5, { ...op });
    expect(again).toMatchObject({ ok: true, replayed: true });
    expect(again.state).toBe(s);
    fails(s, 5, { ...op, units: 2_000 }, "op_conflict");
    fails(s, 6, op, "stale_op");
    expect(units(s, "alfa", "tank")).toBe(99_000);
  });

  it("una operación fallida no gasta su número", () => {
    const op: InventoryOp = { id: id("alfa"), op: "consume", from: TANK_A, units: 100_001 };
    const s = exampleInventory();
    fails(s, 1, op, "insufficient_units");
    ok(s, 1, { ...op, units: 100_000 });
  });

  it("la memoria de operaciones no crece con los ticks", () => {
    let s = exampleInventory();
    for (let t = 1; t <= 200; t++) s = ok(s, t, { id: id("alfa"), op: "consume", from: TANK_A, units: 1 });
    expect(s.applied).toHaveLength(1);
    expect(s.applied[0].recent).toHaveLength(1);
  });

  it("un kit gasta según avanza y lo gastado hasta la interrupción no vuelve", () => {
    const from = at("alfa", "repair_kit");
    const s = ok(exampleInventory(), 0, { id: id("alfa"), op: "use", from, units: 2, ticks: 300 });
    const cut = ok(s, 200, { id: id("engine"), op: "cancel", reservation: s.reservations[0].id });
    expect(units(cut, "alfa", "repair_kit")).toBe(19);
    expect(ledger(cut, PARTS_REF)).toMatchObject({ initialUnits: 41, consumedUnits: 1 });
  });
});

describe("inventario · una manipulación a la vez", () => {
  const pour = (actor: string, from = at("posta", "tanque"), qty = 1_000): InventoryOp => ({
    id: id(actor),
    op: "transfer",
    from,
    to: at(actor, "tank"),
    resource: FUEL_REF,
    units: qty,
  });

  it("trocear la cesión en 20 de un litro no la acelera", () => {
    const first = applyInventoryTick(
      rules,
      exampleInventory(),
      0,
      Array.from({ length: 20 }, () => give(1_000)),
    );
    expect(first.results.filter((r) => r.ok)).toHaveLength(1);
    expect(first.results.filter((r) => r.ok === false && r.code === "busy")).toHaveLength(19);
    let s = first.state;
    // Insiste en cada tick: el último litro llega cuando llegaría de una vez, a los 240.
    for (let t = 1; t < 240; t++) s = applyInventoryTick(rules, s, t, [give(1_000), give(1_000)]).state;
    expect(units(s, "bravo", "tank")).toBeLessThan(120_000);
    expect(units(settleInventory(s, 240), "bravo", "tank")).toBe(120_000);
  });

  it("cuenta como origen y como destino, e incluye kit y traslado; gastar no cuenta", () => {
    const s = ok(exampleInventory(), 0, give());
    fails(s, 0, pour("alfa"), "busy");
    fails(s, 0, pour("bravo"), "busy");
    for (const who of ["alfa", "bravo"]) {
      fails(s, 0, { id: id(who), op: "use", from: at(who, "repair_kit"), units: 1, ticks: 9 }, "busy");
      const to = { holder: who, carrier: "hold", as: "otro" };
      fails(s, 0, { id: id(who), op: "haul", from: at("posta", "bidon"), to }, "busy");
      ok(s, 0, { id: id(who), op: "consume", from: at(who, "magazine"), units: 1 });
    }
    const repairing = ok(exampleInventory(), 0, {
      id: id("bravo"),
      op: "use",
      from: at("bravo", "repair_kit"),
      units: 1,
      ticks: 9,
    });
    fails(repairing, 0, give(), "busy");
    ok(repairing, 9, give());
  });

  it("una estación atiende a `maxConcurrent`; con un solo hueco decide el sorteo, no la llegada", () => {
    const station = { ...exampleStation(), maxConcurrent: 1 };
    const s = createInventory(rules, [exampleHolder("alfa"), exampleHolder("bravo"), station]);
    const winners = new Set<number>();
    for (let t = 0; t < 20; t++) {
      const ops = [pour("alfa"), pour("bravo")];
      const one = applyInventoryTick(rules, s, t, ops);
      expect(applyInventoryTick(rules, s, t, [...ops].reverse()).state).toEqual(one.state);
      const lost = one.results.filter((r) => r.ok === false);
      expect(lost).toMatchObject([{ code: "busy", holder: "posta" }]);
      winners.add(one.results.findIndex((r) => r.ok));
    }
    expect(winners.size).toBe(2);
    const both = applyInventoryTick(rules, exampleInventory(), 0, [pour("alfa"), pour("bravo")]);
    expect(both.results.every((r) => r.ok)).toBe(true);
  });
});

describe("inventario · entradas malformadas", () => {
  const broken: [string, unknown][] = [
    ["nula", null],
    ["hueca", {}],
    ["tipo desconocido", { id: { actor: "alfa", seq: 9001 }, op: "robar" }],
    ["tipo heredado", { id: { actor: "alfa", seq: 9002 }, op: "constructor" }],
    ["sin identidad", { op: "consume", from: TANK_A, units: 1 }],
    ["número en texto", { id: { actor: "alfa", seq: "1" }, op: "consume", from: TANK_A, units: 1 }],
    ["unidades BigInt", { id: { actor: "alfa", seq: 9003 }, op: "consume", from: TANK_A, units: 1n }],
    ["sin origen", { id: { actor: "alfa", seq: 9004 }, op: "consume", units: 1 }],
    ["origen nulo", { op: "consume", from: null, units: 1, id: { actor: "veh_1", seq: 1 } }],
    ["indefinida", undefined],
    ["campo de más", { id: { actor: "alfa", seq: 9005 }, op: "consume", from: TANK_A, units: 1, extra: 1n }],
    ["campo de más en el origen", { ...give(), from: { ...TANK_A, spec: 1 } }],
    ["decimal de más en el destino", { ...give(), to: { ...TANK_B, x: 0.5 } }],
    ["campo de más en la identidad", { ...give(), id: { actor: "alfa", seq: 9008, spec: 1 } }],
    ["despliegue vacío", { id: { actor: "engine", seq: 9006 }, op: "deploy", holder: {} }],
    ["despliegue nulo", { id: { actor: "engine", seq: 9007 }, op: "deploy", holder: null }],
  ];

  it.each(broken)("%s: se rechaza sin lanzar ni tocar nada", (_, op) => {
    fails(exampleInventory(), 1, op as InventoryOp, "invalid_op");
  });

  it("no cambian el resultado de las demás, lleguen donde lleguen", () => {
    const steps = (k: number): InventoryOp[] => [
      { id: { actor: "alfa", seq: k + 1 }, op: "consume", from: TANK_A, units: 90_000 },
      { id: { actor: "engine", seq: k + 1 }, op: "lose", from: TANK_A, units: 50_000 },
      { id: { actor: "engine", seq: k + 2 }, op: "supply", to: TANK_A, resource: FUEL_REF, units: 20_000 },
      { id: { actor: "alfa", seq: k + 2 }, op: "consume", from: TANK_A, units: 40_000 },
    ];
    const good = steps(0);
    const clean = applyInventoryTick(rules, exampleInventory(), 1, good);
    const bad = broken.map(([, op]) => op as InventoryOp);
    const orders = [[...bad, ...good], [...good, ...bad], good.flatMap((g, i) => [g, bad[i], bad[i + 4]]).reverse()];
    for (const ops of orders) {
      const r = applyInventoryTick(rules, exampleInventory(), 1, ops);
      expect(r.state).toEqual(clean.state);
      ops.forEach((op, i) => {
        if (bad.includes(op)) expect(r.results[i]).toMatchObject({ ok: false, code: "invalid_op" });
      });
    }
  });

  it("lo que entra en el estado siempre se puede guardar", () => {
    const extra = { spec: 1, x: 0.5 };
    const dirty = { ...exampleHolder("alfa"), ...extra } as HolderState;
    dirty.containers = dirty.containers.map((c) => ({
      ...c,
      ...extra,
      portable: c.portable && { ...c.portable, ...extra },
    }));
    dirty.carriers = dirty.carriers.map((k) => ({ ...k, ...extra }));
    dirty.fixed = dirty.fixed.map((f) => ({ ...f, ...extra }));
    dirty.externalLimits = dirty.externalLimits.map((z) => ({ ...z, ...extra }));
    expect(createInventory(rules, [dirty])).toEqual(createInventory(rules, [exampleHolder("alfa")]));
    const s = createInventory(rules, [exampleHolder("bravo"), exampleStation()]);
    const deployed = ok(s, 0, { id: { actor: "engine", seq: 1 }, op: "deploy", holder: exampleHolder("alfa") });
    const cleaned = applyInventoryOp(rules, s, 0, { id: { actor: "engine", seq: 1 }, op: "deploy", holder: dirty });
    expect(cleaned.state.holders).toEqual(deployed.holders);
  });

  it("un tick pasado se rechaza entero", () => {
    const s = settleInventory(exampleInventory(), 5);
    const r = applyInventoryTick(rules, s, 4, [give()]);
    expect(r.state).toBe(s);
    expect(r.results).toMatchObject([{ ok: false, code: "tick_in_past" }]);
  });

  it("la versión se escribe de una sola forma, en recursos y en bidones", () => {
    const s = exampleInventory();
    for (const v of ["@01", "@1.0", "@+1", "@ 1", "@1e0", "@0", "", "@1@1"]) {
      const resource = `fuel.trial_diesel${v}`;
      fails(s, 0, { ...give(1), resource } as InventoryOp, "unknown_resource");
      fails(s, 0, { id: id("engine"), op: "supply", to: TANK_A, resource, units: 1 }, "unknown_resource");
      const full = exampleHolder("alfa");
      full.containers.find((c) => c.id === "tank")!.resource = resource;
      expect(() => createInventory(rules, [full]), v).toThrow("unknown_resource");
      const can = exampleHolder("alfa");
      can.containers.find((c) => c.portable)!.portable!.ref = `can.trial_jerry${v}`;
      expect(() => createInventory(rules, [can]), v).toThrow("invalid_op");
    }
  });

  it("el nombre del motor no sirve ni para un resto", () => {
    const op: InventoryOp = { id: id("engine"), op: "destroy", holder: "alfa", wreckId: "engine", storagePermille: 1 };
    fails(exampleInventory(), 0, op, "invalid_id");
  });

  it("la auditoría avisa de una pérdida negativa aunque la suma cuadre", () => {
    const s = structuredClone(exampleInventory());
    Object.assign(ledger(s, FUEL_REF), { lostUnits: -5, consumedUnits: 5 });
    expect(auditInventory(rules, s)).toEqual([`${FUEL_REF}: lostUnits no es válido (-5)`]);
  });
});

describe("inventario · último objeto disputado", () => {
  const SHELF = at("posta", "estante");
  const ask = (actor: string): InventoryOp => ({
    id: id(actor),
    op: "transfer",
    from: SHELF,
    to: at(actor, "repair_kit"),
    resource: PARTS_REF,
    units: 1,
  });

  it("gana uno solo, el mismo sea cual sea el orden de llegada", () => {
    const winners = new Set<number>();
    for (let tick = 0; tick < 20; tick++) {
      const a = ask("alfa");
      const b = ask("bravo");
      const one = applyInventoryTick(rules, exampleInventory(), tick, [a, b]);
      const two = applyInventoryTick(rules, exampleInventory(), tick, [b, a]);
      expect(one.state).toEqual(two.state);
      expect(one.results.filter((r) => r.ok)).toHaveLength(1);
      expect(auditInventory(rules, settleInventory(one.state, 100))).toEqual([]);
      winners.add(one.results.findIndex((r) => r.ok));
    }
    expect(winners.size).toBe(2);
  });

  it("el sorteo no favorece a un identificador", () => {
    let wins = 0;
    for (let t = 0; t < 2000; t++) if (disputeTurn("s", t, SHELF, "a") < disputeTurn("s", t, SHELF, "b")) wins++;
    expect(Math.abs(wins - 1000)).toBeLessThan(120);
  });

  it("quien reservó en un tick anterior conserva lo suyo", () => {
    fails(ok(exampleInventory(), 3, ask("bravo")), 4, ask("alfa"), "insufficient_units");
  });
});

describe("inventario · destrucción y restos", () => {
  const boom = (who: string, storagePermille = 1000, wreckId = `resto_${who}`): InventoryOp => ({
    id: id("engine"),
    op: "destroy",
    holder: who,
    wreckId,
    storagePermille,
  });

  it("destruido el donante a los 4 s: lo entregado, entregado; de lo que quedaba, sólo la fracción", () => {
    const s = ok(ok(exampleInventory(), 0, give()), 120, boom("alfa"));
    expect(s.reservations).toEqual([]);
    expect(units(s, "bravo", "tank")).toBe(110_000);
    // 90 L del depósito y 50 L del bidón, juntos en un solo montón.
    expect(holder(s, "resto_alfa").containers.map((c) => [c.resource, c.units])).toEqual([
      [FUEL_REF, 70_000],
      [PARTS_REF, 10],
      ["shells.trial_ap@1", 20],
    ]);
    expect(ledger(s, FUEL_REF).lostUnits).toBe(70_000);
  });

  it("destruido el receptor, el donante conserva lo no entregado; destruidos los dos, da igual el orden", () => {
    const s = ok(exampleInventory(), 0, give());
    expect(units(ok(s, 120, boom("bravo")), "alfa", "tank")).toBe(90_000);
    const a = boom("alfa");
    const b = boom("bravo");
    const one = applyInventoryTick(rules, s, 120, [a, b]).state;
    expect(one).toEqual(applyInventoryTick(rules, s, 120, [b, a]).state);
    expect(auditInventory(rules, one)).toEqual([]);
  });

  it("los restos se sacan una sola vez, aunque se pida destruir o recoger dos veces", () => {
    const s = ok(exampleInventory(), 0, boom("alfa", 200));
    fails(s, 0, boom("alfa", 1000, "otro"), "holder_destroyed");
    const pick = (qty: number): InventoryOp => ({
      id: id("bravo"),
      op: "transfer",
      from: at("resto_alfa", "r1"),
      to: TANK_B,
      resource: FUEL_REF,
      units: qty,
    });
    const taking = ok(s, 1, pick(15_000));
    fails(taking, 2, pick(1), "busy");
    const done = settleInventory(taking, 400);
    expect(units(done, "bravo", "tank")).toBe(115_000);
    fails(done, 401, pick(1), "insufficient_units");
    const gone = ok(done, 402, boom("resto_alfa"));
    expect(holder(gone, "resto_alfa")).toBeUndefined();
    expect(ledger(gone, PARTS_REF).lostUnits).toBe(20);
  });

  it("lo disparado en el tick en que lo destruyen está gastado y no aparece entre los restos", () => {
    const from = at("alfa", "magazine");
    const shot: InventoryOp = { id: id("engine"), op: "consume", from, units: 2 };
    const burnt: InventoryOp = { id: id("engine"), op: "consume", from: TANK_A, units: 10_000 };
    const ops = [boom("alfa"), shot, burnt];
    for (const order of [ops, [...ops].reverse()]) {
      const { state, results } = applyInventoryTick(rules, exampleInventory(), 1, order);
      expect(results.every((r) => r.ok)).toBe(true);
      // 38 disparos y 140 L quedaban: la mitad de cada uno.
      expect(ledger(state, "shells.trial_ap@1")).toMatchObject({ consumedUnits: 2, lostUnits: 19 });
      expect(units(state, "resto_alfa", "r3")).toBe(19);
      expect(ledger(state, FUEL_REF)).toMatchObject({ consumedUnits: 10_000, lostUnits: 70_000 });
      expect(units(state, "resto_alfa", "r1")).toBe(70_000);
      expect(auditInventory(rules, state)).toEqual([]);
    }
  });

  it("lo mismo con una fuga que se lleva el resto; lo que pide un bot va después", () => {
    const from = at("alfa", "magazine");
    const leak: InventoryOp = { id: id("engine"), op: "lose", from, units: 38 };
    const spend = (actor: string): InventoryOp => ({ id: id(actor), op: "consume", from, units: 2 });
    const fired = applyInventoryTick(rules, exampleInventory(), 1, [leak, spend("engine")]);
    expect(fired.results.every((r) => r.ok)).toBe(true);
    expect(units(fired.state, "alfa", "magazine")).toBe(0);
    // Una fuga calculada sin descontar el disparo no cabe: manda lo ya disparado.
    const late = applyInventoryTick(rules, exampleInventory(), 1, [{ ...leak, units: 39 }, spend("engine")]);
    expect(late.results).toMatchObject([{ ok: false, code: "insufficient_units" }, { ok: true }]);
    const asked = applyInventoryTick(rules, exampleInventory(), 1, [spend("alfa"), boom("alfa")]);
    expect(asked.results).toMatchObject([{ ok: false, code: "holder_destroyed" }, { ok: true }]);
  });

  it("destrucción completa: no queda resto", () => {
    const s = ok(exampleInventory(), 0, boom("alfa", 0));
    expect(holder(s, "resto_alfa")).toBeUndefined();
    expect(ledger(s, FUEL_REF).lostUnits).toBe(150_000);
  });

  it("una fuga quita masa y, si alcanza lo reservado, interrumpe la cesión", () => {
    const s = ok(exampleInventory(), 0, give(15_000));
    const leak = (qty: number): InventoryOp => ({ id: id("engine"), op: "lose", from: TANK_A, units: qty });
    const small = ok(s, 0, leak(85_000));
    expect(small.reservations).toHaveLength(1);
    expect(kg(small, "alfa")).toBe(EXAMPLE_TOTALS.massKg - 68);
    expect(ok(s, 0, leak(85_001)).reservations).toHaveLength(0);
  });

  it("al reaparecer, sus existencias cuentan como entrada y no se puede entrar dos veces", () => {
    const s = ok(exampleInventory(), 0, boom("alfa"));
    const back = (): InventoryOp => ({ id: id("engine"), op: "deploy", holder: exampleHolder("alfa") });
    const again = ok(s, 90, back());
    expect(ledger(again, FUEL_REF).suppliedUnits).toBe(150_000);
    fails(again, 91, back(), "id_taken");
  });
});

describe("inventario · masa y carga", () => {
  it.each([VEHICLE_HOLD, VEHICLE_RACK])("$name: pesa lo mismo que en la inscripción, zona a zona", (config) => {
    const { zones, totalMg } = massByZone(rules, vehicleHolder(EXAMPLE_CATALOG, config, "v"));
    const entry = vehicleLedger(config, EXAMPLE_CATALOG);
    expect(mgToKg(totalMg)).toBe(EXAMPLE_TOTALS.massKg);
    expect(Object.fromEntries(zones.map((z) => [z.zone, z.massMg]))).toEqual(entry.massByZoneMg);
  });

  it.each(Object.entries(ARCHETYPES))("%s: la munición clásica ya pesa en su pieza y no crea recipientes", (_, old) => {
    const defs = loadCatalog();
    const h = vehicleHolder(catalogFromModules(CATALOG_VERSION, defs), fromLoadout(old), "v");
    expect(h.containers).toEqual([]);
    expect(mgToKg(massByZone(rules, h).totalMg)).toBe(resolveVehicle(old, defs).massKg);
  });

  it("gastar combustible o munición quita su masa de su zona y de ninguna otra", () => {
    const s0 = exampleInventory();
    const s1 = ok(s0, 1, { id: id("alfa"), op: "consume", from: TANK_A, units: 10_000 });
    const s2 = ok(s1, 1, { id: id("alfa"), op: "consume", from: at("alfa", "magazine"), units: 1 });
    expect([s0, s1, s2].map((s) => kg(s, "alfa"))).toEqual([3370, 3362, 3360]);
    const zones = (s: InventoryState) => massByZone(rules, holder(s, "alfa")).zones;
    const changed = zones(s2).flatMap((z, i) => {
      const lost = mgToKg(zones(s0)[i].massMg - z.massMg);
      return lost ? [[z.zone, lost]] : [];
    });
    expect(changed).toEqual([
      ["left", 8],
      ["center", 2],
    ]);
  });

  const haul = (from: { holder: string; container: string }, carrier: string, as = "nuevo"): InventoryOp => ({
    id: id("bravo"),
    op: "haul",
    from,
    to: { holder: "bravo", carrier, as },
  });
  const CAN = at("posta", "bidon");

  it("el mismo bidón pesa igual en bodega que fuera, y sólo fuera estorba", () => {
    // Bravo empieza sin su bidón.
    const bare = vehicleHolder(
      EXAMPLE_CATALOG,
      { ...VEHICLE_RACK, carried: [], stock: VEHICLE_RACK.stock.filter((x) => x.container !== "jerry_1") },
      "bravo",
    );
    const start = createInventory(rules, [bare, exampleStation()]);
    const load = (carrier: string) => {
      const s = ok(start, 0, haul(CAN, carrier));
      expect([units(settleInventory(s, 89), "posta", "bidon"), kg(settleInventory(s, 89), "bravo")]).toEqual([
        50_000, 3325,
      ]);
      return settleInventory(s, 90);
    };
    const inside = load("hold");
    const outside = load("rack");
    expect([kg(inside, "bravo"), kg(outside, "bravo")]).toEqual([3370, 3370]);
    expect(externallyLoadedZones(holder(inside, "bravo"))).toEqual([]);
    expect(externallyLoadedZones(holder(outside, "bravo"))).toEqual(["rear"]);
    expect(units(outside, "posta", "bidon")).toBeUndefined();
    expect(auditInventory(rules, outside)).toEqual([]);

    // Atado fuera no alimenta: hay que pasarlo antes al depósito. Guardarlo dentro quita el estorbo, no la masa.
    fails(outside, 91, { id: id("bravo"), op: "consume", from: at("bravo", "nuevo"), units: 1 }, "not_feeding");
    const stowed = settleInventory(ok(outside, 91, haul(at("bravo", "nuevo"), "hold")), 181);
    expect(externallyLoadedZones(holder(stowed, "bravo"))).toEqual([]);
    expect(kg(stowed, "bravo")).toBe(3370);
  });

  it("pasar un bidón entre bots son dos operaciones: el doble que recogerlo", () => {
    const op = { ...haul(at("alfa", "jerry_1"), "rack"), acceptedBy: "alfa" } as InventoryOp;
    const s = ok(exampleInventory(), 0, op);
    expect(units(settleInventory(s, 179), "alfa", "jerry_1")).toBe(50_000);
    const done = settleInventory(s, 180);
    expect([units(done, "alfa", "jerry_1"), units(done, "bravo", "nuevo")]).toEqual([undefined, 50_000]);
    expect(auditInventory(rules, done)).toEqual([]);
  });

  it("sin soporte, sin hueco o por encima del máximo no se carga nada; en el límite justo, sí", () => {
    const s = exampleInventory();
    fails(s, 0, haul(CAN, "nada"), "unknown_carrier");
    // Ocupado por un recipiente, un soporte o cualquier pieza montada.
    for (const used of ["tank", "hold", "cannon", "radar_rear"]) fails(s, 0, haul(CAN, "rack", used), "id_taken");
    for (const bad of ["", "__proto__", "JERRY 1"]) fails(s, 0, haul(CAN, "rack", bad), "invalid_id");
    fails(s, 0, haul(CAN, "rack", null as unknown as string), "invalid_op");
    fails(s, 0, haul(at("posta", "tanque"), "rack"), "not_portable");
    const limited = (f: (h: HolderState) => void) => {
      const h = exampleHolder("bravo");
      f(h);
      return createInventory(rules, [h, exampleStation()]);
    };
    const rack = (h: HolderState) => h.carriers.find((k) => k.id === "rack")!;
    fails(
      limited((h) => (h.maxMassMg = kgToMg(3415) - 1)),
      0,
      haul(CAN, "rack"),
      "mass_limit",
    );
    ok(
      limited((h) => (h.maxMassMg = kgToMg(3415))),
      0,
      haul(CAN, "rack"),
    );
    fails(
      limited((h) => (h.externalLimits[0].maxMassMg = kgToMg(90) - 1)),
      0,
      haul(CAN, "rack"),
      "zone_limit",
    );
    ok(
      limited((h) => (h.externalLimits[0].maxMassMg = kgToMg(90))),
      0,
      haul(CAN, "rack"),
    );
    fails(
      limited((h) => (rack(h).capacityMl = 119_999)),
      0,
      haul(CAN, "rack"),
      "carrier_limit",
    );
  });

  it("recolocar dentro del propio bot no cuenta la carga dos veces", () => {
    const h = exampleHolder("bravo");
    h.maxMassMg = kgToMg(3370);
    const s = createInventory(rules, [h]);
    ok(s, 0, haul(at("bravo", "jerry_1"), "hold"));
    ok(s, 0, {
      id: id("bravo"),
      op: "transfer",
      from: at("bravo", "jerry_1"),
      to: TANK_B,
      resource: FUEL_REF,
      units: 20_000,
    });
  });

  it.each(REJECTED_HOLDERS)("no despliega: $why", ({ code, holder: bad }) => {
    expect(() => createInventory(rules, [bad])).toThrow(code);
  });
});

describe("inventario · permisos y secreto", () => {
  it("nadie toca lo de otro vehículo sin que acepte", () => {
    const s = exampleInventory();
    const steal: InventoryOp = {
      id: id("bravo"),
      op: "transfer",
      from: TANK_A,
      to: TANK_B,
      resource: FUEL_REF,
      units: 1,
    };
    fails(s, 0, steal, "not_accepted");
    fails(s, 0, { ...steal, id: id("zulu") }, "not_allowed");
    fails(s, 0, { id: id("bravo"), op: "consume", from: TANK_A, units: 1 }, "not_allowed");
    fails(s, 0, { id: id("bravo"), op: "supply", to: TANK_B, resource: FUEL_REF, units: 1 }, "not_allowed");
    fails(s, 0, { id: id("bravo"), op: "lose", from: TANK_A, units: 1 }, "not_allowed");
  });

  it("el error que ve el bot no dice si lo ajeno existe, qué es ni cuánto queda", () => {
    const seen = (container: string, qty: number) => {
      const r = applyInventoryOp(rules, exampleInventory(), 0, {
        id: id("bravo"),
        op: "transfer",
        from: at("posta", container),
        to: at("bravo", "jerry_1"),
        resource: FUEL_REF,
        units: qty,
      });
      return errorForBot(r as { code: "invalid_op" }, "bravo");
    };
    // No le cabe a él: el mismo error haya mucho, poco, otra cosa o nada.
    expect(["tanque", "estante", "inventado"].map((c) => seen(c, 1))).toEqual(Array(3).fill("container_full"));
    const empty = vehicleHolder(
      EXAMPLE_CATALOG,
      { ...VEHICLE_RACK, stock: VEHICLE_RACK.stock.filter((x) => x.container !== "tank") },
      "bravo",
    );
    const s = createInventory(rules, [empty, exampleStation()]);
    const why = ["tanque", "estante", "inventado"].map((container) => {
      const from = at("posta", container);
      const op: InventoryOp = { id: id("bravo"), op: "transfer", from, to: TANK_B, resource: FUEL_REF, units: 30_001 };
      return errorForBot(applyInventoryOp(rules, s, 0, op) as { code: "invalid_op"; holder?: string }, "bravo");
    });
    expect(why).toEqual(Array(3).fill("unavailable"));
  });

  /** El mismo mundo del bot con y sin lo ajeno: sin el objeto, sin su dueño. */
  const worlds = (own = exampleHolder("bravo")) => {
    const bare = { ...exampleStation(), containers: [] };
    return {
      with: createInventory(rules, [own, exampleHolder("alfa"), exampleStation()]),
      noObject: createInventory(rules, [own, { ...exampleHolder("alfa"), containers: [] }, bare]),
      noHolder: createInventory(rules, [own]),
    };
  };
  const answer = (s: InventoryState, op: InventoryOp) => {
    const r = applyInventoryOp(rules, s, 0, op);
    return r.ok === false ? errorForBot(r, "bravo") : "ok";
  };
  const answers = (op: InventoryOp, own?: HolderState) => Object.values(worlds(own)).map((s) => answer(s, op));
  const toBravo = { holder: "bravo", carrier: "rack", as: "nuevo" };

  it("`insufficient_units`: quien no tiene bastante lo ve igual haya o no estación", () => {
    const op: InventoryOp = {
      id: id("bravo"),
      op: "transfer",
      from: TANK_B,
      to: at("posta", "tanque"),
      resource: FUEL_REF,
      units: 100_001,
    };
    expect(answers(op)).toEqual(Array(3).fill("insufficient_units"));
  });

  it("`unknown_resource`: un recurso inventado se responde igual haya o no estación", () => {
    for (const ends of [
      { from: at("posta", "tanque"), to: TANK_B },
      { from: TANK_B, to: at("posta", "tanque") },
    ]) {
      const op: InventoryOp = { id: id("bravo"), op: "transfer", ...ends, resource: "nada@1", units: 1 };
      expect(answers(op)).toEqual(Array(3).fill("unknown_resource"));
    }
  });

  it("`id_taken`: pedir un bidón ajeno con un nombre ya usado no dice si el bidón existe", () => {
    const op: InventoryOp = { id: id("bravo"), op: "haul", from: at("posta", "bidon"), to: { ...toBravo, as: "tank" } };
    expect(applyInventoryOp(rules, worlds().with, 0, op)).toMatchObject({ code: "id_taken" });
    expect(answers(op)).toEqual(Array(3).fill("unavailable"));
  });

  it("para todos los códigos: si algo cambia con lo ajeno presente, la única otra respuesta es `unavailable`", () => {
    // El bot, con sitio; lleno; sin soportes que sirvan; y con el bidón a medio mover.
    const edit = (f: (h: HolderState) => void) => {
      const h = exampleHolder("bravo");
      f(h);
      return h;
    };
    const empty = edit((h) => h.containers.forEach((c) => Object.assign(c, { units: 0, resource: null })));
    const owns = [
      exampleHolder("bravo"),
      empty,
      edit((h) => (h.maxMassMg = massByZone(rules, h).totalMg)),
      { ...empty, carriers: empty.carriers.map((k) => ({ ...k, maxMassMg: 0 })), containers: [] },
      { ...empty, carriers: empty.carriers.map((k) => ({ ...k, acceptsContainers: [] })), containers: [] },
    ];
    const foreign = ["posta/bidon", "posta/tanque", "posta/estante", "posta/nada", "alfa/tank", "alfa/jerry_1"];
    const places = [...foreign, "bravo/tank", "bravo/jerry_1", "bravo/magazine", "bravo/nada", "nadie/tank"].map(
      (x) => {
        const [h, c] = x.split("/");
        return at(h, c);
      },
    );
    const ops: InventoryOp[] = [];
    for (const from of places) {
      for (const acceptedBy of [undefined, "alfa"]) {
        for (const to of places) {
          for (const resource of [FUEL_REF, PARTS_REF, "nada@1"]) {
            for (const qty of [0, 1, 30_001, 100_001]) {
              ops.push({ id: id("bravo"), op: "transfer", from, to, resource, units: qty, acceptedBy });
            }
          }
        }
        for (const [h, carrier] of [
          ["bravo", "rack"],
          ["bravo", "nada"],
          ["posta", "patio"],
          ["posta", "nada"],
          ["alfa", "hold"],
        ]) {
          for (const as of ["nuevo", "tank", "bidon", "jerry_1", "MAL"]) {
            ops.push({ id: id("bravo"), op: "haul", from, to: { holder: h, carrier, as }, acceptedBy });
          }
        }
      }
      ops.push({ id: id("bravo"), op: "use", from, units: 1, ticks: 1 });
      ops.push({ id: id("bravo"), op: "consume", from, units: 1 });
      ops.push({ id: id("bravo"), op: "lose", from, units: 1 });
      ops.push({ id: id("bravo"), op: "supply", to: from, resource: FUEL_REF, units: 1 });
    }
    for (const h of ["alfa", "posta", "bravo", "nadie"]) {
      ops.push({ id: id("bravo"), op: "destroy", holder: h, wreckId: "posta", storagePermille: 0 });
    }

    const leaks: string[] = [];
    const seen = new Set<string>();
    const real = new Set<string>();
    for (const own of owns) {
      for (const busy of [false, true]) {
        const states = Object.values(worlds(own)).map((s) => {
          const from = at("bravo", "tank");
          const use: InventoryOp = { id: { actor: "bravo", seq: 1 }, op: "use", from, units: 1, ticks: 99 };
          return busy ? applyInventoryOp(rules, s, 0, use).state : s;
        });
        for (const op of ops) {
          const all = states.map((s) => answer(s, op));
          all.forEach((a) => seen.add(a));
          const first = applyInventoryOp(rules, states[0], 0, op);
          if (first.ok === false) real.add(first.code);
          // Sólo pueden diferir en que salga o no; y si en alguno sale, en los demás no se dice por qué no.
          const refusals = new Set(all.filter((a) => a !== "ok"));
          if (all.includes("ok")) refusals.add("unavailable");
          const hauled = op.op === "haul" && op.from.holder !== "bravo" && op.to.holder === "bravo";
          if (hauled) refusals.add("unavailable");
          if (refusals.size > 1) leaks.push(`${JSON.stringify(op)} → ${all}`);
        }
      }
    }
    expect(leaks).toEqual([]);
    // No vacía: por dentro se dan los códigos ajenos y fuera sólo salen los propios.
    const inside = ["not_accepted", "unknown_container", "unknown_carrier", "not_portable", "incompatible", "id_taken"];
    for (const code of [...inside, "carrier_limit", "busy", "insufficient_units", "mixed_resources"]) {
      expect([...real], code).toContain(code);
    }
    expect([...seen]).toEqual(expect.arrayContaining(["ok", "unavailable", "busy", "insufficient_units"]));
    expect([...seen]).not.toContain("not_accepted");
  });

  it("cancelar una reserva ajena y una inexistente se responden igual", () => {
    const s = ok(exampleInventory(), 0, give());
    fails(s, 1, { id: id("zulu"), op: "cancel", reservation: s.reservations[0].id }, "reservation_not_active");
    fails(s, 1, { id: id("zulu"), op: "cancel", reservation: "alfa#999999" }, "reservation_not_active");
  });
});

describe("inventario · conservación en secuencias generadas", () => {
  /** Generador determinista: la misma semilla da siempre la misma secuencia. */
  const generator = (seed: number) => {
    let x = seed;
    return (max: number) => {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      return Math.floor((x / 2 ** 32) * max);
    };
  };

  /** El resultado comparte piezas con el estado de partida: si algo escribiera en ellas, esto lanza. */
  const freeze = <T>(x: T): T => {
    if (typeof x === "object" && x !== null && !Object.isFrozen(x)) Object.values(Object.freeze(x)).forEach(freeze);
    return x;
  };

  it("inicial + entradas = final + consumos + pérdidas, tras cada tick y en cualquier orden de llegada", () => {
    const reached = new Set<string>();
    for (let seed = 1; seed <= 60; seed++) {
      const next = generator(seed);
      const pick = <T>(xs: readonly T[]): T => xs[next(xs.length)];
      let s = freeze(exampleInventory());
      let seq = 0;
      const sent: InventoryOp[] = [];
      for (let tick = 0; tick < 400; tick += 1 + next(20)) {
        const ops: InventoryOp[] = [];
        for (let k = next(5); k > 0; k--) {
          const places = s.holders.flatMap((h) =>
            h.containers.map((c) => ({ ...at(h.id, c.id), resource: c.resource })),
          );
          if (places.length === 0) break;
          const source = pick(places);
          const from = at(source.holder, source.container);
          const resource = source.resource ?? FUEL_REF;
          const match = places.filter((p) => p.resource === null || p.resource === resource);
          const { holder: toHolder, container: toContainer } = pick(next(4) ? match : places) ?? source;
          const to = at(toHolder, toContainer);
          const actor = pick(["engine", from.holder, to.holder]);
          const opId = { actor, seq: ++seq };
          const qty = 1 + next(resource === FUEL_REF ? 15_000 : 4);
          const agreed = { acceptedBy: actor === from.holder ? to.holder : from.holder };
          const who = pick(["alfa", "bravo", pick(s.holders).id]);
          ops.push(
            pick<InventoryOp>([
              { id: opId, op: "transfer", from, to, resource, units: qty, ...agreed },
              { id: opId, op: "transfer", from, to, resource, units: qty, ...agreed },
              { id: opId, op: "consume", from, units: qty },
              { id: opId, op: "use", from, units: qty, ticks: 1 + next(90) },
              { id: opId, op: "lose", from, units: qty },
              { id: opId, op: "supply", to, resource, units: qty },
              { id: opId, op: "cancel", reservation: pick(s.reservations)?.id ?? "nada" },
              { id: opId, op: "haul", from, to: { holder: who, carrier: "hold", as: `b${seq}` }, ...agreed },
              next(4) === 0
                ? { id: opId, op: "destroy", holder: who, wreckId: `resto_${seq}`, storagePermille: next(1001) }
                : { id: opId, op: "deploy", holder: exampleHolder(who === "alfa" ? "alfa" : "bravo") },
              // Reenvío de algo ya mandado: no puede contar otra vez.
              sent.length ? pick(sent) : { id: opId, op: "consume", from, units: qty },
            ]),
          );
        }
        sent.push(...ops);
        if (ops.length && next(3) === 0) ops.push(pick(ops));
        if (next(4) === 0) ops.splice(next(ops.length + 1), 0, { id: { actor: "alfa", seq: 1 }, op: "nada" } as never);
        const forward = applyInventoryTick(rules, s, tick, ops);
        expect(applyInventoryTick(rules, s, tick, [...ops].reverse()).state).toEqual(forward.state);
        forward.results.forEach((r, i) => {
          reached.add(r.ok === false ? r.code : r.replayed ? "repetida" : ops[i].op);
        });
        s = freeze(forward.state);
        expect(auditInventory(rules, s), `semilla ${seed}, tick ${tick}`).toEqual([]);
      }
    }
    // La secuencia llega de verdad a los casos que importan: si no, no probaría nada.
    const must = ["transfer", "consume", "use", "lose", "supply", "haul", "cancel", "destroy", "deploy", "repetida"];
    expect([...reached]).toEqual(
      expect.arrayContaining([...must, "stale_op", "insufficient_units", "container_full", "busy"]),
    );
    const errors = [...reached].filter((c) => c.includes("_"));
    expect(INVENTORY_ERRORS).toEqual(expect.arrayContaining(errors));
  });
});

describe("inventario · restaurar un estado roto", () => {
  const initial = exampleInventory();
  /** A mitad de una cesión, con un traslado abierto en la estación y un gasto hecho. */
  const saved = (): InventoryState => {
    const own = (actor: string, seq: number) => ({ id: { actor, seq } });
    const ops: InventoryOp[] = [
      { ...own("alfa", 1), op: "use", from: at("alfa", "tank"), units: 100, ticks: 300 },
      {
        ...own("bravo", 1),
        op: "transfer",
        from: at("posta", "tanque"),
        to: TANK_B,
        resource: FUEL_REF,
        units: 20_000,
      },
      { ...own("engine", 1), op: "consume", from: TANK_A, units: 7 },
    ];
    const r = applyInventoryTick(rules, exampleInventory(), 5, ops);
    expect(r.results.map((x) => x.ok)).toEqual([true, true, true]);
    return settleInventory(r.state, 50);
  };
  const audit = (s: unknown, pendingOps: unknown = []) =>
    auditInventory(rules, s as InventoryState, { initial, pendingOps: pendingOps as unknown[] });

  it("un estado de verdad pasa, también con traslado, resto, destruido y reaparecido", () => {
    expect(audit(saved())).toEqual([]);
    let s = ok(exampleInventory(), 0, {
      id: id("bravo"),
      op: "haul",
      from: at("bravo", "jerry_1"),
      to: { holder: "alfa", carrier: "hold", as: "otro" },
      acceptedBy: "alfa",
    });
    expect(audit(settleInventory(s, 1))).toEqual([]);
    s = settleInventory(s, 1000);
    expect(units(s, "alfa", "otro")).toBe(50_000);
    expect(audit(s)).toEqual([]);
    s = ok(s, 1000, { id: id("engine"), op: "destroy", holder: "alfa", wreckId: "resto", storagePermille: 1000 });
    expect(audit(s)).toEqual([]);
    expect(audit(ok(s, 1001, { id: id("engine"), op: "deploy", holder: exampleHolder("alfa") }))).toEqual([]);
  });

  type Edit = (s: any) => void;
  const tank = (s: any) => s.holders[0].containers.find((c: any) => c.id === "tank");
  const broken: [string, Edit][] = [
    ["depósito con más capacidad que su ficha", (s) => (tank(s).capacityMl += 1)],
    ["bidón con más capacidad que su ficha", (s) => (s.holders[1].containers[0].capacityMl += 1)],
    ["bidón que pesa menos", (s) => (s.holders[1].containers[0].portable.massMg -= 1)],
    ["depósito que admite otro recurso", (s) => tank(s).acceptsResources.push("parts.trial_universal")],
    ["bidón que alimenta", (s) => (s.holders[1].containers[0].feeds = true)],
    ["depósito de menos", (s) => (s.holders[0].containers = s.holders[0].containers.filter((c: any) => c.units === 0))],
    ["chasis con masa negativa", (s) => (s.holders[0].fixed[0].massMg = -1)],
    ["chasis más ligero que su ficha", (s) => (s.holders[0].fixed.find((f: any) => f.massMg > 0).massMg -= 1)],
    ["masa máxima mayor", (s) => (s.holders[0].maxMassMg += 1)],
    ["soporte que aguanta más", (s) => (s.holders[0].carriers[0].maxMassMg += 1)],
    ["pieza de más", (s) => s.holders[0].parts.push("zz")],
    ["estación que atiende a más", (s) => (s.holders[2].maxConcurrent = 9)],
    ["vehículo que falta", (s) => s.holders.shift()],
    ["vehículo que no salió", (s) => s.holders.push({ ...exampleHolder("alfa"), id: "zulu", containers: [] })],
    ["clave de más en el estado", (s) => (s.extra = 1)],
    ["clave de más en un poseedor", (s) => (s.holders[0].extra = 1)],
    ["clave de más en un recipiente", (s) => (tank(s).extra = null)],
    ["clave de más en la ficha de un bidón", (s) => (s.holders[1].containers[0].portable.extra = 1)],
    ["clave de más en un soporte", (s) => (s.holders[0].carriers[0].extra = 1)],
    ["clave de más en una zona", (s) => (s.holders[0].fixed[0].extra = 1)],
    ["clave de más en una reserva", (s) => (s.reservations[0].extra = 1)],
    ["clave de más en el libro", (s) => (s.ledger[0].extra = 1)],
    ["clave de más en lo aplicado", (s) => (s.applied[0].extra = 1)],
    ["clave que falta", (s) => delete tank(s).feeds],
    ["unidades de la nada", (s) => (tank(s).units += 1)],
    ["salida mayor, con el libro cuadrado", (s) => ((tank(s).units += 1), (fuelLedger(s).initialUnits += 1))],
    ["destruido y con existencias", (s) => (s.holders[0].destroyed = true)],
    ["poseedores sin ordenar", (s) => s.holders.reverse()],
    ["recipientes sin ordenar", (s) => s.holders[0].containers.reverse()],
    ["recurso sin ficha en el libro", (s) => (s.ledger[0].resource = "nada@1")],
    ["operación repetida", (s) => (s.applied[0].recent = [{ seq: 1, print: "x" }])],
    ["reserva de quien no operó", (s) => (s.reservations[0].id = "alfa#9")],
    ["reserva adelantada", (s) => (s.reservations[1].doneUnits += 1)],
    ["reserva más rápida", (s) => (s.reservations[1].rateTicks -= 1)],
    [
      "reserva al mismo ritmo, escrito de otra forma",
      (s) => Object.assign(s.reservations[1], twice(s.reservations[1])),
    ],
    ["reserva que empieza en el futuro", (s) => (s.reservations[0].startTick = 99)],
    ["reserva de un recipiente que no existe", (s) => (s.reservations[1].from.container = "nada")],
    ["reserva de otro tipo", (s) => (s.reservations[0].kind = "__proto__")],
    ["reserva repetida", (s) => s.reservations.push(structuredClone(s.reservations[0]))],
  ];
  const twice = (r: any) => ({ rateUnits: 2 * r.rateUnits, rateTicks: 2 * r.rateTicks });
  const fuelLedger = (s: any) => s.ledger.find((l: any) => l.resource === FUEL_REF);

  it.each(broken)("se rechaza: %s", (_why, edit) => {
    const s = structuredClone(saved());
    edit(s);
    expect(audit(s)).not.toEqual([]);
  });

  it("nunca lanza: cualquier campo cambiado por basura da un problema o sigue cuadrando", () => {
    const base = saved();
    const paths: (string | number)[][] = [];
    const walk = (x: unknown, path: (string | number)[]) => {
      paths.push(path);
      if (typeof x === "object" && x !== null) for (const k of Object.keys(x)) walk((x as any)[k], [...path, k]);
    };
    walk(base, []);
    expect(paths.length).toBeGreaterThan(200);
    const accepted: string[] = [];
    for (const path of paths) {
      for (const junk of [null, -1, 0.5, "x", [], {}, [null], true, 1e300]) {
        const root = { s: structuredClone(base) as any };
        const full = ["s", ...path];
        const parent = full.slice(0, -1).reduce((o: any, k) => o[k], root);
        parent[full.at(-1)!] = junk;
        const out = audit(root.s);
        if (out.length === 0 && JSON.stringify(root.s) !== JSON.stringify(base)) {
          accepted.push(`${path.join(".")} = ${JSON.stringify(junk)}`);
        }
      }
    }
    // Sin reservas es un estado posible: el de haberlas cancelado.
    expect(accepted).toEqual(["reservations = []"]);
  });

  it("lo pendiente del motor: bien formado, sin número y aplicable en el tick siguiente", () => {
    const lose = { op: "lose", from: TANK_A, units: 5 };
    expect(audit(saved(), [lose, { op: "consume", from: TANK_A, units: 1 }])).toEqual([]);
    for (const bad of [
      3,
      {},
      [null],
      [7],
      [{}],
      [{ op: "robar" }],
      [{ ...lose, id: { actor: "engine", seq: 99 } }],
      [{ ...lose, extra: 1 }],
      [{ ...lose, units: -5 }],
      [{ ...lose, units: 0.5 }],
      [{ ...lose, units: 1e9 }],
      [{ ...lose, from: null }],
      [{ ...lose, from: at("alfa", "nada") }],
      [{ ...lose, from: { ...TANK_A, extra: 1 } }],
    ]) {
      expect(audit(saved(), bad), JSON.stringify(bad)).not.toEqual([]);
    }
  });
});
