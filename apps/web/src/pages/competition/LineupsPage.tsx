/**
 * v1x:D · Alineaciones (`#/lineups?tournament=…&team=…`): reglas del torneo, lo que prepara tu equipo y quién juega cada
 * enfrentamiento cuando ya se puede saber.
 */
import { useState } from "react";
import { api } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, Field, Panel } from "../../ui/primitives.js";
import { RosterPolicyPanel, type PolicyState } from "./RosterPolicyPanel.js";
import { TeamLineupPanel, type TeamOption } from "./TeamLineupPanel.js";
import { when } from "./lineup-model.js";

interface TournamentOption {
  id: string;
  name: string;
  format: string;
}
interface TournamentDetail {
  mapPool?: string[];
  viewerCanManage?: boolean;
}

export function LineupsPage(props: { route: string }) {
  const query = new URLSearchParams(props.route.split("?")[1] ?? "");
  const tournamentId = query.get("tournament") ?? "";
  const teamId = query.get("team") ?? "";
  const go = (t: string, team: string) => {
    location.hash = `#/lineups?${new URLSearchParams({ ...(t && { tournament: t }), ...(team && { team }) })}`;
  };
  const [res, reload] = useResource(async () => {
    const [tournaments, teams] = await Promise.all([
      api<{ items: TournamentOption[] }>("GET", "/tournaments?limit=100"),
      api<{ items: TeamOption[] }>("GET", "/teams?limit=100"),
    ]);
    return {
      tournaments: tournaments.items.filter((t) => t.format === "teams"),
      teams: teams.items.filter((t) => t.isMember),
    };
  }, []);

  return (
    <>
      <h1>Alineaciones</h1>
      <ResourceView resource={res} label="los torneos y tus equipos" onRetry={reload}>
        {({ tournaments, teams }) => (
          <>
            {tournaments.length === 0 && <EmptyState message="No hay torneos por equipos." />}
            <Field label="Torneo">
              {(c) => (
                <select
                  {...c}
                  value={tournamentId}
                  onChange={(e) => go(e.target.value, teamId)}
                  style={{ maxWidth: "100%" }}
                >
                  <option value="">Elige un torneo</option>
                  {/* Un enlace puede traer un torneo que no está entre los 100 últimos. */}
                  {tournamentId && !tournaments.some((t) => t.id === tournamentId) && (
                    <option value={tournamentId}>El torneo del enlace</option>
                  )}
                  {tournaments.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {tournamentId && (
              <Tournament
                key={tournamentId}
                id={tournamentId}
                teams={teams}
                teamId={teamId || (teams.length === 1 ? teams[0].id : "")}
                onTeam={(team) => go(tournamentId, team)}
              />
            )}
          </>
        )}
      </ResourceView>
    </>
  );
}

function Tournament(props: { id: string; teams: TeamOption[]; teamId: string; onTeam: (id: string) => void }) {
  const path = `/tournaments/${encodeURIComponent(props.id)}`;
  const [res, reload] = useResource(async () => {
    const [detail, policy] = await Promise.all([
      api<TournamentDetail>("GET", path),
      api<PolicyState>("GET", `${path}/roster-policy`),
    ]);
    return { detail, hasPolicy: policy.policy !== null };
  }, [path]);
  const team = props.teams.find((t) => t.id === props.teamId);
  return (
    <ResourceView resource={res} label="el torneo" onRetry={reload}>
      {({ detail, hasPolicy }) => (
        <>
          <RosterPolicyPanel
            tournamentId={props.id}
            canManage={detail.viewerCanManage === true}
            onChanged={() => reload({ silent: true })}
          />
          {hasPolicy && (
            <>
              <MatchesPanel path={path} />
              {props.teams.length > 0 && (
                <Field label="Tu equipo">
                  {(c) => (
                    <select {...c} value={team?.id ?? ""} onChange={(e) => props.onTeam(e.target.value)}>
                      <option value="">Elige un equipo</option>
                      {props.teams.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
              )}
              {team && (
                <TeamLineupPanel key={team.id} tournamentId={props.id} team={team} mapPool={detail.mapPool ?? []} />
              )}
            </>
          )}
        </>
      )}
    </ResourceView>
  );
}

interface MatchItem {
  id: string;
  round: number | null;
  slot: string;
}
interface MatchLineups {
  startsAt: string;
  lockAt: string;
  reveal: "at_lock" | "at_start";
  revealed: boolean;
  teams: {
    teamId: string;
    name: string | null;
    starters: { slot: number; name: string | null; version: number | null }[];
  }[];
}

/** Lo mismo que ve cualquiera, también el rival. */
function MatchesPanel({ path }: { path: string }) {
  const [res, reload] = useResource(() => api<{ matches: MatchItem[] }>("GET", `${path}/matches`), [path]);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ResourceView resource={res} label="los enfrentamientos" onRetry={reload}>
      {({ matches }) =>
        matches.length === 0 ? null : (
          <Panel data-testid="public-lineups">
            <h2>Quién juega</h2>
            <ul>
              {matches.map((m) => (
                <li key={m.id}>
                  <Button variant="link" onClick={() => setOpen((o) => (o === m.id ? null : m.id))}>
                    Jornada {m.round} · {m.slot}
                  </Button>
                  {open === m.id && <MatchLineupsView path={`${path}/matches/${encodeURIComponent(m.id)}/lineups`} />}
                </li>
              ))}
            </ul>
          </Panel>
        )
      }
    </ResourceView>
  );
}

function MatchLineupsView({ path }: { path: string }) {
  const [res, reload] = useResource(() => api<MatchLineups>("GET", path), [path]);
  return (
    <ResourceView resource={res} label="las alineaciones" onRetry={reload}>
      {(m) =>
        m.revealed ? (
          <>
            {m.teams.map((t) => (
              <div key={t.teamId}>
                <strong>{t.name ?? "Equipo"}</strong>
                <ol>
                  {t.starters.map((s) => (
                    <li key={s.slot}>
                      {s.name ?? "Bot"}
                      {s.version === null ? "" : ` · v${s.version}`}
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </>
        ) : (
          <p>
            Empieza el {when(m.startsAt)}. Las alineaciones son secretas hasta que{" "}
            {m.reveal === "at_lock" ? `se bloqueen, el ${when(m.lockAt)}` : "empiece la batalla"}.
          </p>
        )
      }
    </ResourceView>
  );
}
