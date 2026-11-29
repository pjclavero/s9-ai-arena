#!/usr/bin/env node
/**
 * V1 REPLAYS PR-6 · Mutantes de calibración del janitor, la limpieza manual y la selección del backup.
 *
 * Patrón probado (el de scripts/v1-web-setup-mutants.mjs): SIN `-t` (los nombres llevan `[` `]`); se ejecuta el
 * fichero de test entero con el reporter JSON y se busca el test por su nombre EXACTO (subcadena literal). Se exige:
 *   - línea base: el fichero tiene ≥1 test verde y 0 rojos, y el test nombrado está en `passed`;
 *   - mutante: el test nombrado está en `failed` (≥1 rojo).
 * El fichero mutado se restaura desde una copia en memoria (no `git checkout`) y al final se comprueba que el árbol
 * queda como estaba. EN SERIE, nunca en paralelo. Commitea antes de lanzarlo.
 *
 *   node apps/replay-service/scripts/replay-pr6-mutants.mjs --check     # sólo patrones (cada uno 1 vez)
 *   node apps/replay-service/scripts/replay-pr6-mutants.mjs [prefijo]   # p. ej. M-J para sólo el janitor
 * Con `S9_PRODGUARD=<ruta del script de guarda>` espera a PRODGUARD_OK antes de cada ejecución.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const JAN = "apps/replay-service/src/janitor.ts";
const POL = "apps/replay-service/src/janitor-policy.ts";
const CFG = "apps/replay-service/src/janitor-config.ts";
const FS = "apps/replay-service/src/janitor-fs.ts";
const ART = "apps/replay-service/src/artifacts.ts";
const CLN = "apps/api/src/replay-cleanup.ts";
const RTE = "apps/api/src/routes/admin-replays.ts";
const SET = "packages/system-settings/replay-janitor-settings.ts";
const BKP = "infrastructure/backup/backup.sh";
const SQL = "infrastructure/backup/lib/replay-selection.sql";
const RSET = "apps/api/src/routes/admin-settings.ts";
const WEB = "apps/web/src/pages/admin/SettingsPage.tsx";
const MIG = "apps/api/src/db/migrations.ts";

const T_J = "apps/replay-service/tests/janitor.test.ts";
const T_P = "apps/replay-service/tests/artifacts-official-protected.test.ts";
const T_C = "apps/api/src/replay-cleanup.test.ts";
const T_B = "infrastructure/tests/backup.test.ts";
const T_S = "infrastructure/tests/backup-replay-selection.test.ts";
const T_W = "apps/web/tests/pr6-settings-reauth.test.tsx";
const T_M = "apps/api/src/db/migration-028.test.ts";

const F = "if (false as boolean) {";

/** { id, edits: [{ fichero, de, a }], test, nombre } */
const MUTANTES = [
  // ---- janitor: instancia única y planificación
  {
    id: "M-J1-lock-ignored",
    edits: [{ fichero: JAN, de: "if (!got.rows[0]?.ok) {", a: F }],
    test: T_J,
    nombre: "[J1-dos-instancias]",
  },
  {
    id: "M-J2-no-reprogram",
    edits: [{ fichero: JAN, de: "if (iv === this.currentInterval) return false;", a: "return false;" }],
    test: T_J,
    nombre: "[J2-frecuencia-caliente]",
  },
  // ---- fallo seguro
  {
    id: "M-J3-battle-active",
    edits: [{ fichero: POL, de: 'if (!TERMINAL_BATTLE.has(b.status)) return "battle_active";', a: "" }],
    test: T_J,
    nombre: "[J3-batalla-en-curso]",
  },
  {
    id: "M-J3-live-partial",
    edits: [{ fichero: JAN, de: 'return b.status === "running" && attempt === current;', a: "return false;" }],
    test: T_J,
    nombre: "[J3-batalla-en-curso]",
  },
  {
    id: "M-J4-protected",
    edits: [{ fichero: POL, de: 'if (a.protected) return "protected";', a: "" }],
    test: T_J,
    nombre: "[J4-oficial-protegido]",
  },
  {
    id: "M-J4-official-indefinite",
    edits: [{ fichero: POL, de: 'if (cls === "official" && days === 0) return "official_indefinite";', a: "" }],
    test: T_J,
    nombre: "[J4-oficial-protegido]",
  },
  {
    id: "M-J4-class-by-battle",
    edits: [
      {
        fichero: POL,
        de: 'if (a.class === "official" || b.official) return "official";',
        a: 'if (a.class === "official") return "official";',
      },
    ],
    test: T_J,
    nombre: "[J4-oficial-protegido]",
  },
  {
    id: "M-J5-unsafe-precheck",
    edits: [{ fichero: JAN, de: 'if (s.kind === "unsafe") return null;', a: "" }],
    test: T_J,
    nombre: "[J5-symlink]",
  },
  {
    id: "M-J5-partial-symlink",
    edits: [
      {
        fichero: FS,
        de: 'if (st.isSymbolicLink()) return { kind: "unsafe", code: "symlink" };',
        a: 'if (st.isSymbolicLink()) return { kind: "file", st };',
      },
    ],
    test: T_J,
    nombre: "[J5-symlink]",
  },
  {
    id: "M-J5b-subdir-symlink",
    edits: [
      { fichero: FS, de: "if (st.isSymbolicLink() || !st.isDirectory()) {", a: F },
      {
        fichero: FS,
        de: 'if ((await fsp.realpath(p)) !== p) throw new UnsafePathError("subdir_unsafe"',
        a: 'if (false as boolean) throw new UnsafePathError("subdir_unsafe"',
      },
    ],
    test: T_J,
    nombre: "[J5b-papelera-enlace]",
  },
  {
    id: "M-J7-disabled-ignored",
    edits: [{ fichero: JAN, de: "if (!cfg.enabled || quiet) return;", a: "if (quiet) return;" }],
    test: T_J,
    nombre: "[J7-deshabilitado]",
  },
  {
    id: "M-J7-partial-ttl",
    edits: [{ fichero: JAN, de: "if (now.getTime() - s.st.mtimeMs < this.partialTtlMs) {", a: F }],
    test: T_J,
    nombre: "[J7-deshabilitado]",
  },
  {
    id: "M-J10-quiet-ignored",
    edits: [{ fichero: JAN, de: "if (!cfg.enabled || quiet) return;", a: "if (!cfg.enabled) return;" }],
    test: T_J,
    nombre: "[J10-ventana]",
  },
  {
    id: "M-J11-invalid-to-default",
    edits: [
      {
        fichero: CFG,
        de: "if (e.invalid) throw new JanitorSettingsError(",
        a: "if (false as boolean) throw new JanitorSettingsError(",
      },
    ],
    test: T_J,
    nombre: "[J11-config-ilegible]",
  },
  // ---- retención, papelera y purga
  {
    id: "M-J8-no-expiry",
    edits: [{ fichero: POL, de: 'if (age < days * DAY_MS) return "not_expired";', a: "" }],
    test: T_J,
    nombre: "[J8-retencion]",
  },
  {
    id: "M-J8-trash-days-ignored",
    edits: [{ fichero: POL, de: "Math.max(trashDays * DAY_MS, TRASH_MIN_GRACE_MS)", a: "TRASH_MIN_GRACE_MS" }],
    test: T_J,
    nombre: "[J8-retencion]",
  },
  {
    id: "M-J8-replay-ref-kept",
    edits: [{ fichero: POL, de: 'await trx("battles").where({ id: battleId }).update({ replay_ref: null });', a: "" }],
    test: T_J,
    nombre: "[J8-retencion]",
  },
  {
    id: "M-J8-stats-pending",
    edits: [{ fichero: POL, de: 'if (a.stats_state === "pending") return "stats_pending";', a: "" }],
    test: T_J,
    nombre: "[J8-retencion]",
  },
  {
    id: "M-J9-cap-ignored",
    edits: [{ fichero: POL, de: "blocked: candidates.length > cap,", a: "blocked: false," }],
    test: T_J,
    nombre: "[J9-tope]",
  },
  {
    id: "M-J9-fraction-ignored",
    edits: [
      {
        fichero: POL,
        de: "return Math.min(policy.maxDeletesPerRun, Math.ceil(policy.maxFractionPerRun * publishedTotal));",
        a: "return policy.maxDeletesPerRun;",
      },
    ],
    test: T_J,
    nombre: "[J9-tope]",
  },
  // ---- reconciliación
  {
    id: "M-J6-missing-not-counted",
    edits: [{ fichero: JAN, de: "if (!seen.has(name)) res.reconcile.missingFiles++;", a: "" }],
    test: T_J,
    nombre: "[J6-reconciliacion]",
  },
  {
    id: "M-J6-orphan-grace",
    edits: [{ fichero: JAN, de: "if (now.getTime() - s.st.mtimeMs < this.orphanGraceMs) continue;", a: "" }],
    test: T_J,
    nombre: "[J6-reconciliacion]",
  },
  {
    id: "M-J6-orphan-never-quarantined",
    edits: [
      {
        fichero: JAN,
        de: 'if (quiet || (cls === "valid" && !cfg.enabled)) continue;',
        a: 'if (quiet || cls === "valid") continue;',
      },
    ],
    test: T_J,
    nombre: "[J6-reconciliacion]",
  },
  {
    id: "M-J6b-orphan-moved-when-off",
    edits: [
      { fichero: JAN, de: 'if (quiet || (cls === "valid" && !cfg.enabled)) continue;', a: "if (quiet) continue;" },
    ],
    test: T_J,
    nombre: "[J6b-huerfano-apagado]",
  },
  // ---- publicación
  {
    id: "M-PUB-official-protected",
    edits: [
      {
        fichero: ART,
        de: 'protected: true, protected_at: trx.fn.now(), protected_reason: "official"',
        a: 'protected_reason: "official"',
      },
    ],
    test: T_P,
    nombre: "[P1-oficial-protegido]",
  },
  // ---- limpieza manual (API)
  {
    id: "M-C2-reusable-token",
    edits: [
      { fichero: CLN, de: "if (!plan || plan.consumed_at !== null) {", a: "if (!plan) {" },
      { fichero: CLN, de: '.whereNull("consumed_at")', a: "" },
    ],
    test: T_C,
    nombre: "[C2-run]",
  },
  {
    id: "M-C3-no-reauth",
    edits: [
      { fichero: RTE, de: "await requireStrongReauth(db, user, { password: body.password, totp: body.totp });", a: "" },
    ],
    test: T_C,
    nombre: "[C3-reauth]",
  },
  {
    id: "M-C4-no-expiry",
    edits: [
      {
        fichero: CLN,
        de: 'if (now.getTime() >= p.e) throw conflict("confirmation_expired"',
        a: 'if (false as boolean) throw conflict("confirmation_expired"',
      },
      { fichero: CLN, de: "if (new Date(plan.expires_at as string).getTime() <= now.getTime()) {", a: F },
    ],
    test: T_C,
    nombre: "[C4-token-caducado]",
  },
  {
    id: "M-C5-no-hmac",
    edits: [{ fichero: CLN, de: "if (got.length !== want.length || !timingSafeEqual(got, want)) return null;", a: "" }],
    test: T_C,
    nombre: "[C5-token-manipulado]",
  },
  {
    id: "M-C6-no-revalidation",
    edits: [{ fichero: POL, de: "if (why) return { trashed: false, reason: why };", a: "" }],
    test: T_C,
    nombre: "[C6-lista-cambiada]",
  },
  {
    id: "M-C6-list-hash-unchecked",
    edits: [
      {
        fichero: CLN,
        de: "if (plan.ids_sha256 !== p.h || idsSha256(ids) !== p.h || plan.policy_hash !== p.ph) {",
        a: "if (plan.ids_sha256 !== p.h || plan.policy_hash !== p.ph) {",
      },
    ],
    test: T_C,
    nombre: "[C6-lista-cambiada]",
  },
  {
    id: "M-C7-policy-unchecked",
    edits: [{ fichero: CLN, de: "if (policyHash(current) !== p.ph) {", a: F }],
    test: T_C,
    nombre: "[C7-politica-cambiada]",
  },
  {
    id: "M-C8-overrides-executable",
    edits: [
      {
        fichero: CLN,
        de: "confirmToken: plan.blocked || usesOverrides ? null : confirmToken,",
        a: "confirmToken: plan.blocked ? null : confirmToken,",
      },
    ],
    test: T_C,
    nombre: "[C8-overrides]",
  },
  {
    id: "M-C9-blocked-executable",
    edits: [
      {
        fichero: CLN,
        de: "confirmToken: plan.blocked || usesOverrides ? null : confirmToken,",
        a: "confirmToken: usesOverrides ? null : confirmToken,",
      },
    ],
    test: T_C,
    nombre: "[C9-bloqueado]",
  },
  {
    id: "M-C11-cross-rule",
    edits: [{ fichero: SET, de: "if (v.officialDays !== 0 && v.officialDays < 30) {", a: F }],
    test: T_C,
    nombre: "[C11-validacion-cruzada]",
  },
  // ---- backup
  {
    id: "M-BS1-trashed-selected",
    edits: [{ fichero: SQL, de: "WHERE ra.state = 'published'", a: "WHERE ra.state IN ('published', 'trashed')" }],
    test: T_S,
    nombre: "[BS1-seleccion-sql]",
  },
  {
    id: "M-BS1-protected-not-always",
    edits: [
      {
        fichero: SQL,
        de: "(ra.class = 'official' OR b.official OR ra.protected\n",
        a: "(ra.class = 'official' OR b.official\n",
      },
    ],
    test: T_S,
    nombre: "[BS1-seleccion-sql]",
  },
  {
    id: "M-BS1-official-by-battle",
    edits: [
      {
        fichero: SQL,
        de: "(ra.class = 'official' OR b.official OR ra.protected\n",
        a: "(ra.class = 'official' OR ra.protected\n",
      },
    ],
    test: T_S,
    nombre: "[BS1-seleccion-sql]",
  },
  {
    id: "M-BS2-copy-corrupts",
    edits: [
      {
        fichero: BKP,
        de: 'if ! cp -a "$f" "$STAGING_REPLAYS/$name" 2>>"$WORK_DIR/.err-replays-cp"; then',
        a: 'if ! head -c 100 "$f" > "$STAGING_REPLAYS/$name"; then',
      },
    ],
    test: T_S,
    nombre: "[BS2-restore-valido]",
  },
  {
    id: "M-BK1-copies-whole-volume",
    edits: [
      {
        fichero: BKP,
        de: 'if ! cp -a "$f" "$STAGING_REPLAYS/$name" 2>>"$WORK_DIR/.err-replays-cp"; then',
        a: 'if ! cp -a "$REPLAYS_DIR"/. "$STAGING_REPLAYS/" 2>>"$WORK_DIR/.err-replays-cp"; then',
      },
    ],
    test: T_B,
    nombre: "[BK1-seleccion]",
  },
  {
    id: "M-BK2-symlink-copied",
    edits: [{ fichero: BKP, de: 'if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then', a: "if false; then" }],
    test: T_B,
    nombre: "[BK2-fallo-seguro]",
  },
  {
    id: "M-BK2-vanished-is-error",
    edits: [
      {
        fichero: BKP,
        de: "        rvanished=$((rvanished + 1))\n        continue",
        a: "        copy_ok=0\n        break 2",
      },
    ],
    test: T_B,
    nombre: "[BK2-fallo-seguro]",
  },
  {
    id: "M-BK3-retention-unvalidated",
    edits: [
      {
        fichero: BKP,
        de: 'if ! [[ "$REPLAY_RETENTION_DAYS" =~ ^[0-9]{1,5}$ ]] ||',
        a: 'if false && ! [[ "$REPLAY_RETENTION_DAYS" =~ ^[0-9]{1,5}$ ]] ||',
      },
    ],
    test: T_B,
    nombre: "[BK3-retencion-validada]",
  },
  {
    id: "M-BK4-psql-failure-empty",
    edits: [
      {
        fichero: BKP,
        de: '  log error "fuente \'replays\': no se pudo leer la selección de replay_artifacts: $(tail -c 300 "$WORK_DIR/.err-replays")"\n  SRC_STATUS[replays]=error',
        a: "  SRC_STATUS[replays]=empty",
      },
    ],
    test: T_B,
    nombre: "[BK4-psql-falla]",
  },
  // ---- revisión #355
  {
    id: "M-R01-settings-no-reauth",
    edits: [
      {
        fichero: RSET,
        de: "await requireStrongReauth(db, user, { password: body.password, totp: body.totp });",
        a: "",
      },
    ],
    test: T_C,
    nombre: "[C13-ajustes-sensibles]",
  },
  {
    id: "M-R01-not-sensitive",
    edits: [{ fichero: SET, de: "JANITOR_DEFS.map((d) => ({ ...d, sensitive: true }))", a: "JANITOR_DEFS" }],
    test: T_C,
    nombre: "[C13-ajustes-sensibles]",
  },
  {
    id: "M-WEB-reauth-skipped",
    edits: [{ fichero: WEB, de: "if (s.sensitive) {", a: F }],
    test: T_W,
    nombre: "[W1-reauth-sensible]",
  },
  {
    id: "M-R02-no-dir-revalidation",
    edits: [
      {
        fichero: FS,
        de: "    await this.assertDir(dirname(p));\n    try {\n      await fsp.unlink(p);",
        a: "    try {\n      await fsp.unlink(p);",
      },
    ],
    test: T_J,
    nombre: "[J12-subdir-cambiado]",
  },
  {
    id: "M-R02-not-fatal",
    edits: [{ fichero: JAN, de: "if (isDirChanged(e)) throw e;", a: "" }],
    test: T_J,
    nombre: "[J12-subdir-cambiado]",
  },
  {
    id: "M-R03-no-recheck",
    edits: [
      {
        fichero: JAN,
        de: 'if (again && again.state !== "purged" && Number(again.attempt) === Number(att)) return false;',
        a: "",
      },
    ],
    test: T_J,
    nombre: "[J14-carrera-publicacion-mtime-viejo]",
  },
  {
    id: "M-R04-trash-days-unsigned",
    edits: [
      { fichero: CFG, de: "    p.maxFractionPerRun,\n    p.trashDays,\n  ]);", a: "    p.maxFractionPerRun,\n  ]);" },
    ],
    test: T_C,
    nombre: "[C14-papelera-firmada]",
  },
  {
    id: "M-R05-purge-from-trashed-at",
    edits: [{ fichero: JAN, de: '.where("trash_moved_at", "<", cutoff)', a: '.where("trashed_at", "<", cutoff)' }],
    test: T_J,
    nombre: "[J13-papelera-desde-movimiento]",
  },
  {
    id: "M-R06-no-backfill",
    edits: [
      {
        fichero: MIG,
        de: "WHERE b.id = ra.battle_id AND ra.protected = false AND (ra.class = 'official' OR b.official);",
        a: "WHERE b.id = ra.battle_id AND false;",
      },
    ],
    test: T_M,
    nombre: "[M28-backfill]",
  },
  {
    id: "M-R10-lost-official-is-warning",
    edits: [{ fichero: BKP, de: '        if [ "$rkeep" = 1 ]; then', a: "        if false; then" }],
    test: T_B,
    nombre: "[BK5-oficial-perdido]",
  },
  // ---- integración (RR-01, #351)
  {
    id: "M-RR01-skip-db-when-empty",
    edits: [
      {
        fichero: BKP,
        de: 'elif ! PGPASSWORD="$(cat "$PGPASSWORD_FILE")" psql',
        a: 'elif [ -z "$first_s9r" ]; then\n  SRC_STATUS[replays]=empty\n  SRC_FILES[replays]=0\nelif ! PGPASSWORD="$(cat "$PGPASSWORD_FILE")" psql',
      },
    ],
    test: T_B,
    nombre: "[BK6-volumen-vacio]",
  },
  {
    id: "M-RR01-no-table-ignored",
    edits: [
      { fichero: BKP, de: '  if [ -n "$first_s9r" ]; then\n    log error', a: "  if false; then\n    log error" },
    ],
    test: T_B,
    nombre: "[BK7-bd-sin-migrar]",
  },
  {
    id: "M-C15-totp-dropped",
    edits: [
      {
        fichero: RSET,
        de: "await requireStrongReauth(db, user, { password: body.password, totp: body.totp });",
        a: "await requireStrongReauth(db, user, { password: body.password, totp: undefined });",
      },
    ],
    test: T_C,
    nombre: "[C15-ajustes-2fa]",
  },
  {
    id: "M-WEB-totp-reused-hidden",
    edits: [{ fichero: WEB, de: "if (creds && isTotpReusedError(e)) {", a: F }],
    test: T_W,
    nombre: "[W3-totp-repetido]",
  },
];

function guard() {
  const pg = process.env.S9_PRODGUARD;
  if (!pg) return;
  for (;;) {
    const r = spawnSync("bash", [pg], { encoding: "utf8" });
    if (/PRODGUARD_OK/.test(r.stdout ?? "")) return;
    console.error("PRODGUARD no está en OK: espero 60 s");
    spawnSync("sleep", ["60"]);
  }
}

/** Ejecuta un fichero de test (sin -t) y devuelve { rc, tests: [{ name, status }] }. */
function runFile(file) {
  guard();
  const dir = mkdtempSync(join(tmpdir(), "replay-pr6-mut-"));
  const out = join(dir, "r.json");
  const r = spawnSync(
    "nice",
    ["-n", "19", "npx", "vitest", "run", "--maxWorkers=1", "--reporter=json", `--outputFile=${out}`, file],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  let tests = [];
  try {
    const j = JSON.parse(readFileSync(out, "utf8"));
    for (const f of j.testResults ?? []) {
      for (const a of f.assertionResults ?? []) tests.push({ name: a.fullName ?? a.title, status: a.status });
    }
  } catch {
    tests = [];
  }
  rmSync(dir, { recursive: true, force: true });
  return { rc: r.status, tests };
}

const find = (tests, nombre) => tests.filter((t) => String(t.name).includes(nombre));
const hashTree = () =>
  createHash("sha256")
    .update(spawnSync("git", ["diff", "HEAD"], { encoding: "utf8" }).stdout ?? "")
    .update(spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" }).stdout ?? "")
    .digest("hex");

function apply(m) {
  const originals = new Map();
  const current = new Map();
  for (const e of m.edits) {
    if (!originals.has(e.fichero)) originals.set(e.fichero, readFileSync(e.fichero, "utf8"));
    const src = current.get(e.fichero) ?? originals.get(e.fichero);
    const n = src.split(e.de).length - 1;
    if (n !== 1) return { error: `el patrón aparece ${n} veces en ${e.fichero} (debe ser 1)` };
    current.set(
      e.fichero,
      src.replace(e.de, () => e.a),
    );
  }
  return { originals, current };
}

if (process.argv[2] === "--check") {
  let bad = 0;
  for (const m of MUTANTES) {
    const r = apply(m);
    if (r.error) {
      console.log(`PATRÓN ${m.id}: ${r.error}`);
      bad++;
    }
  }
  console.log(`PATRONES: ${MUTANTES.length - bad}/${MUTANTES.length} únicos`);
  process.exit(bad === 0 ? 0 : 1);
}

const prefix = process.argv[2] ?? "";
const selected = MUTANTES.filter((m) => m.id.startsWith(prefix));
if (selected.length === 0) {
  console.error(`ningún mutante empieza por «${prefix}»`);
  process.exit(2);
}
const before = hashTree();
const baseline = new Map();
let fail = 0;
for (const file of [...new Set(selected.map((m) => m.test))]) {
  const r = runFile(file);
  const passed = r.tests.filter((t) => t.status === "passed").length;
  const failed = r.tests.filter((t) => t.status === "failed").length;
  baseline.set(file, r);
  const ok = r.rc === 0 && passed >= 1 && failed === 0;
  console.log(`BASE ${ok ? "OK  " : "FAIL"} ${file} rc=${r.rc} passed=${passed} failed=${failed}`);
  if (!ok) fail++;
}
for (const m of selected) {
  const hits = find(baseline.get(m.test).tests, m.nombre);
  if (hits.length !== 1 || hits[0].status !== "passed") {
    console.log(`BASE FAIL ${m.id}: el test «${m.nombre}» no está (exactamente una vez) en verde en ${m.test}`);
    fail++;
  }
}
if (fail > 0) {
  console.log(`MUTANTES: línea base inválida (${fail}); no se lanza ningún mutante.`);
  process.exit(1);
}
let killed = 0;
for (const m of selected) {
  const a = apply(m);
  if (a.error) {
    console.log(`MUT  ERROR ${m.id}: ${a.error}`);
    fail++;
    continue;
  }
  let r;
  try {
    for (const [f, s] of a.current) writeFileSync(f, s);
    r = runFile(m.test);
  } finally {
    for (const [f, s] of a.originals) writeFileSync(f, s);
  }
  const hits = find(r.tests, m.nombre);
  const red = hits.length === 1 && hits[0].status === "failed";
  const totalRed = r.tests.filter((t) => t.status === "failed").length;
  console.log(
    `MUT  ${red ? "KILLED  " : "SURVIVED"} ${m.id} ← «${m.nombre}» (${m.test}) rc=${r.rc} rojos=${totalRed} estado=${hits[0]?.status ?? "ausente"}`,
  );
  if (red) killed++;
  else fail++;
}
if (hashTree() !== before) {
  console.log("ÁRBOL ALTERADO tras los mutantes: revisa git status");
  fail++;
}
console.log(`MUTANTES: ${killed}/${selected.length} muertos · fallos: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
