/** v2x:I · En el motor: a qué pieza llega un impacto, qué perfora la munición y qué dejan ver los sensores con sistemas. */
import { beforeAll, describe, expect, it } from "vitest";
import type { VehicleZone } from "../../../packages/vehicle-systems/catalog.js";
import { Rng } from "../src/rng.js";
import { MODULES, gunnerLoadout } from "../src/fixtures.js";
import { fire } from "../src/sim/combat.js";
import { resolveDamage, type EnginePacket } from "../src/sim/damage.js";
import { buildObservation, type WorldView } from "../src/sim/sensors.js";
import { initPhysics } from "../src/sim/physics.js";
import { Vehicle } from "../src/sim/vehicle.js";

beforeAll(async () => {
  await initPhysics();
});

const POSE = { position: { x: 0, y: 0 }, heading: 0 };
const FROM = { front: { x: 10, y: 0 }, left: { x: 0, y: 10 }, right: { x: 0, y: -10 }, rear: { x: -10, y: 0 } };
const packet = (sector: keyof typeof FROM, more: Partial<EnginePacket> = {}): EnginePacket => ({
  amount: 10,
  type: "kinetic",
  penetration: 0,
  from: FROM[sector],
  owner: "veh_x",
  ownerTeam: "blue",
  sourceKind: "projectile",
  seq: 0,
  ...more,
});
const vehicle = (id = "veh_1", team = "red") => new Vehicle(id, team, `bot_${id}`, gunnerLoadout());

/** Generador que cuenta cuántos números da. */
class Counting extends Rng {
  used = 0;
  override next(): number {
    this.used++;
    return super.next();
  }
}

describe("daño por zona", () => {
  const ZONES: Record<string, VehicleZone> = { drive: "left", power: "center", turret_main: "front" };
  const zoneOf = (slot: string): VehicleZone => ZONES[slot] ?? "rear";
  /** Piezas alcanzadas en muchos impactos desde un lado. */
  const reached = (sector: keyof typeof FROM, zones?: typeof zoneOf) => {
    const hit = new Set<string | null>();
    for (let i = 0; i < 300; i++)
      hit.add(resolveDamage(packet(sector), vehicle(), POSE, new Rng(`z${i}`), 0, undefined, zones).moduleSlot);
    return [...hit].sort();
  };

  it("sólo llega a las piezas del lado alcanzado y a las del centro", () => {
    expect(reached("front", zoneOf)).toEqual(["power", "turret_main"]);
    expect(reached("left", zoneOf)).toEqual(["drive", "power"]);
    expect(reached("right", zoneOf)).toEqual(["power"]);
    expect(reached("rear", zoneOf)).not.toContain("drive");
    // Sin zonas, como siempre: cualquiera.
    expect(reached("front")).toContain("drive");
  });

  it("si en ese lado no queda nada, el casco recibe lo suyo y ninguna pieza sufre", () => {
    const empty = () => "rear" as const;
    const v = vehicle();
    // El blindaje sí se desgasta: no es una pieza que se elija.
    const health = () => [...v.modules.values()].filter((m) => m.spec.category !== "armor").map((m) => m.hp);
    const before = health();
    const r = resolveDamage(packet("front"), v, POSE, new Rng("a"), 0, undefined, empty);
    expect(r).toMatchObject({ moduleSlot: null, moduleDamage: 0 });
    expect(r.hull).toBeGreaterThan(0);
    expect(health()).toEqual(before);
  });

  it("con zonas, cada impacto gasta un número, haya o no pieza; el daño ambiental, ninguno", () => {
    const used = (zones: typeof zoneOf | undefined, more: Partial<EnginePacket> = {}) => {
      const rng = new Counting("n");
      resolveDamage(packet("front", more), vehicle(), POSE, rng, 0, undefined, zones);
      return rng.used;
    };
    expect([used(undefined), used(zoneOf), used(() => "rear")]).toEqual([1, 1, 1]);
    expect(used(zoneOf, { type: "environmental" })).toBe(0);
  });

  it("si todas las piezas son candidatas, elige la misma que sin zonas", () => {
    for (let i = 0; i < 50; i++) {
      const run = (zones?: () => VehicleZone) =>
        resolveDamage(packet("front"), vehicle(), POSE, new Rng(`s${i}`), 0, undefined, zones);
      expect(run(() => "center")).toEqual(run());
    }
  });
});

describe("penetración", () => {
  it("resta a la reducción del blindaje, sin pasar de cero, y no cambia nada donde no hay blindaje", () => {
    const hit = (sector: keyof typeof FROM, penetration: number) =>
      resolveDamage(packet(sector, { penetration }), vehicle(), POSE, new Rng("p"), 0);
    const armor = vehicle().armor.front!.reduction;
    expect(armor).toBeGreaterThan(0.1);
    expect(hit("front", 0).reduction).toBeCloseTo(armor, 9);
    expect(hit("front", 0.1).reduction).toBeCloseTo(armor - 0.1, 9);
    expect(hit("front", 1)).toMatchObject({ reduction: 0, effective: 10 });
    expect(hit("left", 1).effective).toBe(hit("left", 0).effective);
  });

  it("el proyectil la lleva sólo si la munición la tiene: en una batalla clásica el campo no existe", () => {
    const shot = (penetration?: number) => {
      const v = vehicle();
      for (const m of v.modules.values())
        if (m.spec.category === "ammo" && penetration !== undefined) Object.assign(m.spec, { penetration });
      return fire(v, "turret_main", 0, { x: 0, y: 0 }, new Rng("f"), 1)!;
    };
    expect(shot()).not.toHaveProperty("penetration");
    expect(shot(0)).not.toHaveProperty("penetration");
    expect(shot(0.25).penetration).toBe(0.25);
    expect({ ...shot(0.25), penetration: undefined }).toEqual({ ...shot(), penetration: undefined });
  });
});

describe("los sensores de siempre en una batalla con sistemas", () => {
  /** Un observador con todos los sensores clásicos y un rival cerca, a la derecha. */
  const look = (systems?: WorldView["systems"], rivalX = 10) => {
    const me = new Vehicle("veh_1", "red", "b1", {
      ...gunnerLoadout(),
      modules: [
        ...gunnerLoadout().modules.filter((m) => m.category !== "sensor"),
        MODULES.lidarFront,
        MODULES.radar,
        { ...MODULES.acoustic, sensorType: "proximity" },
        { ...MODULES.acoustic, slot: "sensor_d" },
      ],
    });
    const at = (x: number) => ({ position: { x, y: 0 }, heading: 0, velocity: { x: 3, y: 0 }, angularVelocity: 0 });
    const rng = new Counting("s");
    const world = {
      vehicles: [me, vehicle("veh_2", "blue")],
      poses: new Map([
        ["veh_1", at(0)],
        ["veh_2", at(rivalX)],
      ]),
      physics: { hasLineOfSight: () => true, castRay: () => null },
      sounds: [{ position: { x: rivalX, y: 0 }, kind: "gunshot", intensity: 1 }],
      mines: [{ id: "m1", position: { x: 5, y: 0 }, team: "blue", detectable: true }],
      systems,
    } as unknown as WorldView;
    const { sensors } = buildObservation(me, 3, world, [], {}, [], rng);
    return { ...sensors, used: rng.used };
  };
  const clear = { blocked: () => false };

  it("el radar no dice quién es ni a qué velocidad va; sin sistemas, sigue como estaba", () => {
    const classic = look().radar[0].contacts[0];
    expect(classic).toMatchObject({ entityId: "veh_2", velocity: { x: 3, y: 0 } });
    const contact = look(clear).radar[0].contacts[0];
    expect(Object.keys(contact).sort()).toEqual(["confidence", "errorM", "kind", "position"]);
    expect(contact.position).toEqual(classic.position);
  });

  it("la cercanía va en décimas: dos distancias parecidas no se distinguen", () => {
    const near = (x: number, s?: WorldView["systems"]) => [
      look(s, x).radar[0].contacts[0].confidence,
      look(s, x).acoustic[0].sources[0].intensity,
    ];
    expect(near(13, clear)).toEqual(near(14, clear));
    expect(near(13)).not.toEqual(near(14));
  });

  it("la carga exterior tapa a cada sensor su sector, y sólo a ése", () => {
    for (const slot of ["sensor_a", "sensor_b", "sensor_c", "sensor_d"]) {
      const s = look({ blocked: (x, bearing) => x === slot && Math.abs(bearing) < 0.1 });
      const open = look(clear);
      expect(s.lidar[0].rays.length < open.lidar[0].rays.length).toBe(slot === "sensor_a");
      expect(s.radar[0].contacts.length).toBe(slot === "sensor_b" ? 0 : 1);
      expect(s.proximity[0].bearings.length).toBe(slot === "sensor_c" ? 0 : 2);
      expect(s.acoustic[0].sources.length).toBe(slot === "sensor_d" ? 0 : 1);
    }
  });

  it("sin nada que tape, gasta el mismo azar que una batalla clásica", () => {
    expect(look(clear).used).toBe(look().used);
  });
});
