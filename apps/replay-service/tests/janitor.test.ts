/**
 * V1 REPLAYS · PR-6 · Janitor del replay-service contra PostgreSQL REAL y un sistema de ficheros temporal.
 *
 * Cada test lleva un identificador entre corchetes que nombra su mutante de calibración
 * (apps/replay-service/scripts/replay-pr6-mutants.mjs). El reloj del janitor se inyecta; las fechas de los
 * ficheros se fijan con `utimes`. La ventana silenciosa se desactiva en cada test (inicio = fin) para que la
 * hora real de la ejecución no cambie el resultado.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { startTestDb, type TestDbHandle } from "../../api/src/testing/test-db.js";
import { seedDev } from "../../api/src/db/seeds/dev.js";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { record, type Replay } from "../../arena-engine/src/replay.js";
import { emptyArena, gunnerLoadout, scoutLoadout } from "../../arena-engine/src/fixtures.js";
import { HunterBot } from "../../arena-engine/src/stubs.js";
import { writeS9rReplay } from "../src/testing/s9r-fixture.js";
import { ReplayJanitor, type JanitorTimers } from "../src/janitor.js";
import { patchSettings } from "../../api/src/settings/system-settings.js";
import { SYSTEM_SETTINGS_REGISTRY } from "../../../packages/system-settings/registry.js";
import { DEV_USERS } from "../../api/src/db/seeds/dev.js";

const DAY = 86_400_000;
let h: TestDbHandle;
/** TD-033 · el janitor, con el rol de PostgreSQL de su servicio. */
let janitorDb: TestDbHandle["db"];
let replay: Replay;
let dir: string;
let outside: string;
let clock: Date;
const made: string[] = [];

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  janitorDb = await h.as("s9_replay");
  await initPhysics();
  replay = await record(
    {
      battleId: "bat_pr6_janitor",
      seed: "pr6_janitor",
      ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 60 }),
      map: emptyArena(),
      participants: [
        { id: "v_red", botId: "bot_red", team: "red", spec: gunnerLoadout() },
        { id: "v_blue", botId: "bot_blue", team: "blue", spec: scoutLoadout() },
      ],
    },
    (b) => {
      b.attachBot("v_red", new HunterBot("bot_red"));
      b.attachBot("v_blue", new HunterBot("bot_blue"));
    },
  );
}, 180_000);

afterAll(async () => {
  await h.stop();
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pr6-janitor-"));
  outside = mkdtempSync(join(tmpdir(), "pr6-outside-"));
  clock = new Date();
  await h.db("replay_artifacts").del();
  if (made.length) await h.db("battles").whereIn("id", made.splice(0)).del();
  await h.db("system_settings").where("key", "like", "replays.%").del();
  await h.db("replay_janitor_state").del();
  // Sin ventana silenciosa salvo en el test que la prueba.
  await set("replays.janitor.quiet_start_minute", 0);
  await set("replays.janitor.quiet_end_minute", 0);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

async function set(key: string, value: unknown): Promise<void> {
  await h
    .db("system_settings")
    .insert({ key, value: JSON.stringify(value), version: 1 })
    .onConflict("key")
    .merge({ value: JSON.stringify(value) });
}

async function battle(o: { status?: string; official?: boolean; runAttempts?: number; finishedDaysAgo?: number } = {}) {
  const [b] = await h
    .db("battles")
    .insert({
      status: o.status ?? "finished",
      official: o.official ?? false,
      mode: "deathmatch",
      map_id: "mvp-arena-01",
      map_version: 1,
      run_attempts: o.runAttempts ?? 1,
      finished_at: new Date(clock.getTime() - (o.finishedDaysAgo ?? 1) * DAY),
    })
    .returning("id");
  made.push(b.id);
  return b.id as string;
}

/** Publica un replay real (receta + vista) y su fila, con la antigüedad pedida. */
async function publish(
  battleId: string,
  o: {
    cls?: "official" | "tournament" | "practice";
    daysAgo?: number;
    protected?: boolean;
    stats?: string;
    attempt?: number;
    state?: string;
  } = {},
) {
  const attempt = o.attempt ?? 1;
  const fx = await writeS9rReplay(dir, replay, { battleId, attempt });
  await h.db("replay_artifacts").insert({
    battle_id: battleId,
    state: o.state ?? "published",
    class: o.cls ?? "practice",
    protected: o.protected ?? false,
    attempt,
    owner: "fixture",
    recipe_path: fx.path,
    recipe_sha256: fx.sha256,
    recipe_bytes: fx.recipeBytes,
    view_path: fx.viewPath,
    view_sha256: fx.viewSha256,
    view_bytes: fx.viewBytes,
    chain_hash: fx.chain,
    view_chain_hash: fx.viewChain,
    ticks: fx.ticks,
    stats_state: o.stats ?? "ready",
    created_at: new Date(clock.getTime() - (o.daysAgo ?? 0) * DAY),
  });
  await h.db("battles").where({ id: battleId }).update({ replay_ref: fx.path, replay_hash: fx.sha256 });
  return fx;
}

function janitor(extra: Partial<ConstructorParameters<typeof ReplayJanitor>[0]> = {}) {
  return new ReplayJanitor({ db: janitorDb, dir, now: () => clock, log: () => undefined, ...extra });
}

const artifact = (id: string) => h.db("replay_artifacts").where({ battle_id: id }).first();
const old = (p: string, ms: number) => {
  const t = new Date(Date.now() - ms);
  utimesSync(p, t, t);
};
const partialName = (id: string, attempt: number, kind = "s9r") => `${id}.${attempt}.0a1b2c3d.${kind}.part`;

describe("janitor PR-6 · fallo seguro", () => {
  it("[J7-deshabilitado] apagado: sólo limpia parciales muertos e incompletos; nunca toca publicados", async () => {
    // Sin fila: `replays.janitor.enabled` vale su defecto, false.
    const pub = await battle();
    const fx = await publish(pub, { daysAgo: 400 });
    const dead = await battle({ status: "failed" });
    mkdirSync(join(dir, ".partial"), { recursive: true });
    const deadPart = join(dir, ".partial", partialName(dead, 1));
    writeFileSync(deadPart, "x");
    old(deadPart, 3 * 3_600_000);
    // Parcial muerto pero escrito hace poco (dentro del TTL de 2 h): se conserva.
    const freshDead = join(dir, ".partial", partialName(dead, 1, "s9v"));
    writeFileSync(freshDead, "x");
    const incomplete = join(dir, `${randomUUID()}.1.s9r`);
    writeFileSync(incomplete, "no es un replay");
    old(incomplete, 3_600_000);

    const r = await janitor().runPass();
    expect(r.outcome).toBe("ok");
    expect(r.enabled).toBe(false);
    expect(r.partials.deleted).toBe(1);
    expect(existsSync(deadPart)).toBe(false);
    expect(existsSync(freshDead)).toBe(true);
    expect(r.reconcile.incomplete).toBe(1);
    expect(existsSync(incomplete)).toBe(false);
    expect(existsSync(join(dir, ".quarantine", incomplete.split("/").pop()!))).toBe(true);
    // El publicado de 400 días sigue intacto: fichero, fila y replay_ref.
    expect(r.retention.trashed).toBe(0);
    expect(existsSync(fx.path)).toBe(true);
    expect((await artifact(pub)).state).toBe("published");
    expect((await h.db("battles").where({ id: pub }).first()).replay_ref).toBe(fx.path);
  });

  it("[J3-batalla-en-curso] nunca retira el replay ni el parcial de una batalla no terminada", async () => {
    await set("replays.janitor.enabled", true);
    const running = await battle({ status: "running", runAttempts: 2 });
    const fx = await publish(running, { daysAgo: 400 });
    mkdirSync(join(dir, ".partial"), { recursive: true });
    const livePart = join(dir, ".partial", partialName(running, 2));
    writeFileSync(livePart, "x");
    old(livePart, 10 * 3_600_000); // aunque lleve horas sin escribirse
    const r = await janitor().runPass();
    expect(r.outcome).toBe("ok");
    expect(r.retention.skipped.battle_active).toBe(1);
    expect((await artifact(running)).state).toBe("published");
    expect(existsSync(fx.path)).toBe(true);
    expect(existsSync(livePart)).toBe(true);
  });

  it("[J4-oficial-protegido] un oficial protegido (o con retención indefinida) no caduca nunca", async () => {
    await set("replays.janitor.enabled", true);
    await set("replays.janitor.max_fraction_per_run", 0.5);
    const prot = await battle({ official: true });
    const fxp = await publish(prot, { cls: "official", daysAgo: 4000, protected: true });
    // Oficial NO protegido con retención indefinida (0, el defecto): tampoco.
    const indef = await battle({ official: true });
    const fxi = await publish(indef, { cls: "official", daysAgo: 4000 });
    // Oficial por la batalla aunque la fila diga «practice»: gana la clase más protectora.
    const disguised = await battle({ official: true });
    await publish(disguised, { cls: "practice", daysAgo: 4000 });
    const r = await janitor().runPass();
    expect(r.retention.skipped.protected).toBe(1);
    expect(r.retention.skipped.official_indefinite).toBe(2);
    expect(r.retention.trashed).toBe(0);
    for (const id of [prot, indef, disguised]) expect((await artifact(id)).state).toBe("published");
    expect(existsSync(fxp.path) && existsSync(fxi.path)).toBe(true);
  });

  it("[J5-symlink] un enlace simbólico hacia fuera del volumen no se sigue, no se mueve y no se borra", async () => {
    await set("replays.janitor.enabled", true);
    const id = await battle();
    const fx = await publish(id, { daysAgo: 400 });
    // La receta publicada se sustituye por un enlace a un fichero de FUERA del volumen.
    const victim = join(outside, "victima.txt");
    writeFileSync(victim, "no tocar");
    rmSync(fx.path);
    symlinkSync(victim, fx.path);
    // Un parcial «muerto» que es un enlace a fuera.
    mkdirSync(join(dir, ".partial"), { recursive: true });
    const victim2 = join(outside, "victima2.txt");
    writeFileSync(victim2, "no tocar");
    const linkPart = join(dir, ".partial", partialName(randomUUID(), 1));
    symlinkSync(victim2, linkPart);
    const r = await janitor().runPass();
    expect(r.retention.skipped.unsafe_path).toBe(1);
    expect((await artifact(id)).state).toBe("published"); // la BD tampoco cambia
    expect(r.partials.unsafe).toBe(1);
    expect(readFileSync(victim, "utf8")).toBe("no tocar");
    expect(readFileSync(victim2, "utf8")).toBe("no tocar");
    expect(existsSync(linkPart)).toBe(true);
  });

  it("[J5b-papelera-enlace] si `.trash` es un enlace a fuera del volumen, la pasada no mueve ni borra nada", async () => {
    await set("replays.janitor.enabled", true);
    const id = await battle();
    const fx = await publish(id, { daysAgo: 400 });
    symlinkSync(outside, join(dir, ".trash"));
    const r = await janitor().runPass();
    expect(r.outcome).toBe("error");
    expect(r.errors.join(",")).toContain("unsafe:subdir_unsafe");
    expect((await artifact(id)).state).toBe("published");
    expect(existsSync(fx.path)).toBe(true);
  });

  it("[J11-config-ilegible] una clave del janitor ilegible: la pasada no borra nada (ni parciales)", async () => {
    await set("replays.janitor.enabled", true);
    await set("replays.retention.practice_days", "treinta");
    const id = await battle();
    await publish(id, { daysAgo: 400 });
    mkdirSync(join(dir, ".partial"), { recursive: true });
    const deadPart = join(dir, ".partial", partialName(randomUUID(), 1));
    writeFileSync(deadPart, "x");
    old(deadPart, 3 * 3_600_000);
    const r = await janitor().runPass();
    expect(r.outcome).toBe("settings_unreadable");
    expect((await artifact(id)).state).toBe("published");
    expect(existsSync(deadPart)).toBe(true);
    // official_days en el hueco 1-29 también es ilegible.
    await set("replays.retention.practice_days", 30);
    await set("replays.retention.official_days", 10);
    expect((await janitor().runPass()).outcome).toBe("settings_unreadable");
  });
});

describe("janitor PR-6 · retención, papelera y purga", () => {
  it("[J8-retencion] caducados por clase a la papelera (BD y fichero), purga al vencer la papelera, auditoría", async () => {
    await set("replays.janitor.enabled", true);
    await set("replays.janitor.max_fraction_per_run", 0.5);
    await set("replays.retention.trash_days", 7);
    const oldPractice = await battle();
    const fxOld = await publish(oldPractice, { daysAgo: 31 });
    const fresh = await battle();
    const fxFresh = await publish(fresh, { daysAgo: 29 });
    const tourn = await battle();
    await publish(tourn, { cls: "tournament", daysAgo: 60 }); // 90 días de torneo: aún no
    const pending = await battle();
    await publish(pending, { daysAgo: 100, stats: "pending" });
    const recentRow = await battle();
    await publish(recentRow, { daysAgo: 0 });
    const before = Number((await h.db("audit_log").max({ m: "id" }).first())!.m ?? 0);

    const r = await janitor().runPass();
    expect(r.outcome).toBe("ok");
    expect(r.retention.trashed).toBe(1);
    expect(r.retention.skipped.stats_pending).toBe(1);
    const a = await artifact(oldPractice);
    expect(a.state).toBe("trashed");
    expect(a.trash_reason).toBe("retention:practice");
    expect((await h.db("battles").where({ id: oldPractice }).first()).replay_ref).toBeNull();
    expect(existsSync(fxOld.path)).toBe(false);
    expect(existsSync(join(dir, ".trash", fxOld.path.split("/").pop()!))).toBe(true);
    expect(existsSync(join(dir, ".trash", fxOld.viewPath.split("/").pop()!))).toBe(true);
    expect(existsSync(fxFresh.path)).toBe(true);
    for (const id of [fresh, tourn, pending, recentRow]) expect((await artifact(id)).state).toBe("published");
    const audits = await h.db("audit_log").where("id", ">", before).orderBy("id");
    expect(audits.filter((x) => x.action === "replay.retention.deleted").map((x) => x.target)).toEqual([
      `battle:${oldPractice}`,
    ]);
    expect(audits.filter((x) => x.action === "replay.retention.run")).toHaveLength(1);

    // Cambiar la retención afecta a lo YA existente (no hay expires_at guardado): 28 días retira el de 29.
    await set("replays.retention.practice_days", 28);
    expect((await janitor().runPass()).retention.trashed).toBe(1);
    expect((await artifact(fresh)).state).toBe("trashed");

    // Papelera: no se purga antes de 7 días; sí después.
    clock = new Date(clock.getTime() + 6 * DAY);
    expect((await janitor().runPass()).purged).toBe(0);
    clock = new Date(clock.getTime() + 2 * DAY);
    const r3 = await janitor().runPass();
    expect(r3.purged).toBe(2);
    expect((await artifact(oldPractice)).state).toBe("purged");
    expect(existsSync(join(dir, ".trash", fxOld.path.split("/").pop()!))).toBe(false);
    expect(existsSync(join(dir, ".trash", fxOld.viewPath.split("/").pop()!))).toBe(false);
  });

  it("[J9-tope] si la política exige más que el tope por pasada, aborta sin borrar «lo que cabe»", async () => {
    await set("replays.janitor.enabled", true);
    await set("replays.janitor.max_deletes_per_run", 2);
    await set("replays.janitor.max_fraction_per_run", 0.5);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(await battle());
      await publish(ids[i]!, { daysAgo: 100 });
    }
    const before = Number((await h.db("audit_log").max({ m: "id" }).first())!.m ?? 0);
    const r = await janitor().runPass();
    expect(r.outcome).toBe("blocked");
    expect(r.retention.candidates).toBe(3);
    expect(r.retention.cap).toBe(2); // min(2, ceil(0.5 × 3))
    expect(r.retention.trashed).toBe(0);
    for (const id of ids) expect((await artifact(id)).state).toBe("published");
    const blocked = await h.db("audit_log").where("id", ">", before).where({ action: "replay.retention.blocked" });
    expect(blocked).toHaveLength(1);
    // Subir el tope absoluto no basta: la fracción también limita (ceil(0.5 × 3) = 2 < 3).
    await set("replays.janitor.max_deletes_per_run", 5);
    expect((await janitor().runPass()).outcome).toBe("blocked");
    // Con 6 publicados, ceil(0.5 × 6) = 3: ya cabe y se retiran los 3.
    for (let i = 0; i < 3; i++) await publish(await battle(), { daysAgo: 1 });
    const ok = await janitor().runPass();
    expect(ok.outcome).toBe("ok");
    expect(ok.retention.trashed).toBe(3);
  });

  it("[J10-ventana] dentro de la ventana silenciosa no retira ni purga, pero sí limpia parciales", async () => {
    await set("replays.janitor.enabled", true);
    const m = clock.getUTCHours() * 60 + clock.getUTCMinutes();
    await set("replays.janitor.quiet_start_minute", m);
    await set("replays.janitor.quiet_end_minute", (m + 2) % 1440);
    const id = await battle();
    const fx = await publish(id, { daysAgo: 400 });
    mkdirSync(join(dir, ".partial"), { recursive: true });
    const deadPart = join(dir, ".partial", partialName(randomUUID(), 1));
    writeFileSync(deadPart, "x");
    old(deadPart, 3 * 3_600_000);
    const r = await janitor().runPass();
    expect(r.quiet).toBe(true);
    expect(r.retention.trashed).toBe(0);
    expect((await artifact(id)).state).toBe("published");
    expect(existsSync(fx.path)).toBe(true);
    expect(r.partials.deleted).toBe(1);
  });
});

describe("janitor PR-6 · reconciliación", () => {
  it("[J6-reconciliacion] huérfanos en ambas direcciones, incompletos y formato antiguo", async () => {
    await set("replays.janitor.enabled", true);
    // Fila publicada SIN fichero.
    const noFile = await battle();
    const fxNoFile = await publish(noFile, { daysAgo: 1 });
    rmSync(fxNoFile.path);
    // Fichero válido SIN fila (p. ej. un COMMIT que falló tras enlazar), pasada la gracia.
    const orphanBattle = await battle();
    const fxOrphan = await writeS9rReplay(dir, replay, { battleId: orphanBattle, attempt: 3 });
    old(fxOrphan.path, 3_600_000);
    old(fxOrphan.viewPath, 3_600_000);
    // Huérfano reciente (dentro de la gracia): no se toca.
    const young = await writeS9rReplay(dir, replay, { battleId: await battle(), attempt: 1 });
    // Formato anterior: se cuenta y no se toca.
    const legacy = join(dir, `${randomUUID()}.replay`);
    writeFileSync(legacy, "{}");
    old(legacy, 30 * DAY);

    const r = await janitor().runPass();
    expect(r.reconcile.missingFiles).toBe(1);
    expect(r.reconcile.orphanFiles).toBe(2); // receta y vista del huérfano
    expect(r.reconcile.quarantined).toBe(2);
    expect(existsSync(fxOrphan.path)).toBe(false);
    expect(existsSync(join(dir, ".quarantine", fxOrphan.path.split("/").pop()!))).toBe(true);
    expect(existsSync(young.path)).toBe(true);
    expect(r.reconcile.legacy).toBe(1);
    expect(existsSync(legacy)).toBe(true);
    // El estado queda en replay_janitor_state y en la auditoría.
    const st = await h.db("replay_janitor_state").first();
    expect(st.last_outcome).toBe("ok");
    expect(st.last_result.reconcile.missingFiles).toBe(1);
  });

  it("[J6b-huerfano-apagado] con el janitor apagado un huérfano VÁLIDO sólo se informa (no se mueve)", async () => {
    const orphanBattle = await battle();
    const fx = await writeS9rReplay(dir, replay, { battleId: orphanBattle, attempt: 2 });
    old(fx.path, 3_600_000);
    const r = await janitor().runPass();
    expect(r.reconcile.orphanFiles).toBeGreaterThanOrEqual(1);
    expect(r.reconcile.quarantined).toBe(0);
    expect(existsSync(fx.path)).toBe(true);
  });
});

describe("janitor PR-6 · instancia única y planificación", () => {
  it("[J1-dos-instancias] dos janitors a la vez: sólo uno trabaja, el otro termina `locked` sin tocar nada", async () => {
    await set("replays.janitor.enabled", true);
    await set("replays.janitor.max_fraction_per_run", 0.5);
    const id = await battle();
    await publish(id, { daysAgo: 100 });
    await publish(await battle(), { daysAgo: 1 });
    let release!: () => void;
    let holding!: () => void;
    const held = new Promise<void>((r) => (holding = r));
    const gate = new Promise<void>((r) => (release = r));
    const a = janitor({ owner: "A", afterLock: async () => (holding(), gate) });
    const b = janitor({ owner: "B" });
    const pa = a.runPass();
    await held;
    const rb = await b.runPass();
    expect(rb.outcome).toBe("locked");
    expect(rb.retention.trashed).toBe(0);
    expect((await artifact(id)).state).toBe("published");
    release();
    const ra = await pa;
    expect(ra.outcome).toBe("ok");
    expect(ra.retention.trashed).toBe(1);
    // Liberado el cerrojo, B ya puede trabajar.
    expect((await b.runPass()).outcome).toBe("ok");
  });

  it("[J2-frecuencia-caliente] cambiar la frecuencia por la API reprograma la próxima pasada sin reiniciar", async () => {
    const calls: { ms: number; cleared: boolean; fn: () => void }[] = [];
    const timers: JanitorTimers = {
      setTimeout: (fn, ms) => {
        const c = { ms, cleared: false, fn };
        calls.push(c);
        return c;
      },
      clearTimeout: (c) => {
        (c as { cleared: boolean }).cleared = true;
      },
    };
    const j = janitor({ timers, initialDelayMs: 1000, pollMs: 30_000 });
    await j.start();
    const pass = calls.find((c) => c.ms === 1000)!;
    expect(pass).toBeTruthy();
    pass.fn(); // primera pasada
    await new Promise((r) => setTimeout(r, 50));
    for (let i = 0; i < 100 && !calls.some((c) => c.ms === 60 * 60_000); i++)
      await new Promise((r) => setTimeout(r, 50));
    const hourly = calls.find((c) => c.ms === 60 * 60_000 && !c.cleared);
    expect(hourly, "tras la pasada se programa la siguiente a 60 min").toBeTruthy();
    const firstNext = j.nextRunAt!.getTime();

    // El admin cambia la frecuencia a 5 min por la ruta real de ajustes (PATCH), sin tocar el proceso.
    const admin = await h.db("users").where({ email: DEV_USERS.admin }).first();
    await patchSettings(
      h.db,
      SYSTEM_SETTINGS_REGISTRY,
      [{ key: "replays.janitor.interval_minutes", value: 5, expectedVersion: 0 }],
      { actorId: admin?.id ?? null },
    );
    expect(await j.checkInterval()).toBe(true);
    expect(hourly!.cleared).toBe(true);
    const fiveMin = calls[calls.length - 1]!;
    expect(fiveMin.cleared).toBe(false);
    expect(fiveMin.ms).toBeLessThanOrEqual(5 * 60_000);
    expect(j.nextRunAt!.getTime()).toBeLessThan(firstNext);
    // El estado visible para la API refleja la nueva hora (se escribe de forma asíncrona).
    let st: { next_run_at: Date } | undefined;
    for (let i = 0; i < 100; i++) {
      st = await h.db("replay_janitor_state").where({ owner: j.owner }).first();
      if (st && new Date(st.next_run_at).getTime() === j.nextRunAt!.getTime()) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(new Date(st!.next_run_at).getTime()).toBe(j.nextRunAt!.getTime());
    // Sin cambio, no se reprograma.
    expect(await j.checkInterval()).toBe(false);
    j.stop();
  });
});

describe("janitor PR-6 · revisión #355", () => {
  const nameOf = (p: string) => p.split("/").pop()!;

  it("[J12-subdir-cambiado] si `.trash` se sustituye por un enlace A MITAD de pasada, se aborta y no se borra nada fuera", async () => {
    await set("replays.janitor.enabled", true);
    await set("replays.retention.trash_days", 0);
    const id = await battle();
    const fx = await publish(id, { daysAgo: 400 });
    await h
      .db("replay_artifacts")
      .where({ battle_id: id })
      .update({
        state: "trashed",
        trashed_at: new Date(clock.getTime() - DAY),
        trash_moved_at: new Date(clock.getTime() - DAY),
      });
    await h.db("battles").where({ id }).update({ replay_ref: null });
    mkdirSync(join(dir, ".trash"), { recursive: true });
    const rn = nameOf(fx.path);
    const vn = nameOf(fx.viewPath);
    renameSync(fx.path, join(dir, ".trash", rn));
    renameSync(fx.viewPath, join(dir, ".trash", vn));
    writeFileSync(join(outside, rn), "VICTIMA-FUERA");
    writeFileSync(join(outside, vn), "VICTIMA-FUERA");
    // Sonda S1 de la revisión: el cambio se hace cuando el janitor consulta la papelera vencida.
    let swapped = false;
    const onQuery = (q: { sql: string }) => {
      if (!swapped && /"trash_moved_at" < /.test(q.sql)) {
        swapped = true;
        renameSync(join(dir, ".trash"), join(dir, ".trash-real"));
        symlinkSync(outside, join(dir, ".trash"));
      }
    };
    janitorDb.on("query", onQuery); // la conexión del janitor, no la del dueño
    let r;
    try {
      r = await janitor().runPass();
    } finally {
      janitorDb.removeListener("query", onQuery);
    }
    expect(swapped).toBe(true);
    expect(r.outcome).toBe("error");
    expect(r.errors.join(",")).toContain("unsafe:dir_changed");
    expect(r.purged).toBe(0);
    expect(readFileSync(join(outside, rn), "utf8")).toBe("VICTIMA-FUERA");
    expect(readFileSync(join(outside, vn), "utf8")).toBe("VICTIMA-FUERA");
    expect(existsSync(join(dir, ".trash-real", rn))).toBe(true);
    expect((await artifact(id)).state).toBe("trashed");
  });

  it("[J13-papelera-desde-movimiento] el plazo de la papelera cuenta desde el movimiento físico: nada se purga en la pasada en que entra", async () => {
    // Limpieza manual con el janitor APAGADO hace 30 días: papelera lógica, ficheros aún en la raíz.
    await set("replays.retention.trash_days", 7);
    const id = await battle();
    const fx = await publish(id, { daysAgo: 400 });
    await h
      .db("replay_artifacts")
      .where({ battle_id: id })
      .update({ state: "trashed", trashed_at: new Date(clock.getTime() - 30 * DAY) });
    await h.db("battles").where({ id }).update({ replay_ref: null });
    await set("replays.janitor.enabled", true);
    const r1 = await janitor().runPass();
    expect(r1.moved).toBe(2);
    expect(r1.purged).toBe(0);
    expect(existsSync(join(dir, ".trash", nameOf(fx.path)))).toBe(true);
    expect((await artifact(id)).trash_moved_at).not.toBeNull();
    clock = new Date(clock.getTime() + 6 * DAY);
    expect((await janitor().runPass()).purged).toBe(0);
    clock = new Date(clock.getTime() + 2 * DAY);
    expect((await janitor().runPass()).purged).toBe(1);
    expect((await artifact(id)).state).toBe("purged");
  });

  for (const [label, ageMs] of [
    ["fresco", 5 * 60_000],
    ["mtime-viejo", 3 * 3_600_000],
  ] as const) {
    it(`[J14-carrera-publicacion-${label}] una publicación que hace COMMIT tras la instantánea no acaba en cuarentena`, async () => {
      await set("replays.janitor.enabled", true);
      const id = await battle({ status: "running" });
      const fx = await writeS9rReplay(dir, replay, { battleId: id, attempt: 1 });
      old(fx.path, ageMs);
      old(fx.viewPath, ageMs);
      // Sonda S2: el COMMIT de finishBattle llega justo después de que el janitor lea `replay_artifacts`.
      let fired = false;
      const hooked = new Proxy(janitorDb, {
        apply(t, _this, args: unknown[]) {
          const qb = (t as unknown as (...a: unknown[]) => any)(...args);
          if (args[0] === "replay_artifacts" && !fired) {
            fired = true;
            const origThen = qb.then.bind(qb);
            qb.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
              origThen(async (rows: unknown) => {
                await h.db.transaction(async (trx) => {
                  await trx("replay_artifacts").insert({
                    battle_id: id,
                    state: "published",
                    class: "practice",
                    attempt: 1,
                    owner: "fixture",
                    recipe_path: fx.path,
                    recipe_sha256: fx.sha256,
                    recipe_bytes: fx.recipeBytes,
                    view_path: fx.viewPath,
                    view_sha256: fx.viewSha256,
                    view_bytes: fx.viewBytes,
                    chain_hash: fx.chain,
                    view_chain_hash: fx.viewChain,
                    ticks: fx.ticks,
                    created_at: clock,
                  });
                  await trx("battles").where({ id }).update({ status: "finished", replay_ref: fx.path });
                });
                return res(rows);
              }, rej);
          }
          return qb;
        },
      });
      const r = await janitor({ db: hooked as typeof h.db }).runPass();
      expect(fired).toBe(true);
      expect(r.outcome).toBe("ok");
      expect(r.reconcile.quarantined).toBe(0);
      expect((await artifact(id)).state).toBe("published");
      expect(existsSync(fx.path) && existsSync(fx.viewPath)).toBe(true);
      expect(existsSync(join(dir, ".quarantine", nameOf(fx.path)))).toBe(false);
    });
  }
});
