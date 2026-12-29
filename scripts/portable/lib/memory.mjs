/**
 * Entorno en memoria para el navegador (W-18): lo mínimo de node:fs, node:path, node:crypto y Buffer que usan
 * format.mjs, export.mjs e import.mjs. Sin dependencias. SHA-256 en JS porque `crypto.subtle` es asíncrono y no existe
 * si el panel se sirve sin HTTPS.
 */
const encoder = new TextEncoder();

/** Como `Buffer` para lo que aquí hace falta: bytes que saben leerse como texto UTF-8 (el BOM se conserva, como en Node). */
class MemoryBytes extends Uint8Array {
  toString() {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(this);
  }
}
export const toBytes = (v) => new MemoryBytes(typeof v === "string" ? encoder.encode(v) : v);

const K = new Uint32Array(64);
const H0 = new Uint32Array(8);
{
  // Constantes de FIPS 180-4: parte fraccionaria de las raíces cúbicas y cuadradas de los primeros primos.
  const frac = (x) => ((x - Math.floor(x)) * 2 ** 32) >>> 0;
  for (let n = 2, i = 0; i < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false;
    if (!prime) continue;
    if (i < 8) H0[i] = frac(Math.sqrt(n));
    K[i++] = frac(Math.cbrt(n));
  }
}

export function sha256Hex(data) {
  const len = data.length;
  const total = (((len + 8) >> 6) + 1) << 6;
  const tail = new Uint8Array(total - (len & ~63));
  tail.set(data.subarray(len & ~63));
  tail[len & 63] = 0x80;
  const bits = new DataView(tail.buffer);
  bits.setUint32(tail.length - 8, Math.floor(len / 2 ** 29));
  bits.setUint32(tail.length - 4, (len << 3) >>> 0);
  const h = Uint32Array.from(H0);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const block = (b, o) => {
    for (let i = 0; i < 16; i++, o += 4) w[i] = (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let [a, b1, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const t1 = (hh + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const t2 = (s0 + ((a & b1) ^ (a & c) ^ (b1 & c))) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b1;
      b1 = a;
      a = (t1 + t2) | 0;
    }
    [a, b1, c, d, e, f, g, hh].forEach((v, i) => (h[i] += v));
  };
  for (let o = 0; o + 64 <= len; o += 64) block(data, o);
  for (let o = 0; o < tail.length; o += 64) block(tail, o);
  return [...h].map((v) => v.toString(16).padStart(8, "0")).join("");
}

function normalize(p) {
  const abs = p.startsWith("/");
  const out = [];
  for (const s of p.split("/")) {
    if (!s || s === ".") continue;
    if (s === ".." && out.length && out[out.length - 1] !== "..") out.pop();
    else if (s !== ".." || !abs) out.push(s);
  }
  const body = out.join("/");
  return (abs ? "/" : "") + (body || (abs ? "" : ".")) + (body && p.endsWith("/") ? "/" : "");
}

const missing = (p) => Object.assign(new Error(`no existe: ${p}`), { code: "ENOENT" });

/** Ficheros en memoria: `files` es ruta absoluta → bytes. Una carpeta existe si contiene algún fichero. */
export function createMemoryPlatform(files = new Map()) {
  const under = (dir) => (dir.endsWith("/") ? dir : `${dir}/`);
  const read = (p) => {
    const b = files.get(p);
    if (!b) throw missing(p);
    return b;
  };
  return {
    files,
    existsSync: (p) => files.has(p) || [...files.keys()].some((f) => f.startsWith(under(p))),
    mkdirSync: () => undefined,
    writeFileSync: (p, content) => void files.set(p, toBytes(content)),
    readFileSync: (p, encoding) => (encoding ? read(p).toString() : read(p)),
    statSync: (p) => ({ size: read(p).length, mode: 0o600 }),
    rmSync: (p) => void files.delete(p),
    readdirSync: (dir, opts) => {
      const base = under(dir);
      const entries = new Map(); // nombre -> es carpeta
      for (const f of files.keys()) {
        if (!f.startsWith(base)) continue;
        const [name, ...rest] = f.slice(base.length).split("/");
        entries.set(name, entries.get(name) || rest.length > 0);
      }
      if (!entries.size) throw missing(dir);
      if (!opts?.withFileTypes) return [...entries.keys()];
      return [...entries].map(([name, isDir]) => ({
        name,
        isDirectory: () => isDir,
        isFile: () => !isDir,
        isSymbolicLink: () => false,
      }));
    },
    join: (...parts) => normalize(parts.filter(Boolean).join("/")),
    posix: { normalize },
    sep: "/",
    createHash: () => {
      let data = toBytes("");
      const hash = { update: (b) => ((data = toBytes(b)), hash), digest: () => sha256Hex(data) };
      return hash;
    },
    Buffer: { from: toBytes, alloc: (n) => new MemoryBytes(n), isBuffer: (v) => v instanceof MemoryBytes },
  };
}
