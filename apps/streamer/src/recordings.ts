/**
 * EQ5b · §7/§8 · Grabaciones MP4 del modo `record` y su retención.
 *
 * Reglas DURAS de la retención (encargo §8):
 *  - sólo se consideran ficheros REGULARES (lstat, nunca enlaces) directamente
 *    en el directorio de grabación, sin recursión, cuyo nombre es exactamente
 *    el que produce ffmpeg.ts (`broadcast-<ISO>.mp4`);
 *  - NUNCA el fichero que se está grabando (ni el que ffmpeg aún está cerrando);
 *  - NUNCA una grabación protegida (MB-045): la lista la manda la API, que guarda la protección;
 *  - NUNCA replays ni ningún otro fichero (los replays viven en el directorio
 *    PADRE del volumen: aquí no se sale de `recordDir`);
 *  - cada borrado se devuelve con nombre, tamaño, fecha y motivo para que la API
 *    lo audite (el streamer no tiene BD).
 */
import { lstatSync, readdirSync, statfsSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";

export const RECORDING_NAME = /^broadcast-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.mp4$/;

export interface RecordingInfo {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  inProgress: boolean;
}

export interface RecordingsView {
  files: RecordingInfo[];
  count: number;
  totalBytes: number;
  disk: { totalBytes: number; freeBytes: number } | null;
}

/** Ficheros que se están escribiendo: una ruta, un nombre o un conjunto de ellos. */
export type InProgress = string | null | ReadonlySet<string>;

function inProgressNames(p: InProgress): ReadonlySet<string> {
  if (p === null) return new Set();
  return new Set((typeof p === "string" ? [p] : [...p]).map((x) => basename(x)));
}

function scan(dir: string, inProgress: InProgress): (RecordingInfo & { mtimeMs: number })[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const current = inProgressNames(inProgress);
  const out: (RecordingInfo & { mtimeMs: number })[] = [];
  for (const name of names) {
    if (!RECORDING_NAME.test(name)) continue;
    let st;
    try {
      st = lstatSync(join(dir, name));
    } catch {
      continue;
    }
    if (!st.isFile()) continue; // ni enlaces, ni directorios, ni dispositivos
    out.push({
      name,
      sizeBytes: st.size,
      modifiedAt: st.mtime.toISOString(),
      mtimeMs: st.mtimeMs,
      inProgress: current.has(name),
    });
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

export function listRecordings(dir: string, inProgress: InProgress): RecordingsView {
  const files = scan(dir, inProgress);
  let disk: RecordingsView["disk"] = null;
  try {
    const s = statfsSync(dir);
    disk = { totalBytes: Number(s.blocks) * Number(s.bsize), freeBytes: Number(s.bavail) * Number(s.bsize) };
  } catch {
    disk = null;
  }
  return {
    files: files.map(({ mtimeMs: _m, ...f }) => f),
    count: files.length,
    totalBytes: files.reduce((a, f) => a + f.sizeBytes, 0),
    disk,
  };
}

export interface RetentionPolicy {
  /** Días de antigüedad máxima (null = sin límite por edad). */
  maxAgeDays: number | null;
  /** Tamaño total máximo de las grabaciones en bytes (null = sin límite). */
  maxTotalBytes: number | null;
}

export interface RetentionDeletion {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  reason: "age" | "size";
}

export interface RetentionResult {
  dryRun: boolean;
  deleted: RetentionDeletion[];
  errors: { name: string; error: string }[];
  keptCount: number;
  keptBytes: number;
  /** Grabaciones de la carpeta que no se han tocado por estar protegidas. */
  protectedKept: number;
  /** Tocaba borrarlas y no dio tiempo: caen en la siguiente pasada. */
  pending: number;
}

export function validateRetentionPolicy(p: unknown): RetentionPolicy | string {
  if (!p || typeof p !== "object") return "política de retención inválida";
  const o = p as Record<string, unknown>;
  const age = o.maxAgeDays ?? null;
  const size = o.maxTotalBytes ?? null;
  if (age !== null && (!Number.isInteger(age) || (age as number) < 1 || (age as number) > 3650)) {
    return "maxAgeDays debe ser un entero entre 1 y 3650";
  }
  if (size !== null && (!Number.isSafeInteger(size) || (size as number) < 1024 * 1024)) {
    return "maxTotalBytes debe ser un entero de al menos 1 MiB";
  }
  if (age === null && size === null) return "la política necesita edad o tamaño máximo";
  return { maxAgeDays: age as number | null, maxTotalBytes: size as number | null };
}

/** Cede el paso entre borrado y borrado: no frena una emisión y deja entrar una protección de última hora. */
const breathe = () => new Promise((r) => setImmediate(r));

/** Aplica la política. `dryRun` calcula sin borrar. */
export async function applyRetention(
  dir: string,
  policy: RetentionPolicy,
  inProgress: InProgress,
  opts: {
    now?: number;
    dryRun?: boolean;
    unlink?: (path: string) => void;
    protectedNames?: ReadonlySet<string>;
    /** La orden ha caducado: no se borra nada más (se mira antes de CADA borrado). */
    expired?: () => boolean;
    /** Se ha protegido con la orden ya en marcha (se mira antes de CADA borrado). */
    vetoed?: (name: string) => boolean;
  } = {},
): Promise<RetentionResult> {
  const now = opts.now ?? Date.now();
  const dryRun = opts.dryRun === true;
  const unlink = opts.unlink ?? unlinkSync;
  const all = scan(dir, inProgress);
  const isProtected = (name: string) => opts.protectedNames?.has(name) === true;
  const candidates = all.filter((f) => !f.inProgress && !isProtected(f.name));
  const plan: RetentionDeletion[] = [];
  const doomed = new Set<string>();

  if (policy.maxAgeDays !== null) {
    const limit = now - policy.maxAgeDays * 86_400_000;
    for (const f of candidates) {
      if (f.mtimeMs < limit) {
        plan.push({ name: f.name, sizeBytes: f.sizeBytes, modifiedAt: f.modifiedAt, reason: "age" });
        doomed.add(f.name);
      }
    }
  }
  if (policy.maxTotalBytes !== null) {
    // El fichero en curso y los protegidos cuentan para el total aunque no se puedan borrar.
    let total = all.filter((f) => !doomed.has(f.name)).reduce((a, f) => a + f.sizeBytes, 0);
    for (const f of candidates) {
      if (total <= policy.maxTotalBytes) break;
      if (doomed.has(f.name)) continue;
      plan.push({ name: f.name, sizeBytes: f.sizeBytes, modifiedAt: f.modifiedAt, reason: "size" });
      doomed.add(f.name);
      total -= f.sizeBytes;
    }
  }

  const deleted: RetentionDeletion[] = [];
  const errors: { name: string; error: string }[] = [];
  const vetoed = new Set<string>();
  for (const d of plan) {
    if (dryRun) {
      deleted.push(d);
      continue;
    }
    await breathe();
    if (opts.expired?.()) break;
    if (opts.vetoed?.(d.name)) {
      vetoed.add(d.name);
      continue;
    }
    const path = join(dir, d.name);
    try {
      // Re-comprobación justo antes de borrar: sigue siendo un fichero regular.
      if (!lstatSync(path).isFile()) throw new Error("ya no es un fichero regular");
      unlink(path);
      deleted.push(d);
    } catch (e) {
      errors.push({ name: d.name, error: (e as Error).message.slice(0, 200) });
    }
  }
  const kept = all.filter((f) => !deleted.some((d) => d.name === f.name));
  return {
    dryRun,
    deleted,
    errors,
    keptCount: kept.length,
    keptBytes: kept.reduce((a, f) => a + f.sizeBytes, 0),
    protectedKept: all.filter((f) => isProtected(f.name) || vetoed.has(f.name)).length,
    pending: plan.length - deleted.length - errors.length - vetoed.size,
  };
}

export type DeleteSkipReason = "invalid_name" | "not_found" | "in_progress" | "expired" | "protected" | "error";

export interface DeleteResult {
  deleted: { name: string; sizeBytes: number; modifiedAt: string }[];
  skipped: { name: string; reason: DeleteSkipReason }[];
}

/**
 * MB-045 · Borra las grabaciones elegidas a mano. Mismas reglas que la retención: sólo el nombre exacto de ffmpeg y
 * sólo ficheros regulares. Antes de CADA borrado se mira si está en curso, si la han protegido entretanto y si la orden
 * sigue vigente. Entre esas comprobaciones y el borrado no hay esperas, así que nada cambia en medio.
 */
export async function deleteRecordings(
  dir: string,
  names: readonly string[],
  inProgress: () => InProgress,
  opts: { unlink?: (path: string) => void; expired?: () => boolean; vetoed?: (name: string) => boolean } = {},
): Promise<DeleteResult> {
  const unlink = opts.unlink ?? unlinkSync;
  const out: DeleteResult = { deleted: [], skipped: [] };
  for (const name of new Set(names)) {
    await breathe();
    if (opts.expired?.()) {
      out.skipped.push({ name, reason: "expired" });
      continue;
    }
    if (!RECORDING_NAME.test(name)) {
      out.skipped.push({ name, reason: "invalid_name" });
      continue;
    }
    if (inProgressNames(inProgress()).has(name)) {
      out.skipped.push({ name, reason: "in_progress" });
      continue;
    }
    if (opts.vetoed?.(name)) {
      out.skipped.push({ name, reason: "protected" });
      continue;
    }
    const path = join(dir, name);
    try {
      const st = lstatSync(path);
      if (!st.isFile()) {
        out.skipped.push({ name, reason: "invalid_name" });
        continue;
      }
      unlink(path);
      out.deleted.push({ name, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() });
    } catch (e) {
      out.skipped.push({ name, reason: (e as NodeJS.ErrnoException).code === "ENOENT" ? "not_found" : "error" });
    }
  }
  return out;
}

/** Lista de nombres de grabación recibida de la API; `null` si no lo es. */
export function parseRecordingNames(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return v.every((n) => typeof n === "string" && RECORDING_NAME.test(n)) ? (v as string[]) : null;
}
