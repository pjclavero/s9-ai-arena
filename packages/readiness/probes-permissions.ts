/**
 * TD-060 · Permisos de `infrastructure/.env` y de `infrastructure/secrets/` en el host.
 *
 * SÓLO LECTURA y sólo metadatos: `stat`, `lstat` y la lista de nombres. Nunca abre
 * ni lee el contenido de un secreto, y la salida lleva rutas relativas al repositorio.
 *
 * Regla: el `.env` puede ser 0600 o 0640 (nada para otros, sin escritura de grupo); la
 * carpeta, 0700; cada secreto, sin ningún bit para grupo ni otros. Quedan fuera las
 * claves públicas SSH (`*.pub`), los ficheros versionados y, en `tls/`, el certificado.
 * Cualquier otra subcarpeta es una infracción: no se mira por dentro y se dice cuál es.
 */
import { lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ReadinessProbes } from "./engine.ts";

const ENV_REL = "infrastructure/.env";
const DIR_REL = "infrastructure/secrets";
/** Lo que no es secreto dentro de la carpeta. */
const NOT_SECRET = /^(README\.md|\.gitignore|.*\.pub)$/;

type Permissions = Awaited<ReturnType<ReadinessProbes["hostPermissions"]>>;

const octal = (mode: number) => (mode & 0o777).toString(8).padStart(4, "0");

/** @param repoRoot raíz del repositorio instalado. Vacía = no se mira, y se dice. */
export function hostPermissionsProbe(repoRoot: string): ReadinessProbes["hostPermissions"] {
  return async () => {
    const violations: Permissions["violations"] = [];
    let checked = 0;
    // No poder terminar de mirar no borra lo que ya se vio mal.
    const notProbed = (reason: string): Permissions => ({ probed: violations.length > 0, checked, violations, reason });
    if (!repoRoot) return notProbed("sin S9_READINESS_REPO no hay carpeta de secretos ni .env que mirar");

    const check = (path: string, mode: number, forbidden: number, expected: string) => {
      checked++;
      if (mode & forbidden) violations.push({ path, mode: octal(mode), expected });
    };
    try {
      check(ENV_REL, statSync(join(repoRoot, ENV_REL)).mode, 0o027, "0600 o 0640");

      const dir = join(repoRoot, DIR_REL);
      const dirStat = lstatSync(dir);
      if (!dirStat.isDirectory()) return notProbed(`${DIR_REL} no es una carpeta real`);
      check(DIR_REL, dirStat.mode, 0o077, "0700");

      let secrets = 0;
      for (const name of readdirSync(dir)) {
        if (NOT_SECRET.test(name)) continue;
        const rel = `${DIR_REL}/${name}`;
        const st = lstatSync(join(dir, name));
        if (st.isFile()) {
          secrets++;
          check(rel, st.mode, 0o077, "0400");
        } else if (st.isSymbolicLink()) {
          // init-secrets.sh sólo admite enlaces a un fichero de la misma carpeta, que ya se mira por su nombre.
          checked++;
          if (readlinkSync(join(dir, name)).includes("/"))
            violations.push({ path: rel, mode: "enlace", expected: "un fichero de la misma carpeta" });
        } else if (name === "tls" && st.isDirectory()) {
          const key = lstatSync(join(dir, "tls", "privkey.pem"), { throwIfNoEntry: false });
          if (key) check(`${rel}/privkey.pem`, key.mode, 0o077, "0600");
        } else {
          // Aquí no se entra: una copia de secretos olvidada en una subcarpeta no se puede dar por mirada.
          checked++;
          violations.push({ path: rel, mode: "inesperado", expected: "sólo ficheros y la carpeta tls" });
        }
      }
      if (secrets === 0) return notProbed(`${DIR_REL} no contiene ningún secreto: no parece la instalación`);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      return notProbed(
        e.code === "EACCES"
          ? "sin permiso para mirar: ejecútalo como el dueño de infrastructure/secrets"
          : `no se pudo mirar (${e.code ?? e.name})`,
      );
    }
    return { probed: true, checked, violations };
  };
}
