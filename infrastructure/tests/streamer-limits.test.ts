// V1 · D-OP-26 · Límite de CPU y prioridad efectiva del streamer.
// Contrato: el streamer (Chromium + ffmpeg) NO puede ocupar la VM entera ni competir en
// igualdad con los servicios críticos. Se comprueba sobre el YAML y, si el CLI de
// `docker compose` está disponible (funciona sin daemon), sobre la configuración resuelta.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const here = dirname(fileURLToPath(import.meta.url));
const COMPOSE_PATH = join(here, "..", "docker-compose.yml");
const doc = parse(readFileSync(COMPOSE_PATH, "utf8"), { merge: true });
const services: Record<string, any> = doc.services;
const CRITICOS = ["api", "postgres", "tournament-worker", "gateway"];

/** Tamaño de memoria de Compose («4G», «1536M», «512m»…) en bytes; NaN si no se entiende. */
function bytesOf(v: unknown): number {
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?$/i.exec(String(v ?? "").trim());
  if (!m) return Number.NaN;
  const exp = { "": 0, k: 1, m: 2, g: 3, t: 4 }[m[2].toLowerCase() as "" | "k" | "m" | "g" | "t"];
  return Math.round(Number(m[1]) * 1024 ** exp);
}
// R327-02 · en 0.5.0 la memoria del streamer es la de main (4G): este PR NO la cambia. Bajarla es de #335,
// que queda fuera de 0.5.0; por eso aquí sólo se exige que no SUBA (techo), no un valor fijo que choque con él.
const MEMORIA_MAX_STREAMER = 4 * 1024 ** 3;

/** R327-01 · ¿Hay CLI de `docker compose`? (no necesita daemon). ENOENT o plugin ausente = no hay herramienta. */
function composeDisponible(): boolean {
  const r = spawnSync("docker", ["compose", "version"], { encoding: "utf8", timeout: 30_000 });
  return !r.error && r.status === 0;
}

describe("streamer: límite de CPU y prioridad (D-OP-26)", () => {
  it("el techo de CPU es 4,5 (no la VM entera: 6) y conserva memoria y pids", () => {
    const l = services.streamer.deploy.resources.limits;
    expect(Number(l.cpus)).toBe(4.5);
    const mem = bytesOf(l.memory);
    expect(mem, `memory=${l.memory}`).toBeGreaterThan(0);
    expect(mem, "la memoria del streamer no sube por encima de la de main (4G)").toBeLessThanOrEqual(
      MEMORIA_MAX_STREAMER,
    );
    expect(l.pids).toBe(512);
  });

  it("cpu_shares del streamer es estrictamente menor que el de cada servicio crítico", () => {
    const shares = services.streamer.cpu_shares;
    expect(shares).toBeTypeOf("number");
    expect(shares).toBeGreaterThanOrEqual(2); // mínimo del kernel
    for (const n of CRITICOS) {
      expect(services[n], `${n} existe`).toBeDefined();
      // Sin cpu_shares declarado el servicio usa el 1024 por defecto de Docker.
      const crit = services[n].cpu_shares ?? 1024;
      expect(shares, `streamer debe pesar menos que ${n}`).toBeLessThan(crit);
    }
  });

  it("oom_score_adj del streamer es positivo y mayor que el de los críticos", () => {
    const adj = services.streamer.oom_score_adj;
    expect(adj).toBeGreaterThan(0);
    expect(adj).toBeLessThanOrEqual(1000);
    for (const n of CRITICOS) expect(adj).toBeGreaterThan(services[n].oom_score_adj ?? 0);
  });

  it("los servicios críticos no cambian de prioridad por este PR (sin cpu_shares propios)", () => {
    for (const n of CRITICOS) expect(services[n].cpu_shares, n).toBeUndefined();
  });

  it("[R327-01-bytes] el conversor de memoria entiende las unidades de Compose", () => {
    expect(bytesOf("4G")).toBe(4 * 1024 ** 3);
    expect(bytesOf("1536M")).toBe(1536 * 1024 ** 2);
    expect(bytesOf("512m")).toBe(512 * 1024 ** 2);
    expect(bytesOf("4294967296")).toBe(4 * 1024 ** 3);
    expect(bytesOf("mucho")).toBeNaN();
    expect(bytesOf("5G")).toBeGreaterThan(MEMORIA_MAX_STREAMER);
  });

  // R327-01 · antes un `catch { return; }` se tragaba CUALQUIER error de `docker compose config` y el test salía
  // verde sin comprobar nada. Ahora: sin la herramienta, el test se SALTA (se ve como skipped, no como verde); con
  // ella, un fallo de `config` es un fallo del test.
  it.skipIf(!composeDisponible())(
    "[R327-01-compose-config] docker compose config resuelve cpus/cpu_shares/oom_score_adj del streamer",
    () => {
      const out = execFileSync(
        "docker",
        ["compose", "-f", COMPOSE_PATH, "--profile", "streaming", "config", "--format", "json"],
        {
          encoding: "utf8",
          env: { ...process.env, POSTGRES_PASSWORD: "x" },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 60_000,
        },
      );
      const s = JSON.parse(out).services.streamer;
      expect(Number(s.cpu_shares)).toBe(128);
      expect(Number(s.oom_score_adj)).toBe(500);
      expect(Number(s.deploy.resources.limits.cpus)).toBe(4.5);
      const mem = bytesOf(s.deploy.resources.limits.memory);
      expect(mem).toBeGreaterThan(0);
      expect(mem).toBeLessThanOrEqual(MEMORIA_MAX_STREAMER);
    },
  );
});
