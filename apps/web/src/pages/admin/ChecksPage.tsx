/**
 * W-17 · Administración → Versiones y comprobaciones (`GET /admin/platform-checks`, sólo lectura y sólo admin).
 *
 * Enseña lo que la plataforma puede saber de sí misma desde la web. Lo que necesita entrar en el servidor sale como
 * «no se puede comprobar desde aquí»: nunca como correcto, y la pantalla nunca dice «todo listo».
 */
import { api } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, Panel, StatusBadge, type StatusVariant } from "../../ui/primitives.js";

export type CheckResult = "ok" | "warning" | "different" | "stale" | "missing" | "not_checkable";
export interface PlatformRow {
  id: string;
  label: string;
  result: CheckResult;
  reason: string | null;
  commit?: string | null;
  observedAt: string | null;
}
export interface PlatformChecks {
  generatedAt: string;
  summary: Partial<Record<CheckResult, number>>;
  versions: PlatformRow[];
  checks: PlatformRow[];
}

const RESULT: Record<CheckResult, { text: string; variant: StatusVariant }> = {
  ok: { text: "Correcto", variant: "ok" },
  warning: { text: "Revisar", variant: "error" },
  different: { text: "Distinta de la API", variant: "neutral" },
  stale: { text: "Antiguo", variant: "warn" },
  missing: { text: "Sin datos", variant: "warn" },
  not_checkable: { text: "No se puede comprobar desde aquí", variant: "neutral" },
};

/** Motivo de un código fijo del servidor; uno desconocido se enseña tal cual, nunca en blanco. */
export function checkReason(reason: string | null): string {
  if (!reason) return "";
  const map: Record<string, string> = {
    reference: "es la versión con la que se comparan las demás",
    maybe_deliberate: "puede ser a propósito",
    no_identity: "no dice qué versión es",
    no_reference: "la API no sabe su propia versión: no hay con qué comparar",
    no_answer: "no contesta o no está desplegado",
    no_signal: "sin señal reciente",
    never_seen: "no consta ninguna señal",
    not_reported: "todavía no ha publicado ninguna señal (versión anterior, o no desplegado)",
    host_only: "sólo se puede mirar en el servidor",
    database_down: "la base de datos no responde",
    timeout: "la base de datos tardó demasiado",
    error: "la consulta falló",
    not_observable: "esta base de datos no guarda el estado de las copias",
    migrations_pending: "faltan migraciones por aplicar",
    migrations_unknown: "la base de datos es de una versión más nueva",
    never_ran: "no consta ninguna copia",
    last_failed: "la última copia falló",
    partial: "la última copia fue parcial",
    copy_old: "tiene más de 26 horas",
    repo_unreachable: "no se puede leer el repositorio de copias",
    never_listed: "no consta la lista de copias",
    no_copies: "no hay ninguna copia de los datos",
    empty_copy: "la última copia está vacía",
    unknown_size: "no consta el tamaño de la última copia",
    never_rehearsed: "no se ha hecho ningún ensayo de restauración",
    rehearsal_failed: "el último ensayo de restauración falló",
    rehearsal_other_schema:
      "la copia se leyó bien, pero su base de datos es de otra versión: no se podría restaurar desde la web",
    never_reread: "no se ha releído ninguna copia",
    verify_failed: "la última verificación de una copia falló",
    integrity_failed: "la última verificación encontró errores en el repositorio de copias",
  };
  return map[reason] ?? reason;
}

/** Fecha del resultado y, si pasa de un día, su antigüedad. */
export function observedText(at: string | null, now: string): string {
  if (!at) return "—";
  const days = Math.floor((Date.parse(now) - Date.parse(at)) / 86_400_000);
  return `${new Date(at).toLocaleString()}${days > 0 ? ` (hace ${days} ${days === 1 ? "día" : "días"})` : ""}`;
}

/** Filas que piden atención: las que se han podido mirar y no están bien, son antiguas o no tienen datos. */
export const needsAttention = (d: PlatformChecks) =>
  [...d.versions, ...d.checks].filter((r) => ["warning", "stale", "missing"].includes(r.result)).length;

function Rows(props: {
  testId: string;
  caption: string;
  head: string;
  rows: PlatformRow[];
  withCommit: boolean;
  now: string;
}) {
  return (
    <table className="stack-table" data-testid={props.testId}>
      <caption>{props.caption}</caption>
      <thead>
        <tr>
          <th scope="col">{props.head}</th>
          {props.withCommit && <th scope="col">Versión</th>}
          <th scope="col">Resultado</th>
          <th scope="col">Último resultado</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((r) => {
          const res = RESULT[r.result] ?? { text: r.result, variant: "warn" as const };
          return (
            <tr key={r.id} data-testid={`check-${r.id}`} data-result={r.result}>
              <td data-label={props.head}>{r.label}</td>
              {props.withCommit && <td data-label="Versión">{r.commit ? r.commit.slice(0, 12) : "—"}</td>}
              <td data-label="Resultado">
                <StatusBadge variant={res.variant}>{res.text}</StatusBadge>
                {r.reason && `: ${checkReason(r.reason)}`}
              </td>
              <td data-label="Último resultado">{observedText(r.observedAt, props.now)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function ChecksPage() {
  const [res, reload] = useResource(() => api<PlatformChecks>("GET", "/admin/platform-checks"), []);
  const stale = res.status === "ready" ? res.staleError : undefined;
  return (
    <Panel data-testid="checks-panel">
      <h2>Versiones y comprobaciones</h2>
      <p>
        Qué versión corre cada servicio y qué se sabe de las copias y de la base de datos. Es sólo de lectura. Desde la
        web no se entra en el servidor, así que hay cosas que no se pueden mirar aquí: esas no cuentan ni como bien ni
        como mal.
      </p>
      <ResourceView resource={res} label="las versiones y comprobaciones" onRetry={reload}>
        {(d) => {
          const attention = needsAttention(d);
          const unknown = d.summary.not_checkable ?? 0;
          return (
            <>
              <p>
                <Button data-testid="checks-refresh" onClick={() => reload({ silent: true })}>
                  Actualizar
                </Button>
              </p>
              {stale && (
                <p role="alert" className="warn" data-testid="checks-stale">
                  No se pudo actualizar: {stale}. Lo que ves puede estar desfasado.
                </p>
              )}
              <p role="status" className={attention > 0 ? "warn" : undefined} data-testid="checks-summary">
                {attention === 0
                  ? "Nada que revisar entre lo que se puede ver desde aquí"
                  : `Para revisar: ${attention}`}
                . Sin comprobar desde aquí: {unknown}. Actualizado el {new Date(d.generatedAt).toLocaleString()}.
              </p>
              <Rows
                testId="checks-versions"
                caption="Versiones en ejecución"
                head="Servicio"
                rows={d.versions}
                withCommit
                now={d.generatedAt}
              />
              <Rows
                testId="checks-list"
                caption="Comprobaciones"
                head="Comprobación"
                rows={d.checks}
                withCommit={false}
                now={d.generatedAt}
              />
              <p>
                <small>
                  Los avisos del día a día están en <a href="#/status">Estado y avisos</a>, y las copias y los ensayos
                  de restauración se lanzan desde <a href="#/backups">Backups</a>.
                </small>
              </p>
            </>
          );
        }}
      </ResourceView>
    </Panel>
  );
}
