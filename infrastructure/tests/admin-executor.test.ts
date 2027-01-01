/**
 * V1 ADM-6 · `admin-executor.sh` (el ejecutor de «Backups» del contenedor `backup`) de VERDAD: bash real, el
 * `restore.sh` real, PostgreSQL REAL (embebido) y dobles fieles de psql/pg_dump/pg_restore/restic (fake-pg-tools.ts)
 * que ejecutan el SQL de verdad y guardan snapshots de verdad en disco. Las órdenes las crea el servicio REAL de la
 * API (services/admin-backups.ts), igual que desde la web. Cada caso tiene su mutante en scripts/adm6-mutants.py.
 *
 *  [ADM6_EXEC_BACKUP_RUN]              copia ahora ⇒ snapshot nuevo, orden `done` y lista publicada (sin rutas).
 *  [F3_02_LISTA_ANTES_DE_CERRAR]       al darse por terminada una orden, la lista ya tiene la copia que hizo.
 *  [F3_02_PUBLICACION_FALLIDA]         si no se puede publicar o restic no contesta, la orden se cierra igual.
 *  [V10_TAMANO]                        el tamaño de cada copia consta aunque restic no guarde el resumen (< 0.17).
 *  [V10_LATIDO]                        pedir los tamaños no deja caducar el latido ni se atasca en las que fallan.
 *  [ADM6_EXEC_ENSAYO_AISLADO]          el ensayo valida recuentos, migraciones y replays y NO toca la BD viva.
 *  [ADM6_EXEC_SIN_RESTOS]              tras cada orden (bien o mal) el directorio de trabajo queda vacío (REV359-F6).
 *  [ADM6_EXEC_SIN_COPIA_PREVIA]        sin copia previa verificada la restauración viva no toca nada.
 *  [ADM6_EXEC_QUIESCE_LARGO]           un build de más de 5 min cuenta como en juego (REV359-F3).
 *  [ADM6_EXEC_SIN_CONFIRMACION]        sin la confirmación de un admin activo no se toca nada (REV359-P3c).
 *  [ADM6_EXEC_OTRA_VERSION]            un snapshot de otra versión de esquema se rechaza (REV359-F5).
 *  [ADM6_EXEC_POSTVERIFY_MIGRACIONES]  y si se colara, la verificación posterior lo detecta y vuelve atrás (F5).
 *  [ADM6_EXEC_FALLO_A_MITAD]           un fallo tras confirmar la BD vuelve a la copia previa, volúmenes IDÉNTICOS (F4).
 *  [ADM6_EXEC_VUELTA_ATRAS_HONESTA]   si la vuelta atrás no queda idéntica, no se declara éxito y el mantenimiento sigue.
 *  [ADM6_EXEC_AUDITORIA_CONSERVADA]    la auditoría posterior al snapshot se conserva con su id y fecha (REV359-F7).
 *  [ADM6_EXEC_RESTAURACION_VIVA]       restauración viva completa y salida del mantenimiento.
 *  [ADM6_EXEC_MANTENIMIENTO_AJENO]     sin el mantenimiento ligado a la orden no se toca nada.
 *  [ADM6_EXEC_CERROJO]                 con otra copia en marcha (cerrojo del cron) no se ejecuta nada a la vez.
 *  [ADM6_EXEC_LEASE_HUERFANO]          si el ejecutor muere, el lease caduca y la web sale (REV359-F1).
 *  [ADM6_EXEC_SIN_CREDENCIALES]        ninguna credencial en argv, salidas, resultados, auditoría ni estado.
 *  [LOTEB_W14_EJECUTOR]                W-14 · la hora y la retención guardadas en la web llegan al crontab, a la copia y a lo
 *                                     publicado; un valor inválido o unos ajustes ilegibles dejan el último horario válido.
 *  [ADM6_EXEC_LATIDO_VOLATIL]         R361 · con el worker vivo (latido tras el COMMIT), restaurar un snapshot SIN latido
 *                                     termina en `done`: el latido es volátil y no cuenta en la verificación.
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
  exitMaintenance,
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
  // R361 (ADM-8) · latido del worker: estado de proceso (el ejecutor tampoco lo cuenta).
  "service_heartbeats",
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
    CRONTAB_FILE: join(root, "crontab"),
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
let S_OTRA: string;
const WORK = () => join(root, "exec-work");
const workLeft = () => (existsSync(WORK()) ? readdirSync(WORK()) : []);

/** Ejecutor con una función de bash sustituida DESPUÉS de cargarlo (sólo para aislar una defensa en su test). */
function runExecWith(override: string, extra: Record<string, string> = {}) {
  const script = `S9_ADMIN_EXECUTOR_SOURCE_ONLY=1 source ${JSON.stringify(EXECUTOR)}\n${override}\nmain`;
  const r = spawnSync(BASH, ["-c", script], { env: env(extra), encoding: "utf8", timeout: 240_000 });
  outputs.push(`${r.stdout}\n${r.stderr}`);
  return r;
}

async function backupNow(): Promise<string> {
  await heartbeatFresh();
  const op = await requestBackupOperation(h.db, { actorId: adminId }, "backup.run", {});
  const r = runExec();
  const row = await opRow(op.id);
  expect(row.status, `${JSON.stringify(row.result)}\n${r.stderr.slice(-3000)}`).toBe("done");
  return row.result.snapshotId as string;
}

async function liveRestore(snapshotId: string) {
  await heartbeatFresh();
  const { snapshot } = await liveRestoreTarget(h.db, { snapshotId });
  return (await requestLiveRestore(h.db, { actorId: adminId }, snapshot)).operation;
}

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
  mkdirSync(join(vol.maps, "carpeta"));
  writeFileSync(join(vol.maps, "carpeta", "solo-en-snapshot.json"), '{"mapa":"antiguo"}');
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
    const acts = (
      await h
        .db("audit_log")
        .where({ target: `operation:${op.id}` })
        .orderBy("id")
    ).map((a) => a.action);
    expect(acts).toEqual(["admin.op.requested", "admin.op.started", "admin.op.succeeded"]);
  });

  it("[V10_TAMANO] con un restic que no guarda el resumen, el tamaño de cada copia sale de `restic stats`, una vez", async () => {
    const statsCalls = () =>
      readFileSync(join(fakebin, "restic.args"), "utf8")
        .split("\n")
        .filter((l) => l.startsWith('["stats"')).length;
    const sizeOf = async () => {
      const st = await h.db("backup_executor_state").first();
      const snap = (st.snapshots as { id: string; sizeBytes: number | null }[]).find((s) => s.id === S1);
      expect(snap).toBeTruthy();
      return snap!.sizeBytes;
    };
    const bySummary = await sizeOf();
    expect(bySummary).toBeGreaterThan(0);
    expect(statsCalls()).toBe(0); // con resumen no se pregunta nada más

    // Si restic no lo dice, sigue sin constar: nunca un tamaño inventado, y la lista se publica igual.
    const old = { FAKE_RESTIC_NO_SUMMARY: "1" };
    const failed = runExec({ ...old, FAKE_RESTIC_STATS_FAIL: "1" });
    expect(failed.status).toBe(0);
    expect(failed.stdout + failed.stderr).toContain(`restic stats falló o venció para el snapshot ${S1.slice(0, 8)}`);
    expect(await sizeOf()).toBeNull();

    // Dos publicaciones del mismo proceso: la segunda no vuelve a leer el repositorio.
    const before = statsCalls();
    const count = (await h.db("backup_executor_state").first()).snapshots.length;
    const r = runExecWith(
      `eval "real_$(declare -f publish_snapshots)"; publish_snapshots() { real_publish_snapshots; real_publish_snapshots; }`,
      old,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(await sizeOf()).toBe(bySummary);
    expect(statsCalls() - before).toBe(Math.min(count, 5));
  });

  it("[V10_LATIDO] cada consulta de tamaño renueva el latido, y las copias que siempre vencen no tapan a las demás", () => {
    // Las cinco más recientes vencen siempre (124 = timeout); la sexta contesta.
    const list = JSON.stringify(["f1", "f2", "f3", "f4", "f5", "ok"].map((id) => ({ id, sizeBytes: null })));
    const script = `S9_ADMIN_EXECUTOR_SOURCE_ONLY=1 source ${JSON.stringify(EXECUTOR)}
exec 3>&2
timeout() { local id="\${!#}"; echo "consulta $id" >&3; [ "$id" = ok ] || return 124; echo '{"total_size":7}'; }
publish_heartbeat() { echo latido >&2; }
log() { echo "$1" >&2; }
for _ in 1 2; do fill_sizes '${list}'; echo "$FILLED"; done`;
    const r = spawnSync(BASH, ["-c", script], { env: env(), encoding: "utf8", timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    const failure = (id: string) => [`consulta ${id}`, "latido", "warn"];
    expect(r.stderr.trim().split("\n")).toEqual([
      ...["f1", "f2", "f3", "f4", "f5"].flatMap(failure),
      "consulta ok",
      "latido",
      ...["f1", "f2", "f3", "f4"].flatMap(failure),
    ]);
    const sizes = r.stdout
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { sizeBytes: number | null }[]).map((s) => s.sizeBytes));
    expect(sizes).toEqual([
      [null, null, null, null, null, null],
      [null, null, null, null, null, 7],
    ]);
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
    expect(await fingerprint()).toBe(before);
    expect(cleanRuns()).toBe(cleanBefore);
    expect(await setting("adm6.marker_b")).toBeTruthy();
    expect(readFileSync(join(vol.maps, "m1.json"), "utf8")).toBe(mapsBefore);
  });

  it("[ADM6_EXEC_SIN_RESTOS] tras cada orden (bien o mal) el directorio de trabajo queda VACÍO: ningún volcado en claro", async () => {
    await heartbeatFresh();
    const ok = await requestBackupOperation(h.db, { actorId: adminId }, "restore.rehearsal", { snapshotId: S1 });
    runExec();
    expect((await opRow(ok.id)).status).toBe("done");
    expect(workLeft()).toEqual([]);
    // Un ensayo que falla a mitad (snapshot que restic no tiene) tampoco deja nada.
    const [bad] = await h
      .db("admin_operations")
      .insert({ kind: "restore.rehearsal", params: JSON.stringify({ snapshotId: "deadbeef" }), status: "pending" })
      .returning("id");
    runExec();
    expect((await opRow(bad.id)).status).toBe("failed");
    expect(workLeft()).toEqual([]);
  });

  it("[ADM6_EXEC_SIN_COPIA_PREVIA] sin copia previa verificada la restauración viva se rechaza sin tocar nada", async () => {
    const before = await fingerprint();
    const cleanBefore = cleanRuns();
    const operation = await liveRestore(S1);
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
    expect((await maintenance()).active).toBe(false);
    expect(workLeft()).toEqual([]);
  });

  it("[ADM6_EXEC_QUIESCE_LARGO] un build que lleva más de 5 min en marcha cuenta como «en juego»: no se restaura", async () => {
    const [job] = await h
      .db("jobs")
      .insert({
        kind: "bot_build",
        payload: JSON.stringify({}),
        dedupe_key: `adm6-largo:${Date.now()}`,
        status: "running",
        locked_by: "bot-manager-x",
        locked_at: h.db.raw("now() - interval '6 minutes'"),
        attempts: 1,
      })
      .returning("id");
    try {
      const cleanBefore = cleanRuns();
      const operation = await liveRestore(S1);
      runExec();
      const row = await opRow(operation.id);
      expect(row.status).toBe("failed");
      expect(row.result.touched).toBe(false);
      expect(row.result.error).toMatch(/en juego/);
      expect(cleanRuns()).toBe(cleanBefore);
    } finally {
      await h.db("jobs").where({ id: job.id }).update({ status: "done", locked_by: null });
    }
  });

  it("[ADM6_EXEC_SIN_CONFIRMACION] una orden sin la confirmación de un admin activo no toca nada", async () => {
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
    // Alguien con el rol de BD liga el mantenimiento a la orden (lo que la API sólo hace tras reautenticación y frase).
    await h
      .db("maintenance_state")
      .update({ active: true, reason: "restore", operation_id: op.id, started_at: h.db.fn.now() });
    runExec();
    const row = await opRow(op.id);
    expect(row.status).toBe("failed");
    expect(row.result.error).toMatch(/confirmó un administrador/);
    expect(cleanRuns()).toBe(cleanBefore);
    expect(await fingerprint()).toBe(before);
    expect((await maintenance()).active).toBe(false);
  });

  it("[ADM6_EXEC_OTRA_VERSION] un snapshot de otra versión de esquema se rechaza sin tocar nada", async () => {
    await h.db("knex_migrations").insert({ name: "999_adm6_futura", batch: 99, migration_time: new Date() });
    S_OTRA = await backupNow();
    await h.db("knex_migrations").where({ name: "999_adm6_futura" }).del();
    await h.db("system_settings").insert({ key: "adm6.posterior_otra", value: JSON.stringify(true) });
    const cleanBefore = cleanRuns();
    const operation = await liveRestore(S_OTRA);
    runExec();
    const row = await opRow(operation.id);
    expect(row.status).toBe("failed");
    expect(row.result.touched).toBe(false);
    expect(row.result.error).toMatch(/migraciones del snapshot no son las de esta versión/);
    expect(cleanRuns()).toBe(cleanBefore);
    expect(await setting("adm6.posterior_otra")).toBeTruthy();
    expect((await maintenance()).active).toBe(false);
  });

  it("[ADM6_EXEC_POSTVERIFY_MIGRACIONES] aunque se colara la comprobación previa, la verificación posterior detecta la otra versión y vuelve a la copia previa", async () => {
    const operation = await liveRestore(S_OTRA);
    // Se ANULA sólo la comprobación previa (analyze_stage dice «compatible»): queda la defensa de post_verify.
    const r = runExecWith(
      `eval "orig_$(declare -f analyze_stage)"\nanalyze_stage() { orig_analyze_stage "$@"; MIG_COMPATIBLE=true; }`,
    );
    const row = await opRow(operation.id);
    expect(row.status, `${JSON.stringify(row.result)}\n${r.stderr.slice(-2000)}`).toBe("failed");
    expect(row.result.rolledBack).toBe(true);
    expect(row.result.appliedDb).toBe(true);
    expect(await h.db("knex_migrations").where({ name: "999_adm6_futura" }).first()).toBeUndefined();
    expect(await setting("adm6.posterior_otra")).toBeTruthy();
    expect((await maintenance()).active).toBe(false);
  });

  it("[ADM6_EXEC_FALLO_A_MITAD] un fallo tras confirmar la BD vuelve a la copia previa: BD y volúmenes IDÉNTICOS a ella", async () => {
    // Borrado legítimo posterior al snapshot: el snapshot lo volvería a traer.
    rmSync(join(vol.maps, "carpeta"), { recursive: true });
    // Conflicto inyectado en el TERCER volumen (assets): mapas ya se ha copiado del snapshot cuando falla.
    rmSync(join(vol.assets, "a1.png"));
    mkdirSync(join(vol.assets, "a1.png"));
    writeFileSync(join(vol.assets, "a1.png", "dentro.txt"), "vivo");
    const operation = await liveRestore(S1);
    // Un evento auditado DURANTE el intento (como un inicio de sesión, permitido en mantenimiento): se inserta justo
    // después de confirmar la BD del snapshot y antes de los volúmenes. Debe sobrevivir a la vuelta atrás (F7).
    const r = runExecWith(
      `eval "orig_$(declare -f apply_volumes)"\n` +
        `apply_volumes() { if [ "$2" = target ]; then pq -f - <<<"INSERT INTO audit_log (action, target, detail) VALUES ('adm6.test.durante', 'adm6', '{}');"; fi; orig_apply_volumes "$@"; }`,
    );
    const row = await opRow(operation.id);
    expect(row.status, `${JSON.stringify(row.result)}\n${r.stderr.slice(-2000)}`).toBe("failed");
    expect(row.result.appliedDb).toBe(true);
    expect(row.result.rolledBack).toBe(true);
    expect(row.result.verify.leftoverFromFailedSnapshot).toBe(0);
    expect(row.result.precopySnapshotId).toMatch(/^[0-9a-f]{64}$/);
    // BD = copia previa (el marcador posterior al snapshot sigue).
    expect(await setting("adm6.marker_b")).toBeTruthy();
    // Volúmenes = copia previa: lo que sólo traía el snapshot fallido (fichero y carpeta) ya no está.
    expect(existsSync(join(vol.maps, "carpeta"))).toBe(false);
    expect(readdirSync(vol.maps).sort()).toEqual(["m1.json"]);
    expect(readFileSync(join(vol.assets, "a1.png", "dentro.txt"), "utf8")).toBe("vivo");
    const phases = (
      await h.db("audit_log").where({ action: "backup.restore.applied", target: `operation:${operation.id}` })
    ).map((a) => a.detail.phase);
    // La auditoría del intento fallido (fase target) también se conserva tras volver a la copia previa.
    expect(phases.sort()).toEqual(["precopy", "target"]);
    expect(await h.db("audit_log").where({ action: "adm6.test.durante" }).first()).toBeTruthy();
    expect((await maintenance()).active).toBe(false);
    expect(workLeft()).toEqual([]);
    rmSync(join(vol.assets, "a1.png"), { recursive: true });
    writeFileSync(join(vol.assets, "a1.png"), "png-original");
    writeFileSync(join(vol.maps, "m1.json"), '{"mapa":"cambiado"}');
  });

  it("[ADM6_EXEC_VUELTA_ATRAS_HONESTA] si la vuelta atrás no deja los volúmenes idénticos, NO se declara: rolledBack:false y el mantenimiento sigue", async () => {
    rmSync(join(vol.assets, "a1.png"));
    mkdirSync(join(vol.assets, "a1.png"));
    writeFileSync(join(vol.assets, "a1.png", "dentro.txt"), "vivo");
    const operation = await liveRestore(S1);
    // Se rompe SÓLO la retirada de lo que trajo el snapshot fallido: la verificación estricta debe negarse a dar el éxito.
    const r = runExecWith(`rollback_volumes() { apply_volumes "$1" precopy; }`);
    const row = await opRow(operation.id);
    expect(row.status, `${JSON.stringify(row.result)}\n${r.stderr.slice(-2000)}`).toBe("failed");
    expect(row.result.rolledBack).toBe(false);
    expect(row.result.error).toMatch(/rollback_failed/);
    expect(row.result.verify.leftoverFromFailedSnapshot).toBeGreaterThan(0);
    const m = await maintenance();
    expect(m.active).toBe(true);
    expect(m.reason).toBe("manual");
    // Limpieza del caso: el admin lo resuelve desde la web.
    rmSync(join(vol.maps, "carpeta"), { recursive: true, force: true });
    rmSync(join(vol.assets, "a1.png"), { recursive: true });
    writeFileSync(join(vol.assets, "a1.png"), "png-original");
    await exitMaintenance(h.db, { actorId: adminId });
  });

  it("[ADM6_EXEC_AUDITORIA_CONSERVADA] la auditoría posterior al snapshot se CONSERVA tras restaurar (mismo id y fecha)", async () => {
    await h.db("audit_log").insert({ action: "adm6.test.posterior", target: "adm6", detail: JSON.stringify({ n: 1 }) });
    const posterior = await h.db("audit_log").where({ action: "adm6.test.posterior" }).first();
    const operation = await liveRestore(S1);
    const r = runExec();
    const row = await opRow(operation.id);
    expect(row.status, `${JSON.stringify(row.result)}\n${r.stderr.slice(-2000)}`).toBe("done");
    const kept = await h.db("audit_log").where({ id: posterior.id }).first();
    expect(kept).toMatchObject({ action: "adm6.test.posterior", target: "adm6" });
    expect(new Date(kept.at).toISOString()).toBe(new Date(posterior.at).toISOString());
    expect(row.result.preservedAuditRows).toBeGreaterThan(0);
    const applied = await h
      .db("audit_log")
      .where({ action: "backup.restore.applied", target: `operation:${operation.id}` })
      .first();
    expect(applied.detail).toMatchObject({ phase: "target", snapshotId: S1 });
    expect(applied.detail.preservedAuditRows).toBe(row.result.preservedAuditRows);
    // La secuencia sigue por encima de lo conservado: una inserción nueva no choca.
    await h.db("audit_log").insert({ action: "adm6.test.tras", target: "adm6", detail: "{}" });
  });

  it("[ADM6_EXEC_RESTAURACION_VIVA] restauración viva: datos del snapshot, copia previa, orden y auditoría conservadas y fuera del mantenimiento", async () => {
    await h.db("system_settings").insert({ key: "adm6.marker_c", value: JSON.stringify(true) });
    writeFileSync(join(vol.maps, "m1.json"), '{"mapa":"cambiado"}');
    const operation = await liveRestore(S1);
    const r = runExec();
    expect(r.status, r.stderr).toBe(0);
    const row = await opRow(operation.id);
    expect(row.status, JSON.stringify(row.result)).toBe("done");
    expect(row.result.rolledBack).toBe(false);
    expect(row.result.verify.mismatches).toBe(0);
    expect(row.result.verify.volumes).toBe(true);
    expect(await setting("adm6.marker_a")).toBeTruthy();
    expect(await setting("adm6.marker_c")).toBeUndefined();
    expect(readFileSync(join(vol.maps, "m1.json"), "utf8")).toBe('{"mapa":"original"}');
    const st = await h.db("backup_executor_state").first();
    expect((st.snapshots as { id: string }[]).some((s) => s.id === row.result.precopySnapshotId)).toBe(true);
    // La orden y su auditoría sobreviven a la propia restauración (conservadas dentro de la transacción).
    const acts = (
      await h
        .db("audit_log")
        .where({ target: `operation:${operation.id}` })
        .orderBy("id")
    ).map((a) => a.action);
    expect(acts).toEqual(
      expect.arrayContaining([
        "admin.op.requested",
        "admin.op.confirmed",
        "admin.op.started",
        "backup.restore.applied",
        "admin.op.succeeded",
      ]),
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
    expect(workLeft()).toEqual([]);
  });

  it("[ADM6_EXEC_LATIDO_VOLATIL] con el worker latiendo tras el COMMIT, restaurar un snapshot SIN latido termina en done", async () => {
    // S1 se tomó sin worker: su volcado tiene 0 filas en service_heartbeats.
    await h.db("service_heartbeats").delete();
    const operation = await liveRestore(S1);
    // El worker sigue vivo durante la restauración: en cuanto la BD restaurada se confirma, escribe su latido
    // (y la BD viva pasa a tener 1 fila) ANTES de la verificación posterior.
    const r = runExecWith(
      `eval "orig_$(declare -f apply_db)"\n` +
        `apply_db() { orig_apply_db "$@" || return $?; pq -f - <<<"INSERT INTO service_heartbeats (service) VALUES ('tournament-worker') ON CONFLICT (service) DO UPDATE SET beat_at = now();" >/dev/null; }`,
    );
    const row = await opRow(operation.id);
    expect(row.status, `${JSON.stringify(row.result)}\n${r.stderr.slice(-2000)}`).toBe("done");
    expect(row.result.rolledBack).toBe(false);
    expect(row.result.verify.mismatches).toBe(0);
    // El latido del worker sigue ahí (no se restauró ni se borró) y el mantenimiento terminó.
    expect(await h.db("service_heartbeats").where({ service: "tournament-worker" }).first()).toBeTruthy();
    expect((await maintenance()).active).toBe(false);
    await h.db("service_heartbeats").delete();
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
    const holder = spawn("flock", [lock, "sleep", "20"], { stdio: "ignore", detached: true });
    try {
      await new Promise((r) => setTimeout(r, 500));
      const before = readdirSync(join(root, "repo", "snapshots")).length;
      const op = await requestBackupOperation(h.db, { actorId: adminId }, "backup.run", {});
      const r = runExec({ EXEC_LOCK_TIMEOUT: "1" });
      expect(r.status, r.stderr).toBe(0);
      const row = await opRow(op.id);
      expect(row.status).toBe("failed");
      expect(row.result.error).toBe("el cerrojo de copias no se liberó a tiempo");
      expect(readdirSync(join(root, "repo", "snapshots")).length).toBe(before);
    } finally {
      try {
        process.kill(-holder.pid!, "SIGKILL");
      } catch {
        /* ya terminó */
      }
    }
  });

  it("[ADM6_EXEC_CERROJO] si flock falla por otro motivo, la orden falla sin decir que otra copia lo ocupa", async () => {
    await heartbeatFresh();
    const before = readdirSync(join(root, "repo", "snapshots")).length;
    const op = await requestBackupOperation(h.db, { actorId: adminId }, "backup.run", {});
    const r = runExecWith("flock() { echo 'flock: unrecognized option: w' >&2; return 1; }");
    expect(r.status, r.stderr).toBe(0);
    const row = await opRow(op.id);
    expect(row.status).toBe("failed");
    expect(row.result.error).toBe("no se pudo usar el cerrojo de copias: falló flock");
    expect(readdirSync(join(root, "repo", "snapshots")).length).toBe(before);
  });

  it("[ADM6_EXEC_LEASE_HUERFANO] si el ejecutor muere (SIGKILL) a mitad de una restauración, el lease CADUCA y la web puede salir", async () => {
    const operation = await liveRestore(S1);
    const child = spawn(BASH, [EXECUTOR], {
      env: env({ FAKE_BACKUP_SLEEP: "60", EXEC_LIVE_LEASE_SECONDS: "4", EXEC_RENEW_SECONDS: "1" }),
      stdio: "ignore",
      detached: true,
    });
    const lease = async () => {
      const r = await h.db.raw(
        "SELECT lease_expires_at, lease_expires_at > now() AS live FROM admin_operations WHERE id = ?",
        [operation.id],
      );
      return r.rows[0] as { lease_expires_at: Date | null; live: boolean };
    };
    try {
      // Espera a que esté en la copia previa (backup.sh dormido): la restauración está EN CURSO.
      for (let i = 0; i < 120; i++) {
        const row = await opRow(operation.id);
        if (
          row.status === "running" &&
          (row.result?.phases ?? []).some((p: { phase: string }) => p.phase === "validate")
        )
          break;
        await new Promise((r) => setTimeout(r, 500));
      }
      const l1 = (await lease()).lease_expires_at!;
      await new Promise((r) => setTimeout(r, 2500));
      expect(new Date((await lease()).lease_expires_at!).getTime()).toBeGreaterThan(new Date(l1).getTime()); // renueva
      process.kill(child.pid!, "SIGKILL"); // SÓLO el ejecutor: su renovador y backup.sh siguen vivos
      await new Promise((r) => setTimeout(r, 6000));
      const a = await lease();
      await new Promise((r) => setTimeout(r, 2000));
      const b = await lease();
      expect(new Date(b.lease_expires_at!).getTime()).toBe(new Date(a.lease_expires_at!).getTime()); // ya no renueva
      expect(b.live).toBe(false); // caducado de verdad
      const out = await exitMaintenance(h.db, { actorId: adminId });
      expect(out.released).toEqual({ operationId: operation.id, status: "failed" });
      expect((await maintenance()).active).toBe(false);
    } finally {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* ya terminó */
      }
    }
  });

  it("[LOTEB_W14_EJECUTOR] aplica lo guardado en la web; con valores inválidos o ilegibles sigue el último válido", async () => {
    const crontab = () => readFileSync(join(root, "crontab"), "utf8");
    const save = (key: string, value: unknown) =>
      h
        .db("system_settings")
        .insert({ key, value: JSON.stringify(value) })
        .onConflict("key")
        .merge();
    const applied = async () => (await h.db("backup_executor_state").first()).last_run.settings;
    try {
      runExec();
      expect(crontab()).toBe("15 4 * * * /usr/local/bin/backup.sh >> /proc/1/fd/1 2>&1\n");
      expect(await applied()).toMatchObject({ nextFrom: null, timeFromWeb: false, status: "ok" });

      await save("backup.daily_time_utc", "05:30");
      await save("backup.replay_retention_days", 45);
      // Hora fija: los dos últimos minutos del día no programan relevos y la prueba no puede depender del reloj.
      const noon = `sched_now() { printf '%s 1200' "$(date -u +%Y%m%d)"; }`;
      // Sin poder escribir el crontab no se da por aplicado: la web lo dice y se reintenta.
      runExecWith(noon, { CRONTAB_FILE: join(root, "no-existe", "crontab") });
      expect((await applied()).status).toBe("failed");
      runExecWith(noon);
      const changed = crontab();
      expect(changed.trim().split("\n")).toHaveLength(2);
      expect(changed).toMatch(/^15 4 \* \* \* .* -lt \d{8} \] && REPLAY_RETENTION_DAYS=45 /m);
      expect(changed).toMatch(/^30 5 \* \* \* .* -ge \d{8} \] && REPLAY_RETENTION_DAYS=45 /m);
      expect(await applied()).toMatchObject({
        activeCron: "15 4 * * *",
        nextCron: "30 5 * * *",
        nextFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        replayRetentionDays: 45,
        timeFromWeb: true,
        retentionFromWeb: true,
      });

      // La copia encargada desde la web lleva la misma retención.
      const spy = join(root, "backup-retencion.sh");
      writeFileSync(spy, `#!/bin/sh\necho "$REPLAY_RETENTION_DAYS" > "${join(root, "retencion")}"\nexit 1\n`, {
        mode: 0o755,
      });
      await heartbeatFresh();
      await requestBackupOperation(h.db, { actorId: adminId }, "backup.run", {});
      runExecWith(noon, { BACKUP_SH: spy });
      expect(readFileSync(join(root, "retencion"), "utf8").trim()).toBe("45");

      await save("backup.daily_time_utc", "25:99");
      await save("backup.replay_retention_days", -1);
      runExecWith(noon);
      expect(crontab()).toBe(changed);
      expect((await applied()).status).toBe("invalid");

      // Ajustes ilegibles: ni se vuelve a BACKUP_CRON ni se queda sin horario.
      await h.db.raw("ALTER TABLE system_settings RENAME TO system_settings_oculta");
      try {
        const r = runExecWith(noon);
        expect(r.status, r.stderr).toBe(0);
      } finally {
        await h.db.raw("ALTER TABLE system_settings_oculta RENAME TO system_settings");
      }
      expect(crontab()).toBe(changed);
      expect((await applied()).status).toBe("unreadable");
      // Con la base de datos entera caída, igual.
      runExecWith(noon, { FAKE_PG_URL: "postgres://nadie:nada@127.0.0.1:1/nada" });
      expect(crontab()).toBe(changed);
    } finally {
      await h.db("system_settings").where("key", "like", "backup.%").delete();
      rmSync(join(root, "metrics", ".s9-backup-schedule"), { force: true });
      rmSync(join(root, "crontab"), { force: true });
    }
  }, 120_000);

  it("[F3_02_LISTA_ANTES_DE_CERRAR] la web ve la copia nueva en cuanto la orden consta como terminada", async () => {
    // Tras cerrar la orden no se publica nada más: lo que queda en la BD es lo que la web lee en ese instante.
    const frozen = `eval "real_$(declare -f finish_op)"
finish_op() { real_finish_op "$@"; publish_snapshots() { :; }; publish_heartbeat() { :; }; }`;
    const listed = async () => {
      const st = await h.db("backup_executor_state").first();
      return { ids: (st.snapshots as { id: string }[]).map((s) => s.id), lastRun: st.last_run };
    };
    // Lo que backup.sh deja en las métricas: de ahí sale «Última copia».
    const withMetrics = join(root, "backup-metricas.sh");
    writeFileSync(
      withMetrics,
      `#!/usr/bin/env bash
"${join(root, "backup.sh")}"; rc=$?
echo "s9_backup_duration_seconds 4242" > "$METRICS_DIR/s9_backup.prom"
exit $rc
`,
      { mode: 0o755 },
    );
    await heartbeatFresh();
    const op = await requestBackupOperation(h.db, { actorId: adminId }, "backup.run", {});
    const r = runExecWith(frozen, { BACKUP_SH: withMetrics });
    expect(r.status, r.stderr).toBe(0);
    const row = await opRow(op.id);
    expect(row.status, JSON.stringify(row.result)).toBe("done");
    const after = await listed();
    expect(after.ids).toContain(row.result.snapshotId);
    expect(after.lastRun.durationSeconds).toBe(4242);

    // La restauración viva también crea una copia (la previa), y cierra su orden sin esperar a los tamaños que falten.
    const live = await liveRestore(row.result.snapshotId);
    const r2 = runExecWith(
      `${frozen}
eval "real_$(declare -f run_one)"; run_one() { fill_sizes() { echo "TAMANOS PEDIDOS" >&2; FILLED="$1"; }; real_run_one "$@"; }`,
    );
    expect(r2.stderr + r2.stdout).not.toContain("TAMANOS PEDIDOS");
    expect(r2.status, r2.stderr).toBe(0);
    const liveRow = await opRow(live.id);
    expect(liveRow.status, JSON.stringify(liveRow.result)).toBe("done");
    expect((await listed()).ids).toContain(liveRow.result.precopySnapshotId);
  });

  it("[F3_02_PUBLICACION_FALLIDA] si no se puede publicar, o restic no contesta al listar, la orden se cierra igual", async () => {
    const order = async () => {
      await heartbeatFresh();
      return requestBackupOperation(h.db, { actorId: adminId }, "backup.run", {});
    };
    // La tabla que la web lee no se puede escribir.
    const op1 = await order();
    const r1 = runExecWith("publish_snapshots() { return 1; }; publish_heartbeat() { return 1; }");
    expect(r1.status, r1.stderr).toBe(0);
    expect((await opRow(op1.id)).status).toBe("done");

    // restic se cuelga justo al listar para la web; el resto de sus órdenes funcionan.
    const hung = join(root, "bin-colgado");
    mkdirSync(hung);
    writeFileSync(
      join(hung, "restic"),
      `#!/bin/bash\n[ "$*" = "snapshots --json" ] && exec sleep 30\nexec "${join(fakebin, "restic")}" "$@"\n`,
      { mode: 0o755 },
    );
    const op2 = await order();
    const started = Date.now();
    const r2 = runExec({ PATH: `${hung}:${fakebin}:${process.env.PATH}`, EXEC_LIST_TIMEOUT: "1" });
    expect(r2.status, r2.stderr).toBe(0);
    expect((await opRow(op2.id)).status).toBe("done");
    expect(Date.now() - started).toBeLessThan(60_000); // tres listados colgados serían 90 s
    expect((await h.db("backup_executor_state").first()).repo.ok).toBe(false);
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
    expect(outputs.join("")).toContain("orden");
    for (const t of texts) {
      expect(t).not.toContain(PG_SECRET);
      expect(t).not.toContain(RESTIC_SECRET);
    }
  });
});
