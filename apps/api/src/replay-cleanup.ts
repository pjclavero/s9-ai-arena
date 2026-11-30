/**
 * V1 REPLAYS · PR-6 · Limpieza MANUAL de replays desde la web (D-OP-31), con simulación previa y confirmación.
 *
 *  - `dry_run`: calcula, SIN cambiar nada, qué replays publicados irían a la papelera con la política vigente
 *    (o con valores PROPUESTOS aún no guardados, `overrides`): recuento, bytes, desglose por clase, si el tope
 *    por pasada lo bloquearía y la LISTA EXACTA (paginada). Guarda el plan (`replay_cleanup_plans`, 10 min) y
 *    devuelve un `confirmToken` = HMAC(plan, sha256 de la lista, hash de la política, admin, caducidad).
 *  - `run`: (la ruta exige antes REAUTENTICACIÓN FUERTE, D-OP-44) verifica el HMAC, que el plan no haya
 *    caducado ni se haya usado (consumo atómico, un solo uso), que la lista guardada sea la firmada, que la
 *    política vigente sea la del plan (un plan con overrides es sólo una vista previa) y que no esté bloqueado
 *    por el tope; después REVALIDA cada elemento (`trashIfEligible`): el que dejó de ser elegible (protegido,
 *    batalla en curso, estadísticas pendientes…) NO se toca. Todo en una transacción con su `audit_log`.
 *
 * La API NO toca ficheros (monta el volumen en sólo lectura, supuesto S-1): sólo pasa filas a `trashed` y quita
 * `battles.replay_ref`. El movimiento a `.trash/` y la purga los hace el janitor del replay-service, que con
 * `replays.janitor.enabled = false` no mueve ni purga nada (el replay queda en la papelera lógica, restaurable).
 */
import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { Db } from "./db/connection.js";
import { audit } from "./audit.js";
import { badRequest, conflict, notFound } from "./errors.js";
import { sessionSecret } from "./auth/tokens.js";
import {
  applyOverrides,
  buildJanitorConfig,
  policyHash,
  retentionPolicyOf,
  type RetentionPolicy,
} from "../../replay-service/src/janitor-config.js";
import { planRetention, trashIfEligible, type RetentionCandidate } from "../../replay-service/src/janitor-policy.js";
import { REPLAY_JANITOR_KEYS } from "../../../packages/system-settings/replay-janitor-settings.js";
import { SYSTEM_SETTINGS_REGISTRY, type SettingsRegistry } from "../../../packages/system-settings/registry.js";
import { isUuid } from "./params.js";
import { publicOwner } from "../../replay-service/src/janitor-owner.js";

export const CLEANUP_TOKEN_TTL_MS = 10 * 60_000;
export const CLEANUP_PAGE_DEFAULT = 50;
export const CLEANUP_PAGE_MAX = 200;

export interface CleanupDeps {
  now?: () => Date;
  /** Clave HMAC (por defecto, derivada por HKDF del secreto de sesión con separación de dominio). */
  secret?: () => Buffer;
  registry?: SettingsRegistry;
  env?: NodeJS.ProcessEnv;
}

export function cleanupSecret(): Buffer {
  return Buffer.from(hkdfSync("sha256", sessionSecret(), "", "s9-arena/replay-cleanup-confirm/v1", 32));
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

interface TokenPayload {
  v: 1;
  p: string; // planId
  h: string; // sha256 de la lista
  ph: string; // hash de la política
  a: string | null; // admin
  e: number; // caducidad (ms)
}

function sign(payload: TokenPayload, key: Buffer): string {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${b64u(createHmac("sha256", key).update(body).digest())}`;
}

/** Verifica el HMAC del token (tiempo constante). null = manipulado o mal formado. */
export function verifyCleanupToken(token: unknown, key: Buffer): TokenPayload | null {
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const want = createHmac("sha256", key).update(parts[0]).digest();
  let got: Buffer;
  try {
    got = Buffer.from(parts[1], "base64url");
  } catch {
    return null;
  }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let p: TokenPayload;
  try {
    p = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as TokenPayload;
  } catch {
    return null;
  }
  if (
    p?.v !== 1 ||
    typeof p.p !== "string" ||
    !isUuid(p.p) ||
    typeof p.h !== "string" ||
    typeof p.ph !== "string" ||
    typeof p.e !== "number" ||
    !(p.a === null || typeof p.a === "string")
  ) {
    return null;
  }
  return p;
}

export function idsSha256(ids: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(ids), "utf8").digest("hex");
}

async function savedRaw(db: Db): Promise<Map<string, unknown>> {
  const rows = (await db("system_settings").whereIn("key", REPLAY_JANITOR_KEYS).select("key", "value")) as {
    key: string;
    value: unknown;
  }[];
  return new Map(rows.map((r) => [r.key, r.value]));
}

function itemView(c: RetentionCandidate) {
  return { battleId: c.battleId, class: c.class, createdAt: c.createdAt, bytes: c.bytes, reason: c.reason };
}

function pageCursor(i: number): string {
  return b64u(JSON.stringify({ v: 1, i }));
}

function decodePage(raw: unknown): number {
  if (raw === undefined || raw === "") return 0;
  try {
    const p = JSON.parse(Buffer.from(String(raw), "base64url").toString("utf8")) as { v?: unknown; i?: unknown };
    if (p.v === 1 && Number.isInteger(p.i) && (p.i as number) >= 0) return p.i as number;
  } catch {
    /* cae abajo */
  }
  throw badRequest("cursor inválido");
}

function pageLimit(raw: unknown): number {
  if (raw === undefined) return CLEANUP_PAGE_DEFAULT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw badRequest(`limit debe ser un entero entre 1 y ${CLEANUP_PAGE_MAX}`);
  return Math.min(n, CLEANUP_PAGE_MAX);
}

export interface DryRunInput {
  overrides?: unknown;
  limit?: unknown;
}

/** Simulación: NO cambia ningún replay. Guarda el plan y devuelve la primera página y el token. */
export async function createCleanupPlan(
  db: Db,
  ctx: { actorId: string | null; correlationId?: string },
  input: DryRunInput,
  deps: CleanupDeps = {},
) {
  const now = (deps.now ?? (() => new Date()))();
  const registry = deps.registry ?? SYSTEM_SETTINGS_REGISTRY;
  const env = deps.env ?? process.env;
  const limit = pageLimit(input.limit);
  const saved = await savedRaw(db);
  let savedPolicy: RetentionPolicy;
  try {
    savedPolicy = retentionPolicyOf(buildJanitorConfig(saved, registry, env));
  } catch (e) {
    throw conflict("settings_unreadable", `La configuración guardada del janitor es ilegible: ${(e as Error).message}`);
  }
  const ov = applyOverrides(saved, input.overrides, registry, env);
  if (!ov.ok) throw badRequest(ov.errors.join("; "));
  const config = ov.config;
  const policy = retentionPolicyOf(config);
  const ph = policyHash(policy);
  const usesOverrides = ph !== policyHash(savedPolicy);
  const plan = await planRetention(db, policy, now);
  const ids = plan.candidates.map((c) => c.battleId);
  const sha = idsSha256(ids);
  const expiresAt = new Date(now.getTime() + CLEANUP_TOKEN_TTL_MS);
  const [row] = (await db("replay_cleanup_plans")
    .insert({
      created_by: ctx.actorId,
      created_at: now,
      expires_at: expiresAt,
      policy: JSON.stringify(policy),
      policy_hash: ph,
      uses_overrides: usesOverrides,
      battle_ids: JSON.stringify(ids),
      ids_sha256: sha,
      total: ids.length,
      bytes: plan.bytes,
      blocked: plan.blocked,
    })
    .returning("id")) as { id: string }[];
  const planId = row!.id;
  await audit(db, {
    actorId: ctx.actorId,
    action: "replay.cleanup.dry_run",
    target: `replay-cleanup-plan:${planId}`,
    detail: { total: ids.length, bytes: plan.bytes, blocked: plan.blocked, cap: plan.cap, usesOverrides, policy },
    correlationId: ctx.correlationId,
  });
  const confirmToken = sign(
    { v: 1, p: planId, h: sha, ph, a: ctx.actorId, e: expiresAt.getTime() },
    (deps.secret ?? cleanupSecret)(),
  );
  return {
    mode: "dry_run" as const,
    planId,
    total: ids.length,
    bytes: plan.bytes,
    byClass: plan.byClass,
    publishedTotal: plan.publishedTotal,
    cap: plan.cap,
    blocked: plan.blocked,
    usesOverrides,
    janitorEnabled: config.enabled,
    policy,
    expiresAt: expiresAt.toISOString(),
    items: plan.candidates.slice(0, limit).map(itemView),
    nextCursor: ids.length > limit ? pageCursor(limit) : null,
    // Sólo un plan ejecutable trae token: uno bloqueado o con valores no guardados es una vista previa.
    confirmToken: plan.blocked || usesOverrides ? null : confirmToken,
  };
}

/** Página de la lista EXACTA de un plan (sólo lectura). */
export async function getCleanupPlanItems(db: Db, planId: string, query: { cursor?: unknown; limit?: unknown }) {
  if (!isUuid(planId)) throw notFound();
  const plan = (await db("replay_cleanup_plans").where({ id: planId }).first()) as Record<string, unknown> | undefined;
  if (!plan) throw notFound();
  const start = decodePage(query.cursor);
  const limit = pageLimit(query.limit);
  const ids = plan.battle_ids as string[];
  const slice = ids.slice(start, start + limit);
  const rows = slice.length
    ? ((await db("replay_artifacts as ra")
        .join("battles as b", "b.id", "ra.battle_id")
        .whereIn("ra.battle_id", slice)
        .select(
          "ra.battle_id",
          "ra.class",
          "ra.created_at",
          "ra.recipe_bytes",
          "ra.view_bytes",
          "ra.state",
          "b.official",
        )) as Record<string, unknown>[])
    : [];
  const byId = new Map(rows.map((r) => [r.battle_id as string, r]));
  return {
    planId,
    total: ids.length,
    items: slice.map((id) => {
      const r = byId.get(id);
      return {
        battleId: id,
        state: (r?.state as string | undefined) ?? "absent",
        class: (r?.class as string | undefined) ?? null,
        createdAt: r ? new Date(r.created_at as string).toISOString() : null,
        bytes: r ? Number(r.recipe_bytes) + Number(r.view_bytes ?? 0) : 0,
      };
    }),
    nextCursor: start + limit < ids.length ? pageCursor(start + limit) : null,
  };
}

/**
 * Ejecución con token. La REAUTENTICACIÓN la hace la ruta ANTES de llamar aquí. Códigos (409):
 * `confirmation_token_invalid` (manipulado, de otro admin, ya usado o lista alterada), `confirmation_expired`,
 * `policy_changed` (la política vigente ya no es la del plan, o el plan era una vista previa con overrides) y
 * `cleanup_blocked` (el plan supera el tope por pasada).
 */
export async function runCleanupPlan(
  db: Db,
  ctx: { actorId: string | null; correlationId?: string },
  confirmToken: unknown,
  deps: CleanupDeps = {},
) {
  const now = (deps.now ?? (() => new Date()))();
  const registry = deps.registry ?? SYSTEM_SETTINGS_REGISTRY;
  const env = deps.env ?? process.env;
  const p = verifyCleanupToken(confirmToken, (deps.secret ?? cleanupSecret)());
  if (!p) throw conflict("confirmation_token_invalid", "confirmToken inválido o manipulado");
  if (p.a !== ctx.actorId) throw conflict("confirmation_token_invalid", "confirmToken de otro administrador");
  if (now.getTime() >= p.e) throw conflict("confirmation_expired", "confirmToken caducado: repite la simulación");

  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const plan = (await t("replay_cleanup_plans").where({ id: p.p }).forUpdate().first()) as
      Record<string, unknown> | undefined;
    if (!plan || plan.consumed_at !== null) {
      throw conflict("confirmation_token_invalid", "El plan no existe o ya se ejecutó");
    }
    if (new Date(plan.expires_at as string).getTime() <= now.getTime()) {
      throw conflict("confirmation_expired", "El plan ha caducado: repite la simulación");
    }
    const ids = plan.battle_ids as string[];
    if (plan.ids_sha256 !== p.h || idsSha256(ids) !== p.h || plan.policy_hash !== p.ph) {
      throw conflict("confirmation_token_invalid", "La lista o la política del plan no son las firmadas");
    }
    if (plan.uses_overrides) {
      throw conflict("policy_changed", "El plan se calculó con valores no guardados: guarda la configuración y repite");
    }
    if (plan.blocked) {
      throw conflict("cleanup_blocked", "El plan supera el tope por pasada: ajusta la configuración y repite");
    }
    // La política vigente debe ser la del plan (cambiar la retención entre medias invalida el token).
    const saved = await savedRaw(t);
    let current: RetentionPolicy;
    try {
      current = retentionPolicyOf(buildJanitorConfig(saved, registry, env));
    } catch (e) {
      throw conflict("settings_unreadable", `La configuración del janitor es ilegible: ${(e as Error).message}`);
    }
    if (policyHash(current) !== p.ph) {
      throw conflict("policy_changed", "La política de retención cambió desde la simulación: repite la simulación");
    }
    const enabled = buildJanitorConfig(saved, registry, env).enabled;
    const skipped: { battleId: string; reason: string }[] = [];
    let trashed = 0;
    let bytes = 0;
    for (const id of ids) {
      const out = await trashIfEligible(t, id, {
        policy: current,
        now,
        actorId: ctx.actorId,
        trigger: "manual",
        planId: p.p,
        correlationId: ctx.correlationId,
      });
      if (out.trashed) {
        trashed++;
        bytes += Number(out.artifact!.recipe_bytes) + Number(out.artifact!.view_bytes ?? 0);
      } else skipped.push({ battleId: id, reason: out.reason ?? "unknown" });
    }
    const result = { trashed, bytes, skipped: skipped.length };
    const n = await t("replay_cleanup_plans")
      .where({ id: p.p })
      .whereNull("consumed_at")
      .update({ consumed_at: now, consumed_by: ctx.actorId, result: JSON.stringify(result) });
    if (n !== 1) throw conflict("confirmation_token_invalid", "El plan ya se ejecutó");
    await audit(t, {
      actorId: ctx.actorId,
      action: "replay.cleanup.run",
      target: `replay-cleanup-plan:${p.p}`,
      detail: { ...result, total: ids.length, janitorEnabled: enabled, reauth: true },
      correlationId: ctx.correlationId,
    });
    return {
      mode: "run" as const,
      planId: p.p,
      total: ids.length,
      trashed,
      bytes,
      skipped,
      janitorEnabled: enabled,
      // Con el janitor apagado los ficheros no se mueven ni se purgan: quedan en la papelera lógica.
      physicalCleanup: enabled ? ("scheduled" as const) : ("deferred_until_enabled" as const),
    };
  });
}

/** Estado del janitor: configuración vigente, procesos que han informado y últimas pasadas auditadas. */
export async function getJanitorStatus(db: Db, deps: CleanupDeps = {}) {
  const registry = deps.registry ?? SYSTEM_SETTINGS_REGISTRY;
  const env = deps.env ?? process.env;
  let config: ReturnType<typeof buildJanitorConfig> | null = null;
  let settingsError: string | null = null;
  try {
    config = buildJanitorConfig(await savedRaw(db), registry, env);
  } catch (e) {
    settingsError = (e as Error).message;
  }
  const instances = (await db("replay_janitor_state").orderBy("heartbeat_at", "desc").limit(10).select()) as Record<
    string,
    unknown
  >[];
  const runs = (await db("audit_log")
    .where({ action: "replay.retention.run" })
    .orderBy("id", "desc")
    .limit(10)
    .select("at", "detail")) as { at: Date; detail: Record<string, unknown> }[];
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return {
    enabled: config?.enabled ?? false,
    intervalMinutes: config?.intervalMinutes ?? null,
    quietWindow: config ? { startMinuteUtc: config.quietStartMinute, endMinuteUtc: config.quietEndMinute } : null,
    settingsError,
    instances: instances.map((r) => ({
      // R361 · nunca el `owner` guardado tal cual (las filas antiguas llevan hostname y pid): ver janitor-owner.ts.
      owner: publicOwner(r.owner as string),
      lastStartedAt: iso(r.last_started_at),
      lastFinishedAt: iso(r.last_finished_at),
      nextRunAt: iso(r.next_run_at),
      lastOutcome: (r.last_outcome as string | null) ?? null,
      heartbeatAt: iso(r.heartbeat_at),
    })),
    lastRuns: runs.map((r) => ({ at: iso(r.at), ...(r.detail as Record<string, unknown>) })),
  };
}
