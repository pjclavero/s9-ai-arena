/**
 * v1x:D · ACEPTACIÓN: 4v4 automático con dos equipos, titulares y suplentes, y los capitanes desconectados. Motor, cola,
 * API y PostgreSQL reales; los bots los conduce el agente de pruebas.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { battleStarters, lockedLineup } from "../../api/src/services/lineups.js";
import { ARCHETYPES } from "../../../packages/module-catalog/resolve/archetypes.js";
import { makeDefaultHandlers, type AgentDriver } from "./engine-executor.js";
import { testStubAgents } from "./testing/stub-agents.js";
import { TournamentWorker } from "./worker.js";
import { pick, policyOf, refs, startLineupFixture, type LineupFixture } from "./testing/lineup-fixture.js";

let f: LineupFixture;
let dir: string;
beforeAll(async () => {
  f = await startLineupFixture();
  dir = mkdtempSync(join(tmpdir(), "lineups-"));
}, 180_000);
afterAll(async () => {
  await f?.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("4v4 automático con alineaciones", () => {
  it("cambio permitido, cambio tarde, sustitución y lectura del rival y del espectador", async () => {
    const { red, blue, call, h } = f;
    const db = h.db;
    const t = await f.openTournament(policyOf(), { games: 2 });
    const own = `/tournaments/${t}/teams/${red.id}/lineups`;

    // El calendario lo genera el propio worker, desde la cola.
    const wired = await makeDefaultHandlers({
      db: await h.as("s9_worker"),
      agents: testStubAgents(),
      rulesetOverrides: { timeLimitTicks: 120 },
      replaysDir: dir,
    });
    const worker = new TournamentWorker({
      db: await h.as("s9_worker"),
      workerId: "lineups-e2e",
      handlers: wired.handlers,
      onExhausted: (job, ctx) => wired.onExhausted(ctx.db, job),
    });
    const drain = async () => {
      for (let i = 0; i < 30; i++) if ((await worker.drain()) === 0) return;
      throw new Error("la cola no se vació");
    };
    expect((await call("post", `/tournaments/${t}/actions/close-entries`, f.tokens.organizer, {})).status).toBe(200);
    await drain();
    const { id: matchId } = await db("matches").where({ tournament_id: t }).first("id");
    const battles = () => db("battles").where({ match_id: matchId }).orderBy("game_index");
    expect((await battles()).map((b) => b.status)).toEqual(["scheduled", "scheduled"]);

    // Cambio permitido: entra un suplente y el orden de los puestos es el que elige el capitán.
    const chosen = [red.bots[4], red.bots[2], red.bots[1], red.bots[0]];
    const body = { starters: pick(chosen), reserves: refs([red.bots[5], red.bots[3]]), version: 0 };
    const saved = await call("put", `${own}/${matchId}`, red.captain, body);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    // El rival y el espectador no ven nada, ni antes ni después del plazo (`at_start`).
    const publicPath = `/tournaments/${t}/matches/${matchId}/lineups`;
    const hidden = async () => {
      for (const token of [blue.captain, null]) {
        const r = await call("get", publicPath, token);
        expect(r.body).toMatchObject({ revealed: false, teams: [] });
        expect((await call("get", own, blue.captain)).status).toBe(404);
      }
    };
    await hidden();

    // Pasa el plazo: cambio tarde.
    await f.advance(t, 112);
    const late = await call("put", `${own}/${matchId}`, red.captain, { ...body, version: 1 });
    expect([late.status, late.body.error]).toEqual([409, "lineup_locked"]);
    await hidden();

    // Antes de empezar, un titular rojo y uno azul dejan de poder jugar. Los capitanes ya no están.
    for (const bot of [red.bots[2], blue.bots[1]])
      await db("bot_versions").where({ bot_id: bot, version: 1 }).update({ state: "suspended" });
    const people = [red.captainId, blue.captainId, red.mateId, blue.mateId];
    const sessions = await db("sessions").whereIn("user_id", people).delete().returning("*");
    await f.advance(t, 20);
    await drain();

    const done = await battles();
    expect(done.map((b) => [b.status, b.failure_kind])).toEqual([
      ["finished", "none"],
      ["finished", "none"],
    ]);
    const redTeam = [red.bots[4], red.bots[5], red.bots[1], red.bots[0]];
    for (const b of done) {
      const sides = await battleStarters(db, b.id);
      expect(sides.find((s) => s.teamId === red.id)!.starters.map((s) => s.bot.botId)).toEqual(redTeam);
      const played: string[] = await db("participants").where({ battle_id: b.id }).pluck("bot_id");
      expect(played).toHaveLength(8);
      expect(played).toEqual(expect.arrayContaining([...redTeam, blue.bots[4]]));
      expect(played).not.toContain(blue.bots[1]);
      expect(b.result.disqualified ?? []).toEqual([]);
    }
    // Intercambio de lados: el mismo equipo, en el otro bando.
    const sideOf = async (battle: string) =>
      (await db("participants").where({ battle_id: battle, bot_id: red.bots[0] }).first("team")).team;
    expect(new Set([await sideOf(done[0].id), await sideOf(done[1].id)])).toEqual(new Set(["A", "B"]));

    // El puerto para otros equipos y el motivo, sólo en el historial del equipo.
    expect((await lockedLineup(db, matchId, red.id))!.resolution!.source).toBe("chosen");
    expect((await lockedLineup(db, matchId, blue.id))!.resolution!.source).toBe("entry");
    const why = await db("lineup_history").where({ team_id: red.id, match_id: matchId, action: "played" }).first();
    expect(why.detail.substitutions).toEqual([{ out: red.bots[2], in: red.bots[5], reason: "version_not_playable" }]);

    // Empezada, ya se ve: quién jugó, sin suplentes ni motivos.
    const seen = await call("get", publicPath);
    expect(seen.body.revealed).toBe(true);
    const shown = seen.body.teams.find((x: { teamId: string }) => x.teamId === red.id);
    expect(shown.starters.map((s: { botId: string }) => s.botId)).toEqual(redTeam);
    expect(JSON.stringify(seen.body)).not.toMatch(/reserve|reason|substitution|version_not_playable/);
    expect((await db("tournaments").where({ id: t }).first("state")).state).toBe("finished");
    await db("bot_versions").where({ state: "suspended" }).update({ state: "published" });
    await db("sessions").insert(sessions);
  }, 300_000);

  it("una versión añadida después juega con SU equipamiento, no con el de la inscripción", async () => {
    const { red, call, h } = f;
    const alt = ARCHETYPES.scout;
    const bot = red.bots[0];
    await h.db("bot_loadouts").insert({
      bot_id: bot,
      revision: 2,
      name: "v2",
      catalog_version: alt.catalogVersion,
      chassis: alt.chassis,
      modules: JSON.stringify(alt.modules),
    });
    await h.db("bot_versions").insert({
      bot_id: bot,
      version: 2,
      state: "published",
      runtime: "node",
      loadout_revision: 2,
      artifact_hash: "hash-v2",
    });
    const allow = { code: true, chassis: true, weapons: true, equipment: true };
    const t = await f.openTournament(policyOf({ policy: "evolving", allow }));
    const { matchId, battleIds } = await f.close(t);
    const team = `/tournaments/${t}/teams/${red.id}`;
    const added = await call("post", `${team}/roster/${bot}/versions`, red.captain, { version: 2 });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    const starters = pick(red.bots.slice(0, 4));
    starters[0].version = 2;
    const r = await call("put", `${team}/lineups/${matchId}`, red.captain, { starters, version: 0 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await f.advance(t, 130);
    // El equipamiento es privado: se mira en el motor, no en el replay.
    let chassis: string | undefined;
    const stub = testStubAgents();
    const agents: AgentDriver = {
      ...stub,
      run(input) {
        chassis = input.engine.getVehicles().find((x) => x.botId === bot)?.spec.chassisId;
        return stub.run(input);
      },
    };
    const wired = await makeDefaultHandlers({
      db: await h.as("s9_worker"),
      agents,
      rulesetOverrides: { timeLimitTicks: 30 },
      replaysDir: dir,
    });
    const worker = new TournamentWorker({ db: await h.as("s9_worker"), workerId: "v2", handlers: wired.handlers });
    while ((await worker.drain()) > 0);
    const p = await h.db("participants").where({ battle_id: battleIds[0], bot_id: bot }).first("version");
    expect(p.version).toBe(2);
    expect(chassis).toBe(alt.chassis);
  }, 300_000);
});
