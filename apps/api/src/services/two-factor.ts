/**
 * ¿Se usa la verificación en dos pasos en esta instalación? Lo decide un administrador en Administración → Ajustes
 * (`accounts.two_factor_enabled`). Se lee de la BD en cada petición: el cambio vale para la siguiente, sin reiniciar.
 *
 * Apagada, el secreto y los códigos de cada cuenta se conservan pero no se piden. Sin valor guardado, o con uno que no
 * se entiende, encendida. La contraseña se sigue exigiendo siempre.
 */
import type { Db } from "../db/connection.js";
import { conflict } from "../errors.js";
import { TWO_FACTOR_ENABLED } from "../../../../packages/system-settings/account-settings.js";
import { storedSetting } from "./registration.js";

export async function twoFactorOn(db: Db): Promise<boolean> {
  return (await storedSetting(db, TWO_FACTOR_ENABLED)).value !== false;
}

/** ¿Hay que pedirle el segundo factor a esta cuenta? */
export async function needsSecondFactor(db: Db, user: Record<string, unknown>): Promise<boolean> {
  return !!user.totp_secret && (await twoFactorOn(db));
}

/** Activar la 2FA o regenerar sus códigos no tiene sentido con ella apagada: nadie los pediría. */
export async function requireTwoFactorOn(db: Db): Promise<void> {
  if (!(await twoFactorOn(db))) {
    throw conflict("two_factor_off", "La verificación en dos pasos está desactivada en esta plataforma");
  }
}
