/**
 * CLI de migraciones y seeds contra DATABASE_URL (PostgreSQL real, cap. 6.2).
 *
 *   DATABASE_URL=postgres://... npx tsx apps/api/src/db/cli.ts migrate
 *   DATABASE_URL=postgres://... npx tsx apps/api/src/db/cli.ts rollback:1
 *   DATABASE_URL=postgres://... npx tsx apps/api/src/db/cli.ts rollback:all
 *   DATABASE_URL=postgres://... npx tsx apps/api/src/db/cli.ts rollback:name <NNN_tema>
 *   DATABASE_URL=postgres://... npx tsx apps/api/src/db/cli.ts seed
 *   DATABASE_URL=postgres://... npx tsx apps/api/src/db/cli.ts bootstrap
 *   DATABASE_URL=postgres://... npx tsx apps/api/src/db/cli.ts demo-teams <email> [equipo...]
 *   ... cli.ts create-admin <email> <nombre> (--password-stdin | --password-file <ruta 0600>) [--allow-additional-admin]
 *   ... cli.ts reset-password <email> (--password-stdin | --password-file <ruta 0600>)
 *   ... cli.ts reset-v1 dry-run                         (V1 ADM-7; último recurso: lo normal es «Mantenimiento» en la web)
 *   S9_RESET_CONFIRM=<huella del plan> ... cli.ts reset-v1 apply
 *
 * `create-admin` (TD-023) crea el primer administrador SIN SQL. La contraseña
 * va por stdin o por un fichero 0600, nunca por argv; aplica la política de
 * contraseñas; se niega si ya hay un admin salvo `--allow-additional-admin`
 * (que queda auditado); no usa `seed`.
 *
 * `reset-password` (ADM-3, D-OP-8) es la vía de EMERGENCIA local cuando sólo hay un administrador (con varios se usa
 * la recuperación por token desde la web): fija la contraseña de una cuenta, cierra sus sesiones y anula sus tokens de
 * recuperación. Misma entrada segura (stdin o fichero 0600, nunca argv), política única y auditoría sin la contraseña.
 *
 * `reset-v1` (ADM-7) es el EQUIVALENTE de último recurso del reset previo a V1 de la web: las MISMAS precondiciones
 * (modo mantenimiento manual activo, copia de ADM-6 de esta ventana verificada, nada en curso, una sola vez) y la
 * misma librería; `apply` exige en el ENTORNO (nunca en argv) la huella del plan que imprimió `dry-run`.
 * Ver docs/operations/v1-reset.md.
 *
 * TD-033 (capa 2) · `migrate`, `bootstrap`, `seed` y los `rollback:*` cambian el esquema: exigen el rol dueño (`arena`),
 * que en el stack sólo tiene `docker compose run --rm db-setup`. Al terminar, los tres primeros dejan los roles de
 * servicio y sus permisos al día (service-roles.ts); los roles se crean si S9_DB_ROLES_DIR apunta a sus contraseñas.
 *   ... cli.ts roles:apply   sólo roles y permisos (repara; no migra)
 *   ... cli.ts roles:check   compara lo concedido con lo declarado (rc 1 si difiere); no cambia nada
 *   ... cli.ts roles:drop    vuelta atrás: retira los roles de servicio; los datos y `arena` no se tocan
 *
 * `seed` incluye usuarios de desarrollo con contraseña conocida: SOLO para
 * desarrollo. `bootstrap` aplica únicamente el contenido base (ruleset,
 * catálogo y mapa) y es el comando apto para un entorno real.
 *
 * `rollback:1` revierte SOLO la última migración DE LA LISTA entre las aplicadas (exactamente una, no un lote).
 * `rollback:name <NNN_tema>` (EQ5e) revierte UNA migración concreta por nombre,
 * esté o no al final de la historia (no depende del orden de integración).
 * `rollback:all` revierte TODAS las migraciones: es DESTRUCTIVA, borra el
 * esquema entero (todas las tablas), no solo la última. No hay `rollback`
 * a secas: un operador debe elegir explícitamente cuál de las dos quiere,
 * para no destruir el esquema completo pensando que deshace un solo paso.
 *
 * `demo-teams` crea equipos de tres bots para un usuario QUE YA EXISTE, con
 * código de los bots de ejemplo y loadouts de arquetipo validados. Las
 * versiones quedan en `draft`: la validación en sandbox no se salta.
 */
import { createDb } from "./connection.js";
import { migrateToLatest, rollbackAll, rollbackLast, rollbackNamed } from "./migrations.js";
import { seedContent, seedDev } from "./seeds/dev.js";
import { formatDemoTeamsResult, seedDemoTeams } from "./seeds/demo-teams.js";
import { createAdmin, CreateAdminError } from "../services/create-admin.js";
import {
  parseCreateAdminArgs,
  parseResetPasswordArgs,
  PasswordInputError,
  readPasswordFile,
  readPasswordStdin,
} from "./password-input.js";
import { resetPasswordLocal, ResetPasswordCliError } from "../services/account-recovery.js";
import { resetCli } from "../services/v1-reset.js";
import {
  applyServiceGrants,
  dropServiceRoles,
  ensureServiceRoles,
  readRolePasswords,
  serviceRoleProblems,
  ServiceRolesError,
} from "./service-roles.js";

const cmd = process.argv[2];
const db = createDb();

/** Órdenes que cambian el esquema o los roles: con el rol de un servicio fallarían a medias, así que se avisa antes. */
const OWNER_COMMANDS = /^(migrate|seed|bootstrap|rollback:.+|roles:.+)$/;

async function ownerRole(): Promise<boolean> {
  const { rows } = (await db.raw("SELECT has_schema_privilege('public', 'CREATE') AS ok")) as {
    rows: { ok: boolean }[];
  };
  return rows[0].ok;
}

/** Roles y permisos al día. Las contraseñas se leen ANTES de migrar: si falta un secreto, no se ha tocado nada. */
const rolesDir = process.env.S9_DB_ROLES_DIR;
const readPasswords = () => (rolesDir ? readRolePasswords(rolesDir) : null);
async function syncRoles(passwords: ReturnType<typeof readPasswords>): Promise<void> {
  if (passwords) await ensureServiceRoles(db, passwords);
  const roles = await applyServiceGrants(db);
  console.log(roles.length ? `Permisos aplicados: ${roles.join(", ")}.` : "Sin roles de servicio en esta base.");
}

try {
  // `seed` crea un administrador con una contraseña publicada en el repositorio. BUILD_COMMIT sólo lo ponen las imágenes.
  if (cmd === "seed" && process.env.BUILD_COMMIT) {
    console.error("cli.ts seed: sólo para desarrollo. En una instalación, usa bootstrap y create-admin.");
    process.exitCode = 2;
  } else if (OWNER_COMMANDS.test(cmd ?? "") && !(await ownerRole())) {
    console.error(
      `cli.ts ${cmd}: este usuario de PostgreSQL no puede cambiar el esquema. En el stack: ` +
        "docker compose run --rm db-setup npx tsx apps/api/src/db/cli.ts " +
        cmd,
    );
    process.exitCode = 2;
  } else if (cmd === "migrate") {
    const passwords = readPasswords();
    await migrateToLatest(db);
    await syncRoles(passwords);
    console.log("Migraciones aplicadas.");
  } else if (cmd === "rollback:1") {
    await rollbackLast(db);
    console.log("Última migración revertida (una migración, no un lote).");
  } else if (cmd === "rollback:name") {
    const name = process.argv[3];
    if (!name) {
      console.error("Uso: cli.ts rollback:name <NNN_tema> (p. ej. 017_streaming_admin)");
      process.exitCode = 2;
    } else {
      await rollbackNamed(db, name);
      console.log(`Migración ${name} revertida (sólo ésa).`);
    }
  } else if (cmd === "rollback:all") {
    console.warn("ATENCIÓN: rollback:all revierte TODAS las migraciones y destruye el esquema completo.");
    await rollbackAll(db);
    console.log("Todas las migraciones revertidas (esquema destruido).");
  } else if (cmd === "rollback") {
    console.error(
      "Uso ambiguo: 'rollback' ya no existe. Usa 'rollback:1' (revierte solo la última " +
        "migración) o 'rollback:all' (DESTRUCTIVA: revierte todas y borra el esquema entero).",
    );
    process.exitCode = 2;
  } else if (cmd === "seed") {
    const passwords = readPasswords();
    await migrateToLatest(db);
    await seedDev(db);
    await syncRoles(passwords);
    console.log("Seeds de desarrollo aplicados.");
  } else if (cmd === "bootstrap") {
    const passwords = readPasswords();
    await migrateToLatest(db);
    await seedContent(db);
    await syncRoles(passwords);
    console.log("Contenido base aplicado (ruleset, catálogo, mapa). Sin usuarios.");
  } else if (cmd === "roles:apply") {
    await syncRoles(readPasswords());
  } else if (cmd === "roles:check") {
    const problems = await serviceRoleProblems(db);
    for (const p of problems) console.error(p);
    console.log(problems.length ? `Permisos: ${problems.length} diferencias.` : "Permisos conformes.");
    if (problems.length) process.exitCode = 1;
  } else if (cmd === "roles:drop") {
    const roles = await dropServiceRoles(db);
    console.log(roles.length ? `Roles retirados: ${roles.join(", ")}.` : "No había roles de servicio.");
  } else if (cmd === "create-admin") {
    // TD-023 · primer administrador sin SQL. La contraseña NUNCA va en argv.
    try {
      const args = parseCreateAdminArgs(process.argv.slice(3));
      const password = args.source.kind === "file" ? readPasswordFile(args.source.path) : await readPasswordStdin();
      const r = await createAdmin(db, {
        email: args.email,
        displayName: args.displayName,
        password,
        allowAdditionalAdmin: args.allowAdditionalAdmin,
      });
      console.log(`Administrador creado: ${r.email} (id ${r.userId})${r.additional ? " [adicional, auditado]" : ""}.`);
    } catch (e) {
      // Códigos de salida de create-admin (documentados en docs/operations/first-run.md):
      //   0 creado · 1 ya existe un administrador · 2 uso o entrada inválidos (argumentos, fichero de
      //   contraseña inexistente o con permisos/propietario/tipo inválidos, política de contraseñas)
      //   · 3 precondición de estado (el email ya existe, o faltan los roles base: ejecuta `bootstrap`)
      //   · 4 error inesperado (sin traza; sólo el tipo y el código).
      if (e instanceof PasswordInputError) {
        console.error(`create-admin: ${e.message}`);
        process.exitCode = 2;
      } else if (e instanceof CreateAdminError) {
        console.error(`create-admin: ${e.message}`);
        process.exitCode = e.code === "invalid_input" ? 2 : e.code === "admin_exists" ? 1 : 3;
      } else {
        const err = e as { name?: string; code?: string };
        console.error(`create-admin: error inesperado (${err.name ?? "Error"}${err.code ? ` ${err.code}` : ""})`);
        process.exitCode = 4;
      }
    }
  } else if (cmd === "reset-password") {
    // ADM-3 · recuperación local de emergencia. Códigos de salida: 0 hecho · 2 uso o entrada inválidos (incluida la
    // política de contraseñas) · 3 la cuenta no existe · 4 error inesperado (sin traza).
    try {
      const args = parseResetPasswordArgs(process.argv.slice(3));
      const password = args.source.kind === "file" ? readPasswordFile(args.source.path) : await readPasswordStdin();
      const r = await resetPasswordLocal(db, { email: args.email, password });
      console.log(
        `Contraseña restablecida: ${r.email} (id ${r.userId}); sesiones cerradas: ${r.sessionsRevoked}.` +
          (r.blocked ? " AVISO: la cuenta sigue BLOQUEADA (desbloquéala desde la web)." : ""),
      );
    } catch (e) {
      if (e instanceof PasswordInputError) {
        console.error(`reset-password: ${e.message}`);
        process.exitCode = 2;
      } else if (e instanceof ResetPasswordCliError) {
        console.error(`reset-password: ${e.message}`);
        process.exitCode = e.code === "invalid_input" ? 2 : 3;
      } else {
        const err = e as { name?: string; code?: string };
        console.error(`reset-password: error inesperado (${err.name ?? "Error"}${err.code ? ` ${err.code}` : ""})`);
        process.exitCode = 4;
      }
    }
  } else if (cmd === "reset-v1") {
    // V1 ADM-7 · códigos: 0 OK · 1 verificación/error antes del COMMIT · 2 uso, precondición o huella · 3 ya aplicado
    // · 4 fallo tras el COMMIT (STOP: comprobar la marca y restaurar la copia).
    process.exitCode = await resetCli(db, process.argv.slice(3), process.env, (l) => console.log(l));
  } else if (cmd === "demo-teams") {
    const email = process.argv[3];
    if (!email) {
      console.error("Uso: cli.ts demo-teams <email-del-propietario> [nombre-equipo...]");
      process.exitCode = 2;
    } else {
      const teams = process.argv.slice(4);
      const r = await seedDemoTeams(db, email, teams.length > 0 ? teams : undefined);
      console.log(formatDemoTeamsResult(r));
    }
  } else {
    console.error(
      "Uso: cli.ts <migrate|rollback:1|rollback:name|rollback:all|seed|bootstrap|create-admin|reset-password|reset-v1|demo-teams|" +
        "roles:apply|roles:check|roles:drop>",
    );
    process.exitCode = 2;
  }
} catch (e) {
  if (!(e instanceof ServiceRolesError)) throw e;
  console.error(`cli.ts ${cmd}: ${e.message}`);
  process.exitCode = 2;
} finally {
  await db.destroy();
}
