/**
 * ADM-1 · Lectura y escritura de `system_settings` desde la API.
 *
 *  - LISTA: cada clave del REGISTRO con su valor vigente, origen (BD/entorno/defecto),
 *    versión, techo del entorno y si el cambio EXIGE REINICIO del consumidor.
 *  - PATCH atómico (todo o nada): claves/valores validados contra el registro y el techo
 *    del entorno, concurrencia optimista por `version` y UNA fila de `audit_log` por clave
 *    cambiada (antes y después) en la MISMA transacción que la escritura.
 *
 * La lectura de los servicios NO pasa por aquí: usan `SystemSettingsReader`
 * (packages/system-settings/reader.ts).
 */
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { badRequest, conflict } from "../errors.js";
import {
  effectiveValue,
  envCeiling,
  envCeilingState,
  validateSettingValue,
  type SettingValue,
  type SettingsRegistry,
} from "../../../../packages/system-settings/registry.js";
import {
  REPLAYS_LIMIT_MAX_BYTES_PER_BATTLE,
  REPLAYS_QUOTA_MAX_BYTES,
  REPLAYS_QUOTA_MIN_FREE_BYTES,
  replayCrossErrors,
} from "../../../../packages/system-settings/replay-settings.js";
import {
  RETENTION_OFFICIAL_DAYS,
  janitorCrossErrors,
} from "../../../../packages/system-settings/replay-janitor-settings.js";
import { SYSTEM_SETTINGS_TABLE } from "../../../../packages/system-settings/reader.js";
import {
  WORKER_BOTS_CPUS,
  WORKER_BOTS_MEMORY_MIB,
  WORKER_CONCURRENCY,
  effectiveWorkerConcurrency,
  workerCrossErrors,
} from "../../../../packages/system-settings/worker-settings.js";

const REPLAY_KEYS = [
  REPLAYS_QUOTA_MAX_BYTES,
  REPLAYS_QUOTA_MIN_FREE_BYTES,
  REPLAYS_LIMIT_MAX_BYTES_PER_BATTLE,
  // PR-6 · claves del janitor con regla cruzada (o de hueco de rango) sobre el valor efectivo.
  RETENTION_OFFICIAL_DAYS,
];
// ADM-2 · claves del worker con regla cruzada (memoria y CPU de bots del peor caso, H-REV356-1).
const WORKER_CROSS_KEYS = [WORKER_CONCURRENCY, WORKER_BOTS_MEMORY_MIB, WORKER_BOTS_CPUS];
export const SETTINGS_AUDIT_ACTION = "settings.system.update";
export const MAX_PATCH_ITEMS = 50;

export interface SettingView {
  key: string;
  type: string;
  min: number | null;
  max: number | null;
  options: readonly string[] | null;
  default: SettingValue;
  consumer: string;
  apply: "hot" | "restart";
  /** true ⇒ el cambio sólo lo ve el consumidor tras reiniciarlo. */
  requiresRestart: boolean;
  /** R355-01 · true ⇒ cambiarla exige reautenticación fuerte (password/totp en el PATCH). */
  sensitive: boolean;
  description: string;
  /** Techo duro del entorno vigente (null si no hay). */
  envCeiling: number | null;
  /** true ⇒ la variable de entorno del techo está mal formada: la clave está bloqueada y vale su defecto. */
  envCeilingInvalid: boolean;
  value: SettingValue;
  source: "database" | "environment" | "default";
  /** 0 = sin fila en BD. Es el `expectedVersion` del próximo PATCH. */
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
}

interface Row {
  key: string;
  value: unknown;
  version: number;
  updated_at: Date | string;
  updated_by: string | null;
}

function view(registry: SettingsRegistry, key: string, row: Row | undefined, env: NodeJS.ProcessEnv): SettingView {
  const d = registry.get(key)!;
  const e = effectiveValue(d, row?.value, env);
  return {
    key: d.key,
    type: d.type,
    min: d.min ?? null,
    max: d.max ?? null,
    options: d.options ?? null,
    default: d.default,
    consumer: d.consumer,
    apply: d.apply,
    requiresRestart: d.apply === "restart",
    sensitive: d.sensitive === true,
    description: d.description,
    envCeiling: envCeiling(d, env),
    envCeilingInvalid: envCeilingState(d, env).state === "invalid",
    value: e.value,
    source: e.source,
    version: row?.version ?? 0,
    updatedAt: row ? new Date(row.updated_at).toISOString() : null,
    updatedBy: row?.updated_by ?? null,
  };
}

export async function listSettings(
  db: Db,
  registry: SettingsRegistry,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SettingView[]> {
  const rows: Row[] = await db(SYSTEM_SETTINGS_TABLE).select("*");
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return registry.defs.map((d) => view(registry, d.key, byKey.get(d.key), env));
}

/** R355-01 · ¿Alguna clave del PATCH está marcada como sensible en el registro? (desconocidas: las rechaza el PATCH). */
export function patchTouchesSensitive(registry: SettingsRegistry, items: PatchItem[]): boolean {
  return items.some((it) => registry.get(it.key)?.sensitive === true);
}

export interface PatchItem {
  key: string;
  value: unknown;
  expectedVersion: number;
}

/** Valida la FORMA del cuerpo del PATCH (no los valores: eso lo hace el registro). */
export function parsePatchBody(body: unknown): PatchItem[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("el cuerpo debe ser un objeto JSON");
  const o = body as Record<string, unknown>;
  // R355-01 · `password`/`totp`: reautenticación para claves sensibles (la valida la ruta, no se guarda).
  for (const k of Object.keys(o)) {
    if (k !== "changes" && k !== "password" && k !== "totp") throw badRequest(`campo no admitido: ${k}`);
  }
  const items = o.changes;
  if (!Array.isArray(items) || items.length === 0) throw badRequest("changes debe ser una lista no vacía");
  if (items.length > MAX_PATCH_ITEMS) throw badRequest(`demasiados cambios (máximo ${MAX_PATCH_ITEMS})`);
  const seen = new Set<string>();
  return items.map((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw badRequest(`changes[${i}] debe ser un objeto`);
    const it = raw as Record<string, unknown>;
    for (const k of Object.keys(it)) {
      if (k !== "key" && k !== "value" && k !== "expectedVersion")
        throw badRequest(`changes[${i}]: campo no admitido: ${k}`);
    }
    if (typeof it.key !== "string") throw badRequest(`changes[${i}].key debe ser texto`);
    if (!("value" in it)) throw badRequest(`changes[${i}].value es obligatorio`);
    if (typeof it.expectedVersion !== "number" || !Number.isInteger(it.expectedVersion) || it.expectedVersion < 0) {
      throw badRequest(`changes[${i}].expectedVersion debe ser un entero ≥ 0 (0 = sin valor guardado)`);
    }
    if (seen.has(it.key)) throw badRequest(`clave repetida: ${it.key}`);
    seen.add(it.key);
    return { key: it.key, value: it.value, expectedVersion: it.expectedVersion };
  });
}

export interface PatchResult {
  settings: SettingView[];
  changed: { key: string; before: unknown; after: SettingValue; version: number; requiresRestart: boolean }[];
  /** Claves cambiadas cuyo consumidor debe reiniciarse para verlas. */
  pendingRestart: string[];
}

export async function patchSettings(
  db: Db,
  registry: SettingsRegistry,
  items: PatchItem[],
  ctx: { actorId: string | null; correlationId?: string; reauthenticated?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): Promise<PatchResult> {
  // 1) Validación COMPLETA antes de tocar nada (clave registrada, tipo, rango, techo del entorno).
  const errors: string[] = [];
  const valid: { item: PatchItem; value: SettingValue }[] = [];
  for (const it of items) {
    const d = registry.get(it.key);
    if (!d) {
      errors.push(`clave no registrada: ${it.key}`);
      continue;
    }
    const r = validateSettingValue(d, it.value, env);
    if (!r.ok) errors.push(r.error);
    else valid.push({ item: it, value: r.value });
  }
  if (errors.length) throw badRequest(errors.join("; "));

  // 2) Escritura + auditoría en UNA transacción: o todo o nada.
  const changedByKey = new Map<string, PatchResult["changed"][number]>();
  // Bloqueo en ORDEN DETERMINISTA (por clave): dos PATCH con las mismas claves en orden inverso no se interbloquean.
  const ordered = [...valid].sort((x, y) => (x.item.key < y.item.key ? -1 : x.item.key > y.item.key ? 1 : 0));
  await db
    .transaction(async (trx) => {
      const t = trx as unknown as Db;
      // P2-2 · coherencia entre claves `replays.*`: se comprueba sobre los valores EFECTIVOS tras el cambio (los que
      // no se tocan, con su valor vigente en BD/entorno/defecto), antes de escribir nada.
      if (valid.some((v) => v.item.key.startsWith("replays."))) {
        // P3-R2 · dos PATCH concurrentes sobre claves distintas no pueden aprobarse por separado (write skew): cerrojo
        // de la transacción para toda comprobación cruzada de `replays.*` y bloqueo de las filas existentes.
        await t.raw("SELECT pg_advisory_xact_lock(hashtext(?))", ["system_settings:replays.cross"]);
        const rows = (await t(SYSTEM_SETTINGS_TABLE)
          .whereIn("key", REPLAY_KEYS)
          .forUpdate()
          .select("key", "value")) as Row[];
        const byKey = new Map(rows.map((r) => [r.key as string, r.value]));
        for (const v of valid) byKey.set(v.item.key, v.value);
        const eff = (key: string, def: number): number => {
          const d = registry.get(key);
          return d ? Number(effectiveValue(d, byKey.get(key), env).value) : def;
        };
        const errs: string[] = replayCrossErrors({
          quotaMaxBytes: eff(REPLAYS_QUOTA_MAX_BYTES, Infinity),
          minFreeBytes: eff(REPLAYS_QUOTA_MIN_FREE_BYTES, 0),
          maxBytesPerBattle: eff(REPLAYS_LIMIT_MAX_BYTES_PER_BATTLE, 0),
        });
        // PR-6 · janitor: `retention.official_days` es 0 (indefinida) o 30-36500 (el registro sólo admite un rango).
        errs.push(...janitorCrossErrors({ officialDays: eff(RETENTION_OFFICIAL_DAYS, 0) }));
        if (errs.length) throw badRequest(errs.join("; "));
      }
      // ADM-2 · coherencia entre `worker.concurrency` y `worker.bots.memory_mib` sobre los valores EFECTIVOS tras el
      // cambio, con el mismo cerrojo de transacción que `replays.*` (dos PATCH concurrentes no se aprueban a la vez).
      if (valid.some((v) => WORKER_CROSS_KEYS.includes(v.item.key))) {
        await t.raw("SELECT pg_advisory_xact_lock(hashtext(?))", ["system_settings:worker.cross"]);
        const rows = (await t(SYSTEM_SETTINGS_TABLE)
          .whereIn("key", WORKER_CROSS_KEYS)
          .forUpdate()
          .select("key", "value")) as Row[];
        const byKey = new Map(rows.map((r) => [r.key as string, r.value]));
        for (const v of valid) byKey.set(v.item.key, v.value);
        const eff = (key: string): number => Number(effectiveValue(registry.get(key)!, byKey.get(key), env).value);
        // H-REV356-3 · la concurrencia EFECTIVA: la guardada (si es válida) o, sin fila, la del entorno del worker.
        const concDef = registry.get(WORKER_CONCURRENCY);
        const concRow = concDef ? effectiveValue(concDef, byKey.get(WORKER_CONCURRENCY), env) : null;
        const concurrency = effectiveWorkerConcurrency(
          concRow?.source === "database" ? Number(concRow.value) : undefined,
          env,
        );
        if (concDef && registry.get(WORKER_BOTS_MEMORY_MIB) && registry.get(WORKER_BOTS_CPUS)) {
          const errs = workerCrossErrors({
            concurrency,
            botMemoryMib: eff(WORKER_BOTS_MEMORY_MIB),
            botCpus: eff(WORKER_BOTS_CPUS),
          });
          if (errs.length) throw badRequest(errs.join("; "));
        }
      }
      for (const { item, value } of ordered) {
        const d = registry.get(item.key)!;
        const row: Row | undefined = await t(SYSTEM_SETTINGS_TABLE).where({ key: item.key }).forUpdate().first();
        const currentVersion = row?.version ?? 0;
        if (currentVersion !== item.expectedVersion) {
          throw conflict("version_conflict", `${item.key} cambió mientras lo editabas (versión ${currentVersion})`, {
            key: item.key,
            currentVersion,
          });
        }
        if (row && JSON.stringify(row.value) === JSON.stringify(value)) continue; // sin cambio real: ni versión ni auditoría
        let version: number;
        if (row) {
          version = row.version + 1;
          await t(SYSTEM_SETTINGS_TABLE)
            .where({ key: item.key })
            .update({ value: JSON.stringify(value), version, updated_at: t.fn.now(), updated_by: ctx.actorId });
        } else {
          version = 1;
          // Sin fila no hay nada que bloquear: una inserción concurrente de la misma clave choca con la PK (409).
          try {
            await t(SYSTEM_SETTINGS_TABLE).insert({
              key: item.key,
              value: JSON.stringify(value),
              version,
              updated_by: ctx.actorId,
            });
          } catch (e) {
            if ((e as { code?: string }).code === "23505") {
              throw conflict("version_conflict", `${item.key} lo creó otro administrador a la vez`, { key: item.key });
            }
            throw e;
          }
        }
        await audit(t, {
          actorId: ctx.actorId,
          action: SETTINGS_AUDIT_ACTION,
          target: `setting:${item.key}`,
          detail: {
            key: item.key,
            before: row ? row.value : null,
            after: value,
            beforeVersion: currentVersion,
            afterVersion: version,
            requiresRestart: d.apply === "restart",
            consumer: d.consumer,
            ...(d.sensitive ? { sensitive: true, reauth: ctx.reauthenticated === true } : {}),
          },
          correlationId: ctx.correlationId,
        });
        changedByKey.set(item.key, {
          key: item.key,
          before: row ? row.value : null,
          after: value,
          version,
          requiresRestart: d.apply === "restart",
        });
      }
    })
    .catch((e) => {
      // Defensa en profundidad: un interbloqueo residual se comunica como conflicto reintentable, no como 500.
      if ((e as { code?: string }).code === "40P01") {
        throw conflict("version_conflict", "Otro administrador estaba cambiando las mismas claves: reintenta");
      }
      throw e;
    });
  // La respuesta conserva el orden de la petición.
  const changed = valid.map((v) => changedByKey.get(v.item.key)).filter((c) => c !== undefined);

  return {
    settings: await listSettings(db, registry, env),
    changed,
    pendingRestart: changed.filter((c) => c.requiresRestart).map((c) => c.key),
  };
}
