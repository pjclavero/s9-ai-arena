/**
 * TD-020 · smoke.sh comprueba lo que dice: verde con todo en marcha y ROJO si falta cualquiera de las cuatro cosas.
 *
 * Gateway de mentira con las mismas reglas que el real (lo que no es de la API lo contesta la web con 200). El humo
 * contra el nginx y las confs REALES está en infrastructure/gateway/tests/replay-gateway.test.ts (SMOKE).
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SMOKE = join(REPO, "infrastructure", "scripts", "smoke.sh");
const INDEX_HTML = readFileSync(join(REPO, "apps", "web", "index.html"), "utf8");

type Reply = [status: number, body: string];
const WEB: Reply = [200, INDEX_HTML];
const HEALTHY: Record<string, Reply> = {
  "/healthz": [200, "ok\n"],
  "/api/v1/healthz": [200, '{"status":"ok","service":"api"}'],
  "/api/v1/auth/registration": [200, '{"open":false}'],
  "/": WEB,
};

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

function gateway(over: Record<string, Reply> = {}): Promise<string> {
  const routes = { ...HEALTHY, ...over };
  server = createServer((req, res) => {
    const [status, body] = routes[req.url ?? ""] ?? WEB;
    res.writeHead(status, { connection: "close" }).end(body);
  });
  return new Promise((resolve) => {
    server!.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`));
  });
}

function smoke(base: string): Promise<{ rc: number; failed: string[]; out: string }> {
  return new Promise((resolve) => {
    execFile("bash", [SMOKE, base], (err, stdout, stderr) => {
      const rc = err ? Number(err.code) : 0;
      const failed = [...stdout.matchAll(/^FALLO (.+?):/gm)].map((m) => m[1]!);
      resolve({ rc, failed, out: stdout + stderr });
    });
  });
}

describe("TD-020 · smoke.sh", () => {
  it("SMOKE_VERDE: con todo en marcha sale 0, también con barra final en la URL", async () => {
    const base = await gateway();
    for (const url of [base, `${base}/`]) {
      const r = await smoke(url);
      expect(r, r.out).toMatchObject({ rc: 0, failed: [] });
      expect(r.out.match(/^OK /gm)).toHaveLength(4);
    }
  });

  const GW_502: Reply = [502, "<html>502 Bad Gateway</html>"];
  it.each<[string, Record<string, Reply>, string[]]>([
    ["API parada", { "/api/v1/healthz": GW_502, "/api/v1/auth/registration": GW_502 }, ["la API", "la base de datos"]],
    ["API viva sin base de datos", { "/api/v1/auth/registration": [500, "{}"] }, ["la base de datos"]],
    ["web parada", { "/": GW_502 }, ["la web"]],
    ["la web contesta por la API (200)", { "/api/v1/healthz": WEB }, ["la API"]],
    ["la web contesta por el gateway (200)", { "/healthz": WEB }, ["el gateway"]],
    ["página vacía en lugar de la web", { "/": [200, ""] }, ["la web"]],
  ])("SMOKE_ROJO: %s", async (_name, over, expected) => {
    const r = await smoke(await gateway(over));
    expect(r.failed, r.out).toEqual(expected);
    expect(r.rc).toBe(1);
  });

  it("SMOKE_NADIE: si no contesta nadie, las cuatro en rojo", async () => {
    const base = await gateway();
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
    const r = await smoke(base);
    expect(r.failed, r.out).toEqual(["el gateway", "la API", "la base de datos", "la web"]);
    expect(r.rc).toBe(1);
  });
});
