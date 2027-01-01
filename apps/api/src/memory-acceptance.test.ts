/**
 * MB-201 · Aceptación de la memoria de los bots por la API, con los roles reales de la BD (s9_api y s9_worker) y el
 * `run_battle` real: se aprende M, se descarga, se importa en las ramas M-A y M-B, y M, el rival, el Elo oficial y la
 * batalla pública quedan como estaban.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import request from "supertest";
import type { Express } from "express";
import type { MemoryExchange, MemoryPolicy } from "../../../packages/competition/contracts.js";
import { MEMORY_LIMITS, MEMORY_OFF, MemoryCollector, type MemoryOffer } from "../../../packages/competition/memory.js";
import { makeRunBattleHandler } from "../../tournament-worker/src/battle-runner.js";
import type { JobRow } from "../../tournament-worker/src/queue.js";
import { createPublishedBot, type TestBot } from "../../tournament-worker/src/testing/fixtures.js";
import { createApp } from "./app.js";
import type { Db } from "./db/connection.js";
import { DEFAULT_RULESET_ID, DEV_USERS, seedDev } from "./db/seeds/dev.js";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { tokenFor } from "./testing/helpers.js";

let h: TestDbHandle;
let app: Express;
let worker: Db;
const tok = { ana: "", beto: "", admin: "", orga: "" };
const id = { ana: "", beto: "", orga: "" };
let mine: TestBot;
let rival: TestBot;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: await h.as("s9_api") });
  worker = await h.as("s9_worker");
  for (const [k, email] of [
    ["ana", DEV_USERS.developer],
    ["beto", DEV_USERS.user],
    ["orga", DEV_USERS.organizer],
  ] as const) {
    tok[k] = await tokenFor(h.db, email);
    id[k] = (await h.db("users").where({ email }).first()).id;
  }
  tok.admin = await tokenFor(h.db, DEV_USERS.admin);
  mine = await createPublishedBot(h.db, "mem-mio", { ownerId: id.ana });
  rival = await createPublishedBot(h.db, "mem-rival", { ownerId: id.beto });
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

type Who = keyof typeof tok;
const call = (method: "get" | "post" | "put" | "patch" | "delete", path: string, who: Who, body?: object) => {
  const r = request(app)[method](path).set("Authorization", `Bearer ${tok[who]}`);
  return body ? r.send(body) : r;
};
async function settings(policy: Partial<MemoryPolicy>, accountMaxBytes = 33554432) {
  const { body } = await call("get", "/memory/settings", "admin");
  const practice = { ...MEMORY_OFF, enabled: true, ...policy };
  const r = await call("put", "/memory/settings", "admin", { practice, accountMaxBytes, version: body.version });
  expect(r.status).toBe(200);
}
beforeEach(async () => {
  await h.db("memory_spaces").delete();
  await h.db("memory_journal").delete();
  await h.db("battles").where({ status: "scheduled" }).update({ status: "failed" });
  await settings({});
});

/** Una práctica creada por la API. */
async function schedule(who: Who = "ana"): Promise<string> {
  const r = await call("post", "/battles", who, {
    mode: "deathmatch",
    rulesetId: DEFAULT_RULESET_ID,
    mapId: "mvp-arena-02",
    participants: [
      { botId: mine.botId, version: 1, team: "red" },
      { botId: rival.botId, version: 1, team: "blue" },
    ],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return r.body.id;
}
let job = 0;
/** La juega el worker. Los DOS bots intentan guardar. Devuelve lo que se le ofreció a cada uno. */
async function run(
  battleId: string,
  set: object,
  during?: () => Promise<void>,
): Promise<Readonly<Record<string, MemoryOffer>> | undefined> {
  let offered: Readonly<Record<string, MemoryOffer>> | undefined;
  const handler = makeRunBattleHandler({
    executor: async (ctx) => {
      offered = ctx.memory;
      await during?.();
      const save = (write: object) => {
        const c = new MemoryCollector("v1", { maxBytes: 65_536, maxWrites: 1 });
        c.add(write);
        return c.collected;
      };
      return {
        winner: "red",
        ticks: 10,
        score: {},
        finalStateHash: "h",
        disqualified: [],
        versions: { engine: "0.5.0", mapChecksum: "sha256:m" },
        memoryByBot: {
          [mine.botId]: save({ individual: { set, add: { n: 1 } }, log: ["He aprendido algo"] }),
          [rival.botId]: save({ individual: { set: { espia: 1 } } }),
        },
      };
    },
  });
  const n = String(++job).padStart(12, "0");
  const row = { id: `00000000-0000-0000-0000-${n}`, kind: "run_battle", payload: { battleId }, attempts: 1 };
  await handler(row as unknown as JobRow, { db: worker, workerId: "w" });
  return offered;
}
const spaces = async (who: Who = "ana") => (await call("get", "/memory/spaces", who)).body;
const detail = async (spaceId: string, who: Who = "ana") => (await call("get", `/memory/spaces/${spaceId}`, who)).body;
const exported = async (snapshotId: string): Promise<MemoryExchange> =>
  (await call("get", `/memory/snapshots/${snapshotId}/export`, "ana")).body;
const importAs = (file: object, name: string) =>
  call("post", "/memory/import", "ana", { file, name, botId: mine.botId, version: 1 });
const headData = async (spaceId: string) => (await exported((await detail(spaceId)).snapshots[0].id)).data;

/** Aprende M en una práctica. */
async function learnM() {
  await run(await schedule(), { plan: "M" });
  const { items } = await spaces();
  expect(items).toHaveLength(1);
  return detail(items[0].id);
}

describe("aceptación: M, M-A y M-B", () => {
  it("se descarga, se importa en dos ramas que divergen, y M, el rival, el Elo y lo público quedan intactos", async () => {
    const ratings = async () =>
      JSON.stringify(
        await h
          .db("ratings")
          .orderBy("id")
          .catch(() => h.db("ratings")),
      );
    const elo = await ratings();
    const M = await learnM();
    const file = await exported(M.snapshots[0].id);
    expect(file.data).toEqual({ plan: "M", n: 1 });

    const A = (await importAs(file, "M-A")).body;
    const B = (await importAs(file, "M-B")).body;
    for (const [branch, plan] of [
      [A, "A"],
      [B, "B"],
    ] as const) {
      expect((await call("put", `/memory/spaces/${branch.id}/practice`, "ana", { active: true })).status).toBe(200);
      const offered = await run(await schedule(), { plan });
      expect(JSON.parse(offered![mine.botId].own!.json)).toEqual(file.data); // las dos parten de M, no una de otra
      expect(offered).not.toHaveProperty(rival.botId);
    }
    expect(await headData(A.id)).toEqual({ plan: "A", n: 2 });
    expect(await headData(B.id)).toEqual({ plan: "B", n: 2 });
    expect(await detail(M.id)).toEqual(M); // M, byte a byte

    // El rival no tiene nada, ni llega a nada conociendo los identificadores.
    expect((await spaces("beto")).items).toEqual([]);
    expect((await call("get", "/memory/journal", "beto")).body.items).toEqual([]);
    for (const [method, path] of [
      ["get", `/memory/spaces/${M.id}`],
      ["delete", `/memory/spaces/${M.id}`],
      ["get", `/memory/snapshots/${M.snapshots[0].id}/export`],
      ["delete", `/memory/snapshots/${M.snapshots[0].id}`],
      ["get", `/memory/compare?a=${M.snapshots[0].id}&b=${M.snapshots[0].id}`],
    ] as const) {
      const r = await call(method, path, "beto");
      expect([r.status, r.body.error], path).toEqual([404, "memory_not_found"]);
    }
    // Tampoco el staff ve contenido ajeno.
    expect((await call("get", `/memory/spaces/${M.id}`, "admin")).status).toBe(404);

    expect(await ratings()).toBe(elo);
    const battleId = M.snapshots[0].battleId;
    for (const who of ["ana", "beto"] as const) {
      const r = await call("get", `/battles/${battleId}`, who);
      expect(JSON.stringify(r.body)).not.toMatch(/memory|He aprendido|espia/);
    }
  });

  it("el registro dice qué pasó y lo que escribió el bot, sin los datos", async () => {
    await learnM();
    const { items } = (await call("get", "/memory/journal", "ana")).body;
    expect(items).toMatchObject([
      { botName: "mem-mio", version: 1, kind: "practice", individual: "saved", lines: ["He aprendido algo"] },
    ]);
    expect(JSON.stringify(items)).not.toContain("plan");
  });

  it("compara dos instantáneas: qué cambia y si las condiciones eran las mismas", async () => {
    const M = await learnM();
    await run(await schedule(), { plan: "N", otra: [1] });
    const now = await detail(M.id);
    const [b, a] = now.snapshots;
    const r = (await call("get", `/memory/compare?a=${a.id}&b=${b.id}`, "ana")).body;
    expect(r.changes).toEqual([
      { key: "n", a: "1", b: "2" },
      { key: "otra", a: null, b: "[1]" },
      { key: "plan", a: '"M"', b: '"N"' },
    ]);
    expect(r.environmentDifferences).toEqual(["seed"]);
  });

  it("una rama elegida después de crear la práctica no cambia esa práctica", async () => {
    const M = await learnM();
    const queued = await schedule();
    const A = (await call("post", `/memory/snapshots/${M.snapshots[0].id}/branches`, "ana", { name: "M-A" })).body;
    await call("put", `/memory/spaces/${A.id}/practice`, "ana", { active: true });
    await run(queued, { plan: "M2" });
    expect(await headData(M.id)).toEqual({ plan: "M2", n: 2 });
    expect((await detail(A.id)).snapshots).toHaveLength(1);
  });
});

describe("ficheros y topes", () => {
  it("rechaza un fichero dañado, manipulado o peligroso, y no deja nada a medias", async () => {
    const M = await learnM();
    const file = await exported(M.snapshots[0].id);
    const bad: object[] = [
      { ...file, data: { plan: "trampa", n: 1 } },
      { ...file, memorySchema: "otro" },
      { ...file, sha256: "0".repeat(64) },
      { ...file, formatVersion: 2 },
      { ...file, extra: 1 },
      JSON.parse(JSON.stringify(file).replace('"plan"', '"__proto__"')),
    ];
    for (const f of bad) {
      const r = await importAs(f, "mala");
      expect([r.status, r.body.error]).toEqual([400, "memory_invalid"]);
    }
    expect((await spaces()).items).toHaveLength(1);
  });

  it("sin sitio en la cuenta o en el espacio no se guarda, se dice, y no se borra nada", async () => {
    const M = await learnM();
    const file = await exported(M.snapshots[0].id);
    await settings({}, (await spaces()).usedBytes);
    const full = await importAs(file, "no cabe");
    expect([full.status, full.body.error]).toEqual([413, "memory_quota_exceeded"]);
    await run(await schedule(), { plan: "M2" });
    await settings({ keepSnapshots: 1 });
    await run(await schedule(), { plan: "M3" });
    expect(await detail(M.id)).toMatchObject({ snapshots: M.snapshots });
    const { items } = (await call("get", "/memory/journal", "ana")).body;
    expect(items.map((i: { individual: string }) => i.individual)).toEqual(["space_full", "account_full", "saved"]);
  });

  it("respeta la política: sin exportar no se ven los datos ni se copian; apagada no se crea nada pero se puede borrar", async () => {
    const M = await learnM();
    const snap = M.snapshots[0].id;
    const file = await exported(snap);
    await settings({ allowExport: false, allowImport: false });
    expect((await call("get", `/memory/snapshots/${snap}/export`, "ana")).status).toBe(403);
    expect((await call("get", `/memory/compare?a=${snap}&b=${snap}`, "ana")).status).toBe(403);
    expect((await call("post", `/memory/snapshots/${snap}/branches`, "ana", { name: "x" })).status).toBe(403);
    expect((await importAs(file, "x")).status).toBe(403);
    await settings({ enabled: false });
    const off = await call("post", `/memory/snapshots/${snap}/branches`, "ana", { name: "x" });
    expect([off.status, off.body.error]).toEqual([409, "memory_disabled"]);
    expect((await call("delete", `/memory/spaces/${M.id}`, "ana")).status).toBe(204);
    expect((await spaces()).items).toEqual([]);
  });
});

describe("lo que ocupa y lo que se enseña", () => {
  it("la cuenta enseña datos, cambios y registro, y borrar las líneas del registro libera su parte", async () => {
    const M = await learnM();
    const [snap] = M.snapshots;
    const before = await spaces();
    expect(snap.countedBytes).toBeGreaterThan(snap.bytes);
    expect(before.items[0].bytes).toBe(snap.countedBytes);
    expect(before.usedBytes).toBe(snap.countedBytes + before.journalBytes);
    expect(before.journalBytes).toBe(Buffer.byteLength('["He aprendido algo"]'));
    expect((await call("delete", "/memory/journal", "beto")).status).toBe(204); // sólo lo suyo
    expect(await spaces()).toEqual(before);
    expect((await call("delete", "/memory/journal", "ana")).status).toBe(204);
    expect(await spaces()).toMatchObject({ usedBytes: snap.countedBytes, journalBytes: 0 });
    expect((await call("get", "/memory/journal", "ana")).body.items).toMatchObject([
      { individual: "saved", lines: [] },
    ]);
  });

  it("las memorias y el historial van por páginas, sin saltos ni repetidos, y las ramas tienen un tope", async () => {
    const M = await learnM();
    for (const plan of ["2", "3"]) await run(await schedule(), { plan });
    const first = (await call("get", `/memory/spaces/${M.id}?limit=2`, "ana")).body;
    expect([first.snapshotCount, first.nextBefore]).toEqual([3, 2]);
    const second = (await call("get", `/memory/spaces/${M.id}?limit=2&before=2`, "ana")).body;
    expect([...first.snapshots, ...second.snapshots].map((s: { n: number }) => s.n)).toEqual([3, 2, 1]);
    expect(second.nextBefore).toBeUndefined();
    expect((await call("get", `/memory/spaces/${M.id}?before=x`, "ana")).status).toBe(400);

    const branch = (name: string) => call("post", `/memory/snapshots/${M.snapshots[0].id}/branches`, "ana", { name });
    for (let i = 0; i < MEMORY_LIMITS.maxBranches; i++) expect((await branch(`r${i}`)).status).toBe(201);
    const over = await branch("una más");
    expect([over.status, over.body.error]).toEqual([413, "memory_quota_exceeded"]);
    const ids: string[] = [];
    let path: string | null = "/memory/spaces?limit=20";
    while (path) {
      const page = (await call("get", path, "ana")).body;
      ids.push(...page.items.map((s: { id: string }) => s.id));
      path = page.nextCursor ? `/memory/spaces?limit=20&cursor=${encodeURIComponent(page.nextCursor)}` : null;
    }
    expect([ids.length, new Set(ids).size]).toEqual([51, 51]);
  }, 60_000);

  it("las memorias creadas en el mismo instante no se saltan ni se repiten al pasar de página", async () => {
    const created_at = new Date("2027-01-01T00:00:00Z");
    const rows = Array.from({ length: 7 }, (_, i) => ({
      scope: "bot_version",
      subject_id: `${mine.botId}@1`,
      bot_id: mine.botId,
      bot_version: 1,
      context: `branch:00000000-0000-4000-8000-00000000000${i}`,
      name: `r${i}`,
      owner_id: id.ana,
      created_at,
    }));
    const made = (await h.db("memory_spaces").insert(rows).returning("id")).map((r) => r.id as string);
    const seen: string[] = [];
    let cursor = "";
    do {
      const page = (await call("get", `/memory/spaces?limit=2${cursor}`, "ana")).body;
      seen.push(...page.items.map((s: { id: string }) => s.id));
      cursor = page.nextCursor ? `&cursor=${encodeURIComponent(page.nextCursor)}` : "";
    } while (cursor && seen.length < 20);
    expect(seen).toEqual(made.sort().reverse());
  });

  it("un fichero de más de 1 MB se rechaza con su motivo, no como un fallo del servidor", async () => {
    const r = await importAs({ data: "x".repeat(1_100_000) }, "enorme");
    expect([r.status, r.body.error]).toEqual([413, "payload_too_large"]);
  });

  it("una instantánea dañada se explica y su dueño puede quitarla", async () => {
    const M = await learnM();
    const path = `/memory/snapshots/${M.snapshots[0].id}`;
    await h.db("memory_snapshots").update({ sha256: "0".repeat(64) });
    for (const r of [
      await call("get", `${path}/export`, "ana"),
      await call("post", `${path}/branches`, "ana", { name: "x" }),
      await call("get", `/memory/compare?a=${M.snapshots[0].id}&b=${M.snapshots[0].id}`, "ana"),
    ]) {
      expect([r.status, r.body.error]).toEqual([409, "memory_damaged"]);
    }
    expect((await call("delete", path, "ana")).status).toBe(204);
  });
});

describe("proteger y borrar", () => {
  it("no borra lo protegido ni lo que usa una batalla pendiente", async () => {
    const M = await learnM();
    const path = `/memory/snapshots/${M.snapshots[0].id}`;
    expect((await call("patch", path, "ana", { protected: true, note: "la buena" })).body).toMatchObject({
      protected: true,
      note: "la buena",
    });
    for (const p of [path, `/memory/spaces/${M.id}`]) {
      const r = await call("delete", p, "ana");
      expect([r.status, r.body.error], p).toEqual([409, "memory_protected"]);
    }
    await call("patch", path, "ana", { protected: false });

    const A = (await call("post", `${path}/branches`, "ana", { name: "M-A" })).body;
    await call("put", `/memory/spaces/${A.id}/practice`, "ana", { active: true });
    const queued = await schedule();
    expect((await call("delete", `/memory/spaces/${A.id}`, "ana")).status).toBe(409);
    await run(queued, { plan: "A" });
    expect((await call("delete", `/memory/spaces/${A.id}`, "ana")).status).toBe(204);
    expect((await call("delete", path, "ana")).status).toBe(204);
  });

  it("no borra una memoria si otra batalla empezó antes de que existiera y aún va a guardar en ella", async () => {
    const [first, second] = [await schedule(), await schedule()];
    await run(first, { plan: "primera" }, async () => {
      await run(second, { plan: "segunda" });
      const [{ id }] = (await spaces()).items;
      const path = `/memory/snapshots/${(await detail(id)).snapshots[0].id}`;
      for (const p of [path, `/memory/spaces/${id}`]) {
        expect((await call("delete", p, "ana")).body.error, p).toBe("memory_protected");
      }
    });
    // Acabó después, pero se creó antes: manda el «plan» de la segunda y la suma cuenta las dos.
    const [{ id }] = (await spaces()).items;
    expect(await headData(id)).toEqual({ plan: "segunda", n: 2 });
    expect((await call("delete", `/memory/spaces/${id}`, "ana")).status).toBe(204);
  });

  it("una nota que la base no puede guardar se rechaza, no rompe", async () => {
    const M = await learnM();
    const r = await call("patch", `/memory/snapshots/${M.snapshots[0].id}`, "ana", { note: "a\u0000b" });
    expect(r.status).toBe(400);
  });

  it("la cuota por cuenta llega a 32 MB y ni un byte más, lo mismo que dice el contrato", async () => {
    const { version } = (await call("get", "/memory/settings", "admin")).body;
    const put = (accountMaxBytes: number) =>
      call("put", "/memory/settings", "admin", { practice: MEMORY_OFF, accountMaxBytes, version });
    expect((await put(33_554_433)).status).toBe(400);
    expect((await call("get", "/memory/settings", "admin")).body.version).toBe(version);
    expect((await put(33_554_432)).body).toMatchObject({ accountMaxBytes: 33_554_432 });
    const contract = parseYaml(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8"));
    expect(contract.components.schemas.MemorySettings.properties.accountMaxBytes.maximum).toBe(33_554_432);
  });

  it("dos personas que cambian la configuración a la vez: la segunda se entera", async () => {
    const { version } = (await call("get", "/memory/settings", "admin")).body;
    const body = { practice: MEMORY_OFF, accountMaxBytes: 1000, version };
    const r = await Promise.all([1, 2].map(() => call("put", "/memory/settings", "admin", body)));
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
  });
});

describe("torneos", () => {
  async function tournament(state = "open", format = "round_robin") {
    const [t] = await h
      .db("tournaments")
      .insert({
        name: "T",
        format,
        mode: "team_deathmatch",
        ruleset_id: DEFAULT_RULESET_ID,
        state,
        created_by: id.orga,
      })
      .returning("id");
    return t.id as string;
  }
  const on = { policy: { ...MEMORY_OFF, enabled: true }, version: 0 };

  it("apagada por defecto; la fija quien lo gestiona y sólo antes de cerrar las inscripciones", async () => {
    const t = await tournament();
    const path = `/tournaments/${t}/memory-policy`;
    expect((await call("get", path, "ana")).body).toEqual({ policy: MEMORY_OFF, version: 0, canEdit: false });
    expect((await call("put", path, "ana", on)).status).toBe(403);
    expect((await call("put", path, "orga", on)).body).toMatchObject({ version: 1, canEdit: true });
    expect((await call("put", path, "orga", on)).body.error).toBe("version_conflict");
    expect((await call("put", path, "orga", { ...on, policy: { ...on.policy, maxBytes: 1e9 } })).status).toBe(400);
    await h.db("tournaments").where({ id: t }).update({ state: "closed" });
    expect((await call("put", path, "orga", { ...on, version: 1 })).body.error).toBe("rules_frozen");
  });

  it("importar a un torneo exige inscripción, permiso e inscripciones abiertas; después no se toca", async () => {
    const M = await learnM();
    const file = await exported(M.snapshots[0].id);
    const t = await tournament();
    const send = () => call("post", "/memory/import", "ana", { file, botId: mine.botId, version: 1, tournamentId: t });
    expect((await send()).body.error).toBe("memory_disabled");
    await call("put", `/tournaments/${t}/memory-policy`, "orga", on);
    expect((await send()).body.error).toBe("memory_incompatible");
    await h.db("entries").insert({ tournament_id: t, bot_id: mine.botId, version: 1, loadout_revision: 1 });
    const official = (await send()).body;
    expect(official).toMatchObject({ kind: "official", tournamentId: t, snapshots: [{ kind: "import", n: 1 }] });
    await h.db("tournaments").where({ id: t }).update({ state: "running" });
    expect((await send()).body.error).toBe("rules_frozen");
    for (const p of [`/memory/spaces/${official.id}`, `/memory/snapshots/${official.snapshots[0].id}`]) {
      expect((await call("delete", p, "ana")).body.error, p).toBe("memory_protected");
    }
    // La de prácticas no se ha movido, y lo oficial se puede copiar a una rama.
    expect(await detail(M.id)).toEqual(M);
    const branch = await call("post", `/memory/snapshots/${official.snapshots[0].id}/branches`, "ana", { name: "x" });
    expect(branch.status).toBe(201);
    await h.db("tournaments").where({ id: t }).update({ state: "finished" });
    expect((await call("delete", `/memory/spaces/${official.id}`, "ana")).status).toBe(204);
  });

  it("borrado el torneo, su memoria se puede borrar y sigue sin poder exportarse si no se podía", async () => {
    const t = await tournament();
    const path = `/tournaments/${t}/memory-policy`;
    await call("put", path, "orga", on);
    await h.db("entries").insert({ tournament_id: t, bot_id: mine.botId, version: 1, loadout_revision: 1 });
    const file = await exported((await learnM()).snapshots[0].id);
    const body = { file, botId: mine.botId, version: 1, tournamentId: t };
    const official = (await call("post", "/memory/import", "ana", body)).body;
    // El organizador cierra la exportación después de la importación.
    await call("put", path, "orga", { policy: { ...on.policy, allowExport: false }, version: 1 });
    await h.db("entries").where({ tournament_id: t }).delete();
    await h.db("tournaments").where({ id: t }).delete();
    expect(await detail(official.id)).toMatchObject({ canExport: false, tournamentName: null });
    expect((await call("get", `/memory/snapshots/${official.snapshots[0].id}/export`, "ana")).status).toBe(403);
    expect((await call("delete", `/memory/spaces/${official.id}`, "ana")).status).toBe(204);
  });

  it("borrar un equipo no se lleva las ramas de sus miembros ni lo protegido", async () => {
    const [team] = await h.db("teams").insert({ name: "Efímero", captain_id: id.ana }).returning("id");
    await h.db("team_members").insert({ team_id: team.id, user_id: id.beto });
    const branch = async (owner_id: string, context: string, name: string | null) => {
      const row = { scope: "team", subject_id: team.id, team_id: team.id, context, owner_id, name };
      return (await h.db("memory_spaces").insert(row).returning("id"))[0].id as string;
    };
    const betos = await branch(id.beto, `branch:${team.id}`, "de Beto");
    const official = await branch(id.ana, `official:${team.id}`, null);
    expect((await call("delete", `/teams/${team.id}`, "admin")).status).toBe(204);
    expect(await detail(betos, "beto")).toMatchObject({ teamId: null, teamName: "Efímero", canManage: true });
    expect(await detail(official)).toMatchObject({ teamName: "Efímero", canManage: true });
    expect((await call("get", `/memory/spaces/${official}`, "beto")).status).toBe(404);
  });

  it("al borrar el equipo, lo oficial se queda con el capitán de ahora, no con uno anterior", async () => {
    const [team] = await h.db("teams").insert({ name: "Relevo", captain_id: id.beto }).returning("id");
    const row = { scope: "team", subject_id: team.id, team_id: team.id };
    const add = async (more: object) =>
      (
        await h
          .db("memory_spaces")
          .insert({ ...row, owner_id: id.ana, ...more })
          .returning("id")
      )[0].id as string;
    const official = await add({ context: `official:${team.id}` }); // Ana era la capitana y ya no está
    const branch = await add({ context: `branch:${team.id}`, name: "de Ana" });
    expect((await call("delete", `/teams/${team.id}`, "admin")).status).toBe(204);
    expect((await call("get", `/memory/spaces/${official}`, "ana")).status).toBe(404);
    expect((await detail(official, "beto")).canManage).toBe(true);
    expect((await detail(branch)).canManage).toBe(true); // su rama sigue siendo suya
  });

  it("con el equipo ya borrado tampoco se borra la memoria en la que va a guardar una batalla pendiente", async () => {
    const [team] = await h.db("teams").insert({ name: "Pendiente", captain_id: id.ana }).returning("id");
    const context = `official:${team.id}`;
    const [space] = await h
      .db("memory_spaces")
      .insert({ scope: "team", subject_id: team.id, team_id: team.id, context, owner_id: id.ana })
      .returning("id");
    // Empezó antes de que existiera el espacio: no lo tiene apuntado, sólo el equipo.
    const battleId = await schedule();
    await h
      .db("memory_battles")
      .where({ battle_id: battleId })
      .update({ context, spaces: [], bots: JSON.stringify([{ botId: mine.botId, version: 1, teamId: team.id }]) });
    await h.db("teams").where({ id: team.id }).delete();
    const path = `/memory/spaces/${space.id}`;
    expect((await call("delete", path, "ana")).body.error).toBe("memory_protected");
    await h.db("battles").where({ id: battleId }).update({ status: "finished" });
    expect((await call("delete", path, "ana")).status).toBe(204);
  });

  it("la memoria oficial de un equipo la ven sus miembros de ahora y la gestiona su capitán de ahora", async () => {
    const t = await tournament("finished", "teams");
    await h.db("memory_tournament_policies").insert({ tournament_id: t, policy: JSON.stringify(on.policy) });
    const [team] = await h
      .db("teams")
      .insert({ name: `eq-${t}`, captain_id: id.ana })
      .returning("id");
    await h.db("team_members").insert({ team_id: team.id, user_id: id.beto });
    const [space] = await h
      .db("memory_spaces")
      .insert({ scope: "team", subject_id: team.id, team_id: team.id, context: `official:${t}`, owner_id: id.ana })
      .returning("id");
    expect((await detail(space.id, "beto")).canManage).toBe(false);
    expect((await call("delete", `/memory/spaces/${space.id}`, "beto")).status).toBe(403);
    await h.db("team_members").where({ team_id: team.id }).delete();
    expect((await call("get", `/memory/spaces/${space.id}`, "beto")).status).toBe(404);
    // Cambia el capitán: quien lo era deja de verla aunque la cuota siguiera a su nombre.
    await h.db("teams").where({ id: team.id }).update({ captain_id: id.beto });
    expect((await call("get", `/memory/spaces/${space.id}`, "ana")).status).toBe(404);
    expect((await call("delete", `/memory/spaces/${space.id}`, "beto")).status).toBe(204);
  });
});
