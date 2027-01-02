/**
 * MB-045, MB-046 · Gestión de grabaciones contra PostgreSQL real y el servidor de control real del streamer.
 * Los vídeos son sintéticos, en una carpeta temporal.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, get as httpGet, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { runRetention } from "./routes/streaming.js";
import { withRecordingsLock } from "./services/recordings.js";
import { HttpStreamerClient } from "./services/streamer-client.js";
import { loadSettings } from "./services/streaming.js";
import { tokenFor } from "./testing/helpers.js";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { createBots } from "../../tournament-worker/src/testing/fixtures.js";
import { createLogger, DEFAULT_CONFIG, SecretRegistry } from "../../streamer/src/config.js";
import { createControlServer } from "../../streamer/src/control.js";
import { StreamSupervisor } from "../../streamer/src/supervisor.js";

const VIDEO = join(dirname(fileURLToPath(import.meta.url)), "../../../tests/browser/fixtures/grabacion.mp4");
const BYTES = readFileSync(VIDEO);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const BASE = "/admin/streaming/recordings";
const binary = (res: NodeJS.ReadableStream, done: (e: Error | null, b: Buffer) => void) => {
  const parts: Buffer[] = [];
  res.on("data", (c: Buffer) => parts.push(c));
  res.on("end", () => done(null, Buffer.concat(parts)));
};
const nameAt = (iso: string) => `broadcast-${iso.replace(/[:.]/g, "-")}.mp4`;

let h: TestDbHandle;
let dir: string;
let app: Express;
let server: Server;
let control: Server;
let client: HttpStreamerClient;
let admin: string;
let user: string;
let moderator: string;
/** Lo que el streamer dice que está grabando. */
let inProgress = new Set<string>();

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const list = async (query = "", a: Express = app) => {
  const r = await request(a).get(`${BASE}${query}`).set(bearer(admin));
  expect(r.status, r.text).toBe(200);
  return r.body;
};
function put(iso: string, mutate?: (path: string) => void): string {
  const name = nameAt(iso);
  copyFileSync(VIDEO, join(dir, name));
  mutate?.(join(dir, name));
  const t = new Date(new Date(iso).getTime() + 4000);
  utimesSync(join(dir, name), t, t);
  return name;
}
const idOf = async (name: string): Promise<string> =>
  (await list(`?q=${name}`)).items.find((i: { fileName: string }) => i.fileName === name)?.id;
const protect = (id: string, on = true) =>
  request(app).put(`${BASE}/${id}/protection`).set(bearer(admin)).send({ protected: on });
const remove = (ids: unknown, confirm: unknown = true) =>
  request(app).post(`${BASE}/delete`).set(bearer(admin)).send({ ids, confirm });
const audited = (action: string) => h.db("audit_log").where({ action }).orderBy("id");
const appWith = (streamer: HttpStreamerClient | object, recordingsDir = dir) =>
  createApp({ db: h.db, rateLimit: false, streamer: streamer as HttpStreamerClient, recordingsDir });

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  [admin, user, moderator] = await Promise.all(
    [DEV_USERS.admin, DEV_USERS.user, DEV_USERS.moderator].map((e) => tokenFor(h.db, e)),
  );
  dir = mkdtempSync(join(tmpdir(), "mb045-api-"));
  const logger = createLogger(new SecretRegistry(), () => {});
  const config = { ...DEFAULT_CONFIG, recordDir: dir };
  const supervisor = new StreamSupervisor({
    config,
    logger,
    secrets: new SecretRegistry(),
    spawner: () => {
      throw new Error("esta prueba no graba");
    },
    sleep: async () => {},
  });
  Object.defineProperty(supervisor, "recordingsInProgress", { get: () => inProgress });
  const secretFile = join(mkdtempSync(join(tmpdir(), "mb045-secret-")), "s");
  writeFileSync(secretFile, "secreto-de-control");
  control = createControlServer({
    supervisor,
    config,
    logger,
    capabilities: { nvenc: false },
    controlSecret: "secreto-de-control",
    readPrivateKey: () => null,
    readLegacyKey: () => null,
  });
  await new Promise<void>((r) => control.listen(0, "127.0.0.1", r));
  client = new HttpStreamerClient(`http://127.0.0.1:${(control.address() as AddressInfo).port}`, secretFile);
  app = appWith(client);
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
}, 120_000);

afterAll(async () => {
  for (const s of [server, control]) {
    s?.closeAllConnections();
    await new Promise((r) => (s ? s.close(r) : r(null)));
  }
  await h?.stop();
  if (dir) rmSync(dir, { recursive: true });
});

beforeEach(async () => {
  inProgress = new Set();
  for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true });
  await h.db("streaming_recordings").delete();
  await h.db("streaming_sessions").delete();
});

describe("listado", () => {
  it("[REC_LISTA] datos del propio MP4, espacio, páginas y filtros", async () => {
    const names = ["2026-10-01T10:00:00.000Z", "2026-10-02T10:00:00.000Z", "2026-10-03T10:00:00.000Z"].map((d) =>
      put(d),
    );
    const first = await list("?limit=2");
    expect(first.items.map((i: { fileName: string }) => i.fileName)).toEqual([names[2], names[1]]);
    expect(first).toMatchObject({
      total: 3,
      count: 3,
      totalBytes: 3 * BYTES.length,
      protectedCount: 0,
      streamerReachable: true,
      folderReadable: true,
    });
    expect(first.disk.freeBytes).toBeGreaterThan(0);
    expect(first.items[0]).toMatchObject({
      startedAt: "2026-10-03T10:00:00.000Z",
      sizeBytes: BYTES.length,
      status: "complete",
      durationMs: 4000,
      width: 320,
      height: 180,
      protected: false,
      session: null,
      target: null,
      battles: [],
    });
    const second = await list(`?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`);
    expect(second.items.map((i: { fileName: string }) => i.fileName)).toEqual([names[0]]);
    expect(second.nextCursor).toBeNull();

    await protect(first.items[0].id).expect(200);
    expect((await list("?protected=true")).items).toHaveLength(1);
    expect((await list("?protected=false")).total).toBe(2);
    expect((await list("?q=2026-10-02")).items.map((i: { fileName: string }) => i.fileName)).toEqual([names[1]]);
    expect((await list("?from=2026-10-02T00:00:00Z&to=2026-10-02T23:59:59Z")).total).toBe(1);
    expect((await list("?status=incomplete")).total).toBe(0);
    expect((await list("?content=unknown")).total).toBe(3);
    for (const bad of ["status=otro", "from=ayer", "protected=quizas", "content=x", "cursor=basura"]) {
      await request(app).get(`${BASE}?${bad}`).set(bearer(admin)).expect(400);
    }
  });

  it("[REC_INCOMPLETA] sin índice o cortada es incompleta; la que se graba, en curso; lo ajeno no sale", async () => {
    const cut = put("2026-10-01T10:00:00.000Z", (p) => truncateSync(p, BYTES.length - 50));
    const noIndex = put("2026-10-02T10:00:00.000Z", (p) => truncateSync(p, BYTES.indexOf("moov") - 4));
    const garbage = put("2026-10-03T10:00:00.000Z", (p) => writeFileSync(p, "no es un vídeo"));
    const live = put("2026-10-04T10:00:00.000Z");
    inProgress = new Set([live]);
    symlinkSync(VIDEO, join(dir, nameAt("2026-10-05T10:00:00.000Z")));
    writeFileSync(join(dir, "notas.mp4"), "x");
    writeFileSync(join(dir, nameAt("2026-13-45T10:00:00.000Z")), "x");
    const got = Object.fromEntries(
      (await list()).items.map((i: { fileName: string; status: string; durationMs: number | null }) => [
        i.fileName,
        [i.status, i.durationMs],
      ]),
    );
    expect(got).toEqual({
      [cut]: ["incomplete", null],
      [noIndex]: ["incomplete", null],
      [garbage]: ["incomplete", null],
      [live]: ["recording", null],
    });
    inProgress = new Set(); // termina: pasa a completa sin que cambie el fichero
    expect((await list(`?q=${live}`)).items[0]).toMatchObject({ status: "complete", durationMs: 4000 });
  });

  it("[REC_SESION] sesión, torneo y batallas por el instante; con dos sesiones posibles, no se sabe", async () => {
    const [bot] = await createBots(h.db, 1, "mb046");
    const [{ id: tid }] = await h
      .db("tournaments")
      .insert({ name: "Copa Grabada", format: "league", mode: "deathmatch", ruleset_id: DEFAULT_RULESET_ID })
      .returning("id");
    const battle = async (start: string, end: string) => {
      const [{ id }] = await h
        .db("battles")
        .insert({
          status: "finished",
          mode: "deathmatch",
          ruleset_id: DEFAULT_RULESET_ID,
          map_id: "mvp-arena-01",
          map_version: 1,
          tournament_id: tid,
          started_at: start,
          finished_at: end,
        })
        .returning("id");
      await h.db("participants").insert({ battle_id: id, bot_id: bot.botId, version: 1, team: "red" });
      return id as string;
    };
    const inside = await battle("2026-10-01T10:00:01Z", "2026-10-01T10:00:03Z");
    await battle("2026-10-01T10:00:30Z", "2026-10-01T10:01:00Z"); // acabada ya la grabación
    const session = async (from: string, to: string) => {
      const [{ id }] = await h
        .db("streaming_sessions")
        .insert({
          state: "stopped",
          mode: "record",
          target_kind: "tournament",
          target_id: tid,
          config: "{}",
          started_at: from,
          stopped_at: to,
        })
        .returning("id");
      return id as string;
    };
    const sid = await session("2026-10-01T09:59:59Z", "2026-10-01T10:00:10Z");
    await session("2026-10-02T09:00:00Z", "2026-10-02T11:00:00Z");
    await session("2026-10-02T09:30:00Z", "2026-10-02T11:30:00Z");
    const known = put("2026-10-01T10:00:00.000Z");
    const two = put("2026-10-02T10:00:00.000Z");
    const page = await list();
    const item = (n: string) => page.items.find((i: { fileName: string }) => i.fileName === n);
    expect(item(known)).toMatchObject({
      session: { id: sid, mode: "record" },
      target: { kind: "tournament", id: tid },
      tournament: { id: tid, name: "Copa Grabada" },
    });
    expect(item(known).battles.map((b: { id: string }) => b.id)).toEqual([inside]);
    expect(item(two)).toMatchObject({ session: null, target: null, tournament: null, battles: [] });
    for (const q of ["copa grab", inside, sid, bot.name ?? "mb046"]) {
      const found = (await list(`?q=${encodeURIComponent(q)}`)).items.map((i: { fileName: string }) => i.fileName);
      expect(found, q).toEqual([known]);
    }
    expect((await list("?q=100%25_")).total).toBe(0); // los comodines de SQL son texto normal
    expect((await list("?content=tournament")).total).toBe(1);
  });

  it("[REC_SIN_STREAMER] con el streamer parado se lista, se protege y se descarga; borrar se niega", async () => {
    const name = put("2026-10-01T10:00:00.000Z");
    const off = appWith(new HttpStreamerClient("http://127.0.0.1:1", undefined));
    const page = await list("", off);
    expect(page).toMatchObject({ streamerReachable: false, folderReadable: true, count: 1 });
    const id = page.items[0].id;
    expect(page.items[0].status).toBe("complete");
    await request(off).get(`${BASE}/${id}/media`).set(bearer(admin)).expect(200);
    await request(off).put(`${BASE}/${id}/protection`).set(bearer(admin)).send({ protected: true }).expect(200);
    await request(off).put(`${BASE}/${id}/protection`).set(bearer(admin)).send({ protected: false }).expect(200);
    const r = await request(off)
      .post(`${BASE}/delete`)
      .set(bearer(admin))
      .send({ ids: [id], confirm: true });
    expect([r.status, r.body.code]).toEqual([503, "streamer_unavailable"]);
    expect(readdirSync(dir)).toEqual([name]);

    // Recién escrito y sin nadie que confirme que terminó: no se afirma que esté completa.
    utimesSync(join(dir, name), new Date(), new Date());
    expect((await list("", off)).items[0].status).toBe("unknown");

    // Ni carpeta ni streamer: queda lo último que se supo.
    const blind = appWith(new HttpStreamerClient("http://127.0.0.1:1", undefined), join(dir, "no-existe"));
    expect(await list("", blind)).toMatchObject({ count: 1, folderReadable: false, disk: null });
    const media = await request(blind).get(`${BASE}/${id}/media`).set(bearer(admin));
    expect([media.status, media.body.code]).toEqual([503, "recordings_unavailable"]);
  });

  it("[REC_DESAPARECE] un vídeo que ya no está deja la lista; si vuelve, conserva id y protección", async () => {
    const name = put("2026-10-01T10:00:00.000Z");
    const id = await idOf(name);
    await protect(id).expect(200);
    renameSync(join(dir, name), join(dir, "aparte"));
    expect((await list()).count).toBe(0);
    await protect(id, false).expect(404);
    renameSync(join(dir, "aparte"), join(dir, name));
    expect((await list()).items[0]).toMatchObject({ id, protected: true });
  });
});

describe("permisos", () => {
  it("[REC_PERMISOS] sin sesión 401; usuario y moderador 403, en todas las operaciones", async () => {
    const id = await idOf(put("2026-10-01T10:00:00.000Z"));
    const ops: [string, string, object?][] = [
      ["get", BASE],
      ["get", `${BASE}/${id}/media`],
      ["post", `${BASE}/${id}/access`, { purpose: "play" }],
      ["put", `${BASE}/${id}/protection`, { protected: true }],
      ["post", `${BASE}/delete`, { ids: [id], confirm: true }],
    ];
    for (const [m, p, body] of ops) {
      const call = (t?: string) =>
        (request(app) as any)
          [m](p)
          .set(t ? bearer(t) : {})
          .send(body);
      expect((await call()).status, `${m} ${p}`).toBe(401);
      for (const t of [user, moderator]) expect((await call(t)).status, `${m} ${p}`).toBe(403);
    }
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("[REC_PASE] la cookie sirve sólo para ESE vídeo, y deja de valer al perder el rol o la sesión", async () => {
    const id = await idOf(put("2026-10-01T10:00:00.000Z"));
    const other = await idOf(put("2026-10-02T10:00:00.000Z"));
    const token = await tokenFor(h.db, DEV_USERS.admin);
    const r = await request(app).post(`${BASE}/${id}/access`).set(bearer(token)).send({ purpose: "play" }).expect(200);
    expect(JSON.stringify(r.body)).not.toContain("eyJ"); // el pase no sale en el cuerpo
    const raw = (r.headers["set-cookie"] as unknown as string[])[0];
    expect(raw).toContain(`Path=/api/v1${BASE}/${id}/media`);
    expect(raw).toMatch(/HttpOnly/);
    expect(raw).toMatch(/SameSite=Strict/);
    const cookie = raw.split(";")[0];
    const media = (rid: string, c = cookie) => request(app).get(`${BASE}/${rid}/media`).set("Cookie", c);
    await media(id).expect(200);
    await media(other).expect(401); // aunque el navegador la mandara a otra ruta
    await media(id, `${cookie}x`).expect(401);
    await request(app).get(BASE).set("Cookie", cookie).expect(401);
    const ticket = cookie.split("=")[1];
    await request(app).get(BASE).set(bearer(ticket)).expect(401); // no es un token de acceso
    await media(id, `s9_recording=${token}`).expect(401); // ni al revés

    const u = await h.db("users").where({ email: DEV_USERS.admin }).first();
    await h.db("user_roles").where({ user_id: u.id, role: "admin" }).delete();
    await media(id).expect(403);
    await h.db("user_roles").insert({ user_id: u.id, role: "admin" });
    await media(id).expect(200);
    await h.db("sessions").where({ user_id: u.id }).whereNull("revoked_at").update({ revoked_at: new Date() });
    await media(id).expect(401);
    admin = await tokenFor(h.db, DEV_USERS.admin);

    const seen = (await audited("streaming.recording.play")).at(-1);
    expect(seen).toMatchObject({ actor_id: u.id, target: `recording:${nameAt("2026-10-01T10:00:00.000Z")}` });
  });
});

describe("vídeo por HTTP", () => {
  it("[REC_RANGOS] entero, tramos, sufijo, 416, If-Range y HEAD", async () => {
    const id = await idOf(put("2026-10-01T10:00:00.000Z"));
    const media = (headers: Record<string, string> = {}, q = "") =>
      request(app).get(`${BASE}/${id}/media${q}`).set(bearer(admin)).set(headers).buffer(true).parse(binary);
    const n = BYTES.length;
    const full = await media({}, "?download=1");
    expect(full.status).toBe(200);
    expect(sha(full.body)).toBe(sha(BYTES));
    expect(full.headers).toMatchObject({
      "content-type": "video/mp4",
      "content-length": String(n),
      "accept-ranges": "bytes",
      "content-disposition": `attachment; filename="${nameAt("2026-10-01T10:00:00.000Z")}"`,
    });
    for (const [range, from, to] of [
      ["bytes=0-99", 0, 99],
      ["bytes=100-", 100, n - 1],
      ["bytes=-50", n - 50, n - 1],
      [`bytes=10-${n * 2}`, 10, n - 1],
      [`bytes=-${n * 2}`, 0, n - 1],
    ] as const) {
      const r = await media({ Range: range });
      expect(r.status, range).toBe(206);
      expect(r.headers["content-range"]).toBe(`bytes ${from}-${to}/${n}`);
      expect(r.body.equals(BYTES.subarray(from, to + 1)), range).toBe(true);
    }
    for (const range of [`bytes=${n}-`, "bytes=-0"]) {
      const r = await media({ Range: range });
      expect([r.status, r.headers["content-range"]], range).toEqual([416, `bytes */${n}`]);
    }
    for (const range of ["bytes=5-2", "bytes=a-b", "lineas=1-2", "bytes=0-1,4-5"]) {
      expect((await media({ Range: range })).status, range).toBe(200);
    }
    const etag = full.headers.etag;
    expect((await media({ Range: "bytes=0-9", "If-Range": etag })).status).toBe(206);
    expect((await media({ Range: "bytes=0-9", "If-Range": full.headers["last-modified"] })).status).toBe(206);
    expect((await media({ Range: "bytes=0-9", "If-Range": '"otro"' })).status).toBe(200);
    const head = await request(app).head(`${BASE}/${id}/media`).set(bearer(admin));
    expect([head.status, head.headers["content-length"], head.text]).toEqual([200, String(n), undefined]);
  });

  it("[REC_AISLADO] sólo identificadores: ni rutas, ni enlaces puestos después, ni la que se está grabando", async () => {
    const name = put("2026-10-01T10:00:00.000Z");
    const id = await idOf(name);
    const media = (x: string) => request(app).get(`${BASE}/${x}/media`).set(bearer(admin));
    for (const x of [name, "..%2F..%2Fetc%2Fpasswd", "00000000-0000-4000-8000-000000000000"]) {
      expect((await media(x)).status, x).toBe(404);
    }
    unlinkSync(join(dir, name));
    symlinkSync("/etc/passwd", join(dir, name));
    expect((await media(id)).status).toBe(404);
    unlinkSync(join(dir, name));
    put("2026-10-01T10:00:00.000Z");
    inProgress = new Set([name]);
    const r = await request(app).post(`${BASE}/${id}/access`).set(bearer(admin)).send({ purpose: "download" });
    expect([r.status, r.body.code]).toEqual([409, "recording_in_progress"]);
    expect((await media(id)).status).toBe(409);
  });

  it("[REC_RAM] 2 GB sin subir la memoria; cancelar cierra el fichero", async () => {
    const GB2 = 2 * 1024 ** 3;
    const name = put("2026-10-01T10:00:00.000Z", (p) => truncateSync(p, GB2)); // disperso: no ocupa disco
    const id = await idOf(name);
    const port = (server.address() as AddressInfo).port;
    const open = () => {
      const real = "/proc/self/fd";
      return readdirSync(real).filter((fd) => {
        try {
          return readlinkSync(join(real, fd)).endsWith(name);
        } catch {
          return false;
        }
      }).length;
    };
    const download = (onChunk: (total: number, stop: () => void) => void) =>
      new Promise<number>((resolve, reject) => {
        let total = 0;
        const req = httpGet({ host: "127.0.0.1", port, path: `${BASE}/${id}/media`, headers: bearer(admin) }, (res) => {
          res.on("data", (c: Buffer) => onChunk((total += c.length), () => req.destroy()));
          res.on("close", () => resolve(total));
          res.on("error", () => resolve(total));
        });
        req.on("error", reject);
      });

    const before = process.memoryUsage().rss;
    let peak = before;
    const total = await download((n) => {
      if (n % (64 * 1024 * 1024) < 65536) peak = Math.max(peak, process.memoryUsage().rss);
    });
    expect(total).toBe(GB2);
    const grown = Math.round((peak - before) / 1024 ** 2);
    console.info(`[REC_RAM] 2048 MB descargados; la memoria sube ${grown} MB (servidor y cliente juntos)`);
    expect(grown).toBeLessThan(200);

    let seen = 0;
    await download((n, stop) => {
      if (n > 1024 * 1024) {
        seen = Math.max(seen, open());
        stop();
      }
    });
    expect(seen).toBe(1); // la cuenta ve el fichero abierto durante la descarga
    await expect.poll(open, { timeout: 5000 }).toBe(0);
  }, 120_000);
});

describe("proteger, borrar y limpiar", () => {
  it("[REC_BORRADO] borra lo elegido y explica, una por una, lo que no", async () => {
    const a = put("2026-10-01T10:00:00.000Z");
    const b = put("2026-10-02T10:00:00.000Z");
    const c = put("2026-10-03T10:00:00.000Z");
    const d = put("2026-10-04T10:00:00.000Z");
    const [ia, ib, ic, id] = await Promise.all([a, b, c, d].map(idOf));
    const ghost = "00000000-0000-4000-8000-000000000000";
    await protect(ib).expect(200);
    inProgress = new Set([c]);
    for (const [ids, confirm] of [
      [[ia], false],
      [[ia], "true"],
      [[], true],
      [["../x"], true],
      [[a], true],
      [Array(101).fill(ia), true],
    ]) {
      await remove(ids, confirm).expect(400);
    }
    expect(readdirSync(dir)).toHaveLength(4);

    const r = await remove([ia, ib, ic, ghost]).expect(200);
    expect(r.body.deleted).toEqual([{ id: ia, fileName: a, sizeBytes: BYTES.length }]);
    expect(r.body.skipped).toEqual([
      { id: ib, fileName: b, reason: "protected" },
      { id: ghost, fileName: null, reason: "not_found" },
      { id: ic, fileName: c, reason: "in_progress" },
    ]);
    expect(readdirSync(dir).sort()).toEqual([b, c, d]);
    expect((await list()).items.map((i: { id: string }) => i.id)).toEqual([id, ic, ib]);
    expect((await audited("streaming.recording.deleted")).at(-1)).toMatchObject({
      target: `recording:${a}`,
      detail: { reason: "manual", sizeBytes: BYTES.length },
    });
    expect(await h.db("streaming_recordings").where({ id: ia }).first()).toMatchObject({ delete_reason: "manual" });

    await protect(ib, false).expect(200);
    expect((await remove([ib])).body.deleted).toHaveLength(1);
    expect((await audited("streaming.recording.protect")).at(-1).target).toBe(`recording:${b}`);
    expect((await audited("streaming.recording.unprotect")).at(-1).target).toBe(`recording:${b}`);
  });

  it("[REC_LIMPIEZA] simular dice lo que luego se borra, y las protegidas siguen", async () => {
    const a = put("2026-10-01T10:00:00.000Z");
    const b = put("2026-10-02T10:00:00.000Z");
    await protect(await idOf(b)).expect(200);
    const s = await request(app).get("/admin/streaming").set(bearer(admin));
    await request(app)
      .put("/admin/streaming/settings")
      .set(bearer(admin))
      .send({ version: s.body.settings.version, retention: { enabled: true, maxAgeDays: 1, maxTotalGb: null } })
      .expect(200);
    const run = (dryRun: boolean) =>
      request(app).post("/admin/streaming/retention").set(bearer(admin)).send({ dryRun }).expect(200);
    const dry = (await run(true)).body;
    expect(readdirSync(dir)).toHaveLength(2);
    const real = (await run(false)).body;
    expect(real.deleted).toEqual(dry.deleted);
    expect(real.deleted.map((x: { name: string }) => x.name)).toEqual([a]);
    expect(readdirSync(dir)).toEqual([b]);

    // La automática, igual.
    const settings = await loadSettings(h.db);
    await runRetention(h.db, client, settings, { dryRun: false, actorId: null, trigger: "scheduled" } as never);
    expect(readdirSync(dir)).toEqual([b]);

    // Un streamer anterior no las respetaría: no se le manda la orden.
    const sent: string[] = [];
    const oldStreamer = {
      configured: true,
      call: async (_m: string, path: string) => {
        sent.push(path);
        return path === "/recordings"
          ? { ok: true, status: 200, body: { files: [], disk: null } }
          : { ok: path.endsWith("retention"), status: path.endsWith("retention") ? 200 : 404, body: {} };
      },
    };
    const oldApp = appWith(oldStreamer);
    const refused = await request(oldApp).post("/admin/streaming/retention").set(bearer(admin)).send({ dryRun: false });
    expect([refused.status, refused.body.code]).toEqual([409, "streamer_outdated"]);
    expect(sent).not.toContain("/recordings/retention");
    const c = await idOf(put("2026-10-03T10:00:00.000Z"));
    const del = await request(oldApp)
      .post(`${BASE}/delete`)
      .set(bearer(admin))
      .send({ ids: [c], confirm: true });
    expect([del.status, del.body.code]).toEqual([409, "streamer_outdated"]);
  });

  it("[REC_CARRERA] proteger y borrar se turnan: lo que se protegió antes no se borra después", async () => {
    const name = put("2026-10-01T10:00:00.000Z");
    const id = await idOf(name);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let inside!: () => void;
    const entered = new Promise<void>((r) => (inside = r));
    // Alguien la está protegiendo y aún no ha terminado.
    const protecting = withRecordingsLock(h.db, async (trx) => {
      await trx("streaming_recordings").where({ id }).update({ protected: true, protected_at: trx.fn.now() });
      inside();
      await held;
    });
    await entered;
    const deleting = remove([id]).then((r) => r);
    await new Promise((r) => setTimeout(r, 300));
    expect(readdirSync(dir)).toEqual([name]); // espera su turno
    release();
    await protecting;
    expect((await deleting).body).toMatchObject({ deleted: [], skipped: [{ reason: "protected" }] });
    expect(readdirSync(dir)).toEqual([name]);
  });
});
