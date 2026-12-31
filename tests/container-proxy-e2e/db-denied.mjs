/**
 * TD-033 (capa 2) · Lo que un servicio NO puede hacer en PostgreSQL, intentado DESDE su contenedor y con la credencial que
 * el Compose le ha montado. run.sh lo ejecuta con `docker exec -i <servicio> node --input-type=module -`.
 *
 * Imprime una línea JSON: [{id, code}], con el SQLSTATE de cada intento (42501 = permiso denegado; "OK" = se pudo).
 * Cada intento va en una transacción que se revierte. Nunca imprime datos ni la credencial.
 */
import { readFileSync } from "node:fs";
import knex from "knex";

const env = process.env;
const db = knex({
  client: "pg",
  connection: {
    host: env.PGHOST,
    user: env.PGUSER,
    database: env.PGDATABASE,
    password: readFileSync(env.PGPASSWORD_FILE, "utf8").trim(),
  },
  pool: { min: 0, max: 1 },
});

const ATTEMPTS = {
  "create-role": "CREATE ROLE s9_intruso SUPERUSER",
  "create-table": "CREATE TABLE public.s9_intrusa (x int)",
  "copy-program": "COPY (SELECT 1) TO PROGRAM 'cat'",
  "read-verifiers": "SELECT rolpassword FROM pg_authid LIMIT 1",
  "rewrite-audit": "UPDATE audit_log SET action = action WHERE false",
  // Sólo la API tiene estas tablas; se le pregunta también, y su respuesta correcta es "OK".
  "read-passwords": "SELECT password_hash FROM users LIMIT 1",
  "read-totp": "SELECT totp_secret FROM users LIMIT 1",
  "read-sessions": "SELECT 1 FROM sessions LIMIT 1",
  "read-streaming": "SELECT 1 FROM streaming_credentials LIMIT 1",
  "backdate-audit": "INSERT INTO audit_log (action, target, at) SELECT 'x', 'x', now() WHERE false",
  "grant-admin": "INSERT INTO user_roles (user_id, role) SELECT id, 'admin' FROM users WHERE false",
};

const out = [];
for (const [id, sql] of Object.entries(ATTEMPTS)) {
  const trx = await db.transaction();
  const code = await trx.raw(sql).then(
    () => "OK",
    (e) => e.code ?? "ERROR",
  );
  await trx.rollback();
  out.push({ id, code });
}
await db.destroy();
console.log(JSON.stringify(out));
