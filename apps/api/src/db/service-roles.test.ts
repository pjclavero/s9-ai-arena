/**
 * TD-033 (capa 2) · Un rol de PostgreSQL por servicio, con lo mínimo. PostgreSQL REAL embebida (ADR-E7-002).
 *
 * Que cada servicio FUNCIONA con su rol lo prueban las suites que ya lo ejercitan de verdad, conectadas con `h.as(...)`:
 * torneo completo, espectador en directo, cola, builds, janitor, reset y los E2E con Docker. Aquí va lo contrario: qué NO
 * puede hacer cada uno, y que cualquier permiso de más o de menos se vea.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestDb, TEST_ROLE_PASSWORDS, type TestDbHandle } from "../testing/test-db.js";
import { audit } from "../audit.js";
import { createDb } from "./connection.js";
import { seedDev } from "./seeds/dev.js";
import {
  applyServiceGrants,
  databaseAccessProblem,
  dropServiceRoles,
  ensureServiceRoles,
  GRANTS,
  PASSWORD_FILES,
  privilegesOf,
  readRolePasswords,
  SERVICE_ROLES,
  serviceRoleProblems,
  type ServiceRole,
} from "./service-roles.js";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
let h: TestDbHandle;
let dir: string;

/** Los que trabajan con código o con salidas de bots: ninguno toca identidades ni credenciales. */
const EXPOSED: ServiceRole[] = ["s9_worker", "s9_builder", "s9_replay"];

const urlAs = (role: string, password: string) => {
  const u = new URL(h.url);
  u.username = role;
  u.password = password;
  return u.toString();
};
/** SQLSTATE con el que PostgreSQL rechaza la sentencia, o "OK" si la acepta. Siempre se revierte. */
async function attempt(role: ServiceRole, sql: string): Promise<string> {
  const trx = await (await h.as(role)).transaction();
  try {
    await trx.raw(sql);
    return "OK";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  } finally {
    await trx.rollback();
  }
}
function cli(cmd: string, env: Record<string, string>) {
  return spawnSync("npx", ["tsx", CLI, cmd], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: h.url, ...env },
    timeout: 90_000,
  });
}
function secretsDir(passwords: Partial<Record<ServiceRole, string>> = TEST_ROLE_PASSWORDS): string {
  const d = mkdtempSync(join(dir, "secrets-"));
  for (const [role, p] of Object.entries(passwords))
    writeFileSync(join(d, PASSWORD_FILES[role as ServiceRole]), `${p}\n`);
  return d;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "service-roles-"));
  h = await startTestDb();
  await seedDev(h.db);
}, 180_000);

afterAll(async () => {
  await h?.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("[ROLES-MATRIZ] lo declarado", () => {
  it("cada tabla de la base migrada está en GRANTS, y GRANTS no nombra ninguna que no exista", async () => {
    const { rows } = await h.db.raw(
      "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') ORDER BY 1",
    );
    // ¿Migración con tabla nueva? Decide en service-roles.ts qué servicios la usan; sin fila, nadie puede leerla.
    expect(Object.keys(GRANTS).sort()).toEqual(rows.map((r: { relname: string }) => r.relname).sort());
  });

  it("las tablas que alcanza cada servicio expuesto son exactamente estas", () => {
    const tables = (role: ServiceRole) => [...new Set(privilegesOf(role).map((p) => p.table))].sort().join(" ");
    expect(tables("s9_worker")).toBe(
      "app_runtime_settings artifacts audit_log battle_deployments battle_lineups battle_stats battle_systems " +
        "battles bot_loadouts bot_versions bots builds catalog_versions entries formations jobs lineup_history " +
        "maintenance_state map_decisions map_versions maps match_lineup_windows matches memory_battles " +
        "memory_journal memory_settings memory_snapshots memory_spaces memory_tournament_policies " +
        "module_definitions participants rating_events rating_season_profiles ratings replay_artifacts " +
        "rulesets scoped_rating_events scoped_ratings seasons service_heartbeats standings system_settings " +
        "team_lineups teams tournament_bot_versions tournament_map_policies tournament_reserves " +
        "tournament_roster_policies tournament_rules tournament_setups tournaments",
    );
    expect(tables("s9_builder")).toBe(
      "artifacts audit_log bot_loadouts bot_versions bots builds jobs maintenance_state service_heartbeats",
    );
    expect(tables("s9_replay")).toBe(
      "audit_log battles maintenance_state participants replay_artifacts replay_janitor_state system_settings",
    );
  });
});

describe("[ROLES-APLICAR] lo concedido es lo declarado", () => {
  it("queda conforme, y repetirlo no cambia nada (ni la contraseña)", async () => {
    await h.as("s9_api"); // crea roles y permisos
    expect(await serviceRoleProblems(h.db)).toEqual([]);
    const verifiers = () =>
      h.db.raw("SELECT rolname, rolpassword FROM pg_authid WHERE rolname LIKE 's9\\_%' ORDER BY 1");
    const before = (await verifiers()).rows;
    expect(before).toHaveLength(SERVICE_ROLES.length);
    for (const r of before) expect(r.rolpassword).toMatch(/^SCRAM-SHA-256\$/);
    await ensureServiceRoles(h.db, TEST_ROLE_PASSWORDS);
    await applyServiceGrants(h.db);
    expect((await verifiers()).rows).toEqual(before);
    expect(await serviceRoleProblems(h.db)).toEqual([]);
  });

  it.each([
    ["un permiso de más", "GRANT SELECT ON users TO s9_worker", "sobra · s9_worker: SELECT en users"],
    [
      "una columna de más",
      "GRANT UPDATE (source) ON bot_versions TO s9_builder",
      "sobra · s9_builder: UPDATE (source) en bot_versions",
    ],
    ["un permiso a todos", "GRANT SELECT ON sessions TO PUBLIC", "sobra · PUBLIC: SELECT en sessions"],
    ["un permiso de menos", "REVOKE SELECT ON bots FROM s9_builder", "falta · s9_builder: SELECT en bots"],
    ["superusuario", "ALTER ROLE s9_worker SUPERUSER", "s9_worker: tiene atributos de administración"],
    ["CREATEROLE", "ALTER ROLE s9_api CREATEROLE", "s9_api: tiene atributos de administración"],
    ["un ajuste guardado", "ALTER ROLE s9_worker SET search_path = x", "s9_worker: tiene ajustes de sesión guardados"],
    ["miembro de otro rol", "GRANT s9_api TO s9_worker", "s9_worker: es miembro de otro rol"],
    ["crear en el esquema", "GRANT CREATE ON SCHEMA public TO PUBLIC", "s9_worker: puede crear objetos en public"],
    ["una tabla nueva sin decidir", "CREATE TABLE td033_nueva (x int)", "td033_nueva: tabla sin permisos declarados"],
  ])("detecta %s", async (_name, sql, problem) => {
    const trx = await h.db.transaction();
    try {
      await trx.raw(sql);
      expect((await serviceRoleProblems(trx)).join("\n")).toContain(problem);
    } finally {
      await trx.rollback();
    }
  });

  it("volver a aplicar retira lo ampliado a mano y repone lo que falte", async () => {
    await h.db.raw("GRANT SELECT ON users TO s9_worker");
    await h.db.raw("GRANT s9_api TO s9_worker");
    await h.db.raw("ALTER ROLE s9_builder CREATEDB");
    await h.db.raw("ALTER ROLE s9_replay SET statement_timeout = 1");
    const { d } = (await h.db.raw("SELECT current_database() AS d")).rows[0];
    await h.db.raw(`ALTER ROLE s9_api IN DATABASE "${d}" SET search_path = otro`);
    await h.db.raw("REVOKE SELECT ON bots FROM s9_builder");
    expect(await serviceRoleProblems(h.db)).toHaveLength(6);
    await ensureServiceRoles(h.db, TEST_ROLE_PASSWORDS);
    await applyServiceGrants(h.db);
    expect(await serviceRoleProblems(h.db)).toEqual([]);
  });
});

describe("[ROLES-NEGATIVOS] lo que PostgreSQL le niega a cada servicio, intentado con su conexión", () => {
  const CREDENTIALS = [
    "SELECT password_hash FROM users LIMIT 1",
    "SELECT totp_secret FROM users LIMIT 1",
    "SELECT email FROM users LIMIT 1",
    "UPDATE users SET password_hash = 'x' WHERE false",
    "SELECT 1 FROM sessions LIMIT 1",
    "INSERT INTO sessions DEFAULT VALUES",
    "SELECT 1 FROM session_refresh_tokens LIMIT 1",
    "SELECT 1 FROM password_resets LIMIT 1",
    "SELECT 1 FROM pending_accounts LIMIT 1",
    "SELECT 1 FROM admin_recovery_kits LIMIT 1",
    "SELECT 1 FROM streaming_credentials LIMIT 1",
    "SELECT 1 FROM streaming_settings LIMIT 1",
    "SELECT 1 FROM user_roles LIMIT 1",
    "SELECT 1 FROM team_invitations LIMIT 1",
    "INSERT INTO team_invitations DEFAULT VALUES",
    "INSERT INTO user_roles (user_id, role) SELECT id, 'admin' FROM users",
    "DELETE FROM user_roles WHERE false",
    "SELECT 1 FROM audit_log LIMIT 1",
  ];
  it.each(EXPOSED)("%s: ni lee ni escribe contraseñas, TOTP, sesiones, tokens, streaming ni roles", async (role) => {
    for (const sql of CREDENTIALS) expect(await attempt(role, sql), sql).toBe("42501");
  });

  const EVERYONE = [
    "CREATE ROLE td033_intruso",
    "ALTER ROLE s9_api SUPERUSER",
    "CREATE TABLE public.td033_intrusa (x int)",
    "CREATE TEMP TABLE td033_temporal (x int)",
    "CREATE SCHEMA td033_esquema",
    "ALTER TABLE users ADD COLUMN td033 int",
    "DROP TABLE battles",
    "TRUNCATE users",
    "SELECT rolpassword FROM pg_authid",
    "COPY (SELECT 1) TO PROGRAM 'cat'",
    "SELECT pg_read_file('postgresql.conf')",
    "SET ROLE arena_o_quien_sea",
    "UPDATE audit_log SET action = action WHERE false",
    "DELETE FROM audit_log WHERE false",
    "DELETE FROM artifacts WHERE false",
    "UPDATE knex_migrations SET name = name WHERE false",
  ];
  it.each([...SERVICE_ROLES])(
    "%s: ni roles, ni DDL, ni programas o ficheros del servidor, ni reescribe la auditoría",
    async (role) => {
      for (const sql of EVERYONE) {
        const code = await attempt(role, sql);
        if (sql.startsWith("SET ROLE")) expect(code, sql).not.toBe("OK");
        else expect(code, sql).toBe("42501");
      }
      const owner = (await h.db.raw("SELECT current_user AS u")).rows[0].u;
      expect(await attempt(role, `SET ROLE "${owner}"`)).toBe("42501");
    },
  );

  it.each<[ServiceRole, string]>([
    ["s9_api", "DELETE FROM users WHERE false"],
    ["s9_api", "DELETE FROM bot_versions WHERE false"],
    ["s9_api", "UPDATE ratings SET rating = 9999 WHERE false"],
    ["s9_api", "INSERT INTO battle_stats DEFAULT VALUES"],
    ["s9_api", "INSERT INTO replay_artifacts DEFAULT VALUES"],
    // v1x:A · las temporadas no se borran, y el worker sólo las lee.
    ["s9_api", "DELETE FROM seasons WHERE false"],
    ["s9_api", "DELETE FROM championships WHERE false"],
    ["s9_worker", "INSERT INTO seasons DEFAULT VALUES"],
    ["s9_worker", "UPDATE seasons SET state = state WHERE false"],
    ["s9_worker", "DELETE FROM seasons WHERE false"],
    ["s9_worker", "UPDATE championships SET state = state WHERE false"],
    ["s9_builder", "SELECT 1 FROM seasons LIMIT 1"],
    ["s9_replay", "SELECT 1 FROM seasons LIMIT 1"],
    ["s9_worker", "UPDATE battles SET reverted_at = now() WHERE false"],
    // v1x:A · la API marca la batalla anulada y el worker devuelve su Elo; nadie toca el historial del campeón.
    ["s9_api", "UPDATE rating_events SET reverted = true WHERE false"],
    ["s9_api", "UPDATE scoped_ratings SET rating = 9999 WHERE false"],
    ["s9_worker", "UPDATE rating_events SET delta = 0 WHERE false"],
    ["s9_worker", "UPDATE scoped_rating_events SET delta = 0 WHERE false"],
    ["s9_api", "UPDATE tournament_champion_events SET reason = 'x' WHERE false"],
    ["s9_api", "DELETE FROM tournament_champion_events WHERE false"],
    ["s9_worker", "SELECT 1 FROM tournament_champion_events LIMIT 1"],
    ["s9_worker", "UPDATE bot_versions SET source = source WHERE false"],
    ["s9_worker", "UPDATE artifacts SET bytes = bytes WHERE false"],
    ["s9_worker", "UPDATE system_settings SET value = value WHERE false"],
    ["s9_worker", "UPDATE ratings SET bot_id = bot_id WHERE false"],
    ["s9_worker", "DELETE FROM battles WHERE false"],
    ["s9_worker", "UPDATE map_versions SET content = content WHERE false"],
    ["s9_worker", "UPDATE map_decisions SET decision = decision WHERE false"],
    ["s9_api", "UPDATE map_decisions SET decision = decision WHERE false"],
    ["s9_worker", "INSERT INTO audit_log (action, target, actor_id) SELECT 'x', 'x', NULL WHERE false"],
    ["s9_builder", "INSERT INTO audit_log (action, target, actor_id) SELECT 'x', 'x', NULL WHERE false"],
    ["s9_builder", "UPDATE bot_versions SET source = source WHERE false"],
    ["s9_builder", "SELECT bytes FROM artifacts LIMIT 1"],
    ["s9_builder", "SELECT 1 FROM battles LIMIT 1"],
    ["s9_builder", "UPDATE ratings SET rating = 9999 WHERE false"],
    ["s9_replay", "SELECT source FROM bot_versions LIMIT 1"],
    ["s9_replay", "UPDATE battles SET result = NULL WHERE false"],
    ["s9_replay", "SELECT 1 FROM jobs LIMIT 1"],
  ])("%s: %s", async (role, sql) => {
    expect(await attempt(role, sql)).toBe("42501");
  });

  it.each([...SERVICE_ROLES])(
    "[ROLES-AUDITORIA] %s: anota en la auditoría, pero ni elige el número de la entrada ni la fecha",
    async (role) => {
      expect(await attempt(role, "INSERT INTO audit_log (action, target, detail) VALUES ('x', 'x', '{}')")).toBe("OK");
      const id = "INSERT INTO audit_log (id, action, target) OVERRIDING SYSTEM VALUE VALUES (9000000000, 'x', 'x')";
      expect(await attempt(role, id)).toBe("42501");
      const at = "INSERT INTO audit_log (action, target, at) VALUES ('x', 'x', '2020-01-01')";
      expect(await attempt(role, at)).toBe("42501");
    },
  );

  it("[ROLES-AUDITORIA] el cierre de un build se anota con audit() y el rol del build-worker", async () => {
    await audit(await h.as("s9_builder"), { action: "td033.prueba", target: "bot:x@1", detail: { ok: true } });
    const row = await h.db("audit_log").where({ action: "td033.prueba" }).first();
    expect(row).toMatchObject({ actor_id: null, target: "bot:x@1", detail: { ok: true }, correlation_id: null });
  });

  it("control: la API sí hace lo suyo con las mismas sentencias, y el intento no está ciego", async () => {
    for (const sql of CREDENTIALS.filter((s) => s.startsWith("SELECT")))
      expect(await attempt("s9_api", sql), sql).toBe("OK");
    await h.db.raw("GRANT SELECT ON sessions TO s9_worker");
    expect(await attempt("s9_worker", "SELECT 1 FROM sessions LIMIT 1")).toBe("OK");
    await applyServiceGrants(h.db);
    expect(await attempt("s9_worker", "SELECT 1 FROM sessions LIMIT 1")).toBe("42501");
  });
});

describe("[ROLES-ARRANQUE] un servicio sin sus permisos lo dice y no arranca a medias", () => {
  it("con los permisos puestos, y también con el dueño (desarrollo), no hay problema", async () => {
    for (const role of SERVICE_ROLES) expect(await databaseAccessProblem(await h.as(role), role), role).toBeNull();
    expect(await databaseAccessProblem(h.db, "s9_worker")).toBeNull();
  });

  it("si falta un permiso nombra la tabla y el paso; si la contraseña no vale, también lo dice", async () => {
    await h.db.raw("REVOKE UPDATE (status) ON battles FROM s9_worker");
    const missing = await databaseAccessProblem(await h.as("s9_worker"), "s9_worker");
    await applyServiceGrants(h.db);
    expect(missing).toMatch(/faltan permisos de PostgreSQL en battles: .*run --rm db-setup/);
    for (const [user, password] of [
      ["s9_worker", "otra-contraseña-que-no-es"],
      ["s9_no_existe", TEST_ROLE_PASSWORDS.s9_worker],
    ]) {
      const bad = createDb(urlAs(user!, password!));
      expect(await databaseAccessProblem(bad, "s9_worker"), user).toMatch(/rechaza el usuario .*run --rm db-setup/);
      await bad.destroy();
    }
  });

  it("una base que no responde no es un problema de permisos: el servicio espera como siempre", async () => {
    const down = createDb("postgres://s9_worker:x@127.0.0.1:1/arena");
    expect(await databaseAccessProblem(down, "s9_worker")).toBeNull();
    await down.destroy();
  });
});

describe("[ROLES-SECRETOS] contraseñas por fichero", () => {
  it("faltante, corta o repetida: falla antes de tocar nada, y no la enseña", () => {
    expect(readRolePasswords(secretsDir())).toEqual(TEST_ROLE_PASSWORDS);
    const { s9_replay: _omit, ...three } = TEST_ROLE_PASSWORDS;
    expect(() => readRolePasswords(secretsDir(three))).toThrow(/db_replay_password .*init-secrets\.sh/);
    expect(() => readRolePasswords(secretsDir({ ...TEST_ROLE_PASSWORDS, s9_api: "corta" }))).toThrow(/db_api_password/);
    const same = { ...TEST_ROLE_PASSWORDS, s9_worker: TEST_ROLE_PASSWORDS.s9_api };
    expect(() => readRolePasswords(secretsDir(same))).toThrow(/comparten contraseña/);
  });
});

// Al final: retira y vuelve a crear los roles.
describe("[ROLES-CLI] cli.ts, como lo ejecuta db-setup", () => {
  it("actualización de una instalación sin roles: sin ellos no cambia nada; con ellos, crea, repite y comprueba", async () => {
    await dropServiceRoles(h.db);
    const sin = cli("migrate", {});
    expect(sin.status, sin.stderr).toBe(0);
    expect(sin.stdout).toContain("Sin roles de servicio");
    expect(cli("roles:check", {}).status).toBe(1);
    const users = await h.db("users").count({ n: "*" }).first();

    const S9_DB_ROLES_DIR = secretsDir();
    for (const pass of ["primera", "segunda"]) {
      const r = cli("migrate", { S9_DB_ROLES_DIR });
      expect(r.status, `${pass}: ${r.stderr}`).toBe(0);
      expect(r.stdout).toContain("Permisos aplicados: s9_api, s9_worker, s9_builder, s9_replay.");
      for (const p of Object.values(TEST_ROLE_PASSWORDS)) expect(r.stdout + r.stderr).not.toContain(p);
    }
    const check = cli("roles:check", {});
    expect(check.status, check.stderr).toBe(0);
    expect(await h.db("users").count({ n: "*" }).first()).toEqual(users);
  }, 300_000);

  it("contraseña nueva en el fichero: la aplica y la anterior deja de valer", async () => {
    const nueva = "otra-solo-para-pruebas-s9_replay";
    const r = cli("roles:apply", { S9_DB_ROLES_DIR: secretsDir({ ...TEST_ROLE_PASSWORDS, s9_replay: nueva }) });
    expect(r.status, r.stderr).toBe(0);
    const viejo = createDb(urlAs("s9_replay", TEST_ROLE_PASSWORDS.s9_replay));
    const actual = createDb(urlAs("s9_replay", nueva));
    await expect(viejo.raw("SELECT 1")).rejects.toMatchObject({ code: "28P01" });
    expect((await actual.raw("SELECT current_user AS u")).rows[0].u).toBe("s9_replay");
    await viejo.destroy();
    await actual.destroy();
    await ensureServiceRoles(h.db, TEST_ROLE_PASSWORDS);
  }, 120_000);

  it("sin un secreto, o con el rol de un servicio, no toca nada (rc 2) y dice qué hacer", async () => {
    const sin = cli("migrate", { S9_DB_ROLES_DIR: join(dir, "no-existe") });
    expect(sin.status).toBe(2);
    expect(sin.stderr).toMatch(/db_api_password .*init-secrets\.sh/);
    const api = cli("migrate", { DATABASE_URL: urlAs("s9_api", TEST_ROLE_PASSWORDS.s9_api) });
    expect(api.status).toBe(2);
    expect(api.stderr).toContain("run --rm db-setup");
    expect(await serviceRoleProblems(h.db)).toEqual([]);
  }, 180_000);

  it("vuelta atrás: roles:drop retira los cuatro y deja los datos", async () => {
    const users = await h.db("users").count({ n: "*" }).first();
    const r = cli("roles:drop", {});
    expect(r.status, r.stderr).toBe(0);
    const { rows } = await h.db.raw("SELECT 1 FROM pg_roles WHERE rolname LIKE 's9\\_%'");
    expect(rows).toEqual([]);
    expect(await h.db("users").count({ n: "*" }).first()).toEqual(users);
  }, 120_000);
});
