#!/usr/bin/env node
/**
 * V1 ADM-SETUP · REV352-01 · Preflight de despliegue: ¿existen todos los ficheros de secreto que declara
 * el compose? (`secrets: <nombre>: file: ./secrets/…`). Compose no arranca un servicio cuyo secreto no
 * existe; esto lo dice ANTES del `up`, con el nombre del fichero y qué hacer.
 *
 * NO lee el contenido de ningún secreto: sólo `lstat` (tipo regular y existencia). Un enlace simbólico
 * cuenta como fallo (init-secrets.sh nunca los crea). Un fichero vacío es válido (p. ej. `stream_key.txt`
 * sin streaming, o `setup_token.txt` vaciado a propósito para cerrar el asistente).
 *
 *   node infrastructure/scripts/check-secrets.mjs [--compose infrastructure/docker-compose.yml]
 *
 * No necesita `npm ci`: sólo Node. rc 0 = todos presentes · rc 1 = falta alguno (los lista) · rc 2 = NO COMPROBADO
 * (compose ilegible, bloque `secrets:` que no se entiende, o carpeta `secrets/` a la que este usuario no puede entrar:
 * está a 0700 y sólo la lee su dueño, TD-060).
 */
import { lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export class NotChecked extends Error {}

const NAME = "[A-Za-z0-9_.-]+";
const FILE = `file: *(?<q>["']?)(?<file>[A-Za-z0-9_./-]+)\\k<q>`;
const TAIL = "(?: +#.*| *)$";
const ENTRY = new RegExp(`^ {2}(${NAME}):${TAIL}`);
const ENTRY_INLINE = new RegExp(`^ {2}(${NAME}): *\\{ *(?:${FILE}|external: *true) *\\}${TAIL}`);
const VALUE = new RegExp(`^ {4}(?:${FILE}|external: *true)${TAIL}`);

/**
 * Ficheros de secreto declarados en el compose, resueltos contra su directorio.
 *
 * Sin dependencias: el servidor no tiene node_modules (REV352-13). Sólo entiende las formas que usa el compose
 * (`nombre:` + `file:`, o lo mismo entre llaves) y ante cualquier otra línea NO COMPRUEBA (rc 2), en vez de saltársela.
 * Que coincide con un analizador de YAML de verdad lo exige infrastructure/tests/check-secrets.test.ts.
 */
export function secretFiles(composePath) {
  const lines = readFileSync(composePath, "utf8").split(/\r?\n/);
  const starts = lines.flatMap((l, i) => (/^["']?secrets\b/.test(l) ? [i] : []));
  if (starts.length !== 1 || !/^secrets: *(?:#.*)?$/.test(lines[starts[0]]))
    throw new NotChecked("no se reconoce el bloque `secrets:` del compose");
  const base = dirname(resolve(composePath));
  const found = [];
  let open = null; // secreto declarado que aún no ha dicho de dónde sale
  for (let i = starts[0] + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^ *(?:#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) break; // siguiente bloque del compose
    const inline = ENTRY_INLINE.exec(line);
    const entry = ENTRY.exec(line);
    const value = VALUE.exec(line);
    if (value ? !open : open || !(inline || entry))
      throw new NotChecked(`no se entiende la línea ${i + 1} del bloque \`secrets:\` del compose`);
    if (entry) open = entry[1];
    else {
      const name = open ?? inline[1];
      const { file } = (value ?? inline).groups;
      open = null;
      if (file) found.push({ name, path: resolve(base, file) });
    }
  }
  if (open || found.length === 0) throw new NotChecked("el bloque `secrets:` del compose está vacío o a medias");
  return found;
}

/** @returns {{ok: boolean, missing: {name: string, path: string, why: string}[]}} */
export function checkSecrets(composePath) {
  const missing = [];
  for (const s of secretFiles(composePath)) {
    let st;
    try {
      st = lstatSync(s.path);
    } catch (e) {
      // No poder mirar no es «falta»: decirlo así mandaría a regenerar secretos que existen.
      if (e?.code === "EACCES" || e?.code === "EPERM")
        throw new NotChecked(`sin permiso para entrar en ${dirname(s.path)}: ejecútalo como el dueño de esa carpeta`);
      missing.push({ ...s, why: "no existe" });
      continue;
    }
    if (st.isSymbolicLink()) missing.push({ ...s, why: "es un enlace simbólico" });
    else if (!st.isFile()) missing.push({ ...s, why: "no es un fichero regular" });
  }
  return { ok: missing.length === 0, missing };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--compose");
  const here = dirname(fileURLToPath(import.meta.url));
  const compose = i > 0 ? process.argv[i + 1] : resolve(here, "../docker-compose.yml");
  let r;
  try {
    r = checkSecrets(compose);
  } catch (e) {
    const why = e instanceof NotChecked ? e.message : `no se pudo leer ${compose} (${e?.code ?? e?.name ?? "error"})`;
    console.error(`check-secrets: NO COMPROBADO, ${why}`);
    process.exit(2);
  }
  if (r.ok) {
    console.log("check-secrets: OK, todos los ficheros de secreto del compose existen");
    process.exit(0);
  }
  for (const m of r.missing) console.error(`check-secrets: FALTA ${m.name} → ${m.path} (${m.why})`);
  console.error("check-secrets: ejecuta infrastructure/scripts/init-secrets.sh (idempotente) antes de desplegar");
  process.exit(1);
}
