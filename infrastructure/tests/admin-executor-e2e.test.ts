/**
 * V1 ADM-6 · E2E REAL del ejecutor de «Backups» con la IMAGEN `backup` real (alpine, restic, pg_dump/pg_restore/psql
 * 16, jq, flock), PostgreSQL 16 real y un repositorio restic LOCAL real. Corre en el job de CI
 * `e2e-restore-sftp-bootstrap` (necesita Docker y la imagen `s9-ai-arena/backup:e2e-test`); fuera de CI y sin Docker
 * se omite (con CI=true y sin Docker FALLA, nunca se salta en silencio).
 *
 * Lo que los dobles de admin-executor.test.ts no pueden demostrar y aquí sí:
 *  [ADM6_E2E_COPIA]     backup.sh real crea un snapshot real y el ejecutor lo publica;
 *  [ADM6_E2E_ENSAYO]    el ensayo lee el volcado REAL (`pg_restore -a`), cuenta filas y migraciones y no toca la BD viva;
 *  [ADM6_E2E_RESTAURAR] la restauración viva aplica `pg_restore --clean --if-exists | psql --single-transaction` REAL
 *                       con la orden, el mantenimiento y la auditoría reescritos dentro, y vuelve a dejar la BD del
 *                       snapshot (con su copia previa verificada).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, type Db } from "../../apps/api/src/db/connection.js";
import { migrateToLatest } from "../../apps/api/src/db/migrations.js";
import { applyServiceGrants, ensureServiceRoles, serviceRoleProblems } from "../../apps/api/src/db/service-roles.js";
import { TEST_ROLE_PASSWORDS } from "../../apps/api/src/testing/test-db.js";
import { seedDev, DEV_USERS } from "../../apps/api/src/db/seeds/dev.js";
import {
  liveRestoreTarget,
  requestBackupOperation,
  requestLiveRestore,
} from "../../apps/api/src/services/admin-backups.js";

const IMAGE = "s9-ai-arena/backup:e2e-test";
const NET = "adm6-e2e-net";
const PG = "adm6-e2e-pg";
const PG_PASSWORD = "adm6-e2e-password";

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const HAS_DOCKER = dockerAvailable();
const RUN = HAS_DOCKER || process.env.CI === "true";

let db: Db;
let root: string;
let adminId: string;
const dirs: Record<string, string> = {};
const d = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8", timeout: 300_000 });

function exec(extra: string[] = []) {
  const v = (h: string, c: string, ro = false) => ["-v", `${h}:${c}${ro ? ":ro" : ""}`];
  const r = d(
    "run",
    "--rm",
    "--network",
    NET,
    ...v(dirs.repo!, "/repo"),
    ...v(dirs.metrics!, "/textfile"),
    ...v(dirs.secrets!, "/secrets", true),
    ...v(join(root, "pgpw"), "/run/pgpw", true),
    ...v(join(root, "resticpw"), "/run/resticpw", true),
    ...(["maps", "bot-sources", "replays", "assets"] as const).flatMap((n) => [
      ...v(dirs[n]!, `/data/${n}`, true),
      ...v(dirs[n]!, `/restore-target/${n}`),
    ]),
    "-e",
    `PGHOST=${PG}`,
    "-e",
    "PGUSER=arena",
    "-e",
    "PGDATABASE=arena",
    "-e",
    "PGPASSWORD_FILE=/run/pgpw",
    "-e",
    "RESTIC_REPOSITORY=/repo",
    "-e",
    "RESTIC_PASSWORD_FILE=/run/resticpw",
    "-e",
    "RESTIC_HOSTNAME=adm6-e2e",
    "-e",
    "EXEC_ONCE=1",
    "-e",
    "EXEC_POLL_SECONDS=0",
    "-e",
    "EXEC_SNAPSHOTS_EVERY=0",
    "-e",
    "EXEC_QUIESCE_TIMEOUT=10",
    ...extra,
    IMAGE,
  );
  return r;
}
const runExecutor = () => exec(["--entrypoint", "/usr/local/bin/admin-executor.sh"]);

beforeAll(async () => {
  if (!RUN) return;
  if (!HAS_DOCKER) throw new Error("CI=true pero Docker no está disponible: el E2E de ADM-6 NO se salta");
  root = mkdtempSync(join(tmpdir(), "adm6-e2e-"));
  for (const n of ["repo", "metrics", "secrets", "maps", "bot-sources", "replays", "assets"]) {
    dirs[n] = join(root, n);
    mkdirSync(dirs[n]!, { recursive: true });
  }
  writeFileSync(join(dirs.secrets!, "dummy.txt"), "no-es-un-secreto");
  writeFileSync(join(dirs.maps!, "m1.json"), '{"mapa":"original"}');
  writeFileSync(join(root, "pgpw"), PG_PASSWORD);
  writeFileSync(join(root, "resticpw"), "adm6-e2e-restic");
  d("rm", "-f", PG);
  d("network", "rm", NET);
  expect(d("network", "create", NET).status).toBe(0);
  const pg = d(
    "run",
    "-d",
    "--name",
    PG,
    "--network",
    NET,
    "-p",
    "127.0.0.1::5432",
    "-e",
    "POSTGRES_USER=arena",
    "-e",
    `POSTGRES_PASSWORD=${PG_PASSWORD}`,
    "-e",
    "POSTGRES_DB=arena",
    "postgres:16-alpine",
  );
  expect(pg.status, pg.stderr).toBe(0);
  for (let i = 0; i < 120; i++) {
    if (d("exec", PG, "pg_isready", "-U", "arena").status === 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const port = d("port", PG, "5432").stdout.trim().split("\n")[0]!.split(":").pop();
  db = createDb(`postgres://arena:${PG_PASSWORD}@127.0.0.1:${port}/arena`);
  for (let i = 0; i < 60; i++) {
    try {
      await db.raw("SELECT 1");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  await migrateToLatest(db);
  // TD-033 (capa 2) · como en el stack: con los roles de servicio puestos ANTES de copiar y restaurar.
  await ensureServiceRoles(db, TEST_ROLE_PASSWORDS);
  await applyServiceGrants(db);
  await seedDev(db);
  adminId = (await db("users").where({ email: DEV_USERS.admin }).first()).id;
  await db("system_settings").insert({ key: "adm6e2e.marker_a", value: JSON.stringify(true) });
  const ini = d(
    "run",
    "--rm",
    "-v",
    `${dirs.repo}:/repo`,
    "-v",
    `${join(root, "resticpw")}:/run/resticpw:ro`,
    "-e",
    "RESTIC_REPOSITORY=/repo",
    "-e",
    "RESTIC_PASSWORD_FILE=/run/resticpw",
    "--entrypoint",
    "restic",
    IMAGE,
    "init",
  );
  expect(ini.status, ini.stderr).toBe(0);
  const first = runExecutor();
  expect(first.status, first.stdout + first.stderr).toBe(0);
}, 600_000);

afterAll(async () => {
  if (!RUN) return;
  await db?.destroy();
  d("rm", "-f", PG);
  d("network", "rm", NET);
  if (root) d("run", "--rm", "-v", `${root}:/x`, "--entrypoint", "sh", IMAGE, "-c", "rm -rf /x/*");
});

describe.skipIf(!RUN)("W-14 · crond de la imagen backup real", () => {
  it("[LOTEB_W14_CROND] recoge un horario nuevo sin reiniciarse, respeta las guardas de fecha y pasa la retención", async () => {
    const name = "loteb-e2e-crond";
    const spy = join(root, "backup-spy.sh");
    writeFileSync(spy, '#!/bin/sh\necho "$REPLAY_RETENTION_DAYS" >> /textfile/ejecuciones\n', { mode: 0o755 });
    d("rm", "-f", name);
    const up = d(
      "run",
      "-d",
      "--name",
      name,
      "-v",
      `${dirs.metrics}:/textfile`,
      "-v",
      `${spy}:/usr/local/bin/backup.sh:ro`,
      "--entrypoint",
      "/bin/bash",
      IMAGE,
      "-c",
      "echo '0 0 1 1 * true' > /etc/crontabs/root; exec crond -f -l 2",
    );
    expect(up.status, up.stderr).toBe(0);
    try {
      await new Promise((r) => setTimeout(r, 2_000));
      // Cada minuto, dos líneas: la vigente (rige hasta un día lejano, retención 7) y la siguiente (aún no toca).
      const change = [
        "source /usr/local/bin/lib/schedule.sh",
        "sched_cron_of() { printf '* * * * *'; }",
        "SCHED_ACTIVE=env SCHED_NEXT=05:30 SCHED_FROM=29990101 SCHED_RETENTION=7",
        "sched_install",
      ].join("; ");
      const inst = d("exec", name, "/bin/bash", "-c", change);
      expect(inst.status, inst.stderr).toBe(0);
      const lines = d("exec", name, "cat", "/etc/crontabs/root").stdout.trim().split("\n");
      expect(lines).toHaveLength(2);
      const ran = () => d("exec", name, "cat", "/textfile/ejecuciones").stdout.trim();
      for (let i = 0; i < 75 && ran() === ""; i++) await new Promise((r) => setTimeout(r, 2_000));
      // Una sola por minuto: la otra línea no ha pasado su guarda.
      expect(ran(), d("logs", name).stderr).toBe("7");
    } finally {
      d("rm", "-f", name);
    }
  }, 240_000);
});

describe.skipIf(!RUN)("ADM-6 · E2E con la imagen backup real", () => {
  let S1 = "";
  it("[ADM6_E2E_COPIA] backup.sh real crea un snapshot y el ejecutor lo publica", async () => {
    const op = await requestBackupOperation(db, { actorId: adminId }, "backup.run", {});
    const r = runExecutor();
    const row = await db("admin_operations").where({ id: op.id }).first();
    expect(row.status, `${JSON.stringify(row.result)}\n${r.stdout}\n${r.stderr}`).toBe("done");
    S1 = row.result.snapshotId;
    const st = await db("backup_executor_state").first();
    const snap = (st.snapshots as { id: string; sizeBytes: number | null }[]).find((s) => s.id === S1);
    expect(snap).toBeTruthy();
    expect(snap!.sizeBytes, "V-10 · tamaño con el restic de la imagen").toBeGreaterThan(0);
  }, 600_000);

  it("[ADM6_E2E_ENSAYO] el ensayo lee el volcado real y no toca la BD viva", async () => {
    await db("system_settings").insert({ key: "adm6e2e.marker_b", value: JSON.stringify(true) });
    const op = await requestBackupOperation(db, { actorId: adminId }, "restore.rehearsal", { snapshotId: S1 });
    const r = runExecutor();
    const row = await db("admin_operations").where({ id: op.id }).first();
    expect(row.status, `${JSON.stringify(row.result)}\n${r.stdout}\n${r.stderr}`).toBe("done");
    expect(row.result.migrations.compatible).toBe(true);
    expect(row.result.tables.users).toBeGreaterThan(0);
    expect(await db("system_settings").where({ key: "adm6e2e.marker_b" }).first()).toBeTruthy();
  }, 600_000);

  it("[ADM6_E2E_RESTAURAR] restauración viva real: BD del snapshot, copia previa y fuera del mantenimiento", async () => {
    writeFileSync(join(dirs.maps!, "m2.json"), '{"mapa":"posterior"}');
    const { snapshot } = await liveRestoreTarget(db, { snapshotId: S1 });
    const { operation } = await requestLiveRestore(db, { actorId: adminId }, snapshot);
    const r = runExecutor();
    const row = await db("admin_operations").where({ id: operation.id }).first();
    expect(row?.status, `${JSON.stringify(row?.result)}\n${r.stdout}\n${r.stderr}`).toBe("done");
    expect(row.result.precopySnapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(await db("system_settings").where({ key: "adm6e2e.marker_a" }).first()).toBeTruthy();
    expect(await db("system_settings").where({ key: "adm6e2e.marker_b" }).first()).toBeUndefined();
    expect((await db("maintenance_state").first()).active).toBe(false);
    const audit = await db("audit_log").where({ target: `operation:${operation.id}` });
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["admin.op.requested", "admin.op.confirmed"]));
    expect(audit.map((a) => a.action)).toContain("backup.restore.applied");
    // TD-033 · recrear las tablas borra sus permisos: la misma transacción los vuelve a conceder.
    expect(await serviceRoleProblems(db)).toEqual([]);
  }, 900_000);
  it("[ADM6_E2E_VUELTA_ATRAS] fallo a mitad con pg_restore REAL: vuelve a la copia previa (BD y volúmenes idénticos)", async () => {
    await db("system_settings").insert({ key: "adm6e2e.marker_c", value: JSON.stringify(true) });
    // m2.json sólo existe tras el snapshot (no lo trae); el snapshot trae m1.json como FICHERO y el vivo tiene ahí un
    // DIRECTORIO: el cp real de los volúmenes falla después de confirmar la BD del snapshot.
    rmSync(join(dirs.maps!, "m1.json"), { force: true, recursive: true });
    mkdirSync(join(dirs.maps!, "m1.json"));
    writeFileSync(join(dirs.maps!, "m1.json", "dentro.txt"), "vivo");
    const { snapshot } = await liveRestoreTarget(db, { snapshotId: S1 });
    const { operation } = await requestLiveRestore(db, { actorId: adminId }, snapshot);
    const r = runExecutor();
    const row = await db("admin_operations").where({ id: operation.id }).first();
    expect(row?.status, `${JSON.stringify(row?.result)}\n${r.stdout}\n${r.stderr}`).toBe("failed");
    expect(row.result.appliedDb).toBe(true);
    expect(row.result.rolledBack).toBe(true);
    expect(await db("system_settings").where({ key: "adm6e2e.marker_c" }).first()).toBeTruthy();
    expect((await db("maintenance_state").first()).active).toBe(false);
    const audit = await db("audit_log").where({
      action: "backup.restore.applied",
      target: `operation:${operation.id}`,
    });
    expect(audit.map((a) => a.detail.phase).sort()).toEqual(["precopy", "target"]);
    expect(await serviceRoleProblems(db)).toEqual([]); // TD-033 · también tras la vuelta atrás
  }, 900_000);

  it("[TD033_E2E_SERVIDOR_VACIO] el volcado se restaura en un servidor SIN roles y db-setup los deja como estaban", async () => {
    const PG2 = `${PG}-vacio`;
    let db2: Db | undefined;
    try {
      const run = ["run", "-d", "--name", PG2, "-p", "127.0.0.1::5432", "-e", "POSTGRES_USER=arena"];
      const env = ["-e", `POSTGRES_PASSWORD=${PG_PASSWORD}`, "-e", "POSTGRES_DB=arena"];
      const up = d(...run, ...env, "postgres:16-alpine");
      expect(up.status, up.stderr).toBe(0);
      // Por TCP: el servidor temporal de la inicialización sólo escucha en el socket.
      for (let i = 0; i < 120; i++) {
        if (d("exec", PG2, "pg_isready", "-h", "127.0.0.1", "-U", "arena").status === 0) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(d("exec", PG, "pg_dump", "-U", "arena", "-Fc", "-f", "/tmp/td033.dump", "arena").status).toBe(0);
      const file = join(root, "td033.dump");
      expect(d("cp", `${PG}:/tmp/td033.dump`, file).status).toBe(0);
      expect(d("cp", file, `${PG2}:/tmp/td033.dump`).status).toBe(0);
      const flags = [
        "--clean",
        "--if-exists",
        "--no-owner",
        "--no-acl",
        "--exit-on-error",
        "-U",
        "arena",
        "-d",
        "arena",
      ];
      const restore = d("exec", PG2, "pg_restore", ...flags, "/tmp/td033.dump");
      expect(restore.status, restore.stderr).toBe(0);
      const port = d("port", PG2, "5432").stdout.trim().split("\n")[0]!.split(":").pop();
      db2 = createDb(`postgres://arena:${PG_PASSWORD}@127.0.0.1:${port}/arena`);
      expect(await serviceRoleProblems(db2)).toContain("s9_worker: no existe");
      // Lo que hace db-setup: migrar (aquí, nada pendiente), roles y permisos.
      await migrateToLatest(db2);
      await ensureServiceRoles(db2, TEST_ROLE_PASSWORDS);
      await applyServiceGrants(db2);
      expect(await serviceRoleProblems(db2)).toEqual([]);
      expect(await db2("users").count({ n: "*" }).first()).toEqual(await db("users").count({ n: "*" }).first());
    } finally {
      await db2?.destroy();
      d("rm", "-f", PG2);
    }
  }, 300_000);
});
