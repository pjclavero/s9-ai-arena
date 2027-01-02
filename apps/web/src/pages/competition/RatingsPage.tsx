/**
 * v1x · #/ratings: los tres Elo —bot, versión y equipo—, cada uno con su lista y su historial, aparte de la
 * clasificación por puntos. Todo el estado va en la dirección (`?scope=&season=&mode=&subject=`), así que cada vista se
 * puede enlazar y el botón «atrás» funciona.
 */
import { useState } from "react";
import { api } from "../../api.js";
import { MODE_NAME } from "../../battle-result.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState } from "../../ui/primitives.js";
import { points } from "../BotRatingSection.js";
import { loadSeasons, seasonLabel } from "./seasons.js";

export const SCOPES = { bot: "Bots", bot_version: "Versiones", team: "Equipos" } as const;
type Scope = keyof typeof SCOPES;

const ABOUT: Record<Scope, string> = {
  bot: "El Elo de cada bot, con todas sus versiones. Es el mismo que enseña la clasificación.",
  bot_version: "Cada versión tiene su propio Elo, contra las versiones rivales. Una versión nueva empieza la suya.",
  team: "El Elo del equipo cambia una vez por batalla, jueguen los que jueguen, y se conserva al cambiar de alineación.",
};
const EMPTY: Record<Scope, string> = {
  bot: "Nadie tiene Elo todavía en esta temporada y este modo.",
  bot_version: "Ninguna versión tiene Elo todavía en esta temporada y este modo.",
  team: "Ningún equipo tiene Elo todavía en esta temporada y este modo. Sólo puntúan los torneos por equipos.",
};
const STATUS = { ranked: "", provisional: "Provisional", inactive: "Inactivo" } as const;

export interface Ladder {
  seasonId: string | null;
  profile: { name: string; initial: number; k: number; minBattles: number; inactivityDays: number | null } | null;
  total: number;
  rows: {
    rank: number | null;
    subjectId: string | null;
    name: string;
    version: number | null;
    rating: number;
    wins: number;
    losses: number;
    draws: number;
    status: keyof typeof STATUS;
  }[];
}
export interface History {
  seasonId: string | null;
  subject: { name: string; version: number | null };
  rating: number | null;
  base: { value: number; fromSeasonId: string | null; inherited: number | null } | null;
  events: {
    battleId: string;
    before: number;
    delta: number;
    after: number;
    reverted: boolean;
    at: string;
    botVersion: number | null;
    rival: { teamId: string; name: string } | null;
    members: { botId: string | null; name: string; version: number | null }[] | null;
  }[];
}

interface View {
  scope: Scope;
  season: string;
  mode: string;
  subject: string | null;
}
/** Lee la dirección; lo que no se entienda vale como si no estuviera. */
export function parseView(route: string): View {
  const q = new URLSearchParams(route.split("?")[1] ?? "");
  const scope = q.get("scope") ?? "";
  const mode = q.get("mode") ?? "";
  return {
    scope: Object.hasOwn(SCOPES, scope) ? (scope as Scope) : "bot",
    season: q.get("season") || "current",
    mode: Object.hasOwn(MODE_NAME, mode) ? mode : "deathmatch",
    subject: q.get("subject"),
  };
}
function hrefOf(v: View): string {
  const q = new URLSearchParams({ scope: v.scope, season: v.season, mode: v.mode });
  if (v.subject) q.set("subject", v.subject);
  return `#/ratings?${q}`;
}
const nameOf = (x: { name: string; version: number | null }) =>
  x.version === null ? x.name : `${x.name} v${x.version}`;
const signed = (n: number) => (n > 0 ? `+${points(n)}` : points(n));
const HISTORY_ROWS = 50;

export function RatingsPage(props: { route: string }) {
  const view = parseView(props.route);
  const go = (patch: Partial<View>) => {
    window.location.hash = hrefOf({ ...view, ...patch });
  };
  // Las que puede ver quien pregunta; si no se pueden leer, queda la vigente.
  const [res] = useResource(loadSeasons, []);
  const list = res.status === "ready" ? res.data : null;
  const current = list?.items.find((s) => s.id === list.currentSeasonId);
  const others = list?.items.filter((s) => s !== current) ?? [];
  const seasonName = (id: string) => list?.items.find((s) => s.id === id)?.name ?? id;

  return (
    <section data-testid="ratings-page">
      <h2>Elo</h2>
      <p>
        El Elo mide el nivel por los rivales a los que se gana. No son los puntos de la{" "}
        <a href="#/ranking">clasificación</a>: ganar un torneo no suma Elo. Las prácticas, los amistosos y las pruebas
        no lo cambian.
      </p>
      <nav aria-label="Qué Elo ver">
        {(Object.keys(SCOPES) as Scope[]).map((s) => (
          <a
            key={s}
            href={hrefOf({ ...view, scope: s, subject: null })}
            aria-current={s === view.scope ? "page" : undefined}
            data-testid={`ratings-scope-${s}`}
            style={{ marginRight: "1rem", fontWeight: s === view.scope ? 700 : 400 }}
          >
            {SCOPES[s]}
          </a>
        ))}
      </nav>
      <p className="muted" data-testid="ratings-about">
        {ABOUT[view.scope]}
      </p>
      <p>
        <label>
          Temporada{" "}
          <select data-testid="ratings-season" value={view.season} onChange={(e) => go({ season: e.target.value })}>
            <option value="current">{current ? `${current.name} (la vigente)` : "la vigente"}</option>
            {others.map((s) => (
              <option key={s.id} value={s.id}>
                {seasonLabel(s)}
              </option>
            ))}
            {/* La de la dirección sale aunque no esté en la lista. */}
            {view.season !== "current" && !others.some((s) => s.id === view.season) && (
              <option value={view.season}>{seasonName(view.season)}</option>
            )}
          </select>
        </label>{" "}
        <label>
          Modo{" "}
          <select data-testid="ratings-mode" value={view.mode} onChange={(e) => go({ mode: e.target.value })}>
            {Object.entries(MODE_NAME).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </p>
      {view.subject ? (
        <SubjectHistory key={props.route} view={view} subject={view.subject} seasonName={seasonName} />
      ) : (
        <LadderTable view={view} />
      )}
    </section>
  );
}

const queryOf = (v: View) => new URLSearchParams({ scope: v.scope, seasonId: v.season, mode: v.mode });

function LadderTable({ view }: { view: View }) {
  const [res, reload] = useResource<Ladder>(
    () => api<Ladder>("GET", `/ratings?${queryOf(view)}`),
    [view.scope, view.season, view.mode],
  );
  return (
    <ResourceView resource={res} label="el Elo" onRetry={reload}>
      {(l) => (
        <>
          <p data-testid="ratings-rules">
            {l.profile ? (
              <>
                Reglas de esta temporada: «{l.profile.name}». Se empieza con {points(l.profile.initial)} y la K es{" "}
                {points(l.profile.k)}.
                {l.profile.minBattles > 0 &&
                  ` Hasta jugar ${l.profile.minBattles} batallas el Elo es provisional y no tiene puesto.`}
                {l.profile.inactivityDays !== null &&
                  ` Tras ${l.profile.inactivityDays} días sin jugar se pierde el puesto, no el Elo.`}
              </>
            ) : (
              "Se empieza con 1000. La K es la de cada torneo: 24 si no se cambia."
            )}
          </p>
          {l.rows.length === 0 ? (
            <EmptyState
              data-testid="ratings-empty"
              message={l.seasonId === null ? "Ahora no hay ninguna temporada oficial abierta." : EMPTY[view.scope]}
            />
          ) : (
            <table className="stack-table" data-testid="ratings-table">
              <thead>
                <tr>
                  <th scope="col">Puesto</th>
                  <th scope="col">{view.scope === "team" ? "Equipo" : "Bot"}</th>
                  <th scope="col">Elo</th>
                  <th scope="col">V-D-E en batallas</th>
                </tr>
              </thead>
              <tbody>
                {l.rows.map((r, i) => (
                  <tr key={r.subjectId ?? `privado-${i}`} data-testid="ratings-row">
                    <td data-label="Puesto">{r.rank ?? STATUS[r.status]}</td>
                    <td data-label={view.scope === "team" ? "Equipo" : "Bot"}>
                      {r.subjectId ? <a href={hrefOf({ ...view, subject: r.subjectId })}>{nameOf(r)}</a> : r.name}
                    </td>
                    <td data-label="Elo">{points(r.rating)}</td>
                    <td data-label="V-D-E en batallas">
                      {r.wins}-{r.losses}-{r.draws}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {l.total > l.rows.length && (
            <p className="muted">
              Se ven los {l.rows.length} primeros de {l.total}.
            </p>
          )}
        </>
      )}
    </ResourceView>
  );
}

function SubjectHistory(props: { view: View; subject: string; seasonName: (id: string) => string }) {
  const { view } = props;
  const [rows, setRows] = useState(HISTORY_ROWS);
  const [res, reload] = useResource<History>(() => {
    const q = queryOf(view);
    q.set("subjectId", props.subject);
    return api<History>("GET", `/ratings/history?${q}`);
  }, [view.scope, view.season, view.mode, props.subject]);
  return (
    <>
      <p>
        <a href={hrefOf({ ...view, subject: null })} data-testid="ratings-back">
          Volver a la lista
        </a>
      </p>
      <ResourceView resource={res} label="el historial" onRetry={reload}>
        {(h) => {
          const events = [...h.events].reverse();
          return (
            <>
              <h3 data-testid="ratings-subject">{nameOf(h.subject)}</h3>
              {h.rating === null || h.base === null || events.length === 0 ? (
                <EmptyState
                  data-testid="ratings-history-empty"
                  message="Sin batallas que puntúen en esta temporada y este modo."
                />
              ) : (
                <>
                  <p>
                    Elo actual: <strong data-testid="ratings-now">{points(h.rating)}</strong>.{" "}
                    <span data-testid="ratings-base">
                      Empezó la temporada con {points(h.base.value)}
                      {h.base.fromSeasonId && `, heredado de ${props.seasonName(h.base.fromSeasonId)}`}.
                    </span>
                  </p>
                  <table className="stack-table" data-testid="ratings-history">
                    <thead>
                      <tr>
                        <th scope="col">Fecha</th>
                        {view.scope === "bot" && <th scope="col">Versión</th>}
                        {view.scope === "team" && <th scope="col">Rival</th>}
                        {view.scope === "team" && <th scope="col">Jugaron</th>}
                        <th scope="col">Antes</th>
                        <th scope="col">Cambio</th>
                        <th scope="col">Después</th>
                        <th scope="col">Batalla</th>
                      </tr>
                    </thead>
                    <tbody>
                      {events.slice(0, rows).map((e) => (
                        <tr key={e.battleId} data-testid="ratings-event">
                          <td data-label="Fecha">{new Date(e.at).toLocaleString()}</td>
                          {view.scope === "bot" && <td data-label="Versión">v{e.botVersion}</td>}
                          {view.scope === "team" && <td data-label="Rival">{e.rival?.name ?? "—"}</td>}
                          {view.scope === "team" && (
                            <td data-label="Jugaron">{(e.members ?? []).map(nameOf).join(", ")}</td>
                          )}
                          <td data-label="Antes">{points(e.before)}</td>
                          <td data-label="Cambio">
                            {signed(e.delta)}
                            {e.reverted ? " (anulado)" : ""}
                          </td>
                          <td data-label="Después">{points(e.after)}</td>
                          <td data-label="Batalla">
                            <a href={`#/battles/${encodeURIComponent(e.battleId)}`}>Ver la batalla</a>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {events.length > rows && (
                    <Button data-testid="ratings-more" onClick={() => setRows(rows + HISTORY_ROWS)}>
                      Ver más ({events.length - rows})
                    </Button>
                  )}
                </>
              )}
            </>
          );
        }}
      </ResourceView>
    </>
  );
}
