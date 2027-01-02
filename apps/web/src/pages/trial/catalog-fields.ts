/** v2x:H · Los números de una ficha del catálogo de ensayo, con el nombre y la unidad que entiende quien los cambia. */
import type {
  ChassisDef,
  ComponentDef,
  PortableContainerDef,
  ResourceDef,
  TerrainDef,
  VehicleCatalog,
} from "../../../../../packages/vehicle-systems/catalog.js";
import { TICK_HZ } from "../../../../../packages/game-rules/constants.js";
import { MG_PER_KG, ML_PER_L } from "../../../../../packages/vehicle-systems/units.js";

export type Def = ChassisDef | ComponentDef | ResourceDef | PortableContainerDef | TerrainDef;
export const GROUPS = {
  chassis: "Chasis",
  components: "Piezas",
  resources: "Recursos",
  containers: "Bidones y cajas",
  terrains: "Terrenos",
};
export type Group = keyof typeof GROUPS;
const GROUP_KEYS = Object.keys(GROUPS) as Group[];

/** Una variante guardada antes de que hubiera terrenos no trae la lista. */
export const defsOf = (catalog: VehicleCatalog, group: Group): Def[] => catalog[group] ?? [];

export const refOf = (d: { id: string; version: number }) => `${d.id}@${d.version}`;
/** Nombre de una ficha; con su versión si otra ficha de la misma lista se llama igual. */
export const nameIn = (list: readonly Def[], d: Def) =>
  list.some((x) => x !== d && x.name === d.name) ? `${d.name} (${refOf(d)})` : d.name;

interface FieldSpec {
  /** Ruta dentro de la ficha. */
  path: string;
  label: string;
  unit: string;
  /** Lo guardado = lo que se enseña × `scale`. */
  scale?: number;
  /** Lo guardado es un entero. */
  int?: boolean;
}
const sec = { unit: "s", scale: TICK_HZ, int: true };
const litres = { unit: "L", scale: ML_PER_L, int: true };
const pct = { unit: "%", scale: 10, int: true };
const deg = { unit: "°", scale: Math.PI / 180 };
const level = { unit: "de 0 a 10" };

const FIELDS: FieldSpec[] = [
  { path: "massKg", label: "Masa", unit: "kg" },
  { path: "costCredits", label: "Coste", unit: "créditos" },
  { path: "hp", label: "Vida", unit: "puntos" },
  { path: "hullHp", label: "Vida del casco", unit: "puntos" },
  { path: "maxLoadKg", label: "Carga máxima de salida", unit: "kg" },
  { path: "structuralMaxMassKg", label: "Masa total máxima", unit: "kg" },
  { path: "maxSpeedMs", label: "Velocidad máxima", unit: "m/s" },
  { path: "accelerationMs2", label: "Aceleración", unit: "m/s²" },
  { path: "turnRateRads", label: "Giro del vehículo", ...deg, unit: "°/s" },
  { path: "ratedLoadKg", label: "Masa que mueve sin perder velocidad", unit: "kg" },
  { path: "fuelUse.unitsPerSecond", label: "Combustible a pleno rendimiento", unit: "ml/s", int: true },
  { path: "power.passiveEUs", label: "Energía que gasta siempre", unit: "EU/s" },
  { path: "power.perActionEU", label: "Energía por uso", unit: "EU" },
  { path: "generationEUs", label: "Energía que genera", unit: "EU/s" },
  { path: "capacityEU", label: "Energía que guarda", unit: "EU" },
  { path: "battery.maxChargeEUs", label: "Carga más rápida", unit: "EU/s" },
  { path: "battery.maxDischargeEUs", label: "Entrega más rápida", unit: "EU/s" },
  { path: "converter.efficiencyPermille", label: "Combustible que aprovecha", ...pct },
  { path: "converter.euPerUnit", label: "Energía del combustible", unit: "EU/ml" },
  { path: "rangeM", label: "Alcance", unit: "m" },
  { path: "errorM", label: "Error de posición", unit: "m" },
  { path: "damage", label: "Daño", unit: "puntos" },
  { path: "cooldownTicks", label: "Espera entre usos", ...sec },
  { path: "projectileSpeedMs", label: "Velocidad del proyectil", unit: "m/s" },
  { path: "damageMultiplier", label: "Daño de la munición", unit: "veces" },
  { path: "explosionRadiusM", label: "Radio de explosión", unit: "m" },
  { path: "reduction", label: "Daño que para", unit: "%", scale: 0.01 },
  { path: "mount.turretRateRads", label: "Giro de la montura", ...deg, unit: "°/s" },
  { path: "mount.turretArcRad", label: "Arco de la montura", ...deg },
  { path: "mount.maxLinked", label: "Piezas que lleva encima", unit: "piezas", int: true },
  { path: "container.capacityMl", label: "Capacidad", ...litres },
  { path: "carrier.capacityMl", label: "Volumen que admite", ...litres },
  { path: "carrier.maxMassKg", label: "Masa que admite", unit: "kg" },
  { path: "outerVolumeMl", label: "Volumen que ocupa por fuera", ...litres },
  { path: "handlingTicks", label: "Tiempo para cogerlo o dejarlo", ...sec },
  { path: "repairKit.unitsPerHp", label: "Repuestos por punto de vida", unit: "unidades", int: true },
  { path: "repairKit.ticksPerHp", label: "Tiempo por punto de vida", ...sec },
  { path: "repairKit.maxPerPartPermille", label: "Vida recuperable por pieza", ...pct },
  { path: "recoverablePermille", label: "Lo que se recupera de los restos", ...pct },
  { path: "handling.ticks", label: "Tiempo por cada vez", ...sec },
  { path: "penetration", label: "Blindaje que atraviesa", unit: "%", scale: 0.01 },
  { path: "fovRad", label: "Campo de visión", ...deg },
  { path: "signature.radar", label: "Firma: radar", ...level },
  { path: "signature.lidar", label: "Firma: lidar", ...level },
  { path: "signature.proximity", label: "Firma: de cerca", ...level },
  { path: "signature.acoustic", label: "Firma: ruido", ...level },
  { path: "signature.optical", label: "Firma: a la vista", ...level },
  { path: "signature.thermal", label: "Firma: calor", ...level },
  { path: "signature.emissions", label: "Firma: señales de radio", ...level },
  { path: "gripPermille", label: "Agarre", ...pct },
  { path: "dragPermille", label: "Frenada añadida", ...pct },
  { path: "fuelPermille", label: "Consumo respecto al suelo normal", ...pct },
  { path: "noisePermille", label: "Ruido respecto al suelo normal", ...pct },
];

/** Las cantidades de un recurso se guardan por unidad mínima y se enseñan por litro, disparo o pieza. */
const resourceFields = (r: ResourceDef): FieldSpec[] => [
  {
    path: "massMgPerUnit",
    label: "Masa",
    unit: `kg por ${r.displayUnit}`,
    scale: MG_PER_KG / r.unitsPerDisplay,
    int: true,
  },
  { path: "volumeMlPerUnit", label: "Volumen", unit: `L por ${r.displayUnit}`, scale: ML_PER_L / r.unitsPerDisplay },
  { path: "cost.credits", label: "Coste de un lote", unit: "créditos" },
  { path: "cost.units", label: "Tamaño del lote", unit: r.displayUnit, scale: r.unitsPerDisplay, int: true },
  {
    path: "handling.units",
    label: "Lo que se mueve cada vez",
    unit: r.displayUnit,
    scale: r.unitsPerDisplay,
    int: true,
  },
];

const read = (d: Def, path: string): unknown =>
  path.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], d);

export interface FieldValue extends FieldSpec {
  /** En la unidad que se enseña. */
  value: number;
}
const clean = (n: number) => Number(n.toPrecision(10));
/** Sin el ruido de pasar de radianes a grados. */
const shown = (raw: number, f: FieldSpec) => {
  const n = raw / (f.scale ?? 1);
  return f.scale === deg.scale ? Math.round(n * 100) / 100 : clean(n);
};

export function fieldsOf(d: Def): FieldValue[] {
  const specs = "unitsPerDisplay" in d ? [...resourceFields(d), ...FIELDS] : FIELDS;
  return specs.flatMap((f) => {
    const raw = read(d, f.path);
    return typeof raw === "number" ? [{ ...f, value: shown(raw, f) }] : [];
  });
}

/**
 * Copia del catálogo con un número cambiado. Volver a escribir el que enseñaba `original` deja el guardado tal cual: los
 * ángulos se enseñan redondeados. Un campo vacío es NaN: viaja como `null` y el servidor dice cuál falta.
 */
export function withField(
  catalog: VehicleCatalog,
  group: Group,
  ref: string,
  field: FieldSpec,
  value: number,
  original: VehicleCatalog = catalog,
): VehicleCatalog {
  const next = structuredClone(catalog);
  const def = defsOf(next, group).find((d) => refOf(d) === ref)!;
  const keys = field.path.split(".");
  const last = keys.pop()!;
  const raw = value * (field.scale ?? 1);
  const target = keys.reduce<any>((v, k) => v[k], def);
  const kept = read(
    defsOf(original, group).find((d) => refOf(d) === ref)!,
    field.path,
  );
  if (typeof kept === "number" && shown(kept, field) === value) target[last] = kept;
  else target[last] = field.int ? Math.round(raw) : clean(raw);
  return next;
}

export interface Difference {
  group: Group;
  ref: string;
  name: string;
  /** Vacío = la ficha entera está en un solo lado. */
  label: string;
  unit: string;
  a: number | string;
  b: number | string;
}

/** El mismo texto para el mismo contenido: la base de datos devuelve las claves en otro orden. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : v !== null && typeof v === "object"
      ? Object.entries(v)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([k, x]) => [k, sorted(x)])
      : v;
const textOf = (v: unknown) => JSON.stringify(sorted(v));

/** Qué cambia de un catálogo a otro, ficha a ficha. Lo que no se puede nombrar también se dice. */
export function differences(a: VehicleCatalog, b: VehicleCatalog): Difference[] {
  const out: Difference[] = [];
  for (const group of GROUP_KEYS) {
    const [left, right] = [defsOf(a, group), defsOf(b, group)];
    for (const ref of new Set([...left, ...right].map(refOf))) {
      const [x, y] = [left.find((d) => refOf(d) === ref), right.find((d) => refOf(d) === ref)];
      const row = { group, ref, name: (y ?? x)!.name };
      if (!x || !y) {
        out.push({ ...row, label: "", unit: "", a: x ? "está" : "no está", b: y ? "está" : "no está" });
        continue;
      }
      if (textOf(x) === textOf(y)) continue;
      const before = new Map(fieldsOf(x).map((f) => [f.path, f]));
      const changed = fieldsOf(y).filter((f) => read(x, f.path) !== read(y, f.path));
      for (const f of changed) {
        out.push({ ...row, label: f.label, unit: f.unit, a: before.get(f.path)?.value ?? "—", b: f.value });
      }
      const rest = (d: Def) => {
        const copy = structuredClone(d);
        for (const f of [...fieldsOf(x), ...fieldsOf(y)]) {
          const keys = f.path.split(".");
          const last = keys.pop()!;
          const target = keys.reduce<any>((v, k) => v?.[k], copy);
          if (target) delete target[last];
        }
        return textOf(copy);
      };
      if (rest(x) !== rest(y)) out.push({ ...row, label: "Otros datos", unit: "", a: "—", b: "distintos" });
    }
  }
  return out;
}
