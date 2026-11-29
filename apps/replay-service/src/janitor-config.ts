/**
 * V1 REPLAYS · PR-6 · Configuración del janitor: INSTANTÁNEA de las claves `replays.janitor.*` y
 * `replays.retention.*` de `system_settings`, tomada al empezar cada pasada (diseño 3.7).
 *
 * FALLO SEGURO (diseño 3.1): si la tabla no responde, o una fila del janitor no valida contra el registro, o
 * `official_days` cae en el hueco 1-29, la instantánea es ILEGIBLE y el janitor NO borra nada en esa pasada
 * (lo registra como `settings_unreadable`). A diferencia del lector genérico (`SystemSettingsReader`), aquí no
 * se cae a los valores por defecto: un valor por defecto de retención podría borrar lo que el admin quiso
 * conservar.
 */
import type { Knex } from "knex";
import { createHash } from "node:crypto";
import {
  SYSTEM_SETTINGS_REGISTRY,
  effectiveValue,
  validateSettingValue,
  type SettingsRegistry,
} from "../../../packages/system-settings/registry.js";
import {
  JANITOR_ENABLED,
  JANITOR_INTERVAL_MINUTES,
  JANITOR_MAX_DELETES_PER_RUN,
  JANITOR_MAX_FRACTION_PER_RUN,
  JANITOR_QUIET_END_MINUTE,
  JANITOR_QUIET_START_MINUTE,
  REPLAY_JANITOR_KEYS,
  RETENTION_LOGS_DAYS,
  RETENTION_OFFICIAL_DAYS,
  RETENTION_PRACTICE_DAYS,
  RETENTION_TOURNAMENT_DAYS,
  RETENTION_TRASH_DAYS,
  janitorCrossErrors,
} from "../../../packages/system-settings/replay-janitor-settings.js";

export interface JanitorConfig {
  enabled: boolean;
  intervalMinutes: number;
  maxDeletesPerRun: number;
  maxFractionPerRun: number;
  quietStartMinute: number;
  quietEndMinute: number;
  practiceDays: number;
  tournamentDays: number;
  /** 0 = indefinida. */
  officialDays: number;
  trashDays: number;
  logsDays: number;
}

export class JanitorSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JanitorSettingsError";
  }
}

const FIELD: Record<string, keyof JanitorConfig> = {
  [JANITOR_ENABLED]: "enabled",
  [JANITOR_INTERVAL_MINUTES]: "intervalMinutes",
  [JANITOR_MAX_DELETES_PER_RUN]: "maxDeletesPerRun",
  [JANITOR_MAX_FRACTION_PER_RUN]: "maxFractionPerRun",
  [JANITOR_QUIET_START_MINUTE]: "quietStartMinute",
  [JANITOR_QUIET_END_MINUTE]: "quietEndMinute",
  [RETENTION_PRACTICE_DAYS]: "practiceDays",
  [RETENTION_TOURNAMENT_DAYS]: "tournamentDays",
  [RETENTION_OFFICIAL_DAYS]: "officialDays",
  [RETENTION_TRASH_DAYS]: "trashDays",
  [RETENTION_LOGS_DAYS]: "logsDays",
};

/**
 * Construye la configuración a partir de un mapa clave → valor CRUDO (fila de BD o propuesta). Una fila que
 * no valida lanza `JanitorSettingsError` (sin caer al defecto). Sin fila vale el defecto del registro.
 */
export function buildJanitorConfig(
  raw: ReadonlyMap<string, unknown>,
  registry: SettingsRegistry = SYSTEM_SETTINGS_REGISTRY,
  env: NodeJS.ProcessEnv = process.env,
): JanitorConfig {
  const out: Partial<Record<keyof JanitorConfig, unknown>> = {};
  for (const key of REPLAY_JANITOR_KEYS) {
    const d = registry.get(key);
    if (!d) throw new JanitorSettingsError(`clave del janitor no registrada: ${key}`);
    const e = effectiveValue(d, raw.get(key), env);
    if (e.invalid) throw new JanitorSettingsError(`valor ilegible en ${key}`);
    out[FIELD[key]!] = e.value;
  }
  const cfg = out as unknown as JanitorConfig;
  const cross = janitorCrossErrors({ officialDays: cfg.officialDays });
  if (cross.length) throw new JanitorSettingsError(cross.join("; "));
  return cfg;
}

/** Lee la instantánea de la BD. Cualquier fallo es `JanitorSettingsError` (el llamador no borra nada). */
export async function loadJanitorConfig(
  db: Knex,
  registry: SettingsRegistry = SYSTEM_SETTINGS_REGISTRY,
  env: NodeJS.ProcessEnv = process.env,
): Promise<JanitorConfig> {
  let rows: { key: string; value: unknown }[];
  try {
    rows = await db("system_settings").whereIn("key", REPLAY_JANITOR_KEYS).select("key", "value");
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    throw new JanitorSettingsError(`system_settings no responde (${typeof code === "string" ? code : "unknown"})`);
  }
  return buildJanitorConfig(new Map(rows.map((r) => [r.key, r.value])), registry, env);
}

/**
 * Aplica valores PROPUESTOS (aún no guardados) sobre una configuración: los valida con el registro (tipo y
 * rango) y la regla cruzada. Devuelve errores legibles (para un 400) o la configuración resultante.
 */
export function applyOverrides(
  base: ReadonlyMap<string, unknown>,
  overrides: unknown,
  registry: SettingsRegistry = SYSTEM_SETTINGS_REGISTRY,
  env: NodeJS.ProcessEnv = process.env,
):
  | { ok: true; config: JanitorConfig; raw: Map<string, unknown>; errors?: undefined }
  | { ok: false; errors: string[]; config?: undefined } {
  if (overrides === undefined || overrides === null) {
    return { ok: true, config: buildJanitorConfig(base, registry, env), raw: new Map(base) };
  }
  if (typeof overrides !== "object" || Array.isArray(overrides))
    return { ok: false, errors: ["overrides debe ser un objeto"] };
  const errors: string[] = [];
  const merged = new Map(base);
  for (const [k, v] of Object.entries(overrides as Record<string, unknown>)) {
    if (!REPLAY_JANITOR_KEYS.includes(k)) {
      errors.push(`override no admitido: ${k}`);
      continue;
    }
    const d = registry.get(k)!;
    const r = validateSettingValue(d, v, env);
    if (!r.ok) errors.push(r.error);
    else merged.set(k, r.value);
  }
  if (errors.length) return { ok: false, errors };
  try {
    return { ok: true, config: buildJanitorConfig(merged, registry, env), raw: merged };
  } catch (e) {
    return { ok: false, errors: [(e as Error).message] };
  }
}

/** Parte de la configuración que decide QUÉ es elegible (la que firma un plan de limpieza manual). */
export interface RetentionPolicy {
  practiceDays: number;
  tournamentDays: number;
  officialDays: number;
  maxDeletesPerRun: number;
  maxFractionPerRun: number;
  /** R355-04 · la papelera forma parte de lo que el admin confirma (su reversibilidad). */
  trashDays: number;
}

export function retentionPolicyOf(c: JanitorConfig): RetentionPolicy {
  return {
    practiceDays: c.practiceDays,
    tournamentDays: c.tournamentDays,
    officialDays: c.officialDays,
    maxDeletesPerRun: c.maxDeletesPerRun,
    maxFractionPerRun: c.maxFractionPerRun,
    trashDays: c.trashDays,
  };
}

export function policyHash(p: RetentionPolicy): string {
  const canon = JSON.stringify([
    p.practiceDays,
    p.tournamentDays,
    p.officialDays,
    p.maxDeletesPerRun,
    p.maxFractionPerRun,
    p.trashDays,
  ]);
  return createHash("sha256").update(canon, "utf8").digest("hex");
}

/** ¿`now` cae dentro de la ventana silenciosa [inicio, fin) en minutos UTC? Inicio = fin: sin ventana. */
export function inQuietWindow(now: Date, startMinute: number, endMinute: number): boolean {
  if (startMinute === endMinute) return false;
  const m = now.getUTCHours() * 60 + now.getUTCMinutes();
  return startMinute < endMinute ? m >= startMinute && m < endMinute : m >= startMinute || m < endMinute;
}
