/**
 * v1x:A · Anular el resultado de una batalla y revisar al campeón (docs/technical/champion-review.md). Sólo el
 * administrador, con el límite de intentos, la reautenticación y la frase literal del resto de acciones delicadas.
 */
import { Router, type Request } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { notFound, tooMany } from "../errors.js";
import { pathParam } from "../params.js";
import type { RateLimiterLike } from "../middleware/shared-rate-limit.js";
import { requireStrongReauth } from "./auth.js";
import { annulBattle, previewAnnulment, retryRatingReturn } from "../services/battle-annulment.js";
import { championReview, decideChampion } from "../services/champion-review.js";

export function championReviewRoutes(db: Db, deps: { actionLimiter: RateLimiterLike }): Router {
  const router = Router();
  const ctx = (req: Request) => ({ actorId: req.auth?.userId ?? null, correlationId: req.correlationId });
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
  async function reauth(req: Request): Promise<void> {
    if (!(await deps.actionLimiter.hit(`champion-review:${req.auth!.userId}`)))
      throw tooMany("Demasiados intentos: espera unos minutos");
    const me = await db("users").where({ id: req.auth!.userId }).first();
    if (!me) throw notFound();
    await requireStrongReauth(db, me, { password: body(req).password, totp: body(req).totp });
  }

  defineOperation(router, "previewBattleAnnulment", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await previewAnnulment(db, req.auth, pathParam(req, "battleId")));
  });
  defineOperation(router, "annulBattle", async (req, res) => {
    await reauth(req);
    res.json(await annulBattle(db, ctx(req), pathParam(req, "battleId"), body(req)));
  });
  // Sin contraseña: no decide nada nuevo, sólo termina una anulación ya confirmada.
  defineOperation(router, "retryRatingReturn", async (req, res) => {
    res.status(202).json(await retryRatingReturn(db, ctx(req), pathParam(req, "battleId")));
  });
  defineOperation(router, "getChampionReview", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await championReview(db, req.auth, pathParam(req, "tournamentId")));
  });
  defineOperation(router, "decideChampion", async (req, res) => {
    await reauth(req);
    res.json(await decideChampion(db, ctx(req), req.auth, pathParam(req, "tournamentId"), body(req)));
  });
  return router;
}
