/** v2x:H · Montar un vehículo de ensayo: qué cabe en cada ranura, cuánto pesa, ocupa y cuesta, y qué hay que avisar. */
import {
  contentVolumeMl,
  type ChassisDef,
  type ComponentDef,
  type ContainerSpec,
  type VehicleCatalog,
  type VehicleConfig,
  type VehicleSlotDef,
  type VehicleZone,
} from "../../../../../packages/vehicle-systems/catalog.js";
import { isUnits, mgToKg, ML_PER_L } from "../../../../../packages/vehicle-systems/units.js";
import {
  findChassis,
  findComponent,
  findContainer,
  findResource,
  validateVehicle,
  vehicleLedger,
  type VehicleIssue,
} from "../../../../../packages/vehicle-systems/validate.js";

/** Lo que se elige en la pantalla; el resto de la configuración lo pone el servidor. */
export type VehicleParts = Pick<VehicleConfig, "chassis" | "modules" | "carried" | "stock">;

export const ZONES: Record<VehicleZone, string> = {
  front: "delante",
  left: "izquierda",
  right: "derecha",
  rear: "detrás",
  center: "centro",
};
const SLOT_KINDS: Record<VehicleSlotDef["accepts"][number], string> = {
  chassis: "Chasis",
  movement: "Movimiento",
  power: "Energía",
  sensor: "Sensor",
  weapon: "Arma",
  ammo: "Munición",
  mine: "Minas",
  armor: "Blindaje",
  radio: "Radio",
  utility: "Utilidad",
  mount: "Montura giratoria",
  storage: "Almacén",
  repair: "Reparación",
};
const SIZES = ["S", "M", "L", "XL"];
const SIZE_TEXT: Record<string, string> = { S: "pequeño", M: "mediano", L: "grande", XL: "muy grande" };
const MISSING = {
  movement: "No lleva nada que lo mueva: se quedará quieto",
  power: "No lleva fuente de energía",
  sensor: "No lleva ningún sensor: no verá a nadie",
};

export function slotLabel(slot: VehicleSlotDef, all: readonly VehicleSlotDef[]): string {
  const plain = (s: VehicleSlotDef) =>
    `${s.accepts.map((a) => SLOT_KINDS[a]).join(" o ")}, ${ZONES[s.zone]}${s.exposure === "external" && s.accepts.includes("storage") ? ", por fuera" : ""}`;
  // Dos huecos que se llaman igual se distinguen por su tamaño y, si también coincide, por un número.
  const sized = (s: VehicleSlotDef) =>
    all.some((x) => x !== s && plain(x) === plain(s)) ? `${plain(s)}, tamaño ${SIZE_TEXT[s.maxSize]}` : plain(s);
  const same = all.filter((s) => sized(s) === sized(slot));
  return same.length > 1 ? `${sized(slot)}, n.º ${same.indexOf(slot) + 1}` : sized(slot);
}

/** Las piezas que caben en una ranura, con las mismas reglas que el servidor: él decide. */
export const fitting = (slot: VehicleSlotDef, catalog: VehicleCatalog): ComponentDef[] =>
  catalog.components.filter(
    (c) =>
      slot.accepts.includes(c.category) &&
      (c.size === undefined || SIZES.indexOf(c.size) <= SIZES.indexOf(slot.maxSize)) &&
      (c.sector === undefined || c.sector === slot.sector) &&
      (c.carrier === undefined || c.carrier.exposure === slot.exposure),
  );

export const emptyVehicle = (chassis: string): VehicleParts => ({ chassis, modules: [], carried: [], stock: [] });

/** Quita de `carried`, `stock` y `linkedTo` lo que apuntaba a algo que ya no está. */
function pruned(p: VehicleParts, catalog: VehicleCatalog): VehicleParts {
  const def = (id: string) => {
    const m = p.modules.find((x) => x.instanceId === id);
    return m && findComponent(catalog, m.moduleId);
  };
  const carried = p.carried.filter((c) => {
    const box = findContainer(catalog, c.containerRef);
    return box && def(c.carrier)?.carrier?.acceptsContainers.includes(box.id);
  });
  const next = {
    ...p,
    modules: p.modules.map((m) => {
      if (m.linkedTo === undefined || def(m.linkedTo)?.mount) return m;
      const { linkedTo: _gone, ...rest } = m;
      return rest;
    }),
    carried,
  };
  const boxes = new Map(boxesOf(next, catalog).map((b) => [b.id, b]));
  return {
    ...next,
    stock: p.stock.filter((s) => {
      const res = findResource(catalog, s.resourceRef);
      return res && boxes.get(s.container)?.spec.acceptsResources.includes(res.id);
    }),
  };
}

/** Pone (o quita, con `ref` vacía) la pieza de una ranura. */
export function mountPart(p: VehicleParts, catalog: VehicleCatalog, slot: string, ref: string): VehicleParts {
  const current = p.modules.find((m) => m.slot === slot);
  const others = p.modules.filter((m) => m.slot !== slot);
  if (ref === "") return pruned({ ...p, modules: others }, catalog);
  const taken = new Set([...others, ...p.carried].map((x) => x.instanceId));
  const instanceId = current?.instanceId ?? freeId(slot, taken);
  const keep = current?.linkedTo === undefined ? {} : { linkedTo: current.linkedTo };
  const part = { instanceId, slot, moduleId: ref, ...keep };
  const modules = current ? p.modules.map((m) => (m === current ? part : m)) : [...p.modules, part];
  return pruned({ ...p, modules }, catalog);
}

function freeId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

export const linkTo = (p: VehicleParts, instanceId: string, mount: string): VehicleParts => ({
  ...p,
  modules: p.modules.map((m) => {
    if (m.instanceId !== instanceId) return m;
    const { linkedTo: _old, ...rest } = m;
    return mount === "" ? rest : { ...rest, linkedTo: mount };
  }),
});

export function addCarried(p: VehicleParts, carrier: string, containerRef: string): VehicleParts {
  const instanceId = freeId("box_1", new Set([...p.modules, ...p.carried].map((x) => x.instanceId)));
  return { ...p, carried: [...p.carried, { instanceId, containerRef, carrier }] };
}
export const removeCarried = (p: VehicleParts, catalog: VehicleCatalog, instanceId: string): VehicleParts =>
  pruned({ ...p, carried: p.carried.filter((c) => c.instanceId !== instanceId) }, catalog);

/** Un número que no vale se queda, y el aviso dice cuál es. */
export function setStock(p: VehicleParts, container: string, resourceRef: string, units: number): VehicleParts {
  return { ...p, stock: [...p.stock.filter((s) => s.container !== container), { container, resourceRef, units }] };
}

export interface Box {
  id: string;
  name: string;
  spec: ContainerSpec;
}
/** Todo lo que puede llevar un recurso: depósitos montados y recipientes sueltos. */
export function boxesOf(p: VehicleParts, catalog: VehicleCatalog): Box[] {
  return [
    ...p.modules.flatMap((m) => {
      const def = findComponent(catalog, m.moduleId);
      return def?.container
        ? [{ id: m.instanceId, name: partName(p, catalog, m.instanceId), spec: def.container }]
        : [];
    }),
    ...p.carried.flatMap((c) => {
      const def = findContainer(catalog, c.containerRef);
      return def ? [{ id: c.instanceId, name: partName(p, catalog, c.instanceId), spec: def.container }] : [];
    }),
  ];
}

/** Cómo se llama una pieza o un recipiente en los avisos. Si hay varios iguales, se numeran. */
export function partName(p: VehicleParts, catalog: VehicleCatalog, id: string): string {
  const named = [
    ...p.modules.map((m) => ({ id: m.instanceId, name: findComponent(catalog, m.moduleId)?.name })),
    ...p.carried.map((c) => ({ id: c.instanceId, name: findContainer(catalog, c.containerRef)?.name })),
  ];
  const name = named.find((x) => x.id === id)?.name ?? id;
  const same = named.filter((x) => x.name === name);
  return same.length > 1 ? `${name} ${same.findIndex((x) => x.id === id) + 1}` : name;
}

export interface VolumeLine {
  id: string;
  name: string;
  usedL: number;
  maxL: number;
}
export interface Figures {
  massKg: number;
  maxMassKg: number;
  loadKg: number;
  maxLoadKg: number | null;
  costCredits: number;
  zones: { zone: VehicleZone; massKg: number }[];
  volumes: VolumeLine[];
  /** Con alguno no se puede guardar. */
  problems: string[];
  /** Se puede guardar, pero conviene saberlo. */
  notices: string[];
}

const asConfig = (p: VehicleParts, catalog: VehicleCatalog): VehicleConfig => ({
  ...p,
  loadoutId: "vehicle:new",
  revision: 1,
  catalogVersion: catalog.version,
});

export function figuresOf(p: VehicleParts, catalog: VehicleCatalog): Figures {
  const config = asConfig(p, catalog);
  const chassis = findChassis(catalog, p.chassis)!;
  const ledger = vehicleLedger(config, catalog);
  const boxes = boxesOf(p, catalog);
  const filled = (id: string) =>
    p.stock
      .filter((s) => s.container === id && isUnits(s.units))
      .reduce((ml, s) => {
        // Un vehículo de otra variante puede traer fichas que ésta no tiene: suman 0 y `validateVehicle` las nombra.
        const res = findResource(catalog, s.resourceRef);
        return res ? ml + contentVolumeMl(res, s.units) : ml;
      }, 0);
  const carriers = p.modules.flatMap((m) => {
    const spec = findComponent(catalog, m.moduleId)?.carrier;
    if (!spec) return [];
    const ml = p.carried
      .filter((c) => c.carrier === m.instanceId)
      .reduce((n, c) => n + (findContainer(catalog, c.containerRef)?.outerVolumeMl ?? 0), 0);
    return [{ id: m.instanceId, ml, maxMl: spec.capacityMl }];
  });
  return {
    massKg: mgToKg(ledger.massMg),
    maxMassKg: chassis.structuralMaxMassKg,
    loadKg: mgToKg(ledger.massMg) - chassis.massKg,
    maxLoadKg: chassis.maxLoadKg ?? null,
    costCredits: ledger.costCredits,
    zones: (Object.keys(ZONES) as VehicleZone[]).map((zone) => ({ zone, massKg: mgToKg(ledger.massByZoneMg[zone]) })),
    volumes: [...boxes.map((b) => ({ id: b.id, ml: filled(b.id), maxMl: b.spec.capacityMl })), ...carriers].map(
      (v) => ({
        id: v.id,
        name: partName(p, catalog, v.id),
        usedL: v.ml / ML_PER_L,
        maxL: v.maxMl / ML_PER_L,
      }),
    ),
    problems: validateVehicle(config, catalog, { budgetCredits: null }).map((i) => issueText(i, p, catalog)),
    notices: noticesOf(p, catalog, chassis),
  };
}

/** El mensaje del servidor nombra las piezas por su identificador: aquí, por su nombre. */
export function issueText(issue: VehicleIssue, p: VehicleParts, catalog: VehicleCatalog): string {
  const name = issue.instanceId === undefined ? "" : partName(p, catalog, issue.instanceId);
  if (name && issue.code === "volume_exceeded") return `${name}: no cabe tanto volumen`;
  if (name && issue.code === "invalid_units") return `${name}: escribe una cantidad válida, sin signo`;
  if (name && issue.code === "mount_link_invalid") return `${name}: no puede ir en esa montura, o ya lleva el máximo`;
  return issue.message;
}

function noticesOf(p: VehicleParts, catalog: VehicleCatalog, chassis: ChassisDef): string[] {
  const out: string[] = [];
  const defs = p.modules.map((m) => ({ ...m, def: findComponent(catalog, m.moduleId) })).filter((m) => m.def);
  // Lo que alimenta directamente: un bidón en la bodega pesa, pero antes hay que trasvasarlo.
  const feeding = new Set(
    boxesOf(p, catalog)
      .filter((b) => b.spec.feeds)
      .flatMap((b) => p.stock.filter((s) => s.container === b.id && s.units > 0))
      .flatMap((s) => findResource(catalog, s.resourceRef) ?? []),
  );
  const fed = (resource: string) => [...feeding].some((r) => r.id === resource);
  for (const { def } of defs) {
    const fuel = def!.fuelUse?.resource ?? def!.converter?.resource;
    if (fuel && !fed(fuel)) out.push(`${def!.name}: sin combustible en un depósito que lo alimente no funciona`);
  }
  for (const m of defs) {
    if (m.def!.category === "weapon" && m.ammo === undefined) {
      const ok = [...feeding].some((r) => r.ammoRef && m.def!.acceptsAmmo?.includes(r.ammoRef.split("@")[0]));
      const box = defs.some((d) => d.def!.category === "ammo");
      if (!ok && !box) out.push(`${m.def!.name}: sale sin munición`);
    }
    if (m.def!.repairKit && !fed(m.def!.repairKit.resource)) out.push(`${m.def!.name}: sale sin repuestos`);
  }
  for (const kind of ["movement", "power", "sensor"] as const) {
    if (!defs.some((d) => d.def!.category === kind)) out.push(MISSING[kind]);
  }
  for (const c of p.carried) {
    const slot = chassis.slots.find((s) => s.id === defs.find((d) => d.instanceId === c.carrier)?.slot);
    const load = chassis.zones.find((z) => z.zone === slot?.zone)?.externalLoad;
    if (slot?.exposure !== "external" || !load) continue;
    for (const o of load.obstructions) {
      const target = defs.find((d) => d.slot === o.slot);
      if (!target) continue;
      const effect =
        o.kind === "blocks_sensor"
          ? `no ve hacia ese lado`
          : o.kind === "limits_arc"
            ? `gira menos: ${Math.round((o.arcRad * 180) / Math.PI)}° en total`
            : "no funciona";
      out.push(
        `Con carga por fuera (${ZONES[slot.zone]}), ${partName(p, catalog, target.instanceId)} ${effect} hasta que la sueltes`,
      );
    }
  }
  return [...new Set(out)];
}
