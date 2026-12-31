/**
 * V1 ADM-8 · Administración → Estado y avisos (sólo admin, SÓLO LECTURA). Consume `GET /admin/overview`.
 *
 * Es la vía HABITUAL para saber si la plataforma está sana (D-OP-44: un admin, sin consola):
 *  - AVISOS accionables arriba, cada uno con el enlace a la pantalla que lo resuelve;
 *  - servicios (BD, cola, worker, replays, janitor, streamer, backup) con su estado y un motivo legible;
 *  - versión desplegada y migraciones, cola, torneos atascados, almacenamiento de replays, último backup y 2FA.
 *
 * Si el servidor marca un servicio como caído o desconocido, la pantalla lo pinta así y sigue mostrando el resto.
 * La interfaz sólo oculta: la API autoriza (403 a quien no es admin, que aquí se muestra con ErrorState).
 */
import { useEffect, useState } from "react";
import { ErrorState } from "../../ui/primitives.js";
import { api, type Me } from "../../api.js";
import { describeApiError } from "../../errors.js";
import { outcomeText } from "./BackupsPage.js";

export type CheckState = "ok" | "degraded" | "down" | "unknown" | "not_configured";

export interface OverviewService {
  id: string;
  label: string;
  state: CheckState;
  reason: string | null;
  lastSeenAt: string | null;
}
export interface OverviewAlert {
  id: string;
  severity: "critical" | "warning";
  title: string;
  message: string;
  href: string;
  action: string;
}
export interface AdminOverview {
  generatedAt: string;
  overall: "ok" | "degraded" | "down";
  services: OverviewService[];
  alerts: OverviewAlert[];
  version: {
    api: { commit: string | null; builtAt: string | null };
    worker: { commit: string | null; startedAt: string | null };
    /** Ausente en APIs antiguas. */
    buildWorker?: { commit: string | null; startedAt: string | null };
    migrations: {
      applied: number;
      expected: number;
      latest: string | null;
      pending: string[];
      unknown: string[];
    } | null;
  };
  queue: {
    needsReview: number;
    needsReviewNew24h: number;
    queued: number;
    running: number;
    /** W-11 · en cola pero retenidos por un modo deshabilitado; ausente en APIs antiguas. */
    heldByMode?: number;
    oldestReadySeconds: number | null;
    stuckBattles: number;
    leaseExpiredBattles: number;
  } | null;
  /** Validación de versiones de bots; ausente en APIs antiguas. */
  builds?: {
    queued: number;
    running: number;
    overdue: number;
    runningSeconds: number | null;
    oldestReadySeconds: number | null;
    maintenance: boolean;
  } | null;
  tournaments: {
    running: number;
    stuck: { id: string; name: string; stuckBattles: number; matchesReadyToClose: number }[];
    stuckTruncated: boolean;
  } | null;
  storage: {
    replays: { usedBytes: number; quotaBytes: number | null; ratio: number | null; state: string };
    trash: { count: number; bytes: number };
    physical: {
      state: string;
      totalBytes: number | null;
      availableBytes: number | null;
      minFreeBytes: number | null;
      reason: string | null;
    };
  } | null;
  backup: {
    observable: boolean;
    lastSuccessAt: string | null;
    lastFinishedAt: string | null;
    lastExitCode: number | null;
    outcome: string | null;
    executorAlive: boolean | null;
  };
  janitor: {
    enabled: boolean;
    lastFinishedAt: string | null;
    heartbeatAt: string | null;
    settingsReadable: boolean;
  } | null;
  streamer: { reachable: boolean; state: string | null };
  admins: { active: number; withoutTwoFactor: number } | null;
}

const STATE_TEXT: Record<CheckState, string> = {
  ok: "correcto",
  degraded: "degradado",
  down: "caído",
  unknown: "desconocido",
  not_configured: "no configurado",
};
const STATE_CLASS: Record<CheckState, string> = {
  ok: "ok",
  degraded: "warn",
  down: "error",
  unknown: "warn",
  not_configured: "muted",
};

/** Motivo legible de un código fijo del servidor (los desconocidos se muestran tal cual, nunca vacíos). */
export function reasonText(reason: string | null): string {
  if (!reason) return "";
  const m = /^http_(\d{3})$/.exec(reason);
  if (m) return `responde con error HTTP ${m[1]}`;
  const map: Record<string, string> = {
    timeout: "no responde a tiempo",
    error: "la consulta falló",
    unreachable: "no se puede contactar",
    database_down: "sin base de datos no se puede comprobar",
    not_consumed: "hay trabajos listos que nadie toma desde hace más de 10 min",
    heartbeat_table_missing: "falta la migración 033 (latido del worker)",
    never_seen: "no hay ningún latido registrado",
    stale: "sin señal reciente",
    not_reported: "todavía no ha publicado ninguna señal (versión anterior, o no desplegado)",
    stuck_job: "sin señal, con una validación que superó su plazo",
    janitor_unavailable: "el servicio no tiene base de datos para la limpieza",
    bad_response: "respuesta no válida",
    not_ok: "no se declara sano",
    disabled: "apagado en Ajustes",
    settings_unreadable: "su configuración no se puede leer",
    not_observable: "no observable desde la web (la base de datos no tiene la tabla del ejecutor de copias)",
    last_failed: "la última copia falló",
    partial: "la última copia fue parcial",
    executor_stale: "el ejecutor de copias no late",
    below_reserve: "el espacio libre está por debajo de la reserva mínima",
    near_reserve: "el espacio libre está cerca de la reserva mínima",
    volume_unavailable: "el volumen de replays no está disponible para la API",
  };
  return map[reason] ?? reason;
}

const fmtDate = (v: string | null) => (v ? new Date(v).toLocaleString() : "—");
const fmtBytes = (b: number | null) => {
  if (b === null) return "—";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let x = b;
  let i = 0;
  while (x >= 1024 && i < u.length - 1) {
    x /= 1024;
    i++;
  }
  return `${x.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
};
const fmtCommit = (c: string | null) => (c ? c.slice(0, 12) : "sin identidad de build");

export function StatusPage(_props: { me: Me }) {
  const [data, setData] = useState<AdminOverview | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      setData(await api<AdminOverview>("GET", "/admin/overview"));
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  // Sin nada en pantalla el fallo la ocupa; si ya había datos se conservan y se avisa de que pueden ser viejos.
  if (error && !data) {
    return (
      <div className="card">
        <h2>Estado del sistema y avisos</h2>
        <ErrorState label="el estado del sistema y los avisos" error={error} onRetry={() => void refresh()} />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="card">
        <p role="status" aria-live="polite">
          Cargando el estado del sistema…
        </p>
      </div>
    );
  }

  const overallText = { ok: "Todo correcto", degraded: "Requiere atención", down: "Hay servicios caídos" }[
    data.overall
  ];
  const q = data.queue;
  const st = data.storage;
  const mig = data.version.migrations;

  return (
    <div data-testid="status-page">
      <div className="card">
        <h2>Estado del sistema y avisos</h2>
        <p
          data-testid="status-overall"
          className={data.overall === "ok" ? "ok" : data.overall === "down" ? "error" : "warn"}
        >
          {overallText} · actualizado {fmtDate(data.generatedAt)}{" "}
          <button
            type="button"
            onClick={() => {
              // `aria-disabled` y no `disabled`: el botón conserva el foco mientras actualiza.
              if (!loading) void refresh();
            }}
            aria-disabled={loading}
            data-testid="status-refresh"
          >
            {loading ? "Actualizando…" : "Actualizar"}
          </button>
        </p>
        {error !== null && (
          <p role="alert" className="warn" data-testid="status-stale">
            No se pudo actualizar: {describeApiError(error).detail}. Lo que ves puede estar desfasado.
          </p>
        )}
        <h3>Avisos</h3>
        {data.alerts.length === 0 ? (
          <p className="ok" data-testid="status-no-alerts">
            No hay avisos pendientes.
          </p>
        ) : (
          <ul data-testid="status-alerts">
            {data.alerts.map((a) => (
              <li key={a.id} data-testid={`alert-${a.id}`} className={a.severity === "critical" ? "error" : "warn"}>
                <strong>
                  {a.severity === "critical" ? "Crítico" : "Aviso"}: {a.title}.
                </strong>{" "}
                {a.message}{" "}
                <a href={a.href} data-testid={`alert-${a.id}-link`}>
                  {a.action}
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="card">
        <h3>Servicios</h3>
        <table data-testid="status-services">
          <tbody>
            {data.services.map((s) => (
              <tr key={s.id} data-testid={`service-${s.id}`} data-state={s.state}>
                <td>{s.label}</td>
                <td className={STATE_CLASS[s.state] ?? "warn"}>{STATE_TEXT[s.state] ?? s.state}</td>
                <td className="muted">
                  {reasonText(s.reason)}
                  {s.lastSeenAt ? `${s.reason ? " · " : ""}última señal ${fmtDate(s.lastSeenAt)}` : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h3>Versión</h3>
        <table data-testid="status-version">
          <tbody>
            <tr>
              <td>API</td>
              <td>{fmtCommit(data.version.api.commit)}</td>
            </tr>
            <tr>
              <td>Worker de torneos</td>
              <td>{fmtCommit(data.version.worker.commit)}</td>
            </tr>
            {data.version.buildWorker && (
              <tr>
                <td>Worker de validación de bots</td>
                <td>{fmtCommit(data.version.buildWorker.commit)}</td>
              </tr>
            )}
            <tr>
              <td>Migraciones</td>
              <td data-testid="status-migrations">
                {mig
                  ? `${mig.applied} de ${mig.expected} aplicadas${mig.latest ? ` (última: ${mig.latest})` : ""}` +
                    (mig.pending.length ? ` · pendientes: ${mig.pending.join(", ")}` : "") +
                    (mig.unknown.length ? ` · desconocidas para esta versión: ${mig.unknown.join(", ")}` : "")
                  : "no disponible"}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="card">
        <h3>Cola y torneos</h3>
        {q ? (
          <ul data-testid="status-queue">
            <li>
              Pendientes de revisión: {q.needsReview} ({q.needsReviewNew24h} en las últimas 24 h)
            </li>
            <li>
              En cola: {q.queued} · en curso: {q.running}
              {q.oldestReadySeconds !== null
                ? ` · el más antiguo listo espera ${Math.round(q.oldestReadySeconds / 60)} min`
                : ""}
              {q.heldByMode ? (
                <span data-testid="status-queue-held">
                  {" "}
                  · {q.heldByMode} de captura de bandera esperando a que se habilite el modo en{" "}
                  <a href="#/settings">Ajustes</a>
                </span>
              ) : null}
            </li>
            <li>
              Batallas atascadas: {q.stuckBattles} (con el lease vencido: {q.leaseExpiredBattles})
            </li>
          </ul>
        ) : (
          <p className="warn">La cola no se puede consultar ahora mismo.</p>
        )}
        {data.builds && (
          <p data-testid="status-builds">
            Validación de bots: {data.builds.queued} en espera
            {data.builds.oldestReadySeconds !== null
              ? ` (la más antigua, ${Math.round(data.builds.oldestReadySeconds / 60)} min)`
              : ""}
            {data.builds.running > 0
              ? ` · una en curso desde hace ${Math.round((data.builds.runningSeconds ?? 0) / 60)} min`
              : " · ninguna en curso"}
            {data.builds.overdue > 0 ? ` · ${data.builds.overdue} con el plazo vencido` : ""}
            {data.builds.maintenance ? " · en pausa por el modo mantenimiento" : ""}.
          </p>
        )}
        {data.tournaments ? (
          data.tournaments.stuck.length === 0 ? (
            <p data-testid="status-tournaments">Torneos en curso: {data.tournaments.running}; ninguno atascado.</p>
          ) : (
            <div data-testid="status-tournaments">
              <p>
                Torneos en curso: {data.tournaments.running}; atascados: {data.tournaments.stuck.length}
                {data.tournaments.stuckTruncated ? " (se muestran los 20 primeros)" : ""}.
              </p>
              <ul>
                {data.tournaments.stuck.map((t) => (
                  <li key={t.id}>
                    {t.name}: {t.stuckBattles} batalla(s) atascada(s), {t.matchesReadyToClose} enfrentamiento(s) listos
                    para cerrar. <a href="#/queue">Diagnosticar en Batallas y cola</a>
                  </li>
                ))}
              </ul>
            </div>
          )
        ) : null}
      </div>

      <div className="card">
        <h3>Almacenamiento</h3>
        {st ? (
          <ul data-testid="status-storage">
            <li>
              Replays: {fmtBytes(st.replays.usedBytes)} de {fmtBytes(st.replays.quotaBytes)} de cuota
              {st.replays.ratio !== null ? ` (${Math.round(st.replays.ratio * 100)} %)` : ""}
            </li>
            <li>
              Papelera: {st.trash.count} replay(s), {fmtBytes(st.trash.bytes)}
              {data.janitor ? ` · limpieza automática ${data.janitor.enabled ? "encendida" : "apagada"}` : ""}
            </li>
            <li data-testid="status-disk">
              {st.physical.availableBytes !== null
                ? `Disco de replays: ${fmtBytes(st.physical.availableBytes)} disponibles de ${fmtBytes(st.physical.totalBytes)}` +
                  (st.physical.minFreeBytes !== null ? ` (reserva mínima ${fmtBytes(st.physical.minFreeBytes)})` : "")
                : "Disco de replays: no se puede medir (el volumen no está disponible para la API)"}{" "}
              <a href="#/admin-replays">Ver Replays</a>
            </li>
          </ul>
        ) : (
          <p className="warn">El almacenamiento no se puede consultar ahora mismo.</p>
        )}
      </div>

      <div className="card">
        <h3>Copias de seguridad</h3>
        {data.backup.observable ? (
          <ul data-testid="status-backup">
            <li>Última copia correcta: {fmtDate(data.backup.lastSuccessAt)}</li>
            <li>
              Última ejecución: {fmtDate(data.backup.lastFinishedAt)}
              {data.backup.outcome ? ` (${outcomeText(data.backup.outcome)})` : ""}
            </li>
            <li>Ejecutor de copias: {data.backup.executorAlive ? "activo" : "sin latido reciente"}</li>
          </ul>
        ) : (
          <p className="warn" data-testid="status-backup">
            El estado de las copias no es observable desde la web en esta versión: se vigila con la alerta del backup y
            su healthcheck (ver la guía de diagnóstico).
          </p>
        )}
      </div>

      <div className="card">
        <h3>Administradores</h3>
        {data.admins ? (
          <p data-testid="status-admins">
            Administradores activos: {data.admins.active}; sin verificación en dos pasos: {data.admins.withoutTwoFactor}
            .
          </p>
        ) : (
          <p className="warn">No se puede consultar ahora mismo.</p>
        )}
      </div>
    </div>
  );
}
