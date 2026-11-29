/**
 * V1 REPLAYS · PR-7 / PR-8 (ADM-5) · Acciones de UN administrador sobre replays concretos y uso del almacenamiento
 * (D-OP-31, D-OP-44): listado y búsqueda, borrado a la papelera, restauración, purga, protección y espacio.
 *
 * MODELO (diseño 3.5, 4.1 y 4.3; decisiones del coordinador para D-1/D-2/D-7/D-8 en el informe del carril):
 *  - BORRAR = papelera LÓGICA y reversible: `published → trashed`, `battles.replay_ref = NULL` (el replay deja de ser
 *    legible por cualquier vía) y `audit_log`. NO borra la batalla, su resultado, estadísticas, Elo ni clasificación.
 *    Rechazos (409): protegido (los oficiales nacen protegidos: hay que desprotegerlos antes), no publicado, batalla
 *    sin terminar, estadísticas pendientes. Reautenticación fuerte y frase literal en la RUTA.
 *  - RESTAURAR mientras no se haya purgado: si los ficheros siguen en la raíz (papelera sólo lógica) se publica en el
 *    acto; si el janitor ya los movió a `.trash/`, se deja la petición (`restore_requested_at`) y el janitor los
 *    devuelve (también con el janitor apagado: restaurar no borra nada).
 *  - PURGAR (irreversible): sólo un replay que ya está en la papelera. Deja la petición (`purge_requested_at`) y la
 *    ejecuta el janitor ENCENDIDO en su siguiente pasada (pasada la gracia de 15 min). Reautenticación y frase.
 *  - PROTEGER / DESPROTEGER (D-7): con motivo y auditoría. Desproteger siempre reautentica; si es OFICIAL, además
 *    exige la frase literal (acción crítica).
 * La API NO toca ficheros (monta el volumen en sólo lectura, supuesto S-1); el espacio libre lo lee con `statfs`
 * sobre ese mismo montaje (sólo lectura), nunca a través de un servicio expuesto.
 */
import { lstat, statfs } from "node:fs/promises";
import type { Db } from "./db/connection.js";
import { audit } from "./audit.js";
import { badRequest, conflict, notFound } from "./errors.js";
import { isUuid } from "./params.js";
import {
  TRASH_MIN_GRACE_MS,
  effectiveClass,
  ineligibleReason,
  type ArtifactForPolicy,
  type BattleForPolicy,
} from "../../replay-service/src/janitor-policy.js";
import { loadJanitorConfig, retentionPolicyOf, type JanitorConfig } from "../../replay-service/src/janitor-config.js";
import {
  SYSTEM_SETTINGS_REGISTRY,
  effectiveValue,
  type SettingsRegistry,
} from "../../../packages/system-settings/registry.js";
import {
  REPLAYS_QUOTA_MAX_BYTES,
  REPLAYS_QUOTA_MIN_FREE_BYTES,
} from "../../../packages/system-settings/replay-settings.js";

export interface ReplayAdminDeps {
  now?: () => Date;
  registry?: SettingsRegistry;
  env?: NodeJS.ProcessEnv;
  /** Raíz del volumen de replays montado en la API (sólo lectura). */
  replaysDir?: string;
}

export interface Ctx {
  actorId: string | null;
  correlationId?: string;
}

// ------------------------------------------------------------------- frases

export const replayDeletePhrase = (battleId: string) => `BORRAR REPLAY ${battleId.slice(0, 8)}`;
export const replayPurgePhrase = (battleId: string) => `PURGAR REPLAY ${battleId.slice(0, 8)}`;
export const replayUnprotectOfficialPhrase = (battleId: string) => `DESPROTEGER OFICIAL ${battleId.slice(0, 8)}`;

/** Confirmación EXPLÍCITA en el servidor: la frase literal la fija el servidor, nunca el cliente. */
export function requireReplayPhrase(supplied: unknown, expected: string): void {
  if (typeof supplied !== "string" || supplied.trim() !== expected) {
    throw badRequest(`Falta la confirmación explícita: confirmPhrase debe ser «${expected}»`);
  }
}

const REASON_MAX = 300;
function parseReason(raw: unknown, required: boolean): string | null {
  if (raw === undefined || raw === null || raw === "") {
    if (required) throw badRequest("reason es obligatorio (motivo de la acción, queda en la auditoría)");
    return null;
  }
  if (typeof raw !== "string") throw badRequest("reason debe ser texto");
  const r = raw.trim();
  if (required && r.length < 3) throw badRequest("reason es obligatorio (mínimo 3 caracteres)");
  if (r.length > REASON_MAX) throw badRequest(`reason admite como mucho ${REASON_MAX} caracteres`);
  return r;
}

const TERMINAL = new Set(["finished", "failed"]);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

interface Row extends ArtifactForPolicy {
  protected_reason: string | null;
  protected_at: Date | null;
  truncated: boolean;
  ticks: number;
  trashed_at: Date | null;
  trash_reason: string | null;
  trash_moved_at: Date | null;
  purged_at: Date | null;
  restore_requested_at: Date | null;
  purge_requested_at: Date | null;
  recipe_sha256: string;
  b_status: string;
  b_official: boolean;
  b_tournament_id: string | null;
  b_mode: string;
}

const ROW_COLS = [
  "ra.battle_id",
  "ra.state",
  "ra.class",
  "ra.protected",
  "ra.protected_reason",
  "ra.protected_at",
  "ra.stats_state",
  "ra.created_at",
  "ra.attempt",
  "ra.recipe_path",
  "ra.recipe_bytes",
  "ra.recipe_sha256",
  "ra.view_path",
  "ra.view_bytes",
  "ra.truncated",
  "ra.ticks",
  "ra.trashed_at",
  "ra.trash_reason",
  "ra.trash_moved_at",
  "ra.purged_at",
  "ra.restore_requested_at",
  "ra.purge_requested_at",
  "b.status as b_status",
  "b.official as b_official",
  "b.tournament_id as b_tournament_id",
  "b.mode as b_mode",
];

const battleOf = (r: Row): BattleForPolicy => ({
  status: r.b_status,
  official: r.b_official,
  tournament_id: r.b_tournament_id,
});

/** Qué permite el servidor AHORA sobre el replay (la web sólo lo pinta; cada acción se revalida). */
function actionsOf(r: Row) {
  const published = r.state === "published";
  const trashed = r.state === "trashed";
  return {
    delete: published && !r.protected && TERMINAL.has(r.b_status) && r.stats_state !== "pending",
    restore: trashed,
    purge: trashed && r.purge_requested_at === null && r.restore_requested_at === null,
    protect: published && !r.protected,
    unprotect: published && r.protected,
    export: published,
  };
}

function itemView(r: Row) {
  const cls = effectiveClass(r, battleOf(r));
  return {
    battleId: r.battle_id,
    state: r.state,
    class: cls,
    official: cls === "official",
    protected: r.protected,
    protectedReason: r.protected_reason,
    protectedAt: iso(r.protected_at),
    battleStatus: r.b_status,
    mode: r.b_mode,
    statsState: r.stats_state,
    truncated: r.truncated,
    ticks: Number(r.ticks),
    bytes: Number(r.recipe_bytes) + Number(r.view_bytes ?? 0),
    createdAt: iso(r.created_at),
    trashedAt: iso(r.trashed_at),
    trashReason: r.trash_reason,
    inTrashFolder: r.trash_moved_at !== null,
    purgedAt: iso(r.purged_at),
    restoreRequested: r.restore_requested_at !== null,
    purgeRequested: r.purge_requested_at !== null,
    actions: actionsOf(r),
    confirmPhrases: {
      delete: replayDeletePhrase(r.battle_id),
      purge: replayPurgePhrase(r.battle_id),
      ...(cls === "official" ? { unprotect: replayUnprotectOfficialPhrase(r.battle_id) } : {}),
    },
  };
}

// ---------------------------------------------------------------- listado

const STATES = ["published", "trashed", "purged"] as const;
const CLASSES = ["official", "tournament", "practice"] as const;

function enumParam<T extends string>(raw: unknown, allowed: readonly T[], name: string): T | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    throw badRequest(`${name} debe ser uno de: ${allowed.join(", ")}`);
  }
  return raw as T;
}
function encodeCursor(createdAt: unknown, id: string): string {
  return Buffer.from(`${new Date(createdAt as string).toISOString()}|${id}`, "utf8").toString("base64url");
}
function decodeCursor(raw: unknown): { createdAt: Date; id: string } | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length > 200) throw badRequest("cursor inválido");
  const [ts, id] = Buffer.from(raw, "base64url").toString("utf8").split("|");
  const d = new Date(ts ?? "");
  if (!id || !isUuid(id) || Number.isNaN(d.getTime())) throw badRequest("cursor inválido");
  return { createdAt: d, id };
}

const CLASS_SQL = `CASE WHEN ra.class = 'official' OR b.official THEN 'official'
  WHEN ra.class = 'tournament' OR b.tournament_id IS NOT NULL THEN 'tournament' ELSE 'practice' END`;

/** Listado y búsqueda para el admin: por estado, clase, protección y prefijo del id de la batalla. */
export async function listAdminReplays(db: Db, q: Record<string, unknown>, limit: number) {
  const state = enumParam(q.state, STATES, "state");
  const cls = enumParam(q.class, CLASSES, "class");
  const prot = q.protected === undefined || q.protected === "" ? undefined : q.protected;
  if (prot !== undefined && prot !== "true" && prot !== "false") throw badRequest("protected debe ser true o false");
  const search = q.q === undefined || q.q === "" ? undefined : String(q.q).trim().toLowerCase();
  if (search !== undefined && !/^[0-9a-f-]{1,36}$/.test(search)) {
    throw badRequest("q es un prefijo del identificador de la batalla (hexadecimal y guiones)");
  }
  const cursor = decodeCursor(q.cursor);
  const rows = (await db("replay_artifacts as ra")
    .join("battles as b", "b.id", "ra.battle_id")
    .modify((qb) => {
      if (state) qb.where("ra.state", state);
      else qb.whereIn("ra.state", ["published", "trashed"]);
      if (cls) qb.whereRaw(`(${CLASS_SQL}) = ?`, [cls]);
      if (prot !== undefined) qb.where("ra.protected", prot === "true");
      if (search) qb.whereRaw("ra.battle_id::text LIKE ?", [`${search}%`]);
      if (cursor) {
        qb.where((w) =>
          w
            .where("ra.created_at", "<", cursor.createdAt)
            .orWhere((x) => x.where("ra.created_at", "=", cursor.createdAt).andWhere("ra.battle_id", "<", cursor.id)),
        );
      }
    })
    .orderBy([
      { column: "ra.created_at", order: "desc" },
      { column: "ra.battle_id", order: "desc" },
    ])
    .limit(limit + 1)
    .select(ROW_COLS)) as Row[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(itemView),
    nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.battle_id) : null,
  };
}

// ---------------------------------------------------------------- acciones

async function lockRow(trx: Db, battleId: string): Promise<Row> {
  if (!isUuid(battleId)) throw notFound();
  // Orden fijo de bloqueo (battles → replay_artifacts), el mismo del janitor y de la limpieza manual.
  const b = await trx("battles").where({ id: battleId }).forUpdate().first("id");
  if (!b) throw notFound();
  const r = (await trx("replay_artifacts as ra")
    .join("battles as b", "b.id", "ra.battle_id")
    .where("ra.battle_id", battleId)
    .forUpdate("ra")
    .first(ROW_COLS)) as Row | undefined;
  if (!r) throw notFound();
  return r;
}

/** ¿Receta (y vista, si la hay) están en su ruta publicada, como ficheros regulares con el tamaño registrado? */
async function filesInRoot(r: Row): Promise<boolean> {
  const ok = async (p: string | null, bytes: unknown) => {
    if (!p) return true;
    try {
      const st = await lstat(p);
      return st.isFile() && st.size === Number(bytes);
    } catch {
      return false;
    }
  };
  return (await ok(r.recipe_path, r.recipe_bytes)) && (await ok(r.view_path, r.view_bytes));
}

async function janitorConfigOrNull(db: Db, deps: ReplayAdminDeps): Promise<JanitorConfig | null> {
  try {
    return await loadJanitorConfig(db, deps.registry ?? SYSTEM_SETTINGS_REGISTRY, deps.env ?? process.env);
  } catch {
    return null;
  }
}

/** Borrado individual a la papelera (la reautenticación y la frase las comprueba la ruta ANTES). */
export async function deleteReplay(db: Db, ctx: Ctx, battleId: string, rawReason: unknown, deps: ReplayAdminDeps = {}) {
  const reason = parseReason(rawReason, true)!;
  const now = (deps.now ?? (() => new Date()))();
  const out = await db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const r = await lockRow(t, battleId);
    if (r.state !== "published") {
      throw conflict("replay_not_deletable", "El replay ya está en la papelera o purgado");
    }
    if (r.protected) {
      throw conflict(
        "replay_protected",
        "El replay está protegido (los oficiales nacen protegidos): desprotégelo antes de borrarlo",
      );
    }
    if (!TERMINAL.has(r.b_status)) {
      throw conflict(
        "replay_not_deletable",
        "La batalla no ha terminado: no se borra el replay de una batalla en curso",
      );
    }
    if (r.stats_state === "pending") {
      throw conflict("stats_pending", "Las estadísticas de la batalla aún se están calculando: inténtalo más tarde");
    }
    const n = await t("replay_artifacts")
      .where({ battle_id: battleId, state: "published", protected: false })
      .update({ state: "trashed", trashed_at: now, trashed_by: ctx.actorId, trash_reason: `manual: ${reason}` });
    if (n !== 1) throw conflict("replay_not_deletable", "El replay cambió mientras se borraba: recarga");
    await t("battles").where({ id: battleId }).update({ replay_ref: null });
    const cls = effectiveClass(r, battleOf(r));
    const bytes = Number(r.recipe_bytes) + Number(r.view_bytes ?? 0);
    await audit(t, {
      actorId: ctx.actorId,
      action: "replay.deleted",
      target: `battle:${battleId}`,
      detail: { class: cls, bytes, attempt: Number(r.attempt), reason, reauth: true },
      correlationId: ctx.correlationId,
    });
    return { cls, bytes };
  });
  const cfg = await janitorConfigOrNull(db, deps);
  return {
    battleId,
    state: "trashed" as const,
    class: out.cls,
    bytes: out.bytes,
    trashDays: cfg?.trashDays ?? null,
    janitorEnabled: cfg?.enabled ?? false,
    // Con el janitor apagado los ficheros no se mueven ni se purgan: el replay queda en la papelera lógica.
    physicalCleanup: cfg?.enabled ? ("scheduled" as const) : ("deferred_until_enabled" as const),
  };
}

/** Restaurar de la papelera mientras no se haya purgado. */
export async function restoreReplay(
  db: Db,
  ctx: Ctx,
  battleId: string,
  body: { protect?: unknown },
  deps: ReplayAdminDeps = {},
) {
  if (body.protect !== undefined && typeof body.protect !== "boolean") throw badRequest("protect debe ser booleano");
  const protect = body.protect === true;
  const now = (deps.now ?? (() => new Date()))();
  const cfg = await janitorConfigOrNull(db, deps);
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const r = await lockRow(t, battleId);
    if (r.state === "purged") throw conflict("replay_purged", "El replay ya se purgó: no se puede restaurar");
    if (r.state !== "trashed") throw conflict("replay_not_trashed", "El replay no está en la papelera");
    const protectFields = protect
      ? { protected: true, protected_by: ctx.actorId, protected_at: now, protected_reason: "restored" }
      : {};
    // R357-01 (a) · publicar en el acto SÓLO si receta y vista están de verdad en la raíz (stat sobre el montaje de sólo
    // lectura). Un movimiento a `.trash/` a medias deja `trash_moved_at` nulo con algún fichero ya fuera: entonces se
    // deja la petición y el janitor (que mira raíz y papelera) los reúne antes de publicar.
    const immediate = r.trash_moved_at === null && (await filesInRoot(r));
    if (immediate) {
      // Ficheros aún en la raíz (el janitor no los movió; lo bloquea su fila): se publica en el acto.
      await t("replay_artifacts")
        .where({ battle_id: battleId, state: "trashed" })
        .update({
          state: "published",
          trashed_at: null,
          trashed_by: null,
          trash_reason: null,
          restore_requested_at: null,
          restore_requested_by: null,
          purge_requested_at: null,
          purge_requested_by: null,
          ...protectFields,
        });
      await t("battles").where({ id: battleId }).update({ replay_ref: r.recipe_path, replay_hash: r.recipe_sha256 });
      await audit(t, {
        actorId: ctx.actorId,
        action: "replay.restored",
        target: `battle:${battleId}`,
        detail: { trigger: "api", immediate: true, protect },
        correlationId: ctx.correlationId,
      });
    } else {
      await t("replay_artifacts")
        .where({ battle_id: battleId, state: "trashed" })
        .update({
          restore_requested_at: now,
          restore_requested_by: ctx.actorId,
          purge_requested_at: null,
          purge_requested_by: null,
          ...protectFields,
        });
      await audit(t, {
        actorId: ctx.actorId,
        action: "replay.restore.requested",
        target: `battle:${battleId}`,
        detail: { protect, cancelledPurge: r.purge_requested_at !== null },
        correlationId: ctx.correlationId,
      });
    }
    // ¿La retención vigente lo volvería a mandar a la papelera en la próxima pasada? (se avisa; protegerlo lo evita)
    const after = { ...r, state: "published", protected: r.protected || protect };
    const policy = cfg ? retentionPolicyOf(cfg) : null;
    const expired = policy ? ineligibleReason(after, battleOf(r), policy, now) === null : false;
    return {
      battleId,
      status: immediate ? ("restored" as const) : ("pending" as const),
      protected: r.protected || protect,
      expiredUnderCurrentPolicy: expired,
    };
  });
}

/** Petición de PURGA (irreversible) de un replay de la papelera; la reautenticación y la frase van en la ruta. */
export async function purgeReplay(db: Db, ctx: Ctx, battleId: string, deps: ReplayAdminDeps = {}) {
  const now = (deps.now ?? (() => new Date()))();
  const cfg = await janitorConfigOrNull(db, deps);
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const r = await lockRow(t, battleId);
    if (r.state === "purged") throw conflict("replay_purged", "El replay ya está purgado");
    if (r.state !== "trashed") {
      throw conflict("replay_not_trashed", "Sólo se purga un replay que ya está en la papelera: bórralo antes");
    }
    if (r.restore_requested_at !== null) {
      throw conflict("restore_pending", "Hay una restauración pendiente de este replay: no se purga");
    }
    const changed = r.purge_requested_at === null;
    if (changed) {
      await t("replay_artifacts")
        .where({ battle_id: battleId, state: "trashed" })
        .update({ purge_requested_at: now, purge_requested_by: ctx.actorId });
      await audit(t, {
        actorId: ctx.actorId,
        action: "replay.purge.requested",
        target: `battle:${battleId}`,
        detail: { attempt: Number(r.attempt), janitorEnabled: cfg?.enabled ?? false, reauth: true },
        correlationId: ctx.correlationId,
      });
    }
    const trashedAt = r.trashed_at ? new Date(r.trashed_at).getTime() : now.getTime();
    return {
      battleId,
      status: "pending" as const,
      changed,
      janitorEnabled: cfg?.enabled ?? false,
      // La purga física la hace el janitor ENCENDIDO (nunca antes de 15 min en la papelera).
      physicalCleanup: cfg?.enabled ? ("next_pass" as const) : ("deferred_until_enabled" as const),
      notBefore: new Date(Math.max(now.getTime(), trashedAt + TRASH_MIN_GRACE_MS)).toISOString(),
    };
  });
}

export async function protectReplay(
  db: Db,
  ctx: Ctx,
  battleId: string,
  rawReason: unknown,
  deps: ReplayAdminDeps = {},
) {
  const reason = parseReason(rawReason, true)!;
  const now = (deps.now ?? (() => new Date()))();
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const r = await lockRow(t, battleId);
    if (r.state !== "published") throw conflict("replay_not_published", "Sólo se protege un replay publicado");
    if (r.protected) return { battleId, protected: true, changed: false };
    await t("replay_artifacts")
      .where({ battle_id: battleId, state: "published" })
      .update({ protected: true, protected_by: ctx.actorId, protected_at: now, protected_reason: reason });
    await audit(t, {
      actorId: ctx.actorId,
      action: "replay.protected",
      target: `battle:${battleId}`,
      detail: { reason, class: effectiveClass(r, battleOf(r)) },
      correlationId: ctx.correlationId,
    });
    return { battleId, protected: true, changed: true };
  });
}

/**
 * Quitar la protección (D-7). La ruta ya REAUTENTICÓ; si el replay es OFICIAL (por clase o por la batalla) se exige
 * además la frase literal `DESPROTEGER OFICIAL <8>`, comprobada aquí con la fila bloqueada.
 */
export async function unprotectReplay(
  db: Db,
  ctx: Ctx,
  battleId: string,
  body: { reason?: unknown; confirmPhrase?: unknown },
) {
  const reason = parseReason(body.reason, true)!;
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const r = await lockRow(t, battleId);
    if (r.state !== "published") throw conflict("replay_not_published", "Sólo se desprotege un replay publicado");
    const official = effectiveClass(r, battleOf(r)) === "official";
    if (!r.protected) return { battleId, protected: false, changed: false, official };
    if (official) requireReplayPhrase(body.confirmPhrase, replayUnprotectOfficialPhrase(battleId));
    await t("replay_artifacts")
      .where({ battle_id: battleId, state: "published" })
      .update({ protected: false, protected_by: null, protected_at: null, protected_reason: null });
    await audit(t, {
      actorId: ctx.actorId,
      action: "replay.unprotected",
      target: `battle:${battleId}`,
      detail: { reason, official, previousReason: r.protected_reason, reauth: true },
      correlationId: ctx.correlationId,
    });
    return { battleId, protected: false, changed: true, official };
  });
}

// ---------------------------------------------------------------- espacio

/**
 * Uso del almacenamiento (diseño 3.2): usado desde la BD (`replay_artifacts`), disponible con `statfs` del volumen
 * montado en la API en sólo lectura, cuota y reserva de `system_settings` (valores efectivos) y el último resultado
 * del janitor (huérfanos, parciales). Sin rutas en la respuesta.
 */
export async function getReplayStorageUsage(db: Db, deps: ReplayAdminDeps = {}) {
  const registry = deps.registry ?? SYSTEM_SETTINGS_REGISTRY;
  const env = deps.env ?? process.env;
  const dir = deps.replaysDir ?? env.REPLAYS_DIR ?? "/data/replays";
  const sums = (await db("replay_artifacts as ra")
    .join("battles as b", "b.id", "ra.battle_id")
    .whereIn("ra.state", ["published", "trashed"])
    .groupBy("ra.state", db.raw(CLASS_SQL))
    .select(
      "ra.state",
      db.raw(`${CLASS_SQL} AS cls`),
      db.raw("count(*)::bigint AS n"),
      db.raw("COALESCE(sum(ra.recipe_bytes + COALESCE(ra.view_bytes, 0)), 0)::bigint AS bytes"),
    )) as { state: string; cls: string; n: string; bytes: string }[];
  const byState = { published: { count: 0, bytes: 0 }, trashed: { count: 0, bytes: 0 } };
  const byClass = {
    official: { count: 0, bytes: 0 },
    tournament: { count: 0, bytes: 0 },
    practice: { count: 0, bytes: 0 },
  };
  for (const s of sums) {
    const st = byState[s.state as keyof typeof byState];
    st.count += Number(s.n);
    st.bytes += Number(s.bytes);
    if (s.state === "published") {
      const c = byClass[s.cls as keyof typeof byClass];
      c.count += Number(s.n);
      c.bytes += Number(s.bytes);
    }
  }
  const usedBytes = byState.published.bytes + byState.trashed.bytes;
  const largest = (await db("replay_artifacts as ra")
    .join("battles as b", "b.id", "ra.battle_id")
    .where("ra.state", "published")
    .orderByRaw("(ra.recipe_bytes + COALESCE(ra.view_bytes, 0)) DESC, ra.battle_id")
    .limit(5)
    .select(ROW_COLS)) as Row[];
  const [{ restore, purge }] = (await db("replay_artifacts")
    .where({ state: "trashed" })
    .select(
      db.raw("count(restore_requested_at)::int AS restore"),
      db.raw("count(purge_requested_at)::int AS purge"),
    )) as { restore: number; purge: number }[];
  const saved = (await db("system_settings")
    .whereIn("key", [REPLAYS_QUOTA_MAX_BYTES, REPLAYS_QUOTA_MIN_FREE_BYTES])
    .select("key", "value")) as { key: string; value: unknown }[];
  const valueOf = (key: string): number | null => {
    const d = registry.get(key);
    if (!d) return null;
    const v = Number(effectiveValue(d, saved.find((s) => s.key === key)?.value, env).value);
    return Number.isFinite(v) ? v : null;
  };
  const quotaMax = valueOf(REPLAYS_QUOTA_MAX_BYTES);
  const minFree = valueOf(REPLAYS_QUOTA_MIN_FREE_BYTES);
  let filesystem: { totalBytes: number; freeBytes: number; availableBytes: number } | null = null;
  let filesystemError: string | null = null;
  try {
    const s = await statfs(dir);
    filesystem = {
      totalBytes: Number(s.blocks) * Number(s.bsize),
      freeBytes: Number(s.bfree) * Number(s.bsize),
      availableBytes: Number(s.bavail) * Number(s.bsize),
    };
  } catch (e) {
    // Sólo el código: nunca la ruta del volumen.
    const c = (e as { code?: unknown }).code;
    filesystemError = typeof c === "string" && /^[A-Z0-9_]{1,32}$/.test(c) ? c : "unavailable";
  }
  const pct = (a: number, b: number | null) => (b && b > 0 ? Math.round((a / b) * 1000) / 10 : null);
  const state = (await db("replay_janitor_state").orderBy("heartbeat_at", "desc").first()) as
    Record<string, unknown> | undefined;
  const last = (state?.last_result ?? null) as {
    reconcile?: { orphanFiles?: number; missingFiles?: number; incomplete?: number };
    partials?: { kept?: number };
  } | null;
  return {
    usedBytes,
    byState,
    byClass,
    pendingRequests: { restore: Number(restore), purge: Number(purge) },
    quota: { maxBytes: quotaMax, usedPercent: quotaMax === null ? null : pct(usedBytes, quotaMax) },
    reserve: {
      minFreeBytes: minFree,
      // 100 % = el espacio disponible es exactamente la reserva mínima; por debajo de 100 el grabador ya no arranca.
      availablePercentOfReserve: filesystem && minFree ? pct(filesystem.availableBytes, minFree) : null,
      belowReserve: filesystem && minFree !== null ? filesystem.availableBytes < minFree : null,
    },
    filesystem,
    filesystemError,
    largest: largest.map((r) => ({
      battleId: r.battle_id,
      class: effectiveClass(r, battleOf(r)),
      bytes: Number(r.recipe_bytes) + Number(r.view_bytes ?? 0),
      createdAt: iso(r.created_at),
      protected: r.protected,
    })),
    janitor: {
      lastFinishedAt: iso(state?.last_finished_at),
      lastOutcome: (state?.last_outcome as string | null | undefined) ?? null,
      orphanFiles: last?.reconcile?.orphanFiles ?? null,
      missingFiles: last?.reconcile?.missingFiles ?? null,
      incomplete: last?.reconcile?.incomplete ?? null,
      livePartials: last?.partials?.kept ?? null,
    },
  };
}
