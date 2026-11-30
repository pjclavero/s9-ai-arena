/**
 * V1 MOD-WEB · Moderación de contenido desde la web (D-OP-44: un admin lo gestiona TODO desde la web; el moderador,
 * lo que la RBAC ya le daba: suspender versiones de bot).
 *
 * Tres objetos, ningún borrado (TD-042):
 *  - VERSIÓN DE BOT: suspender (estado `suspended` de la máquina 17.1, ya existía) y REACTIVAR (nuevo): vuelve al estado
 *    que tenía al suspenderla (`bot_versions.suspended_from`, migración 034). Una versión suspendida no es elegible:
 *    `isCompetitionState` la deja fuera de batallas e inscripciones nuevas, el predicado único «compite» la marca como
 *    `version_not_competing` en sus inscripciones PENDIENTES (el cierre da 409 entries_not_eligible y el organizador la
 *    puede excluir, o su dueño cambiar de versión: la regla existente, sin inventar resultados) y el worker la
 *    descalifica administrativamente ANTES de lanzar una batalla ya agendada (`adminDisqualifications`). Una batalla YA
 *    EN CURSO no se toca: la suspensión sólo escribe la fila de la versión y su auditoría.
 *  - VERSIÓN DE CATÁLOGO: el catálogo es inmutable (T7.1), así que «editar» es importar una versión NUEVA (derivada de
 *    otra) y «retirar» es marcarla (`catalog_versions.retired_at`): no admite loadouts ni torneos NUEVOS; lo anclado a
 *    ella se sigue evaluando contra ella. La versión por defecto del código no se puede retirar.
 *  - VERSIÓN DE MAPA: «retirar» (no «archivar»): sigue `published` y resoluble por las batallas agendadas, en curso y
 *    sus replays, pero no se elige para batallas ni torneos NUEVOS. Es reversible y no toca nada con batallas asociadas.
 *    Ver la decisión en docs/user/administration.md § Moderación.
 */
import type { Db } from "../db/connection.js";
import { ApiError, badRequest, conflict, notFound } from "../errors.js";
import { audit } from "../audit.js";
import { CATALOG_VERSION } from "../../../../packages/module-catalog/loadCatalog.js";
import type { BotState } from "./bots.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { DATA_DIR } from "../../../../packages/module-catalog/loadCatalog.js";

interface Ctx {
  actorId: string | null;
  correlationId?: string;
}

/** Motivo obligatorio (1-256), sin espacios en los extremos. */
export function moderationReason(v: unknown): string {
  if (typeof v !== "string" || !v.trim() || v.length > 256) throw badRequest("reason obligatorio (máx. 256)");
  return v.trim();
}

// ------------------------------------------------------------ versiones de bot

/** Estados desde los que se suspende (los de TRANSITIONS.suspend) = estados a los que se puede volver. */
export const SUSPENDABLE_STATES: readonly BotState[] = [
  "draft",
  "validating",
  "rejected",
  "validated",
  "published",
  "frozen",
];

/** Frase literal (la exige el servidor): suspender puede descalificar batallas ya agendadas, y eso no se deshace. */
export function suspendPhrase(botName: string, version: number): string {
  return `SUSPENDER ${botName} v${version}`;
}

/**
 * Estado al que vuelve una versión suspendida:
 *  - el guardado al suspender (034), salvo `validating`, que vuelve a `rejected`: su build se perdió mientras estaba
 *    suspendida (el bot-manager no puede validarla ni rechazarla) y quedaría atascada; desde `rejected` el dueño la
 *    vuelve a enviar;
 *  - suspensiones anteriores a la 034 (`suspended_from` NULL): se infiere de los hechos de la propia fila, de más a
 *    menos avanzado: inscrita y congelada en algún torneo ⇒ `frozen`; publicada ⇒ `published`; validada ⇒
 *    `validated`; si no ⇒ `rejected`. Nunca un estado que no pudo tener.
 */
export async function reinstateTarget(db: Db, v: Record<string, unknown>): Promise<BotState> {
  const saved = v.suspended_from as BotState | null | undefined;
  if (saved && SUSPENDABLE_STATES.includes(saved)) return saved === "validating" ? "rejected" : saved;
  const frozen = await db("entries").where({ bot_id: v.bot_id, version: v.version, frozen: true }).first("id");
  if (frozen) return "frozen";
  if (v.published_at) return "published";
  if (v.validated_build_id) return "validated";
  return "rejected";
}

/** Reactiva una versión suspendida. Condicional (`state = 'suspended'`): una carrera da 409, nunca dos reactivaciones. */
export async function reinstateBotVersion(
  db: Db,
  ctx: Ctx,
  v: Record<string, unknown>,
  reason: string,
): Promise<Record<string, unknown>> {
  if (v.state !== "suspended") {
    throw conflict("illegal_transition", `Sólo se reactiva una versión suspendida; esta está en ${String(v.state)}`, {
      currentState: v.state,
      allowedTransitions: [],
    });
  }
  const to = await reinstateTarget(db, v);
  return db.transaction(async (trx) => {
    const [updated] = await trx("bot_versions")
      .where({ id: v.id, state: "suspended" })
      .update({
        state: to,
        suspended_from: null,
        suspend_reason: null,
        ...(to === "rejected" && v.suspended_from === "validating"
          ? { rejection_reason: "La validación se interrumpió por una suspensión: vuelve a enviar la versión." }
          : {}),
      })
      .returning("*");
    if (!updated) {
      const cur = await trx("bot_versions").where({ id: v.id }).first("state");
      throw conflict("illegal_transition", "La versión cambió de estado mientras se procesaba", {
        currentState: cur?.state ?? "inexistente",
        allowedTransitions: [],
      });
    }
    await audit(trx, {
      actorId: ctx.actorId,
      action: "bot.version.reinstate",
      target: `bot:${v.bot_id}@${v.version}`,
      detail: { from: "suspended", to, reason },
      correlationId: ctx.correlationId,
    });
    return updated;
  });
}

// ------------------------------------------------------------------ catálogo

let moduleValidator: ((d: unknown) => boolean) & { errors?: unknown[] | null } = undefined as never;
/** Valida cada módulo contra `module.schema.json` (el MISMO esquema que el catálogo del repo, T3.1). 400 si no. */
export function assertCatalogModules(modules: unknown[]): void {
  if (modules.length === 0 || modules.length > 500) throw badRequest("modules debe tener entre 1 y 500 módulos");
  if (!moduleValidator) {
    const ajv = new Ajv2020({ strict: false, allErrors: false });
    const schema = JSON.parse(readFileSync(join(DATA_DIR, "..", "schema", "module.schema.json"), "utf8"));
    moduleValidator = ajv.compile(schema) as never;
  }
  const seen = new Set<string>();
  modules.forEach((m, i) => {
    if (!moduleValidator(m)) {
      const e = (moduleValidator.errors?.[0] ?? {}) as { instancePath?: string; message?: string };
      throw badRequest(`Módulo ${i + 1} inválido (${e.instancePath || "/"} ${e.message ?? "no cumple el esquema"})`);
    }
    const d = m as { id: string; version: number };
    const key = `${d.id}@${d.version}`;
    if (seen.has(key)) throw badRequest(`Módulo repetido: ${key}`);
    seen.add(key);
  });
}

export interface CatalogStatus {
  catalogVersion: string;
  retired: boolean;
  retiredAt: string | null;
  changed: boolean;
}

export async function setCatalogVersionRetired(
  db: Db,
  ctx: Ctx,
  catalogVersion: string,
  retired: boolean,
  reason: string,
): Promise<CatalogStatus> {
  return db.transaction(async (trx) => {
    const row = await trx("catalog_versions").where({ catalog_version: catalogVersion }).forUpdate().first();
    if (!row) throw notFound();
    if (retired && catalogVersion === CATALOG_VERSION) {
      throw conflict(
        "catalog_default",
        `El catálogo ${CATALOG_VERSION} es el que usa la plataforma por defecto: no se puede retirar`,
      );
    }
    const was = row.retired_at != null;
    if (was === retired) {
      return {
        catalogVersion,
        retired,
        retiredAt: row.retired_at ? row.retired_at.toISOString() : null,
        changed: false,
      };
    }
    const [u] = await trx("catalog_versions")
      .where({ catalog_version: catalogVersion })
      .update({ retired_at: retired ? trx.fn.now() : null })
      .returning("*");
    await audit(trx, {
      actorId: ctx.actorId,
      action: retired ? "admin.catalog.retired" : "admin.catalog.reinstated",
      target: `catalog:${catalogVersion}`,
      detail: { reason },
      correlationId: ctx.correlationId,
    });
    return { catalogVersion, retired, retiredAt: u.retired_at ? u.retired_at.toISOString() : null, changed: true };
  });
}

/** 409 `catalog_retired` si se intenta anclar algo NUEVO (loadout, torneo) a un catálogo retirado. */
export async function assertCatalogSelectable(db: Db, catalogVersion: unknown): Promise<void> {
  if (typeof catalogVersion !== "string" || !catalogVersion) return; // el defecto nunca está retirado
  const row = await db("catalog_versions").where({ catalog_version: catalogVersion }).first("retired_at");
  if (row?.retired_at) {
    throw new ApiError(
      409,
      "catalog_retired",
      `El catálogo ${catalogVersion} está retirado: no admite loadouts ni torneos nuevos (lo ya creado con él sigue igual)`,
    );
  }
}

// ---------------------------------------------------------------------- mapas

export interface MapRetirement {
  mapId: string;
  version: number;
  retired: boolean;
  retiredAt: string | null;
  changed: boolean;
}

export async function setMapVersionRetired(
  db: Db,
  ctx: Ctx,
  mapId: string,
  version: number,
  retired: boolean,
  reason: string,
): Promise<MapRetirement> {
  return db.transaction(async (trx) => {
    const row = await trx("map_versions").where({ map_id: mapId, version }).forUpdate().first();
    if (!row) throw notFound();
    if (row.state !== "published") {
      throw conflict(
        "illegal_transition",
        `Sólo se retira una versión publicada (esta está en ${String(row.state)}: ya no se elige para batallas)`,
        { currentState: row.state, allowedTransitions: [] },
      );
    }
    const was = row.retired_at != null;
    const view = (r: Record<string, unknown>, changed: boolean): MapRetirement => ({
      mapId,
      version,
      retired: r.retired_at != null,
      retiredAt: r.retired_at ? (r.retired_at as Date).toISOString() : null,
      changed,
    });
    if (was === retired) return view(row, false);
    const [u] = await trx("map_versions")
      .where({ map_id: mapId, version })
      .update(
        retired ? { retired_at: trx.fn.now(), retired_reason: reason } : { retired_at: null, retired_reason: null },
      )
      .returning("*");
    // Cuántas batallas la usan: informativo (no cambia nada en ellas).
    const used = await trx("battles").where({ map_id: mapId, map_version: version }).count<{ c: string }[]>({ c: "*" });
    await audit(trx, {
      actorId: ctx.actorId,
      action: retired ? "map.retired" : "map.reinstated",
      target: `map:${mapId}@${version}`,
      detail: { reason, battles: Number(used[0]?.c ?? 0) },
      correlationId: ctx.correlationId,
    });
    return view(u, true);
  });
}

/**
 * Torneo NUEVO: 409 `map_retired` si algún mapa del pool no tiene ninguna versión publicada sin retirar (el pool es por
 * `mapId` y el calendario usa la última publicada). Un torneo ya creado conserva su pool: retirar no altera calendarios.
 */
export async function assertMapPoolSelectable(db: Db, mapPool: unknown): Promise<void> {
  if (!Array.isArray(mapPool)) return;
  for (const mapId of mapPool) {
    if (typeof mapId !== "string") continue;
    const published = await db("map_versions").where({ map_id: mapId, state: "published" }).select("retired_at");
    if (published.length > 0 && published.every((r: { retired_at: Date | null }) => r.retired_at != null)) {
      throw new ApiError(409, "map_retired", `El mapa ${mapId} está retirado: no se elige para torneos nuevos`);
    }
  }
}
