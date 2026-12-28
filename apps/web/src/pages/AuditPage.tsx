/**
 * R8.7 · Registro de auditoría (SOLO LECTURA, admin). Consume `GET /admin/audit-log`
 * (de solo inserción en la BD: ni edición ni borrado). No expone secretos.
 *
 * W-15 · Filtros por acción, autor y fecha, detalle de cada entrada y recorrido de todo el historial. Qué parte del
 * detalle se puede enseñar lo decide el SERVIDOR (lista permitida de campos); aquí sólo se pinta lo que llega y se
 * dice cuántos datos se han dejado fuera.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, type Me } from "../api.js";
import { describeApiError } from "../errors.js";
import { Panel, LoadingState, ErrorState, EmptyState, Button } from "../ui/primitives.js";
import { ListPager } from "./admin/BattleQueuePage.js";

export interface AuditEntry {
  id: string;
  actorId?: string;
  actorName?: string;
  action: string;
  target: string;
  correlationId?: string;
  at: string;
  /** Ausentes en APIs antiguas. */
  detailFields?: { field: string; value: string | number | boolean }[];
  detailHidden?: number;
  cursor?: string;
}
export interface AuditFilters {
  action: string;
  actor: string;
  /** Días del calendario de quien mira (`AAAA-MM-DD`), los dos incluidos. */
  from: string;
  to: string;
}

const PAGE_SIZE = 50;
const NO_FILTERS: AuditFilters = { action: "", actor: "", from: "", to: "" };

/** Medianoche local del día, más `plusDays`; null si no es una fecha. */
function localMidnight(day: string, plusDays = 0): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + plusDays);
}

export function auditPath(f: AuditFilters, cursor?: string): string {
  const qs = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (f.action.trim()) qs.set("action", f.action.trim());
  if (f.actor.trim()) qs.set("actor", f.actor.trim());
  const from = localMidnight(f.from);
  if (from) qs.set("from", from.toISOString());
  // El día «hasta» entra entero: la API excluye el instante final.
  const to = localMidnight(f.to, 1);
  if (to) qs.set("to", to.toISOString());
  if (cursor) qs.set("cursor", cursor);
  return `/admin/audit-log?${qs.toString()}`;
}

/** Nombre llano de los campos más frecuentes; el resto se enseña con su nombre técnico. */
const FIELD_LABELS: Record<string, string> = {
  after: "después",
  "after.budgetCredits": "presupuesto después",
  "after.forbiddenCategories": "categorías prohibidas después",
  afterVersion: "versión después",
  attempts: "intentos",
  before: "antes",
  "before.budgetCredits": "presupuesto antes",
  "before.forbiddenCategories": "categorías prohibidas antes",
  beforeVersion: "versión antes",
  bytes: "tamaño (bytes)",
  durationMinutes: "duración (minutos)",
  expiresAt: "caduca",
  expiresInHours: "caduca en (horas)",
  failures: "fallos",
  from: "de",
  guardFailures: "comprobaciones no superadas",
  ip: "dirección IP",
  key: "ajuste",
  kind: "tipo",
  lastErrorCode: "último error",
  members: "bots inscritos",
  previousLinkVoided: "anuló un enlace anterior",
  previousReason: "motivo anterior",
  reason: "motivo",
  reauth: "pidió la contraseña",
  requestedBy: "pedido por",
  roles: "roles",
  sessionsRevoked: "sesiones cerradas",
  status: "estado",
  overwritten: "valores sobrescritos",
  pinnedTournaments: "torneos que conservan el presupuesto anterior",
  summary: "resumen",
  to: "a",
  total: "total",
  version: "versión",
  via: "desde",
};
const fieldLabel = (field: string) => FIELD_LABELS[field] ?? field;
function fieldValue(v: string | number | boolean): string {
  if (typeof v === "boolean") return v ? "sí" : "no";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v)) return new Date(v).toLocaleString();
  return String(v);
}

function EntryDetail({ e }: { e: AuditEntry }) {
  const fields = e.detailFields ?? [];
  const hidden = e.detailHidden ?? 0;
  return (
    <details data-testid={`audit-detail-${e.id}`}>
      <summary>Ver detalle</summary>
      {fields.length > 0 && (
        <ul>
          {fields.map((f) => (
            <li key={f.field}>
              {fieldLabel(f.field)}: {fieldValue(f.value)}
            </li>
          ))}
        </ul>
      )}
      {fields.length === 0 && hidden === 0 && <p>Esta entrada no guarda nada más.</p>}
      {hidden > 0 && (
        <p data-testid={`audit-hidden-${e.id}`}>
          {hidden === 1 ? "Hay 1 dato guardado que no se enseña" : `Hay ${hidden} datos guardados que no se enseñan`}:
          no están en la lista de los que se pueden mostrar aquí.
        </p>
      )}
      {(e.actorId || e.correlationId) && (
        <p>
          <small>
            {e.actorId && <>Identificador del autor: {e.actorId}. </>}
            {e.correlationId && <>Petición: {e.correlationId}.</>}
          </small>
        </p>
      )}
    </details>
  );
}

export function AuditPage(_props: { me: Me }) {
  const [form, setForm] = useState<AuditFilters>(NO_FILTERS);
  const [applied, setApplied] = useState<AuditFilters>(NO_FILTERS);
  const [formError, setFormError] = useState("");
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [next, setNext] = useState<string | undefined>(undefined);
  // UX-E · el fallo ORIGINAL (no sólo su texto) para que ErrorState lo clasifique.
  const [error, setError] = useState<unknown>(null);
  /** Falló «Actualizar»: lo que hay en pantalla sigue ahí y se dice que puede estar desfasado. */
  const [staleError, setStaleError] = useState("");
  const [moreError, setMoreError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"load" | "more" | null>("load");
  /** Número de la última carga: la respuesta de una anterior (otros filtros) se descarta. */
  const seq = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async (f: AuditFilters, how: "replace" | "refresh") => {
    const mine = ++seq.current;
    setBusy("load");
    setError(null);
    setStaleError("");
    setMoreError(null);
    if (how === "replace") setEntries(null);
    try {
      const page = await api<AuditEntry[]>("GET", auditPath(f));
      if (mine !== seq.current) return;
      setEntries(page);
      setNext(page.length === PAGE_SIZE ? page[page.length - 1]!.cursor : undefined);
    } catch (e) {
      if (mine !== seq.current) return;
      if (how === "refresh") setStaleError(describeApiError(e).detail);
      else setError(e ?? new Error("error desconocido"));
    } finally {
      if (mine === seq.current) setBusy(null);
    }
  }, []);
  useEffect(() => {
    void load(NO_FILTERS, "replace");
  }, [load]);

  async function more() {
    if (busy || !next) return;
    const mine = seq.current;
    setBusy("more");
    setMoreError(null);
    try {
      const page = await api<AuditEntry[]>("GET", auditPath(applied, next));
      if (mine !== seq.current) return;
      setEntries((cur) => [...(cur ?? []), ...page]);
      setNext(page.length === PAGE_SIZE ? page[page.length - 1]!.cursor : undefined);
    } catch (e) {
      if (mine === seq.current) setMoreError(`No se pudieron cargar más entradas: ${describeApiError(e).detail}`);
    } finally {
      if (mine === seq.current) setBusy(null);
    }
  }

  function apply(f: AuditFilters) {
    if (f.from && f.to && f.from > f.to) {
      setFormError("La fecha «desde» es posterior a la fecha «hasta».");
      return;
    }
    setFormError("");
    setApplied(f);
    void load(f, "replace");
  }
  const field = (name: keyof AuditFilters) => ({
    "data-testid": `audit-${name}`,
    value: form[name],
    onChange: (e: { target: { value: string } }) => setForm({ ...form, [name]: e.target.value }),
  });
  const filtered = Object.values(applied).some((v) => v.trim() !== "");

  return (
    <Panel>
      <h2 ref={heading} tabIndex={-1}>
        Auditoría
      </h2>
      <p>
        Quién hizo qué y cuándo: acciones de administración y cambios en bots, torneos, equipos y cuentas. No se puede
        editar ni borrar.
      </p>
      <form
        data-testid="audit-filters"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          apply(form);
        }}
      >
        <label>
          Acción <input type="search" maxLength={100} placeholder="p. ej. replay" {...field("action")} />
        </label>{" "}
        <label>
          Autor <input type="search" maxLength={100} placeholder="nombre, correo o id" {...field("actor")} />
        </label>{" "}
        <label>
          Desde <input type="date" {...field("from")} />
        </label>{" "}
        <label>
          Hasta <input type="date" {...field("to")} />
        </label>{" "}
        <Button type="submit" data-testid="audit-apply">
          Filtrar
        </Button>{" "}
        <Button
          data-testid="audit-clear"
          onClick={() => {
            setForm(NO_FILTERS);
            apply(NO_FILTERS);
          }}
        >
          Quitar filtros
        </Button>{" "}
        <Button
          data-testid="audit-refresh"
          aria-disabled={busy !== null}
          onClick={() => {
            if (busy === null) void load(applied, entries === null ? "replace" : "refresh");
          }}
        >
          Actualizar
        </Button>
        {formError && (
          <p role="alert" className="error" data-testid="audit-form-error">
            {formError}
          </p>
        )}
      </form>
      {staleError && (
        <p role="alert" className="warn" data-testid="audit-stale">
          No se pudo actualizar: {staleError}. Lo que ves puede estar desfasado.
        </p>
      )}
      {error ? (
        <ErrorState
          label="la auditoría"
          error={error}
          onRetry={() => {
            // El botón desaparece al reintentar: el foco pasa al título en lugar de perderse.
            heading.current?.focus();
            void load(applied, "replace");
          }}
        />
      ) : entries === null ? (
        <LoadingState label="auditoría" />
      ) : entries.length === 0 ? (
        <EmptyState
          message={filtered ? "Ninguna entrada con estos filtros." : "No hay eventos de auditoría todavía."}
        />
      ) : (
        <>
          <table className="stack-table" data-testid="audit-table">
            <thead>
              <tr>
                <th scope="col">Fecha</th>
                <th scope="col">Acción</th>
                <th scope="col">Objetivo</th>
                <th scope="col">Autor</th>
                <th scope="col">Detalle</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id} data-testid={`audit-${e.id}`}>
                  <td data-label="Fecha">{new Date(e.at).toLocaleString()}</td>
                  <td data-label="Acción">{e.action}</td>
                  <td data-label="Objetivo">{e.target}</td>
                  <td data-label="Autor">{e.actorName ?? e.actorId ?? "—"}</td>
                  <td data-label="Detalle">
                    <EntryDetail e={e} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ListPager
            testId="audit"
            count={entries.length}
            noun="entradas"
            hasMore={next !== undefined}
            busy={busy !== null}
            loadingMore={busy === "more"}
            error={moreError}
            onMore={() => void more()}
          />
        </>
      )}
    </Panel>
  );
}
