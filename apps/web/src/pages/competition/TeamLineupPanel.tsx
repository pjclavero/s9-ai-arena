/** v1x:D · Lo que prepara un equipo: suplentes, versiones, alineación por defecto, cada enfrentamiento e historial. */
import { useState } from "react";
import type { Formation } from "../../../../../packages/competition/contracts.js";
import { api } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, Field, FormError, LiveStatus, Panel, StatusBadge } from "../../ui/primitives.js";
import { LineupEditor } from "./LineupEditor.js";
import {
  historyText,
  parseRef,
  reasonText,
  refValue,
  SIDE_LABEL,
  SOURCE_LABEL,
  timeLeft,
  when,
  type Choice,
  type Preset,
  type TeamLineups,
  type TeamMatch,
} from "./lineup-model.js";

export interface TeamOption {
  id: string;
  name: string;
  isMember?: boolean;
  bots?: { id: string; name: string; mine?: boolean }[];
}

export function TeamLineupPanel(props: { tournamentId: string; team: TeamOption; mapPool: string[] }) {
  const base = `/tournaments/${encodeURIComponent(props.tournamentId)}/teams/${encodeURIComponent(props.team.id)}`;
  const presetsPath = `/teams/${encodeURIComponent(props.team.id)}/lineup-presets`;
  const [view, reload] = useResource(() => api<TeamLineups>("GET", `${base}/lineups`), [base]);
  const [presets, reloadPresets] = useResource(() => api<{ items: Preset[] }>("GET", presetsPath), [presetsPath]);
  const list = presets.status === "ready" ? presets.data.items : [];
  const [mine] = useResource(async () => (await api<{ items: Formation[] }>("GET", "/formations")).items, []);
  const formations = mine.status === "ready" ? mine.data.filter((f) => f.ownerTeamId === props.team.id) : [];
  // El editor se vuelve a montar con lo guardado: la confirmación vive aquí para que no se pierda.
  const [done, setDone] = useState(false);
  const saved = () => {
    setDone(true);
    reload({ silent: true });
  };

  return (
    <ResourceView resource={view} label="las alineaciones del equipo" onRetry={reload}>
      {(data) => {
        const name = (id: string) => data.roster.find((b) => b.botId === id)?.name ?? "un bot que ya no está";
        const current: Choice = data.default.lineup ?? data.default.fallback;
        return (
          <>
            {view.status === "ready" && view.staleError && (
              <p role="alert" className="error">
                No se pudo actualizar: lo que ves puede estar desfasado.
              </p>
            )}
            <LiveStatus>{done ? "Cambios guardados." : ""}</LiveStatus>
            <Panel data-testid="lineup-roster">
              <h2>Plantilla de {data.team.name}</h2>
              <ul>
                {data.roster.map((b) => (
                  <li key={b.botId}>
                    {b.name} · {b.reserve ? "suplente" : "titular inscrito"} ·{" "}
                    {b.versions.map((v) => (
                      <span key={v.version}>
                        v{v.version}{" "}
                        {v.unavailable && (
                          <StatusBadge variant="warn">no puede jugar: {reasonText(v.unavailable)}</StatusBadge>
                        )}{" "}
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
              {data.reservesEditable && data.policy.maxReserves > 0 && (
                <ReservesForm key={reservesKey(data)} base={base} data={data} team={props.team} onSaved={saved} />
              )}
              <VersionForm base={base} data={data} onSaved={saved} />
            </Panel>

            <Panel data-testid="lineup-default">
              <h2>Alineación por defecto</h2>
              <p>Juega siempre que no prepares otra, aunque no estés conectado.</p>
              {data.default.editable ? (
                <LineupEditor
                  key={data.default.lineup?.version ?? 0}
                  title="Por defecto"
                  policy={data.policy}
                  caps={data.limits}
                  roster={data.roster}
                  initial={current}
                  formation={data.default.lineup?.formation}
                  formations={formations}
                  version={data.default.lineup?.version ?? 0}
                  presets={list}
                  path={`${base}/lineups/default`}
                  onSaved={saved}
                />
              ) : (
                <>
                  <ChoiceList choice={current} name={name} />
                  {data.canEdit && (
                    <p>
                      <small>Quedó fijada al cerrar las inscripciones.</small>
                    </p>
                  )}
                </>
              )}
              <Issues data={data.default.lineup} name={name} />
              {data.canEdit && (
                <PresetForm
                  path={presetsPath}
                  choice={current}
                  mode={data.tournament.mode}
                  mapPool={props.mapPool}
                  presets={list}
                  onSaved={() => reloadPresets({ silent: true })}
                />
              )}
            </Panel>

            <section aria-label="Enfrentamientos">
              <h2>Enfrentamientos</h2>
              {data.matches.length === 0 && (
                <EmptyState message="Aún no hay calendario. Aparecerá al cerrar las inscripciones." />
              )}
              {data.matches.map((m) => (
                <MatchCard
                  key={m.matchId}
                  match={m}
                  data={data}
                  presets={list}
                  formations={formations}
                  base={base}
                  name={name}
                  onSaved={saved}
                />
              ))}
              <Button variant="link" onClick={() => reload()}>
                Actualizar
              </Button>
            </section>

            <details data-testid="lineup-history">
              <summary>Historial del equipo</summary>
              {data.history.length === 0 && <p>Todavía no hay cambios.</p>}
              <ul>
                {data.history.map((h) => (
                  <li key={h.id}>
                    {when(h.at)} · {historyText(h, name)}
                    {h.by ? ` · ${h.by}` : ""}
                  </li>
                ))}
              </ul>
            </details>
          </>
        );
      }}
    </ResourceView>
  );
}

const reservesKey = (d: TeamLineups) => d.default.fallback.reserves.map(refValue).join();

function ChoiceList({ choice, name }: { choice: Choice; name: (id: string) => string }) {
  return (
    <>
      <ol>
        {choice.starters.map((s) => (
          <li key={s.slot}>
            {name(s.bot.botId)} · v{s.bot.version}
          </li>
        ))}
      </ol>
      {choice.reserves.length > 0 && (
        <p>Suplentes, por orden: {choice.reserves.map((r) => `${name(r.botId)} · v${r.version}`).join(", ")}</p>
      )}
    </>
  );
}

function Issues({ data, name }: { data: TeamLineups["default"]["lineup"]; name: (id: string) => string }) {
  if (!data?.issues.length) return null;
  return (
    <div role="alert" className="warn">
      <strong>Revisa esta alineación:</strong>
      <ul>
        {data.issues.map((i, n) => (
          <li key={n}>
            {i.botId ? `${name(i.botId)}: ` : ""}
            {i.reason ? reasonText(i.reason) : i.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

function MatchCard(props: {
  match: TeamMatch;
  data: TeamLineups;
  presets: Preset[];
  formations: Formation[];
  base: string;
  name: (id: string) => string;
  onSaved: () => void;
}) {
  const { match: m, data, name } = props;
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const path = `${props.base}/lineups/${encodeURIComponent(m.matchId)}`;
  async function clear() {
    setError(null);
    try {
      await api("DELETE", `${path}?version=${m.lineup?.version ?? 0}`);
      props.onSaved();
    } catch (e) {
      setError(e);
    }
  }
  const resolution = m.lineup?.resolution;
  return (
    <Panel data-testid={`lineup-match-${m.matchId}`}>
      <h3>
        Jornada {m.round} · contra {m.opponent ?? "otro equipo"} ({SIDE_LABEL[m.side]})
      </h3>
      <p>
        Empieza el {when(m.startsAt)}.{" "}
        {m.started ? (
          <StatusBadge variant="neutral">Ya se ha jugado o está en juego</StatusBadge>
        ) : m.locked ? (
          <StatusBadge variant="warn">Alineación bloqueada</StatusBadge>
        ) : (
          <StatusBadge variant="ok">
            Se bloquea el {when(m.lockAt)} (faltan {timeLeft(data.serverTime, m.lockAt)})
          </StatusBadge>
        )}
      </p>
      {m.lineup ? (
        <ChoiceList choice={m.lineup} name={name} />
      ) : (
        <p>{m.locked ? "Juega la alineación por defecto." : "Sin preparar: jugará la alineación por defecto."}</p>
      )}
      {resolution && <p>Se usa {SOURCE_LABEL[resolution.source]}.</p>}
      {resolution?.substitutions.map((s) => (
        <p key={s.out}>
          {name(s.in)} sustituye a {name(s.out)}: {reasonText(s.reason)}.
        </p>
      ))}
      {m.lineup?.formation && <p>Formación: {m.lineup.formation.name}.</p>}
      <Issues data={m.lineup} name={name} />
      <FormError error={error} />
      {m.editable && (
        <>
          <Button onClick={() => setOpen((o) => !o)}>{open ? "Cerrar" : m.lineup ? "Cambiar" : "Preparar"}</Button>{" "}
          {m.lineup && (
            <Button variant="link" onClick={() => void clear()}>
              Volver a la de por defecto
            </Button>
          )}
          {open && (
            <LineupEditor
              key={m.lineup?.version ?? 0}
              title={`Jornada ${m.round}`}
              policy={data.policy}
              caps={data.limits}
              roster={data.roster}
              initial={m.lineup ?? data.default.lineup ?? data.default.fallback}
              formation={(m.lineup ?? data.default.lineup)?.formation}
              formations={props.formations}
              version={m.lineup?.version ?? 0}
              presets={props.presets}
              path={path}
              onSaved={props.onSaved}
            />
          )}
        </>
      )}
    </Panel>
  );
}

interface VersionItem {
  version: number;
  state: string;
}
const published = (items: VersionItem[]) =>
  (Array.isArray(items) ? items : [])
    .filter((v) => v.state === "published" || v.state === "frozen")
    .map((v) => v.version);

/** Suplentes: los propios, con su última versión publicada; los de otros, con la que su dueño autorizó. */
function ReservesForm(props: { base: string; data: TeamLineups; team: TeamOption; onSaved: () => void }) {
  const { data, team } = props;
  const starting = new Set(data.roster.filter((b) => !b.reserve).map((b) => b.botId));
  const free = (team.bots ?? []).filter((b) => !starting.has(b.id));
  const [res, reload] = useResource(async () => {
    const consents = await api<{ items: { botId: string; version: number }[] }>(
      "GET",
      `/tournaments/${encodeURIComponent(data.tournament.id)}/team-consents?teamId=${encodeURIComponent(team.id)}`,
    );
    const choices = await Promise.all(
      free.map(async (b) => {
        const version = b.mine
          ? Math.max(0, ...published(await api<VersionItem[]>("GET", `/bots/${encodeURIComponent(b.id)}/versions`)))
          : (consents.items.find((c) => c.botId === b.id)?.version ?? 0);
        return version > 0 ? [{ botId: b.id, version, name: b.name }] : [];
      }),
    );
    return choices.flat();
  }, [data.tournament.id, team.id]);
  const now = data.default.fallback.reserves.map(refValue);
  const [chosen, setChosen] = useState(() => Array.from({ length: data.policy.maxReserves }, (_, i) => now[i] ?? ""));
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await api("PUT", `${props.base}/roster`, {
        reserves: chosen.filter(Boolean).map((v) => parseRef(v)!),
        version: data.reservesVersion,
      });
      props.onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  }
  return (
    <ResourceView resource={res} label="los bots del equipo" onRetry={reload}>
      {(choices) => {
        const values = new Map(choices.map((c) => [refValue(c), `${c.name} · v${c.version}`]));
        // Uno ya registrado con otra versión sigue en la lista: guardar no lo cambia sin querer.
        for (const r of data.default.fallback.reserves)
          if (!values.has(refValue(r)))
            values.set(refValue(r), `${data.roster.find((b) => b.botId === r.botId)?.name ?? "Bot"} · v${r.version}`);
        return (
          <fieldset disabled={saving}>
            <legend>Registrar suplentes</legend>
            <p>
              <small>
                Un bot de otra persona sale aquí cuando su dueño lo autoriza en la ficha del torneo. Se registran con
                las inscripciones abiertas.
              </small>
            </p>
            {chosen.map((v, i) => (
              <Field key={i} label={`Suplente registrado ${i + 1}`}>
                {(c) => (
                  <select
                    {...c}
                    value={v}
                    onChange={(e) => setChosen((x) => x.map((old, j) => (j === i ? e.target.value : old)))}
                  >
                    <option value="">Nadie</option>
                    {[...values].map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            ))}
            <FormError error={error} />
            <Button onClick={() => void save()} disabled={saving}>
              Guardar suplentes
            </Button>
          </fieldset>
        );
      }}
    </ResourceView>
  );
}

/** Añadir una versión de un bot PROPIO. Qué cambió y si se admite lo decide el servidor. */
function VersionForm(props: { base: string; data: TeamLineups; onSaved: () => void }) {
  const { data } = props;
  const mine = data.roster.filter((b) => b.own);
  const allowed =
    Object.values(data.policy.allow).some(Boolean) && !["finished", "cancelled"].includes(data.tournament.state);
  const [botId, setBotId] = useState("");
  const [version, setVersion] = useState("");
  const [error, setError] = useState<unknown>(null);
  const bot = mine.find((b) => b.botId === botId);
  const [res] = useResource(
    async () =>
      botId ? published(await api<VersionItem[]>("GET", `/bots/${encodeURIComponent(botId)}/versions`)) : [],
    [botId],
  );
  if (!allowed || mine.length === 0) return null;
  const offered =
    res.status === "ready" && bot ? res.data.filter((v) => !bot.versions.some((x) => x.version === v)) : [];
  async function add() {
    setError(null);
    try {
      await api("POST", `${props.base}/roster/${encodeURIComponent(botId)}/versions`, { version: Number(version) });
      setVersion("");
      props.onSaved();
    } catch (e) {
      setError(e);
    }
  }
  return (
    <fieldset>
      <legend>Añadir una versión de un bot tuyo</legend>
      <Field label="Bot">
        {(c) => (
          <select
            {...c}
            value={botId}
            onChange={(e) => {
              setBotId(e.target.value);
              setVersion("");
            }}
          >
            <option value="">Elige…</option>
            {mine.map((b) => (
              <option key={b.botId} value={b.botId}>
                {b.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      {bot && (
        <Field
          label="Versión publicada"
          hint={
            res.status === "ready" && offered.length === 0 ? "No hay otra versión publicada de este bot." : undefined
          }
        >
          {(c) => (
            <select {...c} value={version} onChange={(e) => setVersion(e.target.value)}>
              <option value="">Elige…</option>
              {offered.map((v) => (
                <option key={v} value={v}>
                  v{v}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      {res.status === "error" && <p className="error">No se pudieron cargar las versiones: {res.message}</p>}
      <FormError error={error} />
      <Button onClick={() => void add()} disabled={!version}>
        Añadir versión
      </Button>
    </fieldset>
  );
}

function PresetForm(props: {
  path: string;
  choice: Choice;
  mode: string;
  mapPool: string[];
  presets: Preset[];
  onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [side, setSide] = useState("");
  const [mapId, setMapId] = useState("");
  const [error, setError] = useState<unknown>(null);
  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
      setName("");
      props.onSaved();
    } catch (e) {
      setError(e);
    }
  };
  return (
    <details>
      <summary>Configuraciones guardadas</summary>
      <p>
        <small>
          Guarda los bots y el orden de la alineación por defecto para reutilizarlos en otro enfrentamiento o torneo.
        </small>
      </p>
      <ul>
        {props.presets.map((p) => (
          <li key={p.id}>
            {[p.name, p.side && SIDE_LABEL[p.side], p.mapId].filter(Boolean).join(" · ")}{" "}
            <Button
              variant="link"
              aria-label={`Borrar la configuración ${p.name}`}
              onClick={() => void run(() => api("DELETE", `${props.path}/${encodeURIComponent(p.id)}`))}
            >
              Borrar
            </Button>
          </li>
        ))}
      </ul>
      <Field label="Nombre">
        {(c) => <input {...c} maxLength={48} value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <Field label="Para jugar como">
        {(c) => (
          <select {...c} value={side} onChange={(e) => setSide(e.target.value)}>
            <option value="">Local o visitante</option>
            <option value="home">Local</option>
            <option value="away">Visitante</option>
          </select>
        )}
      </Field>
      {props.mapPool.length > 0 && (
        <Field label="Para el mapa">
          {(c) => (
            <select {...c} value={mapId} onChange={(e) => setMapId(e.target.value)}>
              <option value="">Cualquiera</option>
              {props.mapPool.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      <FormError error={error} />
      <Button
        disabled={!name.trim()}
        onClick={() =>
          void run(() =>
            api("PUT", props.path, {
              name,
              mode: props.mode,
              mapId: mapId || null,
              side: side || null,
              starters: props.choice.starters.map((s) => s.bot.botId),
              reserves: props.choice.reserves.map((r) => r.botId),
            }),
          )
        }
      >
        Guardar configuración
      </Button>
    </details>
  );
}
