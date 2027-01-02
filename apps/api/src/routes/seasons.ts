/**
 * v1x:A · Temporadas (docs/technical/seasons.md). La gestión es sólo del administrador. Activar, cerrar y pasar a pruebas
 * piden contraseña (y código si tiene 2FA) ANTES de mirar nada más, y la frase literal de la vista previa.
 */
import { Router, type Request } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { notFound, tooMany } from "../errors.js";
import { isUuid, pathParam } from "../params.js";
import { ROLE_RANK } from "../openapi.js";
import type { RateLimiterLike } from "../middleware/shared-rate-limit.js";
import { requireStrongReauth } from "./auth.js";
import { tournamentsFor } from "./tournaments.js";
import {
  createSeason,
  listAdminSeasons,
  listSeasons,
  previewSeason,
  runSeasonAction,
  seasonIdOf,
  setTournamentSeason,
  updateSeason,
  type SeasonAction,
} from "../services/seasons.js";

export function seasonRoutes(db: Db, deps: { actionLimiter: RateLimiterLike }): Router {
  const router = Router();
  const ctx = (req: Request) => ({ actorId: req.auth?.userId ?? null, correlationId: req.correlationId });
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;

  defineOperation(router, "listSeasons", async (req, res) => {
    // Depende de quién pregunta y cambia en el acto al activar otra: nunca en una caché.
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await listSeasons(db, { staff: (req.auth?.rank ?? 0) >= ROLE_RANK.organizer }));
  });

  defineOperation(router, "listAdminSeasons", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await listAdminSeasons(db));
  });

  defineOperation(router, "createSeason", async (req, res) => {
    res.status(201).json(await createSeason(db, ctx(req), body(req)));
  });

  defineOperation(router, "updateSeason", async (req, res) => {
    res.json(await updateSeason(db, ctx(req), seasonIdOf(pathParam(req, "seasonId")), body(req)));
  });

  defineOperation(router, "previewSeasonAction", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await previewSeason(db, seasonIdOf(pathParam(req, "seasonId")), body(req).action));
  });

  const action = (operationId: string, kind: SeasonAction) =>
    defineOperation(router, operationId, async (req, res) => {
      if (!(await deps.actionLimiter.hit(`seasons:${req.auth!.userId}`)))
        throw tooMany("Demasiados intentos: espera unos minutos");
      const me = await db("users").where({ id: req.auth!.userId }).first();
      if (!me) throw notFound();
      await requireStrongReauth(db, me, { password: body(req).password, totp: body(req).totp });
      res.json(await runSeasonAction(db, ctx(req), seasonIdOf(pathParam(req, "seasonId")), kind, body(req)));
    });
  action("activateSeason", "activate");
  action("closeSeason", "close");
  action("convertSeason", "convert");

  defineOperation(router, "setTournamentSeason", async (req, res) => {
    const id = pathParam(req, "tournamentId");
    const t = isUuid(id) ? await setTournamentSeason(db, ctx(req), req.auth, id, body(req).seasonId) : null;
    if (!t) throw notFound();
    res.json((await tournamentsFor(db, req.auth, [t]))[0]);
  });

  return router;
}
