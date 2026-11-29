/**
 * V1 ADM-8 · Administración → Estado del sistema. Sólo admin (x-min-role del contrato), SÓLO LECTURA.
 *
 *  - GET /admin/overview   servicios, versión y migraciones, cola, torneos atascados, almacenamiento, backup,
 *                          administradores sin 2FA y AVISOS accionables (cada uno con la pantalla que lo resuelve)
 *
 * Nunca da 500 por un servicio caído: cada sonda va con plazo y aislada (services/admin-overview.ts) y lo que no
 * responde sale como `down`/`unknown`. No expone URLs internas, rutas, hostnames ni mensajes de error crudos.
 */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { getAdminOverview, type AdminOverviewDeps } from "../services/admin-overview.js";

export function adminOverviewRoutes(db: Db, deps: AdminOverviewDeps = {}): Router {
  const router = Router();
  defineOperation(router, "getAdminOverview", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await getAdminOverview(db, deps));
  });
  return router;
}
