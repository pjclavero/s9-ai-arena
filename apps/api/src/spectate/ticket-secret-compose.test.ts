/**
 * FC-D · TD-028 — Coherencia EMISOR/VERIFICADOR del ticket de espectador en el
 * stack declarado (infrastructure/docker-compose.yml).
 *
 * El ticket lo firma la API (`signSpectateTicket`, ruta spectate-ticket) y lo
 * verifica el gateway WebSocket (`verifySpectateTicket`), que vive en OTRO
 * contenedor: el tournament-worker (`new SpectateGateway` en su entrypoint).
 * La clave sale de `SPECTATE_TICKET_SECRET_FILE` (apps/api/src/auth/tokens.ts).
 * Antes el worker no recibía ninguna ⇒ todo ticket se cerraba con 4401.
 *
 * TD-043 · el verificador recibe un secreto PROPIO de los tickets y no el de
 * sesión (`jwt_secret`): el worker escucha a los bots, y con el secreto raíz una
 * intrusión allí podría fabricar sesiones de cualquier usuario.
 *
 * Qué comprueba (y cómo se pone ROJO):
 *  1. Descubre los VERIFICADORES leyendo el entrypoint de cada servicio
 *     (SERVICE_ENTRY) y buscando la construcción de `SpectateGateway`; exige que
 *     haya al menos uno (si nadie verifica, el test no puede pasar en vacío).
 *  2. Para emisor y verificadores, resuelve desde el compose qué SECRETO
 *     alimenta la clave (variable *_FILE → /run/secrets/<nombre> → montado en
 *     `secrets:` del servicio y declarado en `secrets:` de primer nivel).
 *  3. EJECUTA las funciones reales: firma con el entorno del emisor y verifica
 *     con el del verificador, con un fichero temporal DISTINTO por secreto. Si
 *     el verificador no tiene secreto, o tiene otro, la verificación da null.
 *  4. TD-043: ARRANCA los entrypoints reales sin el fichero: no arrancan.
 * Mutaciones de calibración: quitar `spectate_ticket_secret` del worker, o
 * devolverle `jwt_secret` ⇒ este test falla.
 *
 * Techo declarado: el descubrimiento del verificador es por texto del
 * entrypoint (sin comentarios), no por grafo de imports: un gateway construido
 * en un módulo importado por el entrypoint no se vería.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { parse } from "yaml";
import { signAccessToken, signSpectateTicket, verifyAccessToken, verifySpectateTicket } from "../auth/tokens.js";

const REPO = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const compose = parse(readFileSync(join(REPO, "infrastructure/docker-compose.yml"), "utf8")) as {
  services: Record<string, any>;
  secrets: Record<string, unknown>;
};

const KEY_VARS = [
  "SPECTATE_TICKET_SECRET_FILE",
  "SPECTATE_TICKET_SECRET",
  "JWT_SECRET_FILE",
  "JWT_SECRET",
  "ARENA_DEV_INSECURE_SECRETS",
];

function entryOf(svc: any): string | null {
  const raw = svc?.environment?.SERVICE_ENTRY;
  if (typeof raw !== "string") return null;
  const m = /^\$\{[A-Z_]+:-([^}]+)\}$/.exec(raw);
  return m ? m[1] : raw;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Variables de clave que el compose entrega al servicio, sólo las de secreto por archivo. */
function keySource(name: string): { env: Record<string, string>; secrets: string[] } {
  const svc = compose.services[name];
  const env: Record<string, string> = {};
  for (const k of KEY_VARS) {
    const v = svc?.environment?.[k];
    if (v !== undefined) env[k] = String(v);
  }
  const mounted: string[] = (svc?.secrets ?? []).map((s: any) => (typeof s === "string" ? s : s.source));
  return { env, secrets: mounted };
}

const saved = { ...process.env };
afterEach(() => {
  for (const k of KEY_VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("TD-028 · el verificador del ticket de espectador recibe el MISMO secreto que el emisor", () => {
  const verifiers = Object.entries(compose.services)
    .filter(([, svc]) => {
      const e = entryOf(svc);
      if (!e) return false;
      let src: string;
      try {
        src = readFileSync(join(REPO, e), "utf8");
      } catch {
        return false;
      }
      return /new\s+SpectateGateway\s*\(/.test(stripComments(src));
    })
    .map(([n]) => n);
  const emitter = Object.entries(compose.services).find(([, s]) => entryOf(s) === "apps/api/src/server.ts")?.[0];

  it("hay emisor (api) y al menos un verificador descubierto por su entrypoint", () => {
    expect(emitter).toBe("api");
    expect(verifiers).toContain("tournament-worker");
  });

  it("ningún servicio implicado usa secreto en claro ni el modo dev inseguro", () => {
    for (const n of [emitter!, ...verifiers]) {
      const { env } = keySource(n);
      expect(env.JWT_SECRET, `${n}: JWT_SECRET en claro`).toBeUndefined();
      expect(env.SPECTATE_TICKET_SECRET, `${n}: secreto de ticket en claro`).toBeUndefined();
      expect(env.ARENA_DEV_INSECURE_SECRETS, `${n}: modo dev inseguro`).toBeUndefined();
    }
  });

  it("cada *_FILE apunta a un secreto montado en el servicio y declarado a primer nivel", () => {
    for (const n of [emitter!, ...verifiers]) {
      const { env, secrets } = keySource(n);
      const files = ["SPECTATE_TICKET_SECRET_FILE", "JWT_SECRET_FILE"].filter((k) => env[k]);
      expect(files, `${n}: sin secreto propio para el ticket`).toContain("SPECTATE_TICKET_SECRET_FILE");
      for (const k of files) {
        const m = /^\/run\/secrets\/([A-Za-z0-9_.-]+)$/.exec(env[k]);
        expect(m, `${n}: ${k} no es /run/secrets/<nombre>`).not.toBeNull();
        expect(secrets, `${n}: ${m![1]} no montado`).toContain(m![1]);
        expect(Object.keys(compose.secrets), `${m![1]} no declarado`).toContain(m![1]);
      }
    }
  });

  it("EJECUCIÓN: un ticket firmado con el entorno del emisor se verifica con el de cada verificador", () => {
    const dir = mkdtempSync(join(tmpdir(), "fcd-ticket-"));
    // Un fichero DISTINTO por nombre de secreto: dos servicios sólo coinciden si
    // montan el MISMO secreto, no por casualidad de valores.
    const fileFor = new Map<string, string>();
    const materialize = (env: Record<string, string>) => {
      for (const k of KEY_VARS) delete process.env[k];
      for (const [k, v] of Object.entries(env)) {
        const m = /^\/run\/secrets\/(.+)$/.exec(v);
        if (!m) continue;
        if (!fileFor.has(m[1])) {
          const p = join(dir, m[1]);
          writeFileSync(p, randomBytes(32).toString("base64url"));
          chmodSync(p, 0o600);
          fileFor.set(m[1], p);
        }
        process.env[k] = fileFor.get(m[1])!;
      }
    };
    materialize(keySource(emitter!).env);
    const ticket = signSpectateTicket({ battleId: "b-fcd", jti: "j1" }, 60);
    for (const n of verifiers) {
      materialize(keySource(n).env);
      const v = verifySpectateTicket(ticket);
      expect(v, `${n} no verifica el ticket de ${emitter}`).not.toBeNull();
      expect(v!.battleId).toBe("b-fcd");

      // TD-043 · con lo que tiene el verificador no se puede fabricar una sesión que la API acepte.
      expect(() => signAccessToken({ sub: "admin", sid: "s1" }), `${n} puede firmar sesiones`).toThrow(/JWT/);
      const ticketFile = process.env.SPECTATE_TICKET_SECRET_FILE!;
      delete process.env.SPECTATE_TICKET_SECRET_FILE;
      process.env.JWT_SECRET_FILE = ticketFile;
      const forjado = signAccessToken({ sub: "admin", sid: "s1" });
      expect(verifyAccessToken(forjado), "control: la firma forjada es válida con su propia clave").not.toBeNull();
      materialize(keySource(emitter!).env);
      expect(verifyAccessToken(forjado), "la API acepta una sesión firmada con el secreto del ticket").toBeNull();
    }
  });

  it("[TD043-worker-sin-secreto-de-sesion] sólo la API monta jwt_secret; ningún verificador lo recibe", () => {
    const holders = Object.keys(compose.services).filter((n) => keySource(n).secrets.includes("jwt_secret"));
    expect(holders).toEqual(["api"]);
    for (const n of verifiers) {
      expect(keySource(n).env.JWT_SECRET_FILE, `${n}: JWT_SECRET_FILE`).toBeUndefined();
      expect(keySource(n).env.SPECTATE_TICKET_SECRET_FILE).toBe("/run/secrets/spectate_ticket_secret");
    }
    const ticketHolders = Object.keys(compose.services).filter((n) =>
      keySource(n).secrets.includes("spectate_ticket_secret"),
    );
    expect(ticketHolders.sort()).toEqual([emitter!, ...verifiers].sort());
  });
});

describe("TD-043 · sin el fichero del secreto de tickets el servicio no arranca y dice por qué", () => {
  const start = (entry: string, ticketFile: string) =>
    spawnSync("npx", ["tsx", entry], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? tmpdir(),
        PORT: "0",
        // BD inalcanzable a propósito: el fallo tiene que llegar ANTES de tocarla.
        DATABASE_URL: "postgres://nadie@127.0.0.1:1/nada",
        REPLAYS_DIR: "/no-existe/replays",
        SPECTATE_TICKET_SECRET_FILE: ticketFile,
        JWT_SECRET: "sesion-de-prueba-no-usable",
      },
    });

  for (const entry of ["apps/api/src/server.ts", "apps/tournament-worker/src/main.ts"]) {
    it(`[TD043-arranque] ${entry}: fichero ausente o vacío ⇒ rc≠0 y nombra la variable`, () => {
      const dir = mkdtempSync(join(tmpdir(), "td043-"));
      const vacio = join(dir, "vacio");
      writeFileSync(vacio, "");
      for (const f of [join(dir, "no-existe"), vacio]) {
        const r = start(entry, f);
        expect(r.status, `debe terminar solo, no por timeout\n${r.stderr}`).toBe(1);
        expect(r.stderr).toContain("SPECTATE_TICKET_SECRET_FILE");
      }
    }, 150_000);
  }

  it("control positivo: con el fichero presente el worker pasa esa comprobación y falla en la siguiente", () => {
    const f = join(mkdtempSync(join(tmpdir(), "td043-")), "ticket");
    writeFileSync(f, randomBytes(32).toString("base64url"));
    const r = start("apps/tournament-worker/src/main.ts", f);
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain("SPECTATE_TICKET_SECRET_FILE");
    expect(r.stdout + r.stderr).toContain("/no-existe/replays");
  }, 90_000);
});
