#!/usr/bin/env node
/**
 * V1 REPLAYS PR-7 + PR-8 · Mutantes de calibración de las acciones del admin sobre replays (borrar, restaurar, purgar,
 * proteger), la exportación portable, el espacio, la migración 030, las métricas del janitor y la pantalla web.
 *
 * Patrón del común (el de replay-pr6-mutants.mjs): SIN `-t`; se ejecuta el fichero de test entero con el reporter
 * JSON y se busca el test por su nombre EXACTO (subcadena literal). Se exige:
 *   - línea base: el fichero tiene ≥1 test verde y 0 rojos, y el test nombrado está en `passed`;
 *   - mutante: el test nombrado está en `failed` Y al menos otro test del fichero sigue verde (un fallo de
 *     `beforeAll` o de entorno pone TODO en rojo y NO cuenta como mutante muerto); sin ejecución = fallo.
 * El fichero mutado se restaura desde una copia en memoria (no `git checkout`) y al final se comprueba que el árbol
 * queda como estaba. EN SERIE, nunca en paralelo. Commitea antes de lanzarlo.
 *
 *   node apps/replay-service/scripts/replay-pr7-mutants.mjs --check     # sólo patrones (cada uno 1 vez)
 *   node apps/replay-service/scripts/replay-pr7-mutants.mjs [prefijo]   # p. ej. M-E para sólo la exportación
 * Con `S9_PRODGUARD=<ruta del script de guarda>` espera a PRODGUARD_OK antes de cada ejecución.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ADM = "apps/api/src/replay-admin.ts";
const RTE = "apps/api/src/routes/admin-replays.ts";
const RPL = "apps/api/src/routes/replays.ts";
const EXP = "apps/api/src/replay-export.ts";
const JAN = "apps/replay-service/src/janitor.ts";
const MET = "apps/replay-service/src/janitor-metrics.ts";
const MIG = "apps/api/src/db/migrations.ts";
const ALR = "infrastructure/observability/prometheus/alerts.yml";
const WEB = "apps/web/src/pages/admin/AdminReplaysPage.tsx";

const T_A = "apps/api/src/replay-admin.test.ts";
const T_M = "apps/api/src/db/migration-030.test.ts";
const T_MT = "apps/replay-service/tests/janitor-metrics.test.ts";
const T_W = "apps/web/tests/pr8-admin-replays-page.test.tsx";

const F = "if (false as boolean) {";

/** { id, edits: [{ fichero, de, a }], test, nombre } */
const MUTANTES = [
  // ---- borrado
  {
    id: "M-A1-protected-delete",
    edits: [{ fichero: ADM, de: "if (r.protected) {", a: F }],
    test: T_A,
    nombre: "[A1-borrar-protegido]",
  },
  {
    id: "M-A2-unprotect-no-reauth",
    edits: [
      {
        fichero: RTE,
        de: 'defineOperation(router, "unprotectAdminReplay", async (req, res) => {\n    await reauth(req);',
        a: 'defineOperation(router, "unprotectAdminReplay", async (req, res) => {',
      },
    ],
    test: T_A,
    nombre: "[A2-desproteger-oficial]",
  },
  {
    id: "M-A2-official-phrase",
    edits: [
      { fichero: ADM, de: "if (official) requireReplayPhrase(", a: "if (false as boolean) requireReplayPhrase(" },
    ],
    test: T_A,
    nombre: "[A2-desproteger-oficial]",
  },
  {
    id: "M-A3-battle-active",
    edits: [{ fichero: ADM, de: "if (!TERMINAL.has(r.b_status)) {", a: F }],
    test: T_A,
    nombre: "[A3-borrar-batalla-en-curso]",
  },
  {
    id: "M-A3-stats-pending",
    edits: [{ fichero: ADM, de: 'if (r.stats_state === "pending") {', a: F }],
    test: T_A,
    nombre: "[A3-borrar-batalla-en-curso]",
  },
  {
    id: "M-A4-delete-no-reauth",
    edits: [
      {
        fichero: RTE,
        de: "credenciales frescas ⇒ 401 aunque el id no exista).\n    await reauth(req);",
        a: "credenciales frescas ⇒ 401 aunque el id no exista).",
      },
    ],
    test: T_A,
    nombre: "[A4-borrar-reauth]",
  },
  {
    id: "M-A4-delete-no-phrase",
    edits: [{ fichero: RTE, de: "requireReplayPhrase(body(req).confirmPhrase, replayDeletePhrase(id));", a: "" }],
    test: T_A,
    nombre: "[A4-borrar-reauth]",
  },
  {
    id: "M-A5-replay-ref-kept",
    edits: [{ fichero: ADM, de: 'await t("battles").where({ id: battleId }).update({ replay_ref: null });', a: "" }],
    test: T_A,
    nombre: "[A5-borrar]",
  },
  // ---- restauración
  {
    id: "M-A6-restore-no-ref",
    edits: [
      {
        fichero: ADM,
        de: 'await t("battles").where({ id: battleId }).update({ replay_ref: r.recipe_path, replay_hash: r.recipe_sha256 });',
        a: "",
      },
    ],
    test: T_A,
    nombre: "[A6-restaurar-inmediato]",
  },
  {
    id: "M-A7-restore-only-enabled",
    edits: [
      {
        fichero: JAN,
        de: "if (!quiet) await this.processRestores(vol, res);",
        a: "if (!quiet && cfg.enabled) await this.processRestores(vol, res);",
      },
    ],
    test: T_A,
    nombre: "[A7-restaurar-desde-papelera]",
  },
  {
    id: "M-A7-publish-while-in-trash",
    edits: [
      {
        fichero: ADM,
        de: "const immediate = r.trash_moved_at === null && (await filesInRoot(r));",
        a: "const immediate = true;",
      },
    ],
    test: T_A,
    nombre: "[A7-restaurar-desde-papelera]",
  },
  // ---- R357-01: movimiento a .trash a medias (publicado ⇒ ficheros en la raíz)
  {
    id: "M-R357a-restore-no-stat",
    edits: [
      {
        fichero: ADM,
        de: "const immediate = r.trash_moved_at === null && (await filesInRoot(r));",
        a: "const immediate = r.trash_moved_at === null;",
      },
    ],
    test: T_A,
    nombre: "[R4a-restaurar-movimiento-a-medias]",
  },
  {
    id: "M-R357a-restore-moves-all",
    edits: [
      {
        fichero: JAN,
        de: 'if ((await vol.stat(vol.path("", n))).kind === "absent") await vol.moveSafe(vol.path(TRASH_DIR, n), "");',
        a: 'await vol.moveSafe(vol.path(TRASH_DIR, n), "");',
      },
    ],
    test: T_A,
    nombre: "[R4a-restaurar-movimiento-a-medias]",
  },
  {
    id: "M-R357b-no-recover",
    edits: [{ fichero: JAN, de: "if (!quiet) await this.recoverPublished(vol, res, rows, seen);", a: "" }],
    test: T_A,
    nombre: "[R4b-reconciliar-publicado-en-papelera]",
  },
  {
    id: "M-R357c-no-size-check",
    edits: [{ fichero: JAN, de: "if (inTrash.st.size !== want) {", a: "if (false as boolean) {" }],
    test: T_A,
    nombre: "[R4c-homonimo-distinto-tamano]",
  },
  // ---- PR7-05 / R357-04: carreras con puerta de cerrojo
  {
    id: "M-R1-api-lockrow-without-lock",
    edits: [{ fichero: ADM, de: '    .forUpdate("ra")\n', a: "" }],
    test: T_A,
    nombre: "[R1-janitor-primero]",
  },
  {
    id: "M-R1-move-without-lock",
    edits: [
      {
        fichero: JAN,
        de: '.whereNull("restore_requested_at")\n        .forUpdate()\n        .first("battle_id");',
        a: '.whereNull("restore_requested_at")\n        .first("battle_id");',
      },
    ],
    test: T_A,
    nombre: "[R2-api-primero]",
  },
  {
    id: "M-R3-purge-without-lock",
    edits: [
      {
        fichero: JAN,
        de: '.whereNull("restore_requested_at")\n          .forUpdate()\n          .first("attempt", "purge_requested_at", "purge_requested_by"))',
        a: '.whereNull("restore_requested_at")\n          .first("attempt", "purge_requested_at", "purge_requested_by"))',
      },
    ],
    test: T_A,
    nombre: "[R3-purga-frente-a-restaurar]",
  },
  // ---- purga
  {
    id: "M-A8-purge-no-reauth",
    edits: [
      {
        fichero: RTE,
        de: 'defineOperation(router, "purgeAdminReplay", async (req, res) => {\n    await reauth(req);',
        a: 'defineOperation(router, "purgeAdminReplay", async (req, res) => {',
      },
    ],
    test: T_A,
    nombre: "[A8-purgar-reauth]",
  },
  {
    id: "M-A8-purge-published",
    edits: [
      {
        fichero: ADM,
        de: 'if (r.state !== "trashed") {\n      throw conflict("replay_not_trashed", "Sólo se purga',
        a: 'if (false as boolean) {\n      throw conflict("replay_not_trashed", "Sólo se purga',
      },
    ],
    test: T_A,
    nombre: "[A8-purgar-reauth]",
  },
  {
    id: "M-A9-purge-no-grace",
    edits: [{ fichero: JAN, de: '.where("trashed_at", "<", graceCutoff)', a: "" }],
    test: T_A,
    nombre: "[A9-purgar]",
  },
  {
    id: "M-A9-purge-request-ignored",
    edits: [{ fichero: JAN, de: "= requested.map((r) => ({ id: r.battle_id, requested: true }));", a: "= [];" }],
    test: T_A,
    nombre: "[A9-purgar]",
  },
  // ---- protección
  {
    id: "M-A10-protect-no-reason",
    edits: [
      {
        fichero: ADM,
        de: "const reason = parseReason(rawReason, true)!;\n  const now = (deps.now ?? (() => new Date()))();\n  return db.transaction",
        a: "const reason = parseReason(rawReason, false);\n  const now = (deps.now ?? (() => new Date()))();\n  return db.transaction",
      },
    ],
    test: T_A,
    nombre: "[A10-proteger]",
  },
  {
    id: "M-A11-totp-dropped",
    edits: [
      {
        fichero: RTE,
        de: "await requireStrongReauth(db, me, { password: body(req).password, totp: body(req).totp });",
        a: "await requireStrongReauth(db, me, { password: body(req).password, totp: undefined });",
      },
    ],
    test: T_A,
    nombre: "[A11-totp-reutilizado]",
  },
  // ---- listado y espacio
  {
    id: "M-L1-search-ignored",
    edits: [{ fichero: ADM, de: 'if (search) qb.whereRaw("ra.battle_id::text LIKE ?", [`${search}%`]);', a: "" }],
    test: T_A,
    nombre: "[L1-listado]",
  },
  {
    id: "M-U1-trashed-not-counted",
    edits: [
      {
        fichero: ADM,
        de: '.whereIn("ra.state", ["published", "trashed"])\n    .groupBy',
        a: '.whereIn("ra.state", ["published"])\n    .groupBy',
      },
    ],
    test: T_A,
    nombre: "[U1-uso]",
  },
  // ---- exportación
  {
    id: "M-E1-no-checksums",
    edits: [
      {
        fichero: EXP,
        de: 'await writeBuf(res, tarHeader("checksums.sha256", checksums.length, mtime), stallMs);',
        a: "",
      },
    ],
    test: T_A,
    nombre: "[E1-export]",
  },
  {
    id: "M-E2-export-no-permission",
    edits: [
      {
        fichero: RPL,
        de: "if (!(await rawReplayAllowed(db, battle.id, req.auth))) throw replayNotFound();\n      const art",
        a: "const art",
      },
    ],
    test: T_A,
    nombre: "[E2-export-sin-permiso]",
  },
  {
    id: "M-E3-truncated-unmarked",
    edits: [
      {
        fichero: EXP,
        de: "const truncated = Boolean(art.truncated) || isTruncatedBattle(battle);",
        a: "const truncated = false;",
      },
    ],
    test: T_A,
    nombre: "[E3-export-truncado]",
  },
  {
    id: "M-E4-sha-unchecked",
    edits: [
      {
        fichero: EXP,
        de: 'if (hash.digest("hex") !== f.sha256) throw new ExportUnavailableError("sha_mismatch");',
        a: "",
      },
    ],
    test: T_A,
    nombre: "[E4-export-manipulado]",
  },
  {
    id: "M-E5-size-unchecked",
    edits: [{ fichero: EXP, de: "if (!st.isFile() || st.size !== size) {", a: "if (!st.isFile()) {" }],
    test: T_A,
    nombre: "[E5-export-tamano]",
  },
  // ---- migración 030
  {
    id: "M-M30-no-trashed-check",
    edits: [
      {
        fichero: MIG,
        de: "CHECK ((restore_requested_at IS NULL AND purge_requested_at IS NULL) OR state = 'trashed'),",
        a: "CHECK (true),",
      },
    ],
    test: T_M,
    nombre: "[M30-checks]",
  },
  // ---- métricas y alertas
  {
    id: "M-MT1-invented-gauge",
    edits: [{ fichero: MET, de: "if (src.intervalMinutes !== null) {", a: "if (true as boolean) {" }],
    test: T_MT,
    nombre: "[MT1-sin-pasada]",
  },
  {
    id: "M-MT2-locked-counted",
    edits: [{ fichero: MET, de: 'if (r.outcome === "locked") return;', a: "" }],
    test: T_MT,
    nombre: "[MT2-tras-pasada]",
  },
  {
    id: "M-MT3-alert-threshold",
    edits: [
      {
        fichero: ALR,
        de: "expr: increase(s9_replay_janitor_blocked_total[6h]) > 0",
        a: "expr: increase(s9_replay_janitor_blocked_total[6h]) > 1",
      },
    ],
    test: T_MT,
    nombre: "[MT3-alertas]",
  },
  // ---- web
  {
    id: "M-W2-no-preview-gate",
    edits: [{ fichero: WEB, de: "invalid || !previewFresh || (previewBlocked", a: "invalid || (previewBlocked" }],
    test: T_W,
    nombre: "[W2-vista-previa-obligatoria]",
  },
  {
    id: "M-W2-sensitive-no-reauth",
    edits: [{ fichero: WEB, de: "if (anySensitive) {", a: F }],
    test: T_W,
    nombre: "[W2-vista-previa-obligatoria]",
  },
  {
    id: "M-W2b-overcap",
    edits: [{ fichero: WEB, de: "(previewBlocked && !overCap) || busy", a: "busy" }],
    test: T_W,
    nombre: "[W2b-tope]",
  },
  {
    id: "M-W3-enable-without-plan",
    edits: [{ fichero: WEB, de: "disabled={!planFresh || plan?.blocked}", a: "disabled={false}" }],
    test: T_W,
    nombre: "[W3-janitor-tras-simulacion]",
  },
  {
    id: "M-W4-client-phrase",
    edits: [
      {
        fichero: WEB,
        de: 'openRow({ kind: "delete", r, phrase: r.confirmPhrases.delete })',
        a: 'openRow({ kind: "delete", r, phrase: "BORRAR" })',
      },
    ],
    test: T_W,
    nombre: "[W4-borrar-frase]",
  },
  {
    id: "M-W5-totp-hidden",
    edits: [
      { fichero: WEB, de: "error={rowError}\n            onConfirm", a: "error={undefined}\n            onConfirm" },
    ],
    test: T_W,
    nombre: "[W5-totp-reutilizado]",
  },
  {
    id: "M-W7-ignore-actions",
    edits: [{ fichero: WEB, de: "{r.actions.delete && (", a: "{true && (" }],
    test: T_W,
    nombre: "[W7-acciones-del-servidor]",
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
  const dir = mkdtempSync(join(tmpdir(), "replay-pr7-mut-"));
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
  const totalRed = r.tests.filter((t) => t.status === "failed").length;
  const stillGreen = r.tests.filter((t) => t.status === "passed").length;
  // Un fallo de beforeAll o de entorno pone TODO en rojo: no cuenta como mutante muerto.
  const red = hits.length === 1 && hits[0].status === "failed" && stillGreen >= 1;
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
