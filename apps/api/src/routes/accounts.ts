/**
 * W-13 · Registro abierto o cerrado, y cuentas creadas por un administrador.
 *
 *  - GET    /auth/registration                      (público) sólo `{ open }`: la web explica el cierre
 *  - POST   /auth/activate                          (público) canje del enlace: la persona fija su contraseña
 *  - GET    /admin/pending-accounts                 cuentas sin activar, sin enlaces ni huellas
 *  - POST   /admin/pending-accounts                 crea una y devuelve su token UNA vez
 *  - POST   /admin/pending-accounts/{id}/link       token nuevo; el anterior deja de valer
 *  - DELETE /admin/pending-accounts/{id}/link       deja de valer el que haya
 *
 * Sin reautenticación: estas cuentas nacen vacías y sin privilegios, y ninguna operación de aquí da acceso a una cuenta
 * que ya exista (las que sí lo dan, en admin-users.ts, la piden).
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { notFound } from "../errors.js";
import { isUuid, pathParam } from "../params.js";
import { parseLimit } from "../serialize.js";
import { rateLimit } from "../middleware/rate-limit.js";
import type { RateLimiterLike } from "../middleware/shared-rate-limit.js";
import { registrationOpen } from "../services/registration.js";
import {
  activateAccount,
  createPendingAccount,
  listPendingAccounts,
  regenerateActivationLink,
  revokeActivationLink,
} from "../services/pending-accounts.js";

/** Un token en la respuesta o datos personales: ninguna caché los guarda. */
function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}

export function accountRoutes(db: Db, deps: { activationLimiter: RateLimiterLike }): Router {
  const router = Router();
  const ctx = (req: Request) => ({ actorId: req.auth?.userId ?? null, correlationId: req.correlationId });
  const accountId = (req: Request): string => {
    const id = pathParam(req, "accountId");
    if (!isUuid(id)) throw notFound();
    return id;
  };

  defineOperation(
    router,
    "getRegistrationStatus",
    async (_req, res) => {
      res.json({ open: await registrationOpen(db) });
    },
    noStore,
  );

  defineOperation(
    router,
    "activateAccount",
    async (req, res) => {
      const { token, password } = req.body ?? {};
      res.json(await activateAccount(db, { correlationId: req.correlationId, ip: req.ip }, token, password));
    },
    noStore,
    rateLimit(deps.activationLimiter, "activate"),
  );

  defineOperation(
    router,
    "listPendingAccounts",
    async (req, res) => {
      const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
      res.json(await listPendingAccounts(db, { limit: parseLimit(req.query.limit), cursor }));
    },
    noStore,
  );

  defineOperation(
    router,
    "createPendingAccount",
    async (req, res) => {
      res.status(201).json(await createPendingAccount(db, ctx(req), req.body ?? {}));
    },
    noStore,
  );

  defineOperation(
    router,
    "regenerateActivationLink",
    async (req, res) => {
      res.status(201).json(await regenerateActivationLink(db, ctx(req), accountId(req)));
    },
    noStore,
  );

  defineOperation(
    router,
    "revokeActivationLink",
    async (req, res) => {
      res.json(await revokeActivationLink(db, ctx(req), accountId(req)));
    },
    noStore,
  );

  return router;
}
