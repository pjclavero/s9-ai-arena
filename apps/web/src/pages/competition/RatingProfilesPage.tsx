/**
 * v1x · Administración → Perfiles de Elo (#/rating-profiles): crear y editar perfiles, elegir el de cada temporada y
 * comparar lo guardado con su recálculo. La API decide todo; aquí sólo se explica y se pide.
 */
import { useState, type FormEvent } from "react";
import { api } from "../../api.js";
import { MODE_NAME } from "../../battle-result.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, Field, FormError, LiveStatus, Panel, StatusBadge } from "../../ui/primitives.js";
import { points } from "../BotRatingSection.js";
import { SCOPES } from "./RatingsPage.js";
import { seasonLabel, type Season } from "./seasons.js";

type CarryPolicy = "reset" | "keep" | "partial";
export interface Profile {
  id: string;
  name: string;
  version: number;
  initial: number;
  k: number;
  modes: string[];
  teamSizes: number[];
  minBattles: number;
  inactivityDays: number | null;
  carry: { policy: CarryPolicy; fraction?: number; fromSeasonId?: string };
  assignable: boolean;
  examples: { evenWin: number; previous: number; opensAt: number };
}
export interface ProfilesView {
  profiles: Profile[];
  seasons: {
    seasonId: string;
    name: string;
    kind: Season["kind"];
    state: Season["state"];
    active: boolean;
    locked: boolean;
    profile: Profile | null;
  }[];
  limits: {
    name: number;
    initial: { min: number; max: number };
    k: { min: number; max: number };
    modes: string[];
    teamSizes: number[];
    minBattles: { min: number; max: number };
    inactivityDays: { min: number; max: number };
    fraction: { min: number; max: number };
  };
  defaults: { initial: number; k: number };
}

const CARRY: Record<CarryPolicy, string> = {
  reset: "Todos empiezan de cero, con el Elo inicial",
  keep: "Cada uno sigue con el Elo de otra temporada",
  partial: "Cada uno conserva una parte (pendiente de revisión)",
};
const sizeName = (n: number) => `${n} contra ${n}`;
const modeName = (m: string) => (MODE_NAME as Record<string, string>)[m] ?? m;

function carryText(p: Profile, seasons: ProfilesView["seasons"]): string {
  if (p.carry.policy === "reset") return "Todos empiezan de cero.";
  const origin = seasons.find((s) => s.seasonId === p.carry.fromSeasonId)?.name ?? p.carry.fromSeasonId;
  const from = `Quien acabó ${origin} con ${p.examples.previous} empieza con ${points(p.examples.opensAt)}.`;
  return p.carry.policy === "keep" ? from : `${from} Conserva el ${Math.round((p.carry.fraction ?? 0) * 100)} %.`;
}

export function RatingProfilesPage() {
  const [res, reload] = useResource<ProfilesView>(() => api<ProfilesView>("GET", "/admin/rating-profiles"), []);
  const [editing, setEditing] = useState<Profile | "new" | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<unknown>, done: string) {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      await work();
      setNotice(done);
      reload({ silent: true });
      return true;
    } catch (e) {
      setError(e);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <section data-testid="rating-profiles-page">
      <h2>Perfiles de Elo</h2>
      <p>
        Un perfil dice cómo se calculan el Elo de cada versión y el de cada equipo en una temporada. El Elo individual
        de los bots no usa perfiles: empieza en 1000 y usa la K de cada torneo.
      </p>
      <LiveStatus busy={busy} data-testid="rating-profiles-notice">
        {notice}
      </LiveStatus>
      <FormError error={error} data-testid="rating-profiles-error" />
      <ResourceView resource={res} label="los perfiles de Elo" onRetry={reload}>
        {(v) => (
          <>
            <Panel>
              <h3>Perfiles</h3>
              {v.profiles.length === 0 && (
                <EmptyState
                  data-testid="rating-profiles-empty"
                  message="No hay perfiles: todas las temporadas usan las reglas de siempre."
                />
              )}
              {v.profiles.map((p) => (
                <article key={p.id} data-testid="rating-profile">
                  <h4>{p.name}</h4>
                  <ul>
                    <li>
                      Empieza en {points(p.initial)}, K {points(p.k)}: ganar a un rival igualado suma{" "}
                      {points(p.examples.evenWin)}.
                    </li>
                    <li>
                      Puntúan {p.modes.map(modeName).join(" y ")}, {p.teamSizes.map(sizeName).join(", ")}.
                    </li>
                    {p.minBattles > 0 && <li>Sin puesto hasta jugar {p.minBattles} batallas.</li>}
                    {p.inactivityDays !== null && <li>Sin puesto tras {p.inactivityDays} días sin jugar.</li>}
                    <li>{carryText(p, v.seasons)}</li>
                  </ul>
                  {!p.assignable && (
                    <p>
                      <StatusBadge variant="warn" data-testid="rating-profile-pending">
                        Propuesto: no se puede usar hasta la revisión deportiva.
                      </StatusBadge>
                    </p>
                  )}
                  <Button onClick={() => setEditing(p)} disabled={busy} aria-label={`Editar ${p.name}`}>
                    Editar
                  </Button>{" "}
                  <Button
                    onClick={() =>
                      void run(() => api("DELETE", `/admin/rating-profiles/${p.id}`), `Perfil «${p.name}» borrado.`)
                    }
                    disabled={busy}
                    aria-label={`Borrar ${p.name}`}
                  >
                    Borrar
                  </Button>
                </article>
              ))}
              {editing === null && (
                <p>
                  <Button onClick={() => setEditing("new")} data-testid="rating-profile-new">
                    Crear un perfil
                  </Button>
                </p>
              )}
              {editing !== null && (
                <ProfileForm
                  key={editing === "new" ? "new" : `${editing.id}-${editing.version}`}
                  view={v}
                  profile={editing === "new" ? null : editing}
                  busy={busy}
                  onCancel={() => setEditing(null)}
                  onSave={async (body) => {
                    const ok = await run(
                      () =>
                        editing === "new"
                          ? api("POST", "/admin/rating-profiles", body)
                          : api("PUT", `/admin/rating-profiles/${editing.id}`, { ...body, version: editing.version }),
                      editing === "new"
                        ? "Perfil creado. Todavía no lo usa ninguna temporada."
                        : "Perfil guardado. Las temporadas que ya lo usan no cambian.",
                    );
                    if (ok) setEditing(null);
                  }}
                />
              )}
            </Panel>
            <SeasonProfiles view={v} busy={busy} run={run} />
            <ComparePanel seasons={v.seasons} />
          </>
        )}
      </ResourceView>
    </section>
  );
}

function ProfileForm(props: {
  view: ProfilesView;
  profile: Profile | null;
  busy: boolean;
  onSave: (body: Record<string, unknown>) => void;
  onCancel: () => void;
}) {
  const { limits: L, defaults, seasons } = props.view;
  const p = props.profile;
  const [name, setName] = useState(p?.name ?? "");
  const [initial, setInitial] = useState(String(p?.initial ?? defaults.initial));
  const [k, setK] = useState(String(p?.k ?? defaults.k));
  const [modes, setModes] = useState<string[]>(p?.modes ?? L.modes);
  const [sizes, setSizes] = useState<number[]>(p?.teamSizes ?? L.teamSizes);
  const [minBattles, setMinBattles] = useState(String(p?.minBattles ?? 0));
  const [inactivity, setInactivity] = useState(p?.inactivityDays ? String(p.inactivityDays) : "");
  const [policy, setPolicy] = useState<CarryPolicy>(p?.carry.policy ?? "reset");
  const [from, setFrom] = useState(p?.carry.fromSeasonId ?? seasons[0]?.seasonId ?? "");
  const [percent, setPercent] = useState(String(Math.round((p?.carry.fraction ?? 0.5) * 100)));
  const toggle = <T,>(list: T[], x: T) => (list.includes(x) ? list.filter((y) => y !== x) : [...list, x]);

  function submit(e: FormEvent) {
    e.preventDefault();
    props.onSave({
      name,
      initial: Number(initial),
      k: Number(k),
      modes,
      teamSizes: sizes,
      minBattles: Number(minBattles),
      inactivityDays: inactivity === "" ? null : Number(inactivity),
      carry: {
        policy,
        ...(policy === "reset" ? {} : { fromSeasonId: from }),
        ...(policy === "partial" ? { fraction: Number(percent) / 100 } : {}),
      },
    });
  }

  return (
    <form onSubmit={submit} data-testid="rating-profile-form">
      <h4>{p ? `Editar «${p.name}»` : "Perfil nuevo"}</h4>
      <Field label="Nombre">
        {(c) => <input {...c} required maxLength={L.name} value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <Field label="Elo inicial">
        {(c) => (
          <input
            {...c}
            type="number"
            required
            {...L.initial}
            step="any"
            value={initial}
            onChange={(e) => setInitial(e.target.value)}
          />
        )}
      </Field>
      <Field label="K" hint="Cuánto puede cambiar el Elo en una batalla. Más alta, cambios más bruscos.">
        {(c) => (
          <input {...c} type="number" required {...L.k} step="any" value={k} onChange={(e) => setK(e.target.value)} />
        )}
      </Field>
      <fieldset>
        <legend>Modos que puntúan</legend>
        {L.modes.map((m) => (
          <label key={m} style={{ display: "block" }}>
            <input type="checkbox" checked={modes.includes(m)} onChange={() => setModes(toggle(modes, m))} />{" "}
            {modeName(m)}
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>Tamaños que puntúan</legend>
        {L.teamSizes.map((n) => (
          <label key={n} style={{ display: "block" }}>
            <input type="checkbox" checked={sizes.includes(n)} onChange={() => setSizes(toggle(sizes, n))} />{" "}
            {sizeName(n)}
          </label>
        ))}
      </fieldset>
      <details>
        <summary>Opciones avanzadas</summary>
        <Field label="Mínimo de batallas para tener puesto">
          {(c) => (
            <input
              {...c}
              type="number"
              required
              {...L.minBattles}
              value={minBattles}
              onChange={(e) => setMinBattles(e.target.value)}
            />
          )}
        </Field>
        <Field label="Días sin jugar para perder el puesto" hint="Vacío: no se pierde nunca. El Elo no baja.">
          {(c) => (
            <input
              {...c}
              type="number"
              {...L.inactivityDays}
              value={inactivity}
              onChange={(e) => setInactivity(e.target.value)}
            />
          )}
        </Field>
        <Field label="Al empezar la temporada">
          {(c) => (
            <select
              {...c}
              data-testid="rating-profile-carry"
              value={policy}
              onChange={(e) => setPolicy(e.target.value as CarryPolicy)}
            >
              {Object.entries(CARRY).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
        {policy !== "reset" && (
          <Field label="Temporada de la que se hereda">
            {(c) => (
              <select {...c} value={from} onChange={(e) => setFrom(e.target.value)}>
                {from && !seasons.some((s) => s.seasonId === from) && <option value={from}>{from}</option>}
                {seasons.map((s) => (
                  <option key={s.seasonId} value={s.seasonId}>
                    {seasonLabel(s)}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {policy === "partial" && (
          <Field
            label="Parte que se conserva (%)"
            hint="De la distancia al Elo inicial. Se puede guardar y ver un ejemplo, pero no usar todavía."
          >
            {(c) => (
              <input
                {...c}
                type="number"
                required
                min={L.fraction.min * 100}
                max={L.fraction.max * 100}
                value={percent}
                onChange={(e) => setPercent(e.target.value)}
              />
            )}
          </Field>
        )}
      </details>
      <p>
        <Button type="submit" disabled={props.busy} data-testid="rating-profile-save">
          Guardar
        </Button>{" "}
        <Button onClick={props.onCancel} disabled={props.busy}>
          Cancelar
        </Button>
      </p>
    </form>
  );
}

const V1 = "";

function SeasonProfiles(props: {
  view: ProfilesView;
  busy: boolean;
  run: (work: () => Promise<unknown>, done: string) => Promise<boolean>;
}) {
  const { seasons, profiles } = props.view;
  const open = seasons.filter((s) => !s.locked);
  const [picked, setPicked] = useState("");
  const season = open.find((s) => s.seasonId === picked) ?? open[0];
  const [profile, setProfile] = useState(V1);
  const usable = profiles.filter((p) => p.assignable);

  function submit(e: FormEvent) {
    e.preventDefault();
    const chosen = usable.find((p) => p.id === profile);
    void props.run(
      () =>
        api("PUT", `/admin/rating-seasons/${encodeURIComponent(season.seasonId)}`, {
          profileId: chosen?.id ?? null,
          ...(chosen ? { profileVersion: chosen.version } : {}),
        }),
      `${season.name} usará ${chosen ? `«${chosen.name}»` : "las reglas de siempre"}.`,
    );
  }

  return (
    <Panel data-testid="rating-seasons">
      <h3>Perfil de cada temporada</h3>
      <p>
        La temporada guarda una copia del perfil. Se puede cambiar hasta su primera batalla puntuada; después, sus
        reglas ya no cambian.
      </p>
      <table className="stack-table">
        <thead>
          <tr>
            <th scope="col">Temporada</th>
            <th scope="col">Perfil</th>
            <th scope="col">Estado</th>
          </tr>
        </thead>
        <tbody>
          {seasons.map((s) => (
            <tr key={s.seasonId} data-testid="rating-season">
              <td data-label="Temporada">
                {seasonLabel(s)}
                {s.active ? " (la vigente)" : ""}
                {s.state === "draft" ? " (sin abrir)" : ""}
              </td>
              <td data-label="Perfil">
                {s.profile ? `${s.profile.name} (versión ${s.profile.version})` : "Reglas de siempre"}
              </td>
              <td data-label="Estado">
                {s.state === "closed"
                  ? "Cerrada: no cambia"
                  : s.locked
                    ? "Con batallas: no cambia"
                    : "Se puede cambiar"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!season ? (
        <EmptyState message="Ninguna temporada admite cambios: crea una en Administración → Temporadas." />
      ) : (
        <form onSubmit={submit} data-testid="rating-season-form">
          <Field label="Temporada" hint="Para una nueva, créala antes en Temporadas y elígelo aquí antes de abrirla.">
            {(c) => (
              <select {...c} value={season.seasonId} onChange={(e) => setPicked(e.target.value)}>
                {open.map((s) => (
                  <option key={s.seasonId} value={s.seasonId}>
                    {seasonLabel(s)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Perfil">
            {(c) => (
              <select {...c} value={profile} onChange={(e) => setProfile(e.target.value)}>
                <option value={V1}>Reglas de siempre (1000 y la K del torneo)</option>
                {usable.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Button type="submit" disabled={props.busy} data-testid="rating-season-save">
            Usar en esta temporada
          </Button>
        </form>
      )}
    </Panel>
  );
}

export interface Comparison {
  ok: boolean;
  beforeScopes: number;
  outsideProfile: number;
  scopes: {
    scope: keyof typeof SCOPES;
    battles: number;
    subjects: number;
    total: number;
    differences: {
      kind: string;
      name: string | null;
      battleId: string | null;
      stored: string | null;
      recomputed: string | null;
    }[];
  }[];
}
const KIND: Record<string, string> = {
  delta: "El cambio de una batalla no es el que da la fórmula",
  chain: "Un cambio no parte de donde acabó el anterior",
  rating: "El Elo no es la suma de sus cambios",
  record: "Las victorias, derrotas y empates no cuadran",
  missing_battle: "Una batalla tenía que puntuar y no lo hizo",
  unexpected_battle: "Puntuó una batalla que no cuenta",
  standings: "La clasificación por puntos no es la que sale al recalcular",
};

function ComparePanel(props: { seasons: ProfilesView["seasons"] }) {
  const [season, setSeason] = useState((props.seasons.find((s) => s.active) ?? props.seasons[0])?.seasonId ?? "");
  const [mode, setMode] = useState("deathmatch");
  const [result, setResult] = useState<Comparison | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function compare(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(
        await api<Comparison>("GET", `/admin/ratings/compare?${new URLSearchParams({ seasonId: season, mode })}`),
      );
    } catch (x) {
      setError(x);
    } finally {
      setBusy(false);
    }
  }
  /** Cambiar lo elegido retira el resultado: no puede parecer de otra temporada. */
  const pick = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setResult(null);
  };

  return (
    <Panel data-testid="rating-compare">
      <h3>Comparar con el recálculo</h3>
      <p>Vuelve a calcular los tres Elo y la clasificación, y enseña lo que no coincida. Sólo mira: no corrige nada.</p>
      <form onSubmit={(e) => void compare(e)}>
        <Field label="Temporada">
          {(c) => (
            <select {...c} value={season} onChange={pick(setSeason)}>
              {props.seasons.map((s) => (
                <option key={s.seasonId} value={s.seasonId}>
                  {seasonLabel(s)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Modo">
          {(c) => (
            <select {...c} value={mode} onChange={pick(setMode)}>
              {Object.entries(MODE_NAME).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Button type="submit" disabled={busy} data-testid="rating-compare-run">
          Comparar
        </Button>
      </form>
      <FormError error={error} data-testid="rating-compare-error" />
      <LiveStatus busy={busy} data-testid="rating-compare-status">
        {busy
          ? "Comparando…"
          : result === null
            ? ""
            : result.ok
              ? "Todo coincide."
              : `Diferencias: ${result.scopes.reduce((n, s) => n + s.total, 0)}.`}
      </LiveStatus>
      {result?.scopes.map((s) => (
        <div key={s.scope} data-testid={`rating-compare-${s.scope}`}>
          <h4>
            {SCOPES[s.scope]}: {s.battles} batallas, {s.total === 0 ? "sin diferencias" : `diferencias: ${s.total}`}
          </h4>
          {s.total > 0 && (
            <table className="stack-table">
              <thead>
                <tr>
                  <th scope="col">Qué pasa</th>
                  <th scope="col">Quién</th>
                  <th scope="col">Guardado</th>
                  <th scope="col">Recalculado</th>
                  <th scope="col">Batalla</th>
                </tr>
              </thead>
              <tbody>
                {s.differences.map((d, i) => (
                  <tr key={i} data-testid="rating-difference">
                    <td data-label="Qué pasa">{KIND[d.kind] ?? d.kind}</td>
                    <td data-label="Quién">{d.name ?? "—"}</td>
                    <td data-label="Guardado">{d.stored ?? "—"}</td>
                    <td data-label="Recalculado">{d.recomputed ?? "—"}</td>
                    <td data-label="Batalla">
                      {d.battleId ? <a href={`#/battles/${encodeURIComponent(d.battleId)}`}>Ver la batalla</a> : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {s.total > s.differences.length && <p className="muted">Se ven las {s.differences.length} primeras.</p>}
        </div>
      ))}
      {result && result.beforeScopes > 0 && (
        <p className="muted" data-testid="rating-compare-before">
          Sólo en el Elo de los bots, por ser anteriores a los otros dos: {result.beforeScopes}.
        </p>
      )}
      {result && result.outsideProfile > 0 && (
        <p className="muted" data-testid="rating-compare-outside">
          Fuera del Elo de versiones y equipos por el perfil de la temporada: {result.outsideProfile}.
        </p>
      )}
    </Panel>
  );
}
