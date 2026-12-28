/**
 * El paquete del panel (W-18): la carpeta del export en un único fichero `.tar` (USTAR, sin comprimir). Es la misma
 * carpeta que escribe portable.mjs: `tar -xf paquete.tar -C <carpeta>` la da al script, y `tar -cf paquete.tar -C
 * <carpeta> .` hace el camino contrario.
 */
import { PortableError } from "./format.mjs";

const BLOCK = 512;
const bad = (message) => {
  throw new PortableError("bad_package", message);
};
const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function headerSum(h) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  return sum;
}

/** `[ruta, bytes][]` → trozos del `.tar` (para un Blob, sin juntarlos en memoria). Las rutas del formato son ASCII. */
export function tarParts(entries, mtime = 0) {
  const parts = [];
  for (const [path, bytes] of entries) {
    if (path.length > 100 || /[^\x20-\x7e]/.test(path))
      bad(`Ruta demasiado larga o con caracteres no válidos: ${path}`);
    const h = new Uint8Array(BLOCK);
    const put = (at, text) => h.set(ascii(text), at);
    const octal = (at, size, n) => put(at, n.toString(8).padStart(size - 1, "0"));
    put(0, path);
    octal(100, 8, 0o644);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, bytes.length);
    octal(136, 12, mtime);
    put(156, "0");
    put(257, "ustar\0" + "00");
    put(148, headerSum(h).toString(8).padStart(6, "0") + "\0 ");
    parts.push(h, bytes, new Uint8Array((BLOCK - (bytes.length % BLOCK)) % BLOCK));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  return parts;
}

/** `.tar` → Map(ruta → bytes). Sólo ficheros y carpetas; enlaces, rutas que salen de la carpeta y repetidos, fuera. */
export function readTar(data) {
  const files = new Map();
  let ended = false;
  for (let at = 0; at + BLOCK <= data.length; ) {
    const h = data.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) {
      ended = true;
      break;
    }
    const text = (from, size) => {
      const raw = h.subarray(from, from + size);
      const end = raw.indexOf(0);
      return String.fromCharCode(...(end < 0 ? raw : raw.subarray(0, end)));
    };
    const number = (from, size) => {
      const t = text(from, size).trim();
      return /^[0-7]+$/.test(t) ? Number.parseInt(t, 8) : NaN;
    };
    if (number(148, 8) !== headerSum(h)) bad("El fichero no es un paquete .tar válido o está dañado.");
    const size = number(124, 12);
    const start = at + BLOCK;
    if (!Number.isSafeInteger(size) || start + size > data.length) bad("El paquete está cortado: falta contenido.");
    at = start + Math.ceil(size / BLOCK) * BLOCK;
    const type = text(156, 1) || "0";
    if (type === "x" || type === "g") continue; // metadatos que añaden algunos `tar` (fechas, permisos)
    const prefix = text(257, 5) === "ustar" && text(257, 8) !== "ustar  " ? text(345, 155) : "";
    const path = (prefix ? `${prefix}/` : "") + text(0, 100);
    const rel = path.replace(/^(\.\/)+/, "");
    if (type === "5") continue;
    if (type !== "0") bad(`El paquete contiene algo que no es un fichero normal: ${path}`);
    if (!rel || rel.startsWith("/") || rel.split("/").some((s) => !s || s === "." || s === ".."))
      bad(`Ruta no permitida en el paquete: ${path}`);
    if (files.has(rel)) bad(`Fichero repetido en el paquete: ${rel}`);
    files.set(rel, data.subarray(start, start + size));
  }
  if (!ended) bad("El fichero no es un paquete .tar válido o está cortado.");
  return files;
}
