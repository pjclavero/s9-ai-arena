/**
 * v1x:D · SECRETO de la alineación, vía por vía. Dos equipos con bots públicos (el caso más difícil: su ficha la ve
 * cualquiera) y un enfrentamiento por jugar. Cada prueba lee una vía como rival, espectador sin cuenta, otra persona con
 * cuenta, quien organiza y moderación, con DOS alineaciones secretas distintas y sin ninguna: si la respuesta cambia en un
 * solo byte, la alineación se puede deducir.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pick, policyOf, refs, startLineupFixture, type LineupFixture } from "./testing/lineup-fixture.js";

let f: LineupFixture;
let t: string;
let matchId: string;
let battleId: string;
let own: string;

/** Lo que cambia en cada petición sin depender de la alineación. */
const VOLATILE = /"(correlationId|serverTime|generatedAt|now|checkedAt|uptimeSeconds|at)":("[^"]*"|[\d.]+)/g;

const secrets = () => {
  const { bots } = f.red;
  return [
    { starters: pick([bots[4], bots[5], bots[2], bots[3]]), reserves: refs([bots[0]]) },
    { starters: pick([bots[3], bots[2], bots[1], bots[0]]), reserves: [] },
  ];
};

beforeAll(async () => {
  f = await startLineupFixture();
  t = await f.openTournament(policyOf());
  ({
    matchId,
    battleIds: [battleId],
  } = await f.close(t));
  own = `/tournaments/${t}/teams/${f.red.id}`;
}, 180_000);
afterAll(async () => {
  await f?.stop();
});

async function put(lineup: object) {
  const current = await f.h.db("team_lineups").where({ match_id: matchId, team_id: f.red.id }).first("version");
  const body = { ...lineup, version: current?.version ?? 0 };
  const r = await f.call("put", `${own}/lineups/${matchId}`, f.red.captain, body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

const viewers = () => ({
  rival: f.blue.captain,
  espectador: null,
  "otra persona": f.tokens.user,
  organización: f.tokens.organizer,
  moderación: f.tokens.moderator,
});

async function snapshot(paths: string[], tokens: Record<string, string | null>) {
  const out: Record<string, string> = {};
  for (const [who, token] of Object.entries(tokens))
    for (const path of paths) {
      const r = await f.call("get", path, token);
      const headers = [r.headers.etag, r.headers["cache-control"], r.headers["content-length"]];
      const text = (r.text ?? "").replace(VOLATILE, '"$1":0');
      // El tamaño también habla, salvo el de los campos que ya se han igualado.
      out[`${who} ${path}`] = `${r.status} ${text === r.text ? headers.join("|") : ""} ${text}`;
    }
  return out;
}

/** Con dos alineaciones distintas y sin ninguna, `paths` contestan exactamente igual. */
async function sameForEverySecret(paths: string[], tokens: Record<string, string | null> = viewers()) {
  const [one, two] = secrets();
  await put(one);
  const a = await snapshot(paths, tokens);
  await put(two);
  const b = await snapshot(paths, tokens);
  const mine = (await f.call("get", `${own}/lineups`, f.red.captain)).body.matches;
  const { version } = mine.find((m: { matchId: string }) => m.matchId === matchId).lineup;
  expect((await f.call("delete", `${own}/lineups/${matchId}?version=${version}`, f.red.captain)).status).toBe(200);
  const none = await snapshot(paths, tokens);
  expect(b).toEqual(a);
  expect(none).toEqual(a);
  return a;
}

describe("la alineación no se deduce antes de tiempo", () => {
  it("control: la comparación ve la diferencia en la pantalla del propio equipo", async () => {
    await expect(sameForEverySecret([`${own}/lineups`], { propio: f.red.captain })).rejects.toThrow();
  });

  it("API: torneo, cuadro, batalla y las rutas propias de alineaciones", async () => {
    const seen = await sameForEverySecret([
      `/tournaments/${t}`,
      `/tournaments/${t}/matches`,
      `/tournaments/${t}/battles`,
      `/tournaments/${t}/team-standings`,
      `/tournaments/${t}/roster-policy`,
      `/tournaments/${t}/matches/${matchId}/lineups`,
      `/battles`,
      `/battles/${battleId}`,
      `${own}/lineups`,
      `/teams/${f.red.id}/lineup-presets`,
      `/tournaments/${t}/team-consents?teamId=${f.red.id}`,
      ...f.red.bots.map((id) => `/bots/${id}`),
    ]);
    for (const [where, text] of Object.entries(seen))
      if (where.endsWith("/lineups") && where.includes("/teams/"))
        expect(text, where).toMatch(where.startsWith("espectador") ? /^401 / : /^404 .*lineup_not_visible/);
  });

  it("caché: ninguna respuesta de alineaciones se puede guardar, tampoco un error", async () => {
    for (const path of [
      `/tournaments/${t}/matches/${matchId}/lineups`,
      `${own}/lineups`,
      `/tournaments/${t}/roster-policy`,
    ])
      for (const token of [f.red.captain, f.blue.captain, null]) {
        const r = await f.call("get", path, token);
        // El 401 sale antes de mirar nada: no depende de la alineación.
        if (r.status !== 401) expect(r.headers["cache-control"], path).toBe("private, no-store");
      }
  });

  it("eventos: la cola no lleva la alineación y el directo no admite la batalla sin empezar", async () => {
    await put(secrets()[0]);
    const jobs = await f.h.db("jobs").select("kind", "payload", "last_error", "dedupe_key");
    for (const id of f.red.bots) expect(JSON.stringify(jobs)).not.toContain(id);
    const tickets = Object.values(viewers()).map((token) =>
      f.call("post", `/battles/${battleId}/spectate-ticket`, token, {}),
    );
    for (const r of await Promise.all(tickets)) for (const id of f.red.bots) expect(r.text).not.toContain(id);
  });

  it("exportaciones y auditoría de la batalla", async () => {
    await sameForEverySecret([
      `/battles/${battleId}/audit`,
      `/battles/${battleId}/stats`,
      `/replays/${battleId}/export`,
      `/replays/${battleId}/verify`,
    ]);
  });

  it("visor: replay, índice y listas públicas", async () => {
    await sameForEverySecret([
      `/replays`,
      `/replays/${battleId}`,
      `/replays/${battleId}/index`,
      `/replays/${battleId}/segment?from=0&to=10`,
      `/public/replays`,
      `/public/replays/${battleId}`,
      `/public/battles/live`,
      `/public/battles/${battleId}`,
    ]);
  });

  it("emisión: destinos y estado, también para quien administra la emisión", async () => {
    await sameForEverySecret([`/admin/streaming`, `/admin/streaming/destinations`, `/admin/streaming/audit`], {
      ...viewers(),
      administración: f.tokens.admin,
    });
  });

  it("errores: el rival recibe lo mismo haya o no alineación, y nunca un nombre", async () => {
    const { blue, red } = f;
    const attempts = async () => {
      const mine = `/tournaments/${t}/teams/${blue.id}/lineups/${matchId}`;
      const body = { starters: pick(red.bots.slice(0, 4)), version: 0 };
      const out = [
        await f.call("put", mine, blue.captain, body),
        await f.call("put", `${own}/lineups/${matchId}`, blue.captain, body),
        await f.call("put", `${own}/lineups/default`, blue.captain, body),
        await f.call("delete", `${own}/lineups/${matchId}?version=1`, blue.captain),
        await f.call("put", `${own}/roster`, blue.captain, { reserves: [], version: 1 }),
        await f.call("post", `${own}/roster/${red.bots[0]}/versions`, blue.captain, { version: 1 }),
      ];
      return out.map((r) => `${r.status} ${r.text.replace(VOLATILE, "")}`);
    };
    const [one, two] = secrets();
    await put(one);
    const a = await attempts();
    await put(two);
    expect(await attempts()).toEqual(a);
    for (const text of a.slice(1)) expect(text).toMatch(/^404 .*lineup_not_visible/);
    expect(a.join()).not.toMatch(/rojo-\d/);
  });

  it("recuentos: inscritos, batallas, cola y portada de administración", async () => {
    await sameForEverySecret([`/tournaments`, `/tournaments/${t}`, `/battles?tournamentId=${t}`, `/standings`]);
    const count = async () => (await f.h.db("participants").where({ battle_id: battleId }).count("* as n"))[0].n;
    await put(secrets()[0]);
    expect(Number(await count())).toBe(0);
  });

  it("mi propia pantalla no delata si el rival ha tocado su alineación, ni cuántas veces", async () => {
    const mine = `/tournaments/${t}/teams/${f.blue.id}/lineups`;
    const presets = `/teams/${f.blue.id}/lineup-presets`;
    const view = async () => {
      const [a, b] = [await f.call("get", mine, f.blue.captain), await f.call("get", presets, f.blue.captain)];
      return `${a.text}${b.text}`.replace(VOLATILE, "");
    };
    const save = async () => {
      const version = (await f.call("get", mine, f.blue.captain)).body.default.lineup?.version ?? 0;
      const body = { starters: pick(f.blue.bots.slice(0, 4)), reserves: [], version };
      const r = await f.call("put", `${mine}/default`, f.blue.captain, body);
      expect(r.status).toBe(200);
      return r.body.history.map((h: { id: string }) => Number(h.id));
    };
    const [first] = await save();
    const before = await view();
    for (const s of [...secrets(), ...secrets()]) await put(s);
    const names = { name: "secreta", starters: f.red.bots.slice(0, 4) };
    expect((await f.call("put", `/teams/${f.red.id}/lineup-presets`, f.red.captain, names)).status).toBe(200);
    expect(await view()).toBe(before);
    // Y el rastro propio que viene DESPUÉS tampoco da un salto.
    expect((await save())[0]).toBe(first + 1);
  });

  it("auditoría visible: ni quién ni cuándo se preparó una alineación", async () => {
    const log = async () =>
      JSON.stringify(await f.h.db("audit_log").orderBy("id").select("action", "target", "detail"));
    const before = await log();
    for (const s of secrets()) await put(s);
    const body = { starters: pick(f.red.bots.slice(1, 5)), reserves: [], version: 0 };
    expect((await f.call("put", `${own}/lineups/default`, f.red.captain, body)).status).toBe(200);
    expect(await log()).toBe(before);
  });

  it("con revelado al bloquear: nada antes del plazo y los dos bandos a la vez después, sin suplentes", async () => {
    const t2 = await f.openTournament(policyOf({ reveal: "at_lock" }));
    const m = (await f.close(t2)).matchId;
    const read = async (token: string | null) =>
      (await f.call("get", `/tournaments/${t2}/matches/${m}/lineups`, token)).body;
    await f.call("put", `/tournaments/${t2}/teams/${f.red.id}/lineups/${m}`, f.red.captain, {
      ...secrets()[0],
      version: 0,
    });
    expect(await read(f.blue.captain)).toMatchObject({ revealed: false, teams: [] });
    await f.advance(t2, 112);
    const seen = await read(null);
    expect(seen.revealed).toBe(true);
    expect(seen.teams).toHaveLength(2);
    expect(seen.teams.every((x: { starters: unknown[] }) => x.starters.length === 4)).toBe(true);
    expect(seen.teams.find((x: { teamId: string }) => x.teamId === f.red.id).starters[0].botId).toBe(f.red.bots[4]);
    // El suplente que no juega sigue sin salir: la ficha de la batalla tampoco tiene a nadie todavía.
    expect(JSON.stringify(seen)).not.toContain(f.red.bots[0]);
  });

  it("un bot privado sigue siendo «Bot privado» para quien no puede verlo", async () => {
    const t3 = await f.openTournament(policyOf({ reveal: "at_lock" }));
    const m = (await f.close(t3)).matchId;
    const bot = f.red.bots[0];
    await f.h.db("bots").where({ id: bot }).update({ visibility: "private" });
    await f.advance(t3, 112);
    const r = await f.call("get", `/tournaments/${t3}/matches/${m}/lineups`, f.blue.captain);
    expect(r.body.revealed).toBe(true);
    expect(r.text).not.toContain(bot);
    expect(r.text).toContain("Bot privado");
    await f.h.db("bots").where({ id: bot }).update({ visibility: "public" });
  });
});
