/**
 * MB-201 · Memoria alrededor de una batalla, con PostgreSQL REAL y con el rol del worker (s9_worker): fijar, aprender,
 * repetir, aislar, acabar dos a la vez, cuotas, interrupción y disco lleno.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/connection.js";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { parsePolicy, welcomeMemory } from "../../../../packages/competition/memory.js";
import type { MemoryPolicy } from "../../../../packages/competition/contracts.js";
import {
  commitBattleMemory,
  freezePracticeMemory,
  insertSnapshot,
  pinBattleMemory,
  unpackJson,
  type BotMemoryOutput,
} from "./memory-battles.js";
import { checkData } from "../../../../packages/competition/memory.js";

let h: TestDbHandle;
let worker: Db;
let api: Db;
const U = { ana: "", beto: "", cris: "" };
const T = { rojo: "", azul: "" };
/** ana: a1 y a2 en rojo; cris: c1 en rojo; beto: b1 en azul. */
const B = { a1: "", a2: "", c1: "", b1: "" };
const env = { engineVersion: "0.5.0", rulesHash: "r", mapChecksum: "m", seed: "s" };

beforeAll(async () => {
  h = await startTestDb();
  worker = await h.as("s9_worker");
  api = await h.as("s9_api");
  const one = async (t: string, row: object) => (await h.db(t).insert(row).returning("id"))[0].id as string;
  for (const k of ["ana", "beto", "cris"] as const) {
    U[k] = await one("users", { email: `${k}@example.test`, password_hash: "x", display_name: k });
  }
  T.rojo = await one("teams", { name: "Rojo", captain_id: U.ana });
  T.azul = await one("teams", { name: "Azul", captain_id: U.beto });
  await h.db("rulesets").insert({ id: "r", name: "R", budget_credits: 1000 }).onConflict("id").ignore();
  await h.db("maps").insert({ id: "m", name: "M" });
  await h.db("map_versions").insert({ map_id: "m", version: 1, content: "{}" });
  await h.db("catalog_versions").insert({ catalog_version: "c", module_count: 0 });
  for (const [k, owner_id, team_id] of [
    ["a1", U.ana, T.rojo],
    ["a2", U.ana, T.rojo],
    ["c1", U.cris, T.rojo],
    ["b1", U.beto, T.azul],
  ] as const) {
    B[k] = await one("bots", { name: k, owner_id, team_id });
    await h.db("bot_loadouts").insert({ bot_id: B[k], revision: 1, catalog_version: "c", chassis: "x", modules: "[]" });
    for (const version of [1, 2]) {
      await h.db("bot_versions").insert({ bot_id: B[k], version, runtime: "python", loadout_revision: 1 });
    }
  }
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

let tournament: string;
const newTournament = async (policy: Partial<MemoryPolicy> | null, format = "teams") => {
  const [{ id }] = await h
    .db("tournaments")
    .insert({ name: "T", format, mode: "team_deathmatch", ruleset_id: "r", state: "running" })
    .returning("id");
  if (policy) {
    await h.db("memory_tournament_policies").insert({
      tournament_id: id,
      policy: JSON.stringify(parsePolicy({ enabled: true, ...policy })),
    });
  }
  return id as string;
};
beforeEach(async () => {
  await h.db("memory_spaces").delete();
  await h.db("memory_journal").delete();
  await h.db("memory_settings").update({ practice: JSON.stringify(parsePolicy({})), account_max_bytes: 33554432 });
  tournament = await newTournament({});
});

type Side = [string, number?][];
let clock = Date.parse("2027-01-01T00:00:00Z");
async function battle(red: Side, blue: Side, tournamentId: string | null = tournament): Promise<string> {
  const [{ id }] = await h
    .db("battles")
    .insert({
      tournament_id: tournamentId,
      status: "scheduled",
      official: tournamentId !== null,
      mode: "team_deathmatch",
      map_id: "m",
      map_version: 1,
      created_at: new Date((clock += 1000)),
    })
    .returning("id");
  await h
    .db("participants")
    .insert(
      [
        ...red.map(([b, v = 1]) => ({ bot_id: b, version: v, team: "A" })),
        ...blue.map(([b, v = 1]) => ({ bot_id: b, version: v, team: "B" })),
      ].map((p) => ({ battle_id: id, ...p })),
    );
  return id;
}
const pin = async (id: string) =>
  pinBattleMemory(
    worker,
    await h.db("battles").where({ id }).first(),
    await h.db("participants").where({ battle_id: id }),
  );
const out = (w: object | object[], memorySchema = "v1"): BotMemoryOutput => ({
  memorySchema,
  writes: Array.isArray(w) ? w : [w],
});
async function finish(
  id: string,
  outputs: Record<string, BotMemoryOutput>,
  o: { counts?: boolean; disqualified?: string[] } = {},
) {
  const { created_at } = await h.db("battles").where({ id }).first();
  await worker.transaction((trx) =>
    commitBattleMemory(trx, {
      battleId: id,
      battleCreatedAt: created_at,
      counts: o.counts ?? true,
      disqualified: new Set(o.disqualified),
      outputs,
      environment: env,
    }),
  );
}
async function memoryOf(subject: string, context = `official:${tournament}`) {
  const s = await h.db("memory_spaces").where({ subject_id: subject, context }).first();
  const rows = s ? await h.db("memory_snapshots").where({ space_id: s.id }).orderBy("n") : [];
  return rows.map((r) => unpackJson(r.data));
}
const journal = async (id: string) =>
  Object.fromEntries(
    (await h.db("memory_journal").where({ battle_id: id })).map((r) => [
      r.bot_id,
      r.team === null ? r.individual : `${r.individual}/${r.team}`,
    ]),
  );

describe("apagada", () => {
  it("sin política, con ella apagada o fuera de una batalla oficial no se escribe ni se entrega nada", async () => {
    for (const t of [await newTournament(null), await newTournament({ enabled: false }), null]) {
      const id = await battle([[B.a1]], [[B.b1]], t);
      await api.transaction((trx) => freezePracticeMemory(trx, id, U.ana));
      expect(await pin(id)).toBeNull();
      await finish(id, { [B.a1]: out({ individual: { set: { x: 1 } } }) });
    }
    expect(await h.db("memory_battles").select()).toEqual([]);
    expect(await h.db("memory_spaces").select()).toEqual([]);
    expect(await h.db("memory_journal").select()).toEqual([]);
  });
});

describe("aprender", () => {
  it("lo guardado en una batalla llega a la siguiente, separado por versión y por equipo", async () => {
    const first = await battle([[B.a1], [B.c1]], [[B.b1]]);
    const offer = await pin(first);
    expect(welcomeMemory(offer![B.a1], "v1")).toMatchObject({ individual: null, team: null });
    await finish(first, {
      [B.a1]: out({ individual: { set: { yo: "a1" } }, team: { add: { n: 1 } }, log: ["aprendí algo"] }),
      [B.c1]: out({ team: { add: { n: 1 } } }),
      [B.b1]: out({ individual: { set: { yo: "b1" } }, team: { set: { secreto: "azul" } } }),
    });
    expect(await journal(first)).toEqual({ [B.a1]: "saved/saved", [B.c1]: "nothing/saved", [B.b1]: "saved/saved" });
    expect((await h.db("memory_journal").where({ battle_id: first, bot_id: B.a1 }).first()).lines).toEqual([
      "aprendí algo",
    ]);

    const second = await pin(await battle([[B.a1], [B.c1]], [[B.b1]]));
    expect(welcomeMemory(second![B.a1], "v1")).toMatchObject({ individual: { yo: "a1" }, team: { n: 2 } });
    // El compañero comparte lo del equipo, no lo individual. El rival no ve nada de ninguno de los dos.
    expect(welcomeMemory(second![B.c1], "v1")).toMatchObject({ individual: null, team: { n: 2 } });
    expect(welcomeMemory(second![B.b1], "v1")).toMatchObject({ individual: { yo: "b1" }, team: { secreto: "azul" } });
    expect(JSON.stringify([second![B.a1], second![B.c1]])).not.toContain("azul");

    // Otra competición empieza de cero.
    const other = await newTournament({});
    const elsewhere = await pin(await battle([[B.a1]], [[B.b1]], other));
    expect(welcomeMemory(elsewhere![B.a1], "v1")).toMatchObject({ individual: null, team: null });
  });

  it("en un torneo individual no hay memoria de equipo, aunque el bot tenga equipo", async () => {
    tournament = await newTournament({}, "league");
    const id = await battle([[B.a1]], [[B.a2]]);
    const offer = await pin(id);
    expect(welcomeMemory(offer![B.a1], "v1")).not.toHaveProperty("team");
    await finish(id, { [B.a1]: out({ individual: { set: { x: 1 } }, team: { set: { x: 1 } } }) });
    expect(await journal(id)).toEqual({ [B.a1]: "saved", [B.a2]: "nothing" });
    expect(await h.db("memory_spaces").where({ scope: "team" })).toEqual([]);
  });

  it("repetir el trabajo no aprende dos veces, y un reintento parte de la misma memoria", async () => {
    const id = await battle([[B.a1]], [[B.b1]]);
    await pin(id);
    const other = await battle([[B.a1]], [[B.b1]]);
    await pin(other);
    await finish(other, { [B.a1]: out({ individual: { add: { n: 10 } } }) });
    // El reintento de la primera no ve lo que se aprendió mientras tanto.
    expect(welcomeMemory((await pin(id))![B.a1], "v1").individual).toBeNull();
    for (let i = 0; i < 2; i++) await finish(id, { [B.a1]: out({ individual: { add: { n: 1 } } }) });
    expect(await memoryOf(`${B.a1}@1`)).toEqual([{ n: 10 }, { n: 11 }]);
  });

  it("dos batallas a la vez dejan el mismo resultado acabe antes la que acabe", async () => {
    const results: unknown[] = [];
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      tournament = await newTournament({});
      const ids = [await battle([[B.a1]], [[B.b1]]), await battle([[B.a1]], [[B.b1]])];
      for (const id of ids) await pin(id);
      for (const i of order) {
        await finish(ids[i], { [B.a1]: out({ individual: { set: { ultima: i }, add: { jugadas: 1 } } }) });
      }
      results.push((await memoryOf(`${B.a1}@1`)).at(-1));
    }
    expect(results).toEqual([
      { ultima: 1, jugadas: 2 },
      { ultima: 1, jugadas: 2 },
    ]);
  });

  it("dos cierres simultáneos de verdad no pierden ninguna aportación", async () => {
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push(await battle([[B.a1], [B.c1]], [[B.b1]]));
    for (const id of ids) await pin(id);
    await Promise.all(
      ids.map((id) =>
        finish(id, {
          [B.a1]: out({ individual: { add: { n: 1 } }, team: { add: { n: 1 } } }),
          [B.c1]: out({ team: { add: { n: 1 } } }),
          [B.b1]: out({ team: { add: { n: 1 } } }),
        }),
      ),
    );
    expect((await memoryOf(`${B.a1}@1`)).at(-1)).toEqual({ n: 4 });
    expect((await memoryOf(T.rojo)).at(-1)).toEqual({ n: 8 });
    expect((await memoryOf(T.azul)).at(-1)).toEqual({ n: 4 });
  });

  it("una versión nueva hereda sólo con permiso y con el mismo memorySchema, y no cambia la anterior", async () => {
    const id = await battle([[B.a1, 1]], [[B.b1]]);
    await pin(id);
    await finish(id, { [B.a1]: out({ individual: { set: { x: 1 } } }) });
    const ids = [await battle([[B.a1, 2]], [[B.b1]]), await battle([[B.a1, 2]], [[B.b1]])];
    for (const n of ids) {
      const offer = (await pin(n))![B.a1];
      expect(welcomeMemory(offer, "v1").individual).toEqual({ x: 1 });
      expect(welcomeMemory(offer, "v2").individual).toBeNull();
    }
    for (const n of ids) await finish(n, { [B.a1]: out({ individual: { add: { y: 1 } } }) });
    expect(await memoryOf(`${B.a1}@2`)).toEqual([{ x: 1 }, { x: 1, y: 1 }, { x: 1, y: 2 }]);
    expect(await memoryOf(`${B.a1}@1`)).toEqual([{ x: 1 }]);

    await h
      .db("memory_tournament_policies")
      .update({ policy: JSON.stringify(parsePolicy({ enabled: true, inherit: false })) });
    await h.db("memory_spaces").where({ bot_version: 2 }).delete();
    expect(welcomeMemory((await pin(await battle([[B.a1, 2]], [[B.b1]])))![B.a1], "v1").individual).toBeNull();
  });

  it("«start: empty» guarda, pero cada batalla empieza sin nada", async () => {
    tournament = await newTournament({ start: "empty" });
    for (const n of [1, 2]) {
      const id = await battle([[B.a1]], [[B.b1]]);
      expect(welcomeMemory((await pin(id))![B.a1], "v1")).toMatchObject({ individual: null, team: null });
      await finish(id, { [B.a1]: out({ individual: { add: { n: 1 } } }) });
      expect((await memoryOf(`${B.a1}@1`)).at(-1)).toEqual({ n });
    }
  });
});

describe("lo que no enseña nada", () => {
  const write = out({ individual: { set: { x: 1 } }, team: { set: { x: 1 } }, log: ["no debería verse"] });

  it("batalla que no terminó bien, bot descalificado, aportación inválida, grande o de otro esquema", async () => {
    const failed = await battle([[B.a1]], [[B.b1]]);
    await pin(failed);
    await finish(failed, { [B.a1]: write }, { counts: false });
    expect(await journal(failed)).toMatchObject({ [B.a1]: "not_counted/not_counted" });

    const dq = await battle([[B.a1]], [[B.b1]]);
    await pin(dq);
    await finish(dq, { [B.a1]: write, [B.b1]: out({ individual: { set: { ok: 1 } } }) }, { disqualified: [B.a1] });
    expect(await journal(dq)).toEqual({ [B.a1]: "disqualified/disqualified", [B.b1]: "saved/nothing" });

    const bad = await battle([[B.a1], [B.c1]], [[B.b1]]);
    await pin(bad);
    await finish(bad, {
      [B.a1]: out(JSON.parse('{"individual":{"set":{"__proto__":{"x":1}}},"log":["x"]}')),
      [B.c1]: out({ individual: { set: { x: "y".repeat(70_000) } } }),
      [B.b1]: out({ individual: { set: { x: 1 } } }, "v2"),
    });
    expect(await journal(bad)).toEqual({
      [B.a1]: "invalid/invalid",
      [B.c1]: "too_big/too_big",
      [B.b1]: "incompatible/nothing",
    });
    expect(await memoryOf(`${B.a1}@1`)).toEqual([]);
    expect(await memoryOf(T.rojo)).toEqual([]);
    expect((await h.db("memory_journal").select("lines")).every((r) => r.lines.length === 0)).toBe(true);
    // Sin haber empezado (walkover) tampoco se aprende.
    const unpinned = await battle([[B.a1]], [[B.b1]]);
    await finish(unpinned, { [B.a1]: write });
    expect(await memoryOf(`${B.a1}@1`)).toEqual([]);
  });

  it("sólo cuentan los mensajes permitidos por batalla, en su orden", async () => {
    tournament = await newTournament({ maxWritesPerBattle: 2 });
    const id = await battle([[B.a1]], [[B.b1]]);
    await pin(id);
    await finish(id, { [B.a1]: out([1, 2, 3].map((n) => ({ individual: { set: { n } } }))) });
    expect(await memoryOf(`${B.a1}@1`)).toEqual([{ n: 2 }]);
  });
});

describe("cuotas y fallos", () => {
  const round = async (): Promise<string> => {
    const id = await battle([[B.a1]], [[B.b1]]);
    await pin(id);
    await finish(id, { [B.a1]: out({ individual: { add: { n: 1 } } }) });
    return (await journal(id))[B.a1];
  };

  it("espacio lleno o cuenta llena: no se borra nada antiguo, se dice, y la batalla se cierra", async () => {
    tournament = await newTournament({ keepSnapshots: 2 });
    expect([await round(), await round(), await round()]).toEqual([
      "saved/nothing",
      "saved/nothing",
      "space_full/nothing",
    ]);
    expect(await memoryOf(`${B.a1}@1`)).toEqual([{ n: 1 }, { n: 2 }]);

    tournament = await newTournament({});
    await h.db("memory_settings").update({ account_max_bytes: 14 + 7 });
    expect([await round(), await round()]).toEqual(["saved/nothing", "account_full/nothing"]);
    // La cuota es de cada cuenta: la de Ana llena no afecta a Beto.
    const id = await battle([[B.a1]], [[B.b1]]);
    await pin(id);
    await finish(id, { [B.b1]: out({ individual: { add: { n: 1 } } }) });
    expect((await journal(id))[B.b1]).toBe("saved/nothing");
  });

  it("si el equipo cambia de capitán, su memoria pasa a la cuota del nuevo al guardar", async () => {
    const save = { [B.c1]: out({ team: { add: { n: 1 } } }) };
    const first = await battle([[B.c1]], [[B.b1]]);
    await pin(first);
    await finish(first, save);
    const owner = async () => (await h.db("memory_spaces").where({ scope: "team" }).first()).owner_id;
    expect(await owner()).toBe(U.ana);
    await h.db("teams").where({ id: T.rojo }).update({ captain_id: U.cris });
    try {
      const second = await battle([[B.c1]], [[B.b1]]);
      await pin(second);
      await finish(second, save);
    } finally {
      await h.db("teams").where({ id: T.rojo }).update({ captain_id: U.ana });
    }
    expect(await owner()).toBe(U.cris);
    expect(await memoryOf(T.rojo)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("dos batallas de la misma cuenta que se cierran a la vez no superan su cuota entre las dos", async () => {
    await h.db("memory_settings").update({ account_max_bytes: 10 });
    const ids = [await battle([[B.a1]], [[B.b1]]), await battle([[B.a2]], [[B.b1]])];
    for (const id of ids) await pin(id);
    const commit = (trx: Parameters<typeof commitBattleMemory>[0], id: string, bot: string) =>
      commitBattleMemory(trx, {
        battleId: id,
        battleCreatedAt: new Date(),
        counts: true,
        disqualified: new Set(),
        outputs: { [bot]: out({ individual: { add: { n: 1 } } }) },
        environment: env,
      });
    const first = await worker.transaction();
    await commit(first, ids[0], B.a1);
    const second = worker.transaction((trx) => commit(trx, ids[1], B.a2));
    await new Promise((r) => setTimeout(r, 200));
    await first.commit();
    await second;
    expect((await journal(ids[0]))[B.a1]).toBe("saved/nothing");
    expect((await journal(ids[1]))[B.a2]).toBe("account_full/nothing");
  });

  it("si el disco se llena, la batalla se cierra igual y la memoria queda como estaba, sin trozos", async () => {
    await round();
    await h.db.raw(`
      CREATE FUNCTION disco_lleno() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'could not extend file: No space left on device' USING ERRCODE = '53100'; END $$;
      CREATE TRIGGER disco_lleno BEFORE INSERT ON memory_snapshots FOR EACH ROW
        WHEN (NEW.memory_schema = 'v1') EXECUTE FUNCTION disco_lleno();`);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const id = await battle([[B.a1]], [[B.b1]]);
      await pin(id);
      await worker.transaction(async (trx) => {
        await trx("battles").where({ id }).update({ status: "finished" });
        await commitBattleMemory(trx, {
          battleId: id,
          battleCreatedAt: new Date(),
          counts: true,
          disqualified: new Set(),
          outputs: { [B.a1]: out({ individual: { add: { n: 1 } } }) },
          environment: env,
        });
      });
      expect((await h.db("battles").where({ id }).first()).status).toBe("finished");
      expect((await journal(id))[B.a1]).toBe("storage_failed/storage_failed");
      expect(log).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
      await h.db.raw("DROP TRIGGER disco_lleno ON memory_snapshots; DROP FUNCTION disco_lleno();");
    }
    expect(await memoryOf(`${B.a1}@1`)).toEqual([{ n: 1 }]);
    expect(await round()).toBe("saved/nothing");
  });

  it("si el cierre de la batalla se interrumpe, no queda nada aprendido y el reintento aprende una vez", async () => {
    const id = await battle([[B.a1]], [[B.b1]]);
    await pin(id);
    const outputs = { [B.a1]: out({ individual: { add: { n: 1 } } }) };
    await expect(
      worker.transaction(async (trx) => {
        await commitBattleMemory(trx, {
          battleId: id,
          battleCreatedAt: new Date(),
          counts: true,
          disqualified: new Set(),
          outputs,
          environment: env,
        });
        throw new Error("corte");
      }),
    ).rejects.toThrow("corte");
    expect(await memoryOf(`${B.a1}@1`)).toEqual([]);
    expect(await journal(id)).toEqual({});
    await pin(id);
    await finish(id, outputs);
    expect(await memoryOf(`${B.a1}@1`)).toEqual([{ n: 1 }]);
  });

  it("una instantánea dañada en la base no se entrega: la batalla no empieza con datos falsos", async () => {
    await round();
    await h.db("memory_snapshots").update({ sha256: "0".repeat(64) });
    await expect(pin(await battle([[B.a1]], [[B.b1]]))).rejects.toThrow("dañada");
  });
});

describe("prácticas", () => {
  const practice = async (red: Side, blue: Side, by: string) => {
    const id = await battle(red, blue, null);
    await api.transaction((trx) => freezePracticeMemory(trx, id, by));
    return id;
  };
  beforeEach(async () => {
    await h.db("memory_settings").update({ practice: JSON.stringify(parsePolicy({ enabled: true })) });
  });

  it("sólo tienen memoria los bots de quien practica, y nunca tocan lo oficial", async () => {
    const id = await practice([[B.a1], [B.c1]], [[B.b1]], U.ana);
    expect(Object.keys((await pin(id))!)).toEqual([B.a1]);
    await finish(id, {
      [B.a1]: out({ individual: { set: { x: 1 } }, team: { set: { x: 1 } } }),
      [B.b1]: out({ individual: { set: { espia: 1 } } }),
    });
    expect(Object.keys(await journal(id))).toEqual([B.a1]);
    const spaces = await h.db("memory_spaces").select("context", "owner_id");
    expect(spaces).toEqual(Array(2).fill({ context: `practice:${U.ana}`, owner_id: U.ana }));
    // Cris, del mismo equipo, practica con su propia memoria de equipo; el torneo sigue vacío.
    const mate = await practice([[B.c1]], [[B.b1]], U.cris);
    expect(welcomeMemory((await pin(mate))![B.c1], "v1").team).toBeNull();
    expect(welcomeMemory((await pin(await battle([[B.a1]], [[B.b1]])))![B.a1], "v1")).toMatchObject({
      individual: null,
      team: null,
    });
  });

  it("la rama se decide al crear la práctica: cambiarla después no afecta a la que ya está en la cola", async () => {
    const branch = async (name: string, in_practice: boolean) => {
      const [{ id }] = await api("memory_spaces")
        .insert({
          scope: "bot_version",
          subject_id: `${B.a1}@1`,
          context: `branch:${randomUUID()}`,
          owner_id: U.ana,
          bot_id: B.a1,
          bot_version: 1,
          name,
          in_practice,
          last_n: 1,
        })
        .returning("id");
      await insertSnapshot(api, id, 1, checkData({ rama: name }, 1000), { kind: "copy", memory_schema: "v1" });
      return id as string;
    };
    const mA = await branch("M-A", true);
    const mB = await branch("M-B", false);
    const first = await practice([[B.a1]], [[B.b1]], U.ana);
    await api("memory_spaces").where({ id: mA }).update({ in_practice: false });
    await api("memory_spaces").where({ id: mB }).update({ in_practice: true });
    const second = await practice([[B.a1]], [[B.b1]], U.ana);
    expect(welcomeMemory((await pin(second))![B.a1], "v1").individual).toEqual({ rama: "M-B" });
    expect(welcomeMemory((await pin(first))![B.a1], "v1").individual).toEqual({ rama: "M-A" });
    await finish(first, { [B.a1]: out({ individual: { add: { n: 1 } } }) });
    const heads = await h.db("memory_snapshots").whereIn("space_id", [mA, mB]).orderBy(["space_id", "n"]);
    expect(heads.filter((s) => s.space_id === mA).map((s) => unpackJson(s.data))).toEqual([
      { rama: "M-A" },
      { rama: "M-A", n: 1 },
    ]);
    expect(heads.filter((s) => s.space_id === mB).map((s) => unpackJson(s.data))).toEqual([{ rama: "M-B" }]);
    // Borrada la rama con la batalla en marcha, lo aprendido no va a parar a otro sitio.
    const third = await practice([[B.a1]], [[B.b1]], U.ana);
    await pin(third);
    await api("memory_spaces").where({ id: mB }).delete();
    await finish(third, { [B.a1]: out({ individual: { add: { n: 1 } } }) });
    expect(await journal(third)).toEqual({ [B.a1]: "branch_deleted/nothing" });
  });
});
