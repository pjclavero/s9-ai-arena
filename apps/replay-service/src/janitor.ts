/**
 * V1 REPLAYS · PR-6 · Janitor del replay-service: limpieza programada, retención, papelera y reconciliación.
 *
 * PLANIFICACIÓN. `setTimeout` (nunca `setInterval`): al terminar cada pasada se relee
 * `replays.janitor.interval_minutes` y se programa la siguiente. Mientras espera, un sondeo (`pollMs`, 30 s)
 * relee la frecuencia y, si cambió, REPROGRAMA la próxima pasada desde el final de la última (en caliente, sin
 * reiniciar). Una sola instancia trabaja a la vez: cada pasada toma `pg_try_advisory_lock` en una conexión
 * propia; si otro replay-service lo tiene, la pasada termina como `locked` sin tocar nada.
 *
 * ORDEN DE CADA PASADA (diseño 3.4), con una INSTANTÁNEA de la configuración tomada al empezar:
 *   1. Parciales de intentos muertos (`.partial/`): siempre, también con el janitor apagado y en la ventana.
 *   2. Reconciliación BD ↔ disco: ficheros finales sin fila (huérfanos), filas sin fichero, incompletos (sin pie
 *      válido), formato antiguo y entradas inseguras. Informa; sólo MUEVE a `.quarantine/` los incompletos
 *      (siempre) y los huérfanos válidos (sólo con el janitor encendido), pasada la gracia, fuera de la ventana.
 *   3-6. SÓLO con `janitor.enabled = true` y FUERA de la ventana silenciosa:
 *      3. retención por clase → papelera (`published → trashed`, abortando si supera el tope por pasada);
 *      4. ficheros de filas `trashed` que siguen en la raíz → `.trash/`;
 *      5. papelera vencida → purga física (`trashed → purged`);
 *      6. `participants.diagnostics = NULL` pasada `retention.logs_days`.
 *   7. Auditoría (`replay.retention.run`) y estado (`replay_janitor_state`).
 *
 * PR-7 · ACCIONES DEL ADMIN (la API no toca ficheros, supuesto S-1):
 *   - RESTAURAR (`restore_requested_at`): devuelve los ficheros de `.trash/` a la raíz y publica de nuevo. No borra
 *     nada, así que se hace TAMBIÉN con el janitor apagado (nunca en la ventana silenciosa).
 *   - PURGAR (`purge_requested_at`): borrado físico inmediato de un replay de la papelera, sin esperar a
 *     `trash_days` (pasada la gracia mínima de 15 min desde que entró). Sólo con el janitor ENCENDIDO, como toda purga.
 *   Cada movimiento y cada purga se hacen con la fila BLOQUEADA (FOR UPDATE): una restauración concurrente espera y
 *   ve el estado final (nunca publica un replay cuyos ficheros están en `.trash/` o ya se borraron).
 *
 * FALLO SEGURO. Configuración ilegible ⇒ no borra nada (`settings_unreadable`). Nunca toca un replay protegido,
 * uno de una batalla no terminada, uno con estadísticas pendientes ni nada fuera del volumen (ver janitor-fs.ts).
 * Un fichero que no se puede comprobar se deja y se cuenta en `unsafe`.
 */
import type { Knex } from "knex";
import { newJanitorOwner } from "./janitor-owner.js";
import { S9rReader } from "./s9r/reader.js";
import { IncompleteReplayError, CorruptReplayError, UnsupportedFormatError } from "./s9r/errors.js";
import {
  FINAL_RE,
  LEGACY_RE,
  PARTIAL_DIR,
  PARTIAL_RE,
  QUARANTINE_DIR,
  SafeVolume,
  TRASH_DIR,
  UnsafePathError,
  finalName,
  isDirChanged,
} from "./janitor-fs.js";
import {
  JanitorSettingsError,
  inQuietWindow,
  loadJanitorConfig,
  retentionPolicyOf,
  type JanitorConfig,
} from "./janitor-config.js";
import { TRASH_MIN_GRACE_MS, planRetention, trashExpiryCutoff, trashIfEligible } from "./janitor-policy.js";
import { SYSTEM_SETTINGS_REGISTRY, type SettingsRegistry } from "../../../packages/system-settings/registry.js";
import { addPass, emptyTotals, type JanitorTotals } from "./janitor-metrics.js";

/** Clave del cerrojo de BD (una sola instancia de janitor a la vez). */
export const JANITOR_LOCK_KEY = "s9-arena:replay-janitor";
/** Un parcial de un intento muerto se borra pasado este plazo sin escribirse (diseño 2.3, fijo). */
export const PARTIAL_TTL_MS = 2 * 3_600_000;
/** Un fichero final sin fila se aparta tras esta gracia (un `COMMIT` puede ir por detrás del enlace). */
export const ORPHAN_GRACE_MS = 30 * 60_000;
/** Lote máximo de `participants.diagnostics` por pasada. */
export const LOGS_BATCH = 5000;
/** PR-7 · restauraciones pedidas que se atienden como mucho por pasada. */
export const RESTORE_BATCH = 200;

/** V1 ADM-6 · ¿Modo mantenimiento activo? Si no se puede leer, se trata como activo (no se limpia a ciegas). */
async function maintenanceActive(conn: {
  query: (sql: string) => Promise<{ rows: { ok: boolean }[] }>;
}): Promise<boolean> {
  try {
    // V1 ADM-7 · un mantenimiento manual CADUCADO ya no cuenta (misma condición que el claim del worker).
    const r = await conn.query(
      "SELECT EXISTS (SELECT 1 FROM maintenance_state WHERE active AND (expires_at IS NULL OR expires_at > now())) AS ok",
    );
    return r.rows[0]?.ok === true;
  } catch {
    return true;
  }
}

export type PassOutcome = "ok" | "blocked" | "locked" | "settings_unreadable" | "error";

export interface PassResult {
  outcome: PassOutcome;
  trigger: "scheduled" | "manual" | "startup";
  startedAt: string;
  finishedAt: string;
  enabled: boolean | null;
  quiet: boolean | null;
  partials: { deleted: number; kept: number; unsafe: number };
  reconcile: {
    published: number;
    orphanFiles: number;
    missingFiles: number;
    sizeMismatch: number;
    incomplete: number;
    legacy: number;
    unknown: number;
    unsafe: number;
    quarantined: number;
    /** R357-01 (b) · ficheros de publicados que estaban en `.trash/` (movimiento a medias) devueltos a la raíz. */
    recovered: number;
  };
  retention: { candidates: number; cap: number; trashed: number; skipped: Record<string, number> };
  moved: number;
  purged: number;
  /** PR-7 · replays devueltos de la papelera a petición de un admin. */
  restored: number;
  logsCleared: number;
  errors: string[];
}

export interface JanitorTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

const realTimers: JanitorTimers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface JanitorOptions {
  db: Knex;
  /** `REPLAYS_DIR`. */
  dir: string;
  owner?: string;
  now?: () => Date;
  timers?: JanitorTimers;
  /** Sondeo de la frecuencia mientras espera. */
  pollMs?: number;
  /** Primera pasada tras arrancar. */
  initialDelayMs?: number;
  partialTtlMs?: number;
  orphanGraceMs?: number;
  registry?: SettingsRegistry;
  env?: NodeJS.ProcessEnv;
  log?: (o: Record<string, unknown>) => void;
  /** SÓLO tests: se espera con el cerrojo tomado (para probar dos instancias a la vez). */
  afterLock?: () => Promise<void>;
}

const DEFAULT_INTERVAL_MIN = 60;

function emptyResult(trigger: PassResult["trigger"], startedAt: Date): PassResult {
  return {
    outcome: "ok",
    trigger,
    startedAt: startedAt.toISOString(),
    finishedAt: startedAt.toISOString(),
    enabled: null,
    quiet: null,
    partials: { deleted: 0, kept: 0, unsafe: 0 },
    reconcile: {
      published: 0,
      orphanFiles: 0,
      missingFiles: 0,
      sizeMismatch: 0,
      incomplete: 0,
      legacy: 0,
      unknown: 0,
      unsafe: 0,
      quarantined: 0,
      recovered: 0,
    },
    retention: { candidates: 0, cap: 0, trashed: 0, skipped: {} },
    moved: 0,
    purged: 0,
    restored: 0,
    logsCleared: 0,
    errors: [],
  };
}

/** Mensaje de error sin rutas ni texto del driver: sólo un código estable. */
function errCode(e: unknown): string {
  if (e instanceof UnsafePathError) return `unsafe:${e.code}`;
  if (e instanceof JanitorSettingsError) return "settings";
  const c = (e as { code?: unknown })?.code;
  return typeof c === "string" && /^[A-Za-z0-9_:-]{1,32}$/.test(c) ? c : "unknown";
}

/** R355-02 · un directorio del volumen cambió a mitad de pasada: se ABORTA la pasada (se relanza). */
function rethrowFatal(e: unknown): void {
  if (isDirChanged(e)) throw e;
}

interface ArtifactRow {
  battle_id: string;
  state: string;
  attempt: number;
  recipe_path: string;
  recipe_bytes: string | number;
  view_path: string | null;
  view_bytes: string | number | null;
  trashed_at: Date | null;
}

export class ReplayJanitor {
  readonly owner: string;
  private readonly now: () => Date;
  private readonly timers: JanitorTimers;
  private readonly pollMs: number;
  private readonly initialDelayMs: number;
  private readonly partialTtlMs: number;
  private readonly orphanGraceMs: number;
  private readonly registry: SettingsRegistry;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: (o: Record<string, unknown>) => void;
  private timer: unknown = null;
  private pollTimer: unknown = null;
  private running = false;
  private started = false;
  private currentInterval: number | null = null;
  private lastFinishedAt: Date | null = null;
  private startedAtDate: Date | null = null;
  /** Próxima pasada programada (ms epoch) y su retardo, observables. */
  nextRunAt: Date | null = null;
  lastResult: PassResult | null = null;
  /** PR-8 · contadores acumulados desde el arranque (GET /metrics). */
  readonly totals: JanitorTotals = emptyTotals();

  constructor(private readonly o: JanitorOptions) {
    // R361 · identificador opaco (sin hostname ni pid): ver janitor-owner.ts.
    this.owner = o.owner ?? newJanitorOwner();
    this.now = o.now ?? (() => new Date());
    this.timers = o.timers ?? realTimers;
    this.pollMs = o.pollMs ?? 30_000;
    this.initialDelayMs = o.initialDelayMs ?? 60_000;
    this.partialTtlMs = o.partialTtlMs ?? PARTIAL_TTL_MS;
    this.orphanGraceMs = o.orphanGraceMs ?? ORPHAN_GRACE_MS;
    this.registry = o.registry ?? SYSTEM_SETTINGS_REGISTRY;
    this.env = o.env ?? process.env;
    this.log = o.log ?? ((x) => console.log(JSON.stringify({ service: "replay-service", ...x })));
  }

  /** Frecuencia vigente (minutos) o null si aún no se leyó (GET /metrics). */
  get intervalMinutes(): number | null {
    return this.currentInterval;
  }

  // ------------------------------------------------------------------ planificación

  /** Arranca el planificador: primera pasada tras `initialDelayMs` y sondeo de la frecuencia. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.startedAtDate = this.now();
    this.currentInterval = await this.readInterval();
    this.schedule(this.initialDelayMs);
    this.armPoll();
  }

  stop(): void {
    this.started = false;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    if (this.pollTimer !== null) this.timers.clearTimeout(this.pollTimer);
    this.timer = null;
    this.pollTimer = null;
  }

  private schedule(delayMs: number): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    const d = Math.max(0, Math.trunc(delayMs));
    this.nextRunAt = new Date(this.now().getTime() + d);
    this.timer = this.timers.setTimeout(() => void this.tick(), d);
    void this.writeState({ next_run_at: this.nextRunAt, interval_minutes: this.currentInterval }).catch(
      () => undefined,
    );
  }

  private armPoll(): void {
    if (!this.started) return;
    this.pollTimer = this.timers.setTimeout(() => {
      void this.checkInterval().finally(() => this.armPoll());
    }, this.pollMs);
  }

  private async tick(): Promise<void> {
    this.timer = null;
    if (!this.started) return;
    try {
      await this.runPass("scheduled");
    } catch (e) {
      this.log({ level: "error", msg: "janitor: pasada fallida", code: errCode(e) });
    }
    this.lastFinishedAt = this.now();
    this.currentInterval = await this.readInterval();
    if (this.started) this.schedule(this.currentInterval * 60_000);
  }

  /**
   * Relee la frecuencia; si cambió, reprograma la próxima pasada desde el final de la última (o desde el
   * arranque). Lo llama el sondeo; los tests lo llaman directamente.
   */
  async checkInterval(): Promise<boolean> {
    if (!this.started || this.running || this.timer === null) return false;
    const iv = await this.readInterval();
    if (iv === this.currentInterval) return false;
    this.currentInterval = iv;
    const base = (this.lastFinishedAt ?? this.startedAtDate ?? this.now()).getTime();
    const due = Math.max(this.now().getTime(), base + iv * 60_000);
    this.schedule(due - this.now().getTime());
    this.log({ level: "info", msg: "janitor: frecuencia cambiada, próxima pasada reprogramada", intervalMinutes: iv });
    return true;
  }

  private async readInterval(): Promise<number> {
    try {
      return (await loadJanitorConfig(this.o.db, this.registry, this.env)).intervalMinutes;
    } catch {
      return this.currentInterval ?? DEFAULT_INTERVAL_MIN;
    }
  }

  // ------------------------------------------------------------------ pasada

  /** Ejecuta UNA pasada con el cerrojo de BD. Nunca lanza: el resultado lleva el desenlace. */
  async runPass(trigger: PassResult["trigger"] = "manual"): Promise<PassResult> {
    const startedAt = this.now();
    const res = emptyResult(trigger, startedAt);
    this.running = true;
    let conn: { query: (sql: string, params?: unknown[]) => Promise<{ rows: { ok: boolean }[] }> } | null = null;
    const client = this.o.db.client as unknown as {
      acquireConnection(): Promise<typeof conn>;
      releaseConnection(c: unknown): Promise<void>;
    };
    try {
      conn = await client.acquireConnection();
      const got = await conn!.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [JANITOR_LOCK_KEY]);
      // V1 ADM-6 · en modo mantenimiento (restauración en curso) la pasada no toca nada: como si otro tuviera el cerrojo.
      if (got.rows[0]?.ok && (await maintenanceActive(conn!))) {
        await conn!.query("SELECT pg_advisory_unlock(hashtext($1)) AS ok", [JANITOR_LOCK_KEY]).catch(() => undefined);
        got.rows[0].ok = false;
      }
      if (!got.rows[0]?.ok) {
        res.outcome = "locked";
        res.finishedAt = this.now().toISOString();
        this.lastResult = res;
        await this.writeState({ last_outcome: "locked" }).catch(() => undefined);
        return res;
      }
      try {
        if (this.o.afterLock) await this.o.afterLock();
        await this.writeState({ last_started_at: startedAt }).catch(() => undefined);
        await this.work(res, startedAt);
      } finally {
        await conn!.query("SELECT pg_advisory_unlock(hashtext($1)) AS ok", [JANITOR_LOCK_KEY]).catch(() => undefined);
      }
    } catch (e) {
      res.outcome = "error";
      res.errors.push(errCode(e));
    } finally {
      if (conn) await client.releaseConnection(conn).catch(() => undefined);
      this.running = false;
    }
    res.finishedAt = this.now().toISOString();
    this.lastResult = res;
    if (res.outcome !== "locked") await this.finish(res).catch((e) => res.errors.push(errCode(e)));
    addPass(this.totals, res);
    return res;
  }

  private async work(res: PassResult, now: Date): Promise<void> {
    let cfg: JanitorConfig;
    try {
      cfg = await loadJanitorConfig(this.o.db, this.registry, this.env);
    } catch (e) {
      res.outcome = "settings_unreadable";
      res.errors.push(errCode(e));
      this.log({ level: "error", msg: "janitor: configuración ilegible; no se borra nada en esta pasada" });
      return;
    }
    res.enabled = cfg.enabled;
    const quiet = inQuietWindow(now, cfg.quietStartMinute, cfg.quietEndMinute);
    res.quiet = quiet;
    const vol = await SafeVolume.open(this.o.dir);

    await this.cleanPartials(vol, res, now);
    await this.reconcile(vol, res, now, cfg, quiet);
    // PR-7 · restaurar no borra nada: también con el janitor apagado (nunca en la ventana silenciosa).
    if (!quiet) await this.processRestores(vol, res);
    if (!cfg.enabled || quiet) return;

    const policy = retentionPolicyOf(cfg);
    const plan = await planRetention(this.o.db, policy, now);
    res.retention.candidates = plan.candidates.length;
    res.retention.cap = plan.cap;
    res.retention.skipped = { ...plan.ineligible } as Record<string, number>;
    if (plan.blocked) {
      res.outcome = "blocked";
      await this.o.db("audit_log").insert({
        actor_id: null,
        action: "replay.retention.blocked",
        target: "replay-janitor",
        detail: JSON.stringify({
          candidates: plan.candidates.length,
          cap: plan.cap,
          publishedTotal: plan.publishedTotal,
        }),
      });
      this.log({
        level: "warn",
        msg: "janitor: la retención supera el tope por pasada; pasada abortada",
        ...res.retention,
      });
      return;
    }
    for (const c of plan.candidates) await this.trashOne(vol, res, c.battleId, c.attempt, policy, now);
    await this.moveTrashed(vol, res, now);
    await this.purgeTrash(vol, res, cfg, now);
    await this.clearLogs(res, cfg, now);
  }

  private skip(res: PassResult, reason: string): void {
    res.retention.skipped[reason] = (res.retention.skipped[reason] ?? 0) + 1;
  }

  /** Comprobación previa de los ficheros canónicos de un replay: ausentes o regulares; si no, null (no se toca). */
  private async safeFiles(vol: SafeVolume, sub: "" | typeof TRASH_DIR, battleId: string, attempt: number) {
    const names = [finalName(battleId, attempt, "s9r"), finalName(battleId, attempt, "s9v")];
    for (const n of names) {
      const s = await vol.stat(vol.path(sub, n));
      if (s.kind === "unsafe") return null;
    }
    return names;
  }

  private async trashOne(
    vol: SafeVolume,
    res: PassResult,
    battleId: string,
    attempt: number,
    policy: ReturnType<typeof retentionPolicyOf>,
    now: Date,
  ): Promise<void> {
    // 1) Ficheros seguros ANTES de tocar la BD: un enlace simbólico o algo raro ⇒ no se toca nada.
    const names = await this.safeFiles(vol, "", battleId, attempt);
    if (!names) {
      res.reconcile.unsafe++;
      this.skip(res, "unsafe_path");
      return;
    }
    // 2) Transición en BD con revalidación (manda la BD).
    const out = await this.o.db.transaction((trx) =>
      trashIfEligible(trx, battleId, { policy, now, actorId: null, trigger: "scheduled" }),
    );
    if (!out.trashed) {
      this.skip(res, out.reason ?? "unknown");
      return;
    }
    res.retention.trashed++;
    // 3) Fuera de la transacción: a la papelera. Si falla, la fila queda `trashed` y el paso 4 lo reintenta.
    await this.moveToTrash(vol, res, battleId, names, now);
  }

  /**
   * Mueve los ficheros de un replay `trashed` a `.trash/` y, si todo fue bien, fija `trash_moved_at`: el plazo de la
   * papelera (R355-05) cuenta desde el movimiento FÍSICO, nunca desde el `trashed_at` lógico, así que nada se purga
   * en la misma pasada en que entra en la papelera.
   */
  private async moveToTrash(
    vol: SafeVolume,
    res: PassResult,
    battleId: string,
    names: string[],
    now: Date,
  ): Promise<void> {
    // PR-7 · con la fila BLOQUEADA: una restauración desde la API espera a que termine el movimiento y entonces ve
    // `trash_moved_at` (pide la vuelta al janitor en vez de publicar un replay cuyos ficheros están en `.trash/`).
    await this.o.db.transaction(async (trx) => {
      const row = await trx("replay_artifacts")
        .where({ battle_id: battleId, state: "trashed" })
        .whereNull("trash_moved_at")
        .whereNull("restore_requested_at")
        .forUpdate()
        .first("battle_id");
      if (!row) return;
      let ok = true;
      for (const n of names) {
        try {
          if (await vol.moveSafe(vol.path("", n), TRASH_DIR)) res.moved++;
        } catch (e) {
          rethrowFatal(e);
          ok = false;
          res.errors.push(errCode(e));
        }
      }
      if (ok) {
        await trx("replay_artifacts")
          .where({ battle_id: battleId, state: "trashed" })
          .whereNull("trash_moved_at")
          .update({ trash_moved_at: now });
      }
    });
  }

  /** Filas `trashed` cuyos ficheros siguen en la raíz (limpieza manual, o un movimiento que falló). */
  private async moveTrashed(vol: SafeVolume, res: PassResult, now: Date): Promise<void> {
    const rows = (await this.o
      .db("replay_artifacts")
      .where({ state: "trashed" })
      .whereNull("trash_moved_at")
      .select("battle_id", "attempt")) as {
      battle_id: string;
      attempt: number;
    }[];
    for (const r of rows) {
      const names = await this.safeFiles(vol, "", r.battle_id, Number(r.attempt));
      if (!names) {
        res.reconcile.unsafe++;
        continue;
      }
      await this.moveToTrash(vol, res, r.battle_id, names, now);
    }
  }

  private async purgeTrash(vol: SafeVolume, res: PassResult, cfg: JanitorConfig, now: Date): Promise<void> {
    const cutoff = trashExpiryCutoff(cfg.trashDays, now);
    const rows = (await this.o
      .db("replay_artifacts")
      .where({ state: "trashed" })
      .whereNotNull("trash_moved_at")
      .where("trash_moved_at", "<", cutoff)
      .whereNull("restore_requested_at")
      .orderBy("trash_moved_at", "asc")
      .limit(cfg.maxDeletesPerRun)
      .select("battle_id", "attempt")) as { battle_id: string; attempt: number }[];
    // PR-7 · purgas pedidas por un admin (reautenticado, con frase): sin esperar a `trash_days`, pero nunca antes de
    // la gracia mínima desde que entró en la papelera (una descarga ya abierta termina igual: el fichero abierto
    // sobrevive al `unlink`). Siempre dentro del mismo tope por pasada.
    const graceCutoff = new Date(now.getTime() - TRASH_MIN_GRACE_MS);
    const requested = (await this.o
      .db("replay_artifacts")
      .where({ state: "trashed" })
      .whereNotNull("purge_requested_at")
      .where("trashed_at", "<", graceCutoff)
      .orderBy("purge_requested_at", "asc")
      .limit(cfg.maxDeletesPerRun)
      .select("battle_id", "attempt")) as { battle_id: string; attempt: number }[];
    const todo: { id: string; requested: boolean }[] = requested.map((r) => ({ id: r.battle_id, requested: true }));
    for (const r of rows) if (!todo.some((t) => t.id === r.battle_id)) todo.push({ id: r.battle_id, requested: false });
    for (const t of todo.slice(0, cfg.maxDeletesPerRun)) await this.purgeOne(vol, res, t.id, t.requested, cfg, now);
  }

  /**
   * Purga física de UN replay de la papelera con su fila BLOQUEADA: se revalida (sigue `trashed`, sin restauración
   * pedida y, si la pidió un admin, la petición sigue en pie), se borran sus ficheros (papelera y raíz) y pasa a `purged` en la misma
   * transacción. Una restauración concurrente espera y encuentra `purged` (409 en la API).
   */
  private async purgeOne(
    vol: SafeVolume,
    res: PassResult,
    battleId: string,
    requested: boolean,
    cfg: JanitorConfig,
    now: Date,
  ): Promise<void> {
    try {
      await this.o.db.transaction(async (trx) => {
        const a = (await trx("replay_artifacts")
          .where({ battle_id: battleId, state: "trashed" })
          .whereNull("restore_requested_at")
          .forUpdate()
          .first("attempt", "purge_requested_at", "purge_requested_by")) as
          { attempt: number; purge_requested_at: Date | null; purge_requested_by: string | null } | undefined;
        if (!a || (requested && a.purge_requested_at === null)) return;
        const attempt = Number(a.attempt);
        const inTrash = await this.safeFiles(vol, TRASH_DIR, battleId, attempt);
        const inRoot = await this.safeFiles(vol, "", battleId, attempt);
        if (!inTrash || !inRoot) {
          res.reconcile.unsafe++;
          return;
        }
        try {
          for (const n of inTrash) await vol.unlinkSafe(vol.path(TRASH_DIR, n));
          for (const n of inRoot) await vol.unlinkSafe(vol.path("", n));
        } catch (e) {
          rethrowFatal(e);
          res.errors.push(errCode(e));
          return;
        }
        const n = await trx("replay_artifacts")
          .where({ battle_id: battleId, state: "trashed" })
          .update({ state: "purged", purged_at: now, purge_requested_at: null, purge_requested_by: null });
        if (n !== 1) return;
        await trx("audit_log").insert({
          actor_id: requested ? a.purge_requested_by : null,
          action: "replay.retention.purged",
          target: `battle:${battleId}`,
          detail: JSON.stringify({
            attempt,
            trashDays: cfg.trashDays,
            trigger: requested ? "admin_request" : "expired",
          }),
        });
        res.purged++;
      });
    } catch (e) {
      rethrowFatal(e);
      res.errors.push(errCode(e));
    }
  }

  /**
   * PR-7 · Restauraciones pedidas desde la web cuyos ficheros ya estaban en `.trash/`: con la fila bloqueada, se
   * devuelven a la raíz (sin sobrescribir), se comprueba que la receta (y la vista) están y miden lo registrado, y el
   * replay vuelve a `published` con su `battles.replay_ref`. Un fichero raro o ausente ⇒ no se publica (la petición
   * queda pendiente y se cuenta el error).
   */
  private async processRestores(vol: SafeVolume, res: PassResult): Promise<void> {
    const rows = (await this.o
      .db("replay_artifacts")
      .where({ state: "trashed" })
      .whereNotNull("restore_requested_at")
      .orderBy("restore_requested_at", "asc")
      .limit(RESTORE_BATCH)
      .select("battle_id")) as { battle_id: string }[];
    for (const r of rows) {
      const battleId = r.battle_id;
      try {
        await this.o.db.transaction(async (trx) => {
          await trx("battles").where({ id: battleId }).forUpdate().first("id");
          const a = (await trx("replay_artifacts")
            .where({ battle_id: battleId, state: "trashed" })
            .whereNotNull("restore_requested_at")
            .forUpdate()
            .first("attempt", "recipe_path", "recipe_sha256", "recipe_bytes", "view_bytes", "restore_requested_by")) as
            | {
                attempt: number;
                recipe_path: string;
                recipe_sha256: string;
                recipe_bytes: string | number;
                view_bytes: string | number | null;
                restore_requested_by: string | null;
              }
            | undefined;
          if (!a) return;
          const attempt = Number(a.attempt);
          const inTrash = await this.safeFiles(vol, TRASH_DIR, battleId, attempt);
          const inRoot = await this.safeFiles(vol, "", battleId, attempt);
          if (!inTrash || !inRoot) {
            res.reconcile.unsafe++;
            return;
          }
          // Sólo lo que falta en la raíz (un movimiento a medias deja parte ya fuera; lo que está en la raíz no se toca).
          for (const n of inTrash) {
            if ((await vol.stat(vol.path("", n))).kind === "absent") await vol.moveSafe(vol.path(TRASH_DIR, n), "");
          }
          const recipe = await vol.stat(vol.path("", finalName(battleId, attempt, "s9r")));
          const view = await vol.stat(vol.path("", finalName(battleId, attempt, "s9v")));
          const viewOk = a.view_bytes === null || (view.kind === "file" && view.st.size === Number(a.view_bytes));
          if (recipe.kind !== "file" || recipe.st.size !== Number(a.recipe_bytes) || !viewOk) {
            res.errors.push("restore_missing");
            return;
          }
          await trx("replay_artifacts").where({ battle_id: battleId, state: "trashed" }).update({
            state: "published",
            trashed_at: null,
            trashed_by: null,
            trash_reason: null,
            trash_moved_at: null,
            restore_requested_at: null,
            restore_requested_by: null,
          });
          await trx("battles")
            .where({ id: battleId })
            .update({ replay_ref: a.recipe_path, replay_hash: a.recipe_sha256 });
          await trx("audit_log").insert({
            actor_id: a.restore_requested_by,
            action: "replay.restored",
            target: `battle:${battleId}`,
            detail: JSON.stringify({ attempt, trigger: "janitor", fromTrashFolder: true }),
          });
          res.restored++;
        });
      } catch (e) {
        rethrowFatal(e);
        res.errors.push(errCode(e));
      }
    }
  }

  private async clearLogs(res: PassResult, cfg: JanitorConfig, now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - cfg.logsDays * 86_400_000);
    const r = await this.o.db.raw(
      `UPDATE participants SET diagnostics = NULL
        WHERE ctid IN (
          SELECT p.ctid FROM participants p JOIN battles b ON b.id = p.battle_id
           WHERE p.diagnostics IS NOT NULL AND b.status IN ('finished', 'failed')
             AND b.finished_at IS NOT NULL AND b.finished_at < ?
           LIMIT ?)`,
      [cutoff, LOGS_BATCH],
    );
    res.logsCleared = Number((r as { rowCount?: number }).rowCount ?? 0);
  }

  /**
   * ¿Puede estar vivo el parcial? El intento vigente de una batalla `running` NUNCA se toca (viva o no su lease:
   * recuperar la batalla es cosa del reaper, no del janitor). Un intento posterior al registrado tampoco (no
   * debería existir: ante la duda, se conserva). Batalla inexistente o intento anterior: muerto.
   */
  private async partialAlive(battleId: string, attempt: number): Promise<boolean> {
    const b = (await this.o.db("battles").where({ id: battleId }).first("status", "run_attempts")) as
      { status: string; run_attempts: number } | undefined;
    if (!b) return false;
    const current = Number(b.run_attempts);
    if (attempt > current) return true;
    return b.status === "running" && attempt === current;
  }

  private async cleanPartials(vol: SafeVolume, res: PassResult, now: Date): Promise<void> {
    const entries = await vol.list(PARTIAL_DIR);
    for (const e of entries) {
      const p = vol.path(PARTIAL_DIR, e.name);
      const s = await vol.stat(p);
      if (s.kind === "absent") continue;
      if (s.kind === "unsafe") {
        res.partials.unsafe++;
        continue;
      }
      const m = PARTIAL_RE.exec(e.name);
      if (m) {
        const alive = await this.partialAlive(m[1]!, Number(m[2]));
        if (alive) {
          res.partials.kept++;
          continue;
        }
      }
      // Muerto (o temporal sin nombre de parcial): sólo pasado el TTL sin escribirse.
      if (now.getTime() - s.st.mtimeMs < this.partialTtlMs) {
        res.partials.kept++;
        continue;
      }
      try {
        if (await vol.unlinkSafe(p)) res.partials.deleted++;
      } catch (err) {
        rethrowFatal(err);
        res.partials.unsafe++;
        res.errors.push(errCode(err));
      }
    }
  }

  private async reconcile(
    vol: SafeVolume,
    res: PassResult,
    now: Date,
    cfg: JanitorConfig,
    quiet: boolean,
  ): Promise<void> {
    const rows = (await this.o
      .db("replay_artifacts")
      .select(
        "battle_id",
        "state",
        "attempt",
        "recipe_path",
        "recipe_bytes",
        "view_path",
        "view_bytes",
        "trashed_at",
      )) as ArtifactRow[];
    const byId = new Map(rows.map((r) => [r.battle_id, r]));
    const seen = new Set<string>();
    const entries = await vol.list("");
    for (const e of entries) {
      if (e.name === PARTIAL_DIR || e.name === TRASH_DIR || e.name === QUARANTINE_DIR) continue;
      const p = vol.path("", e.name);
      const s = await vol.stat(p);
      if (s.kind === "absent") continue;
      if (s.kind === "unsafe") {
        res.reconcile.unsafe++;
        continue;
      }
      if (LEGACY_RE.test(e.name)) {
        res.reconcile.legacy++;
        continue;
      }
      const m = FINAL_RE.exec(e.name);
      if (!m) {
        res.reconcile.unknown++;
        continue;
      }
      const [, battleId, att, kind] = m as unknown as [string, string, string, "s9r" | "s9v"];
      const row = byId.get(battleId);
      if (row && Number(row.attempt) === Number(att) && row.state !== "purged") {
        seen.add(`${battleId}.${att}.${kind}`);
        if (row.state === "published") {
          const want =
            kind === "s9r" ? Number(row.recipe_bytes) : row.view_bytes === null ? null : Number(row.view_bytes);
          if (want === null || s.st.size !== want) res.reconcile.sizeMismatch++;
        }
        continue;
      }
      // Sin fila coherente: huérfano. Se clasifica pasada la gracia (un COMMIT puede ir por detrás del enlace).
      if (now.getTime() - s.st.mtimeMs < this.orphanGraceMs) continue;
      const cls = await classifyFinal(p);
      if (cls === "unknown") {
        res.reconcile.unsafe++;
        continue;
      }
      if (cls === "incomplete") res.reconcile.incomplete++;
      else res.reconcile.orphanFiles++;
      // Mover a cuarentena: incompletos siempre; huérfanos válidos sólo con el janitor encendido. Nunca en la
      // ventana silenciosa ni si la batalla no ha terminado.
      if (quiet || (cls === "valid" && !cfg.enabled)) continue;
      // R355-03 · la instantánea de filas se tomó ANTES de listar el disco: una publicación puede haber hecho COMMIT
      // entre medias. En UNA transacción se bloquea la batalla (`finishBattle` la actualiza en la misma transacción
      // en la que inserta su fila, así que no puede comprometerse a la vez), se vuelve a mirar `replay_artifacts` y
      // sólo entonces se mueve. Con fila (o batalla sin terminar), no se toca.
      try {
        const moved = await this.o.db.transaction(async (trx) => {
          const st = (await trx("battles").where({ id: battleId }).forUpdate().first("status")) as
            { status: string } | undefined;
          if (st && st.status !== "finished" && st.status !== "failed") return false;
          const again = (await trx("replay_artifacts").where({ battle_id: battleId }).first("state", "attempt")) as
            { state: string; attempt: number } | undefined;
          if (again && again.state !== "purged" && Number(again.attempt) === Number(att)) return false;
          return vol.moveSafe(p, QUARANTINE_DIR);
        });
        if (moved) res.reconcile.quarantined++;
      } catch (err) {
        rethrowFatal(err);
        res.errors.push(errCode(err));
      }
    }
    if (!quiet) await this.recoverPublished(vol, res, rows, seen);
    for (const r of rows) {
      if (r.state !== "published") continue;
      res.reconcile.published++;
      const name = `${r.battle_id}.${Number(r.attempt)}.s9r`;
      if (!seen.has(name)) res.reconcile.missingFiles++;
    }
  }

  /**
   * R357-01 (b) · Un replay PUBLICADO cuyo fichero (receta o vista) no está en la raíz pero sí en `.trash/` (un movimiento
   * a la papelera que se quedó a medias y una restauración entre medias) vuelve a la raíz. Con la fila bloqueada y aún
   * `published`; `moveSafe` comprueba `dev`/`ino`, nunca sobrescribe y nunca borra. No toca ninguna otra fila ni estado.
   */
  private async recoverPublished(
    vol: SafeVolume,
    res: PassResult,
    rows: ArtifactRow[],
    seen: Set<string>,
  ): Promise<void> {
    for (const r of rows) {
      if (r.state !== "published") continue;
      const att = Number(r.attempt);
      const kinds = (r.view_path ? (["s9r", "s9v"] as const) : (["s9r"] as const)).filter(
        (k) => !seen.has(`${r.battle_id}.${att}.${k}`),
      );
      if (kinds.length === 0) continue;
      try {
        await this.o.db.transaction(async (trx) => {
          const still = (await trx("replay_artifacts")
            .where({ battle_id: r.battle_id, state: "published" })
            .forUpdate()
            .first("attempt")) as { attempt: number } | undefined;
          if (!still || Number(still.attempt) !== att) return;
          for (const k of kinds) {
            const name = finalName(r.battle_id, att, k);
            const inTrash = await vol.stat(vol.path(TRASH_DIR, name));
            if (inTrash.kind !== "file") continue;
            // R357-06 · sólo el fichero del replay: el tamaño debe ser el registrado (como en `processRestores`). Un
            // homónimo de otro tamaño no se devuelve como si fuera la receta o la vista; se cuenta como inseguro.
            const want = k === "s9r" ? Number(r.recipe_bytes) : Number(r.view_bytes);
            if (inTrash.st.size !== want) {
              res.reconcile.unsafe++;
              continue;
            }
            if (await vol.moveSafe(vol.path(TRASH_DIR, name), "")) {
              seen.add(`${r.battle_id}.${att}.${k}`);
              res.reconcile.recovered++;
            }
          }
        });
      } catch (e) {
        rethrowFatal(e);
        res.errors.push(errCode(e));
      }
    }
  }

  // ------------------------------------------------------------------ auditoría y estado

  private async finish(res: PassResult): Promise<void> {
    const outcome = res.outcome;
    await this.o.db("audit_log").insert({
      actor_id: null,
      action: "replay.retention.run",
      target: "replay-janitor",
      detail: JSON.stringify(res),
    });
    await this.writeState({
      last_finished_at: new Date(res.finishedAt),
      last_outcome: outcome,
      last_result: JSON.stringify(res),
      enabled: res.enabled ?? false,
    });
    this.log({
      level: outcome === "ok" ? "info" : "warn",
      msg: "janitor: pasada",
      outcome,
      trashed: res.retention.trashed,
      purged: res.purged,
    });
  }

  private async writeState(fields: Record<string, unknown>): Promise<void> {
    const row = { owner: this.owner, ...fields, heartbeat_at: this.now() };
    await this.o.db("replay_janitor_state").insert(row).onConflict("owner").merge();
  }
}

/** Clasifica un fichero final sin fila: válido (pie correcto), incompleto/corrupto, o no comprobable. */
async function classifyFinal(p: string): Promise<"valid" | "incomplete" | "unknown"> {
  try {
    const r = await S9rReader.open(p);
    await r.close();
    return "valid";
  } catch (e) {
    if (e instanceof IncompleteReplayError || e instanceof CorruptReplayError || e instanceof UnsupportedFormatError) {
      return "incomplete";
    }
    return "unknown";
  }
}
