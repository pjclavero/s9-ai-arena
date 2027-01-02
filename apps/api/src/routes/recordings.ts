/**
 * MB-045, MB-046 · Administración → Streaming → Grabaciones. Todas las operaciones son `x-min-role: admin`.
 *
 * El vídeo se pide desde `<video>` o un enlace, que no pueden mandar `Authorization`. `openStreamingRecording` deja una
 * cookie httpOnly que sólo vale para la ruta de ESE vídeo; aquí se cambia por la sesión del administrador y el resto
 * sigue igual: la misma guarda de rol, con la sesión y los roles leídos de la base en cada petición. En la URL no va
 * ningún secreto.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { RECORDING_TICKET_TTL_S, signRecordingTicket, verifyRecordingTicket } from "../auth/tokens.js";
import { badRequest } from "../errors.js";
import { loadAuth } from "../middleware/authenticate.js";
import { isUuid, pathParam, querySearch } from "../params.js";
import { defineOperation } from "../registry.js";
import { parseIsoDateTime, parseLimit } from "../serialize.js";
import { sendFile } from "../services/file-range.js";
import {
  MAX_DELETE,
  RECORDING_STATUSES,
  deleteRecordings,
  listRecordings,
  openRecording,
  setProtection,
  syncRecordings,
  type Actor,
  type RecordingFilters,
  type RecordingsDeps,
} from "../services/recordings.js";

const TICKET_COOKIE = "s9_recording";
/** Ruta del vídeo tal como la pide el navegador: el gateway quita `/api/v1` antes de llegar aquí. */
const mediaPath = (id: string) => `/api/v1/admin/streaming/recordings/${id}/media`;
const recordingId = (req: Request) => pathParam(req, "recordingId").toLowerCase();

function ticketOf(req: Request): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === TICKET_COOKIE) return part.slice(eq + 1).trim();
  }
  return null;
}

function oneOf<T extends string>(raw: unknown, name: string, values: readonly T[]): T | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!values.includes(raw as T)) throw badRequest(`${name} debe ser uno de: ${values.join(", ")}`);
  return raw as T;
}

function instant(raw: unknown, name: string): Date | undefined {
  if (raw === undefined || raw === "") return undefined;
  const d = parseIsoDateTime(raw);
  if (!d) throw badRequest(`${name} debe ser una fecha y hora ISO 8601 con zona`);
  return d;
}

function filtersOf(req: Request): RecordingFilters {
  const prot = oneOf(req.query.protected, "protected", ["true", "false"]);
  return {
    q: querySearch(req, "q"),
    status: oneOf(req.query.status, "status", RECORDING_STATUSES),
    protected: prot === undefined ? undefined : prot === "true",
    content: oneOf(req.query.content, "content", ["battle", "tournament", "unknown"]),
    from: instant(req.query.from, "from"),
    to: instant(req.query.to, "to"),
  };
}

const by = (req: Request): Actor => ({ actorId: req.auth?.userId ?? null, correlationId: req.correlationId });

export function recordingRoutes(db: Db, deps: RecordingsDeps): Router {
  const router = Router();

  defineOperation(router, "listStreamingRecordings", async (req, res) => {
    const cursor = req.query.cursor as string | undefined;
    if (cursor !== undefined && typeof cursor !== "string") throw badRequest("cursor no válido");
    const limit = parseLimit(req.query.limit);
    res.setHeader("Cache-Control", "no-store");
    res.json(await listRecordings(db, deps, { filters: filtersOf(req), limit, cursor }));
  });

  defineOperation(router, "protectStreamingRecording", async (req, res) => {
    const on = (req.body ?? {}).protected;
    if (typeof on !== "boolean") throw badRequest("protected debe ser true o false");
    res.json(await setProtection(db, deps, recordingId(req), on, by(req)));
  });

  defineOperation(router, "deleteStreamingRecordings", async (req, res) => {
    const { ids, confirm } = (req.body ?? {}) as { ids?: unknown; confirm?: unknown };
    const valid = (x: unknown): x is string => typeof x === "string" && isUuid(x);
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_DELETE || !ids.every(valid)) {
      throw badRequest(`ids debe ser una lista de 1 a ${MAX_DELETE} identificadores de grabación`);
    }
    if (confirm !== true)
      throw badRequest("Falta la confirmación (confirm: true): los vídeos borrados no se recuperan");
    const chosen = ids.map((x) => x.toLowerCase());
    res.json(await deleteRecordings(db, deps, chosen, by(req)));
  });

  defineOperation(router, "openStreamingRecording", async (req, res) => {
    const id = recordingId(req);
    const purpose = oneOf((req.body ?? {}).purpose, "purpose", ["play", "download"]);
    if (!purpose) throw badRequest("purpose debe ser play o download");
    await syncRecordings(db, deps); // pudo terminar de grabarse desde que se cargó la lista
    const f = await openRecording(db, deps, id);
    await f.fh.close();
    await audit(db, {
      ...by(req),
      action: `streaming.recording.${purpose}`,
      target: `recording:${f.fileName}`,
      detail: { sizeBytes: f.size },
    });
    const ticket = signRecordingTicket({ sub: req.auth!.userId, sid: req.auth!.sessionId }, id);
    res.cookie(TICKET_COOKIE, ticket, {
      httpOnly: true,
      sameSite: "strict",
      secure: req.secure === true,
      path: mediaPath(id),
      maxAge: RECORDING_TICKET_TTL_S * 1000,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      id,
      fileName: f.fileName,
      sizeBytes: f.size,
      expiresAt: new Date(Date.now() + RECORDING_TICKET_TTL_S * 1000).toISOString(),
    });
  });

  // Antes de la guarda de rol: el pase de la cookie pone la sesión de quien lo pidió, si sigue viva.
  router.get(
    "/admin/streaming/recordings/:recordingId/media",
    (req: Request, _res: Response, next: NextFunction): void => {
      const ticket = req.auth ? null : ticketOf(req);
      const claims = ticket ? verifyRecordingTicket(ticket, recordingId(req)) : null;
      if (!claims) return next();
      loadAuth(db, claims).then((auth) => {
        if (auth) req.auth = auth;
        next();
      }, next);
    },
  );
  defineOperation(router, "getStreamingRecordingMedia", async (req, res) => {
    const f = await openRecording(db, deps, recordingId(req));
    const how = req.query.download === "1" ? "attachment" : "inline";
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Disposition", `${how}; filename="${f.fileName}"`);
    res.setHeader("Cache-Control", "private, no-store");
    await sendFile(req, res, f.fh, { size: f.size, mtimeMs: f.mtimeMs });
  });

  return router;
}
