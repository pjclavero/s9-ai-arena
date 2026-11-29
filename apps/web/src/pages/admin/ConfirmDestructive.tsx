/**
 * ADM-1 · Componente REUTILIZABLE de confirmación en dos pasos para acciones destructivas.
 *
 * Paso 1 (lo hace la pantalla que lo usa): `POST /admin/operations` → el SERVIDOR devuelve el
 * resumen de impacto, la frase literal y el token de un solo uso. Paso 2 (este componente): muestra
 * el impacto TAL CUAL lo calculó el servidor (la UI no calcula nada), exige teclear la frase
 * LITERAL y la contraseña (y el TOTP si la cuenta lo tiene) y sólo entonces habilita «Confirmar».
 * La autorización real la hace la API (token, frase y reautenticación; la confirma el mismo admin): esto
 * sólo evita errores humanos y no autoriza nada.
 */
import { useState, type ReactNode } from "react";
import { Button, Field, FormError, Panel } from "../../ui/primitives.js";
import { TOTP_REUSED_MESSAGE, isTotpReusedError } from "../../errors.js";

export interface ConfirmImpact {
  summary: string;
  counts: Record<string, number>;
}

export interface ConfirmCredentials {
  phrase: string;
  /** Vacía si `askPassword` es false (la acción no exige reautenticación en el servidor). */
  password: string;
  totp?: string;
}

/** La frase debe coincidir EXACTAMENTE (salvo espacios en los extremos), sin normalizar mayúsculas. */
export function phraseMatches(typed: string, phrase: string): boolean {
  return phrase.length > 0 && typed.trim() === phrase;
}

export function ConfirmDestructive(props: {
  title: string;
  impact: ConfirmImpact;
  /** Frase literal fijada por el servidor. */
  phrase: string;
  /** La cuenta tiene 2FA: pedir el código. */
  needsTotp?: boolean;
  /**
   * ADM-3 · `false` para acciones cuyo servidor NO pide reautenticación (p. ej. asignar roles): sólo frase literal.
   * Por defecto `true`: no cambia nada para las pantallas existentes.
   */
  askPassword?: boolean;
  /** Fallo de la última confirmación (se pinta en el propio componente). */
  error?: unknown;
  busy?: boolean;
  /** Opciones propias de la acción (p. ej. una casilla), bajo el impacto. */
  children?: ReactNode;
  onConfirm: (c: ConfirmCredentials) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const askPassword = props.askPassword !== false;
  const askTotp = askPassword && !!props.needsTotp;
  const ready =
    phraseMatches(typed, props.phrase) && (!askPassword || password.length > 0) && (!askTotp || totp.trim().length > 0);
  const counts = Object.entries(props.impact.counts);

  return (
    <Panel data-testid="confirm-destructive">
      <h3>{props.title}</h3>
      <p data-testid="confirm-impact-summary">
        <strong>Impacto:</strong> {props.impact.summary}
      </p>
      {props.children}
      {counts.length > 0 && (
        <ul data-testid="confirm-impact-counts">
          {counts.map(([k, v]) => (
            <li key={k}>
              {k}: {v}
            </li>
          ))}
        </ul>
      )}
      <Field
        label="Escribe la frase exacta para confirmar"
        hint={<code data-testid="confirm-phrase">{props.phrase}</code>}
      >
        {(c) => (
          <input
            {...c}
            data-testid="confirm-phrase-input"
            value={typed}
            autoComplete="off"
            onChange={(e) => setTyped(e.target.value)}
          />
        )}
      </Field>
      {askPassword && (
        <Field label="Tu contraseña (reautenticación)">
          {(c) => (
            <input
              {...c}
              type="password"
              data-testid="confirm-password-input"
              value={password}
              autoComplete="current-password"
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
      )}
      {askTotp && (
        <Field label="Código de 2FA (o de recuperación)">
          {(c) => (
            <input
              {...c}
              data-testid="confirm-totp-input"
              value={totp}
              autoComplete="one-time-code"
              onChange={(e) => setTotp(e.target.value)}
            />
          )}
        </Field>
      )}
      {isTotpReusedError(props.error) ? (
        // P2-3 · código válido pero ya usado: no «Necesitas iniciar sesión»; basta esperar al siguiente.
        <p role="alert" className="error" data-testid="confirm-error" data-error-kind="totp_code_reused">
          {TOTP_REUSED_MESSAGE}
        </p>
      ) : (
        <FormError error={props.error} data-testid="confirm-error" />
      )}
      <p>
        <Button
          data-testid="confirm-submit"
          disabled={!ready || props.busy}
          onClick={() =>
            void props.onConfirm({ phrase: typed.trim(), password, totp: askTotp ? totp.trim() : undefined })
          }
        >
          Confirmar
        </Button>{" "}
        <Button data-testid="confirm-cancel" variant="link" onClick={props.onCancel}>
          Cancelar
        </Button>
      </p>
    </Panel>
  );
}
