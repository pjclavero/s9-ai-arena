/**
 * v1x:E · Migración 043_deployment contra PostgreSQL REAL:
 *  [MIG043_APLICADA]     restricciones: dueño único de una formación, una decisión por juego, y mapa vacío sólo sin empezar;
 *  [MIG043_DATOS_V1]     sobre batallas ya jugadas: nada cambia y el código anterior sigue pudiendo insertar las suyas;
 *  [MIG043_VUELTA_ATRAS] las secretas recuperan su mapa; si alguna no puede, o el bando no es el de la paridad, no se
 *                        deshace nada. Las anuladas no lo impiden.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { migrateNamed, NAMED_ROLLBACK_ALLOWED, rollbackNamed } from "./migrations.js";

const NAME = "043_deployment";
let h: TestDbHandle;
let user: string;
let team: string;
let tournament: string;
let match: string;

const code = (q: PromiseLike<unknown>) =>
  Promise.resolve(q).then(
    () => "admitido",
    (e: { code?: string }) => e.code,
  );
const battle = (extra: Record<string, unknown> = {}) =>
  h
    .db("battles")
    .insert({
      tournament_id: tournament,
      match_id: match,
      mode: "deathmatch",
      map_id: "arena",
      map_version: 1,
      ...extra,
    })
    .returning("*");
const secret = { map_id: null, map_version: null };
const decide = (gameIndex: number, mapId: string) =>
  h.db("map_decisions").insert({
    match_id: match,
    game_index: gameIndex,
    decision: JSON.stringify({ mapId, mapVersion: 1 }),
  });

beforeAll(async () => {
  h = await startTestDb();
  await h.db("maps").insert({ id: "arena", name: "Arena" });
  await h.db("map_versions").insert({ map_id: "arena", version: 1, state: "published", content: "{}" });
  await h.db("rulesets").insert({ id: "r", name: "r", budget_credits: 1000 });
}, 120_000);
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  for (const t of ["battles", "tournaments", "teams", "users"]) await h.db(t).delete();
  [{ id: user }] = await h
    .db("users")
    .insert({ email: "e@example.test", password_hash: "x", display_name: "E" })
    .returning("id");
  [{ id: team }] = await h.db("teams").insert({ name: "Equipo", captain_id: user }).returning("id");
  [{ id: tournament }] = await h
    .db("tournaments")
    .insert({ name: "T", format: "round_robin", mode: "deathmatch", ruleset_id: "r", state: "running" })
    .returning("id");
  [{ id: match }] = await h.db("matches").insert({ tournament_id: tournament, round: 1 }).returning("id");
});

describe("migración 043_deployment", () => {
  it("[MIG043_APLICADA] una formación es de una persona o de un equipo", async () => {
    const f = (extra: object) => code(h.db("formations").insert({ name: "F", shape: "line", slots: "[]", ...extra }));
    expect(await f({ owner_id: user })).toBe("admitido");
    expect(await f({ team_id: team })).toBe("admitido");
    expect(await f({})).toBe("23514");
    expect(await f({ owner_id: user, team_id: team })).toBe("23514");
    expect(await f({ owner_id: user, name: "" })).toBe("23514");
    await h.db("teams").where({ id: team }).delete();
    expect(await h.db("formations").select("team_id")).toEqual([{ team_id: null }]);
  });

  it("[MIG043_APLICADA] sin mapa sólo puede estar una batalla que no ha empezado", async () => {
    const [b] = await battle(secret);
    expect(await code(battle({ ...secret, map_version: 1 }))).toBe("23514");
    expect(await code(battle({ ...secret, status: "running" }))).toBe("23514");
    expect(await code(h.db("battles").where({ id: b.id }).update({ status: "finished" }))).toBe("23514");
    expect(await code(h.db("battles").where({ id: b.id }).update({ status: "failed" }))).toBe("admitido");
    expect(await code(battle({ home_team: "C" }))).toBe("23514");
    expect(await code(decide(1, "arena"))).toBe("admitido");
    expect(await code(decide(1, "arena"))).toBe("23505");
  });

  it("[MIG043_DATOS_V1] las batallas jugadas siguen igual y se puede ir y volver sin perder ninguna", async () => {
    await rollbackNamed(h.db, NAME);
    const [old] = await battle({ status: "finished", result: JSON.stringify({ winner: "A" }) });
    await migrateNamed(h.db, NAME);
    expect(await h.db("battles").where({ id: old.id }).first()).toEqual({ ...old, home_team: null });
    expect(await h.db("tournament_map_policies").select("*")).toEqual([]);
  });

  it("[MIG043_VUELTA_ATRAS] las secretas recuperan su mapa", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    const [b] = await battle(secret);
    await decide(1, "arena");
    await rollbackNamed(h.db, NAME);
    try {
      expect(await h.db("battles").where({ id: b.id }).first()).toMatchObject({ map_id: "arena", map_version: 1 });
      expect(await h.db.schema.hasTable("map_decisions")).toBe(false);
      expect(await code(battle(secret))).toBe("23502");
    } finally {
      await migrateNamed(h.db, NAME);
    }
  });

  it("[MIG043_VUELTA_ATRAS] con un mapa generado que aún no existe se niega y no toca nada", async () => {
    const [b] = await battle(secret);
    await decide(1, "gen-todavia-no");
    await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(/mapa generado secreto sin empezar/);
    expect(await h.db("battles").where({ id: b.id }).first()).toMatchObject(secret);
    expect(await h.db("map_decisions").select("game_index")).toEqual([{ game_index: 1 }]);
    // Agotada por un fallo técnico, aún se puede reencolar: le sigue haciendo falta su mapa.
    await h.db("battles").where({ id: b.id }).update({ status: "failed", failure_kind: "infrastructure" });
    await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(/mapa generado secreto sin empezar/);
  });

  it("[MIG043_VUELTA_ATRAS] una batalla secreta que ya no se jugará no la impide", async () => {
    const [cancelled] = await battle({ ...secret, status: "failed", failure_kind: "cancelled" });
    await decide(1, "gen-nunca");
    const [{ id: closed }] = await h
      .db("matches")
      .insert({ tournament_id: tournament, round: 2, state: "failed" })
      .returning("id");
    const [dead] = await battle({ ...secret, match_id: closed, status: "failed", failure_kind: "infrastructure" });
    await rollbackNamed(h.db, NAME);
    try {
      for (const b of [cancelled, dead])
        expect(await h.db("battles").where({ id: b.id }).first()).toMatchObject({
          map_id: "arena",
          status: "failed",
          failure_kind: b.failure_kind,
        });
    } finally {
      await migrateNamed(h.db, NAME);
    }
  });

  it("[MIG043_VUELTA_ATRAS] con un bando distinto del de la paridad se niega y no toca nada", async () => {
    const odd = await battle({ game_index: 1, home_team: "A" });
    const even = await battle({ game_index: 2, home_team: "A", status: "finished" });
    await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(/reparto de bandos/);
    expect(await h.db("battles").where({ id: even[0].id }).first()).toMatchObject({ home_team: "A" });
    await h.db("battles").where({ id: even[0].id }).update({ home_team: "B" });
    await rollbackNamed(h.db, NAME);
    await migrateNamed(h.db, NAME);
    expect(await h.db("battles").whereIn("id", [odd[0].id, even[0].id])).toHaveLength(2);
  });
});
