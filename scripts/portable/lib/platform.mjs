/**
 * Lo que el export/import necesita del entorno: ficheros, rutas, SHA-256 y Buffer.
 *
 * En Node (portable.mjs y los tests) son los módulos de siempre. En el navegador (W-18: Mi cuenta → exportar e importar)
 * no existen: el panel llama a `usePlatform(createMemoryPlatform())` y el MISMO código trabaja sobre ficheros en
 * memoria, así que las dos vías comparten formato, comprobaciones y orden de importación.
 */
function nodePlatform() {
  const get = globalThis.process?.getBuiltinModule;
  if (!get) return null;
  const fs = get("node:fs");
  const path = get("node:path");
  const { createHash } = get("node:crypto");
  return { ...fs, join: path.join, posix: path.posix, sep: path.sep, createHash, Buffer };
}

let impl = nodePlatform();
export function usePlatform(platform) {
  impl = platform;
}

export const existsSync = (...a) => impl.existsSync(...a);
export const mkdirSync = (...a) => impl.mkdirSync(...a);
export const readFileSync = (...a) => impl.readFileSync(...a);
export const readdirSync = (...a) => impl.readdirSync(...a);
export const rmSync = (...a) => impl.rmSync(...a);
export const statSync = (...a) => impl.statSync(...a);
export const writeFileSync = (...a) => impl.writeFileSync(...a);
export const createHash = (...a) => impl.createHash(...a);
export const join = (...a) => impl.join(...a);
export const nativeSep = () => impl.sep;
export const posix = { normalize: (p) => impl.posix.normalize(p) };
export const Bytes = {
  from: (...a) => impl.Buffer.from(...a),
  alloc: (n) => impl.Buffer.alloc(n),
  isBuffer: (v) => impl.Buffer.isBuffer(v),
};
