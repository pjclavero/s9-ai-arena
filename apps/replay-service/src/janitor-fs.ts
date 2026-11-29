/**
 * V1 REPLAYS · PR-6 · Operaciones de fichero del janitor con FALLO SEGURO.
 *
 * El janitor sólo toca ficheros DENTRO del volumen de replays (`REPLAYS_DIR`) y con nombres CANÓNICOS que él
 * mismo construye a partir de identificadores validados (UUID + intento); nunca usa una ruta leída de la BD.
 * Antes de mover o borrar:
 *  - la raíz y sus subdirectorios (`.partial/`, `.trash/`, `.quarantine/`) se resuelven con `realpath` y deben
 *    ser directorios reales (no enlaces simbólicos) bajo la raíz canónica;
 *  - el fichero se examina con `lstat`: un enlace simbólico, un directorio o cualquier cosa que no sea un
 *    fichero regular se RECHAZA (`UnsafePathError`) y no se toca;
 *  - para borrar, se abre con `O_NOFOLLOW` y se compara `dev`/`ino` con el `lstat` (si cambió entre medias,
 *    no se borra);
 *  - mover = `link` + `unlink` (nunca sobrescribe: un destino existente es un conflicto, no una pisada);
 *  - R355-02 · justo antes de cada `unlink` y `link` se REVALIDAN la raíz y el directorio implicado (`lstat` sin
 *    seguir enlaces, mismo `dev`/`ino` que al abrir y `realpath` igual): si alguien sustituyó `.trash`, `.partial`,
 *    `.quarantine` o la raíz por un enlace u otro directorio a mitad de pasada, `UnsafePathError("dir_changed")` y
 *    el janitor ABORTA la pasada (no sigue «con lo demás»).
 * Ante cualquier duda: no se borra y se registra.
 */
import { constants, promises as fsp, type Stats } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { PARTIAL_DIR } from "./s9r/recorder.js";

export const TRASH_DIR = ".trash";
export const QUARANTINE_DIR = ".quarantine";
export { PARTIAL_DIR };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** `<battleId>.<intento>.s9r|s9v`: nombre de un fichero publicado. */
export const FINAL_RE = new RegExp(`^(${UUID})\\.(\\d{1,9})\\.(s9r|s9v)$`);
/** `<battleId>.<intento>.<owner8>.s9r|s9v.part[.failed]`: parcial de un intento. */
export const PARTIAL_RE = new RegExp(`^(${UUID})\\.(\\d{1,9})\\.([0-9a-f]{8})\\.(s9r|s9v)\\.part(\\.failed)?$`);
/** Formato anterior (corte D-OP-30): se cuenta como `legacy` y NO se toca. */
export const LEGACY_RE = /\.replay(\.json)?$/;

export function finalName(battleId: string, attempt: number, kind: "s9r" | "s9v"): string {
  const name = `${battleId}.${attempt}.${kind}`;
  if (!FINAL_RE.test(name)) throw new UnsafePathError("bad_name", "nombre canónico inválido");
  return name;
}

export class UnsafePathError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UnsafePathError";
    this.code = code;
  }
}

export type FileState = { kind: "absent" } | { kind: "file"; st: Stats } | { kind: "unsafe"; code: string };

function isEnoent(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** Un directorio del volumen cambió (enlace, otro inodo, otra ruta real): la pasada debe abortarse. */
export const DIR_CHANGED = "dir_changed";

export function isDirChanged(e: unknown): boolean {
  return e instanceof UnsafePathError && e.code === DIR_CHANGED;
}

export class SafeVolume {
  /** Identidad (`dev`/`ino`) de cada directorio canónico, tomada al abrir. */
  private readonly ids = new Map<string, { dev: number; ino: number }>();

  private constructor(
    readonly root: string,
    private readonly dirs: Map<string, string>,
  ) {}

  /** R355-02 · El directorio `d` (y la raíz) siguen siendo los que se abrieron; si no, `dir_changed`. */
  async assertDir(d: string): Promise<void> {
    for (const p of new Set([this.root, d])) {
      const id = this.ids.get(p);
      if (!id) throw new UnsafePathError(DIR_CHANGED, "directorio fuera del volumen");
      let st: Stats;
      try {
        st = await fsp.lstat(p);
      } catch {
        throw new UnsafePathError(DIR_CHANGED, "un directorio del volumen desapareció durante la pasada");
      }
      if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== id.dev || st.ino !== id.ino) {
        throw new UnsafePathError(DIR_CHANGED, "un directorio del volumen cambió durante la pasada");
      }
      if ((await fsp.realpath(p)) !== p)
        throw new UnsafePathError(DIR_CHANGED, "un directorio del volumen se sale de él");
    }
  }

  /** Abre el volumen: `dir` debe existir y ser un directorio real; los subdirectorios se crean si faltan. */
  static async open(dir: string): Promise<SafeVolume> {
    const root = await fsp.realpath(dir);
    const st = await fsp.lstat(root);
    if (!st.isDirectory()) throw new UnsafePathError("root_not_dir", "el volumen de replays no es un directorio");
    const vol = new SafeVolume(root, new Map([["", root]]));
    vol.ids.set(root, { dev: st.dev, ino: st.ino });
    for (const sub of [PARTIAL_DIR, TRASH_DIR, QUARANTINE_DIR]) await vol.ensureSubdir(sub);
    return vol;
  }

  private async ensureSubdir(name: string): Promise<void> {
    const p = join(this.root, name);
    let st: Stats;
    try {
      st = await fsp.lstat(p);
    } catch (e) {
      if (!isEnoent(e)) throw e;
      await fsp.mkdir(p, { mode: 0o750 });
      st = await fsp.lstat(p);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UnsafePathError("subdir_unsafe", `${name} no es un directorio real del volumen`);
    }
    if ((await fsp.realpath(p)) !== p) throw new UnsafePathError("subdir_unsafe", `${name} se sale del volumen`);
    this.dirs.set(name, p);
    this.ids.set(p, { dev: st.dev, ino: st.ino });
  }

  /** Directorio canónico ("" = raíz, `.partial`, `.trash`, `.quarantine`). */
  dir(name: "" | typeof PARTIAL_DIR | typeof TRASH_DIR | typeof QUARANTINE_DIR): string {
    const d = this.dirs.get(name);
    if (!d) throw new UnsafePathError("subdir_unknown", `subdirectorio no abierto: ${name}`);
    return d;
  }

  /** Ruta de `name` dentro de `sub`; `name` es un NOMBRE (sin separadores ni `..`). */
  path(sub: "" | typeof PARTIAL_DIR | typeof TRASH_DIR | typeof QUARANTINE_DIR, name: string): string {
    if (!name || name === "." || name === ".." || name.includes(sep) || name.includes("/") || name.includes("\0")) {
      throw new UnsafePathError("bad_name", "nombre de fichero inválido");
    }
    return join(this.dir(sub), name);
  }

  /** ¿Está `p` directamente en uno de los directorios canónicos del volumen? */
  private inside(p: string): boolean {
    const d = dirname(p);
    for (const v of this.dirs.values()) if (v === d) return true;
    return false;
  }

  /** Estado de un fichero sin seguir enlaces: ausente, fichero regular o inseguro (enlace, directorio…). */
  async stat(p: string): Promise<FileState> {
    if (!this.inside(p)) return { kind: "unsafe", code: "outside_volume" };
    let st: Stats;
    try {
      st = await fsp.lstat(p);
    } catch (e) {
      if (isEnoent(e)) return { kind: "absent" };
      return { kind: "unsafe", code: "stat_failed" };
    }
    if (st.isSymbolicLink()) return { kind: "unsafe", code: "symlink" };
    if (!st.isFile()) return { kind: "unsafe", code: "not_regular" };
    return { kind: "file", st };
  }

  /** Borra un fichero regular del volumen. Ausente = idempotente (false). Inseguro = `UnsafePathError`. */
  async unlinkSafe(p: string): Promise<boolean> {
    const s = await this.stat(p);
    if (s.kind === "absent") return false;
    if (s.kind === "unsafe") throw new UnsafePathError(s.code, `no se borra ${basename(p)}: ${s.code}`);
    let fh: fsp.FileHandle | undefined;
    try {
      fh = await fsp.open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const now = await fh.stat();
      if (now.dev !== s.st.dev || now.ino !== s.st.ino || !now.isFile()) {
        throw new UnsafePathError("changed", `no se borra ${basename(p)}: cambió durante la comprobación`);
      }
    } catch (e) {
      if (e instanceof UnsafePathError) throw e;
      if (isEnoent(e)) return false;
      throw new UnsafePathError(
        (e as NodeJS.ErrnoException).code === "ELOOP" ? "symlink" : "open_failed",
        `no se borra ${basename(p)}`,
      );
    } finally {
      await fh?.close().catch(() => undefined);
    }
    await this.assertDir(dirname(p));
    try {
      await fsp.unlink(p);
    } catch (e) {
      if (isEnoent(e)) return false;
      throw e;
    }
    return true;
  }

  /**
   * Mueve un fichero regular a `toSub` sin sobrescribir (`link` + `unlink`). Ausente = false. Destino existente:
   * si es el MISMO fichero (mismo inodo: un movimiento anterior a medias) se completa; si no, `UnsafePathError`.
   */
  async moveSafe(
    p: string,
    toSub: typeof TRASH_DIR | typeof QUARANTINE_DIR | "",
    name = basename(p),
  ): Promise<boolean> {
    const s = await this.stat(p);
    if (s.kind === "absent") return false;
    if (s.kind === "unsafe") throw new UnsafePathError(s.code, `no se mueve ${basename(p)}: ${s.code}`);
    const dest = this.path(toSub, name);
    await this.assertDir(dirname(p));
    await this.assertDir(dirname(dest));
    try {
      await fsp.link(p, dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const d = await this.stat(dest);
      if (d.kind !== "file" || d.st.ino !== s.st.ino || d.st.dev !== s.st.dev) {
        throw new UnsafePathError("target_exists", `el destino ${name} ya existe y es otro fichero`);
      }
    }
    await this.assertDir(dirname(p));
    await fsp.unlink(p);
    await syncDir(dirname(dest));
    await syncDir(dirname(p));
    return true;
  }

  /** Lista un directorio canónico con el tipo de cada entrada (sin seguir enlaces). */
  async list(sub: "" | typeof PARTIAL_DIR | typeof TRASH_DIR | typeof QUARANTINE_DIR) {
    return fsp.readdir(this.dir(sub), { withFileTypes: true });
  }
}

async function syncDir(dir: string): Promise<void> {
  const fh = await fsp.open(dir, "r");
  try {
    await fh.sync();
  } catch {
    /* algunos sistemas de ficheros no admiten fsync de directorio */
  } finally {
    await fh.close();
  }
}
