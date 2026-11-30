/**
 * V1 MOD-WEB + sesiones · Proyección REDACTADA de una sesión para «Mi cuenta».
 *
 * El usuario ve sus sesiones activas para reconocerlas (y cerrar las que no reconozca), no para obtener datos de red:
 *  - la IP sale TRUNCADA: IPv4 a /24 (`203.0.113.*`), IPv6 a /48 (`2001:db8:85a3:*`); una IPv4 mapeada en IPv6
 *    (`::ffff:a.b.c.d`) se trata como IPv4. Nada que no parezca una IP se devuelve (null);
 *  - el agente de usuario NUNCA sale en crudo (puede llevar versiones exactas, extensiones o identificadores de
 *    dispositivo): sólo la familia de navegador o cliente y la de sistema, de una lista cerrada (`Firefox · Linux`).
 * La fila completa sigue en BD para auditoría; esto es sólo lo que viaja a la web.
 */

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** IP truncada (ver cabecera) o null si no es una IP reconocible. */
export function truncateIp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let ip = raw.trim();
  if (!ip || ip.length > 64) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1];
  const v4 = IPV4_RE.exec(ip);
  if (v4) {
    const parts = v4.slice(1, 5).map(Number);
    if (parts.some((n) => n > 255)) return null;
    return `${parts[0]}.${parts[1]}.${parts[2]}.*`;
  }
  if (ip.includes(":") && /^[0-9a-f:]+$/i.test(ip)) {
    // Expande `::` lo justo para tomar los tres primeros grupos (/48).
    const [head, tail] = ip.split("::", 2);
    if (ip.split("::").length > 2) return null;
    const h = head ? head.split(":") : [];
    const t = tail !== undefined && tail !== "" ? tail.split(":") : [];
    if (h.some((g) => g.length > 4) || t.some((g) => g.length > 4)) return null;
    const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
    if (groups.length !== 8 || groups.some((g) => g === "")) return null;
    return `${groups
      .slice(0, 3)
      .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""))
      .join(":")}:*`;
  }
  return null;
}

/** Lista CERRADA de familias: el orden importa (Edge y Opera dicen «Chrome»; Chrome dice «Safari»). */
const CLIENTS: ReadonlyArray<[RegExp, string]> = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\bOPR\/|\bOpera\b/, "Opera"],
  [/\bFirefox\/|\bFxiOS\//, "Firefox"],
  [/\bChrome\/|\bCriOS\/|\bChromium\//, "Chrome"],
  [/\bSafari\//, "Safari"],
  [/^curl\//i, "curl"],
  [/\bpython-requests\/|\bpython-httpx\/|\baiohttp\//i, "Python"],
  [/\bnode-fetch\/|\bundici\b|\bnode\b/i, "Node.js"],
];
const SYSTEMS: ReadonlyArray<[RegExp, string]> = [
  [/\bAndroid\b/, "Android"],
  [/\biPhone\b|\biPad\b|\biOS\b/, "iOS"],
  [/\bWindows\b/, "Windows"],
  [/\bMac OS X\b|\bMacintosh\b/, "macOS"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bLinux\b|\bX11\b/, "Linux"],
];

/** Agente redactado: «Cliente · Sistema», «Cliente», «Sistema» o «Desconocido». Nunca el texto original. */
export function redactUserAgent(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "Desconocido";
  const ua = raw.slice(0, 512);
  const client = CLIENTS.find(([re]) => re.test(ua))?.[1];
  const system = SYSTEMS.find(([re]) => re.test(ua))?.[1];
  if (client && system) return `${client} · ${system}`;
  return client ?? system ?? "Desconocido";
}

/** Sesión tal como la ve su dueño en «Mi cuenta». `current` = la del token con que pregunta. */
export function sessionViewToJson(s: Record<string, unknown>, currentSessionId: string | undefined) {
  return {
    id: s.id,
    createdAt: (s.created_at as Date).toISOString(),
    lastSeenAt: (s.last_seen_at as Date).toISOString(),
    // CONTRATO 0.37.0 · `userAgent` deja de ser el texto crudo: es la familia redactada.
    userAgent: redactUserAgent(s.user_agent),
    ip: truncateIp(s.ip),
    current: !!currentSessionId && s.id === currentSessionId,
  };
}
