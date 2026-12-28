/** W-19 · Administración → Catálogo y mapas → Reglas de plataforma. Sólo admin (`x-min-role` del contrato). */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { getPlatformRules, previewPlatformRules, updatePlatformRules } from "../services/platform-rules.js";

export function platformRulesRoutes(db: Db): Router {
  const router = Router();
  defineOperation(router, "getPlatformRules", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await getPlatformRules(db));
  });
  defineOperation(router, "previewPlatformRules", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await previewPlatformRules(db, req.body));
  });
  defineOperation(router, "updatePlatformRules", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(
      await updatePlatformRules(db, req.body, { actorId: req.auth!.userId, correlationId: req.correlationId }),
    );
  });
  return router;
}
