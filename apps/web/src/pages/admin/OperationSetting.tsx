/**
 * W-11, W-12 y W-14 · UN ajuste guardado en `system_settings`, editable en la pantalla a la que pertenece (Ajustes,
 * Streaming o Copias de seguridad). La validación, la versión y la auditoría son de la API (`PATCH /admin/settings`).
 *
 * Mientras no hay valor guardado se parte de `fallback`: lo que el servicio usa HOY por su variable de entorno, que la
 * API no siempre conoce. Guardarlo tal cual también vale (queda fijado en la web).
 */
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { api } from "../../api.js";
import { describeApiError } from "../../errors.js";
import { useResource, type Resource, type ReloadOptions } from "../../resource.js";
import { Field } from "../../ui/primitives.js";
import type { SettingValue, SystemSetting } from "./SettingsPage.js";

/** Ajustes del servidor; una API que no los ofrezca da una lista vacía. */
export function useSystemSettings(): [Resource<SystemSetting[]>, (opts?: ReloadOptions) => void] {
  return useResource(async () => {
    const r = await api<{ settings?: SystemSetting[] } | null>("GET", "/admin/settings");
    return Array.isArray(r?.settings) ? r.settings : [];
  }, []);
}

/** Texto del campo ⇒ valor tipado, o el motivo por el que no se puede enviar. */
export function parseOperationDraft(s: SystemSetting, raw: string): { value: SettingValue } | { error: string } {
  if (s.type === "boolean") return { value: raw === "true" };
  if (s.type === "time") {
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(raw) ? { value: raw } : { error: "Escribe una hora válida (HH:MM)." };
  }
  if (s.type === "integer") {
    const n = raw.trim() === "" ? NaN : Number(raw);
    const ok = Number.isInteger(n) && n >= (s.min ?? -Infinity) && n <= (s.max ?? Infinity);
    return ok ? { value: n } : { error: `Escribe un número entero entre ${s.min} y ${s.max}.` };
  }
  return { value: raw };
}

export function OperationSetting(props: {
  setting: SystemSetting;
  /** Lo que el servicio usa hoy sin valor guardado (null = no se sabe: vale el de la API). */
  fallback?: SettingValue | null;
  /** Hay algo guardado que el servidor no entiende: también vale `fallback`, y guardar siempre lo sustituye. */
  unreadable?: boolean;
  label: string;
  hint?: ReactNode;
  /** Opciones con su texto (booleanos y enumerados). */
  options?: readonly { value: string; label: string }[];
  /** Qué pasa ahora que se ha guardado. */
  savedText: (v: SettingValue) => string;
  onSaved?: (settings: SystemSetting[]) => void;
  /** Vuelve a leer lo vigente (otro administrador lo cambió). */
  onReload: () => void;
}) {
  const { setting } = props;
  // Lo que devolvió el último guardado manda sobre una lectura anterior del padre.
  const [mine, setMine] = useState<SystemSetting | null>(null);
  const s = mine && mine.version >= setting.version ? mine : setting;
  const unset = s.version === 0 || (!!props.unreadable && s === setting);
  const start = String(unset ? (props.fallback ?? s.value) : s.value);
  const serverKey = `${s.version}|${start}`;
  const [seenKey, setSeenKey] = useState(serverKey);
  const [draft, setDraft] = useState(start);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement & HTMLSelectElement>(null);
  // El borrador sigue a lo vigente sólo cuando esto cambia, y durante el render (como SettingRow).
  if (seenKey !== serverKey) {
    setSeenKey(serverKey);
    setDraft(start);
  }
  const id = `opset-${s.key}`;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError(null);
    setNotice("");
    const p = parseOperationDraft(s, draft);
    if ("error" in p) {
      setError(p.error);
      input.current?.focus();
      return;
    }
    if (!unset && p.value === s.value) {
      setNotice("Ya estaba guardado así: no hay nada que cambiar.");
      return;
    }
    setSaving(true);
    try {
      const r = await api<{ settings: SystemSetting[] }>("PATCH", "/admin/settings", {
        changes: [{ key: s.key, value: p.value, expectedVersion: s.version }],
      });
      setMine(r.settings.find((x) => x.key === s.key) ?? null);
      setNotice(props.savedText(p.value));
      props.onSaved?.(r.settings);
    } catch (err) {
      if ((err as { status?: number }).status === 409) {
        setError("Otro administrador lo cambió mientras lo editabas: no se ha guardado. Revisa el valor de ahora.");
        setMine(null);
        props.onReload();
      } else {
        const d = describeApiError(err);
        setError(`${d.title}: ${d.detail}`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate aria-label={props.label} data-testid={id}>
      <Field label={props.label} hint={props.hint} error={error}>
        {(c) =>
          props.options ? (
            <select
              {...c}
              ref={input}
              data-testid={`${id}-input`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            >
              {props.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : (
            <input
              {...c}
              ref={input}
              type={s.type === "time" ? "time" : "number"}
              min={s.type === "time" ? undefined : (s.min ?? undefined)}
              max={s.type === "time" ? undefined : (s.max ?? undefined)}
              data-testid={`${id}-input`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
          )
        }
      </Field>
      {/* `aria-disabled` y no `disabled`: al guardar, el foco se queda en el botón. */}
      <button type="submit" aria-disabled={saving} data-testid={`${id}-save`}>
        {saving ? "Guardando…" : "Guardar"}
      </button>
      <p role="status" data-testid={`${id}-notice`}>
        {notice}
      </p>
    </form>
  );
}

/** Aviso de que la última relectura falló: lo que se ve puede no ser lo vigente. */
export function StaleSettings(props: { message: string; onRetry: () => void }) {
  return (
    <p role="alert" className="warn" data-testid="opset-stale">
      No se pudieron volver a leer los ajustes: {props.message}. Lo que ves puede estar desfasado.{" "}
      <button type="button" className="link" onClick={props.onRetry}>
        Reintentar
      </button>
    </p>
  );
}

/** Envuelve los ajustes `keys` de una pantalla con sus estados de carga, error, vacío y desfase. */
export function OperationSettings(props: {
  keys: readonly string[];
  children: (get: (key: string) => SystemSetting, reload: () => void) => ReactNode;
}) {
  const [settings, reload] = useSystemSettings();
  const silent = () => reload({ silent: true });
  if (settings.status === "loading") {
    return (
      <p role="status" aria-live="polite">
        Cargando los ajustes…
      </p>
    );
  }
  if (settings.status === "error") {
    return (
      <p role="alert" className="error" data-testid="opset-error">
        No se pudieron cargar los ajustes: {settings.message}.{" "}
        <button type="button" className="link" onClick={() => reload()}>
          Reintentar
        </button>
      </p>
    );
  }
  const byKey = new Map(settings.data.map((s) => [s.key, s]));
  if (!props.keys.every((k) => byKey.has(k))) {
    return <p data-testid="opset-empty">El servidor todavía no ofrece estos ajustes: hay que actualizarlo.</p>;
  }
  return (
    <>
      {settings.staleError && <StaleSettings message={settings.staleError} onRetry={silent} />}
      {props.children((k) => byKey.get(k)!, silent)}
    </>
  );
}
