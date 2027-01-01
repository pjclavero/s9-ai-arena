/**
 * Formaciones de salida: geometría y validación. Sin Node ni BD: la usa también el editor web.
 *
 * Marco de la formación: metros desde el centro de la zona de salida. `forward` apunta al rival y `right` a su
 * derecha (en la arena, `forward` girado +90°, igual que se ve en pantalla). Los rumbos del chasis y de la torreta son
 * relativos a `forward`: 0 mira al rival y los positivos giran a la derecha.
 */
import type { Formation, FormationSlot } from "./contracts.js";

/** Radio real de cada chasis del catálogo (`formation.test.ts` lo compara con él). */
export const CHASSIS_RADIUS_M = { light: 1.2, medium: 1.6, heavy: 2 } as const;
export type ChassisSize = keyof typeof CHASSIS_RADIUS_M;
/** Hueco entre dos vehículos, o entre uno y un obstáculo: el mismo que usa el motor al nacer. */
export const DEPLOY_MARGIN_M = 1;
/** Radio máximo de la zona de salida. En un mapa corto es menor: ver `deployZone`. */
export const DEPLOY_ZONE_RADIUS_M = 12;
export const MAX_FORMATION_SLOTS = 8;
export const MAX_FORMATION_NAME = 64;
export const FORMATION_SHAPES = ["line", "column", "wedge", "custom"] as const;
const EPS = 1e-6;

interface Pt {
  x: number;
  y: number;
}

/** Lo que hace falta de un mapa. `ArenaMap` del motor encaja tal cual. */
export interface DeployMap {
  widthM: number;
  heightM: number;
  walls: { position: Pt; halfW: number; halfH: number; rotation?: number }[];
  destructibles: { position: Pt; halfW: number; halfH: number }[];
  zones: { kind: string; position: Pt; radiusM: number }[];
  spawns: { team: string; position: Pt; heading: number }[];
}

interface Shape {
  shape: string;
  position?: Pt;
  widthM?: number;
  heightM?: number;
  radiusM?: number;
  rotation?: number;
  points?: Pt[];
}
/** Documento de mapa tal como lo entrega la API. */
export interface MapDocument {
  widthM: number;
  heightM: number;
  layers: {
    walls: Shape[];
    destructibles?: Shape[];
    zones?: (Shape & { zoneType: string })[];
    spawns: DeployMap["spawns"];
  };
}

/**
 * Del documento de mapa a lo que hace falta aquí. Hace lo mismo que `toEngineMap` (lo comprueba la prueba), que la web no
 * puede importar: no está en su imagen.
 */
export function deployMapOf(doc: MapDocument): DeployMap {
  const box = (s: Shape) => {
    if (s.shape === "polygon") {
      const xs = (s.points ?? []).map((p) => p.x);
      const ys = (s.points ?? []).map((p) => p.y);
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      return { position: { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, halfW: (x1 - x0) / 2, halfH: (y1 - y0) / 2 };
    }
    const position = s.position ?? { x: 0, y: 0 };
    if (s.shape === "circle") return { position, halfW: s.radiusM ?? 0, halfH: s.radiusM ?? 0 };
    return { position, halfW: (s.widthM ?? 0) / 2, halfH: (s.heightM ?? 0) / 2, rotation: s.rotation ?? 0 };
  };
  return {
    widthM: doc.widthM,
    heightM: doc.heightM,
    walls: doc.layers.walls.map(box),
    destructibles: (doc.layers.destructibles ?? []).map(box),
    zones: (doc.layers.zones ?? [])
      .filter((z) => z.zoneType === "damage")
      .map((z) => {
        const b = box(z);
        return { kind: "damage", position: z.position ?? { x: 0, y: 0 }, radiusM: Math.min(b.halfW, b.halfH) };
      }),
    spawns: doc.layers.spawns.map(({ team, position, heading }) => ({ team, position, heading })),
  };
}

/** Separación deseada: dos chasis pesados caben con su hueco. */
const SPACING_M = 2 * CHASSIS_RADIUS_M.heavy + DEPLOY_MARGIN_M;

const round3 = (n: number) => Math.round(n * 1000) / 1000 + 0;
/** Hacia abajo, para que los extremos no se salgan de la zona al redondear. */
const floor2 = (n: number) => Math.floor(n * 100 + EPS) / 100;

/** Formación de manual para `n` bots, centrada. En la cuña, el bot 1 va en punta. Con muchos bots se aprieta. */
export function presetSlots(shape: "line" | "column" | "wedge", n: number): FormationSlot[] {
  const mid = (n - 1) / 2;
  const rows = Math.floor(n / 2);
  const spacing = floor2(Math.min(SPACING_M, DEPLOY_ZONE_RADIUS_M / Math.max(mid, 1)));
  // Cuña a 45°: 3,54 m de lado son 5 m entre vecinos de la misma ala.
  const step = floor2(Math.min(3.54, DEPLOY_ZONE_RADIUS_M / Math.max(Math.hypot(rows / 2, rows), 1)));
  return Array.from({ length: n }, (_, i) => {
    let forward = 0;
    let right = 0;
    if (shape === "line") right = (i - mid) * spacing;
    else if (shape === "column") forward = (mid - i) * spacing;
    else {
      const row = Math.ceil(i / 2);
      forward = (rows / 2 - row) * step;
      right = (i % 2 === 1 ? -row : row) * step;
    }
    return { slot: i + 1, forward: round3(forward), right: round3(right), heading: 0, turretHeading: 0 };
  });
}

export interface FormationProblem {
  code:
    | "name"
    | "shape"
    | "slots"
    | "slot_number"
    | "not_finite"
    | "outside_zone"
    | "overlap"
    | "out_of_bounds"
    | "obstacle"
    | "map";
  severity: "error" | "warning";
  slots: number[];
  message: string;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Comprueba una formación que llega de fuera (web, fichero importado). No mira ningún mapa: con mapa secreto es lo
 * único que se puede comprobar, y la respuesta es la misma sea cual sea el mapa.
 *
 * Sin `radii` no se sabe qué chasis irá en cada puesto: es error lo que choca hasta con chasis ligeros y aviso lo que
 * sólo choca con pesados.
 */
export function validateFormation(
  f: Partial<Pick<Formation, "name" | "shape" | "slots">>,
  radii?: Readonly<Record<number, number>>,
): FormationProblem[] {
  const out: FormationProblem[] = [];
  const add = (
    code: FormationProblem["code"],
    slots: number[],
    message: string,
    severity: "error" | "warning" = "error",
  ) => out.push({ code, severity, slots, message });

  if (typeof f.name !== "string" || !f.name.trim() || f.name.length > MAX_FORMATION_NAME)
    add("name", [], `Ponle un nombre de hasta ${MAX_FORMATION_NAME} caracteres`);
  else if (/[\u0000-\u001f\u007f]/.test(f.name)) add("name", [], "El nombre tiene caracteres que no se pueden guardar");
  if (!(FORMATION_SHAPES as readonly unknown[]).includes(f.shape)) add("shape", [], "El tipo de formación no existe");
  const slots = f.slots;
  if (!Array.isArray(slots) || slots.length < 1 || slots.length > MAX_FORMATION_SLOTS) {
    add("slots", [], `Una formación tiene entre 1 y ${MAX_FORMATION_SLOTS} puestos`);
    return out;
  }
  const broken = slots.some((s) => !s || ![s.slot, s.forward, s.right, s.heading, s.turretHeading].every(isNum));
  if (broken) {
    add("not_finite", [], "Hay un puesto con datos que no son números");
    return out;
  }
  if (slots.some((s, i) => s.slot !== i + 1)) {
    add("slot_number", [], "Los puestos tienen que ir numerados desde 1, en orden y sin repetir");
    return out;
  }
  for (const s of slots) {
    if (Math.hypot(s.forward, s.right) > DEPLOY_ZONE_RADIUS_M + EPS)
      add("outside_zone", [s.slot], `El puesto ${s.slot} se sale de la zona de salida (${DEPLOY_ZONE_RADIUS_M} m)`);
    if (Math.abs(s.heading) > Math.PI + EPS || Math.abs(s.turretHeading) > Math.PI + EPS)
      add("not_finite", [s.slot], `El rumbo del puesto ${s.slot} tiene que estar entre -180° y 180°`);
  }
  const radiusOf = (slot: number, unknown: number) => radii?.[slot] ?? unknown;
  for (let i = 0; i < slots.length; i++) {
    for (let j = i + 1; j < slots.length; j++) {
      const a = slots[i];
      const b = slots[j];
      const d = Math.hypot(a.forward - b.forward, a.right - b.right);
      const need = (r: number) => radiusOf(a.slot, r) + radiusOf(b.slot, r) + DEPLOY_MARGIN_M - EPS;
      if (d < need(CHASSIS_RADIUS_M.light))
        add("overlap", [a.slot, b.slot], `Los puestos ${a.slot} y ${b.slot} están demasiado juntos`);
      else if (d < need(CHASSIS_RADIUS_M.heavy))
        add(
          "overlap",
          [a.slot, b.slot],
          `Los puestos ${a.slot} y ${b.slot} no caben con chasis pesados: se separarán al salir`,
          "warning",
        );
    }
  }
  return out;
}

export const normalizeAngle = (a: number) => {
  const r = a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
  return Object.is(r, -0) ? 0 : r;
};

// ───────────────────────────── Zona de salida y encaje en un mapa ─────────────────────────────

export interface DeployZone {
  anchor: Pt;
  /** Sentido de `forward` en el mapa, en radianes. */
  forward: number;
  radiusM: number;
}

const centroid = (pts: readonly Pt[]): Pt => ({
  x: pts.reduce((a, p) => a + p.x, 0) / pts.length,
  y: pts.reduce((a, p) => a + p.y, 0) / pts.length,
});

/**
 * Zona de un bando: círculo alrededor del centro de sus salidas. Mide como mucho un tercio de la distancia al rival,
 * así que dos zonas nunca se tocan y ninguna formación empieza encima del contrario.
 */
export function deployZone(own: DeployMap["spawns"], rivals: DeployMap["spawns"]): DeployZone {
  const anchor = centroid(own.map((s) => s.position));
  if (rivals.length === 0) return { anchor, forward: own[0].heading, radiusM: DEPLOY_ZONE_RADIUS_M };
  const target = centroid(rivals.map((s) => s.position));
  const d = Math.hypot(target.x - anchor.x, target.y - anchor.y);
  return {
    anchor,
    forward: d < EPS ? own[0].heading : Math.atan2(target.y - anchor.y, target.x - anchor.x),
    radiusM: Math.min(DEPLOY_ZONE_RADIUS_M, d / 3),
  };
}

export function toMap(z: DeployZone, s: { forward: number; right: number }): Pt {
  const c = Math.cos(z.forward);
  const n = Math.sin(z.forward);
  return { x: z.anchor.x + s.forward * c - s.right * n, y: z.anchor.y + s.forward * n + s.right * c };
}

/** Distancia de un punto a una caja girada; 0 si está dentro. */
function distToBox(p: Pt, b: { position: Pt; halfW: number; halfH: number; rotation?: number }): number {
  const dx = p.x - b.position.x;
  const dy = p.y - b.position.y;
  const c = Math.cos(-(b.rotation ?? 0));
  const s = Math.sin(-(b.rotation ?? 0));
  return Math.hypot(Math.max(Math.abs(dx * c - dy * s) - b.halfW, 0), Math.max(Math.abs(dx * s + dy * c) - b.halfH, 0));
}

/** Por qué un vehículo de radio `r` no cabe en `p`, o `null`. Misma regla que `isClearOfMap` del motor. */
export function misfit(
  p: Pt,
  r: number,
  map: DeployMap,
  margin = DEPLOY_MARGIN_M,
): "out_of_bounds" | "obstacle" | null {
  const need = r + margin - EPS;
  if (p.x < need || p.y < need || p.x > map.widthM - need || p.y > map.heightM - need) return "out_of_bounds";
  for (const b of [...map.walls, ...map.destructibles]) if (distToBox(p, b) < need) return "obstacle";
  for (const z of map.zones)
    if (z.kind === "damage" && Math.hypot(p.x - z.position.x, p.y - z.position.y) < z.radiusM + need) return "obstacle";
  return null;
}

/** ¿Pasa un vehículo de radio `r` por `p`? Las cajas no cuentan: se pueden romper. */
export const passable = (p: Pt, r: number, map: DeployMap): boolean =>
  p.x >= r &&
  p.y >= r &&
  p.x <= map.widthM - r &&
  p.y <= map.heightM - r &&
  map.walls.every((w) => distToBox(p, w) >= r);

/**
 * Comprueba una formación sobre un mapa CONOCIDO y el grupo de salidas de un bando. No se llama nunca con un mapa
 * secreto: su respuesta describe el mapa.
 */
export function validateOnMap(
  slots: readonly FormationSlot[],
  map: DeployMap,
  group: string,
  radii: Readonly<Record<number, number>> = {},
): FormationProblem[] {
  const own = map.spawns.filter((s) => s.team === group);
  if (own.length === 0)
    return [{ code: "map", severity: "error", slots: [], message: "El mapa no tiene salidas para ese bando" }];
  const zone = deployZone(
    own,
    map.spawns.filter((s) => s.team !== group),
  );
  const out: FormationProblem[] = [];
  for (const s of slots) {
    const r = radii[s.slot] ?? CHASSIS_RADIUS_M.heavy;
    const p = toMap(zone, s);
    const why = misfit(p, r, map);
    if (why === "out_of_bounds")
      out.push({ code: why, severity: "error", slots: [s.slot], message: `El puesto ${s.slot} se sale del mapa` });
    else if (why)
      out.push({
        code: why,
        severity: "error",
        slots: [s.slot],
        message: `El puesto ${s.slot} choca con un muro, una caja o una zona de daño`,
      });
    else if (Math.hypot(s.forward, s.right) > zone.radiusM + EPS)
      out.push({
        code: "outside_zone",
        severity: "error",
        slots: [s.slot],
        message: `El puesto ${s.slot} se sale de la zona de salida de este mapa (${round3(zone.radiusM)} m)`,
      });
  }
  return out;
}

// ───────────────────────────── Fichero de intercambio ─────────────────────────────

/** `{ mapId, mapVersion }` con valores que la base puede guardar. No dice si el mapa existe. */
export const isMapRef = (m: unknown): m is NonNullable<Formation["map"]> => {
  const { mapId, mapVersion } = (m ?? {}) as { mapId?: unknown; mapVersion?: unknown };
  return (
    typeof mapId === "string" &&
    /^[\w.-]{1,128}$/.test(mapId) &&
    Number.isInteger(mapVersion) &&
    (mapVersion as number) >= 1 &&
    (mapVersion as number) <= 2_147_483_647
  );
};

export interface FormationFile {
  format: "s9-arena-formation";
  formatVersion: 1;
  name: string;
  shape: Formation["shape"];
  slots: FormationSlot[];
  map: Formation["map"];
}

export function exportFormation(f: Pick<Formation, "name" | "shape" | "slots" | "map">): FormationFile {
  return {
    format: "s9-arena-formation",
    formatVersion: 1,
    name: f.name,
    shape: f.shape,
    slots: f.slots.map(cleanSlot),
    map: f.map ? { mapId: f.map.mapId, mapVersion: f.map.mapVersion } : null,
  };
}

/** Sólo los campos conocidos: lo demás que traiga un fichero se descarta. */
export const cleanSlot = (s: FormationSlot): FormationSlot => ({
  slot: s.slot,
  forward: s.forward,
  right: s.right,
  heading: s.heading,
  turretHeading: s.turretHeading,
});

/** Lee un fichero exportado. Lanza un `Error` con un mensaje que se puede enseñar tal cual. */
export function importFormation(text: string): FormationFile {
  if (text.length > 64 * 1024) throw new Error("El fichero es demasiado grande para ser una formación");
  let d: FormationFile;
  try {
    d = JSON.parse(text) as FormationFile;
  } catch {
    throw new Error("El fichero no es JSON válido");
  }
  if (d?.format !== "s9-arena-formation") throw new Error("El fichero no es una formación de S9 AI Arena");
  if (d.formatVersion !== 1) throw new Error("El fichero es de una versión que esta web no conoce");
  const bad = validateFormation(d).find((p) => p.severity === "error");
  if (bad) throw new Error(bad.message);
  const m = d.map;
  if (m != null && !isMapRef(m)) throw new Error("El mapa de la formación no es válido");
  return exportFormation({ ...d, map: m ?? null });
}
