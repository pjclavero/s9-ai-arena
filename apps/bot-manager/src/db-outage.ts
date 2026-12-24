/**
 * TD-081 · Cortes de la base de datos en el worker de builds.
 *
 * Un corte (conexión rechazada o cortada, espera de conexión agotada, pool agotado, consulta que no vuelve) se espera
 * dentro del proceso y se reintenta. Todo lo demás (SQL incorrecto, esquema ausente, credenciales, errores de
 * programación) se propaga y sigue siendo fatal.
 */
import { setTimeout as delay } from "node:timers/promises";
import { classifyDbError, dbEndpointFromEnv, type DbEndpoint } from "../../tournament-worker/src/errors.js";

export type DbOutageReason = "db_unavailable" | "db_query_timeout";

/** `query_timeout` de pg vencido en el cliente: no lleva código, y knex le antepone el SQL. */
const CLIENT_QUERY_TIMEOUT = /(?:^| - )Query read timeout$/;

/**
 * ¿Este error es un corte de la BD? La lista de códigos (SQLSTATE y de red) y su atribución por origen es la del
 * tournament-worker (`classifyDbError`); aquí sólo se añade el plazo de consulta del cliente. `null` = no es un corte.
 */
export function dbOutageReason(err: unknown, endpoint: DbEndpoint = dbEndpointFromEnv()): DbOutageReason | null {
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
  /** La BD acaba de contestar: es lo que alimenta el latido del healthcheck. */
  onContact?: () => void;
  /** Se llama SÓLO en las transiciones: al empezar el corte y al recuperarse. */
  onTransition?: (t: DbTransition) => void;
}

export type DbTransition =
  | { state: "down"; reason: DbOutageReason; error: unknown }
  | { state: "up"; outageMs: number; failures: number };

export class DbOutageGuard {
  private downSince: number | null = null;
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
    for (;;) {
      if (this.down && this.opts.signal?.aborted) throw new WorkerStopping();
      try {
        const value = await this.untilStopped(fn());
        this.contact();
        return value;
      } catch (err) {
        if (!this.failed(err)) throw err;
      }
      await delay(this.waitMs(), undefined, { signal: this.opts.signal }).catch(() => undefined);
    }
  }

  /** Apunta un fallo. Devuelve si era un corte. */
  failed(err: unknown): boolean {
    const reason = this.reason(err);
    if (!reason) return false;
    if (this.downSince === null) {
      if (Date.now() - this.recoveredAt > this.maxMs) this.streak = 0;
      this.downSince = Date.now();
      this.failures = 0;
      this.opts.onTransition?.({ state: "down", reason, error: err });
    }
    this.failures++;
    this.streak++;
    return true;
  }

  private contact(): void {
    if (this.downSince !== null) {
      const outageMs = Date.now() - this.downSince;
      this.downSince = null;
      this.recoveredAt = Date.now();
      this.opts.onTransition?.({ state: "up", outageMs, failures: this.failures });
    }
    this.opts.onContact?.();
  }

  /** Entre la mitad y el total de la espera creciente: varios procesos no vuelven todos a la vez. */
  private waitMs(): number {
    const full = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.streak - 1, 30));
    return full / 2 + (this.opts.random ?? Math.random)() * (full / 2);
  }

  /** Durante un corte, un intento colgado no retrasa la parada. Fuera de él se deja terminar la operación en curso. */
  private async untilStopped<T>(attempt: Promise<T>): Promise<T> {
    const { signal } = this.opts;
    if (!this.down || !signal) return attempt;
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
