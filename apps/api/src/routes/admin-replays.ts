/**
 * V1 REPLAYS · PR-6 · Administración → Replays: operaciones MÍNIMAS para la limpieza del janitor. Sólo admin.
 *
 *  - POST /admin/replays/cleanup                    `{mode:"dry_run", overrides?, limit?}` o
 *                                                   `{mode:"run", confirmToken, password, totp?}`
 *  - GET  /admin/replays/cleanup/plans/{id}/items   página de la lista EXACTA de un plan
 *  - GET  /admin/replays/janitor                    estado del janitor y últimas pasadas
 *
 * V1 REPLAYS · PR-7 / PR-8 (ADM-5) · acciones sobre UN replay y espacio (replay-admin.ts):
 *  - GET    /admin/replays                          listado y búsqueda (estado, clase, protegido, prefijo del id)
 *  - GET    /admin/replays/usage                    usado / disponible (statfs, sólo lectura) / cuota / reserva
 *  - DELETE /admin/replays/{battleId}               a la papelera (reautenticación + frase `BORRAR REPLAY <8>`)
 *  - POST   /admin/replays/{battleId}/restore       de la papelera, mientras no se haya purgado
 *  - POST   /admin/replays/{battleId}/purge         purga irreversible (reautenticación + frase `PURGAR REPLAY <8>`)
 *  - POST   /admin/replays/{battleId}/protect       proteger con motivo
 *  - POST   /admin/replays/{battleId}/unprotect     desproteger: reautenticación; si es OFICIAL, además la frase
 *                                                   `DESPROTEGER OFICIAL <8>` (D-7)
 *
 * La pantalla (AdminReplaysPage) es de PR-8. La ejecución exige REAUTENTICACIÓN FUERTE (D-OP-44: un solo admin
 * basta, con reautenticación, confirmación por token y auditoría), y va PRIMERO: todo lo que no sea un
 * `dry_run` explícito sin credenciales frescas responde 401.
 */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { badRequest, notFound, tooMany } from "../errors.js";
import { isUuid, pathParam } from "../params.js";
import { parseLimit } from "../serialize.js";
import { requireStrongReauth } from "./auth.js";
import type { RateLimiterLike } from "../middleware/shared-rate-limit.js";
import {
  createCleanupPlan,
  getCleanupPlanItems,
  getJanitorStatus,
  runCleanupPlan,
  type CleanupDeps,
} from "../replay-cleanup.js";
import {
  deleteReplay,
  getReplayStorageUsage,
  listAdminReplays,
  protectReplay,
  purgeReplay,
  replayDeletePhrase,
  replayPurgePhrase,
  requireReplayPhrase,
  restoreReplay,
  unprotectReplay,
  type ReplayAdminDeps,
} from "../replay-admin.js";

export function adminReplaysRoutes(
  db: Db,
  deps: CleanupDeps & ReplayAdminDeps & { confirmLimiter: RateLimiterLike },
): Router {
  const router = Router();
  const ctx = (req: { auth?: { userId: string }; correlationId?: string }) => ({
    actorId: req.auth?.userId ?? null,
    correlationId: req.correlationId,
  });
  const body = (req: { body?: unknown }) => (req.body ?? {}) as Record<string, unknown>;
  const idParam = (req: { params: Record<string, string | string[] | undefined> }): string => {
    const id = pathParam(req, "battleId");
    if (!isUuid(id)) throw notFound();
    return id;
  };
  /** PR-7 · límite + reautenticación fuerte (contraseña y, con 2FA, TOTP de un solo uso o código de recuperación). */
  async function reauth(req: { auth?: { userId: string }; body?: unknown }): Promise<void> {
    if (!(await deps.confirmLimiter.hit(`replay-action:${req.auth!.userId}`))) {
      throw tooMany("Demasiados intentos: espera unos minutos");
    }
    const me = await db("users").where({ id: req.auth!.userId }).first();
    if (!me) throw notFound();
    await requireStrongReauth(db, me, { password: body(req).password, totp: body(req).totp });
  }

  defineOperation(router, "listAdminReplays", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await listAdminReplays(db, req.query as Record<string, unknown>, parseLimit(req.query.limit ?? 50)));
  });

  defineOperation(router, "getReplayStorageUsage", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await getReplayStorageUsage(db, deps));
  });

  defineOperation(router, "deleteAdminReplay", async (req, res) => {
    // x-reauth: la reautenticación va PRIMERO (sin credenciales frescas ⇒ 401 aunque el id no exista).
    await reauth(req);
    const id = idParam(req);
    requireReplayPhrase(body(req).confirmPhrase, replayDeletePhrase(id));
    res.setHeader("Cache-Control", "no-store");
    res.json(await deleteReplay(db, ctx(req), id, body(req).reason, deps));
  });

  defineOperation(router, "restoreAdminReplay", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await restoreReplay(db, ctx(req), idParam(req), { protect: body(req).protect }, deps));
  });

  defineOperation(router, "purgeAdminReplay", async (req, res) => {
    await reauth(req);
    const id = idParam(req);
    requireReplayPhrase(body(req).confirmPhrase, replayPurgePhrase(id));
    res.setHeader("Cache-Control", "no-store");
    res.json(await purgeReplay(db, ctx(req), id, deps));
  });

  defineOperation(router, "protectAdminReplay", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await protectReplay(db, ctx(req), idParam(req), body(req).reason, deps));
  });

  defineOperation(router, "unprotectAdminReplay", async (req, res) => {
    await reauth(req);
    const id = idParam(req);
    res.setHeader("Cache-Control", "no-store");
    res.json(
      await unprotectReplay(db, ctx(req), id, { reason: body(req).reason, confirmPhrase: body(req).confirmPhrase }),
    );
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
