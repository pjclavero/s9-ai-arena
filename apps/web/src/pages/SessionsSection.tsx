/**
 * V1 MOD-WEB + sesiones · «Mi cuenta» → Sesiones activas.
 *
 * Muestra SÓLO las sesiones propias (`GET /auth/sessions`: el servidor filtra por el token, nunca por un id del
 * cliente), con el agente REDACTADO y la IP TRUNCADA tal cual los da el servidor (la web no recibe ni el agente crudo
 * ni la IP completa). Permite cerrar una (`DELETE /auth/sessions/{id}`) o todas menos la actual
 * (`POST /auth/sessions/revoke-others`). La actual no se cierra desde aquí (para eso está «Salir»).
 * Cerrar una sesión invalida en el acto su refresh y su access token (la API comprueba la sesión en cada petición).
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "../api.js";
import { Button, EmptyState, ErrorState, FormError, LoadingState, StatusBadge } from "../ui/primitives.js";

export interface SessionView {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  userAgent: string;
  ip: string | null;
  current: boolean;
}

export function SessionsSection() {
  const [items, setItems] = useState<SessionView[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    setLoadError(null);
    Promise.resolve()
      .then(() => api<SessionView[]>("GET", "/auth/sessions"))
      .then((r) => setItems(Array.isArray(r) ? r : []))
      .catch((e) => setLoadError(e));
  }, []);
  useEffect(() => reload(), [reload]);

  async function revokeOne(s: SessionView) {
    setBusy(true);
    setActionError(null);
    try {
      await api("DELETE", `/auth/sessions/${encodeURIComponent(s.id)}`);
      setNotice(`Sesión cerrada (${s.userAgent}).`);
      reload();
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(false);
    }
  }

  async function revokeOthers() {
    setBusy(true);
    setActionError(null);
    try {
      const r = await api<{ revoked: number }>("POST", "/auth/sessions/revoke-others", {});
      setNotice(r.revoked === 1 ? "Se ha cerrado 1 sesión." : `Se han cerrado ${r.revoked} sesiones.`);
      reload();
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(false);
    }
  }

  const others = (items ?? []).filter((s) => !s.current);
  return (
    <div className="card" data-testid="sessions-section">
      <h2>Sesiones activas</h2>
      <p>
        Cada navegador o dispositivo en el que has iniciado sesión. Si no reconoces alguna, ciérrala (y cambia tu
        contraseña). Se muestran sólo la familia del navegador y una IP parcial.
      </p>
      {notice && (
        <p role="status" data-testid="sessions-notice">
          {notice}
        </p>
      )}
      <FormError error={actionError} data-testid="sessions-error" />
      {loadError ? (
        <ErrorState label="tus sesiones" error={loadError} onRetry={reload} />
      ) : items === null ? (
        <LoadingState label="tus sesiones" />
      ) : items.length === 0 ? (
        <EmptyState data-testid="sessions-empty" message="No hay sesiones activas." />
      ) : (
        <>
          <table className="stack-table" data-testid="sessions-table">
            <thead>
              <tr>
                <th>Dispositivo</th>
                <th>IP (parcial)</th>
                <th>Inicio</th>
                <th>Última actividad</th>
                <th>Acción</th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr key={s.id} data-testid={`session-row-${s.id}`}>
                  <td data-label="Dispositivo" data-testid={`session-agent-${s.id}`}>
                    {s.userAgent}
                    {s.current && (
                      <>
                        {" "}
                        <StatusBadge variant="ok">esta sesión</StatusBadge>
                      </>
                    )}
                  </td>
                  <td data-label="IP (parcial)" data-testid={`session-ip-${s.id}`}>
                    {s.ip ?? "—"}
                  </td>
                  <td data-label="Inicio">{new Date(s.createdAt).toLocaleString()}</td>
                  <td data-label="Última actividad">{new Date(s.lastSeenAt).toLocaleString()}</td>
                  <td data-label="Acción">
                    {s.current ? (
                      <small>—</small>
                    ) : (
                      <Button data-testid={`session-revoke-${s.id}`} disabled={busy} onClick={() => void revokeOne(s)}>
                        Cerrar
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            <Button
              data-testid="sessions-revoke-others"
              disabled={busy || others.length === 0}
              onClick={() => void revokeOthers()}
            >
              Cerrar todas las demás sesiones
            </Button>
          </p>
        </>
      )}
    </div>
  );
}
