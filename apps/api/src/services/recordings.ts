/**
 * MB-045, MB-046 · Grabaciones MP4 del modo «Sólo grabar» (docs/adr/ADR-041-gestion-de-grabaciones.md).
 *
 * Quién hace qué:
 *  - el STREAMER es el único que escribe y borra en la carpeta;
 *  - la API la lee del volumen de replays, que ya tenía montado en sólo lectura: por eso lista, mide y sirve los vídeos
 *    también con el streamer parado;
 *  - la base guarda el identificador público, lo que se sabe de cada vídeo y si está protegido. Se pone al día al
 *    listar; si no se puede leer la carpeta, se enseña lo último que se supo.
 *
 * Proteger, borrar y limpiar se turnan con un cerrojo de la base: quien protege una grabación la protege antes de que
 * empiece un borrado o después de que termine, nunca en medio.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, statfs, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { Knex } from "knex";
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { ApiError, conflict, notFound } from "../errors.js";
import { isUuid } from "../params.js";
import { applyCursor, cursorTsSql, decodeCursor, encodeCursor, runCursorQuery } from "../serialize.js";
import { probeMp4, type Mp4Info } from "./mp4-probe.js";
import { StreamerUnavailable, type StreamerCallResult, type StreamerClient } from "./streamer-client.js";
import { battleLabel } from "./streaming.js";

/** El nombre exacto que pone ffmpeg.ts en el streamer. Nada que no se llame así existe para esta pantalla. */
export const RECORDING_NAME = /^broadcast-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.mp4$/;
export const RECORDING_STATUSES = ["recording", "complete", "incomplete", "unknown"] as const;
export type RecordingStatus = (typeof RECORDING_STATUSES)[number];
export const MAX_DELETE = 100;

/** Sin noticias del streamer, un fichero que cambió hace menos de esto puede estar escribiéndose todavía. */
const SETTLE_MS = 60_000;
/** Cuánto espera el LISTADO al streamer: con él parado, la pantalla no se queda colgada. */
const VIEW_TIMEOUT_MS = 3_000;
/** Plazo de una orden de borrado, menor que el del cliente (10 s): pasado, el streamer no borra nada más. */
const ORDER_TTL_MS = 8_000;

export function recordingsDirFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.RECORDINGS_DIR) return env.RECORDINGS_DIR;
  return env.REPLAYS_DIR ? join(env.REPLAYS_DIR, "video") : null;
}

/** Instante en que empezó, según su nombre; null si no es un nombre de grabación o la fecha no existe. */
export function startedAtOf(name: string): Date | null {
  const m = RECORDING_NAME.exec(name);
  if (!m) return null;
  const iso = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
  const d = new Date(iso);
  return !Number.isNaN(d.getTime()) && d.toISOString() === iso ? d : null;
}

// ------------------------------------------------------------------ lo que hay en disco

interface Disk {
  totalBytes: number;
  freeBytes: number;
}
interface FileFacts {
  sizeBytes: number;
  modifiedAt: Date;
}

/** La carpeta leída por la API; null = no se puede leer. `known`: consta alguna grabación que debería estar en ella. */
async function readFolder(
  dir: string | null,
  known: boolean,
): Promise<{ files: Map<string, FileFacts>; disk: Disk | null } | null> {
  if (!dir) return null;
  try {
    if (!(await lstat(dir)).isDirectory()) return null;
    const files = new Map<string, FileFacts>();
    for (const name of await readdir(dir)) {
      if (!startedAtOf(name)) continue;
      const st = await lstat(join(dir, name)).catch(() => null);
      if (st?.isFile()) files.set(name, { sizeBytes: st.size, modifiedAt: st.mtime });
    }
    const s = await statfs(dir).catch(() => null);
    return { files, disk: s && { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize } };
  } catch (e) {
    // El streamer la crea con la primera grabación. Si ya se conocía alguna, que falte es un problema del volumen.
    return (e as NodeJS.ErrnoException).code === "ENOENT" && !known ? { files: new Map(), disk: null } : null;
  }
}

const unavailableFolder = () =>
  new ApiError(503, "recordings_unavailable", "El servidor no puede leer ahora la carpeta de grabaciones");
const goneFile = () => notFound("El vídeo ya no está en el servidor");

/** Abre una grabación sin seguir enlaces y comprueba que es un fichero regular. */
async function openFile(dir: string | null, name: string): Promise<{ fh: FileHandle; size: number; mtimeMs: number }> {
  if (!startedAtOf(name)) throw goneFile();
  if (!dir || !(await lstat(dir).catch(() => null))?.isDirectory()) throw unavailableFolder();
  let fh: FileHandle;
  try {
    fh = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw code === "ENOENT" || code === "ELOOP" ? goneFile() : unavailableFolder();
  }
  const st = await fh.stat().catch(() => null);
  if (!st?.isFile()) {
    await fh.close();
    throw goneFile();
  }
  return { fh, size: st.size, mtimeMs: st.mtimeMs };
}

async function probe(dir: string, name: string): Promise<Mp4Info | null> {
  const f = await openFile(dir, name).catch(() => null);
  if (!f) return null;
  try {
    return await probeMp4(f.fh, f.size);
  } catch {
    return null;
  } finally {
    await f.fh.close();
  }
}

// ------------------------------------------------------------------ lo que dice el streamer

interface StreamerFile {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  inProgress: boolean;
  sessionId?: string | null;
}
interface StreamerView {
  files: StreamerFile[];
  features: string[];
  disk: Disk | null;
}

/** Llamada que no puede colgar la pantalla: `null` si el streamer no contesta pronto. */
async function quickCall<T>(streamer: StreamerClient, method: "GET" | "POST", path: string, body?: object) {
  if (!streamer.configured) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      streamer.call<T>(method, path, body as Record<string, unknown> | undefined),
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), VIEW_TIMEOUT_MS))),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function streamerView(streamer: StreamerClient): Promise<StreamerView | null> {
  const r = await quickCall<Partial<StreamerView>>(streamer, "GET", "/recordings");
  if (!r?.ok) return null;
  return {
    files: Array.isArray(r.body.files) ? r.body.files : [],
    features: Array.isArray(r.body.features) ? r.body.features : [],
    disk: r.body.disk ?? null,
  };
}

// ------------------------------------------------------------------ puesta al día

export interface RecordingsDeps {
  streamer: StreamerClient;
  /** Carpeta de los MP4 vista desde la API; null = no la tiene montada. */
  dir: string | null;
  now?: () => number;
}

export interface SyncResult {
  streamerReachable: boolean;
  /** La API lee la carpeta: sin esto no se puede ver ni descargar, y la lista es la última que se supo. */
  folderReadable: boolean;
  disk: Disk | null;
}

/** Pone al día la tabla con lo que hay en la carpeta y lo que dice el streamer. */
export async function syncRecordings(db: Db, deps: RecordingsDeps): Promise<SyncResult> {
  const now = (deps.now ?? Date.now)();
  // El ORDEN importa. Las filas se leen antes que la carpeta: si una fila ya consta borrada, su fichero se borró antes y
  // no puede salir en la carpeta. Y el streamer antes que la carpeta: lo que empiece entretanto sale «sin confirmar».
  const rows = new Map<string, any>((await db("streaming_recordings").select()).map((r: any) => [r.file_name, r]));
  const view = await streamerView(deps.streamer);
  const folder = await readFolder(
    deps.dir,
    [...rows.values()].some((r) => !r.deleted_at),
  );
  const reported = new Map((view?.files ?? []).map((f) => [f.name, f]));

  const present = new Map<string, FileFacts>(folder?.files);
  if (!folder) {
    for (const f of reported.values()) {
      present.set(f.name, { sizeBytes: f.sizeBytes, modifiedAt: new Date(f.modifiedAt) });
    }
  }

  for (const [name, facts] of present) {
    const startedAt = startedAtOf(name);
    if (!startedAt) continue;
    const row = rows.get(name);
    const said = reported.get(name);
    const same =
      row !== undefined &&
      Number(row.size_bytes) === facts.sizeBytes &&
      new Date(row.modified_at).getTime() === facts.modifiedAt.getTime();
    const patch: Record<string, unknown> = {};
    if (!same) Object.assign(patch, { size_bytes: facts.sizeBytes, modified_at: facts.modifiedAt });
    if (row?.deleted_at) Object.assign(patch, { deleted_at: null, delete_reason: null });

    if (said?.inProgress) {
      if (row?.status !== "recording") patch.status = "recording";
    } else if (!same || (row.status !== "complete" && row.status !== "incomplete")) {
      const maybeOpen = said === undefined && now - facts.modifiedAt.getTime() < SETTLE_MS;
      const info = folder && !maybeOpen ? await probe(deps.dir!, name) : null;
      const status: RecordingStatus = info ? (info.complete ? "complete" : "incomplete") : "unknown";
      if (!same || status !== row.status) {
        Object.assign(patch, {
          status,
          duration_ms: info?.durationMs ?? null,
          width: info?.width ?? null,
          height: info?.height ?? null,
        });
      }
    }
    if (!row) {
      await db("streaming_recordings")
        .insert({ file_name: name, started_at: startedAt, ...patch })
        .onConflict("file_name")
        .ignore();
    } else if (Object.keys(patch).length > 0) {
      await db("streaming_recordings").where({ id: row.id }).update(patch);
    }
    if (said?.sessionId && isUuid(said.sessionId) && !row?.session_id) {
      await db("streaming_recordings")
        .where({ file_name: name })
        .whereNull("session_id")
        .update({ session_id: said.sessionId });
    }
  }

  if (folder) {
    const gone = [...rows.values()].filter((r) => !r.deleted_at && !folder.files.has(r.file_name)).map((r) => r.id);
    if (gone.length > 0) {
      await db("streaming_recordings")
        .whereIn("id", gone)
        .whereNull("deleted_at")
        .update({ deleted_at: db.fn.now(), delete_reason: "missing" });
    }
  } else if (!view) {
    // Ni carpeta ni streamer: de lo que se estaba grabando ya no se sabe nada.
    await db("streaming_recordings").where({ status: "recording" }).update({ status: "unknown" });
  }
  await linkSessions(db);
  return {
    streamerReachable: view !== null,
    folderReadable: folder !== null,
    disk: folder?.disk ?? view?.disk ?? null,
  };
}

/**
 * La sesión que estaba emitiendo cuando empezó la grabación, sólo si fue UNA. Vale para las antiguas, de las que el
 * streamer no dice nada. Si no hubo ninguna, o hubo varias, queda sin sesión: «no se sabe».
 */
async function linkSessions(db: Db): Promise<void> {
  await db.raw(`
    UPDATE streaming_recordings r SET session_id = m.session_id
      FROM (SELECT x.id, min(s.id::text)::uuid AS session_id
              FROM streaming_recordings x
              JOIN streaming_sessions s ON s.started_at <= x.started_at
               AND (s.stopped_at >= x.started_at OR (s.stopped_at IS NULL AND s.state = 'active'))
             WHERE x.session_id IS NULL
             GROUP BY x.id HAVING count(*) = 1) m
     WHERE r.id = m.id AND r.session_id IS NULL`);
}

// ------------------------------------------------------------------ listado

const END_SQL = `COALESCE(r.started_at + r.duration_ms * interval '1 millisecond', r.modified_at)`;
/** Retardo del directo de una batalla: el de `resolveTarget` (streaming.ts). La final de un torneo va sin él. */
const DELAY_SQL = `(CASE WHEN b.spectator_mode <> 'visible'
    AND jsonb_typeof(b.rules #> '{engineRuleset,spectator,delaySeconds}') = 'number'
  THEN (b.rules #>> '{engineRuleset,spectator,delaySeconds}')::float8 ELSE 0 END * interval '1 second')`;
/**
 * Batallas que salen en una grabación: la elegida, o las del torneo elegido, si se EMITIERON mientras se grababa. Haber
 * elegido una batalla no basta: pudo jugarse antes o después.
 */
const CONTAINS_SQL = `((s.target_kind = 'battle' AND b.id = s.target_id)
    OR (s.target_kind = 'tournament' AND b.tournament_id = s.target_id))
  AND b.started_at + ${DELAY_SQL} < ${END_SQL}
  AND ((b.status = 'finished' AND b.finished_at + ${DELAY_SQL} > r.started_at) OR b.status = 'running')`;

export interface RecordingFilters {
  q?: string;
  status?: RecordingStatus;
  protected?: boolean;
  /** Qué se eligió grabar; `unknown` = no se sabe. */
  content?: "battle" | "tournament" | "unknown";
  from?: Date;
  to?: Date;
}

function filtered(db: Db, f: RecordingFilters): Knex.QueryBuilder {
  const q = db("streaming_recordings as r")
    .leftJoin("streaming_sessions as s", "s.id", "r.session_id")
    .whereNull("r.deleted_at");
  if (f.status) q.where("r.status", f.status);
  if (f.protected !== undefined) q.where("r.protected", f.protected);
  if (f.content === "unknown") q.whereNull("s.target_kind");
  else if (f.content) q.where("s.target_kind", f.content);
  if (f.from) q.where("r.started_at", ">=", f.from);
  if (f.to) q.where("r.started_at", "<=", f.to);
  if (f.q) {
    const has = (col: string) => `position(lower(?) in lower(${col})) > 0`;
    const sql = `(${has("r.file_name")} OR ${has("CAST(r.session_id AS text)")} OR ${has("CAST(s.target_id AS text)")}
        OR EXISTS (SELECT 1 FROM tournaments t
                    WHERE s.target_kind = 'tournament' AND t.id = s.target_id AND ${has("t.name")})
        OR EXISTS (SELECT 1 FROM battles b LEFT JOIN tournaments t ON t.id = b.tournament_id
                     LEFT JOIN participants p ON p.battle_id = b.id LEFT JOIN bots bo ON bo.id = p.bot_id
                    WHERE (${CONTAINS_SQL})
                      AND (${has("CAST(b.id AS text)")} OR ${has("t.name")} OR ${has("bo.name")})))`;
    q.whereRaw(sql, Array(sql.split("?").length - 1).fill(f.q));
  }
  return q;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** Nombre y datos de las batallas que contiene cada grabación. */
async function battlesOf(db: Db, ids: string[]) {
  const battles = new Map<string, { id: string; label: string; status: string; startedAt: string | null }[]>();
  const tournaments = new Map<string, { id: string; name: string }>();
  if (ids.length === 0) return { battles, tournaments };
  const rows: any[] = await db("streaming_recordings as r")
    .join("streaming_sessions as s", "s.id", "r.session_id")
    .joinRaw(`JOIN battles b ON (${CONTAINS_SQL})`)
    .leftJoin("tournaments as t", "t.id", "b.tournament_id")
    .whereIn("r.id", ids)
    .orderBy(["b.started_at", "b.id"])
    .select("r.id as rid", "b.id", "b.status", "b.started_at", "t.id as tid", "t.name as tname");
  const parts: any[] = await db("participants")
    .leftJoin("bots", "bots.id", "participants.bot_id")
    .whereIn("participants.battle_id", [...new Set(rows.map((r) => r.id))])
    .orderBy(["participants.team", "bots.name"])
    .select("participants.battle_id", "participants.team", "bots.name");
  for (const r of rows) {
    const who = parts.filter((p) => p.battle_id === r.id).map((p) => ({ team: p.team, botName: p.name }));
    const list = battles.get(r.rid) ?? [];
    list.push({ id: r.id, label: battleLabel(who), status: r.status, startedAt: iso(r.started_at) });
    battles.set(r.rid, list);
    if (r.tid) tournaments.set(r.rid, { id: r.tid, name: r.tname });
  }
  return { battles, tournaments };
}

export async function listRecordings(
  db: Db,
  deps: RecordingsDeps,
  o: { filters: RecordingFilters; limit: number; cursor?: string },
) {
  const cursor = decodeCursor(o.cursor);
  const sync = await syncRecordings(db, deps);
  const page = filtered(db, o.filters)
    .joinRaw("LEFT JOIN tournaments tt ON s.target_kind = 'tournament' AND tt.id = s.target_id")
    .select(
      "r.*",
      "s.id as s_id",
      "s.mode as s_mode",
      "s.target_kind",
      "s.target_id",
      "s.started_at as s_started_at",
      "s.stopped_at as s_stopped_at",
      "tt.id as t_id",
      "tt.name as t_name",
      db.raw(cursorTsSql("r.started_at")),
    )
    .orderBy([
      { column: "r.started_at", order: "desc" },
      { column: "r.id", order: "desc" },
    ])
    .limit(o.limit + 1);
  const rows = await runCursorQuery(applyCursor(page, cursor, "r.started_at", ["r.id"]), cursor);
  const items = rows.slice(0, o.limit);
  const inside = await battlesOf(
    db,
    items.map((r) => r.id),
  );
  const [{ n: total }] = await filtered(db, o.filters).count({ n: "*" });
  const [sum]: any[] = await db("streaming_recordings")
    .whereNull("deleted_at")
    .select(
      db.raw("count(*) AS count"),
      db.raw("COALESCE(sum(size_bytes), 0) AS bytes"),
      db.raw("count(*) FILTER (WHERE protected) AS protected_count"),
      db.raw("COALESCE(sum(size_bytes) FILTER (WHERE protected), 0) AS protected_bytes"),
    );
  const last = items.at(-1);
  return {
    items: items.map((r) => ({
      id: r.id,
      fileName: r.file_name,
      startedAt: iso(r.started_at),
      modifiedAt: iso(r.modified_at),
      sizeBytes: Number(r.size_bytes),
      status: r.status,
      durationMs: num(r.duration_ms),
      width: num(r.width),
      height: num(r.height),
      protected: r.protected,
      protectedAt: iso(r.protected_at),
      session: r.s_id
        ? { id: r.s_id, mode: r.s_mode, startedAt: iso(r.s_started_at), stoppedAt: iso(r.s_stopped_at) }
        : null,
      target: r.target_kind ? { kind: r.target_kind, id: r.target_id } : null,
      tournament: r.t_id ? { id: r.t_id, name: r.t_name } : (inside.tournaments.get(r.id) ?? null),
      battles: inside.battles.get(r.id) ?? [],
    })),
    nextCursor: rows.length > o.limit && last ? encodeCursor(last, [last.id]) : null,
    total: Number(total),
    count: Number(sum.count),
    totalBytes: Number(sum.bytes),
    protectedCount: Number(sum.protected_count),
    protectedBytes: Number(sum.protected_bytes),
    dir: "arena_replays/video",
    ...sync,
  };
}

// ------------------------------------------------------------------ proteger, borrar y abrir

export interface Actor {
  actorId: string | null;
  correlationId?: string;
}

/** Cuánto se espera el turno antes de responder «hay otra operación en marcha». */
const TURN_WAIT_MS = 3_000;
/** Si la API muere con el turno cogido, se libera solo. Más de lo que puede durar una orden al streamer. */
const TURN_MAX_MS = 30_000;

/** La orden salió y no se sabe si se ejecutó. `notAfter`: desde entonces el streamer ya no borra nada más. */
class Unconfirmed extends StreamerUnavailable {
  constructor(
    message: string,
    readonly notAfter: number,
  ) {
    super(message, true);
  }
}

/**
 * Turno único para proteger, borrar y limpiar, también entre varias instancias de la API. Es una fila con caducidad, no
 * un cerrojo: ni quien lo tiene ni quien lo espera retiene una conexión, y un streamer colgado no agota las de la API.
 * Si no se sabe cómo acabó un borrado, el turno sigue ocupado hasta que vence su plazo.
 */
export async function withRecordingsTurn<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  const holder = randomUUID();
  const until = Date.now() + TURN_WAIT_MS;
  const after = (ms: number) => db.raw("now() + ? * interval '1 millisecond'", [Math.max(0, ms)]);
  while (
    (await db("streaming_recordings_turn")
      .where("busy_until", "<=", db.fn.now())
      .update({ holder, busy_until: after(TURN_MAX_MS) })) === 0
  ) {
    if (Date.now() >= until) {
      throw conflict("recordings_busy", "Hay otro borrado o limpieza de grabaciones en marcha: espera unos segundos");
    }
    await new Promise((next) => setTimeout(next, 200));
  }
  let keep = 0;
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Unconfirmed) keep = e.notAfter - Date.now();
    throw e;
  } finally {
    await db("streaming_recordings_turn")
      .where({ holder })
      .update({ busy_until: after(keep) })
      .catch(() => undefined); // caduca solo
  }
}

async function liveRow(db: Db, id: string): Promise<any> {
  const row = isUuid(id) ? await db("streaming_recordings").where({ id }).whereNull("deleted_at").first() : undefined;
  if (!row) throw notFound("Esa grabación no existe o ya se ha borrado");
  return row;
}

export async function setProtection(
  db: Db,
  deps: RecordingsDeps,
  id: string,
  on: boolean,
  by: Actor,
): Promise<{ id: string; protected: boolean }> {
  return withRecordingsTurn(db, async () => {
    const row = await liveRow(db, id);
    if (on) {
      // Primero el streamer, por si aún borra algo que aquí se dio por perdido; después se mira si el vídeo sigue. Así no
      // se da por protegido lo que va a desaparecer. Si no contesta, queda el plazo de la orden.
      await quickCall(deps.streamer, "POST", "/recordings/protect", { names: [row.file_name] });
      if (deps.dir) {
        const gone = await lstat(join(deps.dir, row.file_name)).then(
          () => false,
          (e: NodeJS.ErrnoException) => e.code === "ENOENT",
        );
        if (gone) throw goneFile();
      }
    }
    if (row.protected !== on) {
      await db.transaction(async (trx) => {
        await trx("streaming_recordings")
          .where({ id: row.id })
          .update({ protected: on, protected_at: on ? trx.fn.now() : null, protected_by: on ? by.actorId : null });
        await audit(trx, {
          ...by,
          action: on ? "streaming.recording.protect" : "streaming.recording.unprotect",
          target: `recording:${row.file_name}`,
          detail: { sizeBytes: Number(row.size_bytes) },
        });
      });
    }
    return { id: row.id, protected: on };
  });
}

/** Nombres protegidos, para mandarlos al streamer. Con un streamer que no los respetaría, no se limpia. */
export async function protectedNamesFor(db: Db, streamer: StreamerClient): Promise<string[]> {
  const names = (await db("streaming_recordings").where({ protected: true }).select("file_name")).map(
    (r: { file_name: string }) => r.file_name,
  );
  if (names.length === 0) return names;
  const view = await streamerView(streamer);
  if (!view) throw new StreamerUnavailable("el streamer no responde");
  if (!view.features.includes("protected")) {
    throw conflict(
      "streamer_outdated",
      "Hay grabaciones protegidas y el streamer instalado es anterior a esa función: no se limpia nada hasta actualizarlo",
    );
  }
  return names;
}

/** Manda al streamer una orden que borra, dentro de `withRecordingsTurn`. */
export async function sendDeletion<T extends { deleted?: unknown }>(
  streamer: StreamerClient,
  path: "/recordings/delete" | "/recordings/retention",
  body: { dryRun?: boolean; [field: string]: unknown },
): Promise<StreamerCallResult<T>> {
  const notAfter = Date.now() + ORDER_TTL_MS;
  try {
    const r = await streamer.call<T>("POST", path, { ...body, notAfter });
    if (!r.ok || Array.isArray(r.body.deleted)) return r;
  } catch (e) {
    if (!(e instanceof StreamerUnavailable) || !e.maybeExecuted || body.dryRun) throw e;
  }
  throw new Unconfirmed("el streamer no ha confirmado el borrado", notAfter);
}

/** Anota en la tabla lo que se ha borrado del disco. */
export async function markDeleted(
  trx: Knex.Transaction,
  files: { name: string; reason: "manual" | "age" | "size" }[],
): Promise<void> {
  for (const f of files) {
    await trx("streaming_recordings")
      .where({ file_name: f.name })
      .update({ deleted_at: trx.fn.now(), delete_reason: f.reason });
  }
}

export type SkipReason = "not_found" | "protected" | "in_progress" | "expired" | "error";

/** Borra las elegidas. Dice, una por una, cuáles se han borrado y cuáles no y por qué. */
export async function deleteRecordings(db: Db, deps: RecordingsDeps, ids: string[], by: Actor) {
  const deleted: { id: string; fileName: string; sizeBytes: number }[] = [];
  const skipped: { id: string; fileName: string | null; reason: SkipReason }[] = [];
  let sent: string[] = [];
  const work = withRecordingsTurn(db, async () => {
    const rows = new Map<string, any>(
      (await db("streaming_recordings").whereIn("id", ids).whereNull("deleted_at").select()).map((r: any) => [r.id, r]),
    );
    const chosen = new Map<string, any>();
    for (const id of new Set(ids)) {
      const row = rows.get(id);
      if (!row) skipped.push({ id, fileName: null, reason: "not_found" });
      else if (row.protected) skipped.push({ id, fileName: row.file_name, reason: "protected" });
      else chosen.set(row.file_name, row);
    }
    if (chosen.size === 0) return;

    sent = [...chosen.keys()];
    const answer = await sendDelete(deps.streamer, sent);
    await db.transaction(async (trx) => {
      for (const d of answer.deleted ?? []) {
        const row = chosen.get(d.name);
        if (!row) continue;
        chosen.delete(d.name);
        deleted.push({ id: row.id, fileName: d.name, sizeBytes: d.sizeBytes });
        await audit(trx, {
          ...by,
          action: "streaming.recording.deleted",
          target: `recording:${d.name}`,
          detail: { sizeBytes: d.sizeBytes, modifiedAt: d.modifiedAt, reason: "manual", trigger: "manual" },
        });
      }
      await markDeleted(
        trx,
        deleted.map((d) => ({ name: d.fileName, reason: "manual" })),
      );
    });
    for (const [name, row] of chosen) {
      const why = answer.skipped?.find((s) => s.name === name)?.reason;
      const known: SkipReason[] = ["in_progress", "not_found", "expired", "protected"];
      const reason = known.find((k) => k === why) ?? "error";
      skipped.push({ id: row.id, fileName: name, reason });
    }
  });
  await work.catch(async (e) => {
    if (!(e instanceof StreamerUnavailable)) throw e;
    // Pudo borrar y no llegar la respuesta: queda constancia de quién pidió borrar cada una.
    for (const name of e.maybeExecuted ? sent : []) {
      await audit(db, {
        ...by,
        action: "streaming.recording.delete_unconfirmed",
        target: `recording:${name}`,
        detail: { trigger: "manual" },
      });
    }
    throw new ApiError(
      503,
      "streamer_unavailable",
      "Para borrar hace falta el streamer, y no responde. Recarga la lista antes de repetirlo",
    );
  });
  return { deleted, skipped };
}

interface DeleteAnswer {
  deleted?: { name: string; sizeBytes: number; modifiedAt: string }[];
  skipped?: { name: string; reason: string }[];
}

async function sendDelete(streamer: StreamerClient, names: string[]): Promise<DeleteAnswer> {
  const r = await sendDeletion<DeleteAnswer>(streamer, "/recordings/delete", { names });
  if (r.status === 404) {
    throw conflict("streamer_outdated", "El streamer instalado es anterior a esta función: actualízalo para borrar");
  }
  if (!r.ok) throw new ApiError(502, "streamer_error", "El streamer no ha podido borrar las grabaciones");
  return r.body;
}

/** Abre el vídeo de una grabación para enviarlo. Quien llama cierra `fh`. */
export async function openRecording(db: Db, deps: RecordingsDeps, id: string) {
  const row = await liveRow(db, id);
  if (row.status === "recording") {
    throw conflict("recording_in_progress", "Se está grabando todavía: podrás verla y descargarla cuando termine");
  }
  return { fileName: row.file_name as string, ...(await openFile(deps.dir, row.file_name)) };
}
