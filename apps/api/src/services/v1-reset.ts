/**
 * V1 ADM-7 · Reset previo a V1 desde la web: la librería de #295 (`competitive-reset.ts`) como operación IRREVERSIBLE
 * del marco `admin_operations` (tipo dedicado `maintenance.reset_v1`). D-OP-44: UN admin, sin consola ni segundo admin.
 *
 * FLUJO
 *  1. `previewReset` (dry-run OBLIGATORIO): con las precondiciones cumplidas ejecuta TODO el reset dentro de una
 *     transacción y hace ROLLBACK. Devuelve los recuentos por tabla, la huella del esquema, la HUELLA DEL PLAN
 *     (esquema + recuentos + lista exacta de batallas) y los torneos que se borran; crea la orden
 *     `awaiting_confirmation` con su token de UN solo uso, su caducidad y la frase literal que fija el servidor.
 *  2. `confirmReset` (la ruta ya exigió REAUTENTICACIÓN fuerte): el MISMO admin que la pidió, con el token, la frase
 *     y la huella del plan que vio. La orden pasa a `pending`, después a `running` con lease, y se ejecuta EN ESTA
 *     MISMA PETICIÓN: una sola transacción con los DELETE por orden de FK, la marca en `audit_log` y el cierre de la
 *     orden (`done`). Dentro de esa transacción, tras los bloqueos, se vuelven a comprobar las precondiciones y se
 *     recalcula la huella del plan: si algo cambió desde el dry-run, se rechaza sin tocar nada (la orden queda
 *     `failed` con el motivo).
 *
 * PRECONDICIONES (en la preview y otra vez dentro de la transacción del apply)
 *  - modo mantenimiento MANUAL activo y sin caducar (se bloquea `maintenance_state` en EXCLUSIVE: nadie sale a mitad);
 *  - una copia de ADM-6 (`backup.run` con éxito) EMPEZADA dentro de esta ventana de mantenimiento, de menos de
 *    `RESET_BACKUP_MAX_AGE_HOURS`, y VERIFICADA después (`backup.verify` con su manifest, o un ensayo aislado) sobre
 *    ese mismo snapshot: con las escrituras bloqueadas, esa copia contiene exactamente lo que se va a borrar;
 *  - ninguna batalla ni trabajo en curso (`running`); los trabajos en cola no los reclama nadie en mantenimiento y,
 *    si son competitivos, se borran;
 *  - el reset no se ha aplicado ya (marca única en audit_log).
 *
 * SE CONSERVA: cuentas, bots, versiones (las `frozen` siguen `frozen`), loadouts, equipos, mapas, configuración,
 * credenciales selladas y `audit_log` entero (gana la marca). LOS FICHEROS DE REPLAY NO SE TOCAN: ver
 * docs/operations/v1-reset.md («Replays del formato antiguo»).
 *
 * La auditoría nunca lleva secretos: ni contraseña, ni TOTP, ni el token de confirmación (sólo se guarda su hash).
 */
import { hostname } from "node:os";
import type { Knex } from "knex";
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.js";
import { RESET_OPERATION_KIND } from "../db/migrations.js";
import {
  CONFIRM_TTL_MS,
  confirmOperation,
  insertConfirmableOperation,
  operationView,
  type Ctx,
} from "../settings/admin-operations.js";
import { expireMaintenanceIfDue, getMaintenance, MAINTENANCE_EFFECTIVE_SQL } from "./admin-backups.js";
import {
  INVENTORY,
  RESET_STEPS,
  resetAlreadyApplied,
  runReset,
  type ResetOptions,
  type ResetReport,
} from "./competitive-reset.js";

export { RESET_OPERATION_KIND };
/** Antigüedad máxima de la copia verificada que exige el reset. */
export const RESET_BACKUP_MAX_AGE_HOURS = 6;
/** Lease de la orden mientras se ejecuta en la API (el reset dura segundos; si la API muere, caduca y se libera). */
export const RESET_LEASE_MS = 10 * 60_000;

export const resetPhrase = (rows: number, planFingerprint: string) =>
  `RESETEAR ${rows} FILAS ${planFingerprint.slice(5, 13)}`;

// ------------------------------------------------------------------------------------------- precondiciones

export interface VerifiedBackup {
  runOperationId: string;
  snapshotId: string;
  shortId: string;
  startedAt: string;
  finishedAt: string;
  verifiedBy: "backup.verify" | "restore.rehearsal";
  verifyOperationId: string;
  verifiedAt: string;
}

export interface ResetPreconditions {
  ok: boolean;
  failures: { code: string; message: string }[];
  maintenance: Awaited<ReturnType<typeof getMaintenance>>;
  backup: VerifiedBackup | null;
  runningBattles: number;
  runningJobs: number;
  alreadyApplied: boolean;
}

const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

/** Copia de ADM-6 válida para el reset (ver cabecera), o null. Se evalúa con el reloj de la BD. */
async function verifiedBackup(t: Db | Knex.Transaction, maintenanceStart: Date | null): Promise<VerifiedBackup | null> {
  if (!maintenanceStart) return null;
  const r = await t.raw(
    `SELECT r.id AS run_id, r.result->>'snapshotId' AS snapshot_id, r.started_at, r.finished_at,
            v.id AS verify_id, v.kind AS verify_kind, v.finished_at AS verified_at
       FROM admin_operations r
       JOIN LATERAL (
         SELECT x.id, x.kind, x.finished_at FROM admin_operations x
          WHERE x.status = 'done' AND x.finished_at >= r.finished_at
            AND x.params->>'snapshotId' = r.result->>'snapshotId'
            AND ((x.kind = 'backup.verify' AND x.result->>'check' = 'ok' AND x.result->>'manifest' = 'ok')
                 OR x.kind = 'restore.rehearsal')
          ORDER BY x.finished_at DESC LIMIT 1) v ON true
      WHERE r.kind = 'backup.run' AND r.status = 'done' AND r.result->>'outcome' = 'success'
        AND r.result->>'snapshotId' ~ '^[0-9a-f]{8,64}$'
        AND r.started_at >= ? AND r.finished_at > now() - make_interval(hours => ?)
      ORDER BY r.finished_at DESC LIMIT 1`,
    [maintenanceStart, RESET_BACKUP_MAX_AGE_HOURS],
  );
  const x = r.rows[0];
  if (!x) return null;
  return {
    runOperationId: x.run_id,
    snapshotId: x.snapshot_id,
    shortId: String(x.snapshot_id).slice(0, 8),
    startedAt: iso(x.started_at)!,
    finishedAt: iso(x.finished_at)!,
    verifiedBy: x.verify_kind,
    verifyOperationId: x.verify_id,
    verifiedAt: iso(x.verified_at)!,
  };
}

/** Precondiciones del reset (fuera o DENTRO de la transacción del apply; nunca modifica nada). */
export async function resetPreconditions(t: Db | Knex.Transaction): Promise<ResetPreconditions> {
  const failures: { code: string; message: string }[] = [];
  const m = (await t("maintenance_state")
    .select("reason", "started_at", t.raw(`(${MAINTENANCE_EFFECTIVE_SQL}) AS effective`))
    .first()) as { reason: string | null; started_at: Date | null; effective: boolean } | undefined;
  const maintenance = await getMaintenance(t as Db);
  if (!m?.effective) {
    failures.push({
      code: "maintenance_required",
      message: "Activa antes el modo mantenimiento (y que no haya caducado): el reset lo exige",
    });
  } else if (m.reason !== "manual") {
    failures.push({
      code: "restore_in_progress",
      message: "Hay una restauración en curso: espera a que termine",
    });
  }
  const backup = m?.effective && m.reason === "manual" ? await verifiedBackup(t, m.started_at) : null;
  // R364-05 · la copia exigida debe CONTENER lo que se borra: si algo competitivo cambió después de empezar la copia
  // (una batalla que estaba en curso y terminó, o un trabajo que avanzó), la copia no lo tiene y no sirve para
  // deshacer el reset. Se exige otra copia (y su verificación).
  if (backup) {
    const [{ n: changed }] = (
      await t.raw(
        `SELECT (
           (SELECT count(*) FROM battles
             WHERE (started_at IS NOT NULL AND started_at > ?) OR (finished_at IS NOT NULL AND finished_at > ?))
         + (SELECT count(*) FROM jobs WHERE kind <> 'bot_build' AND updated_at > ?)
         )::int AS n`,
        [backup.startedAt, backup.startedAt, backup.startedAt],
      )
    ).rows as { n: number }[];
    if (changed) {
      failures.push({
        code: "backup_stale",
        message:
          `La copia ${backup.shortId} no contiene ${changed} cambio(s) del historial competitivo posteriores a su ` +
          `inicio (una batalla o un trabajo que seguía en curso): haz y verifica otra copia ahora`,
      });
    }
  }
  if (m?.effective && m.reason === "manual" && !backup) {
    failures.push({
      code: "verified_backup_required",
      message:
        `Falta una copia VERIFICADA reciente: haz en «Backups» una copia DENTRO de este mantenimiento (de menos de ` +
        `${RESET_BACKUP_MAX_AGE_HOURS} h) y verifícala (verificación con su snapshot o ensayo aislado)`,
    });
  }
  const one = async (sql: string) => Number((await t.raw(sql)).rows[0].n);
  const runningBattles = await one(`SELECT count(*)::int AS n FROM battles WHERE status = 'running'`);
  if (runningBattles) {
    failures.push({
      code: "battles_running",
      message: `Hay ${runningBattles} batalla(s) en curso: espera a que terminen`,
    });
  }
  const runningJobs = await one(`SELECT count(*)::int AS n FROM jobs WHERE status = 'running'`);
  if (runningJobs) {
    failures.push({ code: "jobs_running", message: `Hay ${runningJobs} trabajo(s) en curso: espera a que terminen` });
  }
  const alreadyApplied = await resetAlreadyApplied(t);
  if (alreadyApplied) failures.push({ code: "already_applied", message: "El reset previo a V1 ya se aplicó" });
  return { ok: failures.length === 0, failures, maintenance, backup, runningBattles, runningJobs, alreadyApplied };
}

// ----------------------------------------------------------------------------------------------------- órdenes

interface OpRow {
  id: string;
  kind: string;
  status: string;
  requested_by: string | null;
  impact: Record<string, unknown>;
  params: Record<string, unknown>;
  lease_expires_at: Date | null;
}

/** Una orden de reset `running` cuyo lease caducó (la API murió a mitad): nada se confirmó, se marca fallida. */
async function reapStaleReset(db: Db, ctx: Ctx): Promise<void> {
  const stale: { id: string }[] = await db("admin_operations")
    .where({ kind: RESET_OPERATION_KIND, status: "running" })
    .where("lease_expires_at", "<=", db.fn.now())
    .update({
      status: "failed",
      result: JSON.stringify({ status: "LEASE_EXPIRED", error: "la API dejó de ejecutar el reset a mitad" }),
      finished_at: db.fn.now(),
      lease_owner: null,
      lease_expires_at: null,
    })
    .returning("id");
  for (const s of stale) {
    await audit(db, {
      actorId: null,
      action: "admin.op.failed",
      target: `operation:${s.id}`,
      detail: { kind: RESET_OPERATION_KIND, reason: "lease_expired" },
      correlationId: ctx.correlationId,
    });
  }
}

/** Resumen sin secretos del informe de la librería (lo que se guarda en la orden y se devuelve). */
function summary(rep: ResetReport) {
  const counts: Record<string, { before: number; after: number }> = {};
  for (const [table, spec] of Object.entries(INVENTORY)) {
    if (spec.klass === "PRESERVE" && table !== "audit_log") continue;
    if (rep.before?.[table] && rep.after?.[table]) {
      counts[table] = { before: rep.before[table].count, after: rep.after[table].count };
    }
  }
  return {
    status: rep.status,
    fingerprint: rep.fingerprint ?? null,
    planFingerprint: rep.planFingerprint ?? null,
    deleted: rep.deleted ?? {},
    counts,
    battles: rep.battles ?? null,
    frozenVersions: rep.frozenVersions ?? null,
    tournaments: (rep.tournaments ?? []).map((t) => ({
      id: t.id,
      name: t.name,
      state: t.state,
      entries: t.entries,
      battles: t.battles,
      terminal: t.terminal,
      stuck: t.stuck,
    })),
    guardFailures: rep.guardFailures,
    verifyFailures: rep.verifyFailures,
    postCommit: rep.postCommit ?? null,
    error: rep.error ?? null,
  };
}

/** Por qué no se hizo, para quien lo pidió. Si lo impidió un error, el original va al registro de la API. */
function rejection(rep: ResetReport): string {
  if (rep.error)
    console.error(JSON.stringify({ level: "error", service: "api", msg: "reset_rejected", error: rep.error }));
  const why = rep.errorReason ?? [...rep.guardFailures, ...rep.verifyFailures].join(". ");
  return `El reset no se ha hecho y no se ha borrado nada: ${why}`;
}

/** Plan de borrado tal cual se ejecuta (orden por FK), para la pantalla. */
export const RESET_PLAN = RESET_STEPS.map((s) => s.table);

/** Estado para la pantalla «Mantenimiento»: modo, precondiciones, orden activa y la última. */
export async function resetStatus(db: Db, ctx: Ctx = { actorId: null }) {
  await expireMaintenanceIfDue(db, ctx).catch(() => false);
  await reapStaleReset(db, ctx);
  const pre = await resetPreconditions(db);
  const ops = await db("admin_operations")
    .where({ kind: RESET_OPERATION_KIND })
    .orderBy("created_at", "desc")
    .limit(10);
  const views = ops.map(operationView);
  return {
    maintenance: pre.maintenance,
    preconditions: pre,
    plan: RESET_PLAN,
    preserved: Object.entries(INVENTORY)
      .filter(([, s]) => s.klass === "PRESERVE")
      .map(([t]) => t),
    activeOperation: views.find((o) => ["awaiting_confirmation", "pending", "running"].includes(o.status)) ?? null,
    operations: views,
    backupMaxAgeHours: RESET_BACKUP_MAX_AGE_HOURS,
  };
}

/** Guardas extra DENTRO de la transacción del apply/dry-run (tras los bloqueos): las precondiciones. */
async function inTrxPreconditions(trx: Knex.Transaction): Promise<string[]> {
  const pre = await resetPreconditions(trx);
  // `already_applied` lo informa la propia librería (ALREADY_APPLIED); el resto, como guardas.
  return pre.failures.filter((f) => f.code !== "already_applied").map((f) => `precondición ${f.code}: ${f.message}`);
}

function libOptions(): Pick<ResetOptions, "allowQueuedJobs" | "lockTables" | "extraGuards"> {
  return { allowQueuedJobs: true, lockTables: ["maintenance_state"], extraGuards: inTrxPreconditions };
}

export interface V1ResetDeps {
  /** SÓLO TESTS: ganchos de la librería (bloqueos, COMMIT…). */
  testHooks?: ResetOptions["testHooks"];
}

/**
 * Paso 1 · dry-run obligatorio y orden irreversible `awaiting_confirmation`. Rechaza (409 `reset_preconditions`) si
 * no se cumplen las precondiciones. Una simulación anterior aún sin confirmar del mismo tipo se cancela (la nueva la
 * sustituye: sólo vale la última huella).
 */
export async function previewReset(db: Db, ctx: Ctx, deps: V1ResetDeps = {}) {
  await expireMaintenanceIfDue(db, ctx).catch(() => false);
  await reapStaleReset(db, ctx);
  const pre = await resetPreconditions(db);
  if (!pre.ok) {
    throw new ApiError(409, "reset_preconditions", pre.failures.map((f) => f.message).join(". "), {
      failures: pre.failures,
    });
  }
  const busy = await db("admin_operations")
    .where({ kind: RESET_OPERATION_KIND })
    .whereIn("status", ["pending", "running"])
    .first("id");
  if (busy) throw conflict("operation_in_progress", "Ya hay un reset en ejecución", { operationId: busy.id });
  const rep = await runReset(db, { mode: "dry-run", ...libOptions(), testHooks: deps.testHooks });
  if (rep.status !== "DRY_RUN_OK") {
    throw new ApiError(409, "reset_rejected", rejection(rep), {
      status: rep.status,
      guardFailures: rep.guardFailures,
      verifyFailures: rep.verifyFailures,
    });
  }
  const sum = summary(rep);
  const rows = Object.values(rep.deleted ?? {}).reduce((a, n) => a + n, 0);
  const counts: Record<string, number> = { ...(rep.deleted ?? {}) };
  const impact = {
    summary:
      `Borra ${rows} filas del historial competitivo (batallas, participantes, Elo, clasificaciones, partidas, ` +
      `torneos, inscripciones e invitaciones, y sus trabajos de cola). Conserva cuentas, bots, versiones y auditoría. ` +
      `IRREVERSIBLE salvo restaurando la copia ${pre.backup?.shortId ?? ""}.`,
    counts,
    fingerprint: rep.fingerprint,
    planFingerprint: rep.planFingerprint,
    rows,
    tournaments: sum.tournaments,
    battles: sum.battles,
    tables: sum.counts,
    backup: pre.backup,
  };
  const phrase = resetPhrase(rows, rep.planFingerprint!);
  // La simulación anterior sin confirmar (de cualquier admin) queda sustituida.
  const prev: { id: string }[] = await db("admin_operations")
    .where({ kind: RESET_OPERATION_KIND, status: "awaiting_confirmation" })
    .update({ status: "cancelled", confirm_token_hash: null, finished_at: db.fn.now() })
    .returning("id");
  for (const p of prev) {
    await audit(db, {
      actorId: ctx.actorId,
      action: "admin.op.cancelled",
      target: `operation:${p.id}`,
      detail: { kind: RESET_OPERATION_KIND, reason: "superseded_by_new_dry_run" },
      correlationId: ctx.correlationId,
    });
  }
  const { operation, confirmToken } = await insertConfirmableOperation(
    db,
    ctx,
    RESET_OPERATION_KIND,
    {},
    "irreversible",
    impact as unknown as { summary: string; counts: Record<string, number> },
    phrase,
  );
  return {
    operation,
    confirmToken,
    confirmPhrase: phrase,
    confirmTtlSeconds: Math.round(CONFIRM_TTL_MS / 1000),
    dryRun: sum,
    backup: pre.backup,
  };
}

/** Cancela la simulación pendiente de confirmar (también en mantenimiento, por su ruta). */
export async function cancelReset(db: Db, ctx: Ctx, id: string) {
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const [row] = await t("admin_operations")
      .where({ id, kind: RESET_OPERATION_KIND, status: "awaiting_confirmation" })
      .update({ status: "cancelled", confirm_token_hash: null, finished_at: t.fn.now() })
      .returning("*");
    if (!row) {
      const exists = await t("admin_operations").where({ id, kind: RESET_OPERATION_KIND }).first("status");
      if (!exists) throw notFound();
      throw conflict("not_cancellable", `La operación está en estado ${exists.status}`, { status: exists.status });
    }
    await audit(t, {
      actorId: ctx.actorId,
      action: "admin.op.cancelled",
      target: `operation:${id}`,
      detail: { kind: RESET_OPERATION_KIND },
      correlationId: ctx.correlationId,
    });
    return operationView(row);
  });
}

function strictBody(raw: unknown): Record<string, unknown> {
  const o = raw === undefined || raw === null ? {} : raw;
  if (typeof o !== "object" || Array.isArray(o)) throw badRequest("el cuerpo debe ser un objeto JSON");
  for (const k of Object.keys(o)) {
    if (!["confirmToken", "phrase", "fingerprint", "password", "totp"].includes(k)) {
      throw badRequest(`campo no admitido: ${k}`);
    }
  }
  return o as Record<string, unknown>;
}

/**
 * Paso 2 · confirmación y EJECUCIÓN (la ruta ya hizo la reautenticación fuerte). Devuelve la orden final; un rechazo
 * (precondiciones, huella cambiada, guarda o verificación) deja la orden `failed` sin tocar nada y responde 409.
 */
export async function confirmReset(db: Db, ctx: Ctx, id: string, rawBody: unknown, deps: V1ResetDeps = {}) {
  const body = strictBody(rawBody);
  if (typeof body.phrase !== "string" || !body.phrase.trim()) throw badRequest("phrase es obligatoria");
  if (typeof body.fingerprint !== "string" || !body.fingerprint) {
    throw badRequest("fingerprint (huella del plan del dry-run) es obligatoria");
  }
  const op = (await db("admin_operations").where({ id }).first()) as OpRow | undefined;
  if (!op || op.kind !== RESET_OPERATION_KIND) throw notFound();
  // El MISMO admin que hizo el dry-run (modelo de UN administrador: reautenticación + frase + token + huella).
  if (op.requested_by !== ctx.actorId) {
    throw forbidden("Sólo el administrador que hizo el dry-run puede confirmarlo: repite el dry-run");
  }
  const planFp = String(op.impact.planFingerprint ?? "");
  const schemaFp = String(op.impact.fingerprint ?? "");
  if (op.status === "awaiting_confirmation" && body.fingerprint !== planFp) {
    throw conflict(
      "fingerprint_mismatch",
      "La huella no es la de este dry-run: repite el dry-run y vuelve a confirmar",
    );
  }
  // Token de un solo uso + frase literal + caducidad (marco ADM-1) ⇒ `pending`.
  await confirmOperation(
    db,
    ctx,
    id,
    { confirmToken: body.confirmToken, phrase: body.phrase },
    { dedicatedKind: RESET_OPERATION_KIND },
  );
  const owner = `api:${hostname()}:${process.pid}`;
  const [started] = await db("admin_operations")
    .where({ id, status: "pending" })
    .update({
      status: "running",
      lease_owner: owner,
      lease_expires_at: new Date(Date.now() + RESET_LEASE_MS),
      attempts: 1,
      started_at: db.fn.now(),
    })
    .returning("id");
  if (!started) throw conflict("not_pending", "La orden ya no está pendiente");
  await audit(db, {
    actorId: ctx.actorId,
    action: "admin.op.started",
    target: `operation:${id}`,
    detail: { kind: RESET_OPERATION_KIND, executor: "api" },
    correlationId: ctx.correlationId,
  });

  const rep = await runReset(db, {
    mode: "apply",
    confirm: schemaFp,
    confirmPlan: planFp,
    ...libOptions(),
    marker: { actorId: ctx.actorId, detail: { operationId: id, via: "web" } },
    testHooks: deps.testHooks,
    beforeCommit: async (trx, r) => {
      // Cierre de la orden y su auditoría en la MISMA transacción que los DELETE y la marca.
      const [closed] = await trx("admin_operations")
        .where({ id, status: "running", lease_owner: owner })
        .update({
          status: "done",
          result: JSON.stringify(summary({ ...r, status: "APPLIED" })),
          finished_at: trx.fn.now(),
          lease_expires_at: null,
        })
        .returning("id");
      if (!closed) throw new Error("la orden de reset dejó de estar en ejecución por esta API");
      await audit(trx as unknown as Db, {
        actorId: ctx.actorId,
        action: "admin.op.done",
        target: `operation:${id}`,
        detail: { kind: RESET_OPERATION_KIND, deleted: r.deleted ?? {}, planFingerprint: r.planFingerprint },
        correlationId: ctx.correlationId,
      });
    },
  });

  if (rep.status === "APPLIED" || rep.status === "POST_COMMIT_FAILED") {
    if (rep.status === "POST_COMMIT_FAILED") {
      await audit(db, {
        actorId: ctx.actorId,
        action: "maintenance.reset.post_commit_failed",
        target: `operation:${id}`,
        detail: { failures: rep.postCommit?.failures ?? [] },
        correlationId: ctx.correlationId,
      });
    }
    const final = await db("admin_operations").where({ id }).first();
    return { operation: operationView(final), report: summary(rep) };
  }
  if (rep.status === "COMMIT_UNKNOWN") {
    // Resultado desconocido: el lease caducará y la pantalla dirá si la marca está (aplicado) o no.
    throw new ApiError(
      500,
      "reset_commit_unknown",
      "No se sabe si el reset se confirmó: comprueba la marca en «Mantenimiento»",
      {
        operationId: id,
      },
    );
  }
  // Rechazado o fallido ANTES del COMMIT: nada tocado. La orden queda fallida con el motivo.
  await db("admin_operations")
    .where({ id, status: "running", lease_owner: owner })
    .update({
      status: "failed",
      result: JSON.stringify(summary(rep)),
      finished_at: db.fn.now(),
      lease_expires_at: null,
    });
  await audit(db, {
    actorId: ctx.actorId,
    action: "admin.op.failed",
    target: `operation:${id}`,
    detail: { kind: RESET_OPERATION_KIND, status: rep.status, guardFailures: rep.guardFailures },
    correlationId: ctx.correlationId,
  });
  throw new ApiError(
    409,
    "reset_rejected",
    rep.status === "CONFIRM_MISSING"
      ? "Los datos cambiaron desde el dry-run (huella distinta): no se ha tocado nada; repite el dry-run"
      : rejection(rep),
    { operationId: id, status: rep.status, guardFailures: rep.guardFailures, verifyFailures: rep.verifyFailures },
  );
}

// ----------------------------------------------------------------------------------------- CLI (último recurso)

/**
 * `cli.ts reset-v1 <dry-run|apply>`: el MISMO reset y las MISMAS precondiciones (mantenimiento, copia verificada,
 * nada en curso, una sola vez) para cuando la web no está disponible. `apply` exige en el entorno (nunca en argv)
 * `S9_RESET_CONFIRM` = la huella del PLAN que imprimió el `dry-run` sobre ESTA BD. Sin orden en `admin_operations`
 * (no hay admin autenticado): la marca de audit_log lleva `via: "cli"`.
 * Códigos: 0 OK · 1 verificación o error antes del COMMIT · 2 uso, precondición o huella · 3 ya aplicado · 4 tras COMMIT.
 */
export async function resetCli(
  db: Db,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
): Promise<number> {
  const mode = argv[0];
  if (mode !== "dry-run" && mode !== "apply") {
    out("Uso: cli.ts reset-v1 <dry-run|apply>   (apply: S9_RESET_CONFIRM=<huella del plan del dry-run> en el entorno)");
    return 2;
  }
  await expireMaintenanceIfDue(db).catch(() => false);
  const pre = await resetPreconditions(db);
  for (const f of pre.failures) out(`PRECONDICIÓN ${f.code}: ${f.message}`);
  if (pre.alreadyApplied) {
    out(`RESULT ${JSON.stringify({ status: "ALREADY_APPLIED", exitCode: 3 })}`);
    return 3;
  }
  if (!pre.ok) {
    out(`RESULT ${JSON.stringify({ status: "GUARD_FAILED", exitCode: 2 })}`);
    return 2;
  }
  const dry = await runReset(db, { mode: "dry-run", ...libOptions() });
  let rep = dry;
  if (mode === "apply" && dry.status === "DRY_RUN_OK") {
    const confirmPlan = env.S9_RESET_CONFIRM ?? "";
    rep = await runReset(db, {
      mode: "apply",
      confirm: dry.fingerprint,
      confirmPlan,
      ...libOptions(),
      marker: { actorId: null, detail: { via: "cli" } },
    });
  }
  out(`MODO ${mode} · huella del esquema ${rep.fingerprint ?? "-"} · huella del plan ${rep.planFingerprint ?? "-"}`);
  if (pre.backup) out(`copia verificada: ${pre.backup.shortId} (${pre.backup.verifiedBy} ${pre.backup.verifiedAt})`);
  for (const [t, n] of Object.entries(rep.deleted ?? {})) out(`  DELETE ${t}: ${n}`);
  for (const g of rep.guardFailures) out(`GUARDA: ${g}`);
  for (const v of rep.verifyFailures) out(`VERIFICACIÓN: ${v}`);
  for (const p of rep.postCommit?.failures ?? []) out(`POST-COMMIT: ${p}`);
  if (rep.error) out(`ERROR: ${rep.error}`);
  out(`RESULT ${JSON.stringify({ status: rep.status, exitCode: rep.exitCode, planFingerprint: rep.planFingerprint })}`);
  return rep.exitCode;
}
