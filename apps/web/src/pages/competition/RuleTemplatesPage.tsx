/**
 * v1x:B · «Reglas de puntos» (#/rule-templates). Modo básico: las plantillas de la plataforma, qué hace cada una y una
 * tabla de ejemplo. Modo avanzado: duplicar, editar como versión nueva, importar, exportar y archivar.
 */
import { useState, type ChangeEvent } from "react";
import { api } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, Field, Panel } from "../../ui/primitives.js";
import type { ScoringRules } from "../../../../../packages/competition/contracts.js";
import { LIMITABLE_FIELDS, type OrganizerLimits } from "../../../../../packages/competition/templates.js";
import { NumberField, ScoringEditor } from "./ScoringEditor.js";
import { PointsTable, type PointsTableRow } from "./PointsTable.js";
import { RulesError } from "./RulesError.js";
import { KIND_HELP, KIND_LABEL, describeRules, fieldLabel, type RuleTemplate } from "./rules-labels.js";

const MAX_FILE_BYTES = 64 * 1024;

export function RuleTemplatesPage() {
  const [list, reload] = useResource(() => api<{ items: RuleTemplate[] }>("GET", "/rule-templates"), []);
  const [advanced, setAdvanced] = useState(false);
  const refresh = () => reload({ silent: true });
  return (
    <section data-testid="rule-templates">
      <h2>Reglas de puntos</h2>
      <p>
        Una plantilla dice cuántos puntos da cada resultado y cómo se deshacen los empates. Se elige en la ficha de cada
        torneo y queda fijada al cerrar las inscripciones: cambiar después la plantilla no cambia ese torneo.
      </p>
      <p>
        <label>
          <input type="checkbox" checked={advanced} onChange={(e) => setAdvanced(e.target.checked)} /> Modo avanzado:
          crear y editar plantillas
        </label>
      </p>
      {advanced && <ImportTemplate onDone={refresh} />}
      <ResourceView resource={list} label="las plantillas" onRetry={reload}>
        {({ items }) => {
          const shown = items.filter((t) => advanced || (t.scope === "platform" && !t.archived));
          return shown.length === 0 ? (
            <EmptyState message="No hay plantillas." />
          ) : (
            shown.map((t) => <TemplateCard key={t.templateId} template={t} advanced={advanced} onChanged={refresh} />)
          );
        }}
      </ResourceView>
    </section>
  );
}

function TemplateCard(props: { template: RuleTemplate; advanced: boolean; onChanged: () => void }) {
  const t = props.template;
  const [preview, setPreview] = useState<PointsTableRow[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [copyName, setCopyName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const path = `/rule-templates/${encodeURIComponent(t.templateId)}`;

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  const togglePreview = () =>
    preview
      ? setPreview(null)
      : void run(async () => {
          const body = { kind: t.kind, scoring: t.scoring };
          setPreview((await api<{ rows: PointsTableRow[] }>("POST", "/rule-templates/preview", body)).rows);
        });
  const owner = t.scope === "platform" ? "de la plataforma" : t.mine ? "tuya" : `de ${t.ownerName ?? "otra cuenta"}`;

  return (
    <Panel data-testid="rule-template">
      <h3>
        {t.name} <small>({KIND_LABEL[t.kind]})</small>
      </h3>
      <p>{KIND_HELP[t.kind]}</p>
      <ul>
        {describeRules(t.kind, t.scoring).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {props.advanced && (
        <p>
          <small>
            Versión {t.version} · {owner}
            {t.archived && " · archivada, no se puede elegir"}
          </small>
        </p>
      )}
      <p>
        <Button onClick={togglePreview} aria-disabled={busy}>
          {preview ? "Ocultar el ejemplo" : "Ver un ejemplo"}
        </Button>{" "}
        {props.advanced && (
          <>
            {t.editable && (
              <>
                <Button onClick={() => setEditing(!editing)}>{editing ? "Dejar de editar" : "Editar"}</Button>{" "}
                <Button
                  aria-disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await api("PUT", `${path}/archive`, { archived: !t.archived });
                      props.onChanged();
                    })
                  }
                >
                  {t.archived ? "Recuperar" : "Archivar"}
                </Button>{" "}
              </>
            )}
            <Button onClick={() => setCopyName(copyName === null ? `${t.name} (copia)`.slice(0, 64) : null)}>
              Duplicar
            </Button>{" "}
            <Button
              aria-disabled={busy}
              onClick={() =>
                void run(async () => saveJson(`plantilla-${t.kind}.json`, await api("GET", `${path}/export`)))
              }
            >
              Exportar
            </Button>
          </>
        )}
      </p>
      {props.advanced && copyName !== null && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api("POST", `${path}/duplicate`, { name: copyName });
              setCopyName(null);
              props.onChanged();
            });
          }}
        >
          <Field label="Nombre de la copia">
            {(c) => (
              <input {...c} value={copyName} maxLength={64} required onChange={(e) => setCopyName(e.target.value)} />
            )}
          </Field>
          <Button type="submit" aria-disabled={busy}>
            Crear la copia
          </Button>
        </form>
      )}
      <RulesError error={error} />
      {preview && (
        <PointsTable
          rows={preview}
          caption={
            t.kind === "championship"
              ? "Ejemplo con participantes inventados: ocho torneos y el último vale doble"
              : "Ejemplo con participantes y resultados inventados"
          }
        />
      )}
      {props.advanced && editing && t.editable && (
        <TemplateEditor
          key={t.version}
          template={t}
          onSaved={() => {
            setEditing(false);
            setPreview(null);
            props.onChanged();
          }}
        />
      )}
    </Panel>
  );
}

function TemplateEditor(props: { template: RuleTemplate; onSaved: () => void }) {
  const t = props.template;
  const [name, setName] = useState(t.name);
  const [scoring, setScoring] = useState<ScoringRules>(t.scoring);
  const [limits, setLimits] = useState<OrganizerLimits>(t.organizerLimits);
  const [preview, setPreview] = useState<PointsTableRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const platform = t.scope === "platform";

  async function send(save: boolean) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (save) {
        await api("POST", `/rule-templates/${encodeURIComponent(t.templateId)}/versions`, {
          expectedVersion: t.version,
          name,
          scoring,
          ...(platform ? { organizerLimits: limits } : {}),
        });
        props.onSaved();
      } else {
        const r = await api<{ rows: PointsTableRow[] }>("POST", "/rule-templates/preview", { kind: t.kind, scoring });
        setPreview(r.rows);
      }
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      data-testid="template-editor"
      onSubmit={(e) => {
        e.preventDefault();
        void send(true);
      }}
    >
      <h4>Editar</h4>
      <p>
        Al guardar se crea la versión {t.version + 1}. Los torneos que ya tienen reglas elegidas siguen con las suyas.
      </p>
      <Field label="Nombre">
        {(c) => <input {...c} value={name} maxLength={64} required onChange={(e) => setName(e.target.value)} />}
      </Field>
      <ScoringEditor kind={t.kind} value={scoring} onChange={setScoring} limits={platform ? null : t.organizerLimits} />
      {platform && <LimitsEditor kind={t.kind} value={limits} onChange={setLimits} />}
      <RulesError error={error} />
      <Button onClick={() => void send(false)} aria-disabled={busy}>
        Probar con el ejemplo
      </Button>{" "}
      <Button type="submit" aria-disabled={busy}>
        Guardar como versión {t.version + 1}
      </Button>
      {preview && <PointsTable rows={preview} caption="Ejemplo con las reglas que estás editando" />}
    </form>
  );
}

const CHAMPIONSHIP_FIELDS: readonly string[] = ["byPosition", "bestResults", "minParticipation", "tiebreakers"];

/** Lo que la administración deja cambiar a quien organiza. Lo que no se marca queda fijo. */
function LimitsEditor(props: {
  kind: RuleTemplate["kind"];
  value: OrganizerLimits;
  onChange: (l: OrganizerLimits) => void;
}) {
  const champ = props.kind === "championship";
  const fields = LIMITABLE_FIELDS.filter(
    (f) => f === "tiebreakers" || CHAMPIONSHIP_FIELDS.includes(f) === champ,
  ).filter((f) => f !== "multiplier" || (props.kind !== "friendly" && props.kind !== "training"));
  return (
    <fieldset data-testid="limits-editor">
      <legend>Qué puede cambiar quien organiza</legend>
      {fields.map((f) => {
        const limit = Object.hasOwn(props.value, f) ? props.value[f] : undefined;
        const set = (patch: { min?: number; max?: number }) => {
          const next = { ...limit, ...patch };
          for (const k of ["min", "max"] as const) if (Number.isNaN(next[k])) delete next[k];
          props.onChange({ ...props.value, [f]: next });
        };
        return (
          <div key={f}>
            <label>
              <input
                type="checkbox"
                checked={limit !== undefined}
                onChange={(e) => {
                  const { [f]: _old, ...rest } = props.value;
                  props.onChange(e.target.checked ? { ...rest, [f]: {} } : rest);
                }}
              />{" "}
              {fieldLabel(f)}
            </label>
            {limit && f !== "tiebreakers" && (
              <>
                <NumberField
                  label={`${fieldLabel(f)}: mínimo`}
                  step={0.25}
                  value={limit.min ?? NaN}
                  onChange={(min) => set({ min })}
                />
                <NumberField
                  label={`${fieldLabel(f)}: máximo`}
                  step={0.25}
                  value={limit.max ?? NaN}
                  onChange={(max) => set({ max })}
                />
              </>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}

function ImportTemplate(props: { onDone: () => void }) {
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState("");
  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    setError(null);
    setDone("");
    try {
      if (file.size > MAX_FILE_BYTES) throw new Error("El fichero es demasiado grande para ser una plantilla");
      let body: unknown;
      try {
        body = JSON.parse(await file.text());
      } catch {
        throw new Error("El fichero no es un JSON válido");
      }
      const t = await api<RuleTemplate>("POST", "/rule-templates/import", body);
      setDone(`Importada: ${t.name}`);
      props.onDone();
    } catch (err) {
      setError(err);
    } finally {
      input.value = ""; // permite volver a elegir el mismo fichero
    }
  }
  return (
    <Panel data-testid="import-template">
      <Field label="Importar una plantilla" hint="El fichero que da «Exportar». Se crea una plantilla nueva.">
        {(c) => <input {...c} type="file" accept="application/json,.json" onChange={(e) => void onFile(e)} />}
      </Field>
      {done && <p role="status">{done}</p>}
      <RulesError error={error} />
    </Panel>
  );
}

function saveJson(name: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
