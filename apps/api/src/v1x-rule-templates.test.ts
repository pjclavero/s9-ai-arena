/**
 * v1x:B · Plantillas de reglamento, reglas de un torneo y su tabla explicada, contra PostgreSQL y la API reales.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { FakeBotManager } from "./services/bot-manager.js";
import { createLoadoutRevision } from "./services/bots.js";
import { V1_RULES } from "../../../packages/competition/templates.js";
import type { ScoringRules } from "../../../packages/competition/contracts.js";
import { championshipTable, frozenRules } from "../../tournament-worker/src/frozen-rules.js";
import { BONUS_STATS_WAIT_MS, rescueStuckTournaments } from "../../tournament-worker/src/results.js";

let h: TestDbHandle;
let app: Express;
const tok: Record<"admin" | "organizer" | "other" | "developer", string> = {} as never;
let devId: string;
let seq = 0;

type Who = keyof typeof tok | null;
const call = (who: Who, method: "get" | "post" | "put", path: string, body?: unknown) => {
  const r = request(app)[method](path);
  if (who) r.set("Authorization", `Bearer ${tok[who]}`);
  return body === undefined ? r : r.send(body as object);
};
const list = async (who: Who) => (await call(who, "get", "/rule-templates")).body.items as any[];
const factory = async (kind: string) =>
  (await list("organizer")).find((t) => t.kind === kind && t.scope === "platform" && !t.archived)!;
const copy = async (who: Who, kind = "league") =>
  (await call(who, "post", `/rule-templates/${(await factory(kind)).templateId}/duplicate`, { name: `Copia ${++seq}` }))
    .body;
const rules = (x: Partial<ScoringRules> = {}): ScoringRules => ({ ...structuredClone(V1_RULES), ...x });
const four = rules({ perMatch: { win: 4, draw: 1, loss: 0, bye: 0 } });

const GOOD = {
  catalogVersion: "mvp@1",
  chassis: "chassis.medium@2",
  modules: [
    { slot: "drive", moduleId: "movement.wheels@1" },
    { slot: "power", moduleId: "power.generator@2" },
    { slot: "sensor_a", moduleId: "sensor.radar@1" },
    { slot: "turret_main", moduleId: "weapon.cannon@1" },
    { slot: "ammo_main", moduleId: "ammo.ap@1" },
    { slot: "radio_a", moduleId: "radio.short@1" },
    { slot: "armor_front", moduleId: "armor.steel_front@1" },
  ],
};
async function mkBot(visibility = "public"): Promise<string> {
  const n = ++seq;
  const [bot] = await h
    .db("bots")
    .insert({ name: `RT-bot-${n}`, owner_id: devId, visibility })
    .returning("*");
  await createLoadoutRevision(h.db, bot.id, GOOD as never, { massKg: 0, costCredits: 0, energyBalanceEUs: 0 });
  await h.db("bot_versions").insert({
    bot_id: bot.id,
    version: 1,
    state: "published",
    runtime: "python",
    loadout_revision: 1,
    source: Buffer.from("print(1)\n"),
    source_filename: "bot.py",
    artifact_hash: `sha256:rt-${n}`,
    code_public: false,
    published_at: h.db.fn.now(),
  });
  return bot.id;
}
async function mkTournament(format = "league", who: Who = "organizer"): Promise<string> {
  const r = await call(who, "post", "/tournaments", {
    name: `RT-${++seq}`,
    format,
    mode: "deathmatch",
    rulesetId: "mvp-default",
  });
  expect(r.status).toBe(201);
  return r.body.id;
}
/** Inscritos en orden: el primero es la cabeza de serie 1. */
async function enter(tournament: string, bots: string[]): Promise<void> {
  for (const [i, bot_id] of bots.entries()) {
    await h
      .db("entries")
      .insert({ tournament_id: tournament, bot_id, version: 1, loadout_revision: 1, created_at: new Date(1e12 + i) });
  }
}
/** Enfrentamiento ya cerrado, con su batalla. */
async function played(tournament: string, round: number, home: string, away: string, winner: string | null, more = {}) {
  const [{ id: match_id }] = await h
    .db("matches")
    .insert({
      tournament_id: tournament,
      round,
      state: "finished",
      slot: `X${++seq}`,
      final: false,
      pairing: JSON.stringify({ home, away }),
      winner_bot_id: winner,
    })
    .returning("id");
  const t = await h.db("tournaments").where({ id: tournament }).first();
  const map = await h.db("map_versions").first();
  const [{ id }] = await h
    .db("battles")
    .insert({
      tournament_id: tournament,
      match_id,
      status: "finished",
      mode: "deathmatch",
      ruleset_id: t.ruleset_id,
      map_id: map.map_id,
      map_version: map.version,
      finished_at: new Date(),
      result: JSON.stringify({ winner: winner ? (winner === home ? "A" : "B") : null, scores: {} }),
      ...more,
    })
    .returning("id");
  for (const [bot_id, team] of [
    [home, "A"],
    [away, "B"],
  ]) {
    await h.db("participants").insert({ battle_id: id, bot_id, version: 1, team });
  }
  return id as string;
}
const choose = async (who: Who, tournament: string, kind: string, more: Record<string, unknown> = {}) => {
  const t = await factory(kind);
  return call(who, "put", `/tournaments/${tournament}/rules`, {
    templateId: t.templateId,
    templateVersion: t.version,
    expectedVersion: 0,
    ...more,
  });
};
const closing = (tournament: string) =>
  call("organizer", "post", `/tournaments/${tournament}/actions/close-entries`, {});

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, botManager: new FakeBotManager(h.db), anonQuota: { max: 10_000, windowMs: 3600_000 } });
  tok.admin = await tokenFor(h.db, DEV_USERS.admin);
  tok.organizer = await tokenFor(h.db, DEV_USERS.organizer);
  tok.developer = await tokenFor(h.db, DEV_USERS.developer);
  devId = (await h.db("users").where({ email: DEV_USERS.developer }).first()).id;
  // Un segundo organizador, para lo que es de otro.
  const org = await h.db("users").where({ email: DEV_USERS.organizer }).first();
  const [other] = await h
    .db("users")
    .insert({ email: "otra@example.test", password_hash: "x", display_name: "Otra organización" })
    .returning("id");
  for (const r of await h.db("user_roles").where({ user_id: org.id }))
    await h.db("user_roles").insert({ ...r, user_id: other.id });
  tok.other = await tokenFor(h.db, "otra@example.test");
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

describe("plantillas", () => {
  it("quien organiza ve las seis de fábrica, ninguna editable, y sólo sus copias", async () => {
    const mine = await copy("organizer");
    expect(mine).toMatchObject({ scope: "organizer", mine: true, editable: true, version: 1, scoring: V1_RULES });
    const items = await list("organizer");
    expect(items.filter((t) => t.scope === "platform").map((t) => t.editable)).toEqual(Array(6).fill(false));
    expect(items.some((t) => t.templateId === mine.templateId)).toBe(true);
    expect((await list("other")).some((t) => t.templateId === mine.templateId)).toBe(false);
    for (const path of ["", "/export"]) {
      expect((await call("other", "get", `/rule-templates/${mine.templateId}${path}`)).status).toBe(404);
      expect((await call("admin", "get", `/rule-templates/${mine.templateId}${path}`)).status).toBe(200);
    }
    const foreign = await call("other", "post", `/rule-templates/${mine.templateId}/versions`, {
      expectedVersion: 1,
      scoring: four,
    });
    expect([foreign.status, foreign.body.error]).toEqual([404, "template_not_found"]);
  });

  it("editar guarda una versión nueva y conserva la anterior", async () => {
    const t = await copy("organizer");
    const r = await call("organizer", "post", `/rule-templates/${t.templateId}/versions`, {
      expectedVersion: 1,
      scoring: four,
      name: "Victoria a cuatro",
    });
    expect([r.status, r.body.version, r.body.name]).toEqual([201, 2, "Victoria a cuatro"]);
    const { versions } = (await call("organizer", "get", `/rule-templates/${t.templateId}`)).body;
    expect(versions.map((v: any) => [v.version, v.scoring.perMatch.win])).toEqual([
      [2, 4],
      [1, 3],
    ]);
  });

  it("dos ediciones a la vez: entra una y la otra recibe 409", async () => {
    const t = await copy("organizer");
    const save = (win: number) =>
      call("organizer", "post", `/rule-templates/${t.templateId}/versions`, {
        expectedVersion: 1,
        scoring: rules({ perMatch: { win, draw: 1, loss: 0, bye: 0 } }),
      });
    const out = await Promise.all([save(4), save(5)]);
    expect(out.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(out.find((r) => r.status === 409)!.body).toMatchObject({
      error: "template_version_conflict",
      currentVersion: 2,
    });
  });

  it("quien organiza no toca las de la plataforma ni pasa de los límites, tampoco importando", async () => {
    const league = await factory("league");
    const body = { expectedVersion: league.version, scoring: four };
    expect((await call("organizer", "post", `/rule-templates/${league.templateId}/versions`, body)).status).toBe(403);
    expect(
      (await call("organizer", "put", `/rule-templates/${league.templateId}/archive`, { archived: true })).status,
    ).toBe(403);
    const greedy = rules({ perMatch: { win: 50, draw: 1, loss: 0, bye: 0 } });
    const t = await copy("organizer");
    const over = await call("organizer", "post", `/rule-templates/${t.templateId}/versions`, {
      expectedVersion: 1,
      scoring: greedy,
    });
    expect(over.body).toMatchObject({ error: "template_invalid", details: [{ field: "perMatch.win" }] });
    const file = (await call("organizer", "get", `/rule-templates/${league.templateId}/export`)).body;
    const forged = {
      ...file,
      scoring: greedy,
      organizerLimits: { "perMatch.win": { min: 0, max: 1000 } },
    };
    expect((await call("organizer", "post", "/rule-templates/import", forged)).status).toBe(400);
    expect((await call("admin", "post", "/rule-templates/import", forged)).status).toBe(201);
  });

  it("exportar e importar conserva las reglas; un fichero raro se rechaza con el campo", async () => {
    const league = await factory("league");
    const file = (await call("organizer", "get", `/rule-templates/${league.templateId}/export`)).body;
    expect(JSON.stringify(file)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/); // ni identificadores ni dueño
    const back = await call("organizer", "post", "/rule-templates/import", file);
    expect([back.status, back.body.scoring, back.body.scope]).toEqual([201, file.scoring, "organizer"]);
    for (const [bad, field] of [
      [{ ...file, format: "otra-cosa" }, "format"],
      [{ ...file, script: "x" }, "script"],
      [{ ...file, kind: "__proto__" }, "kind"],
      [{ ...file, scoring: { ...file.scoring, bestResults: 3 } }, "bestResults"],
      [
        { ...file, scoring: { ...file.scoring, bonuses: [{ objective: "banderas", points: 1 }] } },
        "bonuses.0.objective",
      ],
    ] as const) {
      const r = await call("organizer", "post", "/rule-templates/import", bad);
      expect([r.status, r.body.error, r.body.details[0].field]).toEqual([400, "template_invalid", field]);
    }
  });

  it("una cuenta sin rol de organización no entra, y nadie sin sesión", async () => {
    expect((await call("developer", "get", "/rule-templates")).status).toBe(403);
    expect((await call(null, "get", "/rule-templates")).status).toBe(401);
  });

  it("la vista previa del campeonato aplica el multiplicador y enseña los descartes", async () => {
    const champ = await factory("championship");
    const r = await call("organizer", "post", "/rule-templates/preview", {
      kind: "championship",
      scoring: champ.scoring,
    });
    expect(r.status).toBe(200);
    const final = r.body.rows.flatMap((x: any) => x.contributions).filter((c: any) => c.label.startsWith("Final"));
    expect(final.every((c: any) => c.multiplied === 2 * c.raw)).toBe(true);
    for (const row of r.body.rows) {
      const counted = row.contributions.filter((c: any) => c.counted);
      expect(counted.length).toBeLessThanOrEqual(6);
      expect(counted.reduce((n: number, c: any) => n + c.multiplied, 0)).toBe(row.total);
    }
    expect(r.body.rows[0].contributions).toHaveLength(8);
  });
});

describe("reglas de un torneo", () => {
  it("sin plantilla es lo de siempre, y cerrar no crea nada", async () => {
    const t = await mkTournament();
    expect((await call(null, "get", `/tournaments/${t}/rules`)).body).toMatchObject({
      state: "default",
      version: 0,
      template: null,
      scoring: V1_RULES,
      availableKinds: ["league"],
      canChange: true,
    });
    await enter(t, [await mkBot(), await mkBot()]);
    expect((await closing(t)).status).toBe(200);
    expect(await frozenRules(h.db, t)).toBeNull();
    expect(await h.db("tournament_rules").where({ tournament_id: t }).first()).toBeUndefined();
  });

  it("al cerrar inscripciones se congelan, y editar la plantilla ya no cambia el torneo", async () => {
    const t = await mkTournament();
    const own = await copy("organizer");
    const put = await call("organizer", "put", `/tournaments/${t}/rules`, {
      templateId: own.templateId,
      templateVersion: 1,
      expectedVersion: 0,
      scoring: four,
    });
    expect(put.body).toMatchObject({ state: "chosen", version: 1, customized: true });
    await enter(t, [await mkBot(), await mkBot()]);
    expect((await closing(t)).status).toBe(200);
    const frozen = (await call(null, "get", `/tournaments/${t}/rules`)).body;
    expect(frozen).toMatchObject({ state: "frozen", canChange: false, scoring: four });
    expect(frozen.hash).toMatch(/^[0-9a-f]{64}$/);
    await call("organizer", "post", `/rule-templates/${own.templateId}/versions`, {
      expectedVersion: 1,
      scoring: rules({ perMatch: { win: 5, draw: 0, loss: 0, bye: 0 } }),
    });
    expect((await call(null, "get", `/tournaments/${t}/rules`)).body).toEqual(frozen);
    const late = await call("organizer", "put", `/tournaments/${t}/rules`, { templateId: null, expectedVersion: 1 });
    expect([late.status, late.body.error]).toEqual([409, "rules_frozen"]);
    const closed = await h
      .db("audit_log")
      .where({ action: "tournament.entries_closed", target: `tournament:${t}` })
      .first();
    expect(closed.detail.rulesHash).toBe(frozen.hash);
  });

  it("volver a las de siempre no reinicia el contador: quien leyó las anteriores recibe 409", async () => {
    const t = await mkTournament();
    const put = (expectedVersion: number) =>
      call("organizer", "put", `/tournaments/${t}/rules`, { templateId: null, expectedVersion });
    expect((await choose("organizer", t, "league", { expectedVersion: 0 })).body.version).toBe(1);
    expect((await put(1)).body).toMatchObject({ state: "default", version: 2, template: null, customized: false });
    const stale = await choose("organizer", t, "league", { expectedVersion: 0 });
    expect([stale.status, stale.body.error]).toEqual([409, "template_version_conflict"]);
    expect((await choose("organizer", t, "league", { expectedVersion: 2 })).body.version).toBe(3);
    expect((await put(3)).body.version).toBe(4);
    await enter(t, [await mkBot(), await mkBot()]);
    expect((await closing(t)).status).toBe(200);
    expect((await call(null, "get", `/tournaments/${t}/rules`)).body.state).toBe("default");
    expect(await frozenRules(h.db, t)).toBeNull();
  });

  it("la plantilla de un organizador no se nombra ante terceros; las reglas sí se ven", async () => {
    const t = await mkTournament();
    const own = await copy("organizer");
    await choose("organizer", t, "league", { templateId: own.templateId, templateVersion: 1 });
    for (const who of [null, "developer", "other"] as const) {
      const r = await call(who, "get", `/tournaments/${t}/rules`);
      expect(r.text).not.toContain(own.templateId);
      expect(r.text).not.toContain(own.name);
      expect(r.body).toMatchObject({ state: "chosen", template: { templateId: null, name: null }, scoring: V1_RULES });
    }
    for (const who of ["organizer", "admin"] as const)
      expect((await call(who, "get", `/tournaments/${t}/rules`)).body.template.name).toBe(own.name);
  });

  it("anular después de terminar conserva el campeón y la tabla avisa", async () => {
    const t = await mkTournament();
    const [a, b] = [await mkBot(), await mkBot()];
    await choose("organizer", t, "league");
    await enter(t, [a, b]);
    await closing(t);
    await h.db("tournaments").where({ id: t }).update({ state: "running" });
    await played(t, 1, a, b, a);
    await rescueStuckTournaments(h.db, { tournamentId: t });
    const table = async () => (await call(null, "get", `/tournaments/${t}/points-table`)).body;
    expect(await table()).toMatchObject({ champion: { id: a }, championDiffers: false });
    await h.db("battles").where({ tournament_id: t }).update({ reverted_at: new Date() });
    const after = await table();
    expect(after).toMatchObject({ champion: { id: a }, championDiffers: true });
    expect(after.rows.map((r: any) => r.total)).toEqual([0, 0]);
  });

  it("cerrar y cambiar las reglas a la vez nunca deja un torneo cerrado con reglas sin congelar", async () => {
    for (let i = 0; i < 4; i++) {
      const t = await mkTournament();
      await enter(t, [await mkBot(), await mkBot()]);
      const [put, close] = await Promise.all([choose("organizer", t, "league"), closing(t)]);
      expect(close.status).toBe(200);
      expect([200, 409]).toContain(put.status);
      const state = (await call(null, "get", `/tournaments/${t}/rules`)).body.state;
      expect(state).toBe(put.status === 200 ? "frozen" : "default");
    }
  });

  it("rechaza formato, versión vieja, límites, torneo ajeno y plantilla ajena", async () => {
    const t = await mkTournament();
    const status = async (p: PromiseLike<request.Response>) => {
      const r = await p;
      return `${r.status} ${r.body.error ?? ""}`;
    };
    expect(await status(choose("organizer", t, "cup"))).toBe("400 template_invalid");
    expect(await status(choose("organizer", t, "championship"))).toBe("400 template_invalid");
    // Todo torneo es oficial mientras no exista el propósito: un amistoso no lo es.
    expect(await status(choose("organizer", t, "friendly"))).toBe("400 template_invalid");
    expect(await status(choose("organizer", t, "league", { templateVersion: 7 }))).toBe(
      "409 template_version_conflict",
    );
    expect(await status(choose("organizer", t, "league", { expectedVersion: 3 }))).toBe(
      "409 template_version_conflict",
    );
    expect(await status(choose("organizer", t, "league", { scoring: rules({ multiplier: 5 }) }))).toBe(
      "400 template_invalid",
    );
    expect(await status(choose("other", t, "league"))).toBe("403 forbidden");
    expect(await status(choose("developer", t, "league"))).toBe("403 forbidden");
    const foreign = await copy("other");
    expect(await status(choose("organizer", t, "league", { templateId: foreign.templateId, templateVersion: 1 }))).toBe(
      "404 template_not_found",
    );
    expect((await call(null, "get", `/tournaments/${t}/rules`)).body.state).toBe("default");
    // La administración sí puede pasar de los límites de quien organiza.
    expect(await status(choose("admin", t, "league", { scoring: rules({ multiplier: 5 }) }))).toBe("200 ");
  });

  it("un torneo amistoso admite la plantilla de amistoso", async () => {
    const t = await mkTournament();
    await h.db("tournaments").where({ id: t }).update({ purpose: "friendly" });
    expect((await choose("organizer", t, "friendly")).status).toBe(200);
  });

  it("unas reglas congeladas manipuladas no puntúan", async () => {
    const t = await mkTournament();
    await choose("organizer", t, "league");
    await enter(t, [await mkBot(), await mkBot()]);
    await closing(t);
    await h.db.raw("ALTER TABLE tournament_rules DISABLE TRIGGER tournament_rules_frozen");
    await h
      .db("tournament_rules")
      .where({ tournament_id: t })
      .update({ frozen: h.db.raw(`jsonb_set(frozen, '{scoring,perMatch,win}', '9')`) });
    await h.db.raw("ALTER TABLE tournament_rules ENABLE TRIGGER tournament_rules_frozen");
    await expect(frozenRules(h.db, t)).rejects.toThrow(/huella/);
  });
});

describe("tabla y campeón con las reglas del torneo", () => {
  /** A gana a C; los otros dos enfrentamientos acaban en empate. B es un bot privado. */
  async function league(scoring: ScoringRules | null) {
    const t = await mkTournament();
    const [a, b, c] = [await mkBot(), await mkBot("private"), await mkBot()];
    if (scoring) expect((await choose("admin", t, "league", { scoring })).status).toBe(200);
    await enter(t, [a, b, c]);
    expect((await closing(t)).status).toBe(200);
    await h.db("tournaments").where({ id: t }).update({ state: "running" });
    await played(t, 1, a, b, null);
    await played(t, 2, a, c, a);
    await played(t, 3, b, c, null);
    return { t, a, b, c };
  }

  it("liga clásica: sin plantilla y con ella salen los mismos puntos y el mismo campeón", async () => {
    const tables = [];
    for (const scoring of [null, V1_RULES]) {
      const { t, a } = await league(scoring);
      await rescueStuckTournaments(h.db, { tournamentId: t });
      expect(await h.db("tournaments").where({ id: t }).first("state", "champion_bot_id")).toEqual({
        state: "finished",
        champion_bot_id: a,
      });
      const body = (await call("admin", "get", `/tournaments/${t}/points-table`)).body;
      expect(body.champion.id).toBe(a);
      tables.push(body.rows.map((r: any) => [r.rank, r.total, r.wins, r.draws, r.losses, r.tiebreak]));
    }
    expect(tables[1]).toEqual(tables[0]);
    expect(tables[0].map((r: any) => r[1])).toEqual([4, 2, 1]);
  });

  it("el campeón sale de las reglas congeladas, no de 3-1-0", async () => {
    // Si empatar vale lo mismo que ganar, B alcanza a A, y decide el segundo criterio elegido.
    const { t, b } = await league(
      rules({ perMatch: { win: 3, draw: 3, loss: 0, bye: 0 }, tiebreakers: ["points", "wins", "seed"] }),
    );
    const body = (await call("admin", "get", `/tournaments/${t}/points-table`)).body;
    expect(body.rows.map((r: any) => r.total)).toEqual([6, 6, 3]);
    expect(body.champion).toBeNull(); // todavía en juego
    expect(body.rows[1].participantId).toBe(b);
    expect(body.rows[1].tiebreak.rule).toBe("wins");
  });

  it("espera a las estadísticas si hay bonificaciones, y corona con ellas", async () => {
    const { t, a, c } = await league(rules({ bonuses: [{ objective: "enemy_kills", points: 2 }] }));
    await h.db("battles").where({ tournament_id: t }).update({ replay_ref: "r" });
    await rescueStuckTournaments(h.db, { tournamentId: t });
    expect((await h.db("tournaments").where({ id: t }).first()).state).toBe("running");
    expect((await call("admin", "get", `/tournaments/${t}/points-table`)).body.battlesWithoutStats).toBe(3);
    // C pierde en puntos, pero sus bajas lo ponen delante.
    for (const battle of await h.db("battles").where({ tournament_id: t })) {
      for (const p of await h.db("participants").where({ battle_id: battle.id })) {
        await h.db("battle_stats").insert({
          battle_id: battle.id,
          bot_id: p.bot_id,
          stats: JSON.stringify({ kills: p.bot_id === c ? 3 : 0 }),
        });
      }
    }
    await rescueStuckTournaments(h.db, { tournamentId: t });
    const done = await h.db("tournaments").where({ id: t }).first();
    expect([done.state, done.champion_bot_id]).toEqual(["finished", c]);
    expect(c).not.toBe(a);
  });

  it("si las estadísticas no llegan nunca, el torneo termina igual pasado el plazo", async () => {
    const { t } = await league(rules({ bonuses: [{ objective: "enemy_kills", points: 2 }] }));
    await h
      .db("battles")
      .where({ tournament_id: t })
      .update({ replay_ref: "r", finished_at: new Date(Date.now() - BONUS_STATS_WAIT_MS - 1000) });
    await rescueStuckTournaments(h.db, { tournamentId: t });
    expect((await h.db("tournaments").where({ id: t }).first()).state).toBe("finished");
  });

  it("un visitante no identifica al bot privado ni por su nombre ni por su id", async () => {
    const { t, b } = await league(null);
    const r = await call(null, "get", `/tournaments/${t}/points-table`);
    const { name } = await h.db("bots").where({ id: b }).first("name");
    expect(r.text).not.toContain(b);
    expect(r.text).not.toContain(name);
    expect(r.body.rows.some((x: any) => x.name === "Bot privado" && x.participantId === null)).toBe(true);
  });

  it("campeonato: cada torneo aporta con sus reglas congeladas y su multiplicador; el amistoso no aporta", async () => {
    const champ = (await factory("championship")).scoring as ScoringRules;
    const played: any[] = [];
    for (const [i, multiplier] of [1, 2, 1].entries()) {
      const x = await league(rules({ multiplier }));
      await rescueStuckTournaments(h.db, { tournamentId: x.t });
      const row = await h.db("tournaments").where({ id: x.t }).first();
      played.push({ ...row, purpose: i === 2 ? "friendly" : "official", stage: i + 1 });
    }
    const table = await championshipTable(h.db, played, champ);
    expect(table.skipped.map((s) => s.reason)).toEqual(["not_official"]);
    const best = table.rows.flatMap((r) => r.contributions).map((c) => c.multiplied);
    expect(Math.max(...best)).toBe(50); // 25 puntos del primero × 2
  });
});
