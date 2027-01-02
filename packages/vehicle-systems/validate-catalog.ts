/**
 * Bloques 26 y 27 · Coherencia de un catálogo entero. Dueño: equipo H. Función pura que nunca lanza.
 *
 * Es la puerta de todo lo demás: con un catálogo que pasa por aquí, las cuentas de masa, volumen, energía y coste son
 * exactas y no se pueden esquivar. No juzga el equilibrio: eso es de quien aprueba el catálogo.
 */
import {
  RESOURCE_FAMILIES,
  VEHICLE_ZONES,
  type ChassisDef,
  type ComponentDef,
  type ContainerSpec,
  type ResourceFamily,
  type VehicleCatalog,
} from "./catalog.js";
import { HEAT_MAX_MILLI, PRIORITY_MAX } from "./tick.js";
import { INSTANCE_ID_PATTERN, isUnits } from "./units.js";

export const CATALOG_ISSUE_CODES = [
  "malformed",
  "invalid_ref",
  "duplicate_ref",
  "unknown_ref",
  "invalid_number",
  "inconsistent",
  "free_energy",
] as const;

export interface CatalogIssue {
  code: (typeof CATALOG_ISSUE_CODES)[number];
  /** Ficha afectada (`base@version`) y su campo. */
  ref: string;
  field: string;
  message: string;
}

const ID_PATTERN = /^[a-z]+\.[a-z0-9_]+$/;
/** El catálogo actual escribe la vuelta completa como 6.2832, algo más que 2π. */
const FULL_TURN_RAD = 6.2832;
/** Bloques que sólo existen en un catálogo `systems`. */
const SYSTEMS_BLOCKS = [
  "container",
  "carrier",
  "mount",
  "repairKit",
  "battery",
  "converter",
  "heat",
  "fuelUse",
] as const satisfies readonly (keyof ComponentDef)[];

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const positive = (v: unknown) => isNumber(v) && v > 0;
const notNegative = (v: unknown) => isNumber(v) && v >= 0;
const positiveInt = (v: unknown) => isUnits(v) && v > 0;
const permille = (v: unknown) => positiveInt(v) && (v as number) <= 1000;
const isArc = (v: unknown) => isNumber(v) && v > 0 && v <= FULL_TURN_RAD;
/** El tick trabaja en milésimas: lo que no cabe en ellas no se puede simular exacto. */
const isMilli = (v: unknown) =>
  notNegative(v) && Math.abs((v as number) * 1000 - Math.round((v as number) * 1000)) < 1e-6;

type Add = (code: CatalogIssue["code"], field: string, why: string) => void;
type Need = (ok: boolean, field: string, why: string) => void;

/** Lista vacía = coherente. */
export function validateCatalog(catalog: VehicleCatalog): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  try {
    check(catalog, issues);
  } catch {
    // Falta una parte entera de una ficha o no es del tipo esperado.
    issues.push({ code: "malformed", ref: "", field: "", message: "falta una parte del catálogo" });
  }
  return issues;
}

function check(c: VehicleCatalog, issues: CatalogIssue[]): void {
  let ref = "";
  const add: Add = (code, field, why) =>
    issues.push({ code, ref, field, message: `${ref || "catálogo"} · ${field}: ${why}` });
  const need: Need = (ok, field, why) => {
    if (!ok) add("invalid_number", field, why);
  };

  if (typeof c.version !== "string" || c.version === "") add("malformed", "version", "falta la versión");
  if (c.profile !== "trial" && c.profile !== "official") add("malformed", "profile", "perfil desconocido");
  if (c.model !== "classic" && c.model !== "systems") add("malformed", "model", "modelo desconocido");

  const seen = new Set<string>();
  const enter = (d: { id: string; version: number }) => {
    ref = `${d.id}@${d.version}`;
    if (!ID_PATTERN.test(d.id) || !positiveInt(d.version))
      add("invalid_ref", "id", "identificador o versión no válidos");
    if (seen.has(ref)) add("duplicate_ref", "id", "ficha repetida");
    seen.add(ref);
  };
  const massAndCost = (d: { massKg: number; costCredits: number }) => {
    need(notNegative(d.massKg), "massKg", "debe ser ≥ 0");
    need(isUnits(d.costCredits), "costCredits", "debe ser un entero ≥ 0");
  };

  const familyOf = new Map<string, ResourceFamily>(c.resources.map((r) => [r.id, r.family]));
  const containerIds = new Set(c.containers.map((x) => x.id));
  const ammoRefs = new Set(c.components.filter((d) => d.category === "ammo").map((d) => `${d.id}@${d.version}`));
  const box = (spec: ContainerSpec) => {
    need(positiveInt(spec.capacityMl), "container.capacityMl", "debe ser un entero > 0");
    for (const id of spec.acceptsResources) {
      if (!familyOf.has(id)) add("unknown_ref", "container.acceptsResources", `no existe ${id}`);
    }
  };

  for (const r of c.resources) {
    enter(r);
    if (!RESOURCE_FAMILIES.includes(r.family)) add("malformed", "family", "familia desconocida");
    need(positiveInt(r.massMgPerUnit), "massMgPerUnit", "debe ser un entero > 0");
    need(positiveInt(r.volumeMlPerUnit), "volumeMlPerUnit", "debe ser un entero > 0");
    need(positiveInt(r.unitsPerDisplay), "unitsPerDisplay", "debe ser un entero > 0");
    need(positiveInt(r.cost.units) && isUnits(r.cost.credits), "cost", "lote entero > 0 y créditos enteros ≥ 0");
    need(positiveInt(r.handling.units) && positiveInt(r.handling.ticks), "handling", "enteros > 0");
    need(isUnits(r.recoverablePermille) && r.recoverablePermille <= 1000, "recoverablePermille", "de 0 a 1000");
    if ((r.family === "ammo") !== (r.ammoRef !== undefined)) {
      add("inconsistent", "ammoRef", "lo lleva la munición y sólo la munición");
    } else if (r.ammoRef !== undefined && !ammoRefs.has(r.ammoRef)) {
      add("unknown_ref", "ammoRef", `no existe la munición ${r.ammoRef}`);
    }
  }

  for (const p of c.containers) {
    enter(p);
    massAndCost(p);
    need(positive(p.hp), "hp", "debe ser > 0");
    need(positiveInt(p.outerVolumeMl), "outerVolumeMl", "debe ser un entero > 0");
    need(positiveInt(p.handlingTicks), "handlingTicks", "debe ser un entero > 0");
    box(p.container);
    if (p.outerVolumeMl < p.container.capacityMl) add("inconsistent", "outerVolumeMl", "ocupa menos de lo que le cabe");
  }

  for (const d of c.components) {
    enter(d);
    massAndCost(d);
    need(positive(d.hp), "hp", "debe ser > 0");
    if (c.model === "classic") {
      const block = SYSTEMS_BLOCKS.find((k) => d[k] !== undefined);
      if (block) add("inconsistent", block, "un catálogo clásico no lleva bloques nuevos");
      continue;
    }
    if (d.container) box(d.container);
    for (const id of d.carrier?.acceptsContainers ?? []) {
      if (!containerIds.has(id)) add("unknown_ref", "carrier.acceptsContainers", `no existe ${id}`);
    }
    checkComponent(d, familyOf, add, need);
  }

  for (const d of c.chassis) {
    enter(d);
    massAndCost(d);
    checkChassis(d, add, need);
  }
}

function checkComponent(d: ComponentDef, familyOf: ReadonlyMap<string, ResourceFamily>, add: Add, need: Need): void {
  const { carrier, mount, repairKit: kit, battery, converter, heat, fuelUse } = d;
  if (carrier) {
    need(positive(carrier.maxMassKg), "carrier.maxMassKg", "debe ser > 0");
    need(positiveInt(carrier.capacityMl), "carrier.capacityMl", "debe ser un entero > 0");
    if (carrier.exposure !== "internal" && carrier.exposure !== "external") {
      add("malformed", "carrier.exposure", "interior o exterior");
    }
  }
  if (mount) {
    need(positive(mount.turretRateRads), "mount.turretRateRads", "debe ser > 0");
    need(isArc(mount.turretArcRad), "mount.turretArcRad", "más de 0 y hasta una vuelta");
    need(positiveInt(mount.maxLinked), "mount.maxLinked", "debe ser un entero > 0");
  }
  if (kit) {
    need(positiveInt(kit.unitsPerHp), "repairKit.unitsPerHp", "debe ser un entero > 0");
    need(positiveInt(kit.ticksPerHp), "repairKit.ticksPerHp", "debe ser un entero > 0");
    need(permille(kit.maxPerPartPermille), "repairKit.maxPerPartPermille", "de 1 a 1000");
    if (familyOf.get(kit.resource) !== "repair") add("unknown_ref", "repairKit.resource", "no es un suministro");
  }
  if (fuelUse) {
    need(positiveInt(fuelUse.unitsPerSecond), "fuelUse.unitsPerSecond", "debe ser un entero > 0");
    if (familyOf.get(fuelUse.resource) !== "fuel") add("unknown_ref", "fuelUse.resource", "no es un combustible");
  }

  // ── energía
  const passive = d.power?.passiveEUs ?? 0;
  const min = d.power?.minEUs;
  const priority = d.power?.priority ?? 0;
  need(isMilli(passive), "power.passiveEUs", "≥ 0 y con tres decimales como mucho");
  need(
    min === undefined || (isMilli(min) && min <= passive),
    "power.minEUs",
    "entre 0 y el consumo, con tres decimales como mucho",
  );
  need(isUnits(priority) && priority <= PRIORITY_MAX, "power.priority", `entero de 0 a ${PRIORITY_MAX}`);
  const makes = d.generationEUs ?? 0;
  const stores = d.capacityEU ?? 0;
  need(isMilli(makes), "generationEUs", "≥ 0 y con tres decimales como mucho");
  need(isMilli(stores), "capacityEU", "≥ 0 y con tres decimales como mucho");
  if (makes > 0 && !converter) add("free_energy", "generationEUs", "toda generación gasta combustible");
  if (converter) {
    if (!(makes > 0)) add("inconsistent", "converter", "falta cuánto genera (generationEUs)");
    // Más de 1000 milésimas sería energía gratuita.
    need(permille(converter.efficiencyPermille), "converter.efficiencyPermille", "de 1 a 1000");
    need(positive(converter.euPerUnit) && isMilli(converter.euPerUnit), "converter.euPerUnit", "> 0, tres decimales");
    if (converter.source !== "fuel" || familyOf.get(converter.resource) !== "fuel") {
      add("unknown_ref", "converter.resource", "no es un combustible");
    }
  }
  if (stores > 0 !== (battery !== undefined)) add("inconsistent", "battery", "capacidad y carga/descarga van juntas");
  if (battery) {
    need(isMilli(battery.maxChargeEUs) && isMilli(battery.maxDischargeEUs), "battery", "≥ 0, tres decimales");
  }
  if (heat) {
    const upTo = (v: number, lo: number, hi: number) => isUnits(v) && v >= lo && v <= hi;
    need(
      upTo(heat.milliPerEU, 0, HEAT_MAX_MILLI) &&
        upTo(heat.coolMilliPerTick, 1, HEAT_MAX_MILLI) &&
        upTo(heat.shutdownMilli, 1, HEAT_MAX_MILLI) &&
        upTo(heat.restartMilli, 0, heat.shutdownMilli - 1),
      "heat",
      "enteros en rango, con la vuelta al servicio por debajo de la desconexión",
    );
  }
}

function checkChassis(d: ChassisDef, add: Add, need: Need): void {
  need(positive(d.hullHp), "hullHp", "debe ser > 0");
  need(positive(d.radiusM), "radiusM", "debe ser > 0");
  need(d.maxLoadKg === undefined || notNegative(d.maxLoadKg), "maxLoadKg", "debe ser ≥ 0");
  need(positive(d.structuralMaxMassKg), "structuralMaxMassKg", "falta o no es > 0");
  if (d.structuralMaxMassKg < d.massKg) add("inconsistent", "structuralMaxMassKg", "el chasis vacío ya lo supera");

  const slots = new Set<string>();
  for (const s of d.slots) {
    const at = `slots.${s.id}`;
    if (!INSTANCE_ID_PATTERN.test(s.id)) add("invalid_ref", at, "nombre de ranura no válido");
    if (slots.has(s.id)) add("duplicate_ref", at, "ranura repetida");
    slots.add(s.id);
    if (!VEHICLE_ZONES.includes(s.zone)) add("malformed", `${at}.zone`, "zona desconocida");
    if (s.exposure !== "internal" && s.exposure !== "external") {
      add("malformed", `${at}.exposure`, "interior o exterior");
    }
    need(isNumber(s.positionM.x) && isNumber(s.positionM.y), `${at}.positionM`, "dos números");
    need(isNumber(s.facingRad), `${at}.facingRad`, "un número");
    if (s.mount) {
      need(
        positive(s.mount.turretRateRads) && isArc(s.mount.turretArcRad),
        `${at}.mount`,
        "giro > 0, hasta una vuelta",
      );
    }
  }

  const zones = new Set<string>();
  for (const z of d.zones) {
    const at = `zones.${z.zone}`;
    if (!VEHICLE_ZONES.includes(z.zone)) add("malformed", at, "zona desconocida");
    if (zones.has(z.zone)) add("duplicate_ref", at, "zona repetida");
    zones.add(z.zone);
    need(isNumber(z.centerM.x) && isNumber(z.centerM.y), `${at}.centerM`, "dos números");
    if (!z.externalLoad) continue;
    need(positive(z.externalLoad.maxMassKg), `${at}.maxMassKg`, "debe ser > 0");
    need(positiveInt(z.externalLoad.maxVolumeMl), `${at}.maxVolumeMl`, "debe ser un entero > 0");
    for (const o of z.externalLoad.obstructions) {
      if (!slots.has(o.slot)) add("unknown_ref", `${at}.obstructions`, `no existe la ranura ${o.slot}`);
      if (o.kind === "limits_arc") need(isArc(o.arcRad), `${at}.obstructions`, "arco de más de 0 y hasta una vuelta");
    }
  }
}
