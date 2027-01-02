/**
 * v1x:A · Ficha de una batalla → «Anular resultado» (sólo administrador). Qué pasará y la frase los calcula la API; aquí
 * sólo se enseñan.
 */
import { useState } from "react";
import { api, type Me } from "../../api.js";
import { TOURNAMENT_STATE_NAME, labelOf } from "../../battle-result.js";
import { Button, FormError, Panel } from "../../ui/primitives.js";
import { ConfirmDestructive, type ConfirmCredentials } from "../admin/ConfirmDestructive.js";
import type { ChampionStatus, Named } from "./ChampionReview.js";

interface TableChange extends Named {
  before: { rank: number; total: number };
  after: { rank: number; total: number };
}
export interface AnnulmentPlan {
  battleId: string;
  tournament: Named & { state: string };
  ratings: { scope: "bot" | "bot_version" | "team"; name: string; from: number; to: number }[];
  table: TableChange[];
  champion: { current: Named | null; computed: Named | null; status: ChampionStatus } | null;
  championship: (Named & { state: string; changes: TableChange[] }) | null;
  laterMatches: { id: string; round: number; home: string; away: string; played: boolean }[];
  confirmPhrase: string;
}

const SCOPE = { bot: "Elo del bot", bot_version: "Elo de la versión", team: "Elo del equipo" };
const place = (r: { rank: number; total: number }) => (r.rank === 0 ? "no estaba" : `${r.rank}.º con ${r.total}`);

function Changes(props: { rows: TableChange[]; none: string }) {
  if (props.rows.length === 0) return <p>{props.none}</p>;
  return (
    <ul>
      {props.rows.map((r) => (
        <li key={r.id}>
          {r.name}: {place(r.before)} → <strong>{place(r.after)}</strong>
        </li>
      ))}
    </ul>
  );
}

function Plan({ plan }: { plan: AnnulmentPlan }) {
  const { champion, championship } = plan;
  return (
    <div data-testid="annul-plan">
      <h4>Elo que se devuelve</h4>
      {plan.ratings.length === 0 ? (
        <p>Ninguno: esta batalla no había movido ningún Elo, y ya no lo moverá.</p>
      ) : (
        <ul data-testid="annul-ratings">
          {plan.ratings.map((r) => (
            <li key={`${r.scope}-${r.name}`}>
              {SCOPE[r.scope]} · {r.name}: {Math.round(r.from)} → <strong>{Math.round(r.to)}</strong>
            </li>
          ))}
        </ul>
      )}
      <h4>Tabla del torneo</h4>
      <div data-testid="annul-table">
        <Changes rows={plan.table} none="No cambia ningún puesto ni ningún punto." />
      </div>
      {champion && (
        <p data-testid="annul-champion">
          {champion.status === "provisional" ? (
            <>
              El campeón, <strong>{champion.current?.name}</strong>, se conserva pero queda <strong>provisional</strong>
              .{" "}
              {champion.computed
                ? `Con los resultados que quedan saldría ${champion.computed.name}.`
                : "Con los resultados que quedan no sale ninguno."}{" "}
              Después podrás ratificarlo o rectificarlo en la ficha del torneo.
            </>
          ) : (
            `El campeón no cambia${champion.current ? `: ${champion.current.name}` : ""}.`
          )}
        </p>
      )}
      {championship && (
        <div data-testid="annul-championship">
          <h4>Campeonato «{championship.name}»</h4>
          {championship.state === "closed" && (
            <p className="warn" data-testid="annul-championship-closed">
              <strong>Ese campeonato ya está cerrado</strong> y aun así su clasificación se recalcula.
            </p>
          )}
          <p>Se aplican las reglas que quedaron fijadas al abrirlo.</p>
          <Changes rows={championship.changes} none="Su clasificación no cambia." />
        </div>
      )}
      {plan.laterMatches.length > 0 && (
        <div data-testid="annul-later">
          <h4>Enfrentamientos que salieron de este resultado</h4>
          <p>No se rehacen: se quedan como están, también los que aún no se han jugado.</p>
          <ul>
            {plan.laterMatches.map((m) => (
              <li key={m.id}>
                Ronda {m.round}: {m.home} – {m.away} ({m.played ? "jugado" : "sin jugar"})
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function AnnulBattlePanel(props: { battleId: string; me: Me; onDone: () => void }) {
  const [plan, setPlan] = useState<AnnulmentPlan | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const path = `/admin/battles/${encodeURIComponent(props.battleId)}/annul`;

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  const open = () => run(async () => setPlan(await api<AnnulmentPlan>("POST", `${path}/preview`)));
  const confirm = (c: ConfirmCredentials) =>
    run(async () => {
      await api("POST", path, {
        reason: reason.trim(),
        confirmPhrase: c.phrase,
        password: c.password,
        ...(c.totp ? { totp: c.totp } : {}),
      });
      setPlan(null);
      props.onDone();
    });

  if (!plan)
    return (
      <Panel data-testid="annul-battle">
        <h3>Anular resultado</h3>
        <p>La batalla seguirá en el historial, pero dejará de contar. Antes verás todo lo que cambia.</p>
        <FormError error={error} data-testid="annul-error" />
        <Button disabled={busy} onClick={() => void open()} data-testid="annul-open">
          Ver qué pasaría…
        </Button>
      </Panel>
    );
  return (
    <ConfirmDestructive
      title="Anular resultado"
      impact={{
        summary: `El resultado deja de contar en «${plan.tournament.name}» (${labelOf(TOURNAMENT_STATE_NAME, plan.tournament.state).toLowerCase()}) y no se puede volver a poner. El Elo se devuelve en unos segundos.`,
        counts: {},
      }}
      phrase={plan.confirmPhrase}
      needsTotp={props.me.twoFactorEnabled}
      error={error}
      busy={busy || !reason.trim()}
      onConfirm={confirm}
      onCancel={() => {
        setPlan(null);
        setError(null);
      }}
    >
      <Plan plan={plan} />
      <p>
        <label>
          Motivo (obligatorio, queda en la auditoría){" "}
          <input
            data-testid="annul-reason"
            maxLength={256}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
      </p>
    </ConfirmDestructive>
  );
}

/** Batalla ya anulada cuyo Elo no ha vuelto todavía. */
export function RatingReturnPanel(props: { battleId: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function retry() {
    setBusy(true);
    setError(null);
    try {
      await api("POST", `/admin/battles/${encodeURIComponent(props.battleId)}/annul/retry`);
      setSent(true);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      props.onDone();
    }
  }
  return (
    <Panel data-testid="rating-return">
      <h3>Elo sin devolver</h3>
      <p>
        El resultado ya no cuenta, pero falta devolver el Elo que movió. Suele tardar unos segundos; hasta entonces no
        se puede cerrar la temporada.
      </p>
      {sent && <p role="status">Encargado. Actualiza la ficha en unos segundos.</p>}
      <FormError error={error} data-testid="rating-return-error" />
      <Button disabled={busy || sent} onClick={() => void retry()} data-testid="rating-return-retry">
        Reintentar la devolución del Elo
      </Button>
    </Panel>
  );
}
