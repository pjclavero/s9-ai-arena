/** v2x:H · Catálogo de ensayo. Las reglas están en services/trial-catalog.ts; aquí sólo se traduce la petición. */
import { Router, type Request } from "express";
import type { Db } from "../db/connection.js";
import { getReadableBattleOr404, canSeeBotDiagnostics, type BattleVisibility } from "../battle-access.js";
import { pathParam } from "../params.js";
import { defineOperation } from "../registry.js";
import * as trial from "../services/trial-catalog.js";

export function trialCatalogRoutes(db: Db, vis: () => BattleVisibility): Router {
  const router = Router();
  /** Todo lo de aquí es privado: nunca en una caché compartida. Apagado el interruptor, 404. */
  const on = (operationId: string, f: (req: Request) => Promise<unknown>, status = 200) =>
    defineOperation(router, operationId, async (req, res) => {
      await trial.assertTrialRoutes(db);
      const body = await f(req);
      res.setHeader("Cache-Control", "private, no-store");
      res.status(status).json(body);
    });
  const ctx = (req: Request) => ({ auth: req.auth!, correlationId: req.correlationId });

  on("getBaseTrialCatalog", async () => trial.baseTrialCatalog());
  on("listTrialCatalogs", (req) => trial.listTrialCatalogs(db, ctx(req)));
  on("createTrialCatalog", (req) => trial.createTrialCatalog(db, ctx(req), req.body), 201);
  on("getTrialCatalog", (req) => trial.getTrialCatalog(db, ctx(req), pathParam(req, "catalogId"), req.query.version));
  on(
    "createTrialCatalogVersion",
    (req) => trial.createTrialCatalogVersion(db, ctx(req), pathParam(req, "catalogId"), req.body),
    201,
  );
  on("listBotVehicles", (req) => trial.listBotVehicles(db, ctx(req), pathParam(req, "botId")));
  on("createBotVehicle", (req) => trial.createBotVehicle(db, ctx(req), pathParam(req, "botId"), req.body), 201);

  // Sin `on`: una práctica ya jugada se sigue pudiendo consultar con el interruptor apagado.
  defineOperation(router, "getBattleVehicles", async (req, res) => {
    const battle = await getReadableBattleOr404(db, pathParam(req, "battleId"), req.auth, vis());
    const rows = await db("participants as p")
      .join("bots as b", "b.id", "p.bot_id")
      .where("p.battle_id", battle.id)
      .select("b.id", "b.owner_id");
    const visible = new Set<string>(rows.filter((r) => canSeeBotDiagnostics(req.auth, r.owner_id)).map((r) => r.id));
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await trial.battleVehicles(db, battle.id, visible));
  });
  return router;
}
