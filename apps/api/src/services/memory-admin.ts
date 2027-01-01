/**
 * Gestión de la memoria de los bots (MB-201, docs/technical/bot-memory.md): política, historial, copia, importación,
 * exportación, comparación, protección y borrado. Lo que ocurre alrededor de una batalla está en memory-battles.ts.
 *
 * QUIÉN. Una memoria de prácticas o una rama es de su cuenta. La memoria oficial de un equipo la ven sus miembros de
 * ahora y la gestiona su capitán de ahora. El staff fija la política, pero no ve el contenido de nadie. Para el resto,
 * el espacio no existe (404).
 *
 * Nada se borra solo, y una memoria oficial no se reescribe a mano: se copia a una rama, o se importa antes de que
 * empiece el torneo.
 */
import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import {
  canonicalHashInput,
  COMPETITION_ERRORS,
  versionSubject,
  type CompetitionErrorCode,
  type MemoryExchange,
  type MemoryPolicy,
} from "../../../../packages/competition/contracts.js";
import {
  buildExchange,
  checkData,
  diffData,
  environmentDifferences,
  isPlainText,
  MEMORY_LIMITS,
  MEMORY_OFF,
  MemoryError,
  parseExchange,
  parsePolicy,
  type CheckedData,
  type MemoryData,
  type MemoryEnvironment,
} from "../../../../packages/competition/memory.js";
import { audit } from "../audit.js";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.js";
import { applyCursor, cursorTsSql, decodeCursor, encodeCursor, parseLimit, runCursorQuery } from "../serialize.js";
import { assertCanManageTournament, canManageTournament } from "./tournament-access.js";
import { fitsAccount, insertSnapshot, lockMemoryOwners, openStored, usedBytes } from "./memory-battles.js";

type Db = Knex | Knex.Transaction;
type Row = Record<string, any>;
export interface MemoryActor {
  userId: string;
  rank: number;
  correlationId?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNKNOWN_ENVIRONMENT: MemoryEnvironment = {
  engineVersion: "desconocida",
  rulesHash: null,
  mapChecksum: null,
  seed: null,
};
/** Valores que se enseñan al comparar: lo justo para entender el cambio. */
const PREVIEW_CHARS = 200;
const MAX_COMPARED_KEYS = 200;

export const memoryError = (code: CompetitionErrorCode, message: string) =>
  new ApiError(COMPETITION_ERRORS[code], code, message);
const missing = () => memoryError("memory_not_found", "Esa memoria no existe o no es tuya");

/** Convierte los rechazos de las reglas puras en respuestas de la API. */
function checked<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof MemoryError) throw memoryError(e.code, e.message);
    throw e;
  }
}
const uuid = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !UUID_RE.test(v)) throw badRequest(`${what} no es un identificador válido`);
  return v.toLowerCase();
};
const label = (v: unknown, what: string, max: number): string => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!isPlainText(s, max)) throw badRequest(`${what}: entre 1 y ${max} caracteres, en una línea`);
  return s;
};

// ───────────────────────────────────────────── Política ─────────────────────────────────────────────

export async function getSettings(db: Db) {
  const s = await db("memory_settings").first();
  return { practice: s.practice as MemoryPolicy, accountMaxBytes: Number(s.account_max_bytes), version: s.version };
}

export async function updateSettings(db: Knex, actor: MemoryActor, body: Row) {
  const practice = checked(() => parsePolicy(body?.practice));
  const max = body?.accountMaxBytes;
  if (!Number.isInteger(max) || max < 0 || max > MEMORY_LIMITS.maxAccountBytes) {
    throw badRequest(`accountMaxBytes: un entero entre 0 y ${MEMORY_LIMITS.maxAccountBytes}`);
  }
  await db.transaction(async (trx) => {
    const changed = await trx("memory_settings")
      .where({ version: Number.isInteger(body.version) ? body.version : 0 })
      .update({
        practice: JSON.stringify(practice),
        account_max_bytes: max,
        version: body.version + 1,
        updated_by: actor.userId,
        updated_at: trx.fn.now(),
      });
    if (changed !== 1) throw staleVersion();
    await audit(trx, {
      actorId: actor.userId,
      action: "memory.settings_updated",
      target: "memory:settings",
      detail: { practice, accountMaxBytes: max },
      correlationId: actor.correlationId,
    });
  });
  return getSettings(db);
}
const staleVersion = () =>
  conflict("version_conflict", "Otra persona ha cambiado esta configuración. Vuelve a leerla antes de guardar");

/** Cambiar las reglas con el torneo en marcha sería injusto: sólo antes de cerrar las inscripciones. */
const EDITABLE_STATES = ["draft", "open"];

async function tournamentOr404(db: Db, id: string): Promise<Row> {
  const t = UUID_RE.test(id) ? await db("tournaments").where({ id }).first() : null;
  if (!t) throw notFound();
  return t;
}

export async function getTournamentPolicy(db: Db, actor: MemoryActor, tournamentId: string) {
  const t = await tournamentOr404(db, tournamentId);
  const row = await db("memory_tournament_policies").where({ tournament_id: t.id }).first();
  return {
    policy: (row?.policy ?? MEMORY_OFF) as MemoryPolicy,
    version: row?.version ?? 0,
    canEdit: canManageTournament(actor, t) && EDITABLE_STATES.includes(t.state),
  };
}

export async function setTournamentPolicy(db: Knex, actor: MemoryActor, tournamentId: string, body: Row) {
  await db.transaction(async (trx) => {
    await tournamentOr404(trx, tournamentId);
    const t = await trx("tournaments").where({ id: tournamentId }).forUpdate().first();
    assertCanManageTournament(actor, t);
    const policy = checked(() => parsePolicy(body?.policy));
    if (!EDITABLE_STATES.includes(t.state)) {
      throw memoryError("rules_frozen", "Las inscripciones ya están cerradas: la memoria no se puede cambiar");
    }
    const row = await trx("memory_tournament_policies").where({ tournament_id: t.id }).first("version");
    if ((row?.version ?? 0) !== body.version) throw staleVersion();
    await trx("memory_tournament_policies")
      .insert({
        tournament_id: t.id,
        policy: JSON.stringify(policy),
        version: body.version + 1,
        updated_by: actor.userId,
        updated_at: trx.fn.now(),
      })
      .onConflict("tournament_id")
      .merge();
    await trx("memory_spaces")
      .where({ context: `official:${t.id}` })
      .update({ allow_export: policy.allowExport });
    await audit(trx, {
      actorId: actor.userId,
      action: "memory.tournament_policy_updated",
      target: `tournament:${t.id}`,
      detail: { policy },
      correlationId: actor.correlationId,
    });
  });
  return getTournamentPolicy(db, actor, tournamentId);
}

// ─────────────────────────────────────────── Ver lo guardado ───────────────────────────────────────────

const isOfficial = (s: Row) => s.context.startsWith("official:");
const isBranch = (s: Row) => s.context.startsWith("branch:");

/** Espacios que puede ver esta persona. Única regla de lectura: la usan todas las operaciones. */
function visibleSpaces(db: Db, userId: string) {
  return db("memory_spaces as s")
    .leftJoin("teams as t", "t.id", "s.team_id")
    .leftJoin("bots as b", "b.id", "s.bot_id")
    .leftJoin("tournaments as c", db.raw("s.context = 'official:' || c.id::text"))
    .where((q) =>
      // Borrado el equipo, su memoria oficial es de la cuenta que la paga.
      q.whereRaw("(s.team_id IS NULL OR s.context NOT LIKE 'official:%') AND s.owner_id = ?", [userId]).orWhereRaw(
        `s.team_id IS NOT NULL AND s.context LIKE 'official:%'
             AND (t.captain_id = ? OR EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = s.team_id AND m.user_id = ?))`,
        [userId, userId],
      ),
    )
    .select(
      "s.*",
      db.raw("COALESCE(t.name, s.team_label) AS team_name"),
      "t.captain_id",
      "b.name as bot_name",
      "c.id as tournament_id",
      "c.name as tournament_name",
      "c.state as tournament_state",
    );
}

const canManage = (s: Row, userId: string) =>
  s.team_id !== null && isOfficial(s) ? s.captain_id === userId : s.owner_id === userId;

/** Política que manda en un espacio: la del torneo, o la de las prácticas para prácticas y ramas. */
async function policyOf(db: Db, s: Row): Promise<MemoryPolicy> {
  if (!isOfficial(s)) return (await getSettings(db)).practice;
  // Borrado el torneo queda lo que dijo sobre sacar los datos.
  if (s.tournament_id === null) return { ...MEMORY_OFF, allowExport: s.allow_export };
  const row = await db("memory_tournament_policies").where({ tournament_id: s.tournament_id }).first("policy");
  return row?.policy ?? MEMORY_OFF;
}

const spaceToJson = (s: Row, userId: string) => ({
  id: s.id,
  scope: s.scope,
  kind: s.context.split(":")[0],
  botId: s.bot_id,
  botName: s.bot_name,
  version: s.bot_version,
  teamId: s.team_id,
  teamName: s.team_name,
  tournamentId: s.tournament_id,
  tournamentName: s.tournament_name,
  name: s.name,
  inPractice: s.in_practice,
  canManage: canManage(s, userId),
  createdAt: s.created_at.toISOString(),
});

export async function listSpaces(db: Db, actor: MemoryActor, query: Row) {
  const limit = parseLimit(query.limit);
  const cursor = decodeCursor(query.cursor as string | undefined, ["uuid"]);
  const q = visibleSpaces(db, actor.userId)
    .select(db.raw(cursorTsSql("s.created_at")))
    .orderBy([
      { column: "s.created_at", order: "desc" },
      { column: "s.id", order: "desc" },
    ])
    .limit(limit + 1);
  const rows: Row[] = await runCursorQuery(applyCursor(q, cursor, "s.created_at", ["s.id"]), cursor);
  const spaces = rows.slice(0, limit);
  const totals: Row[] = await db("memory_snapshots")
    .whereIn(
      "space_id",
      spaces.map((s) => s.id),
    )
    .groupBy("space_id")
    .select(
      "space_id",
      db.raw("count(*)::int AS snapshots, sum(bytes + ops_bytes)::bigint AS bytes, max(created_at) AS last_at"),
    );
  const byId = new Map(totals.map((t) => [t.space_id, t]));
  const used = await usedBytes(db, actor.userId);
  const settings = await getSettings(db);
  return {
    items: spaces.map((s) => {
      const t = byId.get(s.id);
      return {
        ...spaceToJson(s, actor.userId),
        snapshots: t?.snapshots ?? 0,
        bytes: Number(t?.bytes ?? 0),
        lastSavedAt: t?.last_at?.toISOString() ?? null,
      };
    }),
    nextCursor: rows.length > limit ? encodeCursor(spaces.at(-1)!, [spaces.at(-1)!.id]) : undefined,
    usedBytes: used.total,
    journalBytes: used.journal,
    maxBytes: settings.accountMaxBytes,
    practiceEnabled: settings.practice.enabled,
  };
}

const snapshotToJson = (n: Row) => ({
  id: n.id,
  n: n.n,
  parentId: n.parent_id,
  kind: n.kind,
  memorySchema: n.memory_schema,
  bytes: n.bytes,
  countedBytes: n.bytes + n.ops_bytes,
  storedBytes: n.stored_bytes,
  sha256: n.sha256,
  environment: n.environment,
  battleId: n.battle_id,
  protected: n.protected,
  note: n.note,
  createdAt: n.created_at.toISOString(),
});
const SNAPSHOT_COLUMNS = [
  "id",
  "space_id",
  "n",
  "parent_id",
  "kind",
  "memory_schema",
  "bytes",
  "ops_bytes",
  "stored_bytes",
  "sha256",
  "environment",
  "battle_id",
  "protected",
  "note",
  "created_at",
];

async function spaceOr404(db: Db, actor: MemoryActor, spaceId: string): Promise<Row> {
  const s = UUID_RE.test(spaceId) ? await visibleSpaces(db, actor.userId).where("s.id", spaceId).first() : null;
  if (!s) throw missing();
  return s;
}

/** El historial va por páginas, de la más nueva a la más antigua. `before`: el número de la última que ya se tiene. */
export async function getSpace(db: Db, actor: MemoryActor, spaceId: string, query: Row = {}) {
  const s = await spaceOr404(db, actor, spaceId);
  const policy = await policyOf(db, s);
  const limit = parseLimit(query.limit);
  const before = query.before === undefined ? 2147483647 : Number(query.before);
  if (!Number.isInteger(before) || before < 1 || before > 2147483647)
    throw badRequest("before: un número de instantánea");
  const rows: Row[] = await db("memory_snapshots")
    .where({ space_id: s.id })
    .andWhere("n", "<", before)
    .orderBy("n", "desc")
    .limit(limit + 1)
    .select(...SNAPSHOT_COLUMNS);
  const snapshots = rows.slice(0, limit);
  const [{ count }] = await db("memory_snapshots").where({ space_id: s.id }).count();
  return {
    ...spaceToJson(s, actor.userId),
    canExport: policy.allowExport,
    keepSnapshots: policy.keepSnapshots,
    snapshotCount: Number(count),
    snapshots: snapshots.map(snapshotToJson),
    nextBefore: rows.length > limit ? snapshots.at(-1)!.n : undefined,
  };
}

/** Instantánea con sus datos, comprobada contra su huella. Exige poder sacar los datos del espacio. */
async function openSnapshot(db: Db, actor: MemoryActor, snapshotId: string) {
  const snap = UUID_RE.test(snapshotId) ? await db("memory_snapshots").where({ id: snapshotId }).first() : null;
  if (!snap) throw missing();
  const space = await spaceOr404(db, actor, snap.space_id);
  if (!(await policyOf(db, space)).allowExport) {
    throw forbidden("En esta competición no se pueden ver ni sacar los datos de la memoria");
  }
  const json = openStored(snap);
  if (json === null) {
    throw conflict(
      "memory_damaged",
      `La instantánea n.º ${snap.n} está dañada y no se puede usar. Las batallas parten de la anterior. Puedes borrarla`,
    );
  }
  return {
    snap,
    space,
    data: JSON.parse(json) as MemoryData,
    environment: (snap.environment ?? UNKNOWN_ENVIRONMENT) as MemoryEnvironment,
  };
}

export async function exportSnapshot(db: Db, actor: MemoryActor, snapshotId: string): Promise<MemoryExchange> {
  const { snap, space, data, environment } = await openSnapshot(db, actor, snapshotId);
  return buildExchange({
    exportedAt: new Date().toISOString(),
    space: { scope: space.scope, subjectId: space.subject_id },
    bot: space.bot_id ? { botId: space.bot_id, version: space.bot_version } : null,
    memorySchema: snap.memory_schema,
    environment,
    data,
  });
}

export async function compareSnapshots(db: Db, actor: MemoryActor, a: unknown, b: unknown) {
  const left = await openSnapshot(db, actor, uuid(a, "a"));
  const right = await openSnapshot(db, actor, uuid(b, "b"));
  const diff = diffData(left.data, right.data);
  const preview = (d: MemoryData, k: string) => {
    if (!Object.hasOwn(d, k)) return null;
    const s = canonicalHashInput(d[k]);
    return s.length > PREVIEW_CHARS ? `${s.slice(0, PREVIEW_CHARS)}…` : s;
  };
  const keys = [...diff.added, ...diff.removed, ...diff.changed].sort();
  return {
    a: snapshotToJson(left.snap),
    b: snapshotToJson(right.snap),
    sameSchema: left.snap.memory_schema === right.snap.memory_schema,
    environmentDifferences: environmentDifferences(left.environment, right.environment),
    equalKeys: diff.same,
    differentKeys: keys.length,
    changes: keys.slice(0, MAX_COMPARED_KEYS).map((key) => ({
      key,
      a: preview(left.data, key),
      b: preview(right.data, key),
    })),
  };
}

// ─────────────────────────────────────── Copiar, restaurar e importar ───────────────────────────────────────

interface NewSnapshot {
  kind: "copy" | "import";
  data: CheckedData;
  schema: string;
  environment: MemoryEnvironment;
  parentId: string | null;
}

/** Guarda a mano en un espacio que ya existe, con los mismos topes que una batalla. El cerrojo lo trae quien llama. */
async function addSnapshot(trx: Db, actor: MemoryActor, space: Row, policy: MemoryPolicy, s: NewSnapshot) {
  const [{ count }] = await trx("memory_snapshots").where({ space_id: space.id }).count();
  if (Number(count) >= policy.keepSnapshots) {
    throw memoryError("memory_quota_exceeded", "Este espacio ya tiene todas las instantáneas que admite. Borra alguna");
  }
  if (!(await fitsAccount(trx, space.owner_id, s.data.bytes))) {
    throw memoryError("memory_quota_exceeded", "No te queda espacio de memoria. Borra lo que no necesites");
  }
  const id = await insertSnapshot(trx, space.id, space.last_n + 1, s.data, {
    kind: s.kind,
    memory_schema: s.schema,
    environment: JSON.stringify(s.environment),
    parent_id: s.parentId,
    created_by: actor.userId,
  });
  await trx("memory_spaces")
    .where({ id: space.id })
    .update({ last_n: space.last_n + 1 });
  return id;
}

interface Subject {
  scope: "bot_version" | "team";
  subject_id: string;
  bot_id: string | null;
  bot_version: number | null;
  team_id: string | null;
}

async function ownBotVersion(db: Db, actor: MemoryActor, botId: string, version: unknown): Promise<Subject> {
  const bot = await db("bots").where({ id: botId, owner_id: actor.userId }).first("id");
  const v =
    bot && Number.isInteger(version) && (version as number) <= 2147483647
      ? await db("bot_versions").where({ bot_id: botId, version }).first("version")
      : null;
  if (!v) throw notFound("Ese bot no es tuyo o no tiene esa versión");
  return {
    scope: "bot_version",
    subject_id: versionSubject({ botId, version: v.version }),
    bot_id: botId,
    bot_version: v.version,
    team_id: null,
  };
}

async function myTeam(db: Db, actor: MemoryActor, teamId: string): Promise<Subject & { captain_id: string }> {
  const t = await db("teams").where({ id: teamId }).first("id", "captain_id");
  const member = t && (await db("team_members").where({ team_id: teamId, user_id: actor.userId }).first("user_id"));
  if (!t || (!member && t.captain_id !== actor.userId)) throw notFound("Ese equipo ya no existe o no eres miembro");
  return {
    scope: "team",
    subject_id: t.id,
    bot_id: null,
    bot_version: null,
    team_id: t.id,
    captain_id: t.captain_id,
  };
}

async function createBranch(trx: Db, actor: MemoryActor, subject: Subject, name: string, s: NewSnapshot) {
  const { practice } = await getSettings(trx);
  if (!practice.enabled) throw memoryError("memory_disabled", "La memoria está apagada en las prácticas");
  await lockMemoryOwners(trx, [actor.userId]);
  const [{ count }] = await trx("memory_spaces")
    .where({ owner_id: actor.userId })
    .andWhereLike("context", "branch:%")
    .count();
  if (Number(count) >= MEMORY_LIMITS.maxBranches) {
    throw memoryError(
      "memory_quota_exceeded",
      `Ya tienes ${MEMORY_LIMITS.maxBranches} ramas, que es el máximo. Borra alguna`,
    );
  }
  const { scope, subject_id, bot_id, bot_version, team_id } = subject;
  const [space] = await trx("memory_spaces")
    .insert({
      scope,
      subject_id,
      bot_id,
      bot_version,
      team_id,
      context: `branch:${randomUUID()}`,
      owner_id: actor.userId,
      name,
    })
    .returning("*");
  await addSnapshot(trx, actor, space, practice, s);
  return space.id as string;
}

/** Copia una instantánea a una rama nueva. El original no cambia. `version`: para otra versión del mismo bot. */
export async function branchSnapshot(db: Knex, actor: MemoryActor, snapshotId: string, body: Row) {
  const name = label(body?.name, "El nombre de la rama", 64);
  const id = await db.transaction(async (trx) => {
    const { snap, space, data, environment } = await openSnapshot(trx, actor, snapshotId);
    const subject =
      space.scope === "team"
        ? await myTeam(trx, actor, space.team_id)
        : await ownBotVersion(trx, actor, space.bot_id, body.version ?? space.bot_version);
    const { maxBytes } = (await getSettings(trx)).practice;
    return createBranch(trx, actor, subject, name, {
      kind: "copy",
      data: checked(() => checkData(data, maxBytes)),
      schema: snap.memory_schema,
      environment,
      parentId: snap.id,
    });
  });
  return getSpace(db, actor, id);
}

/**
 * Importa un fichero a una rama nueva o, antes de que empiece, a un torneo en el que el bot o el equipo está inscrito.
 * El fichero son datos: se valida entero y no se ejecuta nada.
 */
export async function importMemory(db: Knex, actor: MemoryActor, body: Row) {
  const id = await db.transaction(async (trx) => {
    const { exchange, checked: data } = checked(() => parseExchange(body?.file, MEMORY_LIMITS.maxBytes));
    const team = exchange.space.scope === "team";
    const subject = team
      ? await myTeam(trx, actor, uuid(body.teamId, "teamId"))
      : await ownBotVersion(trx, actor, uuid(body.botId, "botId"), body.version);
    const snapshot: NewSnapshot = {
      kind: "import",
      data,
      schema: exchange.memorySchema,
      environment: exchange.environment,
      parentId: null,
    };
    let spaceId: string;
    if (body.tournamentId === undefined) {
      const { practice } = await getSettings(trx);
      assertImport(practice, data);
      spaceId = await createBranch(trx, actor, subject, label(body.name, "El nombre de la rama", 64), snapshot);
    } else {
      spaceId = await importOfficial(trx, actor, subject, uuid(body.tournamentId, "tournamentId"), snapshot);
    }
    await audit(trx, {
      actorId: actor.userId,
      action: "memory.imported",
      target: `memory:${spaceId}`,
      detail: { sha256: exchange.sha256, bytes: data.bytes, tournamentId: body.tournamentId ?? null },
      correlationId: actor.correlationId,
    });
    return spaceId;
  });
  return getSpace(db, actor, id);
}

function assertImport(policy: MemoryPolicy, data: CheckedData): void {
  if (!policy.enabled) throw memoryError("memory_disabled", "La memoria está apagada aquí");
  if (!policy.allowImport) throw forbidden("Aquí no se puede importar memoria");
  if (data.bytes > policy.maxBytes) {
    throw memoryError(
      "memory_quota_exceeded",
      `La memoria ocupa ${data.bytes} bytes y el máximo es ${policy.maxBytes}`,
    );
  }
}

async function importOfficial(
  trx: Db,
  actor: MemoryActor,
  subject: Subject & { captain_id?: string },
  tournamentId: string,
  snapshot: NewSnapshot,
): Promise<string> {
  await tournamentOr404(trx, tournamentId);
  // Mismo cerrojo que el cierre de inscripciones: no se cuela una importación con el torneo ya en marcha.
  const t = await trx("tournaments").where({ id: tournamentId }).forUpdate().first();
  const row = await trx("memory_tournament_policies").where({ tournament_id: t.id }).first("policy");
  const policy: MemoryPolicy = row?.policy ?? MEMORY_OFF;
  assertImport(policy, snapshot.data);
  if (t.state !== "open") {
    throw memoryError("rules_frozen", "Sólo se puede importar memoria con las inscripciones abiertas");
  }
  if (subject.scope === "team") {
    if (subject.captain_id !== actor.userId) throw forbidden("Sólo el capitán importa la memoria del equipo");
    if (t.format !== "teams") throw memoryError("memory_incompatible", "Este torneo no tiene memoria de equipo");
  }
  const entered =
    subject.scope === "team"
      ? await trx("entries").where({ tournament_id: t.id, team_id: subject.team_id }).first("id")
      : await trx("entries")
          .where({ tournament_id: t.id, bot_id: subject.bot_id, version: subject.bot_version })
          .first("id");
  if (!entered)
    throw memoryError("memory_incompatible", "Inscribe antes esa versión del bot o ese equipo en el torneo");
  await lockMemoryOwners(trx, [actor.userId]);
  const { scope, subject_id, bot_id, bot_version, team_id } = subject;
  const where = { scope, subject_id, context: `official:${t.id}` };
  await trx("memory_spaces")
    .insert({ ...where, bot_id, bot_version, team_id, owner_id: actor.userId, allow_export: policy.allowExport })
    .onConflict(["scope", "subject_id", "context"])
    .merge({ owner_id: actor.userId }); // si el equipo cambió de capitán, la cuota pasa al de ahora
  const space = await trx("memory_spaces").where(where).forUpdate().first();
  await addSnapshot(trx, actor, space, policy, snapshot);
  return space.id;
}

// ─────────────────────────────────── Elegir, proteger y borrar ───────────────────────────────────

/** Espacio que esta persona gestiona, con la cuenta y el espacio bloqueados hasta el final de la transacción. */
async function managedSpace(trx: Db, actor: MemoryActor, spaceId: string): Promise<Row> {
  const seen = await spaceOr404(trx, actor, spaceId);
  if (!canManage(seen, actor.userId)) throw forbidden("Sólo el capitán gestiona la memoria del equipo");
  await lockMemoryOwners(trx, [seen.owner_id]);
  await trx("memory_spaces").where({ id: spaceId }).forUpdate().first("id");
  return spaceOr404(trx, actor, spaceId);
}

/** Las prácticas de su dueño usan esta rama (o dejan de usarla). Las que ya están en la cola no cambian. */
export async function useBranch(db: Knex, actor: MemoryActor, spaceId: string, active: unknown) {
  if (typeof active !== "boolean") throw badRequest("active: verdadero o falso");
  await db.transaction(async (trx) => {
    const s = await managedSpace(trx, actor, spaceId);
    if (!isBranch(s)) throw memoryError("memory_incompatible", "Sólo se puede elegir una rama de pruebas");
    await trx("memory_spaces")
      .where({ owner_id: actor.userId, scope: s.scope, subject_id: s.subject_id, in_practice: true })
      .update({ in_practice: false });
    if (active) await trx("memory_spaces").where({ id: s.id }).update({ in_practice: true });
  });
  return getSpace(db, actor, spaceId);
}

async function managedSnapshot(trx: Db, actor: MemoryActor, snapshotId: string) {
  const ref = UUID_RE.test(snapshotId)
    ? await trx("memory_snapshots").where({ id: snapshotId }).first("space_id")
    : null;
  if (!ref) throw missing();
  const space = await managedSpace(trx, actor, ref.space_id);
  const snap = await trx("memory_snapshots")
    .where({ id: snapshotId })
    .first(...SNAPSHOT_COLUMNS);
  if (!snap) throw missing();
  return { space, snap };
}

export async function updateSnapshot(db: Knex, actor: MemoryActor, snapshotId: string, body: Row) {
  const change: Row = {};
  if (body?.protected !== undefined) {
    if (typeof body.protected !== "boolean") throw badRequest("protected: verdadero o falso");
    change.protected = body.protected;
  }
  if (body?.note !== undefined) change.note = body.note === null ? null : label(body.note, "La nota", 200);
  if (Object.keys(change).length === 0) throw badRequest("Indica qué quieres cambiar: protected o note");
  return db.transaction(async (trx) => {
    const { snap } = await managedSnapshot(trx, actor, snapshotId);
    await trx("memory_snapshots").where({ id: snap.id }).update(change);
    return snapshotToJson({ ...snap, ...change });
  });
}

async function assertNotInUse(trx: Db, space: Row): Promise<void> {
  // Una batalla que empezó antes de que existiera el espacio no lo tiene apuntado, pero guardará en él.
  const writer =
    space.scope === "team" ? { teamId: space.subject_id } : { botId: space.bot_id, version: space.bot_version };
  const live = await trx("memory_battles as m")
    .join("battles as b", "b.id", "m.battle_id")
    .whereIn("b.status", ["scheduled", "running"])
    .whereRaw("(m.spaces @> ARRAY[?]::uuid[] OR (m.context = ? AND m.bots @> ?::jsonb))", [
      space.id,
      space.context,
      JSON.stringify([writer]),
    ])
    .first("b.id");
  if (live) throw memoryError("memory_protected", "Hay una batalla pendiente que usa esta memoria. Espera a que acabe");
}
/** Un torneo borrado ya no se juega. */
const tournamentLive = (s: Row) => s.tournament_id !== null && !["finished", "cancelled"].includes(s.tournament_state);

export async function deleteSnapshot(db: Knex, actor: MemoryActor, snapshotId: string): Promise<void> {
  await db.transaction(async (trx) => {
    const { space, snap } = await managedSnapshot(trx, actor, snapshotId);
    if (snap.protected) throw memoryError("memory_protected", "Está protegida. Quítale antes la protección");
    await assertNotInUse(trx, space);
    const head = await trx("memory_snapshots").where({ space_id: space.id }).max("n as n").first();
    if (tournamentLive(space) && head!.n === snap.n) {
      throw memoryError("memory_protected", "Es la memoria con la que se juega el torneo, que aún no ha terminado");
    }
    await trx("memory_snapshots").where({ id: snap.id }).delete();
    await auditDelete(trx, actor, space, { snapshot: snap.id, bytes: snap.bytes });
  });
}

export async function deleteSpace(db: Knex, actor: MemoryActor, spaceId: string): Promise<void> {
  await db.transaction(async (trx) => {
    const space = await managedSpace(trx, actor, spaceId);
    const kept = await trx("memory_snapshots").where({ space_id: space.id, protected: true }).first("id");
    if (kept) throw memoryError("memory_protected", "Tiene instantáneas protegidas. Quítales antes la protección");
    await assertNotInUse(trx, space);
    if (tournamentLive(space)) {
      throw memoryError("memory_protected", "Es la memoria con la que se juega el torneo, que aún no ha terminado");
    }
    await trx("memory_spaces").where({ id: space.id }).delete();
    await auditDelete(trx, actor, space, {});
  });
}

const auditDelete = (trx: Db, actor: MemoryActor, space: Row, detail: Row) =>
  audit(trx, {
    actorId: actor.userId,
    action: "memory.deleted",
    target: `memory:${space.id}`,
    detail: { scope: space.scope, subject: space.subject_id, context: space.context, ...detail },
    correlationId: actor.correlationId,
  });

/**
 * Borra las líneas que escribieron mis bots, que cuentan para la cuota. Queda qué pasó en cada batalla, sin las líneas.
 */
export async function clearJournal(db: Knex, actor: MemoryActor): Promise<void> {
  await db.transaction(async (trx) => {
    await lockMemoryOwners(trx, [actor.userId]);
    const cleared = await trx("memory_journal")
      .where({ owner_id: actor.userId })
      .andWhere("bytes", ">", 0)
      .update({ lines: "[]", bytes: 0 });
    await audit(trx, {
      actorId: actor.userId,
      action: "memory.journal_cleared",
      target: `user:${actor.userId}`,
      detail: { battles: cleared },
      correlationId: actor.correlationId,
    });
  });
}
