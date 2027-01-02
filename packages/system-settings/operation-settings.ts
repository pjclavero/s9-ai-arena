/**
 * V1 · Administración web, lote B (W-11, W-12, W-14) · Ajustes de OPERACIÓN que antes sólo existían como variable de
 * entorno (cambiarlos exigía consola y recrear el contenedor). La variable sigue siendo el valor por defecto mientras
 * no haya valor guardado. Desplegar esto sólo cambia una cosa: con la captura de bandera deshabilitada, el worker deja
 * de ejecutar las que ya estaban en la cola. Decisiones: ADR-028.
 *
 * Quién los lee (cada servicio por el canal que YA tenía; ninguno gana credenciales nuevas):
 *  - `battles.ctf_enabled`: la API en cada petición y el tournament-worker DENTRO de la sentencia que reclama trabajo.
 *  - `streaming.rate_control`: la API lo manda al streamer en cada orden de inicio.
 *  - `backup.*`: el ejecutor del contenedor `backup`, que ya consultaba la BD cada 5 s (lib/schedule.sh).
 */
import type { SettingDef } from "./registry.js";

export const CTF_ENABLED = "battles.ctf_enabled";
export const TRIAL_CATALOG_ENABLED = "battles.trial_catalog_enabled";
export const STREAM_RATE_CONTROL = "streaming.rate_control";
export const BACKUP_DAILY_TIME_UTC = "backup.daily_time_utc";
export const BACKUP_REPLAY_RETENTION_DAYS = "backup.replay_retention_days";

/** Variable de entorno con el valor por defecto de `battles.ctf_enabled` (la reciben la API y el worker). */
export const CTF_ENABLED_ENV = "S9_CTF_PRACTICE_ENABLED";

export const OPERATION_SETTING_DEFS: readonly SettingDef[] = [
  {
    key: CTF_ENABLED,
    type: "boolean",
    default: false,
    consumer: "api y tournament-worker",
    apply: "hot",
    envDefault: CTF_ENABLED_ENV,
    description:
      "Batallas de captura de bandera. Deshabilitadas: no se crean, no se reencolan y las que ya estaban en la cola " +
      `esperan sin ejecutarse. Sin valor guardado vale ${CTF_ENABLED_ENV}.`,
  },
  {
    key: TRIAL_CATALOG_ENABLED,
    type: "boolean",
    default: false,
    consumer: "api y tournament-worker",
    apply: "hot",
    description:
      "Catálogo de ensayo: variantes de piezas y vehículos con carga, sólo en batallas de práctica; nunca en torneos ni " +
      "con Elo. Apagado, no se crean variantes, vehículos ni prácticas con él, y las que esperaban en la cola fallan al " +
      "empezar. No se borra nada. Encendido, ninguna versión nueva de un bot puede cambiar de chasis, tampoco la de un bot " +
      "que compite: para usar otro chasis hay que crear otro bot. Las versiones ya publicadas no cambian.",
  },
  {
    key: STREAM_RATE_CONTROL,
    type: "enum",
    options: ["cbr", "capped"],
    default: "cbr",
    consumer: "streamer",
    apply: "hot",
    description:
      "Control de tasa de la emisión: cbr (constante) o capped (con techo). Surte efecto en la siguiente emisión que " +
      "se inicie. Sin valor guardado vale STREAM_RATE_CONTROL del streamer.",
  },
  {
    key: BACKUP_DAILY_TIME_UTC,
    type: "time",
    default: "04:15",
    consumer: "backup",
    apply: "hot",
    description:
      "Hora UTC de la copia diaria. Un cambio rige desde el día UTC siguiente: la copia del día en curso no se repite " +
      "ni se pierde. Sin valor guardado vale BACKUP_CRON del servicio de copias.",
  },
  {
    key: BACKUP_REPLAY_RETENTION_DAYS,
    type: "integer",
    min: 1,
    max: 36500,
    default: 180,
    consumer: "backup",
    apply: "hot",
    description:
      "Días de replays que entran en cada copia. Surte efecto en la siguiente copia y no borra replays del servidor. " +
      "Sin valor guardado vale REPLAY_RETENTION_DAYS del servicio de copias.",
  },
];
