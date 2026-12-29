/**
 * V1 REPLAYS · PR-7 + PR-8 (ADM-5) · Acciones de UN administrador sobre replays, exportación portable y espacio,
 * contra PostgreSQL REAL, ficheros S9R/1 REALES en un directorio temporal y el janitor REAL del replay-service.
 *
 * Cada test lleva entre corchetes el nombre que usa su mutante de calibración
 * (apps/replay-service/scripts/replay-pr7-mutants.mjs). El reloj de la API y del janitor se inyecta.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { DEV_PASSWORD, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { enable2faFor, freshTotp } from "./testing/totp-codes.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { record, type Replay } from "../../arena-engine/src/replay.js";
import { emptyArena, gunnerLoadout, scoutLoadout } from "../../arena-engine/src/fixtures.js";
import { HunterBot } from "../../arena-engine/src/stubs.js";
import { writeS9rReplay } from "../../replay-service/src/testing/s9r-fixture.js";
import { ReplayJanitor } from "../../replay-service/src/janitor.js";
import { restoreReplay } from "./replay-admin.js";

const DAY = 86_400_000;
let h: TestDbHandle;
let app: Express;
let replay: Replay;
let dir: string;
let clock: Date;
let admin: string;
let moderator: string;
let user: string;
const made: string[] = [];

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  await initPhysics();
  replay = await record(
    {
      battleId: "bat_pr7_admin",
      seed: "pr7_admin",
      ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 60 }),
      map: emptyArena(),
      participants: [
        { id: "v_red", botId: "bot_red", team: "red", spec: gunnerLoadout() },
        { id: "v_blue", botId: "bot_blue", team: "blue", spec: scoutLoadout() },
      ],
    },
    (b) => {
      b.attachBot("v_red", new HunterBot("bot_red"));
      b.attachBot("v_blue", new HunterBot("bot_blue"));
    },
  );
  admin = await tokenFor(h.db, DEV_USERS.admin);
  moderator = await tokenFor(h.db, DEV_USERS.moderator);
  user = await tokenFor(h.db, DEV_USERS.developer);
}, 180_000);

afterAll(async () => {
  await h.stop();
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pr7-replays-"));
  clock = new Date();
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    adminConfirmLimiter: { hit: () => true },
    replayCleanup: { now: () => clock, secret: () => Buffer.alloc(32, 9), replaysDir: dir },
  });
  await h.db("replay_artifacts").del();
  if (made.length) await h.db("battles").whereIn("id", made.splice(0)).del();
  await h.db("system_settings").where("key", "like", "replays.%").del();
  await h.db("replay_janitor_state").del();
  await set("replays.janitor.quiet_start_minute", 0);
  await set("replays.janitor.quiet_end_minute", 0);
  await set("replays.janitor.max_fraction_per_run", 0.5);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function set(key: string, value: unknown): Promise<void> {
  await h
    .db("system_settings")
    .insert({ key, value: JSON.stringify(value), version: 1 })
    .onConflict("key")
    .merge({ value: JSON.stringify(value) });
}

async function battle(o: { status?: string; official?: boolean; result?: object } = {}): Promise<string> {
  const [b] = await h
    .db("battles")
    .insert({
      status: o.status ?? "finished",
      official: o.official ?? false,
      mode: "deathmatch",
      map_id: "mvp-arena-01",
      map_version: 1,
      finished_at: new Date(clock.getTime() - DAY),
      ...(o.result ? { result: JSON.stringify(o.result) } : {}),
    })
    .returning("id");
  made.push(b.id);
  return b.id as string;
}

/** Publica un replay REAL (receta + vista en `dir`) y su fila, como el worker. */
async function publish(
  id: string,
  o: { cls?: "official" | "tournament" | "practice"; daysAgo?: number; protected?: boolean; stats?: string } = {},
) {
  const fx = await writeS9rReplay(dir, replay, { battleId: id, attempt: 1 });
  const official = o.cls === "official";
  await h.db("replay_artifacts").insert({
    battle_id: id,
    state: "published",
    class: o.cls ?? "practice",
    protected: o.protected ?? official,
    ...(official || o.protected ? { protected_reason: official ? "official" : "test", protected_at: clock } : {}),
    attempt: 1,
    owner: "fixture",
    recipe_path: fx.path,
    recipe_sha256: fx.sha256,
    recipe_bytes: fx.recipeBytes,
    view_path: fx.viewPath,
    view_sha256: fx.viewSha256,
    view_bytes: fx.viewBytes,
    chain_hash: fx.chain,
    view_chain_hash: fx.viewChain,
    ticks: fx.ticks,
    stats_state: o.stats ?? "ready",
    created_at: new Date(clock.getTime() - (o.daysAgo ?? 1) * DAY),
  });
  await h.db("battles").where({ id }).update({ replay_ref: fx.path, replay_hash: fx.sha256 });
  return fx;
}

const janitor = () => new ReplayJanitor({ db: h.db, dir, now: () => clock, log: () => undefined });
const art = (id: string) => h.db("replay_artifacts").where({ battle_id: id }).first();
const bat = (id: string) => h.db("battles").where({ id }).first();
const auditOf = (action: string, id: string) => h.db("audit_log").where({ action, target: `battle:${id}` });
const p8 = (id: string) => id.slice(0, 8);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const del = (id: string, body: object, t = admin) =>
  request(app).delete(`/admin/replays/${id}`).set(auth(t)).send(body);
const post = (path: string, body: object, t = admin) => request(app).post(path).set(auth(t)).send(body);
const okDelete = (id: string) => ({
  password: DEV_PASSWORD,
  confirmPhrase: `BORRAR REPLAY ${p8(id)}`,
  reason: "prueba",
});

/** Lee un tar (ustar) en memoria: nombre → contenido. */
function untar(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let off = 0;
  while (off + 512 <= buf.length) {
    const hdr = buf.subarray(off, off + 512);
    if (hdr.every((b) => b === 0)) break;
    const name = hdr.subarray(0, 100).toString("ascii").replace(/\0.*$/s, "");
    const size = parseInt(hdr.subarray(124, 136).toString("ascii").replace(/\0.*$/s, "").trim(), 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : hdr[i]!;
    expect(parseInt(hdr.subarray(148, 156).toString("ascii"), 8), `checksum de ${name}`).toBe(sum);
    out.set(name, Buffer.from(buf.subarray(off + 512, off + 512 + size)));
    off += 512 + size + ((512 - (size % 512)) % 512);
  }
  return out;
}
const binary = (r: request.Request) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
    res.on("error", () => cb(null, Buffer.concat(chunks)));
  });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("PR-7 · borrado, restauración, purga y protección (UN admin)", () => {
  it("[A1-borrar-protegido] un replay protegido u OFICIAL no se borra sin desprotegerlo antes (409)", async () => {
    const prot = await battle();
    await publish(prot, { protected: true });
    const off = await battle({ official: true });
    await publish(off, { cls: "official" });
    for (const id of [prot, off]) {
      const r = await del(id, okDelete(id));
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body.error).toBe("replay_protected");
      expect((await art(id)).state).toBe("published");
      expect((await bat(id)).replay_ref).not.toBeNull();
    }
    expect(
      await h
        .db("audit_log")
        .where({ action: "replay.deleted" })
        .whereIn("target", [`battle:${prot}`, `battle:${off}`]),
    ).toHaveLength(0);
  });

  it("[A2-desproteger-oficial] desproteger un OFICIAL exige reautenticación (401) y la frase (400); después se puede borrar", async () => {
    const off = await battle({ official: true });
    await publish(off, { cls: "official" });
    const noAuth = await post(`/admin/replays/${off}/unprotect`, { reason: "retirada" });
    expect(noAuth.status).toBe(401);
    const noPhrase = await post(`/admin/replays/${off}/unprotect`, { password: DEV_PASSWORD, reason: "retirada" });
    expect(noPhrase.status).toBe(400);
    expect(noPhrase.body.message).toContain(`DESPROTEGER OFICIAL ${p8(off)}`);
    expect((await art(off)).protected).toBe(true);
    const ok = await post(`/admin/replays/${off}/unprotect`, {
      password: DEV_PASSWORD,
      reason: "retirada",
      confirmPhrase: `DESPROTEGER OFICIAL ${p8(off)}`,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ protected: false, changed: true, official: true });
    expect(await auditOf("replay.unprotected", off)).toHaveLength(1);
    const d = await del(off, okDelete(off));
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect((await art(off)).state).toBe("trashed");
  });

  it("[A3-borrar-batalla-en-curso] no se borra el replay de una batalla sin terminar ni con estadísticas pendientes", async () => {
    const run = await battle({ status: "running" });
    await publish(run);
    const r1 = await del(run, okDelete(run));
    expect(r1.status).toBe(409);
    expect(r1.body.error).toBe("replay_not_deletable");
    const pend = await battle();
    await publish(pend, { stats: "pending" });
    const r2 = await del(pend, okDelete(pend));
    expect(r2.status).toBe(409);
    expect(r2.body.error).toBe("stats_pending");
    for (const id of [run, pend]) expect((await art(id)).state).toBe("published");
  });

  it("[A4-borrar-reauth] borrar exige reautenticación PRIMERO (401), la frase literal (400) y rol admin (403)", async () => {
    const id = await battle();
    await publish(id);
    expect((await del(id, { confirmPhrase: `BORRAR REPLAY ${p8(id)}`, reason: "x y z" })).status).toBe(401);
    expect((await del(id, { ...okDelete(id), password: "mala" })).status).toBe(401);
    const bad = await del(id, { ...okDelete(id), confirmPhrase: "BORRAR" });
    expect(bad.status).toBe(400);
    expect((await del(id, { ...okDelete(id), reason: "" })).status).toBe(400);
    expect((await del(id, okDelete(id), moderator)).status).toBe(403);
    expect((await art(id)).state).toBe("published");
  });

  it("[A5-borrar] a la papelera: replay ilegible por toda vía, batalla y resultado intactos, auditoría", async () => {
    const id = await battle({ result: { winner: "red", ticks: 60 } });
    await publish(id);
    const r = await del(id, okDelete(id));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      state: "trashed",
      janitorEnabled: false,
      physicalCleanup: "deferred_until_enabled",
    });
    const a = await art(id);
    expect(a.state).toBe("trashed");
    expect(a.trash_reason).toBe("manual: prueba");
    const b = await bat(id);
    expect(b.replay_ref).toBeNull();
    expect(b.status).toBe("finished");
    expect(b.result).toMatchObject({ winner: "red" });
    expect(await auditOf("replay.deleted", id)).toHaveLength(1);
    for (const path of [`/replays/${id}`, `/replays/${id}/index`, `/replays/${id}/export`]) {
      expect((await request(app).get(path).set(auth(admin))).status, path).toBe(404);
    }
    // Segundo borrado: 409 (ya no está publicado).
    expect((await del(id, okDelete(id))).status).toBe(409);
  });

  it("[A6-restaurar-inmediato] con los ficheros aún en la raíz se restaura en el acto y vuelve a leerse", async () => {
    const id = await battle();
    const fx = await publish(id);
    expect((await del(id, okDelete(id))).status).toBe(200);
    const r = await post(`/admin/replays/${id}/restore`, {});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.status).toBe("restored");
    const a = await art(id);
    expect(a.state).toBe("published");
    expect(a.trashed_at).toBeNull();
    expect((await bat(id)).replay_ref).toBe(fx.path);
    expect((await request(app).get(`/replays/${id}/index`).set(auth(admin))).status).toBe(200);
    expect(await auditOf("replay.restored", id)).toHaveLength(1);
    // No está en la papelera: 409.
    expect((await post(`/admin/replays/${id}/restore`, {})).status).toBe(409);
  });

  it("[A7-restaurar-desde-papelera] ficheros ya en .trash/: queda pedido y el janitor (incluso APAGADO) los devuelve", async () => {
    await set("replays.janitor.enabled", true);
    const id = await battle();
    const fx = await publish(id);
    expect((await del(id, okDelete(id))).status).toBe(200);
    await janitor().runPass(); // encendido: mueve a .trash/
    expect(existsSync(fx.path)).toBe(false);
    expect(existsSync(join(dir, ".trash", basename(fx.path)))).toBe(true);
    await set("replays.janitor.enabled", false);
    const r = await post(`/admin/replays/${id}/restore`, { protect: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.status).toBe("pending");
    expect((await art(id)).state).toBe("trashed");
    const pass = await janitor().runPass();
    expect(pass.restored).toBe(1);
    expect(existsSync(fx.path)).toBe(true);
    expect(existsSync(fx.viewPath)).toBe(true);
    const a = await art(id);
    expect(a.state).toBe("published");
    expect(a.protected).toBe(true);
    expect(a.restore_requested_at).toBeNull();
    expect(a.trash_moved_at).toBeNull();
    expect((await bat(id)).replay_ref).toBe(fx.path);
    expect(await auditOf("replay.restored", id)).toHaveLength(1);
    expect(sha(readFileSync(fx.path))).toBe(fx.sha256);
  });

  it("[A8-purgar-reauth] purgar sin reautenticación ⇒ 401; sin frase ⇒ 400; un publicado ⇒ 409", async () => {
    const id = await battle();
    await publish(id);
    const purge = (body: object, t = admin) => post(`/admin/replays/${id}/purge`, body, t);
    expect((await purge({ confirmPhrase: `PURGAR REPLAY ${p8(id)}` })).status).toBe(401);
    const pub = await purge({ password: DEV_PASSWORD, confirmPhrase: `PURGAR REPLAY ${p8(id)}` });
    expect(pub.status).toBe(409);
    expect(pub.body.error).toBe("replay_not_trashed");
    expect((await del(id, okDelete(id))).status).toBe(200);
    expect((await purge({ password: DEV_PASSWORD, confirmPhrase: "PURGAR" })).status).toBe(400);
    expect((await art(id)).purge_requested_at).toBeNull();
  });

  it("[A9-purgar] la purga pedida la hace el janitor ENCENDIDO tras la gracia; después no se restaura", async () => {
    const id = await battle();
    const fx = await publish(id);
    expect((await del(id, okDelete(id))).status).toBe(200);
    const r = await post(`/admin/replays/${id}/purge`, {
      password: DEV_PASSWORD,
      confirmPhrase: `PURGAR REPLAY ${p8(id)}`,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: "pending", physicalCleanup: "deferred_until_enabled" });
    expect(await auditOf("replay.purge.requested", id)).toHaveLength(1);
    // Apagado: nada se borra.
    await janitor().runPass();
    expect(existsSync(fx.path)).toBe(true);
    expect((await art(id)).state).toBe("trashed");
    // Encendido pero dentro de la gracia de 15 min: tampoco.
    await set("replays.janitor.enabled", true);
    await janitor().runPass();
    expect(existsSync(join(dir, ".trash", basename(fx.path)))).toBe(true);
    expect((await art(id)).state).toBe("trashed");
    // Pasada la gracia (trash_days = 7 no importa: la pidió un admin).
    clock = new Date(clock.getTime() + 20 * 60_000);
    const pass = await janitor().runPass();
    expect(pass.purged).toBe(1);
    expect(existsSync(fx.path)).toBe(false);
    expect(existsSync(join(dir, ".trash", basename(fx.path)))).toBe(false);
    const a = await art(id);
    expect(a.state).toBe("purged");
    expect(a.purge_requested_at).toBeNull();
    const purged = await auditOf("replay.retention.purged", id);
    expect(purged).toHaveLength(1);
    expect(purged[0].detail.trigger).toBe("admin_request");
    const again = await post(`/admin/replays/${id}/restore`, {});
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("replay_purged");
  });

  it("[A10-proteger] proteger exige motivo; la retención no toca un protegido y no se puede borrar", async () => {
    await set("replays.janitor.enabled", true);
    await set("replays.retention.practice_days", 30);
    const id = await battle();
    await publish(id, { daysAgo: 400 });
    expect((await post(`/admin/replays/${id}/protect`, {})).status).toBe(400);
    const r = await post(`/admin/replays/${id}/protect`, { reason: "final de liga" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await auditOf("replay.protected", id)).toHaveLength(1);
    const pass = await janitor().runPass();
    expect(pass.retention.trashed).toBe(0);
    expect((await art(id)).state).toBe("published");
    expect((await del(id, okDelete(id))).body.error).toBe("replay_protected");
    // Un no oficial se desprotege con reautenticación, sin frase.
    const un = await post(`/admin/replays/${id}/unprotect`, { password: DEV_PASSWORD, reason: "ya no hace falta" });
    expect(un.status, JSON.stringify(un.body)).toBe(200);
    expect(un.body.official).toBe(false);
  });

  it("[L1-listado] listado y búsqueda: filtros, prefijo, acciones y frases del servidor", async () => {
    const a = await battle();
    await publish(a);
    const off = await battle({ official: true });
    await publish(off, { cls: "official" });
    const all = await request(app).get("/admin/replays").set(auth(admin));
    expect(all.status).toBe(200);
    expect(all.body.items.map((i: { battleId: string }) => i.battleId).sort()).toEqual([a, off].sort());
    const o = all.body.items.find((i: { battleId: string }) => i.battleId === off);
    expect(o.actions).toMatchObject({ delete: false, unprotect: true, export: true });
    expect(o.confirmPhrases.unprotect).toBe(`DESPROTEGER OFICIAL ${p8(off)}`);
    expect(JSON.stringify(all.body)).not.toContain(dir);
    const q = await request(app)
      .get("/admin/replays")
      .query({ q: p8(a) })
      .set(auth(admin));
    expect(q.body.items.map((i: { battleId: string }) => i.battleId)).toEqual([a]);
    const cls = await request(app).get("/admin/replays").query({ class: "official" }).set(auth(admin));
    expect(cls.body.items.map((i: { battleId: string }) => i.battleId)).toEqual([off]);
    expect((await request(app).get("/admin/replays").query({ q: "x'; --" }).set(auth(admin))).status).toBe(400);
    expect((await request(app).get("/admin/replays").set(auth(moderator))).status).toBe(403);
  });

  it("[ADM5-listado-cursor] TD-084 · con todos los replays en el mismo milisegundo, recorre el listado sin saltos", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await battle();
      await publish(id);
      await h.db.raw("UPDATE replay_artifacts SET created_at = ?::timestamptz WHERE battle_id = ?", [
        `2026-01-02T03:04:05.67810${i}Z`,
        id,
      ]);
      ids.push(id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const r: request.Response = await request(app)
        .get("/admin/replays")
        .query({ limit: 2, ...(cursor ? { cursor } : {}) })
        .set(auth(admin));
      expect(r.status).toBe(200);
      seen.push(...r.body.items.map((x: { battleId: string }) => x.battleId));
      cursor = r.body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual([...ids].reverse());
    expect((await request(app).get("/admin/replays").query({ cursor: "roto" }).set(auth(admin))).status).toBe(400);
  });
});

describe("PR-7 · exportación portable .s9replay", () => {
  it("[E1-export] tar en streaming: manifest, receta y vista byte a byte y checksums que verifican", async () => {
    const id = await battle({ result: { winner: "red", ticks: 60 } });
    const fx = await publish(id);
    const r = await binary(request(app).get(`/replays/${id}/export`).set(auth(admin)));
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("application/x-tar");
    expect(r.headers["x-replay-sha256"]).toBe(fx.sha256);
    const body = r.body as Buffer;
    expect(body.length).toBe(Number(r.headers["content-length"]));
    const files = untar(body);
    expect([...files.keys()]).toEqual(["manifest.json", "replay.s9r", "replay.s9v", "checksums.sha256"]);
    expect(sha(files.get("replay.s9r")!)).toBe(fx.sha256);
    expect(files.get("replay.s9r")!.equals(readFileSync(fx.path))).toBe(true);
    expect(files.get("replay.s9v")!.equals(readFileSync(fx.viewPath))).toBe(true);
    // checksums.sha256 al final y coherente con cada entrada (lo que haría `sha256sum -c`).
    const lines = files.get("checksums.sha256")!.toString("utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    for (const l of lines) {
      const [hash, name] = l.split(/ {2}/);
      expect(sha(files.get(name!)!), name).toBe(hash);
    }
    const m = JSON.parse(files.get("manifest.json")!.toString("utf8"));
    expect(m).toMatchObject({ format: "s9replay/1", kind: "raw", battleId: id, truncated: false });
    // Sin rutas internas en NINGÚN sitio del paquete (cabeceras y manifest).
    expect(body.includes(Buffer.from(dir))).toBe(false);
    expect(await auditOf("replay.exported", id)).toHaveLength(1);
  });

  it("[E2-export-sin-permiso] sin acceso al crudo (anónimo o usuario ajeno) ⇒ 404 uniforme, sin auditoría", async () => {
    const id = await battle();
    await publish(id);
    expect((await request(app).get(`/replays/${id}/export`)).status).toBe(404);
    expect((await request(app).get(`/replays/${id}/export`).set(auth(user))).status).toBe(404);
    // Con los replays PÚBLICOS encendidos el anónimo LEE la proyección (índice 200) pero NO recibe el crudo: 404.
    const pub = createApp({
      db: h.db,
      botManager: new FakeBotManager(h.db),
      publicReplaysEnabled: true,
      replayCleanup: { now: () => clock, replaysDir: dir },
    });
    expect((await request(pub).get(`/replays/${id}/index`)).status).toBe(200);
    expect((await request(pub).get(`/replays/${id}/export`)).status).toBe(404);
    expect(await auditOf("replay.exported", id)).toHaveLength(0);
    // moderator sí tiene acceso al crudo (PRE-1).
    expect((await binary(request(app).get(`/replays/${id}/export`).set(auth(moderator)))).status).toBe(200);
  });

  it("[E3-export-truncado] un truncado (recording_limit) se exporta marcado y SIN certificarse; verify lo rechaza", async () => {
    const id = await battle({ result: { winner: "none", ticks: 60, endReason: "recording_limit" } });
    await publish(id);
    await h.db("replay_artifacts").where({ battle_id: id }).update({ truncated: true, stats_state: "not_applicable" });
    const r = await binary(request(app).get(`/replays/${id}/export`).set(auth(admin)));
    expect(r.status).toBe(200);
    expect(r.headers["x-replay-truncated"]).toBe("true");
    const m = JSON.parse(
      untar(r.body as Buffer)
        .get("manifest.json")!
        .toString("utf8"),
    );
    expect(m.truncated).toBe(true);
    expect(m.endReason).toBe("recording_limit");
    expect(m.notice).toMatch(/ni se certifica como válido/i);
    for (const k of ["valid", "verified", "matches", "certified"]) expect(m, k).not.toHaveProperty(k);
    const v = await request(app).post(`/replays/${id}/verify`).set(auth(admin));
    if (v.status === 200) expect(v.body.valid).toBe(false);
  });

  it("[E4-export-manipulado] receta alterada (mismo tamaño): la descarga se corta antes de checksums", async () => {
    const id = await battle();
    const fx = await publish(id);
    const buf = readFileSync(fx.path);
    buf[Math.floor(buf.length / 2)] ^= 0xff;
    writeFileSync(fx.path, buf);
    const r = await binary(request(app).get(`/replays/${id}/export`).set(auth(admin))).catch((e) => e.response ?? e);
    const body: Buffer = Buffer.isBuffer(r?.body) ? r.body : Buffer.alloc(0);
    // Nunca un paquete completo: no llega `checksums.sha256` y el tamaño no alcanza el anunciado.
    expect(body.includes(Buffer.from("checksums.sha256\0"))).toBe(false); // cabecera tar de la entrada
    if (r?.headers?.["content-length"]) expect(body.length).toBeLessThan(Number(r.headers["content-length"]));
  });

  it("[E5-export-tamano] fichero que no mide lo registrado ⇒ 404 antes de enviar nada", async () => {
    const id = await battle();
    const fx = await publish(id);
    writeFileSync(fx.path, Buffer.concat([readFileSync(fx.path), Buffer.from("x")]));
    const r = await request(app).get(`/replays/${id}/export`).set(auth(admin));
    expect(r.status).toBe(404);
    expect(await auditOf("replay.exported", id)).toHaveLength(0);
  });
});

describe("PR-8 · espacio y recorrido completo de UN admin", () => {
  it("[U1-uso] usado = suma de la BD; disponible = statfs del volumen; % de cuota y de reserva", async () => {
    const a = await battle();
    const fa = await publish(a);
    const b = await battle();
    const fb = await publish(b);
    expect((await del(b, okDelete(b))).status).toBe(200);
    await set("replays.quota.max_bytes", 2 * 1024 ** 3);
    await set("replays.quota.min_free_bytes", 1024 ** 3);
    const r = await request(app).get("/admin/replays/usage").set(auth(admin));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const bytesA = fa.recipeBytes + fa.viewBytes;
    const bytesB = fb.recipeBytes + fb.viewBytes;
    expect(r.body.byState.published).toEqual({ count: 1, bytes: bytesA });
    expect(r.body.byState.trashed).toEqual({ count: 1, bytes: bytesB });
    expect(r.body.usedBytes).toBe(bytesA + bytesB);
    expect(r.body.quota.maxBytes).toBe(2 * 1024 ** 3);
    expect(r.body.quota.usedPercent).toBe(Math.round(((bytesA + bytesB) / (2 * 1024 ** 3)) * 1000) / 10);
    const st = statfsSync(dir);
    expect(r.body.filesystem.totalBytes).toBe(Number(st.blocks) * Number(st.bsize));
    // `available` varía con el resto del disco: misma magnitud que statfs (±1 GiB).
    expect(Math.abs(r.body.filesystem.availableBytes - Number(st.bavail) * Number(st.bsize))).toBeLessThan(1024 ** 3);
    expect(r.body.reserve.minFreeBytes).toBe(1024 ** 3);
    expect(typeof r.body.reserve.availablePercentOfReserve).toBe("number");
    expect(JSON.stringify(r.body)).not.toContain(dir);
    expect((await request(app).get("/admin/replays/usage").set(auth(moderator))).status).toBe(403);
  });

  it("[F1-un-admin-de-principio-a-fin] UN admin: ajusta, simula, limpia, enciende el janitor, borra, restaura, purga y exporta", async () => {
    const old1 = await battle();
    const f1 = await publish(old1, { daysAgo: 40 });
    const keep = await battle();
    const fk = await publish(keep, { daysAgo: 2 });
    // 1) Vista previa de un cambio de retención (overrides): no cambia nada, no ejecutable.
    const prev = await post("/admin/replays/cleanup", {
      mode: "dry_run",
      overrides: { "replays.retention.practice_days": 1 },
    });
    expect(prev.status).toBe(200);
    expect(prev.body.total).toBe(2);
    expect(prev.body.confirmToken).toBeNull();
    // 2) Guardar el ajuste sensible con reautenticación.
    const list = await request(app).get("/admin/settings").set(auth(admin));
    const v = (k: string) => list.body.settings.find((s: { key: string }) => s.key === k).version;
    const save = await request(app)
      .patch("/admin/settings")
      .set(auth(admin))
      .send({
        changes: [
          { key: "replays.retention.practice_days", value: 30, expectedVersion: v("replays.retention.practice_days") },
        ],
        password: DEV_PASSWORD,
      });
    expect(save.status, JSON.stringify(save.body)).toBe(200);
    // 3) Simular y ejecutar la limpieza manual.
    const dry = await post("/admin/replays/cleanup", { mode: "dry_run" });
    expect(dry.body.total).toBe(1);
    const run = await post("/admin/replays/cleanup", {
      mode: "run",
      confirmToken: dry.body.confirmToken,
      password: DEV_PASSWORD,
    });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect((await art(old1)).state).toBe("trashed");
    // 4) Encender el janitor (sensible ⇒ reautenticación) y pasada: mueve a .trash/.
    const on = await request(app)
      .patch("/admin/settings")
      .set(auth(admin))
      .send({
        changes: [{ key: "replays.janitor.enabled", value: true, expectedVersion: v("replays.janitor.enabled") }],
        password: DEV_PASSWORD,
      });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    await janitor().runPass();
    expect(existsSync(join(dir, ".trash", basename(f1.path)))).toBe(true);
    const st = await request(app).get("/admin/replays/janitor").set(auth(admin));
    expect(st.body.enabled).toBe(true);
    // 5) Restaurar el limpiado (vuelve con el janitor) y protegerlo.
    expect((await post(`/admin/replays/${old1}/restore`, { protect: true })).body.status).toBe("pending");
    await janitor().runPass();
    expect((await art(old1)).state).toBe("published");
    // 6) Borrar y purgar el otro.
    expect((await del(keep, okDelete(keep))).status).toBe(200);
    expect(
      (
        await post(`/admin/replays/${keep}/purge`, {
          password: DEV_PASSWORD,
          confirmPhrase: `PURGAR REPLAY ${p8(keep)}`,
        })
      ).status,
    ).toBe(200);
    clock = new Date(clock.getTime() + 20 * 60_000);
    await janitor().runPass();
    expect((await art(keep)).state).toBe("purged");
    expect(existsSync(fk.path)).toBe(false);
    // 7) Exportar el restaurado y ver el espacio.
    const exp = await binary(request(app).get(`/replays/${old1}/export`).set(auth(admin)));
    expect(exp.status).toBe(200);
    expect(sha(untar(exp.body as Buffer).get("replay.s9r")!)).toBe(f1.sha256);
    const u = await request(app).get("/admin/replays/usage").set(auth(admin));
    expect(u.body.byState.published.count).toBe(1);
    expect(u.body.byState.trashed.count).toBe(0);
    // Todo lo hizo un solo admin y quedó auditado.
    const me = await h.db("users").where({ email: DEV_USERS.admin }).first("id");
    for (const action of ["replay.deleted", "replay.purge.requested", "replay.restore.requested", "replay.exported"]) {
      const rows = await h
        .db("audit_log")
        .where({ action })
        .whereIn("target", [`battle:${old1}`, `battle:${keep}`]);
      expect(rows.length, action).toBeGreaterThan(0);
      for (const r of rows) expect(r.actor_id, action).toBe(me.id);
    }
  });
});

/** Espera a que haya al menos `n` sesiones esperando un cerrojo (pg_stat_activity); falla si no llegan. */
async function waitLockWaiters(n: number, ms = 15_000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const r = await h.db.raw(
      `SELECT count(*)::int AS c FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`,
    );
    if (Number(r.rows[0].c) >= n) return;
    if (Date.now() - t0 > ms) throw new Error(`no hay ${n} sesiones esperando un cerrojo`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

/** Transacción del test que retiene el FOR UPDATE de la fila de `replay_artifacts` (la «puerta») hasta `release()`. */
async function holdArtifactLock(id: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let ready!: () => void;
  const isReady = new Promise<void>((r) => (ready = r));
  const done = h.db.transaction(async (trx) => {
    await trx("replay_artifacts").where({ battle_id: id }).forUpdate().first("battle_id");
    ready();
    await gate;
  });
  await isReady;
  return { release, done };
}

const restoreDirect = (id: string) =>
  restoreReplay(h.db as never, { actorId: null }, id, {}, { now: () => clock, replaysDir: dir }).then(
    (v) => ({ ok: v as Record<string, unknown> }),
    (e) => ({ err: String((e as { code?: string }).code ?? e) }),
  );
const inTrash = (p: string) => join(dir, ".trash", basename(p));
/** Invariante R357-01: un replay publicado tiene receta y vista en la raíz. */
async function assertPublishedHasFiles(id: string, fx: { path: string; viewPath: string }) {
  const a = await art(id);
  if (a.state === "published") {
    expect(existsSync(fx.path), "receta en la raíz").toBe(true);
    expect(existsSync(fx.viewPath), "vista en la raíz").toBe(true);
  }
}

describe("R357-01 · movimiento a .trash a medias: publicado ⇒ ficheros en la raíz", () => {
  it("[R4a-restaurar-movimiento-a-medias] la receta se movió y la vista no: restaurar NO publica en el acto; el janitor los reúne", async () => {
    await set("replays.janitor.enabled", true);
    const id = await battle();
    const fx = await publish(id);
    expect((await del(id, okDelete(id))).status).toBe(200);
    // Destino de la vista ocupado en .trash/: la receta se mueve, la vista falla (target_exists).
    mkdirSync(join(dir, ".trash"), { recursive: true });
    writeFileSync(inTrash(fx.viewPath), "otro fichero con el mismo nombre");
    const r = await janitor().runPass();
    expect(r.errors.join(",")).toContain("target_exists");
    expect(existsSync(fx.path)).toBe(false);
    expect(existsSync(inTrash(fx.path))).toBe(true);
    expect((await art(id)).trash_moved_at).toBeNull();
    const rest = await post(`/admin/replays/${id}/restore`, {});
    expect(rest.status, JSON.stringify(rest.body)).toBe(200);
    expect(rest.body.status).toBe("pending");
    expect((await art(id)).state).toBe("trashed");
    expect((await bat(id)).replay_ref).toBeNull();
    await assertPublishedHasFiles(id, fx);
    // La pasada siguiente devuelve lo que falta (sin tocar la vista que sigue en la raíz) y publica.
    const r2 = await janitor().runPass();
    expect(r2.restored).toBe(1);
    expect((await art(id)).state).toBe("published");
    expect(sha(readFileSync(fx.path))).toBe(fx.sha256);
    expect(sha(readFileSync(fx.viewPath))).toBe(fx.viewSha256);
    await assertPublishedHasFiles(id, fx);
    expect((await request(app).get(`/replays/${id}/index`).set(auth(admin))).status).toBe(200);
  });

  it("[R4b-reconciliar-publicado-en-papelera] un publicado con su receta en .trash/ vuelve a la raíz (también con el janitor apagado)", async () => {
    const id = await battle();
    const fx = await publish(id);
    mkdirSync(join(dir, ".trash"), { recursive: true });
    // Estado que dejaba la versión anterior: publicado con la receta en la papelera.
    renameSync(fx.path, inTrash(fx.path));
    const prot = await battle();
    const fp = await publish(prot, { protected: true });
    const r = await janitor().runPass();
    expect(r.enabled).toBe(false);
    expect(r.reconcile.recovered).toBe(1);
    expect(r.reconcile.missingFiles).toBe(0);
    expect(existsSync(fx.path)).toBe(true);
    expect(existsSync(inTrash(fx.path))).toBe(false);
    expect(sha(readFileSync(fx.path))).toBe(fx.sha256);
    await assertPublishedHasFiles(id, fx);
    // Nada más se ha tocado: el protegido sigue en la raíz y en su estado.
    expect(existsSync(fp.path) && existsSync(fp.viewPath)).toBe(true);
    expect((await art(prot)).state).toBe("published");
  });
});

describe("R357-06 · la reconciliación sólo devuelve el fichero del replay", () => {
  it("[R4c-homonimo-distinto-tamano] un homónimo de OTRO tamaño en .trash/ no se devuelve como si fuera la receta", async () => {
    const id = await battle();
    const fx = await publish(id);
    mkdirSync(join(dir, ".trash"), { recursive: true });
    const real = readFileSync(fx.path);
    rmSync(fx.path);
    writeFileSync(inTrash(fx.path), "no es la receta");
    const r = await janitor().runPass();
    expect(r.reconcile.recovered).toBe(0);
    expect(r.reconcile.unsafe).toBeGreaterThanOrEqual(1);
    expect(existsSync(fx.path)).toBe(false);
    expect(readFileSync(inTrash(fx.path), "utf8")).toBe("no es la receta");
    // Control: con el fichero correcto (mismo tamaño), sí se devuelve.
    writeFileSync(inTrash(fx.path), real);
    const r2 = await janitor().runPass();
    expect(r2.reconcile.recovered).toBe(1);
    expect(sha(readFileSync(fx.path))).toBe(fx.sha256);
  });
});

describe("PR7-05 / R357-04 · carreras deterministas con puerta de cerrojo (pg_stat_activity)", () => {
  it("[R1-janitor-primero] el janitor mueve a .trash con la fila bloqueada; la restauración espera y queda PENDIENTE", async () => {
    await set("replays.janitor.enabled", true);
    const id = await battle();
    const fx = await publish(id);
    expect((await del(id, okDelete(id))).status).toBe(200);
    const g = await holdArtifactLock(id);
    const pass = janitor().runPass();
    await waitLockWaiters(1);
    const restore = restoreDirect(id);
    await waitLockWaiters(2);
    g.release();
    await g.done;
    const r = await pass;
    const out = await restore;
    expect(r.moved).toBe(2);
    expect(out).toMatchObject({ ok: { status: "pending" } });
    const a = await art(id);
    expect(a.state).toBe("trashed");
    expect(a.trash_moved_at).not.toBeNull();
    expect((await bat(id)).replay_ref).toBeNull();
    await assertPublishedHasFiles(id, fx);
    const r2 = await janitor().runPass();
    expect(r2.restored).toBe(1);
    await assertPublishedHasFiles(id, fx);
    expect((await art(id)).state).toBe("published");
  }, 60_000);

  it("[R2-api-primero] la restauración publica en el acto; el janitor espera y, al ver `published`, no mueve nada", async () => {
    await set("replays.janitor.enabled", true);
    const id = await battle();
    const fx = await publish(id);
    expect((await del(id, okDelete(id))).status).toBe(200);
    const g = await holdArtifactLock(id);
    const restore = restoreDirect(id);
    await waitLockWaiters(1);
    const pass = janitor().runPass();
    await waitLockWaiters(2);
    g.release();
    await g.done;
    const out = await restore;
    const r = await pass;
    expect(out).toMatchObject({ ok: { status: "restored" } });
    expect(r.moved).toBe(0);
    expect((await art(id)).state).toBe("published");
    await assertPublishedHasFiles(id, fx);
  }, 60_000);

  it("[R3-purga-frente-a-restaurar] purga con la fila bloqueada: restaurar después ⇒ 409 replay_purged; restaurar antes ⇒ la purga no borra", async () => {
    await set("replays.janitor.enabled", true);
    await set("replays.retention.trash_days", 7);
    const purgeReady = async () => {
      const id = await battle();
      const fx = await publish(id);
      expect((await del(id, okDelete(id))).status).toBe(200);
      await janitor().runPass(); // a .trash/
      clock = new Date(clock.getTime() + 20 * 60_000);
      const p = await post(`/admin/replays/${id}/purge`, {
        password: DEV_PASSWORD,
        confirmPhrase: `PURGAR REPLAY ${p8(id)}`,
      });
      expect(p.status).toBe(200);
      return { id, fx };
    };
    // Orden 1: purga primero.
    const a = await purgeReady();
    let g = await holdArtifactLock(a.id);
    let pass = janitor().runPass();
    await waitLockWaiters(1);
    let restore = restoreDirect(a.id);
    await waitLockWaiters(2);
    g.release();
    await g.done;
    expect((await pass).purged).toBe(1);
    expect(await restore).toEqual({ err: "replay_purged" });
    expect((await art(a.id)).state).toBe("purged");
    // Orden 2: restauración primero (cancela la purga pedida): la purga, al reevaluar, no borra nada.
    const b = await purgeReady();
    g = await holdArtifactLock(b.id);
    restore = restoreDirect(b.id);
    await waitLockWaiters(1);
    pass = janitor().runPass();
    await waitLockWaiters(2);
    g.release();
    await g.done;
    expect(await restore).toMatchObject({ ok: { status: "pending" } });
    const rb = await pass;
    expect(rb.purged).toBe(0);
    expect(existsSync(inTrash(b.fx.path)) && existsSync(inTrash(b.fx.viewPath))).toBe(true);
    expect((await art(b.id)).state).toBe("trashed");
    const r2 = await janitor().runPass();
    expect(r2.restored).toBe(1);
    await assertPublishedHasFiles(b.id, b.fx);
  }, 90_000);
});

describe("PR-7 · reautenticación con 2FA (al final: deja la 2FA del admin activada)", () => {
  it("[A11-totp-reutilizado] con 2FA: el mismo código dos veces ⇒ 401 totp_code_reused, sin efecto", async () => {
    const en = await enable2faFor(app, admin, DEV_PASSWORD);
    expect(en.status, JSON.stringify(en.body)).toBe(200);
    const id = await battle();
    await publish(id);
    const code = await freshTotp(en.body.secret);
    const ok = await del(id, { ...okDelete(id), totp: code });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const id2 = await battle();
    await publish(id2);
    const reused = await del(id2, { ...okDelete(id2), totp: code });
    expect(reused.status).toBe(401);
    expect(reused.body.error).toBe("totp_code_reused");
    expect((await art(id2)).state).toBe("published");
    expect((await del(id2, okDelete(id2))).status).toBe(401); // sin TOTP
    const purge = await post(`/admin/replays/${id}/purge`, {
      password: DEV_PASSWORD,
      totp: code,
      confirmPhrase: `PURGAR REPLAY ${p8(id)}`,
    });
    expect(purge.status).toBe(401);
    expect(purge.body.error).toBe("totp_code_reused");
    expect((await art(id)).purge_requested_at).toBeNull();
  });
});
