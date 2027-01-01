/** v1x:D · Rutas de la plantilla inscrita y las alineaciones. Las reglas y el secreto: services/lineups.ts. */
import { Router, type Request, type Response } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { pathParam } from "../params.js";
import {
  admitBotVersion,
  deleteMatchLineup,
  deletePreset,
  listPresets,
  readMatchLineups,
  readRosterPolicy,
  readTeamLineups,
  saveReserves,
  saveRosterPolicy,
  savePreset,
  saveTeamLineup,
} from "../services/lineups.js";

export function lineupRoutes(db: Db): Router {
  const router = Router();
  const actorOf = (req: Request) => ({ userId: req.auth!.userId, rank: req.auth!.rank });
  const at = (req: Request, name: string) => pathParam(req, name);
  // Cada respuesta depende de quién pregunta y de la hora: ninguna caché compartida puede guardarla. Va ANTES de
  // calcularla, para que un error tampoco se guarde.
  const op = (id: string, run: (req: Request, res: Response) => Promise<unknown>) =>
    defineOperation(router, id, async (req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      const out = await run(req, res);
      if (out === undefined) res.status(204).end();
      else res.json(out);
    });

  op("getRosterPolicy", (req) => readRosterPolicy(db, at(req, "tournamentId")));
  op("putRosterPolicy", (req) =>
    saveRosterPolicy(db, req.auth!, at(req, "tournamentId"), req.body ?? {}, req.correlationId),
  );
  op("getMatchLineups", (req) => readMatchLineups(db, req.auth, at(req, "tournamentId"), at(req, "matchId")));

  op("getTeamLineups", (req) => readTeamLineups(db, actorOf(req), at(req, "tournamentId"), at(req, "teamId")));
  op("putTeamReserves", (req) =>
    saveReserves(db, actorOf(req), at(req, "tournamentId"), at(req, "teamId"), req.body ?? {}),
  );
  op("putDefaultLineup", (req) =>
    saveTeamLineup(db, actorOf(req), at(req, "tournamentId"), at(req, "teamId"), null, req.body ?? {}),
  );
  op("putMatchLineup", (req) =>
    saveTeamLineup(db, actorOf(req), at(req, "tournamentId"), at(req, "teamId"), at(req, "matchId"), req.body ?? {}),
  );
  op("deleteMatchLineup", (req) =>
    deleteMatchLineup(
      db,
      actorOf(req),
      at(req, "tournamentId"),
      at(req, "teamId"),
      at(req, "matchId"),
      /^\d{1,9}$/.test(String(req.query.version)) ? Number(req.query.version) : NaN,
    ),
  );
  op("addRosterBotVersion", (req) =>
    admitBotVersion(db, actorOf(req), at(req, "tournamentId"), at(req, "teamId"), at(req, "botId"), req.body?.version),
  );

  op("listLineupPresets", (req) => listPresets(db, actorOf(req), at(req, "teamId")));
  op("putLineupPreset", (req) => savePreset(db, actorOf(req), at(req, "teamId"), req.body ?? {}));
  op("deleteLineupPreset", (req) => deletePreset(db, actorOf(req), at(req, "teamId"), at(req, "presetId")));
  return router;
}
