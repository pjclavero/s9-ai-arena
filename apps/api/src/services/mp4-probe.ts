/**
 * MB-046 · Lo que dice un MP4 de sí mismo, leyendo sólo cabeceras: si está entero, cuánto dura y qué tamaño tiene la
 * imagen. Sin ffprobe ni dependencias: la imagen de la API no lo trae, y bastan unas pocas lecturas de 16 a 120 bytes
 * aunque el fichero pese varios GB.
 *
 * ffmpeg escribe el índice (`moov`) al cerrar el fichero. Un MP4 sin él, o con una caja que promete más bytes de los que
 * hay, no se terminó de escribir: está incompleto. Lo que no se pueda leer queda en `null`, nunca se estima.
 */
import type { FileHandle } from "node:fs/promises";

export interface Mp4Info {
  complete: boolean;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

interface Box {
  type: string;
  /** Inicio y fin del contenido. */
  start: number;
  end: number;
}

const MAX_BOXES = 1000;

async function readAt(fh: FileHandle, at: number, length: number): Promise<Buffer | null> {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, at);
  return bytesRead === length ? buf : null;
}

/** Cajas entre `from` y `to`. `whole` es falso si alguna no cabe o no es una caja. */
async function boxes(fh: FileHandle, from: number, to: number): Promise<{ list: Box[]; whole: boolean }> {
  const list: Box[] = [];
  let at = from;
  while (at < to) {
    const head = list.length < MAX_BOXES && to - at >= 8 ? await readAt(fh, at, 8) : null;
    if (!head) return { list, whole: false };
    const type = head.toString("latin1", 4, 8);
    let size = head.readUInt32BE(0);
    let header = 8;
    if (size === 1) {
      const large = to - at >= 16 ? await readAt(fh, at + 8, 8) : null;
      if (!large) return { list, whole: false };
      size = Number(large.readBigUInt64BE(0));
      header = 16;
    } else if (size === 0) {
      size = to - at; // llega hasta el final
    }
    if (size < header || at + size > to || !/^[\x20-\x7e]{4}$/.test(type)) return { list, whole: false };
    list.push({ type, start: at + header, end: at + size });
    at += size;
  }
  return { list, whole: true };
}

async function durationOf(fh: FileHandle, mvhd: Box): Promise<number | null> {
  const b = await readAt(fh, mvhd.start, 32);
  if (!b) return null;
  const long = b[0] === 1;
  const scale = b.readUInt32BE(long ? 20 : 12);
  const units = long ? Number(b.readBigUInt64BE(24)) : b.readUInt32BE(16);
  const ms = scale > 0 ? Math.round((units / scale) * 1000) : 0;
  return ms > 0 && Number.isSafeInteger(ms) ? ms : null;
}

/** Tamaño de la imagen: los últimos 8 bytes de `tkhd`, en coma fija 16.16. Una pista de sonido lleva ceros. */
async function sizeOf(fh: FileHandle, tkhd: Box): Promise<{ width: number; height: number } | null> {
  const b = tkhd.end - tkhd.start >= 84 ? await readAt(fh, tkhd.end - 8, 8) : null;
  if (!b) return null;
  const width = b.readUInt32BE(0) >>> 16;
  const height = b.readUInt32BE(4) >>> 16;
  return width > 0 && height > 0 ? { width, height } : null;
}

export async function probeMp4(fh: FileHandle, size: number): Promise<Mp4Info> {
  const info: Mp4Info = { complete: false, durationMs: null, width: null, height: null };
  const top = await boxes(fh, 0, size);
  const moov = top.list.find((b) => b.type === "moov");
  info.complete =
    top.whole && top.list[0]?.type === "ftyp" && moov !== undefined && top.list.some((b) => b.type === "mdat");
  if (!moov) return info;
  const inside = (await boxes(fh, moov.start, moov.end)).list;
  const mvhd = inside.find((b) => b.type === "mvhd");
  if (mvhd) info.durationMs = await durationOf(fh, mvhd);
  for (const trak of inside.filter((b) => b.type === "trak")) {
    const tkhd = (await boxes(fh, trak.start, trak.end)).list.find((b) => b.type === "tkhd");
    const dims = tkhd ? await sizeOf(fh, tkhd) : null;
    if (dims) return { ...info, ...dims };
  }
  return info;
}
