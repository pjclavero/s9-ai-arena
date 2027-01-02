/** v2x:H · Montar el vehículo de un bot con una variante: ranuras, carga, masa, volumen, coste y avisos. */
import { useState } from "react";
import type { VehicleCatalog, VehicleConfig } from "../../../../../packages/vehicle-systems/catalog.js";
import { findChassis, findComponent, findResource } from "../../../../../packages/vehicle-systems/validate.js";
import { api, type Me } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, Field, FormError, LiveStatus, Panel } from "../../ui/primitives.js";
import { NumberField } from "../competition/ScoringEditor.js";
import { nameIn, refOf } from "./catalog-fields.js";
import type { Variant } from "./TrialPage.js";
import * as model from "./vehicle-model.js";

interface SavedVehicle {
  id: string;
  revision: number;
  catalogId: string;
  catalogVersion: number;
  config: VehicleConfig;
  totals: { massKg: number; costCredits: number };
}
interface OwnBot {
  id: string;
  name: string;
  ownerId?: string;
}

const num = (n: number) => n.toLocaleString("es-ES", { maximumFractionDigits: 2 });

export function VehicleEditor({ variant, me }: { variant: Variant; me: Me }) {
  const [bots, reload] = useResource(
    () => api<{ items: OwnBot[] }>("GET", `/bots?limit=100&ownerId=${me.id}`),
    [me.id],
  );
  const [botId, setBotId] = useState("");
  return (
    <Panel data-testid="trial-vehicle">
      <h3>Montar un vehículo</h3>
      <ResourceView resource={bots} label="tus bots" onRetry={reload}>
        {({ items }) => {
          const own = items.filter((b) => b.ownerId === me.id);
          if (own.length === 0) return <EmptyState message="Necesitas un bot para montarle un vehículo." />;
          return (
            <Field label="Bot">
              {(c) => (
                <select {...c} value={botId} onChange={(e) => setBotId(e.target.value)}>
                  <option value="">Elige un bot</option>
                  {own.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          );
        }}
      </ResourceView>
      {botId && <BotVehicles key={botId} botId={botId} variant={variant} />}
    </Panel>
  );
}

function BotVehicles({ botId, variant }: { botId: string; variant: Variant }) {
  const [res, reload] = useResource(() => api<{ items: SavedVehicle[] }>("GET", `/bots/${botId}/vehicles`), [botId]);
  const [start, setStart] = useState<{ n: number; vehicle?: SavedVehicle }>({ n: 0 });
  const [saved, setSaved] = useState("");
  const madeWith = (v: SavedVehicle) =>
    v.catalogId !== variant.id
      ? "otra variante"
      : v.catalogVersion === variant.version
        ? "esta versión"
        : `la versión ${v.catalogVersion}`;
  return (
    <ResourceView resource={res} label="sus vehículos" onRetry={reload}>
      {({ items }) => (
        <>
          <LiveStatus data-testid="vehicle-saved">{saved}</LiveStatus>
          {items.length > 0 && (
            <table className="stack-table" data-testid="bot-vehicles">
              <thead>
                <tr>
                  <th>Vehículo</th>
                  <th>Hecho con</th>
                  <th>Masa</th>
                  <th>Coste</th>
                  <th>Usar</th>
                </tr>
              </thead>
              <tbody>
                {items.map((v) => (
                  <tr key={v.id}>
                    <td>
                      {v.revision}
                      {v.config.name ? ` · ${v.config.name}` : ""}
                    </td>
                    <td>{madeWith(v)}</td>
                    <td>{num(v.totals.massKg)} kg</td>
                    <td>{num(v.totals.costCredits)} créditos</td>
                    <td>
                      <Button
                        onClick={() => setStart({ n: start.n + 1, vehicle: v })}
                        disabled={!findChassis(variant.content, v.config.chassis)}
                        aria-label={`Partir del vehículo ${v.revision}`}
                      >
                        Partir de este
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Editor
            key={start.n}
            botId={botId}
            variant={variant}
            from={start.vehicle?.config}
            onSaved={(v) => {
              setSaved(`Guardado el vehículo ${v.revision}.`);
              reload({ silent: true });
            }}
          />
        </>
      )}
    </ResourceView>
  );
}

function Editor(props: { botId: string; variant: Variant; from?: VehicleConfig; onSaved: (v: SavedVehicle) => void }) {
  const catalog = props.variant.content;
  const [parts, setParts] = useState<model.VehicleParts>(() => {
    if (!props.from) return model.emptyVehicle(refOf(catalog.chassis[0]));
    const { chassis, modules, carried, stock } = props.from;
    return { chassis, modules, carried, stock };
  });
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const figures = model.figuresOf(parts, catalog);
  const slots = findChassis(catalog, parts.chassis)!.slots;
  async function save() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const made = await api<SavedVehicle>("POST", `/bots/${props.botId}/vehicles`, {
        catalogId: props.variant.id,
        catalogVersion: props.variant.version,
        ...(name.trim() ? { name } : {}),
        ...parts,
        stock: parts.stock.filter((s) => s.units !== 0),
      });
      props.onSaved(made);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <Field label="Chasis" hint="Los vehículos de un bot llevan siempre el mismo: para usar otro, crea otro bot.">
        {(c) => (
          <select {...c} value={parts.chassis} onChange={(e) => setParts(model.emptyVehicle(e.target.value))}>
            {catalog.chassis.map((d) => (
              <option key={refOf(d)} value={refOf(d)}>
                {nameIn(catalog.chassis, d)}
              </option>
            ))}
          </select>
        )}
      </Field>
      {slots.map((slot) => {
        const entry = parts.modules.find((m) => m.slot === slot.id);
        const options = model.fitting(slot, catalog);
        const category = entry && findComponent(catalog, entry.moduleId)?.category;
        const mounts = parts.modules.filter((m) => findComponent(catalog, m.moduleId)?.mount);
        return (
          <div key={slot.id}>
            <Field label={model.slotLabel(slot, slots)}>
              {(c) => (
                <select
                  {...c}
                  value={entry?.moduleId ?? ""}
                  onChange={(e) => setParts(model.mountPart(parts, catalog, slot.id, e.target.value))}
                >
                  <option value="">Nada</option>
                  {/* Una pieza que esta variante ya no tiene, o que ya no cabe, se ve en vez de desaparecer. */}
                  {entry && !options.some((d) => refOf(d) === entry.moduleId) && (
                    <option value={entry.moduleId}>{entry.moduleId} (no vale aquí)</option>
                  )}
                  {options.map((d) => (
                    <option key={refOf(d)} value={refOf(d)}>
                      {nameIn(catalog.components, d)} · {num(d.massKg)} kg · {num(d.costCredits)} créditos
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {entry && mounts.length > 0 && (category === "weapon" || category === "sensor") && (
              <Field label={`${model.partName(parts, catalog, entry.instanceId)}: va sobre`}>
                {(c) => (
                  <select
                    {...c}
                    value={entry.linkedTo ?? ""}
                    onChange={(e) => setParts(model.linkTo(parts, entry.instanceId, e.target.value))}
                  >
                    <option value="">El chasis</option>
                    {mounts.map((m) => (
                      <option key={m.instanceId} value={m.instanceId}>
                        {model.partName(parts, catalog, m.instanceId)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            )}
          </div>
        );
      })}
      <Cargo parts={parts} catalog={catalog} onChange={setParts} />
      <FiguresPanel figures={figures} />
      <Field label="Nombre del vehículo (opcional)">
        {(c) => <input {...c} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <FormError error={error} data-testid="vehicle-save-error" />
      <Button onClick={() => void save()} disabled={figures.problems.length > 0} aria-disabled={busy}>
        Guardar el vehículo
      </Button>
    </div>
  );
}

function Cargo(props: {
  parts: model.VehicleParts;
  catalog: VehicleCatalog;
  onChange: (p: model.VehicleParts) => void;
}) {
  const { parts, catalog, onChange } = props;
  const nameOf = (id: string) => model.partName(parts, catalog, id);
  const carriers = parts.modules.flatMap((m) => {
    const spec = findComponent(catalog, m.moduleId)?.carrier;
    return spec ? [{ id: m.instanceId, spec }] : [];
  });
  const boxes = model.boxesOf(parts, catalog);
  if (carriers.length + boxes.length === 0) return null;
  return (
    <section aria-label="Carga">
      <h4>Carga</h4>
      {carriers.map(({ id, spec }) => (
        <div key={id}>
          <p>{nameOf(id)}:</p>
          <ul>
            {parts.carried
              .filter((c) => c.carrier === id)
              .map((c) => (
                <li key={c.instanceId}>
                  {nameOf(c.instanceId)}{" "}
                  <Button
                    onClick={() => onChange(model.removeCarried(parts, catalog, c.instanceId))}
                    aria-label={`Quitar ${nameOf(c.instanceId)}`}
                  >
                    Quitar
                  </Button>
                </li>
              ))}
          </ul>
          {catalog.containers
            .filter((d) => spec.acceptsContainers.includes(d.id))
            .map((d) => (
              <Button
                key={refOf(d)}
                onClick={() => onChange(model.addCarried(parts, id, refOf(d)))}
                aria-label={`Añadir ${d.name} en ${nameOf(id)}`}
              >
                Añadir {nameIn(catalog.containers, d)}
              </Button>
            ))}
        </div>
      ))}
      {boxes.map((b) => {
        const resources = catalog.resources.filter((r) => b.spec.acceptsResources.includes(r.id));
        const held = parts.stock.find((s) => s.container === b.id);
        const known = held && findResource(catalog, held.resourceRef);
        const res = known ?? resources[0];
        if (!res) return null;
        const fits = b.spec.capacityMl / res.volumeMlPerUnit / res.unitsPerDisplay;
        return (
          <div key={b.id}>
            {resources.length > 1 && (
              <Field label={`${b.name}: lleva`}>
                {(c) => (
                  <select
                    {...c}
                    value={refOf(res)}
                    onChange={(e) => onChange(model.setStock(parts, b.id, e.target.value, 0))}
                  >
                    {resources.map((r) => (
                      <option key={refOf(r)} value={refOf(r)}>
                        {nameIn(catalog.resources, r)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            )}
            <NumberField
              label={`${b.name}: ${res.name} (${res.displayUnit})`}
              hint={[
                held && !known ? `Llevaba ${held.resourceRef}, que aquí no existe: escribe cuánto quieres.` : "",
                Number.isFinite(fits) ? `Caben ${num(fits)}.` : "",
                b.spec.feeds ? "" : "Pesa, pero hay que trasvasarlo para usarlo.",
              ]
                .join(" ")
                .trim()}
              value={known ? held.units / res.unitsPerDisplay : 0}
              step="any"
              onChange={(n) => onChange(model.setStock(parts, b.id, refOf(res), Math.round(n * res.unitsPerDisplay)))}
            />
          </div>
        );
      })}
    </section>
  );
}

function FiguresPanel({ figures: f }: { figures: model.Figures }) {
  return (
    <section aria-label="Cómo queda">
      <h4>Cómo queda</h4>
      <ul data-testid="vehicle-figures">
        <li>
          Masa: <strong>{num(f.massKg)} kg</strong> de {num(f.maxMassKg)}
          {f.maxLoadKg !== null && ` · carga de salida ${num(f.loadKg)} de ${num(f.maxLoadKg)} kg`}
        </li>
        <li>
          Coste: <strong>{num(f.costCredits)} créditos</strong>
        </li>
        <li>Dónde va el peso: {f.zones.map((z) => `${model.ZONES[z.zone]} ${num(z.massKg)} kg`).join(", ")}</li>
        {f.volumes.map((v) => (
          <li key={v.id}>
            Volumen, {v.name}: {num(v.usedL)} de {num(v.maxL)} L
          </li>
        ))}
      </ul>
      <LiveStatus data-testid="vehicle-verdict">
        {f.problems.length === 0 ? "Se puede guardar." : "No se puede guardar todavía:"}
      </LiveStatus>
      {f.problems.length > 0 && (
        <ul className="error" data-testid="vehicle-problems">
          {f.problems.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ul>
      )}
      {f.notices.length > 0 && (
        <>
          <p>Ten en cuenta:</p>
          <ul className="warn" data-testid="vehicle-notices">
            {f.notices.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
