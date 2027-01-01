/**
 * N6 (entrega A) · Página pública #/ranking: pinta GET /standings?mode=<modo>
 * (contrato getStandings, security: [], x-min-role: visitor — sin cuenta).
 * Sigue el patrón de recurso de R3.7 (ERR-VIS-10) usado por BracketPage y
 * LivePage: un fallo de carga se ANUNCIA (role="alert") con reintento, nunca
 * como lista vacía; una clasificación vacía dice por qué. SIN botones de
 * acción/mutación: página de SOLO LECTURA.
 *
 * R16: EmptyState adopta la primitiva de ui/primitives.tsx. El data-testid se
 * preserva en el elemento raíz del componente para que los tests existentes
 * sigan encontrándolo.
 */
import { useState } from "react";
import { api } from "../api.js";
import { useResource, ResourceView } from "../resource.js";
import { EmptyState } from "../ui/primitives.js";
import { MODE_NAME } from "../battle-result.js";
import { ModeHelpTip } from "../help/sections/rules.js";
import { points } from "./BotRatingSection.js";
import { day, loadSeasons, rulesText, seasonLabel } from "./competition/seasons.js"; // v1x:A
import { RANKING_EMPTY_LINES, RatingTip, VdeTip } from "../help/sections/tournaments.js";

export interface Standing {
  rank: number;
  /** UX-F (DEF-R3) · null = bot privado que no puedes identificar (botName «Bot privado»). */
  botId: string | null;
  botName: string;
  rating: number;
  wins: number;
  losses: number;
  draws: number;
}

// UX-R · las etiquetas viven en battle-result.ts (MODE_NAME) para que crear
// batalla y torneos digan lo mismo que el ranking.
const MODES = Object.entries(MODE_NAME).map(([value, label]) => ({ value, label }));

export function RankingPage() {
  const [mode, setMode] = useState<string>("deathmatch");
  // v1x:A · temporadas. Sin ellas (fallo de carga) se enseña la vigente, como siempre.
  const [seasons, reloadSeasons] = useResource(loadSeasons, []);
  const [chosen, setChosen] = useState<string | null>(null);
  const list = seasons.status === "ready" ? seasons.data : null;
  // Por defecto, la oficial abierta; si no hay, la última oficial cerrada.
  const seasonId = chosen ?? list?.currentSeasonId ?? list?.items.find((s) => s.kind === "official")?.id ?? null;
  const season = list?.items.find((s) => s.id === seasonId);

  return (
    <section>
      <h2>Clasificación</h2>
      <p>
        {list && list.items.length > 0 && (
          <>
            <label>
              Temporada:{" "}
              <select
                data-testid="ranking-season"
                value={seasonId ?? ""}
                onChange={(e) => setChosen(e.target.value || null)}
              >
                {!seasonId && <option value="">Elige una</option>}
                {list.items.map((s) => (
                  <option key={s.id} value={s.id}>
                    {seasonLabel(s)}
                  </option>
                ))}
              </select>
            </label>{" "}
          </>
        )}
        <label>
          Modo:{" "}
          <select data-testid="ranking-mode" value={mode} onChange={(e) => setMode(e.target.value)}>
            {MODES.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <ModeHelpTip mode={mode} />
      </p>
      {/* v1x:C · el Elo de versiones y equipos va aparte de los puntos. */}
      <p>
        <a href="#/ratings" data-testid="ranking-to-ratings">
          Ver el Elo de bots, versiones y equipos
        </a>
      </p>
      {seasons.status === "ready" && !list && (
        <p role="status" data-testid="ranking-seasons-failed">
          No se han podido cargar las temporadas: esta es la clasificación vigente.{" "}
          <button type="button" className="link" onClick={() => reloadSeasons()}>
            Reintentar las temporadas
          </button>
        </p>
      )}
      {list && !list.currentSeasonId && (
        <p role="status" data-testid="ranking-no-season">
          Ahora no hay ninguna temporada oficial abierta.
          {seasonId ? "" : " La clasificación aparecerá cuando se abra la siguiente."}
        </p>
      )}
      {season && (
        <p data-testid="ranking-season-note">
          {season.state === "closed" && season.closedAt ? `Cerrada el ${day(season.closedAt)}: ya no cambia. ` : ""}
          {season.kind === "test" ? "Es una temporada de pruebas: no cuenta para el ranking oficial. " : ""}
          {rulesText(season.rulesSummary)}
        </p>
      )}
      {seasons.status === "loading" ? (
        <p role="status">Cargando la clasificación…</p>
      ) : (
        (!list || seasonId) && <Standings mode={mode} seasonId={list ? seasonId : null} />
      )}
    </section>
  );
}

/** La clasificación de una temporada, pedida siempre por su identificador: dos temporadas nunca comparten respuesta. */
function Standings(props: { mode: string; seasonId: string | null }) {
  const { mode, seasonId } = props;
  const [res, reload] = useResource<Standing[]>(
    () =>
      api<Standing[]>(
        "GET",
        `/standings?mode=${encodeURIComponent(mode)}${seasonId ? `&seasonId=${encodeURIComponent(seasonId)}` : ""}`,
      ),
    [mode, seasonId],
  );
  return (
    <ResourceView resource={res} label="la clasificación" onRetry={reload}>
      {(standings) =>
        standings.length === 0 ? (
          <EmptyState
            message={RANKING_EMPTY_LINES[0]}
            data-testid="ranking-empty"
            action={RANKING_EMPTY_LINES.slice(1).map((l) => (
              <p key={l}>{l}</p>
            ))}
          />
        ) : (
          <table className="stack-table" data-testid="ranking-table">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Bot</th>
                <th scope="col">
                  Rating
                  <RatingTip testId="ranking-help-rating" />
                </th>
                <th scope="col">
                  V-D-E
                  <VdeTip testId="ranking-help-vde" />
                </th>
              </tr>
            </thead>
            <tbody>
              {standings.map((s) => (
                <tr key={s.botId ?? `privado-${s.rank}`} data-testid="ranking-row">
                  <td data-label="#">{s.rank}</td>
                  <td data-label="Bot">{s.botName}</td>
                  {/* data-label a mano: el encabezado lleva el ⓘ (y su panel) dentro. */}
                  <td data-label="Rating">{points(s.rating)}</td>
                  <td data-label="V-D-E">
                    {s.wins}-{s.losses}-{s.draws}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      }
    </ResourceView>
  );
}
