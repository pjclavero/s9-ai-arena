/**
 * V1 ADM-6 · Copias de seguridad, ensayo de restauración, restauración viva y modo mantenimiento desde la web
 * (D-2, D-OP-44: UN admin, sin consola ni segundo admin).
 *
 * FRONTERA DE PRIVILEGIO. La API NO tiene las credenciales de restic, ni el dump, ni acceso a los volúmenes: sólo
 *  - LEE lo que publica el ejecutor del servicio `backup` en `backup_executor_state` (latido, horario, salud del
 *    repositorio, última copia y snapshots, sin secretos ni rutas), y
 *  - INSERTA órdenes de tipos CERRADOS en `admin_operations` (`backup.run`, `backup.verify`, `restore.rehearsal`,
 *    `restore.live`) con parámetros validados (un id de snapshot de la LISTA del servidor y enteros con rango).
 * El ejecutor (`infrastructure/backup/admin-executor.sh`, en el contenedor que YA tiene restic, pg_dump y los
 * volúmenes) las reclama con lease, VUELVE A VALIDAR los parámetros y escribe el resultado (sin secretos). Es el
 * mismo canal interno autenticado del marco ADM-1 (la BD, con el rol que el servicio ya tenía): no se abre ningún
 * puerto ni se da a la API ningún privilegio nuevo.
 *
 * UN TRABAJO A LA VEZ. Toda orden de esta familia se crea bajo un cerrojo transaccional de BD y sólo si no hay otra
 * activa de la familia (409 `backup_busy`); el ejecutor, además, serializa con el `backup.sh` del cron (flock).
 *
 * RESTAURACIÓN VIVA (irreversible): reautenticación fuerte y frase literal en la RUTA; aquí, en UNA transacción, se
 * crea la orden ya confirmada por ese admin y se ACTIVA el modo mantenimiento ligado a ella. La copia previa
 * automática y verificada, la espera a que no quede nada en juego, la restauración, la verificación y la vuelta
 * atrás a la copia previa si algo falla las hace el ejecutor (ver el script). La auditoría sobrevive a la propia
 * restauración: el ejecutor la reescribe tras restaurar y la copia en el resultado.
 *
 * MODO MANTENIMIENTO (`maintenance_state`, una fila): lo respeta todo el stack (middleware/maintenance.ts, el claim
 * del worker y el janitor). Nunca puede quedar bloqueado para siempre: se sale desde la web (con reautenticación)
 * salvo mientras un ejecutor VIVO restaura; si el ejecutor murió (lease caducado) la salida marca la orden como
 * fallida y desbloquea. La consola (`docs/operations/restore.md`) queda sólo como último recurso.
 */
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { ApiError, badRequest, conflict, notFound } from "../errors.js";
import { BACKUP_OPERATION_KINDS } from "../db/migrations.js";
import { redactError } from "./admin-battle-queue.js";
import type { StreamerClient } from "./streamer-client.js";

export type BackupKind = (typeof BACKUP_OPERATION_KINDS)[number];
export const BACKUP_KINDS: readonly BackupKind[] = BACKUP_OPERATION_KINDS;

/** El ejecutor publica su latido cada pocos segundos; pasado esto se considera caído y no se le encargan órdenes. */
export const EXECUTOR_STALE_MS = 120_000;
/** Lectura parcial por defecto de `restic check --read-data-subset` en una verificación desde la web. */
export const DEFAULT_READ_DATA_PERCENT = 5;
const SNAPSHOT_ID_RE = /^[0-9a-f]{8,64}$/;
const BACKUP_FAMILY_LOCK = "s9-arena:backup-family";

export const restorePhrase = (shortId: string) => `RESTAURAR ${shortId}`;

export interface Ctx {
  actorId: string | null;
  correlationId?: string;
}

// ----------------------------------------------------------------------------------------------- horario (cron)

/** Campo cron de 5 campos ⇒ conjunto de valores admitidos (`*`, `n`, `a-b`, `* /s`, `a-b/s` y listas). */
function cronField(src: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of src.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    let lo = min;
    let hi = max;
    if (m[1] !== "*") {
      const [a, b] = m[1]!.split("-").map(Number);
      lo = a!;
      hi = b ?? (m[2] ? max : a!);
    }
    const step = m[2] ? Number(m[2]) : 1;
    if (!Number.isInteger(step) || step < 1 || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/**
 * Próxima ejecución (UTC, que es la zona del contenedor de backup) de una expresión cron de 5 campos, o null si no
 * es válida o no ocurre en un año. Semántica de cron: si día del mes Y día de la semana están restringidos, basta
 * con que case uno de los dos.
 */
export function nextCronRun(expr: string | null | undefined, from: Date): Date | null {
  if (typeof expr !== "string") return null;
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, ho, dom, mo, dow] = [
    cronField(f[0]!, 0, 59),
    cronField(f[1]!, 0, 23),
    cronField(f[2]!, 1, 31),
    cronField(f[3]!, 1, 12),
    cronField(f[4]!.replace(/\b7\b/g, "0"), 0, 6),
  ];
  if (!mi || !ho || !dom || !mo || !dow) return null;
  const domAny = f[2] === "*";
  const dowAny = f[4] === "*";
  const t = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    const dayOk =
      domAny && dowAny
        ? true
        : domAny
          ? dow.has(t.getUTCDay())
          : dowAny
            ? dom.has(t.getUTCDate())
            : dom.has(t.getUTCDate()) || dow.has(t.getUTCDay());
    if (mo.has(t.getUTCMonth() + 1) && dayOk && ho.has(t.getUTCHours()) && mi.has(t.getUTCMinutes())) return t;
    t.setTime(t.getTime() + 60_000);
  }
  return null;
}

// --------------------------------------------------------------------------------------------- estado publicado

interface ExecutorStateRow {
  executor: string | null;
  heartbeat_at: Date | null;
  schedule: string | null;
  retention: string | null;
  repo: Record<string, unknown>;
  last_run: Record<string, unknown>;
  snapshots: unknown[];
  snapshots_at: Date | null;
}

export interface SnapshotView {
  id: string;
  shortId: string;
  time: string | null;
  tags: string[];
  host: string | null;
  sizeBytes: number | null;
  files: number | null;
}

const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown, max = 200): string | null => (typeof v === "string" ? v.slice(0, max) : null);

/** Normaliza lo que publicó el ejecutor: sólo campos conocidos, con tipo y tamaño acotados (la fila no es de fiar). */
export function snapshotViews(raw: unknown): SnapshotView[] {
  if (!Array.isArray(raw)) return [];
  const out: SnapshotView[] = [];
  for (const s of raw.slice(0, 200)) {
    if (!s || typeof s !== "object") continue;
    const o = s as Record<string, unknown>;
    const id = typeof o.id === "string" && SNAPSHOT_ID_RE.test(o.id) ? o.id : null;
    if (!id) continue;
    const shortId = typeof o.shortId === "string" && SNAPSHOT_ID_RE.test(o.shortId) ? o.shortId : id.slice(0, 8);
    const tags = Array.isArray(o.tags)
      ? o.tags.filter((t): t is string => typeof t === "string" && /^[a-z0-9-]{1,40}$/.test(t)).slice(0, 10)
      : [];
    out.push({
      id,
      shortId,
      time: typeof o.time === "string" && !Number.isNaN(Date.parse(o.time)) ? new Date(o.time).toISOString() : null,
      tags,
      host: typeof o.host === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(o.host) ? o.host : null,
      sizeBytes: num(o.sizeBytes),
      files: num(o.files),
    });
  }
  return out.sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""));
}

async function executorState(db: Db): Promise<ExecutorStateRow | null> {
  return ((await db("backup_executor_state").first()) as ExecutorStateRow | undefined) ?? null;
}

function executorAlive(st: ExecutorStateRow | null, now: Date): boolean {
  return !!st?.heartbeat_at && now.getTime() - new Date(st.heartbeat_at).getTime() <= EXECUTOR_STALE_MS;
}

/** Snapshots de DATOS restaurables (los de secretos no se restauran desde la web). */
function dataSnapshots(st: ExecutorStateRow | null): SnapshotView[] {
  return snapshotViews(st?.snapshots).filter((s) => s.tags.includes("s9-arena-data"));
}

/** Un id de la LISTA del servidor (completo o su prefijo corto exacto); nunca texto libre ni ambiguo. */
function resolveSnapshot(st: ExecutorStateRow | null, raw: unknown): SnapshotView {
  if (typeof raw !== "string" || !SNAPSHOT_ID_RE.test(raw)) {
    throw badRequest("snapshotId debe ser el identificador (hex) de un snapshot de la lista");
  }
  const hits = dataSnapshots(st).filter((s) => s.id === raw || s.shortId === raw);
  if (hits.length !== 1) {
    throw conflict(
      "unknown_snapshot",
      "Ese snapshot no está en la lista de copias de datos del servidor: recarga la lista",
    );
  }
  return hits[0]!;
}

// --------------------------------------------------------------------------------------------- vistas de orden

interface OpRow {
  id: string;
  kind: string;
  params: Record<string, unknown>;
  status: string;
  requested_by: string | null;
  result: unknown;
  attempts: number;
  lease_expires_at: Date | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

/**
 * Resultado del ejecutor, saneado: los textos libres (`error`, `message`, `detail`) pasan por la redacción de ADM-4
 * (credenciales, URL, rutas, hosts, IP, tokens). Los identificadores de snapshot y los contadores se conservan.
 */
export function sanitizeResult(v: unknown, depth = 0): unknown {
  if (depth > 6) return null;
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return v.length > 2000 ? `${v.slice(0, 2000)}…` : v;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => sanitizeResult(x, depth + 1));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k)) continue;
      out[k] =
        /^(error|message|detail|reason)$/i.test(k) && typeof x === "string"
          ? redactError(x)
          : sanitizeResult(x, depth + 1);
    }
    return out;
  }
  return null;
}

export function backupOperationView(r: OpRow, now: Date) {
  const leaseLive = r.status === "running" && !!r.lease_expires_at && new Date(r.lease_expires_at) > now;
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    params: sanitizeResult(r.params) as Record<string, unknown>,
    result: r.result === null || r.result === undefined ? null : sanitizeResult(r.result),
    requestedBy: r.requested_by,
    attempts: r.attempts,
    leaseLive,
    createdAt: iso(r.created_at),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
  };
}

// ------------------------------------------------------------------------------------------ modo mantenimiento

interface MaintenanceRow {
  active: boolean;
  reason: "manual" | "restore" | null;
  operation_id: string | null;
  message: string | null;
  started_by: string | null;
  started_at: Date | null;
  /** V1 ADM-7 (035) · caducidad del mantenimiento MANUAL; NULL = no caduca (restauración y bloqueos de seguridad). */
  expires_at: Date | null;
}

/** V1 ADM-7 · Duración del mantenimiento manual desde la web: mínima, por defecto y máxima (caduca solo al cumplirse). */
export const MAINTENANCE_DEFAULT_MINUTES = 60;
export const MAINTENANCE_MAX_MINUTES = 480;
export const MAINTENANCE_MIN_MINUTES = 5;

/**
 * Condición SQL de «mantenimiento EFECTIVO» (la misma en el gate de la API, el claim del worker y el janitor): activo y
 * sin caducar. Un manual caducado deja de bloquear en el acto, aunque nadie haya materializado todavía la salida.
 */
export const MAINTENANCE_EFFECTIVE_SQL = "active AND (expires_at IS NULL OR expires_at > now())";

export async function getMaintenance(db: Db) {
  const r = (await db("maintenance_state")
    .select("*", db.raw(`(${MAINTENANCE_EFFECTIVE_SQL}) AS effective`))
    .first()) as (MaintenanceRow & { effective: boolean }) | undefined;
  const active = !!r?.effective;
  return {
    active,
    reason: active ? (r?.reason ?? null) : null,
    operationId: active ? (r?.operation_id ?? null) : null,
    message: active ? (r?.message ?? null) : null,
    startedBy: active ? (r?.started_by ?? null) : null,
    since: active ? iso(r?.started_at ?? null) : null,
    expiresAt: active ? iso(r?.expires_at ?? null) : null,
  };
}

/**
 * ¿Modo mantenimiento activo? Para los escritores EN SEGUNDO PLANO de la API (reconciliador de emisiones, retención
 * programada de grabaciones): si no se puede leer, se trata como activo (no se escribe a ciegas). REV359-P3a.
 */
export async function isMaintenanceActive(db: Db): Promise<boolean> {
  try {
    // V1 ADM-7 (R364-04) · mantenimiento EFECTIVO: un manual caducado ya no pausa estas tareas, aunque la salida
    // aún no se haya materializado (misma condición que el gate, el claim del worker y el janitor).
    const r = (await db("maintenance_state").first(db.raw(`(${MAINTENANCE_EFFECTIVE_SQL}) AS active`))) as
      { active: boolean } | undefined;
    return r?.active === true;
  } catch {
    return true;
  }
}

/** Vista PÚBLICA (cualquier visitante ve el aviso): sin quién ni qué orden. */
export async function getPublicMaintenance(db: Db) {
  await expireMaintenanceIfDue(db).catch(() => false);
  const m = await getMaintenance(db);
  return { active: m.active, reason: m.reason, since: m.since, message: m.message, expiresAt: m.expiresAt };
}

/**
 * V1 ADM-7 · Materializa la CADUCIDAD del mantenimiento manual: si venció, se sale (y queda `maintenance.expired` en
 * audit_log, sin actor). Idempotente y segura en concurrencia (fila bloqueada). La llaman el aviso público, la entrada
 * y salida, la pantalla y un temporizador de la API; aunque nadie la llame, el mantenimiento caducado ya no bloquea
 * (`MAINTENANCE_EFFECTIVE_SQL`). Una restauración (motivo `restore`) no caduca nunca.
 */
export async function expireMaintenanceIfDue(db: Db, ctx?: Ctx): Promise<boolean> {
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const [due] = (await t("maintenance_state")
      .where({ active: true, reason: "manual" })
      .whereNotNull("expires_at")
      .where("expires_at", "<=", t.fn.now())
      .forUpdate()
      .select("started_at", "expires_at", "started_by")) as Pick<
      MaintenanceRow,
      "started_at" | "expires_at" | "started_by"
    >[];
    if (!due) return false;
    await t("maintenance_state").update({
      active: false,
      reason: null,
      operation_id: null,
      message: null,
      started_by: null,
      started_at: null,
      expires_at: null,
      updated_at: t.fn.now(),
    });
    await audit(t, {
      actorId: null,
      action: "maintenance.expired",
      target: "maintenance",
      detail: { since: iso(due.started_at), expiresAt: iso(due.expires_at), startedBy: due.started_by },
      correlationId: ctx?.correlationId,
    });
    return true;
  });
}

/**
 * Para la emisión al entrar en mantenimiento (mejor esfuerzo, fuera de la transacción): marca la sesión activa como
 * parada y pide el stop al streamer. Mientras dure el mantenimiento no se puede arrancar otra (escritura bloqueada) y
 * el reconciliador de la API corta cualquier emisión sin sesión activa.
 */
export async function stopStreamingForMaintenance(db: Db, streamer: StreamerClient | undefined, ctx: Ctx) {
  const marked: { id: string }[] = await db("streaming_sessions")
    .where({ state: "active" })
    .update({ state: "stopped", stopped_at: db.fn.now(), stopped_by: ctx.actorId, stop_reason: "maintenance" })
    .returning("id");
  let streamerStopped: boolean | null = null;
  if (streamer?.configured) {
    try {
      streamerStopped = (await streamer.call("POST", "/control/stop", {})).ok;
    } catch {
      streamerStopped = false;
    }
  }
  for (const s of marked) {
    await audit(db, {
      actorId: ctx.actorId,
      action: "streaming.session.stop",
      target: `streaming:session:${s.id}`,
      detail: { reason: "maintenance", streamerOk: streamerStopped },
      correlationId: ctx.correlationId,
    });
  }
  return { sessionsStopped: marked.length, streamerStopped };
}

function parseMessage(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 300)
    throw badRequest("message debe ser un texto de hasta 300 caracteres");
  return redactError(raw.trim()) || null;
}

/** V1 ADM-7 · Duración en minutos del mantenimiento manual: entero en [MIN, MAX]; sin valor, la de por defecto. */
export function parseDurationMinutes(raw: unknown): number {
  if (raw === undefined || raw === null) return MAINTENANCE_DEFAULT_MINUTES;
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < MAINTENANCE_MIN_MINUTES ||
    raw > MAINTENANCE_MAX_MINUTES
  ) {
    throw badRequest(
      `durationMinutes debe ser un entero entre ${MAINTENANCE_MIN_MINUTES} y ${MAINTENANCE_MAX_MINUTES} (duración máxima)`,
    );
  }
  return raw;
}

/**
 * Entrar en mantenimiento a mano, con MOTIVO obligatorio (V1 ADM-7) y duración máxima: caduca solo al cumplirse. Con
 * un mantenimiento manual ya activo, renueva motivo y caducidad (`maintenance.extend`); con una restauración en curso
 * no cambia nada. La reautenticación la hace la ruta.
 */
export async function enterMaintenance(
  db: Db,
  ctx: Ctx,
  rawMessage: unknown,
  streamer?: StreamerClient,
  rawDuration?: unknown,
) {
  const message = parseMessage(rawMessage);
  if (!message) throw badRequest("message (motivo del mantenimiento) es obligatorio");
  const minutes = parseDurationMinutes(rawDuration);
  await expireMaintenanceIfDue(db, ctx);
  const outcome = await db.transaction(async (trx): Promise<"entered" | "extended" | "unchanged"> => {
    const t = trx as unknown as Db;
    const cur = (await t("maintenance_state").forUpdate().first()) as MaintenanceRow;
    const expiresAt = t.raw("now() + make_interval(mins => ?)", [minutes]);
    if (cur.active && cur.reason !== "manual") return "unchanged";
    if (cur.active) {
      await t("maintenance_state").update({ message, expires_at: expiresAt, updated_at: t.fn.now() });
      await audit(t, {
        actorId: ctx.actorId,
        action: "maintenance.extend",
        target: "maintenance",
        detail: { reason: "manual", durationMinutes: minutes, reauth: true },
        correlationId: ctx.correlationId,
      });
      return "extended";
    }
    await t("maintenance_state").update({
      active: true,
      reason: "manual",
      operation_id: null,
      message,
      started_by: ctx.actorId,
      started_at: t.fn.now(),
      expires_at: expiresAt,
      updated_at: t.fn.now(),
    });
    await audit(t, {
      actorId: ctx.actorId,
      action: "maintenance.enter",
      target: "maintenance",
      detail: { reason: "manual", durationMinutes: minutes, reauth: true },
      correlationId: ctx.correlationId,
    });
    return "entered";
  });
  const changed = outcome === "entered";
  const streaming = changed ? await stopStreamingForMaintenance(db, streamer, ctx) : null;
  return { changed, extended: outcome === "extended", maintenance: await getMaintenance(db), streaming };
}

/**
 * Salir del mantenimiento desde la web. Nunca deja el sistema bloqueado para siempre:
 *  - una restauración viva aún NO tomada (`pending`) se CANCELA (no llegó a tocar nada);
 *  - una en curso con el lease VIVO ⇒ 409 `restore_in_progress` (el ejecutor está escribiendo: salir ahora
 *    rompería la restauración); termina sola (o vuelve a la copia previa) y sale del mantenimiento;
 *  - una en curso con el lease CADUCADO (ejecutor muerto) se marca `failed` y se sale: los datos quedan como los
 *    dejó, y el resultado de la orden dice qué copia previa usar para volver atrás desde «Backups».
 */
export async function exitMaintenance(db: Db, ctx: Ctx) {
  await expireMaintenanceIfDue(db, ctx);
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const cur = (await t("maintenance_state").forUpdate().first()) as MaintenanceRow;
    if (!cur.active) return { changed: false, maintenance: await getMaintenance(t), released: null };
    let released: { operationId: string; status: string } | null = null;
    const ops = (await t("admin_operations")
      .where({ kind: "restore.live" })
      .whereIn("status", ["pending", "running"])
      .forUpdate()) as OpRow[];
    // El lease se compara con el reloj de la BD (el mismo con el que lo renueva el ejecutor), no con el de la API.
    const liveIds = new Set(
      (
        (await t("admin_operations")
          .where({ kind: "restore.live", status: "running" })
          .where("lease_expires_at", ">", t.fn.now())
          .select("id")) as { id: string }[]
      ).map((r) => r.id),
    );
    for (const op of ops) {
      if (liveIds.has(op.id)) {
        throw conflict(
          "restore_in_progress",
          "Hay una restauración en curso: el modo mantenimiento se cerrará solo al terminar (o al volver a la copia previa)",
          { operationId: op.id },
        );
      }
      if (op.status === "pending") {
        await t("admin_operations")
          .where({ id: op.id, status: "pending" })
          .update({ status: "cancelled", finished_at: t.fn.now() });
        await audit(t, {
          actorId: ctx.actorId,
          action: "admin.op.cancelled",
          target: `operation:${op.id}`,
          detail: { kind: op.kind, reason: "maintenance_exit" },
          correlationId: ctx.correlationId,
        });
        released = { operationId: op.id, status: "cancelled" };
      } else {
        await t("admin_operations")
          .where({ id: op.id, status: "running" })
          .update({
            status: "failed",
            result: JSON.stringify({
              ...((op.result as object | null) ?? {}),
              error: "lease_expired_maintenance_exit",
            }),
            finished_at: t.fn.now(),
            lease_expires_at: null,
          });
        await audit(t, {
          actorId: ctx.actorId,
          action: "admin.op.failed",
          target: `operation:${op.id}`,
          detail: { kind: op.kind, reason: "lease_expired_maintenance_exit" },
          correlationId: ctx.correlationId,
        });
        released = { operationId: op.id, status: "failed" };
      }
    }
    await t("maintenance_state").update({
      active: false,
      reason: null,
      operation_id: null,
      message: null,
      started_by: null,
      started_at: null,
      expires_at: null,
      updated_at: t.fn.now(),
    });
    await audit(t, {
      actorId: ctx.actorId,
      action: "maintenance.exit",
      target: "maintenance",
      detail: { previousReason: cur.reason, operationId: cur.operation_id, released, reauth: true },
      correlationId: ctx.correlationId,
    });
    return { changed: true, maintenance: await getMaintenance(t), released };
  });
}

// ----------------------------------------------------------------------------------------------------- órdenes

function strictParams(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  const o = raw === undefined || raw === null ? {} : raw;
  if (typeof o !== "object" || Array.isArray(o)) throw badRequest("el cuerpo debe ser un objeto JSON");
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw badRequest(`campo no admitido: ${k}`);
  return o as Record<string, unknown>;
}

/** Parámetros de cada tipo: sólo un snapshot de la lista y enteros con rango (el ejecutor los vuelve a validar). */
function paramsFor(
  kind: Exclude<BackupKind, "restore.live">,
  body: Record<string, unknown>,
  st: ExecutorStateRow | null,
) {
  if (kind === "backup.run")
    return { params: {}, summary: "Copia completa ahora (BD, volúmenes y secretos cifrados)." };
  if (kind === "backup.verify") {
    let pct = DEFAULT_READ_DATA_PERCENT;
    if (body.readDataPercent !== undefined) {
      if (
        !Number.isInteger(body.readDataPercent) ||
        (body.readDataPercent as number) < 0 ||
        (body.readDataPercent as number) > 100
      ) {
        throw badRequest("readDataPercent debe ser un entero entre 0 y 100");
      }
      pct = body.readDataPercent as number;
    }
    const snap = body.snapshotId === undefined ? null : resolveSnapshot(st, body.snapshotId);
    return {
      params: { readDataPercent: pct, ...(snap ? { snapshotId: snap.id } : {}) },
      summary: snap
        ? `restic check con lectura del ${pct} % y verificación del manifest del snapshot ${snap.shortId}.`
        : `restic check con lectura del ${pct} % de los datos.`,
    };
  }
  const snap = resolveSnapshot(st, body.snapshotId);
  return {
    params: { snapshotId: snap.id },
    summary: `Ensayo aislado del snapshot ${snap.shortId}: se restaura en un directorio temporal, se verifica y se borra. No toca la BD viva ni los volúmenes.`,
  };
}

async function lockFamily(t: Db, now: Date) {
  await t.raw("SELECT pg_advisory_xact_lock(hashtext(?))", [BACKUP_FAMILY_LOCK]);
  const busy = (await t("admin_operations")
    .whereIn("kind", BACKUP_KINDS as unknown as string[])
    .whereIn("status", ["awaiting_confirmation", "pending", "running"])
    .first("id", "kind", "status")) as { id: string; kind: string; status: string } | undefined;
  if (busy) {
    throw conflict(
      "backup_busy",
      `Ya hay una operación de copias en marcha (${busy.kind}, ${busy.status}): espera a que termine`,
      {
        operationId: busy.id,
      },
    );
  }
  const st = await executorState(t);
  if (!executorAlive(st, now)) {
    throw conflict(
      "executor_unavailable",
      "El servicio de copias no está respondiendo (sin latido reciente): no se puede encargar la operación",
    );
  }
  return st;
}

function uniqueViolation(e: unknown): never {
  if ((e as { code?: string }).code === "23505") {
    throw conflict("backup_busy", "Ya hay una operación de copias en marcha: espera a que termine");
  }
  throw e;
}

/** Copia ahora, verificación o ensayo aislado: no destructivas, sin confirmación; quedan auditadas. */
export async function requestBackupOperation(
  db: Db,
  ctx: Ctx,
  kind: Exclude<BackupKind, "restore.live">,
  rawBody: unknown,
  now: Date = new Date(),
) {
  const allowed =
    kind === "backup.verify" ? ["snapshotId", "readDataPercent"] : kind === "restore.rehearsal" ? ["snapshotId"] : [];
  const body = strictParams(rawBody, allowed);
  try {
    const row = await db.transaction(async (trx) => {
      const t = trx as unknown as Db;
      const st = await lockFamily(t, now);
      const { params, summary } = paramsFor(kind, body, st);
      const [ins]: OpRow[] = await t("admin_operations")
        .insert({
          kind,
          params: JSON.stringify(params),
          status: "pending",
          requested_by: ctx.actorId,
          impact: JSON.stringify({ summary, counts: {} }),
        })
        .returning("*");
      await audit(t, {
        actorId: ctx.actorId,
        action: "admin.op.requested",
        target: `operation:${ins!.id}`,
        detail: { kind, params, impactClass: "none" },
        correlationId: ctx.correlationId,
      });
      return ins!;
    });
    return backupOperationView(row, now);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    return uniqueViolation(e);
  }
}

/** Snapshot y frase que la ruta necesita ANTES de crear nada (la frase se comprueba contra este snapshot). */
export async function liveRestoreTarget(db: Db, rawBody: unknown): Promise<{ snapshot: SnapshotView; phrase: string }> {
  const body = strictParams(rawBody, ["snapshotId", "confirmPhrase", "password", "totp"]);
  const snapshot = resolveSnapshot(await executorState(db), body.snapshotId);
  return { snapshot, phrase: restorePhrase(snapshot.shortId) };
}

/**
 * Restauración viva. La RUTA ya ha hecho la reautenticación fuerte y comprobado la frase. Aquí, en UNA transacción:
 * la orden nace confirmada por ese admin (`awaiting_confirmation → pending`, como exige el trigger de la BD) y el
 * modo mantenimiento se activa ligado a ella. Si ya había mantenimiento manual, se conserva al terminar.
 */
export async function requestLiveRestore(
  db: Db,
  ctx: Ctx,
  snapshot: SnapshotView,
  streamer?: StreamerClient,
  now: Date = new Date(),
) {
  let row: OpRow;
  await expireMaintenanceIfDue(db, ctx);
  try {
    row = await db.transaction(async (trx) => {
      const t = trx as unknown as Db;
      const st = await lockFamily(t, now);
      const snap = resolveSnapshot(st, snapshot.id); // la lista pudo cambiar entre la comprobación y aquí
      const cur = (await t("maintenance_state").forUpdate().first()) as MaintenanceRow;
      // REV359-F2 · un mantenimiento ligado a una restauración que YA NO está activa (el ejecutor murió, falló o no pudo
      // volver atrás) NO bloquea: el admin reintenta o vuelve a la copia previa SIN abrir antes las escrituras. Sólo una
      // restauración aún viva lo impide (y el cerrojo de familia ya lo cubre).
      let exitMaintenance = !cur.active;
      if (cur.active && cur.reason === "restore") {
        const linked = cur.operation_id
          ? ((await t("admin_operations").where({ id: cur.operation_id }).first("status", "params")) as
              { status: string; params: Record<string, unknown> } | undefined)
          : undefined;
        if (linked && ["awaiting_confirmation", "pending", "running"].includes(linked.status)) {
          throw conflict("restore_in_progress", "Ya hay una restauración en curso");
        }
        // Al terminar bien se sale del mantenimiento sólo si la restauración interrumpida también lo habría hecho.
        exitMaintenance = linked?.params?.exitMaintenance !== false;
      }
      const params = { snapshotId: snap.id, exitMaintenance };
      const phrase = restorePhrase(snap.shortId);
      const impact = {
        summary:
          `Restaura la BD y los volúmenes de datos al snapshot ${snap.shortId}` +
          (snap.time ? ` (${snap.time})` : "") +
          ". Antes se hace y se verifica una copia previa automática; si algo falla se vuelve a ella. " +
          "Durante la operación la plataforma queda en modo mantenimiento.",
        counts: {},
      };
      const [ins]: OpRow[] = await t("admin_operations")
        .insert({
          kind: "restore.live",
          params: JSON.stringify(params),
          status: "awaiting_confirmation",
          requested_by: ctx.actorId,
          impact: JSON.stringify(impact),
          confirm_phrase: phrase,
        })
        .returning("*");
      const [confirmed]: OpRow[] = await t("admin_operations")
        .where({ id: ins!.id, status: "awaiting_confirmation" })
        .update({ status: "pending", confirmed_by: ctx.actorId, confirmed_at: t.fn.now() })
        .returning("*");
      await audit(t, {
        actorId: ctx.actorId,
        action: "admin.op.requested",
        target: `operation:${ins!.id}`,
        detail: { kind: "restore.live", params, impactClass: "irreversible", impact },
        correlationId: ctx.correlationId,
      });
      await audit(t, {
        actorId: ctx.actorId,
        action: "admin.op.confirmed",
        target: `operation:${ins!.id}`,
        detail: { kind: "restore.live", requestedBy: ctx.actorId, reauth: true, phrase: true },
        correlationId: ctx.correlationId,
      });
      // V1 ADM-7 · una restauración no caduca: el mantenimiento manual previo pierde su caducidad (al terminar queda
      // manual SIN caducidad y se sale a mano: nunca se reabre la escritura sola tras restaurar).
      await t("maintenance_state").update({
        active: true,
        reason: "restore",
        operation_id: ins!.id,
        expires_at: null,
        message: cur.message,
        started_by: ctx.actorId,
        started_at: cur.active ? cur.started_at : t.fn.now(),
        updated_at: t.fn.now(),
      });
      await audit(t, {
        actorId: ctx.actorId,
        action: "maintenance.enter",
        target: "maintenance",
        detail: { reason: "restore", operationId: ins!.id, wasActive: cur.active },
        correlationId: ctx.correlationId,
      });
      return confirmed!;
    });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    return uniqueViolation(e);
  }
  const streaming = await stopStreamingForMaintenance(db, streamer, ctx);
  return { operation: backupOperationView(row, now), maintenance: await getMaintenance(db), streaming };
}

// ------------------------------------------------------------------------------------------------------ resumen

export async function getBackupOperation(db: Db, id: string, now: Date = new Date()) {
  const r = (await db("admin_operations")
    .where({ id })
    .whereIn("kind", BACKUP_KINDS as unknown as string[])
    .first()) as OpRow | undefined;
  if (!r) throw notFound();
  return backupOperationView(r, now);
}

/**
 * W-14 · Horario y retención que el servicio de copias APLICA, tal como los publica en `last_run.settings` (sin
 * migración). `null` = servicio anterior a W-14: sigue sólo sus variables de entorno. La fila no es de fiar: se valida.
 */
export function appliedSchedule(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const from = typeof o.nextFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.nextFrom) ? o.nextFrom : null;
  const cron = str(o.activeCron, 100);
  if (cron === null) return null;
  return {
    cron,
    /** Cambio de hora pendiente: rige desde el comienzo de ese día UTC. */
    next: from !== null && typeof o.nextCron === "string" ? { cron: o.nextCron.slice(0, 100), from } : null,
    replayRetentionDays: num(o.replayRetentionDays),
    timeSource: o.timeFromWeb === true ? "web" : "environment",
    retentionSource: o.retentionFromWeb === true ? "web" : "environment",
    status: o.status === "invalid" || o.status === "unreadable" || o.status === "failed" ? o.status : "ok",
  };
}

/** Próxima copia programada teniendo en cuenta un cambio de hora pendiente (cada día UTC lo rige UN solo horario). */
export function nextScheduledRun(
  cron: string | null,
  next: { cron: string; from: string } | null,
  now: Date,
): Date | null {
  const today = nextCronRun(cron, now);
  if (!next) return today;
  const start = new Date(`${next.from}T00:00:00Z`);
  if (Number.isNaN(start.getTime())) return today;
  if (today && now < start && today < start) return today;
  // El minuto anterior: una copia a las 00:00 del primer día también cuenta.
  return nextCronRun(next.cron, new Date(Math.max(now.getTime(), start.getTime() - 60_000)));
}

/** Pantalla «Backups»: estado del ejecutor y del repositorio, última copia, próxima programada, snapshots y órdenes. */
export async function backupsOverview(db: Db, now: Date = new Date()) {
  await expireMaintenanceIfDue(db).catch(() => false);
  const st = await executorState(db);
  const ops = (await db("admin_operations")
    .whereIn("kind", BACKUP_KINDS as unknown as string[])
    .orderBy("created_at", "desc")
    .limit(30)) as OpRow[];
  const views = ops.map((o) => backupOperationView(o, now));
  // Última verificación y último ensayo CORRECTOS por snapshot (lo que la web enseña junto a cada copia).
  const verified = new Map<string, { verifiedAt: string | null; rehearsedAt: string | null }>();
  for (const o of [...views].reverse()) {
    const sid = typeof o.params.snapshotId === "string" ? o.params.snapshotId : null;
    if (!sid || o.status !== "done") continue;
    const cur = verified.get(sid) ?? { verifiedAt: null, rehearsedAt: null };
    if (o.kind === "backup.verify") cur.verifiedAt = o.finishedAt;
    if (o.kind === "restore.rehearsal") cur.rehearsedAt = o.finishedAt;
    verified.set(sid, cur);
  }
  const lastRun = (st?.last_run ?? {}) as Record<string, unknown>;
  const repo = (st?.repo ?? {}) as Record<string, unknown>;
  const applied = appliedSchedule(lastRun.settings);
  const snapshots = snapshotViews(st?.snapshots).map((s) => ({
    ...s,
    restorable: s.tags.includes("s9-arena-data"),
    verifiedAt: verified.get(s.id)?.verifiedAt ?? null,
    rehearsedAt: verified.get(s.id)?.rehearsedAt ?? null,
    restorePhrase: s.tags.includes("s9-arena-data") ? restorePhrase(s.shortId) : null,
  }));
  const active = views.find((o) => ["awaiting_confirmation", "pending", "running"].includes(o.status)) ?? null;
  return {
    executor: {
      alive: executorAlive(st, now),
      heartbeatAt: iso(st?.heartbeat_at ?? null),
    },
    schedule: {
      cron: st?.schedule ?? null,
      timezone: "UTC",
      nextRunAt: iso(nextScheduledRun(st?.schedule ?? null, applied?.next ?? null, now)),
      retention: st?.retention ?? null,
      applied,
    },
    repository: {
      ok: typeof repo.ok === "boolean" ? repo.ok : null,
      checkedAt: typeof repo.checkedAt === "string" ? repo.checkedAt : null,
      error: typeof repo.error === "string" ? redactError(repo.error) : null,
    },
    lastBackup: {
      exitCode: num(lastRun.exitCode),
      outcome: str(lastRun.outcome, 40),
      finishedAt: typeof lastRun.finishedAt === "string" ? lastRun.finishedAt : null,
      lastSuccessAt: typeof lastRun.lastSuccessAt === "string" ? lastRun.lastSuccessAt : null,
      durationSeconds: num(lastRun.durationSeconds),
      sources: sanitizeResult(lastRun.sources ?? null),
    },
    snapshots,
    snapshotsAt: iso(st?.snapshots_at ?? null),
    activeOperation: active,
    operations: views,
    maintenance: await getMaintenance(db),
  };
}
