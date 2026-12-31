/**
 * V1 ADM-SETUP · REV352-01 · Preflight de ficheros de secreto (infrastructure/scripts/check-secrets.mjs).
 * Mutante: `M-SETUP-check-secrets-ignora-faltantes` (scripts/v1-web-setup-mutants.mjs).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { checkSecrets, secretFiles } from "../scripts/check-secrets.mjs";

const REPO = resolve(__dirname, "../..");
const SCRIPT = join(REPO, "infrastructure/scripts/check-secrets.mjs");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "check-secrets-"));
  mkdirSync(join(dir, "secrets"));
  writeFileSync(
    join(dir, "compose.yml"),
    [
      "services: {}",
      "secrets:",
      "  jwt_secret: { file: ./secrets/jwt_secret.txt }",
      "  setup_token: { file: ./secrets/setup_token.txt }",
      "  externo: { external: true }",
      "",
    ].join("\n"),
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("check-secrets", () => {
  it("el compose real declara setup_token como fichero", () => {
    const names = secretFiles(join(REPO, "infrastructure/docker-compose.yml")).map((s) => s.name);
    expect(names).toContain("setup_token");
  });

  it("[INFRA-check-secrets-falta] detecta el setup_token.txt ausente (rc 1) y lo nombra; con todos presentes rc 0", () => {
    writeFileSync(join(dir, "secrets/jwt_secret.txt"), "x");
    const r1 = checkSecrets(join(dir, "compose.yml"));
    expect(r1.ok).toBe(false);
    expect(r1.missing.map((m) => m.name)).toEqual(["setup_token"]);
    const cli1 = spawnSync(process.execPath, [SCRIPT, "--compose", join(dir, "compose.yml")], { encoding: "utf8" });
    expect(cli1.status).toBe(1);
    expect(cli1.stderr).toContain("setup_token");
    expect(cli1.stderr).toContain("init-secrets.sh");

    writeFileSync(join(dir, "secrets/setup_token.txt"), ""); // vacío vale (asistente cerrado a propósito)
    expect(checkSecrets(join(dir, "compose.yml")).ok).toBe(true);
    const cli2 = spawnSync(process.execPath, [SCRIPT, "--compose", join(dir, "compose.yml")], { encoding: "utf8" });
    expect(cli2.status).toBe(0);
  });

  it("[TD043-preflight] actualizar una instalación existente sin spectate_ticket_secret.txt se detecta ANTES del up", () => {
    const real = join(REPO, "infrastructure/docker-compose.yml");
    writeFileSync(join(dir, "real.yml"), readFileSync(real));
    for (const s of secretFiles(join(dir, "real.yml")))
      if (s.name !== "spectate_ticket_secret") writeFileSync(s.path, "x");
    const r = spawnSync(process.execPath, [SCRIPT, "--compose", join(dir, "real.yml")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr.match(/FALTA (\S+)/g)).toEqual(["FALTA spectate_ticket_secret"]);
    expect(r.stderr).toContain("spectate_ticket_secret.txt");
    expect(r.stderr).toContain("init-secrets.sh");
  });

  it.skipIf(process.getuid?.() === 0)(
    "[TD060-preflight-sin-permiso] carpeta cerrada para quien ejecuta ⇒ NO COMPROBADO (rc 2), nunca «falta»",
    () => {
      for (const f of ["jwt_secret.txt", "setup_token.txt"]) writeFileSync(join(dir, "secrets", f), "x");
      chmodSync(join(dir, "secrets"), 0o000);
      try {
        const r = spawnSync(process.execPath, [SCRIPT, "--compose", join(dir, "compose.yml")], { encoding: "utf8" });
        expect(r.status).toBe(2);
        expect(r.stderr).toContain("NO COMPROBADO");
        expect(r.stderr).toContain("sin permiso");
        expect(r.stderr).not.toContain("FALTA");
      } finally {
        chmodSync(join(dir, "secrets"), 0o700);
      }
    },
  );

  it("[INFRA-check-secrets-sin-yaml] funciona sin node_modules, como en el servidor: rc 1 si falta uno, rc 0 si están", () => {
    // Copia del script en un directorio sin node_modules por encima: ningún paquete de npm se resuelve desde ahí.
    const lone = mkdtempSync(join(tmpdir(), "check-secrets-solo-"));
    try {
      const copy = join(lone, "check-secrets.mjs");
      writeFileSync(copy, readFileSync(SCRIPT));
      const probe = spawnSync(process.execPath, ["--input-type=module", "-e", "await import('yaml')"], {
        cwd: lone,
        encoding: "utf8",
      });
      expect(probe.status, "control: desde ese directorio yaml NO debe resolverse").not.toBe(0);
      const run = () =>
        spawnSync(process.execPath, [copy, "--compose", join(dir, "compose.yml")], { encoding: "utf8" });
      writeFileSync(join(dir, "secrets/jwt_secret.txt"), "x");
      expect(run().status).toBe(1);
      writeFileSync(join(dir, "secrets/setup_token.txt"), "x");
      expect(run().status).toBe(0);
    } finally {
      rmSync(lone, { recursive: true, force: true });
    }
  });

  it("[INFRA-check-secrets-igual-que-yaml] del compose real saca los mismos secretos que un analizador de YAML", () => {
    const real = join(REPO, "infrastructure/docker-compose.yml");
    const doc = parse(readFileSync(real, "utf8")) as { secrets: Record<string, { file: string }> };
    const esperado = Object.entries(doc.secrets).map(([name, v]) => ({
      name,
      path: resolve(REPO, "infrastructure", v.file),
    }));
    expect(esperado.length).toBeGreaterThanOrEqual(15);
    expect(secretFiles(real)).toEqual(esperado);
  });

  const raros: [string, string][] = [
    ["una clave desconocida", "secrets:\n  a:\n    file: ./secrets/a.txt\n  b:\n    environment: B\n"],
    ["una ruta con variable", "secrets:\n  a:\n    file: ${DIR}/a.txt\n"],
    ["un nombre entre comillas", 'secrets:\n  a:\n    file: ./secrets/a.txt\n  "b":\n    file: ./secrets/b.txt\n'],
    ["una clave de más", "secrets:\n  a:\n    file: ./secrets/a.txt\n  b: { file: ./secrets/b.txt, name: x }\n"],
    ["otro sangrado", "secrets:\n    a:\n        file: ./secrets/a.txt\n"],
    ["una almohadilla pegada, que en YAML es parte del nombre", "secrets:\n  a:\n    file: ./secrets/a.txt#v2\n"],
    ["un secreto sin origen", "secrets:\n  a:\n    file: ./secrets/a.txt\n  b:\n"],
    ["el bloque en una línea", "secrets: { a: { file: ./secrets/a.txt } }\n"],
    ["sin bloque de secretos", "services: {}\n"],
  ];
  for (const [nombre, yaml] of raros) {
    it(`[INFRA-check-secrets-no-entiende] ${nombre} ⇒ NO COMPROBADO (rc 2), nunca rc 0`, () => {
      writeFileSync(join(dir, "raro.yml"), yaml);
      writeFileSync(join(dir, "secrets/a.txt"), "x");
      const r = spawnSync(process.execPath, [SCRIPT, "--compose", join(dir, "raro.yml")], { encoding: "utf8" });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("NO COMPROBADO");
    });
  }

  it("un enlace simbólico no cuenta como presente; un compose ilegible es NO COMPROBADO (rc 2)", () => {
    writeFileSync(join(dir, "secrets/jwt_secret.txt"), "x");
    writeFileSync(join(dir, "otro"), "x");
    symlinkSync(join(dir, "otro"), join(dir, "secrets/setup_token.txt"));
    expect(checkSecrets(join(dir, "compose.yml")).missing[0]?.why).toContain("enlace");
    const cli = spawnSync(process.execPath, [SCRIPT, "--compose", join(dir, "no-existe.yml")], { encoding: "utf8" });
    expect(cli.status).toBe(2);
  });
});
