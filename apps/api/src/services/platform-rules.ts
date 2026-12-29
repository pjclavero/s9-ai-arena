/**
 * W-19 (ADR-031) · Reglas de plataforma: con cuántos créditos y con qué categorías de módulo se puede equipar un bot.
 *
 * Es UN par de valores para toda la instalación, guardado en todas las filas de `rulesets`. Lo aplica el validador de
 * equipamiento al guardar una revisión, al crear una versión, al enviarla y al publicarla. No cambia nada de lo ya
 * creado: las versiones publicadas siguen jugando, y cada batalla y cada torneo juega con la copia de reglas que se hizo
 * al crearlo (ADR-021, ADR-022). Un torneo sin presupuesto propio recibe, si sube con las altas abiertas, el suyo. Los anteriores a
 * esas copias leen `rulesets`: para ellos se guarda, al cambiar el
 * presupuesto por primera vez, el que tenían (`legacyBudgetOf`, battle-ruleset-resolver.ts).
 */
import { createHash } from "node:crypto";
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { badRequest, conflict } from "../errors.js";
import { DEFAULT_RULESET_ID } from "../db/seeds/dev.js";
import { legacyBudgetOf } from "./battle-ruleset-resolver.js";
import { getCatalog } from "./catalog.js";
import { validateLoadout } from "../../../../packages/module-catalog/validator/index.js";
import type { ModuleCategory, ModuleDefinition } from "../../../../packages/module-catalog/types.js";

/** Los mismos márgenes que el CHECK de `rulesets.budget_credits` y que el presupuesto de un torneo. */
export const PLATFORM_BUDGET = { min: 200, max: 5000 } as const;
/** Sin `chassis`: el validador sólo mira los módulos, y sin chasis no hay bot. */
export const FORBIDDABLE_CATEGORIES: readonly ModuleCategory[] = [
  "movement",
  "power",
  "sensor",
  "weapon",
  "ammo",
  "mine",
  "armor",
  "radio",
  "utility",
];
/** Bots con nombre en la vista previa; el total siempre es el real. */
const PREVIEW_BOTS = 50;

export interface PlatformRules {
  budgetCredits: number;
  forbiddenCategories: ModuleCategory[];
}
interface RulesetRow {
  id: string;
  name: string;
  budget_credits: number;
  forbidden_categories: unknown;
  config: unknown;
}

const parsed = (v: unknown): unknown => (typeof v === "string" ? JSON.parse(v) : v);
const rulesOfRow = (r: RulesetRow): PlatformRules => ({
  budgetCredits: r.budget_credits,
  forbiddenCategories: ((parsed(r.forbidden_categories) ?? []) as ModuleCategory[]).slice().sort(),
});
const same = (a: PlatformRules, b: PlatformRules) =>
  a.budgetCredits === b.budgetCredits && a.forbiddenCategories.join() === b.forbiddenCategories.join();

/** Huella de lo guardado: cambia si otro administrador (o el operador, en la BD) toca cualquier fila. */
const revisionOf = (rows: RulesetRow[]) =>
  createHash("sha256")
    .update(JSON.stringify(rows.map((r) => [r.id, rulesOfRow(r)])))
    .digest("hex")
    .slice(0, 16);

/** Una lista vacía saldría en la auditoría como «campo que no se enseña»: se dice con palabras. */
const auditOf = (r: PlatformRules) => ({
  budgetCredits: r.budgetCredits,
  forbiddenCategories: r.forbiddenCategories.length > 0 ? r.forbiddenCategories : "ninguna",
});

/** Lo que tenía cada fila que se va a sobrescribir: puede no coincidir con lo que manda si alguien la cambió a mano. */
const overwrittenBy = (rows: RulesetRow[], next: PlatformRules) =>
  rows.filter((r) => !same(rulesOfRow(r), next)).map((r) => ({ id: r.id, name: r.name, ...rulesOfRow(r) }));

const readRows = (db: Db): Promise<RulesetRow[]> => db("rulesets").orderBy("id", "asc");

/** Lo que manda hoy: la fila con la que se valida el equipamiento. */
function currentOf(rows: RulesetRow[]): PlatformRules {
  const row = rows.find((r) => r.id === DEFAULT_RULESET_ID);
  if (!row) throw conflict("rulesets_missing", "Faltan las reglas de fábrica: hay que crear el contenido base");
  return rulesOfRow(row);
}

function view(rows: RulesetRow[]) {
  const current = currentOf(rows);
  return {
    ...current,
    revision: revisionOf(rows),
    /** false: alguna fila se cambió a mano y no tiene estos valores; guardar las iguala. */
    uniform: rows.every((r) => same(rulesOfRow(r), current)),
    limits: PLATFORM_BUDGET,
    categories: FORBIDDABLE_CATEGORIES,
  };
}

export async function getPlatformRules(db: Db) {
  return view(await readRows(db));
}

export function parsePlatformRules(body: unknown): PlatformRules {
  const b = (body ?? {}) as { budgetCredits?: unknown; forbiddenCategories?: unknown };
  const n = b.budgetCredits;
  if (!Number.isInteger(n) || (n as number) < PLATFORM_BUDGET.min || (n as number) > PLATFORM_BUDGET.max) {
    throw badRequest(`El presupuesto debe ser un entero entre ${PLATFORM_BUDGET.min} y ${PLATFORM_BUDGET.max}`);
  }
  const f = b.forbiddenCategories;
  if (!Array.isArray(f) || !f.every((c) => FORBIDDABLE_CATEGORIES.includes(c as ModuleCategory))) {
    throw badRequest(`Las categorías prohibidas deben ser de esta lista: ${FORBIDDABLE_CATEGORIES.join(", ")}`);
  }
  return { budgetCredits: n as number, forbiddenCategories: [...new Set(f as ModuleCategory[])].sort() };
}

/** Bots en uso cuyo último equipamiento vale hoy y dejaría de valer. No se toca ninguno. */
async function affectedBots(db: Db, current: PlatformRules, next: PlatformRules) {
  const rows = (await db("bot_loadouts as l")
    .join("bots as b", "b.id", "l.bot_id")
    .whereNull("b.retired_at")
    .distinctOn("l.bot_id")
    .orderBy([{ column: "l.bot_id" }, { column: "l.revision", order: "desc" }])
    .select("b.id", "b.name", "l.catalog_version", "l.chassis", "l.modules")) as {
    id: string;
    name: string;
    catalog_version: string;
    chassis: string;
    modules: unknown;
  }[];
  const catalogs = new Map<string, ModuleDefinition[]>();
  const items: { botId: string; name: string; reasons: string[] }[] = [];
  for (const r of rows) {
    let catalog = catalogs.get(r.catalog_version);
    if (!catalog) catalogs.set(r.catalog_version, (catalog = await getCatalog(db, r.catalog_version)));
    const loadout = {
      loadoutId: "candidate",
      revision: 1,
      catalogVersion: r.catalog_version,
      chassis: r.chassis,
      modules: parsed(r.modules) as { slot: string; moduleId: string; ammo?: string }[],
    };
    const check = (p: PlatformRules) => validateLoadout(loadout, catalog!, p.budgetCredits, p.forbiddenCategories);
    if (check(current).length > 0) continue; // ya no valía: no lo cambia esta decisión
    const violations = check(next);
    if (violations.length > 0) items.push({ botId: r.id, name: r.name, reasons: violations.map((v) => v.message) });
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  return { total: items.length, items: items.slice(0, PREVIEW_BOTS) };
}

export async function previewPlatformRules(db: Db, body: unknown) {
  const next = parsePlatformRules(body);
  const rows = await readRows(db);
  const current = currentOf(rows);
  return {
    revision: revisionOf(rows),
    changes: rows.some((r) => !same(rulesOfRow(r), next)),
    before: current,
    after: next,
    overwrites: overwrittenBy(rows, next),
    affectedBots: await affectedBots(db, current, next),
  };
}

export async function updatePlatformRules(
  db: Db,
  body: unknown,
  ctx: { actorId: string; correlationId?: string },
): Promise<ReturnType<typeof view>> {
  const next = parsePlatformRules(body);
  const expected = (body as { expectedRevision?: unknown }).expectedRevision;
  if (typeof expected !== "string") throw badRequest("Falta expectedRevision: pide antes la vista previa");
  return db.transaction(async (trx) => {
    // NO KEY: no estorba a quien crea batallas (la clave ajena), pero sí hace esperar a quien crea un torneo (FOR SHARE).
    const rows = (await trx("rulesets").orderBy("id", "asc").forNoKeyUpdate()) as RulesetRow[];
    if (revisionOf(rows) !== expected) {
      throw conflict("version_conflict", "Las reglas cambiaron mientras las editabas: revisa las de ahora");
    }
    const before = currentOf(rows);
    if (rows.every((r) => same(rulesOfRow(r), next))) return view(rows);
    let pinned = 0;
    for (const r of rows) {
      // Un torneo sin presupuesto propio es anterior al primer cambio de su fila: nació con `legacyBudgetOf`, no con el
      // valor de ahora (1000 → 500 → 3000 fija 1000). Sólo hace falta fijarlo si el nuevo es MAYOR, para que no entren
      // bots más caros, y mientras haya altas: después descalificaría a quien ya está inscrito.
      const born = legacyBudgetOf({ ...r }) as number;
      if (next.budgetCredits > born) {
        pinned += await trx("tournaments")
          .where({ ruleset_id: r.id })
          .whereNull("budget_credits")
          .whereIn("state", ["draft", "open"])
          .update({ budget_credits: born });
      }
      const config = (parsed(r.config) ?? {}) as Record<string, unknown>;
      const keep = r.budget_credits !== next.budgetCredits && config.legacyBudgetCredits === undefined;
      await trx("rulesets")
        .where({ id: r.id })
        .update({
          budget_credits: next.budgetCredits,
          forbidden_categories: JSON.stringify(next.forbiddenCategories),
          ...(keep ? { config: JSON.stringify({ ...config, legacyBudgetCredits: r.budget_credits }) } : {}),
        });
    }
    await audit(trx, {
      actorId: ctx.actorId,
      action: "rules.platform.update",
      target: "rules:platform",
      detail: {
        before: auditOf(before),
        after: auditOf(next),
        overwritten: overwrittenBy(rows, next).map(
          (r) => `${r.id}: ${r.budgetCredits} créditos; prohibidas: ${r.forbiddenCategories.join(", ") || "ninguna"}`,
        ),
        ...(pinned > 0 ? { pinnedTournaments: pinned } : {}),
      },
      correlationId: ctx.correlationId,
    });
    return view(await readRows(trx));
  });
}
