/** v1x:D · Editor de una alineación: un selector por puesto y los suplentes en orden de entrada. Se usa con teclado y móvil. */
import { useState } from "react";
import type { Formation } from "../../../../../packages/competition/contracts.js";
import { api } from "../../api.js";
import { Button, Field, FormError } from "../../ui/primitives.js";
import {
  parseRef,
  reasonText,
  refValue,
  SIDE_LABEL,
  teamCapsText,
  type Choice,
  type Preset,
  type RosterBotView,
  type RosterPolicy,
  type SavedLineup,
  type TournamentCaps,
} from "./lineup-model.js";

interface Draft {
  starters: string[];
  reserves: string[];
}
const pad = (xs: string[], n: number) => Array.from({ length: n }, (_, i) => xs[i] ?? "");
const draftOf = (c: Choice, p: RosterPolicy): Draft => ({
  starters: pad(
    Array.from({ length: p.starters }, (_, i) => refValue(c.starters.find((s) => s.slot === i + 1)?.bot)),
    p.starters,
  ),
  reserves: pad(c.reserves.map(refValue), p.maxReserves),
});

function options(roster: RosterBotView[]) {
  return roster.flatMap((b) =>
    b.versions.map((v) => ({
      value: refValue({ botId: b.botId, version: v.version }),
      label: `${b.name} · v${v.version}${v.unavailable ? ` (no puede jugar: ${reasonText(v.unavailable)})` : ""}`,
      disabled: v.unavailable !== null,
    })),
  );
}

export function LineupEditor(props: {
  title: string;
  policy: RosterPolicy;
  caps?: TournamentCaps;
  roster: RosterBotView[];
  initial: Choice;
  formation: SavedLineup["formation"];
  /** Las del equipo. */
  formations: Formation[];
  /** Versión que se leyó; 0 si aún no había nada guardado. */
  version: number;
  presets: Preset[];
  path: string;
  onSaved: () => void;
}) {
  const { policy, roster } = props;
  const [draft, setDraft] = useState<Draft>(() => draftOf(props.initial, policy));
  const [formationId, setFormationId] = useState(props.formation?.formationId ?? "");
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const opts = options(roster);
  const formations = props.formations.filter((f) => !f.map && f.slots.length >= policy.starters);
  const kept = props.formation;

  const set = (part: keyof Draft, i: number, value: string) => {
    setNotice(null);
    setDraft((d) => ({ ...d, [part]: d[part].map((x, j) => (j === i ? value : x)) }));
  };
  const used = [...draft.starters, ...draft.reserves].filter(Boolean).map((v) => parseRef(v)!.botId);
  const repeated = used.find((id, i) => used.indexOf(id) !== i);
  const problem = repeated
    ? `${roster.find((b) => b.botId === repeated)?.name ?? "Un bot"} aparece dos veces`
    : draft.starters.some((v) => !v)
      ? `Elige los ${policy.starters} titulares`
      : null;

  function applyPreset(id: string) {
    const p = props.presets.find((x) => x.id === id);
    if (!p) return;
    // Sin versiones: se usa la más reciente admitida que pueda jugar.
    const ref = (botId: string) => {
      const v = roster.find((b) => b.botId === botId)?.versions.filter((x) => !x.unavailable);
      return v?.length ? refValue({ botId, version: Math.max(...v.map((x) => x.version)) }) : "";
    };
    setDraft({
      starters: pad(p.starters.map(ref), policy.starters),
      reserves: pad(p.reserves.map(ref), policy.maxReserves),
    });
    const missing = [...p.starters, ...p.reserves].filter((b) => !ref(b)).length;
    setNotice(missing > 0 ? `${missing} bots de «${p.name}» no pueden jugar aquí: completa los huecos` : null);
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await api("PUT", props.path, {
        starters: draft.starters.map((v, i) => ({ slot: i + 1, ...parseRef(v)! })),
        reserves: draft.reserves.filter(Boolean).map((v) => parseRef(v)!),
        formationId: formationId || null,
        version: props.version,
      });
      props.onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  }

  const picker = (part: keyof Draft, i: number, label: string, empty: string) => (
    <Field key={`${part}-${i}`} label={label}>
      {(c) => (
        <select
          {...c}
          value={draft[part][i]}
          onChange={(e) => set(part, i, e.target.value)}
          style={{ maxWidth: "100%" }}
        >
          <option value="">{empty}</option>
          {opts.map((o) => (
            <option key={o.value} value={o.value} disabled={o.disabled}>
              {o.label}
            </option>
          ))}
          {/* Lo guardado puede nombrar un bot que ya no está: se ve, para poder cambiarlo. */}
          {draft[part][i] && !opts.some((o) => o.value === draft[part][i]) && (
            <option value={draft[part][i]}>Ya no está en la plantilla</option>
          )}
        </select>
      )}
    </Field>
  );

  return (
    <fieldset disabled={saving}>
      <legend>{props.title}</legend>
      {props.presets.length > 0 && (
        <Field label="Empezar desde una configuración">
          {(c) => (
            <select {...c} value="" onChange={(e) => applyPreset(e.target.value)}>
              <option value="">Elige…</option>
              {props.presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {[p.name, p.side && SIDE_LABEL[p.side], p.mapId].filter(Boolean).join(" · ")}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      {draft.starters.map((_, i) => picker("starters", i, `Titular ${i + 1}`, "Elige un bot"))}
      {teamCapsText(props.caps) && <p data-testid="lineup-caps">{teamCapsText(props.caps)}</p>}
      <Field label="Formación de salida">
        {(c) => (
          <select
            {...c}
            value={formationId}
            onChange={(e) => setFormationId(e.target.value)}
            style={{ maxWidth: "100%" }}
          >
            <option value="">La de la preparación del torneo</option>
            {formations.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
            {kept && !formations.some((f) => f.id === kept.formationId) && (
              <option value={kept.formationId}>{kept.name} (copia guardada)</option>
            )}
          </select>
        )}
      </Field>
      <p>
        <small>
          Cada titular sale en su puesto de la formación; si entra un suplente, ocupa el puesto de quien sustituye.{" "}
          <a href="#/formations">Formaciones del equipo</a>
        </small>
      </p>
      {draft.reserves.map((_, i) => picker("reserves", i, `Suplente ${i + 1}`, "Nadie"))}
      {policy.maxReserves > 0 && (
        <p>
          <small>Si un titular no puede jugar, entra en su puesto el primer suplente disponible, por orden.</small>
        </p>
      )}
      <p role="status" aria-live="polite">
        {problem ?? notice ?? ""}
      </p>
      <FormError error={error} />
      <Button onClick={() => void save()} disabled={saving || !!problem}>
        Guardar alineación
      </Button>
    </fieldset>
  );
}
