/**
 * W-03 · Administración → Versiones no elegibles (`GET /admin/bot-version-eligibility`, sólo lectura y sólo admin).
 *
 * Una versión publicada o congelada puede dejar de ser elegible (p. ej. si cambia el catálogo): sigue en el histórico,
 * pero no entra en batallas nuevas. El cálculo y el motivo son del servidor; aquí se listan todas y se filtran. El
 * inventario identifica a cada dueño por su id (la API no da datos de contacto).
 */
import { useMemo, useState } from "react";
import { api } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, Panel } from "../../ui/primitives.js";
import { eligibilityReason } from "../../version-eligibility.js";

export interface EligibilityItem {
  botId: string;
  botName: string;
  version: number;
  state: string;
  ownerId: string;
  eligible: boolean;
  /** Categoría del servidor: VALID o el motivo (INVALID_AMMO, MISSING_AMMO…). */
  currentValidation: string;
  violations: { code: string; category: string; message: string }[];
}
interface EligibilityInventory {
  generatedAt: string;
  summary: { totalPublishedVersions: number };
  items: EligibilityItem[];
}

/** Versiones no elegibles que casan con el motivo (vacío = todos) y con el texto (bot, id del bot o del dueño). */
export function filterNotEligible(items: EligibilityItem[], reason: string, text: string): EligibilityItem[] {
  const q = text.trim().toLowerCase();
  return items.filter(
    (i) =>
      !i.eligible &&
      (!reason || i.currentValidation === reason) &&
      (!q || [i.botName, i.botId, i.ownerId].some((x) => x.toLowerCase().includes(q))),
  );
}

export function EligibilityPage() {
  const [inventory, reload] = useResource(() => api<EligibilityInventory>("GET", "/admin/bot-version-eligibility"), []);
  const [reason, setReason] = useState("");
  const [text, setText] = useState("");
  const all = useMemo(
    () => (inventory.status === "ready" ? filterNotEligible(inventory.data.items, "", "") : []),
    [inventory],
  );
  const reasons = [...new Set(all.map((i) => i.currentValidation))].sort();
  const shown = filterNotEligible(all, reason, text);
  const stale = inventory.status === "ready" ? inventory.staleError : undefined;

  return (
    <Panel data-testid="eligibility-panel">
      <h2>Versiones no elegibles</h2>
      <p>
        Versiones publicadas o congeladas que ya no pueden entrar en batallas nuevas. Se conservan con su histórico y
        sus replays; su dueño lo resuelve publicando una versión nueva.
      </p>
      <ResourceView resource={inventory} label="el inventario de versiones" onRetry={reload}>
        {(inv) => (
          <>
            <p>
              <label>
                Motivo{" "}
                <select data-testid="eligibility-reason" value={reason} onChange={(e) => setReason(e.target.value)}>
                  <option value="">todos</option>
                  {reasons.map((r) => (
                    <option key={r} value={r}>
                      {eligibilityReason({ eligible: false, category: r })}
                    </option>
                  ))}
                </select>
              </label>{" "}
              <label>
                Bot o dueño{" "}
                <input
                  type="search"
                  data-testid="eligibility-text"
                  placeholder="nombre del bot o identificador"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </label>{" "}
              <Button data-testid="eligibility-refresh" onClick={() => reload({ silent: true })}>
                Actualizar
              </Button>
            </p>
            {stale && (
              <p role="alert" className="warn" data-testid="eligibility-stale">
                No se pudo actualizar: {stale}. Lo que ves puede estar desfasado.
              </p>
            )}
            <p role="status" data-testid="eligibility-count">
              {shown.length} de {all.length} no elegibles, sobre {inv.summary.totalPublishedVersions} versiones
              revisadas el {new Date(inv.generatedAt).toLocaleString()}.
            </p>
            {shown.length === 0 ? (
              <EmptyState
                data-testid="eligibility-empty"
                message={
                  all.length === 0
                    ? "Todas las versiones publicadas o congeladas son elegibles."
                    : "Ninguna versión no elegible con estos filtros."
                }
              />
            ) : (
              <table className="stack-table" data-testid="eligibility-table">
                <thead>
                  <tr>
                    <th>Bot</th>
                    <th>Versión</th>
                    <th>Motivo</th>
                    <th>Dueño</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((i) => (
                    <tr key={`${i.botId}-${i.version}`} data-testid={`not-eligible-${i.botId}-${i.version}`}>
                      <td data-label="Bot">
                        <a href={`#/bots/${encodeURIComponent(i.botId)}`}>{i.botName}</a>
                      </td>
                      <td data-label="Versión">
                        v{i.version} · {i.state === "frozen" ? "congelada" : "publicada"}
                      </td>
                      <td data-label="Motivo">
                        {eligibilityReason({ eligible: false, category: i.currentValidation })}
                        {i.violations.map((v, n) => (
                          <small key={n} style={{ display: "block" }}>
                            {v.message}
                          </small>
                        ))}
                      </td>
                      <td data-label="Dueño">
                        <small>{i.ownerId}</small>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </ResourceView>
    </Panel>
  );
}
