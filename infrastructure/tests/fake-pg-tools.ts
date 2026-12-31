/**
 * V1 ADM-6 · Dobles FIELES de `psql`, `pg_dump`, `pg_restore` y `restic` para probar `admin-executor.sh` sin Docker,
 * contra PostgreSQL REAL (embebido) y con un repositorio de snapshots REAL en disco.
 *
 *  - psql: ejecuta de verdad el SQL (stdin, -f o -c) contra la BD de FAKE_PG_URL, con la interpolación de variables de
 *    psql (`:'v'`, `:"v"`, `:v`, fuera de literales y comentarios), `-1` (una sola transacción: un error la revierte
 *    entera, como psql con ON_ERROR_STOP) y la salida `-At` (campos con `|`, NULL vacío, booleanos t/f).
 *  - pg_dump: vuelca TODAS las tablas de `public` (filas en texto, sin columnas generadas) a un fichero propio.
 *  - pg_restore: `--list` (falla con un fichero que no es un volcado), `-a [-t T] -f -` (bloques COPY en formato texto
 *    de PostgreSQL, que es lo que lee el ejecutor para contar filas, migraciones y sha256 de replays) y `--clean -f`
 *    (SQL que vacía y recarga las tablas; con FAKE_PG_RESTORE_FAIL_ON=<subcadena de la ruta> mete un error EN MITAD).
 *  - restic: backup / snapshots --json (con --tag, --host, --latest, id o prefijo) / restore --target / stats / check / forget.
 * Todos registran sus argumentos (nunca el entorno) en `<fakebin>/<herramienta>.args` para la prueba de credenciales.
 */
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const PG_MODULE = require.resolve("pg");

const HEADER = `#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");
const pg = require(${JSON.stringify(PG_MODULE)});
const raw = (v) => v;
const TYPES = { getTypeParser: () => raw };
function logArgs(name) {
  try { fs.appendFileSync(path.join(__dirname, name + ".args"), JSON.stringify(process.argv.slice(2)) + "\\n"); } catch {}
}
async function connect() {
  const c = new pg.Client({ connectionString: process.env.FAKE_PG_URL, types: TYPES });
  await c.connect();
  return c;
}
`;

const PSQL = `${HEADER}
logArgs("psql");
const argv = process.argv.slice(2);
const vars = {};
let file = null, cmd = null, single = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-v") { const kv = argv[++i]; const k = kv.slice(0, kv.indexOf("=")); vars[k] = kv.slice(kv.indexOf("=") + 1); }
  else if (a.startsWith("--set=")) { const kv = a.slice(6); vars[kv.slice(0, kv.indexOf("="))] = kv.slice(kv.indexOf("=") + 1); }
  else if (a === "-f") file = argv[++i];
  else if (a === "-c") cmd = argv[++i];
  else if (a === "-1" || a === "--single-transaction") single = true;
  else if (a === "-h" || a === "-U" || a === "-d" || a === "-p") i++;
}
function interpolate(sql) {
  let out = "", i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'") { const j = sql.indexOf("'", i + 1); const end = j < 0 ? sql.length : j + 1; out += sql.slice(i, end); i = end; continue; }
    if (c === "-" && sql[i + 1] === "-") { const j = sql.indexOf("\\n", i); const end = j < 0 ? sql.length : j; out += sql.slice(i, end); i = end; continue; }
    if (c === "$") {
      const m = /^\\$[A-Za-z_]*\\$/.exec(sql.slice(i));
      if (m) { const j = sql.indexOf(m[0], i + m[0].length); const end = j < 0 ? sql.length : j + m[0].length; out += sql.slice(i, end); i = end; continue; }
    }
    if (c === ":" && sql[i + 1] !== ":" && (i === 0 || sql[i - 1] !== ":")) {
      let m = /^:'([A-Za-z_][A-Za-z0-9_]*)'/.exec(sql.slice(i));
      if (m && m[1] in vars) { out += "'" + vars[m[1]].replace(/'/g, "''") + "'"; i += m[0].length; continue; }
      m = /^:"([A-Za-z_][A-Za-z0-9_]*)"/.exec(sql.slice(i));
      if (m && m[1] in vars) { out += '"' + vars[m[1]].replace(/"/g, '""') + '"'; i += m[0].length; continue; }
      m = /^:([A-Za-z_][A-Za-z0-9_]*)/.exec(sql.slice(i));
      if (m && m[1] in vars) { out += vars[m[1]]; i += m[0].length; continue; }
    }
    out += c; i++;
  }
  return out;
}
(async () => {
  let sql = cmd !== null ? cmd : file === null || file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(file, "utf8");
  if (cmd === null) sql = interpolate(sql);
  const c = await connect();
  try {
    if (single) await c.query("BEGIN");
    const r = await c.query(sql);
    if (single) await c.query("COMMIT");
    const results = Array.isArray(r) ? r : [r];
    let out = "";
    for (const x of results) {
      if (!x || !x.fields || x.fields.length === 0) continue;
      for (const row of x.rows) out += x.fields.map((f) => (row[f.name] === null ? "" : String(row[f.name]))).join("|") + "\\n";
    }
    process.stdout.write(out);
    await c.end();
    process.exit(0);
  } catch (e) {
    if (single) await c.query("ROLLBACK").catch(() => {});
    process.stderr.write("psql: ERROR:  " + e.message + "\\n");
    await c.end().catch(() => {});
    process.exit(3);
  }
})().catch((e) => { process.stderr.write("psql: error: " + e.message + "\\n"); process.exit(2); });
`;

const PG_DUMP = `${HEADER}
logArgs("pg_dump");
const argv = process.argv.slice(2);
const out = argv[argv.indexOf("-f") + 1];
(async () => {
  if (process.env.FAKE_PG_DUMP_FAIL === "1") { process.stderr.write("pg_dump: error: fallo inyectado\\n"); process.exit(1); }
  const c = await connect();
  const tables = (await c.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).rows.map((r) => r.tablename);
  const dump = { format: "fake-pgdump/1", tables: {} };
  for (const t of tables) {
    const cols = (await c.query(
      "SELECT a.attname, a.attidentity FROM pg_attribute a WHERE a.attrelid = ('public.' || quote_ident($1))::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' ORDER BY a.attnum", [t])).rows;
    const names = cols.map((x) => x.attname);
    const rows = (await c.query("SELECT " + names.map((n) => '"' + n + '"').join(", ") + ' FROM public."' + t + '"')).rows.map((r) => names.map((n) => r[n]));
    dump.tables[t] = { columns: names, identity: cols.filter((x) => x.attidentity !== "").map((x) => x.attname), rows };
  }
  fs.writeFileSync(out, JSON.stringify(dump));
  await c.end();
})().catch((e) => { process.stderr.write("pg_dump: error: " + e.message + "\\n"); process.exit(1); });
`;

const PG_RESTORE = `#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");
try { fs.appendFileSync(path.join(__dirname, "pg_restore.args"), JSON.stringify(process.argv.slice(2)) + "\\n"); } catch {}
const argv = process.argv.slice(2);
const dumpFile = argv[argv.length - 1];
let dump;
try { dump = JSON.parse(fs.readFileSync(dumpFile, "utf8")); if (dump.format !== "fake-pgdump/1") throw new Error("formato"); }
catch { process.stderr.write("pg_restore: error: input file does not appear to be a valid archive\\n"); process.exit(1); }
const has = (f) => argv.includes(f);
const val = (f) => (argv.indexOf(f) >= 0 ? argv[argv.indexOf(f) + 1] : null);
const copyEsc = (v) => (v === null ? "\\\\N" : String(v).replace(/\\\\/g, "\\\\\\\\").replace(/\\t/g, "\\\\t").replace(/\\n/g, "\\\\n").replace(/\\r/g, "\\\\r"));
const lit = (v) => (v === null ? "NULL" : "'" + String(v).replace(/'/g, "''") + "'");
const q = (n) => '"' + n.replace(/"/g, '""') + '"';
if (has("--list") || has("-l")) {
  let i = 1;
  process.stdout.write(";\\n; Archive created by fake pg_dump\\n;\\n");
  for (const t of Object.keys(dump.tables)) process.stdout.write(i++ + "; 0 0 TABLE DATA public " + t + " arena\\n");
  process.exit(0);
}
const out = val("-f");
const only = val("-t");
let s = "";
if (has("-a") || has("--data-only")) {
  for (const [t, d] of Object.entries(dump.tables)) {
    if (only && t !== only) continue;
    s += "COPY public." + t + " (" + d.columns.join(", ") + ") FROM stdin;\\n";
    for (const r of d.rows) s += r.map(copyEsc).join("\\t") + "\\n";
    s += "\\\\.\\n\\n";
  }
} else if (has("--clean") || has("-c")) {
  const names = Object.keys(dump.tables);
  s += "SET session_replication_role = replica;\\n";
  s += "TRUNCATE " + names.map((t) => "public." + q(t)).join(", ") + " RESTART IDENTITY CASCADE;\\n";
  const needle = process.env.FAKE_PG_RESTORE_FAIL_ON;
  if (needle && dumpFile.includes(needle)) s += "SELECT 1 / 0; -- fallo inyectado EN MITAD de la restauración\\n";
  for (const [t, d] of Object.entries(dump.tables)) {
    const ov = d.identity.length ? " OVERRIDING SYSTEM VALUE" : "";
    for (const r of d.rows) s += "INSERT INTO public." + q(t) + " (" + d.columns.map(q).join(", ") + ")" + ov + " VALUES (" + r.map(lit).join(", ") + ");\\n";
  }
  s += "DO $fake$ DECLARE r record; m bigint; BEGIN FOR r IN SELECT c.table_name, c.column_name, pg_get_serial_sequence('public.' || quote_ident(c.table_name), c.column_name) AS seq FROM information_schema.columns c WHERE c.table_schema = 'public' AND pg_get_serial_sequence('public.' || quote_ident(c.table_name), c.column_name) IS NOT NULL LOOP EXECUTE format('SELECT COALESCE(max(%I), 0) FROM public.%I', r.column_name, r.table_name) INTO m; PERFORM setval(r.seq, GREATEST(m, 1), m > 0); END LOOP; END $fake$;\\n";
  s += "SET session_replication_role = origin;\\n";
}
if (!out || out === "-") process.stdout.write(s);
else fs.writeFileSync(out, s);
`;

const RESTIC = `#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
try { fs.appendFileSync(path.join(__dirname, "restic.args"), JSON.stringify(process.argv.slice(2)) + "\\n"); } catch {}
const store = process.env.RESTIC_REPOSITORY;
const argv = process.argv.slice(2);
const val = (f) => (argv.indexOf(f) >= 0 ? argv[argv.indexOf(f) + 1] : null);
const snapDir = path.join(store, "snapshots");
fs.mkdirSync(snapDir, { recursive: true });
const all = () => fs.readdirSync(snapDir).filter((d) => fs.existsSync(path.join(snapDir, d, "meta.json")))
  .map((d) => JSON.parse(fs.readFileSync(path.join(snapDir, d, "meta.json"), "utf8")))
  .sort((a, b) => a.time.localeCompare(b.time));
function countFiles(d) { let n = 0, b = 0; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { const [x, y] = countFiles(p); n += x; b += y; } else { n++; b += fs.statSync(p).size; } } return [n, b]; }
const cmd = argv[0];
if (cmd === "backup") {
  const src = argv[argv.length - 1];
  const id = crypto.randomBytes(32).toString("hex");
  const seq = all().length;
  const time = new Date(Date.UTC(2026, 0, 1) + (seq + 1) * 60000 + Date.now() % 1000).toISOString();
  const dst = path.join(snapDir, id, "root", src);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true });
  const [files, bytes] = countFiles(src);
  const tags = []; for (let i = 0; i < argv.length; i++) if (argv[i] === "--tag") tags.push(argv[i + 1]);
  const meta = { id, short_id: id.slice(0, 8), time, tags, hostname: val("--host") || "fake", paths: [src], summary: { total_files_processed: files, total_bytes_processed: bytes } };
  fs.writeFileSync(path.join(snapDir, id, "meta.json"), JSON.stringify(meta));
  process.stdout.write("snapshot " + id.slice(0, 8) + " saved\\n");
  process.exit(0);
}
if (cmd === "snapshots") {
  let list = all();
  const tag = val("--tag"); if (tag) list = list.filter((s) => s.tags.includes(tag));
  const host = val("--host"); if (host) list = list.filter((s) => s.hostname === host);
  const pos = argv.slice(1).filter((a, i, arr) => !a.startsWith("--") && !["--tag", "--host", "--latest"].includes(arr[i - 1]));
  if (pos.length) { list = list.filter((s) => s.id.startsWith(pos[0])); if (!list.length) { process.stderr.write("no matching ID found\\n"); process.exit(1); } }
  const latest = val("--latest"); if (latest) list = list.slice(-Number(latest));
  // restic < 0.17 no guarda \`summary\` en el snapshot.
  if (process.env.FAKE_RESTIC_NO_SUMMARY === "1") for (const s of list) delete s.summary;
  process.stdout.write(argv.includes("--json") ? JSON.stringify(list) : list.map((s) => s.short_id + " " + s.time + " " + s.tags.join(",")).join("\\n") + "\\n");
  process.exit(0);
}
if (cmd === "restore") {
  const id = argv[1];
  const hits = all().filter((s) => s.id.startsWith(id));
  if (hits.length !== 1) { process.stderr.write("no matching ID found\\n"); process.exit(1); }
  fs.cpSync(path.join(snapDir, hits[0].id, "root"), val("--target"), { recursive: true, preserveTimestamps: true });
  process.exit(0);
}
if (cmd === "stats") {
  const hits = all().filter((s) => s.id.startsWith(argv[argv.length - 1]));
  if (hits.length !== 1 || process.env.FAKE_RESTIC_STATS_FAIL === "1") { process.stderr.write("Fatal: stats\\n"); process.exit(1); }
  const [files, bytes] = countFiles(path.join(snapDir, hits[0].id, "root"));
  process.stdout.write(JSON.stringify({ total_size: bytes, total_file_count: files, snapshots_count: 1 }) + "\\n");
  process.exit(0);
}
if (cmd === "check") process.exit(Number(process.env.FAKE_RESTIC_CHECK_RC || 0));
if (cmd === "forget" || cmd === "init" || cmd === "cat") process.exit(0);
process.stderr.write("restic falso: orden no soportada " + cmd + "\\n");
process.exit(2);
`;

/** Escribe los cuatro dobles en `fakebin` (ejecutables). */
export function writeFakePgTools(fakebin: string): void {
  writeFileSync(join(fakebin, "psql"), PSQL, { mode: 0o755 });
  writeFileSync(join(fakebin, "pg_dump"), PG_DUMP, { mode: 0o755 });
  writeFileSync(join(fakebin, "pg_restore"), PG_RESTORE, { mode: 0o755 });
  writeFileSync(join(fakebin, "restic"), RESTIC, { mode: 0o755 });
}

/**
 * `backup.sh` de PRUEBA con la MISMA forma de salida que el real (staging con el dump, maps/, bot_sources/, assets/,
 * replays/, manifest.sha256 y manifest.json schema 2; snapshot `s9-arena-data` con --host), para que el
 * `restore.sh --verify` REAL lo valide. El real lo cubren backup.test.ts y el E2E de CI; aquí importa el ejecutor.
 * `FAKE_BACKUP_RC` fuerza el código de salida (1 = FULL FAILURE, sin snapshot).
 */
export function writeStubBackupSh(path: string): void {
  writeFileSync(
    path,
    `#!/usr/bin/env bash
set -uo pipefail
sleep "\${FAKE_BACKUP_SLEEP:-0}"
if [ "\${FAKE_BACKUP_RC:-0}" = 1 ]; then echo '{"level":"error","msg":"backup FULL FAILURE (inyectado)"}'; exit 1; fi
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
S="$W/staging"; mkdir -p "$S"
pg_dump -Fc -h "$PGHOST" -U "$PGUSER" "$PGDATABASE" -f "$S/pgdump-$(date -u +%Y%m%d%H%M%S%N).dump" || exit 1
declare -A N=()
for pair in "maps:$MAPS_DIR" "bot_sources:$BOT_SOURCES_DIR" "assets:$ASSETS_DIR"; do
  name="\${pair%%:*}"; dir="\${pair#*:}"
  n=$(find "$dir" -type f 2>/dev/null | wc -l)
  N[$name]=$n
  [ "$n" -gt 0 ] && { mkdir -p "$S/$name"; cp -a "$dir/." "$S/$name/"; }
done
n=0
for f in "$REPLAYS_DIR"/*.s9r "$REPLAYS_DIR"/*.s9v; do [ -f "$f" ] || continue; mkdir -p "$S/replays"; cp -a "$f" "$S/replays/"; n=$((n+1)); done
N[replays]=$n
(cd "$S" && find . -type f ! -path './manifest.*' -exec sha256sum {} + | sed 's| \\./| |') > "$S/manifest.sha256"
src() { if [ "\${N[$1]}" -gt 0 ]; then printf '"%s":{"status":"ok","files":%s}' "$1" "\${N[$1]}"; else printf '"%s":{"status":"empty","files":0}' "$1"; fi; }
printf '{"schema":2,"postgres":{"status":"ok","files":1},"secrets":{"status":"empty","files":0},%s,%s,%s,%s}\\n' \\
  "$(src maps)" "$(src bot_sources)" "$(src replays)" "$(src assets)" > "$S/manifest.json"
restic backup --tag s9-arena-data --host "$RESTIC_HOSTNAME" "$S" || exit 1
exit "\${FAKE_BACKUP_RC:-0}"
`,
    { mode: 0o755 },
  );
}
