/** v1x:D+E · La formación de una alineación: de quién puede ser, cuándo se fija la copia y en qué bando juega cada uno. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { presetSlots } from "../../../packages/competition/formation.js";
import { lockedFormation } from "../../api/src/services/lineups.js";
import { pick, policyOf, startLineupFixture, type LineupFixture } from "./testing/lineup-fixture.js";

let f: LineupFixture;
beforeAll(async () => {
  f = await startLineupFixture();
}, 180_000);
afterAll(async () => {
  await f?.stop();
});

async function ok(r: ReturnType<LineupFixture["call"]>, status = 200) {
  const res = await r;
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
}
const line = (bots = 4) => ({ name: "Línea", shape: "line", slots: presetSlots("line", bots) });
const create = (body: object, token = f.red.captain) => ok(f.call("post", "/formations", token, body), 201);
const ofTeam = (extra: object = {}) => create({ ...line(), teamId: f.red.id, ...extra });
/** Guarda la alineación por defecto (sin `match`) o la de un enfrentamiento. */
const save = (t: string, formationId: string | null, version: number, match = "default") =>
  f.call("put", `/tournaments/${t}/teams/${f.red.id}/lineups/${match}`, f.red.captain, {
    starters: pick(f.red.bots.slice(0, 4)),
    formationId,
    version,
  });

describe("formación de la alineación", () => {
  it("sólo una del equipo, para cualquier mapa y con sitio para todos", async () => {
    const t = await f.openTournament(policyOf());
    const personal = await create(line());
    const rival = await create({ ...line(), teamId: f.blue.id }, f.blue.captain);
    const answers = [];
    for (const id of [personal.id, rival.id, "00000000-0000-4000-8000-000000000000"]) {
      const r = await save(t, id, 0);
      answers.push([r.status, r.body.error, r.body.message]);
    }
    // Lo ajeno y lo que no existe responden igual.
    expect(answers[0].slice(0, 2)).toEqual([404, "formation_not_found"]);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    const short = await ofTeam(line(3));
    const onMap = await ofTeam({ map: { mapId: "mvp-arena-01", mapVersion: 1 } });
    for (const id of [short.id, onMap.id]) {
      const r = await save(t, id, 0);
      expect([r.status, r.body.error]).toEqual([400, "formation_invalid"]);
    }
    expect(await f.h.db("team_lineups").where({ tournament_id: t })).toEqual([]);
  });

  it("antes del plazo sigue a la formación; después, ni cambiarla ni borrarla le afecta", async () => {
    const t = await f.openTournament(policyOf());
    const g = await ofTeam();
    const path = `/formations/${g.id}`;
    await ok(save(t, g.id, 0));
    const { matchId } = await f.close(t);
    const edit = (version: number, forward: number) => {
      const slots = g.slots.map((s: object) => ({ ...s, forward }));
      return ok(f.call("put", path, f.red.captain, { ...line(), slots, version }));
    };
    await edit(1, 2);
    const view = await ok(f.call("get", `/tournaments/${t}/teams/${f.red.id}/lineups`, f.red.captain));
    expect(view.default.lineup.formation).toEqual({ formationId: g.id, name: "Línea", version: 2 });
    // Pasa el plazo y nadie lo ha escrito todavía: el cambio llega tarde igualmente.
    await f.advance(t, 112);
    expect(await f.h.db("team_lineups").where({ match_id: matchId })).toEqual([]);
    await edit(2, 5);
    await ok(f.call("delete", path, f.red.captain), 204);
    const copy = await lockedFormation(f.h.db, matchId, f.red.id);
    expect(copy).toMatchObject({ formationId: g.id, version: 2 });
    expect(copy!.slots.map((s) => s.forward)).toEqual([2, 2, 2, 2]);
    expect(await lockedFormation(f.h.db, matchId, f.blue.id)).toBeNull();
  });

  it("borrada antes del plazo, se puede seguir guardando con la copia; cambiada a un mapa, también", async () => {
    const t = await f.openTournament(policyOf());
    const g = await ofTeam();
    await ok(save(t, g.id, 0));
    const map = { mapId: "mvp-arena-01", mapVersion: 1 };
    await ok(f.call("put", `/formations/${g.id}`, f.red.captain, { ...line(), map, version: 1 }));
    await ok(f.call("delete", `/formations/${g.id}`, f.red.captain), 204);
    const { matchId } = await f.close(t);
    const body = await ok(save(t, g.id, 0, matchId));
    expect(body.matches[0].lineup.formation).toEqual({ formationId: g.id, name: "Línea", version: 1 });
  });

  it("guardar y cambiar la formación a la vez no se bloquean entre sí", async () => {
    const t = await f.openTournament(policyOf());
    const g = await ofTeam();
    await ok(save(t, g.id, 0));
    for (let v = 1; v <= 6; v++) {
      await Promise.all([
        ok(save(t, g.id, v)),
        ok(f.call("put", `/formations/${g.id}`, f.red.captain, { ...line(), version: v })),
      ]);
      const row = await f.h.db("team_lineups").where({ tournament_id: t }).first("formation");
      expect(row.formation.version).toBe(v + 1);
    }
  });
});

describe("bando de la alineación", () => {
  it("lo decide la política de mapas, no la paridad del juego", async () => {
    const t = await f.openTournament(policyOf(), { games: 2 });
    const config = { schema: 1, policy: "draw", sidePolicy: "fixed", secret: false };
    await ok(f.call("put", `/tournaments/${t}/map-policy`, f.tokens.organizer, { version: 0, config }));
    const { matchId, battleIds } = await f.close(t);
    await f.advance(t, 130);
    const { pairing } = await f.h.db("matches").where({ id: matchId }).first("pairing");
    const home = pairing.home === f.red.id ? f.red : f.blue;
    for (const id of battleIds) {
      const { participants } = await f.play(id);
      expect(new Set(participants.filter((p) => home.bots.includes(p.bot_id)).map((p) => p.team))).toEqual(
        new Set(["A"]),
      );
    }
  });
});
