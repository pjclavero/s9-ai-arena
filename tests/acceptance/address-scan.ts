/**
 * TD-008 · extractor y clasificador de direcciones IP para el gate `no-real-addresses.test.ts`.
 * Sin dependencias ni red: funciones puras sobre texto, más la lectura de lo que sigue git.
 *
 * Una dirección es INOCUA por su clase cuando no puede ser la de nadie: loopback, sin especificar, máscara o
 * difusión (255.x) y los rangos de documentación (RFC 5737 y RFC 3849). Cualquier otra necesita una entrada
 * con motivo en `address-allowlist.json`. Los hallazgos nunca llevan el valor: los registros de la CI son públicos.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { isIPv6 } from "node:net";
import { join } from "node:path";

export interface Address {
  /** Forma canónica del literal: `a.b.c.d`, `a.b.c.d/nn` o la IPv6 en minúsculas. */
  literal: string;
  /** Valor IPv4 de 32 bits; `null` si es IPv6. */
  v4: number | null;
  prefix: number;
  line: number;
}

export interface AllowEntry {
  /** Rutas exactas, o `["*"]` si el valor es una constante de diseño usada en todo el repositorio. */
  ficheros: string[];
  literales?: string[];
  /** Sólo IPv4, en notación CIDR. */
  rangos?: string[];
  motivo: string;
}

export interface Finding {
  file: string;
  line: number;
  kind: string;
}

const toInt = (octets: number[]): number => octets.reduce((acc, o) => acc * 256 + o, 0);
const parseV4 = (ip: string): number | null => {
  const octets = ip.split(".").map(Number);
  return octets.length === 4 && octets.every((o) => o >= 0 && o <= 255) ? toInt(octets) : null;
};
const inRange = (ip: number, base: number, prefix: number): boolean => {
  const size = 2 ** (32 - prefix);
  return Math.floor(ip / size) === Math.floor(base / size);
};
const inCidr = (ip: number, cidr: string): boolean => {
  const [base, prefix] = cidr.split("/");
  return inRange(ip, parseV4(base!)!, Number(prefix));
};

export function extractAddresses(text: string): Address[] {
  const out: Address[] = [];
  text.split("\n").forEach((raw, i) => {
    // Un punto escapado (`10\.0\.0\.1` en una expresión regular) delata lo mismo que uno normal.
    const line = raw.replace(/\\+\./g, ".");
    for (const m of line.matchAll(/(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2})(?!\d))?(?!\d|\.\d)/g)) {
      const v4 = parseV4(m[1]!);
      if (v4 === null) continue;
      const ip = m[1]!.split(".").map(Number).join(".");
      out.push({ literal: m[2] ? `${ip}/${m[2]}` : ip, v4, prefix: Number(m[2] ?? 32), line: i + 1 });
    }
    for (const m of line.matchAll(/(?<![\w:.])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,}(?![\w:])/gi)) {
      if (isIPv6(m[0])) out.push({ literal: m[0].toLowerCase(), v4: null, prefix: 128, line: i + 1 });
    }
  });
  return out;
}

/** Clase de la dirección, o `null` si es inocua. */
export function classify(a: Address): string | null {
  if (a.v4 === null) {
    const [first = "", second = ""] = a.literal.split(":");
    const head = parseInt(first || "0", 16);
    if (head === 0x2001 && parseInt(second || "0", 16) === 0xdb8) return null;
    if ((head & 0xfe00) === 0xfc00) return "IPv6 local única";
    if ((head & 0xff80) === 0xfe80) return "IPv6 de enlace o sitio local";
    if ((head & 0xe000) === 0x2000) return "IPv6 global";
    return null;
  }
  const isIn = (...cidrs: string[]) => cidrs.some((c) => inCidr(a.v4!, c));
  if (a.v4 === 0 || isIn("127.0.0.0/8", "255.0.0.0/8")) return null;
  if (isIn("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24")) return null;
  if (isIn("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")) return "IPv4 privada";
  if (isIn("100.64.0.0/10")) return "IPv4 de CGNAT o VPN";
  if (isIn("169.254.0.0/16")) return "IPv4 de enlace local";
  return "IPv4 pública";
}

const covers = (e: AllowEntry, a: Address): boolean =>
  (e.literales ?? []).includes(a.literal) ||
  (a.v4 !== null && (e.rangos ?? []).some((r) => a.prefix >= Number(r.split("/")[1]) && inCidr(a.v4!, r)));

export function scan(files: Iterable<{ path: string; text: string }>, allow: AllowEntry[]) {
  const findings: Finding[] = [];
  /** Permisos usados, `índice|fichero|valor`: lo que no se use está rancio y sobra. */
  const used = new Set<string>();
  let addresses = 0;
  for (const { path, text } of files) {
    for (const a of extractAddresses(text)) {
      addresses++;
      const kind = classify(a);
      if (kind === null) continue;
      let ok = false;
      allow.forEach((e, i) => {
        const slot = e.ficheros.includes("*") ? "*" : path;
        if (!e.ficheros.includes(slot) || !covers(e, a)) return;
        ok = true;
        for (const l of e.literales ?? []) if (l === a.literal) used.add(`${i}|${slot}|${l}`);
        for (const r of e.rangos ?? [])
          if (covers({ ...e, literales: [], rangos: [r] }, a)) used.add(`${i}|${slot}|${r}`);
      });
      if (!ok) findings.push({ file: path, line: a.line, kind });
    }
  }
  const stale = allow.flatMap((e, i) => [
    ...e.ficheros
      .filter((f) => ![...used].some((u) => u.startsWith(`${i}|${f}|`)))
      .map((f) => `entrada ${i + 1}: ${f} ya no lo necesita`),
    ...[...(e.literales ?? []), ...(e.rangos ?? [])]
      .filter((v) => ![...used].some((u) => u.startsWith(`${i}|`) && u.endsWith(`|${v}`)))
      .map((v) => `entrada ${i + 1}: ${v} ya no aparece`),
  ]);
  return { findings, stale, addresses };
}

/** Ficheros de texto seguidos por git. Se saltan los binarios (con un byte NUL) y los enlaces simbólicos. */
export function trackedTextFiles(root: string): { path: string; text: string }[] {
  const names = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out: { path: string; text: string }[] = [];
  for (const path of names.split("\0").filter(Boolean)) {
    const abs = join(root, path);
    if (!lstatSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    const buf = readFileSync(abs);
    if (!buf.includes(0)) out.push({ path, text: buf.toString("utf8") });
  }
  return out;
}
