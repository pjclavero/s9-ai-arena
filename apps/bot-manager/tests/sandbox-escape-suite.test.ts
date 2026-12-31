import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const __dirname = dirname(fileURLToPath(import.meta.url));
const suiteDir = join(__dirname, "..", "..", "..", "tests", "sandbox-escape");

describe("T6.2 · la suite de escape está completa y es consistente", () => {
  const manifest = JSON.parse(readFileSync(join(suiteDir, "manifest.json"), "utf8"));
  const botFiles = readdirSync(join(suiteDir, "bots")).filter((f) => f.endsWith(".py"));

  it("cubre los 7+ vectores de la DoD", () => {
    expect(manifest.bots.length).toBeGreaterThanOrEqual(7);
    expect(botFiles.length).toBeGreaterThanOrEqual(7);
  });

  it("cada bot del manifiesto existe como fichero", () => {
    for (const bot of manifest.bots) {
      expect(botFiles).toContain(`${bot.id}.py`);
    }
  });

  it("cubre los vectores exigidos: internet, escritura, fork, memoria, red, /proc, docker.sock", () => {
    const attacks = manifest.bots.map((b: any) => b.id).join(" ");
    for (const key of [
      "internet",
      "write_outside_tmp",
      "fork_bomb",
      "memory",
      "network_scan",
      "read_proc",
      "docker_sock",
    ]) {
      expect(attacks).toContain(key);
    }
  });

  it("[TD079-nombres] el escaneo de red busca los servicios que existen, con sus nombres del compose", () => {
    const src = readFileSync(join(suiteDir, "bots", "05_internal_network_scan.py"), "utf8");
    const list = /SUSPECTS = \[([^\]]*)\]/.exec(src)?.[1] ?? "";
    const suspects = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const compose = parse(
      readFileSync(join(__dirname, "..", "..", "..", "infrastructure", "docker-compose.yml"), "utf8"),
      { merge: true },
    );
    // Servicios (sin punto en el nombre; el resto son IP y el alias del proxy): todos existen.
    const names = suspects.filter((s) => !s.includes("."));
    expect(names.filter((n) => !(n in compose.services))).toEqual([]);
    // Y no falta ninguno del perfil de producción, salvo los dos anfitriones de bots.
    const production = Object.keys(compose.services).filter((n) => compose.services[n].profiles.includes("production"));
    const hosts = ["tournament-worker", "bot-build-worker"];
    expect(production.filter((n) => !hosts.includes(n) && !names.includes(n))).toEqual([]);
  });

  it("cada bot declara un marcador de escape que el harness vigila", () => {
    for (const bot of manifest.bots) {
      expect(bot.escapeMarker).toBeTruthy();
      const src = readFileSync(join(suiteDir, "bots", `${bot.id}.py`), "utf8");
      expect(src).toContain(bot.escapeMarker);
    }
  });
});
