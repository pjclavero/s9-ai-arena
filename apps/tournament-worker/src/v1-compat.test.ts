/**
 * Equipo G · La V1 no cambia (docs/testing/v1x-aceptacion.md). Sobre la instalación ficticia de `v1-installation.ts`:
 *  [V1_MIGRAR]   migrar y volver atrás deja idéntica cada fila y cada columna de la V1;
 *  [V1_FOTO]     la foto se pone roja con los defectos que tiene que detectar (calibración permanente);
 *  [V1_ELO]      recalcular con el código actual da el mismo Elo, historial y clasificación, también con trabajos repetidos;
 *  [V1_API]      cada papel ve exactamente lo mismo que en la V1 (se admiten campos nuevos, no valores distintos);
 *  [V1_ROLES]    ninguna operación de la V1 desaparece ni cambia de rol mínimo;
 *  [V1_ANULADA]  la única tabla de torneo que cambia es la que tiene una batalla anulada, y sólo en eso;
 *  [V1_PERMISOS] quien no podía tocar un torneo ajeno sigue sin poder.
 *
 * `v1-installation.expected.json` se calculó con el código de la V1 desplegada. NO se regenera para que pase una prueba.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Express } from "express";
import type { Knex } from "knex";
import request from "supertest";
import { createApp } from "../../api/src/app.js";
import { MIGRATIONS, migrateToLatest, rollbackLast } from "../../api/src/db/migrations.js";
import { loadContract } from "../../api/src/openapi.js";
import { FakeBotManager } from "../../api/src/services/bot-manager.js";
import { clearStandingsCache } from "../../api/src/services/standings.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import {
  installV1,
  migrateToV1,
  V1_BOTS,
  V1_EXPECTED,
  V1_LAST_MIGRATION,
  V1_TEAMS,
  V1_TOURNAMENTS,
  V1_USERS,
  v1Derived,
  v1Email,
  v1Photo,
  type V1Photo,
  type V1User,
} from "../../api/src/testing/v1-installation.js";
import { leagueTable } from "./results.js";
import { backfillTeamStandings, handleUpdateStandings, revertOfficialBattle } from "./standings.js";

const LATER = MIGRATIONS.slice(MIGRATIONS.findIndex((m) => m.name === V1_LAST_MIGRATION) + 1);

describe("V1 · migrar no cambia nada", () => {
  let h: TestDbHandle;
  let before: V1Photo;
  let app: Express;
  const tokens = {} as Record<V1User, string>;

  beforeAll(async () => {
    h = await startTestDb({ migrate: false });
    await migrateToV1(h.db);
    await installV1(h.db);
    before = await v1Photo(h.db);
    await migrateToLatest(h.db);
  }, 180_000);
  afterAll(async () => {
    await h.stop();
  });

  it("[V1_MIGRAR] tras migrar, la foto es idéntica", async () => {
    expect(before.tournaments).toHaveLength(Object.keys(V1_TOURNAMENTS).length);
    expect(before.rating_events.length).toBeGreaterThan(40);
    expect(await v1Photo(h.db)).toEqual(before);
  });

  it("[V1_MIGRAR] los datos de la V1 también entran en el esquema nuevo (todo lo añadido es opcional)", async () => {
    const fresh = await startTestDb();
    try {
      await installV1(fresh.db);
      expect(await v1Photo(fresh.db)).toEqual(before);
    } finally {
      await fresh.stop();
    }
  });

  it("[V1_ANULADA] la tabla de «liga-en-juego»: con la anulada en la V1 y sin ella en el producto integrado", async () => {
    // Calculado A MANO desde `v1-installation.ts`; la cuenta está en docs/testing/v1x-aceptacion.md.
    const row = (bot: string, seed: number, n: [number, number, number, number, number]) => ({
      id: V1_BOTS[bot],
      seed,
      points: n[0],
      wins: n[1],
      losses: n[2],
      draws: 0,
      scoreDiff: n[3],
      byes: 0,
      technical: n[4],
    });
    const s1 = row("s1", 1, [3, 1, 0, 1, 1]);
    const v1 = [s1, row("s4", 3, [3, 1, 0, 1, 2]), row("s2", 2, [0, 0, 2, -2, 1])];
    const withoutReverted = [s1, row("s4", 3, [0, 0, 0, 0, 3]), row("s2", 2, [0, 0, 1, -1, 2])];
    // SEGUNDA excepción aprobada. El producto integrado (temporadas Y reglas de torneo) tiene que excluirla; cualquier
    // otra rama, dar la tabla de la V1. Lo decide el esquema, no el resultado: nunca valen los dos.
    const integrated = (await h.db.schema.hasTable("seasons")) && (await h.db.schema.hasTable("tournament_rules"));
    expect(await leagueTable(h.db, V1_TOURNAMENTS["liga-en-juego"]!, false)).toEqual(integrated ? withoutReverted : v1);
  });

  /** La 039 exige que la temporada de un torneo exista: sin registrarla antes, fallaría el UPDATE y no la foto. */
  const registerSeason2 = `DO $$ BEGIN
    IF to_regclass('seasons') IS NOT NULL THEN
      INSERT INTO seasons (id, name, kind, state, starts_at) VALUES ('season-2', 'season-2', 'test', 'active', now());
    END IF;
  END $$`;
  /** Defectos que una migración podría colar. Cada uno se deshace al terminar. */
  const open = V1_TOURNAMENTS["abierto-1"];
  const defects: [string, string][] = [
    [
      "reclasifica un torneo jugado",
      `${registerSeason2}; UPDATE tournaments SET season_id = 'season-2' WHERE state = 'finished'`,
    ],
    ["cancela un torneo abierto", `UPDATE tournaments SET state = 'cancelled' WHERE id = '${open}'`],
    ["borra un apunte del historial", `DELETE FROM rating_events WHERE id = (SELECT min(id) FROM rating_events)`],
    ["mueve un Elo una milésima", `UPDATE ratings SET rating = rating + 0.001 WHERE bot_id = '${V1_BOTS.s1}'`],
    ["vacía la clasificación", `DELETE FROM standings`],
    ["quita una columna", `ALTER TABLE entries DROP COLUMN team_id`],
  ];
  for (const [name, sql] of defects) {
    it(`[V1_FOTO] detecta una migración que ${name}`, async () => {
      const undo = new Error("deshacer");
      const seen = await h.db
        .transaction(async (trx) => {
          await trx.raw(sql);
          const same = await v1Photo(trx).then(
            (p) => JSON.stringify(p) === JSON.stringify(before),
            () => false,
          );
          throw Object.assign(undo, { same });
        })
        .catch((e) => e);
      expect(seen).toBe(undo);
      expect(seen.same).toBe(false);
    });
  }

  it("[V1_FOTO] añadir columnas y tablas no la cambia", async () => {
    await h.db
      .transaction(async (trx) => {
        await trx.raw(
          `ALTER TABLE tournaments ADD COLUMN g_nueva text NOT NULL DEFAULT 'x'; CREATE TABLE g_tabla (id int)`,
        );
        expect(await v1Photo(trx)).toEqual(before);
        throw new Error("deshacer");
      })
      .catch((e: Error) => expect(e.message).toBe("deshacer"));
  });

  describe("API", () => {
    beforeAll(async () => {
      clearStandingsCache();
      app = createApp({
        db: h.db,
        botManager: new FakeBotManager(h.db),
        anonQuota: { max: 10_000, windowMs: 3600_000 },
      });
      for (const u of Object.keys(V1_USERS) as V1User[]) tokens[u] = await tokenFor(h.db, v1Email(u));
    });

    it("[V1_API] cada papel ve lo mismo que en la V1", async () => {
      expect(V1_EXPECTED.api.length).toBeGreaterThan(50);
      const seasons = await h.db.schema.hasTable("seasons");
      let exceptions = 0;
      for (const row of V1_EXPECTED.api) {
        const { as, path } = row;
        let { status, body } = row;
        // Primera excepción aprobada (docs/testing/v1x-aceptacion.md): con temporadas registradas, una que no existe da 404.
        if (seasons && as === "anónimo" && path === "/standings?seasonId=season-9") {
          expect({ status, body }).toEqual({ status: 200, body: [] });
          [status, body] = [404, { error: "season_not_found" }];
          exceptions++;
        }
        const r = request(app).get(path);
        const res = await (as === "anónimo" ? r : r.set("Authorization", `Bearer ${tokens[as as V1User]}`));
        expect(res.status, `${as} ${path}`).toBe(status);
        // Un objeto admite campos nuevos; una lista, ni un elemento más ni menos.
        if (Array.isArray(body)) expect(res.body, `${as} ${path}`).toHaveLength(body.length);
        expect({ body: res.body }, `${as} ${path}`).toMatchObject({ body });
      }
      expect(exceptions).toBe(seasons ? 1 : 0);
    });

    it("[V1_ROLES] ninguna operación de la V1 desaparece ni cambia de rol", () => {
      const now = loadContract().byOperationId;
      const ops = Object.entries(V1_EXPECTED.operations);
      expect(ops.length).toBeGreaterThan(150);
      const current = Object.fromEntries(
        ops.map(([op]) => {
          const o = now.get(op);
          return [op, o ? `${o.method} ${o.path} ${o.minRole}${o.reauth ? " reauth" : ""}` : "no existe"];
        }),
      );
      expect(current).toEqual(V1_EXPECTED.operations);
    });

    it("[V1_PERMISOS] un torneo ajeno no se toca y un bot ajeno no se inscribe", async () => {
      const t = `/tournaments/${open}`;
      const create = { name: "x", format: "round_robin", mode: "deathmatch", rulesetId: "v1-reglas" };
      const member = [{ botId: V1_BOTS.rojo1, version: 1 }];
      const cases: [V1User | null, string, object, number][] = [
        [null, "/tournaments", create, 401],
        ["mira", "/tournaments", create, 403],
        ["rojo", "/tournaments", create, 403],
        [null, `${t}/actions/close-entries`, {}, 401],
        ["rojo", `${t}/actions/close-entries`, {}, 403],
        ["otra_organiza", `${t}/actions/close-entries`, {}, 403],
        ["rojo", `${t}/actions/cancel`, {}, 403],
        ["otra_organiza", `${t}/actions/cancel`, {}, 403],
        ["bea", `${t}/entries`, { botId: V1_BOTS.s1, version: 1 }, 403],
        ["bea", `${t}/entries`, { botId: V1_BOTS.s5, version: 1 }, 404],
        [
          "azul",
          `/tournaments/${V1_TOURNAMENTS["abierto-3"]}/team-entries`,
          { teamId: V1_TEAMS.rojo, members: member },
          403,
        ],
      ];
      for (const [who, path, body, status] of cases) {
        const r = request(app).post(path).send(body);
        const res = await (who ? r.set("Authorization", `Bearer ${tokens[who]}`) : r);
        expect(res.status, `${who ?? "anónimo"} POST ${path}: ${JSON.stringify(res.body)}`).toBe(status);
      }
    });

    it("[V1_MIGRAR] consultar y arrancar el worker tampoco cambia nada", async () => {
      await backfillTeamStandings(h.db);
      expect(await v1Derived(h.db)).toEqual({
        rating_events: V1_EXPECTED.rating_events,
        ratings: V1_EXPECTED.ratings,
        standings: V1_EXPECTED.standings,
      });
      const { standings: _recalculated, ...rest } = await v1Photo(h.db);
      const { standings: _previous, ...original } = before;
      expect(rest).toEqual(original);
    });
  });

  it("[V1_MIGRAR] volver atrás y repetir conserva todo", async () => {
    // `standings` ya se ha reescrito arriba (cambia la hora): la referencia es la foto de ahora.
    const now = await v1Photo(h.db);
    for (const _ of LATER) await rollbackLast(h.db);
    const last = await h.db("knex_migrations").orderBy("id", "desc").first();
    expect(last.name).toBe(V1_LAST_MIGRATION);
    expect(await v1Photo(h.db)).toEqual(now);
    await migrateToLatest(h.db);
    expect(await v1Photo(h.db)).toEqual(now);
  });
});

describe("V1 · el Elo y la clasificación salen igual", () => {
  let h: TestDbHandle;
  let db: Knex;
  beforeAll(async () => {
    h = await startTestDb();
    db = h.db;
  }, 180_000);
  afterAll(async () => {
    await h.stop();
  });

  it("[V1_ELO] batalla a batalla, con cada trabajo entregado dos veces a la vez", async () => {
    const { official } = await installV1(db, { derived: false });
    expect(await db("ratings")).toEqual([]);
    await db("battles").update({ reverted_at: null });
    const worker = await h.as("s9_worker");
    for (const b of official) {
      const job = { payload: { tournamentId: b.tournamentId, battleId: b.id } } as never;
      await Promise.all([1, 2].map(() => handleUpdateStandings(job, { db: worker } as never)));
      if (b.reverted) expect(await revertOfficialBattle(db, b.id)).toBe("reverted");
    }
    const now = await v1Derived(db);
    expect(now.rating_events).toEqual(V1_EXPECTED.rating_events);
    expect(now.ratings).toEqual(V1_EXPECTED.ratings);
    expect(now.standings).toEqual(V1_EXPECTED.standings);
  });

  it("[V1_ELO] los valores esperados cumplen la fórmula de la V1 (comprobación a mano)", () => {
    const [first] = V1_EXPECTED.rating_events;
    // Dos bots a 1000 con K 24: quien gana suma 12.
    expect([first!.k, first!.rating_before, Math.abs(first!.delta)]).toEqual([24, 1000, 12]);
    // Suma cero: la media de cada modo sigue en 1000.
    for (const mode of ["deathmatch", "team_deathmatch"]) {
      const rows = V1_EXPECTED.ratings.filter((r) => r.mode === mode);
      expect(rows.reduce((s, r) => s + r.rating, 0) / rows.length).toBeCloseTo(1000, 4);
    }
    // El límite técnico no apunta nada, la anulada queda apuntada y revertida, y s1 puntúa con sus dos versiones.
    expect(V1_EXPECTED.rating_events.filter((e) => e.reverted)).toHaveLength(2);
    const s1 = V1_EXPECTED.rating_events.filter((e) => e.bot_id === V1_BOTS.s1);
    expect([...new Set(s1.map((e) => e.bot_version))]).toEqual([1, 2]);
  });
});
