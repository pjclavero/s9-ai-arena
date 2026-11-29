/**
 * V1 REPLAYS · PR-6 · Administración → Replays: operaciones MÍNIMAS para la limpieza del janitor. Sólo admin.
 *
 *  - POST /admin/replays/cleanup                    `{mode:"dry_run", overrides?, limit?}` o
 *                                                   `{mode:"run", confirmToken, password, totp?}`
 *  - GET  /admin/replays/cleanup/plans/{id}/items   página de la lista EXACTA de un plan
 *  - GET  /admin/replays/janitor                    estado del janitor y últimas pasadas
 *
 * La pantalla (AdminReplaysPage) es de PR-8. La ejecución exige REAUTENTICACIÓN FUERTE (D-OP-44: un solo admin
 * basta, con reautenticación, confirmación por token y auditoría), y va PRIMERO: todo lo que no sea un
 * `dry_run` explícito sin credenciales frescas responde 401.
 */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { badRequest, tooMany } from "../errors.js";
import { requireStrongReauth } from "./auth.js";
import type { RateLimiterLike } from "../middleware/shared-rate-limit.js";
import {
  createCleanupPlan,
  getCleanupPlanItems,
  getJanitorStatus,
  runCleanupPlan,
  type CleanupDeps,
} from "../replay-cleanup.js";

export function adminReplaysRoutes(db: Db, deps: CleanupDeps & { confirmLimiter: RateLimiterLike }): Router {
  const router = Router();
  const ctx = (req: { auth?: { userId: string }; correlationId?: string }) => ({
    actorId: req.auth?.userId ?? null,
    correlationId: req.correlationId,
  });

  defineOperation(router, "replayCleanup", async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.setHeader("Cache-Control", "no-store");
    if (body.mode === "dry_run") {
      for (const k of Object.keys(body)) {
        if (!["mode", "overrides", "limit"].includes(k)) throw badRequest(`campo no admitido en dry_run: ${k}`);
      }
      res.json(await createCleanupPlan(db, ctx(req), { overrides: body.overrides, limit: body.limit }, deps));
      return;
    }
    // Cualquier otra cosa: reautenticación PRIMERO (un access token robado no ejecuta una limpieza).
    if (!(await deps.confirmLimiter.hit(`replay-cleanup:${req.auth!.userId}`))) {
      throw tooMany("Demasiados intentos de confirmación: espera unos minutos");
    }
    const user = await db("users").where({ id: req.auth!.userId }).first();
    await requireStrongReauth(db, user, { password: body.password, totp: body.totp });
    if (body.mode !== "run") throw badRequest('mode debe ser "dry_run" o "run"');
    if (typeof body.confirmToken !== "string") throw badRequest("confirmToken es obligatorio");
    res.json(await runCleanupPlan(db, ctx(req), body.confirmToken, deps));
  });

  defineOperation(router, "getReplayCleanupPlanItems", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(
      await getCleanupPlanItems(db, String(req.params.id), { cursor: req.query.cursor, limit: req.query.limit }),
    );
  });

  defineOperation(router, "getReplayJanitorStatus", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await getJanitorStatus(db, deps));
  });

  return router;
}
