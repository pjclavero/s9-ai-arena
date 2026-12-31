/**
 * T7.1 · Conexión a PostgreSQL vía DATABASE_URL (cap. 6.2).
 *
 * La API SIEMPRE habla PostgreSQL real: en producción el del servidor (DATABASE_URL),
 * en tests un PostgreSQL embebido a nivel de usuario (src/testing/test-db.ts).
 * Ver docs/decisiones/ADR-E7-001 (Knex) y ADR-E7-002 (embedded-postgres en tests).
 *
 * Sin DATABASE_URL, el DSN se construye con PGHOST/PGUSER/PGDATABASE y la
 * contraseña LEÍDA DE PGPASSWORD_FILE (secreto por archivo del Compose): así la
 * contraseña nunca viaja en una variable de entorno. Sin ninguna de las dos
 * fuentes se falla cerrado: un servicio sin BD no arranca.
 */
import { readFileSync } from "node:fs";
import knex, { type Knex } from "knex";

export type Db = Knex;

function dsnFromEnv(): string {
  const host = process.env.PGHOST;
  if (!host) return "";
  const user = process.env.PGUSER ?? "arena";
  const database = process.env.PGDATABASE ?? "arena";
  const port = process.env.PGPORT ?? "5432";
  const file = process.env.PGPASSWORD_FILE;
  const password = file ? readFileSync(file, "utf8").trim() : (process.env.PGPASSWORD ?? "");
  if (!password) return "";
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
}

/** Plazos de la conexión (ms). Sin ellos, una BD que acepta la conexión y no contesta deja la consulta colgada. */
export interface DbTimeouts {
  /** Establecer la conexión, autenticación incluida. */
  connectMs: number;
  /** Plazo de cada consulta en PostgreSQL (57014). */
  statementMs: number;
  /** Plazo de cada consulta en el cliente, por si el servidor ni contesta. Mayor que `statementMs`. */
  queryMs: number;
  /** Esperar una conexión libre del pool. */
  acquireMs: number;
}

/**
 * TD-081 · Señala los errores ocurridos AL CONECTAR. Si la BD corta el socket ya abierto antes de terminar el saludo
 * (se está parando, por ejemplo), Node da un `read ECONNRESET` sin dirección, sin SQL y sin rastro de pg: fuera de aquí
 * no se distingue del de otro servicio. `classifyDbError` lee la marca, y sólo con un código de red.
 */
function markConnectErrors(db: Db): Db {
  const client = db.client as { acquireRawConnection: () => Promise<unknown> };
  const connect = client.acquireRawConnection.bind(client);
  client.acquireRawConnection = async () => {
    try {
      return await connect();
    } catch (e) {
      if (e instanceof Error) Object.assign(e, { dbConnect: true });
      throw e;
    }
  };
  return db;
}

export function createDb(databaseUrl: string = process.env.DATABASE_URL ?? "", timeouts?: DbTimeouts): Db {
  const url = databaseUrl || dsnFromEnv();
  if (!url) {
    throw new Error("Sin conexión a PostgreSQL: define DATABASE_URL, o PGHOST + PGPASSWORD_FILE (cap. 6.2)");
  }
  if (timeouts) {
    return markConnectErrors(
      knex({
        client: "pg",
        connection: {
          connectionString: url,
          connectionTimeoutMillis: timeouts.connectMs,
          statement_timeout: timeouts.statementMs,
          query_timeout: timeouts.queryMs,
        },
        acquireConnectionTimeout: timeouts.acquireMs,
        // Una conexión con una consulta vencida sigue ocupada: no se reutiliza, el pool la cierra.
        pool: { min: 0, max: 8, validate: (c: { readyForQuery?: boolean }) => c.readyForQuery !== false },
        // knex avisa con traza de CADA conexión fallida. Aquí el error llega a quien llama, que lo registra una vez.
        log: { warn: (m: unknown) => void (/^Acquire connection error/.test(String(m)) || console.warn(m)) },
      }),
    );
  }
  return markConnectErrors(
    knex({
      client: "pg",
      connection: url,
      pool: { min: 0, max: 8 },
    }),
  );
}
