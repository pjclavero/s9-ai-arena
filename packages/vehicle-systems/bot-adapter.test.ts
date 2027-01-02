/** v2x:I · Adaptador entre los mensajes del bot y el tick: qué ve de su vehículo y qué órdenes suyas valen. */
import { readdirSync, readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { BOT_ACTIONS, botSelf, botSystems, judgeOrders, nextAims, type VehicleRuntime } from "./bot-adapter.js";
import { type VehicleConfig } from "./catalog.js";
import {
  CAPABILITIES,
  CHANNEL_RULES,
  evaluateOrders,
  MAX_ORDERS_PER_CYCLE,
  normalizeOrders,
  ORDER_CODES,
} from "./control.js";
import { REJECTED_ORDERS, VALID_ORDERS } from "./examples/control.js";
import { exampleInventoryRules } from "./examples/inventory.js";
import { EXAMPLE_CATALOG, EXAMPLE_TOTALS, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import {
  applyInventoryTick,
  createInventory,
  ENGINE_ACTOR,
  INVENTORY_ERRORS,
  vehicleHolder,
  type InventoryOp,
} from "./inventory.js";

const ME = "veh_1";
const RIVAL = "veh_2";
const inventoryOf = (config: VehicleConfig) =>
  createInventory(exampleInventoryRules, [
    vehicleHolder(EXAMPLE_CATALOG, config, ME),
    vehicleHolder(EXAMPLE_CATALOG, VEHICLE_RACK, RIVAL),
  ]);
const runtime = (more: Partial<VehicleRuntime> = {}): VehicleRuntime => ({
  alive: true,
  position: { x: 10, y: 20 },
  headingRad: 0,
  stopped: true,
  hullIntegrity: 1,
  energy: { storedEU: 100, capacityEU: 200 },
  activeOrders: [],
  parts: {},
  ...more,
});
const self = (more: Partial<VehicleRuntime> = {}, config = VEHICLE_HOLD, inventory = inventoryOf(config)) =>
  botSelf(config, EXAMPLE_CATALOG, inventory, ME, runtime(more));
const part = (s: { components: { instanceId: string }[] }, id: string): any =>
  s.components.find((c) => c.instanceId === id);
const aim = (orderId: string, component: string, angleRad = 1) => ({
  orderId,
  action: "aim",
  component,
  mode: "angle",
  angleRad,
  frame: "world",
});

const ajv = new Ajv2020({ strict: false, allErrors: true });
const schemas = new URL("../protocol/schemas/", import.meta.url);
for (const f of readdirSync(schemas).filter((n) => n.endsWith(".json")))
  ajv.addSchema(JSON.parse(readFileSync(new URL(f, schemas), "utf8")), f);
const systemsSchema = ajv.compile({ $ref: "observation.schema.json#/properties/systems" });
const ordersSchema = ajv.compile({ $ref: "command.schema.json#/properties/orders" });

describe("lo que el bot ve de su vehículo", () => {
  it("existencias, llenado y masa salen del inventario vivo", () => {
    const before = self();
    expect(before.massKg).toBe(EXAMPLE_TOTALS.massKg);
    expect(part(before, "tank").store).toEqual({
      resource: "fuel.trial_diesel@1",
      units: 100_000,
      reservedUnits: 0,
      fill: 100_000 / 120_000,
      feeds: true,
    });
    expect(part(before, "jerry_1").store.feeds).toBe(false);

    const burn: InventoryOp[] = [
      {
        id: { actor: ENGINE_ACTOR, seq: 1 },
        op: "consume",
        from: { holder: ME, container: "tank" },
        units: 40_000,
      },
      { id: { actor: ENGINE_ACTOR, seq: 2 }, op: "consume", from: { holder: ME, container: "magazine" }, units: 3 },
    ];
    const r = applyInventoryTick(exampleInventoryRules, inventoryOf(VEHICLE_HOLD), 0, burn);
    expect(r.results.every((x) => x.ok)).toBe(true);
    const after = self({}, VEHICLE_HOLD, r.state);
    expect(part(after, "tank").store.units).toBe(60_000);
    expect(part(after, "cannon").supplyUnits).toBe(37);
    expect(after.massKg).toBeLessThan(before.massKg! - 32); // 40 L a 0,8 kg, más tres disparos
  });

  it("vaciar del todo un depósito deja resource a null, no un recurso con cero", () => {
    const op: InventoryOp = {
      id: { actor: ENGINE_ACTOR, seq: 1 },
      op: "consume",
      from: { holder: ME, container: "tank" },
      units: 100_000,
    };
    const { state } = applyInventoryTick(exampleInventoryRules, inventoryOf(VEHICLE_HOLD), 0, [op]);
    const seen = botSystems(3, self({}, VEHICLE_HOLD, state), []);
    expect(part(seen, "tank").store).toEqual({ resource: null, units: 0, reservedUnits: 0, fill: 0, feeds: true });
    expect(systemsSchema(seen), JSON.stringify(systemsSchema.errors)).toBe(true);
  });

  it("aplica el estado vivo de cada pieza; un nombre como «constructor» no lee nada raro", () => {
    const parts = {
      ring: { enabled: false, state: "damaged" as const, integrity: 0.5, readyInTicks: 4, offsetRad: 0.75 },
    };
    const ring = part(self({ parts }), "ring");
    expect(ring).toMatchObject({ enabled: false, state: "damaged", integrity: 0.5, readyInTicks: 4 });
    expect(ring.mount.offsetRad).toBe(0.75);
    expect(part(self({ parts }), "tracks")).toMatchObject({ enabled: true, state: "operational", integrity: 1 });

    const renamed = structuredClone(VEHICLE_HOLD);
    renamed.modules.find((m) => m.instanceId === "radio")!.instanceId = "constructor";
    expect(part(self({}, renamed), "constructor")).toMatchObject({ enabled: true, state: "operational", integrity: 1 });
  });

  it("cumple el esquema del protocolo y no lleva nada del rival, de su propio id interno ni de su posición", () => {
    const { results } = judgeOrders([aim("o1", "ring"), aim("o2", "nadie"), null], self(), 3);
    for (const config of [VEHICLE_HOLD, VEHICLE_RACK]) {
      const block = botSystems(3, self({}, config), results);
      expect(systemsSchema(block), JSON.stringify(systemsSchema.errors)).toBe(true);
      expect(JSON.stringify(block)).not.toMatch(/veh_|position|stopped/);
      expect(JSON.parse(JSON.stringify(block))).toEqual(block);
    }
  });

  it("cambiar el inventario del rival no cambia lo que veo", () => {
    const full = inventoryOf(VEHICLE_HOLD);
    const op: InventoryOp = {
      id: { actor: ENGINE_ACTOR, seq: 1 },
      op: "consume",
      from: { holder: RIVAL, container: "tank" },
      units: 50_000,
    };
    const { state } = applyInventoryTick(exampleInventoryRules, full, 0, [op]);
    expect(botSystems(3, self({}, VEHICLE_HOLD, state), [])).toEqual(botSystems(3, self({}, VEHICLE_HOLD, full), []));
  });

  it("la marcha y las órdenes en curso salen redondeadas y sin nada más", () => {
    const order = { orderId: "o9", action: "transfer" as const, component: "jerry_1", target: "tank" };
    const motion = { speedMs: 1 / 3, slip: 1.5, fuelUnits: 7, terrain: "barro" };
    const seen = botSystems(3, self({ activeOrders: [{ ...order, progress: 1 / 3, seed: "x" } as never], motion }), []);
    expect(seen.activeOrders).toEqual([{ ...order, progress: 0.333333 }]);
    expect(seen.motion).toEqual({ speedMs: 0.333333, slip: 1, fuelUnits: 7 });
    expect(systemsSchema(seen), JSON.stringify(systemsSchema.errors)).toBe(true);
    expect(botSystems(3, self(), [])).not.toHaveProperty("motion");
  });

  it("las listas del esquema son las del contrato", () => {
    const schema = JSON.parse(readFileSync(new URL("observation.schema.json", schemas), "utf8"));
    const c = schema.properties.systems.properties.components.items.properties;
    expect(c.capabilities.items.enum).toEqual([...CAPABILITIES]);
    const signal = schema.properties.systems.properties.signals.items.properties;
    expect([...signal.channel.enum].sort()).toEqual(Object.keys(CHANNEL_RULES).sort());
    expect(c.channel.enum).toEqual(signal.channel.enum);
    const command = JSON.parse(readFileSync(new URL("command.schema.json", schemas), "utf8"));
    expect(command.properties.orders.maxItems).toBe(MAX_ORDERS_PER_CYCLE);
  });
});

describe("las órdenes del bot", () => {
  it("sólo valen las acciones que el motor cumple hoy; las demás lo dicen", () => {
    expect(BOT_ACTIONS).toEqual(["aim", "repair", "transfer", "stow", "cancel"]);
    const { results, accepted } = judgeOrders(
      [aim("o1", "ring"), { orderId: "o2", action: "fire", component: "cannon" }],
      self(),
      3,
    );
    expect(accepted.map((o) => o.orderId)).toEqual(["o1"]);
    expect(results).toEqual([
      { orderId: "o1", tick: 3, status: "accepted" },
      { orderId: "o2", tick: 3, status: "rejected", code: "not_available" },
    ]);
    expect(ORDER_CODES.not_available).toBeTruthy();
  });

  const repair = (orderId: string, target = "cannon") => ({
    orderId,
    action: "repair",
    component: "repair_kit",
    target,
  });
  const transfer = (orderId: string, more = {}) => ({
    orderId,
    action: "transfer",
    component: "jerry_1",
    target: "tank",
    units: 20_000,
    ...more,
  });
  const stow = (orderId: string, more = {}) => ({
    orderId,
    action: "stow",
    component: "jerry_1",
    target: "rack",
    ...more,
  });
  const hurt: Partial<VehicleRuntime> = {
    parts: { cannon: { enabled: true, state: "damaged", integrity: 0.5, readyInTicks: 0, repairLeft: 0.3 } },
  };
  const repairing = {
    orderId: "r0",
    action: "repair" as const,
    component: "repair_kit",
    target: "cannon",
    progress: 0.5,
  };

  it("lo que depende de las existencias pasa como petición SIN respuesta: la da el inventario", () => {
    const orders = [aim("o1", "ring"), repair("o2"), transfer("o3"), stow("o4")];
    expect(ordersSchema([...orders, { orderId: "o5", action: "cancel", cancelOrderId: "o2" }])).toBe(true);
    const { results, accepted, requests } = judgeOrders(orders, self(hurt), 3);
    expect(results).toEqual([{ orderId: "o1", tick: 3, status: "accepted" }]);
    expect(accepted).toEqual([orders[0]]);
    expect(requests).toEqual(orders.slice(1));
  });

  it("lo que se ve mal desde aquí se rechaza aquí, con su motivo, y no llega al inventario", () => {
    const cannon = hurt.parts!.cannon;
    const gone = { tank: { enabled: true, state: "destroyed" as const, integrity: 0, readyInTicks: 0 } };
    const badUnits: unknown[] = [0, -5, 1.5, 2 ** 53, "20000", null, NaN];
    const cases: [object, Partial<VehicleRuntime>, string][] = [
      [repair("o1"), { ...hurt, stopped: false }, "not_stopped"],
      [repair("o1", "ring"), hurt, "nothing_to_repair"],
      [repair("o1"), { parts: { cannon: { ...cannon, repairLeft: 0 } } }, "repair_limit_reached"],
      [repair("o1", "radio"), { activeOrders: [repairing], parts: { radio: cannon } }, "repair_in_progress"],
      [transfer("o1", { target: "nada" }), {}, "unknown_component"],
      [transfer("o1", { component: "veh_2" }), {}, "unknown_component"],
      [transfer("o1", { target: "jerry_1" }), {}, "invalid_target"],
      [transfer("o1", { target: "cannon" }), {}, "missing_capability"],
      [transfer("o1"), { parts: gone }, "module_destroyed"],
      ...badUnits.map((units): [object, Partial<VehicleRuntime>, string] => [
        transfer("o1", { units }),
        {},
        "invalid_order",
      ]),
      [stow("o1", { component: "tank" }), {}, "missing_capability"],
      [stow("o1", { target: "jerry_1" }), {}, "invalid_target"],
      [stow("o1", { units: 5 }), {}, "invalid_order"],
    ];
    for (const [order, state, code] of cases) {
      const { results, accepted, requests } = judgeOrders([order], self(state), 3);
      expect(results, JSON.stringify(order)).toEqual([{ orderId: "o1", tick: 3, status: "rejected", code }]);
      expect([...accepted, ...requests]).toEqual([]);
    }
  });

  it("con una reparación en marcha, el resto del vehículo sigue a la orden y se puede cancelar", () => {
    const busy = self({ ...hurt, activeOrders: [repairing] });
    const cancel = { orderId: "o2", action: "cancel", cancelOrderId: "r0" };
    const { results, accepted, requests } = judgeOrders([aim("o1", "ring"), cancel, transfer("o3")], busy, 3);
    expect(results.map((r) => r.status)).toEqual(["accepted", "accepted"]);
    expect(accepted.map((o) => o.action)).toEqual(["aim", "cancel"]);
    expect(requests.map((o) => o.orderId)).toEqual(["o3"]);
  });

  it("un identificador repetido se rechaza y no tapa la petición buena", () => {
    const { results, requests } = judgeOrders([transfer("o1"), transfer("o1", { units: 5 })], self(), 3);
    expect(requests).toEqual([transfer("o1")]);
    expect(results).toEqual([{ orderId: "o1", tick: 3, status: "rejected", code: "duplicate_order_id" }]);
  });

  it("una acción no disponible no ocupa la pieza", () => {
    const { results } = judgeOrders(
      [{ orderId: "o1", action: "set_enabled", component: "ring", enabled: false }, aim("o2", "ring")],
      self(),
      3,
    );
    expect(results.map((r) => r.status)).toEqual(["rejected", "accepted"]);
  });

  it("reducir las órdenes no cambia la respuesta, está acotado y repetirlo no cambia nada", () => {
    const many = Array.from({ length: 5000 }, (_, i) => aim(`o${i}`, "ring"));
    const odd: unknown[] = [
      undefined,
      null,
      7,
      "x",
      {},
      [],
      [null, 3, [], {}],
      [{ orderId: "malo", action: "aim", extra: "x".repeat(10_000) }],
      [{ orderId: "x".repeat(10_000) }],
      many,
      [...VALID_ORDERS, ...REJECTED_ORDERS.map((r: any) => r.order ?? r)],
      JSON.parse('[{"__proto__":{"orderId":"z"},"action":"aim"}]'),
    ];
    for (const raw of odd) {
      const small = normalizeOrders(raw);
      const view = { ...self(), status: botSystems(0, self(), []).status };
      expect(evaluateOrders(small, view, 3)).toEqual(evaluateOrders(raw, view, 3));
      expect(normalizeOrders(small)).toEqual(small);
      expect(small.length).toBeLessThanOrEqual(MAX_ORDERS_PER_CYCLE + 1);
      expect(JSON.stringify(small).length).toBeLessThan(8000);
      expect(() => judgeOrders(raw, self(), 3)).not.toThrow();
    }
  });

  it("lo que el esquema del protocolo da por bueno, el motor también lo entiende", () => {
    const good = [
      aim("o1", "ring"),
      { orderId: "o2", action: "aim", component: "cannon", mode: "rate", rateRads: -0.5 },
    ];
    expect(ordersSchema(good)).toBe(true);
    expect(normalizeOrders(good)).toEqual(good);
  });

  it("una montura conserva su objetivo hasta una orden nueva, y la entrada no se modifica", () => {
    const first = nextAims({}, judgeOrders([aim("o1", "ring", 1)], self(), 0).accepted);
    expect(first).toEqual({ ring: { mode: "angle", angleRad: 1, frame: "world" } });
    expect(nextAims(first, [])).toEqual(first);
    const spin = [{ orderId: "o2", action: "aim", component: "ring", mode: "rate", rateRads: 0.5 }];
    const second = nextAims(first, judgeOrders(spin, self(), 3).accepted);
    expect(second).toEqual({ ring: { mode: "rate", rateRads: 0.5 } });
    expect(first.ring.mode).toBe("angle");
  });
});

describe("la guía para autores de bots", () => {
  const guide = readFileSync(new URL("../../docs/user/bots/equipo-propio.md", import.meta.url), "utf8");

  it("explica cada campo y cada capacidad, y no cita motivos que no existen", () => {
    const { systems } = JSON.parse(readFileSync(new URL("observation.schema.json", schemas), "utf8")).properties;
    const component = systems.properties.components.items.properties;
    const { status, signals, motion } = systems.properties;
    const fields = [systems, status, motion, signals.items, component.mount, component.store].flatMap((x) =>
      Object.keys(x.properties),
    );
    // El lidar da sus rayos por otro camino y las balizas no existen todavía.
    const signalNames = Object.entries(CHANNEL_RULES).flatMap(([channel, rule]) =>
      channel === "lidar" ? [] : [channel, ...rule.kinds.filter((k) => k !== "beacon")],
    );
    for (const name of [...fields, ...Object.keys(component), ...CAPABILITIES, ...signalNames])
      expect(guide, name).toContain(`\`${name}\``);
    const table = guide.split("| `code` | Qué significa |")[1].split("\n\n")[0];
    const cited = [...table.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
    expect(cited.length).toBeGreaterThan(8);
    const known = [...Object.keys(ORDER_CODES), ...INVENTORY_ERRORS];
    for (const code of cited) expect(known).toContain(code);
  });
});
