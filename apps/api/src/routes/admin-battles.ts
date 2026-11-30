/**
 * V1 ADM-4 · Administración → Batallas y cola. Sólo admin (x-min-role del contrato).
 *
 *  - GET  /admin/battles                              batallas + su trabajo `run_battle` (filtros: estado,
 *                                                     failureKind, torneo, needsReview); sin secretos
 *  - GET  /admin/jobs                                 trabajos de la cola (filtros: estado, tipo, torneo, batalla)
 *  - GET  /admin/jobs/{jobId}                         detalle: intentos, last_error REDACTADO, error_class, lease, fechas
 *  - POST /admin/battles/{battleId}/cancel            cancelar (scheduled/running), terminal y sin resultado
 *  - POST /admin/jobs/{jobId}/requeue                 reencolar un `needs_review` con intentos controlados
 *  - POST /admin/jobs/{jobId}/discard                 descartar un `needs_review` (terminal, sin resultado)
 *  - GET  /admin/tournaments/{tournamentId}/stuck     qué haría el desatasco (sin cambiar nada)
 *  - POST /admin/tournaments/{tournamentId}/unstick   desatascar un torneo con calendario
 *  - POST /admin/tournaments/{tournamentId}/schedule/retry   ADM-4b · reintentar el calendario de un torneo cerrado
 *                                                     sin calendario (sin duplicar)
 *  - POST /admin/tournaments/{tournamentId}/cancel    ADM-4b · cancelar un torneo cerrado sin calendario (#288/#289)
 *
 * MODELO DE UN ADMINISTRADOR: lo hace UN admin, sin segundo admin. Las escrituras llevan, por este orden, límite de
 * intentos por admin, reautenticación fuerte (401), frase literal comprobada por el servidor (400) y audit_log.
 * Ver services/admin-battle-queue.ts (y por qué no usan el marco `admin_operations`).
 */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { notFound, tooMany } from "../errors.js";
import { isUuid, pathParam } from "../params.js";
import { parseLimit } from "../serialize.js";
import { requireStrongReauth } from "./auth.js";
import type { RateLimiterLike } from "../middleware/shared-rate-limit.js";
import {
  battleCancelPhrase,
  cancelBattle,
  cancelStuckTournament,
  discardJob,
  getAdminJob,
  getTournamentStuckReport,
  jobDiscardPhrase,
  jobRequeuePhrase,
  listAdminBattles,
  listAdminJobs,
  requeueJob,
  requirePhrase,
  retryTournamentSchedule,
  scheduleRetryPhrase,
  tournamentCancelPhrase,
  tournamentUnstickPhrase,
  unstickTournament,
} from "../services/admin-battle-queue.js";

export interface AdminBattlesDeps {
  /** Límite de acciones con reautenticación por admin (compartido con ADM-3). */
  actionLimiter: RateLimiterLike;
}

export function adminBattlesRoutes(db: Db, deps: AdminBattlesDeps): Router {
  const router = Router();
  const ctx = (req: { auth?: { userId: string }; correlationId?: string }) => ({
    actorId: req.auth?.userId ?? null,
    correlationId: req.correlationId,
  });
  const idParam = (req: { params: Record<string, string | string[] | undefined> }, name: string): string => {
    const id = pathParam(req, name);
    if (!isUuid(id)) throw notFound();
    return id;
  };
  const body = (req: { body?: unknown }) => (req.body ?? {}) as Record<string, unknown>;

  /** Límite + reautenticación fuerte (contraseña y, si la cuenta tiene 2FA, TOTP o código de recuperación). */
  async function reauth(req: { auth?: { userId: string }; body?: unknown }): Promise<void> {
    if (!(await deps.actionLimiter.hit(`admin-battles:${req.auth!.userId}`))) {
      throw tooMany("Demasiados intentos: espera unos minutos");
    }
    const me = await db("users").where({ id: req.auth!.userId }).first();
    if (!me) throw notFound();
    await requireStrongReauth(db, me, { password: body(req).password, totp: body(req).totp });
  }

  defineOperation(router, "listAdminBattles", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await listAdminBattles(db, req.query as Record<string, unknown>, parseLimit(req.query.limit)));
  });

  defineOperation(router, "listAdminJobs", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await listAdminJobs(db, req.query as Record<string, unknown>, parseLimit(req.query.limit)));
  });

  defineOperation(router, "getAdminJob", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await getAdminJob(db, idParam(req, "jobId")));
  });

  defineOperation(router, "cancelAdminBattle", async (req, res) => {
    // x-reauth: la reautenticación va PRIMERO (sin credenciales frescas ⇒ 401 aunque el id no exista).
    await reauth(req);
    const id = idParam(req, "battleId");
    requirePhrase(body(req).confirmPhrase, battleCancelPhrase(id));
    res.setHeader("Cache-Control", "no-store");
    res.json(await cancelBattle(db, ctx(req), id, body(req).reason));
  });

  defineOperation(router, "requeueAdminJob", async (req, res) => {
    await reauth(req);
    const id = idParam(req, "jobId");
    requirePhrase(body(req).confirmPhrase, jobRequeuePhrase(id));
    res.setHeader("Cache-Control", "no-store");
    res.json(await requeueJob(db, ctx(req), id));
  });

  defineOperation(router, "discardAdminJob", async (req, res) => {
    await reauth(req);
    const id = idParam(req, "jobId");
    requirePhrase(body(req).confirmPhrase, jobDiscardPhrase(id));
    res.setHeader("Cache-Control", "no-store");
    res.json(await discardJob(db, ctx(req), id));
  });

  defineOperation(router, "getTournamentStuckReport", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await getTournamentStuckReport(db, idParam(req, "tournamentId")));
  });

  defineOperation(router, "unstickAdminTournament", async (req, res) => {
    await reauth(req);
    const id = idParam(req, "tournamentId");
    requirePhrase(body(req).confirmPhrase, tournamentUnstickPhrase(id));
    res.setHeader("Cache-Control", "no-store");
    res.json(await unstickTournament(db, ctx(req), id));
  });

  defineOperation(router, "retryAdminTournamentSchedule", async (req, res) => {
    await reauth(req);
    const id = idParam(req, "tournamentId");
    requirePhrase(body(req).confirmPhrase, scheduleRetryPhrase(id));
    res.setHeader("Cache-Control", "no-store");
    res.json(await retryTournamentSchedule(db, ctx(req), id));
  });

  defineOperation(router, "cancelAdminTournament", async (req, res) => {
    await reauth(req);
    const id = idParam(req, "tournamentId");
    requirePhrase(body(req).confirmPhrase, tournamentCancelPhrase(id));
    res.setHeader("Cache-Control", "no-store");
    res.json(await cancelStuckTournament(db, ctx(req), id, body(req).reason));
  });

  return router;
}
