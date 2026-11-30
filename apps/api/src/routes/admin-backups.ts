/**
 * V1 ADM-6 · Administración → Backups y modo mantenimiento (D-2, D-OP-44: UN admin, sin consola).
 *
 *  - GET  /maintenance                         aviso público del modo mantenimiento (lo pinta la web a todos)
 *  - GET  /admin/backups                       estado: ejecutor, repositorio, última copia, próxima, snapshots, órdenes
 *  - GET  /admin/backups/operations/{id}       una orden de la familia de copias (resultado saneado)
 *  - POST /admin/backups/run                   copia ahora (no destructiva, auditada, una a la vez)
 *  - POST /admin/backups/verify                restic check con lectura parcial (+ manifest de un snapshot)
 *  - POST /admin/backups/rehearsal             ensayo de restauración AISLADO (no toca la BD viva)
 *  - POST /admin/backups/restore               RESTAURACIÓN VIVA: reautenticación fuerte (401) y frase del servidor
 *                                              (400) PRIMERO; copia previa verificada, mantenimiento y vuelta atrás
 *                                              las hace el ejecutor
 *  - PUT  /admin/maintenance                   entrar/salir del modo mantenimiento (reautenticación fuerte)
 *
 * La API no ejecuta nada ni recibe credenciales de restic: encola en `admin_operations` (services/admin-backups.ts).
 */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { badRequest, notFound, tooMany } from "../errors.js";
import { isUuid, pathParam } from "../params.js";
import { requireStrongReauth } from "./auth.js";
import type { RateLimiterLike } from "../middleware/shared-rate-limit.js";
import type { StreamerClient } from "../services/streamer-client.js";
import { requirePhrase } from "../services/admin-battle-queue.js";
import {
  backupsOverview,
  enterMaintenance,
  exitMaintenance,
  getBackupOperation,
  getPublicMaintenance,
  liveRestoreTarget,
  requestBackupOperation,
  requestLiveRestore,
} from "../services/admin-backups.js";

export interface AdminBackupsDeps {
  /** Límite de acciones por admin (compartido con ADM-3/ADM-4). */
  actionLimiter: RateLimiterLike;
  streamer?: StreamerClient;
}

export function adminBackupsRoutes(db: Db, deps: AdminBackupsDeps): Router {
  const router = Router();
  const ctx = (req: { auth?: { userId: string }; correlationId?: string }) => ({
    actorId: req.auth?.userId ?? null,
    correlationId: req.correlationId,
  });
  const body = (req: { body?: unknown }) => (req.body ?? {}) as Record<string, unknown>;

  async function limit(req: { auth?: { userId: string } }): Promise<void> {
    if (!(await deps.actionLimiter.hit(`admin-backups:${req.auth!.userId}`))) {
      throw tooMany("Demasiados intentos: espera unos minutos");
    }
  }
  async function reauth(req: { auth?: { userId: string }; body?: unknown }): Promise<void> {
    await limit(req);
    const me = await db("users").where({ id: req.auth!.userId }).first();
    if (!me) throw notFound();
    await requireStrongReauth(db, me, { password: body(req).password, totp: body(req).totp });
  }

  defineOperation(router, "getMaintenanceStatus", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await getPublicMaintenance(db));
  });

  defineOperation(router, "getAdminBackups", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await backupsOverview(db));
  });

  defineOperation(router, "getAdminBackupOperation", async (req, res) => {
    const id = pathParam(req, "id");
    if (!isUuid(id)) throw notFound();
    res.setHeader("Cache-Control", "no-store");
    res.json(await getBackupOperation(db, id));
  });

  defineOperation(router, "runAdminBackup", async (req, res) => {
    await limit(req);
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(await requestBackupOperation(db, ctx(req), "backup.run", req.body));
  });

  defineOperation(router, "verifyAdminBackup", async (req, res) => {
    await limit(req);
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(await requestBackupOperation(db, ctx(req), "backup.verify", req.body));
  });

  defineOperation(router, "rehearseAdminRestore", async (req, res) => {
    await limit(req);
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(await requestBackupOperation(db, ctx(req), "restore.rehearsal", req.body));
  });

  // x-reauth: la reautenticación va PRIMERO (sin credenciales frescas ⇒ 401 aunque el snapshot no exista); después
  // la frase literal que fija el servidor para ESE snapshot (400).
  defineOperation(router, "restoreAdminBackup", async (req, res) => {
    await reauth(req);
    const { snapshot, phrase } = await liveRestoreTarget(db, req.body);
    requirePhrase(body(req).confirmPhrase, phrase);
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(await requestLiveRestore(db, ctx(req), snapshot, deps.streamer));
  });

  defineOperation(router, "setMaintenanceMode", async (req, res) => {
    await reauth(req);
    const b = body(req);
    for (const k of Object.keys(b)) {
      if (!["active", "message", "durationMinutes", "password", "totp"].includes(k)) {
        throw badRequest(`campo no admitido: ${k}`);
      }
    }
    if (typeof b.active !== "boolean") throw badRequest("active debe ser booleano");
    res.setHeader("Cache-Control", "no-store");
    res.json(
      b.active
        ? await enterMaintenance(db, ctx(req), b.message, deps.streamer, b.durationMinutes)
        : await exitMaintenance(db, ctx(req)),
    );
  });

  return router;
}
