import { describe, expect, it } from "vitest";
import { queueDamage, stepCargo } from "./cargo.js";
import { FUEL_REF, PARTS_REF, exampleHolder, exampleInventoryRules as rules } from "./examples/inventory.js";
import { EXAMPLE_STATIONS, EXAMPLE_SUPPLY_RULES, EXAMPLE_TEAMS } from "./examples/supply.js";
import { EXAMPLE_CATALOG } from "./examples/vehicles.js";
import {
  activeExchangesOf,
  auditSupply,
  createSupply,
  proposalsFor,
  reachOf,
  stepSupply,
  type SupplyInput,
  type SupplyOrder,
  type SupplyRules,
  type SupplyState,
  type SupplyVehicle,
} from "./exchange.js";
import { auditInventory, createInventory, type HolderState, type InventoryState } from "./inventory.js";
import {
  createStations,
  stationHolder,
  stationIssues,
  stationPlaces,
  stepStations,
  type Point,
  type StationDef,
} from "./stations.js";
import { createBattleSystems, type BattleSystemsState, type EngineOp } from "./tick.js";

const POSTA = { x: 60, y: 40 };
const CRUCE = { x: 100, y: 10 };
const FAR = { x: 0, y: 90 };
const ALL = ["alfa", "bravo", "carlos", "delta"];
type Where = { team: string; position: Point; stopped: boolean; perceives: string[]; talksTo: string[] };

/** Lo que hace el motor: posiciones, percepción y una llamada a `stepCargo` por tick. */
class Rig {
  tick = 0;
  battle: BattleSystemsState;
  supply: SupplyState;
  contested: ReadonlySet<string> = new Set();
  emptied: string[] = [];
  results: string[] = [];
  wrecks = new Map<string, Point>();
  /** Al revés, para comprobar que el orden de llegada no cuenta. */
  reverse = false;
  cars: Record<string, Where> = {};
  readonly initial: InventoryState;
  constructor(
    teams: Record<string, string> = { alfa: "red", bravo: "red" },
    edit: (h: HolderState) => void = () => {},
    readonly stations: readonly StationDef[] = EXAMPLE_STATIONS,
    readonly limits: SupplyRules = EXAMPLE_SUPPLY_RULES,
    readonly rules_ = rules,
  ) {
    const holders = Object.keys(teams).map((id) => {
      const h = { ...structuredClone(exampleHolder(id === "alfa" ? "alfa" : "bravo")), id };
      edit(h);
      return h;
    });
    this.initial = createInventory(rules_, [...holders, ...stations.map((d) => stationHolder(EXAMPLE_CATALOG, d))]);
    this.battle = createBattleSystems(this.initial)!;
    this.supply = createSupply(stations);
    for (const [id, team] of Object.entries(teams)) {
      this.cars[id] = { team, position: POSTA, stopped: true, perceives: ["posta"], talksTo: ALL };
    }
  }
  input(orders: Record<string, SupplyOrder[]> = {}): SupplyInput {
    const list = Object.entries(this.cars).filter(([id]) => !this.holder(id).destroyed);
    const entry = ([id, c]: [string, Where]): [string, SupplyVehicle] => [
      id,
      { ...c, perceives: new Set(c.perceives), talksTo: new Set(c.talksTo), orders: orders[id] ?? [] },
    ];
    const stations = this.reverse ? [...this.stations].reverse() : this.stations;
    return {
      rules: this.limits,
      stations,
      state: this.supply,
      vehicles: new Map((this.reverse ? list.reverse() : list).map(entry)),
      wrecks: this.wrecks,
    };
  }
  step(orders: Record<string, SupplyOrder[]> = {}, engine: EngineOp[] = []) {
    this.tick++;
    const out = stepCargo(this.rules_, this.battle, this.tick, {
      engine,
      spend: () => new Map(),
      supply: this.input(orders),
    });
    expect(out.engineRejected).toEqual([]);
    this.battle = out.battle;
    this.supply = JSON.parse(JSON.stringify(out.supply!.state));
    expect(this.supply).toEqual(out.supply!.state);
    this.contested = out.supply!.contested;
    this.emptied = out.supply!.emptied;
    for (const [id, list] of [...out.supply!.results].sort()) {
      for (const r of list) {
        expect(r.tick).toBe(this.tick);
        this.results.push([id, r.orderId, r.status, r.code].filter(Boolean).join(" "));
      }
    }
    expect(auditInventory(this.rules_, this.battle.inventory, { initial: this.initial })).toEqual([]);
    expect(this.audit()).toEqual([]);
    return this;
  }
  audit(state: unknown = this.supply) {
    const s = state as SupplyState;
    return auditSupply(EXAMPLE_CATALOG, this.limits, this.stations, EXAMPLE_TEAMS, s, this.battle.inventory);
  }
  run(ticks: number) {
    for (let i = 0; i < ticks; i++) this.step();
    return this;
  }
  said() {
    return this.results.splice(0);
  }
  holder(id: string) {
    return this.battle.inventory.holders.find((h) => h.id === id)!;
  }
  units(id: string, box: string) {
    return this.holder(id)?.containers.find((c) => c.id === box)?.units;
  }
  reach(id: string) {
    return reachOf(this.input(), this.contested, this.battle.inventory, id);
  }
  /** Destruye al cerrar el tick, como el daño. */
  kill(id: string, permille = 1000) {
    const op: EngineOp = { op: "destroy", holder: id, wreckId: `wreck_${id}_${this.tick}`, storagePermille: permille };
    this.battle = queueDamage(this.rules_, this.battle, this.tick, { engine: [op] });
    this.wrecks.set(`wreck_${id}_${this.tick}`, this.cars[id].position);
    return `wreck_${id}_${this.tick}`;
  }
}

const load = (units = 20_000, orderId = "c1", place = "posta"): SupplyOrder => ({
  orderId,
  action: "load",
  place,
  store: "tanque",
  target: "tank",
  units,
});
const offer = (units = 20_000, to = "bravo"): SupplyOrder => ({
  orderId: "o1",
  action: "offer",
  to,
  component: "tank",
  units,
});
const accept = (proposal: number, from = "alfa"): SupplyOrder => ({
  orderId: "a1",
  action: "accept",
  from,
  proposal,
  target: "tank",
});
const cancel = (cancelOrderId: string): SupplyOrder => ({ orderId: "x1", action: "cancel", cancelOrderId });

describe("estaciones · mapa", () => {
  const issues = (defs: unknown) => stationIssues(EXAMPLE_CATALOG, EXAMPLE_TEAMS, defs);
  it("las de ejemplo valen y las secretas nunca salen como públicas", () => {
    expect(issues(EXAMPLE_STATIONS)).toEqual([]);
    expect(stationPlaces(EXAMPLE_STATIONS).map((p) => [p.id, p.visibility])).toEqual([
      ["posta", "public"],
      ["polvorin", "secret"],
      ["cruce", "secret"],
    ]);
  });
  it.each<[string, string, (d: any) => unknown]>([
    ["nombre repetido", "id", (d) => (d[1].id = "posta")],
    ["nombre de un resto", "id", (d) => (d[0].id = "wreck_a")],
    ["nombre mal escrito", "id", (d) => (d[0].id = "La Posta")],
    ["sin radio", "radiusM", (d) => (d[0].radiusM = 0)],
    ["posición que no es un número", "position", (d) => (d[0].position.x = NaN)],
    ["equipo que no juega", "access", (d) => (d[1].access.team = "green")],
    ["captura instantánea", "access", (d) => (d[2].access.captureTicks = 0)],
    ["baliza muda", "visibility", (d) => (d[2].visibility.signature = { emissions: 0 })],
    ["canal inventado", "visibility", (d) => (d[2].visibility.signature = { olfato: 1 })],
    ["nadie a la vez", "maxConcurrent", (d) => (d[0].maxConcurrent = 0)],
    ["medio mililitro", "stores", (d) => (d[0].stores[0].units = 0.5)],
    ["más de lo que cabe", "stores", (d) => (d[0].stores[0].units = 200_001)],
    [
      "recurso sin ficha, aunque esté vacío",
      "stores",
      (d) => Object.assign(d[0].stores[0], { resource: "x@1", units: 0 }),
    ],
    ["bidón sin ficha", "stores", (d) => (d[0].yard.containers[0].containerRef = "x@1")],
    ["bidón que no admite", "stores", (d) => (d[0].yard.accepts = [])],
    ["bidón vacío con recurso", "yard", (d) => (d[0].yard.containers[0].units = 0)],
    ["campo de más", "", (d) => (d[0].secreto = 1)],
  ])("no vale: %s", (_, field, change) => {
    const defs = structuredClone(EXAMPLE_STATIONS) as any;
    change(defs);
    expect(issues(defs).map((i) => i.field)).toEqual([field]);
  });
  it("cualquier basura da un problema y no lanza", () => {
    const visit = (root: any, at: any) => {
      for (const key of Object.keys(at)) {
        const old = at[key];
        for (const bad of [null, undefined, "x", -1, [], {}, NaN]) {
          at[key] = bad;
          expect(() => issues(root)).not.toThrow();
        }
        at[key] = old;
        if (typeof old === "object" && old !== null) visit(root, old);
      }
    };
    const defs = structuredClone(EXAMPLE_STATIONS) as any;
    visit(defs, defs);
    for (const bad of [null, 3, "x", {}, [null], [[]]]) expect(issues(bad)).not.toEqual([]);
  });
});

describe("estaciones · captura y disputa", () => {
  const at = (team: string, position: Point = CRUCE) => ({ team, position });
  const step = (s: ReturnType<typeof createStations>, ...v: ReturnType<typeof at>[]) => {
    const one = stepStations(EXAMPLE_STATIONS, s, v);
    expect(stepStations(EXAMPLE_STATIONS, s, [...v].reverse())).toEqual(one);
    return one;
  };
  const cruce = (s: ReturnType<typeof createStations>) => s.find((x) => x.id === "cruce")!;
  const times = (n: number, s: ReturnType<typeof createStations>, ...v: ReturnType<typeof at>[]) => {
    for (let i = 0; i < n; i++) s = step(s, ...v).states;
    return s;
  };
  it("se captura en los ticks justos; dos del mismo equipo no van más deprisa", () => {
    const almost = times(89, createStations(EXAMPLE_STATIONS), at("red"), at("red"));
    expect(cruce(almost)).toMatchObject({ owner: null, capture: { team: "red", ticks: 89 } });
    expect(cruce(times(1, almost, at("red")))).toEqual({ id: "cruce", owner: "red", capture: null });
  });
  it("la disputa para la captura; irse la pierde; y el dueño lo es hasta que otro la completa", () => {
    const s = times(50, createStations(EXAMPLE_STATIONS), at("red"));
    const fight = step(s, at("red"), at("blue"));
    expect([...fight.contested]).toEqual(["cruce"]);
    expect(cruce(fight.states).capture).toEqual({ team: "red", ticks: 50 });
    expect(cruce(step(fight.states).states).capture).toBeNull();
    expect(cruce(step(fight.states, at("blue")).states).capture).toEqual({ team: "blue", ticks: 1 });
    const red = times(90, s, at("red"));
    expect(cruce(times(89, red, at("blue"))).owner).toBe("red");
    expect(cruce(times(90, red, at("blue"))).owner).toBe("blue");
  });
  it("el borde del radio cuenta como dentro y una exclusiva nunca cambia de manos", () => {
    const s = createStations(EXAMPLE_STATIONS);
    expect([...step(s, at("red"), at("blue", { x: 108, y: 10 })).contested]).toEqual(["cruce"]);
    expect([...step(s, at("red"), at("blue", { x: 108.01, y: 10 })).contested]).toEqual([]);
    const inside = at("blue", { x: 10, y: 10 });
    expect(times(200, s, inside).find((x) => x.id === "polvorin")!.owner).toBe("red");
  });
});

describe("estaciones · cargar y dejar", () => {
  it("20 litros de una estación son una operación: 4 s, y a la mitad hay 10", () => {
    const r = new Rig().step({ alfa: [load()] }).run(60);
    expect([r.units("posta", "tanque"), r.units("alfa", "tank")]).toEqual([20_000, 110_000]);
    expect(activeExchangesOf(r.supply, r.battle.inventory, r.tick, "alfa")).toEqual([{ orderId: "c1", progress: 0.5 }]);
    r.run(60);
    expect([r.units("posta", "tanque"), r.units("alfa", "tank")]).toEqual([10_000, 120_000]);
    expect(r.said()).toEqual(["alfa c1 accepted", "alfa c1 completed"]);
  });
  it("disputada: lo que había abierto se para con lo cumplido, y nadie empieza", () => {
    const r = new Rig({ alfa: "red", bravo: "blue" });
    r.cars.bravo.position = FAR;
    r.step({ alfa: [load()] }).run(59);
    r.cars.bravo.position = POSTA;
    r.step({ bravo: [load(1000, "b1")] });
    expect(r.said()).toEqual(["alfa c1 accepted", "alfa c1 interrupted contested", "bravo b1 rejected contested"]);
    expect(r.units("alfa", "tank")).toBe(110_000);
    expect(r.reach("alfa")).toEqual([{ id: "posta", kind: "station", status: "contested", stores: [] }]);
    r.cars.bravo.position = FAR;
    expect(r.step({ alfa: [load(1000, "c2")] }).said()).toEqual(["alfa c2 accepted"]);
  });
  it("salir del radio la interrumpe; moverse dentro o dejar de detectarla, no", () => {
    const r = new Rig().step({ alfa: [load()] });
    Object.assign(r.cars.alfa, { stopped: false, perceives: [], position: { x: 66, y: 40 } });
    r.run(59);
    expect(r.said()).toEqual(["alfa c1 accepted"]);
    r.cars.alfa.position = { x: 66.1, y: 40 };
    expect(r.step().said()).toEqual(["alfa c1 interrupted out_of_reach"]);
    expect(r.units("alfa", "tank")).toBe(110_000);
  });
  it("la exclusiva y la que no es tuya no dicen qué guardan", () => {
    const r = new Rig({ alfa: "red", bravo: "blue" });
    r.cars.bravo = { ...r.cars.bravo, position: { x: 10, y: 10 }, perceives: ["polvorin"] };
    r.cars.alfa = { ...r.cars.alfa, position: CRUCE, perceives: ["cruce"] };
    r.step({ alfa: [load(1000, "c1", "cruce")], bravo: [load(1000, "b1", "polvorin")] });
    expect(r.said()).toEqual(["alfa c1 rejected not_allowed", "bravo b1 rejected not_allowed"]);
    expect(r.reach("bravo")).toEqual([{ id: "polvorin", kind: "station", status: "not_allowed", stores: [] }]);
    r.run(89).step({ alfa: [load(1000, "c2", "cruce")] });
    expect(r.said()).toEqual(["alfa c2 accepted"]);
  });
  it("si te la capturan a mitad, se para", () => {
    const r = new Rig({ alfa: "red" }, undefined, [
      { ...EXAMPLE_STATIONS[2], stores: [{ ...EXAMPLE_STATIONS[2].stores[0], units: 100_000 }] },
    ]);
    r.cars.alfa = { ...r.cars.alfa, position: CRUCE, perceives: ["cruce"] };
    r.run(90).step({ alfa: [load(20_000, "c1", "cruce")] });
    r.supply.stations[0].owner = "blue";
    expect(r.step().said()).toEqual(["alfa c1 accepted", "alfa c1 interrupted not_allowed"]);
  });
  it("cada depósito admite lo que dice el mapa", () => {
    const r = new Rig();
    const put: SupplyOrder = {
      orderId: "p",
      action: "unload",
      place: "posta",
      component: "repair_kit",
      store: "estante",
      units: 1,
    };
    expect(r.step({ alfa: [put] }).said()).toEqual(["alfa p rejected not_allowed"]);
    const fuel: SupplyOrder = {
      orderId: "q",
      action: "unload",
      place: "posta",
      component: "tank",
      store: "tanque",
      units: 5000,
    };
    r.step({ alfa: [fuel] }).run(30);
    expect([r.said(), r.units("posta", "tanque")]).toEqual([["alfa q accepted", "alfa q completed"], 35_000]);
    const closed = structuredClone(EXAMPLE_STATIONS) as StationDef[];
    closed[0].stores[0].take = false;
    expect(new Rig(undefined, undefined, closed).step({ alfa: [load()] }).said()).toEqual([
      "alfa c1 rejected not_allowed",
    ]);
  });
  it("un bidón entero se recoge y se deja; dos que los dejan a la vez no chocan de nombre", () => {
    const r = new Rig();
    const take: SupplyOrder = {
      orderId: "t",
      action: "load",
      place: "posta",
      store: "bidon",
      target: "hold",
      as: "extra",
    };
    r.step({ alfa: [take] }).run(90);
    expect([r.units("alfa", "extra"), r.units("posta", "bidon")]).toEqual([50_000, undefined]);
    const drop = (component: string): SupplyOrder => ({ orderId: "d", action: "unload", place: "posta", component });
    r.step({ alfa: [drop("extra")], bravo: [drop("jerry_1")] }).run(90);
    const yard = r.holder("posta").containers.filter((c) => c.portable);
    expect(yard.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(r.said().filter((x) => x.includes("rejected"))).toEqual([]);
  });
});

describe("bidones que se dejan", () => {
  const drop = (component = "jerry_1"): SupplyOrder => ({ orderId: "d", action: "unload", place: "posta", component });
  it("el nombre no dice quién lo trajo: entre dos a la vez, va por sorteo", () => {
    const first = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const r = new Rig(undefined, undefined, undefined, undefined, { ...rules, seed: `n${i}` });
      r.step({ alfa: [drop()], bravo: [drop()] });
      const c1 = r.battle.inventory.reservations.find((x) => x.kind === "haul" && x.to.as === "c1")!;
      first.add(c1.actor);
    }
    expect([...first].sort()).toEqual(["alfa", "bravo"]);
  });
  it("donde el mapa no deja, no se dejan", () => {
    const closed = structuredClone(EXAMPLE_STATIONS) as StationDef[];
    closed[0].yard!.put = false;
    expect(new Rig(undefined, undefined, closed).step({ alfa: [drop()] }).said()).toEqual([
      "alfa d rejected not_allowed",
    ]);
  });
});

describe("dos reclaman lo último", () => {
  const part = (orderId: string): SupplyOrder => ({
    orderId,
    action: "load",
    place: "posta",
    store: "estante",
    target: "repair_kit",
    units: 1,
  });
  const room = (h: HolderState) =>
    Object.assign(
      h.containers.find((c) => c.id === "repair_kit")!,
      { units: 5 },
    );
  const race = (seed: string, reverse: boolean) => {
    const r = new Rig(undefined, room, undefined, undefined, { ...rules, seed });
    r.reverse = reverse;
    return r.step({ alfa: [part("a")], bravo: [part("b")] });
  };
  it("gana uno solo, el mismo lleguen como lleguen, y a veces uno y a veces otro", () => {
    const wins = { alfa: 0, bravo: 0 };
    for (let i = 0; i < 60; i++) {
      const one = race(`s${i}`, false);
      const two = race(`s${i}`, true);
      expect(two.battle).toEqual(one.battle);
      expect(two.supply).toEqual(one.supply);
      const said = one.said();
      expect(two.said()).toEqual(said);
      const winner = said.find((x) => x.endsWith("accepted"))!.split(" ")[0] as "alfa" | "bravo";
      const loser = winner === "alfa" ? "bravo b" : "alfa a";
      expect(said).toContain(`${loser} rejected unavailable`);
      wins[winner]++;
      one.run(6);
      expect([one.units(winner, "repair_kit"), one.units("posta", "estante")]).toEqual([6, 0]);
    }
    expect(Math.min(wins.alfa, wins.bravo)).toBeGreaterThan(15);
  });
  it("quien llegó un tick antes lo conserva", () => {
    const r = new Rig(undefined, room).step({ bravo: [part("b")] }).step({ alfa: [part("a")] });
    expect(r.said()).toEqual(["bravo b accepted", "alfa a rejected unavailable"]);
  });
});

describe("entre compañeros", () => {
  it("20 litros tardan 8 s; interrumpir a los 4 s deja 10 litros exactos", () => {
    const r = new Rig().step({ alfa: [offer()] });
    expect(proposalsFor(r.limits, r.supply, "bravo")).toEqual([
      { from: "alfa", proposal: 1, kind: "offer", expiresTick: 151, resource: FUEL_REF, units: 20_000 },
    ]);
    expect(r.battle.inventory.reservations).toEqual([]);
    r.step({ bravo: [accept(1)] });
    const half = structuredClone({ battle: r.battle, supply: r.supply, tick: r.tick });
    r.run(119);
    r.cars.alfa.stopped = false;
    r.step();
    expect([r.units("alfa", "tank"), r.units("bravo", "tank")]).toEqual([90_000, 110_000]);
    expect(r.said()).toEqual([
      "alfa o1 accepted",
      "alfa o1 in_progress",
      "bravo a1 accepted",
      "alfa o1 interrupted not_stopped",
      "bravo a1 interrupted partner_unavailable",
    ]);
    // Sin interrumpir, desde el mismo punto guardado: no acaba hasta el tick 240.
    Object.assign(r, structuredClone(half));
    r.cars.alfa.stopped = true;
    r.run(239);
    expect(r.said()).toEqual([]);
    expect(r.step().said()).toEqual(["alfa o1 completed", "bravo a1 completed"]);
    expect([r.units("alfa", "tank"), r.units("bravo", "tank")]).toEqual([80_000, 120_000]);
  });
  it("pedir: el que recibe ya dijo dónde, y el otro elige de dónde sale", () => {
    const ask: SupplyOrder = {
      orderId: "p1",
      action: "request",
      to: "alfa",
      resource: FUEL_REF,
      units: 5000,
      target: "tank",
    };
    const give: SupplyOrder = { orderId: "g1", action: "accept", from: "bravo", proposal: 1, component: "jerry_1" };
    const r = new Rig()
      .step({ bravo: [ask] })
      .step({ alfa: [give] })
      .run(60);
    expect(r.units("bravo", "tank")).toBe(105_000);
    expect(r.units("alfa", "jerry_1")).toBe(45_000);
    expect(r.said().at(-1)).toBe("bravo p1 completed");
  });
  it("un bidón entero sigue en origen hasta el final", () => {
    const give: SupplyOrder = { orderId: "o1", action: "offer", to: "bravo", component: "jerry_1" };
    const take: SupplyOrder = { orderId: "a1", action: "accept", from: "alfa", proposal: 1, target: "hold", as: "mio" };
    const r = new Rig().step({ alfa: [give] });
    expect(r.step({ bravo: [accept(1)] }).said()).toEqual(["alfa o1 accepted", "bravo a1 rejected invalid_order"]);
    r.step({ bravo: [take] }).run(179);
    expect([r.units("alfa", "jerry_1"), r.units("bravo", "mio")]).toEqual([50_000, undefined]);
    r.step();
    expect([r.units("alfa", "jerry_1"), r.units("bravo", "mio")]).toEqual([undefined, 50_000]);
  });
  it("los dos tienen que estar parados, cerca y comunicados; del otro sólo se sabe que no puede", () => {
    const reply = (change: (r: Rig) => void) => {
      const r = new Rig().step({ alfa: [offer()] });
      change(r);
      r.said();
      return r.step({ bravo: [accept(1)] }).said();
    };
    expect(reply((r) => (r.cars.bravo.stopped = false))).toEqual(["bravo a1 rejected not_stopped"]);
    const no = ["bravo a1 rejected partner_unavailable"];
    expect(reply((r) => (r.cars.alfa.stopped = false))).toEqual(no);
    expect(reply((r) => (r.cars.bravo.talksTo = []))).toEqual(no);
    expect(reply((r) => (r.cars.alfa.position = { x: 66.1, y: 40 }))).toEqual(no);
    expect(reply((r) => (r.cars.alfa.position = { x: 66, y: 40 }))).toContain("bravo a1 accepted");
  });
  it("si al compañero no le cabe o ya no lo tiene, se responde lo mismo que si se ha ido", () => {
    const no = ["alfa a1 rejected partner_unavailable"];
    const ask = (units: number): SupplyOrder => ({
      orderId: "p1",
      action: "request",
      to: "alfa",
      resource: FUEL_REF,
      units,
      target: "tank",
    });
    const give: SupplyOrder = { orderId: "a1", action: "accept", from: "bravo", proposal: 1, component: "tank" };
    const full = new Rig().step({ bravo: [ask(20_001)] });
    full.said();
    expect(full.step({ alfa: [give] }).said()).toEqual(no);
    const room = (h: HolderState) =>
      Object.assign(
        h.containers.find((c) => c.id === "tank")!,
        { units: 20_000 },
      );
    const spent = new Rig(undefined, room).step({ bravo: [offer(20_000, "alfa")] });
    const dump: SupplyOrder = {
      orderId: "u",
      action: "unload",
      place: "posta",
      component: "tank",
      store: "tanque",
      units: 1000,
    };
    spent
      .step({ bravo: [dump] })
      .run(30)
      .said();
    expect(spent.step({ alfa: [accept(1, "bravo")] }).said()).toEqual(no);
  });
  it("a un rival, a uno mismo, a nadie y a quien no llega la radio se les responde igual", () => {
    const r = new Rig({ alfa: "red", bravo: "red", carlos: "blue" });
    for (const to of ["carlos", "alfa", "nadie"]) {
      expect(r.step({ alfa: [offer(1000, to)] }).said()).toEqual(["alfa o1 rejected partner_unavailable"]);
    }
    r.cars.alfa.talksTo = [];
    expect(r.step({ alfa: [offer()] }).said()).toEqual(["alfa o1 rejected partner_unavailable"]);
    expect(r.supply.proposals).toEqual([]);
  });
  it("una propuesta ajena, gastada o inventada no se puede aceptar", () => {
    const r = new Rig({ alfa: "red", bravo: "red", carlos: "red" }).step({ alfa: [offer()] });
    r.step({ carlos: [accept(1)], bravo: [accept(2)] });
    r.step({ bravo: [accept(1)] })
      .step({ bravo: [cancel("a1")] })
      .step({ bravo: [accept(1)] });
    expect(r.said().filter((x) => x.includes("rejected"))).toEqual([
      "bravo a1 rejected proposal_not_found",
      "carlos a1 rejected proposal_not_found",
      "bravo a1 rejected proposal_not_found",
    ]);
  });
  it("una a la vez; caduca en su tick; y cancelar gana a aceptar", () => {
    const r = new Rig().step({ alfa: [offer()] }).step({ alfa: [{ ...offer(), orderId: "o2" } as SupplyOrder] });
    r.run(148);
    expect(r.said()).toEqual(["alfa o1 accepted", "alfa o2 rejected proposal_pending"]);
    expect(r.step({ bravo: [accept(1)] }).said()).toEqual([
      "alfa o1 interrupted proposal_expired",
      "bravo a1 rejected proposal_not_found",
    ]);
    r.step({ alfa: [offer()] }).step({ alfa: [cancel("o1")], bravo: [accept(152)] });
    expect(r.said()).toEqual(["alfa o1 accepted", "alfa o1 cancelled", "bravo a1 rejected proposal_not_found"]);
  });
  it("dos ofertas en el mismo tick: sólo la primera; y no se ofrece lo que no se tiene", () => {
    const r = new Rig().step({
      alfa: [offer(), { ...offer(), orderId: "o2" } as SupplyOrder],
      bravo: [offer(100_001, "alfa")],
    });
    expect(r.said()).toEqual([
      "alfa o1 accepted",
      "alfa o2 rejected proposal_pending",
      "bravo o1 rejected insufficient_units",
    ]);
  });
  it("la propuesta de un destruido desaparece, y quien cae en este tick no recibe respuesta", () => {
    const r = new Rig().step({ alfa: [offer()] });
    r.said();
    const op: EngineOp = { op: "destroy", holder: "alfa", wreckId: "w1", storagePermille: 0 };
    r.step({ alfa: [cancel("o1"), load()], bravo: [accept(1)] }, [op]);
    expect([r.said(), r.supply.proposals]).toEqual([["bravo a1 rejected proposal_not_found"], []]);
  });
  it("los dos cancelan a la vez: se para una vez y cada uno lo sabe", () => {
    const r = new Rig()
      .step({ alfa: [offer()] })
      .step({ bravo: [accept(1)] })
      .run(59);
    r.said();
    r.step({ alfa: [cancel("o1")], bravo: [cancel("a1")] });
    expect(r.said()).toEqual(["alfa o1 cancelled", "bravo a1 cancelled"]);
    expect(r.units("bravo", "tank")).toBe(105_000);
  });
  it("si aceptar falla por lo propio, la propuesta sigue; lo del otro no se cuenta", () => {
    const r = new Rig().step({ alfa: [offer()] });
    r.step({ bravo: [{ ...accept(1), target: "nada" } as SupplyOrder] });
    expect(r.said()).toEqual(["alfa o1 accepted", "bravo a1 rejected unknown_container"]);
    r.step({ alfa: [load(1000)] }).step({ bravo: [accept(1)] });
    expect(r.said()).toEqual(["alfa c1 accepted", "bravo a1 rejected partner_unavailable"]);
    r.run(30).said();
    expect(r.step({ bravo: [accept(1)] }).said()).toContain("bravo a1 accepted");
  });
  it("destruido uno a mitad: el otro conserva lo recibido y el destruido no recibe respuesta", () => {
    const r = new Rig()
      .step({ alfa: [offer()] })
      .step({ bravo: [accept(1)] })
      .run(119);
    r.said();
    const wreck = r.kill("alfa");
    expect(r.step().said()).toEqual(["bravo a1 interrupted partner_unavailable"]);
    expect(r.units("bravo", "tank")).toBe(110_000);
    expect(r.holder(wreck).containers.find((c) => c.resource === FUEL_REF)!.units).toBe((90_000 + 50_000) / 2);
  });
  it("una fuga que vacía el depósito: el dueño sabe por qué, el otro no", () => {
    const r = new Rig().step({ alfa: [offer()] }).step({ bravo: [accept(1)] });
    r.said();
    const impacts = [{ vehicleId: "alfa", component: "tank", integrityBefore: 1, integrityAfter: 0 }];
    r.battle = queueDamage(rules, r.battle, r.tick, { impacts });
    expect(r.step().said()).toEqual([
      "alfa o1 interrupted interrupted_by_damage",
      "bravo a1 interrupted partner_unavailable",
    ]);
  });
});

describe("restos", () => {
  const scavenge = (place: string, units: number, orderId = "s1"): SupplyOrder => ({
    orderId,
    action: "load",
    place,
    store: "r1",
    target: "tank",
    units,
  });
  const scene = () => {
    const r = new Rig({ alfa: "red", bravo: "blue", carlos: "red" }, (h) => {
      h.containers.find((c) => c.id === "tank")!.units = h.id === "alfa" ? 100_000 : 20_000;
    });
    for (const c of Object.values(r.cars)) c.position = FAR;
    r.step();
    const wreck = r.kill("alfa");
    r.step();
    for (const c of Object.values(r.cars)) c.perceives = [wreck];
    return { r, wreck };
  };
  it("se saca una sola vez, entre quien sea, y vacío desaparece", () => {
    const { r, wreck } = scene();
    expect(r.reach("bravo")[0].stores[0]).toEqual({
      id: "r1",
      resource: FUEL_REF,
      units: 75_000,
      whole: false,
      take: true,
      put: false,
    });
    r.step({ bravo: [scavenge(wreck, 50_000)], carlos: [scavenge(wreck, 50_000)] });
    expect(
      r
        .said()
        .map((x) => x.split(" ").slice(2).join(" "))
        .sort(),
    ).toEqual(["accepted", "rejected unavailable"]);
    r.run(300).step({ bravo: [scavenge(wreck, 25_000, "s2")], carlos: [scavenge(wreck, 25_000, "s2")] });
    r.run(150);
    expect(r.units("bravo", "tank")! + r.units("carlos", "tank")!).toBe(40_000 + 75_000);
    expect(r.said().filter((x) => x.endsWith("completed"))).toHaveLength(2);
    // Los repuestos y los disparos siguen ahí.
    expect(r.holder(wreck).containers.map((c) => c.units > 0)).toEqual([false, true, true]);
  });
  it("sin detectarlo o desde lejos no existe; el último en vaciarlo lo retira", () => {
    const { r, wreck } = scene();
    const no = ["bravo s1 rejected out_of_reach"];
    r.cars.bravo.perceives = [];
    expect([r.step({ bravo: [scavenge(wreck, 1000)] }).said(), r.reach("bravo")]).toEqual([no, []]);
    r.cars.bravo = { ...r.cars.bravo, perceives: [wreck], position: { x: FAR.x + 6.1, y: FAR.y } };
    expect([r.step({ bravo: [scavenge(wreck, 1000)] }).said(), r.reach("bravo")]).toEqual([no, []]);
    for (const c of r.holder(wreck).containers) Object.assign(c, { units: 0, resource: null });
    const out = stepSupply(rules, r.tick + 1, r.input(), r.battle.inventory, r.battle.inventory);
    expect([out.step.emptied, out.step.state.wrecks]).toEqual([[wreck], []]);
  });
  it("destrucción completa: no queda nada", () => {
    const r = new Rig().step();
    r.kill("alfa", 0);
    r.step();
    expect([r.supply.wrecks, r.emptied]).toEqual([[], []]);
  });
  it("el mismo bot cae dos veces: dos restos, cada uno con lo suyo", () => {
    const r = new Rig().step();
    const first = r.kill("alfa");
    const again = { ...structuredClone(exampleHolder("alfa")), id: "alfa" };
    r.step({}, [{ op: "deploy", holder: again }]).step();
    const second = r.kill("alfa");
    r.step();
    expect(r.supply.wrecks.map((w) => w.id)).toEqual([first, second].sort());
    expect(r.holder(first).containers).toEqual(r.holder(second).containers);
  });
  it("caduca en su tick aunque alguien esté sacando, y lo que queda se pierde", () => {
    const { r, wreck } = scene();
    r.run(1799); // el resto apareció en el tick 2
    expect(r.supply.wrecks).toEqual([{ id: wreck, tick: 2 }]);
    expect(r.step({ bravo: [scavenge(wreck, 1000)] }).said()).toEqual(["bravo s1 rejected out_of_reach"]);
    expect([r.emptied, r.supply.wrecks, r.holder(wreck)]).toEqual([[wreck], [], undefined]);
    const two = scene();
    two.r
      .run(1790)
      .step({ bravo: [scavenge(two.wreck, 50_000)] })
      .run(8);
    two.r.said();
    expect(two.r.step().said()).toEqual(["bravo s1 interrupted unavailable"]);
  });
  it("con más de los permitidos sale el más antiguo; empujado fuera de alcance, se suelta", () => {
    const r = new Rig({ alfa: "red", bravo: "red", carlos: "red" }, undefined, undefined, {
      ...EXAMPLE_SUPPLY_RULES,
      maxWrecks: 1,
    }).step();
    const first = r.kill("bravo");
    r.step();
    const second = r.kill("alfa");
    r.step();
    expect([r.emptied, r.supply.wrecks.map((w) => w.id)]).toEqual([[first], [second]]);
    r.cars.carlos.perceives = [second];
    r.step({ carlos: [scavenge(second, 10_000)] });
    r.wrecks.set(second, { x: 67, y: 40 });
    expect(r.step().said()).toEqual(["carlos s1 accepted", "carlos s1 interrupted out_of_reach"]);
  });
});

describe("secreto", () => {
  it("lo que está cerca y no se detecta se responde igual que lo que no existe", () => {
    const r = new Rig({ alfa: "red" });
    r.cars.alfa = { ...r.cars.alfa, position: { x: 10, y: 10 }, perceives: [] };
    for (const place of ["polvorin", "nada", "bravo", "alfa"]) {
      expect(r.step({ alfa: [load(1000, "c1", place)] }).said()).toEqual(["alfa c1 rejected out_of_reach"]);
    }
    expect(r.reach("alfa")).toEqual([]);
    r.cars.alfa.perceives = ["polvorin"];
    expect(r.reach("alfa")[0].stores[0].units).toBe(80_000);
    r.cars.alfa.position = FAR;
    expect(r.step({ alfa: [load(1000, "c1", "polvorin")] }).said()).toEqual(["alfa c1 rejected out_of_reach"]);
  });
  it("lo que se ve de una propuesta no trae la orden ni los recipientes del otro", () => {
    const r = new Rig().step({ alfa: [offer()] });
    expect(JSON.stringify(proposalsFor(r.limits, r.supply, "bravo"))).not.toMatch(/o1|tank|component/);
    expect(proposalsFor(r.limits, r.supply, "alfa")).toEqual([]);
  });
});

describe("estado", () => {
  it("sin estaciones, restos ni órdenes no cambia nada del inventario", () => {
    const s = createInventory(rules, [exampleHolder("alfa")]);
    const input: SupplyInput = {
      rules: EXAMPLE_SUPPLY_RULES,
      stations: [],
      state: createSupply([]),
      vehicles: new Map(),
      wrecks: new Map(),
    };
    const out = stepSupply(rules, 0, input, s, s);
    expect(out.inventory).toEqual(s);
    expect(out.step.state).toEqual(createSupply([]));
  });
  it("un estado cambiado no pasa", () => {
    const r = new Rig({ alfa: "red", bravo: "red", carlos: "red", delta: "red" });
    r.cars.delta.position = CRUCE;
    r.step({ alfa: [offer()], carlos: [{ ...offer(1000, "alfa"), orderId: "z" } as SupplyOrder] });
    r.step({ bravo: [accept(1)] });
    const bad: [string, (s: any) => unknown][] = [
      ["campo de más", (s) => (s.x = 1)],
      ["sin estaciones", (s) => (s.stations = [])],
      ["dueño de una neutral", (s) => (s.stations.find((x: any) => x.id === "posta").owner = "red")],
      ["captura acabada", (s) => (s.stations[0].capture.ticks = 90)],
      ["captura del dueño", (s) => (s.stations[0].owner = "red")],
      ["equipo inventado", (s) => (s.stations[0].owner = "green")],
      ["propuesta a uno mismo", (s) => (s.proposals[0].to = "carlos")],
      ["propuesta del futuro", (s) => (s.proposals[0].tick = 99)],
      ["propuesta sin cantidad", (s) => (s.proposals[0].units = 0)],
      ["propuesta repetida", (s) => s.proposals.push(s.proposals[0])],
      ["orden perdida", (s) => (s.open = [])],
      ["otra reserva", (s) => (s.open[0].reservation = "bravo#9")],
      ["otro lugar", (s) => (s.open[0].place = "posta")],
      ["sin el compañero", (s) => s.open[0].parties.pop()],
      ["otro compañero", (s) => (s.open[0].parties[1].vehicle = "carlos")],
      ["resto inventado", (s) => s.wrecks.push({ id: "w", tick: 1 })],
    ];
    expect(r.audit()).toEqual([]);
    for (const [why, change] of bad) {
      const s = structuredClone(r.supply);
      change(s);
      expect(r.audit(s), why).not.toEqual([]);
    }
    for (const junk of [null, 1, [], { ...r.supply, open: [null] }, { ...r.supply, proposals: [null] }]) {
      expect(r.audit(junk)).not.toEqual([]);
    }
  });
  it("120 batallas al azar: cuadra siempre, y al revés o restaurada a mitad sale lo mismo", () => {
    let seed = 7;
    const next = (n: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
    const pick = <T>(xs: readonly T[]) => xs[next(xs.length)];
    const seen = new Set<string>();
    for (let game = 0; game < 120; game++) {
      const teams = { alfa: "red", bravo: "red", carlos: "blue", delta: "blue" };
      const limits = { ...EXAMPLE_SUPPLY_RULES, proposalTicks: 20, wreckTicks: 60, maxWrecks: 2 };
      const a = new Rig(teams, undefined, undefined, limits, { ...rules, seed: `g${game}` });
      const b = new Rig(teams, undefined, undefined, limits, { ...rules, seed: `g${game}` });
      b.reverse = true;
      const spots = [POSTA, POSTA, { x: 64, y: 40 }, CRUCE, { x: 10, y: 10 }];
      for (let t = 0; t < 60; t++) {
        const orders: Record<string, SupplyOrder[]> = {};
        for (const id of ALL) {
          const perceives = [...EXAMPLE_STATIONS.map((d) => d.id), ...a.wrecks.keys()];
          const move = next(12) === 0 ? pick(spots) : a.cars[id].position;
          a.cars[id] = { ...a.cars[id], position: move, stopped: next(25) !== 0, perceives };
          b.cars[id] = structuredClone(a.cars[id]);
          orders[id] = Array.from({ length: next(3) }, (_, i): SupplyOrder => {
            const orderId = `t${t}_${i}`;
            const own = pick(["tank", "jerry_1", "repair_kit", "c1"]);
            const place = pick([...perceives, "nada"]);
            const mate = { alfa: "bravo", bravo: "alfa", carlos: "delta", delta: "carlos" }[id]!;
            const units = 1 + next(30_000);
            const open = a.supply.open.flatMap((x) => x.parties).filter((p) => p.vehicle === id);
            const heard = a.supply.proposals.find((p) => p.to === id);
            return pick<SupplyOrder>([
              { orderId, action: "load", place, store: pick(["tanque", "r1", "estante"]), target: own, units },
              {
                orderId,
                action: "load",
                place,
                store: pick(["bidon", "c1"]),
                target: pick(["hold", "rack"]),
                as: orderId,
              },
              { orderId, action: "unload", place, component: own, store: pick(["tanque", "estante"]), units },
              { orderId, action: "unload", place, component: own },
              { orderId, action: "offer", to: mate, component: own, units: pick([units, undefined]) },
              { orderId, action: "request", to: mate, resource: pick([FUEL_REF, PARTS_REF]), units, target: own },
              { orderId, action: "accept", from: mate, proposal: heard?.tick ?? 0, target: "tank" },
              { orderId, action: "accept", from: mate, proposal: heard?.tick ?? 0, target: "hold", as: orderId },
              { orderId, action: "accept", from: mate, proposal: heard?.tick ?? 0, component: own },
              { orderId, action: "cancel", cancelOrderId: open[0]?.orderId ?? "nada" },
            ]);
          });
        }
        if (next(40) === 0) {
          const id = pick(ALL);
          if (!a.holder(id).destroyed) {
            a.kill(id, pick([0, 500, 1000]));
            b.kill(id, 0);
            b.battle = structuredClone(a.battle);
          }
        }
        a.step(orders);
        b.step(orders);
        if (t === 30) Object.assign(b, { battle: structuredClone(b.battle), supply: structuredClone(b.supply) });
        expect([b.battle, b.supply, b.results]).toEqual([a.battle, a.supply, a.results]);
      }
      for (const x of a.results) seen.add(x.split(" ").slice(2).join(" "));
    }
    // El azar llega de verdad a los casos que importan.
    for (const x of ["completed", "cancelled", "in_progress", "rejected contested", "interrupted contested"]) {
      expect(seen).toContain(x);
    }
  });
});
