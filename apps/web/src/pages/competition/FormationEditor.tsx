/**
 * Editor de formaciones de salida. Se dibuja visto desde el bando propio: arriba está el rival.
 *
 * Todo lo que se hace arrastrando se puede hacer con el teclado (flechas y Q/E/Z/C sobre un puesto) o escribiendo los
 * números. Sólo prepara la posición inicial: aquí no hay rutas ni órdenes.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Formation, FormationSlot } from "../../../../../packages/competition/contracts.js";
import {
  CHASSIS_RADIUS_M,
  DEPLOY_ZONE_RADIUS_M,
  deployZone,
  MAX_FORMATION_NAME,
  MAX_FORMATION_SLOTS,
  normalizeAngle,
  presetSlots,
  validateFormation,
  validateOnMap,
  type ChassisSize,
  type DeployMap,
  type FormationProblem,
} from "../../../../../packages/competition/formation.js";

export type FormationDraft = Pick<Formation, "name" | "shape" | "slots" | "map">;
export interface KnownMap {
  mapId: string;
  mapVersion: number;
  name: string;
}

const SHAPES = { line: "Línea", column: "Columna", wedge: "Cuña", custom: "Personalizada" } as const;
const SIZES: Record<ChassisSize, string> = { light: "Ligero", medium: "Medio", heavy: "Pesado" };
const DEG = 180 / Math.PI;
/** Medio lado del dibujo, en metros: la zona y un margen para los tiradores. */
const VIEW_M = DEPLOY_ZONE_RADIUS_M + 3;
const TURN = 15 / DEG;
/** Radio de la zona que se puede tocar de cada tirador: en un móvil de 320 px son 24 px de ancho. */
const TOUCH_M = 1.15;
const round2 = (n: number) => Math.round(n * 100) / 100 + 0;

/** Un puesto nunca sale de la zona: si se arrastra fuera, se queda en el borde. */
function intoZone(forward: number, right: number) {
  const d = Math.hypot(forward, right);
  const k = d > DEPLOY_ZONE_RADIUS_M ? (DEPLOY_ZONE_RADIUS_M - 0.01) / d : 1;
  return { forward: round2(forward * k), right: round2(right * k) };
}

function describeSlot(s: FormationSlot): string {
  const f =
    s.forward === 0 ? "a la altura del centro" : `${Math.abs(s.forward)} m ${s.forward > 0 ? "delante" : "detrás"}`;
  const r = s.right === 0 ? "sin desviarse" : `${Math.abs(s.right)} m a la ${s.right > 0 ? "derecha" : "izquierda"}`;
  const deg = (a: number) => Math.round(a * DEG);
  return `Puesto ${s.slot}: ${f}, ${r}; chasis a ${deg(s.heading)}°, torreta a ${deg(s.turretHeading)}°`;
}

type Drag = { slot: number; what: "move" | "heading" | "turretHeading"; df: number; dr: number };

export function FormationEditor(props: {
  initial: FormationDraft;
  maps: KnownMap[];
  /** Contenido del mapa elegido. */
  loadArena(mapId: string, mapVersion: number): Promise<DeployMap>;
  saving?: boolean;
  onSave(f: FormationDraft): void;
  onCancel(): void;
}) {
  const [f, setF] = useState<FormationDraft>(props.initial);
  const [sizes, setSizes] = useState<Record<number, ChassisSize>>({});
  const [selected, setSelected] = useState(1);
  const [group, setGroup] = useState("");
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag | null>(null);
  const uid = useId();

  const sizeOf = (slot: number): ChassisSize => sizes[slot] ?? "medium";
  const radii = useMemo(
    () => Object.fromEntries(f.slots.map((s) => [s.slot, CHASSIS_RADIUS_M[sizes[s.slot] ?? "medium"]])),
    [f.slots, sizes],
  );
  const mapKey = f.map ? `${f.map.mapId}@${f.map.mapVersion}` : "";
  const [loaded, setLoaded] = useState<{ key: string; arena: DeployMap | null } | null>(null);
  const arena = loaded?.key === mapKey ? loaded.arena : null;
  const loadArena = props.loadArena;
  useEffect(() => {
    if (!f.map) return;
    let alive = true;
    loadArena(f.map.mapId, f.map.mapVersion).then(
      (a) => alive && setLoaded({ key: mapKey, arena: a }),
      () => alive && setLoaded({ key: mapKey, arena: null }),
    );
    return () => {
      alive = false;
    };
  }, [mapKey, loadArena]); // eslint-disable-line react-hooks/exhaustive-deps
  const groups = useMemo(() => (arena ? [...new Set(arena.spawns.map((s) => s.team))] : []), [arena]);
  const shownGroup = groups.includes(group) ? group : (groups[0] ?? "");

  const problems: FormationProblem[] = useMemo(() => {
    const out = validateFormation(f, radii);
    if (!arena || out.some((p) => p.code === "slots" || p.code === "not_finite")) return out;
    for (const g of groups)
      for (const p of validateOnMap(f.slots, arena, g, radii))
        out.push({ ...p, severity: "warning", message: `${p.message} (salida ${g}); se ajustará al salir` });
    return out;
  }, [f, radii, arena, groups]);
  const errors = problems.filter((p) => p.severity === "error");
  const flagged = new Set(problems.flatMap((p) => p.slots));

  const edit = (slot: number, patch: Partial<FormationSlot>) =>
    setF((cur) => ({
      ...cur,
      shape: "custom",
      slots: cur.slots.map((s) => (s.slot === slot ? { ...s, ...patch } : s)),
    }));
  const count = (n: number) =>
    setF((cur) => {
      if (cur.shape !== "custom") return { ...cur, slots: presetSlots(cur.shape, n) };
      const base = presetSlots("line", n);
      return { ...cur, slots: base.map((s, i) => cur.slots[i] ?? s) };
    });
  const applyShape = (shape: "line" | "column" | "wedge") =>
    setF((cur) => ({ ...cur, shape, slots: presetSlots(shape, cur.slots.length) }));

  /** Píxeles de pantalla → metros de la formación. */
  const toFormation = (e: React.PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    const k = (2 * VIEW_M) / (r.width || 1);
    return { right: (e.clientX - r.left) * k - VIEW_M, forward: VIEW_M - (e.clientY - r.top) * k };
  };
  const grab = (e: React.PointerEvent, s: FormationSlot, what: Drag["what"]) => {
    e.preventDefault();
    e.stopPropagation();
    const p = toFormation(e);
    drag.current = { slot: s.slot, what, df: s.forward - p.forward, dr: s.right - p.right };
    setSelected(s.slot);
    (e.currentTarget as Element).closest<SVGGElement>("[data-slot]")?.focus();
    svg.current?.setPointerCapture?.(e.pointerId);
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = toFormation(e);
    if (d.what === "move") edit(d.slot, intoZone(p.forward + d.df, p.right + d.dr));
    else {
      const s = f.slots.find((x) => x.slot === d.slot)!;
      edit(d.slot, {
        [d.what]: Math.round((Math.atan2(p.right - s.right, p.forward - s.forward) * DEG) / 5) * (5 / DEG),
      });
    }
  };
  const onKey = (e: React.KeyboardEvent, s: FormationSlot) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const step = e.shiftKey ? 0.1 : 0.5;
    const go = (df: number, dr: number) => edit(s.slot, intoZone(s.forward + df, s.right + dr));
    const turn = (k: "heading" | "turretHeading", by: number) => edit(s.slot, { [k]: normalizeAngle(s[k] + by) });
    const actions: Record<string, () => void> = {
      ArrowUp: () => go(step, 0),
      ArrowDown: () => go(-step, 0),
      ArrowLeft: () => go(0, -step),
      ArrowRight: () => go(0, step),
      q: () => turn("heading", -TURN),
      e: () => turn("heading", TURN),
      z: () => turn("turretHeading", -TURN),
      c: () => turn("turretHeading", TURN),
    };
    const act = actions[e.key] ?? actions[e.key.toLowerCase()];
    if (!act) return;
    e.preventDefault();
    act();
  };

  const zone =
    arena &&
    deployZone(
      arena.spawns.filter((s) => s.team === shownGroup),
      arena.spawns.filter((s) => s.team !== shownGroup),
    );
  const current = f.slots.find((s) => s.slot === selected) ?? f.slots[0];
  const num = (label: string, value: number, on: (n: number) => void, step: number, max: number) => (
    <label style={{ display: "inline-flex", flexDirection: "column", flex: "1 1 120px" }}>
      {label}
      <input
        type="number"
        step={step}
        min={-max}
        max={max}
        value={value}
        onChange={(e) => e.target.value !== "" && Number.isFinite(Number(e.target.value)) && on(Number(e.target.value))}
      />
    </label>
  );

  return (
    <section aria-label="Editor de formación">
      <div style={{ display: "flex", flexWrap: "wrap", gap: "0.8rem", alignItems: "end" }}>
        <label>
          Nombre{" "}
          <input
            value={f.name}
            maxLength={MAX_FORMATION_NAME}
            onChange={(e) => setF((cur) => ({ ...cur, name: e.target.value }))}
          />
        </label>
        <label>
          Número de bots{" "}
          <select value={f.slots.length} onChange={(e) => count(Number(e.target.value))}>
            {Array.from({ length: MAX_FORMATION_SLOTS }, (_, i) => (
              <option key={i + 1}>{i + 1}</option>
            ))}
          </select>
        </label>
        <div role="group" aria-label="Tipo de formación">
          {(["line", "column", "wedge"] as const).map((k) => (
            <button key={k} type="button" aria-pressed={f.shape === k} onClick={() => applyShape(k)}>
              {SHAPES[k]}
            </button>
          ))}{" "}
          <span data-testid="formation-shape">{SHAPES[f.shape]}</span>
        </div>
        <label>
          Mapa{" "}
          <select
            value={mapKey}
            onChange={(e) => {
              const m = props.maps.find((x) => `${x.mapId}@${x.mapVersion}` === e.target.value);
              setF((cur) => ({ ...cur, map: m ? { mapId: m.mapId, mapVersion: m.mapVersion } : null }));
            }}
          >
            <option value="">Cualquiera (también mapas secretos)</option>
            {f.map && !props.maps.some((m) => `${m.mapId}@${m.mapVersion}` === mapKey) && (
              <option value={mapKey}>
                {f.map.mapId} v{f.map.mapVersion} (no está en la lista)
              </option>
            )}
            {props.maps.map((m) => (
              <option key={`${m.mapId}@${m.mapVersion}`} value={`${m.mapId}@${m.mapVersion}`}>
                {m.name} v{m.mapVersion}
              </option>
            ))}
          </select>
        </label>
        {groups.length > 1 && (
          <label>
            Ver desde la salida{" "}
            <select value={shownGroup} onChange={(e) => setGroup(e.target.value)}>
              {groups.map((g) => (
                <option key={g}>{g}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {loaded?.key === mapKey && !arena && (
        <p className="warn">No se ha podido cargar el mapa: se comprueba sólo la formación.</p>
      )}
      <p id={`${uid}-help`}>
        Arriba está el rival. Arrastra cada puesto para moverlo, el punto blanco para girar el chasis y el naranja para
        girar la torreta. Con el teclado: flechas para mover (con Mayúsculas, más despacio), Q y E para el chasis, Z y C
        para la torreta.
      </p>
      <svg
        ref={svg}
        role="group"
        aria-label="Zona de salida"
        aria-describedby={`${uid}-help`}
        viewBox={`${-VIEW_M} ${-VIEW_M} ${2 * VIEW_M} ${2 * VIEW_M}`}
        style={{
          width: "min(100%, 560px)",
          aspectRatio: "1",
          display: "block",
          background: "#0b0f0c",
          touchAction: "none",
        }}
        onPointerMove={move}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
      >
        {arena && zone && (
          <g
            data-testid="formation-map"
            transform={`rotate(${-90 - zone.forward * DEG}) translate(${-zone.anchor.x} ${-zone.anchor.y})`}
            pointerEvents="none"
          >
            <rect width={arena.widthM} height={arena.heightM} fill="#1c2620" />
            {([...arena.walls, ...arena.destructibles] as DeployMap["walls"]).map((b, i) => (
              <rect
                key={i}
                x={b.position.x - b.halfW}
                y={b.position.y - b.halfH}
                width={2 * b.halfW}
                height={2 * b.halfH}
                fill={i < arena.walls.length ? "#77818c" : "#8a6a3b"}
                transform={b.rotation ? `rotate(${b.rotation * DEG} ${b.position.x} ${b.position.y})` : undefined}
              />
            ))}
          </g>
        )}
        <g pointerEvents="none" stroke="#7fb4ff" strokeWidth={0.08} fill="none">
          <circle r={zone ? zone.radiusM : DEPLOY_ZONE_RADIUS_M} strokeDasharray="0.5 0.3" />
          <path
            d={`M0 ${DEPLOY_ZONE_RADIUS_M} V${-DEPLOY_ZONE_RADIUS_M} M-0.6 -11.2 L0 -12 L0.6 -11.2`}
            opacity={0.5}
          />
        </g>
        {f.slots.map((s) => {
          const r = CHASSIS_RADIUS_M[sizeOf(s.slot)];
          const handle = (a: number, d: number) => ({ cx: Math.sin(a) * d, cy: -Math.cos(a) * d });
          const hull = handle(s.heading, r);
          const gun = handle(s.turretHeading, r + 1.3);
          // Más adentro que el punto que se ve, para no pisar el tirador de la torreta.
          const hullTouch = handle(s.heading, r - 0.4);
          const on = s.slot === current.slot;
          return (
            <g
              key={s.slot}
              data-slot={s.slot}
              role="button"
              tabIndex={0}
              aria-pressed={on}
              aria-label={describeSlot(s)}
              transform={`translate(${s.right} ${-s.forward})`}
              onFocus={() => setSelected(s.slot)}
              onKeyDown={(e) => onKey(e, s)}
              onPointerDown={(e) => grab(e, s, "move")}
              style={{ cursor: "grab" }}
            >
              <circle
                r={r}
                fill={flagged.has(s.slot) ? "#7a3b1d" : "#23406b"}
                stroke={on ? "#fff" : "#7fb4ff"}
                strokeWidth={on ? 0.2 : 0.1}
              />
              <line x2={gun.cx} y2={gun.cy} stroke="#f5a623" strokeWidth={0.25} />
              <text textAnchor="middle" dy="0.35em" fontSize={1.2} fill="#fff" pointerEvents="none">
                {s.slot}
              </text>
              <circle
                {...hull}
                r={0.4}
                fill="#fff"
                data-handle="heading"
                onPointerDown={(e) => grab(e, s, "heading")}
              />
              <circle
                {...gun}
                r={0.55}
                fill="#f5a623"
                data-handle="turret"
                onPointerDown={(e) => grab(e, s, "turretHeading")}
              />
              {/* Sólo en el puesto elegido: en los demás taparían al vecino. */}
              {on && (
                <>
                  <circle
                    {...gun}
                    r={TOUCH_M}
                    fill="transparent"
                    data-touch="turret"
                    onPointerDown={(e) => grab(e, s, "turretHeading")}
                  />
                  <circle
                    {...hullTouch}
                    r={TOUCH_M}
                    fill="transparent"
                    data-touch="heading"
                    onPointerDown={(e) => grab(e, s, "heading")}
                  />
                </>
              )}
            </g>
          );
        })}
      </svg>
      <fieldset>
        <legend>Puesto {current.slot}</legend>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.6rem" }}>
          <label style={{ display: "inline-flex", flexDirection: "column", flex: "1 1 120px" }}>
            Puesto que se edita
            <select value={current.slot} onChange={(e) => setSelected(Number(e.target.value))}>
              {f.slots.map((s) => (
                <option key={s.slot}>{s.slot}</option>
              ))}
            </select>
          </label>
          {num("Adelante (m)", current.forward, (n) => edit(current.slot, intoZone(n, current.right)), 0.5, 12)}
          {num("Derecha (m)", current.right, (n) => edit(current.slot, intoZone(current.forward, n)), 0.5, 12)}
          {num(
            "Giro del chasis (°)",
            Math.round(current.heading * DEG),
            (n) => edit(current.slot, { heading: normalizeAngle(n / DEG) }),
            5,
            180,
          )}
          {num(
            "Giro de la torreta (°)",
            Math.round(current.turretHeading * DEG),
            (n) => edit(current.slot, { turretHeading: normalizeAngle(n / DEG) }),
            5,
            180,
          )}
          <label style={{ display: "inline-flex", flexDirection: "column", flex: "1 1 120px" }}>
            Chasis para comprobar
            <select
              value={sizeOf(current.slot)}
              onChange={(e) => setSizes((cur) => ({ ...cur, [current.slot]: e.target.value as ChassisSize }))}
            >
              {(Object.keys(SIZES) as ChassisSize[]).map((k) => (
                <option key={k} value={k}>
                  {SIZES[k]} ({String(CHASSIS_RADIUS_M[k] * 2).replace(".", ",")} m)
                </option>
              ))}
            </select>
          </label>
        </div>
        <small>El tamaño del chasis sólo sirve para comprobar si caben: no se guarda con la formación.</small>
      </fieldset>
      <div aria-live="polite" data-testid="formation-problems">
        {problems.length === 0 ? (
          <p className="ok">La formación cabe sin problemas.</p>
        ) : (
          <ul>
            {problems.map((p, i) => (
              <li key={i} className={p.severity === "error" ? "error" : "warn"}>
                {p.severity === "error" ? "Error" : "Aviso"}: {p.message}
              </li>
            ))}
          </ul>
        )}
      </div>
      <button type="button" disabled={errors.length > 0 || props.saving} onClick={() => props.onSave(f)}>
        {props.saving ? "Guardando…" : "Guardar formación"}
      </button>{" "}
      <button type="button" onClick={props.onCancel}>
        Cancelar
      </button>
    </section>
  );
}
