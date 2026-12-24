/**
 * V1 ADM-2 · Límites y configuración del worker desde la web, EN CALIENTE, contra PostgreSQL REAL: la API real
 * (`PATCH /admin/settings`, validación, claves sensibles con reautenticación) y el worker real (bucle, cola,
 * `SystemSettingsReader` sondeando la tabla, `WorkerLimits`).
 *
 * Cada caso lleva su mutante en `scripts/adm2-adm4b-mutants.py` (ROJO con él, VERDE en la base).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { parse } from "acorn";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { seedDev, DEV_USERS, DEV_PASSWORD } from "../../api/src/db/seeds/dev.js";
import { tokenFor } from "../../api/src/testing/helpers.js";
import { createApp } from "../../api/src/app.js";
import { FakeBotManager } from "../../api/src/services/bot-manager.js";
import { SlidingWindowLimiter } from "../../api/src/middleware/rate-limit.js";
import { SYSTEM_SETTINGS_REGISTRY } from "../../../packages/system-settings/registry.js";
import { SystemSettingsReader } from "../../../packages/system-settings/reader.js";
import { WORKER_SETTING_DEFS } from "../../../packages/system-settings/worker-settings.js";
import { TournamentWorker } from "./worker.js";
import { workerLimitsFromReader } from "./worker-limits.js";
import { enqueueJob, type JobRow } from "./queue.js";
import { InfrastructureFailure } from "./errors.js";
import { makeRunBattleHandler } from "./battle-runner.js";
import { BattleResourceRegistry } from "./battle-resources.js";
import { createBots, insertScheduledBattle, type TestBot } from "./testing/fixtures.js";

let h: TestDbHandle;
let app: Express;
let admin: string;
let moderator: string;
let bots: TestBot[];

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
    adminUsersLimiter: new SlidingWindowLimiter(10_000, 60_000),
    adminConfirmLimiter: new SlidingWindowLimiter(10_000, 60_000),
    // Entorno de la API explícito y vacío: sin TOURNAMENT_WORKER_CONCURRENCY la concurrencia efectiva es 1.
    systemSettings: { env: {} },
  });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  moderator = await tokenFor(h.db, DEV_USERS.moderator);
  bots = await createBots(h.db, 2, "adm2");
}, 180_000);

afterAll(async () => {
  await h.stop();
});

beforeEach(async () => {
  await h.db("system_settings").where("key", "like", "worker.%").delete();
  await h.db("jobs").whereIn("status", ["queued", "running"]).update({ status: "done", locked_by: null });
});

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, ms = 8_000, what = "condición"): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(25);
  }
  throw new Error(`no se cumplió a tiempo: ${what}`);
}

async function versionOf(key: string): Promise<number> {
  const r = await h.db("system_settings").where({ key }).first("version");
  return (r?.version as number | undefined) ?? 0;
}
/** PATCH de UNA clave como lo hace la web (con reautenticación si `withPassword`). */
async function patch(token: string, key: string, value: unknown, withPassword = true) {
  return request(app)
    .patch("/admin/settings")
    .set(auth(token))
    .send({
      changes: [{ key, value, expectedVersion: await versionOf(key) }],
      ...(withPassword ? { password: DEV_PASSWORD } : {}),
    });
}

/** App de la API con OTRO entorno (H-REV356-3: la concurrencia efectiva sale del entorno del worker sin fila). */
function appWithEnv(env: NodeJS.ProcessEnv): Express {
  return createApp({
    db: h.db,
    botManager: new FakeBotManager(h.db),
    anonQuota: { max: 10_000, windowMs: 3600_000 },
    adminUsersLimiter: new SlidingWindowLimiter(10_000, 60_000),
    adminConfirmLimiter: new SlidingWindowLimiter(10_000, 60_000),
    systemSettings: { env },
  });
}

/**
 * Escribe un valor DIRECTAMENTE en la tabla (como si lo hubiera guardado una API con otro presupuesto). Sólo para los
 * casos que prueban que el WORKER aplica un valor en caliente; la validación de la API se prueba aparte.
 */
async function setRaw(key: string, value: unknown): Promise<void> {
  const v = await versionOf(key);
  if (v === 0) await h.db("system_settings").insert({ key, value: JSON.stringify(value), version: 1 });
  else
    await h
      .db("system_settings")
      .where({ key })
      .update({ value: JSON.stringify(value), version: v + 1 });
}

/** Lector REAL de system_settings con sondeo rápido (el de producción sondea cada 5 s). */
async function reader(): Promise<SystemSettingsReader> {
  const r = new SystemSettingsReader(h.db as never, SYSTEM_SETTINGS_REGISTRY, { refreshMs: 50, staleMs: 5_000 });
  await r.refresh();
  return r.start();
}

describe("ADM-2 · registro worker.*", () => {
  it("ADM2_SIN_RESTART: ninguna clave del registro de producción exige reiniciar (B-15: sin consola)", () => {
    const restart = SYSTEM_SETTINGS_REGISTRY.defs.filter((d) => d.apply !== "hot").map((d) => d.key);
    expect(restart).toEqual([]);
    // Control positivo: las claves del worker están registradas.
    expect(WORKER_SETTING_DEFS.length).toBeGreaterThanOrEqual(6);
    for (const d of WORKER_SETTING_DEFS)
      expect(SYSTEM_SETTINGS_REGISTRY.get(d.key)?.consumer).toBe("tournament-worker");
  });

  it("ADM2_MAIN_CABLEA: main.ts esparce workerLimitOptions y executorLimitOptions de WorkerLimits (AST)", () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "main.ts"), "utf8");
    const js = stripTypeScriptTypes(src, { mode: "strip" });
    const ast = parse(js, { ecmaVersion: "latest", sourceType: "module" }) as unknown as Record<string, unknown>;
    // Recorre el árbol y apunta, por llamada `new X({...})`/`X({...})`, qué funciones se esparcen y con qué argumento.
    const spreads: string[] = [];
    const walk = (n: unknown, callee?: string): void => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach((x) => walk(x, callee));
      const o = n as Record<string, unknown>;
      let c = callee;
      if ((o.type === "NewExpression" || o.type === "CallExpression") && (o.callee as { name?: string })?.name) {
        c = (o.callee as { name: string }).name;
      }
      if (o.type === "SpreadElement") {
        const a = o.argument as { type?: string; callee?: { name?: string }; arguments?: { name?: string }[] };
        if (a?.type === "CallExpression") spreads.push(`${c}<-${a.callee?.name}(${a.arguments?.[0]?.name ?? ""})`);
      }
      for (const [k, v] of Object.entries(o)) if (k !== "type") walk(v, c);
    };
    walk(ast);
    const ok = (callee: string, fn: string) => spreads.includes(`${callee}<-${fn}(workerLimits)`);
    // Control positivo: el analizador ve el cableado que ya existía.
    expect(ok("TournamentWorker", "workerLoadOptions")).toBe(false);
    expect(spreads).toContain("TournamentWorker<-workerLoadOptions(loadConfig)");
    expect(ok("TournamentWorker", "workerLimitOptions")).toBe(true);
    expect(ok("containerAgents", "executorLimitOptions")).toBe(true);
    // Control positivo: una función que no existe no se encuentra.
    expect(ok("TournamentWorker", "noExiste")).toBe(false);
  });
});

describe("ADM-2 · validación y permisos de PATCH /admin/settings para worker.*", () => {
  it("ADM2_FUERA_DE_RANGO_400: fuera del rango seguro del hardware fijo ⇒ 400 y no se guarda nada", async () => {
    for (const [key, value] of [
      ["worker.concurrency", 3],
      ["worker.concurrency", 0],
      ["worker.concurrency", 1.5],
      ["worker.battle.guard_factor", 1.0],
      ["worker.battle.guard_factor", 2.5],
      ["worker.bots.cpus", 0.25],
      ["worker.bots.memory_mib", 128],
      ["worker.retry.storage_max_failures", 11],
      ["worker.retry.battle_timeout_max_failures", 0],
    ] as const) {
      const r = await patch(admin, key, value);
      expect(r.status, `${key}=${value}: ${JSON.stringify(r.body)}`).toBe(400);
    }
    expect(await h.db("system_settings").where("key", "like", "worker.%")).toEqual([]);
    // El rechazo de 3 lo da el RANGO (1-2), no sólo la regla cruzada de memoria: sin el rango, 3 batallas con bots
    // de 256 MiB las pararía la regla cruzada, pero con otro presupuesto de memoria pasarían.
    const three = await patch(admin, "worker.concurrency", 3);
    expect(String(three.body.message)).toMatch(/worker\.concurrency debe estar entre 1 y 2/);
    // Control positivo: dentro del rango ⇒ 200.
    const ok = await patch(admin, "worker.battle.guard_factor", 1.5);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it("ADM2_CRUZADA_400: concurrencia × 8 bots por encima del presupuesto de CPU (4 vCPU) o de memoria (4096 MiB) ⇒ 400", async () => {
    // CPU (H-REV356-1): 2 × 8 × 0,5 = 8 vCPU y 1 × 8 × 1 = 8 vCPU no caben; la memoria (2 × 8 × 256 = 4096) sí.
    const c2 = await patch(admin, "worker.concurrency", 2);
    expect(c2.status).toBe(400);
    expect(String(c2.body.message)).toMatch(/= 8 vCPU supera el presupuesto de CPU de bots \(4 vCPU\)/);
    expect(String(c2.body.message)).not.toMatch(/memoria/);
    const cpu1 = await patch(admin, "worker.bots.cpus", 1);
    expect(cpu1.status).toBe(400);
    expect(String(cpu1.body.message)).toMatch(/presupuesto de CPU de bots/);
    // La combinación por defecto y el máximo de memoria con una batalla (1 × 8 × 512 = 4096; 1 × 8 × 0,5 = 4) caben.
    expect((await patch(admin, "worker.bots.memory_mib", 512)).status).toBe(200);
    expect((await patch(admin, "worker.concurrency", 1)).status).toBe(200);
    // Con 512 MiB por bot, 2 batallas superan los DOS presupuestos y la respuesta los nombra a los dos.
    const both = await patch(admin, "worker.concurrency", 2);
    expect(both.status).toBe(400);
    expect(String(both.body.message)).toMatch(/= 8192 MiB supera el presupuesto de memoria de bots \(4096 MiB\)/);
    expect(String(both.body.message)).toMatch(/presupuesto de CPU de bots/);
    expect(Number((await h.db("system_settings").where({ key: "worker.concurrency" }).first()).value)).toBe(1);
    expect(Number((await h.db("system_settings").where({ key: "worker.bots.cpus" }).first())?.value ?? 0.5)).toBe(0.5);
  });

  it("ADM2_CRUZADA_ENTORNO: sin fila, las reglas usan la concurrencia del entorno del worker y su techo", async () => {
    // TOURNAMENT_WORKER_CONCURRENCY=2 sin fila en la BD: el worker correría 2 batallas, así que 512 MiB no caben.
    const env2 = appWithEnv({ TOURNAMENT_WORKER_CONCURRENCY: "2" });
    const body = async () => ({
      changes: [
        { key: "worker.bots.memory_mib", value: 512, expectedVersion: await versionOf("worker.bots.memory_mib") },
      ],
      password: DEV_PASSWORD,
    });
    const r = await request(env2)
      .patch("/admin/settings")
      .set(auth(admin))
      .send(await body());
    expect(r.status).toBe(400);
    expect(String(r.body.message)).toMatch(/worker\.concurrency \(2\)/);
    // `auto` (la API no puede medir el cgroup del worker): peor caso.
    const auto = await request(appWithEnv({ TOURNAMENT_WORKER_CONCURRENCY: "auto" }))
      .patch("/admin/settings")
      .set(auth(admin))
      .send(await body());
    expect(auto.status).toBe(400);
    // Con el techo duro a 1, la concurrencia efectiva es 1 y cabe.
    const capped = await request(
      appWithEnv({ TOURNAMENT_WORKER_CONCURRENCY: "2", TOURNAMENT_WORKER_CONCURRENCY_MAX: "1" }),
    )
      .patch("/admin/settings")
      .set(auth(admin))
      .send(await body());
    expect(capped.status, JSON.stringify(capped.body)).toBe(200);
    // Y una fila guardada manda sobre el entorno: con concurrency=1 en la BD, el entorno a 2 ya no cuenta.
    await h.db("system_settings").where({ key: "worker.bots.memory_mib" }).delete();
    await setRaw("worker.concurrency", 1);
    const saved = await request(env2)
      .patch("/admin/settings")
      .set(auth(admin))
      .send(await body());
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  });

  it("ADM2_SENSIBLE_401: una clave crítica del worker sin reautenticación ⇒ 401 y no se guarda", async () => {
    for (const key of [
      "worker.concurrency",
      "worker.battle.guard_factor",
      "worker.bots.cpus",
      "worker.bots.memory_mib",
    ]) {
      const value =
        key === "worker.concurrency"
          ? 2
          : key === "worker.battle.guard_factor"
            ? 1.5
            : key === "worker.bots.cpus"
              ? 1
              : 512;
      const r = await patch(admin, key, value, false);
      expect(r.status, key).toBe(401);
      const bad = await request(app)
        .patch("/admin/settings")
        .set(auth(admin))
        .send({ changes: [{ key, value, expectedVersion: 0 }], password: "no-es-la-clave" });
      expect(bad.status, key).toBe(401);
    }
    expect(await h.db("system_settings").where("key", "like", "worker.%")).toEqual([]);
    // Una clave NO crítica (topes de reintento) no la exige.
    expect((await patch(admin, "worker.retry.storage_max_failures", 3, false)).status).toBe(200);
    const audit = await h
      .db("audit_log")
      .where({ action: "settings.system.update", target: "setting:worker.retry.storage_max_failures" });
    expect(audit.length).toBe(1);
  });

  it("ADM2_NO_ADMIN_403: un moderador no lee ni cambia los ajustes del worker", async () => {
    expect((await request(app).get("/admin/settings").set(auth(moderator))).status).toBe(403);
    const r = await patch(moderator, "worker.concurrency", 2);
    expect(r.status).toBe(403);
    expect(await h.db("system_settings").where("key", "like", "worker.%")).toEqual([]);
  });
});

describe("ADM-2 · el worker aplica los cambios en caliente", () => {
  it("ADM2_CONCURRENCIA_CALIENTE: subir abre huecos sin reiniciar, bajar no corta ninguna batalla en curso", async () => {
    // Trabajos que «juegan» hasta que el test los suelta: así se ve cuántos corren a la vez y que ninguno se corta.
    const release = new Map<string, () => void>();
    const started: string[] = [];
    const finished: string[] = [];
    let now = 0;
    let peakAfterLower = 0;
    let lowered = false;
    const r = await reader();
    const limits = workerLimitsFromReader(r, { startupConcurrency: 1 });
    const w = new TournamentWorker({
      db: h.db,
      workerId: "adm2-hot",
      kinds: ["update_standings"],
      pollMs: 30,
      reconcileMs: 30,
      concurrency: () => limits.concurrency(),
      handlers: {
        update_standings: async (job: JobRow) => {
          started.push(job.id);
          now++;
          if (lowered) peakAfterLower = Math.max(peakAfterLower, now);
          await new Promise<void>((res) => release.set(job.id, res));
          now--;
          finished.push(job.id);
        },
      },
    });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await enqueueJob(h.db, "update_standings", { i }))!);
    w.start();
    try {
      // Sin valor guardado: la concurrencia de arranque (1).
      await until(() => started.length === 1, 8_000, "primer trabajo en marcha");
      await sleep(400);
      expect(started.length).toBe(1);
      expect(w.activeSlots).toBe(1);
      const first = started[0];

      // Subirla a 2 desde la web: el hueco nuevo se abre aunque el único hueco siga OCUPADO con su batalla.
      // (Escritura directa: con el presupuesto de CPU actual la API no admite 2; aquí se prueba que el WORKER aplica
      // en caliente lo que haya en la tabla.)
      await setRaw("worker.concurrency", 2);
      await until(() => started.length === 2, 8_000, "dos trabajos a la vez tras subir la concurrencia");
      await sleep(300);
      expect(w.inFlight).toBe(2);
      expect(started.length).toBe(2); // ni uno más que la concurrencia nueva
      expect(finished).toEqual([]); // el primero sigue jugando: no se cortó ni se reinició nada
      expect(started.filter((x) => x === first).length).toBe(1);

      // Bajarla a 1 con 2 en curso y 3 en cola: ninguna de las 2 se corta; las de la cola van de una en una.
      ids.push(
        (await enqueueJob(h.db, "update_standings", { i: 3 }))!,
        (await enqueueJob(h.db, "update_standings", { i: 4 }))!,
      );
      expect((await patch(admin, "worker.concurrency", 1)).status).toBe(200);
      await until(() => limits.concurrency() === 1, 8_000, "el lector ve la bajada");
      await sleep(200);
      expect(w.inFlight).toBe(2); // nada se cortó al bajar
      expect(finished).toEqual([]);
      lowered = true;
      for (const id of [...started]) release.get(id)!();
      for (let k = 2; k < 5; k++) {
        await until(() => started.length > k, 8_000, `arranca el trabajo ${k + 1}`);
        await sleep(150); // ventana en la que un segundo hueco (si siguiera vivo) reclamaría otro
        release.get(started[k])!();
      }
      await until(() => finished.length === 5, 8_000, "todos terminan");
      // `finished` se rellena DENTRO del handler: el worker escribe `done` después.
      const pending = () => h.db("jobs").whereIn("id", ids).whereNot({ status: "done" }).first("id");
      await until(async () => !(await pending()), 8_000, "los cinco trabajos quedan `done`");
      expect(peakAfterLower).toBe(1);
      const rows = await h.db("jobs").whereIn("id", ids).select("id", "status", "attempts");
      expect(rows.every((x) => x.status === "done" && x.attempts === 1)).toBe(true); // cada uno UNA vez, terminado
      expect(new Set(started).size).toBe(5);
    } finally {
      for (const fn of release.values()) fn();
      await w.stop();
      r.stop();
    }
  }, 60_000);

  it("ADM2_REINTENTOS_CALIENTE: el tope de fallos de almacenamiento de la web se aplica en el siguiente fallo", async () => {
    const r = await reader();
    const limits = workerLimitsFromReader(r, { startupConcurrency: 1 });
    const mk = () =>
      new TournamentWorker({
        db: h.db,
        workerId: "adm2-retry",
        kinds: ["run_battle"],
        retryOverrides: () => limits.retryOverrides(),
        handlers: {
          run_battle: makeRunBattleHandler({
            resources: new BattleResourceRegistry(),
            executor: async () => {
              throw new InfrastructureFailure("storage_unavailable", "reserva de espacio libre no disponible");
            },
          }),
        },
      });
    const battle = async () => {
      const id = await insertScheduledBattle(h.db, bots[0], bots[1]);
      await enqueueJob(h.db, "run_battle", { battleId: id }, { dedupeKey: `run_battle:${id}` });
      return id;
    };
    const jobOf = async (id: string) =>
      h
        .db("jobs")
        .where({ dedupe_key: `run_battle:${id}` })
        .first();

    // Control: con el defecto (5 fallos) un primer fallo de almacenamiento se reintenta.
    const a = await battle();
    await mk().runOnce();
    expect((await jobOf(a)).status).toBe("queued");

    // Con 1 desde la web (clave no crítica), el siguiente fallo de esa clase va directo a revisión manual.
    expect((await patch(admin, "worker.retry.storage_max_failures", 1, false)).status).toBe(200);
    await until(() => limits.retryOverrides().storage_unavailable === 1, 8_000, "el lector ve el tope");
    await h
      .db("jobs")
      .where({ dedupe_key: `run_battle:${a}` })
      .update({ status: "done" });
    const b = await battle();
    await mk().runOnce();
    expect((await jobOf(b)).status).toBe("needs_review");
    r.stop();
  }, 60_000);

  it("ADM2_LIMITES_DE_BATALLA: tope de tiempo y límites de bots salen de la web (WorkerLimits) y caen a defecto sin BD", async () => {
    const r = await reader();
    const limits = workerLimitsFromReader(r, { startupConcurrency: 2, ceiling: 2 });
    expect(limits.guardFactor()).toBe(1.25);
    expect(limits.botLimits()).toMatchObject({ cpus: 0.5, memoryBytes: 256 * 1024 * 1024 });
    expect(limits.concurrency()).toBe(2); // sin fila: la de arranque
    expect((await patch(admin, "worker.battle.guard_factor", 1.5)).status).toBe(200);
    expect((await patch(admin, "worker.bots.memory_mib", 512)).status).toBe(200); // 1 × 8 × 512 = 4096: cabe
    expect((await patch(admin, "worker.concurrency", 1)).status).toBe(200);
    await setRaw("worker.bots.cpus", 1); // (fuera del presupuesto de la API: se prueba la lectura del worker)
    // Se espera a TODO lo que se va a afirmar, incluida la ÚLTIMA escritura (`worker.bots.cpus`, fuera de la API):
    // esperar sólo a factor y concurrencia dejaba que un sondeo del lector (cada 50 ms) cayera entre el PATCH de
    // concurrencia y `setRaw` ⇒ `cpus` 0,5 en vez de 1 (flaky de la CI de #362). Repro: scripts/repro-adm2-cpus.sh.
    await until(
      () =>
        limits.guardFactor() === 1.5 &&
        limits.concurrency() === 1 &&
        limits.botLimits().memoryBytes === 512 * 1024 * 1024 &&
        limits.botLimits().cpus === 1,
      8_000,
      "el lector ve los cambios",
    );
    expect(limits.botLimits()).toMatchObject({ cpus: 1, memoryBytes: 512 * 1024 * 1024, pids: 64 });
    // El techo duro del entorno manda sobre lo guardado.
    const capped = workerLimitsFromReader(r, { startupConcurrency: 1, ceiling: 1 });
    await h
      .db("system_settings")
      .where({ key: "worker.bots.memory_mib" })
      .update({ value: JSON.stringify(256) });
    await h
      .db("system_settings")
      .where({ key: "worker.concurrency" })
      .update({ value: JSON.stringify(2) });
    await until(() => limits.concurrency() === 2, 8_000, "el lector ve 2");
    expect(capped.concurrency()).toBe(1); // 2 guardado, recortado al techo 1
    // FAIL-CLOSED: sin lectura reciente de la BD valen los defectos (1 hueco, factor 1,25, 0,5 CPU).
    r.stop();
    const stale = new SystemSettingsReader(h.db as never, SYSTEM_SETTINGS_REGISTRY, { refreshMs: 50, staleMs: 5_000 });
    const closed = workerLimitsFromReader(stale, { startupConcurrency: 3 });
    expect(closed.concurrency()).toBe(1);
    expect(closed.guardFactor()).toBe(1.25);
    expect(closed.botLimits().cpus).toBe(0.5);
  }, 60_000);
});
