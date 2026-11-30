/**
 * V1 ADM-2 · Claves `worker.*` de `system_settings`: límites y configuración del tournament-worker desde la web,
 * EN CALIENTE (`apply: "hot"`), sin reiniciar el worker y sin cortar batallas en curso.
 *
 * Mismo marco que ADM-1, PR-5 y PR-6 (`registry.ts`): defecto EN CÓDIGO (el de hoy, conservador y valor
 * FAIL-CLOSED), rango validado en el servidor y lectura por el `SystemSettingsReader` del worker (sondeo ≈ 5 s).
 *
 * Rangos seguros para el hardware FIJO (D-OP-32: VM de 6 vCPU y 6,84 GB, sin ampliación posible): una 4v4 son 8
 * contenedores de bot; con los límites por defecto (0,5 CPU y 256 MiB) son 4 CPU y 2 GiB de límites más el motor
 * en el proceso del worker; dos a la vez ya son 4 GiB de bots y 1 GiB de motor sobre una máquina que también aloja la
 * BD, la API y el resto de servicios. Por eso la concurrencia va de 1 a 2 y, además, la regla cruzada
 * `workerCrossErrors` acota el PEOR CASO (8 bots por batalla) con DOS presupuestos de la instalación:
 *  - MEMORIA de bots: concurrencia × 8 × memoria por bot ≤ `WORKER_BOT_MEMORY_BUDGET_MIB` (4096 MiB);
 *  - CPU de bots (H-REV356-1, decisión del coordinador por D-OP-32 y los soft lockups de VM de producción):
 *    concurrencia × 8 × CPU por bot ≤ `WORKER_BOT_CPU_BUDGET` (4 vCPU de 6, que deja 2 para la BD, la API, el motor y
 *    el resto de servicios).
 * Con estos presupuestos la única combinación válida de concurrencia y CPU es la de defecto (1 batalla, 0,5 CPU por
 * bot): subir cualquiera de las dos exige antes subir el presupuesto en código (decisión del operador), no una clave
 * web. La memoria sí puede subir a 512 MiB con una batalla.
 * Ambas reglas se evalúan con la concurrencia EFECTIVA (H-REV356-3): la guardada o, sin fila, la del entorno del
 * worker (`TOURNAMENT_WORKER_CONCURRENCY`, recortada por `TOURNAMENT_WORKER_CONCURRENCY_MAX`).
 *
 * Cuándo surte efecto (lo repite cada descripción y `docs/user/administration.md`):
 *  - `worker.concurrency`: en el siguiente sondeo (≈ 5 s). Subirla abre huecos al momento; bajarla NO corta nada: los
 *    huecos sobrantes terminan su batalla en curso y no reclaman otra.
 *  - `worker.battle.guard_factor`, `worker.bots.cpus` y `worker.bots.memory_mib`: en la SIGUIENTE batalla que arranque;
 *    una batalla en curso conserva los valores con los que empezó.
 *  - `worker.retry.*`: en el siguiente fallo de esa clase (los intentos ya gastados se conservan).
 *
 * Qué NO se configura aquí (exclusión técnica aceptada; el entorno y el despliegue siguen siendo el techo duro):
 *  - CPU y memoria de los contenedores de SERVICIO (compose), los techos del docker-proxy (1 GiB, 2 CPU por
 *    contenedor) y `TOURNAMENT_WORKER_CONCURRENCY_MAX` (techo duro opcional del propio worker).
 *  - El número de ticks de una batalla: lo fijan las reglas del modo (`timeLimitTicks` y la salvaguarda técnica de
 *    la prórroga, ADR-022); cambiarlo cambia la simulación y exige versión de motor. El tope de TIEMPO por batalla
 *    sí se configura (`worker.battle.guard_factor`).
 *  - Lease, heartbeat y lock de la cola: son parámetros de corrección (el claim, el barrido de huérfanos y la
 *    renovación deben coincidir en TODOS los workers); cambiarlos en caliente provocaría reentregas falsas.
 */
import type { SettingDef } from "./registry.js";

export const WORKER_CONCURRENCY = "worker.concurrency";
export const WORKER_BATTLE_GUARD_FACTOR = "worker.battle.guard_factor";
export const WORKER_BOTS_CPUS = "worker.bots.cpus";
export const WORKER_BOTS_MEMORY_MIB = "worker.bots.memory_mib";
export const WORKER_RETRY_STORAGE_MAX_FAILURES = "worker.retry.storage_max_failures";
export const WORKER_RETRY_BATTLE_TIMEOUT_MAX_FAILURES = "worker.retry.battle_timeout_max_failures";

/** Bots de la batalla más grande soportada (4v4): la regla cruzada dimensiona para el peor caso. */
export const WORKER_MAX_BOTS_PER_BATTLE = 8;
/** Memoria TOTAL de bots admitida en el peor caso (concurrencia × 8 × memoria por bot), en MiB. */
export const WORKER_BOT_MEMORY_BUDGET_MIB = 4096;
/**
 * H-REV356-1 · CPU TOTAL de límites de bots admitida en el peor caso (concurrencia × 8 × CPU por bot), en vCPU. La
 * máquina tiene 6 vCPU fijas (D-OP-32); 4 para bots deja 2 para el resto. Constante de instalación: no es clave web.
 */
export const WORKER_BOT_CPU_BUDGET = 4;

/** Variable del entorno con la concurrencia de arranque del worker (sin fila en la BD manda ésta). */
export const WORKER_CONCURRENCY_ENV = "TOURNAMENT_WORKER_CONCURRENCY";
/** Techo duro opcional de la concurrencia (mismo nombre que lee el worker). */
export const WORKER_CONCURRENCY_MAX_ENV = "TOURNAMENT_WORKER_CONCURRENCY_MAX";
/** Tope absoluto de la concurrencia por entorno (el mismo `MAX_CONFIGURED_CONCURRENCY` del worker). */
export const WORKER_MAX_ENV_CONCURRENCY = 16;

/**
 * H-REV356-3 · Concurrencia EFECTIVA que aplicaría el worker, para las reglas cruzadas de la API: con valor guardado en
 * la BD, ése; sin fila, la del entorno (`TOURNAMENT_WORKER_CONCURRENCY`: ausente ⇒ 1; `auto` o un valor inválido ⇒
 * el peor caso, 16, porque la API no puede calcular el cgroup del worker). Siempre recortada por
 * `TOURNAMENT_WORKER_CONCURRENCY_MAX` si es válido. Conservador: nunca menor de lo que el worker podría usar.
 */
export function effectiveWorkerConcurrency(dbValue: number | undefined, env: NodeJS.ProcessEnv = process.env): number {
  const intIn = (raw: string | undefined): number | null => {
    const t = raw?.trim();
    if (!t || !/^[0-9]+$/.test(t)) return null;
    const n = Number(t);
    return n >= 1 && n <= WORKER_MAX_ENV_CONCURRENCY ? n : null;
  };
  let n: number;
  if (dbValue !== undefined) n = dbValue;
  else {
    const raw = env[WORKER_CONCURRENCY_ENV]?.trim();
    n = raw === undefined || raw === "" ? 1 : (intIn(raw) ?? WORKER_MAX_ENV_CONCURRENCY);
  }
  const ceil = intIn(env[WORKER_CONCURRENCY_MAX_ENV]);
  return ceil !== null ? Math.min(n, ceil) : n;
}

const consumer = "tournament-worker";

export const WORKER_SETTING_DEFS: readonly SettingDef[] = [
  {
    key: WORKER_CONCURRENCY,
    type: "integer",
    min: 1,
    max: 2,
    default: 1,
    consumer,
    apply: "hot",
    sensitive: true,
    description:
      "Batallas simultáneas por worker. Surte efecto en ≈ 5 s sin reiniciar: subirla abre huecos al momento; " +
      "bajarla no corta ninguna batalla (los huecos sobrantes terminan la suya y no reclaman otra). Sin valor " +
      "guardado vale TOURNAMENT_WORKER_CONCURRENCY. Con 8 bots por batalla, concurrencia × 8 × CPU por bot no " +
      "puede pasar de 4 vCPU ni concurrencia × 8 × memoria por bot de 4096 MiB: con el presupuesto actual, 1. " +
      "Crítica: subirla puede saturar la máquina.",
  },
  {
    key: WORKER_BATTLE_GUARD_FACTOR,
    type: "number",
    min: 1.1,
    max: 2,
    default: 1.25,
    consumer,
    apply: "hot",
    sensitive: true,
    description:
      "Tope de TIEMPO por batalla: factor sobre su duración teórica (ticks de las reglas × ritmo del motor) más el " +
      "margen de arranque. Pasado el tope, la batalla se detiene como fallo técnico (battle_timeout). Surte efecto " +
      "en la siguiente batalla que arranque. Crítica: bajarlo puede cortar batallas sanas.",
  },
  {
    key: WORKER_BOTS_CPUS,
    type: "number",
    min: 0.5,
    max: 1,
    default: 0.5,
    consumer,
    apply: "hot",
    sensitive: true,
    description:
      "CPU de cada contenedor de bot en batalla. Nunca por debajo de 0,5 (el límite con el que se validan los bots " +
      "al publicarlos). Surte efecto en la siguiente batalla que arranque; todos los bots de una batalla reciben " +
      "el mismo valor. Con la concurrencia, la CPU de bots del peor caso (concurrencia × 8 bots × este valor) no " +
      "puede pasar de 4 vCPU (de las 6 de la máquina): con el presupuesto actual sólo cabe 0,5 con una batalla. " +
      "Crítica: subirla carga la máquina.",
  },
  {
    key: WORKER_BOTS_MEMORY_MIB,
    type: "integer",
    min: 256,
    max: 512,
    default: 256,
    consumer,
    apply: "hot",
    sensitive: true,
    description:
      "Memoria (MiB) de cada contenedor de bot en batalla. Nunca por debajo de 256 (la de la validación al " +
      "publicar). Surte efecto en la siguiente batalla que arranque. Con la concurrencia, la memoria de bots del " +
      "peor caso (concurrencia × 8 bots × este valor) no puede pasar de 4096 MiB. Crítica.",
  },
  {
    key: WORKER_RETRY_STORAGE_MAX_FAILURES,
    type: "integer",
    min: 1,
    max: 10,
    default: 5,
    consumer,
    apply: "hot",
    description:
      "Fallos de ALMACENAMIENTO (disco, cuota o reserva de replays) que tolera una batalla antes de pasar a revisión " +
      "manual, con esperas de 1, 2, 5 y 10 min entre intentos. Surte efecto en el siguiente fallo de esa clase.",
  },
  {
    key: WORKER_RETRY_BATTLE_TIMEOUT_MAX_FAILURES,
    type: "integer",
    min: 1,
    max: 3,
    default: 2,
    consumer,
    apply: "hot",
    description:
      "Veces que una batalla puede agotar su tope de tiempo antes de pasar a revisión manual (1 = sin reintento). " +
      "Surte efecto en el siguiente fallo de esa clase.",
  },
];

/**
 * Coherencia ENTRE claves `worker.*`, sobre los valores EFECTIVOS tras el cambio (concurrencia efectiva incluida): la
 * memoria y la CPU de bots del peor caso (concurrencia × 8 bots × límite por bot) caben en los presupuestos del
 * hardware fijo. Devuelve TODOS los errores (vacío = coherente).
 */
export function workerCrossErrors(v: { concurrency: number; botMemoryMib: number; botCpus: number }): string[] {
  const errors: string[] = [];
  const mem = v.concurrency * WORKER_MAX_BOTS_PER_BATTLE * v.botMemoryMib;
  if (mem > WORKER_BOT_MEMORY_BUDGET_MIB) {
    errors.push(
      `${WORKER_CONCURRENCY} (${v.concurrency}) × ${WORKER_MAX_BOTS_PER_BATTLE} bots × ${WORKER_BOTS_MEMORY_MIB} ` +
        `(${v.botMemoryMib}) = ${mem} MiB supera el presupuesto de memoria de bots (${WORKER_BOT_MEMORY_BUDGET_MIB} MiB)`,
    );
  }
  // Redondeo a centésimas: 0,5 × 8 = 4 exacto, sin ruido de coma flotante.
  const cpu = Math.round(v.concurrency * WORKER_MAX_BOTS_PER_BATTLE * v.botCpus * 100) / 100;
  if (cpu > WORKER_BOT_CPU_BUDGET) {
    errors.push(
      `${WORKER_CONCURRENCY} (${v.concurrency}) × ${WORKER_MAX_BOTS_PER_BATTLE} bots × ${WORKER_BOTS_CPUS} ` +
        `(${v.botCpus}) = ${cpu} vCPU supera el presupuesto de CPU de bots (${WORKER_BOT_CPU_BUDGET} vCPU)`,
    );
  }
  return errors;
}
