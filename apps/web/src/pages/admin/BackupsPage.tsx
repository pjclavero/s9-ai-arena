/**
 * V1 ADM-6 · Administración → Backups. UN admin hace TODO desde aquí, sin consola (D-2, D-OP-44):
 *
 *  - Ver: servicio de copias (latido), salud del repositorio, última copia, próxima programada y snapshots con su
 *    última verificación y ensayo.
 *  - Copia ahora, verificación (restic check con lectura parcial) y ENSAYO de restauración aislado (lo seguro).
 *  - RESTAURACIÓN VIVA de un snapshot de la lista: `ConfirmDestructive` con la frase que fija el SERVIDOR
 *    (`restorePhrase`), contraseña y TOTP. Antes el servicio hace y verifica una copia previa; si algo falla, vuelve a
 *    ella. Durante la operación la plataforma está en modo mantenimiento.
 *  - Modo mantenimiento: entrar y SALIR desde aquí (con reautenticación). Nunca queda bloqueado: si el servicio de
 *    copias murió a mitad, salir marca la orden como fallida y desbloquea.
 *
 * La UI no decide nada de seguridad: la API vuelve a comprobarlo todo y nunca devuelve credenciales.
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type Me } from "../../api.js";
import { TOTP_REUSED_MESSAGE, describeApiError, isTotpReusedError } from "../../errors.js";
import { Button, EmptyState, ErrorState, Field, LoadingState, Panel, StatusBadge } from "../../ui/primitives.js";
import { OperationSetting, OperationSettings } from "./OperationSetting.js";
import { ConfirmDestructive, type ConfirmCredentials } from "./ConfirmDestructive.js";

export interface BackupOperation {
  id: string;
  kind: "backup.run" | "backup.verify" | "restore.rehearsal" | "restore.live";
  status: string;
  params: Record<string, unknown>;
  result: Record<string, unknown> | null;
  leaseLive: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
export interface BackupSnapshot {
  id: string;
  shortId: string;
  time: string | null;
  tags: string[];
  sizeBytes: number | null;
  files: number | null;
  restorable: boolean;
  verifiedAt: string | null;
  rehearsedAt: string | null;
  restorePhrase: string | null;
}
export interface MaintenanceView {
  active: boolean;
  reason: "manual" | "restore" | null;
  operationId: string | null;
  message: string | null;
  since: string | null;
  /** V1 ADM-7 · caducidad del mantenimiento manual (null = no caduca). */
  expiresAt?: string | null;
}
export interface AppliedSchedule {
  cron: string;
  /** Cambio de hora pendiente: rige desde el comienzo de ese día UTC (AAAA-MM-DD). */
  next: { cron: string; from: string } | null;
  replayRetentionDays: number | null;
  timeSource: "web" | "environment";
  retentionSource: "web" | "environment";
  status: "ok" | "invalid" | "unreadable" | "failed";
}
export interface BackupsOverview {
  executor: { alive: boolean; heartbeatAt: string | null };
  schedule: {
    cron: string | null;
    timezone: string;
    nextRunAt: string | null;
    retention: string | null;
    /** W-14 · lo que APLICA el servicio de copias; null o ausente si es anterior a W-14. */
    applied?: AppliedSchedule | null;
  };
  repository: { ok: boolean | null; checkedAt: string | null; error: string | null };
  lastBackup: {
    exitCode: number | null;
    outcome: string | null;
    finishedAt: string | null;
    lastSuccessAt: string | null;
    durationSeconds: number | null;
  };
  snapshots: BackupSnapshot[];
  activeOperation: BackupOperation | null;
  operations: BackupOperation[];
  maintenance: MaintenanceView;
}

export const KIND_LABEL: Record<BackupOperation["kind"], string> = {
  "backup.run": "Copia",
  "backup.verify": "Verificación",
  "restore.rehearsal": "Ensayo de restauración",
  "restore.live": "Restauración viva",
};
/** V-12 · cómo terminó una copia, en palabras. */
const OUTCOME_LABEL = new Map<unknown, string>([
  ["success", "correcta"],
  ["partial", "incompleta"],
  ["failure", "fallida"],
]);
export const outcomeText = (o: unknown) => OUTCOME_LABEL.get(o) ?? String(o ?? "—");
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");
/** Fecha y hora UTC legibles: `2026-11-30 04:15`. */
const utcText = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ");
const size = (b: number | null) =>
  b === null ? "—" : b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MiB` : `${Math.round(b / 1024)} KiB`;

/** Mensaje claro de un fallo (reautenticación, código reutilizado, operación en marcha, servicio caído…). */
export function backupActionMessage(err: unknown): string {
  const e = err as { status?: number; message?: string; body?: { error?: unknown; message?: unknown } };
  if (isTotpReusedError(err)) return TOTP_REUSED_MESSAGE;
  if (e?.status === 401) return "Contraseña o código de verificación incorrectos: no se ha hecho nada.";
  if (e?.status === 429) return "Demasiados intentos: espera unos minutos antes de volver a intentarlo.";
  const code = typeof e?.body?.error === "string" ? e.body.error : "";
  if (code === "backup_busy") return "Ya hay una operación de copias en marcha: espera a que termine.";
  if (code === "executor_unavailable")
    return "El servicio de copias no responde: no se puede encargar nada ahora. Revisa «Sistema».";
  if (code === "restore_in_progress")
    return "Hay una restauración en curso: el modo mantenimiento se cerrará solo al terminar.";
  if (code === "unknown_snapshot") return "Ese snapshot ya no está en la lista: recarga la página.";
  const d = describeApiError(err);
  return `${d.title}: ${d.detail}`;
}

/** Resumen legible del resultado de una orden (lo que devolvió el servicio de copias, ya saneado por la API). */
export function resultSummary(op: BackupOperation): string {
  const r = op.result ?? {};
  if (op.status === "pending") return "En cola";
  if (op.status === "running") {
    const phases = Array.isArray(r.phases) ? (r.phases as { phase: string; status: string }[]) : [];
    return phases.length ? `En curso: ${phases.map((p) => `${p.phase} ${p.status}`).join(" → ")}` : "En curso";
  }
  if (op.status === "cancelled") return "Cancelada";
  const err = typeof r.error === "string" ? r.error : null;
  if (op.kind === "backup.run")
    return op.status === "done"
      ? `Snapshot ${String(r.shortId ?? "")} (${outcomeText(r.outcome)})`
      : `Fallida: ${err ?? "—"}`;
  if (op.kind === "backup.verify")
    return `restic check ${String(r.check ?? "—")} (lectura ${String(r.readDataPercent ?? "—")} %), manifest ${String(r.manifest ?? "—")}${err ? `: ${err}` : ""}`;
  if (op.kind === "restore.rehearsal") {
    if (op.status !== "done") return `Ensayo fallido: ${err ?? "—"}`;
    const rp = (r.replays ?? {}) as Record<string, number>;
    const mig = (r.migrations ?? {}) as Record<string, unknown>;
    return `Ensayo correcto (aislado): versión de datos ${mig.compatible ? "compatible" : "NO compatible"}, replays ${rp.verified ?? 0}/${rp.files ?? 0} verificados`;
  }
  if (op.status === "done") return `Restaurado. Copia previa: ${String(r.precopySnapshotId ?? "").slice(0, 8)}`;
  if (r.rolledBack === true)
    return `Fallida y DEVUELTA a la copia previa ${String(r.precopySnapshotId ?? "").slice(0, 8)}: ${err ?? ""}`;
  if (r.touched === false) return `Rechazada sin tocar nada: ${err ?? ""}`;
  return `Fallida: ${err ?? ""}${r.precopySnapshotId ? ` — copia previa ${String(r.precopySnapshotId).slice(0, 8)}` : ""}`;
}

/** V1 ADM-7 · Duraciones ofrecidas al entrar en mantenimiento (el servidor admite 5-480 min y caduca solo). */
export const MAINTENANCE_DURATIONS: readonly { minutes: number; label: string }[] = [
  { minutes: 15, label: "15 minutos" },
  { minutes: 30, label: "30 minutos" },
  { minutes: 60, label: "1 hora" },
  { minutes: 120, label: "2 horas" },
  { minutes: 240, label: "4 horas" },
  { minutes: 480, label: "8 horas (máximo)" },
];

export interface MaintenanceCredentials {
  password: string;
  totp?: string;
  /** Sólo al ENTRAR (ADM-7): motivo obligatorio y duración máxima. */
  message?: string;
  durationMinutes?: number;
}

/**
 * Formulario corto de reautenticación (entrar/salir del mantenimiento: sin frase del servidor). Al ENTRAR
 * (`askReason`) pide además el motivo y la duración máxima: el mantenimiento caduca solo (V1 ADM-7).
 */
export function ReauthForm(props: {
  label: string;
  needsTotp: boolean;
  busy: boolean;
  askReason?: boolean;
  onSubmit: (c: MaintenanceCredentials) => void;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [message, setMessage] = useState("");
  const [minutes, setMinutes] = useState("60");
  const ready =
    password.length > 0 &&
    (!props.needsTotp || totp.trim().length > 0) &&
    (!props.askReason || message.trim().length > 0);
  return (
    <form
      data-testid="maintenance-reauth"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (ready)
          props.onSubmit({
            password,
            ...(props.needsTotp ? { totp: totp.trim() } : {}),
            ...(props.askReason ? { message: message.trim(), durationMinutes: Number(minutes) } : {}),
          });
      }}
    >
      {props.askReason && (
        <>
          <Field label="Motivo (se muestra en el aviso público)">
            {(c) => (
              <input
                {...c}
                data-testid="maintenance-message"
                maxLength={300}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              />
            )}
          </Field>
          <Field label="Duración máxima (caduca sola al cumplirse)">
            {(c) => (
              <select
                {...c}
                data-testid="maintenance-duration"
                value={minutes}
                onChange={(e) => setMinutes(e.target.value)}
              >
                {MAINTENANCE_DURATIONS.map((d) => (
                  <option key={d.minutes} value={String(d.minutes)}>
                    {d.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </>
      )}
      <Field label="Contraseña">
        {(c) => (
          <input
            {...c}
            type="password"
            data-testid="maintenance-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
        )}
      </Field>
      {props.needsTotp && (
        <Field label="Código de verificación (o de recuperación)">
          {(c) => (
            <input
              {...c}
              data-testid="maintenance-totp"
              value={totp}
              onChange={(e) => setTotp(e.target.value)}
              autoComplete="one-time-code"
            />
          )}
        </Field>
      )}
      <Button type="submit" disabled={!ready || props.busy} data-testid="maintenance-submit">
        {props.label}
      </Button>{" "}
      <button type="button" className="link" onClick={props.onCancel}>
        Cancelar
      </button>
    </form>
  );
}

const TIME_KEY = "backup.daily_time_utc";
const RETENTION_KEY = "backup.replay_retention_days";

/** `15 4 * * *` ⇒ `04:15`; null si no es una hora diaria fija (sólo puede venir de la instalación). */
export function dailyTimeOf(cron: string | null | undefined): string | null {
  const m = /^\s*(\d{1,2}) +(\d{1,2}) +\* +\* +\*\s*$/.exec(cron ?? "");
  if (!m || Number(m[1]) > 59 || Number(m[2]) > 23) return null;
  return `${m[2]!.padStart(2, "0")}:${m[1]!.padStart(2, "0")}`;
}
/** Un horario en palabras: «todos los días a las 04:15 UTC» o la expresión, si no es diario. */
export function scheduleText(cron: string | null | undefined): string {
  const t = dailyTimeOf(cron);
  return t ? `todos los días a las ${t} UTC` : (cron ?? "—");
}

const SCHEDULE_PROBLEM = {
  invalid:
    "Uno de los valores guardados no es válido: el servicio de copias lo ignora y sigue con el último que valía. " +
    "Guárdalo de nuevo para corregirlo.",
  unreadable: "El servicio de copias no pudo leer los ajustes: sigue copiando con el último horario que valía.",
  failed:
    "El servicio de copias no ha podido aplicar lo guardado: sigue copiando con el horario anterior y lo reintenta " +
    "solo. Si el aviso no desaparece, hay que revisar el espacio en disco del servidor.",
} as const;

/** Cambio de hora que de verdad va a ocurrir: si el servicio no pudo aplicar lo guardado, ninguno. */
function pendingChange(a: AppliedSchedule | null | undefined): AppliedSchedule["next"] {
  return a && a.status !== "failed" ? a.next : null;
}

/** W-14 · Hora de la copia diaria y días de replays que entran en ella. */
function BackupScheduleCard(props: { schedule: BackupsOverview["schedule"]; alive: boolean; onSaved: () => void }) {
  const a = props.schedule.applied ?? null;
  const next = pendingChange(a);
  const planned = next?.cron ?? props.schedule.cron;
  return (
    <section data-testid="backup-schedule">
      <h3>Horario y retención</h3>
      {a && next && scheduleText(next.cron) !== scheduleText(a.cron) && (
        <p role="status" data-testid="schedule-pending">
          Cambio de hora pendiente: hasta el {next.from} (UTC) sigue {scheduleText(a.cron)}; desde ese día,{" "}
          {scheduleText(next.cron)}.
        </p>
      )}
      {a && a.status !== "ok" && (
        <p role="alert" className="warn" data-testid="schedule-problem">
          {SCHEDULE_PROBLEM[a.status]}
        </p>
      )}
      {!a && (
        <p className="warn" role="status" data-testid="schedule-unsupported">
          El servicio de copias instalado es anterior a estos ajustes: puedes guardarlos, pero no se usarán hasta que se
          actualice. Mientras tanto sigue copiando como hasta ahora.
        </p>
      )}
      {!props.alive && (
        <p className="warn" role="status" data-testid="schedule-executor-down">
          El servicio de copias no responde: lo que guardes se aplicará cuando vuelva.
        </p>
      )}
      <OperationSettings keys={[TIME_KEY, RETENTION_KEY]}>
        {(get, reload) => {
          const saved = () => {
            reload();
            props.onSaved();
          };
          return (
            <>
              <OperationSetting
                setting={get(TIME_KEY)}
                fallback={dailyTimeOf(planned)}
                label="Hora de la copia diaria (UTC)"
                hint={
                  "En hora UTC, no en la tuya. El cambio empieza a valer al comenzar un día UTC, normalmente el " +
                  "siguiente: hoy no se repite ni se pierde la copia. Si retrasas la hora más de dos horas, ese día " +
                  "pasarán más de 26 horas entre dos copias y «Estado y avisos» puede avisar de copia atrasada hasta " +
                  "que se haga la nueva."
                }
                savedText={(v) =>
                  `Guardado: ${String(v)} UTC. En unos segundos verás aquí desde qué día vale, si cambia la hora.`
                }
                onSaved={saved}
                onReload={reload}
              />
              <OperationSetting
                setting={get(RETENTION_KEY)}
                fallback={a?.replayRetentionDays ?? null}
                label="Días de replays en cada copia"
                hint={
                  "Los replays oficiales y los protegidos entran siempre; del resto, los de estos últimos días. No borra " +
                  "ningún replay del servidor: sólo decide qué entra en la copia. Si bajas los días, los más antiguos " +
                  "dejan de estar en las copias nuevas."
                }
                savedText={(v) => `Guardado: la próxima copia llevará ${String(v)} días de replays.`}
                onSaved={saved}
                onReload={reload}
              />
            </>
          );
        }}
      </OperationSettings>
    </section>
  );
}

export function BackupsPage(props: { me: Me }) {
  const [data, setData] = useState<BackupsOverview | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<unknown>(null);
  const [restoreOf, setRestoreOf] = useState<BackupSnapshot | null>(null);
  const [maintForm, setMaintForm] = useState<null | "enter" | "exit">(null);
  const [busy, setBusy] = useState(false);
  const [readPct, setReadPct] = useState("5");

  /** W-14 · relecturas tras guardar un ajuste: el servicio de copias tarda unos segundos en publicarlo. */
  const [settle, setSettle] = useState(0);

  const reload = useCallback(async () => {
    try {
      setData(await api<BackupsOverview>("GET", "/admin/backups"));
      setLoadError(null);
    } catch (e) {
      setLoadError(e);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);
  // Mientras hay algo en marcha (o mantenimiento), se refresca solo.
  const live = !!data?.activeOperation || !!data?.maintenance.active;
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void reload(), 5000);
    return () => clearInterval(t);
  }, [live, reload]);
  useEffect(() => {
    if (settle === 0) return;
    const t = setTimeout(() => {
      setSettle((n) => n - 1);
      void reload();
    }, 5000);
    return () => clearTimeout(t);
  }, [settle, reload]);

  async function order(path: string, body: unknown, ok: string) {
    setBusy(true);
    setActionError(null);
    try {
      await api("POST", path, body);
      setNotice(ok);
      await reload();
    } catch (e) {
      setActionError(backupActionMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function onRestore(c: ConfirmCredentials) {
    const s = restoreOf;
    if (!s) return;
    setBusy(true);
    setActionError(null);
    setConfirmError(null);
    try {
      await api(
        "POST",
        "/admin/backups/restore",
        { snapshotId: s.id, confirmPhrase: c.phrase, password: c.password, ...(c.totp ? { totp: c.totp } : {}) },
        { reauth: true },
      );
      setRestoreOf(null);
      setNotice(
        `Restauración del snapshot ${s.shortId} encargada: la plataforma entra en modo mantenimiento; primero se hace y verifica una copia previa. Al terminar puede que tengas que volver a iniciar sesión (las sesiones son las del snapshot).`,
      );
      await reload();
    } catch (e) {
      if (isTotpReusedError(e)) setConfirmError(e);
      else setActionError(backupActionMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function onMaintenance(c: MaintenanceCredentials) {
    const enter = maintForm === "enter";
    setBusy(true);
    setActionError(null);
    try {
      const r = await api<{ released: { status: string } | null }>(
        "PUT",
        "/admin/maintenance",
        { active: enter, ...c },
        { reauth: true },
      );
      setMaintForm(null);
      setNotice(
        enter
          ? "Modo mantenimiento activo: las escrituras están bloqueadas y no empieza ninguna batalla."
          : r.released?.status === "failed"
            ? "Fuera del modo mantenimiento. La restauración que había quedado a medias se ha marcado como fallida: revisa su resultado (copia previa) abajo."
            : "Fuera del modo mantenimiento.",
      );
      await reload();
    } catch (e) {
      setActionError(backupActionMessage(e));
    } finally {
      setBusy(false);
    }
  }

  if (!data && !loadError) return <LoadingState label="las copias de seguridad" />;
  if (!data) return <ErrorState label="las copias de seguridad" error={loadError} onRetry={() => void reload()} />;

  const m = data.maintenance;
  const canOrder = data.executor.alive && !data.activeOperation && !busy;
  return (
    <Panel data-testid="backups-panel">
      <h2>Copias de seguridad</h2>
      <p data-testid="backups-no-recordings">
        Los vídeos grabados en MP4 no entran en las copias. Descárgalos en{" "}
        <a href="#/streaming?tab=recordings">Streaming → Grabaciones</a>.
      </p>
      {notice && (
        <p role="status" data-testid="backups-notice">
          {notice}
        </p>
      )}
      {actionError && (
        <div role="alert" className="error" data-testid="backups-error">
          {actionError}
        </div>
      )}

      <section data-testid="backups-status">
        <h3>Estado</h3>
        <ul>
          <li>
            Servicio de copias:{" "}
            <StatusBadge variant={data.executor.alive ? "ok" : "error"} data-testid="executor-status">
              {data.executor.alive ? "en marcha" : "sin respuesta"}
            </StatusBadge>{" "}
            (último latido {when(data.executor.heartbeatAt)})
          </li>
          <li data-testid="repo-status">
            Repositorio:{" "}
            {data.repository.ok === null
              ? "sin comprobar"
              : data.repository.ok
                ? "accesible"
                : `con errores (${data.repository.error ?? "—"})`}{" "}
            — {when(data.repository.checkedAt)}
          </li>
          <li data-testid="last-backup">
            Última copia: {outcomeText(data.lastBackup.outcome)} el {when(data.lastBackup.finishedAt)}
            {data.lastBackup.durationSeconds !== null ? ` en ${data.lastBackup.durationSeconds} s` : ""}; último éxito{" "}
            {when(data.lastBackup.lastSuccessAt)}
          </li>
          <li data-testid="next-backup">
            Próxima copia programada:{" "}
            {data.schedule.applied?.status === "failed" && data.schedule.applied.next
              ? "no se puede calcular hasta que el servicio aplique lo guardado"
              : data.schedule.nextRunAt
                ? `${when(data.schedule.nextRunAt)} en tu hora (${utcText(data.schedule.nextRunAt)} UTC)`
                : "—"}
            . Horario vigente: {scheduleText(data.schedule.cron)}
            {dailyTimeOf(data.schedule.cron) ? ` (${data.schedule.cron})` : ""}.
          </li>
          {data.schedule.retention && <li>Retención: {data.schedule.retention}</li>}
        </ul>
        {loadError !== null && (
          <p role="alert" className="warn" data-testid="backups-stale">
            No se pudo actualizar: {describeApiError(loadError).detail}. Lo que ves puede estar desfasado.
          </p>
        )}
      </section>

      <BackupScheduleCard
        schedule={data.schedule}
        alive={data.executor.alive}
        onSaved={() => {
          setSettle(4);
          void reload();
        }}
      />

      <section data-testid="maintenance-section">
        <h3>Modo mantenimiento</h3>
        {m.active ? (
          <p className="warn" data-testid="maintenance-on">
            ACTIVO desde {when(m.since)} ({m.reason === "restore" ? "restauración en curso" : "manual"}): las escrituras
            están bloqueadas y no empieza ninguna batalla.
            {m.expiresAt ? ` Caduca solo el ${when(m.expiresAt)}.` : ""}
            {m.message ? ` Motivo: ${m.message}` : ""}
          </p>
        ) : (
          <p data-testid="maintenance-off">Inactivo.</p>
        )}
        {maintForm ? (
          <ReauthForm
            label={maintForm === "enter" ? "Activar mantenimiento" : "Salir del mantenimiento"}
            askReason={maintForm === "enter"}
            needsTotp={props.me.twoFactorEnabled}
            busy={busy}
            onSubmit={(c) => void onMaintenance(c)}
            onCancel={() => setMaintForm(null)}
          />
        ) : m.active ? (
          <Button onClick={() => setMaintForm("exit")} data-testid="maintenance-exit">
            Salir del mantenimiento
          </Button>
        ) : (
          <Button onClick={() => setMaintForm("enter")} data-testid="maintenance-enter">
            Activar mantenimiento
          </Button>
        )}
      </section>

      <section data-testid="backups-actions">
        <h3>Operaciones</h3>
        {data.activeOperation && (
          <p role="status" data-testid="active-operation">
            {KIND_LABEL[data.activeOperation.kind]}: {resultSummary(data.activeOperation)}
          </p>
        )}
        <Button
          disabled={!canOrder}
          onClick={() => void order("/admin/backups/run", {}, "Copia encargada.")}
          data-testid="backup-run"
        >
          Hacer una copia ahora
        </Button>{" "}
        <label>
          Lectura de datos{" "}
          <select value={readPct} onChange={(e) => setReadPct(e.target.value)} data-testid="verify-percent">
            <option value="0">0 % (sólo estructura)</option>
            <option value="5">5 %</option>
            <option value="25">25 %</option>
            <option value="100">100 %</option>
          </select>
        </label>{" "}
        <Button
          disabled={!canOrder}
          onClick={() =>
            void order("/admin/backups/verify", { readDataPercent: Number(readPct) }, "Verificación encargada.")
          }
          data-testid="backup-verify"
        >
          Verificar el repositorio
        </Button>
      </section>

      {restoreOf && restoreOf.restorePhrase && (
        <ConfirmDestructive
          key={restoreOf.id}
          title={`Restaurar el snapshot ${restoreOf.shortId} sobre los datos VIVOS`}
          impact={{
            summary: `Sustituye la base de datos y los ficheros de datos por los del ${when(restoreOf.time)}. Antes se hace y se verifica una copia previa automática; si algo falla, se vuelve a ella. Mientras dura, la plataforma está en modo mantenimiento (sin escrituras ni batallas). Las cuentas y sesiones pasan a ser las del snapshot. Haz antes un ensayo si no lo has hecho.`,
            counts: {},
          }}
          phrase={restoreOf.restorePhrase}
          needsTotp={props.me.twoFactorEnabled}
          busy={busy}
          error={confirmError}
          onConfirm={onRestore}
          onCancel={() => {
            setRestoreOf(null);
            setConfirmError(null);
          }}
        />
      )}

      <h3>Snapshots</h3>
      {data.snapshots.length === 0 ? (
        <EmptyState message="Todavía no hay copias: haz una copia ahora o espera a la programada." />
      ) : (
        <table data-testid="snapshots-table">
          <thead>
            <tr>
              <th>Snapshot</th>
              <th>Fecha</th>
              <th>Tipo</th>
              <th>Tamaño</th>
              <th>Verificado</th>
              <th>Ensayado</th>
              <th>Acciones</th>
            </tr>
          </thead>
          <tbody>
            {data.snapshots.map((s) => (
              <tr key={s.id} data-testid={`snapshot-${s.shortId}`}>
                <td>
                  <code>{s.shortId}</code>
                </td>
                <td>{when(s.time)}</td>
                <td>{s.restorable ? "datos" : "secretos"}</td>
                <td>{size(s.sizeBytes)}</td>
                <td>{when(s.verifiedAt)}</td>
                <td>{when(s.rehearsedAt)}</td>
                <td>
                  {s.restorable && (
                    <>
                      <Button
                        disabled={!canOrder}
                        onClick={() =>
                          void order(
                            "/admin/backups/verify",
                            { snapshotId: s.id, readDataPercent: Number(readPct) },
                            `Verificación de ${s.shortId} encargada.`,
                          )
                        }
                        data-testid={`verify-${s.shortId}`}
                      >
                        Verificar
                      </Button>{" "}
                      <Button
                        disabled={!canOrder}
                        onClick={() =>
                          void order(
                            "/admin/backups/rehearsal",
                            { snapshotId: s.id },
                            `Ensayo de ${s.shortId} encargado (aislado: no toca los datos vivos).`,
                          )
                        }
                        data-testid={`rehearse-${s.shortId}`}
                      >
                        Ensayar restauración
                      </Button>{" "}
                      <Button disabled={!canOrder} onClick={() => setRestoreOf(s)} data-testid={`restore-${s.shortId}`}>
                        Restaurar…
                      </Button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>Historial</h3>
      {data.operations.length === 0 ? (
        <EmptyState message="Sin operaciones: aquí aparecerán las copias, verificaciones, ensayos y restauraciones." />
      ) : (
        <ul data-testid="operations-list">
          {data.operations.map((o) => (
            <li key={o.id} data-testid={`op-${o.id}`}>
              {when(o.createdAt)} · {KIND_LABEL[o.kind]} · <strong>{o.status}</strong> · {resultSummary(o)}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
