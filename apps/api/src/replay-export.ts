/**
 * V1 REPLAYS · PR-7 · Exportación PORTABLE de un replay (diseño 4.2): `.s9replay` = tar (ustar) sin compresión, escrito
 * EN STREAMING, con:
 *   1. `manifest.json`  — formato, batalla, intento, ticks, motor, cadenas de integridad, tamaños y sha256, `truncated`;
 *   2. `replay.s9r`     — la receta BYTE A BYTE;
 *   3. `replay.s9v`     — la vista byte a byte (si existe);
 *   4. `checksums.sha256` AL FINAL (marca de completo): `sha256sum -c checksums.sha256` tras `tar -xf`.
 *
 * Garantías:
 *  - Nunca se carga un fichero entero: se lee por trozos del descriptor ABIERTO antes de enviar nada (un borrado o un
 *    movimiento a la papelera a mitad de descarga no la corta) y se escribe con contrapresión.
 *  - Integridad contra la BD: el tamaño se comprueba antes de enviar (404 si no cuadra) y el sha256 se calcula al
 *    vuelo; si no es el registrado, se CORTA la respuesta antes de `checksums.sha256` (`Content-Length` no se alcanza:
 *    el cliente ve una descarga incompleta, nunca un paquete «completo» con datos manipulados).
 *  - Sin rutas internas: los nombres dentro del tar son fijos y el manifest pasa un escáner antes de enviarse.
 *  - Un replay TRUNCADO (PR-5, `recording_limit`) se exporta tal cual, marcado `truncated: true` y SIN certificar:
 *    el manifest no dice nunca que sea válido (no se re-simula; `verifyReplay` lo rechaza igual).
 */
import type { Response } from "express";
import { open, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { S9rReader } from "../../replay-service/src/s9r/reader.js";
import { isTruncatedBattle, viewPathOf } from "./replay-s9r.js";

export const EXPORT_FORMAT = "s9replay/1";
/** Exportaciones simultáneas por proceso (diseño 3.7). */
export const MAX_CONCURRENT_EXPORTS = 4;
const CHUNK = 64 * 1024;
const BLOCK = 512;

let active = 0;
/** Reserva un hueco de exportación; false si ya hay `MAX_CONCURRENT_EXPORTS` en curso. */
export function acquireExportSlot(): (() => void) | null {
  if (active >= MAX_CONCURRENT_EXPORTS) return null;
  active++;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      active--;
    }
  };
}

/** Cabecera ustar de un fichero regular. Nombres ASCII cortos y fijos (los pone este módulo). */
export function tarHeader(name: string, size: number, mtimeSec: number): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  const put = (s: string, off: number, len: number) => h.write(s, off, Math.min(len, Buffer.byteLength(s)), "ascii");
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";
  put(name, 0, 100);
  put(oct(0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(mtimeSec, 12), 136, 12);
  put("        ", 148, 8); // checksum provisional: 8 espacios
  put("0", 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

const pad = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

/** Texto que JAMÁS sale en el manifest: rutas absolutas, direcciones, correos. */
const MANIFEST_DENY =
  /(^|[^0-9A-Za-z])\/(data|home|srv|tmp|var|run|root|etc|mnt|opt)\b|192\.168\.|@[A-Za-z0-9-]+\.|\\\\/;

export function scanManifest(text: string): boolean {
  return !MANIFEST_DENY.test(text);
}

interface ExportFile {
  name: string;
  fh: FileHandle;
  size: number;
  sha256: string;
}

export class ExportUnavailableError extends Error {
  constructor(readonly code: string) {
    super(`exportación no disponible: ${code}`);
    this.name = "ExportUnavailableError";
  }
}

async function openChecked(path: string, name: string, size: number, sha256: string): Promise<ExportFile> {
  let fh: FileHandle;
  try {
    fh = await open(path, "r");
  } catch {
    throw new ExportUnavailableError("file_missing");
  }
  const st = await fh.stat();
  if (!st.isFile() || st.size !== size) {
    await fh.close();
    throw new ExportUnavailableError("size_mismatch");
  }
  return { name, fh, size, sha256 };
}

async function writeBuf(res: Response, buf: Buffer, stallMs: number): Promise<void> {
  if (res.destroyed || res.writableEnded) throw new Error("client_gone");
  if (res.write(buf)) return;
  await new Promise<void>((resolve, reject) => {
    const done = (err?: Error) => {
      clearTimeout(timer);
      res.off("drain", onDrain);
      res.off("close", onClose);
      if (err) reject(err);
      else resolve();
    };
    const onDrain = () => done();
    const onClose = () => done(new Error("client_gone"));
    const timer = setTimeout(() => done(new Error("client_stalled")), stallMs);
    res.once("drain", onDrain);
    res.once("close", onClose);
  });
}

export interface ExportArtifact {
  attempt: number;
  recipe_bytes: number | string;
  recipe_sha256: string;
  view_path: string | null;
  view_bytes: number | string | null;
  view_sha256: string | null;
  chain_hash: string;
  view_chain_hash: string | null;
  ticks: number;
  truncated: boolean;
}

/**
 * Abre los ficheros y comprueba tamaños ANTES de enviar nada (404 si faltan o no cuadran). Devuelve la función que
 * escribe el paquete y los datos para la auditoría.
 */
export async function prepareReplayExport(
  battle: Record<string, any>,
  art: ExportArtifact,
  opts: { now?: () => Date; stallMs?: number } = {},
) {
  const now = (opts.now ?? (() => new Date()))();
  const recipePath = String(battle.replay_ref);
  const files: ExportFile[] = [];
  try {
    files.push(await openChecked(recipePath, "replay.s9r", Number(art.recipe_bytes), art.recipe_sha256));
    if (art.view_path && art.view_sha256 && art.view_bytes !== null) {
      // La vista vive junto a la receta; la ruta de la fila debe ser la esperada (no se sigue otra).
      if (art.view_path !== viewPathOf(recipePath)) throw new ExportUnavailableError("view_path_mismatch");
      files.push(await openChecked(art.view_path, "replay.s9v", Number(art.view_bytes), art.view_sha256));
    }
  } catch (e) {
    for (const f of files) await f.fh.close().catch(() => undefined);
    throw e;
  }
  let engine: string | null = null;
  try {
    const r = await S9rReader.open(recipePath);
    const versions = (r.header as { versions?: { engine?: unknown } }).versions;
    engine = typeof versions?.engine === "string" ? versions.engine : null;
    await r.close();
  } catch {
    engine = null;
  }
  const truncated = Boolean(art.truncated) || isTruncatedBattle(battle);
  const result = (typeof battle.result === "string" ? JSON.parse(battle.result) : battle.result) as {
    endReason?: unknown;
    ticks?: unknown;
  } | null;
  const manifest = {
    format: EXPORT_FORMAT,
    kind: "raw",
    battleId: String(battle.id),
    attempt: Number(art.attempt),
    exportedAt: now.toISOString(),
    ticks: Number(art.ticks),
    endReason: typeof result?.endReason === "string" ? result.endReason : null,
    engineVersion: engine,
    chainHash: art.chain_hash,
    viewChainHash: art.view_chain_hash,
    truncated,
    // PR-5 · un truncado es íntegro pero INCOMPLETO: se exporta, pero no se certifica como replay válido.
    ...(truncated
      ? {
          notice:
            "Replay truncado (recording_limit): íntegro pero incompleto. No se re-simula ni se certifica como válido.",
        }
      : {}),
    files: files.map((f) => ({ name: f.name, bytes: f.size, sha256: f.sha256 })),
    verify: "tar -xf <fichero>.s9replay && sha256sum -c checksums.sha256",
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  if (!scanManifest(manifestBuf.toString("utf8"))) {
    for (const f of files) await f.fh.close().catch(() => undefined);
    throw new ExportUnavailableError("manifest_privacy");
  }
  const checksums = Buffer.from(
    [{ name: "manifest.json", sha256: createHash("sha256").update(manifestBuf).digest("hex") }, ...files]
      .map((f) => `${f.sha256}  ${f.name}\n`)
      .join(""),
    "utf8",
  );
  const mtime = Math.floor(now.getTime() / 1000);
  const total =
    BLOCK +
    manifestBuf.length +
    pad(manifestBuf.length) +
    files.reduce((n, f) => n + BLOCK + f.size + pad(f.size), 0) +
    BLOCK +
    checksums.length +
    pad(checksums.length) +
    2 * BLOCK;
  const stallMs = opts.stallMs ?? 30_000;

  async function close() {
    for (const f of files) await f.fh.close().catch(() => undefined);
  }

  /** Escribe el paquete. Lanza (y la ruta corta la respuesta) si un sha no es el registrado o el cliente se va. */
  async function write(res: Response): Promise<void> {
    try {
      res.status(200);
      res.setHeader("Content-Type", "application/x-tar");
      res.setHeader("Content-Disposition", `attachment; filename="${String(battle.id)}.s9replay"`);
      res.setHeader("Content-Length", String(total));
      res.setHeader("X-Replay-Sha256", art.recipe_sha256);
      if (truncated) res.setHeader("X-Replay-Truncated", "true");
      await writeBuf(res, tarHeader("manifest.json", manifestBuf.length, mtime), stallMs);
      await writeBuf(res, manifestBuf, stallMs);
      await writeBuf(res, Buffer.alloc(pad(manifestBuf.length)), stallMs);
      for (const f of files) {
        await writeBuf(res, tarHeader(f.name, f.size, mtime), stallMs);
        const hash = createHash("sha256");
        const buf = Buffer.alloc(CHUNK);
        let pos = 0;
        while (pos < f.size) {
          const { bytesRead } = await f.fh.read(buf, 0, Math.min(CHUNK, f.size - pos), pos);
          if (bytesRead <= 0) throw new ExportUnavailableError("short_read");
          const chunk = Buffer.from(buf.subarray(0, bytesRead));
          hash.update(chunk);
          await writeBuf(res, chunk, stallMs);
          pos += bytesRead;
        }
        if (hash.digest("hex") !== f.sha256) throw new ExportUnavailableError("sha_mismatch");
        await writeBuf(res, Buffer.alloc(pad(f.size)), stallMs);
      }
      await writeBuf(res, tarHeader("checksums.sha256", checksums.length, mtime), stallMs);
      await writeBuf(res, checksums, stallMs);
      await writeBuf(res, Buffer.alloc(pad(checksums.length) + 2 * BLOCK), stallMs);
      res.end();
    } finally {
      await close();
    }
  }

  return {
    write,
    close,
    totalBytes: total,
    truncated,
    files: files.map((f) => ({ name: f.name, bytes: f.size })),
  };
}
