/**
 * W-17 · Versiones desplegadas y comprobaciones de readiness que la API puede hacer, en SÓLO LECTURA.
 *
 * El motor de readiness (`scripts/readiness.ts`) y el escáner de deriva (`runtime-drift-scan.mjs`) corren en el
 * servidor, con acceso a Docker y a los secretos montados. La API no tiene ni debe tener nada de eso, y sus resultados
 * no llegan a la BD. Aquí se contesta sólo con lo que la API ya ve: su propia versión, el `/version` de los servicios
 * de su red interna, los latidos de los workers y lo que publica el ejecutor de copias. El resto sale como
 * `not_checkable`: nunca como correcto, y nunca se resume en un «listo».
 *
 * Contrato de robustez y privacidad, como `admin-overview.ts`: cada sonda va con plazo y aislada, no hay 500 por un
 * servicio caído, y la respuesta sólo lleva códigos fijos, fechas y commits de build. Ni URL, ni nombres de máquina,
 * ni rutas, ni mensajes de error.
 */
import type { Db } from "../db/connection.js";
import { readBuildInfo } from "../../../../packages/build-info/index.js";
import {
  BUILD_WORKER_HEARTBEAT_NAME,
  SERVICE_HEARTBEAT_NAME,
} from "../../../tournament-worker/src/service-heartbeat.js";
import {
  BACKUP_EXECUTOR_STALE_S,
  BACKUP_STALE_H,
  DB_LOCK_TIMEOUT_MS,
  DB_SECTION_DEADLINE_MS,
  DB_STATEMENT_TIMEOUT_MS,
  PROBE_TIMEOUT_MS,
  WORKER_HEARTBEAT_STALE_S,
  ageSeconds,
  dbBlock,
  iso,
  migrationsBlock,
  probe,
  readBackupSnapshot,
  readOnlySection,
  safeCommit,
  workerBeat,
  type Probe,
} from "./admin-overview.js";
import { snapshotViews } from "./admin-backups.js";

/**
 * - `ok`: comprobado y correcto;
 * - `warning`: comprobado y no correcto;
 * - `different`: otra versión que la API; puede ser a propósito (un despliegue parcial), así que no es un fallo;
 * - `stale`: hay un resultado, pero es antiguo;
 * - `missing`: se puede saber desde aquí y no consta ningún resultado;
 * - `not_checkable`: no se puede comprobar desde aquí (ni bien ni mal).
 */
export type CheckResult = "ok" | "warning" | "different" | "stale" | "missing" | "not_checkable";

export interface VersionCheck {
  id: string;
  label: string;
  result: CheckResult;
  /** Código fijo; null si no hay nada que añadir. */
  reason: string | null;
  commit: string | null;
  /** Cuándo se supo: ahora, o el último latido. */
  observedAt: string | null;
}
export interface PlatformCheck {
  /** Identificador del catálogo de readiness, salvo `database.migrations` y `drift.images`. */
  id: string;
  label: string;
  result: CheckResult;
  reason: string | null;
  observedAt: string | null;
}

export interface PlatformCheckDeps {
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Lee la identidad de un servicio; null si contesta sin una válida. Rechaza si no contesta. */
  fetchVersion?: (service: string) => Promise<unknown>;
}

/** Servicios con `/version` en la red interna. Las direcciones son las del Compose, las mismas que usa el gateway. */
const HTTP_SERVICES: { id: string; label: string; env?: string; url: string }[] = [
  { id: "web", label: "Web", url: "http://web:3000" },
  { id: "gateway", label: "Entrada (gateway)", url: "http://gateway" },
  { id: "arena-engine", label: "Motor de combate", env: "ARENA_ENGINE_URL", url: "http://arena-engine:8081" },
  { id: "replay-service", label: "Servicio de replays", env: "REPLAY_SERVICE_URL", url: "http://replay-service:8083" },
  { id: "map-service", label: "Servicio de mapas", url: "http://map-service:8082" },
  { id: "bot-manager", label: "Gestor de bots", url: "http://bot-manager:8084" },
  { id: "streamer", label: "Streamer", env: "STREAMER_CONTROL_URL", url: "http://streamer:8090" },
];

/** Lo que sólo ven los guiones del servidor. Ids del catálogo de readiness (`packages/readiness/checks.ts`). */
const HOST_ONLY: [id: string, label: string][] = [
  ["storage.writable", "El volumen de datos admite escritura"],
  ["security.secret_mounted", "Los secretos están montados"],
  ["security.deployed_version", "Cada contenedor corre la imagen que dice su etiqueta"],
  ["security.version_overrides", "Servicios con una versión distinta a propósito"],
  ["security.version_overrides_declared", "Esas excepciones están declaradas"],
  ["security.host_permissions", "La configuración y los secretos están cerrados a otros usuarios del servidor"],
  ["gate.s9_enable_real_battle_runs", "Interruptor de batallas reales, en el entorno y en ejecución"],
  ["gate.s9_public_spectate_enabled", "Interruptor del espectador público, en el entorno y en ejecución"],
  ["diagnostics.bundle_redacted", "El paquete de diagnóstico sale sin secretos"],
  ["drift.images", "Escáner de deriva: imágenes, montajes y variables frente a lo declarado"],
];

/** Mismo commit aunque uno venga abreviado (mínimo 7 caracteres). */
export function sameCommit(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x));
}

function httpVersion(env: NodeJS.ProcessEnv, timeoutMs: number) {
  return async (service: string): Promise<unknown> => {
    const s = HTTP_SERVICES.find((x) => x.id === service)!;
    const base = ((s.env && env[s.env]) || s.url).replace(/\/+$/, "");
    const res = await fetch(`${base}/version`, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) throw new Error("version");
    return ((await res.json()) as { commit?: unknown } | null)?.commit;
  };
}

/** Orden de copias ya terminada: si acabó bien y cuándo. */
interface DoneOp {
  kind: string;
  ok: boolean;
  at: string | null;
  result: Record<string, unknown> | null;
}

/** La última orden terminada de esos tipos, con la condición que se pida. */
async function lastOp(db: Db, kinds: string[], where = "true"): Promise<DoneOp | null> {
  const r = (await db("admin_operations")
    .whereIn("kind", kinds)
    .whereIn("status", ["done", "failed"])
    .whereNotNull("finished_at")
    .whereRaw(where)
    .orderBy("finished_at", "desc")
    .first("kind", "status", "finished_at", "result")) as
    { kind: string; status: string; finished_at: Date; result: Record<string, unknown> | null } | undefined;
  return r ? { kind: r.kind, ok: r.status === "done", at: iso(r.finished_at), result: r.result } : null;
}

/** Copias: lo que publica su ejecutor y el resultado de las últimas verificaciones y ensayos. */
async function backupFacts(db: Db) {
  const snapshot = await readBackupSnapshot(db);
  if (snapshot === null) return null;
  const row = (await db("backup_executor_state").first("repo", "snapshots", "snapshots_at")) as
    { repo: Record<string, unknown> | null; snapshots: unknown; snapshots_at: Date | null } | undefined;
  const latest = snapshotViews(row?.snapshots).find((s) => s.time !== null && s.tags.includes("s9-arena-data"));
  const applied = (await db("knex_migrations").count({ n: "*" }).first()) as { n: string | number };
  return {
    snapshot,
    appliedMigrations: Number(applied.n),
    repoOk: typeof row?.repo?.ok === "boolean" ? row.repo.ok : null,
    listedAt: iso(row?.snapshots_at),
    latest: latest ? { time: latest.time, sizeBytes: latest.sizeBytes } : null,
    rehearsal: await lastOp(db, ["restore.rehearsal"]),
    // Releer una copia entera lo hacen el ensayo y «Verificar» sobre una copia concreta: manda el más reciente.
    reread: await lastOp(
      db,
      ["restore.rehearsal", "backup.verify"],
      "(kind = 'restore.rehearsal' OR coalesce(params->>'snapshotId', '') <> '')",
    ),
    // El ejecutor pisa `repo` con cada listado: el fallo de `restic check` sólo queda en el resultado de su orden.
    integrity: await lastOp(db, ["backup.verify"], "result->>'check' IN ('ok', 'failed')"),
  };
}

type Facts = Awaited<ReturnType<typeof backupFacts>>;
type Verdict = Pick<PlatformCheck, "result" | "reason" | "observedAt">;
const verdict = (result: CheckResult, reason: string | null = null, observedAt: string | null = null): Verdict => ({
  result,
  reason,
  observedAt,
});

function backupChecks(facts: Probe<Facts>, now: Date): PlatformCheck[] {
  const older = (at: string | null, seconds: number) => (ageSeconds(at, now) ?? Infinity) > seconds;
  const row = (id: string, label: string, judge: (f: NonNullable<Facts>) => Verdict): PlatformCheck => ({
    id,
    label,
    ...(!facts.ok
      ? verdict("not_checkable", facts.reason)
      : facts.value === null
        ? verdict("not_checkable", "not_observable")
        : judge(facts.value)),
  });
  return [
    row("backup.process_alive", "El proceso de copias está activo", ({ snapshot }) => {
      const at = iso(snapshot.executorHeartbeatAt);
      if (at === null) return verdict("missing", "never_seen");
      return older(at, BACKUP_EXECUTOR_STALE_S) ? verdict("stale", "no_signal", at) : verdict("ok", null, at);
    }),
    row("backup.last_run_success", "La última copia terminó bien", ({ snapshot: s }) => {
      if (s.finishedAt === null || s.exitCode === null) return verdict("missing", "never_ran");
      if (s.exitCode !== 0) return verdict("warning", s.exitCode === 2 ? "partial" : "last_failed", s.finishedAt);
      return older(s.finishedAt, BACKUP_STALE_H * 3600)
        ? verdict("stale", "copy_old", s.finishedAt)
        : verdict("ok", null, s.finishedAt);
    }),
    row("backup.last_snapshot_verified", "Hay una copia reciente y con datos en el repositorio", (f) => {
      if (f.repoOk === false) return verdict("warning", "repo_unreachable", f.listedAt);
      if (f.integrity?.result?.check === "failed") return verdict("warning", "integrity_failed", f.integrity.at);
      if (f.listedAt === null) return verdict("missing", "never_listed");
      if (f.latest === null) return verdict("warning", "no_copies", f.listedAt);
      if (f.latest.sizeBytes === 0) return verdict("warning", "empty_copy", f.latest.time);
      if (older(f.latest.time, BACKUP_STALE_H * 3600)) return verdict("stale", "copy_old", f.latest.time);
      return f.latest.sizeBytes === null
        ? verdict("missing", "unknown_size", f.latest.time)
        : verdict("ok", null, f.latest.time);
    }),
    row("backup.pg_dump_checksum_verified", "Lo guardado en la copia coincide con lo que se copió", ({ reread }) => {
      if (reread === null) return verdict("missing", "never_reread");
      if (reread.ok) return verdict("ok", null, reread.at);
      return verdict("warning", reread.kind === "backup.verify" ? "verify_failed" : "rehearsal_failed", reread.at);
    }),
    // Sin juicio por antigüedad: la pantalla enseña cuándo fue, y cada cuánto se ensaya lo decide el operador.
    row("backup.restore_verified", "Último ensayo de restauración de una copia", ({ rehearsal, appliedMigrations }) => {
      if (rehearsal === null) return verdict("missing", "never_rehearsed");
      if (!rehearsal.ok) return verdict("warning", "rehearsal_failed", rehearsal.at);
      // `compatible` es del día del ensayo: si después se migró, esa copia ya no tiene el esquema de ahora.
      const m = rehearsal.result?.migrations as { compatible?: unknown; snapshot?: unknown } | undefined;
      const migratedSince = typeof m?.snapshot === "number" && m.snapshot !== appliedMigrations;
      return m?.compatible === false || migratedSince
        ? verdict("warning", "rehearsal_other_schema", rehearsal.at)
        : verdict("ok", null, rehearsal.at);
    }),
  ];
}

export async function getPlatformChecks(db: Db, deps: PlatformCheckDeps = {}) {
  const now = (deps.now ?? (() => new Date()))();
  const env = deps.env ?? process.env;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const fetchVersion = deps.fetchVersion ?? httpVersion(env, timeoutMs);

  const dbLimits = { statementTimeoutMs: DB_STATEMENT_TIMEOUT_MS, lockTimeoutMs: DB_LOCK_TIMEOUT_MS };

  const [dbPart, ...http] = await Promise.all([
    probe(
      () =>
        readOnlySection(db, dbLimits, async (t) => {
          await t.raw("SELECT 1");
          return {
            migrations: await dbBlock(t, migrationsBlock),
            worker: await dbBlock(t, (x) => workerBeat(x, SERVICE_HEARTBEAT_NAME)),
            buildWorker: await dbBlock(t, (x) => workerBeat(x, BUILD_WORKER_HEARTBEAT_NAME)),
            backup: await dbBlock(t, backupFacts),
          };
        }),
      DB_SECTION_DEADLINE_MS,
    ),
    ...HTTP_SERVICES.map((s) => probe(() => fetchVersion(s.id), timeoutMs)),
  ]);
  const down = { ok: false, value: null, reason: "database_down" } as const;
  const facts = dbPart.ok ? dbPart.value : { migrations: down, worker: down, buildWorker: down, backup: down };

  // ── versiones: la referencia es la API, que es quien contesta ──
  const api = safeCommit(readBuildInfo(env, "api").commit);
  const compare = (commit: string | null): [CheckResult, string | null] =>
    commit === null
      ? ["missing", "no_identity"]
      : api === null
        ? ["not_checkable", "no_reference"]
        : sameCommit(commit, api)
          ? ["ok", null]
          : ["different", "maybe_deliberate"];

  const beatRow = (id: string, label: string, beat: Probe<Awaited<ReturnType<typeof workerBeat>>>): VersionCheck => {
    if (!beat.ok) return { id, label, result: "not_checkable", reason: beat.reason, commit: null, observedAt: null };
    const { beatAt, commit } = beat.value;
    if (beatAt === null) {
      // El worker de validación sin latido no es un fallo, como en «Estado y avisos»: puede ser una versión anterior.
      const [result, reason] =
        id === BUILD_WORKER_HEARTBEAT_NAME
          ? (["not_checkable", "not_reported"] as const)
          : (["missing", "never_seen"] as const);
      return { id, label, result, reason, commit: null, observedAt: null };
    }
    const old = (ageSeconds(beatAt, now) ?? Infinity) > WORKER_HEARTBEAT_STALE_S;
    const [result, reason] = old ? (["stale", "no_signal"] as const) : compare(commit);
    return { id, label, result, reason, commit, observedAt: beatAt };
  };
  const at = now.toISOString();
  const versions: VersionCheck[] = [
    {
      id: "api",
      label: "API",
      result: api === null ? "missing" : "ok",
      reason: api === null ? "no_identity" : "reference",
      commit: api,
      observedAt: at,
    },
    beatRow("tournament-worker", "Worker de torneos", facts.worker),
    beatRow("bot-build-worker", "Worker de validación de bots", facts.buildWorker),
    ...HTTP_SERVICES.map((s, i): VersionCheck => {
      const r = http[i]!;
      const { id, label } = s;
      if (!r.ok) return { id, label, result: "not_checkable", reason: "no_answer", commit: null, observedAt: null };
      const commit = safeCommit(r.value);
      const [result, reason] = compare(commit);
      return { id, label, result, reason, commit, observedAt: at };
    }),
    { id: "backup", label: "Copias de seguridad", ...verdict("not_checkable", "host_only"), commit: null },
    {
      id: "third-party",
      label: "Base de datos, cola y monitorización",
      ...verdict("not_checkable", "host_only"),
      commit: null,
    },
  ];

  // ── comprobaciones ──
  const mig = facts.migrations;
  const checks: PlatformCheck[] = [
    {
      id: "diagnostics.db_canary",
      label: "La base de datos responde",
      ...(dbPart.ok ? verdict("ok", null, at) : verdict("warning", "database_down", at)),
    },
    {
      id: "database.migrations",
      label: "El esquema de la base de datos es el de esta versión",
      ...(!mig.ok
        ? verdict("not_checkable", mig.reason)
        : mig.value.pending.length > 0
          ? verdict("warning", "migrations_pending", at)
          : mig.value.unknown.length > 0
            ? verdict("warning", "migrations_unknown", at)
            : verdict("ok", null, at)),
    },
    ...backupChecks(facts.backup, now),
    ...HOST_ONLY.map(([id, label]) => ({ id, label, ...verdict("not_checkable", "host_only") })),
  ];

  const summary: Record<CheckResult, number> = {
    ok: 0,
    warning: 0,
    different: 0,
    stale: 0,
    missing: 0,
    not_checkable: 0,
  };
  for (const r of [...versions, ...checks]) summary[r.result]++;
  return { generatedAt: at, summary, versions, checks };
}
