/** v1x:F · MB-201 · Memoria de los bots. Las reglas de acceso y los topes están en services/memory-admin.ts. */
import { Router, type Request, type Response } from "express";
import type { Db } from "../db/connection.js";
import { pathParam } from "../params.js";
import { defineOperation } from "../registry.js";
import { applyCursor, cursorTsSql, decodeCursor, encodeCursor, parseLimit, runCursorQuery } from "../serialize.js";
import * as memory from "../services/memory-admin.js";

const actorOf = (req: Request): memory.MemoryActor => ({
  userId: req.auth!.userId,
  rank: req.auth!.rank,
  correlationId: req.correlationId,
});

export function memoryRoutes(db: Db): Router {
  const router = Router();
  /** Todo lo de aquí es privado: nunca en una caché compartida. */
  const on = (operationId: string, f: (req: Request, actor: memory.MemoryActor) => Promise<unknown>, status = 200) =>
    defineOperation(router, operationId, async (req: Request, res: Response) => {
      const body = await f(req, actorOf(req));
      res.setHeader("Cache-Control", "private, no-store");
      if (status === 204) res.status(204).end();
      else res.status(status).json(body);
    });

  on("getMemorySettings", () => memory.getSettings(db));
  on("updateMemorySettings", (req, actor) => memory.updateSettings(db, actor, req.body));
  on("getTournamentMemoryPolicy", (req, actor) =>
    memory.getTournamentPolicy(db, actor, pathParam(req, "tournamentId")),
  );
  on("setTournamentMemoryPolicy", (req, actor) =>
    memory.setTournamentPolicy(db, actor, pathParam(req, "tournamentId"), req.body),
  );
  on("listMemorySpaces", (req, actor) => memory.listSpaces(db, actor, req.query));
  on("getMemorySpace", (req, actor) => memory.getSpace(db, actor, pathParam(req, "spaceId"), req.query));
  on("deleteMemorySpace", (req, actor) => memory.deleteSpace(db, actor, pathParam(req, "spaceId")), 204);
  on("useMemoryBranch", (req, actor) => memory.useBranch(db, actor, pathParam(req, "spaceId"), req.body?.active));
  on("exportMemory", (req, actor) => memory.exportSnapshot(db, actor, pathParam(req, "snapshotId")));
  on("branchMemory", (req, actor) => memory.branchSnapshot(db, actor, pathParam(req, "snapshotId"), req.body), 201);
  on("updateMemorySnapshot", (req, actor) => memory.updateSnapshot(db, actor, pathParam(req, "snapshotId"), req.body));
  on("deleteMemorySnapshot", (req, actor) => memory.deleteSnapshot(db, actor, pathParam(req, "snapshotId")), 204);
  on("importMemory", (req, actor) => memory.importMemory(db, actor, req.body), 201);
  on("compareMemory", (req, actor) => memory.compareSnapshots(db, actor, req.query.a, req.query.b));

  on("clearMemoryJournal", (_req, actor) => memory.clearJournal(db, actor), 204);
  // Registro legible: una línea por bot y batalla. Sólo el del dueño del bot, y sin los datos guardados.
  on("listMemoryJournal", async (req, actor) => {
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor as string | undefined, ["uuid", "uuid"]);
    const q = db("memory_journal")
      .join("bots", "bots.id", "memory_journal.bot_id")
      .where("memory_journal.owner_id", actor.userId)
      .select("memory_journal.*", "bots.name as bot_name", db.raw(cursorTsSql("memory_journal.created_at")))
      .orderBy([
        { column: "memory_journal.created_at", order: "desc" },
        { column: "memory_journal.battle_id", order: "desc" },
        { column: "memory_journal.bot_id", order: "desc" },
      ])
      .limit(limit + 1);
    const keys = ["memory_journal.battle_id", "memory_journal.bot_id"];
    const rows = await runCursorQuery(applyCursor(q, cursor, "memory_journal.created_at", keys), cursor);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((r: Record<string, any>) => ({
        battleId: r.battle_id,
        botId: r.bot_id,
        botName: r.bot_name,
        version: r.version,
        kind: r.context.split(":")[0],
        individual: r.individual,
        team: r.team,
        lines: r.lines,
        createdAt: r.created_at.toISOString(),
      })),
      nextCursor: rows.length > limit ? encodeCursor(last, [last.battle_id, last.bot_id]) : undefined,
    };
  });
  return router;
}
