/**
 * R361 (ADM-8) · Identificador OPACO de cada proceso del janitor en `replay_janitor_state.owner`.
 *
 * Antes era `replay-service:<hostname>:<pid>`: el nombre de la máquina (o del contenedor) y el pid llegaban a la web
 * por `GET /admin/replays/janitor`. Ahora es `replay-service:` más el prefijo de 16 hex de un SHA-256 de hostname, pid
 * y 16 bytes aleatorios del proceso: sigue siendo único por proceso (la tabla lo usa como clave), pero no revela la
 * topología y no se puede invertir. El contrato no cambia: es un string.
 *
 * `publicOwner` es la defensa para las filas ANTIGUAS que ya estén en la tabla: lo que no tiene el formato opaco se
 * publica como su hash (nunca tal cual).
 */
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";

export const OPAQUE_OWNER_RE = /^replay-service:[0-9a-f]{16}$/;

export function opaqueOwner(raw: string): string {
  return `replay-service:${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
}

/** Identificador nuevo para ESTE proceso (único: hostname + pid + sal aleatoria). */
export function newJanitorOwner(): string {
  return opaqueOwner(`${hostname()}:${process.pid}:${randomBytes(16).toString("hex")}`);
}

/** Lo que se publica de un `owner` guardado: tal cual si ya es opaco; si no (fila antigua), su hash. */
export function publicOwner(stored: string): string {
  return OPAQUE_OWNER_RE.test(stored) ? stored : opaqueOwner(stored);
}
