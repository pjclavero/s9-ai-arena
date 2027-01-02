/** MB-046 · Lectura de MP4 con cajas fabricadas, incluido un vídeo de más de 4 GB (disperso: no ocupa disco). */
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { probeMp4 } from "./mp4-probe.js";

const dir = mkdtempSync(join(tmpdir(), "mb046-mp4-"));
afterAll(() => rmSync(dir, { recursive: true }));

const u32 = (...n: number[]) => {
  const b = Buffer.alloc(4 * n.length);
  n.forEach((v, i) => b.writeUInt32BE(v, i * 4));
  return b;
};
const box = (type: string, body: Buffer = Buffer.alloc(0)) =>
  Buffer.concat([u32(body.length + 8), Buffer.from(type, "latin1"), body]);
const FTYP = box("ftyp", Buffer.from("isomiso2"));
const MDAT = box("mdat", Buffer.alloc(100));
/** Duraciones de 64 bits si `long`; escala 1000, así que las unidades son milisegundos. */
const mvhd = (ms: number, long = false) =>
  box(
    "mvhd",
    long
      ? Buffer.concat([u32(1 << 24, 0, 0, 0, 0, 1000, 0, ms), Buffer.alloc(80)])
      : Buffer.concat([u32(0, 0, 0, 1000, ms), Buffer.alloc(80)]),
  );
const trak = (w: number, h: number) =>
  box("trak", box("tkhd", Buffer.concat([Buffer.alloc(76), u32(w * 65536, h * 65536)])));
const moov = (...inside: Buffer[]) => box("moov", Buffer.concat(inside));

async function probe(data: Buffer, size?: number) {
  const path = join(dir, "v.mp4");
  writeFileSync(path, data);
  if (size) truncateSync(path, size);
  const fh = await open(path, "r");
  try {
    return await probeMp4(fh, (await fh.stat()).size);
  } finally {
    await fh.close();
  }
}

it("[MP4_DATOS] duración y tamaño de imagen; la pista de sonido no cuenta; en 32 y en 64 bits", async () => {
  const want = { complete: true, durationMs: 90_500, width: 1920, height: 1080 };
  const tracks = [trak(0, 0), trak(1920, 1080)];
  expect(await probe(Buffer.concat([FTYP, MDAT, moov(mvhd(90_500), ...tracks)]))).toEqual(want);
  expect(await probe(Buffer.concat([FTYP, moov(mvhd(90_500, true), ...tracks), MDAT]))).toEqual(want);
});

it("[MP4_GRANDE] un vídeo de más de 4 GB declara su tamaño en 64 bits", async () => {
  const big = 5 * 1024 ** 3;
  const head = Buffer.concat([FTYP, moov(mvhd(1000)), u32(1), Buffer.from("mdat"), u32(1, big - 2 ** 32)]);
  const end = FTYP.length + moov(mvhd(1000)).length + big;
  expect((await probe(head, end)).complete).toBe(true);
  expect((await probe(head, end - 1)).complete).toBe(false);
});

it("[MP4_INCOMPLETO] sin índice, sin datos, cortado o con restos: incompleto, y sin inventar nada", async () => {
  const none = { complete: false, durationMs: null, width: null, height: null };
  const index = moov(mvhd(1000), trak(640, 360));
  for (const [what, data] of Object.entries({
    vacío: Buffer.alloc(0),
    "sin índice": Buffer.concat([FTYP, MDAT]),
    "índice cortado": Buffer.concat([FTYP, MDAT, index.subarray(0, -1)]),
    texto: Buffer.from("esto no es un vídeo, ni se le parece"),
  })) {
    expect(await probe(data), what).toEqual(none);
  }
  for (const [what, data] of Object.entries({
    "sin datos": Buffer.concat([FTYP, index]),
    "sin cabecera": Buffer.concat([MDAT, index]),
    "con una caja cortada al final": Buffer.concat([FTYP, MDAT, index, box("free", Buffer.alloc(50)).subarray(0, 30)]),
  })) {
    expect((await probe(data)).complete, what).toBe(false);
  }
  // Índice sin duración ni vídeo: completo, pero eso no se sabe.
  expect(await probe(Buffer.concat([FTYP, MDAT, moov(mvhd(0), trak(0, 0))]))).toEqual({ ...none, complete: true });
});
