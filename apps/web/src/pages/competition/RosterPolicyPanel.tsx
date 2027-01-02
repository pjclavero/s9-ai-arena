/** v1x:D · Política de plantilla de un torneo: resumen para todos y formulario para quien lo gestiona. */
import { useState, type FormEvent } from "react";
import { api } from "../../api.js";
import { plural } from "../../format.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, Field, FormError, Panel } from "../../ui/primitives.js";
import { COMPONENT_LABEL, KIND_LABEL, SCOPE_LABEL, when, type Component, type RosterPolicy } from "./lineup-model.js";

export interface PolicyState {
  tournamentId: string;
  teamSize: number | null;
  policy: RosterPolicy | null;
  version: number;
  editable: boolean;
}
const PARTS = Object.keys(COMPONENT_LABEL) as Component[];

/** Cuándo empieza de verdad la primera jornada, si ya hay calendario: el cierre tardío de inscripciones la retrasa. */
async function firstStart(tournament: string): Promise<string | null> {
  try {
    const { matches } = await api<{ matches: { id: string; round: number | null }[] }>("GET", `${tournament}/matches`);
    const first = matches.reduce((a, m) => ((m.round ?? 0) < (a.round ?? 0) ? m : a));
    const path = `${tournament}/matches/${encodeURIComponent(first.id)}/lineups`;
    return (await api<{ startsAt: string }>("GET", path)).startsAt;
  } catch {
    return null; // sin calendario todavía, o no se ha podido leer: queda la hora prevista
  }
}

export function RosterPolicyPanel(props: { tournamentId: string; canManage: boolean; onChanged: () => void }) {
  const tournament = `/tournaments/${encodeURIComponent(props.tournamentId)}`;
  const path = `${tournament}/roster-policy`;
  const [res, reload] = useResource(async () => {
    const state = await api<PolicyState>("GET", path);
    return { ...state, startsAt: state.policy && (await firstStart(tournament)) };
  }, [path]);
  return (
    <Panel data-testid="roster-policy">
      <h2>Reglas de alineación</h2>
      <ResourceView resource={res} label="las reglas de alineación" onRetry={reload}>
        {(state) => (
          <>
            {state.policy ? (
              <PolicySummary policy={state.policy} startsAt={state.startsAt} />
            ) : (
              <p>Este torneo no usa alineaciones: juegan los bots inscritos, sin suplentes.</p>
            )}
            {props.canManage && state.editable && (
              <PolicyForm
                key={state.version}
                path={path}
                state={state}
                onSaved={() => {
                  reload();
                  props.onChanged();
                }}
              />
            )}
            {props.canManage && !state.editable && state.teamSize !== null && (
              <p>
                <small>Ya no se puede cambiar: hay equipos inscritos o las inscripciones están cerradas.</small>
              </p>
            )}
            {props.canManage && state.teamSize === null && (
              <p>
                <small>Sólo los torneos por equipos con tamaño de equipo fijado admiten alineaciones.</small>
              </p>
            )}
          </>
        )}
      </ResourceView>
    </Panel>
  );
}

function PolicySummary({ policy: p, startsAt }: { policy: RosterPolicy; startsAt: string | null }) {
  const first = startsAt ?? p.firstMatchAt;
  const allowed = PARTS.filter((c) => p.allow[c]).map((c) => {
    const w = p.windows[c];
    const limits = [w?.from && `desde ${when(w.from)}`, w?.until && `hasta ${when(w.until)}`].filter(Boolean);
    return [COMPONENT_LABEL[c], ...limits].join(" ");
  });
  return (
    <ul>
      <li>{KIND_LABEL[p.policy]}</li>
      <li>
        {plural(p.starters, "titular", "titulares")} y{" "}
        {p.maxReserves === 0 ? "ningún suplente" : `hasta ${plural(p.maxReserves, "suplente", "suplentes")}`}
      </li>
      <li>El capitán prepara: {SCOPE_LABEL[p.scope].toLowerCase()}</li>
      <li>
        Las dos alineaciones se bloquean a la vez, {plural(p.lockMinutesBefore, "minuto", "minutos")} antes del inicio
      </li>
      <li>
        {p.maxChanges === null
          ? "Sin límite de cambios"
          : `Hasta ${plural(p.maxChanges, "cambio", "cambios")} por enfrentamiento`}
      </li>
      <li>El rival la ve {p.reveal === "at_lock" ? "cuando se bloquea" : "cuando empieza la batalla"}</li>
      <li>{allowed.length > 0 ? `Se puede actualizar: ${allowed.join("; ")}` : "Los bots no se actualizan"}</li>
      {first && <li>Primer enfrentamiento: {when(first)}</li>}
      {p.roundIntervalMinutes > 0 && <li>Una jornada cada {plural(p.roundIntervalMinutes, "minuto", "minutos")}</li>}
    </ul>
  );
}

/** Fecha ISO ↔ valor de `datetime-local`, en la hora del navegador. */
const toLocal = (iso: string | null | undefined) => {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const toIso = (local: string) => (local ? new Date(local).toISOString() : null);

function PolicyForm(props: { path: string; state: PolicyState; onSaved: () => void }) {
  const p = props.state.policy;
  const [kind, setKind] = useState<RosterPolicy["policy"]>(p?.policy ?? "strategic");
  const [scope, setScope] = useState<RosterPolicy["scope"]>(p?.scope ?? "any_match");
  const [reveal, setReveal] = useState<RosterPolicy["reveal"]>(p?.reveal ?? "at_start");
  const [numbers, setNumbers] = useState({
    maxReserves: String(p?.maxReserves ?? 2),
    lockMinutesBefore: String(p?.lockMinutesBefore ?? 10),
    maxChanges: p?.maxChanges == null ? "" : String(p.maxChanges),
    roundIntervalMinutes: String(p?.roundIntervalMinutes ?? 60),
  });
  const [firstMatchAt, setFirst] = useState(toLocal(p?.firstMatchAt));
  const [parts, setParts] = useState(
    () =>
      Object.fromEntries(
        PARTS.map((c) => [
          c,
          { on: p?.allow[c] ?? false, from: toLocal(p?.windows[c]?.from), until: toLocal(p?.windows[c]?.until) },
        ]),
      ) as Record<Component, { on: boolean; from: string; until: string }>,
  );
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const updates = kind !== "closed" && kind !== "strategic";

  async function send(policy: object | null) {
    setSaving(true);
    setError(null);
    try {
      await api("PUT", props.path, { policy, version: props.state.version });
      props.onSaved();
    } catch (e) {
      setError(e);
      setSaving(false);
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    const on = updates ? PARTS.filter((c) => parts[c].on) : [];
    void send({
      policy: kind,
      scope,
      reveal,
      maxReserves: Number(numbers.maxReserves),
      lockMinutesBefore: Number(numbers.lockMinutesBefore),
      maxChanges: numbers.maxChanges === "" ? null : Number(numbers.maxChanges),
      roundIntervalMinutes: Number(numbers.roundIntervalMinutes),
      firstMatchAt: toIso(firstMatchAt),
      allow: Object.fromEntries(on.map((c) => [c, true])),
      windows: Object.fromEntries(
        on
          .filter((c) => parts[c].from || parts[c].until)
          .map((c) => [c, { from: toIso(parts[c].from), until: toIso(parts[c].until) }]),
      ),
    });
  }
  const number = (key: keyof typeof numbers, label: string, hint?: string) => (
    <Field label={label} hint={hint}>
      {(c) => (
        <input
          {...c}
          type="number"
          min={0}
          inputMode="numeric"
          value={numbers[key]}
          onChange={(e) => setNumbers((n) => ({ ...n, [key]: e.target.value }))}
        />
      )}
    </Field>
  );

  return (
    <form onSubmit={submit} aria-label="Cambiar las reglas de alineación">
      <Field label="Tipo de inscripción">
        {(c) => (
          <select
            {...c}
            value={kind}
            onChange={(e) => setKind(e.target.value as typeof kind)}
            style={{ maxWidth: "100%" }}
          >
            {Object.entries(KIND_LABEL).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        )}
      </Field>
      {kind === "custom" && (
        <Field label="Qué prepara el capitán">
          {(c) => (
            <select {...c} value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
              {Object.entries(SCOPE_LABEL).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      {number("maxReserves", "Máximo de suplentes")}
      {number("lockMinutesBefore", "Minutos de bloqueo antes del inicio")}
      {number(
        "maxChanges",
        "Cambios por enfrentamiento",
        "Vacío = sin límite. Se cuentan respecto a la alineación por defecto.",
      )}
      <Field label="Primer enfrentamiento" hint="Vacío = en cuanto haya calendario y pase el plazo de bloqueo.">
        {(c) => <input {...c} type="datetime-local" value={firstMatchAt} onChange={(e) => setFirst(e.target.value)} />}
      </Field>
      {number("roundIntervalMinutes", "Minutos entre jornadas")}
      <Field label="El rival ve la alineación">
        {(c) => (
          <select {...c} value={reveal} onChange={(e) => setReveal(e.target.value as typeof reveal)}>
            <option value="at_start">Cuando empieza la batalla</option>
            <option value="at_lock">Cuando se bloquea</option>
          </select>
        )}
      </Field>
      {updates && (
        <fieldset>
          <legend>Qué se puede actualizar en un bot inscrito</legend>
          {PARTS.map((c) => {
            const set = (patch: Partial<(typeof parts)[Component]>) =>
              setParts((x) => ({ ...x, [c]: { ...x[c], ...patch } }));
            return (
              <div key={c}>
                <label>
                  <input type="checkbox" checked={parts[c].on} onChange={(e) => set({ on: e.target.checked })} />{" "}
                  {COMPONENT_LABEL[c]}
                </label>
                {parts[c].on && (
                  <>
                    <Field label={`${COMPONENT_LABEL[c]}: desde`} hint="Vacío = sin límite">
                      {(f) => (
                        <input
                          {...f}
                          type="datetime-local"
                          value={parts[c].from}
                          onChange={(e) => set({ from: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field label={`${COMPONENT_LABEL[c]}: hasta`} hint="Vacío = sin límite">
                      {(f) => (
                        <input
                          {...f}
                          type="datetime-local"
                          value={parts[c].until}
                          onChange={(e) => set({ until: e.target.value })}
                        />
                      )}
                    </Field>
                  </>
                )}
              </div>
            );
          })}
        </fieldset>
      )}
      <FormError error={error} />
      <Button type="submit" disabled={saving}>
        Guardar reglas
      </Button>{" "}
      {p && (
        <Button variant="link" disabled={saving} onClick={() => void send(null)}>
          Quitar las alineaciones de este torneo
        </Button>
      )}
    </form>
  );
}
