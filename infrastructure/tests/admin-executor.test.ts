/**
 * V1 ADM-6 · `admin-executor.sh` (el ejecutor de «Backups» del contenedor `backup`) de VERDAD: bash real, el
 * `restore.sh` real, PostgreSQL REAL (embebido) y dobles fieles de psql/pg_dump/pg_restore/restic (fake-pg-tools.ts)
 * que ejecutan el SQL de verdad y guardan snapshots de verdad en disco. Las órdenes las crea el servicio REAL de la
 * API (services/admin-backups.ts), igual que desde la web.
 *
 * Casos (cada uno con su mutante en scripts/adm6-mutants.py):
 *  [ADM6_EXEC_BACKUP_RUN]          copia ahora ⇒ snapshot nuevo, orden `done` y lista publicada (sin rutas).
 *  [ADM6_EXEC_ENSAYO_AISLADO]      el ensayo valida recuentos, migraciones y sha256 de replays y NO toca la BD viva.
 *  [ADM6_EXEC_SIN_COPIA_PREVIA]    sin copia previa verificada la restauración viva se rechaza sin tocar nada.
 *  [ADM6_EXEC_FALLO_A_MITAD]       un fallo tras confirmar la BD vuelve a la copia previa (BD y volúmenes).
 *  [ADM6_EXEC_RESTAURACION_VIVA]   restauración viva completa: datos del snapshot, auditoría reescrita, sale del
 *                                  mantenimiento.
 *  [ADM6_EXEC_MANTENIMIENTO_AJENO] una restauración sin el mantenimiento ligado a ella no toca nada.
 *  [ADM6_EXEC_CERROJO]             con otra copia en marcha (cerrojo del cron) no se ejecuta nada a la vez.
 *  [ADM6_EXEC_SIN_CREDENCIALES]    ninguna credencial en argv, salidas, resultados, auditoría ni estado publicado.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestDb, type TestDbHandle } from "../../apps/api/src/testing/test-db.js";
import { seedDev, DEV_USERS } from "../../apps/api/src/db/seeds/dev.js";
import {
  backupsOverview,
  requestBackupOperation,
  requestLiveRestore,
  liveRestoreTarget,
} from "../../apps/api/src/services/admin-backups.js";
import { writeFakePgTools, writeStubBackupSh } from "./fake-pg-tools.js";

const here = dirname(fileURLToPath(import.meta.url));
const EXECUTOR = join(here, "..", "backup", "admin-executor.sh");
const RESTORE = join(here, "..", "backup", "restore.sh");
const BASH = "/bin/bash";

const PG_SECRET = `pgsecret-${randomBytes(8).toString("hex")}`;
const RESTIC_SECRET = `resticsecret-${randomBytes(8).toString("hex")}`;
const VOLATILE = new Set([
  "audit_log",
  "admin_operations",
  "maintenance_state",
  "backup_executor_state",
  "api_usage",
  "sessions",
  "session_refresh_tokens",
  "jobs",
  "replay_janitor_state",
  "knex_migrations_lock",
]);

let h: TestDbHandle;
let root: string;
let fakebin: string;
let vol: { maps: string; bot_sources: string; assets: string; replays: string };
let adminId: string;
const outputs: string[] = [];

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${fakebin}:${process.env.PATH}`,
    HOME: join(root, "home"),
    FAKE_PG_URL: h.url,
    PGHOST: "db-de-prueba",
    PGUSER: "arena",
    PGDATABASE: "arena",
    PGPASSWORD_FILE: join(root, "pg_password"),
    RESTIC_PASSWORD_FILE: join(root, "restic_password"),
    RESTIC_REPOSITORY: join(root, "repo"),
    RESTIC_HOSTNAME: "adm6-host",
    BACKUP_SH: join(root, "backup.sh"),
    RESTORE_SH: RESTORE,
    MAPS_DIR: vol.maps,
    BOT_SOURCES_DIR: vol.bot_sources,
    ASSETS_DIR: vol.assets,
    REPLAYS_DIR: vol.replays,
    RESTORE_TARGET_MAPS: vol.maps,
    RESTORE_TARGET_BOT_SOURCES: vol.bot_sources,
    RESTORE_TARGET_ASSETS: vol.assets,
    RESTORE_TARGET_REPLAYS: vol.replays,
    EXEC_WORK_DIR: join(root, "exec-work"),
    METRICS_DIR: join(root, "metrics"),
    EXEC_ONCE: "1",
    EXEC_POLL_SECONDS: "0",
    EXEC_SNAPSHOTS_EVERY: "0",
    EXEC_QUIESCE_TIMEOUT: "5",
    BACKUP_CRON: "15 4 * * *",
    ...extra,
  };
}

function runExec(extra: Record<string, string> = {}) {
  const r = spawnSync(BASH, [EXECUTOR], { env: env(extra), encoding: "utf8", timeout: 240_000 });
  outputs.push(`${r.stdout}\n${r.stderr}`);
  return r;
}

async function opRow(id: string) {
  return h.db("admin_operations").where({ id }).first();
}
async function setting(key: string) {
  return h.db("system_settings").where({ key }).first();
}
async function maintenance() {
  return h.db("maintenance_state").first();
}
function restoreArgs(): string[][] {
  const f = join(fakebin, "pg_restore.args");
  return existsSync(f)
    ? readFileSync(f, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
}
const cleanRuns = () => restoreArgs().filter((a) => a.includes("--clean")).length;

/** Huella de la BD viva (todas las tablas de public salvo las volátiles). */
async function fingerprint(): Promise<string> {
  const tables = (await h.db.raw("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"))
    .rows as { tablename: string }[];
  const parts: string[] = [];
  for (const { tablename } of tables) {
    if (VOLATILE.has(tablename)) continue;
    const r = await h.db.raw(
      `SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS m FROM public."${tablename}" t`,
    );
    parts.push(`${tablename}:${r.rows[0].m}`);
  }
  return parts.join(";");
}

async function heartbeatFresh() {
  await h.db("backup_executor_state").update({ heartbeat_at: h.db.fn.now() });
}

async function addReplay(name: string, content: string) {
  const [b] = await h
    .db("battles")
    .insert({ status: "finished", mode: "deathmatch", map_id: "mvp-arena-01", map_version: 1 })
    .returning("id");
  const file = `${b.id}.1.s9r`;
  writeFileSync(join(vol.replays, file), content);
  await h.db("replay_artifacts").insert({
    battle_id: b.id,
    class: "practice",
    attempt: 1,
    owner: "adm6",
    recipe_path: file,
    recipe_sha256: createHash("sha256").update(content).digest("hex"),
    recipe_bytes: Buffer.byteLength(content),
    chain_hash: "c".repeat(64),
    ticks: 10,
    stats_state: "ready",
  });
  return file;
}

let S1: string;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  adminId = (await h.db("users").where({ email: DEV_USERS.admin }).first()).id;
  root = mkdtempSync(join(tmpdir(), "adm6-exec-"));
  fakebin = join(root, "bin");
  mkdirSync(fakebin);
  writeFakePgTools(fakebin);
  writeStubBackupSh(join(root, "backup.sh"));
  writeFileSync(join(root, "pg_password"), PG_SECRET, { mode: 0o600 });
  writeFileSync(join(root, "restic_password"), RESTIC_SECRET, { mode: 0o600 });
  mkdirSync(join(root, "home"));
  vol = {
    maps: join(root, "vol", "maps"),
    bot_sources: join(root, "vol", "bot_sources"),
    assets: join(root, "vol", "assets"),
    replays: join(root, "vol", "replays"),
  };
  for (const d of Object.values(vol)) mkdirSync(d, { recursive: true });
  writeFileSync(join(vol.maps, "m1.json"), '{"mapa":"original"}');
  writeFileSync(join(vol.assets, "a1.png"), "png-original");
  await addReplay("r1", "replay-uno");
  await h.db("system_settings").insert({ key: "adm6.marker_a", value: JSON.stringify(true) });
}, 180_000);

afterAll(async () => {
  await h?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("ADM-6 · admin-executor.sh contra PG real y dobles fieles", () => {
  it("[ADM6_EXEC_BACKUP_RUN] copia ahora: snapshot nuevo, orden done y lista de snapshots publicada sin rutas", async () => {
    const first = runExec();
    expect(first.status, first.stderr).toBe(0);
    const st0 = await h.db("backup_executor_state").first();
    expect(st0.heartbeat_at).not.toBeNull();
    expect(st0.schedule).toBe("15 4 * * *");

    const op = await requestBackupOperation(h.db, { actorId: adminId }, "backup.run", {});
    const r = runExec();
    expect(r.status, r.stderr).toBe(0);
    const row = await opRow(op.id);
    expect(row.status, `${JSON.stringify(row.result)}\n${r.stderr.slice(-3000)}`).toBe("done");
    expect(row.result.exitCode).toBe(0);
    expect(row.result.snapshotId).toMatch(/^[0-9a-f]{64}$/);
    S1 = row.result.snapshotId;
    const st = await h.db("backup_executor_state").first();
    const snap = (st.snapshots as { id: string; tags: string[] }[]).find((s) => s.id === S1);
    expect(snap?.tags).toContain("s9-arena-data");
    expect(JSON.stringify(st.snapshots)).not.toContain(root);
    expect(st.repo.ok).toBe(true);
    // Auditoría: la toma y el final, del ejecutor.
    const acts = (
      await h
        .db("audit_log")
        .where({ target: `operation:${op.id}` })
        .orderBy("id")
    ).map((a) => a.action);
    expect(acts).toEqual(["admin.op.requested", "admin.op.started", "admin.op.succeeded"]);
  });

  it("[ADM6_EXEC_ENSAYO_AISLADO] el ensayo verifica recuentos, migraciones y replays y NO toca la BD viva ni los volúmenes", async () => {
    await h.db("system_settings").insert({ key: "adm6.marker_b", value: JSON.stringify(true) });
    const before = await fingerprint();
    const cleanBefore = cleanRuns();
    const mapsBefore = readFileSync(join(vol.maps, "m1.json"), "utf8");
    await heartbeatFresh();
    const op = await requestBackupOperation(h.db, { actorId: adminId }, "restore.rehearsal", { snapshotId: S1 });
    const r = runExec();
    expect(r.status, r.stderr).toBe(0);
    const row = await opRow(op.id);
    expect(row.status, JSON.stringify(row.result)).toBe("done");
    expect(row.result.isolated).toBe(true);
    expect(row.result.manifest).toBe("ok");
    expect(row.result.migrations.compatible).toBe(true);
    expect(row.result.tables.users).toBeGreaterThan(0);
    expect(row.result.replays).toMatchObject({ files: 1, verified: 1, mismatched: 0 });
    // La BD viva y los volúmenes, intactos: ni un pg_restore --clean ni un cambio de datos.
    expect(await fingerprint()).toBe(before);
    expect(cleanRuns()).toBe(cleanBefore);
    expect(await setting("adm6.marker_b")).toBeTruthy();
    expect(readFileSync(join(vol.maps, "m1.json"), "utf8")).toBe(mapsBefore);
    expect(readdirSync(join(root, "exec-work")).filter((f) => f === "rehearsal")).toEqual([]);
  });

  it("[ADM6_EXEC_SIN_COPIA_PREVIA] sin copia previa verificada la restauración viva se rechaza sin tocar nada", async () => {
    await heartbeatFresh();
    const before = await fingerprint();
    const cleanBefore = cleanRuns();
    const { snapshot } = await liveRestoreTarget(h.db, { snapshotId: S1 });
    const { operation } = await requestLiveRestore(h.db, { actorId: adminId }, snapshot);
    expect((await maintenance()).active).toBe(true);
    const r = runExec({ FAKE_BACKUP_RC: "1" });
    expect(r.status, r.stderr).toBe(0);
    const row = await opRow(operation.id);
    expect(row.status).toBe("failed");
    expect(row.result.touched).toBe(false);
    expect(row.result.error).toMatch(/copia previa/);
    expect(cleanRuns()).toBe(cleanBefore);
    expect(await fingerprint()).toBe(before);
    expect(await setting("adm6.marker_b")).toBeTruthy();
    // Nada tocado ⇒ sale del mantenimiento que activó la orden.
    expect((await maintenance()).active).toBe(false);
  });

  it("[ADM6_EXEC_FALLO_A_MITAD] un fallo tras confirmar la BD (volúmenes) vuelve a la copia previa: BD y volúmenes", async () => {
    await heartbeatFresh();
    // Conflicto inyectado en un volumen: donde el snapshot trae el FICHERO maps/m1.json, el vivo tiene un DIRECTORIO.
    rmSync(join(vol.maps, "m1.json"));
    mkdirSync(join(vol.maps, "m1.json"));
    writeFileSync(join(vol.maps, "m1.json", "dentro.txt"), "vivo");
    const { snapshot } = await liveRestoreTarget(h.db, { snapshotId: S1 });
    const { operation } = await requestLiveRestore(h.db, { actorId: adminId }, snapshot);
    const r = runExec();
    expect(r.status, r.stderr).toBe(0);
    const row = await opRow(operation.id);
    expect(row.status, JSON.stringify(row.result)).toBe("failed");
    expect(row.result.appliedDb).toBe(true); // la BD del snapshot SÍ llegó a confirmarse…
    expect(row.result.rolledBack).toBe(true); // …y se volvió a la copia previa
    expect(row.result.precopySnapshotId).toMatch(/^[0-9a-f]{64}$/);
    // Estado = copia previa: el marcador posterior al snapshot sigue (la BD del snapshot no lo tenía).
    expect(await setting("adm6.marker_b")).toBeTruthy();
    expect(readFileSync(join(vol.maps, "m1.json", "dentro.txt"), "utf8")).toBe("vivo");
    const phases = (
      await h.db("audit_log").where({ action: "backup.restore.applied", target: `operation:${operation.id}` })
    ).map((a) => a.detail.phase);
    expect(phases).toContain("precopy");
    expect((await maintenance()).active).toBe(false);
    rmSync(join(vol.maps, "m1.json"), { recursive: true });
    writeFileSync(join(vol.maps, "m1.json"), '{"mapa":"cambiado"}');
  });

  it("[ADM6_EXEC_RESTAURACION_VIVA] restauración viva: datos del snapshot, copia previa, auditoría reescrita y fuera del mantenimiento", async () => {
    await heartbeatFresh();
    const { snapshot } = await liveRestoreTarget(h.db, { snapshotId: S1 });
    const { operation } = await requestLiveRestore(h.db, { actorId: adminId }, snapshot);
    const r = runExec();
    expect(r.status, r.stderr).toBe(0);
    const row = await opRow(operation.id);
    expect(row.status, JSON.stringify(row.result)).toBe("done");
    expect(row.result.rolledBack).toBe(false);
    expect(row.result.verify.mismatches).toBe(0);
    expect(row.result.verify.volumes).toBe(true);
    // BD = snapshot: marcador A sí, B (posterior) no. Volúmenes = snapshot.
    expect(await setting("adm6.marker_a")).toBeTruthy();
    expect(await setting("adm6.marker_b")).toBeUndefined();
    expect(readFileSync(join(vol.maps, "m1.json"), "utf8")).toBe('{"mapa":"original"}');
    // La copia previa existe y es restaurable desde la web (está en la lista publicada).
    const st = await h.db("backup_executor_state").first();
    expect((st.snapshots as { id: string }[]).some((s) => s.id === row.result.precopySnapshotId)).toBe(true);
    // La auditoría sobrevive a la propia restauración: reescrita dentro de la transacción y copiada en el resultado.
    const audit = await h
      .db("audit_log")
      .where({ target: `operation:${operation.id}` })
      .orderBy("id");
    const rewritten = audit.filter((a) => a.detail.rewrittenAfterRestore === true).map((a) => a.action);
    expect(rewritten).toEqual(expect.arrayContaining(["admin.op.requested", "admin.op.confirmed"]));
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["backup.restore.applied", "admin.op.succeeded"]),
    );
    expect(row.result.auditCopy.map((a: { action: string }) => a.action)).toEqual(
      expect.arrayContaining(["admin.op.requested", "admin.op.confirmed"]),
    );
    expect((await maintenance()).active).toBe(false);
    const exits = await h
      .db("audit_log")
      .where({ action: "maintenance.exit" })
      .whereRaw("detail->>'operationId' = ?", [operation.id]);
    expect(exits).toHaveLength(1);
  });

  it("[ADM6_EXEC_MANTENIMIENTO_AJENO] sin el mantenimiento ligado a la orden no se toca nada", async () => {
    const cleanBefore = cleanRuns();
    const before = await fingerprint();
    const [op] = await h
      .db("admin_operations")
      .insert({
        kind: "restore.live",
        params: JSON.stringify({ snapshotId: S1, exitMaintenance: true }),
        status: "pending",
      })
      .returning("id");
    const r = runExec();
    expect(r.status, r.stderr).toBe(0);
    const row = await opRow(op.id);
    expect(row.status).toBe("failed");
    expect(row.result.error).toBe("maintenance_not_bound");
    expect(cleanRuns()).toBe(cleanBefore);
    expect(await fingerprint()).toBe(before);
  });

  it("[ADM6_EXEC_CERROJO] con otra copia en marcha (el cerrojo del cron) la orden no se ejecuta a la vez", async () => {
    await heartbeatFresh();
    const lock = join(root, "metrics", ".s9-backup.lock");
    mkdirSync(dirname(lock), { recursive: true });
    const holder = spawn("flock", [lock, "sleep", "20"], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 500));
      const before = readdirSync(join(root, "repo", "snapshots")).length;
      const op = await requestBackupOperation(h.db, { actorId: adminId }, "backup.run", {});
      const r = runExec({ EXEC_LOCK_TIMEOUT: "1" });
      expect(r.status, r.stderr).toBe(0);
      const row = await opRow(op.id);
      expect(row.status).toBe("failed");
      expect(row.result.error).toMatch(/cerrojo/);
      expect(readdirSync(join(root, "repo", "snapshots")).length).toBe(before);
    } finally {
      holder.kill();
    }
  });

  it("[ADM6_EXEC_SIN_CREDENCIALES] ninguna credencial en argv, salidas, resultados, auditoría ni estado publicado", async () => {
    const texts: string[] = [...outputs];
    for (const f of readdirSync(fakebin).filter((n) => n.endsWith(".args")))
      texts.push(readFileSync(join(fakebin, f), "utf8"));
    const ops = await h.db("admin_operations").select("params", "result", "impact");
    texts.push(JSON.stringify(ops));
    texts.push(JSON.stringify(await h.db("audit_log").select("detail", "target", "action")));
    texts.push(JSON.stringify(await h.db("backup_executor_state").first()));
    await heartbeatFresh();
    texts.push(JSON.stringify(await backupsOverview(h.db)));
    expect(texts.length).toBeGreaterThan(8);
    // La prueba es capaz de ponerse roja: el psql falso SÍ ve la contraseña (en su entorno, no en argv).
    expect(outputs.join("")).toContain("orden");
    for (const t of texts) {
      expect(t).not.toContain(PG_SECRET);
      expect(t).not.toContain(RESTIC_SECRET);
    }
  });
});
