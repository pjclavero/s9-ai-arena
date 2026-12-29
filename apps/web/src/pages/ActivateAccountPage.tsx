/**
 * W-13 · «Activar tu cuenta» (pública, `#/activate`). La persona abre el enlace que le dio un administrador y elige su
 * contraseña (`POST /auth/activate`). Un enlace caducado, usado, sustituido o revocado da siempre la misma respuesta.
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { describeApiError } from "../errors.js";
import { captureActivationFromLocation, clearActivation, pendingActivation } from "../activation-link.js";
import { Field } from "../ui/primitives.js";
import { PASSWORD_MIN } from "./LoginPage.js";

type Failure = { field: "password" | "repeat" | null; text: string };

const DEAD_LINK =
  "Este enlace ya no vale: ha caducado, ya se usó o te han dado otro después. Si ya elegiste contraseña, prueba a " +
  "entrar. Si no, pide uno nuevo a un administrador.";
const TAKEN =
  "Ya hay una cuenta con ese correo. Entra con ella; si no recuerdas la contraseña, pide ayuda a un administrador.";

export function ActivateAccountPage(props: {
  /** Sesión de otra cuenta abierta en este navegador (al activar no se entra: seguiría siendo la de antes). */
  session?: { displayName: string; onLogout: () => void } | null;
}) {
  const [token, setToken] = useState<string | null>(() => {
    captureActivationFromLocation();
    return pendingActivation();
  });
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const repeatRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef<HTMLHeadingElement>(null);

  // Otro enlace abierto en esta misma pestaña: la ruta no cambia, pero la cuenta sí.
  useEffect(() => {
    const onHash = () => {
      captureActivationFromLocation();
      setToken(pendingActivation());
      setFailure(null);
      setEmail(null);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // El formulario desaparece al terminar, y el botón al cerrar la otra sesión: el foco pasa al resultado.
  const otherSession = props.session ?? null;
  const hasOtherSession = otherSession !== null;
  useEffect(() => {
    if (email !== null) doneRef.current?.focus();
  }, [email, hasOtherSession]);

  function reject(field: "password" | "repeat", text: string) {
    setFailure({ field, text });
    (field === "password" ? passwordRef : repeatRef).current?.focus();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setFailure(null);
    if ([...password].length < PASSWORD_MIN) {
      return reject("password", `La contraseña debe tener al menos ${PASSWORD_MIN} caracteres.`);
    }
    if (password !== repeat) return reject("repeat", "Las dos contraseñas no coinciden.");
    setBusy(true);
    try {
      const r = await api<{ email: string }>("POST", "/auth/activate", { token, password }, { anonymous: true });
      clearActivation();
      setPassword("");
      setRepeat("");
      setEmail(r.email);
    } catch (err) {
      const status = (err as { status?: number }).status;
      const d = describeApiError(err);
      if (status === 400) reject("password", d.detail);
      else {
        setFailure({
          field: null,
          text: status === 401 ? DEAD_LINK : status === 409 ? TAKEN : `${d.title}: ${d.detail}`,
        });
      }
    } finally {
      setBusy(false);
    }
  }

  if (email !== null) {
    return (
      <div className="card" data-testid="activate-done">
        <h1 ref={doneRef} tabIndex={-1}>
          Cuenta activada
        </h1>
        <p role="status">
          Ya puedes entrar con el correo <strong>{email}</strong> y la contraseña que acabas de elegir.
        </p>
        {otherSession ? (
          <div data-testid="activate-other-session">
            <p className="warn">
              En este navegador sigue abierta la sesión de <strong>{otherSession.displayName}</strong>. Ciérrala antes
              de entrar con la cuenta nueva.
            </p>
            <button type="button" data-testid="activate-close-session" onClick={otherSession.onLogout}>
              Cerrar esa sesión
            </button>
          </div>
        ) : (
          <p>
            <a href="#/">Ir al inicio de sesión</a>
          </p>
        )}
      </div>
    );
  }
  if (!token) {
    return (
      <div className="card" data-testid="activate-no-link">
        <h1>Activar tu cuenta</h1>
        <p>
          Falta el enlace, o está cortado. Abre entero el que te dio el administrador; si no lo tienes, pide uno nuevo.
        </p>
        <p>
          <a href="#/">Volver al inicio</a>
        </p>
      </div>
    );
  }
  return (
    <div className="card" data-testid="activate-page">
      <h1>Activar tu cuenta</h1>
      <p>Un administrador te ha creado una cuenta. Elige tu contraseña para activarla: sólo la sabrás tú.</p>
      <form onSubmit={submit} noValidate aria-label="activar la cuenta">
        <Field
          label="Contraseña"
          hint={`Mínimo ${PASSWORD_MIN} caracteres. Mejor una frase larga que no uses en otro sitio.`}
          error={failure?.field === "password" ? failure.text : null}
        >
          {(c) => (
            <input
              {...c}
              ref={passwordRef}
              data-testid="activate-password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        <Field label="Repite la contraseña" error={failure?.field === "repeat" ? failure.text : null}>
          {(c) => (
            <input
              {...c}
              ref={repeatRef}
              data-testid="activate-repeat"
              type="password"
              autoComplete="new-password"
              value={repeat}
              onChange={(e) => setRepeat(e.target.value)}
            />
          )}
        </Field>
        {failure?.field === null && (
          <p className="error" role="alert" data-testid="activate-error">
            {failure.text}
          </p>
        )}
        <button type="submit" aria-disabled={busy} data-testid="activate-submit">
          {busy ? "Activando…" : "Activar la cuenta"}
        </button>
      </form>
    </div>
  );
}
