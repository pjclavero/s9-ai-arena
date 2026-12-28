/**
 * T7.4 · Editor de loadout: presupuesto, masa y energía EN VIVO usando el
 * validador REAL de E3 compilado para navegador (import directo del paquete).
 * El cliente solo bloquea el guardado como ayuda; la autoridad es el servidor,
 * que re-ejecuta el mismo validador en POST /bots/{id}/loadouts (422).
 *
 * R3.7 (ERR-VIS-04):
 *  - carga la revisión vigente del bot vía `initial` (el llamante remonta con
 *    key={bot.id} para que el estado no se arrastre entre bots);
 *  - la munición se ELIGE explícitamente (antes se auto-asignaba la primera con
 *    un non-null assertion que reventaba con catálogos incompletos);
 *  - sin non-null assertions: un catálogo incompleto degrada a un aviso
 *    accesible (role="alert"), nunca a pantalla en blanco;
 *  - comparar contra la revisión cargada y "guardar como nueva revisión"
 *    (duplicar) con el diff a la vista.
 */
import { InfoTip } from "../help/InfoTip.js";
import { slotName, slotPurpose, categoryName } from "../help/names.js";
import { useEffect, useMemo, useState } from "react";
import { useSessionDraft } from "../ui/draft.js";
import { emptyDict } from "../../../../packages/game-rules/safe-lookup.js";
import {
  loadoutCostCredits,
  validateLoadout,
  type Violation,
} from "../../../../packages/module-catalog/validator/index.js";
import {
  findModule,
  type LoadoutInput,
  type ModuleCategory,
  type ModuleDefinition,
} from "../../../../packages/module-catalog/types.js";
import {
  CHASSIS_CHOICE_EFFECT,
  NON_GAMEPLAY_KEYS,
  categoryEffect,
  effectOf,
  type EffectStatus,
} from "../../../../packages/module-catalog/effect-status.js";

/**
 * FC-C (TD-016) · Insignia de efecto REAL en batalla (packages/module-catalog/effect-status.ts).
 * No se presenta como funcional lo que el motor ignora.
 */
const EFFECT_LABEL: Record<EffectStatus, string> = {
  ACTIVE: "cambia la batalla",
  PARTIAL: "efecto parcial",
  FUTURE: "sin efecto en batalla",
};
export function EffectBadge(props: { status: EffectStatus; title?: string; testId?: string }) {
  const cls = props.status === "ACTIVE" ? "ok" : props.status === "PARTIAL" ? "warn" : "error";
  return (
    <small className={cls} title={props.title} data-testid={props.testId} data-effect={props.status}>
      [{props.status} · {EFFECT_LABEL[props.status]}]
    </small>
  );
}

/** Propiedades de juego de un módulo con su efecto real (para el detalle bajo la ranura). */
export function moduleEffects(
  def: ModuleDefinition,
): { prop: string; value: string; status: EffectStatus; note: string }[] {
  const out: { prop: string; value: string; status: EffectStatus; note: string }[] = [];
  const add = (prop: string, value: unknown) => {
    const e = effectOf(def.category, prop);
    if (e) out.push({ prop, value: JSON.stringify(value), status: e.status, note: e.note });
  };
  for (const [k, v] of Object.entries(def)) {
    if (k === "power" && v && typeof v === "object") {
      for (const [sk, sv] of Object.entries(v)) add(`power.${sk}`, sv);
    } else if (!NON_GAMEPLAY_KEYS.has(k)) add(k, v);
  }
  return out;
}

export interface LoadoutDraft {
  catalogVersion: string;
  chassis: string;
  modules: { slot: string; moduleId: string; ammo?: string }[];
}

export interface LiveSummary {
  costCredits: number;
  massKg: number;
  energyBalanceEUs: number;
  violations: Violation[];
}

export function computeLive(
  draft: LoadoutDraft,
  catalog: ModuleDefinition[],
  budgetCredits: number,
  forbiddenCategories: ModuleCategory[] = [],
): LiveSummary {
  const input: LoadoutInput = { loadoutId: "editor", revision: 1, ...draft };
  const violations = validateLoadout(input, catalog, budgetCredits, forbiddenCategories);
  const chassisDef = findModule(catalog, draft.chassis);
  const defs = [chassisDef, ...draft.modules.map((m) => findModule(catalog, m.moduleId))].filter(
    (d): d is ModuleDefinition => !!d,
  );
  const costCredits = loadoutCostCredits(draft, catalog); // única fuente (B4): incluye la munición embebida
  const massKg = defs.reduce((s, d) => s + d.massKg, 0);
  const generation = defs.filter((d) => d.category === "power").reduce((s, d) => s + (d.generationEUs ?? 0), 0);
  const passive = defs.reduce((s, d) => s + (d.power?.passiveEUs ?? 0), 0);
  return { costCredits, massKg, energyBalanceEUs: generation - passive, violations };
}

const versioned = (m: ModuleDefinition) => `${m.id}@${m.version}`;

/** Diff legible entre la revisión cargada y el borrador actual (comparar). */
export function diffDrafts(base: LoadoutDraft, draft: LoadoutDraft): string[] {
  const changes: string[] = [];
  if (base.chassis !== draft.chassis) changes.push(`chasis: ${base.chassis} → ${draft.chassis}`);
  const baseBySlot = new Map(base.modules.map((m) => [m.slot, m]));
  const draftBySlot = new Map(draft.modules.map((m) => [m.slot, m]));
  for (const [slot, m] of draftBySlot) {
    const prev = baseBySlot.get(slot);
    if (!prev) changes.push(`${slotName(slot)}: (vacío) → ${m.moduleId}`);
    else if (prev.moduleId !== m.moduleId) changes.push(`${slotName(slot)}: ${prev.moduleId} → ${m.moduleId}`);
    else if ((prev.ammo ?? "") !== (m.ammo ?? ""))
      changes.push(`${slotName(slot)} munición: ${prev.ammo ?? "—"} → ${m.ammo ?? "—"}`);
  }
  for (const [slot, prev] of baseBySlot) {
    if (!draftBySlot.has(slot)) changes.push(`${slotName(slot)}: ${prev.moduleId} → (vacío)`);
  }
  return changes;
}

/** UX-R · Lee el borrador guardado; si está corrupto se ignora (se parte de la revisión). */
function parseStoredDraft(
  raw: string,
): { chassis: string; modules: Record<string, string>; ammo: Record<string, string> } | null {
  try {
    const d = JSON.parse(raw) as { chassis?: unknown; modules?: unknown; ammo?: unknown };
    const dict = (x: unknown): Record<string, string> | null => {
      if (!x || typeof x !== "object" || Array.isArray(x)) return null;
      const out = emptyDict<string>();
      for (const [k, v] of Object.entries(x as Record<string, unknown>)) if (typeof v === "string") out[k] = v;
      return out;
    };
    const modules = dict(d.modules);
    const ammo = dict(d.ammo);
    if (typeof d.chassis !== "string" || !modules || !ammo) return null;
    return { chassis: d.chassis, modules, ammo };
  } catch {
    return null;
  }
}

function slotsFromDraft(d: LoadoutDraft | undefined): {
  modules: Record<string, string>;
  ammo: Record<string, string>;
} {
  // B8 · `emptyDict()`, NO `{}`: `m.slot` viene de la respuesta del servidor.
  const modules: Record<string, string> = emptyDict<string>();
  const ammo: Record<string, string> = emptyDict<string>();
  for (const m of d?.modules ?? []) {
    modules[m.slot] = m.moduleId;
    if (m.ammo) ammo[m.slot] = m.ammo;
  }
  return { modules, ammo };
}

export function LoadoutEditor(props: {
  catalog: ModuleDefinition[];
  catalogVersion: string;
  budgetCredits: number;
  /** W-19 · categorías que las reglas de plataforma no admiten. */
  forbiddenCategories?: ModuleCategory[];
  /** Revisión vigente del bot: el editor arranca desde ella (ERR-VIS-04). */
  initial?: LoadoutDraft;
  /** Nº de la revisión cargada, solo informativo. */
  loadedRevision?: number;
  onSave: (draft: LoadoutDraft) => Promise<Violation[] | null>;
  /**
   * UX-R · Clave del BORRADOR de sesión (p. ej. `loadout:<botId>:r3`). Con ella,
   * los cambios sin guardar sobreviven a que la sesión caduque y el panel se
   * desmonte; sin ella el editor no guarda nada local.
   */
  draftKey?: string;
}) {
  const chassisOptions = props.catalog.filter((m) => m.category === "chassis");
  const initialSlots = useMemo(() => slotsFromDraft(props.initial), [props.initial]);
  const initialChassis = props.initial?.chassis ?? (chassisOptions[0] ? versioned(chassisOptions[0]) : "");
  const stored = useSessionDraft(
    props.draftKey ?? "loadout:sin-clave",
    JSON.stringify({ chassis: initialChassis, modules: initialSlots.modules, ammo: initialSlots.ammo }),
  );
  // El borrador sólo cuenta si la pantalla pidió borrador y es legible.
  const [recovered] = useState(() => (props.draftKey && stored.restored ? parseStoredDraft(stored.value) : null));
  const [chassis, setChassis] = useState<string>(recovered?.chassis ?? initialChassis);
  const [slots, setSlots] = useState<Record<string, string>>(recovered?.modules ?? initialSlots.modules);
  const [ammoBySlot, setAmmoBySlot] = useState<Record<string, string>>(recovered?.ammo ?? initialSlots.ammo);
  const storeDraft = stored.setValue;
  useEffect(() => {
    if (props.draftKey) storeDraft(JSON.stringify({ chassis, modules: slots, ammo: ammoBySlot }));
  }, [props.draftKey, storeDraft, chassis, slots, ammoBySlot]);
  const [serverViolations, setServerViolations] = useState<Violation[]>([]);
  const [saved, setSaved] = useState(false);

  const chassisDef = findModule(props.catalog, chassis);

  const draft: LoadoutDraft = useMemo(
    () => ({
      catalogVersion: props.catalogVersion,
      chassis,
      modules: Object.entries(slots)
        .filter(([, moduleId]) => moduleId)
        .map(([slot, moduleId]) => {
          const def = findModule(props.catalog, moduleId);
          if (def?.category === "weapon" && def.acceptsAmmo?.length) {
            // Munición elegida EXPLÍCITAMENTE por el usuario; si aún no eligió,
            // la primera compatible presente en el catálogo (sin asserts).
            const fallback = props.catalog.find((m) => m.category === "ammo" && def.acceptsAmmo?.includes(m.id));
            const ammo = ammoBySlot[slot] ?? (fallback ? versioned(fallback) : undefined);
            return { slot, moduleId, ammo };
          }
          return { slot, moduleId };
        }),
    }),
    [chassis, slots, ammoBySlot, props.catalog, props.catalogVersion],
  );

  const live = useMemo(
    () => computeLive(draft, props.catalog, props.budgetCredits, props.forbiddenCategories),
    [draft, props.catalog, props.budgetCredits, props.forbiddenCategories],
  );
  const blocked = live.violations.length > 0;
  const diff = props.initial ? diffDrafts(props.initial, draft) : [];

  // ERR-VIS-04: catálogo incompleto ⇒ aviso accesible, nunca pantalla en blanco.
  if (chassisOptions.length === 0) {
    return (
      <div className="card" role="alert" data-testid="editor-catalog-error">
        <h2>Editor de loadout</h2>
        <p className="error">
          El catálogo de módulos no está disponible o no contiene ningún chasis. Recarga o avisa al administrador.
        </p>
      </div>
    );
  }
  if (!chassisDef) {
    return (
      <div className="card" role="alert" data-testid="editor-catalog-error">
        <h2>Editor de loadout</h2>
        <p className="error">
          El chasis guardado ({chassis || "—"}) ya no existe en el catálogo {props.catalogVersion}.
        </p>
        <button
          type="button"
          onClick={() => {
            setChassis(versioned(chassisOptions[0]));
            setSlots({});
            setAmmoBySlot({});
          }}
        >
          Empezar con {chassisOptions[0].name}
        </button>
      </div>
    );
  }

  return (
    <div className="card">
      <h2>Editor de loadout</h2>
      {recovered && stored.restored && (
        <p className="warn" role="status" data-testid="loadout-draft-restored">
          Recuperados los cambios sin guardar de esta sesión: todavía no son una revisión.
        </p>
      )}
      {props.loadedRevision !== undefined && (
        <p data-testid="loaded-revision">
          Editando sobre la revisión <strong>{props.loadedRevision}</strong> (guardar crea una revisión nueva).
        </p>
      )}
      <p role="note" data-testid="effect-note">
        Este loadout <strong>es el vehículo que juega</strong>: el chasis y los módulos que elijas son los que se
        simulan en las batallas y en la partida de humo del build. Cada versión de código queda ligada a la revisión de
        loadout con la que la subiste: guardar una revisión nueva no cambia las versiones ya subidas. Cada ranura indica
        qué propiedades usa el motor.
      </p>
      <label>
        Chasis{" "}
        <select
          aria-label="chasis"
          value={chassis}
          onChange={(e) => {
            setChassis(e.target.value);
            setSlots({});
            setAmmoBySlot({});
          }}
        >
          {chassisOptions.map((c) => (
            <option key={versioned(c)} value={versioned(c)}>
              {c.name} ({c.costCredits} cr)
            </option>
          ))}
        </select>
      </label>{" "}
      <EffectBadge status={CHASSIS_CHOICE_EFFECT.status} title={CHASSIS_CHOICE_EFFECT.note} testId="effect-chassis" />
      {/* #255 · en móvil cada ranura es una tarjeta (stack-table): antes la tabla
          desplazaba en horizontal y los selectores quedaban fuera de la pantalla. */}
      <table className="stack-table">
        <tbody>
          {(chassisDef.slots ?? []).map((slot) => {
            const candidates = props.catalog.filter(
              (m) =>
                slot.accepts.includes(m.category) &&
                (!slot.sector || m.sector === slot.sector || m.category !== "armor"),
            );
            const selectedDef = findModule(props.catalog, slots[slot.id] ?? "");
            const ammoOptions =
              selectedDef?.category === "weapon" && selectedDef.acceptsAmmo?.length
                ? props.catalog.filter((m) => m.category === "ammo" && selectedDef.acceptsAmmo?.includes(m.id))
                : [];
            return (
              <tr key={slot.id}>
                <td>
                  {/* EQ4 · nombre humano como principal; el id interno, secundario. */}
                  <span data-testid={`slot-name-${slot.id}`}>{slotName(slot.id)}</span>
                  <InfoTip topic={slotName(slot.id)} testId={`slot-help-${slot.id}`}>
                    <span style={{ display: "block" }}>
                      {slotPurpose(slot.id) ?? "Hueco del chasis para un módulo."}
                    </span>
                    <span style={{ display: "block" }}>
                      Admite: {slot.accepts.map((c) => categoryName(c).toLowerCase()).join(" o ")} · tamaño máximo{" "}
                      {slot.maxSize}.
                    </span>
                    {selectedDef && (
                      <span style={{ display: "block" }}>
                        Montado: {selectedDef.name} · {selectedDef.costCredits} cr · {selectedDef.massKg} kg.
                      </span>
                    )}
                  </InfoTip>{" "}
                  <small>
                    (<code>{slot.id}</code> · {slot.accepts.map((c) => categoryName(c).toLowerCase()).join("/")}, ≤
                    {slot.maxSize})
                  </small>{" "}
                  <EffectBadge
                    status={selectedDef ? categoryEffect(selectedDef.category) : categoryEffect(slot.accepts[0])}
                    testId={`effect-slot-${slot.id}`}
                  />
                </td>
                <td>
                  <select
                    aria-label={`slot-${slot.id}`}
                    value={slots[slot.id] ?? ""}
                    onChange={(e) => {
                      setSlots((s) => ({ ...s, [slot.id]: e.target.value }));
                      setAmmoBySlot((a) => {
                        const next = { ...a };
                        delete next[slot.id]; // el arma cambió: la munición elegida ya no aplica
                        return next;
                      });
                    }}
                  >
                    <option value="">— vacío —</option>
                    {candidates.map((m) => (
                      <option key={versioned(m)} value={versioned(m)}>
                        {m.name} ({m.costCredits} cr, {m.massKg} kg)
                      </option>
                    ))}
                  </select>
                  {ammoOptions.length > 0 && (
                    <>
                      {" "}
                      <label>
                        Munición{" "}
                        <select
                          aria-label={`ammo-${slot.id}`}
                          value={ammoBySlot[slot.id] ?? versioned(ammoOptions[0])}
                          onChange={(e) => setAmmoBySlot((a) => ({ ...a, [slot.id]: e.target.value }))}
                        >
                          {ammoOptions.map((m) => (
                            <option key={versioned(m)} value={versioned(m)}>
                              {m.name} ({m.costCredits} cr)
                            </option>
                          ))}
                        </select>
                      </label>
                    </>
                  )}
                  {selectedDef && (
                    <details data-testid={`effect-detail-${slot.id}`}>
                      <summary>Efecto real de cada propiedad</summary>
                      <ul>
                        {moduleEffects(selectedDef).map((e) => (
                          <li key={e.prop}>
                            <code>{e.prop}</code>={e.value} <EffectBadge status={e.status} title={e.note} />{" "}
                            <small>{e.note}</small>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  {selectedDef?.category === "weapon" && selectedDef.acceptsAmmo?.length && ammoOptions.length === 0 ? (
                    <span className="error" role="alert">
                      {" "}
                      sin munición compatible en el catálogo
                    </span>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p>
        <span className={live.costCredits > props.budgetCredits ? "error" : "ok"} data-testid="live-cost">
          Coste: {live.costCredits}/{props.budgetCredits} cr
        </span>{" "}
        · <span data-testid="live-mass">Masa: {live.massKg} kg</span>
        {chassisDef.maxLoadKg != null && (
          // UX-B · B2: el límite de masa que aplica el validador (mass_exceeded) es la
          // CARGA de módulos frente a maxLoadKg del chasis, no la masa total: se
          // enseña esa cifra junto a su límite para que la violación se entienda.
          <span
            className={live.massKg - chassisDef.massKg > chassisDef.maxLoadKg ? "error" : "ok"}
            data-testid="live-load"
          >
            {" "}
            (carga de módulos {live.massKg - chassisDef.massKg}/{chassisDef.maxLoadKg} kg)
          </span>
        )}{" "}
        ·{" "}
        <span className={live.energyBalanceEUs < 0 ? "error" : "ok"} data-testid="live-energy">
          Energía: {live.energyBalanceEUs >= 0 ? "+" : ""}
          {live.energyBalanceEUs} EU/s
        </span>
      </p>
      {diff.length > 0 && (
        <div data-testid="draft-diff">
          <h3>Cambios respecto a la revisión {props.loadedRevision ?? "cargada"}</h3>
          <ul>
            {diff.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
          <button
            type="button"
            data-testid="reset-draft"
            onClick={() => {
              if (!props.initial) return;
              setChassis(props.initial.chassis);
              const s = slotsFromDraft(props.initial);
              setSlots(s.modules);
              setAmmoBySlot(s.ammo);
              stored.clear();
            }}
          >
            Descartar cambios (volver a la revisión {props.loadedRevision ?? "cargada"})
          </button>
        </div>
      )}
      {live.violations.length > 0 && (
        <ul data-testid="violations" role="alert">
          {live.violations.map((v, i) => (
            <li key={i} className="error">
              [{v.code}] {v.message}
            </li>
          ))}
        </ul>
      )}
      {serverViolations.length > 0 && (
        <ul data-testid="server-violations" role="alert">
          {serverViolations.map((v, i) => (
            <li key={i} className="error">
              servidor: [{v.code}] {v.message}
            </li>
          ))}
        </ul>
      )}
      {saved && (
        <p className="ok" data-testid="saved" role="status">
          Revisión de loadout guardada.
        </p>
      )}
      <button
        disabled={blocked}
        data-testid="save-loadout"
        onClick={async () => {
          setSaved(false);
          // Validación final SIEMPRE en servidor (DoD T7.4): esto solo envía.
          const errors = await props.onSave(draft);
          if (errors && errors.length > 0) setServerViolations(errors);
          else {
            setServerViolations([]);
            setSaved(true);
            stored.clear();
          }
        }}
      >
        {props.initial ? "Guardar como nueva revisión" : "Guardar revisión"}
      </button>
    </div>
  );
}
