/**
 * V1 ADM-6 · Aviso del modo mantenimiento, visible para TODOS (también sin sesión). Lee el aviso público
 * `GET /maintenance` (sin quién ni qué orden) al montar y cada 30 s, SIN sesión: con `fetchJson` y no con `api()`, para
 * que un 401 no dispare el refresco ni el aviso de «sesión caducada». Si la lectura falla no pinta nada: el aviso es
 * informativo; la API es la que bloquea las escrituras (503 `maintenance`).
 */
import { useEffect, useState } from "react";
import { fetchJson } from "./api.js";

interface PublicMaintenance {
  active: boolean;
  reason: "manual" | "restore" | null;
  since: string | null;
  message: string | null;
  /** V1 ADM-7 · caducidad del mantenimiento manual (null = sin caducidad). */
  expiresAt?: string | null;
}

export function MaintenanceBanner(props: { pollMs?: number }) {
  const [m, setM] = useState<PublicMaintenance | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetchJson<PublicMaintenance>("/api/v1/maintenance")
        .then((r) => alive && setM(r))
        .catch(() => alive && setM(null));
    void load();
    const t = setInterval(load, props.pollMs ?? 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [props.pollMs]);
  if (!m?.active) return null;
  return (
    <div className="warn" role="status" data-testid="maintenance-banner">
      <strong>Plataforma en mantenimiento</strong>
      {m.reason === "restore" ? ": se está restaurando una copia de seguridad." : "."} Puedes consultar, pero los
      cambios están bloqueados y no empieza ninguna batalla hasta que termine.
      {m.message ? ` ${m.message}` : ""}
      {m.expiresAt ? ` Previsto hasta ${new Date(m.expiresAt).toLocaleString()}.` : ""}
    </div>
  );
}
