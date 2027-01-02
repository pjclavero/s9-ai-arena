/** v2x:H · «Ensayo» (`#/trial`): variantes del catálogo de ensayo, comparar sus números y montar vehículos con ellas. */
import { useState } from "react";
import type { VehicleCatalog } from "../../../../../packages/vehicle-systems/catalog.js";
import { api, type Me } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, Field, FormError, LiveStatus, Panel } from "../../ui/primitives.js";
import { NumberField } from "../competition/ScoringEditor.js";
import { defsOf, differences, fieldsOf, GROUPS, nameIn, refOf, withField, type Group } from "./catalog-fields.js";
import { PracticeForm } from "./PracticeForm.js";
import { VehicleEditor } from "./VehicleEditor.js";

interface VariantSummary {
  id: string;
  name: string;
  latestVersion: number;
  createdAt: string;
}
export interface Variant extends VariantSummary {
  version: number;
  content: VehicleCatalog;
}

export function TrialPage(props: { me: Me; route: string }) {
  const id = /^#\/trial\/([0-9a-f-]+)/.exec(props.route)?.[1];
  return id ? <VariantPage key={id} id={id} me={props.me} /> : <Overview />;
}

function Overview() {
  const [res, reload] = useResource(() => api<{ items: VariantSummary[] }>("GET", "/trial/catalogs"), []);
  return (
    <div>
      <h2>Ensayo</h2>
      <p>
        Prueba piezas nuevas con los números que tú elijas: depósitos que se vacían, bidones, bodegas y monturas
        giratorias. Sólo vale para batallas de práctica; no toca tus bots ni los torneos.
      </p>
      <ResourceView resource={res} label="tus variantes" onRetry={reload}>
        {({ items }) => (
          <Panel>
            <h3>Tus variantes</h3>
            {items.length === 0 ? (
              <EmptyState message="Todavía no tienes ninguna. Crea la primera: parte de unos números de ejemplo." />
            ) : (
              <table className="stack-table" data-testid="trial-variants">
                <thead>
                  <tr>
                    <th>Variante</th>
                    <th>Versión</th>
                    <th>Creada</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((v) => (
                    <tr key={v.id}>
                      <td>
                        <a href={`#/trial/${v.id}`}>{v.name}</a>
                      </td>
                      <td>{v.latestVersion}</td>
                      <td>{new Date(v.createdAt).toLocaleDateString("es-ES")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
        )}
      </ResourceView>
      <CreateVariant />
    </div>
  );
}

/** Con `content`, la copia de una variante; sin él, de los números de ejemplo. */
function CreateVariant(props: { content?: VehicleCatalog }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function create() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const made = await api<Variant>("POST", "/trial/catalogs", {
        name,
        ...(props.content ? { content: props.content } : {}),
      });
      window.location.hash = `#/trial/${made.id}`;
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }
  return (
    <Panel>
      <h3>{props.content ? "Copiar en otra variante" : "Crear una variante"}</h3>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Field label="Nombre">
          {(c) => <input {...c} value={name} maxLength={60} required onChange={(e) => setName(e.target.value)} />}
        </Field>
        <FormError error={error} data-testid="trial-create-error" />
        <Button type="submit" aria-disabled={busy}>
          {props.content ? "Copiar" : "Crear"}
        </Button>
      </form>
    </Panel>
  );
}

const loadVersion = (id: string, version?: number) =>
  api<Variant>("GET", `/trial/catalogs/${id}${version === undefined ? "" : `?version=${version}`}`);

function VariantPage({ id, me }: { id: string; me: Me }) {
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [res, reload] = useResource(() => loadVersion(id, version), [id, version]);
  const [saved, setSaved] = useState("");
  return (
    <div>
      <p>
        <a href="#/trial">← Todas las variantes</a>
      </p>
      <LiveStatus data-testid="trial-saved">{saved}</LiveStatus>
      <ResourceView resource={res} label="la variante" onRetry={reload}>
        {(v) => (
          <>
            <h2>{v.name}</h2>
            <Field
              label="Versión"
              hint="Cada vez que guardas se crea otra. Las anteriores no cambian, ni las batallas que las usaron."
            >
              {(c) => (
                <select {...c} value={v.version} onChange={(e) => setVersion(Number(e.target.value))}>
                  {versionsOf(v).map((n) => (
                    <option key={n} value={n}>
                      {n}
                      {n === v.latestVersion ? " (última)" : ""}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <NumbersEditor
              variant={v}
              onSaved={(n) => {
                setSaved(`Guardada la versión ${n}.`);
                setVersion(n);
              }}
            />
            <Compare variant={v} />
            <VehicleEditor variant={v} me={me} />
            <PracticeForm variant={v} me={me} />
            <CreateVariant content={v.content} />
          </>
        )}
      </ResourceView>
    </div>
  );
}
const versionsOf = (v: VariantSummary) => Array.from({ length: v.latestVersion }, (_, i) => v.latestVersion - i);

function NumbersEditor({ variant, onSaved }: { variant: Variant; onSaved: (version: number) => void }) {
  const [draft, setDraft] = useState(variant.content);
  const [picked, setPicked] = useState(() => `components ${refOf(variant.content.components[0])}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [group, ref] = picked.split(" ") as [Group, string];
  const def = defsOf(draft, group).find((d) => refOf(d) === ref)!;
  const changes = differences(variant.content, draft);
  const old = variant.version !== variant.latestVersion;
  async function save() {
    if (busy || changes.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const made = await api<Variant>("POST", `/trial/catalogs/${variant.id}/versions`, {
        basedOn: variant.latestVersion,
        content: draft,
      });
      onSaved(made.version);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }
  return (
    <Panel data-testid="trial-numbers">
      <h3>Cambiar los números</h3>
      <Field label="Pieza o recurso">
        {(c) => (
          <select {...c} value={picked} onChange={(e) => setPicked(e.target.value)}>
            {(Object.keys(GROUPS) as Group[])
              .filter((g) => defsOf(draft, g).length > 0)
              .map((g) => (
                <optgroup key={g} label={GROUPS[g]}>
                  {defsOf(draft, g).map((d) => (
                    <option key={refOf(d)} value={`${g} ${refOf(d)}`}>
                      {nameIn(defsOf(draft, g), d)}
                    </option>
                  ))}
                </optgroup>
              ))}
          </select>
        )}
      </Field>
      {fieldsOf(def).map((f) => (
        <NumberField
          key={`${picked} ${f.path}`}
          label={`${f.label} (${f.unit})`}
          value={f.value}
          step="any"
          onChange={(n) => setDraft(withField(draft, group, ref, f, n, variant.content))}
        />
      ))}
      {changes.length > 0 && (
        <>
          <h4>Sin guardar</h4>
          <DifferenceTable rows={changes} a="Antes" b="Ahora" />
        </>
      )}
      {old && changes.length > 0 && (
        <p className="warn">
          Partes de la versión {variant.version}, no de la última: la nueva no llevará lo que cambiaste después.
        </p>
      )}
      <FormError error={error} data-testid="trial-save-error" />
      <Button onClick={() => void save()} disabled={changes.length === 0} aria-disabled={busy}>
        Guardar como versión {variant.latestVersion + 1}
      </Button>{" "}
      {changes.length > 0 && <Button onClick={() => setDraft(variant.content)}>Deshacer los cambios</Button>}
    </Panel>
  );
}

const show = (v: number | string, unit: string) =>
  typeof v !== "number"
    ? v
    : Number.isNaN(v)
      ? "vacío"
      : `${v.toLocaleString("es-ES", { maximumFractionDigits: 6 })} ${unit}`;

function DifferenceTable(props: { rows: ReturnType<typeof differences>; a: string; b: string }) {
  return (
    <table className="stack-table" data-testid="trial-differences">
      <thead>
        <tr>
          <th>Pieza o recurso</th>
          <th>Dato</th>
          <th>{props.a}</th>
          <th>{props.b}</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((r) => (
          <tr key={`${r.group} ${r.ref} ${r.label}`}>
            <td>{r.name}</td>
            <td>{r.label || "La ficha entera"}</td>
            <td>{show(r.a, r.unit)}</td>
            <td>{show(r.b, r.unit)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Compara lo que se está viendo con los números de ejemplo, con otra versión suya o con otra variante. */
function Compare({ variant }: { variant: Variant }) {
  const [other, setOther] = useState("");
  const [list] = useResource(() => api<{ items: VariantSummary[] }>("GET", "/trial/catalogs"), []);
  const [res, reload] = useResource(async () => {
    if (other === "") return null;
    if (other === "base") return api<VehicleCatalog>("GET", "/trial/base-catalog");
    const [id, version] = other.split("@");
    return (await loadVersion(id, Number(version))).content;
  }, [other]);
  const others = list.status === "ready" ? list.data.items.filter((v) => v.id !== variant.id) : [];
  return (
    <Panel data-testid="trial-compare">
      <h3>Comparar</h3>
      <Field label={`${variant.name}, versión ${variant.version}, con`}>
        {(c) => (
          <select {...c} value={other} onChange={(e) => setOther(e.target.value)}>
            <option value="">Elige con qué</option>
            <option value="base">Los números de ejemplo</option>
            {versionsOf(variant)
              .filter((n) => n !== variant.version)
              .map((n) => (
                <option key={n} value={`${variant.id}@${n}`}>
                  Su versión {n}
                </option>
              ))}
            {others.flatMap((v) =>
              versionsOf(v).map((n) => (
                <option key={`${v.id}@${n}`} value={`${v.id}@${n}`}>
                  {v.name}, versión {n}
                </option>
              )),
            )}
          </select>
        )}
      </Field>
      {list.status === "error" && <p className="warn">No se pudieron cargar tus otras variantes.</p>}
      <ResourceView resource={res} label="la otra versión" onRetry={reload}>
        {(content) => {
          if (content === null) return null;
          const rows = differences(content, variant.content);
          return rows.length === 0 ? (
            <p>Son iguales.</p>
          ) : (
            <DifferenceTable rows={rows} a="La otra" b={`Versión ${variant.version}`} />
          );
        }}
      </ResourceView>
    </Panel>
  );
}
