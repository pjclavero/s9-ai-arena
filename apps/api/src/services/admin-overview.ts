/**
 * V1 ADM-8 · Administración → Estado del sistema (sólo admin, SÓLO LECTURA).
 *
 * Reúne en UNA respuesta lo que el único administrador necesita para saber si la plataforma está sana y qué tiene que
 * resolver, sin consola ni SQL (D-OP-44):
 *  - servicios que la API puede observar SIN privilegios nuevos: BD, cola (`jobs`), worker (latido en BD, 033),
 *    worker de builds (latido en BD, 036, y sus trabajos `bot_build`),
 *    replay-service (`/healthz` por la red interna que la API ya usa), janitor de replays (`replay_janitor_state`),
 *    streamer (su API de control, la misma de Administración → Streaming) y backup (estado que publica su ejecutor
 *    en la BD, si está integrado ADM-6);
 *  - versión desplegada (identidad de build ADR-016 de la API y del worker) y migraciones aplicadas;
 *  - cola: `needs_review` pendientes (y nuevos en 24 h), batallas atascadas, atraso de la cola;
 *  - almacenamiento: uso LÓGICO de replays frente a su cuota (la misma suma de la BD que aplica el worker) y papelera;
 *  - torneos atascados; administradores activos sin 2FA;
 *  - AVISOS ACCIONABLES, cada uno con la pantalla que lo resuelve.
 *
 * Contrato de robustez: NUNCA lanza. Cada sonda va con plazo y aislada; si una falla o no responde, su bloque sale
 * como `unknown`/`down` y el resto se sirve igual (sin 500). Con la BD caída se devuelve lo que no depende de ella.
 *
 * Contrato de privacidad: la respuesta sólo lleva estados de una lista cerrada, recuentos, fechas ISO, identificadores
 * y nombres de torneos, y commits de build. NUNCA URLs internas, rutas de disco, nombres de host, el `owner` del
 * janitor (lleva hostname y pid), mensajes de error crudos, ni nada del cuerpo de `/healthz` o `/status` fuera de
 * campos enumerados. Los fallos se describen con códigos fijos (`timeout`, `unreachable`, `http_503`…).
 */
import { twoFactorOn } from "./two-factor.js";
import type { Db } from "../db/connection.js";
import { MIGRATIONS } from "../db/migrations.js";
import { CTF_ENABLED_SQL, CTF_JOB_SQL, ctfDefault } from "../../../tournament-worker/src/ctf-gate.js";
import { readBuildInfo } from "../../../../packages/build-info/index.js";
import { SYSTEM_SETTINGS_REGISTRY, type SettingsRegistry } from "../../../../packages/system-settings/registry.js";
import {
  BUILD_WORKER_HEARTBEAT_NAME,
  SERVICE_HEARTBEAT_NAME,
  type HeartbeatService,
} from "../../../tournament-worker/src/service-heartbeat.js";
import { getJanitorStatus } from "../replay-cleanup.js";
import { getReplayStorageUsage, type ReplayAdminDeps } from "../replay-admin.js";
import type { StreamerClient } from "./streamer-client.js";

// ------------------------------------------------------------------------------------------------ umbrales

/** Igual que el healthcheck del Compose (mtime de /tmp/heartbeat < 120 s). */
export const WORKER_HEARTBEAT_STALE_S = 120;
/** «Nuevo» `needs_review`: entró en revisión en las últimas 24 h. */
export const NEEDS_REVIEW_NEW_WINDOW_H = 24;
/** Mismo plazo que la alerta `BackupTooOld` de alerts.yml. */
export const BACKUP_STALE_H = 26;
/** Ejecutor del backup sin latir (mismo plazo que ADM-6, EXECUTOR_STALE_MS). */
export const BACKUP_EXECUTOR_STALE_S = 120;
/** Mismos umbrales que `ReplayQuotaNearFull` / `ReplayQuotaCritical`. */
export const QUOTA_WARN_RATIO = 0.8;
export const QUOTA_CRIT_RATIO = 0.9;
/** «Papelera llena»: lo que hay en la papelera ocupa al menos el 10 % de la cuota (sigue contando en ella). */
export const TRASH_FULL_RATIO = 0.1;
/** Un trabajo listo que nadie toma en 10 min: la cola no se consume. */
export const QUEUE_STALL_S = 600;
/**
 * Plazo de un build: pasado éste, su bloqueo vence y otro worker puede tomarlo (`DEFAULT_LOCK_TIMEOUT_MS` de
 * `apps/bot-manager/src/build-worker.ts`; `admin-web-lote-c.test.ts` comprueba que coinciden).
 */
export const BUILD_LOCK_S = 600;
/** Plazo por sonda HTTP (replay-service, streamer): el panel nunca espera más que esto por un servicio. */
export const PROBE_TIMEOUT_MS = 2500;
/**
 * R361 P2-1 · Plazos que impone la PROPIA BD (`SET LOCAL`): una consulta del panel que espera un cerrojo o tarda
 * demasiado MUERE en PostgreSQL y devuelve su conexión al pool. Un `Promise.race` sólo dejaba de esperarla: con una
 * tabla bloqueada, cada panel retenía conexiones y unos pocos agotaban el pool de la API (8).
 */
export const DB_STATEMENT_TIMEOUT_MS = 1500;
export const DB_LOCK_TIMEOUT_MS = 500;
/** Plazo total de la parte de BD (incluye esperar una conexión libre del pool). */
export const DB_SECTION_DEADLINE_MS = 12_000;
/** R361 P2-1 · Caché corta del panel: varios administradores o pestañas no multiplican la carga. */
export const OVERVIEW_CACHE_MS = 5000;

// ------------------------------------------------------------------------------------------------ tipos

export type CheckState = "ok" | "degraded" | "down" | "unknown" | "not_configured";
export type Severity = "critical" | "warning";

export interface ServiceCheck {
  id:
    | "database"
    | "queue"
    | "worker"
    | "build-worker"
    | "replay-service"
    | "replay-janitor"
    | "storage"
    | "streamer"
    | "backup";
  label: string;
  state: CheckState;
  /** Código fijo, nunca un mensaje crudo. */
  reason: string | null;
  /** Fecha de la última señal (latido, copia…), si la hay. */
  lastSeenAt: string | null;
}

export interface OverviewAlert {
  id:
    | "database_down"
    | "needs_review"
    | "battles_stuck"
    | "tournaments_stuck"
    | "backup_failed"
    | "backup_stale"
    | "replay_quota"
    | "disk_low"
    | "worker_no_heartbeat"
    | "build_worker_no_heartbeat"
    | "build_worker_not_consuming"
    | "janitor_off_trash_full"
    | "admin_no_2fa";
  severity: Severity;
  title: string;
  message: string;
  /** Pantalla de la web que lo resuelve (ruta hash). */
  href: string;
  action: string;
}

/** Estado de la última copia tal y como lo publica el ejecutor del backup (o null si no es observable). */
export interface BackupSnapshot {
  executorHeartbeatAt: Date | null;
  exitCode: number | null;
  outcome: string | null;
  finishedAt: string | null;
  lastSuccessAt: string | null;
}

export interface AdminOverviewDeps {
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  registry?: SettingsRegistry;
  /** Plazo de las sondas HTTP. */
  timeoutMs?: number;
  /** `statement_timeout` y `lock_timeout` de las consultas del panel (enteros, ms). */
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /** Plazo total de la parte de BD. */
  dbDeadlineMs?: number;
  /** Raíz del volumen de replays (sólo tests; por defecto la de ADM-5: REPLAYS_DIR o /data/replays). */
  replaysDir?: string;
  /** Vigencia de la caché de `overviewCache` (0 = sin caché; el cálculo en vuelo se comparte igual). */
  cacheMs?: number;
  streamer?: StreamerClient;
  /** `/healthz` del replay-service: true = responde `status: ok`. Por defecto, por REPLAY_SERVICE_URL. */
  replayServiceHealth?: () => Promise<ReplayHealth>;
  /** Estado de la última copia. Por defecto, la tabla del ejecutor de ADM-6 si existe (ver `readBackupSnapshot`). */
  backupSnapshot?: (db: Db) => Promise<BackupSnapshot | null>;
}

export type ReplayHealth = { state: "ok" | "degraded" | "down" | "not_configured"; reason: string | null };

// ------------------------------------------------------------------------------------------------ utilidades

class ProbeTimeout extends Error {}

/** Ejecuta una sonda con plazo; nunca rechaza: devuelve `{ ok:false, reason }` con un código fijo. */
export type Probe<T> = { ok: true; value: T; reason: null } | { ok: false; value: null; reason: string };

export async function probe<T>(fn: () => Promise<T>, timeoutMs: number): Promise<Probe<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      fn(),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new ProbeTimeout()), timeoutMs);
      }),
    ]);
    return { ok: true, value, reason: null };
  } catch (e) {
    return { ok: false, value: null, reason: e instanceof ProbeTimeout ? "timeout" : "error" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const iso = (v: unknown): string | null => {
  if (v === null || v === undefined || v === "") return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};
const n = (v: unknown): number => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
/** Commit de build publicable: el mismo formato que el CHECK de la 033; lo demás, null. */
export const safeCommit = (v: unknown): string | null =>
  typeof v === "string" && /^[0-9a-zA-Z._-]{1,64}$/.test(v) && v !== "unknown" ? v : null;
/** Palabra de estado de una lista abierta (streamer, desenlace del backup): sólo `[a-z_]`, acotada. */
const safeWord = (v: unknown): string | null =>
  typeof v === "string" && /^[a-zA-Z_]{1,32}$/.test(v) ? v.toLowerCase() : null;
export const ageSeconds = (at: string | null, now: Date): number | null =>
  at === null ? null : Math.max(0, Math.round((now.getTime() - new Date(at).getTime()) / 1000));

// ------------------------------------------------------------------------------------------------ sondas por defecto

/** `/healthz` del replay-service por la URL interna que la API ya tiene (REPLAY_SERVICE_URL); no reenvía el cuerpo. */
export function replayHealthFromEnv(env: NodeJS.ProcessEnv, timeoutMs: number): () => Promise<ReplayHealth> {
  return async () => {
    const base = env.REPLAY_SERVICE_URL;
    if (!base) return { state: "not_configured", reason: null };
    let res: Response;
    try {
      res = await fetch(`${base.replace(/\/+$/, "")}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      return { state: "down", reason: "unreachable" };
    }
    if (!res.ok) return { state: "down", reason: `http_${res.status}` };
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      return { state: "degraded", reason: "bad_response" };
    }
    if (body.status !== "ok") return { state: "degraded", reason: "not_ok" };
    // El janitor sin BD lo dice el propio servicio: degradado, no caído.
    if (body.janitor === "unavailable") return { state: "degraded", reason: "janitor_unavailable" };
    return { state: "ok", reason: null };
  };
}

/**
 * PUNTO DE INTEGRACIÓN con ADM-6 (#359): su ejecutor publica el estado del backup en `backup_executor_state`
 * (migración 031). Si la tabla no existe (ADM-6 sin integrar), el backup NO es observable desde la API (sus métricas
 * van al textfile collector y su healthcheck vive en su contenedor) ⇒ null ⇒ `unknown`. Sólo se leen campos tipados.
 */
export async function readBackupSnapshot(db: Db): Promise<BackupSnapshot | null> {
  const reg = (await db.raw(`SELECT to_regclass('public.backup_executor_state') AS t`)) as { rows: { t: unknown }[] };
  if (!reg.rows[0]?.t) return null;
  const row = (await db("backup_executor_state").orderBy("heartbeat_at", "desc").first("heartbeat_at", "last_run")) as
    { heartbeat_at: Date | null; last_run: Record<string, unknown> | null } | undefined;
  if (!row) return { executorHeartbeatAt: null, exitCode: null, outcome: null, finishedAt: null, lastSuccessAt: null };
  const lr = (row.last_run ?? {}) as Record<string, unknown>;
  return {
    executorHeartbeatAt: row.heartbeat_at,
    exitCode: typeof lr.exitCode === "number" && Number.isInteger(lr.exitCode) ? lr.exitCode : null,
    outcome: safeWord(lr.outcome),
    finishedAt: iso(lr.finishedAt),
    lastSuccessAt: iso(lr.lastSuccessAt),
  };
}

// ------------------------------------------------------------------------------------------------ bloques

export async function migrationsBlock(db: Db) {
  const rows = (await db("knex_migrations").select("name")) as { name: string }[];
  const applied = new Set(rows.map((r) => r.name));
  const known = MIGRATIONS.map((m) => m.name);
  const appliedKnown = known.filter((x) => applied.has(x));
  return {
    applied: appliedKnown.length,
    expected: known.length,
    latest: appliedKnown[appliedKnown.length - 1] ?? null,
    pending: known.filter((x) => !applied.has(x)),
    // Aplicadas en la BD que esta versión de la API no conoce (BD más nueva que el código: vuelta atrás a medias).
    unknown: [...applied].filter((x) => !known.includes(x) && /^\d{3}_[a-z0-9_]+$/.test(x)).sort(),
  };
}

const STUCK_BATTLES_SQL = `
  FROM battles b
  LEFT JOIN jobs j ON j.dedupe_key = 'run_battle:' || b.id::text
 WHERE b.status IN ('scheduled', 'running')
   AND NOT (b.status = 'running' AND b.claimed_by IS NOT NULL AND b.lease_expires_at >= now())
   AND (j.id IS NULL OR j.status NOT IN ('queued', 'running'))`;

/**
 * W-11 · Trabajos en cola RETENIDOS a propósito (captura de bandera deshabilitada): el worker no los reclama, así que no
 * cuentan como «cola sin consumir». Van dentro de `queued` y, aparte, en `heldByMode`. La MISMA condición del claim.
 */
const HELD_JOB_SQL = `(NOT ${CTF_ENABLED_SQL} AND ${CTF_JOB_SQL})`;

async function queueBlock(db: Db, env: NodeJS.ProcessEnv) {
  const q = (await db.raw(
    `SELECT
       count(*) FILTER (WHERE status = 'needs_review')::int AS needs_review,
       count(*) FILTER (WHERE status = 'needs_review' AND updated_at >= now() - interval '${NEEDS_REVIEW_NEW_WINDOW_H} hours')::int AS needs_review_new,
       count(*) FILTER (WHERE status = 'queued')::int AS queued,
       count(*) FILTER (WHERE status = 'running')::int AS running,
       EXTRACT(EPOCH FROM now() - min(run_after) FILTER (WHERE status = 'queued' AND run_after <= now()
         AND NOT ${HELD_JOB_SQL}))::int AS oldest_ready_s,
       count(*) FILTER (WHERE status = 'queued' AND ${HELD_JOB_SQL})::int AS held_by_mode
     FROM jobs`,
    { ctfDefault: ctfDefault(env) },
  )) as { rows: Record<string, unknown>[] };
  const b = (await db.raw(
    `SELECT count(*)::int AS stuck,
            count(*) FILTER (WHERE b.status = 'running')::int AS lease_expired
     ${STUCK_BATTLES_SQL}`,
  )) as { rows: Record<string, unknown>[] };
  const r = q.rows[0] ?? {};
  return {
    needsReview: n(r.needs_review),
    needsReviewNew24h: n(r.needs_review_new),
    queued: n(r.queued),
    running: n(r.running),
    heldByMode: n(r.held_by_mode),
    oldestReadySeconds: r.oldest_ready_s === null || r.oldest_ready_s === undefined ? null : n(r.oldest_ready_s),
    stuckBattles: n(b.rows[0]?.stuck),
    leaseExpiredBattles: n(b.rows[0]?.lease_expired),
  };
}

async function tournamentsBlock(db: Db) {
  const rows = (await db.raw(
    `WITH stuck AS (SELECT b.tournament_id AS tid, count(*)::int AS c ${STUCK_BATTLES_SQL} AND b.tournament_id IS NOT NULL
                     GROUP BY b.tournament_id),
          ready AS (SELECT m.tournament_id AS tid, count(*)::int AS c FROM matches m
                     WHERE m.state NOT IN ('finished', 'failed')
                       AND EXISTS (SELECT 1 FROM battles x WHERE x.match_id = m.id)
                       AND NOT EXISTS (SELECT 1 FROM battles x WHERE x.match_id = m.id AND x.status NOT IN ('finished', 'failed'))
                     GROUP BY m.tournament_id)
     SELECT t.id, t.name, COALESCE(s.c, 0) AS stuck_battles, COALESCE(r.c, 0) AS ready_matches
       FROM tournaments t
       LEFT JOIN stuck s ON s.tid = t.id
       LEFT JOIN ready r ON r.tid = t.id
      WHERE t.state = 'running' AND (s.c IS NOT NULL OR r.c IS NOT NULL)
      ORDER BY t.created_at, t.id
      LIMIT 21`,
  )) as { rows: { id: string; name: string; stuck_battles: number; ready_matches: number }[] };
  const running = (await db("tournaments").where({ state: "running" }).count<{ c: string }[]>({ c: "*" }).first()) as
    { c: string } | undefined;
  return {
    running: n(running?.c),
    stuck: rows.rows.slice(0, 20).map((t) => ({
      id: t.id,
      name: String(t.name).slice(0, 120),
      stuckBattles: n(t.stuck_battles),
      matchesReadyToClose: n(t.ready_matches),
    })),
    stuckTruncated: rows.rows.length > 20,
  };
}

/** Reserva física «cerca»: el disponible baja de 1,5 × la reserva mínima (mismo umbral que `ReplayFreeSpaceLow`). */
export const RESERVE_WARN_FACTOR = 1.5;

/**
 * Almacenamiento de replays con la MISMA medida que la pantalla Replays (ADM-5, #357, `getReplayStorageUsage`): uso
 * lógico de la BD frente a la cuota y espacio FÍSICO del volumen (statfs, montado en sólo lectura en la API) frente a
 * la reserva mínima. Corre dentro de la transacción del panel (sus consultas llevan el `statement_timeout`) y con
 * plazo propio (`timeoutMs`): si statfs o la BD no responden, el bloque sale como desconocido (servicio degradado).
 * Sólo se publican números y estados: ni la ruta del volumen ni los replays más grandes.
 */
async function storageBlock(db: Db, deps: ReplayAdminDeps, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const u = await Promise.race([
    getReplayStorageUsage(db, deps),
    new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new ProbeTimeout()), timeoutMs);
    }),
  ]).finally(() => timer && clearTimeout(timer));
  const quota = u.quota.maxBytes;
  const used = n(u.usedBytes);
  const ratio = quota && quota > 0 ? used / quota : null;
  const fs = u.filesystem;
  const minFree = u.reserve.minFreeBytes;
  return {
    replays: {
      usedBytes: used,
      quotaBytes: quota,
      ratio: ratio === null ? null : Math.round(ratio * 1000) / 1000,
      state: (ratio === null
        ? "unknown"
        : ratio > QUOTA_CRIT_RATIO
          ? "critical"
          : ratio > QUOTA_WARN_RATIO
            ? "warning"
            : "ok") as "ok" | "warning" | "critical" | "unknown",
    },
    trash: { count: n(u.byState.trashed.count), bytes: n(u.byState.trashed.bytes) },
    physical: fs
      ? {
          state: (minFree === null
            ? "unknown"
            : fs.availableBytes < minFree
              ? "critical"
              : fs.availableBytes < RESERVE_WARN_FACTOR * minFree
                ? "warning"
                : "ok") as "ok" | "warning" | "critical" | "unknown",
          totalBytes: n(fs.totalBytes),
          availableBytes: n(fs.availableBytes),
          minFreeBytes: minFree,
          reason: null as string | null,
        }
      : {
          state: "unknown" as const,
          totalBytes: null as number | null,
          availableBytes: null as number | null,
          minFreeBytes: minFree,
          // Código fijo, nunca la ruta: el volumen no está montado en la API o statfs falló.
          reason: "volume_unavailable" as string | null,
        },
  };
}

/** Trabajos `bot_build`: los que esperan, el que está en curso dentro de su plazo y los que se pasaron de él. */
async function buildQueueBlock(db: Db) {
  const r = (await db.raw(
    `SELECT
       count(*) FILTER (WHERE status = 'queued')::int AS queued,
       count(*) FILTER (WHERE status = 'running' AND locked_at >= now() - interval '${BUILD_LOCK_S} seconds')::int AS running,
       count(*) FILTER (WHERE status = 'running' AND locked_at < now() - interval '${BUILD_LOCK_S} seconds')::int AS overdue,
       EXTRACT(EPOCH FROM now() - min(locked_at) FILTER (WHERE status = 'running'))::int AS running_s,
       EXTRACT(EPOCH FROM now() - min(run_after) FILTER (WHERE status = 'queued' AND run_after <= now()))::int AS oldest_ready_s,
       EXISTS (SELECT 1 FROM maintenance_state m
                WHERE m.active AND (m.expires_at IS NULL OR m.expires_at > now())) AS maintenance
     FROM jobs WHERE kind = 'bot_build'`,
  )) as { rows: Record<string, unknown>[] };
  const x = r.rows[0] ?? {};
  const secs = (v: unknown) => (v === null || v === undefined ? null : Math.max(0, n(v)));
  return {
    queued: n(x.queued),
    running: n(x.running),
    overdue: n(x.overdue),
    runningSeconds: secs(x.running_s),
    oldestReadySeconds: secs(x.oldest_ready_s),
    maintenance: x.maintenance === true,
  };
}

async function adminsBlock(db: Db) {
  const r = (await db.raw(
    `SELECT count(DISTINCT u.id)::int AS active,
            count(DISTINCT u.id) FILTER (WHERE u.totp_secret IS NULL)::int AS without_2fa
       FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.role = 'admin'
      WHERE u.status = 'active'`,
  )) as { rows: Record<string, unknown>[] };
  return {
    active: n(r.rows[0]?.active),
    withoutTwoFactor: n(r.rows[0]?.without_2fa),
    twoFactorOn: await twoFactorOn(db),
  };
}

/**
 * Latido de un worker (033; el de builds, desde la 036). El del tournament-worker lo usa también `GET /system/status`
 * (misma fuente, sin duplicar).
 */
export async function workerBeat(db: Db, service: HeartbeatService = SERVICE_HEARTBEAT_NAME) {
  const reg = (await db.raw(`SELECT to_regclass('public.service_heartbeats') AS t`)) as { rows: { t: unknown }[] };
  if (!reg.rows[0]?.t) return { table: false as const, beatAt: null, startedAt: null, commit: null };
  const row = (await db("service_heartbeats").where({ service }).first()) as
    { beat_at: Date; started_at: Date; build_commit: string | null } | undefined;
  return {
    table: true as const,
    beatAt: iso(row?.beat_at),
    startedAt: iso(row?.started_at),
    commit: safeCommit(row?.build_commit),
  };
}

// ------------------------------------------------------------------------------------------------ parte de BD

const pgCode = (e: unknown) => (e as { code?: unknown } | null)?.code;
/** 57014 = statement_timeout; 55P03 = lock_timeout (lock_not_available). */
const reasonOfDbError = (e: unknown) => (pgCode(e) === "57014" || pgCode(e) === "55P03" ? "timeout" : "error");
const msInt = (v: number) => Math.max(1, Math.min(60_000, Math.floor(Number(v) || 1)));

export async function dbBlock<T>(trx: Db, fn: (t: Db) => Promise<T>): Promise<Probe<T>> {
  try {
    // Transacción anidada = SAVEPOINT: si el bloque cae por plazo, se revierte SÓLO él y los demás siguen.
    const value = await trx.transaction(async (sp) => fn(sp as unknown as Db));
    return { ok: true, value, reason: null };
  } catch (e) {
    return { ok: false, value: null, reason: reasonOfDbError(e) };
  }
}

/** Transacción de sólo lectura con los plazos impuestos por la propia BD. */
export function readOnlySection<T>(
  db: Db,
  o: { statementTimeoutMs: number; lockTimeoutMs: number },
  fn: (t: Db) => Promise<T>,
): Promise<T> {
  return db.transaction(
    async (trx) => {
      const t = trx as unknown as Db;
      // SET no admite parámetros enlazados: enteros saneados, nunca texto externo.
      await t.raw(`SET LOCAL statement_timeout = ${msInt(o.statementTimeoutMs)}`);
      await t.raw(`SET LOCAL lock_timeout = ${msInt(o.lockTimeoutMs)}`);
      return fn(t);
    },
    { readOnly: true },
  );
}

interface DbSectionOptions {
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  registry: SettingsRegistry;
  env: NodeJS.ProcessEnv;
  backupFn: (db: Db) => Promise<BackupSnapshot | null>;
  replaysDir?: string;
  storageTimeoutMs: number;
}

async function dbSection(db: Db, o: DbSectionOptions) {
  return readOnlySection(db, o, async (t) => {
    let ping: Probe<true>;
    try {
      await t.raw("SELECT 1");
      ping = { ok: true, value: true, reason: null };
    } catch (e) {
      ping = { ok: false, value: null, reason: reasonOfDbError(e) };
    }
    // En SERIE y en la MISMA conexión: un panel ocupa como mucho una conexión del pool.
    const blocks = {
      mig: await dbBlock(t, (x) => migrationsBlock(x)),
      queue: await dbBlock(t, (x) => queueBlock(x, o.env)),
      tours: await dbBlock(t, (x) => tournamentsBlock(x)),
      storage: await dbBlock(t, (x) =>
        storageBlock(x, { registry: o.registry, env: o.env, replaysDir: o.replaysDir }, o.storageTimeoutMs),
      ),
      admins: await dbBlock(t, (x) => adminsBlock(x)),
      beat: await dbBlock(t, (x) => workerBeat(x)),
      buildBeat: await dbBlock(t, (x) => workerBeat(x, BUILD_WORKER_HEARTBEAT_NAME)),
      buildQueue: await dbBlock(t, (x) => buildQueueBlock(x)),
      janitor: await dbBlock(t, (x) => getJanitorStatus(x, { registry: o.registry, env: o.env })),
      backup: await dbBlock(t, (x) => o.backupFn(x)),
    };
    return { ping, blocks };
  });
}
type DbBlocks = Awaited<ReturnType<typeof dbSection>>["blocks"];

// ------------------------------------------------------------------------------------------------ caché

/**
 * R361 P2-1 · UN solo cálculo en vuelo y caché corta: N paneles a la vez comparten el mismo cálculo (una conexión)
 * y, durante `cacheMs`, la misma respuesta. Una instancia por router (no global): los tests crean la suya.
 */
export function overviewCache(db: Db, deps: AdminOverviewDeps = {}) {
  const cacheMs = deps.cacheMs ?? OVERVIEW_CACHE_MS;
  let inflight: Promise<Awaited<ReturnType<typeof getAdminOverview>>> | null = null;
  let cached: { at: number; value: Awaited<ReturnType<typeof getAdminOverview>> } | null = null;
  return async () => {
    if (cached && Date.now() - cached.at < cacheMs) return cached.value;
    if (!inflight) {
      inflight = getAdminOverview(db, deps)
        .then((value) => {
          cached = { at: Date.now(), value };
          return value;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  };
}

// ------------------------------------------------------------------------------------------------ agregado

export async function getAdminOverview(db: Db, deps: AdminOverviewDeps = {}) {
  const now = (deps.now ?? (() => new Date()))();
  const env = deps.env ?? process.env;
  const registry = deps.registry ?? SYSTEM_SETTINGS_REGISTRY;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const replayHealth = deps.replayServiceHealth ?? replayHealthFromEnv(env, timeoutMs);
  const backupFn = deps.backupSnapshot ?? readBackupSnapshot;

  const streamer = deps.streamer;
  // HTTP en paralelo con la BD; la BD, en UNA conexión y con plazos impuestos por PostgreSQL (R361 P2-1).
  const [dbPart, replay, streamerSt] = await Promise.all([
    probe(
      () =>
        dbSection(db, {
          statementTimeoutMs: deps.statementTimeoutMs ?? DB_STATEMENT_TIMEOUT_MS,
          lockTimeoutMs: deps.lockTimeoutMs ?? DB_LOCK_TIMEOUT_MS,
          registry,
          env,
          backupFn,
          replaysDir: deps.replaysDir,
          storageTimeoutMs: timeoutMs,
        }),
      deps.dbDeadlineMs ?? DB_SECTION_DEADLINE_MS,
    ),
    probe(replayHealth, timeoutMs + 500),
    streamer && streamer.configured
      ? probe(() => streamer.call<Record<string, unknown>>("GET", "/status"), timeoutMs)
      : Promise.resolve(null),
  ]);
  // Sin respuesta de la BD (caída, o sin conexión libre en el plazo) nada de lo que depende de ella es fiable.
  const ping: Probe<true> = dbPart.ok ? dbPart.value.ping : { ok: false, value: null, reason: dbPart.reason };
  const dbOk = ping.ok;
  const blockOf = <K extends keyof DbBlocks>(k: K): DbBlocks[K] =>
    (dbOk ? dbPart.value!.blocks[k] : { ok: false, value: null, reason: "database_down" }) as DbBlocks[K];
  const mig = blockOf("mig");
  const queue = blockOf("queue");
  const tours = blockOf("tours");
  const storage = blockOf("storage");
  const admins = blockOf("admins");
  const beat = blockOf("beat");
  const buildBeat = blockOf("buildBeat");
  const buildQueue = blockOf("buildQueue");
  const janitor = blockOf("janitor");
  const backup = blockOf("backup");

  const services: ServiceCheck[] = [];
  const alerts: OverviewAlert[] = [];

  // BD
  services.push({
    id: "database",
    label: "Base de datos",
    state: dbOk ? "ok" : "down",
    reason: dbOk ? null : ping.ok ? null : ping.reason,
    lastSeenAt: dbOk ? now.toISOString() : null,
  });
  if (!dbOk) {
    alerts.push({
      id: "database_down",
      severity: "critical",
      title: "La base de datos no responde",
      message:
        "La API no puede consultar PostgreSQL: la plataforma no funciona y el resto de este panel no se puede calcular. " +
        "Es el único caso en que hace falta la consola (ver Diagnóstico, último recurso).",
      href: "#/system",
      action: "Ver el estado del sistema",
    });
  }

  // Cola (la tabla `jobs` es la autoridad; Redis sólo avisa y la API no lo ve)
  if (queue.ok) {
    const stalled = queue.value.oldestReadySeconds !== null && queue.value.oldestReadySeconds > QUEUE_STALL_S;
    services.push({
      id: "queue",
      label: "Cola de trabajos",
      state: stalled ? "degraded" : "ok",
      reason: stalled ? "not_consumed" : null,
      lastSeenAt: null,
    });
  } else {
    services.push({ id: "queue", label: "Cola de trabajos", state: "unknown", reason: queue.reason, lastSeenAt: null });
  }

  // Worker (latido en BD)
  if (beat.ok) {
    const age = ageSeconds(beat.value.beatAt, now);
    const stale = age === null || age > WORKER_HEARTBEAT_STALE_S;
    services.push({
      id: "worker",
      label: "Worker de torneos",
      // Sin ningún latido registrado: degradado (aviso), no caído; ver el aviso más abajo.
      state: !beat.value.table ? "unknown" : beat.value.beatAt === null ? "degraded" : stale ? "down" : "ok",
      reason: !beat.value.table
        ? "heartbeat_table_missing"
        : beat.value.beatAt === null
          ? "never_seen"
          : stale
            ? "stale"
            : null,
      lastSeenAt: beat.value.beatAt,
    });
    if (beat.value.table && stale) {
      alerts.push({
        id: "worker_no_heartbeat",
        // R361 P3 · sin NINGÚN latido (p. ej. worker sin la 033 durante un despliegue a medias) es un aviso; un latido
        // que se ha detenido es crítico. API, worker y migración se despliegan juntos (docs/operations/diagnostics.md).
        severity: beat.value.beatAt === null ? "warning" : "critical",
        title: "El worker de torneos no late",
        message:
          (beat.value.beatAt === null
            ? "No hay ningún latido registrado del worker."
            : `El último latido del worker fue hace ${Math.round((age ?? 0) / 60)} min (máximo ${WORKER_HEARTBEAT_STALE_S} s).`) +
          " Sin worker no se juega ninguna batalla ni avanza ningún torneo. Revisa la cola: lo pendiente seguirá ahí " +
          "cuando el worker vuelva; si no vuelve solo, ver Diagnóstico.",
        href: "#/queue",
        action: "Ver batallas y cola",
      });
    }
  } else {
    services.push({
      id: "worker",
      label: "Worker de torneos",
      state: "unknown",
      reason: beat.reason,
      lastSeenAt: null,
    });
  }

  // Worker de builds (validación de bots): latido en BD y sus trabajos
  const bq = buildQueue.ok ? buildQueue.value : null;
  if (buildBeat.ok) {
    const beatAt = buildBeat.value.beatAt;
    const age = ageSeconds(beatAt, now);
    const stale = age !== null && age > WORKER_HEARTBEAT_STALE_S;
    // Late, pero nadie toma lo que está listo. Con un build en curso esperar es normal (hace uno cada vez), y en modo
    // mantenimiento no toma ninguno a propósito.
    const waiting = bq !== null && bq.oldestReadySeconds !== null && bq.oldestReadySeconds > QUEUE_STALL_S;
    const notConsuming = !stale && waiting && bq.running === 0 && !bq.maintenance;
    // Un worker anterior a la 036 no publica latido: se dice, pero no es una avería ni un aviso (evita la alarma falsa
    // mientras se despliega). Si además no toma trabajos, sí lo es.
    const [state, reason]: [CheckState, string | null] = !buildBeat.value.table
      ? ["unknown", "not_reported"]
      : stale
        ? ["down", bq !== null && bq.overdue > 0 ? "stuck_job" : "stale"]
        : notConsuming
          ? ["degraded", "not_consumed"]
          : beatAt === null
            ? ["unknown", "not_reported"]
            : ["ok", null];
    services.push({ id: "build-worker", label: "Worker de validación de bots", state, reason, lastSeenAt: beatAt });
    if (state === "down") {
      alerts.push({
        id: "build_worker_no_heartbeat",
        severity: "critical",
        title: "El worker de validación de bots no da señal",
        message:
          `Su última señal fue hace ${Math.round((age ?? 0) / 60)} min (máximo ${WORKER_HEARTBEAT_STALE_S} s)` +
          (reason === "stuck_job" ? " y tiene una validación que superó su plazo." : ".") +
          " Sin él no se valida ninguna versión nueva de un bot; las ya publicadas siguen jugando. Lo pendiente seguirá " +
          "en la cola cuando vuelva; si no vuelve solo, ver Diagnóstico.",
        href: "#/queue",
        action: "Ver batallas y cola",
      });
    } else if (notConsuming) {
      alerts.push({
        id: "build_worker_not_consuming",
        severity: "warning",
        title: "Hay versiones de bots esperando validación",
        message:
          `La más antigua lleva ${Math.round((bq.oldestReadySeconds ?? 0) / 60)} min lista y nadie la toma. ` +
          "Revisa la cola; si no avanza sola, ver Diagnóstico.",
        href: "#/queue",
        action: "Ver batallas y cola",
      });
    }
  } else {
    services.push({
      id: "build-worker",
      label: "Worker de validación de bots",
      state: "unknown",
      reason: buildBeat.reason,
      lastSeenAt: null,
    });
  }

  // replay-service
  if (replay.ok) {
    services.push({
      id: "replay-service",
      label: "Servicio de replays",
      state: replay.value.state,
      reason: replay.value.reason,
      lastSeenAt: replay.value.state === "ok" ? now.toISOString() : null,
    });
  } else {
    services.push({
      id: "replay-service",
      label: "Servicio de replays",
      state: "down",
      reason: replay.reason,
      lastSeenAt: null,
    });
  }

  // Janitor de replays (estado en BD; el `owner` lleva hostname y pid y NO se publica)
  let janitorView: {
    enabled: boolean;
    lastFinishedAt: string | null;
    heartbeatAt: string | null;
    settingsReadable: boolean;
  } | null = null;
  if (janitor.ok) {
    const last = janitor.value.instances[0] ?? null;
    janitorView = {
      enabled: janitor.value.enabled,
      lastFinishedAt: last?.lastFinishedAt ?? null,
      heartbeatAt: last?.heartbeatAt ?? null,
      settingsReadable: janitor.value.settingsError === null,
    };
    services.push({
      id: "replay-janitor",
      label: "Limpieza de replays (janitor)",
      // Configuración ilegible ANTES que «apagado»: con ella el janitor no hace nada aunque estuviera encendido.
      state: janitor.value.settingsError ? "degraded" : !janitor.value.enabled ? "not_configured" : "ok",
      reason: janitor.value.settingsError ? "settings_unreadable" : !janitor.value.enabled ? "disabled" : null,
      lastSeenAt: last?.heartbeatAt ?? null,
    });
  } else {
    services.push({
      id: "replay-janitor",
      label: "Limpieza de replays (janitor)",
      state: "unknown",
      reason: janitor.reason,
      lastSeenAt: null,
    });
  }

  // Streamer (opcional: perfil streaming)
  let streamerView: { reachable: boolean; state: string | null } = { reachable: false, state: null };
  if (streamerSt === null) {
    services.push({ id: "streamer", label: "Streamer", state: "not_configured", reason: null, lastSeenAt: null });
  } else if (streamerSt.ok && streamerSt.value.ok) {
    streamerView = { reachable: true, state: safeWord(streamerSt.value.body.state) };
    services.push({ id: "streamer", label: "Streamer", state: "ok", reason: null, lastSeenAt: now.toISOString() });
  } else {
    const reason = streamerSt.ok
      ? `http_${streamerSt.value.status}`
      : streamerSt.reason === "timeout"
        ? "timeout"
        : "unreachable";
    services.push({ id: "streamer", label: "Streamer", state: "down", reason, lastSeenAt: null });
  }

  // Backup
  let backupView: {
    observable: boolean;
    lastSuccessAt: string | null;
    lastFinishedAt: string | null;
    lastExitCode: number | null;
    outcome: string | null;
    executorAlive: boolean | null;
  } = {
    observable: false,
    lastSuccessAt: null,
    lastFinishedAt: null,
    lastExitCode: null,
    outcome: null,
    executorAlive: null,
  };
  if (backup.ok && backup.value) {
    // Normalizado aquí también (la sonda es inyectable): fechas ISO válidas, código entero, desenlace acotado.
    const raw = backup.value;
    const b = {
      executorHeartbeatAt: raw.executorHeartbeatAt,
      exitCode: typeof raw.exitCode === "number" && Number.isInteger(raw.exitCode) ? raw.exitCode : null,
      outcome: safeWord(raw.outcome),
      finishedAt: iso(raw.finishedAt),
      lastSuccessAt: iso(raw.lastSuccessAt),
    };
    const execAge = ageSeconds(iso(b.executorHeartbeatAt), now);
    const executorAlive = execAge !== null && execAge <= BACKUP_EXECUTOR_STALE_S;
    backupView = {
      observable: true,
      lastSuccessAt: b.lastSuccessAt,
      lastFinishedAt: b.finishedAt,
      lastExitCode: b.exitCode,
      outcome: b.outcome,
      executorAlive,
    };
    const failed = b.exitCode === 1;
    const successAge = ageSeconds(b.lastSuccessAt, now);
    const stale = successAge === null || successAge > BACKUP_STALE_H * 3600;
    services.push({
      id: "backup",
      label: "Copias de seguridad",
      state: failed || stale ? "down" : b.exitCode === 2 || !executorAlive ? "degraded" : "ok",
      reason: failed
        ? "last_failed"
        : stale
          ? "stale"
          : b.exitCode === 2
            ? "partial"
            : !executorAlive
              ? "executor_stale"
              : null,
      lastSeenAt: b.lastSuccessAt,
    });
    if (failed) {
      alerts.push({
        id: "backup_failed",
        severity: "critical",
        title: "La última copia de seguridad falló",
        message: `La copia terminada ${b.finishedAt ?? "(sin fecha)"} no produjo una copia fiable. Lanza una copia nueva y revisa su informe.`,
        href: "#/backups",
        action: "Ir a Backups",
      });
    }
    if (stale) {
      alerts.push({
        id: "backup_stale",
        severity: "critical",
        title: "No hay una copia de seguridad reciente",
        message:
          b.lastSuccessAt === null
            ? "No consta ninguna copia correcta."
            : `La última copia correcta es de hace ${Math.round((successAge ?? 0) / 3600)} h (máximo ${BACKUP_STALE_H} h).`,
        href: "#/backups",
        action: "Ir a Backups",
      });
    }
  } else {
    services.push({
      id: "backup",
      label: "Copias de seguridad",
      state: "unknown",
      // Sin el ejecutor de ADM-6 el backup sólo publica métricas para Prometheus y su healthcheck: la API no lo ve.
      reason: backup.ok ? "not_observable" : backup.reason,
      lastSeenAt: null,
    });
  }

  // Avisos de la cola y de los torneos
  if (queue.ok && queue.value.needsReview > 0) {
    const q = queue.value;
    alerts.push({
      id: "needs_review",
      severity: "warning",
      title: `${q.needsReview} trabajo(s) esperando revisión`,
      message:
        `Hay ${q.needsReview} trabajo(s) pendientes de revisión (${q.needsReviewNew24h} nuevo(s) en ${NEEDS_REVIEW_NEW_WINDOW_H} h): ` +
        "el worker agotó sus intentos y no los volverá a tomar solo. Reencólalos o descártalos.",
      href: "#/queue",
      action: "Ir a Batallas y cola",
    });
  }
  if (queue.ok && queue.value.stuckBattles > 0) {
    alerts.push({
      id: "battles_stuck",
      severity: "warning",
      title: `${queue.value.stuckBattles} batalla(s) atascada(s)`,
      message:
        "Batallas programadas o en curso que nada va a ejecutar (sin trabajo en la cola o con el lease vencido). " +
        "Cancélalas o desatasca su torneo.",
      href: "#/queue",
      action: "Ir a Batallas y cola",
    });
  }
  if (tours.ok && tours.value.stuck.length > 0) {
    alerts.push({
      id: "tournaments_stuck",
      severity: "warning",
      title: `${tours.value.stuck.length}${tours.value.stuckTruncated ? "+" : ""} torneo(s) atascado(s)`,
      message:
        "Torneos en curso con batallas que nada ejecutará o enfrentamientos listos para cerrar. Diagnostícalos y desatáscalos.",
      href: "#/queue",
      action: "Ir a Batallas y cola",
    });
  }

  // Almacenamiento (ADM-5): si no se pudo medir, degradado; nunca un 500.
  if (storage.ok) {
    const ph = storage.value.physical;
    services.push({
      id: "storage",
      label: "Almacenamiento de replays",
      state: ph.state === "critical" ? "down" : ph.state === "ok" ? "ok" : "degraded",
      reason:
        ph.state === "critical"
          ? "below_reserve"
          : ph.state === "warning"
            ? "near_reserve"
            : ph.state === "unknown"
              ? (ph.reason ?? "unknown")
              : null,
      lastSeenAt: now.toISOString(),
    });
  } else {
    services.push({
      id: "storage",
      label: "Almacenamiento de replays",
      state: "degraded",
      reason: storage.reason,
      lastSeenAt: null,
    });
  }
  if (storage.ok) {
    const s = storage.value;
    if (s.physical.state === "warning" || s.physical.state === "critical") {
      alerts.push({
        id: "disk_low",
        severity: s.physical.state === "critical" ? "critical" : "warning",
        title: "El disco de replays se acerca a la reserva mínima",
        message:
          s.physical.state === "critical"
            ? "El espacio libre del volumen de replays está por debajo de la reserva mínima: no se arranca ninguna batalla. Libera espacio."
            : "El espacio libre del volumen de replays está cerca de la reserva mínima. Libera espacio antes de que dejen de arrancar batallas.",
        href: "#/admin-replays",
        action: "Ir a Replays",
      });
    }
    if (s.replays.state === "warning" || s.replays.state === "critical") {
      alerts.push({
        id: "replay_quota",
        severity: s.replays.state === "critical" ? "critical" : "warning",
        title: "Los replays se acercan a su cuota",
        message:
          `Los replays ocupan el ${Math.round((s.replays.ratio ?? 0) * 100)} % de su cuota lógica. ` +
          "Al llenarla dejan de grabarse batallas: libera espacio (limpieza de replays) o amplía la cuota.",
        href: "#/admin-replays",
        action: "Ir a Replays",
      });
    }
    if (
      janitorView &&
      !janitorView.enabled &&
      s.replays.quotaBytes &&
      s.trash.bytes > 0 &&
      s.trash.bytes >= TRASH_FULL_RATIO * s.replays.quotaBytes
    ) {
      alerts.push({
        id: "janitor_off_trash_full",
        severity: "warning",
        title: "La papelera de replays está llena y la limpieza automática está apagada",
        message:
          `La papelera guarda ${s.trash.count} replay(s) que siguen ocupando el ${Math.round((s.trash.bytes / s.replays.quotaBytes) * 100)} % ` +
          "de la cuota: con el janitor apagado no se purgan nunca. Revisa la simulación y enciéndelo.",
        href: "#/admin-replays",
        action: "Ir a Replays",
      });
    }
  }

  // Administradores
  if (admins.ok && admins.value.twoFactorOn && admins.value.withoutTwoFactor > 0) {
    const only = admins.value.active === 1;
    alerts.push({
      id: "admin_no_2fa",
      severity: "warning",
      title: only ? "El único administrador no tiene 2FA" : "Hay administradores sin 2FA",
      message: only
        ? "Toda la plataforma se gestiona con una sola cuenta: si su contraseña se filtra no hay segundo factor que lo frene. Activa la verificación en dos pasos."
        : `${admins.value.withoutTwoFactor} administrador(es) activo(s) no tienen verificación en dos pasos.`,
      href: "#/account",
      action: "Ir a Mi cuenta",
    });
  }

  const build = readBuildInfo(env, "api");
  const order: Record<Severity, number> = { critical: 0, warning: 1 };
  alerts.sort((a, b) => order[a.severity] - order[b.severity]);
  const overall = services.some((s) => s.state === "down")
    ? "down"
    : // Lo que la API no puede observar por diseño (backup sin ADM-6, worker de builds anterior a su latido) no degrada
      // por sí solo: se ve como «desconocido».
      services.some(
          (s) =>
            s.state === "degraded" ||
            (s.state === "unknown" && s.reason !== "not_observable" && s.reason !== "not_reported"),
        ) || alerts.length > 0
      ? "degraded"
      : "ok";

  return {
    generatedAt: now.toISOString(),
    overall,
    services,
    alerts,
    version: {
      api: { commit: safeCommit(build.commit), builtAt: iso(build.builtAt) },
      worker: { commit: beat.ok ? beat.value.commit : null, startedAt: beat.ok ? beat.value.startedAt : null },
      buildWorker: {
        commit: buildBeat.ok ? buildBeat.value.commit : null,
        startedAt: buildBeat.ok ? buildBeat.value.startedAt : null,
      },
      migrations: mig.ok ? mig.value : null,
    },
    queue: queue.ok ? queue.value : null,
    builds: bq,
    tournaments: tours.ok ? tours.value : null,
    storage: storage.ok ? storage.value : null,
    backup: backupView,
    janitor: janitorView,
    streamer: streamerView,
    admins: admins.ok ? { active: admins.value.active, withoutTwoFactor: admins.value.withoutTwoFactor } : null,
  };
}
