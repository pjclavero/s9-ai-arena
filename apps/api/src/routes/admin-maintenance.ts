/**
 * V1 ADM-7 · Administración → Mantenimiento: el reset previo a V1 desde la web (D-OP-44: UN admin, sin consola).
 *
 *  - GET  /admin/maintenance/reset                estado: modo mantenimiento, precondiciones, plan y órdenes
 *  - POST /admin/maintenance/reset                DRY-RUN obligatorio + orden irreversible a confirmar (token, frase)
 *  - POST /admin/maintenance/reset/{id}/confirm   REAUTENTICACIÓN fuerte (401) primero; frase (400) y huella del
 *                                                 plan; ejecuta el reset en una sola transacción
 *  - POST /admin/maintenance/reset/{id}/cancel    cancela la simulación sin confirmar
 *
 * Entrar y salir del modo mantenimiento (con motivo y duración máxima) es `PUT /admin/maintenance` (ADM-6, ampliado).
 * Las tres escrituras pasan el gate del modo mantenimiento (el reset lo EXIGE).
 */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { notFound, tooMany } from "../errors.js";
import { isUuid, pathParam } from "../params.js";
import { requireStrongReauth } from "./auth.js";
import type { RateLimiterLike } from "../middleware/shared-rate-limit.js";
import { cancelReset, confirmReset, previewReset, resetStatus, type V1ResetDeps } from "../services/v1-reset.js";

export interface AdminMaintenanceDeps extends V1ResetDeps {
  /** Límite de acciones por admin (compartido con ADM-3/4/6). */
  actionLimiter: RateLimiterLike;
}

export function adminMaintenanceRoutes(db: Db, deps: AdminMaintenanceDeps): Router {
  const router = Router();
  const ctx = (req: { auth?: { userId: string }; correlationId?: string }) => ({
    actorId: req.auth?.userId ?? null,
    correlationId: req.correlationId,
  });
  const body = (req: { body?: unknown }) => (req.body ?? {}) as Record<string, unknown>;
  async function limit(req: { auth?: { userId: string } }): Promise<void> {
    if (!(await deps.actionLimiter.hit(`admin-maintenance:${req.auth!.userId}`))) {
      throw tooMany("Demasiados intentos: espera unos minutos");
    }
  }
  const id = (req: Parameters<typeof pathParam>[0]) => {
    const v = pathParam(req, "id");
    if (!isUuid(v)) throw notFound();
    return v;
  };

  defineOperation(router, "getAdminResetStatus", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await resetStatus(db, ctx(req)));
  });

  defineOperation(router, "previewAdminReset", async (req, res) => {
    await limit(req);
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(await previewReset(db, ctx(req), deps));
  });

  // x-reauth: la reautenticación va PRIMERO (sin credenciales frescas ⇒ 401 aunque falte la frase o el token).
  defineOperation(router, "confirmAdminReset", async (req, res) => {
    await limit(req);
    const opId = id(req);
    const me = await db("users").where({ id: req.auth!.userId }).first();
    if (!me) throw notFound();
    await requireStrongReauth(db, me, { password: body(req).password, totp: body(req).totp });
    res.setHeader("Cache-Control", "no-store");
    res.json(await confirmReset(db, ctx(req), opId, req.body, deps));
  });

  defineOperation(router, "cancelAdminReset", async (req, res) => {
    await limit(req);
    res.setHeader("Cache-Control", "no-store");
    res.json(await cancelReset(db, ctx(req), id(req)));
  });

  return router;
}
