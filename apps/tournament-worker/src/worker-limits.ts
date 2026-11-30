/**
 * V1 ADM-2 · `WorkerLimits`: la costura ÚNICA por la que el worker lee en caliente sus límites de `system_settings`
 * (claves `worker.*`, `packages/system-settings/worker-settings.ts`). Todo es SÍNCRONO (lo refresca el sondeo del
 * `SystemSettingsReader`, ≈ 5 s) y FAIL-CLOSED: sin una lectura válida reciente valen los defectos del código.
 *
 *  - `concurrency()`: huecos de ejecución que el bucle mantiene AHORA. Con valor guardado en la BD manda ése; sin
 *    fila vale la concurrencia de arranque (`TOURNAMENT_WORKER_CONCURRENCY`, como antes de ADM-2); en fail-closed,
 *    1. Siempre recortada al techo duro `TOURNAMENT_WORKER_CONCURRENCY_MAX` si está definido.
 *  - `guardFactor()` y `botLimits()`: se leen al ARRANCAR cada batalla (una en curso conserva los suyos).
 *  - `retryOverrides()`: topes de fallos por clase que `failJobInfrastructure` aplica en el siguiente fallo.
 */
import { DEFAULT_LIMITS, type ContainerLimits } from "../../bot-manager/src/container-runner.js";
import type { SystemSettingsReader } from "../../../packages/system-settings/reader.js";
import {
  WORKER_BATTLE_GUARD_FACTOR,
  WORKER_BOTS_CPUS,
  WORKER_BOTS_MEMORY_MIB,
  WORKER_CONCURRENCY,
  WORKER_RETRY_BATTLE_TIMEOUT_MAX_FAILURES,
  WORKER_RETRY_STORAGE_MAX_FAILURES,
} from "../../../packages/system-settings/worker-settings.js";
import type { RetryOverrides } from "./errors.js";
import { MAX_CONFIGURED_CONCURRENCY } from "./worker.js";

/** Techo duro OPCIONAL de la concurrencia (entorno del worker): lo configurado en la web nunca lo supera. */
export const CONCURRENCY_MAX_ENV = "TOURNAMENT_WORKER_CONCURRENCY_MAX";

export interface WorkerLimits {
  concurrency(): number;
  guardFactor(): number;
  botLimits(): ContainerLimits;
  retryOverrides(): RetryOverrides;
}

/** Lee el techo duro: ausente/vacío ⇒ null; inválido ⇒ LANZA (el worker no arranca: no se degrada en silencio). */
export function concurrencyCeilingFromEnv(env: Record<string, string | undefined>): number | null {
  const raw = env[CONCURRENCY_MAX_ENV]?.trim();
  if (raw === undefined || raw === "") return null;
  if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > MAX_CONFIGURED_CONCURRENCY) {
    throw new Error(
      `${CONCURRENCY_MAX_ENV} inválida (${JSON.stringify(raw)}): entero entre 1 y ${MAX_CONFIGURED_CONCURRENCY}`,
    );
  }
  return Number(raw);
}

export function workerLimitsFromReader(
  reader: Pick<SystemSettingsReader, "get" | "entry">,
  opts: { startupConcurrency: number; ceiling?: number | null },
): WorkerLimits {
  const ceil = opts.ceiling ?? MAX_CONFIGURED_CONCURRENCY;
  const num = (k: string) => Number(reader.get(k));
  return {
    concurrency() {
      const e = reader.entry(WORKER_CONCURRENCY);
      const wanted =
        e.source === "database" ? Number(e.value) : e.source === "fail_closed" ? 1 : opts.startupConcurrency;
      const n = Number.isInteger(wanted) && wanted >= 1 ? wanted : 1;
      return Math.max(1, Math.min(n, ceil));
    },
    guardFactor: () => num(WORKER_BATTLE_GUARD_FACTOR),
    botLimits: () => ({
      ...DEFAULT_LIMITS,
      cpus: num(WORKER_BOTS_CPUS),
      memoryBytes: num(WORKER_BOTS_MEMORY_MIB) * 1024 * 1024,
    }),
    retryOverrides: () => ({
      storage_unavailable: num(WORKER_RETRY_STORAGE_MAX_FAILURES),
      battle_timeout: num(WORKER_RETRY_BATTLE_TIMEOUT_MAX_FAILURES),
    }),
  };
}

/** Lo que `main.ts` esparce en `new TournamentWorker({...})` DESPUÉS de `workerLoadOptions(loadConfig)`. */
export function workerLimitOptions(limits: WorkerLimits): {
  concurrency: () => number;
  retryOverrides: () => RetryOverrides;
} {
  return { concurrency: () => limits.concurrency(), retryOverrides: () => limits.retryOverrides() };
}

/** Lo que `main.ts` esparce en `containerAgents({...})`: límites de bots y factor del tope de tiempo por batalla. */
export function executorLimitOptions(limits: WorkerLimits): {
  limits: () => ContainerLimits;
  guardFactor: () => number;
} {
  return { limits: () => limits.botLimits(), guardFactor: () => limits.guardFactor() };
}
