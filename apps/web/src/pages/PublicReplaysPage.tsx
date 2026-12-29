/**
 * W-23 · #/replays SIN sesión: los replays públicos (`GET /public/replays`), sólo si quien administra los ha activado.
 * Desactivados no hay enlace, lista ni datos: `App` pinta el acceso de siempre.
 */
import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { MODE_TEXT, summarizeBattle, type ParticipantLike } from "../battle-result.js";
import { describeApiError } from "../errors.js";
import { ResourceView, useResource } from "../resource.js";
import { Button, EmptyState } from "../ui/primitives.js";

interface PublicReplay {
  id: string;
  status: string;
  mode: string;
  mapName: string;
  createdAt: string;
  finishedAt?: string;
  participants: ParticipantLike[];
  result?: { score?: Record<string, number>; ticks?: number };
  replayAvailable?: boolean;
}
interface PublicReplays {
  enabled: boolean;
  items: PublicReplay[];
  nextCursor?: string;
}

/**
 * ¿Puede un visitante ver los replays públicos? `null` mientras no se sabe. Sólo se pregunta sin sesión; si no se puede
 * saber, no se ofrece el enlace.
 */
export function usePublicReplaysEnabled(visitor: boolean): [boolean | null, (enabled: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    setEnabled(null);
    if (!visitor) return;
    let alive = true;
    // Consulta de fondo de un visitante: un 401 no es una sesión caducada (`reauth`) y no debe avisar de nada.
    api<PublicReplays>("GET", "/public/replays?limit=1", undefined, { anonymous: true, reauth: true }).then(
      (r) => alive && setEnabled(r?.enabled === true),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [visitor]);
  return [enabled, setEnabled];
}

export function PublicReplaysPage(props: { onEnabled: (enabled: boolean) => void }) {
  const [older, setOlder] = useState<{ items: PublicReplay[]; nextCursor?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const [res, reload] = useResource(async () => {
    const page = await api<PublicReplays>("GET", "/public/replays");
    props.onEnabled(page.enabled === true);
    return page;
  }, []);

  async function more(cursor: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setMoreError(null);
    try {
      const page = await api<PublicReplays>("GET", `/public/replays?cursor=${encodeURIComponent(cursor)}`);
      props.onEnabled(page.enabled === true);
      setOlder((prev) => ({ items: [...(prev?.items ?? []), ...page.items], nextCursor: page.nextCursor }));
    } catch (e) {
      const d = describeApiError(e);
      setMoreError(`${d.title}: ${d.detail}`);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <section data-testid="public-replays">
      <h2>Replays</h2>
      <ResourceView resource={res} label="los replays" onRetry={reload}>
        {(first) => {
          const items = [...first.items, ...(older?.items ?? [])];
          const next = older ? older.nextCursor : first.nextCursor;
          if (items.length === 0) {
            return (
              <EmptyState data-testid="public-replays-empty" message="Todavía no hay ningún replay público que ver." />
            );
          }
          return (
            <>
              <table className="stack-table">
                <thead>
                  <tr>
                    <th scope="col">Fecha</th>
                    <th scope="col">Mapa</th>
                    <th scope="col">Modo</th>
                    <th scope="col">Resultado</th>
                    <th scope="col">Duración</th>
                    <th scope="col">Ver</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((b) => {
                    const v = summarizeBattle(b);
                    return (
                      <tr key={b.id} data-testid="public-replay-row">
                        <td>{new Date(b.finishedAt ?? b.createdAt).toLocaleString()}</td>
                        <td>{b.mapName}</td>
                        <td>{MODE_TEXT[b.mode] ?? b.mode}</td>
                        <td>
                          {v.outcome ?? "—"}
                          {v.score ? <small> · {v.score}</small> : null}
                        </td>
                        <td>{v.duration ?? "—"}</td>
                        <td>
                          {b.replayAvailable === false ? (
                            "no disponible"
                          ) : (
                            <a href={`#/replay/${encodeURIComponent(b.id)}?t=0`}>Ver replay</a>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {moreError && (
                <p className="error" role="alert" data-testid="public-replays-more-error">
                  No se pudieron cargar más. {moreError}
                </p>
              )}
              {next && (
                <Button data-testid="public-replays-more" aria-disabled={busy} onClick={() => void more(next)}>
                  {busy ? "Cargando…" : "Cargar más"}
                </Button>
              )}
            </>
          );
        }}
      </ResourceView>
    </section>
  );
}
