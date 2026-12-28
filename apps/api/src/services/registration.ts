/**
 * W-13 · ¿Puede cualquiera crear su propia cuenta? Lo decide un administrador en Administración → Ajustes
 * (`accounts.registration_open`). Se lee de la BD en cada petición: el cambio vale para la siguiente, sin reiniciar.
 *
 * Sin valor guardado, ABIERTO (lo de siempre). Un valor guardado que no se entiende cuenta como CERRADO: si alguien lo
 * tocó, abrir la puerta por un dato roto sería el lado malo del error. Si la BD no contesta no hay alta que valga.
 *
 * Es sólo la puerta de `POST /auth/register`. No afecta al primer arranque (`POST /setup/admin`), a las cuentas que
 * crea un administrador ni a los enlaces de activación. Una invitación a un torneo no crea cuentas.
 */
import type { Db } from "../db/connection.js";
import { ApiError } from "../errors.js";
import { effectiveValue, SYSTEM_SETTINGS_REGISTRY } from "../../../../packages/system-settings/registry.js";
import { ACTIVATION_LINK_HOURS, REGISTRATION_OPEN } from "../../../../packages/system-settings/account-settings.js";
import { SYSTEM_SETTINGS_TABLE } from "../../../../packages/system-settings/reader.js";

/** Valor vigente de un ajuste, leído ahora. `invalid`: hay algo guardado que no se entiende y vale el de fábrica. */
export async function storedSetting(db: Db, key: string) {
  const row = (await db(SYSTEM_SETTINGS_TABLE).where({ key }).first("value")) as { value: unknown } | undefined;
  return effectiveValue(SYSTEM_SETTINGS_REGISTRY.get(key)!, row?.value);
}

export async function registrationOpen(db: Db): Promise<boolean> {
  const s = await storedSetting(db, REGISTRATION_OPEN);
  return !s.invalid && s.value === true;
}

/** Va ANTES de mirar los datos enviados: con el registro cerrado, la respuesta no depende de si el correo existe. */
export async function requireRegistrationOpen(db: Db): Promise<void> {
  if (!(await registrationOpen(db))) {
    throw new ApiError(
      403,
      "registration_closed",
      "El registro está cerrado: pide a un administrador que te cree una cuenta",
    );
  }
}

/** Horas que valdrá un enlace que se genere ahora. Un valor guardado que no se entiende vuelve al de fábrica. */
export async function activationLinkHours(db: Db): Promise<number> {
  return Number((await storedSetting(db, ACTIVATION_LINK_HOURS)).value);
}
