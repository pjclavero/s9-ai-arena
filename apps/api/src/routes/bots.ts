/**
 * T7.3 · CRUD de bots, revisiones de loadout (validador E3 en servidor),
 * versiones de código y transiciones de estado como acciones explícitas.
 */
import { Router } from "express";
import multer from "multer";
import type { Db } from "../db/connection.js";
import { defineOperation, defineExtension } from "../registry.js";
import { pathParam, querySearch, queryUuid } from "../params.js";
import { asUploadError } from "../middleware/upload-error.js";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.js";
import { applyCursor, cursorTsSql, decodeCursor, encodeCursor, parseLimit, runCursorQuery } from "../serialize.js";
import {
  applyTransition,
  assertLoadoutRevisionUsable,
  assertOwner,
  canSeeBot,
  createLoadoutRevision,
  getVisibleBot,
  isBotOwner,
  isStaff,
  validateLoadoutServerSide,
  whereBotVisible,
} from "../services/bots.js";
import { PIPELINE_STAGES, type BotManagerClient } from "../services/bot-manager.js";
import { sharedRateLimit, type RateLimiterLike } from "../middleware/shared-rate-limit.js";
import { contentDispositionAttachment, sanitizeSourceFilename } from "../services/filenames.js";
import { decodePackage, PackageValidationError } from "../services/source-package.js";
import { diffFiles } from "../services/bot-version-diff.js";
import { findVersionArtifact } from "../../../bot-manager/src/launch-verify.js";
import type { Auth } from "../services/bots.js";
import { assertSameChassis } from "../services/trial-catalog.js"; // v2x:H
import { battleEligibilityOf, COMPETITION_STATES } from "../services/version-eligibility.js";
import { audit } from "../audit.js";
import { assertCatalogSelectable } from "../services/moderation.js";

/**
 * VISIBILIDAD-3 (#244, P3-2) · el código (source, files, diff) depende de quién
 * pregunta y puede dejar de ser legible (`code_public` es reversible desde la
 * 019): nunca en una caché compartida ni en la del navegador.
 */
const CODE_NO_STORE = "private, no-store";

const MAX_SOURCE_BYTES = 10 * 1024 * 1024; // 10 MB (E6.M)
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_SOURCE_BYTES } });

/** W-22 · nombre de un bot, igual al crearlo y al cambiarlo: recortado, no vacío y de 48 caracteres como mucho. */
function parseBotName(raw: unknown): string {
  // UX-B · B1: un nombre de sólo espacios no es un nombre, y el error dice qué falla en vez de un genérico.
  const name = typeof raw === "string" ? raw.trim() : raw;
  if (typeof name !== "string" || !name) throw badRequest("El nombre del bot es obligatorio.");
  if (name.length > 48) {
    throw badRequest(`El nombre del bot admite como máximo 48 caracteres (tiene ${name.length}).`);
  }
  return name;
}

/** Cerrojo por (dueño, nombre) hasta el final de `trx` y 409 si OTRO bot suyo ya se llama así. */
async function reserveBotName(trx: Db, ownerId: string, name: string, self?: unknown): Promise<void> {
  await trx.raw("SELECT pg_advisory_xact_lock(hashtext(?))", [`bot-name:${ownerId}:${name}`]);
  const same = await trx("bots").where({ owner_id: ownerId, name }).first();
  if (same && same.id !== self) {
    throw conflict("bot_name_taken", `Ya tienes un bot llamado «${name}»: elige otro nombre.`);
  }
}

export function botToJson(bot: Record<string, unknown>, latestPublished?: number, rating?: number) {
  return {
    id: bot.id,
    name: bot.name,
    ownerId: bot.owner_id,
    // V-11 · sólo llega en los listados del staff (listBots).
    ownerName: bot.owner_name ?? undefined,
    teamId: bot.team_id ?? undefined,
    visibility: bot.visibility,
    latestPublishedVersion: latestPublished,
    rating,
    createdAt: (bot.created_at as Date).toISOString(),
    // EQ4 · retirado (organizativo): fecha o null.
    retiredAt: bot.retired_at ? (bot.retired_at as Date).toISOString() : null,
  };
}

/**
 * ELIG · OLA 2 (EQUIPMENT_PRIVATE): el loadout de un bot sólo lo lee su dueño y el staff
 * (también si el bot es público), así que sólo ellos reciben la elegibilidad DETALLADA
 * (módulos implicados); el resto, sólo el veredicto.
 */
const canReadLoadout = (auth: Auth, bot: Record<string, unknown>) => !!auth && (isBotOwner(auth, bot) || isStaff(auth));

export function versionToJson(v: Record<string, unknown>) {
  return {
    botId: v.bot_id,
    version: v.version,
    state: v.state,
    runtime: v.runtime,
    loadoutRevision: v.loadout_revision,
    artifactHash: v.artifact_hash ?? undefined,
    codePublic: v.code_public,
    rejectionReason: v.rejection_reason ?? undefined,
    createdAt: (v.created_at as Date).toISOString(),
    // DEV-A · A9: identidad y procedencia de la versión.
    id: v.id,
    parentVersion: v.parent_version ?? undefined,
    validatedBuildId: v.validated_build_id ?? undefined,
    publishedAt: v.published_at ? (v.published_at as Date).toISOString() : undefined,
  };
}

export function artifactToJson(botId: string, version: number, a: Record<string, unknown>) {
  return {
    botId,
    version,
    hash: a.hash,
    signature: a.signature ?? undefined,
    sizeBytes: a.size_bytes != null ? Number(a.size_bytes) : undefined,
    buildId: a.build_id,
    createdAt: (a.created_at as Date).toISOString(),
  };
}

/**
 * A9.16 · ¿Puede `auth` leer el CÓDIGO de esta versión? Única regla para
 * source, files y diff: dueño, compañero del equipo del bot, staff, o versión
 * published con code_public (D9). Quien no ve el bot ya recibió 404 antes.
 */
export async function canReadSource(
  db: Db,
  auth: Auth,
  bot: Record<string, unknown>,
  v: Record<string, unknown>,
): Promise<boolean> {
  if (!auth) return v.state === "published" && v.code_public === true;
  if (auth.userId === bot.owner_id || isStaff(auth)) return true;
  if (bot.team_id != null && (await db("team_members").where({ team_id: bot.team_id, user_id: auth.userId }).first())) {
    return true;
  }
  return v.state === "published" && v.code_public === true;
}

function decodeVersionFiles(v: Record<string, unknown>) {
  const raw = v.source ? Buffer.from(v.source as Buffer) : Buffer.alloc(0);
  let packaged = false;
  try {
    const parsed = JSON.parse(raw.toString("utf8"));
    packaged = !!parsed && typeof parsed === "object" && !Array.isArray(parsed) && "files" in parsed;
  } catch {
    packaged = false;
  }
  try {
    return { packaged, files: decodePackage(raw, v.runtime as "python" | "node") };
  } catch (e) {
    if (e instanceof PackageValidationError) {
      throw new ApiError(422, "source_package_invalid", e.message);
    }
    throw e;
  }
}

/** Inserta la versión siguiente; reintenta si otra petición tomó el número (UNIQUE). */
async function insertNextVersion(db: Db, botId: string, row: Record<string, unknown>) {
  for (let attempt = 0; ; attempt++) {
    const max = await db("bot_versions").where({ bot_id: botId }).max("version as m").first();
    try {
      const [version] = await db("bot_versions")
        .insert({ ...row, bot_id: botId, version: Number(max?.m ?? 0) + 1, state: "draft" })
        .returning("*");
      return version;
    } catch (e) {
      if ((e as { code?: string }).code === "23505" && attempt < 4) continue;
      throw e;
    }
  }
}

export function loadoutToJson(l: Record<string, unknown>) {
  return {
    loadoutId: l.id,
    revision: l.revision,
    name: l.name ?? undefined,
    catalogVersion: l.catalog_version,
    chassis: l.chassis,
    modules: typeof l.modules === "string" ? JSON.parse(l.modules) : l.modules,
    summary: typeof l.summary === "string" ? JSON.parse(l.summary) : (l.summary ?? undefined),
  };
}

export function buildToJson(b: Record<string, unknown>, opts: { includeLogs: boolean }) {
  const stages = (typeof b.stages === "string" ? JSON.parse(b.stages) : (b.stages as unknown[])) as Record<
    string,
    unknown
  >[];
  return {
    id: b.id,
    botId: b.bot_id,
    version: b.version,
    status: b.status,
    stages: stages.map((s) => ({
      name: s.name,
      status: s.status,
      message: s.message ?? undefined,
      // logUrl es x-private: solo dueño, moderador o admin (contrato E1).
      ...(opts.includeLogs && s.logUrl ? { logUrl: s.logUrl } : {}),
      // DEV-A · A4: logs persistidos (x-private) y métricas de la etapa.
      ...(opts.includeLogs && Array.isArray(s.logs) ? { logs: s.logs } : {}),
      ...(s.metrics ? { metrics: s.metrics } : {}),
      ...(s.startedAt ? { startedAt: s.startedAt } : {}),
      ...(s.finishedAt ? { finishedAt: s.finishedAt } : {}),
    })),
    artifactHash: b.artifact_hash ?? undefined,
    createdAt: (b.created_at as Date).toISOString(),
    updatedAt: b.updated_at ? (b.updated_at as Date).toISOString() : undefined,
  };
}

/** V-01 · la versión más reciente que puede jugar: congelada por un torneo (`frozen`) sigue publicada. */
async function latestPublishedVersion(db: Db, botId: string): Promise<number | undefined> {
  const r = await db("bot_versions")
    .where({ bot_id: botId })
    .whereIn("state", [...COMPETITION_STATES])
    .max("version as m")
    .first();
  return r?.m ?? undefined;
}

async function getVersionOr404(db: Db, botId: string, version: string) {
  const n = Number(version);
  if (!Number.isInteger(n) || n < 1) throw notFound();
  const v = await db("bot_versions").where({ bot_id: botId, version: n }).first();
  if (!v) throw notFound();
  return v;
}

/** Limitadores por usuario de la creación de versiones y del encolado de builds (R2.5 · ERR-SEC-12). */
export interface BotBuildLimiters {
  createVersion: RateLimiterLike;
  submit: RateLimiterLike;
}

export function botRoutes(db: Db, botManager: BotManagerClient, limiters?: BotBuildLimiters): Router {
  const router = Router();
  // Sin limitadores inyectados (tests antiguos), no se limita: la app SIEMPRE los cablea.
  const limitCreateVersion = limiters ? [sharedRateLimit(limiters.createVersion)] : [];
  const limitSubmit = limiters ? [sharedRateLimit(limiters.submit)] : [];

  // ------------------------------------------------------------------ CRUD
  defineOperation(router, "listBots", async (req, res) => {
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor as string | undefined);
    const ownerId = queryUuid(req, "ownerId");
    const search = querySearch(req, "q");
    const staff = isStaff(req.auth);
    // TD-068 / D-OP-6 · la visibilidad se filtra EN SQL (`whereBotVisible`, misma regla que `canSeeBot`):
    // nunca se leen filas que el solicitante no puede ver, así que no hay bucle por bloques, ni páginas
    // cortas o vacías con cursor, ni id/instante ajeno en el cursor (el cursor es siempre el del último
    // elemento VISIBLE de la página). Coste O(limit) por petición.
    let q = db("bots")
      .select("bots.*", db.raw(cursorTsSql("bots.created_at")))
      .modify((b: any) => {
        // V-11 · el nombre del dueño, y buscar por él, sólo para el staff.
        const owner = "(SELECT u.display_name FROM users u WHERE u.id = bots.owner_id)";
        if (staff) b.select(db.raw(`${owner} AS owner_name`));
        if (search === undefined) return;
        b.where((w: any) => {
          w.whereRaw("strpos(lower(bots.name), lower(?)) > 0", [search]);
          if (staff) w.orWhereRaw(`strpos(lower(${owner}), lower(?)) > 0`, [search]);
        });
      })
      .orderBy([
        { column: "created_at", order: "desc" },
        { column: "id", order: "desc" },
      ])
      .limit(limit + 1);
    if (ownerId !== undefined) q = q.where({ owner_id: ownerId });
    q = whereBotVisible(db, q, req.auth);
    q = applyCursor(q, cursor, "bots.created_at", ["bots.id"]);
    const visible: Record<string, unknown>[] = await runCursorQuery(q, cursor);
    const page = visible.slice(0, limit);
    const items = await Promise.all(
      page.map(async (b) => botToJson(b, await latestPublishedVersion(db, b.id as string))),
    );
    // EQ4 (rev. EQ6 P2-2) · `includeCounts=true` con `ownerId` = el propio usuario:
    // recuento REAL de sus bots (total / activos / retirados), no el de la página.
    // Sólo de los propios: con otro ownerId se ignora (no revela nada ajeno).
    let counts: { total: number; active: number; retired: number } | undefined;
    if (
      req.query.includeCounts === "true" &&
      req.auth &&
      typeof req.query.ownerId === "string" &&
      req.query.ownerId === req.auth.userId
    ) {
      const [row] = (await db("bots")
        .where({ owner_id: req.auth.userId })
        .select(
          db.raw("count(*)::int AS total"),
          db.raw("count(*) FILTER (WHERE retired_at IS NOT NULL)::int AS retired"),
        )) as { total?: number; retired?: number }[];
      const total = Number(row?.total ?? 0);
      const retired = Number(row?.retired ?? 0);
      counts = { total, active: total - retired, retired };
    }
    res.json({
      items,
      nextCursor:
        visible.length > limit ? encodeCursor(page[page.length - 1], [page[page.length - 1].id as string]) : undefined,
      ...(counts ? { counts } : {}),
    });
  });

  defineOperation(router, "createBot", async (req, res) => {
    const { visibility, teamId } = req.body ?? {};
    const name = parseBotName(req.body?.name);
    if (visibility !== undefined && !["private", "team", "public"].includes(visibility)) {
      throw badRequest("visibility inválida");
    }
    if (teamId !== undefined) {
      const member = await db("team_members")
        .where({ team_id: teamId, user_id: req.auth!.userId })
        .first()
        .catch(() => null);
      if (!member) throw forbidden("No perteneces a ese equipo");
    }
    // UX-B · B1: comprobar-e-insertar bajo un cerrojo transaccional por (dueño,
    // nombre). Sin él, dos POST simultáneos (doble clic) pasaban los dos la
    // comprobación de duplicado y el perdedor chocaba con la restricción única
    // (bots_owner_id_name_key): 500 «error interno» en vez del 409 legible.
    const bot = await db.transaction(async (trx) => {
      await reserveBotName(trx, req.auth!.userId, name);
      const [row] = await trx("bots")
        .insert({ name, owner_id: req.auth!.userId, team_id: teamId ?? null, visibility: visibility ?? "private" })
        .returning("*");
      return row;
    });
    res.status(201).json(botToJson(bot));
  });

  defineOperation(router, "getBot", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    res.json(botToJson(bot, await latestPublishedVersion(db, bot.id as string)));
  });

  defineOperation(router, "updateBot", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    assertOwner(req.auth, bot); // metadatos: SOLO el dueño (contrato)
    const patch: Record<string, unknown> = {};
    const { name, visibility, retired } = req.body ?? {};
    if (name !== undefined) patch.name = parseBotName(name);
    if (visibility !== undefined) {
      if (!["private", "team", "public"].includes(visibility)) throw badRequest("visibility inválida");
      patch.visibility = visibility;
    }
    // EQ4 · retirar/reactivar: sólo organiza la lista; no toca versiones ni historial.
    if (retired !== undefined) {
      if (typeof retired !== "boolean") throw badRequest("retired debe ser true o false");
      patch.retired_at = retired ? (bot.retired_at ?? db.fn.now()) : null;
    }
    const updated = await db.transaction(async (trx) => {
      if (Object.keys(patch).length === 0) return bot;
      // W-22 · mismo cerrojo y mismo 409 que al crear: los dos caminos compiten por el mismo nombre.
      if (patch.name !== undefined) await reserveBotName(trx, bot.owner_id as string, patch.name as string, bot.id);
      const [row] = await trx("bots").where({ id: bot.id }).update(patch).returning("*");
      return row;
    });
    // VISIBILIDAD · el cambio de visibilidad de la ficha queda auditado (quién, de qué a qué).
    if (patch.visibility !== undefined && patch.visibility !== bot.visibility) {
      await audit(db, {
        actorId: req.auth!.userId,
        action: "bot.visibility_changed",
        target: `bot:${bot.id}`,
        detail: { from: bot.visibility, to: patch.visibility },
        correlationId: req.correlationId,
      });
    }
    res.json(botToJson(updated, await latestPublishedVersion(db, bot.id as string)));
  });

  // -------------------------------------------------------------- loadouts
  defineOperation(router, "createLoadoutRevision", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    assertOwner(req.auth, bot);
    const { chassis, modules } = req.body ?? {};
    if (typeof chassis !== "string" || !Array.isArray(modules)) {
      throw badRequest("chassis y modules obligatorios");
    }
    // V1 MOD-WEB · un catálogo retirado no admite loadouts NUEVOS (409 catalog_retired); lo anclado sigue igual.
    await assertCatalogSelectable(db, req.body?.catalogVersion);
    // El validador de E3 corre SIEMPRE en servidor (DoD T7.3/T7.4).
    const result = await validateLoadoutServerSide(db, req.body);
    if (result.violations.length > 0) {
      res.status(422).json({
        error: "loadout_invalid",
        message: result.violations.map((v) => v.message).join(" "),
        violations: result.violations,
      });
      return;
    }
    const loadout = await createLoadoutRevision(db, bot.id as string, req.body, result.summary!);
    res.status(201).json(loadoutToJson(loadout));
  });

  /**
   * R3.7 (ERR-VIS-04) · Extensión: listar las revisiones de loadout de un bot.
   * El contrato de E1 solo tenía el POST, así que el editor del panel no podía
   * cargar la revisión vigente (arrancaba siempre vacío). OLA 2: sólo dueño y staff
   * (EQUIPMENT_PRIVATE); la última revisión es la "vigente".
   */
  defineExtension(
    router,
    { operationId: "listBotLoadouts", method: "get", path: "/bots/{botId}/loadouts", minRole: "user" },
    async (req, res) => {
      const bot = await getVisibleBot(db, req.auth, String(req.params.botId));
      // OLA 2 · EQUIPMENT_PRIVATE (D-B1=R2): el loadout es PRIVADO también para un bot de
      // visibilidad pública: sólo su dueño y el staff. Cualquier otro (incluido un
      // miembro del equipo o un usuario con sesión) recibe el MISMO 404 que un id
      // inexistente (no se revela ni que el bot existe).
      if (!isBotOwner(req.auth, bot) && !isStaff(req.auth)) throw notFound();
      const rows = await db("bot_loadouts").where({ bot_id: bot.id }).orderBy("revision", "asc");
      res.json(rows.map(loadoutToJson));
    },
  );

  // -------------------------------------------------------------- versiones
  /**
   * B11 · Extensión: builds de UNA versión concreta, del más reciente al más
   * antiguo. El contrato solo tenía GET /builds/{buildId}, cuyo id únicamente
   * conoce quien acaba de hacer submit: tras un F5 el panel se quedaba SIN
   * forma de saber en qué estado terminó el pipeline y pintaba para siempre
   * "queued · todas las etapas pending". Misma visibilidad que el bot y misma
   * regla de logs (x-private) que getBuild.
   */
  defineExtension(
    router,
    {
      operationId: "listBotVersionBuilds",
      method: "get",
      path: "/bots/{botId}/versions/{version}/builds",
      minRole: "user",
    },
    async (req, res) => {
      const bot = await getVisibleBot(db, req.auth, String(req.params.botId));
      const v = await getVersionOr404(db, bot.id as string, String(req.params.version));
      const includeLogs = req.auth!.userId === bot.owner_id || isStaff(req.auth);
      const rows = await db("builds")
        .where({ bot_id: bot.id, version: v.version })
        .orderBy([
          { column: "created_at", order: "desc" },
          { column: "id", order: "desc" },
        ]);
      res.json(rows.map((b) => buildToJson(b, { includeLogs })));
    },
  );

  defineOperation(router, "listBotVersions", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    const versions = await db("bot_versions").where({ bot_id: bot.id }).orderBy("version", "asc");
    const elig = await battleEligibilityOf(db, versions, { detailed: canReadLoadout(req.auth, bot) }); // ELIG
    res.json(versions.map((v) => ({ ...versionToJson(v), ...elig(v) })));
  });

  defineOperation(
    router,
    "createBotVersion",
    async (req, res) => {
      const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
      assertOwner(req.auth, bot);
      const file = (req as unknown as { file?: { buffer: Buffer; originalname: string } }).file;
      const { runtime, loadoutRevision } = req.body ?? {};
      if (!file) throw badRequest("source obligatorio (archivo)");
      if (!["python", "node"].includes(runtime)) throw badRequest("runtime debe ser python|node");
      const rev = Number(loadoutRevision);
      const loadout = await db("bot_loadouts").where({ bot_id: bot.id, revision: rev }).first();
      if (!loadout) throw badRequest(`loadoutRevision ${loadoutRevision} no existe para este bot`);
      await assertLoadoutRevisionUsable(db, bot.id as string, rev);
      await assertSameChassis(db, bot.id as string, loadout.chassis); // v2x:H

      // A9.13 · «nueva versión desde X»: la versión de partida queda registrada.
      let parentVersion: number | null = null;
      if (req.body?.parentVersion !== undefined && req.body.parentVersion !== "") {
        const pv = Number(req.body.parentVersion);
        const parent = Number.isInteger(pv)
          ? await db("bot_versions").where({ bot_id: bot.id, version: pv }).first()
          : undefined;
        if (!parent) throw badRequest(`parentVersion ${req.body.parentVersion} no existe para este bot`);
        parentVersion = pv;
      }
      const version = await insertNextVersion(db, bot.id as string, {
        runtime,
        loadout_revision: rev,
        source: file.buffer,
        // R2.6 (ERR-SEC-09): el nombre lo controla el cliente — se normaliza al
        // recibirlo (base, allowlist, longitud); si no queda nada, null y el
        // GET aplicará el nombre por defecto derivado del id de versión.
        source_filename: sanitizeSourceFilename(file.originalname),
        parent_version: parentVersion,
      });
      res.status(201).json(versionToJson(version));
    },
    ...limitCreateVersion,
    (req, res, next) => {
      upload.single("source")(req, res, (err: unknown) => {
        if (err && (err as { code?: string }).code === "LIMIT_FILE_SIZE") {
          return next(new ApiError(413, "source_too_large", "El código supera el límite de 10 MB (E6.M)"));
        }
        next(err && asUploadError(err));
      });
    },
  );

  defineOperation(router, "getBotSource", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    const v = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
    if (!(await canReadSource(db, req.auth, bot, v))) {
      throw forbidden("El código de un bot es privado salvo publicación explícita (D9)");
    }
    // R2.6 (ERR-SEC-09): cabecera con codificación estándar de parámetros
    // (RFC 6266/5987). El nombre almacenado se re-sanea al emitir (defensa en
    // profundidad frente a filas anteriores al saneado); el defecto deriva del
    // id de versión (botId + nº de versión), no del cliente.
    const fallback = `bot-${bot.id}-v${v.version}-source.bin`;
    const filename = sanitizeSourceFilename(v.source_filename) ?? fallback;
    res
      .status(200)
      .setHeader("Cache-Control", CODE_NO_STORE)
      .setHeader("Content-Type", "application/octet-stream")
      .setHeader("Content-Disposition", contentDispositionAttachment(filename))
      .send(v.source);
  });

  // ------------------------------------- DEV-A · A9: versionado real
  defineOperation(router, "getBotVersion", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    const v = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
    const readable = await canReadSource(db, req.auth, bot, v);
    const includeLogs = !!req.auth && (req.auth.userId === bot.owner_id || isStaff(req.auth));
    const latest = await db("builds")
      .where({ bot_id: bot.id, version: v.version })
      .orderBy([
        { column: "created_at", order: "desc" },
        { column: "id", order: "desc" },
      ])
      .first();
    const art = await findVersionArtifact(db, v);
    const children = await db("bot_versions")
      .where({ bot_id: bot.id, parent_version: v.version })
      .orderBy("version", "asc")
      .pluck("version");
    res.json({
      ...versionToJson(v),
      ...(await battleEligibilityOf(db, [v], { detailed: canReadLoadout(req.auth, bot) }))(v), // ELIG
      ...(readable ? { sourceSha256: v.source_sha256 ?? undefined } : {}),
      canReadSource: readable,
      latestBuild: latest ? buildToJson(latest, { includeLogs }) : undefined,
      artifact: art ? artifactToJson(bot.id as string, v.version, art) : undefined,
      childVersions: children,
    });
  });

  defineOperation(router, "getBotVersionFiles", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    const v = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
    if (!(await canReadSource(db, req.auth, bot, v))) {
      throw forbidden("El código de un bot es privado salvo publicación explícita (D9)");
    }
    const { packaged, files } = decodeVersionFiles(v);
    res.setHeader("Cache-Control", CODE_NO_STORE);
    res.json({ botId: bot.id, version: v.version, sourceSha256: v.source_sha256 ?? undefined, packaged, files });
  });

  defineOperation(router, "getBotVersionArtifact", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    const v = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
    const art = await findVersionArtifact(db, v);
    if (!art) throw notFound("Esta versión no tiene artefacto (no ha pasado el pipeline)");
    res.json(artifactToJson(bot.id as string, v.version, art));
  });

  defineOperation(router, "diffBotVersions", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    const to = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
    const againstRaw = req.query.against;
    if (typeof againstRaw !== "string" || !/^[1-9][0-9]*$/.test(againstRaw)) {
      throw badRequest("against obligatorio (número de versión)");
    }
    const from = await getVersionOr404(db, bot.id as string, againstRaw);
    for (const v of [from, to]) {
      if (!(await canReadSource(db, req.auth, bot, v))) {
        throw forbidden("El código de un bot es privado salvo publicación explícita (D9)");
      }
    }
    res.setHeader("Cache-Control", CODE_NO_STORE);
    res.json({
      botId: bot.id,
      from: from.version,
      to: to.version,
      files: diffFiles(decodeVersionFiles(from).files, decodeVersionFiles(to).files),
    });
  });

  defineOperation(
    router,
    "cloneBotVersion",
    async (req, res) => {
      const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
      assertOwner(req.auth, bot);
      const src = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
      let rev = src.loadout_revision as number;
      if (req.body?.loadoutRevision !== undefined) {
        rev = Number(req.body.loadoutRevision);
        const loadout = await db("bot_loadouts").where({ bot_id: bot.id, revision: rev }).first();
        if (!loadout) throw badRequest(`loadoutRevision ${req.body.loadoutRevision} no existe para este bot`);
      }
      await assertLoadoutRevisionUsable(db, bot.id as string, rev);
      const version = await insertNextVersion(db, bot.id as string, {
        runtime: src.runtime,
        loadout_revision: rev,
        source: src.source,
        source_filename: src.source_filename,
        parent_version: src.version,
      });
      res.status(201).json(versionToJson(version));
    },
    ...limitCreateVersion,
  );

  // -------------------------------------------- transiciones (cap. 17.1)
  defineOperation(
    router,
    "submitBotVersion",
    async (req, res) => {
      const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
      assertOwner(req.auth, bot);
      const v = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
      // Un loadout que hoy no valida no llega al pipeline (build, protocol_test, smoke…).
      await assertLoadoutRevisionUsable(db, bot.id as string, v.loadout_revision as number);
      // B11 · `submit` viene de draft O de rejected (cap. 17.1). Al reenviar una
      // versión rechazada el motivo del rechazo ANTERIOR se quedaba en la fila
      // (solo se limpiaba al pasar a `validated`): quedaba una versión
      // `validating` arrastrando el error de su intento previo, y cualquier
      // pantalla que lo pintase mentía. El dato sucio se limpia en el origen.
      // TD-082 · el cambio de estado, el build y su trabajo van en UNA transacción: un corte a mitad no deja la
      // versión en `validating` sin nadie que la cierre.
      const request = await db.transaction(async (trx) => {
        await applyTransition(trx, req.auth, v, "submit", { rejection_reason: null }, req.correlationId);
        const [build] = await trx("builds")
          .insert({
            bot_id: bot.id,
            version: v.version,
            status: "queued",
            stages: JSON.stringify(PIPELINE_STAGES.map((name) => ({ name, status: "pending" }))),
          })
          .returning("*");
        // R2.5 (ERR-SEC-12): encolado REAL — el cliente por defecto (QueueBotManager)
        // solo persiste el trabajo en `jobs`; el pipeline corre en el worker del
        // bot-manager, no en el proceso de la API. 202 = aceptado, no completado.
        const r = { buildId: build.id as string, botId: bot.id as string, version: v.version, runtime: v.runtime };
        await botManager.enqueueBuildIn?.(trx, r);
        return r;
      });
      if (!botManager.enqueueBuildIn) await botManager.enqueueBuild(request);
      const fresh = await db("builds").where({ id: request.buildId }).first();
      res.status(202).json(buildToJson(fresh, { includeLogs: true }));
    },
    ...limitSubmit,
  );

  defineOperation(router, "publishBotVersion", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    assertOwner(req.auth, bot);
    const v = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
    await assertLoadoutRevisionUsable(db, bot.id as string, v.loadout_revision as number);
    const codePublic = req.body?.codePublic === true;
    const updated = await applyTransition(
      db,
      req.auth,
      v,
      "publish",
      { published_at: db.fn.now(), ...(codePublic ? { code_public: true } : {}) },
      req.correlationId,
    );
    res.json(versionToJson(updated));
  });

  /**
   * VISIBILIDAD (CODE_VISIBILITY) · el dueño pone el CÓDIGO de una versión en privado o en
   * público. Independiente de la visibilidad del bot, de la publicación, de la elegibilidad y
   * de los torneos: nada más cambia `code_public` (la publicación sólo lo pone a true si se
   * pide explícitamente). SÓLO el dueño: ni el staff (no tenía esta capacidad) ni el equipo.
   * Quien no ve el bot recibe 404 (no se revela su existencia); quien lo ve sin ser dueño, 403.
   * Volver a privado (enmienda a D9, migración 019) corta TODAS las vías de lectura pública
   * del código (`canReadSource`: source, files, diff, sourceSha256), que leen el valor vigente;
   * quien ya lo descargó conserva su copia. No toca artefacto, replays ni inscripciones.
   */
  defineOperation(router, "setBotVersionCodeVisibility", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    assertOwner(req.auth, bot);
    const v = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
    const codePublic = (req.body ?? {}).codePublic;
    if (typeof codePublic !== "boolean") throw badRequest("codePublic debe ser true o false");
    let updated = v;
    if (v.code_public !== codePublic) {
      [updated] = await db("bot_versions").where({ id: v.id }).update({ code_public: codePublic }).returning("*");
      await audit(db, {
        actorId: req.auth!.userId,
        action: "bot.code_visibility_changed",
        target: `bot:${bot.id}:v${v.version}`,
        detail: { from: v.code_public === true, to: codePublic },
        correlationId: req.correlationId,
      });
    }
    res.json(versionToJson(updated));
  });

  // V1 MOD-WEB · `suspendBotVersion` y `reinstateBotVersion` viven en routes/moderation.ts (reautenticación y frase).

  defineOperation(router, "retireBotVersion", async (req, res) => {
    const bot = await getVisibleBot(db, req.auth, pathParam(req, "botId"));
    assertOwner(req.auth, bot);
    const v = await getVersionOr404(db, bot.id as string, pathParam(req, "version"));
    const updated = await applyTransition(db, req.auth, v, "retire", {}, req.correlationId);
    res.json(versionToJson(updated));
  });

  return router;
}

export function buildRoutes(db: Db): Router {
  const router = Router();
  defineOperation(router, "getBuild", async (req, res) => {
    const build = await db("builds")
      .where({ id: req.params.buildId })
      .first()
      .catch(() => null);
    if (!build) throw notFound();
    const bot = await db("bots").where({ id: build.bot_id }).first();
    if (!(await canSeeBot(db, req.auth, bot))) throw notFound();
    // Los logs (x-private) solo para dueño/equipo con acceso o moderador/admin.
    const includeLogs = req.auth!.userId === bot.owner_id || isStaff(req.auth);
    res.json(buildToJson(build, { includeLogs }));
  });
  return router;
}
