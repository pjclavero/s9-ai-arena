/**
 * V1 REPLAYS · PR-8 / ADM-5 · Administración → Replays y almacenamiento. UN admin lo hace TODO desde aquí
 * (D-OP-31, D-OP-44), sin consola:
 *
 *  - ESPACIO: usado (BD), disponible (statfs del volumen), % de la cuota y disponible en % de la reserva mínima.
 *  - CONFIGURACIÓN de retención, janitor y cuotas (`replays.*` de system_settings) con VISTA PREVIA del efecto antes de
 *    guardar (dry-run con `overrides`); si el cambio supera el tope por pasada, el guardado exige marcar la casilla de
 *    confirmación. Las claves sensibles piden contraseña (y TOTP).
 *  - LIMPIEZA MANUAL: simular → ver lista y bytes → confirmar con reautenticación (token del servidor).
 *  - JANITOR: estado y últimas pasadas; encenderlo exige haber revisado AQUÍ una simulación vigente (D-12) y
 *    reautenticarse; apagarlo, reautenticarse.
 *  - LISTADO y búsqueda con las acciones de PR-7 (exportar, borrar, restaurar, purgar, proteger, desproteger).
 *
 * La UI no decide nada de seguridad: qué acciones hay lo dice el servidor (`actions`), las frases las fija el servidor
 * (`confirmPhrases`) y la API vuelve a comprobarlo todo.
 */
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, downloadReplayExport, type Me } from "../../api.js";
import { labelOf } from "../../battle-result.js";
import { TOTP_REUSED_MESSAGE, describeApiError, isTotpReusedError } from "../../errors.js";
import { Button, EmptyState, ErrorState, LoadingState, Panel, StatusBadge } from "../../ui/primitives.js";
import { CleanupPlanItems } from "./CleanupPlanItems.js";
import { ConfirmDestructive, type ConfirmCredentials } from "./ConfirmDestructive.js";
import type { SystemSetting, SettingValue } from "./SettingsPage.js";

export interface AdminReplay {
  battleId: string;
  state: "published" | "trashed" | "purged";
  class: "official" | "tournament" | "practice";
  official: boolean;
  protected: boolean;
  protectedReason: string | null;
  battleStatus: string;
  statsState: string;
  truncated: boolean;
  ticks: number;
  bytes: number;
  createdAt: string;
  trashedAt: string | null;
  inTrashFolder: boolean;
  restoreRequested: boolean;
  purgeRequested: boolean;
  actions: { delete: boolean; restore: boolean; purge: boolean; protect: boolean; unprotect: boolean; export: boolean };
  confirmPhrases: { delete: string; purge: string; unprotect?: string };
}
export interface StorageUsage {
  usedBytes: number;
  byState: Record<string, { count: number; bytes: number }>;
  byClass: Record<string, { count: number; bytes: number }>;
  pendingRequests: { restore: number; purge: number };
  quota: { maxBytes: number | null; usedPercent: number | null };
  reserve: { minFreeBytes: number | null; availablePercentOfReserve: number | null; belowReserve: boolean | null };
  filesystem: { totalBytes: number; freeBytes: number; availableBytes: number } | null;
  filesystemError: string | null;
  janitor: { orphanFiles: number | null; missingFiles: number | null; livePartials: number | null };
}
export interface JanitorStatus {
  enabled: boolean;
  intervalMinutes: number | null;
  settingsError: string | null;
  instances: { owner: string; lastFinishedAt: string | null; nextRunAt: string | null; lastOutcome: string | null }[];
  lastRuns: { at: string | null; outcome?: string; retention?: { trashed?: number }; purged?: number }[];
}
export interface CleanupPlan {
  planId: string;
  total: number;
  bytes: number;
  byClass: Record<string, { count: number; bytes: number }>;
  cap: number;
  blocked: boolean;
  usesOverrides: boolean;
  expiresAt: string;
  items: { battleId: string; class: string; bytes: number; createdAt: string }[];
  nextCursor?: string | null;
  confirmToken: string | null;
}

const short = (id: string) => id.slice(0, 8);
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");

/** F3-05 · Clase, estado y resultado de una pasada en palabras; un valor desconocido se enseña tal cual. */
const CLASS_NAME: Record<string, string> = { official: "oficial", tournament: "torneo", practice: "práctica" };
const STATE_NAME: Record<string, string> = { published: "publicado", trashed: "papelera", purged: "purgado" };
const PASS_OUTCOME_NAME: Record<string, string> = {
  ok: "correcta",
  blocked: "detenida: superaba el tope",
  locked: "no se hizo: había otra en marcha",
  settings_unreadable: "no se hizo: configuración ilegible",
  error: "con errores",
};
export const replayClassText = (c: string | null | undefined) => (c ? labelOf(CLASS_NAME, c) : "—");
const passOutcomeText = (o: string | null | undefined) => (o ? labelOf(PASS_OUTCOME_NAME, o) : "—");

/** Bytes legibles (KiB, MiB, GiB). */
export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v.toFixed(1)} ${u[i]}`;
}

/** Mensaje claro de un fallo (reautenticación, código ya usado, conflicto de estado…). */
export function replayActionMessage(err: unknown): string {
  const e = err as { status?: number; message?: string; body?: { message?: unknown; error?: unknown } };
  if (isTotpReusedError(err)) return TOTP_REUSED_MESSAGE;
  if (e?.status === 401) return "Contraseña o código de verificación incorrectos: no se ha hecho nada.";
  if (e?.status === 429) return "Demasiados intentos: espera unos minutos antes de volver a intentarlo.";
  if (e?.status === 409) {
    const msg = typeof e.body?.message === "string" ? e.body.message : (e.message ?? "");
    return `No se puede ahora: ${msg} Recarga para ver el estado actual.`;
  }
  const d = describeApiError(err);
  return `${d.title}: ${d.detail}`;
}

/** Formulario de reautenticación (contraseña + TOTP si la cuenta lo tiene) para las acciones sin frase. */
function ReauthForm(props: {
  testId: string;
  title: string;
  children?: ReactNode;
  needsTotp: boolean;
  busy: boolean;
  error: unknown;
  canSubmit?: boolean;
  onSubmit: (c: { password: string; totp?: string }) => void;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  useEffect(() => {
    // Código ya usado: el formulario sigue abierto y se vacía el TOTP (hace falta el SIGUIENTE).
    if (isTotpReusedError(props.error)) setTotp("");
  }, [props.error]);
  const ready = password.length > 0 && (!props.needsTotp || totp.trim().length > 0) && props.canSubmit !== false;
  return (
    <form
      data-testid={props.testId}
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) props.onSubmit({ password, ...(props.needsTotp ? { totp: totp.trim() } : {}) });
      }}
    >
      <h4>{props.title}</h4>
      {props.children}
      <label>
        Tu contraseña{" "}
        <input
          type="password"
          data-testid={`${props.testId}-password`}
          value={password}
          autoComplete="current-password"
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>{" "}
      {props.needsTotp && (
        <label>
          Código de 2FA (o de recuperación){" "}
          <input
            data-testid={`${props.testId}-totp`}
            value={totp}
            autoComplete="one-time-code"
            onChange={(e) => setTotp(e.target.value)}
          />
        </label>
      )}
      {props.error ? (
        <p
          role="alert"
          className="error"
          data-testid={`${props.testId}-error`}
          data-error-kind={isTotpReusedError(props.error) ? "totp_code_reused" : undefined}
        >
          {replayActionMessage(props.error)}
        </p>
      ) : null}
      <p>
        <Button type="submit" data-testid={`${props.testId}-submit`} disabled={!ready || props.busy}>
          Confirmar
        </Button>{" "}
        <Button type="button" variant="link" data-testid={`${props.testId}-cancel`} onClick={props.onCancel}>
          Cancelar
        </Button>
      </p>
    </form>
  );
}

type RowAction =
  | { kind: "delete" | "purge" | "unprotect-official"; r: AdminReplay; phrase: string }
  | { kind: "unprotect" | "protect" | "restore"; r: AdminReplay };

type Reauth =
  | { kind: "cleanup-run"; plan: CleanupPlan }
  | { kind: "janitor"; enable: boolean }
  | { kind: "settings"; changes: { key: string; value: SettingValue; expectedVersion: number }[] };

const REPLAY_PREFIX = "replays.";
const JANITOR_ENABLED = "replays.janitor.enabled";
/** Claves que el dry-run admite como `overrides` (janitor y retención). */
const isJanitorKey = (k: string) => k.startsWith("replays.janitor.") || k.startsWith("replays.retention.");

function parseValue(s: SystemSetting, raw: string): SettingValue | undefined {
  if (s.type === "boolean") return raw === "true";
  if (s.type === "enum") return raw;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) return undefined;
  if (s.type === "integer" && !Number.isInteger(n)) return undefined;
  return n;
}

export function AdminReplaysPage(props: { me: Me }) {
  const needsTotp = props.me.twoFactorEnabled;
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [janitor, setJanitor] = useState<JanitorStatus | null>(null);
  const [settings, setSettings] = useState<SystemSetting[]>([]);
  const [items, setItems] = useState<AdminReplay[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [filters, setFilters] = useState({ state: "", cls: "", prot: "", q: "" });
  const [applied, setApplied] = useState(filters);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Limpieza manual y encendido del janitor.
  const [plan, setPlan] = useState<CleanupPlan | null>(null);
  const [reauth, setReauth] = useState<Reauth | null>(null);
  const [reauthError, setReauthError] = useState<unknown>(null);
  // Configuración con vista previa.
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<{ key: string; plan: CleanupPlan } | null>(null);
  const [overCap, setOverCap] = useState(false);
  // Acciones por replay.
  const [row, setRow] = useState<RowAction | null>(null);
  const [rowError, setRowError] = useState<unknown>(null);
  const [reason, setReason] = useState("");
  const [restoreProtect, setRestoreProtect] = useState(false);

  const replaySettings = settings.filter((s) => s.key.startsWith(REPLAY_PREFIX) && s.key !== JANITOR_ENABLED);
  const enabledSetting = settings.find((s) => s.key === JANITOR_ENABLED);

  const loadList = useCallback(async (f: typeof filters, cursor?: string) => {
    const qs = new URLSearchParams({ limit: "50" });
    if (f.state) qs.set("state", f.state);
    if (f.cls) qs.set("class", f.cls);
    if (f.prot) qs.set("protected", f.prot);
    if (f.q.trim()) qs.set("q", f.q.trim().toLowerCase());
    if (cursor) qs.set("cursor", cursor);
    const r = await api<{ items: AdminReplay[]; nextCursor: string | null }>("GET", `/admin/replays?${qs.toString()}`);
    setItems((prev) => (cursor ? [...prev, ...r.items] : r.items));
    setNextCursor(r.nextCursor);
  }, []);

  const reload = useCallback(
    async (f: typeof filters) => {
      setLoading(true);
      setLoadError(null);
      try {
        const [u, j, s] = await Promise.all([
          api<StorageUsage>("GET", "/admin/replays/usage"),
          api<JanitorStatus>("GET", "/admin/replays/janitor"),
          api<{ settings: SystemSetting[] }>("GET", "/admin/settings"),
        ]);
        setUsage(u);
        setJanitor(j);
        setSettings(s.settings);
        await loadList(f);
      } catch (e) {
        setLoadError(e);
      } finally {
        setLoading(false);
      }
    },
    [loadList],
  );

  useEffect(() => {
    void reload(applied);
  }, [reload, applied]);

  // ------------------------------------------------------------ configuración

  const changes = replaySettings
    .map((s) => {
      const raw = draft[s.key];
      if (raw === undefined) return null;
      const v = parseValue(s, raw);
      if (v === undefined || v === s.value) return null;
      return { key: s.key, value: v, expectedVersion: s.version };
    })
    .filter((c): c is { key: string; value: SettingValue; expectedVersion: number } => c !== null);
  const invalid = replaySettings.some((s) => draft[s.key] !== undefined && parseValue(s, draft[s.key]!) === undefined);
  const overrides = Object.fromEntries(changes.filter((c) => isJanitorKey(c.key)).map((c) => [c.key, c.value]));
  const overridesKey = JSON.stringify(overrides);
  const needsPreview = Object.keys(overrides).length > 0;
  const previewFresh = !needsPreview || preview?.key === overridesKey;
  const previewBlocked = needsPreview && preview?.key === overridesKey && preview.plan.blocked;
  const anySensitive = changes.some((c) => settings.find((s) => s.key === c.key)?.sensitive);

  async function simulateChange() {
    setActionError(null);
    try {
      const p = await api<CleanupPlan>("POST", "/admin/replays/cleanup", { mode: "dry_run", overrides });
      setPreview({ key: overridesKey, plan: p });
      setOverCap(false);
    } catch (e) {
      setActionError(replayActionMessage(e));
    }
  }

  async function patchSettings(
    list: { key: string; value: SettingValue; expectedVersion: number }[],
    creds?: { password: string; totp?: string },
  ) {
    await api("PATCH", "/admin/settings", { changes: list, ...(creds ?? {}) }, creds ? { reauth: true } : {});
  }

  async function saveSettings() {
    if (anySensitive) {
      setReauthError(null);
      setReauth({ kind: "settings", changes });
      return;
    }
    setBusy(true);
    try {
      await patchSettings(changes);
      setNotice("Configuración guardada.");
      setDraft({});
      setPreview(null);
      void reload(applied);
    } catch (e) {
      setActionError(replayActionMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // ------------------------------------------------------------ limpieza manual

  async function simulateCleanup() {
    setActionError(null);
    try {
      setPlan(await api<CleanupPlan>("POST", "/admin/replays/cleanup", { mode: "dry_run", limit: 50 }));
    } catch (e) {
      setActionError(replayActionMessage(e));
    }
  }
  const planFresh = !!plan && !plan.usesOverrides && new Date(plan.expiresAt).getTime() > Date.now();

  async function onReauth(c: { password: string; totp?: string }) {
    const r = reauth;
    if (!r) return;
    setBusy(true);
    setReauthError(null);
    try {
      if (r.kind === "cleanup-run") {
        const out = await api<{ trashed: number; skipped: unknown[]; physicalCleanup: string }>(
          "POST",
          "/admin/replays/cleanup",
          { mode: "run", confirmToken: r.plan.confirmToken, ...c },
          { reauth: true },
        );
        setNotice(
          `Limpieza hecha: ${out.trashed} replay(s) a la papelera, ${out.skipped.length} omitido(s)` +
            (out.physicalCleanup === "deferred_until_enabled"
              ? ". El janitor está apagado: los ficheros no se mueven ni se purgan hasta encenderlo."
              : "."),
        );
        setPlan(null);
      } else if (r.kind === "janitor") {
        if (!enabledSetting) throw new Error("ajuste no disponible");
        await patchSettings([{ key: JANITOR_ENABLED, value: r.enable, expectedVersion: enabledSetting.version }], c);
        setNotice(r.enable ? "Janitor ENCENDIDO: la próxima pasada aplicará la retención." : "Janitor apagado.");
        setPlan(null);
      } else {
        await patchSettings(r.changes, c);
        setNotice("Configuración guardada.");
        setDraft({});
        setPreview(null);
      }
      setReauth(null);
      void reload(applied);
    } catch (e) {
      setReauthError(e);
    } finally {
      setBusy(false);
    }
  }

  // ------------------------------------------------------------ acciones por replay

  function openRow(a: RowAction) {
    setRow(a);
    setRowError(null);
    setReason("");
    setRestoreProtect(false);
    setActionError(null);
  }

  async function exportReplay(r: AdminReplay) {
    setActionError(null);
    try {
      const out = await downloadReplayExport(r.battleId);
      setNotice(
        `Exportado ${short(r.battleId)} (${formatBytes(out.bytes)}).` +
          (out.truncated ? " Es un replay TRUNCADO: íntegro pero incompleto, no certificado como válido." : ""),
      );
    } catch (e) {
      setActionError(replayActionMessage(e));
    }
  }

  async function runRow(creds?: ConfirmCredentials | { password: string; totp?: string }) {
    const a = row;
    if (!a) return;
    setBusy(true);
    setRowError(null);
    const id = a.r.battleId;
    const auth = creds ? { password: creds.password, ...(creds.totp ? { totp: creds.totp } : {}) } : {};
    const phrase = creds && "phrase" in creds ? { confirmPhrase: creds.phrase } : {};
    try {
      if (a.kind === "delete") {
        const out = await api<{ physicalCleanup: string }>(
          "DELETE",
          `/admin/replays/${id}`,
          { ...auth, ...phrase, reason },
          { reauth: true },
        );
        setNotice(
          `Replay ${short(id)} en la papelera (se puede restaurar). El resultado y las estadísticas se conservan.` +
            (out.physicalCleanup === "deferred_until_enabled"
              ? " El janitor está apagado: el fichero no se mueve."
              : ""),
        );
      } else if (a.kind === "purge") {
        const out = await api<{ physicalCleanup: string; notBefore: string }>(
          "POST",
          `/admin/replays/${id}/purge`,
          { ...auth, ...phrase },
          { reauth: true },
        );
        setNotice(
          out.physicalCleanup === "deferred_until_enabled"
            ? `Purga de ${short(id)} pedida: se hará cuando enciendas el janitor (nunca antes de ${when(out.notBefore)}).`
            : `Purga de ${short(id)} pedida: la hará el janitor en su próxima pasada (no antes de ${when(out.notBefore)}).`,
        );
      } else if (a.kind === "unprotect" || a.kind === "unprotect-official") {
        await api("POST", `/admin/replays/${id}/unprotect`, { ...auth, ...phrase, reason }, { reauth: true });
        setNotice(`Replay ${short(id)} desprotegido.`);
      } else if (a.kind === "protect") {
        await api("POST", `/admin/replays/${id}/protect`, { reason });
        setNotice(`Replay ${short(id)} protegido.`);
      } else {
        const out = await api<{ status: string; expiredUnderCurrentPolicy: boolean }>(
          "POST",
          `/admin/replays/${id}/restore`,
          { protect: restoreProtect },
        );
        setNotice(
          (out.status === "restored"
            ? `Replay ${short(id)} restaurado.`
            : `Restauración de ${short(id)} pedida: el janitor devolverá sus ficheros en su próxima pasada.`) +
            (out.expiredUnderCurrentPolicy
              ? " Aviso: con la retención vigente volvería a la papelera en la próxima pasada; protégelo para conservarlo."
              : ""),
        );
      }
      setRow(null);
      void reload(applied);
    } catch (e) {
      setRowError(e);
    } finally {
      setBusy(false);
    }
  }

  function applyFilters(e: FormEvent) {
    e.preventDefault();
    setApplied({ ...filters });
  }

  if (loading && !usage && !loadError) return <LoadingState label="los replays" />;
  if (loadError && !usage)
    return (
      <ErrorState label="los replays y el almacenamiento" error={loadError} onRetry={() => void reload(applied)} />
    );

  const reasonInput = (
    <label>
      Motivo (queda en la auditoría){" "}
      <input data-testid="replay-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
    </label>
  );

  return (
    <Panel data-testid="admin-replays-page">
      <h2>Replays y almacenamiento</h2>
      {notice && (
        <p role="status" data-testid="replays-notice">
          {notice}
        </p>
      )}
      {actionError && (
        <div role="alert" className="error" data-testid="replays-action-error">
          {actionError}
        </div>
      )}

      {/* ---------------------------------------------------------------- espacio */}
      {usage && (
        <section data-testid="replays-usage">
          <h3>Espacio</h3>
          <ul>
            <li>
              Usado: <strong data-testid="usage-used">{formatBytes(usage.usedBytes)}</strong> (
              {usage.byState.published?.count ?? 0} publicados, {usage.byState.trashed?.count ?? 0} en la papelera)
            </li>
            <li>
              Disponible en el volumen:{" "}
              <strong data-testid="usage-available">
                {usage.filesystem ? formatBytes(usage.filesystem.availableBytes) : "no medible"}
              </strong>
              {usage.filesystemError ? ` (${usage.filesystemError})` : ""}
            </li>
            <li>
              Cuota: {formatBytes(usage.quota.maxBytes)} ·{" "}
              <span data-testid="usage-quota-percent">
                {usage.quota.usedPercent === null ? "—" : `${usage.quota.usedPercent} %`}
              </span>{" "}
              usado
            </li>
            <li>
              Reserva mínima: {formatBytes(usage.reserve.minFreeBytes)} · disponible ={" "}
              <span data-testid="usage-reserve-percent">
                {usage.reserve.availablePercentOfReserve === null
                  ? "—"
                  : `${usage.reserve.availablePercentOfReserve} %`}
              </span>{" "}
              de la reserva
              {usage.reserve.belowReserve ? (
                <strong className="error"> · POR DEBAJO DE LA RESERVA: las batallas no arrancan</strong>
              ) : null}
            </li>
            <li>
              Pendiente: {usage.pendingRequests.restore} restauración(es), {usage.pendingRequests.purge} purga(s) ·
              huérfanos: {usage.janitor.orphanFiles ?? "—"} · filas sin fichero: {usage.janitor.missingFiles ?? "—"}
            </li>
          </ul>
        </section>
      )}

      {/* ---------------------------------------------------------------- janitor */}
      {janitor && (
        <section data-testid="replays-janitor">
          <h3>Janitor (limpieza automática)</h3>
          <p>
            Estado:{" "}
            <StatusBadge variant={janitor.enabled ? "ok" : "warn"} data-testid="janitor-enabled">
              {janitor.enabled ? "encendido" : "apagado"}
            </StatusBadge>{" "}
            · cada {janitor.intervalMinutes ?? "—"} min
            {janitor.settingsError ? ` · configuración ilegible: ${janitor.settingsError}` : ""}
          </p>
          {!janitor.enabled && (
            <p className="warn" data-testid="janitor-disabled-warning">
              Apagado: no aplica la retención ni mueve o purga ficheros (sólo limpia parciales e incompletos). Lo que
              borres queda en la papelera lógica hasta encenderlo.
            </p>
          )}
          <ul data-testid="janitor-runs">
            {janitor.instances.map((i) => (
              <li key={i.owner}>
                Última pasada: {when(i.lastFinishedAt)} ({passOutcomeText(i.lastOutcome)}) · próxima:{" "}
                {when(i.nextRunAt)}
              </li>
            ))}
            {janitor.lastRuns.slice(0, 5).map((r, n) => (
              <li key={`run-${n}`}>
                {when(r.at)}: {passOutcomeText(r.outcome)} · a la papelera {r.retention?.trashed ?? 0} · purgados{" "}
                {r.purged ?? 0}
              </li>
            ))}
          </ul>
          {janitor.enabled ? (
            <Button
              data-testid="janitor-disable"
              onClick={() => {
                setReauthError(null);
                setReauth({ kind: "janitor", enable: false });
              }}
            >
              Apagar el janitor
            </Button>
          ) : (
            <>
              <Button
                data-testid="janitor-enable"
                disabled={!planFresh || plan?.blocked}
                onClick={() => {
                  setReauthError(null);
                  setReauth({ kind: "janitor", enable: true });
                }}
              >
                Encender el janitor
              </Button>
              {!planFresh && (
                <span data-testid="janitor-enable-hint"> Antes, simula la limpieza y revísala (abajo).</span>
              )}
              {planFresh && plan?.blocked && (
                <span> La simulación supera el tope por pasada: ajusta la retención.</span>
              )}
            </>
          )}
        </section>
      )}

      {/* ---------------------------------------------------------------- reautenticación */}
      {reauth && (
        <ReauthForm
          testId="replays-reauth"
          title={
            reauth.kind === "cleanup-run"
              ? `Confirmar la limpieza: ${reauth.plan.total} replay(s), ${formatBytes(reauth.plan.bytes)}`
              : reauth.kind === "janitor"
                ? reauth.enable
                  ? `Encender el janitor: aplicará la retención (la simulación revisada: ${plan?.total ?? 0} replay(s), ${formatBytes(plan?.bytes)})`
                  : "Apagar el janitor"
                : "Guardar ajustes críticos de replays (pueden acabar borrando replays)"
          }
          needsTotp={needsTotp}
          busy={busy}
          error={reauthError}
          onSubmit={(c) => void onReauth(c)}
          onCancel={() => setReauth(null)}
        />
      )}

      {/* ---------------------------------------------------------------- limpieza manual */}
      <section data-testid="replays-cleanup">
        <h3>Limpieza manual</h3>
        <Button data-testid="cleanup-simulate" onClick={() => void simulateCleanup()}>
          Simular con la configuración guardada
        </Button>
        {plan && (
          <div data-testid="cleanup-plan">
            <p>
              Irían a la papelera <strong data-testid="cleanup-total">{plan.total}</strong> replay(s),{" "}
              <strong data-testid="cleanup-bytes">{formatBytes(plan.bytes)}</strong> (tope por pasada: {plan.cap}).
              Válida hasta {when(plan.expiresAt)}.
            </p>
            {plan.blocked && (
              <p className="error" data-testid="cleanup-blocked">
                Supera el tope por pasada: no se puede ejecutar. Ajusta la retención o el tope.
              </p>
            )}
            <CleanupPlanItems key={plan.planId} plan={plan} />
            <Button
              data-testid="cleanup-run"
              disabled={!plan.confirmToken || plan.total === 0}
              onClick={() => {
                setReauthError(null);
                setReauth({ kind: "cleanup-run", plan });
              }}
            >
              Ejecutar esta limpieza
            </Button>
          </div>
        )}
      </section>

      {/* ---------------------------------------------------------------- configuración */}
      <section data-testid="replays-settings">
        <h3>Retención, janitor y cuotas</h3>
        <p>Todos se aplican en caliente (sin reiniciar). Los de retención y janitor exigen simular antes de guardar.</p>
        <table className="stack-table">
          <tbody>
            {replaySettings.map((s) => (
              <tr key={s.key}>
                <td>
                  <code>{s.key}</code>
                </td>
                <td>
                  {s.type === "boolean" ? (
                    <input
                      type="checkbox"
                      data-testid={`replay-setting-${s.key}`}
                      aria-label={s.key}
                      checked={(draft[s.key] ?? String(s.value)) === "true"}
                      onChange={(e) => setDraft({ ...draft, [s.key]: String(e.target.checked) })}
                    />
                  ) : (
                    <input
                      data-testid={`replay-setting-${s.key}`}
                      aria-label={s.key}
                      value={draft[s.key] ?? String(s.value)}
                      onChange={(e) => setDraft({ ...draft, [s.key]: e.target.value })}
                    />
                  )}
                </td>
                <td>
                  {s.min ?? "—"}…{s.max ?? "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {invalid && <p className="error">Hay valores con formato inválido.</p>}
        <Button
          data-testid="settings-preview"
          disabled={!needsPreview || invalid}
          onClick={() => void simulateChange()}
        >
          Ver el efecto
        </Button>{" "}
        {preview && preview.key === overridesKey && (
          <span data-testid="settings-preview-result">
            Con estos valores, la próxima pasada enviaría {preview.plan.total} replay(s) (
            {formatBytes(preview.plan.bytes)}) a la papelera
            {preview.plan.blocked ? ` y SUPERA el tope por pasada (${preview.plan.cap})` : ""}.
          </span>
        )}
        {previewBlocked && (
          <label>
            <input
              type="checkbox"
              data-testid="settings-overcap-confirm"
              checked={overCap}
              onChange={(e) => setOverCap(e.target.checked)}
            />{" "}
            Entiendo que supera el tope (la pasada se abortará sin borrar nada) y quiero guardarlo igualmente
          </label>
        )}
        <p>
          <Button
            data-testid="settings-save"
            disabled={changes.length === 0 || invalid || !previewFresh || (previewBlocked && !overCap) || busy}
            onClick={() => void saveSettings()}
          >
            Guardar
          </Button>
        </p>
      </section>

      {/* ---------------------------------------------------------------- listado */}
      <section data-testid="replays-list">
        <h3>Replays</h3>
        <form onSubmit={applyFilters} data-testid="replays-filters">
          <select
            data-testid="filter-state"
            aria-label="Estado"
            value={filters.state}
            onChange={(e) => setFilters({ ...filters, state: e.target.value })}
          >
            <option value="">publicados y papelera</option>
            <option value="published">publicados</option>
            <option value="trashed">papelera</option>
            <option value="purged">purgados</option>
          </select>{" "}
          <select
            data-testid="filter-class"
            aria-label="Clase"
            value={filters.cls}
            onChange={(e) => setFilters({ ...filters, cls: e.target.value })}
          >
            <option value="">todas las clases</option>
            <option value="official">oficial</option>
            <option value="tournament">torneo</option>
            <option value="practice">práctica</option>
          </select>{" "}
          <select
            data-testid="filter-protected"
            aria-label="Protección"
            value={filters.prot}
            onChange={(e) => setFilters({ ...filters, prot: e.target.value })}
          >
            <option value="">protegidos o no</option>
            <option value="true">protegidos</option>
            <option value="false">sin proteger</option>
          </select>{" "}
          <input
            data-testid="filter-q"
            aria-label="Identificador de la batalla (inicio)"
            placeholder="id de la batalla (inicio)"
            value={filters.q}
            onChange={(e) => setFilters({ ...filters, q: e.target.value })}
          />{" "}
          <Button type="submit" data-testid="filter-apply">
            Buscar
          </Button>
        </form>

        {row && (row.kind === "delete" || row.kind === "purge" || row.kind === "unprotect-official") && (
          <ConfirmDestructive
            key={`${row.kind}-${row.r.battleId}`}
            title={
              row.kind === "delete"
                ? `Borrar el replay ${short(row.r.battleId)}`
                : row.kind === "purge"
                  ? `Purgar el replay ${short(row.r.battleId)} (IRREVERSIBLE)`
                  : `Desproteger el replay OFICIAL ${short(row.r.battleId)}`
            }
            impact={{
              summary:
                row.kind === "delete"
                  ? `Va a la papelera (${formatBytes(row.r.bytes)}, ${replayClassText(row.r.class)}); se puede restaurar hasta que se purgue. El resultado y las estadísticas se conservan. Las copias de seguridad existentes no se tocan.`
                  : row.kind === "purge"
                    ? "Borra físicamente sus ficheros en la próxima pasada del janitor. No se puede deshacer (las copias de seguridad existentes no se purgan)."
                    : "Un oficial desprotegido se puede borrar a mano. Con retención de oficiales indefinida, la limpieza automática sigue sin tocarlo.",
              counts: {},
            }}
            phrase={row.phrase}
            needsTotp={needsTotp}
            busy={busy}
            error={rowError}
            onConfirm={(c) => void runRow(c)}
            onCancel={() => setRow(null)}
          >
            {row.kind !== "purge" ? reasonInput : null}
          </ConfirmDestructive>
        )}
        {row && row.kind === "unprotect" && (
          <ReauthForm
            testId="replay-unprotect"
            title={`Desproteger el replay ${short(row.r.battleId)}`}
            needsTotp={needsTotp}
            busy={busy}
            error={rowError}
            canSubmit={reason.trim().length >= 3}
            onSubmit={(c) => void runRow(c)}
            onCancel={() => setRow(null)}
          >
            {reasonInput}
          </ReauthForm>
        )}
        {row && (row.kind === "protect" || row.kind === "restore") && (
          <form
            data-testid={`replay-${row.kind}-form`}
            onSubmit={(e) => {
              e.preventDefault();
              void runRow();
            }}
          >
            <h4>
              {row.kind === "protect" ? "Proteger" : "Restaurar"} el replay {short(row.r.battleId)}
            </h4>
            {row.kind === "protect" ? (
              reasonInput
            ) : (
              <label>
                <input
                  type="checkbox"
                  data-testid="restore-protect"
                  checked={restoreProtect}
                  onChange={(e) => setRestoreProtect(e.target.checked)}
                />{" "}
                Protegerlo a la vez (si no, la retención vigente puede volver a mandarlo a la papelera)
              </label>
            )}
            {rowError ? (
              <p role="alert" className="error" data-testid="replay-row-error">
                {replayActionMessage(rowError)}
              </p>
            ) : null}
            <Button
              type="submit"
              data-testid={`replay-${row.kind}-submit`}
              disabled={busy || (row.kind === "protect" && reason.trim().length < 3)}
            >
              Confirmar
            </Button>{" "}
            <Button type="button" variant="link" onClick={() => setRow(null)}>
              Cancelar
            </Button>
          </form>
        )}

        {items.length === 0 ? (
          <EmptyState message="No hay replays con esos filtros." data-testid="replays-empty" />
        ) : (
          <table className="stack-table">
            <tbody>
              {items.map((r) => (
                <tr key={r.battleId} data-testid={`replay-row-${r.battleId}`}>
                  <td>
                    <code>{short(r.battleId)}</code>
                  </td>
                  <td>
                    {replayClassText(r.class)}
                    {r.protected ? " · protegido" : ""}
                    {r.truncated ? " · truncado" : ""}
                  </td>
                  <td>
                    {r.state === "trashed"
                      ? `papelera${r.inTrashFolder ? " (fichero movido)" : ""}${r.restoreRequested ? " · restaurando" : ""}${r.purgeRequested ? " · purga pedida" : ""}`
                      : labelOf(STATE_NAME, r.state)}
                  </td>
                  <td>{formatBytes(r.bytes)}</td>
                  <td>{when(r.createdAt)}</td>
                  <td>
                    {r.actions.export && (
                      <Button data-testid={`replay-export-${r.battleId}`} onClick={() => void exportReplay(r)}>
                        Exportar
                      </Button>
                    )}{" "}
                    {r.actions.delete && (
                      <Button
                        data-testid={`replay-delete-${r.battleId}`}
                        onClick={() => openRow({ kind: "delete", r, phrase: r.confirmPhrases.delete })}
                      >
                        Borrar
                      </Button>
                    )}{" "}
                    {r.actions.restore && (
                      <Button
                        data-testid={`replay-restore-${r.battleId}`}
                        onClick={() => openRow({ kind: "restore", r })}
                      >
                        Restaurar
                      </Button>
                    )}{" "}
                    {r.actions.purge && (
                      <Button
                        data-testid={`replay-purge-${r.battleId}`}
                        onClick={() => openRow({ kind: "purge", r, phrase: r.confirmPhrases.purge })}
                      >
                        Purgar
                      </Button>
                    )}{" "}
                    {r.actions.protect && (
                      <Button
                        data-testid={`replay-protect-${r.battleId}`}
                        onClick={() => openRow({ kind: "protect", r })}
                      >
                        Proteger
                      </Button>
                    )}{" "}
                    {r.actions.unprotect && (
                      <Button
                        data-testid={`replay-unprotect-${r.battleId}`}
                        onClick={() =>
                          openRow(
                            r.official && r.confirmPhrases.unprotect
                              ? { kind: "unprotect-official", r, phrase: r.confirmPhrases.unprotect }
                              : { kind: "unprotect", r },
                          )
                        }
                      >
                        Desproteger
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {nextCursor && (
          <Button data-testid="replays-more" onClick={() => void loadList(applied, nextCursor)}>
            Más
          </Button>
        )}
      </section>
    </Panel>
  );
}
