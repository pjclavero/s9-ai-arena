/**
 * W-06 · Ficha del bot → «Puntuación»: cómo ha cambiado su puntuación en una temporada y un modo
 * (`GET /bots/{botId}/rating-history`), batalla a batalla. Quién puede verla lo decide la API, igual que la del bot.
 */
import { useState } from "react";
import { api } from "../api.js";
import { MODE_NAME } from "../battle-result.js";
import { RatingTip } from "../help/sections/tournaments.js";
import { ResourceView, useResource } from "../resource.js";
import { Button, EmptyState } from "../ui/primitives.js";
import { seasonLabel, type Season } from "./competition/seasons.js"; // v1x:A

export interface RatingHistory {
  seasonId: string;
  mode: string;
  rating: number;
  seasons: string[];
  /** v1x:A · las mismas, con nombre, tipo y estado. */
  seasonDetails?: Pick<Season, "id" | "name" | "kind" | "state">[];
  events: {
    battleId: string;
    botVersion: number;
    before: number;
    delta: number;
    after: number;
    reverted: boolean;
    at: string;
  }[];
}

/** Filas que se añaden cada vez: el historial llega entero, de la más antigua a la más reciente. */
export const RATING_ROWS = 50;

/** Una puntuación como se enseña: con un decimal como mucho. */
export const points = (n: number) => String(Math.round(n * 10) / 10);
const signed = (n: number) => (n > 0 ? `+${points(n)}` : points(n));

export function BotRatingSection(props: { botId: string }) {
  const [season, setSeason] = useState("current");
  const [mode, setMode] = useState("deathmatch");
  const [rows, setRows] = useState(RATING_ROWS);
  // Las temporadas de la última lectura buena: el selector no desaparece mientras se carga otra.
  const [seasons, setSeasons] = useState<{ id: string; label: string }[]>([]);
  const [res, reload] = useResource<RatingHistory>(async () => {
    const q = new URLSearchParams({ seasonId: season, mode });
    const h = await api<RatingHistory>("GET", `/bots/${encodeURIComponent(props.botId)}/rating-history?${q}`);
    setSeasons(
      h.seasons.map((id, i) => {
        const s = h.seasonDetails?.find((x) => x.id === id);
        const current = s ? s.kind === "official" && s.state === "active" : i === 0;
        return { id, label: (s ? seasonLabel(s) : id) + (current ? " (la vigente)" : "") };
      }),
    );
    return h;
  }, [props.botId, season, mode]);

  return (
    <div data-testid="bot-rating">
      <p>
        <label>
          Temporada{" "}
          <select
            data-testid="bot-rating-season"
            value={season}
            onChange={(e) => {
              setSeason(e.target.value);
              setRows(RATING_ROWS);
            }}
          >
            <option value="current">{seasons[0]?.label ?? "la vigente"}</option>
            {seasons.slice(1).map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>{" "}
        <label>
          Modo{" "}
          <select
            data-testid="bot-rating-mode"
            value={mode}
            onChange={(e) => {
              setMode(e.target.value);
              setRows(RATING_ROWS);
            }}
          >
            {Object.entries(MODE_NAME).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </p>
      <ResourceView resource={res} label="la puntuación" onRetry={reload}>
        {(h) => {
          if (h.events.length === 0) {
            return (
              <EmptyState
                data-testid="bot-rating-empty"
                message="Sin cambios de puntuación en esta temporada y este modo. Sólo puntúan las batallas de torneo."
              />
            );
          }
          const newestFirst = [...h.events].reverse();
          return (
            <>
              <p>
                Puntuación en esta temporada y este modo:{" "}
                <strong data-testid="bot-rating-now">{points(h.rating)}</strong>
                <RatingTip testId="bot-rating-help" />
              </p>
              <table className="stack-table" data-testid="bot-rating-table">
                <thead>
                  <tr>
                    <th scope="col">Fecha</th>
                    <th scope="col">Versión</th>
                    <th scope="col">Antes</th>
                    <th scope="col">Cambio</th>
                    <th scope="col">Después</th>
                    <th scope="col">Batalla</th>
                  </tr>
                </thead>
                <tbody>
                  {newestFirst.slice(0, rows).map((e) => (
                    <tr key={`${e.battleId}-${e.at}`} data-testid="bot-rating-row">
                      <td data-label="Fecha">{new Date(e.at).toLocaleString()}</td>
                      <td data-label="Versión">v{e.botVersion}</td>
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
              {newestFirst.length > rows && (
                <Button data-testid="bot-rating-more" onClick={() => setRows(rows + RATING_ROWS)}>
                  Ver más ({newestFirst.length - rows})
                </Button>
              )}
            </>
          );
        }}
      </ResourceView>
    </div>
  );
}
