/** T7.2 · Auditoría de acciones administrativas y de publicación → audit_log (cap. 16.1). */
import type { Db } from "./db/connection.js";

export interface AuditEvent {
  actorId?: string | null;
  action: string;
  target: string;
  detail?: Record<string, unknown>;
  correlationId?: string;
}

export async function audit(db: Db, e: AuditEvent): Promise<void> {
  await db("audit_log").insert({
    // Sin valor, la columna no se nombra: el rol de bot-build-worker no puede escribirlas (TD-033, capa 2).
    ...(e.actorId ? { actor_id: e.actorId } : {}),
    action: e.action,
    target: e.target,
    detail: JSON.stringify(e.detail ?? {}),
    ...(e.correlationId ? { correlation_id: e.correlationId } : {}),
  });
}
