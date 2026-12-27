/**
 * V1 ADM-8 · Administración → Estado del sistema. Sólo admin (x-min-role del contrato), SÓLO LECTURA.
 *
 *  - GET /admin/overview   servicios, versión y migraciones, cola, torneos atascados, almacenamiento, backup,
 *                          administradores sin 2FA y AVISOS accionables (cada uno con la pantalla que lo resuelve)
 *  - GET /admin/platform-checks   W-17 · versiones en ejecución y comprobaciones de readiness visibles desde la API
 *
 * Nunca da 500 por un servicio caído: cada sonda va con plazo y aislada (services/admin-overview.ts) y lo que no
 * responde sale como `down`/`unknown`. No expone URLs internas, rutas, hostnames ni mensajes de error crudos.
 */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { overviewCache, type AdminOverviewDeps } from "../services/admin-overview.js";
import { getPlatformChecks, type PlatformCheckDeps } from "../services/platform-checks.js";

export function adminOverviewRoutes(db: Db, deps: AdminOverviewDeps = {}, checks: PlatformCheckDeps = {}): Router {
  const router = Router();
  // R361 P2-1 · un cálculo en vuelo y caché corta (5 s): N paneles no multiplican consultas ni conexiones.
  const overview = overviewCache(db, deps);
  defineOperation(router, "getAdminOverview", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await overview());
  });
  defineOperation(router, "getPlatformChecks", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await getPlatformChecks(db, checks));
  });
  return router;
}
