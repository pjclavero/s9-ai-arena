/**
 * E9 · T9.1 — Cola de trabajos durable sobre la tabla `jobs` de E7 (cap. 8).
 *
 * Diseño (ADR-E9-001):
 *  - La tabla `jobs` de PostgreSQL es la FUENTE DE VERDAD: cada trabajo vive ahí
 *    desde que se encola hasta que termina. Redis (redis-signal.ts) es solo una
 *    capa de despacho/aviso opcional: si Redis se pierde, no se pierde NINGÚN
 *    trabajo (el dosier lo exige literalmente: "persistidos también en la tabla
 *    jobs, para sobrevivir a Redis").
 *  - Idempotencia: `dedupe_key` única. Encolar dos veces el mismo trabajo lógico
 *    (p. ej. `run_battle:<battleId>`) inserta UNA fila.
 *  - Bloqueo distribuido: el claim es un UPDATE sobre un SELECT … FOR UPDATE
 *    SKIP LOCKED. Dos workers concurrentes NUNCA obtienen el mismo trabajo: la
 *    fila queda bloqueada a nivel de fila por PostgreSQL durante el claim y
 *    marcada con locked_by/locked_at después.
 *  - Recuperación de workers muertos: un trabajo `running` cuyo `locked_at` es
 *    más viejo que `lockTimeoutMs` se considera huérfano (worker caído: fallo de
 *    infraestructura 19.2) y vuelve a ser reclamable, contando el reintento.
 *  - Reintentos: SOLO fallos clasificados como infraestructura, con límite
 *    `max_attempts`; al agotarlo el trabajo pasa a `needs_review` (revisión
 *    manual). Las derrotas deportivas terminan el trabajo en `done`.
 */
import type { Knex } from "knex";
import { CTF_ENABLED_SQL, CTF_JOB_SQL, ctfDefault } from "./ctf-gate.js";
import { workerMetrics } from "./worker-metrics.js";
import { classifyFailure, hasOwnRetryPolicy, retryPolicyFor, type FailureCode, type RetryOverrides } from "./errors.js";

export type JobKind =
  | "generate_schedule"
  | "run_battle"
  | "process_result"
  | "update_standings"
  | "tournament_dry_run"
  | "settle_tournament";

export const JOB_KINDS: JobKind[] = [
  "generate_schedule",
  "run_battle",
  "process_result",
  "update_standings",
  "tournament_dry_run",
  // V1 ADM-4 · lo encola la API tras cancelar/descartar/desatascar: avanza el match y el torneo con la política
  // de batalla `failed` definitiva (results.ts). Idempotente.
  "settle_tournament",
];

export interface JobRow {
  id: string;
  kind: JobKind;
  payload: Record<string, unknown>;
  status: "queued" | "running" | "done" | "failed" | "needs_review";
  attempts: number;
  max_attempts: number;
  dedupe_key: string | null;
  locked_by: string | null;
  locked_at: Date | null;
  run_after: Date;
  last_error: string | null;
  error_class: string | null;
  created_at: Date;
}

export interface EnqueueOptions {
  /** Clave de idempotencia: el mismo trabajo lógico solo se inserta una vez. */
  dedupeKey?: string;
  maxAttempts?: number;
  runAfter?: Date;
}

/** Encola un trabajo de forma idempotente. Devuelve el id, o null si ya existía. */
export async function enqueueJob(
  db: Knex,
  kind: JobKind,
  payload: Record<string, unknown>,
  opts: EnqueueOptions = {},
): Promise<string | null> {
  const insert = {
    kind,
    payload: JSON.stringify(payload),
    dedupe_key: opts.dedupeKey ?? null,
    max_attempts: opts.maxAttempts ?? 3,
    run_after: opts.runAfter ?? db.fn.now(),
  };
  const rows = await db("jobs").insert(insert).onConflict("dedupe_key").ignore().returning("id");
  return rows.length > 0 ? (rows[0].id as string) : null;
}

/** Lock vencido por defecto: ÚNICO valor para el claim, el aparcado y el barrido de huérfanos (R329-10). */
export const DEFAULT_LOCK_TIMEOUT_MS = 60_000;

export interface ClaimOptions {
  workerId: string;
  kinds?: JobKind[];
  /** Un `running` más viejo que esto se considera huérfano (worker muerto). */
  lockTimeoutMs?: number;
  now?: Date;
  /**
   * V1-P0 (H1) · se invoca con los trabajos que ESTE claim ha aparcado (`needs_review`) para que el
   * llamador cierre su torneo (`onExhausted`) de inmediato, sin esperar al rescate periódico.
   */
  onParked?: (parked: JobRow[]) => Promise<void> | void;
}

/**
 * Reclama el siguiente trabajo elegible. Bloqueo distribuido real: la subconsulta
 * usa FOR UPDATE SKIP LOCKED, de modo que dos claims concurrentes sobre la misma
 * fila son imposibles (el segundo la salta o ve el nuevo estado `running`).
 */
export async function claimJob(db: Knex, opts: ClaimOptions): Promise<JobRow | null> {
  const lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const now = opts.now ?? new Date();
  const kinds = opts.kinds ?? JOB_KINDS;
  const staleBefore = new Date(now.getTime() - lockTimeoutMs);
  // V1-P0 · un `running` huérfano que YA agotó `max_attempts` NO se re-reclama: en la MISMA sentencia
  // (PARK_EXHAUSTED_CTES) pasa a `needs_review` y su batalla a `failed` antes de elegir trabajo. El
  // mismo límite está además en el WHERE del claim, de modo que ni una carrera lo deja reclamable.
  const rows = await db.raw(
    `
    ${PARK_EXHAUSTED_CTES},
    claimed AS (
    UPDATE jobs SET
      status = 'running',
      locked_by = :workerId,
      locked_at = :now,
      attempts = attempts + 1,
      updated_at = :now
    WHERE id = (
      SELECT id FROM jobs
      WHERE kind = ANY(:kinds)
        -- Manda la hora del SERVIDOR. Un reloj dado a proposito (los simulados
        -- de los tests) cuenta si va por delante; el de este proceso, no: si
        -- fuera adelantado reclamaria una y otra vez lo que aun no toca.
        AND run_after <= GREATEST(CAST(:givenNow AS timestamptz), now())
        AND (
          status = 'queued'
          OR (status = 'running' AND locked_at < :staleBefore AND attempts < max_attempts)
        )
        -- V1 ADM-6 · en modo mantenimiento (restauración en curso) no se reclama NADA, en la MISMA sentencia.
        -- V1 ADM-7 · un mantenimiento manual CADUCADO ya no cuenta (caduca solo, aunque nadie lo haya cerrado).
        AND NOT EXISTS (SELECT 1 FROM maintenance_state m WHERE m.active AND (m.expires_at IS NULL OR m.expires_at > now()))
        -- W-11 · con la captura de bandera deshabilitada sus batallas esperan en la cola (ctf-gate.ts).
        AND (${CTF_ENABLED_SQL} OR NOT ${CTF_JOB_SQL})
      ORDER BY created_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *
    )
    SELECT 'claimed' AS _src, c.* FROM claimed c
    UNION ALL
    SELECT 'parked' AS _src, p.* FROM parked p
    `,
    {
      workerId: opts.workerId,
      now,
      givenNow: opts.now ?? null,
      kinds,
      staleBefore,
      parkMsg: PARK_MESSAGE,
      parkReason: EXHAUSTED_ORPHAN_REASON,
      ctfDefault: ctfDefault(),
    },
  );
  const all = (rows.rows ?? []) as (JobRow & { _src?: string })[];
  const strip = ({ _src, ...j }: JobRow & { _src?: string }): JobRow => (void _src, j as JobRow);
  const parked = all.filter((r) => r._src === "parked").map(strip);
  const job = all.filter((r) => r._src !== "parked").map(strip)[0] ?? null;
  // H1/H2 · los aparcados por ESTE claim se cuentan y se notifican (cierre inmediato del torneo).
  if (parked.length) {
    workerMetrics.inc("jobs_parked_total", parked.length);
    try {
      await opts.onParked?.(parked);
    } catch (err) {
      // Un callback que falla NO puede perder el trabajo YA reclamado en este mismo claim (R329-05).
      console.error(
        JSON.stringify({
          level: "error",
          service: "tournament-worker",
          msg: "on_parked_error",
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
  if (job && job.attempts > 1) workerMetrics.inc("job_retries_total");
  return job;
}

/** Motivo que queda en `jobs.last_error` / `audit_log` cuando se agotan los intentos de un huérfano. */
export const EXHAUSTED_ORPHAN_REASON = "intentos agotados con el lease vencido (worker caído o reiniciado en bucle)";

/**
 * Marca la batalla como `failed` por infraestructura SI sigue siendo una batalla sin dueño vivo
 * (`scheduled`, o `running` con el lease vencido o ausente). Idempotente: sobre una batalla ya
 * terminada, o con lease vivo de otro titular, no escribe nada. Devuelve true si la cerró.
 * Escribe un `audit_log` (sólo inserción) con el motivo; NO inventa resultado deportivo.
 */
export async function failBattleInfrastructure(
  trx: Knex | Knex.Transaction,
  battleId: string,
  reason: string,
  action = "worker.battle_failed_infrastructure",
): Promise<boolean> {
  const res = await trx.raw(
    `
    UPDATE battles SET
      status = 'failed',
      failure_kind = 'infrastructure',
      claimed_by = NULL,
      lease_expires_at = NULL
    WHERE id = :battleId
      AND (
        status = 'scheduled'
        OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < now()))
      )
    RETURNING id, run_attempts
    `,
    { battleId },
  );
  const row = res.rows?.[0] as { id: string; run_attempts: number } | undefined;
  if (!row) return false;
  await trx("audit_log").insert({
    action,
    target: `battle:${battleId}`,
    detail: JSON.stringify({ reason, failureKind: "infrastructure", runAttempts: row.run_attempts }),
  });
  return true;
}

const PARK_MESSAGE = `[worker_died] ${EXHAUSTED_ORPHAN_REASON}`;

/**
 * Fragmento SQL ÚNICO (compartido por `claimJob` y `parkExhaustedStaleJobs`, sin lógica duplicada):
 * los trabajos `running` con el lock vencido que YA agotaron `max_attempts` pasan a `needs_review`;
 * si son `run_battle`, su batalla (sin dueño vivo) pasa a `failed`/infraestructura; y ambos dejan
 * rastro en `audit_log`. Una sola sentencia ⇒ atómico, idempotente (la 2.ª pasada no encuentra
 * nada) y sin transacción explícita (los tests con una BD simulada siguen contando UN claim).
 * Binds: kinds, staleBefore, now, parkMsg, parkReason.
 */
const PARK_EXHAUSTED_CTES = `
  WITH parked AS (
    UPDATE jobs SET
      status = 'needs_review',
      locked_by = NULL,
      locked_at = NULL,
      last_error = :parkMsg,
      error_class = 'infrastructure',
      updated_at = :now
    WHERE id IN (
      SELECT id FROM jobs
      WHERE kind = ANY(:kinds)
        AND status = 'running'
        AND locked_at < :staleBefore
        AND attempts >= max_attempts
      ORDER BY created_at, id
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *
  ),
  failed_battles AS (
    UPDATE battles b SET
      status = 'failed',
      failure_kind = 'infrastructure',
      claimed_by = NULL,
      lease_expires_at = NULL
    FROM parked p
    WHERE p.kind = 'run_battle'
      -- Comparacion como TEXTO, sin CAST a uuid no hay orden de evaluacion que pueda hacer fallar la
      -- sentencia entera por un payload mal formado (R329-04).
      AND CAST(b.id AS text) = (p.payload->>'battleId')
      AND (
        b.status = 'scheduled'
        OR (b.status = 'running' AND (b.lease_expires_at IS NULL OR b.lease_expires_at < now()))
      )
    RETURNING b.id, b.run_attempts
  ),
  audit_jobs AS (
    INSERT INTO audit_log (action, target, detail)
    SELECT 'worker.job_exhausted', 'job:' || p.id,
           jsonb_build_object('kind', p.kind, 'attempts', p.attempts, 'maxAttempts', p.max_attempts,
                              'reason', CAST(:parkReason AS text))
    FROM parked p
  ),
  audit_battles AS (
    INSERT INTO audit_log (action, target, detail)
    SELECT 'worker.battle_failed_infrastructure', 'battle:' || f.id,
           jsonb_build_object('reason', CAST(:parkReason AS text), 'failureKind', 'infrastructure',
                              'runAttempts', f.run_attempts)
    FROM failed_battles f
  )
`;

/**
 * Barrido de la cola: aparca los huérfanos con intentos agotados (ver PARK_EXHAUSTED_CTES).
 * Reutilizable por rutas admin de reintento/cancelación y por el barrido periódico. Devuelve los
 * trabajos aparcados (con su fila ya actualizada) para que el llamador cierre el torneo.
 */
export async function parkExhaustedStaleJobs(
  db: Knex,
  opts: { kinds?: JobKind[]; lockTimeoutMs?: number; now?: Date } = {},
): Promise<JobRow[]> {
  const now = opts.now ?? new Date();
  const staleBefore = new Date(now.getTime() - (opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS));
  const res = await db.raw(`${PARK_EXHAUSTED_CTES} SELECT * FROM parked`, {
    kinds: opts.kinds ?? JOB_KINDS,
    staleBefore,
    now,
    parkMsg: PARK_MESSAGE,
    parkReason: EXHAUSTED_ORPHAN_REASON,
  });
  const parked = res.rows as JobRow[];
  if (parked.length) workerMetrics.inc("jobs_parked_total", parked.length);
  return parked;
}

/**
 * V1 ADM-4 · TESTIGO DE TITULARIDAD del trabajo. `claimJob` deja `status='running'`, `locked_by` y un `attempts`
 * recién incrementado: esa pareja identifica ESTA entrega. Toda escritura del final del trabajo va condicionada a
 * que la fila siga siendo de esa entrega; si un administrador la canceló o descartó, o el barrido la reencoló y otro
 * worker la reclamó, la escritura tardía del titular antiguo no casa y NO pisa nada (antes un UPDATE por `id`
 * devolvía a `queued` un trabajo cancelado y lo hacía ejecutar de nuevo).
 */
export interface JobFence {
  lockedBy: string | null;
  attempts: number;
}

export function fenceOf(job: Pick<JobRow, "locked_by" | "attempts">): JobFence | undefined {
  return job.locked_by ? { lockedBy: job.locked_by, attempts: job.attempts } : undefined;
}

/** Dentro de `ms`, según el reloj de la BASE. */
const dbClock = (db: Knex, ms: number): Knex.Raw => db.raw("clock_timestamp() + (? * interval '1 millisecond')", [ms]);

function fenced(q: Knex.QueryBuilder, fence: JobFence | undefined): Knex.QueryBuilder {
  if (!fence) return q;
  return q.where({ status: "running", locked_by: fence.lockedBy, attempts: fence.attempts });
}

/**
 * El trabajo terminó bien (o con derrota deportiva ya registrada en la batalla). Devuelve false si el testigo
 * (`opts.fence`) ya no casa: otra parte se quedó con el trabajo y no se escribe nada.
 */
export async function completeJob(
  db: Knex,
  jobId: string,
  opts: { sportingFailure?: FailureCode; fence?: JobFence } = {},
): Promise<boolean> {
  const n = await fenced(db("jobs").where({ id: jobId }), opts.fence).update({
    status: "done",
    locked_by: null,
    locked_at: null,
    error_class: opts.sportingFailure ? "sporting" : null,
    last_error: opts.sportingFailure ?? null,
    updated_at: db.fn.now(),
  });
  return n === 1;
}

export interface FailResult {
  /** true si el trabajo agotó los reintentos y quedó en revisión manual. */
  parked: boolean;
  /** V1 ADM-4 · true si el testigo ya no casaba: el trabajo es de otro (cancelado, descartado, reentregado). */
  fenced?: boolean;
}

/** Clave del payload donde se acumulan los fallos de infraestructura por clase. */
export const FAILURE_COUNTS_KEY = "_failureCounts";

/** Fallos de infraestructura ya sufridos por el trabajo, por código. */
export function failureCountsOf(job: Pick<JobRow, "payload">): Record<string, number> {
  const raw = (job.payload as Record<string, unknown> | undefined)?.[FAILURE_COUNTS_KEY];
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = Math.floor(v);
  }
  return out;
}

/**
 * Fallo de INFRAESTRUCTURA (19.2): reintenta con backoff hasta max_attempts;
 * agotados, el trabajo queda en `needs_review` para revisión manual.
 */
export async function failJobInfrastructure(
  db: Knex,
  job: JobRow,
  code: FailureCode,
  message: string,
  opts: { backoffMs?: number; now?: Date; retryOverrides?: RetryOverrides } = {},
): Promise<FailResult> {
  if (classifyFailure(code) === "sporting") {
    throw new Error(
      `failJobInfrastructure llamado con código deportivo '${code}': una derrota deportiva no se reintenta`,
    );
  }
  const now = opts.now ?? new Date();
  // V1 ADM-2 · el tope de la clase puede venir de `worker.retry.*` (en caliente: se lee en cada fallo).
  const policy = retryPolicyFor(code, opts.retryOverrides);
  // Fallos ya sufridos POR CLASE (persistidos en el payload del trabajo, sin migración):
  // un fallo de otra clase no gasta el reintento de ésta. Esto es el contador tras sumar
  // el fallo actual.
  const counts = failureCountsOf(job);
  const classFailures = (counts[code] ?? 0) + 1;
  let parked: boolean;
  if (policy.maxFailures === undefined) {
    parked = job.attempts >= job.max_attempts;
  } else if (policy.overridesJobMax) {
    parked = classFailures >= policy.maxFailures;
  } else {
    parked = classFailures >= policy.maxFailures || job.attempts >= job.max_attempts;
  }
  const backoffMs = opts.backoffMs ?? policy.backoffMs(hasOwnRetryPolicy(code) ? classFailures : job.attempts);
  const n = await fenced(db("jobs").where({ id: job.id }), fenceOf(job)).update({
    status: parked ? "needs_review" : "queued",
    locked_by: null,
    locked_at: null,
    // Con la hora de la BASE, que es la que mira `claimJob`: un reloj adelantado no alarga la espera.
    run_after: dbClock(db, parked ? 0 : backoffMs),
    last_error: `[${code}] ${message}`,
    error_class: "infrastructure",
    payload: JSON.stringify({ ...job.payload, [FAILURE_COUNTS_KEY]: { ...counts, [code]: classFailures } }),
    updated_at: now,
  });
  if (n !== 1) return { parked: false, fenced: true };
  return { parked };
}

/**
 * v1x:D · Al trabajo aún no le toca: vuelve a la cola sin contar como intento. La espera se suma a la hora de la BASE,
 * la misma con la que se calculó: un proceso con el reloj torcido no retrasa ni adelanta a los demás.
 */
export async function deferJob(db: Knex, job: JobRow, waitMs: number, now: Date = new Date()): Promise<boolean> {
  const n = await fenced(db("jobs").where({ id: job.id }), fenceOf(job)).update({
    status: "queued",
    locked_by: null,
    locked_at: null,
    attempts: Math.max(0, job.attempts - 1),
    run_after: dbClock(db, waitMs),
    updated_at: now,
  });
  return n === 1;
}

/**
 * Fallo NO clasificado (bug del propio worker): ni deportivo ni de
 * infraestructura conocida. El 19.2 solo autoriza reintentos ante fallos de
 * infraestructura, así que va directo a revisión manual sin reintentos.
 */
export async function failJobUnclassified(db: Knex, job: JobRow, message: string): Promise<boolean> {
  const n = await fenced(db("jobs").where({ id: job.id }), fenceOf(job)).update({
    status: "needs_review",
    locked_by: null,
    locked_at: null,
    last_error: `[unclassified] ${message}`,
    error_class: null,
    updated_at: db.fn.now(),
  });
  return n === 1;
}
