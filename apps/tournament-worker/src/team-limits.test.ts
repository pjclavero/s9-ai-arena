/**
 * v2x:H · Límites de masa y de equipo de un torneo, de punta a punta: inscripción, cierre, alineación, suplentes y batalla
 * (docs/technical/tournaments.md). Todos los bots llevan el mismo montaje: el límite justo de un equipo es N veces el suyo.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { evaluateTournamentLimits } from "../../api/src/services/version-eligibility.js";
import { limitsOf } from "../../../packages/game-rules/battle-rules.js";
import {
  pick,
  policyOf,
  refs,
  startLineupFixture,
  type FixtureTeam,
  type LineupFixture,
} from "./testing/lineup-fixture.js";

let f: LineupFixture;
/** Coste y masa de un bot. */
let one: { cr: number; kg: number };
beforeAll(async () => {
  f = await startLineupFixture();
  const composition = { ...limitsOf(null), botMassKg: 500 };
  const verdicts = await evaluateTournamentLimits(f.h.db, refs(f.red.bots.slice(0, 1)), {
    budgetCredits: 5000,
    composition,
  });
  const [v] = [...verdicts.values()];
  one = { cr: v.costCredits, kg: v.mass!.kg! };
  expect(one.kg).toBeGreaterThan(500);
}, 180_000);
afterAll(async () => {
  await f?.stop();
});

const create = (body: object) =>
  f.call("post", "/tournaments", f.tokens.organizer, {
    name: `limites-${randomUUID().slice(0, 8)}`,
    format: "teams",
    mode: "team_deathmatch",
    rulesetId: "team-deathmatch-mvp",
    rules: { preset: "team_deathmatch", teamSize: 4 },
    ...body,
  });
const solo = { format: "league", mode: "deathmatch", rulesetId: "deathmatch-mvp", rules: undefined };
const tournament = async (limits: object, body: object = {}): Promise<string> => {
  const r = await create({ limits, ...body });
  expect([r.status, r.body.error]).toEqual([201, undefined]);
  return r.body.id;
};
const enter = (t: string, side: FixtureTeam, ids = side.bots.slice(0, 4)) =>
  f.call("post", `/tournaments/${t}/team-entries`, side.captain, { teamId: side.id, members: refs(ids) });
const entries = async (t: string) => (await f.h.db("entries").where({ tournament_id: t })).length;

/** Cambia el montaje guardado de un bot sin su blindaje, mientras dura `body`: más barato y más ligero. */
async function lighter(bots: string[], body: () => Promise<void>): Promise<void> {
  const rows = await f.h.db("bot_loadouts").whereIn("bot_id", bots).select("id", "modules");
  try {
    for (const r of rows) {
      const modules = r.modules.filter((m: { slot: string }) => m.slot !== "armor_front");
      await f.h
        .db("bot_loadouts")
        .where({ id: r.id })
        .update({ modules: JSON.stringify(modules) });
    }
    await body();
  } finally {
    for (const r of rows)
      await f.h
        .db("bot_loadouts")
        .where({ id: r.id })
        .update({ modules: JSON.stringify(r.modules) });
  }
}

describe("crear el torneo", () => {
  it("[LIM_CREAR] se guardan, se publican con la misma forma y sin límites no sale nada", async () => {
    const limits = { botMassKg: 2000, teamCredits: 4000, teamMassKg: null };
    const t = await tournament(limits);
    const read = (await f.call("get", `/tournaments/${t}`)).body;
    expect(read.limits).toEqual(limits);
    expect(read.rules.composition).toEqual({ botCredits: null, ...limits });
    for (const none of [{}, { limits: null }, { limits: { botMassKg: null } }]) {
      const r = await create(none);
      expect(r.status).toBe(201);
      expect((await f.call("get", `/tournaments/${r.body.id}`)).body).not.toHaveProperty("limits");
    }
    expect((await create({ ...solo, limits: { botMassKg: 500 } })).status).toBe(201);
  });

  it.each<[string, object, string]>([
    ["por debajo", { limits: { botMassKg: 499 } }, "limits.botMassKg"],
    ["por encima", { limits: { teamMassKg: 40_001 } }, "limits.teamMassKg"],
    ["con decimales", { limits: { teamCredits: 900.5 } }, "limits.teamCredits"],
    ["texto", { limits: { teamCredits: "900" } }, "limits.teamCredits"],
    ["desconocido", { limits: { botCredits: 900 } }, "limits.botCredits"],
    ["una lista", { limits: [] }, "limits"],
    ["bot mayor que equipo", { limits: { botMassKg: 901, teamMassKg: 900 } }, "limits.botMassKg"],
    ["equipo menor que bot", { budgetCredits: 901, limits: { teamCredits: 900 } }, "limits.teamCredits"],
    ["de equipo en uno individual", { ...solo, limits: { teamCredits: 900 } }, "limits.teamCredits"],
  ])("[LIM_CREAR_MAL] %s", async (_, body, field) => {
    const r = await create(body);
    expect([r.status, r.body.error]).toEqual([400, "rules_invalid"]);
    expect(JSON.stringify(r.body)).toContain(`"${field}"`);
  });
});

describe("inscribir", () => {
  it("[LIM_BOT] justo en la masa entra; un kilo menos, no. La cifra, sólo a su dueño", async () => {
    const bot = { botId: f.red.bots[0], version: 1 };
    const send = async (botMassKg: number) =>
      f.call("post", `/tournaments/${await tournament({ botMassKg }, solo)}/entries`, f.red.captain, bot);
    expect((await send(one.kg)).status).toBe(201);
    const over = await send(one.kg - 1);
    expect([over.status, over.body.error]).toEqual([409, "bot_version_not_eligible"]);
    expect(over.body).toMatchObject({
      reason: "exceeds_tournament_mass",
      botMassKg: one.kg - 1,
      overMass: [{ massKg: one.kg, rules: ["bot_mass_exceeded"] }],
    });
    // En un equipo, quien inscribe no es el dueño del último bot: no ve lo que pesa.
    const t = await tournament({ botMassKg: one.kg - 1 });
    const consent = async () =>
      (
        await f.call("put", `/tournaments/${t}/team-consents/${f.red.bots[5]}`, f.red.mate, {
          teamId: f.red.id,
          version: 1,
        })
      ).status;
    expect(await consent()).toBe(409); // ya se le avisa al autorizarlo
    await lighter([f.red.bots[5]], async () => expect(await consent()).toBe(200));
    const team = await enter(t, f.red, [f.red.bots[5], ...f.red.bots.slice(0, 3)]);
    expect(team.status).toBe(409);
    expect(await entries(t)).toBe(0);
    const seen = Object.fromEntries(
      team.body.overMass.map((b: { botId: string; massKg?: number }) => [b.botId, b.massKg]),
    );
    expect(seen[f.red.bots[0]]).toBe(one.kg);
    expect(Object.keys(seen)).toContain(f.red.bots[5]);
    expect(seen[f.red.bots[5]]).toBeUndefined();
  });

  it.each(["teamCredits", "teamMassKg"] as const)(
    "[LIM_EQUIPO] %s: justo entra; uno menos, no entra nadie",
    async (key) => {
      const total = 4 * (key === "teamCredits" ? one.cr : one.kg);
      const ok = await tournament({ [key]: total });
      expect((await enter(ok, f.red)).status).toBe(201);
      const t = await tournament({ [key]: total - 1 });
      const r = await enter(t, f.red);
      expect([r.status, r.body.error]).toEqual([409, "team_over_limits"]);
      expect(r.body.message).toContain(String(total));
      expect(await entries(t)).toBe(0);
    },
  );

  it("[LIM_SECRETO] con un bot ajeno en el equipo, ni el total: restando se sabría lo que pesa", async () => {
    const t = await tournament({ teamMassKg: 4 * one.kg - 1 });
    const consent = { teamId: f.red.id, version: 1 };
    await f.call("put", `/tournaments/${t}/team-consents/${f.red.bots[5]}`, f.red.mate, consent);
    const r = await enter(t, f.red, [...f.red.bots.slice(0, 3), f.red.bots[5]]);
    expect([r.status, r.body.error]).toEqual([409, "team_over_limits"]);
    const text = JSON.stringify(r.body);
    for (const secret of [4 * one.kg, 4 * one.cr]) expect(text).not.toContain(String(secret));
  });
});

describe("después de inscribir", () => {
  const weigh = async (bot: string): Promise<number> => {
    const composition = { ...limitsOf(null), botMassKg: 500 };
    const verdicts = await evaluateTournamentLimits(f.h.db, refs([bot]), { budgetCredits: 5000, composition });
    return [...verdicts.values()][0].mass!.kg!;
  };
  /** Los dos equipos inscritos sin blindaje, en el límite justo. Al volver a su peso, se pasan. */
  const atTheLimit = async (then: (t: string) => Promise<unknown> = async () => undefined): Promise<string> => {
    let t = "";
    await lighter([...f.red.bots, ...f.blue.bots], async () => {
      t = await tournament({ teamMassKg: 4 * (await weigh(f.red.bots[0])) });
      for (const side of [f.red, f.blue]) expect((await enter(t, side)).status).toBe(201);
      await then(t);
    });
    return t;
  };

  it("[LIM_CIERRE] un equipo que ya no cabe impide cerrar; quien organiza lo excluye sin ver cifras", async () => {
    const t = await atTheLimit();
    const close = () => f.call("post", `/tournaments/${t}/actions/close-entries`, f.tokens.organizer, {});
    const r = await close();
    expect([r.status, r.body.error]).toEqual([409, "entries_not_eligible"]);
    expect(r.body.notEligibleEntries).toHaveLength(8);
    expect(JSON.stringify(r.body)).not.toContain(String(4 * one.kg));
    await lighter(f.red.bots, async () => expect((await close()).body.notEligibleEntries).toHaveLength(4));
  });

  describe("cambiar la versión de una inscripción", () => {
    const pair = () => f.red.bots.slice(0, 2);
    const state = (value: string) =>
      f.h.db("bot_versions").whereIn("bot_id", pair()).where({ version: 1 }).update({ state: value });
    const heavy: Record<string, string> = {};

    beforeAll(async () => {
      for (const bot_id of pair()) {
        const { id: _v, ...v } = await f.h.db("bot_versions").where({ bot_id, version: 1 }).first();
        const { id: _l, ...l } = await f.h.db("bot_loadouts").where({ bot_id, revision: v.loadout_revision }).first();
        heavy[bot_id] = JSON.stringify(l.modules);
        await f.h.db("bot_loadouts").insert({ ...l, revision: 99, modules: heavy[bot_id] });
        await f.h.db("bot_versions").insert({ ...v, version: 2, loadout_revision: 99 });
      }
    });
    afterEach(() => state("published"));

    const swap = async (t: string, botId: string) => {
      const r = await f.call("post", `/tournaments/${t}/entries`, f.red.captain, { botId, version: 2 });
      const entry = await f.h.db("entries").where({ tournament_id: t, bot_id: botId }).first("version");
      return [r.status < 300 ? "bien" : r.body.error, entry.version];
    };
    /** Un equipo ligero inscrito, con la versión 1 de la pareja fuera de juego y la 2 pesada. */
    const ready = (cap: (light: number) => number, body: (t: string) => Promise<void>) =>
      lighter(f.red.bots, async () => {
        for (const bot_id of pair())
          await f.h.db("bot_loadouts").where({ bot_id, revision: 99 }).update({ modules: heavy[bot_id] });
        const t = await tournament({ teamMassKg: cap(await weigh(f.red.bots[2])) });
        expect((await enter(t, f.red)).status).toBe(201);
        await state("suspended");
        await body(t);
      });

    it("[LIM_CAMBIO] no puede hacer que el equipo se pase, salvo que ya se pasara", async () => {
      let t = "";
      await ready(
        (light) => 4 * light,
        async (id) => {
          t = id;
          expect(await swap(t, pair()[0])).toEqual(["team_over_limits", 1]);
        },
      );
      expect(await swap(t, pair()[0])).toEqual(["bien", 2]); // ahora los cuatro pesan de más
    });

    it("[LIM_CARRERA] dos cambios a la vez: si sólo cabe uno, sólo entra uno", async () => {
      await ready(
        (light) => 3 * light + one.kg,
        async (t) => {
          // Con el torneo cogido, los dos llegan a la vez al mismo punto; al soltarlo siguen.
          // Se filtra por consulta: las dos peticiones son de la misma sesión y también se esperan al renovarla.
          const hold = await f.h.db.transaction();
          await hold("tournaments").where({ id: t }).forUpdate().first("id");
          const both = Promise.all(pair().map((b) => swap(t, b)));
          const waiting = async () =>
            (
              await hold.raw(`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND query ~ 'tournaments|team_entry_consents'`)
            ).rows[0].n;
          try {
            await expect.poll(waiting, { timeout: 10_000 }).toBe(2);
          } finally {
            await hold.commit();
          }
          const results = await both;
          expect(results.map((r) => r[0]).sort()).toEqual(["bien", "team_over_limits"]);
        },
      );
    });
  });

  it("[LIM_ALINEACION_API] un titular más pesado no se guarda; de suplente, sí", async () => {
    const { red } = f;
    await lighter(red.bots.slice(0, 4), async () => {
      const teamMassKg = 4 * (await weigh(red.bots[0]));
      expect(teamMassKg).toBeLessThan(4 * one.kg);
      const t = await tournament({ teamMassKg });
      await f.call("put", `/tournaments/${t}/roster-policy`, f.tokens.organizer, { policy: policyOf(), version: 0 });
      expect((await enter(t, red)).status).toBe(201);
      const roster = { reserves: refs([red.bots[4]]), version: 0 };
      expect((await f.call("put", `/tournaments/${t}/teams/${red.id}/roster`, red.captain, roster)).status).toBe(200);
      const path = `/tournaments/${t}/teams/${red.id}/lineups`;
      const save = (starters: string[], reserves: string[] = []) =>
        f.call("put", `${path}/default`, red.captain, {
          starters: pick(starters),
          reserves: refs(reserves),
          version: 0,
        });
      const heavy = await save([red.bots[4], ...red.bots.slice(1, 4)]);
      expect(heavy.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(heavy.body)).toContain("team_over_limits");
      expect((await save(red.bots.slice(0, 4), [red.bots[4]])).status).toBe(200);
      const view = (await f.call("get", path, red.captain)).body;
      expect(view.limits).toEqual({ botCredits: null, botMassKg: null, teamCredits: null, teamMassKg });
    });
  });

  it("[LIM_BATALLA] si llega a la batalla pasándose, no juega ese equipo; con los dos en regla, se juega", async () => {
    const play = async (light: string[]) => {
      let battleId = "";
      await atTheLimit(async (t) => void ([battleId] = (await f.close(t)).battleIds));
      let played: unknown;
      await lighter(light, async () => void (played = await f.play(battleId)));
      const rows = await f.h.db("participants").where({ battle_id: battleId }).select("bot_id", "outcome");
      const out = rows.filter((p) => p.outcome === "disqualified").map((p) => p.bot_id);
      return { played: played !== undefined, out: out.sort() };
    };
    expect(await play([...f.red.bots, ...f.blue.bots])).toEqual({ played: true, out: [] });
    expect(await play(f.blue.bots)).toEqual({ played: false, out: f.red.bots.slice(0, 4).sort() });
  });
});
