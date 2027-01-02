/**
 * TD-033 (capa 2) · Un rol de PostgreSQL por servicio, con lo que su código usa y nada más.
 *
 * `arena` (POSTGRES_USER) sigue siendo el dueño de las tablas: sólo lo usan el contenedor de PostgreSQL, el servicio
 * puntual `db-setup` (migraciones y este fichero) y `backup`. Los servicios que se quedan en marcha entran con el suyo.
 *
 * `GRANTS` es la ÚNICA fuente. Cada celda es, literalmente, la lista de privilegios de un GRANT. Una tabla que no esté
 * aquí queda cerrada a todos los servicios, y service-roles.test.ts lo pone en rojo: una migración que crea una tabla
 * tiene que decidir quién la usa. Por qué cada servicio necesita lo suyo: docs/technical/database.md.
 *
 * `s9_api` escribe sólo con las órdenes (INSERT, UPDATE, DELETE) que su código usa en cada tabla, sin bajar a columnas.
 * Un SELECT … FOR UPDATE o FOR SHARE exige UPDATE en cada tabla que bloquea, aunque no la cambie (`user_roles`).
 * Donde sólo el reset previo a V1 borra, su DELETE sirve también para el LOCK TABLE que toma antes. El
 * worker no puede anular una batalla: sólo devolver el Elo de una ya anulada.
 *
 * Los roles son globales del servidor y no viajan en `pg_dump`; por eso no es una migración. Se aplica al terminar
 * `cli.ts migrate|bootstrap` cuando los roles existen o hay contraseñas para crearlos.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Knex } from "knex";

export const SERVICE_ROLES = ["s9_api", "s9_worker", "s9_builder", "s9_replay"] as const;
export type ServiceRole = (typeof SERVICE_ROLES)[number];

/** Fichero de secreto (bajo /run/secrets) con la contraseña de cada rol. */
export const PASSWORD_FILES: Readonly<Record<ServiceRole, string>> = Object.freeze({
  s9_api: "db_api_password",
  s9_worker: "db_worker_password",
  s9_builder: "db_builder_password",
  s9_replay: "db_replay_password",
});

type Cell = Partial<Record<ServiceRole, string>>;
const R = "SELECT";
const RI = "SELECT, INSERT";
const RIU = "SELECT, INSERT, UPDATE";
const RD = "SELECT, DELETE";
const RW = "SELECT, INSERT, UPDATE, DELETE";

/** Tabla → rol → privilegios. Rol ausente = ningún acceso. */
export const GRANTS: Readonly<Record<string, Cell>> = Object.freeze({
  // ── Identidad y credenciales: SÓLO la API ──
  users: { s9_api: RIU },
  roles: { s9_api: R },
  user_roles: { s9_api: RW },
  sessions: { s9_api: RIU },
  session_refresh_tokens: { s9_api: RIU },
  password_resets: { s9_api: RIU },
  pending_accounts: { s9_api: RW },
  admin_recovery_kits: { s9_api: RW },
  install_state: { s9_api: RIU },
  api_usage: { s9_api: RW },
  streaming_settings: { s9_api: "SELECT, UPDATE" },
  streaming_credentials: { s9_api: RW },
  streaming_ingests: { s9_api: RIU },
  streaming_sessions: { s9_api: RW },
  // ── Equipos, mapas y catálogo ──
  // v1x:F · el worker sólo lee quién es el capitán: a su cuenta le cuenta la memoria del equipo.
  teams: { s9_api: RW, s9_worker: "SELECT (id, captain_id)" },
  team_members: { s9_api: RW },
  team_entry_consents: { s9_api: RW },
  team_invitations: { s9_api: RW },
  tournament_invitations: { s9_api: RW },
  maps: { s9_api: RIU, s9_worker: RI },
  map_versions: { s9_api: RIU, s9_worker: RI },
  catalog_versions: { s9_api: RIU, s9_worker: R },
  module_definitions: { s9_api: RI, s9_worker: R },
  loadout_modules: { s9_api: RI },
  rulesets: { s9_api: "SELECT, UPDATE", s9_worker: R },
  // ── Bots y builds ──
  bots: { s9_api: RIU, s9_worker: R, s9_builder: R },
  bot_loadouts: { s9_api: RI, s9_worker: R, s9_builder: R },
  bot_versions: {
    s9_api: RIU,
    s9_worker: R,
    s9_builder: "SELECT, UPDATE (state, rejection_reason, artifact_hash, validated_build_id)",
  },
  builds: { s9_api: RIU, s9_worker: R, s9_builder: "SELECT, UPDATE (status, stages, artifact_hash, updated_at)" },
  artifacts: { s9_api: RI, s9_worker: R, s9_builder: "INSERT" },
  // ── Competición ──
  tournaments: { s9_api: RW, s9_worker: "SELECT, UPDATE (state, catalog_version, champion_bot_id, champion_team_id)" },
  entries: { s9_api: RW, s9_worker: R },
  matches: { s9_api: RD, s9_worker: "SELECT, INSERT, UPDATE (state, pairing, winner_bot_id, winner_team_id)" },
  battles: {
    s9_api: RW,
    s9_worker:
      "SELECT, INSERT, UPDATE (status, map_id, map_version, started_at, finished_at, claimed_by, lease_expires_at, run_attempts, " +
      "failure_kind, result, final_state_hash, engine_versions, replay_ref, replay_hash)",
    s9_replay: "SELECT, UPDATE (replay_ref, replay_hash)",
  },
  participants: {
    s9_api: RW,
    s9_worker: "SELECT, INSERT, UPDATE (outcome, cpu_ms, diagnostics)",
    s9_replay: "SELECT, UPDATE (diagnostics)",
  },
  battle_stats: { s9_api: RD, s9_worker: "SELECT, INSERT, DELETE" },
  // La API no escribe en el Elo: al anular una batalla sólo la marca, y quien lo devuelve es el worker.
  ratings: { s9_api: RD, s9_worker: "SELECT, INSERT, UPDATE (rating, wins, losses, draws, updated_at)" },
  rating_events: { s9_api: RD, s9_worker: "SELECT, INSERT, UPDATE (reverted)" },
  standings: { s9_api: "SELECT, INSERT, DELETE", s9_worker: "SELECT, INSERT, DELETE" },
  // Sin escritores en el código. DELETE: el reset de V1 la bloquea en exclusiva (LOCK TABLE lo exige).
  achievements: { s9_api: RD },
  jobs: {
    s9_api: RW,
    s9_worker:
      "SELECT, INSERT, UPDATE (status, locked_by, locked_at, attempts, run_after, last_error, error_class, payload, " +
      "updated_at)",
    s9_builder:
      "SELECT, UPDATE (status, locked_by, locked_at, attempts, max_attempts, run_after, last_error, error_class, " +
      "updated_at)",
  },
  // ── Replays ──
  replay_artifacts: {
    s9_api: "SELECT, UPDATE",
    s9_worker: "SELECT, INSERT, UPDATE (stats_state)",
    s9_replay:
      "SELECT, UPDATE (state, trashed_at, trashed_by, trash_reason, trash_moved_at, purged_at, purge_requested_at, " +
      "purge_requested_by, restore_requested_at, restore_requested_by)",
  },
  replay_cleanup_plans: { s9_api: RIU },
  replay_janitor_state: { s9_api: R, s9_replay: "SELECT, INSERT, UPDATE" },
  // ── Ajustes, operación y auditoría ──
  app_runtime_settings: { s9_api: RIU, s9_worker: R },
  system_settings: { s9_api: RIU, s9_worker: R, s9_replay: R },
  maintenance_state: { s9_api: "SELECT, UPDATE", s9_worker: R, s9_builder: R, s9_replay: R },
  admin_operations: { s9_api: RIU },
  backup_executor_state: { s9_api: R },
  service_heartbeats: { s9_api: R, s9_worker: "SELECT, INSERT, UPDATE", s9_builder: "SELECT, INSERT, UPDATE" },
  security_findings: { s9_api: R },
  // Sólo inserción, y nadie elige `id` ni `at`: no se puede antedatar una entrada ni romper la numeración. Los workers ni
  // siquiera la leen (guarda correos y acciones de administración); de ellos, sólo el janitor anota a nombre de alguien.
  audit_log: {
    s9_api: "SELECT, INSERT (actor_id, action, target, detail, correlation_id)",
    s9_worker: "INSERT (action, target, detail)",
    s9_builder: "INSERT (action, target, detail)",
    s9_replay: "INSERT (actor_id, action, target, detail, correlation_id)",
  },
  // v1x:A · temporadas
  // El worker sólo las LEE: el cierre se coordina con un cerrojo consultivo (tournament-worker/src/season.ts).
  seasons: { s9_api: RIU, s9_worker: R },
  championships: { s9_api: RIU },
  // Historial: sólo crece. El reset previo a V1 lo vacía por la clave ajena, sin permiso propio.
  tournament_champion_events: { s9_api: RI },
  // v1x:B · reglamento
  rule_templates: { s9_api: RIU },
  rule_template_versions: { s9_api: RI },
  tournament_rules: { s9_api: RW, s9_worker: R },
  // v1x:C · Elo
  // El worker devuelve el Elo de una batalla anulada, pero no ve los perfiles editables: sólo la copia congelada.
  scoped_ratings: { s9_api: RD, s9_worker: "SELECT, INSERT, UPDATE (rating, wins, losses, draws, updated_at)" },
  scoped_rating_events: { s9_api: RD, s9_worker: "SELECT, INSERT, UPDATE (reverted)" },
  rating_profiles: { s9_api: RW },
  rating_season_profiles: { s9_api: RW, s9_worker: R },
  // v1x:D · alineaciones. El worker bloquea y fija quién juega; no cambia políticas ni plantillas. El DELETE de la API en
  // las tablas que no borra es para el LOCK TABLE del reset previo a V1.
  tournament_roster_policies: { s9_api: RW, s9_worker: R },
  tournament_reserves: { s9_api: RW, s9_worker: R },
  tournament_bot_versions: { s9_api: "SELECT, INSERT, DELETE", s9_worker: R },
  match_lineup_windows: {
    s9_api: "SELECT, UPDATE, DELETE",
    s9_worker: "SELECT, INSERT, UPDATE (locked_at, started_at)",
  },
  team_lineups: { s9_api: RW, s9_worker: RIU },
  battle_lineups: { s9_api: RD, s9_worker: RI },
  team_lineup_presets: { s9_api: RW },
  lineup_history: { s9_api: "SELECT, INSERT, DELETE", s9_worker: "INSERT" },
  // v1x:E · mapas y despliegue
  formations: { s9_api: RW, s9_worker: R },
  tournament_map_policies: { s9_api: RW, s9_worker: R },
  tournament_setups: { s9_api: RW, s9_worker: R },
  map_decisions: { s9_api: RD, s9_worker: RI },
  battle_deployments: { s9_api: RD, s9_worker: RIU },
  // v1x:F · memoria
  memory_settings: { s9_api: "SELECT, UPDATE", s9_worker: R },
  memory_tournament_policies: { s9_api: RW, s9_worker: R },
  memory_spaces: { s9_api: RW, s9_worker: "SELECT, INSERT, UPDATE (last_n, owner_id)" },
  memory_snapshots: { s9_api: RW, s9_worker: "SELECT, INSERT" },
  // El DELETE de la API es el del reset previo a V1.
  memory_battles: { s9_api: "SELECT, INSERT, DELETE", s9_worker: "SELECT, INSERT, UPDATE (inputs, spaces)" },
  memory_journal: { s9_api: "SELECT, UPDATE (lines, bytes)", s9_worker: "SELECT, INSERT, UPDATE (individual, team)" },
  // v2x:H · catálogo de ensayo. El UPDATE de `trial_catalogs` es para bloquear la fila (FOR UPDATE); lo demás no cambia. El
  // DELETE de `battle_systems` es el del reset previo a V1.
  trial_catalogs: { s9_api: RIU },
  trial_catalog_versions: { s9_api: RI },
  bot_vehicles: { s9_api: RI },
  battle_systems: { s9_api: "SELECT, INSERT, DELETE", s9_worker: R },
  knex_migrations: { s9_api: R },
  knex_migrations_lock: { s9_api: R },
});

export interface Privilege {
  table: string;
  privilege: string;
  /** null = tabla entera. */
  column: string | null;
}

/** Privilegios de un rol, uno por fila. */
export function privilegesOf(role: ServiceRole, grants: Readonly<Record<string, Cell>> = GRANTS): Privilege[] {
  return Object.entries(grants).flatMap(([table, cell]) =>
    [...(cell[role] ?? "").matchAll(/([A-Z]+)(?:\s*\(([^)]*)\))?/g)].flatMap((m): Privilege[] =>
      m[2] === undefined
        ? [{ table, privilege: m[1], column: null }]
        : m[2].split(",").map((c) => ({ table, privilege: m[1], column: c.trim() })),
    ),
  );
}

export class ServiceRolesError extends Error {}

/** Lee las contraseñas de los ficheros de secreto. Falla antes de tocar nada si falta alguna o si se repiten. */
export function readRolePasswords(dir: string): Record<ServiceRole, string> {
  const out = {} as Record<ServiceRole, string>;
  for (const role of SERVICE_ROLES) {
    const file = PASSWORD_FILES[role];
    let value: string;
    try {
      value = readFileSync(join(dir, file), "utf8").trim();
    } catch (e) {
      const code = (e as { code?: string }).code ?? "error";
      throw new ServiceRolesError(`no se puede leer el secreto ${file} (${code}): ejecuta init-secrets.sh`);
    }
    if (!/^[\x21-\x7e]{20,}$/.test(value))
      throw new ServiceRolesError(`el secreto ${file} está vacío o no vale (20 o más caracteres ASCII sin espacios)`);
    out[role] = value;
  }
  if (new Set(Object.values(out)).size !== SERVICE_ROLES.length)
    throw new ServiceRolesError("dos roles comparten contraseña: cada servicio tiene que tener la suya");
  return out;
}

/** Verificador SCRAM-SHA-256: es lo que se envía al servidor, así la contraseña nunca puede acabar en sus registros. */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const hmac = (msg: string) => createHmac("sha256", salted).update(msg).digest();
  const stored = createHash("sha256").update(hmac("Client Key")).digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored}:${hmac("Server Key").toString("base64")}`;
}

function verifierMatches(verifier: string | null, password: string): boolean {
  const m = /^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/=]+)\$/.exec(verifier ?? "");
  if (!m) return false;
  const again = Buffer.from(scramVerifier(password, Buffer.from(m[2], "base64"), Number(m[1])));
  const current = Buffer.from(verifier!);
  return again.length === current.length && timingSafeEqual(again, current);
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const ATTRIBUTES = "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT";

/** Crea los roles que falten y devuelve a su sitio los que hayan cambiado. Idempotente. Exige el rol dueño (`arena`). */
export async function ensureServiceRoles(db: Knex, passwords: Record<ServiceRole, string>): Promise<void> {
  await db.transaction(async (trx) => {
    // Los roles son del servidor entero: el cerrojo también (uno consultivo sólo vale dentro de su base).
    await trx.raw("LOCK TABLE pg_authid IN SHARE ROW EXCLUSIVE MODE");
    const { rows } = (await trx.raw("SELECT rolname, rolpassword FROM pg_authid WHERE rolname = ANY(?)", [
      [...SERVICE_ROLES],
    ])) as { rows: { rolname: string; rolpassword: string | null }[] };
    const current = new Map(rows.map((r) => [r.rolname, r.rolpassword]));
    for (const role of SERVICE_ROLES) {
      if (!current.has(role)) await trx.raw(`CREATE ROLE ${role}`);
      // El verificador sólo lleva base64 y separadores: cabe entre comillas sin escapar nada.
      const password = verifierMatches(current.get(role) ?? null, passwords[role])
        ? ""
        : ` PASSWORD '${scramVerifier(passwords[role])}'`;
      await trx.raw(`ALTER ROLE ${role} ${ATTRIBUTES}${password}`);
    }
    // Ajustes de sesión guardados en el rol (`ALTER ROLE … SET`), generales o de una base: ninguno.
    const saved = (await trx.raw(
      `SELECT r.rolname, d.datname FROM pg_db_role_setting s
         JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = ANY(?)`,
      [[...SERVICE_ROLES]],
    )) as { rows: { rolname: string; datname: string | null }[] };
    for (const s of saved.rows)
      await trx.raw(`ALTER ROLE ${s.rolname} ${s.datname ? `IN DATABASE ${ident(s.datname)} ` : ""}RESET ALL`);
    // Un rol de servicio no hereda ni puede asumir ningún otro.
    const member = (await trx.raw(
      `SELECT g.rolname AS granted, m.rolname AS member FROM pg_auth_members a
         JOIN pg_roles g ON g.oid = a.roleid JOIN pg_roles m ON m.oid = a.member WHERE m.rolname = ANY(?)`,
      [[...SERVICE_ROLES]],
    )) as { rows: { granted: string; member: string }[] };
    for (const m of member.rows) await trx.raw(`REVOKE ${ident(m.granted)} FROM ${ident(m.member)}`);
  });
}

async function existingRoles(db: Knex): Promise<ServiceRole[]> {
  const { rows } = (await db.raw("SELECT rolname FROM pg_roles WHERE rolname = ANY(?)", [[...SERVICE_ROLES]])) as {
    rows: { rolname: ServiceRole }[];
  };
  return SERVICE_ROLES.filter((r) => rows.some((x) => x.rolname === r));
}

async function publicTables(db: Knex): Promise<string[]> {
  const { rows } = (await db.raw(
    "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') ORDER BY 1",
  )) as { rows: { relname: string }[] };
  return rows.map((r) => r.relname);
}

/**
 * Deja los permisos EXACTAMENTE como `GRANTS`: retira todo y concede, en una transacción. Sin ningún rol creado no toca
 * nada (una instalación que aún no ha pasado por `db-setup` sigue igual). Devuelve los roles a los que se aplicó.
 */
export async function applyServiceGrants(
  db: Knex,
  grants: Readonly<Record<string, Cell>> = GRANTS,
): Promise<ServiceRole[]> {
  return db.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('s9-service-roles'))");
    const roles = await existingRoles(trx);
    if (roles.length === 0) return roles;
    const list = roles.join(", ");
    const { rows } = (await trx.raw("SELECT current_database() AS d")) as { rows: { d: string }[] };
    const database = ident(rows[0].d);
    await trx.raw(`REVOKE CREATE, TEMPORARY ON DATABASE ${database} FROM PUBLIC, ${list}`);
    await trx.raw(`GRANT CONNECT ON DATABASE ${database} TO ${list}`);
    await trx.raw(`REVOKE ALL ON SCHEMA public FROM ${list}`);
    await trx.raw("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
    await trx.raw(`GRANT USAGE ON SCHEMA public TO ${list}`);
    await trx.raw(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, ${list}`);
    for (const table of await publicTables(trx)) {
      // Retirar el privilegio de tabla retira también los de sus columnas.
      await trx.raw(`REVOKE ALL ON TABLE public.${ident(table)} FROM PUBLIC, ${list}`);
      for (const role of roles) {
        const cell = grants[table]?.[role];
        if (cell) await trx.raw(`GRANT ${cell} ON TABLE public.${ident(table)} TO ${role}`);
      }
    }
    return roles;
  });
}

/** Lo que hay CONCEDIDO en la base frente a `GRANTS`, más los atributos de cada rol. [] = conforme. */
export async function serviceRoleProblems(db: Knex): Promise<string[]> {
  const problems: string[] = [];
  const names = [...SERVICE_ROLES];
  const attrs = (await db.raw(
    `SELECT r.rolname, r.rolcanlogin,
            r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls AS elevated,
            EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) AS member,
            EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = r.oid) AS owner,
            EXISTS (SELECT 1 FROM pg_db_role_setting s WHERE s.setrole = r.oid) AS settings,
            has_schema_privilege(r.oid, 'public', 'CREATE') AS can_create,
            has_database_privilege(r.oid, current_database(), 'CREATE, TEMPORARY') AS can_db
       FROM pg_roles r WHERE r.rolname = ANY(?)`,
    [names],
  )) as { rows: Record<string, unknown>[] };
  for (const role of names) {
    const a = attrs.rows.find((r) => r.rolname === role);
    if (!a) {
      problems.push(`${role}: no existe`);
      continue;
    }
    if (!a.rolcanlogin) problems.push(`${role}: no puede iniciar sesión`);
    if (a.elevated) problems.push(`${role}: tiene atributos de administración`);
    if (a.member) problems.push(`${role}: es miembro de otro rol`);
    if (a.settings) problems.push(`${role}: tiene ajustes de sesión guardados`);
    if (a.owner) problems.push(`${role}: es dueño de tablas`);
    if (a.can_create) problems.push(`${role}: puede crear objetos en public`);
    if (a.can_db) problems.push(`${role}: puede crear esquemas o tablas temporales`);
  }
  const tables = await publicTables(db);
  for (const t of tables) if (!(t in GRANTS)) problems.push(`${t}: tabla sin permisos declarados en GRANTS`);
  const { rows } = (await db.raw(
    `SELECT c.relname AS t, a.privilege_type AS p, NULL::text AS c, COALESCE(r.rolname, 'PUBLIC') AS role
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
      WHERE c.relnamespace = 'public'::regnamespace AND (r.rolname = ANY(?) OR a.grantee = 0)
     UNION ALL
     SELECT c.relname, a.privilege_type, t.attname, COALESCE(r.rolname, 'PUBLIC')
       FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid
      CROSS JOIN LATERAL aclexplode(t.attacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
      WHERE c.relnamespace = 'public'::regnamespace AND (r.rolname = ANY(?) OR a.grantee = 0)`,
    [names, names],
  )) as { rows: { t: string; p: string; c: string | null; role: string }[] };
  const text = (role: string, t: string, p: string, c: string | null) => `${role}: ${p}${c ? ` (${c})` : ""} en ${t}`;
  const actual = new Set(rows.map((r) => text(r.role, r.t, r.p, r.c)));
  const expected = new Set(
    names.flatMap((role) =>
      privilegesOf(role)
        .filter((p) => tables.includes(p.table))
        .map((p) => text(role, p.table, p.privilege, p.column)),
    ),
  );
  for (const x of actual) if (!expected.has(x)) problems.push(`sobra · ${x}`);
  for (const x of expected) if (!actual.has(x)) problems.push(`falta · ${x}`);
  return problems;
}

/** Vuelta atrás: retira permisos y roles. Los datos y el rol `arena` no se tocan. */
export async function dropServiceRoles(db: Knex): Promise<ServiceRole[]> {
  return db.transaction(async (trx) => {
    const roles = await existingRoles(trx);
    for (const role of roles) {
      await trx.raw(`DROP OWNED BY ${role}`);
      await trx.raw(`DROP ROLE ${role}`);
    }
    return roles;
  });
}

const AUTH_FAILED = new Set(["28P01", "28000"]);
const SETUP_HINT = "ejecuta `docker compose run --rm db-setup` (docs/operations/upgrades.md) y vuelve a arrancar";

/**
 * Comprobación de arranque: si la BD rechaza al servicio o le faltan permisos, devuelve el motivo para que el proceso
 * termine con un mensaje claro. Cualquier otro fallo (BD caída, esquema a medio migrar) devuelve null: cada servicio ya
 * sabe esperar un corte. Con un DSN de un rol dueño no falta nada, así que no cambia el desarrollo local.
 */
export async function databaseAccessProblem(db: Knex, role: ServiceRole): Promise<string | null> {
  try {
    const { rows } = (await db.raw(
      `SELECT DISTINCT x.t FROM jsonb_to_recordset(?::jsonb) AS x(t text, p text, c text)
        WHERE CASE WHEN to_regclass('public.' || quote_ident(x.t)) IS NULL THEN false
                   WHEN x.c IS NULL THEN NOT has_table_privilege('public.' || quote_ident(x.t), x.p)
                   ELSE NOT has_column_privilege('public.' || quote_ident(x.t), x.c, x.p) END
        ORDER BY 1`,
      [JSON.stringify(privilegesOf(role).map((p) => ({ t: p.table, p: p.privilege, c: p.column })))],
    )) as { rows: { t: string }[] };
    if (rows.length === 0) return null;
    return `faltan permisos de PostgreSQL en ${rows.map((r) => r.t).join(", ")}: ${SETUP_HINT}`;
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    if (AUTH_FAILED.has(code)) return `PostgreSQL rechaza el usuario de este servicio (${code}): ${SETUP_HINT}`;
    if (code === "42501") return `sin acceso al esquema public (${code}): ${SETUP_HINT}`;
    return null;
  }
}

/** `databaseAccessProblem` para un entrypoint: lo registra y termina el proceso con 1. */
export async function requireDatabaseAccess(db: Knex, role: ServiceRole, service: string): Promise<void> {
  const problem = await databaseAccessProblem(db, role);
  if (!problem) return;
  console.error(JSON.stringify({ level: "error", service, msg: problem }));
  process.exit(1);
}
