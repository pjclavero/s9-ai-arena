import { describe, expect, it } from "vitest";
import { resolveDeployment, type DeploySide, type DeployVehicle } from "./deployment.js";
import { deployZone, misfit, presetSlots, toMap, type DeployMap } from "./formation.js";

const spawn = (team: string, x: number, y: number, heading: number) => ({ team, position: { x, y }, heading });
const OPEN: DeployMap = {
  widthM: 120,
  heightM: 80,
  walls: [],
  destructibles: [],
  zones: [],
  spawns: [
    spawn("red", 15, 34, 0),
    spawn("red", 15, 46, 0),
    spawn("blue", 105, 34, Math.PI),
    spawn("blue", 105, 46, Math.PI),
  ],
};
/** Asimétrico: el azul sale de una esquina y con un muro al lado. */
const ASYMMETRIC: DeployMap = {
  ...OPEN,
  walls: [{ position: { x: 110, y: 57 }, halfW: 1, halfH: 1 }],
  spawns: [spawn("red", 15, 40, 0), spawn("blue", 105, 65, Math.PI), spawn("blue", 112, 65, Math.PI)],
};

const team = (group: string, n: number, over: Partial<DeploySide> = {}, r = 1.6): DeploySide => {
  const own = (x: number) => ({ x, y: 10 + 8 * x, heading: 0 });
  const vehicles: DeployVehicle[] = Array.from({ length: n }, (_, i) => ({
    botId: `${group}-${i + 1}`,
    slot: i + 1,
    radiusM: r,
    turretArcRad: 2 * Math.PI,
    v1: group === "red" ? own(i + 1) : { ...own(i + 1), x: 110 },
  }));
  return { group, slots: presetSlots("wedge", n), vehicles, ...over };
};
const minGap = (sides: DeploySide[], poses: { botId: string; x: number; y: number }[]) => {
  const radius = new Map(sides.flatMap((s) => s.vehicles.map((v) => [v.botId, v.radiusM])));
  let gap = Infinity;
  poses.forEach((a, i) =>
    poses.slice(i + 1).forEach((b) => {
      gap = Math.min(gap, Math.hypot(a.x - b.x, a.y - b.y) - radius.get(a.botId)! - radius.get(b.botId)!);
    }),
  );
  return gap;
};

describe("despliegue", () => {
  it("sin formación en ningún bando no hay despliegue: batalla de la V1", () => {
    expect(resolveDeployment(OPEN, [team("red", 4, { slots: null }), team("blue", 4, { slots: null })])).toBeNull();
  });

  it("en campo abierto cada bot sale donde se pidió, mirando al rival, y los dos bandos son imagen uno de otro", () => {
    const d = resolveDeployment(OPEN, [team("red", 4), team("blue", 4)])!;
    expect(d.adjustments).toEqual([]);
    const at = (id: string) => d.poses.find((p) => p.botId === id)!;
    const s = presetSlots("wedge", 4)[1];
    expect(at("red-2")).toMatchObject({ x: 15 + s.forward, heading: 0, turretHeading: 0 });
    expect(at("red-2").y).toBeCloseTo(40 + s.right, 5);
    expect(at("blue-2").x).toBeCloseTo(105 - s.forward, 5);
    expect(at("blue-2").y).toBeCloseTo(40 - s.right, 5);
    expect(Math.abs(at("blue-2").heading)).toBeCloseTo(Math.PI, 5);
  });

  it("es determinista y no depende del orden en que llegan bandos y bots", () => {
    const a = [team("red", 4), team("blue", 4)];
    const b = [...a].reverse().map((s) => ({ ...s, vehicles: [...s.vehicles].reverse() }));
    const one = resolveDeployment(ASYMMETRIC, a)!;
    expect(resolveDeployment(ASYMMETRIC, b)).toEqual(one);
    expect(one.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(resolveDeployment(OPEN, a)!.hash).not.toBe(one.hash);
  });

  it("mapa asimétrico con chasis pesados: nadie solapa, ni toca un muro, ni deja su zona", () => {
    const sides = [team("red", 4, {}, 2), team("blue", 4, { slots: presetSlots("line", 4) }, 2)];
    const d = resolveDeployment(ASYMMETRIC, sides)!;
    expect(minGap(sides, d.poses)).toBeGreaterThanOrEqual(1 - 1e-5);
    for (const p of d.poses) expect(misfit(p, 2, ASYMMETRIC), p.botId).toBeNull();
    const blue = ASYMMETRIC.spawns.filter((s) => s.team === "blue");
    const z = deployZone(blue, [ASYMMETRIC.spawns[0]]);
    for (const p of d.poses.filter((x) => x.botId.startsWith("blue")))
      expect(Math.hypot(p.x - z.anchor.x, p.y - z.anchor.y)).toBeLessThanOrEqual(z.radiusM + 1e-5);
    expect(d.adjustments.length).toBeGreaterThan(0);
    expect(d.adjustments.every((a) => a.botId.startsWith("blue") && a.fallback === "nearest_valid")).toBe(true);
  });

  it("un punto ocupado por un muro pasa al válido más cercano, y quien sí cabía no se mueve", () => {
    const s2 = toMap(deployZone([OPEN.spawns[0], OPEN.spawns[1]], [OPEN.spawns[2], OPEN.spawns[3]]), {
      forward: 0,
      right: 8,
    });
    const map = { ...OPEN, walls: [{ position: s2, halfW: 0.5, halfH: 0.5 }] };
    const slots = [0, 8].map((right, i) => ({ slot: i + 1, forward: 0, right, heading: 0, turretHeading: 0 }));
    const d = resolveDeployment(map, [team("red", 2, { slots }), team("blue", 2, { slots: null })])!;
    expect(d.adjustments).toEqual([{ botId: "red-2", reason: "obstacle", fallback: "nearest_valid" }]);
    expect(d.poses.find((p) => p.botId === "red-1")).toMatchObject({ x: 15, y: 40 });
    const p = d.poses.find((x) => x.botId === "red-2")!;
    // Hace falta separarse 0,5 + 1,6 + 1 m; la rejilla es de medio metro.
    expect(Math.hypot(p.x - s2.x, p.y - s2.y)).toBeLessThanOrEqual(3.1 + 0.5);
  });

  it("puestos pensados para chasis ligeros se separan si al final van pesados", () => {
    const slots = [0, 3.5].map((right, i) => ({ slot: i + 1, forward: 0, right, heading: 0, turretHeading: 0 }));
    const sides = [team("red", 2, { slots }, 2), team("blue", 1, { slots: null })];
    const d = resolveDeployment(OPEN, sides)!;
    expect(d.adjustments).toEqual([{ botId: "red-2", reason: "overlap", fallback: "nearest_valid" }]);
    expect(minGap(sides, d.poses)).toBeGreaterThanOrEqual(1 - 1e-5);
    expect(resolveDeployment(OPEN, [team("red", 2, { slots }, 1.2), sides[1]])!.adjustments).toEqual([]);
  });

  it("no deja a nadie encerrado entre muros", () => {
    const wall = (x: number, y: number, halfW: number, halfH: number) => ({ position: { x, y }, halfW, halfH });
    // Caja cerrada de 8×8 m alrededor de (15, 31), con sitio de sobra dentro.
    const box = [wall(15, 27, 5, 0.5), wall(15, 35, 5, 0.5), wall(10.5, 31, 0.5, 4.5), wall(19.5, 31, 0.5, 4.5)];
    const map = { ...OPEN, walls: box, spawns: [spawn("red", 15, 40, 0), ...OPEN.spawns.slice(2)] };
    const slots = [{ slot: 1, forward: 0, right: -9, heading: 0, turretHeading: 0 }];
    expect(misfit({ x: 15, y: 31 }, 1.2, map)).toBeNull();
    const d = resolveDeployment(map, [team("red", 1, { slots }, 1.2), team("blue", 1, { slots: null })])!;
    expect(d.adjustments).toEqual([{ botId: "red-1", reason: "sin_salida", fallback: "nearest_valid" }]);
    expect(d.poses.find((p) => p.botId === "red-1")!.y).toBeGreaterThan(35);
  });

  it("formación imposible: el bando entero sale como en la V1 y el rival conserva la suya", () => {
    // Las salidas rojas son un pasillo en el que no caben cuatro.
    const map: DeployMap = {
      ...OPEN,
      walls: [
        { position: { x: 15, y: 20 }, halfW: 15, halfH: 17 },
        { position: { x: 15, y: 60 }, halfW: 15, halfH: 17 },
        { position: { x: 24, y: 40 }, halfW: 4, halfH: 3 },
      ],
      spawns: [spawn("red", 10, 40, 0), ...OPEN.spawns.slice(2)],
    };
    const sides = [team("red", 4, {}, 2), team("blue", 4, {}, 2)];
    const d = resolveDeployment(map, sides)!;
    const red = d.poses.filter((p) => p.botId.startsWith("red"));
    expect(red).toEqual(sides[0].vehicles.map((v) => ({ botId: v.botId, ...v.v1, turretHeading: v.v1.heading })));
    expect(d.adjustments).toHaveLength(4);
    expect(d.adjustments.every((a) => a.fallback === "map_spawn" && a.reason === "no_cabe")).toBe(true);
    expect(d.poses.filter((p) => p.botId.startsWith("blue"))).toEqual(
      resolveDeployment(OPEN, sides)!.poses.filter((p) => p.botId.startsWith("blue")),
    );
  });

  it("una salida pegada a un muro no deja al bando sin sitio: se busca desde la celda libre más cercana", () => {
    // Con radio 2 no se cabe a menos de 1 m de la salida; un poco más adelante, sí.
    const map: DeployMap = {
      ...OPEN,
      walls: [{ position: { x: 13, y: 40 }, halfW: 1, halfH: 6 }],
      spawns: [spawn("red", 15, 40, 0), ...OPEN.spawns.slice(2)],
    };
    const slots = [{ slot: 1, forward: 6, right: 0, heading: 0, turretHeading: 0 }];
    const red = (s: typeof slots) =>
      resolveDeployment(map, [team("red", 1, { slots: s }, 2), team("blue", 1, { slots: null })])!;
    expect(red(slots).adjustments).toEqual([]);
    const moved = red([{ ...slots[0], forward: 0 }]);
    expect(moved.adjustments).toEqual([{ botId: "red-1", reason: "obstacle", fallback: "nearest_valid" }]);
    expect(
      misfit(
        moved.poses.find((p) => p.botId === "red-1")!,
        2,
        map,
      ),
    ).toBeNull();
  });

  it("nunca coloca a nadie contra un muro: si ninguna salida tiene hueco, el bando sale como en la V1", () => {
    // Pasillo de 5 m: un chasis pesado pasa, pero no le queda 1 m a cada lado.
    const map: DeployMap = {
      ...OPEN,
      walls: [
        { position: { x: 20, y: 18.75 }, halfW: 20, halfH: 18.75 },
        { position: { x: 20, y: 61.25 }, halfW: 20, halfH: 18.75 },
      ],
      spawns: [spawn("red", 15, 40, 0), ...OPEN.spawns.slice(2)],
    };
    const sides = [team("red", 1, {}, 2), team("blue", 1, { slots: null })];
    const d = resolveDeployment(map, sides)!;
    expect(d.adjustments).toEqual([{ botId: "red-1", reason: "no_cabe", fallback: "map_spawn" }]);
    expect(d.poses.find((p) => p.botId === "red-1")).toMatchObject(sides[0].vehicles[0].v1);
  });

  it("si falta el puesto de un bot, se le busca sitio junto al centro", () => {
    const sides = [team("red", 4, { slots: presetSlots("line", 2) }), team("blue", 1, { slots: null })];
    const d = resolveDeployment(OPEN, sides)!;
    expect(d.adjustments.map((a) => [a.botId, a.reason])).toEqual([
      ["red-3", "sin_puesto"],
      ["red-4", "sin_puesto"],
    ]);
    expect(
      minGap(
        [sides[0]],
        d.poses.filter((p) => p.botId.startsWith("red")),
      ),
    ).toBeGreaterThanOrEqual(1 - 1e-5);
  });

  it("la torreta sale orientada, pero sin pasar de lo que gira su montura", () => {
    const slots = [{ slot: 1, forward: 0, right: 0, heading: 0.5, turretHeading: 2 }];
    const turret = (turretArcRad: number) => {
      const side = team("red", 1, { slots });
      const d = resolveDeployment(OPEN, [
        { ...side, vehicles: [{ ...side.vehicles[0], turretArcRad }] },
        team("blue", 1, { slots: null }),
      ])!;
      return d.poses.find((p) => p.botId === "red-1")!;
    };
    expect(turret(2 * Math.PI)).toMatchObject({ heading: 0.5, turretHeading: 2 });
    expect(turret(1).turretHeading).toBeCloseTo(1, 5);
    expect(turret(0).turretHeading).toBeCloseTo(0.5, 5);
  });
});
