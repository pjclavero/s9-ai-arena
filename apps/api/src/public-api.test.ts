/**
 * T7.5 · DoD: barrido de fugas por contrato (x-private), espectador anónimo
 * (batalla en directo + replay sin cuenta), cuotas anónimas (429 + api_usage)
 * y caché de clasificaciones que nunca sirve datos obsoletos >60 s.
 * También: torneos (inscripción/cierre, cap. 17.2) y mapas con código real de E4.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS, DEFAULT_RULESET_ID } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { loadContract } from "./openapi.js";
import { implementedOperations } from "./registry.js";
import { getStandings, updateStandings, clearStandingsCache } from "./services/standings.js";
import { ACTIVE_SEASON_ID } from "../../tournament-worker/src/season.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..", "..");
const GOOD_LOADOUT = JSON.parse(
  readFileSync(join(REPO, "packages", "module-catalog", "examples", "loadout-medium-gunner.json"), "utf8"),
);

let h: TestDbHandle;
let app: Express;
let dev: string;
let organizer: string;
let botId: string;
let liveBattleId: string;
let finishedBattleId: string;
let replayBytes: Buffer;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  clearStandingsCache();
  // Carril J · este archivo cubre el DoD del espectador/replay PÚBLICOS ANÓNIMOS
  // (T7.5), que viven detrás de S9_PUBLIC_SPECTATE_ENABLED. Se enciende
  // EXPLÍCITAMENTE (inyectada, nunca del entorno real): con la puerta apagada la
  // API no emite ticket anónimo. Son controles POSITIVOS del camino público; el
  // negativo está en apps/api/src/j-fail-closed-ticket.test.ts.
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 1000, windowMs: 3600_000 },
    publicSpectateEnabled: true,
  });
  dev = await tokenFor(h.db, DEV_USERS.developer);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);

  // Bot publicado (vía API real, con FakeBotManager)
  const auth = { Authorization: `Bearer ${dev}` };
  const bot = await request(app).post("/bots").set(auth).send({ name: "public-bot", visibility: "public" });
  botId = bot.body.id;
  await request(app).post(`/bots/${botId}/loadouts`).set(auth).send(GOOD_LOADOUT);
  const v = await request(app)
    .post(`/bots/${botId}/versions`)
    .set(auth)
    .field("runtime", "python")
    .field("loadoutRevision", "1")
    .attach("source", Buffer.from("print('x')"), "bot.py");
  await request(app).post(`/bots/${botId}/versions/${v.body.version}/actions/submit`).set(auth);
  await request(app).post(`/bots/${botId}/versions/${v.body.version}/actions/publish`).set(auth).send({});

  // Batalla en directo + batalla terminada con replay en archivo (política 23.1)
  const [live] = await h
    .db("battles")
    .insert({
      status: "running",
      official: false,
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      map_id: "mvp-arena-01",
      map_version: 1,
      seed: "seed-live",
    })
    .returning("*");
  liveBattleId = live.id;
  await h.db("participants").insert({ battle_id: liveBattleId, bot_id: botId, version: 1, team: "A" });

  const replayDir = mkdtempSync(join(tmpdir(), "e7-replays-"));
  replayBytes = Buffer.from("replay-comprimido-de-prueba");
  // V1 REPLAYS PR-4 · sólo una receta S9R/1 (`.s9r`) es un replay; el crudo se sirve tal cual (bytes opacos).
  const replayPath = join(replayDir, "battle.1.s9r");
  writeFileSync(replayPath, replayBytes);
  const [done] = await h
    .db("battles")
    .insert({
      status: "finished",
      official: true,
      mode: "deathmatch",
      ruleset_id: DEFAULT_RULESET_ID,
      map_id: "mvp-arena-01",
      map_version: 1,
      seed: "seed-done",
      replay_ref: replayPath,
      final_state_hash: "ab".repeat(32),
      engine_versions: JSON.stringify({
        engine: "e2@1",
        physics: "rapier2d-compat",
        rules: "1",
        catalog: "mvp@1",
        protocol: "arena/1",
      }),
      result: JSON.stringify({ score: { A: 1 }, ticks: 9000 }),
    })
    .returning("*");
  finishedBattleId = done.id;
  await h
    .db("participants")
    .insert({ battle_id: finishedBattleId, bot_id: botId, version: 1, team: "A", outcome: "win" });
  await h
    .db("battle_stats")
    .insert({ battle_id: finishedBattleId, bot_id: botId, stats: JSON.stringify({ damageDealt: 120 }) });
  await updateStandings(h.db, "current", "deathmatch", [{ botId, rank: 1, rating: 1520, wins: 3, losses: 1 }]);
}, 120000);

afterAll(async () => {
  await h.stop();
});

describe("T7.5 espectador anónimo (DoD: batalla en directo y replay sin cuenta)", () => {
  it("un visitante lista batallas en directo y saca ticket; el replay privado sólo lo baja su participante (TD-004)", async () => {
    const live = await request(app).get("/battles?status=running");
    expect(live.status).toBe(200);
    expect(live.body.items.some((b: { id: string }) => b.id === liveBattleId)).toBe(true);

    const ticket = await request(app).post(`/battles/${liveBattleId}/spectate-ticket`);
    expect(ticket.status).toBe(201);
    expect(ticket.body.ticket).toBeTruthy();
    expect(ticket.body.wsUrl).toContain(liveBattleId);
    expect(new Date(ticket.body.expiresAt).getTime()).toBeGreaterThan(Date.now());

    // PRC (TD-004) · el replay de una batalla con un bot PRIVADO ya no se sirve
    // a anónimos (antes: 200 con los bytes). Mismo 404 que un id inexistente.
    const anon = await request(app).get(`/replays/${finishedBattleId}`);
    expect(anon.status).toBe(404);
    expect(anon.body.error).toBe("not_found");

    // Su dueño (participante) sí lo baja, y nunca con caché compartida.
    const replay = await request(app)
      .get(`/replays/${finishedBattleId}`)
      .set("Authorization", `Bearer ${dev}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(replay.status).toBe(200);
    expect(Buffer.compare(replay.body as Buffer, replayBytes)).toBe(0);
    expect(replay.headers["cache-control"]).toBe("private, no-store");

    // UX-D (G-08 · TD-047) · auditoría y stats siguen la MISMA política que el
    // replay: sin S9_PUBLIC_REPLAYS_ENABLED, la batalla terminada no es pública
    // (antes un anónimo leía ambas de cualquier batalla). Su participante, sí.
    expect((await request(app).get(`/battles/${finishedBattleId}/audit`)).status).toBe(404);
    expect((await request(app).get(`/battles/${finishedBattleId}/stats`)).status).toBe(404);

    const audit = await request(app).get(`/battles/${finishedBattleId}/audit`).set("Authorization", `Bearer ${dev}`);
    expect(audit.status).toBe(200);
    expect(audit.body.finalStateHash).toBe("ab".repeat(32));
    expect(audit.body.artifacts[0].artifactHash).toBeTruthy();

    const stats = await request(app).get(`/battles/${finishedBattleId}/stats`).set("Authorization", `Bearer ${dev}`);
    expect(stats.status).toBe(200);
    expect(stats.body.perBot[botId].damageDealt).toBe(120);
  });

  it("R2.6 (ERR-SEC-16): en producción el ticket exige SPECTATE_WS_URL con wss:// — falla cerrado si va en claro", async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevUrl = process.env.SPECTATE_WS_URL;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.SPECTATE_WS_URL; // defecto ws:// en claro ⇒ 500, no ticket
      const sinUrl = await request(app).post(`/battles/${liveBattleId}/spectate-ticket`);
      expect(sinUrl.status).toBe(500);
      expect(sinUrl.body.error ?? sinUrl.body.code).toBe("spectate_ws_misconfigured");

      process.env.SPECTATE_WS_URL = "ws://gateway.interno/spectate"; // en claro ⇒ igual de mal
      const enClaro = await request(app).post(`/battles/${liveBattleId}/spectate-ticket`);
      expect(enClaro.status).toBe(500);

      process.env.SPECTATE_WS_URL = "//otro.example/spectate"; // protocol-relative ⇒ también 500
      const relProto = await request(app).post(`/battles/${liveBattleId}/spectate-ticket`);
      expect(relProto.status).toBe(500);

      // REVIEW (TD-030) · ruta del MISMO ORIGEN: el navegador la ancla a wss bajo https.
      process.env.SPECTATE_WS_URL = "/ws/spectate";
      const rel = await request(app).post(`/battles/${liveBattleId}/spectate-ticket`);
      expect(rel.status).toBe(201);
      expect(rel.body.wsUrl).toBe(`/ws/spectate/${liveBattleId}`);

      process.env.SPECTATE_WS_URL = "wss://arena.example/spectate";
      const seguro = await request(app).post(`/battles/${liveBattleId}/spectate-ticket`);
      expect(seguro.status).toBe(201);
      expect(seguro.body.wsUrl.startsWith("wss://")).toBe(true);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevUrl === undefined) delete process.env.SPECTATE_WS_URL;
      else process.env.SPECTATE_WS_URL = prevUrl;
    }
  });
});

describe("T7.5 barrido de fugas por contrato (x-private)", () => {
  it("ninguna respuesta pública contiene campos x-private del OpenAPI", async () => {
    const contract = loadContract();
    const privateFields = contract.privateFieldNames;
    expect(privateFields.size).toBeGreaterThan(3); // email, roles, accessToken, logUrl…

    const params: Record<string, string> = {
      userId: (await h.db("users").where({ email: DEV_USERS.developer }).first()).id,
      botId,
      // UX-D (G-08) · la batalla EN DIRECTO de un bot público es la que un anónimo
      // puede leer con el espectador público encendido (la terminada ya no).
      battleId: liveBattleId,
      buildId: "",
      mapId: "mvp-arena-01",
      tournamentId: "",
      sessionId: "",
      version: "1",
      catalogVersion: "mvp@1",
      teamId: "",
    };

    const swept: string[] = [];
    for (const op of implementedOperations) {
      // Se barren los endpoints ANÓNIMOS del contrato, salvo el intercambio de
      // credenciales (tag auth: login/refresh devuelven SUS propios tokens).
      if (!op.anonymous || op.extension || op.tags.includes("auth")) continue;
      if (op.method !== "get" && op.operationId !== "getSpectateTicket") continue;
      const path = op.path.replace(/\{([^}]+)\}/g, (_, name: string) => params[name] ?? "1");
      const r = op.method === "get" ? await request(app).get(path) : await request(app).post(path).send({});
      if (r.status >= 400 || !r.headers["content-type"]?.includes("json")) continue;
      swept.push(op.operationId);

      const offenders: string[] = [];
      (function walk(node: unknown): void {
        if (Array.isArray(node)) return node.forEach(walk);
        if (node === null || typeof node !== "object") return;
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (privateFields.has(k)) offenders.push(k);
          walk(v);
        }
      })(r.body);
      expect(offenders, `${op.operationId} filtra campos privados: ${offenders.join(",")}`).toEqual([]);
    }
    // El barrido debe haber ejercitado los recursos públicos principales
    for (const must of [
      "getUserPublic",
      "listBots",
      "getBot",
      "listBattles",
      "getBattle",
      "getBattleAudit",
      "getStandings",
      "listMaps",
      "getSpectateTicket",
    ]) {
      expect(swept, `barrido incluye ${must}`).toContain(must);
    }
  });

  it("el perfil público de un usuario no expone email ni roles; el bot no expone código", async () => {
    const user = await h.db("users").where({ email: DEV_USERS.developer }).first();
    const profile = await request(app).get(`/users/${user.id}`);
    expect(profile.body).toEqual({
      id: user.id,
      displayName: "dev-developer",
      createdAt: expect.any(String),
    });
    // La descarga de código exige autenticación (x-min-role user) + dueño/codePublic
    const src = await request(app).get(`/bots/${botId}/versions/1/source`);
    expect(src.status).toBe(401);
  });
});

describe("T7.5 cuotas anónimas (DoD: 429 y registro en api_usage)", () => {
  it("la cuota anónima corta con 429 y queda registrada", async () => {
    // Limpia el consumo previo de esta IP/ruta (otros tests de este archivo)
    await h.db("api_usage").where({ route: "spectate-ticket" }).delete();
    const strict = createApp({
      db: h.db,
      botManager: new FakeBotManager(h.db),
      anonQuota: { max: 3, windowMs: 3600_000 },
      publicSpectateEnabled: true, // Carril J: la cuota se mide sobre el camino público REAL
    });
    for (let i = 0; i < 3; i++) {
      const ok = await request(strict).post(`/battles/${liveBattleId}/spectate-ticket`);
      expect(ok.status).toBe(201);
    }
    const blocked = await request(strict).post(`/battles/${liveBattleId}/spectate-ticket`);
    expect(blocked.status).toBe(429);

    const usage = await h.db("api_usage").where({ route: "spectate-ticket" }).first();
    expect(usage).toBeTruthy();
    expect(Number(usage.count)).toBeGreaterThanOrEqual(4);

    // Un usuario autenticado no consume cuota anónima
    const authd = await request(strict)
      .post(`/battles/${liveBattleId}/spectate-ticket`)
      .set("Authorization", `Bearer ${dev}`);
    expect(authd.status).toBe(201);
  });
});

describe("T7.5 caché de clasificaciones (DoD: nunca obsoleta >60 s)", () => {
  it("sirve desde caché dentro del TTL y se invalida INMEDIATAMENTE al actualizar", async () => {
    clearStandingsCache();
    const first = await getStandings(h.db, ACTIVE_SEASON_ID, "deathmatch");
    expect(first.fromCache).toBe(false);
    const second = await getStandings(h.db, ACTIVE_SEASON_ID, "deathmatch");
    expect(second.fromCache).toBe(true);

    // Actualización de ratings ⇒ la siguiente lectura ya ve el dato nuevo
    // TD-029 · el writer (worker) escribe en la temporada ACTIVA real; "current" es
    // sólo el alias de lectura de la API (antes este test escribía "current" a mano,
    // justo la temporada que en producción nadie escribe).
    await updateStandings(h.db, ACTIVE_SEASON_ID, "deathmatch", [{ botId, rank: 1, rating: 1600, wins: 4, losses: 1 }]);
    const after = await request(app).get("/standings?seasonId=current&mode=deathmatch");
    expect(after.status).toBe(200);
    expect(after.headers["cache-control"]).toBe("public, max-age=60");
    expect(after.body[0].rating).toBe(1600);
    expect(after.body[0].botName).toBe("public-bot");
  });

  it("la entrada de caché caduca sola a los 60 s aunque nadie invalide", async () => {
    clearStandingsCache();
    const t0 = Date.now();
    await getStandings(h.db, "current", "deathmatch", t0);
    const stale = await getStandings(h.db, "current", "deathmatch", t0 + 59_000);
    expect(stale.fromCache).toBe(true);
    const expired = await getStandings(h.db, "current", "deathmatch", t0 + 61_000);
    expect(expired.fromCache).toBe(false);
  });
});

describe("T7.5 torneos (cap. 17.2) y batallas de práctica", () => {
  it("crear torneo (budget por competición, D7) → inscribir → cerrar congela versiones y publica sólo el compromiso", async () => {
    const t = await request(app).post("/tournaments").set("Authorization", `Bearer ${organizer}`).send({
      name: "liga-skirmish",
      format: "round_robin",
      mode: "deathmatch",
      rulesetId: DEFAULT_RULESET_ID,
      budgetCredits: 950,
    });
    expect(t.status).toBe(201);
    expect(t.body.budgetCredits).toBe(950);
    expect(t.body.state).toBe("open");

    const entry = await request(app)
      .post(`/tournaments/${t.body.id}/entries`)
      .set("Authorization", `Bearer ${dev}`)
      .send({ botId, version: 1 });
    expect(entry.status).toBe(201);
    expect(entry.body.loadoutRevision).toBe(1);
    expect(entry.body.frozen).toBe(false);

    // B (0.5.0) · cerrar exige al menos 2 inscritos: un segundo bot publicado.
    const auth2 = { Authorization: `Bearer ${dev}` };
    const rival = await request(app).post("/bots").set(auth2).send({ name: "public-rival", visibility: "public" });
    await request(app).post(`/bots/${rival.body.id}/loadouts`).set(auth2).send(GOOD_LOADOUT);
    const rv = await request(app)
      .post(`/bots/${rival.body.id}/versions`)
      .set(auth2)
      .field("runtime", "python")
      .field("loadoutRevision", "1")
      .attach("source", Buffer.from("print('y')"), "bot.py");
    await request(app).post(`/bots/${rival.body.id}/versions/${rv.body.version}/actions/submit`).set(auth2);
    await request(app).post(`/bots/${rival.body.id}/versions/${rv.body.version}/actions/publish`).set(auth2).send({});
    const entry2 = await request(app)
      .post(`/tournaments/${t.body.id}/entries`)
      .set(auth2)
      .send({ botId: rival.body.id, version: 1 });
    expect(entry2.status).toBe(201);

    const closed = await request(app)
      .post(`/tournaments/${t.body.id}/actions/close-entries`)
      .set("Authorization", `Bearer ${organizer}`);
    expect(closed.status).toBe(200);
    expect(closed.body.state).toBe("closed");
    // #264 · el lote existe en la BD, pero hasta que el torneo termine sólo sale su compromiso.
    expect(closed.body.seedCommitment).toMatch(/^[0-9a-f]{64}$/);
    expect(closed.body.seedsRevealed).toBeUndefined();
    const closedRow = await h.db("tournaments").where({ id: t.body.id }).first();
    expect(closedRow.seeds_revealed.length).toBeGreaterThan(0);

    const frozenEntry = await h.db("entries").where({ tournament_id: t.body.id }).first();
    expect(frozenEntry.frozen).toBe(true);
    const version = await h.db("bot_versions").where({ bot_id: botId, version: 1 }).first();
    expect(version.state).toBe("frozen");

    // Tras el cierre no hay inscripciones nuevas
    const late = await request(app)
      .post(`/tournaments/${t.body.id}/entries`)
      .set("Authorization", `Bearer ${dev}`)
      .send({ botId, version: 1 });
    expect(late.status).toBe(409);

    // ...y el calendario queda encolado para E9 (pendiente de reconciliación)
    const job = await h.db("jobs").where({ kind: "generate_schedule" }).first();
    expect(job).toBeTruthy();
  });

  it("una batalla de práctica se encola (202) como no oficial", async () => {
    const r = await request(app)
      .post("/battles")
      .set("Authorization", `Bearer ${dev}`)
      .send({
        mode: "deathmatch",
        rulesetId: DEFAULT_RULESET_ID,
        mapId: "mvp-arena-02",
        participants: [{ botId, version: 1, team: "A" }],
      });
    expect(r.status).toBe(202);
    expect(r.body.official).toBe(false);
    expect(r.body.status).toBe("scheduled");
    const job = await h.db("jobs").where({ kind: "run_battle" }).first();
    expect(job).toBeTruthy();
  });
});

describe("T7.5 mapas con el código real de E4", () => {
  it("importar el mapa MVP → publicar (miniatura) → PUT siempre 409 (inmutable)", async () => {
    // FC-C · mvp-arena-01 es contenido base (sin dueño): solo un admin le añade
    // versiones. Se importa una COPIA con mapId propio del developer.
    const mapDoc = Buffer.from(
      JSON.stringify({
        ...JSON.parse(readFileSync(join(REPO, "maps", "mvp-arena-01.json"), "utf8")),
        mapId: "mvp-arena-copia",
      }),
    );
    const imported = await request(app)
      .post("/maps")
      .set("Authorization", `Bearer ${dev}`)
      .attach("file", mapDoc, "mvp-arena-copia.json");
    expect(imported.status).toBe(201);
    expect(imported.body.state).toBe("validated");
    const { mapId, version } = imported.body;

    const published = await request(app)
      .post(`/maps/${mapId}/versions/${version}/actions/publish`)
      .set("Authorization", `Bearer ${organizer}`);
    expect(published.status).toBe(200);
    expect(published.body.state).toBe("published");
    expect(published.body.thumbnailUrl).toContain("data:image/svg+xml");

    const replaced = await request(app)
      .put(`/maps/${mapId}/versions/${version}`)
      .set("Authorization", `Bearer ${await tokenFor(h.db, DEV_USERS.admin)}`);
    expect(replaced.status).toBe(409);
  });

  it("la generación procedural es determinista: misma semilla ⇒ mismo checksum", async () => {
    const params = { widthM: 120, heightM: 80, mode: "deathmatch", mapId: "gen-test" };
    const a = await request(app)
      .post("/maps/generate")
      .set("Authorization", `Bearer ${organizer}`)
      .send({ params: { ...params, mapId: "gen-a" }, seed: "semilla-42" });
    expect(a.status).toBe(201);
    const b = await request(app)
      .post("/maps/generate")
      .set("Authorization", `Bearer ${organizer}`)
      .send({ params: { ...params, mapId: "gen-a" }, seed: "semilla-42" });
    expect(b.status).toBe(201);
    // FC-C · el documento guardado se normaliza a su fila (version = la asignada,
    // checksum canónico), así que v1 y v2 del mismo mapa tienen checksums distintos
    // por construcción. El determinismo se comprueba sobre la GEOMETRÍA generada.
    const geometry = async (r: { body: { mapId: string; version: number } }) => {
      const got = await request(app)
        .get(`/maps/${r.body.mapId}/versions/${r.body.version}/content`)
        .set("Authorization", `Bearer ${organizer}`);
      expect(got.status).toBe(200);
      const { version: _v, checksum: _c, ...rest } = got.body;
      return rest;
    };
    expect(b.body.version).toBe(a.body.version + 1);
    expect(await geometry(b)).toEqual(await geometry(a));

    const c = await request(app)
      .post("/maps/generate")
      .set("Authorization", `Bearer ${organizer}`)
      .send({ params: { ...params, mapId: "gen-a" }, seed: "semilla-43" });
    expect(await geometry(c)).not.toEqual(await geometry(a));
  });

  it("V-05 · el mapa generado declara los modos pedidos; un modo desconocido da 400 y no crea nada", async () => {
    const generate = (params: object) =>
      request(app)
        .post("/maps/generate")
        .set("Authorization", `Bearer ${organizer}`)
        .send({ params: { widthM: 40, heightM: 40, ...params }, seed: "v05" });
    const ok = await generate({ mapId: "gen-v05", modes: ["deathmatch", "team_deathmatch"] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.supportedModes).toEqual(["deathmatch", "team_deathmatch"]);
    const bad = await generate({ mapId: "gen-v05-malo", modes: ["deathmach"] });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toMatch(/modo desconocido/);
    expect(await h.db("map_versions").where({ map_id: "gen-v05-malo" })).toHaveLength(0);
  });
});

describe("N4/R10 slice 2: borrador del editor de mapas (saveMapDraft)", () => {
  const mvpMap = JSON.parse(readFileSync(join(REPO, "maps", "mvp-arena-01.json"), "utf8"));

  it("borrador válido y publicable → 201, state draft, checks presentes", async () => {
    const draft = { ...mvpMap, mapId: "draft-ok-01" };
    const r = await request(app).post("/maps/drafts").set("Authorization", `Bearer ${dev}`).send(draft);
    expect(r.status).toBe(201);
    expect(r.body.state).toBe("draft");
    expect(r.body.mapId).toBe("draft-ok-01");
    expect(Array.isArray(r.body.checks)).toBe(true);
    expect(r.body.checks.some((c: { severity: string }) => c.severity === "error")).toBe(false);
  });

  it("borrador NO publicable (sin spawns) → también 201, y los checks reflejan el error", async () => {
    const draft = { ...mvpMap, mapId: "draft-broken-01", layers: { ...mvpMap.layers, spawns: [] } };
    const r = await request(app).post("/maps/drafts").set("Authorization", `Bearer ${dev}`).send(draft);
    expect(r.status).toBe(201);
    expect(r.body.state).toBe("draft");
    expect(r.body.checks.some((c: { severity: string }) => c.severity === "error")).toBe(true);

    // Se recupera con getMapVersion y sigue en 'draft' (no se coló como publicable).
    // FC-C · un borrador solo lo ve su dueño: se pide con su sesión.
    const got = await request(app)
      .get(`/maps/${r.body.mapId}/versions/${r.body.version}`)
      .set("Authorization", `Bearer ${dev}`);
    expect(got.status).toBe(200);
    expect(got.body.state).toBe("draft");
  });

  it("entrada basura (no-mapa) → 400", async () => {
    const r = await request(app)
      .post("/maps/drafts")
      .set("Authorization", `Bearer ${dev}`)
      .send({ hola: "no soy un mapa" });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("bad_request");
  });

  it("sin auth → 401", async () => {
    const r = await request(app)
      .post("/maps/drafts")
      .send({ ...mvpMap, mapId: "draft-noauth" });
    expect(r.status).toBe(401);
  });

  it("rol insuficiente (visitor) → 403", async () => {
    const visitor = await tokenFor(h.db, DEV_USERS.visitor);
    const r = await request(app)
      .post("/maps/drafts")
      .set("Authorization", `Bearer ${visitor}`)
      .send({ ...mvpMap, mapId: "draft-visitor" });
    expect(r.status).toBe(403);
  });
});
