/** v1x:A · Campeonatos (docs/technical/championships.md). Los ve cualquiera; los gestiona un administrador. */
import { Router, type Request } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { pathParam } from "../params.js";
import { ROLE_RANK } from "../openapi.js";
import {
  createChampionship,
  getChampionship,
  getChampionshipTable,
  listChampionships,
  renameChampionship,
  setChampionshipRules,
  setChampionshipState,
  setChampionshipTournaments,
} from "../services/championships.js";
import { seasonForQuery } from "../services/seasons.js";

export function championshipRoutes(db: Db): Router {
  const router = Router();
  const ctx = (req: Request) => ({ actorId: req.auth?.userId ?? null, correlationId: req.correlationId });
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
  const admin = (req: Request) => (req.auth?.rank ?? 0) >= ROLE_RANK.admin;
  const id = (req: Request) => pathParam(req, "championshipId");

  defineOperation(router, "listChampionships", async (req, res) => {
    const seasonId = req.query.seasonId ? await seasonForQuery(db, req.query.seasonId) : undefined;
    res.setHeader("Cache-Control", "private, no-store"); // depende de quién pregunta
    // `current` sin ninguna oficial abierta: no hay temporada de la que listar.
    res.json(seasonId === null ? { items: [] } : await listChampionships(db, { seasonId, rank: req.auth?.rank ?? 0 }));
  });
  defineOperation(router, "getChampionship", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await getChampionship(db, id(req), { admin: admin(req) }));
  });
  defineOperation(router, "getChampionshipTable", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store"); // los bots privados salen según quién pregunta
    res.json(await getChampionshipTable(db, req.auth, id(req), { admin: admin(req) }));
  });
  defineOperation(router, "setChampionshipRules", async (req, res) => {
    const actor = { userId: req.auth!.userId, rank: req.auth!.rank };
    res.json(await setChampionshipRules(db, ctx(req), actor, id(req), body(req)));
  });
  defineOperation(router, "createChampionship", async (req, res) => {
    res.status(201).json(await createChampionship(db, ctx(req), body(req)));
  });
  defineOperation(router, "updateChampionship", async (req, res) => {
    res.json(await renameChampionship(db, ctx(req), id(req), body(req)));
  });
  defineOperation(router, "setChampionshipState", async (req, res) => {
    res.json(await setChampionshipState(db, ctx(req), id(req), body(req)));
  });
  defineOperation(router, "setChampionshipTournaments", async (req, res) => {
    res.json(await setChampionshipTournaments(db, ctx(req), id(req), body(req)));
  });
  return router;
}
