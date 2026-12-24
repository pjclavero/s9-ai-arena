/**
 * W-11 · Con la captura de bandera deshabilitada no se ejecuta NINGUNA, tampoco las ya encoladas. La comprobación vive
 * en el claim (queue.ts), en la MISMA sentencia que elige trabajo: es el único punto por el que pasa toda ejecución
 * (batalla nueva, reencolada, reintento o huérfana) y no hay hueco entre mirar el ajuste y reclamar.
 *
 * El trabajo retenido NO cambia de estado: sigue `queued` y su batalla `scheduled`. No gasta intentos ni pasa a
 * `needs_review` (eso cerraría su enfrentamiento como fallido: results.ts, `onBattleJobExhausted`). Al habilitar el modo se
 * reclama solo; mientras tanto se puede cancelar desde la web. Una batalla que ya estaba en juego termina.
 *
 * Fragmentos SQL sin `CAST(… AS uuid)` desprotegido: un payload mal formado no puede tumbar el claim (R329-04).
 */
import { CTF_ENABLED } from "../../../packages/system-settings/operation-settings.js";
import { envDefaultValue, SYSTEM_SETTINGS_REGISTRY } from "../../../packages/system-settings/registry.js";

const UUID_RE = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/** Condición «este trabajo (tabla `jobs` sin alias) ejecuta una batalla de captura de bandera». */
export const CTF_JOB_SQL = `(jobs.kind = 'run_battle' AND EXISTS (
          SELECT 1 FROM battles cb
          WHERE cb.id = CASE WHEN jobs.payload->>'battleId' ~* '${UUID_RE}'
                             THEN CAST(jobs.payload->>'battleId' AS uuid) END
            AND cb.mode = 'capture_the_flag'))`;

/**
 * Condición «la captura de bandera está habilitada», con la misma regla que `effectiveValue`: manda la fila si es un
 * booleano; ausente o corrupta, el valor por defecto del entorno (bind `ctfDefault`).
 */
export const CTF_ENABLED_SQL = `COALESCE(
          (SELECT CASE WHEN jsonb_typeof(s.value) = 'boolean' THEN s.value = CAST('true' AS jsonb) END
             FROM system_settings s WHERE s.key = '${CTF_ENABLED}'),
          CAST(:ctfDefault AS boolean))`;

/** Valor sin fila guardada: `S9_CTF_PRACTICE_ENABLED` y, si no está, deshabilitada. */
export function ctfDefault(env: NodeJS.ProcessEnv = process.env): boolean {
  const d = SYSTEM_SETTINGS_REGISTRY.get(CTF_ENABLED)!;
  return envDefaultValue(d, env) ?? d.default === true;
}
