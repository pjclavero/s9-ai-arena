/** v2x:I · Señales: qué se nota de un vehículo, qué capta cada sensor y qué no llega nunca al bot. */
import { describe, expect, it } from "vitest";
import { botSelf, botSystems } from "./bot-adapter.js";
import type { ComponentDef, VehicleCatalog, VehicleConfig } from "./catalog.js";
import { CHANNEL_RULES, ownComponents, type OwnComponent, type SignalChannel } from "./control.js";
import { exampleInventoryRules } from "./examples/inventory.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "./examples/vehicles.js";
import { createInventory, vehicleHolder } from "./inventory.js";
import {
  MAX_SIGNALS_PER_SENSOR,
  readSignals,
  signatureOf,
  type Activity,
  type SensingInput,
  type SignalSource,
} from "./perception.js";

// ─────────────────────────── Catálogo de prueba: el de ensayo, con firmas y un sensor de cada canal ───────────────────────────

const radarDef = EXAMPLE_CATALOG.components.find((c) => c.id === "sensor.radar")!;
const sensor = (sensorType: SignalChannel, more: Partial<ComponentDef> = {}): ComponentDef => ({
  ...radarDef,
  id: `sensor.test_${sensorType}`,
  sensorType,
  rangeM: 100,
  fovRad: Math.PI,
  errorM: 2,
  ...more,
});
const SIGNED: Record<string, Partial<ComponentDef>> = {
  "radio.short": { signature: { emissions: 1 } },
  "sensor.radar": { signature: { emissions: 0.25 } },
  "weapon.cannon": {
    signature: { thermal: 0.5 },
    heat: { milliPerEU: 500, coolMilliPerTick: 300, shutdownMilli: 90_000, restartMilli: 50_000 },
  },
};
const CATALOG: VehicleCatalog = {
  ...EXAMPLE_CATALOG,
  chassis: EXAMPLE_CATALOG.chassis.map((c) => ({ ...c, signature: { radar: 1, optical: 1, thermal: 0.25 } })),
  components: [
    ...EXAMPLE_CATALOG.components.map((c) => ({ ...c, signature: undefined, heat: undefined, ...SIGNED[c.id] })),
    ...(["radar", "optical", "thermal", "emissions", "proximity", "acoustic", "lidar"] as const).map((c) => sensor(c)),
  ],
  containers: EXAMPLE_CATALOG.containers.map((c) => ({ ...c, signature: { radar: 0.5 } })),
  resources: EXAMPLE_CATALOG.resources.map((r) => ({
    ...r,
    signature: r.id === "fuel.trial_diesel" ? { thermal: 0.125 } : undefined,
  })),
};
const QUIET: Activity = { heatPermille: {}, transmitting: [] };
const signature = (config: VehicleConfig, activity = QUIET, change: (c: OwnComponent[]) => void = () => {}) => {
  // Lo que hay en cada recipiente lo pone el adaptador: se pasa por él, como hará el motor.
  const inventory = createInventory(exampleInventoryRules, [vehicleHolder(CATALOG, config, "veh_1")]);
  const components = botSelf(config, CATALOG, inventory, "veh_1", {
    alive: true,
    position: { x: 0, y: 0 },
    headingRad: 0,
    stopped: true,
    hullIntegrity: 1,
    energy: { storedEU: 0, capacityEU: 0 },
    activeOrders: [],
    parts: {},
  }).components;
  change(components);
  return signatureOf(config.chassis, components, CATALOG, activity);
};

describe("lo que se nota de un vehículo", () => {
  it("la carga se nota fuera y no en la bodega, aunque pese lo mismo", () => {
    expect(signature(VEHICLE_HOLD)).toEqual({ radar: 1, optical: 1, thermal: 0.25, emissions: 0.5 });
    expect(signature(VEHICLE_RACK)).toEqual({ radar: 1.5, optical: 1, thermal: 0.375, emissions: 0.5 });
  });

  it("un arma se nota según lo caliente que está", () => {
    const thermal = (heat: number) => signature(VEHICLE_HOLD, { ...QUIET, heatPermille: { cannon: heat } }).thermal;
    expect(thermal(0)).toBe(0.25);
    expect(thermal(500)).toBe(0.5);
    expect(thermal(1000)).toBe(0.75);
  });

  it("una radio sólo emite cuando transmite; un sensor, mientras funciona", () => {
    const emissions = (activity: Activity, off: string[] = []) =>
      signature(VEHICLE_HOLD, activity, (all) => {
        for (const c of all) if (off.includes(c.instanceId)) c.enabled = false;
      }).emissions;
    expect(emissions(QUIET)).toBe(0.5);
    expect(emissions({ ...QUIET, transmitting: ["radio"] })).toBe(1.5);
    expect(emissions(QUIET, ["radar_front"])).toBe(0.25);
    expect(emissions(QUIET, ["radar_front", "radar_rear"])).toBeUndefined();
  });

  it("no depende del orden de las piezas, y un nombre como «constructor» no lee nada raro", () => {
    const hot = { ...QUIET, heatPermille: { cannon: 333 } };
    expect(signature(VEHICLE_RACK, hot, (c) => void c.reverse())).toEqual(signature(VEHICLE_RACK, hot));
    const named = signature(VEHICLE_HOLD, QUIET, (all) => {
      all.find((c) => c.instanceId === "cannon")!.instanceId = "constructor";
    });
    expect(named.thermal).toBe(0.25);
  });
});

// ─────────────────────────── Sensores ───────────────────────────

/** Un vehículo con un solo sensor delante, en el origen y mirando al este. */
const watcher = (channel: SignalChannel, change: Partial<OwnComponent> = {}) => {
  const config = structuredClone(VEHICLE_HOLD);
  config.modules = config.modules.filter((m) => m.instanceId !== "radar_rear");
  config.modules.find((m) => m.instanceId === "radar_front")!.moduleId = `sensor.test_${channel}@1`;
  const components = ownComponents(config, CATALOG).map((c) =>
    c.instanceId === "radar_front" ? { ...c, ...change } : c,
  );
  return { id: "veh_1", chassis: config.chassis, position: { x: 0, y: 0 }, headingRad: 0, components };
};
const rival = (more: Partial<SignalSource> = {}): SignalSource => ({
  id: "veh_2",
  kind: "vehicle",
  ownerId: "veh_2",
  team: "blue",
  position: { x: 40, y: 0 },
  velocity: { x: 3, y: 0 },
  signature: { radar: 1, optical: 1, thermal: 1, emissions: 1, proximity: 1, acoustic: 1, lidar: 1 },
  ...more,
});
const sense = (
  channel: SignalChannel,
  sources: SignalSource[],
  more: Partial<SensingInput> = {},
  change: Partial<OwnComponent> = {},
) =>
  readSignals({
    observer: watcher(channel, change),
    catalog: CATALOG,
    sources,
    blocked: () => false,
    lineOfSight: () => true,
    roll: () => 0.5,
    ...more,
  });

describe("lo que capta cada sensor", () => {
  it.each([
    ["radar", "echo"],
    ["optical", "shape"],
    ["thermal", "heat"],
    ["emissions", "transmission"],
    ["proximity", "presence"],
  ] as const)("%s capta un vehículo como «%s», y sólo si se nota en ese canal", (channel, kind) => {
    expect(sense(channel, [rival()])).toMatchObject([{ sensor: "radar_front", channel, kind, bearingRad: 0 }]);
    const silent = rival();
    expect(sense(channel, [{ ...silent, signature: { ...silent.signature, [channel]: 0 } }])).toEqual([]);
    expect(sense(channel, [{ ...silent, signature: {} }])).toEqual([]);
  });

  it("el acústico oye disparos, motores, explosiones y proyectiles, no un vehículo callado", () => {
    const sounds = (["gunshot", "engine", "explosion", "projectile"] as const).map((kind) => rival({ id: kind, kind }));
    expect(
      sense("acoustic", [rival(), ...sounds])
        .map((r) => r.kind)
        .sort(),
    ).toEqual(["engine", "explosion", "gunshot", "projectile"]);
  });

  it("todo lo que capta está en el contrato de su canal", () => {
    const all = (["vehicle", "projectile", "mine", "gunshot", "engine", "explosion"] as const).map((kind) =>
      rival({ id: kind, kind }),
    );
    for (const channel of Object.keys(CHANNEL_RULES) as SignalChannel[])
      for (const r of sense(channel, all)) expect(CHANNEL_RULES[channel].kinds).toContain(r.kind);
  });

  it("el alcance crece con la firma y baja con el daño", () => {
    const at = (x: number, radar: number, change = {}) =>
      sense("radar", [rival({ position: { x, y: 0 }, signature: { radar } })], {}, change).length;
    expect([at(99, 1), at(101, 1)]).toEqual([1, 0]);
    expect([at(49, 0.5), at(51, 0.5)]).toEqual([1, 0]);
    expect(at(149, 1.5)).toBe(1);
    expect([at(50, 1, { state: "damaged" }), at(99, 1, { state: "damaged" })]).toEqual([1, 0]);
  });

  it("apagado, roto o sin servicio no capta ni gasta azar; en estado crítico falla a ratos", () => {
    for (const change of [{ enabled: false }, { state: "destroyed" }, { state: "offline" }] as const) {
      let rolls = 0;
      expect(sense("radar", [rival()], { roll: () => (rolls++, 0.5) }, change)).toEqual([]);
      expect(rolls).toBe(0);
    }
    const near = [rival({ position: { x: 5, y: 0 } })];
    expect(sense("radar", near, { roll: () => 0 }, { state: "critical" })).toEqual([]);
    expect(sense("radar", near, { roll: () => 0.99 }, { state: "critical" })).toHaveLength(1);
  });

  it("no ve fuera de su ángulo; la dirección que da es la del mapa", () => {
    const behind = rival({ position: { x: -40, y: 0 } });
    expect(sense("optical", [behind])).toEqual([]);
    const turned = { ...watcher("optical"), headingRad: Math.PI };
    expect(sense("optical", [behind], { observer: turned })[0].bearingRad).toBeCloseTo(Math.PI, 9);
  });

  it("vinculado a una torreta, mira con ella", () => {
    const observer = watcher("optical", { linkedTo: "ring" });
    const behind = [rival({ position: { x: -40, y: 1 } })];
    expect(sense("optical", behind, { observer })).toEqual([]);
    observer.components.find((c) => c.instanceId === "ring")!.mount!.offsetRad = Math.PI;
    expect(sense("optical", behind, { observer })).toHaveLength(1);
  });

  it("un muro tapa radar, cámara y calor, pero no ruidos, emisiones ni proximidad", () => {
    const wall = { lineOfSight: () => false };
    for (const channel of ["radar", "optical", "thermal"] as const) expect(sense(channel, [rival()], wall)).toEqual([]);
    for (const channel of ["emissions", "proximity"] as const) expect(sense(channel, [rival()], wall)).toHaveLength(1);
    expect(sense("acoustic", [rival({ kind: "engine" })], wall)).toHaveLength(1);
  });

  it("la carga exterior tapa su sector, medido respecto al morro", () => {
    const observer = { ...watcher("radar"), headingRad: 1 };
    const asked: [string, number][] = [];
    const blocked = (slot: string, bearing: number) => asked.push([slot, bearing]) > 0;
    expect(sense("radar", [rival()], { observer, blocked })).toEqual([]);
    expect(asked).toEqual([["sensor_a", -1]]);
  });

  it("no capta lo propio: ni su vehículo, ni su motor, ni sus proyectiles", () => {
    const mine = { ownerId: "veh_1", position: { x: 10, y: 0 } };
    expect(sense("radar", [rival({ id: "veh_1", ...mine }), rival({ id: "p1", kind: "projectile", ...mine })])).toEqual(
      [],
    );
    expect(sense("acoustic", [rival({ id: "ruido", kind: "engine", ...mine })])).toEqual([]);
  });
});

describe("mismo mundo, mismas señales", () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => rival({ id: `v${i}`, position: { x: 10 + (i % 80), y: (i % 7) - 3 } }));
  const dice = () => {
    let i = 0;
    return { roll: () => ((i++ * 37) % 100) / 100, used: () => i };
  };

  it("no depende del orden de lo que hay en el mapa", () => {
    const sources = many(20);
    const original = structuredClone(sources);
    const a = sense("radar", sources, { roll: dice().roll });
    expect(sense("radar", [...sources].reverse(), { roll: dice().roll })).toEqual(a);
    expect(sources).toEqual(original);
  });

  it("gasta un número por sensor y otro por cada distancia, y ninguno más", () => {
    const used = (channel: SignalChannel, n: number) => {
      const d = dice();
      sense(channel, many(n), { roll: d.roll });
      return d.used();
    };
    expect([used("radar", 0), used("radar", 3), used("optical", 3)]).toEqual([1, 4, 1]);
  });

  it("con muchas quedan las más fuertes, hasta el tope", () => {
    const seen = sense("optical", many(200));
    expect(seen).toHaveLength(MAX_SIGNALS_PER_SENSOR);
    expect(seen[0].intensity).toBe(Math.max(...seen.map((s) => s.intensity)));
  });

  it("un ruido repetido es una sola señal, la más fuerte", () => {
    const noise = (x: number) => rival({ id: "veh_2", kind: "engine", position: { x, y: 0 } });
    expect(sense("acoustic", [noise(60), noise(20), noise(40)])).toMatchObject([{ intensity: 0.8 }]);
  });
});

describe("lo que llega al bot", () => {
  const block = (channel: SignalChannel, sources: SignalSource[], change: Partial<OwnComponent> = {}) => {
    const observer = watcher(channel);
    const readings = sense(channel, sources, { observer });
    const components = observer.components.map((c) => (c.instanceId === "radar_front" ? { ...c, ...change } : c));
    const base = {
      alive: true,
      position: { x: 0, y: 0 },
      headingRad: 0,
      stopped: true,
      hullIntegrity: 1,
      energy: { storedEU: 0, capacityEU: 0 },
      activeOrders: [],
      massKg: 3000,
      components,
    };
    return botSystems(3, base, [], readings);
  };

  it("ni identidad, ni equipo, ni posición, ni velocidad", () => {
    const [signal] = block("radar", [rival()]).signals;
    expect(Object.keys(signal).sort()).toEqual(
      ["bearingRad", "channel", "distanceM", "errorM", "intensity", "kind", "sensor"].sort(),
    );
    expect(JSON.stringify(block("radar", [rival()]).signals)).not.toMatch(/veh_2|blue/);
  });

  it("dos rivales que sólo se distinguen por nombre, equipo y velocidad dan la misma señal", () => {
    const other = rival({ id: "zz", ownerId: "zz", team: "red", velocity: { x: -9, y: 9 } });
    expect(block("radar", [other]).signals).toEqual(block("radar", [rival()]).signals);
  });

  it("sólo el radar mide la distancia, y con error; la intensidad va en décimas para no delatarla", () => {
    expect(block("radar", [rival()]).signals[0]).toMatchObject({ distanceM: 40, errorM: 2 });
    for (const channel of ["optical", "thermal", "emissions", "proximity"] as const) {
      const near = block(channel, [rival({ position: { x: 41, y: 0 } })]).signals;
      expect(near[0]).not.toHaveProperty("distanceM");
      expect(near).toEqual(block(channel, [rival({ position: { x: 49, y: 0 } })]).signals);
    }
  });
});
