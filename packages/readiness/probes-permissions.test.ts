/**
 * TD-060 · La sonda de permisos contra un sistema de ficheros REAL (carpeta temporal y
 * `chmod` de verdad) y a través de la comprobación, que es lo que ve el operador.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { READINESS_CHECKS } from "./checks.ts";
import { nominalContext } from "./mutations.ts";
import { localProbes } from "./probes-local.ts";

let repo: string;
const secrets = () => join(repo, "infrastructure", "secrets");
const put = (path: string, mode: number, content = "VALOR-QUE-NO-DEBE-SALIR") => {
  writeFileSync(path, content);
  chmodSync(path, mode); // explícito: el modo de writeFileSync lo recorta el umask
};

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "td060-"));
  mkdirSync(secrets(), { recursive: true });
  chmodSync(secrets(), 0o700);
  put(join(repo, "infrastructure", ".env"), 0o640);
  put(join(secrets(), "jwt_secret.txt"), 0o400);
  put(join(secrets(), "restic_ssh_key"), 0o400);
  put(join(secrets(), "restic_ssh_key.pub"), 0o644);
  put(join(secrets(), "README.md"), 0o644);
  mkdirSync(join(secrets(), "tls"));
  chmodSync(join(secrets(), "tls"), 0o755);
  put(join(secrets(), "tls", "fullchain.pem"), 0o644);
  put(join(secrets(), "tls", "privkey.pem"), 0o600);
});
afterEach(() => {
  chmodSync(secrets(), 0o700);
  rmSync(repo, { recursive: true, force: true });
});

const run = (env: Record<string, string> = { S9_READINESS_REPO: repo }) => {
  const ctx = nominalContext();
  ctx.probes.hostPermissions = localProbes(env).hostPermissions;
  return READINESS_CHECKS.find((c) => c.id === "security.host_permissions")!.run(ctx);
};

describe("TD-060 · permisos de .env y de secrets/ en el host", () => {
  it("control positivo: .env 0640 o 0600, carpeta 0700 y secretos 0400 ⇒ verificada", async () => {
    expect((await run()).status).toBe("verified");
    chmodSync(join(repo, "infrastructure", ".env"), 0o600);
    expect((await run()).status).toBe("verified");
  });

  const casos: [string, () => void, string][] = [
    [".env 0644", () => chmodSync(join(repo, "infrastructure", ".env"), 0o644), "infrastructure/.env (0644"],
    [".env 0660", () => chmodSync(join(repo, "infrastructure", ".env"), 0o660), "infrastructure/.env (0660"],
    ["carpeta 0755", () => chmodSync(secrets(), 0o755), "infrastructure/secrets (0755"],
    ["carpeta 0750", () => chmodSync(secrets(), 0o750), "infrastructure/secrets (0750"],
    ["un secreto 0440", () => chmodSync(join(secrets(), "jwt_secret.txt"), 0o440), "jwt_secret.txt (0440"],
    ["clave TLS 0644", () => chmodSync(join(secrets(), "tls", "privkey.pem"), 0o644), "tls/privkey.pem (0644"],
    ["enlace hacia fuera", () => symlinkSync(join(repo, "otro"), join(secrets(), "x.txt")), "x.txt (enlace"],
    ["subcarpeta inesperada", () => mkdirSync(join(secrets(), "copia")), "infrastructure/secrets/copia (inesperado"],
  ];
  for (const [nombre, aflojar, evidencia] of casos) {
    it(`[TD060-readiness-rojo] ${nombre} ⇒ FALLIDA y dice cuál`, async () => {
      aflojar();
      const o = await run();
      expect(o.status).toBe("failed");
      expect(o.evidence).toContain(evidencia);
      expect(o.remedy).toBeTruthy();
      expect(JSON.stringify(o)).not.toContain("VALOR-QUE-NO-DEBE-SALIR");
    });
  }

  it("no haber mirado es NO EJERCIDA: sin ruta, sin .env, carpeta vacía o sin permiso", async () => {
    expect((await run({})).status).toBe("not_exercised");
    expect((await run({ S9_READINESS_REPO: join(repo, "no-existe") })).status).toBe("not_exercised");
    if (process.getuid?.() !== 0) {
      chmodSync(secrets(), 0o000);
      expect((await run()).status).toBe("not_exercised");
      // Lo que ya se vio mal no se pierde por no poder entrar en la carpeta.
      chmodSync(join(repo, "infrastructure", ".env"), 0o644);
      expect((await run()).status).toBe("failed");
    }
  });
});
