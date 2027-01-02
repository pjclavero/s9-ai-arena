/**
 * Bloques 26 y 27 · Cuentas y legalidad de una configuración de vehículo. Dueño: equipo H. Funciones puras.
 *
 * Ranuras, tamaños, duplicados, energía, tope por pieza y compatibilidad arma-munición son las reglas que YA aplica
 * module-catalog/validator; aquí sólo se añade lo que ese validador no conoce.
 */
import {
  findModule,
  splitVersioned,
  type LoadoutInput,
  type ModuleCategory,
  type ModuleDefinition,
} from "../module-catalog/types.js";
import { TICK_HZ } from "../game-rules/constants.js";
import { validateAmmo, validateLoadout, type Violation } from "../module-catalog/validator/index.js";
import {
  contentMassMg,
  contentVolumeMl,
  DRIVE_ROLES,
  VEHICLE_ZONES,
  type ChassisDef,
  type ComponentDef,
  type ContainerSpec,
  type PortableContainerDef,
  type ResourceDef,
  type VehicleCatalog,
  type VehicleConfig,
  type VehicleModuleEntry,
  type VehicleSlotDef,
  type VehicleZone,
} from "./catalog.js";
import { configShapeIssues } from "./shape.js";
import { INSTANCE_ID_PATTERN, isUnits, kgToMg, mgToKg, type InstanceId, type VersionedRef } from "./units.js";
import { validateCatalog } from "./validate-catalog.js";

/** Códigos ESTABLES propios. Los de `Violation` se reutilizan con el mismo significado. */
export const VEHICLE_ISSUE_CODES = [
  "catalog_invalid",
  "malformed_config",
  "catalog_version_mismatch",
  "trial_catalog_forbidden",
  "chassis_identity_changed",
  "invalid_instance",
  "duplicate_instance",
  "invalid_units",
  "unknown_resource",
  "unknown_container",
  "container_incompatible",
  "volume_exceeded",
  "carrier_mass_exceeded",
  "zone_not_allowed",
  "zone_mass_exceeded",
  "structural_mass_exceeded",
  "mount_link_invalid",
  "ammo_counted_twice",
  "ammo_not_applicable",
  "weapon_underpowered",
  "drive_incomplete",
] as const;
export type VehicleIssueCode = (typeof VEHICLE_ISSUE_CODES)[number] | Violation["code"];

export interface VehicleIssue {
  code: VehicleIssueCode;
  message: string;
  instanceId?: InstanceId;
  slot?: string;
}

// ─────────────────────────────────────── Catálogo ───────────────────────────────────────────────

/** El catálogo nuevo en la forma que ya entienden `validateLoadout` y `resolveVehicle`. */
export const moduleDefinitionsOf = (c: VehicleCatalog): ModuleDefinition[] =>
  [...c.chassis, ...c.components] as unknown as ModuleDefinition[];

const findRef = <T extends { id: string; version: number }>(list: readonly T[], ref: VersionedRef): T | undefined => {
  const { base, version } = splitVersioned(ref);
  return list.find((d) => d.id === base && d.version === version);
};
export const findChassis = (c: VehicleCatalog, ref: VersionedRef): ChassisDef | undefined => findRef(c.chassis, ref);
export const findComponent = (c: VehicleCatalog, ref: VersionedRef): ComponentDef | undefined =>
  findRef(c.components, ref);
export const findResource = (c: VehicleCatalog, ref: VersionedRef): ResourceDef | undefined =>
  findRef(c.resources, ref);
export const findContainer = (c: VehicleCatalog, ref: VersionedRef): PortableContainerDef | undefined =>
  findRef(c.containers, ref);

/**
 * Un catálogo clásico leído con el contrato nuevo, sin inventar nada: cada pieza está en la zona de su sector (o en el
 * centro), no hay carga exterior y la masa máxima es la que ya se deducía (chasis + `maxLoadKg`).
 */
export function catalogFromModules(version: string, defs: readonly ModuleDefinition[]): VehicleCatalog {
  return {
    version,
    model: "classic",
    profile: "official",
    chassis: defs
      .filter((d) => d.category === "chassis")
      .map((d) => ({
        ...d,
        category: "chassis" as const,
        structuralMaxMassKg: d.massKg + (d.maxLoadKg ?? 0),
        zones: [],
        slots: (d.slots ?? []).map((s): VehicleSlotDef => ({
          ...s,
          zone: s.sector ?? "center",
          positionM: { x: 0, y: 0 },
          facingRad: 0,
          exposure: "internal",
        })),
      })),
    components: defs.filter((d) => d.category !== "chassis") as unknown as ComponentDef[],
    resources: [],
    containers: [],
  };
}

// ─────────────────────────────────────── Cuentas ────────────────────────────────────────────────

export interface LedgerLine {
  kind: "chassis" | "component" | "container" | "content";
  /** Pieza o recipiente; `null` en el chasis y en la munición que viene con el arma, que va en la zona del arma. */
  instanceId: InstanceId | null;
  ref: VersionedRef;
  zone: VehicleZone;
  massMg: number;
  costCredits: number;
}

export interface VehicleLedger {
  /** Cada recipiente y cada contenido, UNA sola línea. */
  lines: LedgerLine[];
  massMg: number;
  massByZoneMg: Record<VehicleZone, number>;
  costCredits: number;
}

/** Munición que viene con un arma. En lo que no es un arma, `ammo` no significa nada. */
const builtInAmmo = (
  m: VehicleModuleEntry,
  def: ComponentDef | ChassisDef,
  catalog: VehicleCatalog,
): ComponentDef | undefined => {
  const ammo = def.category === "weapon" && m.ammo !== undefined ? findComponent(catalog, m.ammo) : undefined;
  return ammo?.category === "ammo" ? ammo : undefined;
};

/** Coste de salida de unas existencias; una fracción de lote se cobra entera (regla de ensayo). */
export const stockCostCredits = (r: ResourceDef, units: number): number =>
  Math.ceil((units * r.cost.credits) / r.cost.units);

/**
 * Masa y coste a la SALIDA. Nunca lanza con una configuración y un catálogo de forma correcta: lo que no existe cuenta
 * cero y lo denuncia `validateVehicle`; todo lo demás se cuenta aunque esté mal puesto. Así ningún otro error deja sin
 * comprobar los límites. La munición del arma se cuenta con la regla de `loadoutCostCredits` y `resolveVehicle`.
 */
export function vehicleLedger(config: VehicleConfig, catalog: VehicleCatalog): VehicleLedger {
  const chassis = findChassis(catalog, config.chassis);
  const slotZone = new Map(chassis?.slots.map((x) => [x.id, x.zone]));
  const zoneOf = new Map<InstanceId, VehicleZone>();
  const explicit = new Set(config.modules.map((m) => m.moduleId));

  const lines: LedgerLine[] = [];
  const addLine = (
    kind: LedgerLine["kind"],
    instanceId: InstanceId | null,
    ref: VersionedRef,
    zone: VehicleZone,
    def: { massKg: number; costCredits: number },
  ) => lines.push({ kind, instanceId, ref, zone, massMg: kgToMg(def.massKg), costCredits: def.costCredits });

  if (chassis) addLine("chassis", null, config.chassis, "center", chassis);
  for (const m of config.modules) {
    const zone = slotZone.get(m.slot) ?? "center";
    zoneOf.set(m.instanceId, zone);
    // Un chasis puesto como pieza es ilegal, pero también pesa y cuesta.
    const def = findComponent(catalog, m.moduleId) ?? findChassis(catalog, m.moduleId);
    if (!def) continue;
    addLine("component", m.instanceId, m.moduleId, zone, def);
    // No tiene identificador propio: darle el de su ranura pisaría la pieza que el jugador haya llamado igual.
    const ammo = builtInAmmo(m, def, catalog);
    if (ammo && !explicit.has(m.ammo)) addLine("component", null, m.ammo, zone, ammo);
  }
  for (const c of config.carried) {
    const zone = zoneOf.get(c.carrier) ?? "center";
    zoneOf.set(c.instanceId, zone);
    const def = findContainer(catalog, c.containerRef);
    if (def) addLine("container", c.instanceId, c.containerRef, zone, def);
  }
  for (const s of config.stock) {
    const def = findResource(catalog, s.resourceRef);
    if (!def || !isUnits(s.units)) continue;
    lines.push({
      kind: "content",
      instanceId: s.container,
      ref: s.resourceRef,
      zone: zoneOf.get(s.container) ?? "center",
      massMg: contentMassMg(def, s.units),
      costCredits: stockCostCredits(def, s.units),
    });
  }

  const massByZoneMg = Object.fromEntries(VEHICLE_ZONES.map((z) => [z, 0])) as Record<VehicleZone, number>;
  for (const l of lines) massByZoneMg[l.zone] += l.massMg;
  return {
    lines,
    massMg: lines.reduce((n, l) => n + l.massMg, 0),
    massByZoneMg,
    costCredits: lines.reduce((n, l) => n + l.costCredits, 0),
  };
}

// ─────────────────────────────────────── Legalidad ──────────────────────────────────────────────

export interface VehicleRules {
  /** `null` = sin límite de créditos. Los topes de práctica y de equipo son de `checkComposition`. */
  budgetCredits: number | null;
  forbiddenCategories?: ModuleCategory[];
  /** true al inscribir en una competición: un catálogo de ensayo no vale. */
  official?: boolean;
  /** Chasis con el que nació el bot; ausente al crearlo. */
  identityChassis?: VersionedRef;
}

/** Los recalcula este módulo, con existencias y recipientes dentro. */
const RECOMPUTED: ReadonlySet<Violation["code"]> = new Set(["mass_exceeded", "budget_exceeded", "incompatible_ammo"]);
const kg = (mg: number) => `${mgToKg(mg)} kg`;
const baseOf = (ref: VersionedRef) => splitVersioned(ref).base;

/** Nunca lanza: una configuración ilegal es un resultado. Lista vacía = legal. Los límites son inclusivos. */
export function validateVehicle(config: VehicleConfig, catalog: VehicleCatalog, rules: VehicleRules): VehicleIssue[] {
  const issues: VehicleIssue[] = [];
  const add = (code: VehicleIssueCode, message: string, at: Pick<VehicleIssue, "instanceId" | "slot"> = {}) =>
    issues.push({ code, message, ...at });

  // Sobre un catálogo incoherente ninguna cuenta vale: se para aquí.
  const broken = validateCatalog(catalog);
  if (broken.length > 0) add("catalog_invalid", `Catálogo no válido: ${broken[0].message}`);
  else {
    const [first] = configShapeIssues(config);
    if (first) add("malformed_config", `Configuración no válida · ${first.path || "raíz"}: ${first.message}`);
  }
  if (issues.length > 0) return issues;

  if (config.catalogVersion !== catalog.version) {
    add(
      "catalog_version_mismatch",
      `La configuración es del catálogo ${config.catalogVersion}, no de ${catalog.version}`,
    );
  }
  if (rules.official && catalog.profile !== "official") {
    add("trial_catalog_forbidden", `El catálogo ${catalog.version} es de ensayo y no vale para competir`);
  }
  if (rules.identityChassis && baseOf(rules.identityChassis) !== baseOf(config.chassis)) {
    add("chassis_identity_changed", "El chasis de un bot no cambia: para usar otro hay que crear otro bot");
  }

  // ── identificadores
  const ids = new Set<InstanceId>();
  for (const { instanceId } of [...config.modules, ...config.carried]) {
    if (!INSTANCE_ID_PATTERN.test(instanceId)) {
      add("invalid_instance", `Identificador no válido: "${instanceId}"`, { instanceId });
    } else if (ids.has(instanceId)) add("duplicate_instance", `Identificador repetido: ${instanceId}`, { instanceId });
    ids.add(instanceId);
  }

  // ── reglas del validador existente
  const defs = moduleDefinitionsOf(catalog);
  for (const v of validateLoadout(config, defs, rules.budgetCredits ?? Infinity, rules.forbiddenCategories)) {
    if (!RECOMPUTED.has(v.code)) issues.push({ code: v.code, message: v.message, slot: v.slot });
  }

  // ── totales: se comprueban siempre, haya los errores que haya
  const ledger = vehicleLedger(config, catalog);
  if (rules.budgetCredits !== null && ledger.costCredits > rules.budgetCredits) {
    add("budget_exceeded", `Cuesta ${ledger.costCredits} créditos y el límite es ${rules.budgetCredits}`);
  }
  const chassis = findChassis(catalog, config.chassis);
  if (!chassis) return issues; // sin chasis no hay límites de masa; `validateLoadout` ya lo ha denunciado
  const payload = ledger.massMg - kgToMg(chassis.massKg);
  if (chassis.maxLoadKg !== undefined && payload > kgToMg(chassis.maxLoadKg)) {
    add("mass_exceeded", `Carga de salida ${kg(payload)}, máximo ${chassis.maxLoadKg} kg`);
  }
  if (ledger.massMg > kgToMg(chassis.structuralMaxMassKg)) {
    add("structural_mass_exceeded", `Masa total ${kg(ledger.massMg)}, máximo ${chassis.structuralMaxMassKg} kg`);
  }

  const slots = new Map(chassis.slots.map((s) => [s.id, s]));
  const mounted = new Map<InstanceId, { def: ComponentDef; slot: VehicleSlotDef }>();
  for (const m of config.modules) {
    const def = findComponent(catalog, m.moduleId);
    const slot = slots.get(m.slot);
    if (def && slot) mounted.set(m.instanceId, { def, slot });
    if (def && def.category !== "weapon" && m.ammo !== undefined) {
      add("ammo_not_applicable", `${def.name} no es un arma y no lleva munición`, {
        instanceId: m.instanceId,
        slot: m.slot,
      });
    }
  }

  // ── un disparo se paga en UN tick: si las baterías y los generadores no dan tanto, el arma no dispararía nunca
  if (catalog.model === "systems") {
    let supplyEUs = 0;
    for (const { def } of mounted.values()) supplyEUs += (def.battery?.maxDischargeEUs ?? 0) + (def.generationEUs ?? 0);
    for (const [instanceId, { def, slot }] of mounted) {
      if (def.category !== "weapon") continue;
      const needEUs = (def.power?.perActionEU ?? 0) * TICK_HZ + (def.power?.passiveEUs ?? 0);
      if (needEUs <= supplyEUs) continue;
      add(
        "weapon_underpowered",
        `${def.name} no podría disparar: pide ${needEUs} EU/s al hacerlo y el vehículo da ${supplyEUs} como mucho`,
        { instanceId, slot: slot.id },
      );
    }
  }

  // ── tren por partes: o una pieza que lo hace todo, o las cinco
  const drives = [...mounted.values()].filter((m) => m.def.category === "movement");
  if (drives.some((m) => m.def.driveRole !== undefined)) {
    for (const role of DRIVE_ROLES) {
      const n = drives.filter((m) => m.def.driveRole === role).length;
      if (n !== 1) add("drive_incomplete", `El tren por partes lleva exactamente una pieza «${role}»: hay ${n}`);
    }
    for (const { def, slot } of drives) {
      if (def.driveRole === undefined) {
        add("drive_incomplete", `${def.name} ya lo hace todo: no va con un tren por partes`, { slot: slot.id });
      } else if ((def.driveRole === "left" || def.driveRole === "right") && slot.zone !== def.driveRole) {
        // El daño llega por zonas: la pieza de un lado tiene que estar en ese lado.
        add("drive_incomplete", `${def.name} no está en su lado del vehículo`, { slot: slot.id });
      }
    }
  }

  // ── monturas giratorias
  const linked = new Map<InstanceId, number>();
  for (const m of config.modules) {
    if (m.linkedTo === undefined) continue;
    const at = { instanceId: m.instanceId, slot: m.slot };
    const mount = mounted.get(m.linkedTo)?.def.mount;
    const category = mounted.get(m.instanceId)?.def.category;
    if (!mount) add("mount_link_invalid", `${m.instanceId} se vincula a ${m.linkedTo}, que no es una montura`, at);
    else if (category !== "weapon" && category !== "sensor") {
      add("mount_link_invalid", `${m.instanceId} no es un arma ni un sensor`, at);
    } else {
      const n = (linked.get(m.linkedTo) ?? 0) + 1;
      linked.set(m.linkedTo, n);
      if (n > mount.maxLinked) add("mount_link_invalid", `${m.linkedTo} sólo admite ${mount.maxLinked}`, at);
    }
  }

  // ── existencias y recipientes
  const containers = new Map<InstanceId, ContainerSpec>();
  for (const [id, { def }] of mounted) if (def.container) containers.set(id, def.container);
  for (const c of config.carried) {
    const def = findContainer(catalog, c.containerRef);
    if (def) containers.set(c.instanceId, def.container);
    else add("unknown_container", `Recipiente desconocido: ${c.containerRef}`, { instanceId: c.instanceId });
  }
  const content = new Map<InstanceId, { mg: number; ml: number }>();
  const feeding: LoadoutInput["modules"] = [];
  const builtIn = new Set(
    config.modules.flatMap((m) => {
      const def = findComponent(catalog, m.moduleId);
      if (!def) return [];
      if (builtInAmmo(m, def, catalog)) return [baseOf(m.ammo)];
      return def.category === "ammo" ? [baseOf(m.moduleId)] : [];
    }),
  );
  for (const s of config.stock) {
    const at = { instanceId: s.container };
    const res = findResource(catalog, s.resourceRef);
    const box = containers.get(s.container);
    if (!isUnits(s.units)) add("invalid_units", `${s.container}: la cantidad debe ser un entero ≥ 0`, at);
    else if (!res) add("unknown_resource", `Recurso desconocido: ${s.resourceRef}`, at);
    else if (!box) add("unknown_container", `${s.container} no es un recipiente de este vehículo`, at);
    else {
      const held = content.get(s.container);
      const ml = (held?.ml ?? 0) + contentVolumeMl(res, s.units);
      content.set(s.container, { mg: (held?.mg ?? 0) + contentMassMg(res, s.units), ml });
      if (ml > box.capacityMl) add("volume_exceeded", `${s.container}: ${ml} ml en ${box.capacityMl} ml`, at);
      if (held || !box.acceptsResources.includes(res.id)) {
        add("container_incompatible", `${s.container} no admite ${res.name} (o ya lleva otro recurso)`, at);
        continue;
      }
      if (res.family !== "ammo") continue;
      const ammo = res.ammoRef === undefined ? undefined : findModule(defs, res.ammoRef);
      if (ammo?.category !== "ammo") {
        add("unknown_resource", `${res.name} no apunta a una munición del catálogo`, at);
        continue;
      }
      if (builtIn.has(ammo.id)) {
        add("ammo_counted_twice", `${ammo.name} va ya montada con el arma: o una forma o la otra`, at);
      }
      if (box.feeds && s.units > 0) feeding.push({ slot: s.container, moduleId: res.ammoRef! });
    }
  }
  // La munición que alimenta cuenta para la regla arma-munición existente; la que sólo se transporta, no.
  for (const v of validateAmmo({ ...config, modules: [...config.modules, ...feeding] }, defs)) {
    issues.push({ code: v.code, message: v.message, slot: v.slot });
  }

  // ── bodegas, soportes y zonas exteriores
  const zoneLoad = new Map<VehicleZone, { mg: number; ml: number }>();
  for (const c of config.carried) {
    if (mounted.get(c.carrier)?.def.carrier) continue;
    add("container_incompatible", `${c.carrier} no es una bodega ni un soporte`, { instanceId: c.instanceId });
  }
  for (const [id, { def, slot }] of mounted) {
    const spec = def.carrier;
    if (!spec) continue;
    const at = { instanceId: id, slot: slot.id };
    const external = chassis.zones.find((z) => z.zone === slot.zone)?.externalLoad;
    if (spec.exposure !== slot.exposure || (spec.exposure === "external" && !external)) {
      add("zone_not_allowed", `${def.name} no puede ir en "${slot.id}"`, at);
    }
    let mg = 0;
    let ml = 0;
    for (const c of config.carried) {
      if (c.carrier !== id) continue;
      const box = findContainer(catalog, c.containerRef);
      if (!box) continue;
      if (!spec.acceptsContainers.includes(box.id)) {
        add("container_incompatible", `${def.name} no admite ${box.name}`, { instanceId: c.instanceId });
      }
      mg += kgToMg(box.massKg) + (content.get(c.instanceId)?.mg ?? 0);
      ml += box.outerVolumeMl;
    }
    if (ml > spec.capacityMl) add("volume_exceeded", `${def.name}: ${ml} ml en ${spec.capacityMl} ml`, at);
    if (mg > kgToMg(spec.maxMassKg)) {
      add("carrier_mass_exceeded", `${def.name}: ${kg(mg)}, máximo ${spec.maxMassKg} kg`, at);
    }
    if (spec.exposure === "external" && external) {
      const z = zoneLoad.get(slot.zone) ?? { mg: 0, ml: 0 };
      zoneLoad.set(slot.zone, { mg: z.mg + mg, ml: z.ml + ml });
    }
  }
  for (const [zone, load] of zoneLoad) {
    const max = chassis.zones.find((z) => z.zone === zone)!.externalLoad!;
    if (load.mg > kgToMg(max.maxMassKg)) {
      add("zone_mass_exceeded", `Carga exterior ${zone}: ${kg(load.mg)}, máximo ${max.maxMassKg} kg`);
    }
    if (load.ml > max.maxVolumeMl) add("volume_exceeded", `Carga exterior ${zone}: ${load.ml} ml`);
  }
  return issues;
}
