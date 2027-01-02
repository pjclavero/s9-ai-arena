/**
 * W-04 · Clasificación por equipos en la ficha de un torneo «Por equipos» (`GET /tournaments/{id}/team-standings`,
 * pública). El orden, los puntos y los desempates son los de la API: aquí no se recalcula ni se reordena nada.
 */
import { useEffect } from "react";
import { api } from "../api.js";
import { useResource, ResourceView } from "../resource.js";
import { EmptyState, Panel } from "../ui/primitives.js";

export interface TeamStanding {
  rank: number;
  teamId?: string | null;
  teamName?: string | null;
  points: number;
  wins: number;
  losses: number;
  draws: number;
  played: number;
  byes: number;
  technical: number;
  scoreDiff: number;
}

/** Refresco silencioso mientras se mira la ficha (la API ya sirve esta tabla con un minuto de caché). */
const STANDINGS_POLL_MS = 30_000;

export function TeamStandings(props: { tournamentId: string }) {
  const [standings, reload] = useResource(async () => {
    const rows = await api<TeamStanding[]>(
      "GET",
      `/tournaments/${encodeURIComponent(props.tournamentId)}/team-standings`,
    );
    return Array.isArray(rows) ? rows : [];
  }, [props.tournamentId]);
  useEffect(() => {
    const timer = setInterval(() => reload({ silent: true }), STANDINGS_POLL_MS);
    return () => clearInterval(timer);
  }, [reload]);

  return (
    <Panel data-testid="team-standings">
      <h3>Clasificación por equipos</h3>
      {standings.status === "ready" && standings.staleError !== undefined && (
        <p className="warn" data-testid="team-standings-stale">
          No se pudo actualizar la clasificación: lo que ves puede estar desfasado.
        </p>
      )}
      <ResourceView resource={standings} label="la clasificación por equipos" onRetry={reload}>
        {(rows) =>
          rows.length === 0 ? (
            <EmptyState data-testid="team-standings-empty" message="Todavía no hay equipos en la clasificación." />
          ) : (
            <>
              <table className="stack-table" data-testid="team-standings-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Equipo</th>
                    <th>Puntos</th>
                    <th>V-D-E</th>
                    <th>Jugados</th>
                    <th>Descansos</th>
                    <th>Sin resultado</th>
                    <th>Diferencia</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.rank} data-testid="team-standing">
                      <td data-label="#">{r.rank}</td>
                      <td data-label="Equipo">{r.teamName ?? "Sin equipo"}</td>
                      <td data-label="Puntos">{r.points}</td>
                      <td data-label="V-D-E">
                        {r.wins}-{r.losses}-{r.draws}
                      </td>
                      <td data-label="Jugados">{r.played}</td>
                      <td data-label="Descansos">{r.byes}</td>
                      <td data-label="Sin resultado">{r.technical}</td>
                      <td data-label="Diferencia">{r.scoreDiff}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p>
                <small>
                  V-D-E: enfrentamientos ganados, perdidos y empatados. Descansos: rondas sin rival. Sin resultado:
                  enfrentamientos que terminaron por un problema técnico o cuyas batallas se anularon; no puntúan.
                  Diferencia: puntuación a favor menos en contra.
                </small>
              </p>
            </>
          )
        }
      </ResourceView>
    </Panel>
  );
}
