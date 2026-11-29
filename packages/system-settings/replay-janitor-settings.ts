/**
 * V1 REPLAYS · PR-6 · Claves `replays.*` de `system_settings` que gobiernan el JANITOR del replay-service:
 * retención por clase, papelera, logs técnicos, interruptor, frecuencia, topes por pasada y ventana silenciosa.
 *
 * Mismo marco que ADM-1 y PR-5 (`registry.ts`, `replay-settings.ts`): defecto EN CÓDIGO, rango validado en
 * servidor y `apply: "hot"`. El janitor NO usa el sondeo del lector: toma una INSTANTÁNEA de estas claves al
 * empezar cada pasada (diseño 3.7: un cambio aplica en la siguiente) y relee la frecuencia mientras espera.
 *
 * Diferencias con la tabla del diseño (3.1), documentadas:
 *  - `janitor.quiet_window` (franja «03:45-04:45») se guarda como DOS enteros, minuto UTC de inicio y de fin
 *    (0-1439), porque el registro sólo admite enteros, números, booleanos y enumerados. Inicio = fin: sin ventana.
 *  - `retention.official_days` admite «0 o 30-36500»: el rango del registro es 0-36500 y el hueco 1-29 lo
 *    rechaza la validación cruzada (`janitorCrossErrors`) en la API y el janitor lo trata como ilegible.
 *  - `retention.view_days` (nivel ligero, D-5) y `limits.write_stall_ms` NO se registran: no tienen consumidor
 *    real todavía (el registro sólo admite claves con consumidor).
 *  - Sin techo por entorno: son políticas de borrado, no límites de recursos.
 */
import type { SettingDef } from "./registry.js";

export const JANITOR_ENABLED = "replays.janitor.enabled";
export const JANITOR_INTERVAL_MINUTES = "replays.janitor.interval_minutes";
export const JANITOR_MAX_DELETES_PER_RUN = "replays.janitor.max_deletes_per_run";
export const JANITOR_MAX_FRACTION_PER_RUN = "replays.janitor.max_fraction_per_run";
export const JANITOR_QUIET_START_MINUTE = "replays.janitor.quiet_start_minute";
export const JANITOR_QUIET_END_MINUTE = "replays.janitor.quiet_end_minute";
export const RETENTION_PRACTICE_DAYS = "replays.retention.practice_days";
export const RETENTION_TOURNAMENT_DAYS = "replays.retention.tournament_days";
export const RETENTION_OFFICIAL_DAYS = "replays.retention.official_days";
export const RETENTION_TRASH_DAYS = "replays.retention.trash_days";
export const RETENTION_LOGS_DAYS = "replays.retention.logs_days";

const consumer = "replay-service";

const JANITOR_DEFS: readonly SettingDef[] = [
  {
    key: JANITOR_ENABLED,
    type: "boolean",
    default: false,
    consumer,
    apply: "hot",
    description:
      "Interruptor general del janitor. Apagado (defecto) SÓLO limpia parciales de intentos muertos y pone en " +
      "cuarentena ficheros finales incompletos: nunca mueve ni borra replays publicados.",
  },
  {
    key: JANITOR_INTERVAL_MINUTES,
    type: "integer",
    min: 5,
    max: 1440,
    default: 60,
    consumer,
    apply: "hot",
    description: "Minutos entre pasadas del janitor. Un cambio reprograma la siguiente pasada sin reiniciar.",
  },
  {
    key: JANITOR_MAX_DELETES_PER_RUN,
    type: "integer",
    min: 1,
    max: 5000,
    default: 200,
    consumer,
    apply: "hot",
    description:
      "Tope de replays que una pasada puede mandar a la papelera por retención. Si la política exige más, la " +
      "pasada se ABORTA (no borra «lo que cabe») y queda registrada como bloqueada.",
  },
  {
    key: JANITOR_MAX_FRACTION_PER_RUN,
    type: "number",
    min: 0.01,
    max: 0.5,
    default: 0.1,
    consumer,
    apply: "hot",
    description:
      "Fracción máxima de los replays publicados que una pasada puede mandar a la papelera (redondeo hacia " +
      "arriba). Mismo efecto que el tope absoluto: superada, la pasada se aborta.",
  },
  {
    key: JANITOR_QUIET_START_MINUTE,
    type: "integer",
    min: 0,
    max: 1439,
    default: 3 * 60 + 45,
    consumer,
    apply: "hot",
    description:
      "Inicio (minuto del día, UTC) de la ventana silenciosa: dentro de ella no se mueve, purga ni retira nada " +
      "(evita la copia de seguridad). Igual al fin = sin ventana.",
  },
  {
    key: JANITOR_QUIET_END_MINUTE,
    type: "integer",
    min: 0,
    max: 1439,
    default: 4 * 60 + 45,
    consumer,
    apply: "hot",
    description: "Fin (minuto del día, UTC, excluido) de la ventana silenciosa. Puede ser menor que el inicio.",
  },
  {
    key: RETENTION_PRACTICE_DAYS,
    type: "integer",
    min: 1,
    max: 3650,
    default: 30,
    consumer,
    apply: "hot",
    description: "Días que se conserva un replay de práctica antes de ir a la papelera.",
  },
  {
    key: RETENTION_TOURNAMENT_DAYS,
    type: "integer",
    min: 1,
    max: 3650,
    default: 90,
    consumer,
    apply: "hot",
    description: "Días que se conserva un replay de torneo no oficial antes de ir a la papelera.",
  },
  {
    key: RETENTION_OFFICIAL_DAYS,
    type: "integer",
    min: 0,
    max: 36500,
    default: 0,
    consumer,
    apply: "hot",
    description:
      "Días que se conserva un replay OFICIAL no protegido (0 = indefinida; si no, 30-36500). Un oficial nace " +
      "protegido y un protegido no caduca nunca.",
  },
  {
    key: RETENTION_TRASH_DAYS,
    type: "integer",
    min: 0,
    max: 90,
    default: 7,
    consumer,
    apply: "hot",
    description: "Días en la papelera antes de la purga física (0 = purga tras una gracia mínima de 15 minutos).",
  },
  {
    key: RETENTION_LOGS_DAYS,
    type: "integer",
    min: 1,
    max: 365,
    default: 30,
    consumer,
    apply: "hot",
    description:
      "Días que se conservan los diagnósticos técnicos de los participantes (`participants.diagnostics`). La " +
      "batalla, su resultado y sus estadísticas se conservan.",
  },
];

/**
 * R355-01 (D-OP-44) · TODAS las claves del janitor y de retención son SENSIBLES: encender el janitor, acortar la
 * retención o la papelera o subir los topes acaba borrando replays, así que el PATCH que toque cualquiera de ellas
 * exige la misma reautenticación fuerte que la limpieza manual.
 */
export const REPLAY_JANITOR_SETTING_DEFS: readonly SettingDef[] = JANITOR_DEFS.map((d) => ({ ...d, sensitive: true }));

export const REPLAY_JANITOR_KEYS: readonly string[] = REPLAY_JANITOR_SETTING_DEFS.map((d) => d.key);

/** Coherencia de las claves del janitor sobre los valores EFECTIVOS tras el cambio. Vacío = coherente. */
export function janitorCrossErrors(v: { officialDays: number }): string[] {
  const errors: string[] = [];
  if (v.officialDays !== 0 && v.officialDays < 30) {
    errors.push(`${RETENTION_OFFICIAL_DAYS} (${v.officialDays}) debe ser 0 (indefinida) o estar entre 30 y 36500`);
  }
  return errors;
}
