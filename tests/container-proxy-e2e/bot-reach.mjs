#!/usr/bin/env node
/**
 * TD-079 · qué alcanza un BOT de verdad en la red `arena` REAL del stack. Corre en el espacio de red del equivalente
 * de bot (misma red, mismo `Dns 0.0.0.0` que el create de ProxyContainerRunner) y sólo mide: el veredicto lo da
 * scripts/ci/assert-container-proxy-e2e.mjs (R14) contra una lista cerrada.
 *
 * Entrada (JSON por stdin): { names: [nombre], ips: [ip], ports: [puerto], fullScan: [ip] }
 * Salida (una línea JSON):
 *   resolved   { nombre: [ip] }  sólo los nombres que resuelven
 *   connected  ["ip:puerto"]     conexiones TCP aceptadas
 *   attempts   { names, tcp }    cuánto se intentó (0 = no se midió)
 *   fullScan   { ip: { scanned, open: [puerto] } }  los 65535 puertos
 */
import dns from "node:dns";
import net from "node:net";
import { readFileSync } from "node:fs";

const { names = [], ips = [], ports = [], fullScan = [] } = JSON.parse(readFileSync(0, "utf8"));
const TIMEOUT_MS = 1500;

const lookup = (h) =>
  new Promise((r) => dns.lookup(h, { all: true }, (e, a) => r(e ? null : a.map((x) => x.address).sort())));
const tcp = (host, port) =>
  new Promise((r) => {
    const s = net.connect({ host, port });
    const end = (ok) => {
      clearTimeout(t);
      s.destroy();
      r(ok);
    };
    const t = setTimeout(() => end(false), TIMEOUT_MS);
    s.on("connect", () => end(true));
    s.on("error", () => end(false));
  });

/** Recorre `items` con `width` intentos a la vez. */
async function each(items, width, fn) {
  const it = items[Symbol.iterator]();
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (let n = it.next(); !n.done; n = it.next()) await fn(n.value);
    }),
  );
}

const out = { resolved: {}, connected: [], attempts: { names: names.length, tcp: 0 }, fullScan: {} };
await each(names, 8, async (n) => {
  const a = await lookup(n);
  if (a) out.resolved[n] = a;
});
const targets = ips.flatMap((ip) => ports.map((p) => [ip, p]));
await each(targets, 100, async ([ip, p]) => {
  out.attempts.tcp++;
  if (await tcp(ip, p)) out.connected.push(`${ip}:${p}`);
});
for (const ip of fullScan) {
  const r = { scanned: 0, open: [] };
  await each(
    Array.from({ length: 65535 }, (_, i) => i + 1),
    400,
    async (p) => {
      r.scanned++;
      if (await tcp(ip, p)) r.open.push(p);
    },
  );
  out.fullScan[ip] = r;
}
out.connected.sort();
console.log(JSON.stringify(out));
