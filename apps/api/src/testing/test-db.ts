/**
 * PostgreSQL embebido para tests (ADR-E7-002) con fallback externo (R2.3, ERR-GES-04).
 *
 * El entorno de desarrollo no tiene Postgres local ni Docker; `embedded-postgres`
 * descarga binarios oficiales (PostgreSQL 18.x) y arranca un clúster a nivel de
 * usuario, sin root. Los tests corren así contra PostgreSQL REAL, con el mismo SQL
 * de migraciones que producción (DATABASE_URL, cap. 6.2).
 *
 * En Windows el clúster embebido no arranca (pg_ctl falla, ERR-GES-04). Fallback:
 * si `DATABASE_URL` está definida, los tests usan ese servidor en vez del embebido,
 * creando una base de datos EFÍMERA con nombre único por test (aislamiento entre
 * ficheros en paralelo) y borrándola al terminar. Ver docs/getting-started.md.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { createDb, type Db } from "../db/connection.js";
import { migrateToLatest } from "../db/migrations.js";
import { applyServiceGrants, ensureServiceRoles, SERVICE_ROLES, type ServiceRole } from "../db/service-roles.js";

// R1.4 (ERR-SEC-01): los tests firman y verifican tokens en el MISMO proceso.
// En vez de reintroducir un literal de secreto, activamos el modo de desarrollo
// EXPLÍCITO, que usa un secreto efímero aleatorio por proceso. Nunca en producción.
process.env.ARENA_DEV_INSECURE_SECRETS ??= "1";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

/** El puerto elegido lo ocupó otro proceso entre `freePort()` y el arranque (TOCTOU). */
export class PortBusyError extends Error {}

/**
 * `freePort()` cierra el puerto antes de que el servidor lo abra: otro proceso (otro fichero de
 * test en paralelo) puede quedárselo en ese hueco. Se relanza SÓLO si `isBusy(error)` confirma
 * que el fallo es ese (y con tope); cualquier otro error se propaga tal cual.
 */
export async function startOnFreePort<T>(
  launch: (port: number) => Promise<T>,
  opts: { isBusy: (e: unknown) => boolean; pickPort?: () => Promise<number>; maxAttempts?: number },
): Promise<{ value: T; port: number; attempts: number }> {
  const pick = opts.pickPort ?? freePort;
  const max = opts.maxAttempts ?? 5;
  for (let attempt = 1; ; attempt++) {
    const port = await pick();
    try {
      return { value: await launch(port), port, attempts: attempt };
    } catch (e) {
      if (!opts.isBusy(e) || attempt >= max) throw e;
    }
  }
}

/**
 * Para el clúster con plazo. Si vence con Postgres aún vivo se MATA el proceso (SIGKILL, por pid) y se
 * espera a que desaparezca: nunca se debe borrar el directorio de datos de un clúster en marcha.
 * El temporizador se limpia siempre al resolver.
 */
export async function stopOrKill(pg: { stop(): Promise<void> }, graceMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  await Promise.race([
    pg.stop().catch(() => {}),
    new Promise<void>((r) => {
      timer = setTimeout(() => {
        timedOut = true;
        r();
      }, graceMs);
    }),
  ]);
  clearTimeout(timer);
  if (!timedOut) return;
  const pid = (pg as unknown as { process?: { pid?: number } }).process?.pid;
  if (!pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return; // ya no existe
  }
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Un intento de arranque del clúster embebido. `embedded-postgres` rechaza con `undefined` si el
 * proceso sale pronto; la causa sólo está en sus logs, que se capturan para distinguir «puerto
 * ocupado» de cualquier otro fallo. En fallo no deja el directorio de datos.
 */
const STOP_GRACE_MS = 5_000;
const BUSY_IPV4 = /could not bind IPv4 address[^\n]*address already in use/i;
const BUSY_ANY = /address already in use|could not create any TCP\/IP sockets/i;

export async function launchEmbedded(port: number): Promise<EmbeddedPostgres & { dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), "e7-pg-"));
  let logs = "";
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: "postgres",
    password: "postgres",
    port,
    persistent: false,
    onLog: (m: unknown) => void (logs += String(m)),
  });
  // `start()` rechaza con `undefined` cuando el proceso YA salió, sin limpiar su estado interno: llamar
  // entonces a `stop()` espera un `exit` que no volverá a emitirse y no resuelve nunca. Sólo se para el
  // clúster si `start()` llegó a resolver (caso de bind IPv4 parcial) y, aun así, con plazo.
  let started = false;
  try {
    await pg.initialise();
    await pg.start();
    started = true;
    // Postgres arranca aunque falle UNA dirección: si 127.0.0.1:puerto es de otro proceso pero
    // `::` queda libre, «arranca» y el test acabaría hablando con el proceso equivocado.
    if (BUSY_IPV4.test(logs)) throw new PortBusyError("dirección IPv4 ocupada");
  } catch (e) {
    if (started) await stopOrKill(pg, STOP_GRACE_MS);
    rmSync(dataDir, { recursive: true, force: true });
    if (e instanceof PortBusyError || BUSY_ANY.test(logs))
      throw new PortBusyError(`puerto ${port} ocupado: ${logs.slice(-300)}`);
    // Fallo que NO es de puerto: el diagnóstico de arranque (antes iba a console.log) no se pierde.
    console.error(`[test-db] el clúster embebido falló al arrancar:\n${logs}`);
    throw e ?? new Error(`el clúster embebido salió al arrancar: ${logs.slice(-2000)}`);
  }
  return Object.assign(pg, { dataDir });
}

export interface TestDbHandle {
  db: Db;
  url: string;
  /** TD-033 · conexión con el rol de un servicio, como en el stack: `db` es el dueño y no detecta un permiso que falta. */
  as(role: ServiceRole): Promise<Db>;
  stop(): Promise<void>;
}

/** Contraseñas fijas de prueba: los roles son del servidor entero y varios ficheros pueden compartirlo (DATABASE_URL). */
export const TEST_ROLE_PASSWORDS = Object.fromEntries(
  SERVICE_ROLES.map((r) => [r, `solo-para-pruebas-${r}`]),
) as Record<ServiceRole, string>;

function roleConnections(db: Db, url: string) {
  const open = new Map<ServiceRole, Db>();
  let ready: Promise<unknown> | undefined;
  return {
    async as(role: ServiceRole): Promise<Db> {
      ready ??= ensureServiceRoles(db, TEST_ROLE_PASSWORDS).then(() => applyServiceGrants(db));
      await ready;
      const u = new URL(url);
      u.username = role;
      u.password = TEST_ROLE_PASSWORDS[role];
      if (!open.has(role)) open.set(role, createDb(u.toString()));
      return open.get(role)!;
    },
    close: () => Promise.all([...open.values()].map((d) => d.destroy())),
  };
}

/**
 * Fallback R2.3: usa un PostgreSQL externo (DATABASE_URL) en vez del embebido.
 * Crea una base de datos efímera de nombre único en ese servidor y la borra en stop().
 * El usuario de la URL necesita permiso CREATEDB.
 */
async function startExternalTestDb(serverUrl: string, opts: { migrate?: boolean }): Promise<TestDbHandle> {
  const dbName = `arena_test_${randomBytes(8).toString("hex")}`;
  const admin = createDb(serverUrl);
  try {
    // Nombre generado aquí mismo ([a-z0-9_]), sin entrada externa: interpolable con seguridad.
    await admin.raw(`CREATE DATABASE "${dbName}"`);
  } catch (err) {
    await admin.destroy();
    throw new Error(
      `No se pudo crear la BD efímera "${dbName}" en DATABASE_URL (${serverUrl}). ` +
        `¿Servidor accesible y usuario con CREATEDB? Causa: ${(err as Error).message}`,
    );
  }

  const url = new URL(serverUrl);
  url.pathname = `/${dbName}`;
  const db = createDb(url.toString());
  if (opts.migrate !== false) await migrateToLatest(db);

  const roles = roleConnections(db, url.toString());
  return {
    db,
    url: url.toString(),
    as: roles.as,
    async stop() {
      await roles.close();
      await db.destroy();
      // FORCE (PostgreSQL ≥ 13) corta conexiones rezagadas del pool antes de borrar.
      await admin.raw(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.destroy();
    },
  };
}

/**
 * Arranca un PostgreSQL para el test y devuelve knex.
 * Con DATABASE_URL definida usa ese servidor (BD efímera por test); si no,
 * arranca un clúster embebido (embedded-postgres), crea la BD y migra.
 */
export async function startTestDb(opts: { migrate?: boolean } = {}): Promise<TestDbHandle> {
  const external = process.env.DATABASE_URL;
  if (external) return startExternalTestDb(external, opts);

  const started = await startOnFreePort(launchEmbedded, { isBusy: (e) => e instanceof PortBusyError });
  const { value: pg, port } = started;
  const dataDir = pg.dataDir;
  await pg.createDatabase("arena_test");

  const url = `postgres://postgres:postgres@127.0.0.1:${port}/arena_test`;
  const db = createDb(url);
  if (opts.migrate !== false) await migrateToLatest(db);

  const roles = roleConnections(db, url);
  return {
    db,
    url,
    as: roles.as,
    async stop() {
      await roles.close();
      await db.destroy();
      await pg.stop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
