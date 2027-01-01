import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isClearOfMap, type ArenaMap } from "../../apps/arena-engine/src/sim/modes.js";
import { toEngineMap } from "../../apps/map-service/src/to-engine-map.js";
import type { InternalMap } from "../../apps/map-service/src/types.js";
import { EXAMPLES } from "./examples.js";
import {
  CHASSIS_RADIUS_M,
  DEPLOY_ZONE_RADIUS_M,
  deployMapOf,
  deployZone,
  exportFormation,
  importFormation,
  misfit,
  presetSlots,
  toMap,
  validateFormation,
  validateOnMap,
} from "./formation.js";

const MAP: ArenaMap = {
  mapId: "m",
  version: 1,
  checksum: "x",
  widthM: 120,
  heightM: 80,
  walls: [
    { id: "w", position: { x: 20, y: 40 }, halfW: 1, halfH: 6, rotation: 0.4 },
    { id: "w2", position: { x: 60, y: 10 }, halfW: 5, halfH: 2 },
  ],
  destructibles: [{ id: "d", position: { x: 30, y: 60 }, halfW: 1, halfH: 1, hp: 10 }],
  zones: [{ id: "z", position: { x: 80, y: 40 }, radiusM: 5, kind: "damage" }],
  spawns: [
    { team: "red", position: { x: 10, y: 34 }, heading: 0 },
    { team: "red", position: { x: 10, y: 46 }, heading: 0 },
    { team: "blue", position: { x: 110, y: 34 }, heading: Math.PI },
    { team: "blue", position: { x: 110, y: 46 }, heading: Math.PI },
  ],
  bases: [],
  flags: [],
} as ArenaMap;

const dist = (a: { forward: number; right: number }, b: { forward: number; right: number }) =>
  Math.hypot(a.forward - b.forward, a.right - b.right);
const codes = (f: Parameters<typeof validateFormation>[0], radii?: Record<number, number>) =>
  validateFormation(f, radii).map((p) => `${p.severity}:${p.code}`);
const ok = { name: "Cuña", shape: "wedge" as const, slots: presetSlots("wedge", 4) };

describe("formaciones", () => {
  it("usa los tamaños reales de los chasis del catálogo", () => {
    for (const [size, r] of Object.entries(CHASSIS_RADIUS_M)) {
      const url = new URL(`../module-catalog/data/chassis.${size}@1.json`, import.meta.url);
      expect(JSON.parse(readFileSync(url, "utf8")).radiusM, size).toBe(r);
    }
  });

  it("línea, columna y cuña caben con chasis pesados de 1 a 5 bots, sin avisos", () => {
    for (const shape of ["line", "column", "wedge"] as const)
      for (let n = 1; n <= 5; n++) {
        const slots = presetSlots(shape, n);
        expect(slots).toHaveLength(n);
        expect(validateFormation({ name: "x", shape, slots }), `${shape} ${n}`).toEqual([]);
      }
    // Con más bots se aprieta: puede avisar de los pesados, pero nunca es inválida.
    for (const shape of ["line", "column", "wedge"] as const)
      for (let n = 6; n <= 8; n++)
        expect(
          validateFormation({ name: "x", shape, slots: presetSlots(shape, n) }).filter((p) => p.severity === "error"),
          `${shape} ${n}`,
        ).toEqual([]);
    expect(new Set(presetSlots("line", 4).map((s) => s.forward))).toEqual(new Set([0]));
    expect(new Set(presetSlots("column", 4).map((s) => s.right))).toEqual(new Set([0]));
    const wedge = presetSlots("wedge", 3);
    expect(wedge[0].forward).toBeGreaterThan(wedge[1].forward);
    expect(wedge[1].right).toBe(-wedge[2].right);
  });

  it("rechaza lo que no es una formación", () => {
    expect(codes(ok)).toEqual([]);
    expect(codes({ ...ok, name: " " })).toEqual(["error:name"]);
    expect(codes({ ...ok, shape: "circle" as never })).toEqual(["error:shape"]);
    expect(codes({ ...ok, slots: [] })).toEqual(["error:slots"]);
    expect(codes({ ...ok, slots: [{ ...ok.slots[0], forward: Number.NaN }] })).toEqual(["error:not_finite"]);
    expect(codes({ ...ok, slots: [null as never] })).toEqual(["error:not_finite"]);
    expect(codes({ ...ok, slots: [ok.slots[0], ok.slots[0]] })).toEqual(["error:slot_number"]);
    expect(codes({ ...ok, slots: [{ ...ok.slots[0], forward: DEPLOY_ZONE_RADIUS_M + 0.1, right: 0 }] })).toEqual([
      "error:outside_zone",
    ]);
  });

  it("solape: error si no caben ni ligeros, aviso si sólo fallan los pesados, y exacto con los chasis reales", () => {
    const at = (d: number) => [
      { slot: 1, forward: 0, right: 0, heading: 0, turretHeading: 0 },
      { slot: 2, forward: 0, right: d, heading: 0, turretHeading: 0 },
    ];
    const f = (d: number, radii?: Record<number, number>) => codes({ ...ok, slots: at(d) }, radii);
    expect(f(3.3)).toEqual(["error:overlap"]);
    expect(f(3.4)).toEqual(["warning:overlap"]);
    expect(f(5)).toEqual([]);
    expect(f(4.5, { 1: 2, 2: 2 })).toEqual(["error:overlap"]);
    expect(f(4.5, { 1: 1.6, 2: 1.6 })).toEqual([]);
  });

  it("la zona apunta al rival y es simétrica; `right` queda a la derecha de ese sentido", () => {
    const red = MAP.spawns.filter((s) => s.team === "red");
    const blue = MAP.spawns.filter((s) => s.team === "blue");
    const r = deployZone(red, blue);
    const b = deployZone(blue, red);
    expect(r).toEqual({ anchor: { x: 10, y: 40 }, forward: 0, radiusM: 12 });
    expect(Math.abs(b.forward)).toBeCloseTo(Math.PI);
    expect(toMap(r, { forward: 3, right: 2 })).toEqual({ x: 13, y: 42 });
    expect(toMap(b, { forward: 3, right: 2 }).x).toBeCloseTo(107);
    expect(toMap(b, { forward: 3, right: 2 }).y).toBeCloseTo(38);
  });

  it("en un mapa corto las dos zonas dejan hueco entre ellas", () => {
    const s = (team: string, x: number) => ({ team, position: { x, y: 10 }, heading: 0 });
    expect(deployZone([s("a", 5)], [s("b", 20)]).radiusM).toBe(5);
  });

  it("lee un documento de mapa igual que el motor", () => {
    const doc = JSON.parse(
      readFileSync(new URL("../../maps/mvp-arena-01.json", import.meta.url), "utf8"),
    ) as InternalMap;
    doc.layers.walls.push(
      { shape: "circle", position: { x: 50, y: 20 }, radiusM: 3 },
      { shape: "rect", position: { x: 70, y: 20 }, widthM: 4, heightM: 9, rotation: 0.3 },
      {
        shape: "polygon",
        points: [
          { x: 1, y: 2 },
          { x: 5, y: 2 },
          { x: 3, y: 9 },
        ],
      },
    );
    doc.layers.zones = [
      { objectId: "z1", zoneType: "damage", shape: "rect", position: { x: 9, y: 9 }, widthM: 4, heightM: 6 },
      { objectId: "z2", zoneType: "cover", shape: "circle", position: { x: 9, y: 9 }, radiusM: 2 },
    ];
    const engine = toEngineMap(doc);
    const mine = deployMapOf(doc);
    expect(mine.spawns).toEqual(engine.spawns);
    for (let x = 0; x <= doc.widthM; x += 0.9)
      for (let y = 0; y <= doc.heightM; y += 0.9)
        expect(misfit({ x, y }, 1.6, mine), `${x},${y}`).toBe(misfit({ x, y }, 1.6, engine));
  });

  it("dice lo mismo que el motor sobre qué punto está libre", () => {
    for (let x = 0; x <= 120; x += 1.7)
      for (let y = 0; y <= 80; y += 1.3)
        for (const r of Object.values(CHASSIS_RADIUS_M))
          expect(misfit({ x, y }, r, MAP) === null, `${x},${y},${r}`).toBe(isClearOfMap({ x, y }, r, MAP));
  });

  it("sobre un mapa conocido señala muro y borde, puesto a puesto", () => {
    const slots = [
      { slot: 1, forward: 0, right: 0, heading: 0, turretHeading: 0 },
      { slot: 2, forward: 10, right: 0, heading: 0, turretHeading: 0 },
      { slot: 3, forward: -9, right: 0, heading: 0, turretHeading: 0 },
    ];
    expect(validateOnMap(slots, MAP, "red").map((p) => [p.code, p.slots[0]])).toEqual([
      ["obstacle", 2],
      ["out_of_bounds", 3],
    ]);
    expect(validateOnMap(slots, MAP, "green")[0].code).toBe("map");
  });

  it("exportar e importar conserva la formación y descarta lo que sobra", () => {
    const text = JSON.stringify({ ...exportFormation(EXAMPLES.formation), ownerTeamId: "x", orders: ["avanza"] });
    const back = importFormation(text);
    expect(back).toEqual(exportFormation(EXAMPLES.formation));
    expect(back).not.toHaveProperty("orders");
    for (const bad of ["{", "null", "[]", JSON.stringify({ ...back, formatVersion: 2 }), " ".repeat(70_000)])
      expect(() => importFormation(bad)).toThrow();
    expect(() => importFormation(JSON.stringify({ ...back, slots: [] }))).toThrow(/puestos/);
    for (const map of [
      { mapId: 3 },
      { mapId: "a", mapVersion: 2 ** 31 },
      { mapId: "a", mapVersion: 1e300 },
      { mapId: "a\u0000", mapVersion: 1 },
    ])
      expect(() => importFormation(JSON.stringify({ ...back, map })), JSON.stringify(map)).toThrow(/mapa/);
    expect(() => importFormation(JSON.stringify({ ...back, name: "a\u0000b" }))).toThrow(/caracteres/);
  });
});
