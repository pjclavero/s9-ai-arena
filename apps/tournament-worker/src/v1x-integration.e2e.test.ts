/**
 * v1x · ACEPTACIÓN de la unión de alineaciones (D), mapas y salida (E) y memoria (F): un enfrentamiento 4v4 al mejor de
 * tres con API, cola, worker, motor, protocolo WebSocket y PostgreSQL reales. Sólo son de mentira los contenedores (un
 * cliente que habla el protocolo) y quién gana: lo fija la prueba, para saber a quién hay que darle la serie.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MapDecision, ResolvedDeployment } from "../../../packages/competition/contracts.js";
import { presetSlots } from "../../../packages/competition/formation.js";
import { MEMORY_OFF } from "../../../packages/competition/memory.js";
import { migrateNamed, rollbackNamed } from "../../api/src/db/migrations.js";
import { DEV_PASSWORD } from "../../api/src/db/seeds/dev.js";
import { competitionPorts } from "../../api/src/services/competition-ports.js";
import { battleStarters } from "../../api/src/services/lineups.js";
import { unpackJson } from "../../api/src/services/memory-battles.js";
import { verify, type Replay } from "../../arena-engine/src/replay.js";
import { FakeBootstrapRunner } from "../../bot-manager/tests/fake-bootstrap-runner.js";
import { SandboxHost } from "../../bot-manager/src/sandbox-host.js";
import { readS9rReplay } from "../../replay-service/src/testing/s9r-fixture.js";
import { claimBattle } from "./battle-runner.js";
import { containerAgents } from "./container-agents.js";
import { makeDefaultHandlers, type AgentDriver } from "./engine-executor.js";
import { InfrastructureFailure } from "./errors.js";
import { pick, policyOf, refs, startLineupFixture, type LineupFixture } from "./testing/lineup-fixture.js";
import { TournamentWorker } from "./worker.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const MAPS = ["i-uno", "i-dos", "i-tres", "i-cuatro", "i-cinco"];
const DROPPED = ["044_bot_memory", "043_deployment", "042_lineups"];
/** Lo que cada bot aporta en cada batalla: a su memoria y a la de su equipo. */
const LESSON = { individual: { add: { jugadas: 1 } }, team: { add: { aportes: 1 } } };

let f: LineupFixture;
let dir: string;
let runner: FakeBootstrapRunner;
let worker: TournamentWorker;
let scheduler: TournamentWorker;
/** Batalla a la que se le corta el primer intento, ya jugado. */
let cut: string | null = null;
const attempts: string[] = [];

beforeAll(async () => {
  f = await startLineupFixture();
  dir = mkdtempSync(join(tmpdir(), "v1x-int-"));
  const base = await f.h.db("map_versions").where({ map_id: "mvp-arena-01", version: 1 }).first();
  for (const id of MAPS) {
    await f.h.db("maps").insert({ id, name: `Mapa ${id}` });
    await f.h.db("map_versions").insert({
      map_id: id,
      version: 1,
      state: "published",
      supported_modes: JSON.stringify(base.supported_modes),
      width_m: base.width_m,
      height_m: base.height_m,
      content: JSON.stringify({ ...base.content, mapId: id }),
    });
  }
  runner = new FakeBootstrapRunner(() => ({ memory: { schema: "v1", saves: LESSON } }));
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
      attempts.push(input.battleId);
      const out = await containers.run(input);
      if (cut === input.battleId) {
        cut = null;
        throw new InfrastructureFailure("storage_unavailable", "corte después de jugar");
      }
      const red = input.vehicles.find((v) => f.red.bots.includes(v.botId))!.team;
      return { ...out, result: { ...out.result, winner: red, score: { [red]: 3 } } };
    },
  };
  const db = await f.h.as("s9_worker");
  const wired = await makeDefaultHandlers({ db, agents, rulesetOverrides: { timeLimitTicks: 60 }, replaysDir: dir });
  const onExhausted = (job: Parameters<typeof wired.onExhausted>[1]) => wired.onExhausted(db, job);
  worker = new TournamentWorker({ db, workerId: "union", handlers: wired.handlers, onExhausted });
  scheduler = new TournamentWorker({
    db,
    workerId: "union-calendario",
    handlers: { generate_schedule: wired.handlers.generate_schedule! },
    kinds: ["generate_schedule"],
  } as ConstructorParameters<typeof TournamentWorker>[0]);
}, 180_000);
afterAll(async () => {
  runner?.closeAll();
  await f?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function ok(r: ReturnType<LineupFixture["call"]>, status = 200) {
  const res = await r;
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
}
async function drain(w = worker) {
  for (let i = 0; i < 40; i++) {
    const n = await w.drain();
    // Un reintento, o un juego que espera al anterior, aguarda unos segundos: aquí no se espera.
    const waiting = await f.h
      .db("jobs")
      .where({ status: "queued" })
      .whereRaw("run_after > now() AND run_after <= now() + interval '1 minute'")
      .update({ run_after: f.h.db.fn.now() });
    if (n === 0 && waiting === 0) return;
    if (w === scheduler) return;
  }
  throw new Error("la cola no se vacía");
}
const battlesOf = (t: string): Promise<Row[]> =>
  f.h.db("battles").where({ tournament_id: t }).orderBy("game_index").select("*");

const admin = (path: string, body?: object) => f.call("post", path, f.tokens.admin, body);
async function annul(battleId: string) {
  const plan = await ok(admin(`/admin/battles/${battleId}/annul/preview`));
  const { championStatus } = await ok(
    admin(`/admin/battles/${battleId}/annul`, {
      reason: "prueba",
      confirmPhrase: plan.confirmPhrase,
      password: DEV_PASSWORD,
    }),
  );
  return { plan, championStatus };
}
/** Todo lo aprendido y su registro, tal cual está guardado. */
const memory = async () =>
  Object.fromEntries(
    await Promise.all(
      ["memory_spaces", "memory_snapshots", "memory_battles", "memory_journal"].map(async (table) => [
        table,
        (await f.h.db(table).select("*")).map((r: Row) => JSON.stringify(r)).sort(),
      ]),
    ),
  );
/** Apuntes vigentes de una batalla en los tres Elo. */
const liveRatings = async (battleId: string) => {
  const where = { battle_id: battleId, reverted: false };
  const scoped: Row[] = await f.h.db("scoped_rating_events").where(where).select("*");
  return {
    bot: (await f.h.db("rating_events").where(where).pluck("bot_id")) as string[],
    version: scoped.filter((e) => e.scope === "bot_version").map((e) => e.bot_id as string),
    team: new Map(scoped.filter((e) => e.scope === "team").map((e) => [e.team_id as string, Number(e.delta)])),
  };
};

describe("mejor de tres 4v4 con todo activado", () => {
  let t: string;
  let matchId: string;
  let battles: Row[];
  const starters = () => [f.red.bots[0], f.red.bots[1], f.red.bots[4], f.red.bots[3]];

  it("se prepara sin que nadie pueda saber el mapa, y el plazo manda", async () => {
    const { red, blue, call, tokens, h } = f;
    t = await f.openTournament(policyOf(), { games: 3, maps: MAPS });
    const config = { schema: 1, policy: "veto", sidePolicy: "opponent_of_map_choice", secret: true };
    await ok(call("put", `/tournaments/${t}/map-policy`, tokens.organizer, { version: 0, config }));
    const memory = { ...MEMORY_OFF, enabled: true, start: "previous" };
    await ok(call("put", `/tournaments/${t}/memory-policy`, tokens.organizer, { policy: memory, version: 0 }));
    // Los dos quieren salir en rojo: lo consigue quien no eligió el mapa, así que se cambia de bando.
    for (const [team, favourite, veto] of [
      [red, "i-uno", "i-dos"],
      [blue, "i-tres", "i-cuatro"],
    ] as const)
      await ok(
        call("put", `/tournaments/${t}/setups/${team.id}`, team.captain, {
          version: 0,
          preferences: { favourites: [favourite], vetoes: [veto], side: "red" },
        }),
      );
    // El puesto 4 pide salir fuera de la zona: no cabe en ningún mapa.
    const slot = (n: number, forward: number, right: number) => ({
      slot: n,
      forward,
      right,
      heading: 0,
      turretHeading: 0,
    });
    const body = {
      name: "Cuña",
      shape: "custom",
      slots: [slot(1, 3, 0), slot(2, 0, -3), slot(3, 0, 3), slot(4, -12, 0)],
      teamId: red.id,
    };
    const formation = await ok(call("post", "/formations", red.captain, body), 201);

    await ok(call("post", `/tournaments/${t}/actions/close-entries`, tokens.organizer, {}));
    await drain(scheduler);
    battles = await battlesOf(t);
    matchId = battles[0].match_id;
    expect(battles.map((b) => [b.status, b.map_id])).toEqual(Array(3).fill(["scheduled", null]));
    const choice = { starters: pick(red.bots.slice(0, 4)), reserves: refs(red.bots.slice(4)) };
    await ok(
      call("put", `/tournaments/${t}/teams/${red.id}/lineups/${matchId}`, red.captain, {
        ...choice,
        formationId: formation.id,
        version: 0,
      }),
    );

    // Ni forzando el inicio se ve el mapa con la alineación abierta.
    expect(await claimBattle(await h.as("s9_worker"), battles[0].id, "x")).toBeNull();
    expect((await battlesOf(t))[0].map_id).toBeNull();

    // Pasado el plazo, la formación se cambia y se borra: no afecta.
    await f.advance(t, 112);
    const late = { ...body, slots: presetSlots("line", 4), version: 1 };
    await ok(call("put", `/formations/${formation.id}`, red.captain, late));
    await ok(call("delete", `/formations/${formation.id}`, red.captain), 204);
    // Bloqueada la alineación, pero antes de la hora: el mapa sigue sin verse.
    expect(await claimBattle(await h.as("s9_worker"), battles[0].id, "x")).toBeNull();
    expect((await battlesOf(t))[0].map_id).toBeNull();
  }, 120_000);

  it("se juega sola: suplente en su puesto, bandos, mapas, y un corte que no repite nada", async () => {
    const { red, h } = f;
    await h.db("bot_versions").where({ bot_id: red.bots[2], version: 1 }).update({ state: "suspended" });
    // Su dueño lo saca del equipo ya cerrado el torneo: sigue jugando, y aprendiendo, con el equipo inscrito.
    await h.db("bots").where({ id: red.bots[4] }).update({ team_id: null });
    cut = battles[0].id;
    await f.advance(t, 20);
    await drain();

    battles = await battlesOf(t);
    expect(battles.map((b) => [b.status, b.failure_kind, b.run_attempts])).toEqual([
      ["finished", "none", 2],
      ["finished", "none", 1],
      ["finished", "none", 1],
    ]);
    // En orden, aunque haya que repetir el primero: los demás lo esperan.
    expect(attempts).toEqual([0, 0, 1, 2].map((i) => battles[i].id));

    const decisions: MapDecision[] = await h
      .db("map_decisions")
      .where({ match_id: matchId })
      .orderBy("game_index")
      .pluck("decision");
    expect(battles.map((b) => b.map_id)).toEqual(decisions.map((d) => d.mapId));
    expect(battles.map((b) => b.map_id).sort()).toEqual(["i-cinco", "i-tres", "i-uno"]);
    expect(new Set(battles.slice(0, 2).map((b) => b.home_team))).toEqual(new Set(["A", "B"]));

    const { pairing, winner_team_id: champion } = await h.db("matches").where({ id: matchId }).first();
    expect(champion).toBe(red.id);
    for (const b of battles) {
      const sides = await battleStarters(h.db, b.id);
      expect(sides.find((s) => s.teamId === red.id)!.starters.map((s) => s.bot.botId)).toEqual(starters());
      const played: Row[] = await h.db("participants").where({ battle_id: b.id });
      const home = pairing.home === red.id ? red : f.blue;
      expect(new Set(played.filter((p) => home.bots.includes(p.bot_id)).map((p) => p.team))).toEqual(
        new Set([b.home_team]),
      );
      expect(played.filter((p) => p.outcome === "win").map((p) => p.bot_id)).toEqual(
        expect.arrayContaining(starters()),
      );
    }
  }, 300_000);

  it("la formación bloqueada se reparte por puesto, y lo imposible se adapta sin parar la batalla", async () => {
    for (const b of battles) {
      const d: ResolvedDeployment = await ok(f.call("get", `/battles/${b.id}/deployment`, f.red.captain));
      const at = starters().map((id) => d.poses.find((p) => p.botId === id)!);
      const far = (i: number, j: number) => Math.hypot(at[i].x - at[j].x, at[i].y - at[j].y);
      // La cuña de antes del plazo: el 1 delante y el 2 y el 3, que es el suplente, a 6 m uno de otro.
      expect(far(1, 2)).toBeCloseTo(6, 3);
      expect(far(0, 1)).toBeCloseTo(Math.hypot(3, 3), 3);
      expect(far(0, 2)).toBeCloseTo(Math.hypot(3, 3), 3);
      expect(d.adjustments.map((a) => a.botId)).toEqual([f.red.bots[3]]);
      expect(d.poses).toHaveLength(8);
      const replay = (await readS9rReplay(b.replay_ref)) as unknown as Replay;
      expect(replay.header.initialPoses).toEqual(d.poses);
      expect((await verify(replay)).rejected).toBeNull();
    }
  }, 120_000);

  it("cada juego empieza con lo aprendido; el cortado no enseña nada y su repetición, una sola vez", async () => {
    const { h, red, blue } = f;
    // Cuatro intentos de ocho bots.
    expect(runner.launches).toHaveLength(32);
    const seen = [0, 8, 16, 24].map((i) =>
      runner.launches.slice(i, i + 8).map((l) => {
        const m = l.welcomeMemory as { individual: Row | null; team: Row | null };
        return [m.individual?.jugadas ?? 0, m.team?.aportes ?? 0];
      }),
    );
    expect(seen).toEqual([0, 0, 1, 2].map((taught) => Array(8).fill([taught, 4 * taught])));
    const heads: Row[] = await h
      .db("memory_spaces as s")
      .join("memory_snapshots as x", (j) => j.on("x.space_id", "s.id").andOn("x.n", "s.last_n"))
      .where({ "s.context": `official:${t}` })
      .select("s.scope", "s.subject_id", "x.data");
    const last = new Map(heads.map((r) => [r.subject_id, unpackJson(r.data)]));
    for (const team of [red, blue]) expect(last.get(team.id)).toEqual({ aportes: 12 });
    for (const bot of starters()) expect(last.get(`${bot}@1`)).toEqual({ jugadas: 3 });
    expect(last.size).toBe(10);
  });

  it("los puertos devuelven lo real de cada equipo", async () => {
    const db = f.h.db;
    expect(await competitionPorts.lockedLineup(db, matchId, f.red.id)).toMatchObject({ state: "locked" });
    expect(await competitionPorts.mapDecision(db, matchId, 1)).toMatchObject({ mapId: battles[0].map_id });
    expect((await competitionPorts.deployment(db, battles[0].id))!.poses).toHaveLength(8);
    expect(await competitionPorts.memoryPolicy(db, t)).toMatchObject({ enabled: true });
    expect(await competitionPorts.tournamentCompetition(db, t)).toMatchObject({
      purpose: "official",
      seasonId: "season-1",
    });
    // Sin plantilla ni perfil rigen las reglas de la V1.
    expect(await competitionPorts.frozenRules(db, t)).toBeNull();
    expect(await competitionPorts.ratingProfile(db, "season-1")).toBeNull();
  });

  it("campeón y Elo son del equipo que ganó, también con el bando cambiado y con el suplente", async () => {
    const { h, red, blue } = f;
    expect(await h.db("tournaments").where({ id: t }).first("state", "champion_team_id", "champion_status")).toEqual({
      state: "finished",
      champion_team_id: red.id,
      champion_status: "firm",
    });
    // Sin esto no se probaría el cambio de bando.
    expect(new Set(battles.map((b) => b.home_team)).size).toBe(2);
    for (const b of battles) {
      const live = await liveRatings(b.id);
      expect(live.team.get(red.id)).toBeGreaterThan(0);
      expect(live.team.get(blue.id)).toBeCloseTo(-live.team.get(red.id)!, 9);
      for (const list of [live.bot, live.version]) {
        expect(list).toHaveLength(8);
        expect(list).toContain(red.bots[4]);
        expect(list).not.toContain(red.bots[2]);
      }
    }
  });

  it("anular un juego devuelve su Elo, también el del suplente, y no toca lo jugado ni lo aprendido", async () => {
    const { h, red } = f;
    const learned = await memory();
    const kept = async () => ({
      lineups: await h.db("battle_lineups").orderBy(["battle_id", "team_id"]).select("*"),
      decisions: await h.db("map_decisions").orderBy(["match_id", "game_index"]).select("*"),
      poses: await h.db("battle_deployments").orderBy("battle_id").select("*"),
      played: await h.db("participants").orderBy(["battle_id", "bot_id"]).select("*"),
    });
    const before = await kept();
    const first = battles.find((b) => b.home_team === "B")!;
    const rating = async (): Promise<number> =>
      Number((await h.db("scoped_ratings").where({ scope: "team", team_id: red.id }).first("rating")).rating);
    const was = await rating();
    const delta = (await liveRatings(first.id)).team.get(red.id)!;

    const { plan, championStatus } = await annul(first.id);
    expect(plan.ratings).toHaveLength(8 + 8 + 2);
    await drain();
    expect(championStatus).toBe("firm");
    expect(await rating()).toBeCloseTo(was - delta, 9);
    const live = await liveRatings(first.id);
    expect([live.bot, live.version, live.team.size]).toEqual([[], [], 0]);
    expect((await h.db("matches").where({ id: matchId }).first()).winner_team_id).toBe(red.id);
    expect(await kept()).toEqual(before);
    expect(await memory()).toEqual(learned);

    // Sin ningún juego válido no sale campeón: el que constaba sigue, como provisional, y un administrador lo ratifica.
    for (const b of battles.filter((x) => x.id !== first.id)) await annul(b.id);
    await drain();
    const path = `/admin/tournaments/${t}/champion`;
    const review = await ok(f.call("get", path, f.tokens.admin));
    expect(review).toMatchObject({ status: "provisional", champion: { id: red.id }, computed: null });
    const decided = await ok(
      admin(path, {
        decision: "ratify",
        version: review.version,
        reason: "prueba",
        confirmPhrase: review.confirmPhrases.ratify,
        password: DEV_PASSWORD,
      }),
    );
    expect(decided).toMatchObject({ status: "ratified", champion: { id: red.id } });
    expect(await rating()).toBeCloseTo(1000, 9);
    expect(await memory()).toEqual(learned);
  }, 120_000);
});

describe("temporada de pruebas, con memoria oficial y mapas secretos", () => {
  it("anulado el primer juego, los demás siguen secretos, parten de lo aprendido y deciden; la oficial no se mueve", async () => {
    const { h, red, blue, call, tokens } = f;
    await h.db("bot_versions").where({ state: "suspended" }).update({ state: "published" });
    await h.db("bots").where({ id: red.bots[4] }).update({ team_id: red.id });
    const draft = await ok(admin("/admin/seasons", { name: "Ensayo", kind: "test" }), 201);
    const plan = await ok(admin(`/admin/seasons/${draft.id}/preview`, { action: "activate" }));
    await ok(
      admin(`/admin/seasons/${draft.id}/activate`, {
        version: plan.season.version,
        closesSeasonId: plan.closes?.id ?? null,
        reason: "prueba",
        confirmPhrase: plan.confirmPhrase,
        password: DEV_PASSWORD,
      }),
    );
    const t = await f.openTournament(null, { games: 3, maps: MAPS });
    await ok(call("put", `/tournaments/${t}/season`, tokens.organizer, { seasonId: draft.id }));
    const config = { schema: 1, policy: "veto", sidePolicy: "opponent_of_map_choice", secret: true };
    await ok(call("put", `/tournaments/${t}/map-policy`, tokens.organizer, { version: 0, config }));
    const policy = { ...MEMORY_OFF, enabled: true, start: "previous" };
    await ok(call("put", `/tournaments/${t}/memory-policy`, tokens.organizer, { policy, version: 0 }));
    const official = async () => [
      await h.db("ratings").where({ season_id: "season-1" }).orderBy(["bot_id", "mode"]).select("*"),
      await h.db("scoped_ratings").where({ season_id: "season-1" }).orderBy(["scope", "subject_id"]).select("*"),
      await h.db("standings").where({ season_id: "season-1" }).orderBy(["bot_id", "mode"]).select("*"),
    ];
    const before = await official();
    await ok(call("post", `/tournaments/${t}/actions/close-entries`, tokens.organizer, {}));
    await drain(scheduler);
    const [first, ...rest] = await battlesOf(t);
    const later = h
      .db("jobs")
      .where({ kind: "run_battle" })
      .whereRaw("payload->>'battleId' = ANY(?)", [rest.map((b) => b.id)]);
    await later.clone().update({ run_after: h.db.raw("now() + interval '1 day'") });
    await drain();
    expect((await battlesOf(t)).map((b) => b.status)).toEqual(["finished", "scheduled", "scheduled"]);

    const { plan: preview } = await annul(first.id);
    await drain();
    // Anularlo no descubre los mapas que faltan, tampoco a quien administra.
    expect(JSON.stringify(preview)).not.toMatch(/i-(uno|dos|tres|cuatro|cinco)/);
    for (const who of [blue.captain, tokens.organizer, tokens.admin]) {
      const { items } = await ok(call("get", `/tournaments/${t}/map-decisions`, who));
      expect(items.map((i: Row) => [i.map !== null, i.trace])).toEqual([
        [true, null],
        [false, null],
        [false, null],
      ]);
    }

    const from = runner.launches.length;
    await later.clone().update({ run_after: h.db.fn.now() });
    await drain();
    expect((await battlesOf(t)).map((b) => b.status)).toEqual(Array(3).fill("finished"));
    // El segundo juego parte de lo aprendido en el anulado.
    const seen = (i: number) => (runner.launches[from + i]!.welcomeMemory as Row).individual?.jugadas;
    expect([seen(0), seen(8)]).toEqual([1, 2]);
    expect(await h.db("matches").where({ tournament_id: t }).first("winner_team_id")).toEqual({
      winner_team_id: red.id,
    });
    // La de pruebas lleva su propia cuenta, sin el anulado, y la oficial sigue igual.
    const mine = await h.db("scoped_rating_events").where({ season_id: draft.id, scope: "team", reverted: false });
    expect(new Set(mine.map((e: Row) => e.battle_id))).toEqual(new Set(rest.map((b) => b.id)));
    expect(await official()).toEqual(before);
  }, 300_000);
});

describe("sin ninguna política", () => {
  it("el 4v4 es el de la V1: participantes al programar, bandos por turnos y ni una fila nueva", async () => {
    const { h, red, blue } = f;
    await h.db("bot_versions").where({ state: "suspended" }).update({ state: "published" });
    const t = await f.openTournament(null, { games: 2 });
    await ok(f.call("post", `/tournaments/${t}/actions/close-entries`, f.tokens.organizer, {}));
    await drain(scheduler);
    const planned = await battlesOf(t);
    const ids = planned.map((b) => b.id);
    expect(planned.map((b) => [b.map_id, b.home_team])).toEqual(Array(2).fill(["mvp-arena-01", null]));
    const parts = () => h.db("participants").whereIn("battle_id", ids).orderBy(["battle_id", "bot_id"]);
    const before = (await parts()).map((p: Row) => [p.battle_id, p.bot_id, p.version, p.team]);
    expect(before).toHaveLength(16);
    const from = runner.launches.length;
    await drain();
    const done = await battlesOf(t);
    expect(done.map((b) => [b.status, b.failure_kind, b.run_attempts])).toEqual(Array(2).fill(["finished", "none", 1]));
    expect((await parts()).map((p: Row) => [p.battle_id, p.bot_id, p.version, p.team])).toEqual(before);
    const { pairing } = await h.db("matches").where({ tournament_id: t }).first("pairing");
    const home = pairing.home === red.id ? red : blue;
    for (const b of done) {
      const mine = before.filter((p: string[]) => p[0] === b.id && home.bots.includes(p[1]));
      expect(new Set(mine.map((p: string[]) => p[3]))).toEqual(new Set([b.game_index === 1 ? "A" : "B"]));
      const { header } = (await readS9rReplay(b.replay_ref)) as unknown as Replay;
      expect(header.formatVersion).toBe(2);
      expect(header).not.toHaveProperty("initialPoses");
    }
    expect(runner.launches.slice(from).map((l) => l.welcomeMemory)).toEqual(Array(16).fill(undefined));
    for (const table of ["battle_lineups", "battle_deployments", "memory_battles", "memory_journal"])
      expect(await h.db(table).whereIn("battle_id", ids), table).toEqual([]);
    for (const table of ["team_lineups", "match_lineup_windows", "tournament_map_policies", "tournament_setups"])
      expect(await h.db(table).where({ tournament_id: t }), table).toEqual([]);
  }, 300_000);
});

describe("equipos sin alineaciones", () => {
  it("los puestos son los que ordenó el capitán; el resto del equipo lo ve, pero no lo cambia", async () => {
    const { h, red, blue, call } = f;
    const t = await f.openTournament(null, { maps: ["i-uno"] });
    const slots = [6, 1.5, -3, -7.5].map((forward, i) => ({
      slot: i + 1,
      forward,
      right: 0,
      heading: 0,
      turretHeading: 0,
    }));
    const body = { name: "En fila", shape: "custom", slots, teamId: red.id };
    const formation = await ok(call("post", "/formations", red.mate, body), 201);
    const path = `/tournaments/${t}/setups`;
    const order = [2, 0, 3, 1].map((i) => red.bots[i]);
    const setup = {
      version: 0,
      preferences: { favourites: [], vetoes: [], side: null },
      formationId: formation.id,
      botOrder: order,
    };
    await ok(call("put", `${path}/${red.id}`, red.mate, setup), 403);
    await ok(call("put", `${path}/${red.id}`, blue.captain, setup), 404);
    for (const botOrder of [order.slice(1), [...order.slice(1), order[1]], [...order.slice(1), blue.bots[0]], "x"])
      expect((await ok(call("put", `${path}/${red.id}`, red.captain, { ...setup, botOrder }), 400)).message).toContain(
        "orden de los puestos",
      );
    const saved = await ok(call("put", `${path}/${red.id}`, red.captain, setup));
    expect(saved).toMatchObject({ editable: true, captainOnly: false });
    expect(saved.bots.map((b: Row) => [b.slot, b.botId])).toEqual(order.map((id, i) => [i + 1, id]));
    const [seen] = (await ok(call("get", path, red.mate))).items;
    expect(seen).toMatchObject({ editable: false, captainOnly: true, version: 1, bots: saved.bots });
    // Guardar otra cosa sin decir el orden no lo cambia.
    const { botOrder: _, ...rest } = setup;
    expect((await ok(call("put", `${path}/${red.id}`, red.captain, { ...rest, version: 1 }))).bots).toEqual(saved.bots);

    await ok(call("post", `/tournaments/${t}/actions/close-entries`, f.tokens.organizer, {}));
    await drain();
    const [b] = await battlesOf(t);
    expect(b.status).toBe("finished");
    const d = (await competitionPorts.deployment(h.db, b.id))!;
    const rival = d.poses.find((p) => blue.bots.includes(p.botId))!;
    const mine = d.poses.filter((p) => red.bots.includes(p.botId));
    // En fila hacia el rival: el puesto 1 es el más cercano.
    expect(mine.sort((p, q) => Math.abs(p.x - rival.x) - Math.abs(q.x - rival.x)).map((p) => p.botId)).toEqual(order);
  }, 300_000);
});

describe("vuelta atrás", () => {
  it("044, 043 y 042 se deshacen sobre datos reales sin tocar lo jugado, y se vuelven a aplicar", async () => {
    const db = f.h.db;
    const state = async () => {
      const out: Row = {};
      for (const table of ["tournaments", "entries", "matches", "participants", "team_entry_consents", "bots"])
        out[table] = (await db(table).select("*")).map((r: Row) => JSON.stringify(r)).sort();
      out.battles = (await db("battles").orderBy("id").select("*")).map(({ home_team: _home, ...b }: Row) => b);
      return out;
    };
    const before = await state();
    // Con algo aprendido se niega: no se podría recuperar.
    const learned = await memory();
    await expect(rollbackNamed(db, DROPPED[0])).rejects.toThrow(/memorias guardadas/);
    expect(await memory()).toEqual(learned);
    await db("memory_snapshots").delete();
    await rollbackNamed(db, DROPPED[0]);
    // Un bando que no es el de la paridad no cabe en la V1: se niega, y nada cambia.
    const sided = () => db("battles").whereNotNull("home_team");
    await sided().where({ game_index: 2 }).update({ home_team: "A" });
    await expect(rollbackNamed(db, DROPPED[1])).rejects.toThrow(/reparto de bandos/);
    expect(await state()).toEqual(before);
    await sided().update({ home_team: db.raw("CASE WHEN game_index % 2 = 1 THEN 'A' ELSE 'B' END") });
    for (const name of DROPPED.slice(1)) await rollbackNamed(db, name);
    expect(await state()).toEqual(before);
    for (const table of ["memory_spaces", "formations", "map_decisions", "team_lineups"])
      expect(await db.schema.hasTable(table), table).toBe(false);
    for (const name of [...DROPPED].reverse()) await migrateNamed(db, name);
    expect(await state()).toEqual(before);
  }, 120_000);
});
