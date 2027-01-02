/**
 * v2x:I · Sistemas del vehículo en los SDK. El MISMO guion (sdks/shared-contract-tests/systems-scenario.json) lo juegan
 * este SDK y el de Python (tests/test_systems.py): lo que envían, ya normalizado, tiene que ser idéntico byte a byte.
 *
 * Lo que recibe el bot lo fabrica el adaptador real del motor. Tras cambiar el adaptador, el guion o el bot de ejemplo:
 * UPDATE_SYSTEMS_SCENARIO=1 npx vitest run sdks/javascript/tests/systems.test.ts, y revisa el diff.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { SentinelBot } from "../../../example-bots/javascript/sentinel.js";
import {
  BOT_ACTIONS,
  botSelf,
  botSystems,
  judgeOrders,
  nextAims,
  type AimTargets,
  type VehicleRuntime,
} from "../../../packages/vehicle-systems/bot-adapter.js";
import { stepMount, type ActiveOrder, type OrderResult } from "../../../packages/vehicle-systems/control.js";
import { exampleInventoryRules } from "../../../packages/vehicle-systems/examples/inventory.js";
import { EXAMPLE_CATALOG, VEHICLE_RACK } from "../../../packages/vehicle-systems/examples/vehicles.js";
import {
  applyInventoryTick,
  createInventory,
  ENGINE_ACTOR,
  vehicleHolder,
} from "../../../packages/vehicle-systems/inventory.js";
import { readSignals } from "../../../packages/vehicle-systems/perception.js";
import { ArenaBot, availableUnits, findComponents, type CommandIntent, type Envelope } from "../src/index.js";
import { startLocalBattle } from "./helpers.js";

const FILE = new URL("../../shared-contract-tests/systems-scenario.json", import.meta.url);

/** Qué llama el bot del SDK en una observación. `null` = NaN. */
type Call =
  | ["aim", string, number | null, string?]
  | ["spin", string, number | null]
  | ["repair" | "stow", string, string]
  | ["transfer", string, string, number]
  | ["cancel", string];
interface Run {
  name: string;
  bot: "script" | "sentinel";
  script?: { command: Record<string, unknown>; calls: Call[] }[];
  receives: any[];
  sends: string[];
}

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
const SCHEMAS = new URL("../../../packages/protocol/schemas/", import.meta.url);
for (const f of readdirSync(SCHEMAS).filter((n) => n.endsWith(".json")))
  ajv.addSchema(JSON.parse(readFileSync(new URL(f, SCHEMAS), "utf8")), f);
const valid = ajv.getSchema("envelope.schema.json")!;

// ─────────────────────────── Normalización (igual que en test_systems.py) ───────────────────────────

/** Claves ordenadas, sin espacios y números con 6 decimales como mucho. */
function canonical(v: any): string {
  if (typeof v === "number") {
    const s = v.toFixed(6).replace(/\.?0+$/, "");
    return s === "-0" ? "0" : s;
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}
/** El nombre del SDK en HELLO es lo único que los dos dicen distinto. */
const wire = (raw: string) => {
  const msg = JSON.parse(raw);
  if (msg.type === "HELLO") msg.payload.sdk.name = "sdk";
  return canonical(msg);
};

// ─────────────────────────── Bots y servidor de guion ───────────────────────────

class ScriptBot extends ArenaBot {
  vehicleSystems = true;
  private step = 0;
  constructor(private readonly script: NonNullable<Run["script"]>) {
    super("bot_guion1");
  }
  onObservation(): CommandIntent {
    const { command, calls } = this.script[this.step++];
    const orders = calls.map((c) => {
      if (c[0] === "aim") return this.aim(c[1], c[2] ?? NaN, (c[3] ?? "world") as "world");
      if (c[0] === "spin") return this.spin(c[1], c[2] ?? NaN);
      if (c[0] === "transfer") return this.transfer(c[1], c[2], c[3]);
      return c[0] === "cancel" ? this.cancel(c[1]) : this[c[0]](c[1], c[2]);
    });
    return { ...command, orders };
  }
}
const makeBot = (run: Pick<Run, "bot" | "script">): ArenaBot =>
  run.bot === "script" ? new ScriptBot(run.script!) : new SentinelBot("bot_guion1");

let wss: WebSocketServer | undefined;
afterEach(() => void wss?.close());

/** Entrega los mensajes del guion, uno por cada respuesta del bot, y devuelve lo que envió. */
async function play(run: Pick<Run, "bot" | "script" | "receives">): Promise<string[]> {
  const sent: string[] = [];
  const queue = [...run.receives];
  const server = new WebSocketServer({ port: 0 });
  wss = server;
  server.on("connection", (ws) => {
    const next = () => {
      const msg = queue.shift();
      if (!msg) return;
      ws.send(JSON.stringify(msg));
      if (msg.type !== "OBSERVATION") next();
    };
    ws.on("message", (raw) => {
      sent.push(String(raw));
      next();
    });
  });
  const bot = makeBot(run);
  await bot.run(`ws://127.0.0.1:${(server.address() as { port: number }).port}`, "t".repeat(16));
  for (const ws of server.clients) ws.terminate();
  server.close();
  return sent;
}

// ─────────────────────────── Lo que recibe el bot ───────────────────────────

const ME = "veh_1";
const env = (type: string, seq: number, payload: any) => ({
  proto: "arena/1",
  type,
  seq,
  ...(type === "OBSERVATION" ? { tick: payload.tick } : {}),
  payload,
});

function welcome(vehicleSystems: object) {
  const url = new URL("../../../packages/protocol/examples/valid/welcome-ctf.json", import.meta.url);
  return env("WELCOME", 0, { ...JSON.parse(readFileSync(url, "utf8")).payload, vehicleSystems });
}

/** Lo que ve el radar en cada ciclo. Es lo mismo en todas las partidas del guion. */
const CONTACTS = [null, null, { x: 50, y: 52 }, { x: 50, y: 52 }, { x: 50, y: 52 }, { x: 14, y: 21 }];
/** Lo que captan los sensores como señal: al principio, antes de que el radar dé un contacto, sólo una dirección. */
const SIGNAL_FROM = [null, { x: 30, y: 40 }, { x: 50, y: 52 }, { x: 50, y: 52 }, null, null];
const classicObservation = (tick: number, at: { x: number; y: number } | null) => ({
  tick,
  self: {
    position: { x: 10, y: 20 },
    heading: 0.5,
    velocity: { x: 0, y: 0 },
    hullHp: 300,
    energy: { storedEU: 100, capacityEU: 200 },
    modules: [{ slot: "turret_main", state: "operational" }],
  },
  ...(at ? { sensors: { radar: [{ slot: "sensor_a", contacts: [{ position: at, errorM: 1 }] }] } } : {}),
});

/** Juega el guion contra el adaptador real: lo que el bot manda en un ciclo cambia lo que ve en el siguiente. */
async function withSystems(run: Pick<Run, "name" | "bot" | "script">): Promise<Run> {
  let inventory = createInventory(exampleInventoryRules, [vehicleHolder(EXAMPLE_CATALOG, VEHICLE_RACK, ME)]);
  let aims: AimTargets = {};
  let results: OrderResult[] = [];
  let offsetRad = 0;
  let activeOrders: ActiveOrder[] = [];
  const receives: any[] = [welcome({ active: true, version: 1, actions: [...BOT_ACTIONS], maxOrders: 32 })];
  const end = env("SHUTDOWN", 99, { reason: "battle_finished" });

  for (let i = 0; i < CONTACTS.length; i++) {
    const tick = i * 3;
    inventory = applyInventoryTick(exampleInventoryRules, inventory, tick, [
      {
        id: { actor: ENGINE_ACTOR, seq: i + 1 },
        op: "consume",
        from: { holder: ME, container: "tank" },
        units: 16_000,
      },
    ]).state;
    const runtime: VehicleRuntime = {
      alive: true,
      position: { x: 10, y: 20 },
      headingRad: 0.5,
      stopped: true,
      hullIntegrity: 1,
      energy: { storedEU: 100, capacityEU: 200 },
      activeOrders,
      motion: { speedMs: 0, slip: 0, fuelUnits: 0 },
      parts: {
        ring: { enabled: true, state: "operational", integrity: 1, readyInTicks: 0, offsetRad },
        radio: { enabled: true, state: "damaged", integrity: 0.5, readyInTicks: 0, repairLeft: 0.5 },
      },
    };
    const self = botSelf(VEHICLE_RACK, EXAMPLE_CATALOG, inventory, ME, runtime);
    const at = SIGNAL_FROM[i];
    const readings = readSignals({
      observer: { ...self, id: ME, chassis: VEHICLE_RACK.chassis },
      catalog: EXAMPLE_CATALOG,
      sources: at
        ? [
            {
              id: "veh_2",
              kind: "vehicle",
              ownerId: "veh_2",
              team: "blue",
              position: at,
              velocity: { x: 0, y: 0 },
              signature: { radar: 1 },
            },
          ]
        : [],
      blocked: () => false,
      lineOfSight: () => true,
      roll: () => 0.5,
    });
    const systems = botSystems(tick, self, results, readings);
    receives.push(env("OBSERVATION", i + 1, { ...classicObservation(tick, CONTACTS[i]), systems }));

    const sends = await play({ ...run, receives: [...receives, end] });
    const judged = judgeOrders(JSON.parse(sends.at(-1)!).payload.orders, self, tick);
    // Las existencias no son asunto de este guion: toda petición se acepta y queda en marcha hasta que se cancela.
    const stopped = judged.accepted.flatMap((o) => (o.action === "cancel" ? [o.cancelOrderId] : []));
    const answer = (orderId: string, status: OrderResult["status"]): OrderResult => ({ orderId, tick, status });
    results = [
      ...judged.results,
      ...judged.requests.map((o) => answer(o.orderId, "accepted")),
      ...stopped.map((id) => answer(id, "cancelled")),
    ];
    activeOrders = [
      ...activeOrders.filter((a) => !stopped.includes(a.orderId)),
      ...judged.requests.map(({ orderId, action, component, target }) => ({
        orderId,
        action,
        component,
        target,
        progress: 0.25,
      })),
    ];
    aims = nextAims(aims, judged.accepted);
    const ring = self.components.find((c) => c.instanceId === "ring")!.mount!;
    // 12 ticks por ciclo en vez de 3: así el guion es corto y da tiempo a encararse.
    if (aims.ring) offsetRad = stepMount(ring, aims.ring, 0.5, 1, 12).offsetRad;
  }
  return { ...run, receives: [...receives, end], sends: [] };
}

const SCRIPT: NonNullable<Run["script"]> = [
  { command: { move: { throttle: 0.5, steer: -0.25 } }, calls: [["aim", "ring", 1.25]] },
  { command: {}, calls: [["spin", "ring", -0.5]] },
  { command: { fire: ["turret_main"] }, calls: [["aim", "ring", 0.1 + 0.2, "hull"]] },
  // Una pieza que no existe, una que no gira y un número imposible: cada una tiene su respuesta y el resto vale.
  {
    command: {},
    calls: [
      ["aim", "plasma", 1],
      ["spin", "tracks", 0.5],
      ["aim", "ring", null],
      ["spin", "ring", 0],
    ],
  },
  {
    command: { move: { throttle: 0, steer: 0 } },
    calls: [
      ["repair", "repair_kit", "radio"],
      ["transfer", "jerry_1", "tank", 20_000],
      ["transfer", "jerry_1", "tank", 0],
      ["stow", "jerry_1", "hold"],
      ["cancel", "o99"],
    ],
  },
  {
    command: {},
    calls: [
      ["spin", "ring", null],
      ["cancel", "o8"],
    ],
  },
];

async function build(): Promise<Run[]> {
  const classic = (bot: Run["bot"], name: string): Run => ({
    name,
    bot,
    ...(bot === "script" ? { script: SCRIPT } : {}),
    receives: [
      welcome({ active: false }),
      ...CONTACTS.map((at, i) => env("OBSERVATION", i + 1, classicObservation(i * 3, at))),
      env("SHUTDOWN", 99, { reason: "battle_finished" }),
    ],
    sends: [],
  });
  const runs = [
    await withSystems({ name: "guion con sistemas", bot: "script", script: SCRIPT }),
    await withSystems({ name: "centinela con sistemas", bot: "sentinel" }),
    classic("script", "guion en batalla clásica"),
    classic("sentinel", "centinela en batalla clásica"),
  ];
  for (const run of runs) run.sends = (await play(run)).map(wire);
  return runs;
}

/** Un mensaje por línea: así el diff de un cambio se lee. */
const save = (runs: Run[]) => {
  const list = (items: unknown[]) => `[\n${items.map((x) => JSON.stringify(x)).join(",\n")}\n]`;
  const fields = (run: Run) =>
    Object.entries(run).map(([k, v]) => `"${k}": ${Array.isArray(v) ? list(v) : JSON.stringify(v)}`);
  writeFileSync(FILE, `[\n${runs.map((r) => `{\n${fields(r).join(",\n")}\n}`).join(",\n")}\n]\n`);
};
if (process.env.UPDATE_SYSTEMS_SCENARIO === "1") save(await build());
const RUNS: Run[] = JSON.parse(readFileSync(FILE, "utf8"));
const commandsOf = (run: Run) => run.sends.map((s) => JSON.parse(s)).filter((m) => m.type === "COMMAND");

describe("guion compartido de sistemas", () => {
  it("el fichero es lo que producen hoy el adaptador y este SDK", async () => {
    expect(JSON.parse(JSON.stringify(await build()))).toEqual(RUNS);
  });

  for (const run of RUNS) {
    it(`${run.name}: los mismos bytes que en Python, y todo cumple el contrato`, async () => {
      const sent = await play(run);
      expect(sent.map(wire)).toEqual(run.sends);
      for (const m of run.receives) expect(valid(m), JSON.stringify(valid.errors)).toBe(true);
      for (const raw of sent) {
        const msg = JSON.parse(raw);
        // Un ángulo imposible (viaja como null) y «cero unidades» van mal a propósito: la batalla rechaza esa orden, no el comando.
        if (msg.payload.orders)
          msg.payload.orders = msg.payload.orders.filter((o: any) => !Object.values(o).includes(null) && o.units !== 0);
        expect(valid(msg), JSON.stringify(valid.errors)).toBe(true);
      }
    });
  }

  it("cada orden del guion recibe la respuesta prevista", () => {
    const codes = RUNS[0].receives
      .filter((m) => m.type === "OBSERVATION")
      .flatMap((m) => m.payload.systems.results)
      .map((r: OrderResult) => `${r.orderId}:${r.code ?? r.status}`);
    expect(codes).toEqual([
      "o1:accepted",
      "o2:accepted",
      "o3:accepted",
      "o4:unknown_component",
      "o5:missing_capability",
      "o6:invalid_order",
      "o7:accepted",
      "o10:invalid_order",
      "o12:order_not_found",
      "o8:accepted",
      "o9:accepted",
      "o11:accepted",
    ]);
  });

  it("en una batalla clásica no sale ninguna orden nueva, y el resto del comando sí", () => {
    const commands = commandsOf(RUNS[2]);
    expect(commands).toHaveLength(CONTACTS.length);
    expect(commands.every((m) => !("orders" in m.payload))).toBe(true);
    expect(commands[0].payload.move.throttle).toBe(0.5);
  });

  it("el centinela barre, apunta y dispara sólo ya encarado; con poco combustible afloja", () => {
    const commands = commandsOf(RUNS[1]).map((m) => m.payload);
    const turns = commands.map((c) => c.orders.find((o: any) => o.action === "aim"));
    expect(turns.map((o) => o.mode)).toEqual(["rate", "angle", "angle", "angle", "angle", "angle"]);
    expect(commands[2].fire).toEqual([]);
    expect(commands.some((c) => c.fire.length === 1)).toBe(true);
  });

  it("el centinela se para a reparar mientras no ve a nadie, y con sólo una señal mira hacia ella sin disparar", () => {
    const commands = commandsOf(RUNS[1]).map((m) => m.payload);
    expect(commands[0].orders[0]).toMatchObject({ action: "repair", component: "repair_kit", target: "radio" });
    expect(commands[0].move).toEqual({ throttle: 0, steer: 0 });
    // La segunda vez ya hay una en marcha: no la repite.
    expect(commands[1].orders.map((o: any) => o.action)).toEqual(["aim"]);
    expect(commands[1].orders[0].angleRad).toBeCloseTo(Math.PI / 4, 5);
    expect(commands[1].fire).toEqual([]);
  });
});

describe("ayudas del SDK", () => {
  const observation = RUNS[0].receives.find((m) => m.type === "OBSERVATION")!.payload;
  const classic = classicObservation(0, null) as any;

  it("busca por capacidad y, si se pide, sólo lo que funciona", () => {
    const names = (o: any, c: any, w?: boolean) => findComponents(o, c, w).map((x) => x.instanceId);
    expect(names(observation, "sense")).toEqual(["radar_front", "radar_rear"]);
    expect(names(observation, "aim")).toEqual(["ring"]);
    const broken = structuredClone(observation);
    for (const c of broken.systems.components) {
      if (c.instanceId === "radar_front") c.enabled = false;
      if (c.instanceId === "radar_rear") c.state = "destroyed";
    }
    expect(names(broken, "sense")).toHaveLength(2);
    expect(names(broken, "sense", true)).toEqual([]);
    expect(names(classic, "sense")).toEqual([]);
  });

  it("las existencias cuentan el depósito, no el bidón ni lo apartado", () => {
    expect(availableUnits(observation, "fuel.trial_diesel")).toBe(84_000);
    expect(availableUnits(observation, "fuel.trial_diesel@1")).toBe(84_000);
    expect(availableUnits(observation, "fuel.trial")).toBe(0);
    const held = structuredClone(observation);
    held.systems.components.find((c: any) => c.instanceId === "tank").store.reservedUnits = 2000;
    expect(availableUnits(held, "fuel.trial_diesel")).toBe(82_000);
    expect(availableUnits(classic, "fuel.trial_diesel")).toBe(0);
  });
});

describe("batalla clásica de verdad", () => {
  async function battle(bot: ArenaBot) {
    const seen: Envelope[] = [];
    Object.assign(bot, {
      debugOnMessage: (m: Envelope) => void seen.push(m),
      debugOnSend: (m: Envelope) => void seen.push(m),
    });
    const local = await startLocalBattle({
      externalBots: [{ botId: bot.botId, archetype: "gunner" }],
      stubBots: [{ botId: "bot_rival1", archetype: "scout", kind: "idle" }],
      ticks: 60,
      seed: "sistemas-clasica",
    });
    await bot.run(`ws://127.0.0.1:${local.port}`, local.battleTokenFor.get(bot.botId)!);
    const diagnostics = Object.values(local.server.protocolDiagnostics())[0];
    local.free();
    return { seen, diagnostics, welcome: seen.find((m) => m.type === "WELCOME")!.payload as any };
  }

  it("el bot nuevo se entera de que no hay sistemas y juega igual", async () => {
    const { seen, diagnostics, welcome } = await battle(new SentinelBot("bot_centinela1"));
    expect(welcome.vehicleSystems).toEqual({ active: false });
    expect(diagnostics).toMatchObject({ helloOk: true, invalidCommands: 0 });
    expect(diagnostics.commandsReceived).toBeGreaterThan(0);
    for (const m of seen) expect(valid(m), JSON.stringify(valid.errors)).toBe(true);
    expect(seen.some((m) => m.type === "OBSERVATION" && "systems" in m.payload)).toBe(false);
  });

  it("el bot que no lo declara no nota nada", async () => {
    class Old extends ArenaBot {}
    const { seen, welcome } = await battle(new Old("bot_antiguo1"));
    expect(welcome).not.toHaveProperty("vehicleSystems");
    expect(Object.keys((seen[0] as any).payload)).toEqual(["botId", "botVersion", "sdk", "battleToken"]);
  });
});

it("el centinela no apunta a un compañero aunque esté más cerca", () => {
  const rival = { position: { x: 50, y: 20 }, confidence: 0.4 };
  const ally = { position: { x: 20, y: 30 }, confidence: 0.9, team: "red" };
  const see = (...contacts: object[]) =>
    new SentinelBot("bot_guion1").onObservation({
      self: { position: { x: 20, y: 20 }, heading: 0 },
      sensors: { radar: [{ slot: "s", contacts }] },
    } as any) as any;
  expect(see(ally, rival).turret).toEqual({ targetPoint: rival.position });
  expect(see(ally)).not.toHaveProperty("fire");
});

it("el centinela no repite la reparación mientras la orden aún no se ve en marcha, y la pide otra vez si se perdió", () => {
  const messages = RUNS[1].receives;
  const first = messages.find((m) => m.type === "OBSERVATION")!.payload;
  const bot = new SentinelBot("bot_guion1");
  Object.defineProperty(bot, "systemsActive", { value: true });
  const repairsAt = (tick: number) =>
    (bot.onObservation({ ...first, tick }) as any).orders.filter((o: any) => o.action === "repair").length;
  expect([0, 3, 6, 9, 12].map(repairsAt)).toEqual([1, 0, 1, 0, 1]);
  // Sin repuestos para un punto: deja de pedirla y vuelve a moverse.
  const results = [{ orderId: "o1", tick: 15, status: "rejected", code: "no_supplies" }];
  const told = bot.onObservation({ ...first, tick: 18, systems: { ...first.systems, results } }) as any;
  expect(told.move.throttle).toBeGreaterThan(0);
  expect(repairsAt(24)).toBe(0);
  // Batalla nueva: el reloj vuelve a cero y la primera reparación no espera.
  bot.onWelcome(messages[0].payload);
  expect(repairsAt(0)).toBe(1);
});
