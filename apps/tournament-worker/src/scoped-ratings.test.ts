/**
 * v1x · Libro mayor del Elo de versión y de equipo, sobre PostgreSQL REAL y por el camino del worker
 * (`handleUpdateStandings`): cambio de versión, suplente, trabajo repetido, resultados a la vez, anulación, equipo sin
 * identidad, cambio de temporada y que el Elo individual de V1 sale idéntico.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Knex } from "knex";
import type { RatingProfile } from "../../../packages/competition/contracts.js";
import { EXAMPLES } from "../../../packages/competition/examples.js";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { seedDev, DEFAULT_RULESET_ID } from "../../api/src/db/seeds/dev.js";
import type { JobRow } from "./queue.js";
import { applyBattleRating, revertBattleRating } from "./ratings.js";
import { applyScopedRatings, ratingProfile } from "./scoped-ratings.js";
import { handleUpdateStandings, recomputeSeasonStandings, revertOfficialBattle } from "./standings.js";
import { createBots, registerSeason, type TestBot } from "./testing/fixtures.js";

let h: TestDbHandle;
let red: TestBot[];
let blue: TestBot[];
let teamRed: string;
let teamBlue: string;
const MODE = "team_deathmatch";
/** Temporada propia de cada prueba: parten de cero sin limpiar nada. */
const season = () => registerSeason(h.db, `s-${randomUUID().slice(0, 8)}`);

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  red = await createBots(h.db, 5, "red");
  blue = await createBots(h.db, 5, "blue");
  // Una segunda versión del primer bot rojo, publicada.
  const v1 = await h.db("bot_versions").where({ bot_id: red[0].botId, version: 1 }).first();
  await h.db("bot_versions").insert({
    bot_id: v1.bot_id,
    version: 2,
    state: "published",
    runtime: v1.runtime,
    loadout_revision: 1,
    artifact_hash: "hash-red-1-v2",
  });
  const team = async (name: string, captain: string) =>
    (await h.db("teams").insert({ name, captain_id: captain }).returning("id"))[0].id as string;
  teamRed = await team("Rojos", red[0].ownerId);
  teamBlue = await team("Azules", blue[0].ownerId);
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

interface Tournament {
  id: string;
  matchId: string;
  game: number;
}
async function tournament(
  seasonId: string,
  o: { format?: string; state?: string; k?: number; identity?: boolean; bye?: boolean } = {},
): Promise<Tournament> {
  const format = o.format ?? "teams";
  const [t] = await h
    .db("tournaments")
    .insert({
      name: `t-${randomUUID().slice(0, 8)}`,
      format,
      mode: MODE,
      ruleset_id: DEFAULT_RULESET_ID,
      state: o.state ?? "running",
      season_id: seasonId,
      elo_k: o.k ?? 24,
    })
    .returning("id");
  for (const [bots, team] of [
    [red, teamRed],
    [blue, teamBlue],
  ] as const) {
    await h.db("entries").insert(
      bots.slice(0, 4).map((b) => ({
        tournament_id: t.id,
        bot_id: b.botId,
        version: 1,
        loadout_revision: 1,
        frozen: true,
        team_id: o.identity === false ? null : team,
      })),
    );
  }
  const [home, away] = format === "teams" ? [teamRed, teamBlue] : [red[0].botId, blue[0].botId];
  const [m] = await h
    .db("matches")
    .insert({
      tournament_id: t.id,
      round: 1,
      slot: "S1",
      state: "running",
      pairing: JSON.stringify({ slot: "S1", round: 1, bracket: "main", home, away, bye: o.bye ?? false }),
    })
    .returning("id");
  return { id: t.id, matchId: m.id, game: 0 };
}

type Who = [TestBot, number?];
/** Juego terminado: impar, rojos = bando A; par, rojos = bando B. `winner` es el color. */
async function battle(
  t: Tournament,
  winner: "red" | "blue" | "draw" | null,
  o: { reds?: Who[]; blues?: Who[]; official?: boolean; endReason?: string } = {},
): Promise<string> {
  const index = ++t.game;
  const redSide = index % 2 === 1 ? "A" : "B";
  const blueSide = redSide === "A" ? "B" : "A";
  const win = winner === "red" ? redSide : winner === "blue" ? blueSide : winner;
  const [b] = await h
    .db("battles")
    .insert({
      tournament_id: t.id,
      match_id: t.matchId,
      status: "finished",
      official: o.official ?? true,
      mode: MODE,
      ruleset_id: DEFAULT_RULESET_ID,
      map_id: "mvp-arena-01",
      map_version: 1,
      game_index: index,
      finished_at: h.db.fn.now(),
      result: JSON.stringify({
        winner: win,
        endReason: o.endReason ?? "completed",
        score: { A: win === "A" ? 1 : 0, B: win === "B" ? 1 : 0 },
      }),
    })
    .returning("id");
  const rows = (who: Who[], side: string) =>
    who.map(([bot, version]) => ({
      battle_id: b.id,
      bot_id: bot.botId,
      version: version ?? 1,
      team: side,
      outcome: win === null ? null : win === "draw" ? "draw" : win === side ? "win" : "loss",
    }));
  await h
    .db("participants")
    .insert([
      ...rows(o.reds ?? red.slice(0, 4).map((x): Who => [x]), redSide),
      ...rows(o.blues ?? blue.slice(0, 4).map((x): Who => [x]), blueSide),
    ]);
  return b.id as string;
}

const run = (t: Tournament, battleId: string, db: Knex = h.db) =>
  handleUpdateStandings(
    { id: "j", kind: "update_standings", payload: { tournamentId: t.id, battleId } } as unknown as JobRow,
    {
      db,
    } as never,
  );
const ratingOf = async (seasonId: string, subject: string) => {
  const r = await h.db("scoped_ratings").where({ season_id: seasonId, subject_id: subject }).first();
  return r ? Number(r.rating) : null;
};
const eventsOf = (battleId: string) => h.db("scoped_rating_events").where({ battle_id: battleId }).orderBy("id");
const version = (b: TestBot, v = 1) => `${b.botId}@${v}`;

/** Lo que tiene que cumplirse siempre: saldo = base + apuntes vivos, V-D-E = apuntes vivos, y suma cero por batalla. */
async function audit(seasonId: string): Promise<string[]> {
  const bad: string[] = [];
  const events = await h.db("scoped_rating_events").where({ season_id: seasonId }).orderBy("id");
  for (const r of await h.db("scoped_ratings").where({ season_id: seasonId })) {
    const live = events.filter((e) => e.scope === r.scope && e.subject_id === r.subject_id && !e.reverted);
    const sum = live.reduce((a, e) => a + Number(e.delta), Number(r.base));
    if (Math.abs(sum - Number(r.rating)) > 1e-9) bad.push(`${r.subject_id}: ${r.rating} ≠ ${sum}`);
    const n = (score: number) => live.filter((e) => Number(e.score) === score).length;
    if (r.wins !== n(1) || r.losses !== n(0) || r.draws !== n(0.5)) bad.push(`${r.subject_id}: V-D-E`);
  }
  const sums = new Map<string, number>();
  for (const e of events) {
    const key = `${e.battle_id}|${e.scope}`;
    sums.set(key, (sums.get(key) ?? 0) + Number(e.delta));
  }
  for (const [key, s] of sums) if (Math.abs(s) > 1e-9) bad.push(`${key}: suma ${s}`);
  return bad;
}

async function assignProfile(seasonId: string, patch: Partial<RatingProfile>): Promise<void> {
  const body = JSON.stringify({ ...EXAMPLES.profile, modes: [MODE], teamSizes: [4], ...patch });
  const [p] = await h
    .db("rating_profiles")
    .insert({ name: `p-${seasonId}`, body })
    .returning("id");
  await h.db("rating_season_profiles").insert({ season_id: seasonId, profile_id: p.id, body });
}

describe("los dos ámbitos", () => {
  it("un 4v4: un apunte por versión y UNO por equipo, con quienes jugaron", async () => {
    const s = await season();
    const t = await tournament(s);
    const id = await battle(t, "red");
    await run(t, id);
    const events = await eventsOf(id);
    expect(events.filter((e) => e.scope === "bot_version")).toHaveLength(8);
    const teams = events.filter((e) => e.scope === "team");
    expect(new Map(teams.map((e) => [e.team_id, Number(e.delta)]))).toEqual(
      new Map([
        [teamRed, 12],
        [teamBlue, -12],
      ]),
    );
    const reds = teams.find((e) => e.team_id === teamRed)!;
    expect(reds.members.map((m: { botId: string }) => m.botId).sort()).toEqual(
      red
        .slice(0, 4)
        .map((b) => b.botId)
        .sort(),
    );
    expect(await audit(s)).toEqual([]);
  });

  it("en el juego par los bandos se cambian y gana el equipo correcto", async () => {
    const s = await season();
    const t = await tournament(s);
    t.game = 1;
    await run(t, await battle(t, "red"));
    expect(await ratingOf(s, teamRed)).toBe(1012);
  });

  it("[ELO-LOCAL] manda el bando local guardado en la batalla, aunque contradiga la paridad", async () => {
    await h.db.raw("ALTER TABLE battles ADD COLUMN IF NOT EXISTS home_team text");
    const s = await season();
    const t = await tournament(s);
    const id = await battle(t, "red");
    const { game_index, result } = await h.db("battles").where({ id }).first("game_index", "result");
    const redSide = result.winner as string;
    expect(redSide).toBe(game_index % 2 === 1 ? "A" : "B");
    // Mismo juego y mismo ganador en la pista, pero el local (rojo) jugó en el otro bando.
    await h
      .db("battles")
      .where({ id })
      .update({ home_team: redSide === "A" ? "B" : "A" });
    await run(t, id);
    expect([await ratingOf(s, teamRed), await ratingOf(s, teamBlue)]).toEqual([988, 1012]);
    // Sin dato, la paridad de siempre.
    await run(t, await battle(t, "blue"));
    expect(await ratingOf(s, teamRed)).toBeLessThan(988);
  });

  it("[ELO-VERSION-NUEVA] la versión nueva abre la suya a 1000; la anterior y la trayectoria del bot se conservan", async () => {
    const s = await season();
    const t = await tournament(s);
    await run(t, await battle(t, "red"));
    const old = await ratingOf(s, version(red[0]));
    const id = await battle(t, "red", { reds: [[red[0], 2], [red[1]], [red[2]], [red[3]]] });
    await run(t, id);
    expect(await ratingOf(s, version(red[0]))).toBe(old);
    const first = (await eventsOf(id)).find((e) => e.subject_id === version(red[0], 2))!;
    expect(Number(first.rating_before)).toBe(1000);
    // El individual sigue siendo uno solo, con dos batallas.
    expect(await h.db("ratings").where({ bot_id: red[0].botId, season_id: s }).first()).toMatchObject({ wins: 2 });
    expect(await audit(s)).toEqual([]);
  });

  it("[ELO-SUPLENTE] con un suplente el equipo sigue su trayectoria y queda escrito quién jugó", async () => {
    const s = await season();
    const t = await tournament(s);
    await run(t, await battle(t, "red"));
    const id = await battle(t, "red", { reds: [[red[4]], [red[1]], [red[2]], [red[3]]] });
    await run(t, id);
    const e = (await eventsOf(id)).find((x) => x.team_id === teamRed)!;
    expect(Number(e.rating_before)).toBe(1012);
    const ids = e.members.map((m: { botId: string }) => m.botId);
    expect(ids).toContain(red[4].botId);
    expect(ids).not.toContain(red[0].botId);
    expect(await audit(s)).toEqual([]);
  });

  it("[ELO-SIN-IDENTIDAD] sin equipo inscrito, o en un torneo individual, sólo puntúan las versiones", async () => {
    for (const o of [{ identity: false }, { format: "league" }]) {
      const s = await season();
      const t = await tournament(s, o);
      const id = await battle(t, "red");
      await run(t, id);
      expect(new Set((await eventsOf(id)).map((e) => e.scope))).toEqual(new Set(["bot_version"]));
      expect(await h.db("scoped_ratings").where({ season_id: s, scope: "team" })).toEqual([]);
    }
  });
});

describe("no se duplica ni se pisa", () => {
  it("[ELO-REINTENTO] repetir el trabajo, también a la vez, no cambia nada", async () => {
    const s = await season();
    const t = await tournament(s);
    const id = await battle(t, "red");
    await Promise.all([run(t, id), run(t, id), run(t, id)]);
    await run(t, id);
    expect(await eventsOf(id)).toHaveLength(10);
    expect(await ratingOf(s, teamRed)).toBe(1012);
    expect(await audit(s)).toEqual([]);
  });

  it("la base de datos rechaza un segundo apunte de la misma batalla, ámbito y sujeto", async () => {
    const t = await tournament(await season());
    const id = await battle(t, "red");
    await run(t, id);
    const { id: _id, members, ...e } = (await eventsOf(id)).find((x) => x.scope === "team")!;
    await expect(h.db("scoped_rating_events").insert({ ...e, members: JSON.stringify(members) })).rejects.toMatchObject(
      {
        code: "23505",
      },
    );
  });

  it("[ELO-CONCURRENTE] diez resultados simultáneos de los mismos equipos: la cadena es continua", async () => {
    const s = await season();
    const t = await tournament(s);
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push(await battle(t, i % 3 === 0 ? "blue" : i % 3 === 1 ? "red" : "draw"));
    await Promise.all(ids.map((id) => applyScopedRatings(h.db, id)));
    expect(await audit(s)).toEqual([]);
    for (const subject of [teamRed, teamBlue, version(red[0]), version(blue[3])]) {
      const events = await h.db("scoped_rating_events").where({ season_id: s, subject_id: subject }).orderBy("id");
      expect(events).toHaveLength(10);
      let prev = 1000;
      for (const e of events) {
        expect(Number(e.rating_before)).toBe(prev);
        prev = Number(e.rating_after);
      }
    }
  });
});

describe("anulación", () => {
  it("[ELO-ANULACION] devuelve los dos ámbitos una sola vez, y quien llega tarde no puntúa", async () => {
    const s = await season();
    const t = await tournament(s);
    const first = await battle(t, "red");
    await run(t, first);
    const second = await battle(t, "red");
    await run(t, second);
    expect(await revertOfficialBattle(h.db, first)).toBe("reverted");
    expect(await revertOfficialBattle(h.db, first)).toBe("already_reverted");
    expect((await eventsOf(first)).every((e) => e.reverted)).toBe(true);
    expect(await audit(s)).toEqual([]);
    const kept = (await eventsOf(second)).find((e) => e.team_id === teamRed)!;
    expect(await ratingOf(s, teamRed)).toBeCloseTo(1000 + Number(kept.delta), 9);
    await run(t, first);
    expect(await eventsOf(first)).toHaveLength(10);
    // Anulada antes de puntuar.
    const late = await battle(t, "red");
    await revertOfficialBattle(h.db, late);
    await run(t, late);
    expect(await eventsOf(late)).toEqual([]);
  });

  it("anular sólo el Elo individual antes de apuntar aquí también la deja fuera", async () => {
    const t = await tournament(await season());
    const id = await battle(t, "red");
    await applyBattleRating(h.db, id);
    await revertBattleRating(h.db, id);
    await applyScopedRatings(h.db, id);
    expect(await eventsOf(id)).toEqual([]);
  });
});

describe("lo que no puntúa", () => {
  it.each([
    ["una práctica", {}, { official: false }],
    ["un torneo en borrador", { state: "draft" }, {}],
    ["un bye", { bye: true }, {}],
    ["un fallo técnico", {}, { endReason: "technical_limit" }],
    ["una grabación cortada", {}, { endReason: "recording_limit" }],
  ])("[ELO-NO-PUNTUA] %s, igual que en el Elo individual", async (_n, to, bo) => {
    const t = await tournament(await season(), to);
    const id = await battle(t, "red", bo);
    expect(await applyScopedRatings(h.db, id)).toEqual({ bot_version: 0, team: 0 });
    expect(await applyBattleRating(h.db, id)).toBe(false);
    expect(await eventsOf(id)).toEqual([]);
  });

  it("[ELO-PROPOSITO] amistosos y pruebas no mueven ninguno de los tres Elo ni la clasificación", async () => {
    for (const [purpose, expected] of [
      ["official", { bots: 8, bot_version: 8, team: 2, standings: 8 }],
      ["friendly", { bots: 0, bot_version: 0, team: 0, standings: 0 }],
      ["test", { bots: 0, bot_version: 0, team: 0, standings: 0 }],
    ] as const) {
      const s = await season();
      const t = await tournament(s);
      await h.db("tournaments").where({ id: t.id }).update({ purpose });
      const id = await battle(t, "red");
      await run(t, id);
      const scopes = (await eventsOf(id)).map((e) => e.scope);
      expect(
        {
          bots: (await h.db("rating_events").where({ battle_id: id })).length,
          bot_version: scopes.filter((x) => x === "bot_version").length,
          team: scopes.filter((x) => x === "team").length,
          standings: (await h.db("standings").where({ season_id: s })).length,
        },
        purpose,
      ).toEqual(expected);
    }
  });

  it("[ELO-CERRADA] una temporada cerrada no cambia en ninguno de los tres", async () => {
    const s = await season();
    const t = await tournament(s);
    const id = await battle(t, "red");
    await h.db("seasons").where({ id: s }).update({ state: "closed", closed_at: new Date() });
    await run(t, id);
    expect(await eventsOf(id)).toEqual([]);
    expect(await h.db("rating_events").where({ battle_id: id })).toEqual([]);
  });
});

describe("temporadas y perfiles", () => {
  it("[ELO-TEMPORADA] otra temporada empieza de cero y no mueve la anterior", async () => {
    const [s1, s2] = [await season(), await season()];
    const t1 = await tournament(s1);
    await run(t1, await battle(t1, "red"));
    const t2 = await tournament(s2);
    await run(t2, await battle(t2, "blue"));
    expect([await ratingOf(s1, teamRed), await ratingOf(s2, teamRed)]).toEqual([1012, 988]);
  });

  it("sin perfil manda la K del torneo; con él, su valor inicial, su K, sus modalidades y sus tamaños", async () => {
    const s1 = await season();
    const t1 = await tournament(s1, { k: 40 });
    await run(t1, await battle(t1, "red"));
    expect(await ratingOf(s1, teamRed)).toBe(1020);

    const s2 = await season();
    await assignProfile(s2, { initial: 1500, k: 10 });
    const t2 = await tournament(s2, { k: 40 });
    await run(t2, await battle(t2, "red"));
    expect(await ratingOf(s2, teamRed)).toBe(1505);
    const two = await battle(t2, "red", { reds: [[red[0]], [red[1]]], blues: [[blue[0]], [blue[1]]] });
    await run(t2, two);
    expect(await eventsOf(two)).toEqual([]);
    // El individual no sigue el perfil: 1000 y la K del torneo.
    expect(Number((await h.db("rating_events").where({ battle_id: two }).first()).k)).toBe(40);
  });

  it("[ELO-CONTINUIDAD] hereda de la temporada de origen y guarda la base: el historial se reconstruye con ella", async () => {
    const [s1, s2] = [await season(), await season()];
    const t1 = await tournament(s1);
    await run(t1, await battle(t1, "red"));
    await assignProfile(s2, { carry: { policy: "keep", fromSeasonId: s1 } });
    const t2 = await tournament(s2);
    await run(t2, await battle(t2, "blue", { reds: [[red[0], 2], [red[1]], [red[2]], [red[3]]] }));
    const row = (subject: string) => h.db("scoped_ratings").where({ season_id: s2, subject_id: subject }).first();
    expect(await row(teamRed)).toMatchObject({
      base: 1012,
      base_policy: "keep",
      base_season_id: s1,
      base_inherited: 1012,
    });
    // La versión 2 no jugó la anterior: empieza con el valor inicial y sin origen.
    expect(await row(version(red[0], 2))).toMatchObject({ base: 1000, base_season_id: null, base_inherited: null });
    expect(await audit(s2)).toEqual([]);
    // Un cambio posterior en la temporada de origen no reescribe la base.
    await h.db("scoped_ratings").where({ season_id: s1, subject_id: teamRed }).update({ rating: 5000 });
    expect((await row(teamRed)).base).toBe(1012);
  });

  it("[ELO-PARCIAL-CERRADA] ninguna temporada puede usar la herencia parcial", async () => {
    const s = await season();
    await expect(
      assignProfile(s, { carry: { policy: "partial", fraction: 0.5, fromSeasonId: "season-1" } }),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await ratingProfile(h.db, s)).toBeNull();
  });
});

describe("el Elo individual de V1", () => {
  it("[ELO-V1-IDENTICO] mismas batallas con y sin los ámbitos nuevos: ratings, rating_events y standings iguales", async () => {
    const [before, after] = [await season(), await season()];
    const plan = ["red", "blue", "draw", "red", null, "blue"] as const;
    const play = async (s: string, score: (t: Tournament, id: string) => Promise<unknown>) => {
      const t = await tournament(s, { k: 32 });
      for (const w of plan) await score(t, await battle(t, w, w === null ? { endReason: "technical_limit" } : {}));
    };
    await play(before, async (_t, id) => {
      await applyBattleRating(h.db, id);
      await recomputeSeasonStandings(h.db, before, MODE);
    });
    // Con un perfil muy distinto, para que cualquier contagio se vea.
    await assignProfile(after, { initial: 2000, k: 7 });
    await play(after, run);
    const dump = async (s: string) => ({
      ratings: await h
        .db("ratings")
        .where({ season_id: s })
        .orderBy("bot_id")
        .select("bot_id", "mode", "rating", "wins", "losses", "draws"),
      events: await h
        .db("rating_events")
        .where({ season_id: s })
        .orderBy("id")
        .select("bot_id", "bot_version", "mode", "k", "rating_before", "delta", "rating_after", "reverted"),
      standings: await h
        .db("standings")
        .where({ season_id: s })
        .orderBy("rank")
        .select("bot_id", "mode", "rank", "rating", "wins", "losses", "draws"),
    });
    const v1 = await dump(before);
    expect(v1.events).toHaveLength(40);
    expect(await dump(after)).toEqual(v1);
    expect(await h.db("scoped_rating_events").where({ season_id: before })).toEqual([]);
    expect((await h.db("scoped_rating_events").where({ season_id: after })).length).toBe(50);
  });
});

describe("permisos", () => {
  it("[ELO-PERMISOS] el rol del worker basta para puntuar y no alcanza a anular, editar apuntes ni leer perfiles", async () => {
    const worker = await h.as("s9_worker");
    const s = await season();
    await assignProfile(s, {});
    const t = await tournament(s);
    const id = await battle(t, "red");
    await run(t, id, worker);
    expect(await ratingOf(s, teamRed)).toBe(1012);
    const denied = { code: "42501" };
    await expect(
      worker("scoped_rating_events").where({ battle_id: id }).update({ reverted: true }),
    ).rejects.toMatchObject(denied);
    await expect(worker("scoped_ratings").update({ base: 1 })).rejects.toMatchObject(denied);
    await expect(worker("scoped_ratings").delete()).rejects.toMatchObject(denied);
    await expect(worker("rating_profiles").select("id")).rejects.toMatchObject(denied);
    await expect(worker("rating_season_profiles").update({ season_id: "x" })).rejects.toMatchObject(denied);
  });
});
