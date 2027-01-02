/**
 * V1 ADM-7 · Administración → Mantenimiento. UN admin hace TODO desde aquí, sin consola (D-OP-44):
 *
 *  - Modo mantenimiento: entrar con MOTIVO y DURACIÓN máxima (caduca solo) y salir, con reautenticación. Se ve aquí,
 *    en «Backups» y en el aviso público.
 *  - Reset previo a V1 (irreversible): estado de las precondiciones (mantenimiento, copia verificada de esta ventana,
 *    nada en curso), DRY-RUN obligatorio con los recuentos por tabla y la huella del plan, y confirmación con la frase
 *    que fija el SERVIDOR, contraseña y TOTP (`ConfirmDestructive`). La huella del dry-run viaja con la confirmación:
 *    si los datos cambiaron, el servidor rechaza sin tocar nada.
 *
 * La UI no decide nada de seguridad: la API vuelve a comprobarlo todo (también dentro de la transacción del reset).
 */
import { useCallback, useEffect, useState } from "react";
import { api, type Me } from "../../api.js";
import { TOTP_REUSED_MESSAGE, describeApiError, isTotpReusedError } from "../../errors.js";
import { Button, ErrorState, LoadingState, Panel, StatusBadge } from "../../ui/primitives.js";
import { ConfirmDestructive, type ConfirmCredentials } from "./ConfirmDestructive.js";
import { ReauthForm, type MaintenanceCredentials, type MaintenanceView } from "./BackupsPage.js";

export interface ResetFailure {
  code: string;
  message: string;
}
export interface ResetStatus {
  maintenance: MaintenanceView;
  preconditions: {
    ok: boolean;
    failures: ResetFailure[];
    backup: { shortId: string; verifiedBy: string; verifiedAt: string; finishedAt: string } | null;
    runningBattles: number;
    runningJobs: number;
    alreadyApplied: boolean;
  };
  plan: string[];
  preserved: string[];
  activeOperation: { id: string; status: string } | null;
  operations: { id: string; status: string; createdAt: string; finishedAt: string | null; result: unknown }[];
  backupMaxAgeHours: number;
}
export interface ResetPreview {
  operation: {
    id: string;
    impact: { summary: string; counts: Record<string, number>; planFingerprint: string; fingerprint: string };
  };
  confirmToken: string;
  confirmPhrase: string;
  confirmTtlSeconds: number;
  dryRun: { counts: Record<string, { before: number; after: number }>; tournaments: { name: string; state: string }[] };
}

const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : "—");

/** Mensaje claro de un fallo del reset o del mantenimiento. */
export function resetActionMessage(err: unknown): string {
  const e = err as { status?: number; body?: { error?: unknown; message?: unknown; failures?: ResetFailure[] } };
  if (isTotpReusedError(err)) return TOTP_REUSED_MESSAGE;
  if (e?.status === 401) return "Contraseña o código de verificación incorrectos: no se ha hecho nada.";
  if (e?.status === 403) return "Sólo el administrador que hizo el dry-run puede confirmarlo: repite el dry-run.";
  if (e?.status === 429) return "Demasiados intentos: espera unos minutos antes de volver a intentarlo.";
  const code = typeof e?.body?.error === "string" ? e.body.error : "";
  if (code === "reset_preconditions") {
    return `No se cumplen las condiciones del reset: ${(e.body?.failures ?? []).map((f) => f.message).join(". ")}`;
  }
  // El motivo real lo da la API: datos cambiados, una comprobación, un permiso que falta…
  if (code === "reset_rejected" && typeof e.body?.message === "string") return e.body.message;
  if (code === "fingerprint_mismatch" || code === "reset_rejected") {
    return "Los datos cambiaron desde el dry-run o el reset no pasó sus comprobaciones: NO se ha borrado nada. Repite el dry-run.";
  }
  if (code === "confirmation_expired") return "La confirmación caducó: repite el dry-run.";
  const d = describeApiError(err);
  return `${d.title}: ${d.detail}`;
}

export function MaintenancePage(props: { me: Me }) {
  const [data, setData] = useState<ResetStatus | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<unknown>(null);
  const [maintForm, setMaintForm] = useState<null | "enter" | "exit">(null);
  const [preview, setPreview] = useState<ResetPreview | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      setData(await api<ResetStatus>("GET", "/admin/maintenance/reset"));
      setLoadError(null);
    } catch (e) {
      setLoadError(e);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  async function onMaintenance(c: MaintenanceCredentials) {
    const enter = maintForm === "enter";
    setBusy(true);
    setActionError(null);
    try {
      await api("PUT", "/admin/maintenance", { active: enter, ...c }, { reauth: true });
      setMaintForm(null);
      setPreview(null);
      setNotice(enter ? "Modo mantenimiento activo hasta que salgas o caduque." : "Fuera del modo mantenimiento.");
      await reload();
    } catch (e) {
      setActionError(resetActionMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function onDryRun() {
    setBusy(true);
    setActionError(null);
    setNotice("");
    try {
      setPreview(await api<ResetPreview>("POST", "/admin/maintenance/reset", {}));
      await reload();
    } catch (e) {
      setActionError(resetActionMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function onConfirm(c: ConfirmCredentials) {
    const p = preview;
    if (!p) return;
    setBusy(true);
    setActionError(null);
    setConfirmError(null);
    try {
      await api(
        "POST",
        `/admin/maintenance/reset/${p.operation.id}/confirm`,
        {
          confirmToken: p.confirmToken,
          phrase: c.phrase,
          fingerprint: p.operation.impact.planFingerprint,
          password: c.password,
          ...(c.totp ? { totp: c.totp } : {}),
        },
        { reauth: true },
      );
      setPreview(null);
      setNotice(
        "Reset previo a V1 aplicado. El modo mantenimiento sigue activo: valida (recuentos, una batalla de prueba) y sal del mantenimiento.",
      );
      await reload();
    } catch (e) {
      if (isTotpReusedError(e)) setConfirmError(e);
      else {
        setPreview(null);
        setActionError(resetActionMessage(e));
        await reload();
      }
    } finally {
      setBusy(false);
    }
  }

  async function onCancelPreview() {
    const p = preview;
    setPreview(null);
    setConfirmError(null);
    if (!p) return;
    try {
      await api("POST", `/admin/maintenance/reset/${p.operation.id}/cancel`, {});
    } catch {
      /* caducada o ya cancelada: nada que hacer */
    }
    await reload();
  }

  if (!data && !loadError) return <LoadingState label="el mantenimiento" />;
  if (!data) return <ErrorState label="el mantenimiento" error={loadError} onRetry={() => void reload()} />;

  const m = data.maintenance;
  const pre = data.preconditions;
  return (
    <Panel data-testid="maintenance-panel">
      <h2>Mantenimiento</h2>
      {notice && (
        <p role="status" data-testid="maintenance-notice">
          {notice}
        </p>
      )}
      {actionError && (
        <div role="alert" className="error" data-testid="maintenance-error">
          {actionError}
        </div>
      )}

      <section data-testid="maintenance-section">
        <h3>Modo mantenimiento</h3>
        {m.active ? (
          <p className="warn" data-testid="maintenance-on">
            ACTIVO desde {when(m.since)} ({m.reason === "restore" ? "restauración en curso" : "manual"}).
            {m.expiresAt ? ` Caduca solo el ${when(m.expiresAt)}.` : " Sin caducidad: sal a mano."}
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
          <>
            <Button onClick={() => setMaintForm("exit")} data-testid="maintenance-exit">
              Salir del mantenimiento
            </Button>{" "}
            {m.reason === "manual" && (
              <Button onClick={() => setMaintForm("enter")} data-testid="maintenance-extend">
                Cambiar motivo o ampliar
              </Button>
            )}
          </>
        ) : (
          <Button onClick={() => setMaintForm("enter")} data-testid="maintenance-enter">
            Activar mantenimiento
          </Button>
        )}
      </section>

      <section data-testid="reset-section">
        <h3>Reset previo a V1 (irreversible)</h3>
        <p>
          Borra el historial competitivo anterior a V1 (batallas, Elo, clasificaciones, partidas, torneos e
          inscripciones) y conserva cuentas, bots, versiones y auditoría. Se hace una sola vez, dentro del modo
          mantenimiento y con una copia verificada hecha en esta misma ventana. Los ficheros de replay no se tocan.
        </p>
        {pre.alreadyApplied ? (
          <p data-testid="reset-applied">
            <StatusBadge variant="ok">Aplicado</StatusBadge> El reset previo a V1 ya se hizo.
          </p>
        ) : (
          <ul data-testid="reset-preconditions">
            <li data-testid="pre-maintenance">
              Modo mantenimiento manual:{" "}
              <StatusBadge variant={m.active && m.reason === "manual" ? "ok" : "error"}>
                {m.active && m.reason === "manual" ? "activo" : "falta"}
              </StatusBadge>
            </li>
            <li data-testid="pre-backup">
              Copia verificada de esta ventana (menos de {data.backupMaxAgeHours} h):{" "}
              {pre.backup ? (
                <StatusBadge variant="ok">
                  {pre.backup.shortId} ({pre.backup.verifiedBy === "restore.rehearsal" ? "ensayo" : "verificación"}{" "}
                  {when(pre.backup.verifiedAt)})
                </StatusBadge>
              ) : (
                <StatusBadge variant="error">falta: hazla y verifícala en «Backups»</StatusBadge>
              )}
            </li>
            <li data-testid="pre-running">
              Batallas y trabajos en curso: {pre.runningBattles} / {pre.runningJobs}
            </li>
          </ul>
        )}
        {!pre.alreadyApplied && !preview && (
          <Button disabled={!pre.ok || busy} onClick={() => void onDryRun()} data-testid="reset-dry-run">
            Simular el reset (dry-run)
          </Button>
        )}
        {!pre.ok && !pre.alreadyApplied && (
          <ul data-testid="reset-failures">
            {pre.failures.map((f) => (
              <li key={f.code}>{f.message}</li>
            ))}
          </ul>
        )}
      </section>

      {preview && (
        <ConfirmDestructive
          key={preview.operation.id}
          title="Confirmar el reset previo a V1"
          impact={{ summary: preview.operation.impact.summary, counts: preview.operation.impact.counts }}
          phrase={preview.confirmPhrase}
          needsTotp={props.me.twoFactorEnabled}
          busy={busy}
          error={confirmError}
          onConfirm={onConfirm}
          onCancel={() => void onCancelPreview()}
        >
          <p data-testid="reset-fingerprint">
            Huella del plan: <code>{preview.operation.impact.planFingerprint}</code> (caduca en{" "}
            {preview.confirmTtlSeconds} s; si los datos cambian, el servidor rechaza sin borrar nada).
          </p>
          <table data-testid="reset-counts">
            <thead>
              <tr>
                <th>Tabla</th>
                <th>Antes</th>
                <th>Después</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(preview.dryRun.counts).map(([t, c]) => (
                <tr key={t}>
                  <td>{t}</td>
                  <td>{c.before}</td>
                  <td>{c.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ConfirmDestructive>
      )}
    </Panel>
  );
}
