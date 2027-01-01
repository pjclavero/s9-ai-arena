/** v1x:A · Temporada y propósito de un torneo: al crearlo y en su ficha. */
import { useState } from "react";
import { api } from "../../api.js";
import { useResource } from "../../resource.js";
import { Button, FormError } from "../../ui/primitives.js";
import {
  PURPOSE_NAME,
  loadSeasons,
  seasonLabel,
  type Season,
  type SeasonList,
  type TournamentPurpose,
} from "./seasons.js";

export interface CompetitionChoice {
  /** Vacía = la oficial abierta. */
  seasonId: string;
  purpose: TournamentPurpose;
}
export const DEFAULT_COMPETITION: CompetitionChoice = { seasonId: "", purpose: "official" };

/** Sólo lo que se aparta de lo normal: un torneo oficial en la temporada vigente se crea como siempre. */
export const competitionBody = (c: CompetitionChoice) => ({
  ...(c.seasonId ? { seasonId: c.seasonId } : {}),
  ...(c.purpose !== "official" ? { purpose: c.purpose } : {}),
});

const openOnes = (list: SeasonList | null) => (list?.items ?? []).filter((s) => s.state === "active");

export function CompetitionFields(props: { value: CompetitionChoice; onChange: (v: CompetitionChoice) => void }) {
  const { value, onChange } = props;
  const [res] = useResource(loadSeasons, []);
  const list = res.status === "ready" ? res.data : null;
  const current = list?.items.find((s) => s.id === list.currentSeasonId);
  const others = openOnes(list).filter((s) => s.id !== current?.id);
  return (
    <>
      <p>
        <label>
          Para qué es{" "}
          <select
            data-testid="tournament-purpose"
            value={value.purpose}
            onChange={(e) => onChange({ ...value, purpose: e.target.value as TournamentPurpose })}
          >
            {(Object.keys(PURPOSE_NAME) as TournamentPurpose[]).map((p) => (
              <option key={p} value={p}>
                {PURPOSE_NAME[p]}
              </option>
            ))}
          </select>
        </label>{" "}
        <small>Un amistoso o una prueba se juegan igual, pero no cambian el rating ni la clasificación.</small>
      </p>
      {others.length > 0 ? (
        <p>
          <label>
            Temporada {/* Obligatoria sólo si no hay oficial abierta: con ella, la primera opción ya es una. */}
            <select
              required={!current}
              data-testid="tournament-season"
              value={value.seasonId}
              onChange={(e) => onChange({ ...value, seasonId: e.target.value })}
            >
              <option value="">{current ? seasonLabel(current) : "Elige una"}</option>
              {others.map((s) => (
                <option key={s.id} value={s.id}>
                  {seasonLabel(s)}
                </option>
              ))}
            </select>
          </label>{" "}
          <small>Se puede cambiar mientras el torneo no haya jugado.</small>
        </p>
      ) : (
        current && <p>Temporada: {seasonLabel(current)}.</p>
      )}
      {list?.currentSeasonId === null && (
        <p role="status" data-testid="tournament-no-season">
          No hay ninguna temporada oficial abierta: por ahora sólo se pueden crear torneos en una de pruebas.
        </p>
      )}
    </>
  );
}

export interface TournamentCompetitionInfo {
  id: string;
  purpose?: TournamentPurpose;
  season?: Pick<Season, "id" | "name" | "kind" | "state">;
  championship?: { id: string; name: string } | null;
  stage?: number | null;
  seasonLocked?: boolean;
  viewerCanManage?: boolean;
}

/** Ficha: dónde cuenta. Quien lo gestiona puede cambiarlo de temporada mientras no haya jugado. */
export function TournamentCompetitionLine(props: { tournament: TournamentCompetitionInfo; onChanged: () => void }) {
  const t = props.tournament;
  if (!t.season) return null;
  const counts = t.purpose === undefined || t.purpose === "official";
  return (
    <>
      <p data-testid="tournament-competition">
        Temporada: <strong>{seasonLabel(t.season)}</strong>
        {t.championship && ` · ${t.championship.name}, torneo ${t.stage}`}
        {!counts && ` · ${PURPOSE_NAME[t.purpose!]}: no cambia el rating ni la clasificación`}
      </p>
      {t.viewerCanManage && t.seasonLocked === false && (
        <ChangeSeason key={t.season.id} tournamentId={t.id} seasonId={t.season.id} onChanged={props.onChanged} />
      )}
    </>
  );
}

function ChangeSeason(props: { tournamentId: string; seasonId: string; onChanged: () => void }) {
  const [res] = useResource(loadSeasons, []);
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const options = openOnes(res.status === "ready" ? res.data : null).filter((s) => s.id !== props.seasonId);
  if (options.length === 0) return null;

  async function onChange() {
    setBusy(true);
    setError(null);
    try {
      await api("PUT", `/tournaments/${encodeURIComponent(props.tournamentId)}/season`, { seasonId: to });
      props.onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div data-testid="tournament-change-season">
      <label>
        Cambiar de temporada{" "}
        <select data-testid="tournament-new-season" value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Elige una</option>
          {options.map((s) => (
            <option key={s.id} value={s.id}>
              {seasonLabel(s)}
            </option>
          ))}
        </select>
      </label>{" "}
      <Button disabled={busy || !to} onClick={() => void onChange()} data-testid="tournament-season-save">
        Cambiar
      </Button>{" "}
      <small>Sólo mientras no haya jugado ninguna batalla.</small>
      <FormError error={error} data-testid="tournament-season-error" />
    </div>
  );
}
