/**
 * T7.3 · Dominio de bots: visibilidad de objeto, máquina de estados 17.1 y
 * revisiones de loadout validadas SIEMPRE en servidor con el validador de E3.
 */
import type { Db } from "../db/connection.js";
import { ApiError, conflict, forbidden, notFound } from "../errors.js";
import { ROLE_RANK } from "../openapi.js";
import { audit } from "../audit.js";
// Validador y resolutor REALES de E3 (T3.2/T3.3): importados, no reescritos.
import {
  loadoutCostCredits,
  validateLoadout,
  type Violation,
} from "../../../../packages/module-catalog/validator/index.js";
import { resolveVehicle } from "../../../../packages/module-catalog/resolve/index.js";
import {
  findModule,
  splitVersioned,
  type LoadoutInput as E3LoadoutInput,
  type ModuleDefinition,
} from "../../../../packages/module-catalog/types.js";
import { getCatalog } from "./catalog.js";
import { CATALOG_VERSION } from "../../../../packages/module-catalog/loadCatalog.js";
import { DEFAULT_RULESET_ID } from "../db/seeds/dev.js";
import { safeLookup } from "../../../../packages/game-rules/safe-lookup.js";

export type Auth = { userId: string; sessionId: string; roles: string[]; rank: number } | undefined;

export const isStaff = (auth: Auth): boolean => !!auth && auth.rank >= ROLE_RANK.moderator;

// ------------------------------------------------------------- visibilidad

export async function canSeeBot(db: Db, auth: Auth, bot: Record<string, unknown>): Promise<boolean> {
  if (bot.visibility === "public") return true;
  if (!auth) return false;
  if (auth.userId === bot.owner_id || isStaff(auth)) return true;
  if (bot.visibility === "team" && bot.team_id) {
    const member = await db("team_members").where({ team_id: bot.team_id, user_id: auth.userId }).first();
    return !!member;
  }
  return false;
}

/**
 * V1 (D-OP-6) · Versión SQL de `canSeeBot`: restringe una consulta con `bots` en el FROM a los bots que el
 * solicitante puede ver. MISMA regla que `canSeeBot`, cláusula por cláusula: público; sin sesión nada más;
 * propios y staff (`isStaff`, rango moderador o superior) todos; `team` con `team_id` sólo si es miembro.
 *
 * Es deliberadamente distinta de `whereBotIdentifiable` (battle-access.ts), que usa `isReplayStaff`
 * (organizador hoy; moderador/admin tras #311) porque gobierna replays. Las dos reglas pueden divergir
 * por diseño: esta sigue a la ficha del bot (`GET /bots/{id}`) y por eso el listado y la ficha nunca se
 * contradicen. Un test diferencial (v1b-bots-pagination) compara ambas contra `canSeeBot`.
 */
export function whereBotVisible(db: Db, q: any, auth: Auth): any {
  if (isStaff(auth)) return q;
  const userId = auth?.userId ?? null;
  return q.where((w: any) => {
    w.where("bots.visibility", "public");
    if (userId) {
      w.orWhere("bots.owner_id", userId).orWhere((t: any) =>
        t
          .where("bots.visibility", "team")
          .whereNotNull("bots.team_id")
          .whereExists(
            db("team_members").whereRaw("team_members.team_id = bots.team_id").where("team_members.user_id", userId),
          ),
      );
    }
  });
}

/** 404 si no existe O no es visible (no revelar existencia de bots privados). */
export async function getVisibleBot(db: Db, auth: Auth, botId: string): Promise<Record<string, unknown>> {
  const bot = await db("bots")
    .where({ id: botId })
    .first()
    .catch(() => null);
  if (!bot || !(await canSeeBot(db, auth, bot))) throw notFound();
  return bot;
}

/**
 * #255 · ÚNICA regla de autoridad sobre los metadatos de un bot (visibilidad de la
 * ficha) y sobre la visibilidad del código de sus versiones: SÓLO su dueño. La usan
 * `assertOwner` (PATCH /bots/{id}, PUT …/code-visibility) y la publicación masiva de
 * un equipo (POST /teams/{id}/actions/publish-bots): ser capitán NO da autoridad
 * sobre bots ajenos, y la regla no se repite en ningún otro sitio.
 */
export function isBotOwner(auth: Auth | { userId: string } | undefined, bot: Record<string, unknown>): boolean {
  return !!auth && auth.userId === bot.owner_id;
}

export function assertOwner(auth: Auth, bot: Record<string, unknown>, allowStaff = false): void {
  if (!auth) throw forbidden();
  if (isBotOwner(auth, bot)) return;
  if (allowStaff && isStaff(auth)) return;
  throw forbidden("Solo el dueño del bot puede hacer esto");
}

// -------------------------------------------------------- máquina de estados

export type BotState =
  "draft" | "validating" | "rejected" | "validated" | "published" | "frozen" | "suspended" | "retired";

/** Transiciones legales del capítulo 17.1. La acción es la clave de la API. */
export const TRANSITIONS: Record<string, { from: BotState[]; to: BotState }> = {
  submit: { from: ["draft", "rejected"], to: "validating" },
  validate: { from: ["validating"], to: "validated" }, // interna (bot-manager)
  reject: { from: ["validating"], to: "rejected" }, // interna (bot-manager)
  publish: { from: ["validated"], to: "published" },
  freeze: { from: ["published"], to: "frozen" }, // interna (cierre de inscripciones, E9)
  retire: { from: ["published"], to: "retired" },
  suspend: { from: ["draft", "validating", "rejected", "validated", "published", "frozen"], to: "suspended" },
};

export function allowedTransitionsFrom(state: BotState): string[] {
  return Object.entries(TRANSITIONS)
    .filter(([, t]) => t.from.includes(state))
    .map(([name]) => name);
}

export function assertTransition(action: string, current: BotState): BotState {
  // B8 · `safeLookup`, NO `TRANSITIONS[action]`: `action` es la acción que pide
  // el CLIENTE. Con `action = "__proto__"` la indexación directa de un objeto
  // plano devuelve `Object.prototype` — TRUTHY, así que la guarda `if (!t)` NO
  // saltaba y se seguía adelante hasta `t.from.includes(...)`, con `t.from`
  // undefined: TypeError no capturado ⇒ 500 en vez del 409 `illegal_transition`
  // del contrato. Lo mismo con "constructor"/"toString"/"hasOwnProperty".
  // Séptima aparición de esta clase en el proyecto; el barrido completo va en
  // el mismo commit.
  const t = safeLookup(TRANSITIONS, action);
  if (!t || !t.from.includes(current)) {
    throw conflict("illegal_transition", `Transición ilegal: ${action} desde ${current}`, {
      currentState: current,
      allowedTransitions: allowedTransitionsFrom(current),
    });
  }
  return t.to;
}

export async function applyTransition(
  db: Db,
  auth: Auth,
  version: Record<string, unknown>,
  action: string,
  patch: Record<string, unknown> = {},
  correlationId?: string,
  /** V1 MOD-WEB · datos extra del rastro (p. ej. el motivo de una suspensión); nunca secretos. */
  auditExtra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const to = assertTransition(action, version.state as BotState);
  // #287 (ronda 4, R3-1) · Transición CONDICIONAL: sólo si la versión sigue en el estado
  // que se validó (`version.state`, leído por el llamador). Si otra transacción la cambió
  // entretanto (p. ej. un cierre de torneo la congeló mientras este `retire` esperaba su
  // bloqueo), el UPDATE no toca nada y se responde 409 `illegal_transition` con el estado
  // REAL: nunca se aplica una transición validada contra una copia obsoleta (frozen→retired).
  const [updated] = await db("bot_versions")
    .where({ id: version.id, state: version.state })
    .update({ state: to, ...patch })
    .returning("*");
  if (!updated) {
    const cur = await db("bot_versions").where({ id: version.id }).first();
    const now = (cur?.state ?? "inexistente") as BotState;
    throw conflict(
      "illegal_transition",
      `La versión cambió de estado (${now}) mientras se procesaba: ${action} no aplica`,
      {
        currentState: now,
        allowedTransitions: cur ? allowedTransitionsFrom(now) : [],
      },
    );
  }
  // Toda transición legal queda auditada (DoD T7.3).
  await audit(db, {
    actorId: auth?.userId ?? null,
    action: `bot.version.${action}`,
    target: `bot:${version.bot_id}@${version.version}`,
    detail: { ...auditExtra, from: version.state, to },
    correlationId,
  });
  return updated;
}

// ----------------------------------------------------------------- loadouts

export interface LoadoutValidationResult {
  violations: Violation[];
  summary?: { massKg: number; costCredits: number; energyBalanceEUs: number };
  catalog: ModuleDefinition[];
}

/**
 * Ejecuta el validador de E3 en servidor (cap. 17.2 / openapi createLoadoutRevision).
 * budgetCredits sale del ruleset (ADR-000/D7: siempre configurable por ruleset).
 */
export async function validateLoadoutServerSide(
  db: Db,
  input: { catalogVersion?: string; chassis: string; modules: { slot: string; moduleId: string; ammo?: string }[] },
  rulesetId: string = DEFAULT_RULESET_ID,
): Promise<LoadoutValidationResult> {
  const catalogVersion = input.catalogVersion ?? CATALOG_VERSION;
  const catalog = await getCatalog(db, catalogVersion);
  if (catalog.length === 0) {
    return {
      violations: [{ code: "incompatible_chassis", message: `Catálogo desconocido: ${catalogVersion}` }],
      catalog,
    };
  }
  const ruleset = await db("rulesets").where({ id: rulesetId }).first();
  if (!ruleset) throw notFound(`Ruleset desconocido: ${rulesetId}`);

  const e3Input: E3LoadoutInput = {
    loadoutId: "candidate",
    revision: 1,
    catalogVersion,
    chassis: input.chassis,
    modules: input.modules,
  };
  const violations = validateLoadout(
    e3Input,
    catalog,
    ruleset.budget_credits,
    Array.isArray(ruleset.forbidden_categories)
      ? ruleset.forbidden_categories
      : JSON.parse(ruleset.forbidden_categories ?? "[]"),
  );
  if (violations.length > 0) return { violations, catalog };

  const spec = resolveVehicle(e3Input, catalog);
  const defs = [findModule(catalog, input.chassis)!, ...input.modules.map((m) => findModule(catalog, m.moduleId)!)];
  const costCredits = loadoutCostCredits(e3Input, catalog); // única fuente (B4): incluye la munición embebida
  const generation = defs.filter((d) => d.category === "power").reduce((s, d) => s + (d.generationEUs ?? 0), 0);
  const passive = defs.reduce((s, d) => s + (d.power?.passiveEUs ?? 0), 0);
  return {
    violations: [],
    summary: { massKg: spec.massKg, costCredits, energyBalanceEUs: generation - passive },
    catalog,
  };
}

/**
 * Una revisión de loadout guardada es INMUTABLE y se conserva tal cual, aunque hoy el
 * validador la rechazase (p. ej. un cañón con munición estándar de antes del fix de
 * munición). Lo que no se permite es construir con ella una versión NUEVA, ni enviarla a
 * build ni publicarla: se revalida con el mismo validador del servidor y, si ya no pasa,
 * 422 con las violaciones. Las versiones ya publicadas no se tocan.
 */
export async function assertLoadoutRevisionUsable(db: Db, botId: string, revision: number): Promise<void> {
  const row = await db("bot_loadouts").where({ bot_id: botId, revision }).first();
  if (!row) return; // el llamador ya responde 400 por revisión inexistente
  const modules = typeof row.modules === "string" ? JSON.parse(row.modules) : row.modules;
  const { violations } = await validateLoadoutServerSide(db, {
    catalogVersion: row.catalog_version,
    chassis: row.chassis,
    modules,
  });
  if (violations.length === 0) return;
  throw new ApiError(
    422,
    "loadout_invalid",
    `La revisión ${revision} del loadout ya no es válida: ${violations.map((v) => v.message).join(" ")} Guarda una revisión corregida y úsala.`,
    { violations },
  );
}

/** Crea una revisión nueva (nunca modifica las anteriores, cap. 17.2). */
export async function createLoadoutRevision(
  db: Db,
  botId: string,
  input: {
    name?: string;
    catalogVersion?: string;
    chassis: string;
    modules: { slot: string; moduleId: string; ammo?: string }[];
  },
  summary: { massKg: number; costCredits: number; energyBalanceEUs: number },
): Promise<Record<string, unknown>> {
  const catalogVersion = input.catalogVersion ?? CATALOG_VERSION;
  return db.transaction(async (trx) => {
    // TD-013 · dos guardados a la vez se ponen en fila: cada uno toma su número de revisión.
    await trx("bots").where({ id: botId }).forUpdate().first("id");
    const max = await trx("bot_loadouts").where({ bot_id: botId }).max("revision as m").first();
    const revision = Number(max?.m ?? 0) + 1;
    const [loadout] = await trx("bot_loadouts")
      .insert({
        bot_id: botId,
        revision,
        name: input.name ?? null,
        catalog_version: catalogVersion,
        chassis: input.chassis,
        modules: JSON.stringify(input.modules),
        summary: JSON.stringify(summary),
      })
      .returning("*");

    // Referencias normalizadas para la restricción de integridad de T7.1.
    const refs = [{ slot: "__chassis__", id: input.chassis }];
    for (const m of input.modules) {
      refs.push({ slot: m.slot, id: m.moduleId });
      if (m.ammo) refs.push({ slot: `${m.slot}#ammo`, id: m.ammo });
    }
    await trx("loadout_modules").insert(
      refs.map((r) => {
        const { base, version } = splitVersioned(r.id);
        return {
          loadout_id: loadout.id,
          slot: r.slot,
          catalog_version: catalogVersion,
          module_id: base,
          module_version: version,
        };
      }),
    );
    return loadout;
  });
}
