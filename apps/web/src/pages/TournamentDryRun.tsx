/**
 * W-08 · Ficha del torneo → «Simular el torneo», para quien lo administra: pide la simulación
 * (`POST …/actions/dry-run`), espera a que el worker la haga y enseña su informe (`GET …/actions/dry-run`).
 * No crea batallas ni cambia puntuaciones: los resultados son inventados.
 */
import { useEffect, useState } from "react";
import { api } from "../api.js";
import { ResourceView, useResource } from "../resource.js";
import { Button, FormError, Panel } from "../ui/primitives.js";

interface DryRun {
  status: "queued" | "running" | "done" | "failed";
  requestedAt: string;
  report?: {
    complete: boolean;
    entrants: number;
    usedExampleBots: boolean;
    matches: number;
    simulatedBattles: number;
    champion: string | null;
    finishedAt: string;
  };
}

const POLL_MS = 3000;
const when = (iso: string) => new Date(iso).toLocaleString();

export function TournamentDryRun(props: { tournamentId: string; pollMs?: number }) {
  const path = `/tournaments/${encodeURIComponent(props.tournamentId)}/actions/dry-run`;
  const [res, reload] = useResource(() => api<{ run: DryRun | null }>("GET", path), [path]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = res.status === "ready" ? res.data.run : null;
  const pending = run?.status === "queued" || run?.status === "running";
  const pollMs = props.pollMs ?? POLL_MS;

  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => reload({ silent: true }), pollMs);
    return () => clearInterval(timer);
  }, [pending, pollMs, reload]);

  async function simulate() {
    if (sending || pending) return;
    setSending(true);
    setError(null);
    try {
      await api("POST", path);
      reload({ silent: true });
    } catch (e) {
      setError(e);
    } finally {
      setSending(false);
    }
  }

  return (
    <Panel data-testid="tournament-dry-run">
      <h3>Simular el torneo</h3>
      <p>
        Comprueba que el calendario se puede jugar de principio a fin con los bots inscritos (o con bots de ejemplo, si
        hay menos de dos). No crea batallas ni cambia puntuaciones: los resultados son inventados.
      </p>
      <Button data-testid="dry-run-start" aria-disabled={sending || pending} onClick={() => void simulate()}>
        {sending || pending ? "Simulando…" : run ? "Simular otra vez" : "Simular"}
      </Button>
      <FormError error={error} data-testid="dry-run-error" />
      <ResourceView resource={res} label="la simulación" onRetry={reload}>
        {({ run: last }) => (
          <>
            {res.status === "ready" && res.staleError !== undefined && (
              <p className="warn" role="alert" data-testid="dry-run-stale">
                No se pudo actualizar: esto es lo último que se sabe.{" "}
                <Button onClick={() => reload({ silent: true })}>Reintentar</Button>
              </p>
            )}
            <div role={last ? "status" : undefined} data-testid="dry-run-result" data-status={last?.status ?? "none"}>
              {last === null && <p>Este torneo todavía no se ha simulado.</p>}
              {pending && last && <p>Simulación pedida el {when(last.requestedAt)}: esperando el informe…</p>}
              {last?.status === "failed" && (
                <p className="error">La simulación pedida el {when(last.requestedAt)} falló. Puedes repetirla.</p>
              )}
              {last?.status === "done" && !last.report && (
                <p className="error">La simulación terminó sin informe. Puedes repetirla.</p>
              )}
              {last?.report && <Report report={last.report} />}
            </div>
          </>
        )}
      </ResourceView>
    </Panel>
  );
}

function Report({ report: r }: { report: NonNullable<DryRun["report"]> }) {
  return (
    <>
      <p>
        <strong className={r.complete ? "ok" : "error"}>
          {r.complete ? "El calendario se completa." : "El calendario NO se completa: hay enfrentamientos sin jugar."}
        </strong>{" "}
        Informe del {when(r.finishedAt)}.
      </p>
      <ul>
        <li>
          Participantes: {r.entrants}
          {r.usedExampleBots ? " (bots de ejemplo: hay menos de dos inscritos)" : " (los inscritos)"}
        </li>
        <li>Enfrentamientos del calendario: {r.matches}</li>
        <li>Batallas simuladas: {r.simulatedBattles}</li>
        <li>
          Ganador inventado: {r.champion ?? "ninguno, porque este formato no tiene una final"}
          {r.champion !== null && " (no predice nada)"}
        </li>
      </ul>
    </>
  );
}
