/**
 * W-15 · Lectura del registro de auditoría para el panel: filtros por acción, autor y fecha, y recorrido completo con
 * el cursor compartido (`serialize.ts`: instante exacto en microsegundos + id).
 *
 * La respuesta sigue siendo una LISTA (compatible con las pantallas anteriores), así que el cursor va en cada entrada:
 * el de la última sirve para pedir la página siguiente. El detalle sale sólo a través de `auditDetailView`.
 */
import type { Db } from "../db/connection.js";
import { badRequest } from "../errors.js";
import { isUuid } from "../params.js";
import {
  applyCursor,
  cursorTsSql,
  decodeCursor,
  encodeCursor,
  parseIsoDateTime,
  parseLimit,
  runCursorQuery,
} from "../serialize.js";
import { auditDetailView } from "./audit-detail.js";

const MAX_FILTER = 100;

function textFilter(raw: unknown, name: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length > MAX_FILTER || raw.includes("\0")) {
    throw badRequest(`${name} admite un texto de hasta ${MAX_FILTER} caracteres`);
  }
  return raw.trim() || undefined;
}

function dateFilter(raw: unknown, name: string): Date | undefined {
  if (raw === undefined || raw === "") return undefined;
  const d = parseIsoDateTime(raw);
  if (d === null) throw badRequest(`${name} no es una fecha con hora y zona (ISO 8601)`);
  return d;
}

/** Texto buscado tal cual: `%`, `_` y `\` no son comodines. */
const contains = (s: string) => `%${s.replace(/[\\%_]/g, "\\$&")}%`;

export async function listAuditEntries(db: Db, query: Record<string, unknown>) {
  const limit = parseLimit(query.limit);
  const cursor = decodeCursor(query.cursor as string | undefined, ["int8"]);
  const action = textFilter(query.action, "action");
  const actor = textFilter(query.actor, "actor");
  const from = dateFilter(query.from, "from");
  const to = dateFilter(query.to, "to");
  if (from && to && from >= to) throw badRequest("from tiene que ser anterior a to");

  let q = db("audit_log as a")
    .leftJoin("users as u", "u.id", "a.actor_id")
    .orderBy([
      { column: "a.at", order: "desc" },
      { column: "a.id", order: "desc" },
    ])
    .limit(limit)
    .select(
      "a.id",
      "a.actor_id",
      "a.action",
      "a.target",
      "a.detail",
      "a.correlation_id",
      "a.at",
      "u.display_name as actor_name",
      db.raw(cursorTsSql("a.at")),
    );
  if (action) q = q.whereRaw("a.action ILIKE ?", [contains(action)]);
  if (actor) {
    if (isUuid(actor)) q = q.where("a.actor_id", actor);
    else q = q.whereRaw("(u.display_name ILIKE ? OR u.email::text ILIKE ?)", [contains(actor), contains(actor)]);
  }
  if (from) q = q.where("a.at", ">=", from);
  if (to) q = q.where("a.at", "<", to);
  q = applyCursor(q, cursor, "a.at", ["a.id"]);

  const rows = await runCursorQuery(q, cursor);
  return rows.map((r) => {
    const detail = auditDetailView(r.detail);
    return {
      id: String(r.id),
      actorId: r.actor_id ?? undefined,
      actorName: r.actor_name ?? undefined,
      action: r.action,
      target: r.target,
      correlationId: r.correlation_id ?? undefined,
      at: (r.at as Date).toISOString(),
      detailFields: detail.fields,
      detailHidden: detail.hidden,
      cursor: encodeCursor(r, [String(r.id)]),
    };
  });
}
