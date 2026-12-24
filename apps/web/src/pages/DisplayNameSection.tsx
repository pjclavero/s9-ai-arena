/**
 * W-05 · Cuenta → «Nombre visible» (`PATCH /users/me`). El nombre nuevo sube a la sesión del panel (`onChanged`): la
 * barra y las páginas que lo pintan cambian sin recargar; el resto lo lee de la API.
 */
import { useRef, useState, type FormEvent } from "react";
import { api, type Me } from "../api.js";
import { describeApiError } from "../errors.js";
import { Field, Panel } from "../ui/primitives.js";
import { DISPLAY_NAME_MAX } from "./LoginPage.js";

export function DisplayNameSection(props: { me: Me; onChanged: (displayName: string) => void }) {
  const [name, setName] = useState(props.me.displayName);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError(null);
    setSaved("");
    const displayName = name.trim();
    if (!displayName || displayName.length > DISPLAY_NAME_MAX) {
      setError(`Escribe un nombre visible (máximo ${DISPLAY_NAME_MAX} caracteres).`);
      input.current?.focus();
      return;
    }
    setSaving(true);
    try {
      const user = await api<{ displayName: string }>("PATCH", "/users/me", { displayName });
      setName(user.displayName);
      setSaved(user.displayName);
      props.onChanged(user.displayName);
    } catch (err) {
      const d = describeApiError(err);
      setError(`${d.title}: ${d.detail}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Panel data-testid="display-name-section">
      <h2>Nombre visible</h2>
      <form onSubmit={submit} noValidate aria-label="cambiar nombre visible">
        <Field
          label="Nombre visible"
          hint={`El que ven los demás jugadores. Máximo ${DISPLAY_NAME_MAX} caracteres.`}
          error={error}
        >
          {(c) => (
            <input
              {...c}
              ref={input}
              data-testid="display-name-input"
              autoComplete="nickname"
              maxLength={DISPLAY_NAME_MAX}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        {saved && (
          <p role="status" data-testid="display-name-saved">
            Nombre cambiado: ahora te ven como «{saved}».
          </p>
        )}
        <button type="submit" disabled={saving} data-testid="display-name-save">
          {saving ? "Guardando…" : "Guardar el nombre"}
        </button>
      </form>
    </Panel>
  );
}
