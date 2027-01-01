/**
 * E9 · T9.1 — tournament-worker: bucle de consumo de la cola (cap. 8 + 9.4).
 *
 * Estrategia de procesos del 9.4: UNA batalla por hueco de worker; la
 * concurrencia (número de huecos) se deriva de CPU/RAM configuradas. Cada hueco
 * reclama un trabajo con bloqueo distribuido (queue.ts) y lo procesa entero.
 *
 * Reintentos (19.2): un handler puede terminar en…
 *  - éxito → done.
 *  - SportingFailure → el handler ya registró la derrota deportiva; done, SIN reintento.
 *  - InfrastructureFailure → reintento con límite; agotado → needs_review + onExhausted.
 *  - cualquier otro error (bug) → needs_review directo (solo se reintenta infraestructura).
 */
import { randomUUID } from "node:crypto";
import { AUTO_CONCURRENCY, DEFAULT_CONCURRENCY, computeAutoConcurrency, effectiveResources } from "./concurrency.js";
import type { Knex } from "knex";
import {
  claimJob,
  completeJob,
  deferJob,
  failJobInfrastructure,
  failJobUnclassified,
  fenceOf,
  JOB_KINDS,
  type JobKind,
  type JobRow,
} from "./queue.js";
import {
  BattleNotDue,
  InfrastructureFailure,
  SportingFailure,
  classifyDbError,
  type RetryOverrides,
} from "./errors.js";
import type { RedisSignal } from "./redis-signal.js";
import {
  DbOutageGuard,
  WorkerStopping,
  errorIdentity,
  type DbOutageOptions,
  type DbTransition,
} from "../../bot-manager/src/db-outage.js";

export interface HandlerContext {
  db: Knex;
  workerId: string;
}

export type JobHandler = (job: JobRow, ctx: HandlerContext) => Promise<void>;

export interface WorkerConfig {
  db: Knex;
  handlers: Partial<Record<JobKind, JobHandler>>;
  workerId?: string;
  kinds?: JobKind[];
  /**
   * Huecos de ejecución simultánea (9.4). Por defecto 1 (`DEFAULT_CONCURRENCY`). V1 ADM-2 · también una FUNCIÓN, que
   * el bucle relee en caliente (`worker.concurrency` de `system_settings` vía `WorkerLimits`): subirla abre huecos
   * en la siguiente reconciliación (≤ `reconcileMs`); bajarla NO corta nada: el hueco sobrante termina su trabajo en
   * curso y sale antes de reclamar otro.
   */
  concurrency?: number | (() => number);
  /** V1 ADM-2 · cada cuánto se reconcilia el número de huecos con `concurrency()`. Def. 1000 ms. */
  reconcileMs?: number;
  /** V1 ADM-2 · topes de fallos por clase en caliente (`worker.retry.*`), leídos en cada fallo. */
  retryOverrides?: () => RetryOverrides;
  lockTimeoutMs?: number;
  pollMs?: number;
  /** Aviso opcional por Redis; sin él, el worker hace polling de la BD. */
  signal?: RedisSignal;
  /**
   * Margen sobre el timeout de BLPOP antes de dar la espera por perdida. Si el
   * canal muere de una forma que no rechaza (socket a medio morir, red que se
   * traga los paquetes), la espera NO puede quedarse colgada: el bucle perdería
   * su único freno... y también su único avance.
   */
  signalGraceMs?: number;
  /** Cada cuánto se reintenta la señal una vez degradado a polling. */
  signalRetryMs?: number;
  /**
   * Se llama SÓLO en las TRANSICIONES de estado del canal de aviso:
   * disponible -> degradado (err) y degradado -> disponible (err === null).
   * Degradar no es hacerlo en silencio; pero avisar en cada intento convierte
   * la alarma en ruido y tapa la caída de verdad (medido: 379 avisos con Redis
   * sano). El vencimiento normal del BLPOP NO es un fallo y no llega aquí.
   */
  onSignalError?: (
    err: unknown,
    estado: { degradado: boolean; fallos: number; degradaciones: number; recuperaciones: number },
  ) => void;
  /** Al agotar reintentos de infraestructura (needs_review): marcado manual. */
  onExhausted?: (job: JobRow, ctx: HandlerContext) => Promise<void>;
  /** TD-083 · ajustes de la espera ante un corte de la BD (tests). Por defecto, de `pollMs` a 30 s. */
  dbOutage?: Pick<DbOutageOptions, "baseMs" | "maxMs" | "endpoint">;
}

/** Un error que se repite al reclamar trabajo se recuerda cada tanto, no en cada intento. */
const CLAIM_ERROR_REMIND_MS = 10 * 60_000;

/** Una línea JSON, como main.ts. Sólo códigos: el mensaje de un error de la BD lleva SQL y valores. */
function logLine(level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown>): void {
  console.error(JSON.stringify({ level, service: "tournament-worker", msg, ...extra }));
}

/** TD-083 · una línea al empezar un corte de la BD, otra cada 10 min mientras dure y otra al recuperarse. */
function logDbTransition(t: DbTransition): void {
  if (t.state === "up") {
    logLine("info", "base de datos recuperada", { outageMs: t.outageMs, failures: t.failures });
    return;
  }
  const msg =
    t.state === "down"
      ? "base de datos no disponible: se espera y se reintenta"
      : "la base de datos sigue sin responder";
  logLine("warn", msg, { reason: t.reason, ...errorIdentity(t.error) });
}

/**
 * Cálculo automático (sólo con `TOURNAMENT_WORKER_CONCURRENCY=auto`): recursos EFECTIVOS
 * del cgroup y tamaño de batalla (4v4 = 8 bots). Ver `concurrency.ts`. El defecto del
 * worker NO es éste: es `DEFAULT_CONCURRENCY` (1).
 */
export function computeConcurrency(env: { cpuCount?: number; memGiB?: number; botsPerBattle?: number } = {}): number {
  const efectivos = effectiveResources();
  return computeAutoConcurrency(
    { cpus: env.cpuCount ?? efectivos.cpus, memGiB: env.memGiB ?? efectivos.memGiB },
    env.botsPerBattle,
  );
}

/** Variable de entorno del número de batallas simultáneas por worker. */
export const CONCURRENCY_ENV = "TOURNAMENT_WORKER_CONCURRENCY";
/** Tope de la concurrencia configurada: más allá es un error de configuración, no una petición razonable. */
export const MAX_CONFIGURED_CONCURRENCY = 16;

/**
 * Lee `TOURNAMENT_WORKER_CONCURRENCY`: ausente o vacía ⇒ `undefined` (el worker usa
 * `DEFAULT_CONCURRENCY` = 1); `auto` ⇒ `"auto"` (cálculo por cgroup). Presente ⇒ entero decimal en [1, MAX_CONFIGURED_CONCURRENCY];
 * cualquier otra cosa es un ERROR (no se sustituye en silencio: el worker no arranca).
 */
export function concurrencyFromEnv(env: Record<string, string | undefined>): number | "auto" | undefined {
  const raw = env[CONCURRENCY_ENV]?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (raw.toLowerCase() === AUTO_CONCURRENCY) return AUTO_CONCURRENCY;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(
      `${CONCURRENCY_ENV} inválida (${JSON.stringify(raw)}): entero entre 1 y ${MAX_CONFIGURED_CONCURRENCY} o "auto"`,
    );
  }
  const n = Number(raw);
  if (n < 1 || n > MAX_CONFIGURED_CONCURRENCY) {
    throw new Error(`${CONCURRENCY_ENV} fuera de rango (${n}): entre 1 y ${MAX_CONFIGURED_CONCURRENCY}`);
  }
  return n;
}

/** Promesa con vencimiento: ni un `await` del bucle puede durar para siempre. */
export async function conVencimiento<T>(promesa: Promise<T>, ms: number, motivo: string): Promise<T> {
  let temporizador: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promesa,
      new Promise<never>((_, reject) => {
        temporizador = setTimeout(() => reject(new Error(motivo)), ms);
      }),
    ]);
  } finally {
    if (temporizador) clearTimeout(temporizador);
  }
}

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class TournamentWorker {
  readonly workerId: string;
  private running = false;
  /** V1 ADM-2 · huecos VIVOS por índice (0..n-1). Un hueco con índice ≥ concurrencia vigente sale entre trabajos. */
  private slots = new Map<number, Promise<void>>();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  /** V1 ADM-2 · trabajos en curso ahora mismo (observable: tests y métricas). */
  inFlight = 0;
  /** true = el canal de aviso está caído y el bucle va por polling de la BD. */
  private signalDegradado = false;
  private ultimoReintentoSignal = 0;
  /** Observable a propósito: una degradación silenciosa es una degradación que nadie ve. */
  readonly signalStats = {
    /** Intentos que acabaron en error de canal (no transiciones). */
    fallos: 0,
    /** Esperas que terminaron SIN trabajo con Redis sano: operación normal. */
    idles: 0,
    /** Compatibilidad: vencimientos del guardián, ya contados como idle. */
    vencimientos: 0,
    pausasDegradadas: 0,
    /** TRANSICIONES disponible -> degradado. Una por caída, no una por intento. */
    degradaciones: 0,
    /** TRANSICIONES degradado -> disponible. Una por vuelta de Redis. */
    recuperaciones: 0,
    reconexiones: 0,
  };

  /** TD-083 · espera ante cortes de la BD al reclamar. Sólo con el bucle en marcha: `runOnce()` no reintenta. */
  private guard: DbOutageGuard | null = null;
  private halt = new AbortController();
  /** Último fallo al reclamar que no es un corte (esquema ausente, SQL incorrecto); `null` = se reclama bien. */
  private claimError: { key: string; loggedAt: number } | null = null;

  /** TD-083 · ¿el bucle no consigue reclamar trabajo? Mientras sea así, el servicio no debe latir. */
  get stalled(): boolean {
    return this.claimError !== null || (this.guard?.down ?? false);
  }

  /** ¿El bucle está degradado a polling ahora mismo? */
  get degradado(): boolean {
    return this.signalDegradado;
  }

  constructor(private readonly config: WorkerConfig) {
    this.workerId = config.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
  }

  private get kinds(): JobKind[] {
    return this.config.kinds ?? JOB_KINDS.filter((k) => this.config.handlers[k]);
  }

  /**
   * Reclama y procesa UN trabajo. Devuelve true si había trabajo.
   * Es la unidad que usan los tests (y el bucle start()).
   */
  async runOnce(now?: Date): Promise<boolean> {
    const job = await this.claim(now);
    if (!job) return false;
    await this.execute(job, now);
    return true;
  }

  private async execute(job: JobRow, now?: Date): Promise<void> {
    this.inFlight++;
    try {
      await this.process(job, now);
    } finally {
      this.inFlight--;
    }
  }

  /** TD-083 · sólo la reclamación se repite en un corte: un trabajo empezado tiene su propia política (`process`). */
  private async claim(now?: Date): Promise<JobRow | null> {
    if (!this.guard) return this.claimOnce(now);
    try {
      const job = await this.guard.run(() => this.claimOnce(now));
      if (this.claimError) logLine("info", "se vuelve a reclamar trabajo", {});
      this.claimError = null;
      return job;
    } catch (err) {
      if (!(err instanceof WorkerStopping)) this.claimFailed(err);
      throw err;
    }
  }

  private claimFailed(err: unknown): void {
    const id = errorIdentity(err);
    const key = `${id.code}|${id.name}`;
    const last = this.claimError;
    const known = last !== null && last.key === key && Date.now() - last.loggedAt < CLAIM_ERROR_REMIND_MS;
    if (!known) logLine("error", "no se puede reclamar trabajo", { ...id });
    this.claimError = { key, loggedAt: known ? last.loggedAt : Date.now() };
  }

  private async claimOnce(now?: Date): Promise<JobRow | null> {
    const { db } = this.config;
    return claimJob(db, {
      workerId: this.workerId,
      kinds: this.kinds,
      lockTimeoutMs: this.config.lockTimeoutMs,
      now,
      // V1-P0 (H1) · los trabajos que este claim aparca cierran su torneo YA (onExhausted).
      onParked: async (parked) => {
        for (const p of parked) {
          try {
            await this.config.onExhausted?.(p, { db, workerId: this.workerId });
          } catch (err) {
            // El trabajo ya está en needs_review; si el cierre del torneo falla lo recoge el rescate (5 min), pero queda traza.
            console.error(
              JSON.stringify({
                level: "error",
                service: "tournament-worker",
                msg: "on_exhausted_error",
                jobId: p.id,
                err: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        }
      },
    });
  }

  private async process(job: JobRow, now?: Date): Promise<void> {
    const { db } = this.config;
    const ctx: HandlerContext = { db, workerId: this.workerId };
    const handler = this.config.handlers[job.kind];
    // V1 ADM-4 · todo final se escribe con el testigo de ESTA entrega: si un admin canceló o descartó el trabajo
    // mientras corría (o el barrido lo reentregó), la escritura no casa y no se reabre ni se aparca lo ajeno.
    const fence = fenceOf(job);
    try {
      if (!handler) throw new Error(`Sin handler para el tipo de trabajo '${job.kind}'`);
      await handler(job, ctx);
      await completeJob(db, job.id, { fence });
    } catch (err) {
      if (err instanceof SportingFailure) {
        // Derrota deportiva (19.2): el handler ya la registró como resultado.
        // El trabajo está COMPLETO: no hay nada que reintentar.
        await completeJob(db, job.id, { sportingFailure: err.code, fence });
      } else if (err instanceof BattleNotDue) {
        await deferJob(db, job, err.waitMs, now); // v1x:D
      } else if (err instanceof InfrastructureFailure) {
        const { parked } = await failJobInfrastructure(db, job, err.code, err.message, {
          now,
          retryOverrides: this.retryOverrides(),
        });
        if (parked) await this.config.onExhausted?.(job, ctx);
      } else if (classifyDbError(err)) {
        // F3 · la BD/DNS no respondió (`db_unavailable`) o una consulta fue cancelada
        // (`db_query_timeout`, 57014): infraestructura transitoria, no un bug del worker.
        const { parked } = await failJobInfrastructure(
          db,
          job,
          classifyDbError(err) as "db_unavailable" | "db_query_timeout",
          err instanceof Error ? err.message : String(err),
          { now, retryOverrides: this.retryOverrides() },
        );
        if (parked) await this.config.onExhausted?.(job, ctx);
      } else {
        const parked = await failJobUnclassified(db, job, err instanceof Error ? err.message : String(err));
        if (parked) await this.config.onExhausted?.(job, ctx);
      }
    }
  }

  /** Vacía la cola: procesa hasta que no quede trabajo elegible (para tests y dry-runs). */
  async drain(maxJobs = 1000, now?: Date): Promise<number> {
    let n = 0;
    while (n < maxJobs && (await this.runOnce(now))) n++;
    return n;
  }

  /** Topes de reintento vigentes; un fallo al leerlos no impide cerrar el trabajo (valen los de código). */
  private retryOverrides(): RetryOverrides | undefined {
    try {
      return this.config.retryOverrides?.();
    } catch {
      return undefined;
    }
  }

  /**
   * V1 ADM-2 · concurrencia VIGENTE: la fija el número o la función de la config, acotada a [1, MAX]. Si la función
   * falla (no debería: el lector es síncrono y fail-closed), se mantiene un hueco, nunca cero ni más de la cuenta.
   */
  targetConcurrency(): number {
    const c = this.config.concurrency;
    let n: number;
    try {
      n = typeof c === "function" ? c() : (c ?? DEFAULT_CONCURRENCY);
    } catch {
      n = 1;
    }
    if (!Number.isInteger(n) || n < 1) return 1;
    return Math.min(n, MAX_CONFIGURED_CONCURRENCY);
  }

  /** Huecos vivos ahora mismo (incluidos los que están terminando su trabajo tras una bajada). */
  get activeSlots(): number {
    return this.slots.size;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.halt = new AbortController();
    this.guard = new DbOutageGuard({
      signal: this.halt.signal,
      baseMs: this.config.pollMs,
      probe: () => this.config.db.raw("select 1"),
      onTransition: logDbTransition,
      ...this.config.dbOutage,
    });
    this.reconcile();
    // Subir la concurrencia no puede esperar a que un hueco OCUPADO (una batalla de minutos) termine: un temporizador
    // propio abre los huecos nuevos. Bajarla la aplica cada hueco al acabar su trabajo (ver loop()).
    this.reconcileTimer = setInterval(() => this.reconcile(), this.config.reconcileMs ?? 1000);
    this.reconcileTimer.unref?.();
  }

  /** Abre los huecos que faltan hasta la concurrencia vigente. Nunca cierra uno: cada hueco sale por sí mismo. */
  private reconcile(): void {
    if (!this.running) return;
    const target = this.targetConcurrency();
    for (let i = 0; i < target; i++) {
      if (this.slots.has(i)) continue;
      const p = this.loop(i).finally(() => {
        if (this.slots.get(i) === p) this.slots.delete(i);
      });
      this.slots.set(i, p);
    }
  }

  private async loop(index: number): Promise<void> {
    const pollMs = this.config.pollMs ?? 1000;
    // El índice se compara con la concurrencia vigente ANTES de cada reclamación: un hueco sobrante termina el
    // trabajo que tenía (la batalla en curso no se toca) y sale aquí, sin reclamar otro.
    while (this.running && index < this.targetConcurrency()) {
      let hadWork = false;
      let job: JobRow | null = null;
      try {
        job = await this.claim();
        if (job) await this.execute(job);
        hadWork = job !== null;
      } catch (err) {
        // Se espera y se reintenta (el trabajo sigue en la tabla). El fallo al reclamar ya lo registró `claim`; aquí
        // queda el de escribir el final de un trabajo, que se retoma al vencer su lock.
        const msg = "no se pudo escribir el final de un trabajo";
        if (job) logLine("error", msg, { kind: job.kind, ...errorIdentity(err) });
      }
      if (!hadWork && this.running) await this.pausar(pollMs);
    }
  }

  /**
   * LA PAUSA DEL BUCLE, y por qué es así.
   *
   * MEDIDO en laboratorio aislado (worker real + Redis real, matando el Redis
   * DESPUÉS del arranque), con el código anterior —`signal.wait(...).catch(() =>
   * undefined)`—: BLPOP se quedaba esperando una respuesta que jamás llegaba
   * porque RedisSignal no rechazaba a sus waiters al morir el socket. Resultado
   * en 7 s sin Redis: UNA sola consulta a la BD (frente a 1/s con Redis vivo),
   * 0,1 % de CPU, y CERO consultas en los 8 s posteriores a restaurar Redis. Ni
   * giro sin freno ni degradación limpia: PARÁLISIS PERMANENTE Y SILENCIOSA,
   * con el heartbeat (un setInterval aparte) pintando el healthcheck en verde y
   * `stop()` colgado para siempre.
   *
   * Ahora la pausa garantiza las tres cosas a la vez:
   *   1. NUNCA se pierde el freno: si la señal falla, se duerme lo que le
   *      quedaba a la pausa (sin esto, un rechazo inmediato es un bucle girando
   *      a toda velocidad contra la BD).
   *   2. NUNCA se pierde el avance: la espera tiene vencimiento, así que un
   *      canal que no rechaza tampoco puede parar el bucle.
   *   3. El fallo se cuenta y se notifica (onSignalError), y se reintenta la
   *      reconexión: al volver Redis, el worker vuelve a modo aviso solo.
   */
  private async pausar(pollMs: number): Promise<void> {
    const signal = this.config.signal;
    const inicio = Date.now();

    if (signal && !this.signalDegradado) {
      const timeoutS = Math.max(1, Math.ceil(pollMs / 1000));
      const guardMs = timeoutS * 1000 + (this.config.signalGraceMs ?? 2000);
      const desenlace = await signal.esperarTrabajo("jobs", timeoutS, guardMs);
      if (desenlace.tipo === "SIGNALED") return;
      if (desenlace.tipo === "NORMAL_IDLE") {
        // NO hay trabajo. Eso no es una caída de Redis: no se degrada, no se
        // cuenta degradación ni recuperación, y se vuelve a esperar normal.
        //
        // Pero NO se sale por aquí sin pasar por el freno de abajo: un idle que
        // vuelve al instante (una espera que ni siquiera llegó a bloquear)
        // convertiría el bucle en un giro libre contra la BD. Normalmente la
        // espera ya consumió la pausa entera y el `restante` es cero, así que
        // el freno no cuesta nada; cuando no la consumió, es imprescindible.
        this.signalStats.idles++;
        if (desenlace.motivo === "guardian") this.signalStats.vencimientos++;
        const sobra = pollMs - (Date.now() - inicio);
        if (sobra > 0) await dormir(sobra);
        return;
      }
      this.signalStats.fallos++;
      this.degradar(desenlace.error);
    }

    if (signal && this.signalDegradado) {
      this.signalStats.pausasDegradadas++;
      await this.reintentarSignal(signal);
    }

    const restante = pollMs - (Date.now() - inicio);
    if (restante > 0) await dormir(restante);
  }

  /** Reintento de reconexión con freno: como mucho uno cada signalRetryMs. */
  private async reintentarSignal(signal: RedisSignal): Promise<void> {
    const cada = this.config.signalRetryMs ?? 5_000;
    if (Date.now() - this.ultimoReintentoSignal < cada) return;
    this.ultimoReintentoSignal = Date.now();
    try {
      await conVencimiento(signal.connect(), cada, "signal.connect vencido");
      this.signalStats.reconexiones++;
      this.recuperar();
    } catch {
      // Sigue caído: NO se vuelve a avisar. La degradación ya se anunció en su
      // transición; repetirla en cada reintento es el ruido que tapa la caída.
      this.signalStats.fallos++;
    }
  }

  /** AVAILABLE -> DEGRADED: se cuenta y se avisa UNA vez por transición. */
  private degradar(err: unknown): void {
    this.ultimoReintentoSignal = Date.now();
    if (this.signalDegradado) return;
    this.signalDegradado = true;
    this.signalStats.degradaciones++;
    this.config.onSignalError?.(err, {
      degradado: true,
      fallos: this.signalStats.fallos,
      degradaciones: this.signalStats.degradaciones,
      recuperaciones: this.signalStats.recuperaciones,
    });
  }

  /** DEGRADED -> AVAILABLE: se cuenta y se avisa UNA vez por transición. */
  private recuperar(): void {
    if (!this.signalDegradado) return;
    this.signalDegradado = false;
    this.signalStats.recuperaciones++;
    this.config.onSignalError?.(null, {
      degradado: false,
      fallos: this.signalStats.fallos,
      degradaciones: this.signalStats.degradaciones,
      recuperaciones: this.signalStats.recuperaciones,
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.halt.abort();
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    await Promise.allSettled([...this.slots.values()]);
    this.slots.clear();
    this.guard = null;
  }
}
