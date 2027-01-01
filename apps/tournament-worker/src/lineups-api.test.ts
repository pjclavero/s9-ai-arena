/** v1x:D · Alineaciones por la API: permisos, plazos, límites, actualizaciones, concurrencia y un torneo de V1 intacto. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { DEV_USERS } from "../../api/src/db/seeds/dev.js";
import { lockedLineup, openLineupWindow } from "../../api/src/services/lineups.js";
import { evaluateTournamentBudget } from "../../api/src/services/version-eligibility.js";
import { makeRunBattleHandler, type BattleRunnerDeps } from "./battle-runner.js";
import { EXAMPLE_LOADOUT } from "./testing/fixtures.js";
import { TournamentWorker } from "./worker.js";
import {
  pick,
  policyOf,
  refs,
  startLineupFixture,
  type FixtureTeam,
  type LineupFixture,
} from "./testing/lineup-fixture.js";

let f: LineupFixture;
beforeAll(async () => {
  f = await startLineupFixture();
}, 180_000);
afterAll(async () => {
  await f?.stop();
});

const url = (t: string, team: FixtureTeam, rest = "") => `/tournaments/${t}/teams/${team.id}/lineups${rest}`;
const starting = (team: FixtureTeam) => pick(team.bots.slice(0, 4));
/** Los titulares inscritos con el primero cambiado por un suplente. */
const oneChange = (team: FixtureTeam) => pick([team.bots[4], ...team.bots.slice(1, 4)]);
const twoChanges = (team: FixtureTeam) => pick([team.bots[4], team.bots[5], ...team.bots.slice(2, 4)]);

/** Torneo por equipos sin inscritos ni reglas de alineación. */
async function emptyTournament(): Promise<string> {
  const r = await f.call("post", "/tournaments", f.tokens.organizer, {
    name: `p-${randomUUID().slice(0, 6)}`,
    format: "teams",
    mode: "team_deathmatch",
    rulesetId: "team-deathmatch-mvp",
    rules: { preset: "team_deathmatch", teamSize: 4 },
  });
  return r.body.id;
}

describe("política del torneo", () => {
  it("la fija quien organiza ese torneo, con la versión que leyó; cualquiera puede leerla", async () => {
    const t = await emptyTournament();
    const path = `/tournaments/${t}/roster-policy`;
    expect((await f.call("get", path)).body).toMatchObject({ policy: null, version: 0, teamSize: 4, editable: true });
    const body = { policy: policyOf(), version: 0 };
    expect((await f.call("put", path, f.red.captain, body)).status).toBe(403);
    expect((await f.call("put", path, null, body)).status).toBe(401);
    expect((await f.call("put", path, f.tokens.organizer, body)).body).toMatchObject({ version: 1 });
    expect((await f.call("put", path, f.tokens.organizer, body)).body.error).toBe("version_conflict");
    const bad = await f.call("put", path, f.tokens.organizer, { policy: { policy: "evolving" }, version: 1 });
    expect([bad.status, bad.body.error]).toEqual([400, "lineup_invalid"]);
    const off = await f.call("put", path, f.tokens.organizer, { policy: null, version: 1 });
    expect(off.body).toMatchObject({ policy: null, version: 0 });
  });

  it("no cambia con equipos inscritos ni se ofrece en un torneo individual", async () => {
    const t = await f.openTournament(policyOf());
    const r = await f.call("put", `/tournaments/${t}/roster-policy`, f.tokens.organizer, { policy: null, version: 1 });
    expect([r.status, r.body.error]).toEqual([409, "rules_frozen"]);
    const solo = await f.call("post", "/tournaments", f.tokens.organizer, {
      name: "solo",
      format: "round_robin",
      mode: "deathmatch",
      rulesetId: "mvp-default",
    });
    const put = await f.call("put", `/tournaments/${solo.body.id}/roster-policy`, f.tokens.organizer, {
      policy: policyOf(),
      version: 0,
    });
    expect([put.status, put.body.error]).toEqual([409, "not_a_team_tournament"]);
  });
});

describe("plantilla y permisos", () => {
  it("suplentes: capitán, inscripciones abiertas, bots del equipo y autorización del dueño", async () => {
    const { red, blue } = f;
    const t = await f.openTournament(policyOf(), { reserves: false });
    const path = `/tournaments/${t}/teams/${red.id}/roster`;
    const put = async (token: string, ids: string[]) => {
      const version = (await f.call("get", url(t, red), red.captain)).body.reservesVersion;
      return f.call("put", path, token, { reserves: refs(ids), version });
    };
    const err = async (token: string, ids: string[]) => (await put(token, ids)).body.error;
    expect((await put(red.mate, [red.bots[4]])).status).toBe(403);
    expect((await put(blue.captain, [red.bots[4]])).status).toBe(404);
    expect(await err(red.captain, [blue.bots[4]])).toBe("team_bot_not_member");
    expect(await err(red.captain, [red.bots[0]])).toBe("already_entered");
    expect(await err(red.captain, [red.bots[5]])).toBe("team_consent_required");
    expect(await err(red.captain, [red.bots[4], red.bots[4]])).toBe("bad_request");
    expect((await put(red.captain, [red.bots[4]])).status).toBe(200);
    // Con la autorización entra; si su dueño la retira, sale solo.
    const consent = `/tournaments/${t}/team-consents/${red.bots[5]}`;
    await f.call("put", consent, red.mate, { teamId: red.id, version: 1 });
    const two = await put(red.captain, [red.bots[5], red.bots[4]]);
    expect(two.body.default.fallback.reserves.map((r: { botId: string }) => r.botId)).toEqual([
      red.bots[5],
      red.bots[4],
    ]);
    await f.call("delete", consent, red.mate);
    const left = (await f.call("get", url(t, red), red.captain)).body.default.fallback.reserves;
    expect(left.map((r: { botId: string }) => r.botId)).toEqual([red.bots[4]]);
    await f.close(t);
    expect(await err(red.captain, [])).toBe("entries_closed");
  });

  it("sólo lo ve el equipo (y un administrador); sólo lo cambia el capitán", async () => {
    const { red, blue, tokens } = f;
    const t = await f.openTournament(policyOf());
    const { matchId } = await f.close(t);
    const see = async (token: string | null) => (await f.call("get", url(t, red), token)).status;
    expect(await Promise.all([red.captain, red.mate, tokens.admin].map(see))).toEqual([200, 200, 200]);
    expect(await Promise.all([blue.captain, tokens.organizer, tokens.moderator, tokens.user].map(see))).toEqual([
      404, 404, 404, 404,
    ]);
    expect(await see(null)).toBe(401);
    const body = { starters: oneChange(red), version: 0 };
    expect((await f.call("put", url(t, red, `/${matchId}`), red.mate, body)).status).toBe(403);
    expect((await f.call("put", url(t, red, `/${randomUUID()}`), red.captain, body)).status).toBe(404);
    const view = (await f.call("get", url(t, red), red.mate)).body;
    expect(view.canEdit).toBe(false);
    expect(view.matches[0]).toMatchObject({ matchId, editable: false, opponent: "Equipo azul", lineup: null });
  });
});

describe("límites y plazos", () => {
  it("cerrada: sólo la de por defecto, y hasta cerrar inscripciones", async () => {
    const { red } = f;
    const t = await f.openTournament(policyOf({ policy: "closed" }));
    const save = (v: number) =>
      f.call("put", url(t, red, "/default"), red.captain, { starters: oneChange(red), version: v });
    expect((await save(0)).status).toBe(200);
    const { matchId, battleIds } = await f.close(t);
    expect((await save(1)).body.error).toBe("lineup_locked");
    const r = await f.call("put", url(t, red, `/${matchId}`), red.captain, { starters: starting(red), version: 0 });
    expect(r.body.error).toBe("lineup_locked");
    await f.advance(t, 130);
    const ctx = await f.play(battleIds[0]);
    const played = ctx.participants.map((p) => p.bot_id);
    expect(played).toContain(red.bots[4]);
    expect(played).not.toContain(red.bots[0]);
  });

  it("límite de cambios: uno pasa, dos no; y la de por defecto ya no se mueve", async () => {
    const { red } = f;
    const t = await f.openTournament(policyOf({ maxChanges: 1 }));
    const { matchId } = await f.close(t);
    const save = (starters: object, version: number) =>
      f.call("put", url(t, red, `/${matchId}`), red.captain, { starters, version });
    const two = await save(twoChanges(red), 0);
    expect([two.status, two.body.error]).toEqual([409, "lineup_change_limit"]);
    expect((await save(oneChange(red), 0)).status).toBe(200);
    const def = await f.call("put", url(t, red, "/default"), red.captain, { starters: twoChanges(red), version: 0 });
    expect(def.body.error).toBe("lineup_locked");
  });

  it("una alineación que no vale se rechaza entera y dice por qué", async () => {
    const { red, blue } = f;
    const t = await f.openTournament(policyOf());
    const put = (starters: object[], reserves: object[] = []) =>
      f.call("put", url(t, red, "/default"), red.captain, { starters, reserves, version: 0 });
    for (const [body, code] of [
      [starting(red).slice(1), "slots"],
      [[...starting(red).slice(0, 3), { slot: 4, botId: blue.bots[0], version: 1 }], "not_in_roster"],
      [[...starting(red).slice(0, 3), { slot: 4, botId: red.bots[3], version: 9 }], "version_not_admitted"],
      [[...starting(red).slice(0, 3), { slot: 4, botId: red.bots[0], version: 1 }], "repeated_bot"],
    ] as const) {
      const r = await put([...body]);
      expect([r.status, r.body.error]).toEqual([400, "lineup_invalid"]);
      expect(r.body.issues.map((i: { code: string }) => i.code)).toContain(code);
    }
    expect(await f.h.db("team_lineups").where({ tournament_id: t })).toEqual([]);
  });

  it("sin equipo completo decide V1: el ausente queda descalificado y el motivo, en el historial", async () => {
    const { red, blue } = f;
    const db = f.h.db;
    const t = await f.openTournament(policyOf(), { reserves: false });
    const { matchId, battleIds } = await f.close(t);
    await db("bot_versions").where({ bot_id: red.bots[0], version: 1 }).update({ state: "suspended" });
    await f.advance(t, 130);
    const ctx = await f.play(battleIds[0]);
    await db("bot_versions").where({ bot_id: red.bots[0], version: 1 }).update({ state: "published" });
    expect(ctx.adminDisqualified).toEqual([red.bots[0]]);
    expect(ctx.participants).toHaveLength(8);
    const actions = (team: string) =>
      db("lineup_history").where({ team_id: team, match_id: matchId }).orderBy("id").pluck("action");
    expect(await actions(red.id)).toEqual(["no_valid_lineup", "no_valid_lineup"]);
    expect(await actions(blue.id)).toEqual(["locked", "played"]);
  });

  it("una batalla empezada no cambia: el reintento juega con la misma gente", async () => {
    const { red } = f;
    const db = f.h.db;
    const t = await f.openTournament(policyOf());
    const { battleIds } = await f.close(t);
    await f.advance(t, 130);
    const first = await f.play(battleIds[0]);
    await db("battles").where({ id: battleIds[0] }).update({ status: "scheduled", result: null });
    await db("bot_versions").where({ bot_id: red.bots[1], version: 1 }).update({ state: "suspended" });
    const again = await f.play(battleIds[0]);
    await db("bot_versions").where({ bot_id: red.bots[1], version: 1 }).update({ state: "published" });
    expect(again.participants.map((p) => p.bot_id)).toEqual(first.participants.map((p) => p.bot_id));
  });

  it("el trabajo de cada batalla se encola para la hora de su enfrentamiento", async () => {
    const t = await f.openTournament(policyOf(), { games: 2 });
    const { matchId, battleIds } = await f.close(t);
    const w = await f.h.db("match_lineup_windows").where({ match_id: matchId }).first("starts_at");
    expect(new Date(w.starts_at).getTime()).toBeGreaterThan(Date.now() + 100 * 60_000);
    const jobs = await f.h.db("jobs").whereRaw("payload->>'battleId' = ANY(?)", [battleIds]).pluck("run_after");
    expect(jobs).toEqual([w.starts_at, w.starts_at]);
  });

  it("cerrar tarde: ninguna jornada nace bloqueada y el capitán aún puede elegir", async () => {
    const { red } = f;
    for (const firstMatchAt of [null, "2020-01-01T00:00:00Z"]) {
      const t = await f.openTournament(policyOf({ firstMatchAt }));
      const { matchId } = await f.close(t);
      const r = await f.call("put", url(t, red, `/${matchId}`), red.captain, { starters: oneChange(red), version: 0 });
      expect([r.status, r.body.error]).toEqual([200, undefined]);
    }
  });

  it("un reloj adelantado no gasta intentos: el trabajo espera a la hora de la base", async () => {
    const t = await f.openTournament(policyOf());
    const { battleIds } = await f.close(t);
    const db = await f.h.as("s9_worker");
    let played = 0;
    const handler = makeRunBattleHandler({
      executor: async () => {
        played++;
        return {
          winner: "A",
          ticks: 1,
          score: { A: 1, B: 0 },
          finalStateHash: "h",
          disqualified: [],
          versions: { engine: "test" },
        };
      },
    });
    const worker = new TournamentWorker({ db, workerId: "adelantado", handlers: { run_battle: handler } });
    const job = () =>
      f.h.db("jobs").where({ kind: "run_battle" }).whereRaw("payload->>'battleId' = ?", [battleIds[0]]).first();
    const others = f.h.db("jobs").whereRaw("payload->>'battleId' IS DISTINCT FROM ?", [battleIds[0]]);
    await others.update({ status: "done" });
    for (let i = 0; i < 6; i++) {
      // Un minuto después de la hora según SU reloj; en la base faltan dos horas.
      const ahead = new Date(new Date((await job()).run_after).getTime() + 60_000);
      await worker.runOnce(ahead);
      expect(await job()).toMatchObject({ status: "queued", attempts: 0 });
    }
    expect(played).toBe(0);
    await f.advance(t, 130);
    await f.h
      .db("jobs")
      .where({ id: (await job()).id })
      .update({ run_after: f.h.db.fn.now() });
    await worker.runOnce();
    expect([played, (await job()).last_error, (await job()).status]).toEqual([1, null, "done"]);
  });

  it("una batalla de torneo sin participantes es un fallo técnico, nunca un empate", async () => {
    const db = f.h.db;
    const t = await f.openTournament(policyOf(), { reserves: false });
    const { matchId, battleIds } = await f.close(t);
    // Lo que queda si se quita lo de la 042 con la batalla por jugar.
    await db("match_lineup_windows").where({ match_id: matchId }).delete();
    await db("tournament_roster_policies").where({ tournament_id: t }).delete();
    await expect(f.play(battleIds[0])).rejects.toThrow(/engine_start_failure.*no tiene participantes/);
    const b = await db("battles").where({ id: battleIds[0] }).first("status", "result");
    expect(b).toEqual({ status: "scheduled", result: null });
  });

  it("antes de su hora no se juega, y la batalla sigue pendiente", async () => {
    const t = await f.openTournament(policyOf());
    const { battleIds } = await f.close(t);
    await expect(f.play(battleIds[0])).rejects.toThrow(/aún no ha llegado a su hora/);
    const b = await f.h.db("battles").where({ id: battleIds[0] }).first("status", "claimed_by");
    expect(b).toEqual({ status: "scheduled", claimed_by: null });
    expect(await f.h.db("participants").where({ battle_id: battleIds[0] })).toEqual([]);
  });

  it("pendiente no es «sin política»: ni el puerto ni el inicio siguen como en V1", async () => {
    const t = await f.openTournament(policyOf());
    const { matchId, battleIds } = await f.close(t);
    await expect(lockedLineup(f.h.db, matchId, f.red.id)).rejects.toThrow(/lineup_pending/);
    await f.h.db("match_lineup_windows").where({ match_id: matchId }).delete();
    await expect(f.play(battleIds[0])).rejects.toThrow(/le falta su plazo/);
    expect((await f.h.db("battles").where({ id: battleIds[0] }).first("status")).status).toBe("scheduled");
  });
});

describe("actualizar un bot inscrito", () => {
  it("sólo su dueño y sólo las partes permitidas, dentro de su periodo", async () => {
    const { red, blue } = f;
    const db = f.h.db;
    const bot = red.bots[5];
    const version = (v: number, extra: object) =>
      db("bot_versions").insert({
        bot_id: bot,
        version: v,
        state: "published",
        runtime: "node",
        loadout_revision: 1,
        artifact_hash: `hash-${v}`,
        ...extra,
      });
    await version(2, {}); // código
    const base = await db("bot_loadouts").where({ bot_id: bot, revision: 1 }).first();
    await db("bot_loadouts").insert({
      bot_id: bot,
      revision: 2,
      name: "sin blindaje",
      catalog_version: base.catalog_version,
      chassis: base.chassis,
      modules: JSON.stringify(base.modules.filter((m: { moduleId: string }) => !m.moduleId.startsWith("armor."))),
    });
    const original = await db("bot_versions").where({ bot_id: bot, version: 1 }).first("artifact_hash");
    await version(3, { loadout_revision: 2, artifact_hash: original.artifact_hash }); // equipamiento
    const allow = { code: true, equipment: true };
    const windows = { code: { until: "2020-01-01T00:00:00Z" } };
    const t = await f.openTournament(policyOf({ policy: "evolving", allow, windows }));
    await f.close(t);
    const add = (token: string, v: number) =>
      f.call("post", `/tournaments/${t}/teams/${red.id}/roster/${bot}/versions`, token, { version: v });
    expect((await add(blue.captain, 2)).status).toBe(404);
    expect((await add(red.captain, 2)).status).toBe(403);
    const code = await add(red.mate, 2);
    expect([code.status, code.body.error, code.body.components]).toEqual([409, "rules_frozen", ["code"]]);
    const ok = await add(red.mate, 3);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const mine = ok.body.roster.find((b: { botId: string }) => b.botId === bot);
    expect(mine.versions.map((v: { version: number }) => v.version)).toEqual([1, 3]);
  });
});

describe("sustitución al empezar", () => {
  /** Bloquea con los inscritos, estropea al titular 1 y juega: entra el primer suplente y consta el motivo. */
  async function played(breakStarter: (t: string, bot: string) => Promise<Partial<BattleRunnerDeps> | undefined>) {
    const { red } = f;
    const db = f.h.db;
    const t = await f.openTournament(policyOf());
    const { matchId, battleIds } = await f.close(t);
    await f.advance(t, 115); // bloqueada (110), sin empezar (120)
    expect((await f.call("get", url(t, red), red.captain)).body.matches[0].lineup.state).toBe("locked");
    const deps = (await breakStarter(t, red.bots[0])) ?? {};
    await f.advance(t, 15);
    const ctx = await f.play(battleIds[0], deps);
    expect(ctx.adminDisqualified).toEqual([]);
    const bots = ctx.participants.map((p) => p.bot_id);
    expect(bots).toContain(red.bots[4]);
    expect(bots).not.toContain(red.bots[0]);
    const row = await db("lineup_history").where({ team_id: red.id, match_id: matchId, action: "played" }).first();
    return row.detail.substitutions.map((s: { reason: string }) => s.reason);
  }

  it("suspensión", async () => {
    const bad = f.red.bots[0];
    expect(await played(async () => ({ suspensions: { isSuspended: (id) => id === bad } }))).toEqual(["disqualified"]);
  });

  it("firma del artefacto", async () => {
    const check = async (botId: string, version: number) =>
      botId === f.red.bots[0]
        ? { ok: false as const, reason: "firma", botId, version }
        : { ok: true as const, botId, version };
    expect(await played(async () => ({ artifactGuard: { check } as BattleRunnerDeps["artifactGuard"] }))).toEqual([
      "disqualified",
    ]);
  });

  it("presupuesto del torneo", async () => {
    const db = f.h.db;
    const all = await db("bot_loadouts").select("id", "bot_id", "modules");
    const cheap = JSON.stringify(EXAMPLE_LOADOUT.modules.filter((m: { slot: string }) => m.slot !== "armor_front"));
    try {
      expect(
        await played(async (t, bot) => {
          await db("bot_loadouts").whereNot({ bot_id: bot }).update({ modules: cheap });
          const ref = { botId: f.red.bots[1], version: 1 };
          const verdict = await evaluateTournamentBudget(db, [ref], 1);
          const [{ costCredits }] = [...verdict.values()];
          await db("tournaments").where({ id: t }).update({ budget_credits: costCredits });
          return undefined;
        }),
      ).toEqual(["over_budget"]);
    } finally {
      for (const l of all)
        await db("bot_loadouts")
          .where({ id: l.id })
          .update({ modules: JSON.stringify(l.modules) });
    }
  });

  it("equipamiento que ya no vale", async () => {
    const db = f.h.db;
    const row = await db("bot_loadouts").where({ bot_id: f.red.bots[0] }).first();
    const noAmmo = (row.modules as { ammo?: string }[]).map((m) => (m.ammo ? { ...m, ammo: "ammo.no-existe@1" } : m));
    try {
      expect(
        await played(async () => {
          await db("bot_loadouts")
            .where({ id: row.id })
            .update({ modules: JSON.stringify(noAmmo) });
          return undefined;
        }),
      ).toEqual(["loadout_not_eligible"]);
    } finally {
      await db("bot_loadouts")
        .where({ id: row.id })
        .update({ modules: JSON.stringify(row.modules) });
    }
  });
});

describe("por jornadas", () => {
  it("sólo se prepara la próxima; la siguiente se abre cuando la anterior se bloquea", async () => {
    const { red } = f;
    const db = f.h.db;
    const t = await f.openTournament(policyOf({ policy: "per_round" }));
    const { matchId: first } = await f.close(t);
    const { pairing } = await db("matches").where({ id: first }).first("pairing");
    const [{ id: second }] = await db("matches")
      .insert({ tournament_id: t, round: 2, slot: "R2M1", pairing: JSON.stringify(pairing) })
      .returning("id");
    // La primera se retrasó media hora: la segunda cuenta desde su hora real, no desde la fecha de las reglas.
    const later = (col: string) => db.raw("?? + interval '30 minutes'", [col]);
    await db("match_lineup_windows")
      .where({ match_id: first })
      .update({ lock_at: later("lock_at"), starts_at: later("starts_at") });
    await openLineupWindow(db, t, second, 2);
    const at = async (id: string) =>
      new Date((await db("match_lineup_windows").where({ match_id: id }).first("starts_at")).starts_at).getTime();
    expect((await at(second)) - (await at(first))).toBe(60 * 60_000);

    const save = (id: string) =>
      f.call("put", url(t, red, `/${id}`), red.captain, { starters: oneChange(red), version: 0 });
    const early = await save(second);
    expect([early.body.error, early.body.message]).toEqual([
      "lineup_locked",
      "Todavía no: antes se juega otra jornada",
    ]);
    expect((await save(first)).status).toBe(200);
    await f.advance(t, 145);
    expect((await save(second)).status).toBe(200);
  });
});

describe("administrador que compite", () => {
  it("con las inscripciones abiertas, mirar antes de inscribir a su equipo también queda", async () => {
    const { red, tokens } = f;
    const db = f.h.db;
    const t = await f.openTournament(policyOf());
    const log = () =>
      db("audit_log")
        .where({ action: "lineup.rival_access", target: `tournament:${t}` })
        .pluck("detail");
    const look = async () => expect((await f.call("get", url(t, red), tokens.admin)).status).toBe(200);
    await look();
    expect(await log()).toEqual([]); // sin equipo no compite
    const admin = await db("users").where({ email: DEV_USERS.admin }).first("id");
    const [{ id: own }] = await db("teams")
      .insert({ name: "Equipo sin inscribir", captain_id: admin.id })
      .returning("id");
    try {
      await db("team_members").insert({ team_id: own, user_id: admin.id, role: "captain" });
      await look();
      expect(await log()).toEqual([{ teamId: red.id, access: "read" }]);
      // Cerradas sin su equipo, ya no puede competir en este torneo.
      await f.close(t);
      await look();
      expect(await log()).toHaveLength(1);
    } finally {
      await db("teams").where({ id: own }).delete();
    }
  });

  it("lo ve todo, pero lo que lee o cambia de un rival queda en la auditoría; si no compite, no", async () => {
    const { red, blue, tokens } = f;
    const db = f.h.db;
    const t = await f.openTournament(policyOf());
    const { matchId } = await f.close(t);
    const log = () =>
      db("audit_log")
        .where({ action: "lineup.rival_access", target: `tournament:${t}` })
        .orderBy("id")
        .pluck("detail");
    expect((await f.call("get", url(t, red), tokens.admin)).status).toBe(200);
    expect(await log()).toEqual([]);

    const admin = await db("users").where({ email: DEV_USERS.admin }).first("id");
    await db("team_members").insert({ team_id: blue.id, user_id: admin.id, role: "member" });
    try {
      expect((await f.call("get", url(t, blue), tokens.admin)).status).toBe(200);
      expect(await log()).toEqual([]);
      expect((await f.call("get", url(t, red), tokens.admin)).status).toBe(200);
      const body = { starters: oneChange(red), version: 0 };
      expect((await f.call("put", url(t, red, `/${matchId}`), tokens.admin, body)).status).toBe(200);
      // Un intento rechazado también cuenta.
      expect((await f.call("put", url(t, red, `/${matchId}`), tokens.admin, body)).status).toBe(409);
      expect((await f.call("get", `/teams/${red.id}/lineup-presets`, tokens.admin)).status).toBe(200);
      const access = (a: string) => ({ teamId: red.id, access: a });
      expect(await log()).toEqual([access("read"), access("write"), access("write"), access("read")]);
    } finally {
      await db("team_members").where({ team_id: blue.id, user_id: admin.id }).delete();
    }
  });
});

describe("concurrencia", () => {
  it("registrar suplentes no sujeta el torneo mientras espera el cerrojo, y cerrado se rechaza sin esperar", async () => {
    const { red } = f;
    const t = await f.openTournament(policyOf(), { reserves: false });
    const save = () =>
      f
        .call("put", `/tournaments/${t}/teams/${red.id}/roster`, red.captain, { reserves: [], version: 0 })
        .then((r) => r);
    // Lo que hace un bloqueo: primero el cerrojo y después, por clave ajena, la fila del torneo.
    const holding = (during: (trx: Knex.Transaction) => Promise<void>) =>
      f.h.db.transaction(async (trx) => {
        await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 42))", [`lineups:${t}`]);
        await during(trx);
      });
    let pending: ReturnType<typeof save> | undefined;
    await holding(async (trx) => {
      pending = save();
      await vi.waitFor(
        async () => {
          const { rows } = await f.h.db.raw("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
          expect(rows.length).toBeGreaterThan(0);
        },
        { timeout: 10_000 },
      );
      await trx.raw("SELECT 1 FROM tournaments WHERE id = ? FOR KEY SHARE NOWAIT", [t]);
    });
    expect((await pending!).status).toBe(200);
    await f.close(t);
    await holding(async () => {
      expect((await save()).body.error).toBe("entries_closed");
    });
  });

  it("tras quitar una alineación y volver a guardar, la versión antigua ya no vale", async () => {
    const { red, tokens } = f;
    const t = await f.openTournament(policyOf());
    const { matchId } = await f.close(t);
    const path = url(t, red, `/${matchId}`);
    const save = (version: number) => f.call("put", path, red.captain, { starters: oneChange(red), version });
    expect((await save(0)).status).toBe(200);
    expect((await f.call("delete", `${path}?version=1`, red.captain)).status).toBe(200);
    expect((await save(0)).status).toBe(200);
    expect((await save(1)).body.error).toBe("version_conflict");

    // Lo mismo con las reglas del torneo, mientras nadie se ha inscrito.
    const rules = `/tournaments/${await emptyTournament()}/roster-policy`;
    const set = (policy: object | null, version: number) => f.call("put", rules, tokens.organizer, { policy, version });
    expect((await set(policyOf(), 0)).body.version).toBe(1);
    expect((await set(null, 1)).body.version).toBe(0);
    expect((await set(policyOf(), 0)).status).toBe(200);
    expect((await set(policyOf(), 1)).body.error).toBe("version_conflict");
  });

  it("dos capitanes a la vez con la misma versión: uno guarda, el otro se entera", async () => {
    const { red } = f;
    const t = await f.openTournament(policyOf());
    const { matchId } = await f.close(t);
    const save = (starters: object) => f.call("put", url(t, red, `/${matchId}`), red.captain, { starters, version: 0 });
    const both = await Promise.all([save(oneChange(red)), save(twoChanges(red))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.error).toBe("version_conflict");
  });

  it("suplentes: dos a la vez con la misma versión, uno guarda y el otro recibe 409", async () => {
    const { red } = f;
    const t = await f.openTournament(policyOf(), { reserves: false });
    const save = (ids: string[], version?: number) =>
      f.call("put", `/tournaments/${t}/teams/${red.id}/roster`, red.captain, { reserves: refs(ids), version });
    const both = await Promise.all([save([red.bots[4]], 0), save([], 0)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body).toMatchObject({ error: "version_conflict", currentVersion: 1 });
    expect((await save([])).status).toBe(400);
  });

  it("quitar una alineación no borra la que otra persona acaba de guardar", async () => {
    const { red } = f;
    const t = await f.openTournament(policyOf());
    const { matchId } = await f.close(t);
    const path = url(t, red, `/${matchId}`);
    await f.call("put", path, red.captain, { starters: oneChange(red), version: 0 });
    await f.call("put", path, red.captain, { starters: twoChanges(red), version: 1 });
    expect((await f.call("delete", `${path}?version=1`, red.captain)).body.error).toBe("version_conflict");
    expect((await f.call("delete", path, red.captain)).status).toBe(400);
    expect((await f.call("delete", `${path}?version=2`, red.captain)).status).toBe(200);
  });

  it("al vencer el plazo, guardar, leer e iniciar a la vez dejan una sola alineación bloqueada por bando", async () => {
    const { red, blue } = f;
    const db = f.h.db;
    const t = await f.openTournament(policyOf({ reveal: "at_lock" }));
    const { matchId, battleIds } = await f.close(t);
    await f.advance(t, 130);
    const late = { starters: oneChange(red), version: 0 };
    const [saved] = await Promise.all([
      f.call("put", url(t, red, `/${matchId}`), red.captain, late),
      f.call("get", `/tournaments/${t}/matches/${matchId}/lineups`),
      f.call("get", url(t, blue), blue.captain),
      f.play(battleIds[0]),
    ]);
    expect(saved.body.error).toBe("lineup_locked");
    const rows = await db("team_lineups").where({ match_id: matchId });
    expect(rows.map((r) => r.state)).toEqual(["locked", "locked"]);
    // El mismo instante para los dos bandos.
    expect(rows[0].locked_at).toEqual(rows[1].locked_at);
    expect(await db("participants").where({ battle_id: battleIds[0] })).toHaveLength(8);
  });
});

describe("configuraciones del equipo", () => {
  it("el capitán las guarda por nombre y las borra; el rival no las ve", async () => {
    const { red, blue } = f;
    const path = `/teams/${red.id}/lineup-presets`;
    const body = { name: "Defensiva", mode: "team_deathmatch", side: "home", starters: red.bots.slice(0, 4) };
    expect((await f.call("put", path, red.mate, body)).status).toBe(403);
    expect((await f.call("put", path, blue.captain, body)).status).toBe(404);
    const foreign = await f.call("put", path, red.captain, { ...body, starters: [blue.bots[0]] });
    expect(foreign.body.error).toBe("team_bot_not_member");
    await f.call("put", path, red.captain, body);
    const again = await f.call("put", path, red.captain, { ...body, name: "defensiva", reserves: [red.bots[4]] });
    expect(again.body.items).toHaveLength(1);
    expect(again.body.items[0]).toMatchObject({ name: "defensiva", reserves: [red.bots[4]] });
    expect((await f.call("get", path, blue.captain)).status).toBe(404);
    expect((await f.call("delete", `${path}/${again.body.items[0].id}`, red.captain)).status).toBe(204);
    expect((await f.call("get", path, red.mate)).body.items).toEqual([]);
  });
});

describe("torneo sin política", () => {
  it("se programa y se juega como en V1, sin rastro de alineaciones", async () => {
    const { red, blue } = f;
    const db = f.h.db;
    const t = await f.openTournament(policyOf(), { reserves: false });
    await db("tournament_roster_policies").where({ tournament_id: t }).delete();
    const { matchId, battleIds } = await f.close(t);
    const parts = await db("participants").where({ battle_id: battleIds[0] }).pluck("bot_id");
    expect(parts.sort()).toEqual([...red.bots.slice(0, 4), ...blue.bots.slice(0, 4)].sort());
    const job = await db("jobs").whereRaw("payload->>'battleId' = ?", [battleIds[0]]).first("run_after");
    expect(new Date(job.run_after).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    await f.play(battleIds[0]);
    expect(await lockedLineup(db, matchId, red.id)).toBeNull();
    for (const table of ["match_lineup_windows", "team_lineups", "lineup_history"])
      expect(await db(table).where({ tournament_id: t }), table).toEqual([]);
    expect(await db("battle_lineups").where({ battle_id: battleIds[0] })).toEqual([]);
    expect((await f.call("get", `/tournaments/${t}/matches/${matchId}/lineups`)).status).toBe(404);
    expect((await f.call("get", url(t, red), red.captain)).body.error).toBe("lineup_not_visible");
  });
});
