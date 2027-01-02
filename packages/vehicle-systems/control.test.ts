import { describe, expect, it } from "vitest";
import { FIRE_REJECTIONS } from "../../apps/arena-engine/src/sim/combat.js";
import { resolveDamage, sectorOfImpact } from "../../apps/arena-engine/src/sim/damage.js";
import { Vehicle, type VehicleSpec } from "../../apps/arena-engine/src/sim/vehicle.js";
import { Rng } from "../../apps/arena-engine/src/rng.js";
import {
  CHANNEL_RULES,
  capabilitiesOf,
  damageableInZone,
  evaluateOrders,
  filterObservation,
  findByCapability,
  impactEffect,
  MAX_ORDERS_PER_CYCLE,
  mountHeading,
  ORDER_CODES,
  mountedParts,
  ownComponents,
  statusOf,
  stepMount,
  withImpact,
  type InternalWorld,
  type MountState,
  type OwnComponent,
  type SelfView,
} from "./control.js";
import {
  HOLD_COMPONENTS,
  OWN_COMPONENTS,
  REJECTED_ORDERS,
  RIVAL_COMPONENT,
  RIVAL_SECRETS,
  VALID_ORDERS,
  withParts,
  WORLD,
} from "./examples/control.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import { validateVehicle } from "./validate.js";

const copy = <T>(x: T): T => structuredClone(x);
const me = (w: InternalWorld) => w.vehicles[0];
const observe = (w: InternalWorld = WORLD) => filterObservation(w, "veh_1");
const self = (patch: Partial<SelfView> = {}): SelfView => ({ ...observe().self, ...patch });
const withPart = (id: string, patch: Partial<OwnComponent>) => withParts(OWN_COMPONENTS, { [id]: patch });
const code = (order: unknown, s: SelfView = self()) => evaluateOrders([order], s, 300).results[0].code;

describe("observación filtrada", () => {
  it("no contiene nada del rival ni la posición de la estación oculta", () => {
    const text = JSON.stringify(observe());
    for (const secret of [...RIVAL_SECRETS, "estacion_oculta", "deposito_azul", "c2VjcmV0bw=="]) {
      expect(text).not.toContain(secret);
    }
    for (const n of ["24.125", "57.25", "3.125", "4.375", "71.75", "91.25", "81.5"]) expect(text).not.toContain(n);
  });

  it("cambiar lo que el bot no percibe no cambia su observación", () => {
    const w = copy(WORLD);
    w.vehicles[1].self.components[0].supplyUnits = 0;
    w.vehicles[1].self.hullIntegrity = 0.1;
    w.vehicles[1].results = [];
    me(w).readings.forEach((r) => {
      r.sourceTeam = "otro";
      r.sourceId = "veh_5";
      r.sourceVelocity = { x: 9, y: 9 };
    });
    me(w).readings.reverse(); // tampoco el orden interno
    w.places[3].position = { x: 1, y: 1 };
    w.vehicles.push({ ...copy(w.vehicles[1]), id: "veh_12" });
    expect(observe(w)).toEqual(observe());
  });

  it("una detección sólo dice canal, clase, dirección, intensidad y, si el canal la mide, distancia", () => {
    expect(observe().signals).toEqual([
      {
        sensor: "radar_front",
        channel: "radar",
        kind: "echo",
        bearingRad: 1.2,
        distanceM: 40,
        errorM: 2,
        intensity: 0.6,
      },
      { sensor: "receiver", channel: "emissions", kind: "beacon", bearingRad: 0.7, intensity: 0.3 },
    ]);
  });

  it("sin sensor encendido, propio y de ese canal no hay señal; destruido el vehículo, ninguna ni radio", () => {
    const off = copy(WORLD);
    me(off).self.components = withPart("receiver", { enabled: false, state: "offline" });
    expect(observe(off).signals.map((s) => s.kind)).toEqual(["echo"]);

    const wrong = copy(WORLD);
    me(wrong).readings[0].sensor = "radar_front";
    me(wrong).readings[1].sensor = "ajeno";
    expect(observe(wrong).signals).toEqual([]);

    const dead = copy(WORLD);
    me(dead).self.alive = false;
    expect([observe(dead).signals, observe(dead).radio]).toEqual([[], []]);
  });

  it("perder el movimiento no quita armas, percepción ni mensajes", () => {
    const w = copy(WORLD);
    me(w).self.components = withPart("tracks", { integrity: 0, state: "destroyed" });
    const o = observe(w);
    expect(o.self.status).toMatchObject({ mobility: "lost", weapons: "ok", perception: "degraded", power: "ok" });
    expect(o.radio).toEqual([{ from: "veh_2", data: "aG9sYQ==", sentTick: 297 }]);
    expect(o.signals).toHaveLength(2);
    expect(statusOf([])).toEqual({ mobility: "lost", weapons: "lost", perception: "lost", power: "lost" });
  });

  it("con el tren por partes se queda quieto sin motor, sin transmisión o sin los dos lados", () => {
    const base = OWN_COMPONENTS.find((c) => c.instanceId === "tracks")!;
    const roles = ["left", "right", "engine", "steering", "transmission"] as const;
    const mobility = (...broken: string[]) =>
      statusOf(
        roles.map((role) => ({
          ...base,
          instanceId: role,
          driveRole: role,
          ...(broken.includes(role) ? { state: "destroyed" as const, integrity: 0 } : {}),
        })),
      ).mobility;
    expect(mobility()).toBe("ok");
    for (const one of ["left", "right", "steering"]) expect(mobility(one), one).toBe("degraded");
    for (const stop of [["engine"], ["transmission"], ["left", "right"]]) expect(mobility(...stop)).toBe("lost");
  });

  it("viaja como JSON sin perder nada, no comparte objetos con el motor y no admite un observador ajeno", () => {
    const w = copy(WORLD);
    const o = observe(w);
    expect(JSON.parse(JSON.stringify(o))).toEqual(o);
    o.self.components.forEach((c) => c.capabilities.pop());
    o.score.rojo = 99;
    expect(w).toEqual(WORLD);
    expect(() => filterObservation(WORLD, "nadie")).toThrow();
  });
});

describe("piezas por capacidad", () => {
  it("encuentra las piezas iguales por separado y en orden estable", () => {
    const ids = (list: OwnComponent[]) => list.map((c) => c.instanceId);
    expect(ids(findByCapability(OWN_COMPONENTS, "sense"))).toEqual(["radar_front", "radar_rear", "receiver"]);
    expect(ids(findByCapability([...OWN_COMPONENTS].reverse(), "sense", true))).toEqual(["radar_front", "receiver"]);
  });

  it("el inventario sale de los dos vehículos comunes: piezas, recipiente, suministros y montura", () => {
    for (const config of [VEHICLE_HOLD, VEHICLE_RACK]) {
      expect(validateVehicle(config, EXAMPLE_CATALOG, { budgetCredits: null })).toEqual([]);
      const ids = ownComponents(config, EXAMPLE_CATALOG).map((c) => c.instanceId);
      expect(ids).toEqual([...config.modules, ...config.carried].map((x) => x.instanceId));
    }
    const part = (id: string) => HOLD_COMPONENTS.find((c) => c.instanceId === id);
    expect(part("cannon")).toMatchObject({ linkedTo: "ring", supplyUnits: 40, actionCostEU: 12, zone: "center" });
    expect(part("cannon")?.mount).toBeUndefined();
    expect(part("repair_kit")?.supplyUnits).toBe(20);
    expect(part("radar_rear")).toMatchObject({ channel: "radar", zone: "rear" });
    expect(part("jerry_1")).toMatchObject({ carrier: "hold", zone: "center", capabilities: ["store"] });
    const empty = ownComponents(VEHICLE_HOLD, EXAMPLE_CATALOG, []);
    expect(empty.find((c) => c.instanceId === "cannon")?.supplyUnits).toBe(0);
  });

  it("la misma carga fuera limita el giro; en la bodega, no", () => {
    const back = { orderId: "x", action: "aim", component: "ring", mode: "angle", angleRad: Math.PI, frame: "hull" };
    expect(code(back, self({ components: HOLD_COMPONENTS }))).toBeUndefined();
    expect(code(back)).toBe("out_of_arc");
    const unloaded = ownComponents({ ...VEHICLE_RACK, carried: [] }, EXAMPLE_CATALOG, []);
    // Con la parte fija guardada sale lo mismo, también si la carga ha cambiado desde entonces, y no se altera.
    const fixed = mountedParts(VEHICLE_RACK, EXAMPLE_CATALOG);
    const before = structuredClone(fixed);
    expect(ownComponents({ ...VEHICLE_RACK, carried: [] }, EXAMPLE_CATALOG, [], fixed)).toEqual(unloaded);
    expect(ownComponents(VEHICLE_RACK, EXAMPLE_CATALOG, VEHICLE_RACK.stock, fixed)).toEqual(
      ownComponents(VEHICLE_RACK, EXAMPLE_CATALOG),
    );
    expect(fixed).toEqual(before);
    expect(code(back, self({ components: unloaded }))).toBeUndefined();
  });

  it("un arma gira por sí misma sólo si su ranura tiene montura y no va en otra", () => {
    const mount = { turretRateRads: 1, turretArcRad: 1 };
    expect(capabilitiesOf({ category: "weapon" }, { mount }, {})).toEqual(["aim", "fire", "toggle"]);
    expect(capabilitiesOf({ category: "weapon" }, { mount }, { linkedTo: "turret" })).toEqual(["fire", "toggle"]);
    expect(capabilitiesOf({ category: "weapon" }, {}, {})).toEqual(["fire", "toggle"]);
  });
});

describe("órdenes", () => {
  it("acepta los ejemplos válidos, tal cual y después de viajar como JSON", () => {
    for (const orders of [VALID_ORDERS, JSON.parse(JSON.stringify(VALID_ORDERS))]) {
      const r = evaluateOrders(orders, self(), 300);
      expect(r.accepted).toEqual(VALID_ORDERS);
      expect(r.results.every((x) => x.status === "accepted" && x.code === undefined)).toBe(true);
    }
  });

  it.each(REJECTED_ORDERS)("rechaza: $name ($code)", ({ order, code: expected, given = {} }) => {
    const components = withParts(OWN_COMPONENTS, given);
    expect(evaluateOrders([order], self({ components }), 300)).toEqual({
      accepted: [],
      results: [{ orderId: (order as { orderId: string }).orderId, tick: 300, status: "rejected", code: expected }],
    });
  });

  it("una pieza ajena y una inexistente dan la misma respuesta, también como destino de la reparación", () => {
    const ask = (id: string) => [
      evaluateOrders([{ orderId: "x", action: "fire", component: id }], self(), 1),
      evaluateOrders([{ orderId: "x", action: "repair", component: "repair_kit", target: id }], self(), 1),
    ];
    expect(ask(RIVAL_COMPONENT)).toEqual(ask("no_existe"));
  });

  it("una pieza rota no se enciende", () => {
    const components = withPart("cannon", { enabled: false, integrity: 0, state: "destroyed" });
    const on = { orderId: "x", action: "set_enabled", component: "cannon", enabled: true };
    expect(code(on, self({ components }))).toBe("module_destroyed");
  });

  it("reparar exige estar parado, suministros, margen y que no haya otra reparación", () => {
    const repair = { orderId: "x", action: "repair", component: "repair_kit", target: "tank" };
    expect(code(repair)).toBeUndefined();
    expect(code(repair, self({ stopped: false }))).toBe("not_stopped");
    expect(code(repair, self({ components: withPart("repair_kit", { supplyUnits: 0 }) }))).toBe("no_supplies");
    expect(code(repair, self({ components: withPart("tank", { repairLeft: 0 }) }))).toBe("repair_limit_reached");
    const activeOrders = [
      { orderId: "r", action: "repair" as const, component: "repair_kit", target: "tank", progress: 0.5 },
    ];
    expect(code(repair, self({ activeOrders }))).toBe("repair_in_progress");
    expect(code(repair, self({ alive: false }))).toBe("vehicle_destroyed");
  });

  it("dispara sin energía: no; y mira el arco de la torreta que lleva el arma", () => {
    const fire = { orderId: "x", action: "fire", component: "cannon" };
    expect(code(fire, self({ energy: { storedEU: 4, capacityEU: 100 } }))).toBe("no_energy");
    const mount = { facingRad: 0, turretArcRad: 1, turretRateRads: 1, offsetRad: 0.5 };
    expect(code(fire, self({ components: withPart("ring", { mount }) }))).toBeUndefined();
    expect(code(fire, self({ components: withPart("ring", { mount: { ...mount, offsetRad: 0.6 } }) }))).toBe(
      "out_of_arc",
    );
  });

  it("dos órdenes iguales a la misma pieza: vale la primera; y el número de respuestas está acotado", () => {
    const aim = (orderId: string, rateRads: number) => ({
      orderId,
      action: "aim",
      component: "ring",
      mode: "rate",
      rateRads,
    });
    const two = evaluateOrders([aim("a", 9), aim("b", 0.1), aim("c", 0.2)], self(), 1);
    expect(two.results.map((r) => r.code)).toEqual(["rate_exceeded", undefined, "conflicting_order"]);
    const many = evaluateOrders(
      Array.from({ length: 5000 }, () => null),
      self(),
      1,
    );
    expect(many.results).toHaveLength(MAX_ORDERS_PER_CYCLE + 1);
    expect(many.results.at(-1)?.code).toBe("too_many_orders");
  });

  it("ninguna entrada mal formada lanza: siempre responde invalid_order", () => {
    const fire = { action: "fire", component: "cannon" };
    const aim = { orderId: "x", action: "aim", component: "ring", mode: "angle", frame: "hull" };
    const huge = "a".repeat(1_000_000);
    const notLists = [{}, null, undefined, 7, NaN, true, "órdenes", { length: 3 }, { 0: { orderId: "x", ...fire } }];
    for (const raw of notLists) {
      expect(evaluateOrders(raw, self(), 5)).toEqual({
        accepted: [],
        results: [{ orderId: null, tick: 5, status: "rejected", code: "invalid_order" }],
      });
    }
    const items = [
      null,
      undefined,
      7,
      "x",
      [],
      [[]],
      {},
      Object.create(null),
      () => 0,
      Symbol("x"),
      10n,
      { ...fire, orderId: huge },
      { ...fire, orderId: { toString: 1 } },
      { orderId: "x", action: "fire", component: huge },
      { orderId: "x", action: "fire", component: "__proto__" },
      { orderId: "x", action: "__proto__", component: "cannon" },
      { orderId: "x", action: "toString", component: "cannon" },
      { orderId: "x", action: ["fire"], component: "cannon" },
      JSON.parse('{"orderId":"x","action":"fire","component":"cannon","__proto__":{"a":1}}'),
      JSON.parse('{"__proto__":{"orderId":"x","action":"fire","component":"cannon"}}'),
      { ...aim, angleRad: NaN },
      { ...aim, angleRad: Infinity },
      { ...aim, angleRad: "1" },
      { orderId: "x", action: "set_enabled", component: "cannon", enabled: 1 },
      { orderId: "x", action: "repair", component: "repair_kit", target: null },
      { orderId: "x", action: "cancel", cancelOrderId: {} },
    ];
    const r = evaluateOrders(items, self(), 5);
    expect(r.accepted).toEqual([]);
    expect(r.results.map((x) => x.code)).toEqual(items.map(() => "invalid_order"));
    expect(evaluateOrders(new Array(3), self(), 5).results).toHaveLength(3);
    // Bien escritas pero raras: se juzgan, no lanzan.
    expect(code({ orderId: "__proto__", action: "fire", component: "constructor" })).toBe("unknown_component");
    expect(code({ ...aim, angleRad: 1e300 })).not.toBe("invalid_order");
  });

  it("una pieza en reparación no se usa, ni en el mismo ciclo ni mientras dura", () => {
    const components = withPart("cannon", { integrity: 0.5, state: "damaged" });
    const repair = { orderId: "a", action: "repair", component: "repair_kit", target: "cannon" };
    const fire = { orderId: "b", action: "fire", component: "cannon" };
    const off = { orderId: "c", action: "set_enabled", component: "repair_kit", enabled: false };
    const codes = (...orders: object[]) => evaluateOrders(orders, self({ components }), 1).results.map((r) => r.code);
    expect(codes(repair, fire)).toEqual([undefined, "conflicting_order"]);
    expect(codes(fire, repair)).toEqual([undefined, "conflicting_order"]);
    expect(codes(repair, off)).toEqual([undefined, "conflicting_order"]);

    const w = copy(WORLD);
    me(w).self.activeOrders = [
      { orderId: "a", action: "repair", component: "repair_kit", target: "cannon", progress: 0.5 },
    ];
    const during = observe(w).self;
    expect(during.activeOrders[0].target).toBe("cannon");
    expect(code(fire, during)).toBe("under_repair");
    expect(code({ orderId: "d", action: "set_enabled", component: "cannon", enabled: false }, during)).toBe(
      "under_repair",
    );
    expect(code({ orderId: "e", action: "cancel", cancelOrderId: "a" }, during)).toBeUndefined();
  });

  it("conserva los motivos de disparo que el motor ya usa", () => {
    for (const c of FIRE_REJECTIONS) expect(Object.keys(ORDER_CODES)).toContain(c);
  });
});

describe("giro de la montura", () => {
  const deg = (d: number) => (d * Math.PI) / 180;
  const mount = (p: Partial<MountState> = {}): MountState => ({
    facingRad: 0,
    turretArcRad: Math.PI * 2,
    turretRateRads: 1,
    offsetRad: 0,
    ...p,
  });
  const angle = (d: number, frame: "hull" | "world" = "hull") => ({ mode: "angle" as const, angleRad: deg(d), frame });
  const run = (m: MountState, aim: Parameters<typeof stepMount>[1], ticks: number, heading = 0) => {
    const seen = [m];
    for (let i = 0; i < ticks; i++) seen.push(stepMount(seen[i], aim, heading));
    return seen;
  };

  it("gira a su velocidad, menos si está dañada, y no se pasa del objetivo", () => {
    expect(stepMount(mount(), angle(90), 0, 1, 30).offsetRad).toBeCloseTo(1, 9);
    expect(stepMount(mount(), angle(90), 0, 0.5, 30).offsetRad).toBeCloseTo(0.5, 9);
    expect(stepMount(mount(), { mode: "rate", rateRads: -50 }, 0, 1, 30).offsetRad).toBeCloseTo(-1, 9);
    expect(run(mount(), angle(30), 60).at(-1)!.offsetRad).toBeCloseTo(deg(30), 9);
  });

  it("sin tope, cruza ±180° por el camino corto", () => {
    const path = run(mount({ offsetRad: deg(170) }), angle(-170), 30);
    expect(mountHeading(path.at(-1)!, 0)).toBeCloseTo(deg(-170), 9);
    for (const m of path) expect(Math.abs(mountHeading(m, 0))).toBeGreaterThanOrEqual(deg(170) - 1e-9);
  });

  it("una montura trasera limitada también cruza ±180° y nunca mira hacia delante", () => {
    const rear = mount({ facingRad: Math.PI, turretArcRad: deg(90), offsetRad: deg(-40) }); // mira a 140°
    const path = run(rear, angle(-140), 60);
    expect(mountHeading(path.at(-1)!, 0)).toBeCloseTo(deg(-140), 9);
    for (const m of path) expect(Math.abs(mountHeading(m, 0))).toBeGreaterThanOrEqual(deg(135) - 1e-9);
  });

  it("con tope no ataja por la zona prohibida aunque el camino corto pase por ella", () => {
    const wide = mount({ turretArcRad: deg(300), offsetRad: deg(140) });
    const path = run(wide, angle(-140), 200);
    expect(path.at(-1)!.offsetRad).toBeCloseTo(deg(-140), 9);
    for (const m of path) expect(Math.abs(m.offsetRad)).toBeLessThanOrEqual(deg(150) + 1e-9);
    expect(path.some((m) => Math.abs(m.offsetRad) < deg(5))).toBe(true);
  });

  it("se detiene en el tope al girar por velocidad o cuando el vehículo gira y deja fuera el objetivo", () => {
    const m = mount({ turretArcRad: deg(90) });
    expect(run(m, { mode: "rate", rateRads: 1 }, 300).at(-1)!.offsetRad).toBeCloseTo(deg(45), 9);
    expect(run(m, angle(0, "world"), 300, deg(80)).at(-1)!.offsetRad).toBeCloseTo(deg(-45), 9);
  });

  it("si una carga reduce el arco, la montura vuelve sin saltar y no se aleja más", () => {
    const out = mount({ turretArcRad: deg(40), offsetRad: deg(60) });
    expect(stepMount(out, { mode: "rate", rateRads: 1 }, 0).offsetRad).toBeCloseTo(deg(60), 9);
    expect(stepMount(out, angle(0), 0).offsetRad).toBeCloseTo(deg(60) - 1 / 30, 9);
  });
});

describe("daño por zona", () => {
  const spec: VehicleSpec = {
    chassisId: "chassis.trial@1",
    hullHp: 1000,
    radiusM: 1,
    massKg: 1000,
    modules: [
      {
        slot: "armor_front",
        moduleId: "armor.trial@1",
        category: "armor",
        massKg: 1,
        costCredits: 0,
        hp: 100,
        sector: "front",
        reduction: 0.5,
      },
      { slot: "tank", moduleId: "storage.trial@1", category: "utility", massKg: 1, costCredits: 0, hp: 100 },
    ],
  };
  const hit = (v: Vehicle, from: { x: number; y: number }, penetration = 0, heading = 0) =>
    resolveDamage(
      {
        amount: 100,
        type: "kinetic",
        penetration,
        from,
        owner: null,
        ownerTeam: null,
        sourceKind: "projectile",
        seq: 1,
      },
      v,
      { position: { x: 0, y: 0 }, heading },
      new Rng("zona"),
      300,
    );

  it("la zona sale de la dirección del impacto respecto al morro, también al cruzar ±180°", () => {
    const o = { x: 0, y: 0 };
    expect(sectorOfImpact(Math.PI - 0.1, { x: -10, y: -1 }, o)).toBe("front");
    expect(sectorOfImpact(-Math.PI + 0.1, { x: -10, y: 1 }, o)).toBe("front");
    expect(sectorOfImpact(Math.PI, { x: 10, y: 0 }, o)).toBe("rear");
    expect(sectorOfImpact(Math.PI, { x: 0, y: 10 }, o)).toBe("right");
  });

  it("el blindaje sólo protege su zona y la penetración le resta eficacia", () => {
    const fresh = () => new Vehicle("veh_1", "rojo", "bot", spec);
    const [front, rear, pierced] = [
      hit(fresh(), { x: 9, y: 0 }),
      hit(fresh(), { x: -9, y: 0 }),
      hit(fresh(), { x: 9, y: 0 }, 0.3),
    ];
    expect([front.sector, front.effective]).toEqual(["front", 50]);
    expect([rear.sector, rear.effective, rear.absorbed]).toEqual(["rear", 100, 0]);
    expect(pierced.effective).toBeCloseTo(80, 9);
  });

  it("el impacto en el depósito llega a la pieza, a los demás equipos y a la siguiente observación", () => {
    const record = hit(new Vehicle("veh_1", "rojo", "bot", spec), { x: 0, y: 9 });
    expect(record.moduleSlot).toBe("tank");
    const effect = impactEffect(record, 1, OWN_COMPONENTS);
    expect(effect.integrityAfter).toBeCloseTo(0.3, 9);
    expect(effect).toMatchObject({
      tick: 300,
      seq: 1,
      vehicleId: "veh_1",
      component: "tank",
      zone: "left",
      integrityBefore: 0.9,
      componentDestroyed: false,
      vehicleDestroyed: false,
    });
    const w = copy(WORLD);
    me(w).self.components = withImpact(me(w).self.components, effect);
    const seen = observe(w).self.components;
    expect(seen.find((c) => c.instanceId === "tank")).toMatchObject({ integrity: 0.3, state: "critical" });
    expect(seen.filter((c) => c.instanceId !== "tank")).toEqual(
      observe().self.components.filter((c) => c.instanceId !== "tank"),
    );
  });

  it("la rotura la decide el motor, no la salud redondeada", () => {
    const hitBy = (moduleDamage: number, moduleDestroyed: boolean) =>
      impactEffect({ tick: 1, target: "veh_1", moduleSlot: "tank", moduleDamage, moduleDestroyed, killed: false }, 1, [
        { ...OWN_COMPONENTS.find((c) => c.instanceId === "tank")!, integrity: 1, hpMax: 50 },
      ]);
    const alive = hitBy(50 - 1e-7, false);
    expect(alive.componentDestroyed).toBe(false);
    expect(alive.integrityAfter).toBeGreaterThan(0);
    expect(withImpact(OWN_COMPONENTS, alive).find((c) => c.instanceId === "tank")?.state).toBe("critical");
    expect(hitBy(50 - 1e-7, true)).toMatchObject({ componentDestroyed: true, integrityAfter: 0 });
  });

  it("sólo son dañables las piezas no rotas de esa zona; un impacto sin pieza no cambia ninguna", () => {
    expect(damageableInZone(OWN_COMPONENTS, "rear").map((c) => c.instanceId)).toEqual(
      ["radar_rear", "rack", "jerry_1"].sort(),
    );
    const none = impactEffect(
      { tick: 1, target: "veh_1", moduleSlot: null, moduleDamage: 0, moduleDestroyed: false, killed: false },
      1,
      OWN_COMPONENTS,
    );
    expect(none).toMatchObject({ component: null, zone: null, componentDestroyed: false });
    expect(withImpact(OWN_COMPONENTS, none)).toEqual(OWN_COMPONENTS);
  });
});

it("ningún canal promete identidad: sus clases son las de esta lista", () => {
  expect([...new Set(Object.values(CHANNEL_RULES).flatMap((r) => r.kinds))].sort()).toEqual([
    "beacon",
    "echo",
    "engine",
    "explosion",
    "gunshot",
    "heat",
    "presence",
    "projectile",
    "shape",
    "surface",
    "transmission",
  ]);
});
