/**
 * V1 REPLAYS PR-6 (D-13) · Selección de replays de la copia de seguridad, contra PostgreSQL REAL, y restauración
 * que deja un replay VÁLIDO.
 *
 *  [BS1-seleccion-sql] `lib/replay-selection.sql` (la consulta que ejecuta backup.sh): oficiales y protegidos
 *     publicados SIEMPRE (aunque tengan 400 días), el resto de publicados dentro de la retención; nunca papelera,
 *     purgados ni fuera de retención.
 *  [BS2-restore-valido] cadena completa con la salida REAL de esa consulta: backup.sh copia los replays elegidos
 *     (y no `.partial/` ni `.trash/`), restore.sh los restaura y `--verify` pasa, y el replay restaurado verifica
 *     (pie, índice, cadena) con el sha256 que guarda la BD y RE-SIMULA el mismo resultado.
 * No se ejecuta ningún backup real: restic y pg_dump son falsos (fieles), psql devuelve la salida de la consulta.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestDb, type TestDbHandle } from "../../apps/api/src/testing/test-db.js";
import { seedDev } from "../../apps/api/src/db/seeds/dev.js";
import { loadRuleset } from "../../packages/game-rules/index.js";
import { initPhysics } from "../../apps/arena-engine/src/sim/physics.js";
import { record, type Replay } from "../../apps/arena-engine/src/replay.js";
import { emptyArena, gunnerLoadout, scoutLoadout } from "../../apps/arena-engine/src/fixtures.js";
import { HunterBot } from "../../apps/arena-engine/src/stubs.js";
import { writeS9rReplay } from "../../apps/replay-service/src/testing/s9r-fixture.js";
import { verifyFile } from "../../apps/replay-service/src/s9r/verify.js";
import { verifyRecipePath } from "../../apps/replay-service/src/recipe-verify.js";
import { writeFakePgDumpOk, writeFakePsql, writeFakeResticFaithful } from "./fake-psql.js";

const here = dirname(fileURLToPath(import.meta.url));
const BACKUP = join(here, "..", "backup", "backup.sh");
const RESTORE = join(here, "..", "backup", "restore.sh");
const SQL = readFileSync(join(here, "..", "backup", "lib", "replay-selection.sql"), "utf8");
const DAY = 86_400_000;

let h: TestDbHandle;
let replay: Replay;
let root: string;
let replaysDir: string;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  await initPhysics();
  replay = await record(
    {
      battleId: "bat_pr6_backup",
      seed: "pr6_backup",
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
  root = mkdtempSync(join(tmpdir(), "pr6-backup-"));
  replaysDir = join(root, "replays");
  mkdirSync(replaysDir);
}, 180_000);

afterAll(async () => {
  await h.stop();
  rmSync(root, { recursive: true, force: true });
});

const ids: Record<string, string> = {};
const shas: Record<string, string> = {};

async function make(
  name: string,
  o: { cls?: string; official?: boolean; protected?: boolean; daysAgo: number; state?: string },
): Promise<void> {
  const [b] = await h
    .db("battles")
    .insert({
      status: "finished",
      official: o.official ?? false,
      mode: "deathmatch",
      map_id: "mvp-arena-01",
      map_version: 1,
    })
    .returning("id");
  const fx = await writeS9rReplay(replaysDir, replay, { battleId: b.id, attempt: 1 });
  await h.db("replay_artifacts").insert({
    battle_id: b.id,
    state: o.state ?? "published",
    class: o.cls ?? "practice",
    protected: o.protected ?? false,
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
    stats_state: "ready",
    created_at: new Date(Date.now() - o.daysAgo * DAY),
  });
  ids[name] = b.id;
  shas[name] = fx.sha256;
}

async function selection(retentionDays: number): Promise<string[]> {
  // La SELECT principal, entre `\\if :s9_has_artifacts` y `\\else` (las metaórdenes son de psql, no de knex).
  const start = SQL.indexOf("\\if :s9_has_artifacts\n") + "\\if :s9_has_artifacts\n".length;
  const main = SQL.slice(start, SQL.indexOf("\n\\else"));
  const r = await h.db.raw(main.replace(/:retention_days\b/g, String(retentionDays)));
  return r.rows.map((x: Record<string, string>) => Object.values(x)[0]);
}

describe("PR-6 · selección del backup por replay_artifacts (D-13)", () => {
  it("[BS1-seleccion-sql] oficiales y protegidos siempre; el resto por retención; nunca papelera ni purgados", async () => {
    await make("official400", { cls: "official", official: true, protected: true, daysAgo: 400 });
    await make("officialByBattle", { cls: "practice", official: true, daysAgo: 400 });
    await make("protected400", { protected: true, daysAgo: 400 });
    await make("recent", { daysAgo: 5 });
    await make("old", { daysAgo: 200 });
    await make("trashed", { daysAgo: 5, state: "trashed" });
    const lines = await selection(180);
    // 4.ª columna: imprescindible (oficial por clase o por batalla, o protegido) ⇒ si falta, error del backup.
    const want = [
      `${ids.official400} 1 1 1`,
      `${ids.officialByBattle} 1 1 1`,
      `${ids.protected400} 1 1 1`,
      `${ids.recent} 1 1 0`,
    ].sort();
    expect(lines).toEqual(want);
    // Con más retención entra el antiguo; la papelera nunca.
    expect(await selection(365)).toContain(`${ids.old} 1 1 0`);
    expect((await selection(36500)).some((l) => l.startsWith(ids.trashed!))).toBe(false);
  });

  it("[BS2-restore-valido] backup con la selección real → restore → --verify pasa y el replay restaurado es válido", async () => {
    const lines = await selection(180);
    const fakebin = join(root, "bin");
    const store = join(root, "store");
    mkdirSync(fakebin, { recursive: true });
    mkdirSync(store, { recursive: true });
    for (const d of ["maps", "bot-sources", "assets", "secrets", "metrics"])
      mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "secrets", "restic_password.txt"), "x-restic", { mode: 0o600 });
    writeFileSync(join(root, "secrets", "postgres_password.txt"), "x-pg", { mode: 0o600 });
    // Ruido que NUNCA debe entrar en la copia.
    mkdirSync(join(replaysDir, ".partial"), { recursive: true });
    writeFileSync(join(replaysDir, ".partial", `${ids.recent}.2.0a1b2c3d.s9r.part`), "parcial");
    mkdirSync(join(replaysDir, ".trash"), { recursive: true });
    writeFileSync(join(replaysDir, ".trash", `${ids.trashed}.1.s9r`), "papelera");
    writeFakePsql(fakebin, lines);
    writeFakePgDumpOk(fakebin);
    writeFakeResticFaithful(fakebin, store);
    const env = {
      ...process.env,
      PATH: `${fakebin}:${process.env.PATH}`,
      RESTIC_REPOSITORY: "/tmp/fake-repo",
      RESTIC_PASSWORD_FILE: join(root, "secrets", "restic_password.txt"),
      PGPASSWORD_FILE: join(root, "secrets", "postgres_password.txt"),
      MAPS_DIR: join(root, "maps"),
      BOT_SOURCES_DIR: join(root, "bot-sources"),
      REPLAYS_DIR: replaysDir,
      ASSETS_DIR: join(root, "assets"),
      SECRETS_DIR: join(root, "secrets"),
      WORK_DIR: join(root, "work"),
      METRICS_DIR: join(root, "metrics"),
    } as Record<string, string>;
    const out = execFileSync("bash", [BACKUP], { encoding: "utf8", env });
    expect(out).toContain("backup SUCCESS");
    const dest = join(root, "restored");
    execFileSync("bash", [RESTORE, "--restore", dest], { encoding: "utf8", env });
    execFileSync("bash", [RESTORE, "--verify", dest], { encoding: "utf8", env });
    const restored = execSync(`find "${dest}" -path '*/staging/replays/*' -type f`, { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean);
    const names = restored.map((p) => p.split("/").pop()!).sort();
    // 4 replays seleccionados × (receta + vista); nada de .partial/.trash ni el antiguo/papelera.
    const want = ["official400", "officialByBattle", "protected400", "recent"]
      .flatMap((k) => [`${ids[k]}.1.s9r`, `${ids[k]}.1.s9v`])
      .sort();
    expect(names).toEqual(want);
    // El replay restaurado es VÁLIDO: integridad con el sha de la BD y re-simulación que coincide.
    const recipe = restored.find((p) => p.endsWith(`${ids.official400}.1.s9r`))!;
    const integrity = await verifyFile(recipe, { expectSha256: shas.official400 });
    expect(integrity.ok, JSON.stringify(integrity.error ?? null)).toBe(true);
    const { verification } = await verifyRecipePath(recipe);
    expect(verification.rejected).toBeNull();
    expect(verification.matches).toBe(true);
  });
});
