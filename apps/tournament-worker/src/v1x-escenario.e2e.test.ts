/**
 * Equipo G · ESCENARIO INTEGRAL de cierre, los 18 pasos de docs/testing/v1x-aceptacion.md, en orden y sobre UNA instalación:
 * la V1 ficticia, migrada. Son de verdad PostgreSQL, la API y el worker (cada uno con su rol), la cola, el motor, el
 * protocolo WebSocket de los bots y los replays. Son de mentira dos cosas: el contenedor (un cliente que habla el protocolo)
 * y quién gana cada batalla, que lo fija la prueba para poder calcular los puntos a mano.
 *
 * Los pasos que usan algo que esta rama todavía no tiene salen como SALTADOS, con lo que les falta: no cuentan como
 * probados. Con todas las migraciones presentes no se salta ninguno. Lo que se ve en pantalla está en
 * tests/browser/specs/v1x-escenario.spec.ts.
 *
 * Con `S9_ESCENARIO_OUT=<directorio>` cada paso deja su evidencia en JSON.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Knex } from "knex";
import { createApp } from "../../api/src/app.js";
import { MIGRATIONS, migrateToLatest } from "../../api/src/db/migrations.js";
import { DEV_PASSWORD, DEV_USERS, seedDev } from "../../api/src/db/seeds/dev.js";
import { FakeBotManager } from "../../api/src/services/bot-manager.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import {
  installV1,
  migrateToV1,
  V1_SEASON,
  V1_TEAMS,
  V1_TOURNAMENTS,
  V1_USERS,
  v1Email,
  v1Photo,
  type V1Photo,
  type V1Table,
} from "../../api/src/testing/v1-installation.js";
import { verify, type Replay } from "../../arena-engine/src/replay.js";
import { FakeBootstrapRunner } from "../../bot-manager/tests/fake-bootstrap-runner.js";
import { SandboxHost } from "../../bot-manager/src/sandbox-host.js";
import { readS9rReplay } from "../../replay-service/src/testing/s9r-fixture.js";
import { containerAgents } from "./container-agents.js";
import { makeDefaultHandlers, type AgentDriver } from "./engine-executor.js";
import { InfrastructureFailure } from "./errors.js";
import type { JobRow } from "./queue.js";
import { createPublishedBot } from "./testing/fixtures.js";
import { TournamentWorker } from "./worker.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
type Method = "get" | "put" | "post" | "delete";
type Side = "rojo" | "azul";

const PRESENT = new Set(MIGRATIONS.map((m) => m.name.slice(0, 3)));
/** Temporadas, reglas, Elo, alineaciones, mapas y salida, memoria. */
const UNION = ["039", "040", "041", "042", "043", "044"];
const MAPS = ["g-uno", "g-dos", "g-tres", "g-cuatro", "g-cinco"];
const MODE = "team_deathmatch";
/** Elo de Rojo tras ganar tres batallas y perder una, K = 24 y los dos desde 1000. Calculado fuera del producto. */
const RED_ELO = 1019.2898876122817;
/** El mismo, devuelta la derrota de la final; y devuelta además la primera victoria, que le dio 12 puntos. */
const RED_ELO_WITHOUT_FINAL = 1033.5811203524838;
const RED_ELO_WITHOUT_BOTH = RED_ELO_WITHOUT_FINAL - 12;

let h: TestDbHandle;
let app: Express;
let api: Knex;
let workerDb: Knex;
let dir: string;
let runner: FakeBootstrapRunner;
let worker: TournamentWorker;
let handlers: Record<string, (job: JobRow, ctx: never) => Promise<unknown>>;
let photo: V1Photo;
/** Quién gana las batallas de cada torneo. */
const winners = new Map<string, Side>();
const tok: Record<string, string> = {};
const bots = {} as Record<Side, string[]>;
const team: Record<Side, string> = { rojo: V1_TEAMS.rojo, azul: V1_TEAMS.azul };
const started = performance.now();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "v1x-escenario-"));
  h = await startTestDb({ migrate: false });
}, 180_000);
afterAll(async () => {
  runner?.closeAll();
  await h?.stop();
  rmSync(dir, { recursive: true, force: true });
});

let broken: string | null = null;
function paso(n: number, title: string, needs: string[], run: () => Promise<unknown>) {
  it(`paso ${n} · ${title}`, async (ctx) => {
    const missing = needs.filter((m) => !PRESENT.has(m));
    if (missing.length > 0) return ctx.skip(`faltan las migraciones ${missing.join(", ")}`);
    // Cada paso sigue con lo que dejó el anterior: tras un fallo, los demás no dirían nada.
    if (broken) throw new Error(`no se ejecuta: falló el ${broken}`);
    broken = `paso ${n}`;
    const evidence = await run();
    broken = null;
    const out = process.env.S9_ESCENARIO_OUT;
    if (!out) return;
    mkdirSync(out, { recursive: true });
    const name = `paso-${String(n).padStart(2, "0")}.json`;
    writeFileSync(join(out, name), JSON.stringify({ paso: n, title, evidence: evidence ?? null }, null, 2));
  }, 300_000);
}

const call = (method: Method, path: string, who: string | null, body?: object) => {
  const r = request(app)[method](path);
  if (who) void r.set("Authorization", `Bearer ${tok[who]}`);
  return body ? r.send(body) : r;
};
async function ok(method: Method, path: string, who: string | null, body?: object): Promise<Row> {
  const r = await call(method, path, who, body);
  expect([method, path, r.status < 300 ? "bien" : [r.status, r.body]]).toEqual([method, path, "bien"]);
  return r.body;
}
async function refused(r: request.Test): Promise<[number, string]> {
  const res = await r;
  return [res.status, res.body.error];
}

/** Worker, motor y protocolo de verdad; los bots son clientes que lo hablan y siempre quieren aprender algo. */
async function startWorker() {
  runner = new FakeBootstrapRunner(() => {
    const behaviour: Row = {
      memory: { schema: "v1", saves: { individual: { add: { jugadas: 1 } }, team: { add: { aportes: 1 } } } },
    };
    return behaviour;
  });
  const containers = containerAgents({
    runner,
    provider: {
      async openBattle() {
        const host = await SandboxHost.start({ advertiseHost: "127.0.0.1", bindHost: "127.0.0.1", port: 0 });
        return {
          wss: host.wss,
          port: host.port,
          async plan() {
            const offer = host.offerArtifact(Buffer.from("arena-artifact/v1\n"), "0".repeat(64));
            return {
              imageDigest: `ghcr.io/example/runtime-python@sha256:${"1a".repeat(32)}`,
              env: { ARTIFACT_URL: offer.url, ARTIFACT_TOKEN: offer.token, ARTIFACT_SHA256: offer.sha256 },
              cmd: ["-c", "bootstrap"],
              autoRemove: true,
              startup: offer.signals,
            };
          },
          close: () => host.close(),
        };
      },
    },
    network: "arena",
    engineHost: "127.0.0.1",
    tickIntervalMs: 5,
  });
  const agents: AgentDriver = {
    kind: containers.kind,
    async run(input) {
      const out = await containers.run(input);
      const { tournament_id } = await h.db("battles").where({ id: input.battleId }).first("tournament_id");
      const side = winners.get(tournament_id);
      if (!side) return out;
      const won = input.vehicles.find((v) => bots[side].includes(v.botId))!.team;
      return { ...out, result: { ...out.result, winner: won, score: { [won]: 3 } } };
    },
  };
  const wired = await makeDefaultHandlers({
    db: workerDb,
    agents,
    rulesetOverrides: { timeLimitTicks: 60 },
    replaysDir: dir,
  });
  handlers = wired.handlers as never;
  worker = new TournamentWorker({
    db: workerDb,
    workerId: "escenario",
    handlers: wired.handlers,
    onExhausted: (job) => wired.onExhausted(workerDb, job),
  });
}
async function drain() {
  for (let i = 0; i < 60; i++) {
    const n = await worker.drain();
    // Con memoria, cada juego de una serie espera unos segundos al anterior: aquí no se espera.
    const waiting = await h
      .db("jobs")
      .where({ status: "queued" })
      .whereRaw("run_after > now() AND run_after <= now() + interval '1 minute'")
      .update({ run_after: h.db.fn.now() });
    if (n === 0 && waiting === 0) return;
  }
  throw new Error("la cola no se vacía");
}
/** El reloj se adelanta moviendo los plazos del torneo, nunca esperando. */
async function advance(tournamentId: string, minutes: number) {
  const back = (col: string) => h.db.raw(`?? - ? * interval '1 minute'`, [col, minutes]);
  await h
    .db("match_lineup_windows")
    .where({ tournament_id: tournamentId })
    .update({ lock_at: back("lock_at"), starts_at: back("starts_at") });
  await h
    .db("jobs")
    .whereRaw("payload->>'battleId' IN (SELECT id::text FROM battles WHERE tournament_id = ?)", [tournamentId])
    .update({ run_after: back("run_after") });
}

const battlesOf = (t: string): Promise<Row[]> =>
  h.db("battles").where({ tournament_id: t }).orderBy("game_index").select("*");
/** Filas de la V1 que ya no están tal cual. Lo que se añade después no cuenta. */
async function lostFromV1(): Promise<[V1Table, string][]> {
  const now = await v1Photo(h.db);
  return (Object.keys(photo) as V1Table[]).flatMap((t) => {
    const rows = new Set(now[t]);
    return photo[t].filter((r) => !rows.has(r)).map((r): [V1Table, string] => [t, r]);
  });
}
/** Todo lo que puntúa, aprende o deja constancia, sin la hora de la última escritura. */
async function effects(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of [
    "tournaments",
    "matches",
    "battles",
    "participants",
    "ratings",
    "rating_events",
    "standings",
    "scoped_ratings",
    "scoped_rating_events",
    "battle_lineups",
    "battle_stats",
    "battle_deployments",
    "map_decisions",
    "memory_spaces",
    "memory_snapshots",
    "memory_journal",
  ])
    out[table] = (await h.db(table).select("*")).map(({ updated_at: _u, ...r }: Row) => JSON.stringify(r)).sort();
  return out;
}

/** Nadie de fuera, tampoco quien modera, sabe quién juega: ni los titulares ni que haya algo preparado. */
async function lineupsHidden(t: string, matchId: string) {
  for (const who of ["azul", null, "moderator"]) {
    const seen = await ok("get", `/tournaments/${t}/matches/${matchId}/lineups`, who);
    expect([who, seen.revealed, seen.teams]).toEqual([who, false, []]);
  }
}
/** Lo que cambia en cada petición sin depender de lo que se busca. */
const VOLATILE = /"(correlationId|serverTime|generatedAt|now|checkedAt|uptimeSeconds|at)":("[^"]*"|[\d.]+)/g;
/** Lo que ven el rival, el público y quien emite de un enfrentamiento. */
async function outsideView(t: string, matchId: string, battleId: string) {
  const out: Record<string, string> = {};
  const paths = [
    `/tournaments/${t}`,
    `/tournaments/${t}/matches`,
    `/tournaments/${t}/battles`,
    `/tournaments/${t}/matches/${matchId}/lineups`,
    `/tournaments/${t}/teams/${team.rojo}/lineups`,
    `/tournaments/${t}/map-decisions`,
    `/battles`,
    `/battles/${battleId}`,
    `/battles/${battleId}/deployment`,
    `/battles/${battleId}/audit`,
    `/battles/${battleId}/stats`,
    `/public/battles/live`,
    `/public/battles/${battleId}`,
    `/replays/${battleId}`,
    `/formations`,
  ];
  for (const who of ["azul", null, "moderator"])
    for (const path of paths) {
      const r = await call("get", path, who);
      out[`${who ?? "público"} ${path}`] = `${r.status} ${(r.text ?? "").replace(VOLATILE, '"$1":0')}`;
    }
  const r = await call("get", "/admin/streaming", "admin");
  out["emisión"] = `${r.status} ${(r.text ?? "").replace(VOLATILE, '"$1":0')}`;
  return out;
}

const refs = (ids: string[]) => ids.map((botId) => ({ botId, version: 1 }));
const pick = (ids: string[]) => ids.map((botId, i) => ({ slot: i + 1, botId, version: 1 }));

describe("escenario integral de competición", () => {
  let oldSeason: Row;
  let season: Row;
  let cup: Row;
  /** Dos del campeonato (uno al mejor de tres y con memoria; otro, doble y sin ella) y un amistoso. */
  let t1: string, t2: string, friendly: string;
  let match1: string;
  let templates: Row[];
  let secretFormation: Row;
  let history: Row;
  let done: Record<string, string[]>;

  const seasonAction = async (id: string, action: string) => {
    const plan = await ok("post", `/admin/seasons/${id}/preview`, "admin", { action });
    return ok("post", `/admin/seasons/${id}/${action}`, "admin", {
      version: plan.season.version,
      closesSeasonId: plan.closes?.id ?? null,
      reason: "escenario",
      confirmPhrase: plan.confirmPhrase,
      password: DEV_PASSWORD,
    });
  };
  const cupTable = () => ok("get", `/championships/${cup.id}/table`, null);
  /** Lo que un visitante puede consultar de lo ya jugado. */
  const published = async () => ({
    table: await cupTable(),
    rules: await ok("get", `/tournaments/${t2}/rules`, null),
    points: await Promise.all([t1, t2, friendly].map((t) => ok("get", `/tournaments/${t}/points-table`, null))),
    standings: await ok("get", `/standings?seasonId=${season.id}&mode=${MODE}`, null),
    elo: await Promise.all(
      ["bot", "bot_version", "team"].map((scope) =>
        ok("get", `/ratings?scope=${scope}&seasonId=${season.id}&mode=${MODE}`, null),
      ),
    ),
  });

  paso(1, "instalar la V1 ficticia y guardar la foto", [], async () => {
    await migrateToV1(h.db);
    await installV1(h.db);
    photo = await v1Photo(h.db);
    expect(photo.tournaments).toHaveLength(Object.keys(V1_TOURNAMENTS).length);
    expect(photo.rating_events.length).toBeGreaterThan(40);
    return Object.fromEntries(Object.entries(photo).map(([t, rows]) => [t, rows.length]));
  });

  paso(2, "migrar a la última versión no cambia la foto", [], async () => {
    await migrateToLatest(h.db);
    expect(await v1Photo(h.db)).toEqual(photo);

    // Cuentas de gestión y contenido jugable, sin tocar nada de la V1.
    await seedDev(h.db);
    const base = await h.db("map_versions").where({ map_id: "mvp-arena-01", version: 1 }).first();
    for (const id of MAPS) {
      await h.db("maps").insert({ id, name: `Mapa ${id}` });
      await h.db("map_versions").insert({
        map_id: id,
        version: 1,
        state: "published",
        supported_modes: JSON.stringify(base.supported_modes),
        width_m: base.width_m,
        height_m: base.height_m,
        content: JSON.stringify({ ...base.content, mapId: id }),
      });
    }
    for (const side of ["rojo", "azul"] as const) {
      bots[side] = [];
      for (let i = 0; i < 6; i++) {
        const b = await createPublishedBot(h.db, `g-${side}-${i + 1}`, { ownerId: V1_USERS[side] });
        await h.db("bots").where({ id: b.botId }).update({ team_id: team[side] });
        bots[side].push(b.botId);
      }
      tok[side] = await tokenFor(h.db, v1Email(side));
    }
    for (const role of ["admin", "organizer", "moderator", "user"] as const)
      tok[role] = await tokenFor(h.db, DEV_USERS[role]);
    api = await h.as("s9_api");
    workerDb = await h.as("s9_worker");
    app = createApp({
      db: api,
      botManager: new FakeBotManager(h.db),
      // Encendidas, como en producción: si no, el público recibiría 404 en todo y no se probaría qué ve.
      publicReplaysEnabled: true,
      publicSpectateEnabled: true,
      anonQuota: { max: 100_000, windowMs: 3_600_000 },
      adminUsersLimiter: { hit: () => true } as never,
    });
    await startWorker();
    expect(await lostFromV1()).toEqual([]);
    return { migraciones: MIGRATIONS.map((m) => m.name).slice(-7) };
  });

  paso(3, "la V1 pasa a pruebas, se abre la oficial y el histórico se sigue consultando", UNION, async () => {
    const old = `/standings?seasonId=${V1_SEASON}&mode=${MODE}`;
    const before = await ok("get", old, null);
    expect(before).not.toEqual([]);
    oldSeason = await seasonAction(V1_SEASON, "convert");
    expect(oldSeason).toMatchObject({ kind: "test", state: "active" });
    season = await ok("post", "/admin/seasons", "admin", { name: "Oficial", kind: "official" });
    season = await seasonAction(season.id, "activate");
    expect(season).toMatchObject({ kind: "official", state: "active" });
    expect(await ok("get", old, null)).toEqual(before);
    expect(await ok("get", "/standings", null)).toEqual([]);
    const { currentSeasonId } = await ok("get", "/seasons", null);
    expect(currentSeasonId).toBe(season.id);
    return { oldSeason, season };
  });

  paso(4, "campeonato con dos torneos y un amistoso suelto", UNION, async () => {
    const create = async (name: string, extra: object = {}) =>
      (
        await ok("post", "/tournaments", "organizer", {
          name,
          format: "teams",
          mode: MODE,
          rulesetId: "team-deathmatch-mvp",
          rules: { preset: MODE, teamSize: 4 },
          ...extra,
        })
      ).id as string;
    t1 = await create("Jornada", { roundsPerPairing: 3, mapPool: MAPS });
    t2 = await create("Final doble");
    friendly = await create("Amistoso", { purpose: "friendly" });
    winners.set(t1, "rojo").set(t2, "azul").set(friendly, "rojo");
    cup = await ok("post", "/championships", "admin", { name: "Copa", participantKind: "team" });
    const path = `/championships/${cup.id}/tournaments`;
    const withFriendly = { version: cup.version, tournamentIds: [t1, t2, friendly] };
    expect((await refused(call("put", path, "admin", withFriendly)))[0]).toBe(400);
    cup = await ok("put", path, "admin", { version: cup.version, tournamentIds: [t1, t2] });
    expect(cup.tournaments.map((t: Row) => t.tournamentId)).toEqual([t1, t2]);
    for (const t of [t1, t2, friendly]) expect((await ok("get", `/tournaments/${t}`, null)).seasonId).toBe(season.id);
    return { cup, friendly };
  });

  paso(5, "se eligen las reglas y el campeonato las congela con su huella", UNION, async () => {
    templates = (await ok("get", "/rule-templates", "admin")).items;
    const of = (kind: string) => templates.find((t) => t.kind === kind && t.scope === "platform")!;
    const choose = (kind: string) => ({ templateId: of(kind).templateId, templateVersion: of(kind).version });
    await ok("put", `/tournaments/${t2}/rules`, "organizer", {
      ...choose("teams"),
      expectedVersion: 0,
      scoring: { ...of("teams").scoring, multiplier: 2 },
    });
    cup = await ok("put", `/championships/${cup.id}/rules`, "admin", {
      version: cup.version,
      ...choose("championship"),
    });
    cup = await ok("post", `/championships/${cup.id}/state`, "admin", { version: cup.version, state: "active" });
    expect(cup.rules).toMatchObject({ source: { templateId: of("championship").templateId, version: 1 } });
    expect(cup.rules.hash).toMatch(/^[0-9a-f]{64}$/);
    return cup.rules;
  });

  paso(6, "dos equipos con cuatro titulares y dos reservas; lo que no vale se rechaza", UNION, async () => {
    const policy = {
      policy: "strategic",
      maxReserves: 2,
      lockMinutesBefore: 10,
      roundIntervalMinutes: 60,
      firstMatchAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
      reveal: "at_start",
    };
    for (const t of [t1, t2]) await ok("put", `/tournaments/${t}/roster-policy`, "organizer", { policy, version: 0 });
    const enter = (t: string, who: Side, ids: string[], side = who) =>
      call("post", `/tournaments/${t}/team-entries`, who, { teamId: team[side], members: refs(ids) });
    const bad: Record<string, number> = {
      "bot ajeno": (await enter(t1, "rojo", [...bots.rojo.slice(0, 3), bots.azul[0]])).status,
      "equipo ajeno": (await enter(t1, "azul", bots.rojo.slice(0, 4), "rojo")).status,
      "bot repetido": (await enter(t1, "rojo", [...bots.rojo.slice(0, 3), bots.rojo[0]])).status,
      "tres titulares": (await enter(t1, "rojo", bots.rojo.slice(0, 3))).status,
    };
    for (const [what, status] of Object.entries(bad))
      expect([what, status >= 400 && status < 500]).toEqual([what, true]);
    expect(await h.db("entries").whereIn("tournament_id", [t1, t2, friendly])).toEqual([]);

    for (const t of [t1, t2, friendly])
      for (const side of ["rojo", "azul"] as const) {
        expect((await enter(t, side, bots[side].slice(0, 4))).status).toBe(201);
        if (t === friendly) continue;
        const reserves = { reserves: refs(bots[side].slice(4)), version: 0 };
        await ok("put", `/tournaments/${t}/teams/${team[side]}/roster`, side, reserves);
      }
    return bad;
  });

  paso(8, "aprendizaje autorizado en un torneo y apagado en el otro", UNION, async () => {
    const path = (t: string) => `/tournaments/${t}/memory-policy`;
    const off = await ok("get", path(t1), "user");
    expect(off.policy.enabled).toBe(false);
    const policy = { ...off.policy, enabled: true, start: "previous", allowExport: true };
    expect((await refused(call("put", path(t1), "rojo", { policy, version: 0 })))[0]).toBe(403);
    await ok("put", path(t1), "organizer", { policy, version: 0 });
    const seen = [];
    for (const t of [t1, t2]) seen.push((await ok("get", path(t), "user")).policy.enabled);
    expect(seen).toEqual([true, false]);
    return policy;
  });

  paso(7, "mapas secretos, alineación y formación: desde fuera no cambia ni un byte", UNION, async () => {
    const config = { schema: 1, policy: "veto", sidePolicy: "opponent_of_map_choice", secret: true };
    await ok("put", `/tournaments/${t1}/map-policy`, "organizer", { version: 0, config });
    for (const [side, favourite, veto] of [
      ["rojo", "g-uno", "g-dos"],
      ["azul", "g-tres", "g-cuatro"],
    ] as const)
      await ok("put", `/tournaments/${t1}/setups/${team[side]}`, side, {
        version: 0,
        preferences: { favourites: [favourite], vetoes: [veto], side: "red" },
      });
    for (const t of [t1, t2, friendly]) await ok("post", `/tournaments/${t}/actions/close-entries`, "organizer", {});
    const rules = await ok("get", `/tournaments/${t2}/rules`, null);
    expect(rules).toMatchObject({ state: "frozen", scoring: { multiplier: 2 } });
    for (const job of await h.db("jobs").where({ kind: "generate_schedule", status: "queued" })) {
      await handlers.generate_schedule!(job, { db: workerDb, workerId: "escenario" } as never);
      await h.db("jobs").where({ id: job.id }).update({ status: "done" });
    }
    match1 = (await h.db("matches").where({ tournament_id: t1 }).first("id")).id;
    const [game] = await battlesOf(t1);

    const without = await outsideView(t1, match1, game.id);
    const slot = (n: number, forward: number, right: number) => ({
      slot: n,
      forward,
      right,
      heading: 0,
      turretHeading: 0,
    });
    secretFormation = await ok("post", "/formations", "rojo", {
      name: "Cuña secreta",
      shape: "custom",
      slots: [slot(1, 3, 0), slot(2, 0, -3), slot(3, 0, 3), slot(4, -3, 0)],
      teamId: team.rojo,
    });
    await ok("put", `/tournaments/${t1}/teams/${team.rojo}/lineups/${match1}`, "rojo", {
      starters: pick(bots.rojo.slice(0, 4)),
      reserves: refs(bots.rojo.slice(4)),
      formationId: secretFormation.id,
      version: 0,
    });
    await lineupsHidden(t1, match1);
    const withLineup = await outsideView(t1, match1, game.id);
    expect(withLineup).toEqual(without);
    expect(JSON.stringify(withLineup)).not.toContain(secretFormation.id);
    // Y su dueño sí la ve: la comparación no es vacía.
    expect(JSON.stringify(await ok("get", `/tournaments/${t1}/teams/${team.rojo}/lineups`, "rojo"))).toContain(
      secretFormation.id,
    );
    // Nadie de fuera sabe el mapa: ni está decidido en la fila ni hay decisión publicada.
    expect((await battlesOf(t1)).map((b) => b.map_id)).toEqual([null, null, null]);
    return { vistas: Object.keys(without).length };
  });

  paso(10, "pasado el plazo se retira un titular", UNION, async () => {
    const game = (await battlesOf(t1))[0]!;
    await advance(t1, 112);
    const late = { starters: pick(bots.rojo.slice(1, 5)), version: 1 };
    const path = `/tournaments/${t1}/teams/${team.rojo}/lineups/${match1}`;
    expect(await refused(call("put", path, "rojo", late))).toEqual([409, "lineup_locked"]);
    await h.db("bot_versions").where({ bot_id: bots.rojo[2], version: 1 }).update({ state: "suspended" });
    // Bloqueada pero sin empezar: desde fuera sigue sin verse nada.
    await lineupsHidden(t1, match1);
    const view = JSON.stringify(await outsideView(t1, match1, game.id));
    expect(view).not.toContain(secretFormation.id);
    expect(view).not.toMatch(/version_not_playable|substitution/);
    return { retirado: bots.rojo[2] };
  });

  paso(9, "sin nadie conectado, el calendario se juega entero", UNION, async () => {
    await h.db("sessions").delete();
    expect((await call("get", "/me", "rojo")).status).toBe(401);
    await advance(t1, 20);
    await drain();
    await h.db("bot_versions").where({ state: "suspended", bot_id: bots.rojo[2] }).update({ state: "published" });
    await advance(t2, 140);
    await drain();
    const states = await h.db("tournaments").whereIn("id", [t1, t2, friendly]).pluck("state");
    expect(states).toEqual(["finished", "finished", "finished"]);
    for (const [t, n] of [
      [t1, 3],
      [t2, 1],
      [friendly, 1],
    ] as const)
      // A la primera: adelantar las esperas de la cola no puede tapar un fallo que se reintentó.
      expect((await battlesOf(t)).map((b) => [b.status, b.failure_kind, b.run_attempts])).toEqual(
        Array(n).fill(["finished", "none", 1]),
      );
    expect(await h.db("jobs").whereNotIn("status", ["done"]).select("kind", "last_error")).toEqual([]);

    // La reserva prevista, en el puesto del retirado, y el motivo sólo en el historial del equipo.
    const line = [bots.rojo[0], bots.rojo[1], bots.rojo[4], bots.rojo[3]];
    for (const b of await battlesOf(t1)) {
      const played = await h.db("participants").where({ battle_id: b.id }).pluck("bot_id");
      expect(played.filter((id: string) => bots.rojo.includes(id)).sort()).toEqual([...line].sort());
    }
    // Se anota una vez: al bloquear, si ya faltaba entonces, o al empezar el primer juego.
    const log = await h.db("lineup_history").where({ team_id: team.rojo, match_id: match1 }).pluck("detail");
    const substitutions = log.flatMap((d: Row) => d.substitutions ?? []);
    expect(substitutions).toEqual([{ out: bots.rojo[2], in: bots.rojo[4], reason: "version_not_playable" }]);

    for (const side of ["rojo", "azul"] as const) tok[side] = await tokenFor(h.db, v1Email(side));
    for (const role of ["admin", "organizer", "moderator", "user"] as const)
      tok[role] = await tokenFor(h.db, DEV_USERS[role]);
    return { substitutions };
  });

  paso(11, "puntos a mano, tres Elo independientes y el amistoso sin efecto", UNION, async () => {
    const { table, points, standings } = await published();
    // Rojo gana la jornada (25) y pierde la final (18 × 2); Azul, al revés: 18 + 25 × 2.
    expect(table.rows.map((r: Row) => [r.participantId, r.total])).toEqual([
      [team.azul, 68],
      [team.rojo, 61],
    ]);
    // El mejor de tres es UN enfrentamiento: 3 puntos, no 9.
    expect(points.map((p) => p.rows.map((r: Row) => [r.participantId, r.total]))).toEqual([
      [
        [team.rojo, 3],
        [team.azul, 0],
      ],
      [
        [team.azul, 3],
        [team.rojo, 0],
      ],
      [
        [team.rojo, 3],
        [team.azul, 0],
      ],
    ]);
    // Elo de equipo con K = 24 desde 1000, por batalla: tres de Rojo y una de Azul. Calculado aparte.
    const ladder = async (scope: string) =>
      (await ok("get", `/ratings?scope=${scope}&seasonId=${season.id}&mode=${MODE}`, null)).rows as Row[];
    const teams = new Map((await ladder("team")).map((r) => [r.subjectId, r.rating]));
    expect(teams.get(team.rojo)).toBeCloseTo(RED_ELO, 6);
    expect(teams.get(team.azul)).toBeCloseTo(2000 - RED_ELO, 6);
    // Cada batalla oficial: 8 apuntes de bot, 8 de versión y 2 de equipo. El amistoso, ninguno.
    const count = async (name: string, where: object) => Number((await h.db(name).where(where).count("* as n"))[0].n);
    const ids = { season_id: season.id };
    expect([
      await count("rating_events", ids),
      await count("scoped_rating_events", { ...ids, scope: "bot_version" }),
      await count("scoped_rating_events", { ...ids, scope: "team" }),
    ]).toEqual([32, 32, 8]);
    const [game] = await battlesOf(friendly);
    for (const t of ["rating_events", "scoped_rating_events"]) expect(await count(t, { battle_id: game!.id })).toBe(0);
    // El retirado sólo jugó la final; su reserva, sólo la jornada.
    const row = (id: string) => (standings as unknown as Row[]).find((r) => r.botId === id)!;
    expect([row(bots.rojo[2]!).wins, row(bots.rojo[2]!).losses]).toEqual([0, 1]);
    expect([row(bots.rojo[4]!).wins, row(bots.rojo[4]!).losses]).toEqual([1, 0]);
    const compared = await ok("get", `/admin/ratings/compare?seasonId=${season.id}&mode=${MODE}`, "admin");
    expect(compared.scopes.map((s: Row) => [s.scope, s.total])).toEqual([
      ["bot", 0],
      ["bot_version", 0],
      ["team", 0],
    ]);
    return { table: table.rows, points, elo: [...teams] };
  });

  paso(12, "repetir cada trabajo, dos veces y a la vez, no duplica nada", UNION, async () => {
    done = await effects();
    const jobs: JobRow[] = await h.db("jobs").whereIn("kind", Object.keys(handlers)).orderBy("created_at");
    const kinds = [...new Set(jobs.map((j) => j.kind))].sort();
    expect(kinds).toEqual(["generate_schedule", "process_result", "run_battle", "update_standings"]);
    const retried: string[] = [];
    for (const job of jobs) {
      const again = () => handlers[job.kind]!(job, { db: workerDb, workerId: "repetido" } as never);
      const failed = (await Promise.allSettled([again(), again()])).flatMap((r) =>
        r.status === "rejected" ? [r.reason] : [],
      );
      // Como mucho choca uno, con un fallo que la cola reintenta (dos cálculos a la vez de las estadísticas, ya en la V1).
      expect(failed.length).toBeLessThan(2);
      if (failed[0]) {
        expect(failed[0]).toBeInstanceOf(InfrastructureFailure);
        retried.push(job.kind);
        await again();
      }
    }
    await drain();
    expect(await effects()).toEqual(done);
    return { repetidos: jobs.length, kinds, retried };
  });

  paso(13, "tras empezar se ve quién jugó, y nada más", UNION, async () => {
    const games = await battlesOf(t1);
    const seen = await ok("get", `/tournaments/${t1}/matches/${match1}/lineups`, null);
    expect(seen.revealed).toBe(true);
    const shown = seen.teams.find((x: Row) => x.teamId === team.rojo);
    expect(shown.starters.map((s: Row) => s.botId)).toEqual([bots.rojo[0], bots.rojo[1], bots.rojo[4], bots.rojo[3]]);
    const all = await outsideView(t1, match1, games[0]!.id);
    for (const path of [`/battles/${games[0]!.id}`, `/battles/${games[0]!.id}/deployment`])
      expect(all[`público ${path}`]).toMatch(/^200 /);
    const view = JSON.stringify(all);
    for (const secret of [
      secretFormation.id,
      "Cuña secreta",
      "version_not_playable",
      "substitution",
      "aportes",
      "jugadas",
    ])
      expect(view, secret).not.toContain(secret);
    expect((await call("get", `/tournaments/${t1}/teams/${team.rojo}/lineups`, "azul")).status).toBe(404);
    for (const b of games) {
      const raw = JSON.stringify(await readS9rReplay(b.replay_ref));
      expect(raw).not.toMatch(/aportes|jugadas|memorySchema/);
    }
    // Donde estaba apagada, el bot ni se enteró: el WELCOME es el de la V1.
    const offered = runner.launches.map((l) => (l as unknown as Row).welcomeMemory !== undefined);
    expect(offered.filter(Boolean)).toHaveLength(24);
    // 24 con memoria, 8 de la final y 7 del amistoso: sin política de alineación, el retirado no sale y nadie lo suple.
    expect(offered).toHaveLength(24 + 8 + 7);
    return { bytes: view.length };
  });

  paso(14, "exportar la memoria e importarla en dos ramas deja el original intacto", UNION, async () => {
    const settings = await ok("get", "/memory/settings", "admin");
    await ok("put", "/memory/settings", "admin", {
      practice: { ...settings.practice, enabled: true, allowExport: true, allowImport: true },
      accountMaxBytes: settings.accountMaxBytes,
      version: settings.version,
    });
    const bot = bots.rojo[0]!;
    const detail = (id: string) => ok("get", `/memory/spaces/${id}`, "rojo");
    const data = async (id: string) =>
      (await ok("get", `/memory/snapshots/${(await detail(id)).snapshots[0].id}/export`, "rojo")).data;
    const [space] = await h
      .db("memory_spaces")
      .where({ context: `official:${t1}`, subject_id: `${bot}@1` })
      .select("id");
    const original = await detail(space.id);
    const file = await ok("get", `/memory/snapshots/${original.snapshots[0].id}/export`, "rojo");
    expect(file.data).toEqual({ jugadas: 3 });
    for (const who of ["azul", "admin"])
      expect((await call("get", `/memory/spaces/${space.id}`, who)).status).toBe(404);
    const branch = (name: string) => ok("post", "/memory/import", "rojo", { file, name, botId: bot, version: 1 });
    const [a, b] = [await branch("Rama A"), await branch("Rama B")];

    // Una práctica con la rama A: aprende sólo ella, y no mueve ningún Elo.
    await ok("put", `/memory/spaces/${a.id}/practice`, "rojo", { active: true });
    const before = await effects();
    await ok("post", "/battles", "rojo", {
      mode: "deathmatch",
      rulesetId: "mvp-default",
      mapId: "mvp-arena-02",
      participants: [
        { botId: bot, version: 1, team: "red" },
        { botId: bots.azul[0], version: 1, team: "blue" },
      ],
    });
    await drain();
    expect(await data(a.id)).toEqual({ jugadas: 4 });
    expect(await data(b.id)).toEqual({ jugadas: 3 });
    expect(await detail(space.id)).toEqual(original);
    const after = await effects();
    for (const t of ["ratings", "rating_events", "standings", "scoped_ratings", "scoped_rating_events"])
      expect(after[t], t).toEqual(before[t]);
    return { original, ramas: [a.id, b.id] };
  });

  paso(15, "los replays se verifican y conservan la salida real", UNION, async () => {
    const out = [];
    for (const t of [t1, t2, friendly])
      for (const b of await battlesOf(t)) {
        const replay = (await readS9rReplay(b.replay_ref)) as unknown as Replay;
        expect((await verify(replay)).rejected).toBeNull();
        const header = replay.header as unknown as Row;
        if (t === t1) {
          const { poses } = await ok("get", `/battles/${b.id}/deployment`, null);
          expect(poses).toHaveLength(8);
          expect(header.initialPoses).toEqual(poses);
        }
        if (t === friendly) expect(header).not.toHaveProperty("initialPoses");
        out.push([b.id, b.map_id, b.final_state_hash]);
      }
    return out;
  });

  // Antes del 16: con la temporada cerrada ya no se puede anular.
  paso(19, "anular un resultado y ratificar al campeón provisional", [...UNION, "045"], async () => {
    const [final] = await battlesOf(t2);
    const before = await published();
    const plan = await ok("post", `/admin/battles/${final!.id}/annul/preview`, "admin");
    expect(await published()).toEqual(before);
    const decide = { reason: "escenario", password: DEV_PASSWORD };
    const annul = { ...decide, confirmPhrase: plan.confirmPhrase };
    expect((await refused(call("post", `/admin/battles/${final!.id}/annul`, "organizer", annul)))[0]).toBe(403);
    const learned = (await effects()).memory_snapshots;
    expect(await ok("post", `/admin/battles/${final!.id}/annul`, "admin", annul)).toMatchObject({
      annulled: true,
      championStatus: "provisional",
    });
    await drain();
    // Lo que queda es lo que se anunció: la tabla del campeonato y el Elo.
    const after = await published();
    const row = (rows: Row[], id: string) => rows.find((r) => r.participantId === id)!;
    expect(plan.championship.changes.length).toBeGreaterThan(0);
    for (const c of plan.championship.changes) expect(row(after.table.rows, c.id).total).toBe(c.after.total);
    const ladder = after.elo[2]!.rows as Row[];
    for (const r of plan.ratings.filter((x: Row) => x.scope === "team"))
      expect(ladder.some((x) => Math.abs(x.rating - r.to) < 1e-6)).toBe(true);
    expect((await effects()).memory_snapshots).toEqual(learned);

    const path = `/admin/tournaments/${t2}/champion`;
    const review = await ok("get", path, "admin");
    expect(review).toMatchObject({ status: "provisional", champion: { id: team.azul }, computed: null });
    await ok("post", path, "admin", {
      ...decide,
      decision: "ratify",
      version: review.version,
      confirmPhrase: review.confirmPhrases.ratify,
    });
    const shown = (await ok("get", `/tournaments/${t2}`, null)).championReview;
    expect(shown).toMatchObject({ status: "ratified", champion: { id: team.azul } });
    // Ratificar no da puntos.
    expect((await published()).table).toEqual(after.table);
    return { plan, shown };
  });

  paso(20, "rectificar al campeón y anular un juego que no lo cambia", [...UNION, "045"], async () => {
    const reserved = { reason: "motivo reservado", password: DEV_PASSWORD };
    const totals = async () => (await cupTable()).rows.map((r: Row) => [r.participantId, r.total]);
    const redElo = async () => {
      const { rows } = await ok("get", `/ratings?scope=team&seasonId=${season.id}&mode=${MODE}`, null);
      return rows.find((r: Row) => r.subjectId === team.rojo).rating as number;
    };
    // Sin la final quedan los 25 y 18 puntos de la jornada, y Rojo recupera lo que perdió en ella.
    const cupPoints = [
      [team.rojo, 25],
      [team.azul, 18],
    ];
    expect(await totals()).toEqual(cupPoints);
    expect(await redElo()).toBeCloseTo(RED_ELO_WITHOUT_FINAL, 6);

    // Ratificado Azul, se corrige a favor de Rojo: sólo hacia un participante y con la última versión leída.
    const before = await effects();
    const review = `/admin/tournaments/${t2}/champion`;
    const read = await ok("get", review, "admin");
    const rectify = {
      ...reserved,
      decision: "rectify",
      confirmPhrase: read.confirmPhrases.rectify,
      version: read.version,
    };
    const choose = (extra: object) => call("post", review, "admin", { ...rectify, ...extra });
    expect((await choose({ championId: V1_TEAMS.verde })).status).toBe(400);
    expect(await refused(choose({ championId: team.rojo, version: read.version - 1 }))).toEqual([
      409,
      "version_conflict",
    ]);
    const { history: steps } = (await choose({ championId: team.rojo })).body;
    expect(steps.map((e: Row) => [e.status, e.previous.id, e.champion.id])).toEqual([
      ["rectified", team.azul, team.rojo],
      ["ratified", team.azul, team.azul],
      ["provisional", team.azul, team.azul],
    ]);
    for (const who of [null, "rojo", "organizer"]) {
      const shown = await call("get", `/tournaments/${t2}`, who);
      expect(shown.body.championReview).toMatchObject({ status: "rectified", champion: { id: team.rojo } });
      expect(shown.text).not.toContain(reserved.reason);
    }
    const decided = await effects();
    for (const t of ["ratings", "rating_events", "standings", "scoped_ratings", "scoped_rating_events", "battles"])
      expect(decided[t], t).toEqual(before[t]);

    // Un juego de la jornada: ni sin permiso, ni sin frase, motivo o contraseña.
    const first = (await battlesOf(t1))[0]!.id as string;
    const path = `/admin/battles/${first}/annul`;
    const { confirmPhrase } = await ok("post", `${path}/preview`, "admin");
    const annul = { ...reserved, confirmPhrase };
    for (const [who, status] of [
      [null, 401],
      ["rojo", 403],
      ["moderator", 403],
    ] as const)
      for (const to of [path, `${path}/preview`, review])
        expect([who, to, (await call("post", to, who, annul)).status]).toEqual([who, to, status]);
    for (const wrong of [{ confirmPhrase: "ANULAR" }, { reason: " " }, { password: "otra" }]) {
      const { status } = await call("post", path, "admin", { ...annul, ...wrong });
      expect([wrong, status >= 400 && status < 500]).toEqual([wrong, true]);
    }
    expect(await effects()).toEqual(decided);

    // Dos veces a la vez: vale una. Rojo sigue ganando la serie 2 a 0: campeón firme y los mismos puntos, con otro Elo.
    const both = await Promise.all([1, 2].map(() => call("post", path, "admin", annul)));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 200)!.body.championStatus).toBe("firm");
    await drain();
    expect(await totals()).toEqual(cupPoints);
    expect(await redElo()).toBeCloseTo(RED_ELO_WITHOUT_BOTH, 6);
    // Devolver el Elo dos veces, también a la vez, lo devuelve una.
    const returned = await effects();
    for (const job of await h.db("jobs").where({ kind: "update_standings" })) {
      const again = () => handlers.update_standings!(job, { db: workerDb, workerId: "repetido" } as never);
      await Promise.all([again(), again()]);
    }
    expect(await effects()).toEqual(returned);
    return { steps, elo: await redElo() };
  });

  paso(16, "editar las plantillas y cerrar la temporada no cambia el histórico", UNION, async () => {
    history = await published();
    for (const kind of ["teams", "championship"]) {
      const t = templates.find((x) => x.kind === kind && x.scope === "platform")!;
      const scoring =
        kind === "teams"
          ? { ...t.scoring, perMatch: { ...t.scoring.perMatch, win: 5 } }
          : { ...t.scoring, byPosition: [10, 1] };
      await ok("post", `/rule-templates/${t.templateId}/versions`, "admin", { expectedVersion: t.version, scoring });
    }
    expect(await published()).toEqual(history);

    const plan = await ok("post", `/admin/seasons/${season.id}/preview`, "admin", { action: "close" });
    expect(plan).toMatchObject({ allowed: false, blockers: [{ kind: "championship", id: cup.id }] });
    cup = await ok("get", `/championships/${cup.id}`, "admin");
    cup = await ok("post", `/championships/${cup.id}/state`, "admin", { version: cup.version, state: "closed" });
    season = await seasonAction(season.id, "close");
    expect(season.state).toBe("closed");
    // Un trabajo que llega tarde tampoco entra.
    for (const job of await h.db("jobs").where({ kind: "update_standings" }))
      await handlers.update_standings!(job, { db: workerDb, workerId: "tarde" } as never);
    const now = await published();
    expect(now.table.state).toBe("closed");
    expect({ ...now, table: { ...now.table, state: history.table.state } }).toEqual(history);
    if (PRESENT.has("045")) {
      const second = (await battlesOf(t1))[1]!.id;
      expect(await refused(call("post", `/admin/battles/${second}/annul/preview`, "admin"))).toEqual([
        409,
        "season_closed",
      ]);
    }
    return { season, rows: now.table.rows };
  });

  paso(17, "la foto de la V1 es la del paso 1", [], async () => {
    expect(await lostFromV1()).toEqual([]);
    return { filas: Object.values(photo).flat().length };
  });

  paso(18, "consumo del recorrido", UNION, async () => {
    const replays = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .reduce((n, f) => n + statSync(join(f.parentPath, f.name)).size, 0);
    const { rows } = await h.db.raw("SELECT pg_database_size(current_database())::bigint AS bytes");
    const cpu = process.cpuUsage();
    const used = {
      segundos: Math.round((performance.now() - started) / 1000),
      cpuSegundos: Math.round((cpu.user + cpu.system) / 1e6),
      rssMaxMB: Math.round(process.resourceUsage().maxRSS / 1024),
      replaysKB: Math.round(replays / 1024),
      bdMB: Math.round(Number(rows[0].bytes) / 1048576),
    };
    console.log(`escenario v1x: ${JSON.stringify(used)}`);
    // API, worker y 8 clientes en UN proceso. No mide contenedores: eso se mide en la máquina de referencia.
    expect(used.rssMaxMB).toBeLessThan(2048);
    return used;
  });
});
