/**
 * V1 ADM-6 · ¿Modo mantenimiento activo? Lo consultan los escritores EN SEGUNDO PLANO del worker (barredor de
 * huérfanos, rescate de torneos), que no pasan por el claim con `NOT EXISTS (maintenance_state …)`: lo que escribieran
 * durante una restauración se perdería o se aplicaría sobre la BD restaurada (REV359-P3a). Si no se puede leer, se
 * trata como activo: no se escribe a ciegas.
 */
import type { Knex } from "knex";

export async function maintenanceActive(db: Knex): Promise<boolean> {
  try {
    const r = (await db("maintenance_state").first("active")) as { active: boolean } | undefined;
    return r?.active === true;
  } catch {
    return true;
  }
}
