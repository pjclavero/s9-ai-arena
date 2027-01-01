/** v1x · Los tres Elo: listas e historiales públicos, perfiles por temporada y comparación con el recálculo. */
import { Router, type Request, type Response } from "express";
import { RATING_SCOPES } from "../../../../packages/competition/contracts.js";
import { resolveSeasonId } from "../../../tournament-worker/src/season.js";
import type { Db } from "../db/connection.js";
import { badRequest } from "../errors.js";
import { pathParam } from "../params.js";
import { defineOperation } from "../registry.js";
import {
  assignRatingProfile,
  createRatingProfile,
  deleteRatingProfile,
  listRatingProfiles,
  updateRatingProfile,
} from "../services/rating-profiles.js";
import { compareRatings, listRatings, ratingHistoryOf, type RatingQuery } from "../services/scoped-ratings.js";

const MODES = ["deathmatch", "team_deathmatch", "capture_the_flag", "zone_control"];

function seasonAndMode(req: Request) {
  const mode = typeof req.query.mode === "string" ? req.query.mode : "deathmatch";
  if (!MODES.includes(mode)) throw badRequest(`mode debe ser uno de: ${MODES.join(", ")}`);
  return { seasonId: resolveSeasonId(req.query.seasonId), mode };
}
function ratingQuery(req: Request): RatingQuery {
  const scope = RATING_SCOPES.find((s) => s === req.query.scope);
  if (!scope) throw badRequest(`scope debe ser uno de: ${RATING_SCOPES.join(", ")}`);
  return { scope, ...seasonAndMode(req) };
}
/** Lo que se ve depende de quién pregunta (bots privados): nunca en una caché compartida. */
const noStore = (res: Response) => res.setHeader("Cache-Control", "private, no-store");

export function ratingRoutes(db: Db): Router {
  const router = Router();
  const actor = (req: Request) => ({ actorId: req.auth!.userId, correlationId: req.correlationId });

  defineOperation(router, "listRatings", async (req, res) => {
    noStore(res);
    res.json(await listRatings(db, req.auth, ratingQuery(req)));
  });
  defineOperation(router, "getRatingHistory", async (req, res) => {
    noStore(res);
    const subjectId = typeof req.query.subjectId === "string" ? req.query.subjectId : "";
    res.json(await ratingHistoryOf(db, req.auth, { ...ratingQuery(req), subjectId }));
  });

  defineOperation(router, "listRatingProfiles", async (_req, res) => {
    noStore(res);
    res.json(await listRatingProfiles(db));
  });
  defineOperation(router, "createRatingProfile", async (req, res) => {
    noStore(res);
    res.status(201).json(await createRatingProfile(db, req.body, actor(req)));
  });
  defineOperation(router, "updateRatingProfile", async (req, res) => {
    noStore(res);
    res.json(await updateRatingProfile(db, pathParam(req, "profileId"), req.body, actor(req)));
  });
  defineOperation(router, "deleteRatingProfile", async (req, res) => {
    await deleteRatingProfile(db, pathParam(req, "profileId"), actor(req));
    res.status(204).end();
  });
  defineOperation(router, "assignRatingProfile", async (req, res) => {
    await assignRatingProfile(db, pathParam(req, "seasonId"), req.body, actor(req));
    noStore(res);
    res.json(await listRatingProfiles(db));
  });
  defineOperation(router, "compareRatings", async (req, res) => {
    noStore(res);
    const { seasonId, mode } = seasonAndMode(req);
    res.json(await compareRatings(db, seasonId, mode));
  });
  return router;
}
