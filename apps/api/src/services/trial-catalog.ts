/**
 * v2x:H · Catálogo de ENSAYO: variantes, vehículos montados con ellas y la copia que juega cada práctica
 * (docs/technical/trial-catalog.md).
 *
 *  - Todo depende de `battles.trial_catalog_enabled`, apagado de fábrica. Apagado, ninguna de estas rutas existe (404) y
 *    una práctica que lo pida se rechaza.
 *  - Sólo en prácticas y sólo con bots de quien la crea: nadie monta ni ve el vehículo de otra persona.
 *  - Lo guardado no cambia: editar una variante crea otra versión, y la batalla guarda su copia entera.
 *  - Su nombre de catálogo empieza por `trial.`. Ese prefijo no se puede importar ni elegir en un torneo.
 */
import type { Knex } from "knex";
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { ApiError, badRequest, conflict, notFound } from "../errors.js";
import { ROLE_RANK } from "../openapi.js";
import { isUuid } from "../params.js";
import { assertOwner, getVisibleBot, isStaff, type Auth } from "./bots.js";
import { COMPETITION_STATES } from "./version-eligibility.js";
import { canonicalHashInput } from "../../../../packages/competition/contracts.js";
import { sha256Hex } from "../../../../packages/competition/memory.js";
import type { CompositionEntry } from "../../../../packages/game-rules/battle-rules.js";
import { respawnRearmPolicyOf, type Ruleset } from "../../../../packages/game-rules/index.js";
import { splitVersioned, type ModuleCategory } from "../../../../packages/module-catalog/types.js";
import { TRIAL_CATALOG_ENABLED } from "../../../../packages/system-settings/operation-settings.js";
import { effectiveValue, SYSTEM_SETTINGS_REGISTRY } from "../../../../packages/system-settings/registry.js";
import { SYSTEM_SETTINGS_TABLE } from "../../../../packages/system-settings/reader.js";
import {
  battleSystemsInput,
  battleSystemsProblem,
  terrainProblem,
  type BattleSystemsInput,
  type TerrainArea,
} from "../../../../packages/vehicle-systems/battle-input.js";
import type { VehicleCatalog, VehicleConfig } from "../../../../packages/vehicle-systems/catalog.js";
import { EXAMPLE_CATALOG } from "../../../../packages/vehicle-systems/examples/vehicles.js";
import { mgToKg } from "../../../../packages/vehicle-systems/units.js";
import { validateCatalog } from "../../../../packages/vehicle-systems/validate-catalog.js";
import { validateVehicle, vehicleLedger } from "../../../../packages/vehicle-systems/validate.js";

/** Topes técnicos por cuenta y por bot: no son equilibrio, evitan llenar la base de datos. */
export const TRIAL_LIMITS = { catalogs: 30, versions: 100, vehicles: 200, catalogBytes: 256 * 1024 } as const;
const PREFIX = "trial.";

type Row = Record<string, any>;
interface Ctx {
  auth: NonNullable<Auth>;
  correlationId?: string;
}

// ─────────────────────────────────────── Interruptor ────────────────────────────────────────────

/** Se lee de la BD en cada petición: el cambio vale para la siguiente. Un valor ilegible cuenta como apagado. */
export async function trialCatalogEnabled(db: Db | Knex.Transaction): Promise<boolean> {
  const row = await db(SYSTEM_SETTINGS_TABLE).where({ key: TRIAL_CATALOG_ENABLED }).first("value");
  return effectiveValue(SYSTEM_SETTINGS_REGISTRY.get(TRIAL_CATALOG_ENABLED)!, row?.value).value === true;
}

/** Apagado, la ruta responde como si no existiera. */
export async function assertTrialRoutes(db: Db): Promise<void> {
  if (!(await trialCatalogEnabled(db))) throw notFound();
}

export const trialCatalogName = (catalogId: string, version: number): string => `${PREFIX}${catalogId}@${version}`;
export const isTrialCatalogName = (v: unknown): boolean => typeof v === "string" && v.startsWith(PREFIX);

/** Torneos, Elo y catálogo de juego: el de ensayo no entra, esté el interruptor como esté. */
export function rejectTrialCatalog(body: unknown): void {
  const b = (body ?? {}) as Row;
  if (b.trial !== undefined || isTrialCatalogName(b.catalogVersion)) {
    throw new ApiError(422, "trial_catalog_forbidden", "El catálogo de ensayo sólo vale en batallas de práctica");
  }
}

// ─────────────────────────────────────── Variantes ──────────────────────────────────────────────

/** PostgreSQL no guarda el carácter nulo ni medio par de sustitución en un `jsonb`. */
function storable(v: unknown, maxBytes: number): string {
  const json = JSON.stringify(v);
  if (Buffer.byteLength(json) > maxBytes) throw badRequest(`Es demasiado grande: admite ${maxBytes / 1024} KiB`);
  // Una barra escrita a mano va doblada: sólo cuenta la que queda suelta.
  if (/(?<!\\)(?:\\\\)*\\u(0000|d[89a-f][0-9a-f]{2})/i.test(json))
    throw badRequest("Lleva caracteres que no se pueden guardar");
  return json;
}

function nameOf(v: unknown, what: string): string {
  const name = typeof v === "string" ? v.trim() : "";
  if (name === "" || name.length > 60) throw badRequest(`Escribe un nombre para ${what}, de 1 a 60 caracteres`);
  storable(name, TRIAL_LIMITS.catalogBytes);
  return name;
}

/** El nombre del catálogo lo pone el servidor; lo demás se comprueba tal como llega. */
function checkedCatalog(content: unknown, catalogId: string, version: number): string {
  if (typeof content !== "object" || content === null || Array.isArray(content)) {
    throw badRequest("content debe ser un catálogo");
  }
  const catalog = { ...content, version: trialCatalogName(catalogId, version) } as VehicleCatalog;
  const json = storable(catalog, TRIAL_LIMITS.catalogBytes);
  const issues = validateCatalog(catalog);
  if (issues.length === 0 && (catalog.profile !== "trial" || catalog.model !== "systems")) {
    issues.push({ code: "inconsistent", ref: "", field: "profile", message: "Una variante es siempre de ensayo" });
  }
  if (issues.length > 0) {
    throw new ApiError(422, "catalog_invalid", `El catálogo no es válido: ${issues[0].message}`, {
      issues: issues.slice(0, 50),
    });
  }
  return json;
}

const asJson = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
const iso = (v: Date) => v.toISOString();

const insertVersion = (trx: Knex.Transaction, catalogId: string, version: number, content: string) =>
  trx("trial_catalog_versions").insert({ catalog_id: catalogId, version, content });

/** Del que se parte al crear la primera variante: los números son de ensayo. */
export const baseTrialCatalog = (): VehicleCatalog => EXAMPLE_CATALOG;

export async function listTrialCatalogs(db: Db, ctx: Ctx) {
  const rows: Row[] = await db("trial_catalogs as c")
    .join("trial_catalog_versions as v", "v.catalog_id", "c.id")
    .where("c.owner_id", ctx.auth.userId)
    .groupBy("c.id")
    .orderBy([{ column: "c.created_at" }, { column: "c.id" }])
    .select("c.id", "c.name", "c.created_at")
    .max("v.version as latest");
  return {
    items: rows.map((r) => ({ id: r.id, name: r.name, latestVersion: r.latest, createdAt: iso(r.created_at) })),
  };
}

/** De su dueño; un administrador puede leerlo. Para los demás no existe. */
async function catalogRow(db: Db | Knex.Transaction, ctx: Ctx, id: unknown, write: boolean): Promise<Row> {
  const q = db("trial_catalogs").where({ id });
  const row = typeof id === "string" && isUuid(id) ? await (write ? q.forUpdate() : q).first() : null;
  const reads = !write && ctx.auth.rank >= ROLE_RANK.admin;
  if (!row || (row.owner_id !== ctx.auth.userId && !reads)) throw notFound("No existe esa variante");
  return row;
}

const latestVersion = async (db: Db | Knex.Transaction, catalogId: string): Promise<number> =>
  (await db("trial_catalog_versions").where({ catalog_id: catalogId }).max("version as v").first()).v;

async function catalogContent(db: Db | Knex.Transaction, catalogId: string, version: unknown): Promise<VehicleCatalog> {
  const ok = Number.isInteger(version) && (version as number) > 0 && (version as number) < 2 ** 31;
  const row = ok
    ? await db("trial_catalog_versions").where({ catalog_id: catalogId, version }).first("content")
    : undefined;
  if (!row) throw notFound("No existe esa versión de la variante");
  return asJson(row.content);
}

export async function getTrialCatalog(db: Db, ctx: Ctx, id: string, version: unknown) {
  const row = await catalogRow(db, ctx, id, false);
  const latest = await latestVersion(db, row.id);
  const wanted = version === undefined ? latest : Number(version);
  return {
    id: row.id,
    name: row.name,
    createdAt: iso(row.created_at),
    version: wanted,
    latestVersion: latest,
    content: await catalogContent(db, row.id, wanted),
  };
}

export async function createTrialCatalog(db: Db, ctx: Ctx, body: Row) {
  const name = nameOf(body?.name, "la variante");
  const id = await db.transaction(async (trx) => {
    // En fila por cuenta: dos altas a la vez no se saltan el tope.
    await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [`trial:${ctx.auth.userId}`]);
    const { n } = (await trx("trial_catalogs").where({ owner_id: ctx.auth.userId }).count("* as n").first())!;
    if (Number(n) >= TRIAL_LIMITS.catalogs) {
      throw conflict("trial_limit", `Cada cuenta puede tener ${TRIAL_LIMITS.catalogs} variantes`);
    }
    const [row] = await trx("trial_catalogs").insert({ owner_id: ctx.auth.userId, name }).returning("id");
    await insertVersion(
      trx,
      row.id,
      1,
      checkedCatalog(body.content === undefined ? baseTrialCatalog() : body.content, row.id, 1),
    );
    await audit(trx, {
      actorId: ctx.auth.userId,
      action: "trial_catalog.created",
      target: `trial_catalog:${row.id}`,
      correlationId: ctx.correlationId,
    });
    return row.id as string;
  });
  return getTrialCatalog(db, ctx, id, 1);
}

/** `basedOn` es la versión que se leyó: si ya hay otra más nueva, 409 y no se pisa nada. */
export async function createTrialCatalogVersion(db: Db, ctx: Ctx, id: string, body: Row) {
  const version = await db.transaction(async (trx) => {
    const row = await catalogRow(trx, ctx, id, true);
    const latest = await latestVersion(trx, row.id);
    if (body?.basedOn !== latest) {
      throw conflict("version_conflict", `La variante va por la versión ${latest}: vuelve a cargarla`, {
        latestVersion: latest,
      });
    }
    if (latest >= TRIAL_LIMITS.versions) {
      throw conflict("trial_limit", `Cada variante puede tener ${TRIAL_LIMITS.versions} versiones`);
    }
    await insertVersion(trx, row.id, latest + 1, checkedCatalog(body.content, row.id, latest + 1));
    await audit(trx, {
      actorId: ctx.auth.userId,
      action: "trial_catalog.version_created",
      target: `trial_catalog:${row.id}@${latest + 1}`,
      correlationId: ctx.correlationId,
    });
    return latest + 1;
  });
  return getTrialCatalog(db, ctx, id, version);
}

// ─────────────────────────────────────── Identidad del bot ──────────────────────────────────────

/** Chasis de la última versión publicada (o congelada) del bot; `null` si aún no ha publicado ninguna. */
export async function publishedChassis(db: Db | Knex.Transaction, botId: string): Promise<string | null> {
  const row = await db("bot_versions as v")
    .join("bot_loadouts as l", (j) => j.on("l.bot_id", "v.bot_id").andOn("l.revision", "v.loadout_revision"))
    .where("v.bot_id", botId)
    .whereIn("v.state", [...COMPETITION_STATES])
    .orderBy("v.version", "desc")
    .first("l.chassis");
  return row?.chassis ?? null;
}

const baseOf = (ref: string) => splitVersioned(ref).base;

/**
 * Cambiar de chasis es otro bot. Sólo para versiones NUEVAS y sólo con el interruptor encendido: apagado, todo sigue
 * como siempre, y lo ya publicado no se toca nunca.
 */
export async function assertSameChassis(db: Db, botId: string, chassis: string): Promise<void> {
  if (!(await trialCatalogEnabled(db))) return;
  const identity = await publishedChassis(db, botId);
  if (identity !== null && baseOf(identity) !== baseOf(chassis)) {
    throw new ApiError(
      422,
      "chassis_identity_changed",
      "El chasis de un bot no cambia entre versiones: para usar otro, crea otro bot",
    );
  }
}

/**
 * El chasis del último vehículo de ensayo del bot. Si no tiene ninguno, el de su última versión publicada, siempre que esta
 * variante lo ofrezca: el catálogo de ensayo puede traer sólo chasis propios.
 */
async function vehicleIdentity(trx: Knex.Transaction, botId: string, catalog: VehicleCatalog) {
  const last = await trx("bot_vehicles").where({ bot_id: botId }).orderBy("revision", "desc").first("config");
  if (last) return asJson<VehicleConfig>(last.config).chassis;
  const published = await publishedChassis(trx, botId);
  return published !== null && catalog.chassis.some((c) => c.id === baseOf(published)) ? published : undefined;
}

// ─────────────────────────────────────── Vehículos ──────────────────────────────────────────────

const totalsOf = (config: VehicleConfig, catalog: VehicleCatalog) => {
  const ledger = vehicleLedger(config, catalog);
  return {
    massKg: mgToKg(ledger.massMg),
    costCredits: ledger.costCredits,
    massByZoneKg: Object.fromEntries(Object.entries(ledger.massByZoneMg).map(([zone, mg]) => [zone, mgToKg(mg)])),
  };
};

const vehicleJson = (r: Row, catalog: VehicleCatalog) => {
  const config = asJson<VehicleConfig>(r.config);
  return {
    id: r.id,
    botId: r.bot_id,
    revision: r.revision,
    catalogId: r.catalog_id,
    catalogVersion: r.catalog_version,
    createdAt: iso(r.created_at),
    config,
    totals: totalsOf(config, catalog),
  };
};

const vehicleInvalid = (issues: { message: string }[]) =>
  new ApiError(422, "vehicle_invalid", `El vehículo no se puede montar: ${issues[0].message}`, {
    issues: issues.slice(0, 50),
  });

/** Sólo el dueño del bot y el staff: es su equipamiento, también si el bot es público. */
export async function listBotVehicles(db: Db, ctx: Ctx, botId: string) {
  const bot = await getVisibleBot(db, ctx.auth, botId);
  if (bot.owner_id !== ctx.auth.userId && !isStaff(ctx.auth)) throw notFound();
  const rows: Row[] = await db("bot_vehicles as b")
    .join("trial_catalog_versions as v", (j) =>
      j.on("v.catalog_id", "b.catalog_id").andOn("v.version", "b.catalog_version"),
    )
    .where("b.bot_id", bot.id as string)
    .orderBy("b.revision", "desc")
    .select("b.*", "v.content");
  return { items: rows.map((r) => vehicleJson(r, asJson(r.content))) };
}

/** Crea otra revisión; las anteriores no cambian. Se valida con la variante guardada, nunca con lo que diga el cliente. */
export async function createBotVehicle(db: Db, ctx: Ctx, botId: string, body: Row) {
  const bot = await getVisibleBot(db, ctx.auth, botId);
  assertOwner(ctx.auth, bot);
  const { catalogId, catalogVersion, name, ...parts } = body ?? {};
  const label = name === undefined ? undefined : nameOf(name, "el vehículo");
  return db.transaction(async (trx) => {
    await trx("bots").where({ id: bot.id }).forUpdate().first("id");
    const source = await catalogRow(trx, ctx, catalogId, false);
    const catalog = await catalogContent(trx, source.id, catalogVersion);
    const last = (await trx("bot_vehicles").where({ bot_id: bot.id }).max("revision as r").first())?.r ?? 0;
    if (last >= TRIAL_LIMITS.vehicles) {
      throw conflict("trial_limit", `Cada bot puede tener ${TRIAL_LIMITS.vehicles} vehículos de ensayo`);
    }
    const config = {
      ...parts,
      ...(label === undefined ? {} : { name: label }),
      loadoutId: `vehicle:${bot.id}`,
      revision: last + 1,
      catalogVersion: catalog.version,
    } as VehicleConfig;
    const json = storable(config, TRIAL_LIMITS.catalogBytes);
    const identityChassis = await vehicleIdentity(trx, bot.id as string, catalog);
    const issues = validateVehicle(config, catalog, { budgetCredits: null, identityChassis });
    if (issues.length > 0) throw vehicleInvalid(issues);
    const [row] = await trx("bot_vehicles")
      .insert({
        bot_id: bot.id,
        revision: last + 1,
        catalog_id: source.id,
        catalog_version: catalogVersion,
        config: json,
      })
      .returning("*");
    return vehicleJson(row, catalog);
  });
}

// ─────────────────────────────────────── Batalla de práctica ────────────────────────────────────

export interface TrialBattle {
  input: BattleSystemsInput;
  /** Masa y coste de salida, para los topes de la práctica. */
  entries: CompositionEntry[];
}

/**
 * Lo que pide `trial` al crear una práctica: `{ vehicles: [{ botId, revision }], terrain? }`, un vehículo por participante y
 * el suelo de todo el mapa. `null` si no lo pide. Llamar DESPUÉS de comprobar que quien crea la batalla puede usar esos bots.
 */
export async function resolveTrialBattle(
  db: Db,
  auth: Auth,
  trial: unknown,
  participants: { botId: string; version: number; team: string }[],
  forbiddenCategories: string[],
  map: { mapId: string; version: number },
): Promise<TrialBattle | null> {
  if (trial === undefined) return null;
  if (!(await trialCatalogEnabled(db))) {
    throw new ApiError(400, "trial_disabled", "Las batallas con catálogo de ensayo están desactivadas");
  }
  const vehicles = (trial as Row | null)?.vehicles;
  const revisionOf = new Map<string, number>();
  if (Array.isArray(vehicles)) {
    for (const v of vehicles) {
      if (typeof v?.botId === "string" && Number.isInteger(v.revision) && v.revision > 0 && v.revision < 2 ** 31) {
        revisionOf.set(v.botId.toLowerCase(), v.revision);
      }
    }
  }
  if (revisionOf.size !== vehicles?.length || participants.some((p) => !revisionOf.has(p.botId)))
    throw badRequest("trial.vehicles: indica un vehículo ({ botId, revision }) por cada bot que participa");
  if (revisionOf.size !== participants.length) throw badRequest("trial.vehicles: sobra algún bot");

  const chosen: { botId: string; config: VehicleConfig }[] = [];
  const entries: CompositionEntry[] = [];
  let source: string | null = null;
  let catalog: VehicleCatalog | null = null;
  for (const p of participants) {
    const bot = await db("bots").where({ id: p.botId }).first("name", "owner_id");
    if (bot.owner_id !== auth?.userId) {
      throw conflict("trial_own_bots_only", "Con el catálogo de ensayo sólo pueden jugar tus propios bots");
    }
    const row = await db("bot_vehicles")
      .where({ bot_id: p.botId, revision: revisionOf.get(p.botId) })
      .first();
    if (!row) throw new ApiError(404, "vehicle_not_found", `${bot.name} no tiene ese vehículo de ensayo`);
    const key = trialCatalogName(row.catalog_id, row.catalog_version);
    if (source !== null && source !== key) {
      throw conflict("trial_catalog_mismatch", "Todos los vehículos tienen que ser de la misma versión de la variante");
    }
    source = key;
    catalog ??= await catalogContent(db, row.catalog_id, row.catalog_version);
    const config = asJson<VehicleConfig>(row.config);
    const issues = validateVehicle(config, catalog, {
      budgetCredits: null,
      forbiddenCategories: forbiddenCategories as ModuleCategory[],
    });
    if (issues.length > 0) throw vehicleInvalid(issues);
    chosen.push({ botId: p.botId, config });
    const { massKg, costCredits } = totalsOf(config, catalog);
    entries.push({ botId: p.botId, label: `${bot.name} v${p.version}`, team: p.team, massKg, costCredits });
  }
  const terrain = await groundOf(db, (trial as Row).terrain, catalog!, map);
  return { input: battleSystemsInput(catalog!, chosen, terrain), entries };
}

/** Un terreno de la variante en todo el mapa; `undefined` = suelo normal. */
async function groundOf(
  db: Db,
  terrain: unknown,
  catalog: VehicleCatalog,
  map: { mapId: string; version: number },
): Promise<TerrainArea[] | undefined> {
  if (terrain === undefined || terrain === null) return undefined;
  const size = await db("map_versions").where({ map_id: map.mapId, version: map.version }).first("width_m", "height_m");
  const areas = [{ terrain, min: { x: 0, y: 0 }, max: { x: Number(size?.width_m), y: Number(size?.height_m) } }];
  if (terrainProblem(areas, catalog)) throw badRequest("trial.terrain: la variante no tiene ese terreno");
  return areas as TerrainArea[];
}

/** El motor no sabe rearmar a todos cuando la munición se lleva en el inventario. */
export function assertTrialRuleset(ruleset: Ruleset | undefined): void {
  if (!ruleset) throw conflict("ruleset_unresolvable", "Estas reglas no se pueden jugar con el catálogo de ensayo");
  if (respawnRearmPolicyOf(ruleset) === "all_alive_participants") {
    throw conflict("trial_rules_unsupported", "Con el catálogo de ensayo hay que elegir reglas sin reaparición");
  }
}

/** Va en la transacción que crea la práctica: desde aquí, editar la variante o el vehículo no cambia la batalla. */
export async function freezeTrialBattle(trx: Knex.Transaction, battleId: string, trial: TrialBattle): Promise<void> {
  const input = JSON.stringify(trial.input);
  await trx("battle_systems").insert({
    battle_id: battleId,
    input,
    hash: sha256Hex(canonicalHashInput(JSON.parse(input))),
  });
}

/** Copia congelada de una batalla; `null` si juega con el catálogo de siempre. Falla si no es la que se guardó. */
export async function frozenTrialBattle(
  db: Db,
  battleId: string,
  botIds: string[],
): Promise<BattleSystemsInput | null> {
  const row = await db("battle_systems").where({ battle_id: battleId }).first();
  if (!row) return null;
  const input = asJson<BattleSystemsInput>(row.input);
  const problem =
    sha256Hex(canonicalHashInput(input)) === row.hash
      ? battleSystemsProblem(input, botIds)
      : "la copia no coincide con su huella";
  if (problem) throw new Error(`catálogo de ensayo de la batalla: ${problem}`);
  return input;
}

/** Nombre de la variante con la que se jugó, sólo para quien puede leerla; también con el interruptor apagado. */
export async function trialCatalogLabel(db: Db, auth: Auth, catalogVersion: unknown): Promise<string | undefined> {
  const id = isTrialCatalogName(catalogVersion) && String(catalogVersion).slice(PREFIX.length).split("@")[0];
  if (!auth || !id || !isUuid(id)) return undefined;
  const row = await db("trial_catalogs").where({ id }).first("name", "owner_id");
  return row && (row.owner_id === auth.userId || auth.rank >= ROLE_RANK.admin) ? row.name : undefined;
}

/** Con qué se jugó una práctica. Cada cual ve sólo sus vehículos; sin ninguno, la respuesta es la de «no existe». */
export async function battleVehicles(db: Db, battleId: string, visible: ReadonlySet<string>) {
  const row = await db("battle_systems").where({ battle_id: battleId }).first();
  const input = row && asJson<BattleSystemsInput>(row.input);
  const vehicles = input?.vehicles.filter((v: { botId: string }) => visible.has(v.botId)) ?? [];
  if (vehicles.length === 0) throw notFound();
  return {
    hash: row.hash,
    catalog: input.catalog,
    vehicles: vehicles.map((v: { botId: string; config: VehicleConfig }) => ({
      ...v,
      totals: totalsOf(v.config, input.catalog),
    })),
  };
}
