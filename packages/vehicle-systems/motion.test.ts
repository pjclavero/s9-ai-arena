/** Bloque 27 · marcha: terreno, partes de la movilidad y reparto de masas. */
import { describe, expect, it } from "vitest";
import {
  driveEffect,
  driveOrder,
  massLayout,
  motionReading,
  PLAIN_GROUND,
  surfaceAt,
  WHOLE_DRIVE,
  type DriveHealth,
} from "./motion.js";

const MUD = { gripPermille: 500, dragPermille: 250, fuelPermille: 1500, noisePermille: 800 };
const SAND = { ...MUD, gripPermille: 700 };
const RATED = { maxSpeedMs: 8, accelerationMs2: 4, turnRateRads: 1 };
const FULL: DriveHealth = { left: 1, right: 1, engine: 1, steering: 1, transmission: 1 };
const at = (x: number, y: number) => ({ x, y });

describe("terreno", () => {
  const terrains = new Map([
    ["mud@1", MUD],
    ["sand@1", SAND],
  ]);
  const areas = [
    { terrain: "mud@1", min: at(0, 0), max: at(10, 10) },
    { terrain: "sand@1", min: at(5, 0), max: at(20, 10) },
  ];

  it("fuera de toda zona es el de siempre; donde se solapan manda la última; el borde pertenece a una sola", () => {
    expect(surfaceAt(areas, terrains, at(30, 5))).toBe(PLAIN_GROUND);
    expect(surfaceAt(areas, terrains, at(2, 5))).toBe(MUD);
    expect(surfaceAt(areas, terrains, at(7, 5))).toBe(SAND);
    expect(surfaceAt(areas, terrains, at(0, 0))).toBe(MUD);
    expect(surfaceAt(areas, terrains, at(20, 5))).toBe(PLAIN_GROUND);
    expect(surfaceAt(areas, terrains, at(5, 10))).toBe(PLAIN_GROUND);
  });

  it("el barro acelera y gira la mitad, corre un cuarto menos y deja deslizar; el normal no cambia nada", () => {
    const move = { throttle: 1, steer: 0.5 };
    expect(driveOrder(move, RATED, WHOLE_DRIVE, PLAIN_GROUND, 1)).toEqual({ ...move, caps: RATED, sideSlip: 0 });
    expect(driveOrder(move, RATED, WHOLE_DRIVE, MUD, 1)).toEqual({
      ...move,
      caps: { maxSpeedMs: 6, accelerationMs2: 2, turnRateRads: 0.5 },
      sideSlip: 0.5,
    });
  });
});

describe("partes de la movilidad", () => {
  it("todo sano equivale a una sola pieza", () => expect(driveEffect(FULL)).toEqual(WHOLE_DRIVE));

  it("sin motor, sin transmisión o sin los dos lados no se mueve; sin dirección, sí", () => {
    expect(driveEffect({ ...FULL, engine: 0 })).toBeNull();
    expect(driveEffect({ ...FULL, transmission: 0 })).toBeNull();
    expect(driveEffect({ ...FULL, left: 0, right: 0 })).toBeNull();
    expect(driveEffect({ ...FULL, steering: 0 })).toEqual({ ...WHOLE_DRIVE, steering: 0 });
  });

  it("el motor limita la aceleración y la transmisión, la velocidad", () => {
    expect(driveEffect({ ...FULL, engine: 0.5 })).toEqual({ ...WHOLE_DRIVE, acceleration: 0.5 });
    expect(driveEffect({ ...FULL, transmission: 0.5 })).toEqual({ ...WHOLE_DRIVE, speed: 0.5 });
  });

  it("un lado roto deja la mitad y arrastra hacia él; marcha atrás, al revés; el volante lo compensa", () => {
    const steerOf = (h: Partial<DriveHealth>, throttle: number, steer = 0) =>
      driveOrder({ throttle, steer }, RATED, driveEffect({ ...FULL, ...h })!, PLAIN_GROUND, 1).steer;
    expect(driveEffect({ ...FULL, left: 0 })).toMatchObject({ speed: 0.5, acceleration: 0.5, turn: 0.5 });
    expect(steerOf({ left: 0 }, 1)).toBe(0.5);
    expect(steerOf({ right: 0 }, 1)).toBe(-0.5);
    expect(steerOf({ left: 0 }, -1)).toBe(-0.5);
    expect(steerOf({ left: 0 }, 1, -0.5)).toBe(0);
    expect(steerOf({ left: 0, steering: 0 }, 1, -0.5)).toBe(0.5);
    expect(steerOf({ left: 0 }, 1, 1)).toBe(1);
  });
});

describe("lectura de la marcha", () => {
  it("velocidad hacia delante con signo y parte que va de lado; parado, nada", () => {
    const ahead = motionReading(at(0, 3), Math.PI / 2);
    expect(ahead.speedMs).toBeCloseTo(3, 12);
    expect(ahead.slip).toBeCloseTo(0, 12);
    expect(motionReading(at(-2, 0), 0).speedMs).toBe(-2);
    expect(motionReading(at(3, 4), 0)).toEqual({ speedMs: 3, slip: 0.8 });
    expect(motionReading(at(0, 0.05), 0).slip).toBe(0);
  });
});

describe("reparto de masas", () => {
  const centers = [
    { zone: "front", centerM: at(1, 0) },
    { zone: "rear", centerM: at(-1, 0) },
    { zone: "left", centerM: at(0, 1) },
    { zone: "center", centerM: at(0, 0) },
  ] as const;
  const kg = (n: number) => n * 1e6;

  it("la misma carga en el centro o detrás pesa igual; detrás mueve el centro de masas y cuesta más girar", () => {
    const inside = massLayout([{ zone: "center", massMg: kg(1200) }], centers, 2);
    const outside = massLayout(
      [
        { zone: "center", massMg: kg(1000) },
        { zone: "rear", massMg: kg(200) },
      ],
      centers,
      2,
    );
    expect(inside).toEqual({ massKg: 1200, center: at(0, 0), inertia: 2400, turnFactor: 1 });
    expect(outside.massKg).toBe(1200);
    expect(outside.center.x).toBeCloseTo(-1 / 6, 12);
    // Steiner: 1000 kg a 1/6 m y 200 kg a 5/6 m del centro de masas.
    expect(outside.inertia).toBeCloseTo(2400 + 1000 / 36 + (200 * 25) / 36, 9);
    expect(outside.turnFactor).toBeCloseTo(2400 / outside.inertia, 12);
  });

  it("dos cargas enfrentadas no mueven el centro pero sí cuestan; una zona sin declarar cuenta en el centro", () => {
    const both = massLayout(
      [
        { zone: "front", massMg: kg(100) },
        { zone: "rear", massMg: kg(100) },
      ],
      centers,
      2,
    );
    expect(both.center.x).toBe(0);
    expect(both.inertia).toBe(600);
    expect(massLayout([{ zone: "right", massMg: kg(10) }], centers, 2).center).toEqual(at(0, 0));
  });
});
