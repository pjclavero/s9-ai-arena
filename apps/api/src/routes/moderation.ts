/**
 * V1 MOD-WEB + sesiones · Operaciones de moderación y de cierre de sesiones ajenas, todas desde la web.
 *
 * Reglas comunes (D-OP-44 y «Añadido 29-nov»):
 *  - la REAUTENTICACIÓN fuerte (`requireStrongReauth`: contraseña y, si la cuenta tiene 2FA, TOTP de un solo uso o
 *    código de recuperación) va PRIMERO, tras un límite de intentos por actor: sin credenciales frescas, 401 antes de
 *    revelar si el objeto existe;
 *  - lo que puede tener efectos que no se deshacen exige además la FRASE literal fijada por el servidor
 *    (`confirmPhrase`): suspender una versión (descalifica batallas ya agendadas) y cerrar las sesiones de otra cuenta;
 *  - todo queda en audit_log, sin secretos (ni contraseña, ni TOTP, ni frase).
 *
 * RBAC (x-min-role del contrato): suspender y reactivar versiones de bot = moderator (la RBAC ya lo preveía para
 * suspender); catálogo, mapas y sesiones de otra cuenta = admin.
 */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { badRequest, conflict, notFound, tooMany } from "../errors.js";
import { isUuid, pathParam } from "../params.js";
import { audit } from "../audit.js";
import { requireStrongReauth, revokeOtherSessions } from "./auth.js";
import type { RateLimiterLike } from "../middleware/shared-rate-limit.js";
import { applyTransition } from "../services/bots.js";
import { versionToJson } from "./bots.js";
import { CatalogImmutableError, importCatalogVersion } from "../services/catalog.js";
import { requireConfirmPhrase } from "../services/account-recovery.js";
import { rejectTrialCatalog } from "../services/trial-catalog.js";
import {
  assertCatalogModules,
  moderationReason,
  reinstateBotVersion,
  setCatalogVersionRetired,
  setMapVersionRetired,
  suspendPhrase,
} from "../services/moderation.js";

export interface ModerationDeps {
  /** Límite de acciones con reautenticación por actor (el mismo de ADM-3: 20 cada 5 min, sobre api_usage). */
  actionLimiter: RateLimiterLike;
}

type Req = { auth?: { userId: string; sessionId: string }; body?: unknown; correlationId?: string };

export function moderationRoutes(db: Db, deps: ModerationDeps): Router {
  const router = Router();
  const ctx = (req: Req) => ({ actorId: req.auth?.userId ?? null, correlationId: req.correlationId });
  const body = (req: Req) => (req.body ?? {}) as Record<string, unknown>;

  async function reauth(req: Req): Promise<void> {
    if (!(await deps.actionLimiter.hit(`moderation:${req.auth!.userId}`))) {
      throw tooMany("Demasiados intentos: espera unos minutos");
    }
    const me = await db("users").where({ id: req.auth!.userId }).first();
    if (!me) throw notFound();
    await requireStrongReauth(db, me, { password: body(req).password, totp: body(req).totp });
  }

  async function botVersion(req: { params: Record<string, string | string[] | undefined> }) {
    const botId = pathParam(req, "botId");
    if (!isUuid(botId)) throw notFound();
    const bot = await db("bots").where({ id: botId }).first();
    if (!bot) throw notFound();
    const n = Number(pathParam(req, "version"));
    if (!Number.isInteger(n) || n < 1) throw notFound();
    const v = await db("bot_versions").where({ bot_id: botId, version: n }).first();
    if (!v) throw notFound();
    return { bot, v };
  }

  // ------------------------------------------------------------ versiones de bot
  // Antes vivía en routes/bots.ts sin reautenticación ni frase (sólo `reason`). CONTRATO 0.37.0: x-reauth + frase.
  defineOperation(router, "suspendBotVersion", async (req, res) => {
    await reauth(req);
    const { bot, v } = await botVersion(req);
    const reason = moderationReason(body(req).reason);
    const expected = suspendPhrase(String(bot.name), Number(v.version));
    const supplied = body(req).confirmPhrase;
    if (typeof supplied !== "string" || supplied.trim() !== expected) {
      throw badRequest(`Falta la confirmación explícita: confirmPhrase debe ser «${expected}»`);
    }
    // Máquina 17.1 (TRANSITIONS.suspend): condicional sobre el estado leído; guarda el estado previo para reactivar.
    const updated = await applyTransition(
      db,
      req.auth,
      v,
      "suspend",
      { suspend_reason: reason, suspended_from: v.state },
      req.correlationId,
      { reason },
    );
    res.json(versionToJson(updated));
  });

  defineOperation(router, "reinstateBotVersion", async (req, res) => {
    await reauth(req);
    const { v } = await botVersion(req);
    const reason = moderationReason(body(req).reason);
    const updated = await reinstateBotVersion(db, ctx(req), v, reason);
    res.json(versionToJson(updated));
  });

  // ------------------------------------------------------------------ catálogo
  // Antes en routes/catalog.ts sólo con el rol. CONTRATO 0.37.0: x-reauth (la web importa desde Administración).
  defineOperation(router, "importCatalogVersion", async (req, res) => {
    await reauth(req);
    rejectTrialCatalog(body(req)); // v2x:H
    const { catalogVersion, modules } = body(req);
    if (
      typeof catalogVersion !== "string" ||
      !catalogVersion ||
      catalogVersion.length > 64 ||
      !Array.isArray(modules)
    ) {
      throw badRequest("catalogVersion (máx. 64) y modules obligatorios");
    }
    // El MISMO esquema que el catálogo del repo: la web no puede colar un módulo que el validador no entienda.
    assertCatalogModules(modules);
    try {
      const result = await importCatalogVersion(db, catalogVersion, modules as never);
      await audit(db, {
        actorId: req.auth!.userId,
        action: "admin.catalog.imported",
        target: `catalog:${catalogVersion}`,
        detail: { inserted: result.inserted, unchanged: result.unchanged },
        correlationId: req.correlationId,
      });
      res.status(201).json(result);
    } catch (e) {
      if (e instanceof CatalogImmutableError) throw conflict("immutable", e.message);
      throw e;
    }
  });

  defineOperation(router, "setCatalogVersionStatus", async (req, res) => {
    await reauth(req);
    const catalogVersion = pathParam(req, "catalogVersion");
    if (!catalogVersion || catalogVersion.length > 64) throw notFound();
    const status = body(req).status;
    if (status !== "active" && status !== "retired") throw badRequest("status debe ser active o retired");
    const reason = moderationReason(body(req).reason);
    res.json(await setCatalogVersionRetired(db, ctx(req), catalogVersion, status === "retired", reason));
  });

  // ---------------------------------------------------------------------- mapas
  defineOperation(router, "setMapVersionRetirement", async (req, res) => {
    await reauth(req);
    const mapId = pathParam(req, "mapId");
    const version = Number(pathParam(req, "version"));
    if (!mapId || mapId.length > 128 || !Number.isInteger(version) || version < 1) throw notFound();
    const retired = body(req).retired;
    if (typeof retired !== "boolean") throw badRequest("retired debe ser true o false");
    const reason = moderationReason(body(req).reason);
    res.json(await setMapVersionRetired(db, ctx(req), mapId, version, retired, reason));
  });

  // ---------------------------------------------------- sesiones de otra cuenta (admin)
  // Cierra TODAS las sesiones de la cuenta (refresh y access token quedan inválidos en el acto). Si la cuenta es la
  // del propio admin, conserva la sesión con la que lo pide (para eso está «Mi cuenta», pero no lo dejamos fuera).
  defineOperation(router, "revokeUserSessions", async (req, res) => {
    await reauth(req);
    const userId = pathParam(req, "userId");
    if (!isUuid(userId)) throw notFound();
    await requireConfirmPhrase(db, userId, "sessions", body(req).confirmPhrase);
    const self = userId === req.auth!.userId;
    const revoked = self
      ? await revokeOtherSessions(db, userId, req.auth!.sessionId)
      : await db("sessions").where({ user_id: userId }).whereNull("revoked_at").update({ revoked_at: db.fn.now() });
    await audit(db, {
      actorId: req.auth!.userId,
      action: "auth.sessions.revoked_by_admin",
      target: `user:${userId}`,
      detail: { revoked, keptCurrent: self },
      correlationId: req.correlationId,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ userId, revoked });
  });

  return router;
}
