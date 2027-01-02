/**
 * ADM-1 · Administración → «Ajustes del sistema». Lista las claves REGISTRADAS por el servidor
 * (`GET /admin/settings`), permite editarlas (`PATCH /admin/settings`, validado y auditado en la
 * API) y AVISA de las que requieren reinicio del servicio consumidor. La UI no inventa claves ni
 * calcula límites: pinta lo que devuelve la API; la autorización la hace la API (sólo admin).
 */
import { Fragment, useCallback, useEffect, useState } from "react";
import { api, type Me } from "../../api.js";
import { TOTP_REUSED_MESSAGE, describeApiError, isTotpReusedError } from "../../errors.js";
import { Button, EmptyState, ErrorState, FormError, LoadingState, Panel, StatusBadge } from "../../ui/primitives.js";
import { OperationSetting, StaleSettings } from "./OperationSetting.js";

export type SettingValue = number | boolean | string;

export interface SystemSetting {
  key: string;
  type: "integer" | "number" | "boolean" | "enum" | "time";
  min: number | null;
  max: number | null;
  options: string[] | null;
  default: SettingValue;
  consumer: string;
  apply: "hot" | "restart";
  requiresRestart: boolean;
  /** R355-01 (D-OP-44) · cambiarla exige reautenticación fuerte: la pantalla pide contraseña (y TOTP). */
  sensitive?: boolean;
  description: string;
  envCeiling: number | null;
  value: SettingValue;
  source: "database" | "environment" | "default";
  version: number;
  updatedAt: string | null;
}

interface PatchResult {
  settings: SystemSetting[];
  changed: { key: string; requiresRestart: boolean }[];
  pendingRestart: string[];
}

const SOURCE_TEXT: Record<SystemSetting["source"], string> = {
  database: "guardado",
  environment: "entorno",
  default: "por defecto",
};

/** Sección de la pantalla de cada clave (por dominio). V1 ADM-2 · `worker.*` tiene la suya. */
export function settingSection(key: string): string {
  if (key.startsWith("worker.")) return "Servicio de batallas: batallas simultáneas, tope de tiempo, bots y reintentos";
  if (key.startsWith("replays.")) return "Replays: almacenamiento y limpieza";
  if (key.startsWith("accounts.")) return "Entrada a las cuentas";
  return "Otros";
}

const CTF_KEY = "battles.ctf_enabled";
const TWO_FACTOR_KEY = "accounts.two_factor_enabled";
const TRIAL_CATALOG_ENABLED = "battles.trial_catalog_enabled";
const REGISTRATION_KEY = "accounts.registration_open";
const ACTIVATION_HOURS_KEY = "accounts.activation_link_hours";
/** W-20 · límites de uso, en palabras. Los márgenes y los valores los da la API. */
const LIMITS: readonly { key: string; label: string; hint: string }[] = [
  {
    key: "limits.registrations_per_minute",
    label: "Registros por minuto",
    hint: "Desde la misma dirección de red.",
  },
  {
    key: "limits.logins_per_minute",
    label: "Inicios de sesión por minuto",
    hint: "Desde la misma dirección de red, acierten o no.",
  },
  {
    key: "limits.login_failures",
    label: "Contraseñas falladas antes de bloquear",
    hint: "Con la misma cuenta y dirección de red. El bloqueo dura 15 minutos.",
  },
  {
    key: "limits.bot_versions_per_hour",
    label: "Versiones de bot por hora",
    hint: "Por usuario. Crear una versión y enviarla a validación se cuentan por separado.",
  },
  {
    key: "limits.spectators_per_battle",
    label: "Espectadores por batalla",
    hint: "A la vez, en directo. Bajarlo no echa a quien ya está mirando; tarda unos segundos en aplicarse.",
  },
  {
    key: "tournaments.max_rounds_per_pairing",
    label: "Partidas por enfrentamiento en un torneo",
    hint: "Lo más que se puede pedir al crear un torneo; si no se pide nada, se juega 1. No cambia los ya creados.",
  },
  {
    key: "tournaments.max_battles",
    label: "Batallas por torneo",
    hint:
      "Contando todo el calendario. Un torneo que lo alcanza no admite más inscripciones. Cada torneo conserva el " +
      "límite que había al crearlo.",
  },
];

/** W-11, W-12, W-14 · ajustes que se cambian en su propia pantalla (o en su tarjeta): no salen en la tabla general. */
const OWN_PLACE = [
  ...LIMITS.map((l) => l.key),
  CTF_KEY,
  REGISTRATION_KEY,
  ACTIVATION_HOURS_KEY,
  "streaming.rate_control",
  "backup.daily_time_utc",
  "backup.replay_retention_days",
];

/** W-11 · Habilitar o deshabilitar las batallas de captura de bandera. */
function CtfCard(props: { setting: SystemSetting; onSaved: (s: SystemSetting[]) => void; onReload: () => void }) {
  return (
    <section data-testid="ctf-setting">
      <h3>Captura de bandera</h3>
      <OperationSetting
        setting={props.setting}
        label="Batallas de captura de bandera"
        hint={
          "Deshabilitadas, no se pueden crear ni volver a poner en cola, y las que ya estaban en la cola esperan sin " +
          "ejecutarse. No se borra nada: se jugarán solas al habilitarlas, o puedes cancelarlas en Batallas y cola. " +
          "Una batalla que ya se esté jugando termina."
        }
        options={[
          { value: "false", label: "Deshabilitadas" },
          { value: "true", label: "Habilitadas" },
        ]}
        savedText={(v) =>
          v === true
            ? "Habilitadas: ya se pueden crear, y las que esperaban en la cola se jugarán."
            : "Deshabilitadas: no se crean ni se ejecutan más. Las que estaban en la cola se quedan esperando."
        }
        onSaved={props.onSaved}
        onReload={props.onReload}
      />
    </section>
  );
}

/** Hay una fila guardada que el servidor no pudo leer (p. ej. tocada a mano): está usando otra cosa en su lugar. */
const isUnreadable = (s: SystemSetting) => s.version > 0 && s.source !== "database";

/** W-13 · Registro abierto o cerrado, y cuánto vale un enlace de activación. */
function AccountsCard(props: {
  registration: SystemSetting;
  hours: SystemSetting;
  onSaved: (s: SystemSetting[]) => void;
  onReload: () => void;
}) {
  return (
    <section data-testid="accounts-setting">
      <h3>Registro de cuentas</h3>
      {isUnreadable(props.registration) && (
        <p role="alert" className="warn" data-testid="registration-unreadable">
          El valor guardado no se puede leer y, por seguridad, el registro está cerrado. Elige una opción y guarda.
        </p>
      )}
      <OperationSetting
        setting={props.registration}
        // Un valor ilegible cuenta como cerrado (así lo aplica la API).
        fallback={isUnreadable(props.registration) ? false : null}
        unreadable={isUnreadable(props.registration)}
        label="Registro"
        hint={
          <>
            Cerrado, nadie puede crear su propia cuenta: las creas tú en{" "}
            <a href="#/admin">Usuarios y seguridad → Crear una cuenta</a>. Las cuentas que ya existen y los enlaces de
            activación entregados siguen funcionando.
          </>
        }
        options={[
          { value: "true", label: "Abierto: cualquiera puede crear su cuenta" },
          { value: "false", label: "Cerrado: sólo un administrador crea cuentas" },
        ]}
        savedText={(v) =>
          v === true ? "Registro abierto: cualquiera puede crear su cuenta." : "Registro cerrado desde este momento."
        }
        onSaved={props.onSaved}
        onReload={props.onReload}
      />
      <OperationSetting
        setting={props.hours}
        unreadable={isUnreadable(props.hours)}
        label="Horas que vale un enlace de activación"
        hint={`De ${props.hours.min} a ${props.hours.max}. Los enlaces ya entregados conservan su fecha.`}
        savedText={(v) => `Guardado: los enlaces que generes desde ahora valdrán ${String(v)} h.`}
        onSaved={props.onSaved}
        onReload={props.onReload}
      />
    </section>
  );
}

/** W-20 y TD-085 · Límites de registro, inicio de sesión, versiones, espectadores y tamaño de los torneos. */
function LimitsCard(props: { settings: SystemSetting[]; onSaved: (s: SystemSetting[]) => void; onReload: () => void }) {
  const limits = LIMITS.flatMap((l) => {
    const setting = props.settings.find((s) => s.key === l.key);
    return setting ? [{ ...l, setting }] : [];
  });
  if (limits.length === 0) return null;
  return (
    <section data-testid="limits-setting">
      <h3>Límites</h3>
      {limits.map(({ key, label, hint, setting }) => (
        <OperationSetting
          key={key}
          setting={setting}
          unreadable={isUnreadable(setting)}
          label={label}
          hint={`De ${setting.min} a ${setting.max}; de fábrica, ${String(setting.default)}. ${hint}`}
          savedText={(v) => `Guardado: ${String(v)}. Se aplica sin reiniciar.`}
          onSaved={props.onSaved}
          onReload={props.onReload}
        />
      ))}
    </section>
  );
}

/** Por qué una clave sensible exige reautenticación (lo que puede salir mal). */
export function criticalReason(key: string): string {
  if (key.startsWith("worker.")) return "puede saturar la máquina o cortar batallas sanas";
  if (key.startsWith("accounts.")) return "cambia lo que se pide para entrar a todas las cuentas";
  return "puede acabar borrando replays";
}

/** Texto del rango/techo que ve el admin (lo que la API validará). */
export function rangeText(s: SystemSetting): string {
  if (s.type === "boolean") return "sí / no";
  if (s.type === "enum") return (s.options ?? []).join(" | ");
  const ceil = s.envCeiling !== null ? ` · techo del entorno: ${s.envCeiling}` : "";
  return `${s.min}–${s.max}${ceil}`;
}

/** Convierte lo tecleado al tipo de la clave (la API vuelve a validar). */
export function parseDraft(s: SystemSetting, raw: string | boolean): SettingValue | undefined {
  if (s.type === "boolean") return typeof raw === "boolean" ? raw : raw === "true";
  if (s.type === "enum") return String(raw);
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function SettingRow(props: { s: SystemSetting; busy: boolean; onSave: (s: SystemSetting, v: SettingValue) => void }) {
  const { s } = props;
  const [draft, setDraft] = useState<string | boolean>(typeof s.value === "boolean" ? s.value : String(s.value));
  // El borrador se resincroniza SÓLO cuando cambia lo vigente (valor/versión), y durante el render:
  // un efecto pasivo corría también al montar y, si se ejecutaba tras escribir el usuario, le devolvía
  // el borrador al valor del servidor (botón «Guardar» deshabilitado, cambio perdido).
  const serverKey = `${s.version}|${String(s.value)}`;
  const [seenKey, setSeenKey] = useState(serverKey);
  if (seenKey !== serverKey) {
    setSeenKey(serverKey);
    setDraft(typeof s.value === "boolean" ? s.value : String(s.value));
  }
  const parsed = parseDraft(s, draft);
  const dirty = parsed !== undefined && parsed !== s.value;
  const id = `setting-${s.key}`;
  return (
    <tr data-testid={`setting-row-${s.key}`}>
      <td>
        <label htmlFor={id}>
          <code>{s.key}</code>
        </label>
        <br />
        <small>{s.description}</small>
      </td>
      <td>
        {s.type === "boolean" ? (
          <input
            id={id}
            type="checkbox"
            data-testid={`setting-input-${s.key}`}
            checked={draft === true}
            onChange={(e) => setDraft(e.target.checked)}
          />
        ) : s.type === "enum" ? (
          <select
            id={id}
            data-testid={`setting-input-${s.key}`}
            value={String(draft)}
            onChange={(e) => setDraft(e.target.value)}
          >
            {(s.options ?? []).map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
        ) : (
          <input
            id={id}
            type="number"
            data-testid={`setting-input-${s.key}`}
            min={s.min ?? undefined}
            max={s.envCeiling ?? s.max ?? undefined}
            step={s.type === "integer" ? 1 : "any"}
            value={String(draft)}
            onChange={(e) => setDraft(e.target.value)}
          />
        )}
        <br />
        <small>{rangeText(s)}</small>
      </td>
      <td>
        <span data-testid={`setting-apply-${s.key}`} data-apply={s.apply}>
          {s.requiresRestart ? (
            <StatusBadge variant="warn">Requiere reiniciar «{s.consumer}»</StatusBadge>
          ) : (
            <StatusBadge variant="ok">En caliente (≈5 s)</StatusBadge>
          )}
        </span>
        <br />
        <small>
          Lee: {s.consumer} · Origen: {SOURCE_TEXT[s.source]}
        </small>
      </td>
      <td>
        <Button
          data-testid={`setting-save-${s.key}`}
          disabled={!dirty || props.busy}
          onClick={() => parsed !== undefined && props.onSave(s, parsed)}
        >
          Guardar
        </Button>
      </td>
    </tr>
  );
}

export function SettingsPage(props: { me: Me; onTwoFactorChange?: () => void }) {
  const [settings, setSettings] = useState<SystemSetting[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [pendingRestart, setPendingRestart] = useState<string[]>([]);
  // R355-01 · cambio pendiente de una clave SENSIBLE: no se envía hasta que el admin se reautentica.
  const [reauthFor, setReauthFor] = useState<{ s: SystemSetting; value: SettingValue } | null>(null);
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  // ACC-2FA (#351) · cada código TOTP vale una vez: un código repetido no es una contraseña mala.
  const [reauthMsg, setReauthMsg] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    api<{ settings: SystemSetting[] }>("GET", "/admin/settings")
      .then((r) => setSettings(r.settings))
      .catch((e) => setLoadError(e));
  }, []);
  useEffect(load, [load]);

  function requestSave(s: SystemSetting, value: SettingValue) {
    if (s.sensitive) {
      setSaveError(null);
      setPassword("");
      setTotp("");
      setReauthMsg(null);
      setReauthFor({ s, value });
      return;
    }
    void save(s, value);
  }

  async function save(s: SystemSetting, value: SettingValue, creds?: { password: string; totp: string }) {
    setBusy(true);
    setSaveError(null);
    try {
      const r = await api<PatchResult>("PATCH", "/admin/settings", {
        changes: [{ key: s.key, value, expectedVersion: s.version }],
        ...(creds ? { password: creds.password, ...(creds.totp ? { totp: creds.totp } : {}) } : {}),
      });
      setReauthFor(null);
      setPassword("");
      setTotp("");
      setSettings(r.settings);
      // Lo que enseñan las demás pantallas (código 2FA, «Ensayo») sale de `me`: hay que releerlo.
      if (s.key === TWO_FACTOR_KEY || s.key === TRIAL_CATALOG_ENABLED) props.onTwoFactorChange?.();
      // El aviso de reinicio se ACUMULA hasta que el admin recarga la página: no se pierde con otro cambio.
      setPendingRestart((prev) => [...new Set([...prev, ...r.pendingRestart])]);
    } catch (e) {
      if (creds && isTotpReusedError(e)) {
        // El formulario de reautenticación sigue abierto: hace falta el SIGUIENTE código, no otra contraseña.
        setReauthMsg(TOTP_REUSED_MESSAGE);
        setTotp("");
        return;
      }
      setSaveError(e);
      load(); // un conflicto de versión (otro admin) se resuelve viendo lo vigente
    } finally {
      setBusy(false);
    }
  }

  if (loadError && !settings) return <ErrorState label="los ajustes del sistema" error={loadError} onRetry={load} />;
  if (!settings) return <LoadingState label="los ajustes del sistema" />;

  const ctf = settings.find((s) => s.key === CTF_KEY);
  const registration = settings.find((s) => s.key === REGISTRATION_KEY);
  const hours = settings.find((s) => s.key === ACTIVATION_HOURS_KEY);
  const general = settings.filter((s) => !OWN_PLACE.includes(s.key));
  return (
    <Panel data-testid="system-settings-page">
      <h2>Ajustes del sistema</h2>
      {loadError !== null && <StaleSettings message={describeApiError(loadError).detail} onRetry={load} />}
      {registration && hours && (
        <AccountsCard registration={registration} hours={hours} onSaved={setSettings} onReload={load} />
      )}
      {ctf && <CtfCard setting={ctf} onSaved={setSettings} onReload={load} />}
      <LimitsCard settings={settings} onSaved={setSettings} onReload={load} />
      {ctf && <h3>Otros ajustes</h3>}
      <p>
        <small>
          Las claves «en caliente» las aplica cada servicio en unos 5 segundos sin reiniciar. Las que requieren reinicio
          sólo surten efecto cuando se reinicia el servicio indicado. El entorno del despliegue es siempre el techo.
          {general.length < settings.length && (
            <>
              {" "}
              La hora y la retención de las copias se cambian en <a href="#/backups">Backups</a>, y el control de tasa
              de la emisión en <a href="#/streaming?tab=advanced">Streaming → Configuración avanzada</a>.
            </>
          )}
        </small>
      </p>
      {pendingRestart.length > 0 && (
        <p role="alert" className="warn" data-testid="settings-pending-restart">
          Guardado, pero falta reiniciar el servicio consumidor para que surta efecto: {pendingRestart.join(", ")}.
        </p>
      )}
      <FormError error={saveError} data-testid="settings-error" />
      {reauthFor && (
        <form
          data-testid="settings-reauth"
          onSubmit={(e) => {
            e.preventDefault();
            void save(reauthFor.s, reauthFor.value, { password, totp });
          }}
        >
          <p role="alert" className="warn">
            «{reauthFor.s.key}» es un ajuste crítico ({criticalReason(reauthFor.s.key)}): confirma con tu contraseña
            {props.me.twoFactorAvailable !== false && " y, si tienes 2FA, con un código TOTP o de recuperación"}.
          </p>
          {reauthMsg && (
            <p role="alert" className="error" data-testid="settings-reauth-error">
              {reauthMsg}
            </p>
          )}
          <label>
            Contraseña{" "}
            <input
              type="password"
              autoComplete="current-password"
              data-testid="settings-reauth-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>{" "}
          {props.me.twoFactorAvailable !== false && (
            <label>
              TOTP{" "}
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                data-testid="settings-reauth-totp"
                value={totp}
                onChange={(e) => setTotp(e.target.value)}
              />
            </label>
          )}{" "}
          <Button type="submit" data-testid="settings-reauth-confirm" disabled={busy || password === ""}>
            Confirmar y guardar
          </Button>{" "}
          <Button type="button" data-testid="settings-reauth-cancel" onClick={() => setReauthFor(null)}>
            Cancelar
          </Button>
        </form>
      )}
      {general.length === 0 ? (
        <EmptyState message="No hay ajustes registrados todavía." data-testid="settings-empty" />
      ) : (
        <table data-testid="settings-table">
          <thead>
            <tr>
              <th>Ajuste</th>
              <th>Valor</th>
              <th>Aplicación</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {general.map((s, i) => {
              const section = settingSection(s.key);
              const first = i === 0 || settingSection(general[i - 1].key) !== section;
              return (
                <Fragment key={s.key}>
                  {first && (
                    <tr data-testid={`settings-section-${s.key.split(".")[0]}`}>
                      <th colSpan={4}>{section}</th>
                    </tr>
                  )}
                  <SettingRow s={s} busy={busy} onSave={(row, v) => requestSave(row, v)} />
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
