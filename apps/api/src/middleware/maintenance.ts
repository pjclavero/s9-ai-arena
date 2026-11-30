/**
 * V1 ADM-6 · Modo mantenimiento en la API: con `maintenance_state.active`, TODA escritura (cualquier método que no
 * sea GET/HEAD/OPTIONS) responde 503 `maintenance` con `Retry-After`, salvo la lista CERRADA de rutas que hacen falta
 * para salir de él o terminar la restauración desde la web: iniciar/renovar/cerrar sesión, el propio interruptor del
 * mantenimiento y las órdenes de «Backups» (que no escriben datos de dominio; la API sólo encola).
 *
 * Se lee la BD en CADA escritura (sin caché): una restauración en curso no puede colarse por una ventana de caché.
 * Si la lectura falla, la escritura falla (500): no se escribe a ciegas durante una restauración. Las lecturas no se
 * bloquean (durante el `pg_restore`, que va en una sola transacción, esperan a que termine).
 */
import type { NextFunction, Request, Response } from "express";
import type { Db } from "../db/connection.js";
import { MAINTENANCE_EFFECTIVE_SQL } from "../services/admin-backups.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Escrituras permitidas en mantenimiento (método + ruta exacta; sin comodines salvo el id de la orden). */
export const MAINTENANCE_ALLOWED_WRITES: readonly { method: string; path: RegExp }[] = Object.freeze([
  { method: "POST", path: /^\/auth\/login$/ },
  { method: "POST", path: /^\/auth\/refresh$/ },
  { method: "POST", path: /^\/auth\/logout$/ },
  // V1 MOD-WEB · cerrar sesiones sólo QUITA acceso (como logout): también durante el mantenimiento o una restauración,
  // para poder cortar una sesión comprometida. Decisión del coordinador (revocable por el operador). Ojo: si la
  // restauración está en curso, al terminar pueden volver las sesiones del snapshot ⇒ revocar otra vez después.
  { method: "POST", path: /^\/auth\/sessions\/revoke-others$/ },
  { method: "DELETE", path: /^\/auth\/sessions\/[0-9a-f-]{36}$/i },
  { method: "POST", path: /^\/admin\/users\/[0-9a-f-]{36}\/sessions\/revoke$/i },
  { method: "PUT", path: /^\/admin\/maintenance$/ },
  { method: "POST", path: /^\/admin\/backups\/(run|verify|rehearsal|restore)$/ },
  // V1 ADM-7 · el reset previo a V1 EXIGE el modo mantenimiento: su dry-run, confirmación y cancelación pasan.
  { method: "POST", path: /^\/admin\/maintenance\/reset$/ },
  {
    method: "POST",
    path: /^\/admin\/maintenance\/reset\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(confirm|cancel)$/,
  },
]);

export function isAllowedDuringMaintenance(method: string, path: string): boolean {
  return MAINTENANCE_ALLOWED_WRITES.some((r) => r.method === method && r.path.test(path));
}

export function maintenanceGate(db: Db) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (SAFE_METHODS.has(req.method) || isAllowedDuringMaintenance(req.method, req.path)) return next();
    // V1 ADM-7 · `active` es el mantenimiento EFECTIVO: un manual caducado ya no bloquea (caduca solo).
    db("maintenance_state")
      .first(db.raw(`(${MAINTENANCE_EFFECTIVE_SQL}) AS active`), "reason", "started_at", "message")
      .then(
        (
          m: { active: boolean; reason: string | null; started_at: Date | null; message: string | null } | undefined,
        ) => {
          if (!m?.active) return next();
          res.setHeader("Retry-After", "60");
          res.status(503).json({
            error: "maintenance",
            message:
              m.reason === "restore"
                ? "La plataforma está restaurando una copia de seguridad: los cambios están bloqueados hasta que termine"
                : "La plataforma está en modo mantenimiento: los cambios están bloqueados temporalmente",
            reason: m.reason,
            since: m.started_at ? new Date(m.started_at).toISOString() : null,
            maintenanceMessage: m.message,
            correlationId: req.correlationId,
          });
        },
      )
      .catch(next);
  };
}
