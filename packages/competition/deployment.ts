/**
 * Coloca las formaciones de los dos bandos en el mapa de la batalla. Sólo servidor; función pura: la misma entrada da
 * siempre la misma salida. Nadie interviene: lo que no cabe se adapta aquí, antes del inicio, y queda anotado.
 *
 * Orden de las alternativas para cada bot:
 *  1. el punto pedido, si cabe y se puede salir de él;
 *  2. el punto válido más cercano dentro de su zona de salida;
 *  3. una salida libre del mapa de su bando;
 *  4. si ni eso, todo su bando sale como en la V1.
 *
 * Cada bando se resuelve sin mirar al otro, así que el orden no da ventaja. Si aun así chocaran, los dos salen como en
 * la V1.
 */
import type { FormationSlot, InitialPose, ResolvedDeployment } from "./contracts.js";
import {
  DEPLOY_MARGIN_M,
  deployZone,
  misfit,
  normalizeAngle,
  passable,
  toMap,
  type DeployMap,
  type DeployZone,
} from "./formation.js";
import { hashOf } from "./hash.js";

/** Paso de la rejilla en la que se busca el punto más cercano. */
const STEP_M = 0.5;
const EPS = 1e-6;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6 + 0;

export interface DeployVehicle {
  botId: string;
  slot: number;
  radiusM: number;
  /** Arco de la torreta; una torreta fija (0) mira siempre con el chasis. */
  turretArcRad: number;
  /** Dónde saldría en la V1 (lo dice el motor). */
  v1: { x: number; y: number; heading: number };
}
export interface DeploySide {
  /** Grupo de salidas del mapa que le toca a este bando. */
  group: string;
  /** `null` = salidas de la V1. */
  slots: readonly FormationSlot[] | null;
  vehicles: readonly DeployVehicle[];
}

type Adjustment = ResolvedDeployment["adjustments"][number];
type Disk = { x: number; y: number; r: number };
interface Placed {
  poses: InitialPose[];
  disks: Disk[];
  adjustments: Adjustment[];
}

const collides = (p: { x: number; y: number }, r: number, disks: readonly Disk[]) =>
  disks.some((d) => Math.hypot(p.x - d.x, p.y - d.y) < r + d.r + DEPLOY_MARGIN_M - EPS);

const v1Pose = (v: DeployVehicle): InitialPose => ({
  botId: v.botId,
  x: v.v1.x,
  y: v.v1.y,
  heading: v.v1.heading,
  turretHeading: v.v1.heading,
});

function asV1(side: DeploySide, reason: string | null): Placed {
  return {
    poses: side.vehicles.map(v1Pose),
    disks: side.vehicles.map((v) => ({ x: v.v1.x, y: v.v1.y, r: v.radiusM })),
    adjustments: reason ? side.vehicles.map((v) => ({ botId: v.botId, reason, fallback: "map_spawn" as const })) : [],
  };
}

/**
 * Puntos de la rejilla desde los que un vehículo de radio `r` puede llegar a una salida de su bando sin dejar la zona.
 * Evita colocar a alguien en un hueco cerrado por muros. Una salida pegada a un muro cuenta desde la celda libre más
 * cercana: en la V1 esa salida vale, y un chasis grande no tiene por qué caber justo en ella.
 */
function reachable(zone: DeployZone, r: number, map: DeployMap, own: DeployMap["spawns"]) {
  const n = Math.floor(zone.radiusM / STEP_M);
  const at = (i: number, j: number) => ({ forward: i * STEP_M, right: j * STEP_M });
  const key = (i: number, j: number) => `${i},${j}`;
  const open = new Map<string, { i: number; j: number; x: number; y: number }>();
  for (let i = -n; i <= n; i++)
    for (let j = -n; j <= n; j++) {
      const c = at(i, j);
      if (Math.hypot(c.forward, c.right) > zone.radiusM + EPS) continue;
      const p = toMap(zone, c);
      if (passable(p, r, map)) open.set(key(i, j), { i, j, ...p });
    }
  const seen = new Map<string, { i: number; j: number; x: number; y: number }>();
  const queue: { i: number; j: number; x: number; y: number }[] = [];
  for (const s of own) {
    let start: (typeof queue)[number] | null = null;
    let bestD = Infinity;
    for (const c of open.values()) {
      const d = Math.hypot(s.position.x - c.x, s.position.y - c.y);
      if (d < bestD - EPS) [start, bestD] = [c, d];
    }
    if (!start || seen.has(key(start.i, start.j))) continue;
    seen.set(key(start.i, start.j), start);
    queue.push(start);
  }
  for (let q = 0; q < queue.length; q++) {
    const c = queue[q];
    for (const [di, dj] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const k = key(c.i + di, c.j + dj);
      const next = open.get(k);
      if (next && !seen.has(k)) {
        seen.set(k, next);
        queue.push(next);
      }
    }
  }
  // Orden propio de la rejilla (de atrás adelante y de izquierda a derecha): decide los empates de distancia.
  return [...seen.values()].sort((a, b) => a.i - b.i || a.j - b.j);
}

function placeSide(side: DeploySide, map: DeployMap): Placed {
  if (!side.slots) return asV1(side, null);
  const own = map.spawns.filter((s) => s.team === side.group);
  if (own.length === 0) return asV1(side, "sin_zona");
  const zone = deployZone(
    own,
    map.spawns.filter((s) => s.team !== side.group),
  );
  const cells = new Map<number, ReturnType<typeof reachable>>();
  const cellsFor = (r: number) => {
    if (!cells.has(r)) cells.set(r, reachable(zone, r, map, own));
    return cells.get(r)!;
  };

  const order = [...side.vehicles].sort((a, b) => a.slot - b.slot || (a.botId < b.botId ? -1 : 1));
  const wanted = order.map((v) => {
    const s = side.slots!.find((x) => x.slot === v.slot);
    const raw = toMap(zone, s ?? { forward: 0, right: 0 });
    const heading = normalizeAngle(zone.forward + (s?.heading ?? 0));
    const half = v.turretArcRad / 2;
    const offset = normalizeAngle((s?.turretHeading ?? 0) - (s?.heading ?? 0));
    const turret = normalizeAngle(heading + Math.min(half, Math.max(-half, offset)));
    return { v, has: Boolean(s), s, p: { x: r6(raw.x), y: r6(raw.y) }, heading: r6(heading), turret: r6(turret) };
  });

  const disks: Disk[] = [];
  const done = new Map<string, InitialPose>();
  const adjustments: Adjustment[] = [];
  const put = (w: (typeof wanted)[number], p: { x: number; y: number }, heading = w.heading, turret = w.turret) => {
    disks.push({ x: p.x, y: p.y, r: w.v.radiusM });
    done.set(w.v.botId, { botId: w.v.botId, x: p.x, y: p.y, heading, turretHeading: turret });
  };

  // Primero quien cabe donde pidió: un bot recolocado no le quita el sitio a otro que sí cabía.
  const pending: { w: (typeof wanted)[number]; reason: string }[] = [];
  for (const w of wanted) {
    const r = w.v.radiusM;
    let reason: string | null = w.has ? misfit(w.p, r, map) : "sin_puesto";
    if (!reason && Math.hypot(w.s!.forward, w.s!.right) > zone.radiusM + EPS) reason = "fuera_de_zona";
    if (!reason && collides(w.p, r, disks)) reason = "overlap";
    if (!reason && !cellsFor(r).some((c) => Math.hypot(c.x - w.p.x, c.y - w.p.y) <= STEP_M)) reason = "sin_salida";
    if (reason) pending.push({ w, reason });
    else put(w, w.p);
  }
  for (const { w, reason } of pending) {
    const r = w.v.radiusM;
    let best: { x: number; y: number } | null = null;
    let bestD = Infinity;
    for (const c of cellsFor(r)) {
      const p = { x: r6(c.x), y: r6(c.y) };
      const d = Math.hypot(p.x - w.p.x, p.y - w.p.y);
      if (d < bestD - EPS && !misfit(p, r, map) && !collides(p, r, disks)) {
        best = p;
        bestD = d;
      }
    }
    if (best) {
      put(w, best);
      adjustments.push({ botId: w.v.botId, reason, fallback: "nearest_valid" });
      continue;
    }
    const spawn = own.find((s) => !misfit(s.position, r, map) && !collides(s.position, r, disks));
    if (!spawn) return asV1(side, "no_cabe");
    put(w, spawn.position, spawn.heading, spawn.heading);
    adjustments.push({ botId: w.v.botId, reason, fallback: "map_spawn" });
  }
  return { poses: [...done.values()], disks, adjustments };
}

/** `null` si ningún bando trae formación: la batalla no lleva despliegue y es idéntica a la de la V1. */
export function resolveDeployment(map: DeployMap, sides: readonly DeploySide[]): ResolvedDeployment | null {
  if (sides.every((s) => !s.slots)) return null;
  let placed = sides.map((s) => placeSide(s, map));
  const clash = placed.some((a, i) => placed.slice(i + 1).some((b) => a.disks.some((d) => collides(d, d.r, b.disks))));
  if (clash) placed = sides.map((s) => asV1(s, s.slots ? "choque_entre_bandos" : null));
  const byBot = (a: { botId: string }, b: { botId: string }) => (a.botId < b.botId ? -1 : a.botId > b.botId ? 1 : 0);
  const body = {
    schema: 1 as const,
    poses: placed.flatMap((p) => p.poses).sort(byBot),
    adjustments: placed.flatMap((p) => p.adjustments).sort(byBot),
  };
  return { ...body, hash: hashOf(body) };
}
