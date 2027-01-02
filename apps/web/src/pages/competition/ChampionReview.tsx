/**
 * v1x:A · El campeón de un torneo cuando se ha anulado una de sus batallas. `ChampionLine` lo ve cualquiera, sin motivo ni
 * quién; `ChampionReviewPanel`, sólo un administrador, que lo ratifica o lo rectifica.
 */
import { useState } from "react";
import { api, type Me } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, Panel, StatusBadge } from "../../ui/primitives.js";
import { ConfirmDestructive, type ConfirmCredentials } from "../admin/ConfirmDestructive.js";

export interface Named {
  id: string;
  name: string;
}
export type ChampionStatus = "firm" | "provisional" | "ratified" | "rectified";
type Reviewed = Exclude<ChampionStatus, "firm">;
type Decision = "ratify" | "rectify";

export interface PublicChampion {
  status: Reviewed;
  champion: { id: string | null; name: string };
}
export interface Review {
  tournament: Named & { state: string };
  status: ChampionStatus;
  version: number;
  champion: Named | null;
  computed: Named | null;
  participants: Named[];
  canRatify: boolean;
  canRectify: boolean;
  seasonClosed: boolean;
  championship:
    (Named & { state: string; rows: (Named & { rank: number; total: number; fromTournament: number })[] }) | null;
  history: {
    id: string;
    status: Reviewed;
    at: string;
    by: string | null;
    reason: string;
    battleId: string | null;
    previous: Named;
    champion: Named;
    computed: Named | null;
  }[];
  confirmPhrases: Record<Decision, string>;
}

const STATUS_TEXT: Record<Reviewed, string> = {
  provisional: "provisional",
  ratified: "confirmado",
  rectified: "rectificado",
};

export function ChampionLine(props: { review: PublicChampion | null | undefined }) {
  const r = props.review;
  if (!r) return null;
  return (
    <p data-testid="champion-status">
      Campeón: <strong>{r.champion.name}</strong>{" "}
      <StatusBadge variant={r.status === "provisional" ? "warn" : "ok"}>{STATUS_TEXT[r.status]}</StatusBadge>
      {r.status === "provisional" && " Se ha anulado una batalla y está por confirmar."}
    </p>
  );
}

const TITLE: Record<Decision, string> = { ratify: "Ratificar al campeón", rectify: "Rectificar al campeón" };

export function ChampionReviewPanel(props: { tournamentId: string; me: Me; onDone: () => void }) {
  const path = `/admin/tournaments/${encodeURIComponent(props.tournamentId)}/champion`;
  const [res, reload] = useResource(() => api<Review>("GET", path), [path]);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [chosen, setChosen] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const close = () => {
    setDecision(null);
    setReason("");
    setError(null);
  };
  function open(what: Decision, r: Review) {
    close();
    setChosen(r.computed && r.computed.id !== r.champion?.id ? r.computed.id : "");
    setDecision(what);
  }
  async function confirm(r: Review, c: ConfirmCredentials) {
    setBusy(true);
    setError(null);
    try {
      await api("POST", path, {
        decision,
        version: r.version,
        ...(decision === "rectify" ? { championId: chosen } : {}),
        reason: reason.trim(),
        confirmPhrase: c.phrase,
        password: c.password,
        ...(c.totp ? { totp: c.totp } : {}),
      });
      close();
      reload();
      props.onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel data-testid="champion-review">
      <h3>Revisión del campeón</h3>
      <ResourceView resource={res} label="la revisión del campeón" onRetry={reload}>
        {(r) => (
          <>
            <p>
              Consta <strong>{r.champion?.name ?? "nadie"}</strong>.{" "}
              {r.computed
                ? `Con los resultados que cuentan hoy sale ${r.computed.id === r.champion?.id ? "el mismo" : r.computed.name}.`
                : "Con los resultados que cuentan hoy no sale ningún campeón, así que no se propone a nadie."}
            </p>
            {decision === null ? (
              <p>
                {r.canRatify && (
                  <Button onClick={() => open("ratify", r)} data-testid="champion-ratify">
                    Ratificar…
                  </Button>
                )}{" "}
                {r.canRectify && (
                  <Button onClick={() => open("rectify", r)} data-testid="champion-rectify">
                    Rectificar…
                  </Button>
                )}
              </p>
            ) : (
              <ConfirmDestructive
                key={decision}
                title={TITLE[decision]}
                impact={{
                  summary:
                    (decision === "ratify"
                      ? `${r.champion?.name} sigue siendo el campeón.`
                      : "El campeón pasa a ser quien elijas, y se verá como rectificado.") +
                    " No cambia ningún punto, Elo ni clasificación" +
                    (r.seasonClosed ? ", y por eso se puede hacer con la temporada cerrada." : "."),
                  counts: {},
                }}
                phrase={r.confirmPhrases[decision]}
                needsTotp={props.me.twoFactorEnabled}
                error={error}
                busy={busy || !reason.trim() || (decision === "rectify" && !chosen)}
                onConfirm={(c) => confirm(r, c)}
                onCancel={close}
              >
                {decision === "rectify" && (
                  <p>
                    <label>
                      Campeón{" "}
                      <select data-testid="champion-choice" value={chosen} onChange={(e) => setChosen(e.target.value)}>
                        <option value="">Elige un participante</option>
                        {r.participants
                          .filter((p) => p.id !== r.champion?.id)
                          .map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                              {p.id === r.computed?.id && " (el que sale hoy)"}
                            </option>
                          ))}
                      </select>
                    </label>
                  </p>
                )}
                {r.championship && (
                  <div data-testid="champion-championship">
                    <p>
                      Campeonato «{r.championship.name}»: cuenta este torneo por sus resultados, con las reglas que
                      quedaron fijadas al abrirlo.{" "}
                      {r.championship.rows.some((x) => x.fromTournament !== 0)
                        ? "Tu decisión no cambia estos puntos:"
                        : "Ahora no da puntos a nadie, y tu decisión no lo cambia."}
                    </p>
                    <ul>
                      {r.championship.rows
                        .filter((x) => x.fromTournament !== 0)
                        .map((x) => (
                          <li key={x.id}>
                            {x.name}: {x.fromTournament} por este torneo; {x.rank}.º con {x.total}
                          </li>
                        ))}
                    </ul>
                  </div>
                )}
                <p>
                  <label>
                    Motivo (obligatorio, no se publica){" "}
                    <input
                      data-testid="champion-reason"
                      maxLength={256}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                  </label>
                </p>
              </ConfirmDestructive>
            )}
            <h4>Historial</h4>
            <ol data-testid="champion-history">
              {r.history.map((e) => (
                <li key={e.id}>
                  {new Date(e.at).toLocaleString("es-ES")} · {e.by ?? "sin cuenta"} ·{" "}
                  {e.status === "provisional" ? (
                    <>
                      Queda provisional: se anuló{" "}
                      <a href={`#/battles/${encodeURIComponent(e.battleId ?? "")}`}>una batalla</a>.
                    </>
                  ) : e.status === "ratified" ? (
                    `Ratificado ${e.champion.name}.`
                  ) : (
                    `Rectificado: de ${e.previous.name} a ${e.champion.name}.`
                  )}{" "}
                  Motivo: {e.reason}
                </li>
              ))}
            </ol>
          </>
        )}
      </ResourceView>
    </Panel>
  );
}
