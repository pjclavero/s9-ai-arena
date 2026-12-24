/**
 * R2.5 (ERR-SEC-12) — worker de builds del bot-manager.
 *
 * El pipeline de validación de bots SALE del proceso de la API: submitBotVersion
 * solo persiste el trabajo en la tabla `jobs` (kind `bot_build`, mismo patrón
 * durable que las batallas de E9: la tabla es la fuente de verdad, claim con
 * FOR UPDATE SKIP LOCKED, reintentos limitados) y responde 202. Este worker
 * reclama los trabajos y ejecuta el pipeline mediante un BuildExecutor
 * inyectado (en producción, el adaptador E6PipelineBotManager de la API).
 *
 * Fallar cerrado (regla de oro Ronda 2): si el executor revienta y el trabajo
 * agota reintentos, el build queda `failed` y la versión `rejected` con motivo
 * "no verificable" — NUNCA `validated` sin pipeline completado.
 *
 * TD-081 · un corte de la BD no termina el proceso: se espera y se reintenta la operación cortada (db-outage.ts). Un
 * error que no es de conexión se propaga y sigue siendo fatal.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { Knex } from "knex";
import { DbOutageGuard, WorkerStopping, dbOutageReason, errorIdentity, type DbTransition } from "./db-outage.js";

export const BOT_BUILD_JOB_KIND = "bot_build";

export interface BuildJobPayload {
  buildId: string;
  botId: string;
  version: number;
  runtime: "python" | "node";
}

/** Ejecuta el pipeline completo de un build (incluida su persistencia final). */
export interface BuildExecutor {
  enqueueBuild(req: BuildJobPayload): Promise<void>;
}

export interface BuildJobRow {
  id: string;
  kind: string;
  payload: BuildJobPayload;
  status: string;
  attempts: number;
  max_attempts: number;
  locked_by: string | null;
  last_error: string | null;
}

export interface ClaimBuildOptions {
  workerId: string;
  /** Un `running` más viejo que esto se considera huérfano (worker muerto). */
  lockTimeoutMs?: number;
  now?: Date;
}

export interface BuildWorkerOptions extends ClaimBuildOptions {
  /** Espera y reintento ante un corte de la BD. Sin él, el corte se propaga. */
  guard?: DbOutageGuard;
  /** El build en curso sigue dentro de su plazo: alimenta el latido mientras no se habla con la BD. */
  onBuilding?: () => void;
}

const DEFAULT_LOCK_TIMEOUT_MS = 10 * 60_000;
const BUILDING_BEAT_MS = 30_000;

/**
 * Tope de `max_attempts` de un trabajo cuyos intentos se comieron cortes de la BD. Un corte no es culpa del bot y
 * no le gasta intento, pero un build que siempre coincide con uno tampoco se repite sin fin.
 */
export const MAX_ATTEMPTS_WITH_OUTAGES = 8;

function isOutage(err: unknown, opts: BuildWorkerOptions): boolean {
  return (opts.guard ? opts.guard.reason(err) : dbOutageReason(err)) !== null;
}

function staleBefore(opts: ClaimBuildOptions): Date {
  return new Date((opts.now ?? new Date()).getTime() - (opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS));
}

/**
 * V1 ADM-6 (REV359-F3) · en modo mantenimiento no se reclama ni se aparca ningún build (en la MISMA sentencia).
 * V1 ADM-7 · un mantenimiento manual CADUCADO ya no cuenta (la misma condición que el claim del worker).
 */
const NOT_IN_MAINTENANCE =
  "NOT EXISTS (SELECT 1 FROM maintenance_state m WHERE m.active AND (m.expires_at IS NULL OR m.expires_at > now()))";

/** Reclama el siguiente `bot_build` elegible (bloqueo distribuido, como E9/T9.1). */
export async function claimBuildJob(db: Knex, opts: ClaimBuildOptions): Promise<BuildJobRow | null> {
  const now = opts.now ?? new Date();
  const rows = await db.raw(
    `
    UPDATE jobs SET
      status = 'running',
      locked_by = :workerId,
      locked_at = :now,
      attempts = attempts + 1,
      updated_at = :now
    WHERE id = (
      SELECT id FROM jobs
      WHERE kind = :kind
        AND run_after <= GREATEST(CAST(:now AS timestamptz), now())
        AND (
          status = 'queued'
          -- TD-081 · agotado: no se vuelve a ejecutar, lo aparca parkExhaustedBuildJob.
          OR (status = 'running' AND locked_at < :staleBefore AND attempts < max_attempts)
        )
        AND ${NOT_IN_MAINTENANCE}
      ORDER BY created_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *
    `,
    { workerId: opts.workerId, now, staleBefore: staleBefore(opts), kind: BOT_BUILD_JOB_KIND },
  );
  return rows.rows?.[0] ? toJob(rows.rows[0]) : null;
}

function toJob(row: BuildJobRow): BuildJobRow {
  return { ...row, payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload };
}

/**
 * TD-081 · Recupera un claim cuya respuesta se perdió en un corte: PostgreSQL lo aplicó y el trabajo quedó `running` a
 * nombre de este worker sin que nadie lo ejecute. Es la MISMA entrega (no gasta otro intento) y se renueva su lock. El
 * worker procesa los trabajos de uno en uno, así que uno suyo reclamado desde `since` sólo puede ser ése. Si su lock
 * venció y otro lo reclamó, `locked_by` ya no casa.
 */
async function adoptUnconfirmedClaim(db: Knex, workerId: string, since: Date): Promise<BuildJobRow | null> {
  const rows = await db("jobs")
    .where({ kind: BOT_BUILD_JOB_KIND, status: "running", locked_by: workerId })
    .where("locked_at", ">=", since)
    .whereRaw(NOT_IN_MAINTENANCE)
    .update({ locked_at: new Date(), updated_at: db.fn.now() })
    .returning("*");
  return rows[0] ? toJob(rows[0]) : null;
}

/**
 * Cierre FAIL-CLOSED de un build cuyo trabajo agotó reintentos: el build queda
 * `failed` y la versión (si sigue en `validating`) pasa a `rejected` como "no
 * verificable". Nunca se deja un build eternamente `queued` ni una versión
 * validada sin pipeline. Un build ya cerrado (validado, rechazado o descartado
 * por un administrador) no se toca. Va en la transacción que aparca el trabajo.
 */
async function rejectUnverifiable(trx: Knex, payload: BuildJobPayload, reason: string): Promise<void> {
  const closed = await trx("builds")
    .where({ id: payload.buildId })
    .whereIn("status", ["queued", "running"])
    .update({ status: "failed", updated_at: trx.fn.now() });
  if (closed === 0) return;
  await trx("bot_versions")
    .where({ bot_id: payload.botId, version: payload.version, state: "validating" })
    .update({ state: "rejected", rejection_reason: `build no verificable: ${reason}`.slice(0, 512) });
}

/**
 * `lost`: el trabajo dejó de ser nuestro (otro worker lo reclamó o un admin lo descartó); no se escribe en él.
 * `unclosed`: agotado, pero no se pudo cerrar su build; sigue `running` hasta que venza su lock y se reclame.
 */
export type WorkerTick =
  | { outcome: "idle" }
  | { outcome: "done"; jobId: string }
  | { outcome: "retry"; jobId: string; error: string }
  | { outcome: "needs_review"; jobId: string; error: string }
  | { outcome: "unclosed"; jobId: string; error: string }
  | { outcome: "lost"; jobId: string };

/** Una línea JSON, como build-worker-main.ts. Sólo identificadores y códigos: nunca el mensaje ni el payload. */
function logLine(level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown>): void {
  console.error(JSON.stringify({ level, service: "bot-build-worker", msg, ...extra }));
}

/** Una línea al empezar un corte de la BD y otra al recuperarse, no una por intento. */
export function logDbTransition(t: DbTransition): void {
  if (t.state === "down") {
    logLine("warn", "base de datos no disponible: se espera y se reintenta", {
      reason: t.reason,
      ...errorIdentity(t.error),
    });
  } else {
    logLine("info", "base de datos recuperada", { outageMs: t.outageMs, failures: t.failures });
  }
}

function logUnclosed(job: BuildJobRow, parkedWithoutClosing: boolean, error: unknown): void {
  logLine("error", "no se pudo cerrar el build de un trabajo agotado", {
    jobId: job.id,
    attempts: job.attempts,
    parkedWithoutClosing,
    ...errorIdentity(error),
  });
}

function lost(job: BuildJobRow): WorkerTick {
  logLine("warn", "el trabajo ya no es de este worker: se ignora su final", { jobId: job.id, attempts: job.attempts });
  return { outcome: "lost", jobId: job.id };
}

/**
 * Testigo de titularidad: el final de un trabajo sólo lo escribe quien lo tiene reclamado (mismo `locked_by` y
 * `attempts` que dejó el claim). Un worker lento no resucita un trabajo descartado ni pisa la entrega siguiente.
 */
function ownedJob(db: Knex, job: BuildJobRow) {
  return db("jobs").where({ id: job.id, status: "running", locked_by: job.locked_by, attempts: job.attempts });
}

/**
 * Escribe el final del trabajo si sigue siendo nuestro. En un corte, el intento anterior pudo aplicarse sin que
 * llegara la respuesta: si esta misma entrega ya está en `status`, también es nuestro.
 */
async function finishJob(db: Knex, job: BuildJobRow, changes: { status: string; [column: string]: unknown }) {
  const n = await ownedJob(db, job).update({
    locked_by: null,
    locked_at: null,
    updated_at: db.fn.now(),
    ...changes,
  });
  if (n === 1) return "written" as const;
  const same = await db("jobs").where({ id: job.id, attempts: job.attempts, status: changes.status }).first("id");
  return same ? ("already" as const) : ("lost" as const);
}

/**
 * TD-081 · Aparca un trabajo que agotó sus intentos sin llegar a escribir su final (el proceso murió dentro del
 * ejecutor, o no se pudo cerrar su build). Se cierra el build y se aparca en la misma transacción; si el build ya
 * estaba cerrado, sólo faltaba anotar el trabajo, que queda `done`. Si cerrar falla, se aparca el trabajo solo: un
 * administrador lo descarta desde Batallas y cola, lo que cierra su build.
 */
async function parkExhaustedBuildJob(db: Knex, opts: BuildWorkerOptions): Promise<WorkerTick | null> {
  const exhausted = (conn: Knex) =>
    conn("jobs")
      .where({ kind: BOT_BUILD_JOB_KIND, status: "running" })
      .where("locked_at", "<", staleBefore(opts))
      .whereRaw("attempts >= max_attempts")
      .whereRaw(NOT_IN_MAINTENANCE);
  const found = await exhausted(db).orderBy(["created_at", "id"]).first("*");
  if (!found) return null;
  const job = toJob(found);
  const reason = "intentos agotados sin terminar el build (worker caído o reiniciado)";
  const parked = (note = "") => ({
    status: "needs_review",
    last_error: `[worker_died] ${note}${reason}`,
    error_class: "infrastructure",
  });
  let status: string | null;
  try {
    status = await db.transaction(async (trx) => {
      if (!(await exhausted(trx).where({ id: job.id }).forUpdate().skipLocked().first("id"))) return null;
      const build = await trx("builds").where({ id: job.payload.buildId }).first("status");
      const closed = build && !["queued", "running"].includes(build.status);
      if (!closed) await rejectUnverifiable(trx, job.payload, reason);
      const changes = closed ? { status: "done" } : parked();
      return (await finishJob(trx, job, changes)) === "lost" ? null : changes.status;
    });
  } catch (closeError) {
    if (isOutage(closeError, opts)) throw closeError;
    logUnclosed(job, true, closeError);
    status = (await finishJob(db, job, parked("(build sin cerrar) "))) === "lost" ? null : "needs_review";
  }
  if (status === null) return null;
  logLine("warn", "trabajo con los intentos agotados: no se vuelve a ejecutar", {
    jobId: job.id,
    attempts: job.attempts,
    status,
  });
  return status === "done"
    ? { outcome: "done", jobId: job.id }
    : { outcome: "needs_review", jobId: job.id, error: reason };
}

/** Ejecuta el build avisando de que sigue vivo, pero sólo mientras el lock es suyo: uno colgado deja de latir. */
export async function executeBuild(executor: BuildExecutor, job: BuildJobRow, opts: BuildWorkerOptions): Promise<void> {
  const { guard, onBuilding } = opts;
  if (!onBuilding) return executor.enqueueBuild(job.payload);
  const until = Date.now() + (opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const timer = setInterval(() => {
    if (Date.now() < until && !guard?.down) onBuilding();
  }, BUILDING_BEAT_MS);
  try {
    await executor.enqueueBuild(job.payload);
  } finally {
    clearInterval(timer);
  }
}

/**
 * Procesa COMO MUCHO un trabajo `bot_build`. Un fallo del executor se trata como
 * fallo de infraestructura: reintento con backoff hasta max_attempts; agotados,
 * el trabajo queda `needs_review` y el build se cierra fail-closed, todo en la
 * misma transacción. Si ese cierre falla no se propaga: el trabajo sigue `running`
 * y, al vencer su lock, se vuelve a intentar SÓLO el cierre (parkExhaustedBuildJob).
 *
 * Con `guard`, cada operación de la BD se repite hasta que la BD conteste. Todas admiten
 * repetirse: el claim perdido se recupera y los finales comprueban al titular.
 */
export async function runBuildWorkerOnce(
  db: Knex,
  executor: BuildExecutor,
  opts: BuildWorkerOptions,
): Promise<WorkerTick> {
  const { guard } = opts;
  const run = <T>(fn: () => Promise<T>): Promise<T> => (guard ? guard.run(fn) : fn());

  const parked = await run(() => parkExhaustedBuildJob(db, opts));
  if (parked) return parked;

  /** Hora del primer claim sin respuesta: pudo aplicarse. */
  let unconfirmedSince: Date | null = null;
  const job = await run(async () => {
    const adopted = unconfirmedSince && (await adoptUnconfirmedClaim(db, opts.workerId, unconfirmedSince));
    if (adopted) return adopted;
    const now = opts.now ?? new Date();
    unconfirmedSince ??= now;
    return claimBuildJob(db, { ...opts, now });
  });
  if (!job) return { outcome: "idle" };

  try {
    await executeBuild(executor, job, opts);
  } catch (e) {
    if (e instanceof WorkerStopping) throw e;
    return buildFailed(db, job, e, opts, run);
  }
  const end = await run(() => finishJob(db, job, { status: "done" }));
  return end === "lost" ? lost(job) : { outcome: "done", jobId: job.id };
}

async function buildFailed(
  db: Knex,
  job: BuildJobRow,
  e: unknown,
  opts: BuildWorkerOptions,
  run: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<WorkerTick> {
  const message = e instanceof Error ? e.message : String(e);
  // Un corte de la BD no gasta intento: sube el tope en vez de bajar `attempts`, que identifica la entrega.
  const outage = opts.guard?.failed(e) ?? false;
  const spared = outage && job.max_attempts < MAX_ATTEMPTS_WITH_OUTAGES;
  const maxAttempts = job.max_attempts + (spared ? 1 : 0);
  const exhausted = job.attempts >= maxAttempts;
  const backoffMs = Math.min(60_000, 1000 * 2 ** job.attempts);
  const release = (conn: Knex) => {
    const now = opts.now ?? new Date();
    return finishJob(conn, job, {
      status: exhausted ? "needs_review" : "queued",
      max_attempts: maxAttempts,
      run_after: exhausted ? now : new Date(now.getTime() + backoffMs),
      last_error: `[build_executor] ${message}`.slice(0, 1024),
      error_class: "infrastructure",
    });
  };
  try {
    const end = await run(() =>
      db.transaction(async (trx) => {
        const written = await release(trx);
        if (written === "written" && exhausted) await rejectUnverifiable(trx, job.payload, message);
        return written;
      }),
    );
    if (end === "lost") return lost(job);
  } catch (closeError) {
    if (!exhausted || closeError instanceof WorkerStopping || isOutage(closeError, opts)) throw closeError;
    // El trabajo sigue `running`: al vencer su lock se vuelve a intentar el cierre, sin repetir el build.
    logUnclosed(job, false, closeError);
    return { outcome: "unclosed", jobId: job.id, error: message };
  }
  return { outcome: exhausted ? "needs_review" : "retry", jobId: job.id, error: message };
}

/** Bucle del worker: sondea la cola hasta que se aborta la señal. */
export async function startBuildWorker(
  db: Knex,
  executor: BuildExecutor,
  opts: {
    workerId: string;
    intervalMs?: number;
    signal?: AbortSignal;
    lockTimeoutMs?: number;
    guard?: DbOutageGuard;
    onBuilding?: () => void;
  },
): Promise<void> {
  const { signal, intervalMs = 1000 } = opts;
  const guard = opts.guard ?? new DbOutageGuard({ signal, onTransition: logDbTransition });
  while (!signal?.aborted) {
    let tick: WorkerTick;
    try {
      tick = await runBuildWorkerOnce(db, executor, {
        workerId: opts.workerId,
        lockTimeoutMs: opts.lockTimeoutMs,
        guard,
        onBuilding: opts.onBuilding,
      });
    } catch (e) {
      if (e instanceof WorkerStopping) return;
      throw e;
    }
    if (tick.outcome === "idle") await delay(intervalMs, undefined, { signal }).catch(() => undefined);
  }
}
