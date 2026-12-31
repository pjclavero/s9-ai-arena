/**
 * W-09 · Lista completa de lo que se llevaría una limpieza de replays: la simulación trae los primeros y «Cargar más»
 * pide el resto (`GET /admin/replays/cleanup/plans/{id}/items`). El plan guardado no cambia mientras se recorre.
 */
import { useRef, useState } from "react";
import { api } from "../../api.js";
import { describeApiError } from "../../errors.js";
import { Button } from "../../ui/primitives.js";
import { formatBytes, replayClassText, type CleanupPlan } from "./AdminReplaysPage.js";

type Item = Omit<CleanupPlan["items"][number], "createdAt"> & { createdAt: string | null; state?: string };
const PAGE = 200;

/** Montar con `key={plan.planId}`: otra simulación es otra lista. */
export function CleanupPlanItems({ plan }: { plan: CleanupPlan }) {
  const [items, setItems] = useState<Item[]>(plan.items);
  const [cursor, setCursor] = useState<string | null>(plan.nextCursor ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const count = useRef<HTMLParagraphElement>(null);

  async function more() {
    if (inFlight.current || cursor === null) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const q = new URLSearchParams({ limit: String(PAGE), cursor });
      const page = await api<{ items: Item[]; nextCursor: string | null }>(
        "GET",
        `/admin/replays/cleanup/plans/${encodeURIComponent(plan.planId)}/items?${q}`,
      );
      setItems((prev) => [...prev, ...page.items]);
      setCursor(page.nextCursor ?? null);
      // El botón desaparece al llegar al final: el foco pasa al recuento en lugar de perderse.
      if (!page.nextCursor) count.current?.focus();
    } catch (e) {
      const d = describeApiError(e);
      setError(`${d.title}: ${d.detail}`);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <ul data-testid="cleanup-items">
        {items.map((i) => (
          <li key={i.battleId}>
            {i.battleId.slice(0, 8)} · {replayClassText(i.class)} · {formatBytes(i.bytes)} ·{" "}
            {i.createdAt ? new Date(i.createdAt).toLocaleString() : "—"}
            {i.state && i.state !== "published" ? " · ya no está publicado: no se tocará" : ""}
          </li>
        ))}
      </ul>
      {plan.total > 0 && (
        <p ref={count} tabIndex={-1} role="status" data-testid="cleanup-items-count">
          {cursor === null ? `Lista completa: ${items.length} replay(s).` : `Se ven ${items.length} de ${plan.total}.`}
        </p>
      )}
      {error && (
        <p className="error" role="alert" data-testid="cleanup-items-error">
          No se pudieron cargar más. {error}
        </p>
      )}
      {cursor !== null && (
        <Button data-testid="cleanup-items-more" aria-disabled={busy} onClick={() => void more()}>
          {busy ? "Cargando…" : "Cargar más"}
        </Button>
      )}
    </>
  );
}
