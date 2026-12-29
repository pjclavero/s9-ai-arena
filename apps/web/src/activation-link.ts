/**
 * W-13 · Enlace de activación de una cuenta creada por un administrador: `<origen>/#/activate/<token>`.
 *
 * Como el de invitación a un torneo (tournament-invitation.ts): el token va en el fragmento, que el navegador no manda
 * al servidor ni en `Referer`. Al abrirlo se guarda en `sessionStorage` (sólo esta pestaña, para que recargar no lo
 * pierda) y se quita de la barra y de la entrada del historial. A la API sólo viaja en el cuerpo de un POST.
 */
const KEY = "s9.accountActivation";
const PREFIX = "#/activate/";
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
export const ACTIVATE_ROUTE = "#/activate";

/** Copia en memoria: vale aunque el navegador no deje usar `sessionStorage`. */
let current: string | null = null;

export function activationLink(token: string): string {
  const { origin, pathname } = window.location;
  return `${origin}${pathname}${PREFIX}${token}`;
}

export function clearActivation(): void {
  current = null;
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // nada que borrar
  }
}

export function pendingActivation(): string | null {
  if (current) return current;
  try {
    return window.sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/**
 * Si la dirección es un enlace de activación, guarda su token, limpia la barra y devuelve la ruta limpia. Un enlace
 * cortado también se limpia, y olvida el que hubiera: no se activa una cuenta distinta de la que se pidió.
 */
export function captureActivationFromLocation(): string | null {
  const { hash, pathname, search } = window.location;
  if (!hash.startsWith(PREFIX)) return null;
  const token = hash.slice(PREFIX.length).replace(/\/$/, "");
  clearActivation();
  if (TOKEN.test(token)) {
    current = token;
    try {
      window.sessionStorage.setItem(KEY, token);
    } catch {
      // queda la copia en memoria
    }
  }
  window.history.replaceState(window.history.state, "", `${pathname}${search}${ACTIVATE_ROUTE}`);
  return ACTIVATE_ROUTE;
}
