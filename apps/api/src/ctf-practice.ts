/**
 * Interruptor de las batallas de captura de bandera (CTF). W-11: lo decide un administrador en Administración →
 * Ajustes (`battles.ctf_enabled` en `system_settings`); sin valor guardado vale `S9_CTF_PRACTICE_ENABLED`
 * (`1` | `true` ⇒ habilitada) y, sin variable, DESHABILITADA.
 *
 * Deshabilitada: `POST /battles` y `POST /battles/rules-check` responden 400, reencolar responde 409, la web no ofrece
 * el modo y el tournament-worker no reclama las que ya estaban en la cola (`queue.ts`, misma sentencia del claim). Las
 * batallas existentes y sus replays siguen visibles.
 *
 * Se lee de la BD en cada petición (una fila por clave primaria): el cambio vale para la siguiente petición.
 */
import type { Db } from "./db/connection.js";
import { effectiveValue, SYSTEM_SETTINGS_REGISTRY } from "../../../packages/system-settings/registry.js";
import { CTF_ENABLED } from "../../../packages/system-settings/operation-settings.js";
import { SYSTEM_SETTINGS_TABLE } from "../../../packages/system-settings/reader.js";

export const CTF_MODE = "capture_the_flag";

export const CTF_DISABLED_CODE = "mode_disabled";
export const CTF_DISABLED_REASON =
  "El modo captura la bandera está deshabilitado temporalmente mientras se corrige y se valida. Usa deathmatch, deathmatch por equipos o control de zona.";
/** Lo que ve el administrador en una batalla CTF que espera en la cola con el modo deshabilitado. */
export const CTF_HELD_REASON =
  "Captura de bandera está deshabilitada: esta batalla espera en la cola sin ejecutarse. Se jugará sola si habilitas el modo en Administración → Ajustes; si no la quieres, cancélala.";

/** ¿Está habilitada la captura de bandera AHORA? Una fila que no sea un booleano cuenta como «sin valor guardado». */
export async function ctfEnabled(db: Db, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const row = (await db(SYSTEM_SETTINGS_TABLE).where({ key: CTF_ENABLED }).first("value")) as
    { value: unknown } | undefined;
  return effectiveValue(SYSTEM_SETTINGS_REGISTRY.get(CTF_ENABLED)!, row?.value, env).value === true;
}

/** Motivo por el que un modo está deshabilitado (`null` = disponible). Misma fuente que `disabledModes`. */
export function disabledModeReason(mode: string, ctfOn: boolean): string | null {
  return disabledModes(ctfOn).find((m) => m.mode === mode)?.reason ?? null;
}

/** Modos de plataforma cuya creación está bloqueada, con su motivo. */
export function disabledModes(ctfOn: boolean): { mode: string; reason: string }[] {
  return ctfOn ? [] : [{ mode: CTF_MODE, reason: CTF_DISABLED_REASON }];
}
