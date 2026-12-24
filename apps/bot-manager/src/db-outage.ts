/**
 * TD-081 · Cortes de la base de datos en el worker de builds.
 *
 * Un corte (conexión rechazada o cortada, espera de conexión agotada, pool agotado, consulta que no vuelve) se espera
 * dentro del proceso y se reintenta. Todo lo demás (SQL incorrecto, esquema ausente, credenciales, errores de
 * programación) se propaga y sigue siendo fatal.
 *
 * Una consulta que vence su plazo con la BD contestando a otras NO es un corte: es esa consulta la que está atascada
 * (una fila retenida, por ejemplo). Se repite una vez y después se abandona (`StuckQuery`), sin parar la cola.
 */
import { setTimeout as delay } from "node:timers/promises";
import { classifyDbError, dbEndpointFromEnv, type DbEndpoint } from "../../tournament-worker/src/errors.js";

export type DbOutageReason = "db_unavailable" | "db_query_timeout";

/** `query_timeout` de pg vencido en el cliente: no lleva código, y knex le antepone el SQL. */
const CLIENT_QUERY_TIMEOUT = /(?:^| - )Query read timeout$/;

/** Fallos seguidos de una consulta atascada antes de abandonarla: el mismo tope que el tournament-worker. */
export const MAX_QUERY_TIMEOUTS = 2;

/** Un corte largo se recuerda cada tanto en el registro: uno permanente (nombre que no resuelve) no se calla. */
const REMIND_EVERY_MS = 10 * 60_000;

/** Una consulta que vence siempre aunque la BD conteste. Ya no es un corte: el trabajo sigue su curso como fallido. */
export class StuckQuery extends Error {
  readonly code: string | null;
  constructor(cause: unknown) {
    super("una consulta vence su plazo con la base de datos disponible", { cause });
    this.name = "StuckQuery";
    this.code = errorIdentity(cause).code;
  }
}

/**
 * ¿Este error es un corte de la BD? La lista de códigos (SQLSTATE y de red) y su atribución por origen es la del
 * tournament-worker (`classifyDbError`); aquí sólo se añade el plazo de consulta del cliente. `null` = no es un corte.
 */
export function dbOutageReason(err: unknown, endpoint: DbEndpoint = dbEndpointFromEnv()): DbOutageReason | null {
  if (err instanceof StuckQuery) return null;
  if (err instanceof Error && CLIENT_QUERY_TIMEOUT.test(err.message)) return "db_query_timeout";
  return classifyDbError(err, endpoint) ?? null;
}

/** Lo único de un error que se registra: su código y su clase. Nunca el mensaje (lleva SQL y valores). */
export function errorIdentity(e: unknown): { code: string | null; name: string | null } {
  const { code, name } = (e ?? {}) as { code?: unknown; name?: unknown };
  return { code: typeof code === "string" ? code : null, name: typeof name === "string" ? name : null };
}

/** Se pidió parar mientras se esperaba a la BD. No es un fallo del trabajo: nadie lo registra ni lo reintenta. */
export class WorkerStopping extends Error {
  constructor() {
    super("parada pedida durante un corte de la base de datos");
    this.name = "WorkerStopping";
  }
}

export interface DbOutageOptions {
  /** Parada del servicio: interrumpe la espera. */
  signal?: AbortSignal;
  /** Espera tras el primer fallo; se duplica en cada uno hasta `maxMs`. */
  baseMs?: number;
  maxMs?: number;
  random?: () => number;
  endpoint?: DbEndpoint;
  /** Consulta mínima: distingue una BD que no contesta de una consulta atascada. Sin ella, un plazo vencido es corte. */
  probe?: () => Promise<unknown>;
  /** La BD acaba de contestar: es lo que alimenta el latido del healthcheck. */
  onContact?: () => void;
  /** Se llama al empezar el corte, al recuperarse y, si dura, cada 10 min. */
  onTransition?: (t: DbTransition) => void;
}

export type DbTransition =
  | { state: "down"; reason: DbOutageReason; error: unknown }
  | { state: "still"; reason: DbOutageReason; error: unknown; outageMs: number; failures: number }
  | { state: "up"; outageMs: number; failures: number };

export class DbOutageGuard {
  private downSince: number | null = null;
  private remindedAt = 0;
  private recoveredAt = 0;
  private failures = 0;
  /** Fallos seguidos, para la espera. Sobrevive a una recuperación breve: un corte intermitente no la reinicia. */
  private streak = 0;
  private readonly baseMs: number;
  private readonly maxMs: number;

  constructor(private readonly opts: DbOutageOptions = {}) {
    this.baseMs = opts.baseMs ?? 1000;
    this.maxMs = opts.maxMs ?? 30_000;
  }

  /** ¿Es un corte de la BD? */
  reason(err: unknown): DbOutageReason | null {
    return dbOutageReason(err, this.opts.endpoint);
  }

  get down(): boolean {
    return this.downSince !== null;
  }

  /** Repite `fn` hasta que la BD conteste. `fn` tiene que poder repetirse: su intento anterior pudo llegar a aplicarse. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    let timeouts = 0;
    for (;;) {
      if ((this.down || timeouts > 0) && this.opts.signal?.aborted) throw new WorkerStopping();
      let value: T;
      try {
        value = await (this.down ? this.untilStopped(fn()) : fn());
      } catch (err) {
        if (!this.reason(err)) throw err;
        if (await this.isOutage(err)) timeouts = 0;
        else if (++timeouts >= MAX_QUERY_TIMEOUTS) throw new StuckQuery(err);
        const ms = this.waitMs(timeouts || this.streak);
        await delay(ms, undefined, { signal: this.opts.signal }).catch(() => undefined);
        continue;
      }
      // Fuera del `try`: un fallo al avisar no es de la operación, que ya se aplicó y no debe repetirse.
      this.contact();
      return value;
    }
  }

  /** ¿Es un corte AHORA? Si lo es, lo apunta. Un plazo vencido sólo lo es si la BD tampoco contesta a otra consulta. */
  async isOutage(err: unknown): Promise<boolean> {
    if (this.reason(err) === "db_query_timeout" && (await this.answers())) {
      this.recovered();
      return false;
    }
    return this.failed(err);
  }

  private async answers(): Promise<boolean> {
    if (this.opts.signal?.aborted) throw new WorkerStopping();
    if (!this.opts.probe) return false;
    try {
      await this.untilStopped(this.opts.probe());
      return true;
    } catch (err) {
      if (err instanceof WorkerStopping) throw err;
      return false;
    }
  }

  /** Apunta un fallo. Devuelve si era un corte. */
  failed(err: unknown): boolean {
    const reason = this.reason(err);
    if (!reason) return false;
    if (this.downSince === null) {
      if (Date.now() - this.recoveredAt > this.maxMs) this.streak = 0;
      this.downSince = Date.now();
      this.remindedAt = this.downSince;
      this.failures = 0;
      this.opts.onTransition?.({ state: "down", reason, error: err });
    } else if (Date.now() - this.remindedAt >= REMIND_EVERY_MS) {
      this.remindedAt = Date.now();
      const outageMs = this.remindedAt - this.downSince;
      this.opts.onTransition?.({ state: "still", reason, error: err, outageMs, failures: this.failures });
    }
    this.failures++;
    this.streak++;
    return true;
  }

  private contact(): void {
    this.recovered();
    this.opts.onContact?.();
  }

  private recovered(): void {
    if (this.downSince === null) return;
    const outageMs = Date.now() - this.downSince;
    this.downSince = null;
    this.recoveredAt = Date.now();
    this.opts.onTransition?.({ state: "up", outageMs, failures: this.failures });
  }

  /** Entre la mitad y el total de la espera creciente: varios procesos no vuelven todos a la vez. */
  private waitMs(failures: number): number {
    const full = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(failures - 1, 30));
    return full / 2 + (this.opts.random ?? Math.random)() * (full / 2);
  }

  /** Un intento colgado no retrasa la parada. Fuera de un corte no se usa: se deja terminar la operación en curso. */
  private async untilStopped<T>(attempt: Promise<T>): Promise<T> {
    const { signal } = this.opts;
    if (!signal) return attempt;
    let onAbort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(new WorkerStopping());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([attempt, stopped]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
