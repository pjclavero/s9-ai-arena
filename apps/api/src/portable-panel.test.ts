/**
 * W-18 · La exportación e importación del PANEL (apps/web/src/portable.ts) contra dos instalaciones reales, y su
 * equivalencia con el script: lo que sale del panel lo acepta `portable.mjs`, y lo que escribe el script lo acepta el
 * panel. El panel corre aquí con su propio cliente HTTP y su entorno en memoria, como en el navegador.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEV_USERS, seedContent, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { setToken } from "../../web/src/api.js";
import { PanelClient, STOPPED, exportPackage, importPackage } from "../../web/src/portable.js";
import { sha256Hex } from "../../../scripts/portable/lib/memory.mjs";
import { readTar, tarParts } from "../../../scripts/portable/lib/tar.mjs";

const SCRIPT = resolve(__dirname, "../../../scripts/portable/portable.mjs");
const realFetch = globalThis.fetch;
const servers: Server[] = [];
const urls: Record<"A" | "B", string> = { A: "", B: "" };
const tokens: Record<"A" | "B", string> = { A: "", B: "" };
let target: "A" | "B" = "A";
let A: TestDbHandle;
let B: TestDbHandle;
let tmp: string;
let pack: Uint8Array;
let exportError: unknown;
/** Bytes que no son UTF-8, una marca BOM y caracteres con tilde: el código tiene que llegar igual. */
const CODE = Buffer.concat([
  Buffer.from([0xef, 0xbb, 0xbf]),
  Buffer.from("# ñandú\n"),
  Buffer.from([0, 255, 254, 10, 128]),
]);
/** Lo que hace la pasarela: `/api/v1/x` es `/x` en la API de la instalación elegida. */
const toServer = (url: string, init?: RequestInit) =>
  realFetch(`${urls[target]}${url.replace(/^\/api\/v1/, "")}`, init);
const at = (installation: "A" | "B") => {
  target = installation;
  setToken(tokens[installation]);
};
const joined = (parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const WRITE = { dryRun: false, submit: false, restoreVisibility: false };
const load = (data: Uint8Array, options = WRITE, client = new PanelClient()) =>
  importPackage(client, data, options);

async function serve(h: TestDbHandle): Promise<string> {
  const app = createApp({ db: h.db, anonQuota: { max: 100_000, windowMs: 3_600_000 } });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const rows = async (h: TestDbHandle) => {
  const n = async (t: string) => Number((await h.db(t).count({ c: "*" }).first())!.c);
  return { bots: await n("bots"), versions: await n("bot_versions"), loadouts: await n("bot_loadouts") };
};

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "portable-panel-"));
  [A, B] = [await startTestDb(), await startTestDb()];
  await seedDev(A.db);
  await seedContent(B.db);
  const [u] = await B.db("users")
    .insert({ email: "destino@example.test", password_hash: "x", display_name: "destino" })
    .returning("id");
  for (const role of ["user", "developer"]) await B.db("user_roles").insert({ user_id: u.id, role });
  [urls.A, urls.B] = [await serve(A), await serve(B)];
  tokens.A = await tokenFor(A.db, DEV_USERS.developer);
  tokens.B = await tokenFor(B.db, "destino@example.test");
  vi.stubGlobal("fetch", toServer);

  at("A");
  const client = new PanelClient();
  const ids: string[] = [];
  for (const name of ["Alfa Ñ", "Beta"]) {
    const bot = await client.json("POST", "/bots", { json: { name, visibility: "public" } });
    ids.push(bot.id);
    await client.json("POST", `/bots/${bot.id}/loadouts`, {
      json: {
        catalogVersion: "mvp@1",
        chassis: "chassis.medium@1",
        modules: [
          { slot: "drive", moduleId: "movement.tracks@1" },
          { slot: "power", moduleId: "power.battery@1" },
          { slot: "sensor_a", moduleId: "sensor.lidar360@1" },
          { slot: "turret_main", moduleId: "weapon.cannon@1", ammo: "ammo.ap@1" },
          { slot: "armor_front", moduleId: "armor.steel_front@1" },
        ],
      },
    });
    const form = new FormData();
    form.append("runtime", "python");
    form.append("loadoutRevision", "1");
    form.append("source", new Blob([new Uint8Array(CODE)]), "main.py");
    await client.json("POST", `/bots/${bot.id}/versions`, { form });
  }
  const team = await client.json("POST", "/teams", { json: { name: "Equipo Uno" } });
  for (const botId of ids) await client.json("POST", `/teams/${team.id}/bots`, { json: { botId } });
  // Un fallo aquí lo cuenta PANEL_EXPORT, con su nombre, en vez de tumbar la preparación.
  try {
    pack = joined((await exportPackage(new PanelClient())).parts);
  } catch (e) {
    exportError = e;
    pack = new Uint8Array(0);
  }
}, 240_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  setToken(null);
  for (const s of servers) await new Promise((r) => s.close(r));
  await A?.stop();
  await B?.stop();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => at("B"));

describe("W-18 · piezas del navegador", () => {
  it("PANEL_SHA la huella en JavaScript es la de Node en todos los bordes de bloque", () => {
    for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 70_001]) {
      const b = randomBytes(n);
      expect(sha256Hex(b), `${n} bytes`).toBe(createHash("sha256").update(b).digest("hex"));
    }
  });

  it("PANEL_TAR ida y vuelta, y rechazo de lo cortado, dañado, repetido o que sale de la carpeta", () => {
    const file = (name: string, text = "hola") => [name, new TextEncoder().encode(text)] as [string, Uint8Array];
    const make = (...f: [string, Uint8Array][]) => joined(tarParts(f));
    const ok = make(file("a/b.txt"), file("vacio.txt", ""), file("bloque.txt", "x".repeat(512)));
    expect([...readTar(ok)].map(([p, b]) => [p, Buffer.from(b).toString()])).toEqual([
      ["a/b.txt", "hola"],
      ["vacio.txt", ""],
      ["bloque.txt", "x".repeat(512)],
    ]);
    const damaged = ok.slice();
    damaged[0] ^= 1;
    for (const bad of [
      damaged,
      ok.slice(0, 700),
      ok.slice(0, 1024),
      new TextEncoder().encode("no es un tar"),
      new Uint8Array(0),
      make(file("../fuera.txt")),
      make(file("/raiz.txt")),
      make(file("a/../../b.txt")),
      make(file("x"), file("x")),
    ]) {
      expect(() => readTar(bad)).toThrow();
    }
  });
});

describe("W-18 · equivalencia con el script", () => {
  it("PANEL_EXPORT la exportación termina y lleva el código byte a byte, aunque no sea texto", () => {
    expect(exportError).toBeUndefined();
    const code = readTar(pack).get("bots/alfa-n/versions/v1/source.bin");
    expect(Buffer.from(code!).equals(CODE)).toBe(true);
  });

  it("PANEL_TO_SCRIPT el script da por bueno lo que exporta el panel, byte a byte", () => {
    const dir = join(tmp, "del-panel");
    mkdirSync(dir);
    writeFileSync(join(tmp, "panel.tar"), pack);
    execFileSync("tar", ["-xf", join(tmp, "panel.tar"), "-C", dir]);
    const out = execFileSync(process.execPath, [SCRIPT, "verify", dir]).toString();
    expect(out).toMatch(/^OK .*2 bots · 1 equipos · 2 versiones/);
    expect(readFileSync(join(dir, "bots/alfa-n/versions/v1/source.bin")).equals(CODE)).toBe(true);
    execFileSync("sha256sum", ["-c", "checksums.sha256"], { cwd: dir });
    // Sin datos de la cuenta ni identificadores internos.
    expect(Buffer.from(pack).toString("latin1")).not.toContain(DEV_USERS.developer);
  });

  it("SCRIPT_TO_PANEL el panel acepta la carpeta del script empaquetada con `tar`", async () => {
    const dir = join(tmp, "del-script");
    const token = join(tmp, "token");
    writeFileSync(token, tokens.A, { mode: 0o600 });
    // Asíncrono: el script habla con el servidor que corre en este mismo proceso.
    const args = [SCRIPT, "export", "--out", dir, "--engine-version", "0.5.0", "--api-url", urls.A];
    await promisify(execFile)(process.execPath, [...args, "--token-file", token]);
    execFileSync("tar", ["-cf", join(tmp, "script.tar"), "-C", dir, "."]);
    const before = await rows(B);
    const report = await load(new Uint8Array(readFileSync(join(tmp, "script.tar"))), { ...WRITE, dryRun: true });
    expect(report.errors).toEqual([]);
    // Sin orden: el del paquete depende de los identificadores.
    expect(report.bots.map((b) => [b.name, b.action, b.versions.length]).sort()).toEqual([
      ["Alfa Ñ", "created", 1],
      ["Beta", "created", 1],
    ]);
    expect(await rows(B)).toEqual(before); // la vista previa no escribe
  });
});

describe("W-18 · importar desde el panel", () => {
  it("PANEL_BAD_PACKAGE un paquete alterado se rechaza entero, sin una sola petición", async () => {
    const files = readTar(pack);
    const entries = [...files].map(([path, bytes]): [string, Uint8Array] => [path, bytes.slice()]);
    entries.find(([path]) => path.endsWith("source.bin"))![1][0] ^= 1;
    const client = new PanelClient();
    const spy = vi.spyOn(client, "json");
    await expect(load(joined(tarParts(entries)), WRITE, client)).rejects.toThrow(/checksum/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("PANEL_STOP detenida a medias se queda con lo hecho, y continuar no duplica nada", async () => {
    const seen: string[] = [];
    const client = new PanelClient((m) => seen.push(m));
    const real = client.json.bind(client);
    client.json = async (method, path, opts) => {
      const r = await real(method, path, opts);
      if (method === "POST" && path.endsWith("/versions")) client.stop();
      return r;
    };
    await expect(load(pack, WRITE, client)).rejects.toThrow(STOPPED);
    expect(await rows(B)).toEqual({ bots: 1, versions: 1, loadouts: 1 });
    expect(seen).toEqual(["Versiones subidas: 1."]); // sólo lo que dice el panel, nada de la consola

    const second = await load(pack);
    expect(second.errors).toEqual([]);
    expect(await rows(B)).toEqual({ bots: 2, versions: 2, loadouts: 2 });
    const third = await load(pack);
    expect(third.bots.map((b) => b.action)).toEqual(["reused", "reused"]);
    expect(await rows(B)).toEqual({ bots: 2, versions: 2, loadouts: 2 });
  });

  it("PANEL_DRAFT todo entra privado y en borrador, con el mismo código y el equipo completo", async () => {
    await load(pack);
    const bots = await B.db("bots").select("id", "name", "visibility", "team_id");
    expect(bots.map((b) => b.visibility)).toEqual(["private", "private"]);
    expect(new Set(bots.map((b) => b.team_id)).size).toBe(1);
    expect(bots[0].team_id).not.toBeNull();
    const versions = await B.db("bot_versions").select("state", "source_sha256");
    expect(versions.map((v) => v.state)).toEqual(["draft", "draft"]);
    const sha = createHash("sha256").update(CODE).digest("hex");
    expect(versions.map((v) => v.source_sha256)).toEqual([sha, sha]);
    expect(Number((await B.db("builds").count({ c: "*" }).first())!.c)).toBe(0);
  });
});

describe("W-18 · cliente del panel", () => {
  it("PANEL_RATE un 429 espera lo que diga el servidor y repite; detener corta la espera", async () => {
    let hits = 0;
    const seen: string[] = [];
    const answer = (status: number, headers: Record<string, string> = {}) =>
      new Response("{}", { status, headers: { "content-type": "application/json", ...headers } });
    vi.stubGlobal("fetch", async () => (++hits === 1 ? answer(429, { "retry-after": "1" }) : answer(200)));
    try {
      await new PanelClient((m) => seen.push(m)).json("GET", "/x");
      expect(hits).toBe(2);
      expect(seen.join()).toMatch(/Límite de peticiones/);
      vi.stubGlobal("fetch", async () => answer(429, { "retry-after": "3600" }));
      const client = new PanelClient();
      const waiting = client.json("GET", "/x");
      setTimeout(() => client.stop(), 50);
      await expect(waiting).rejects.toThrow(STOPPED);
    } finally {
      vi.stubGlobal("fetch", toServer);
    }
  });
});
