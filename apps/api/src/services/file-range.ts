/**
 * MB-045 · Enviar un fichero grande por HTTP: entero o por partes (RFC 9110, `Range`), sin cargarlo en memoria.
 *
 * El flujo lleva contrapresión (`pipeline`): sólo se lee del disco lo que el cliente va aceptando. Si el cliente corta,
 * `pipeline` destruye la lectura y cierra el descriptor.
 */
import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { Request, Response } from "express";

const CLIENT_GONE = new Set(["ERR_STREAM_PREMATURE_CLOSE", "ECONNRESET", "EPIPE"]);

export type RangeResult = { start: number; end: number } | "unsatisfiable" | null;

/**
 * Interpreta `Range`. `null` = enviar entero: sin cabecera, con una unidad que no es `bytes`, mal escrita o con varios
 * tramos (la norma permite ignorarla). `unsatisfiable` = 416.
 */
export function parseRange(header: string | undefined, size: number): RangeResult {
  const m = /^bytes=\s*(\d*)-(\d*)\s*$/i.exec(header ?? "");
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const last = Number(m[2]);
    return last === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - last), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (m[2] !== "" && Number(m[2]) < start) return null;
  return start >= size ? "unsatisfiable" : { start, end };
}

/** `If-Range`: el tramo sólo vale si el fichero sigue siendo el mismo; si no, se manda entero. */
export function ifRangeMatches(header: string | undefined, etag: string, modifiedMs: number): boolean {
  if (header === undefined) return true;
  if (header.startsWith('"') || header.startsWith("W/")) return header === etag;
  return Date.parse(header) === Math.floor(modifiedMs / 1000) * 1000;
}

/** Envía `fh`, ya abierto, y lo cierra siempre. Las cabeceras propias (tipo, nombre) las pone quien llama. */
export async function sendFile(
  req: Request,
  res: Response,
  fh: FileHandle,
  st: { size: number; mtimeMs: number },
): Promise<void> {
  try {
    const etag = `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("ETag", etag);
    res.setHeader("Last-Modified", new Date(st.mtimeMs).toUTCString());
    // Con el búfer del proxy, nginx leería el vídeo a toda velocidad y lo guardaría en su disco.
    res.setHeader("X-Accel-Buffering", "no");
    const range = ifRangeMatches(req.headers["if-range"] as string | undefined, etag, st.mtimeMs)
      ? parseRange(req.headers.range, st.size)
      : null;
    if (range === "unsatisfiable") {
      res.setHeader("Content-Range", `bytes */${st.size}`);
      res.removeHeader("Content-Disposition");
      res.status(416).end();
      return;
    }
    const { start, end } = range ?? { start: 0, end: st.size - 1 };
    if (range) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${st.size}`);
    }
    res.setHeader("Content-Length", String(end - start + 1));
    if (req.method === "HEAD" || end < start) {
      res.end();
      return;
    }
    await pipeline(fh.createReadStream({ start, end, autoClose: false }), res).catch((e: NodeJS.ErrnoException) => {
      // El cliente cortó (cancelar, saltar a otro punto del vídeo): no es un error del servidor.
      if (e.code && CLIENT_GONE.has(e.code)) return;
      // Con la respuesta ya empezada no se puede contestar otra cosa: `pipeline` ha cortado la conexión.
      console.error(JSON.stringify({ level: "error", service: "api", msg: "envío de fichero cortado", code: e.code }));
    });
  } finally {
    await fh.close().catch(() => undefined);
  }
}
