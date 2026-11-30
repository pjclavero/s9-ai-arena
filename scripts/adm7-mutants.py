#!/usr/bin/env python3
"""ADM-7 · Calibración de los tests de mantenimiento manual con caducidad y del reset previo a V1 (web, CLI y librería).

Cada mutante debe poner en ROJO el test que lo nombra (identificador ADM7_* / RESET_* / MIG035_* / WEB7_* en su título).
En SERIE, nunca en paralelo, y sobre un árbol COMMITEADO (cada mutante se revierte con `git checkout -- <ficheros>`).
Si PRODGUARD_SCRIPT apunta a la guardia de carga del entorno, espera a PRODGUARD_OK antes de cada ejecución.
Prioridad baja y 1 worker. VITEST_CMD permite fijar el ejecutable (por defecto `npx --no-install vitest`).

Uso:
  python3 scripts/adm7-mutants.py [M1 M2 ...]   ejecuta (todos o los indicados por su prefijo)
  python3 scripts/adm7-mutants.py --check       valida que cada ancla aparece EXACTAMENTE una vez
  python3 scripts/adm7-mutants.py --baseline    línea base: cada fichero sin rojos y ≥1 verde por identificador

Reglas (las de adm6-mutants.py): se ejecuta el FICHERO entero (sin -t) y se lee el reporter JSON. MUTANTE: el test
nombrado en rojo Y (otro test del fichero en verde, o su fallo es una aserción); un rojo que delata entorno o hook
(beforeAll, PG, carga) es ROJO-ENTORNO y NO cuenta. Ningún test del identificador ejecutado = SIN-EJECUCIÓN (fallo de
calibración, rc != 0).
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T = "apps/api/src/adm7-maintenance-reset.test.ts"
CT = "apps/api/src/adm7-reset-cli.test.ts"
LT = "apps/api/src/services/competitive-reset.test.ts"
MT = "apps/api/src/db/migration-035.test.ts"
WT = "apps/tournament-worker/src/adm7-maintenance-expiry.test.ts"
UT = "apps/web/tests/adm7-maintenance-page.test.tsx"
SVC = "apps/api/src/services/v1-reset.ts"
LIB = "apps/api/src/services/competitive-reset.ts"
BK = "apps/api/src/services/admin-backups.ts"
RT = "apps/api/src/routes/admin-maintenance.ts"
OPS = "apps/api/src/settings/admin-operations.ts"
MW = "apps/api/src/middleware/maintenance.ts"
MIGS = "apps/api/src/db/migrations.ts"
Q = "apps/tournament-worker/src/queue.ts"
RUNNER = "apps/tournament-worker/src/battle-runner.ts"
JAN = "apps/replay-service/src/janitor.ts"
PAGE = "apps/web/src/pages/admin/MaintenancePage.tsx"
BPAGE = "apps/web/src/pages/admin/BackupsPage.tsx"

COND = "(m.expires_at IS NULL OR m.expires_at > now())"

M = [
    # --- confirmación (web)
    ("M1 confirmar sin reautenticación",
     [(RT, "    await requireStrongReauth(db, me, { password: body(req).password, totp: body(req).totp });\n", "")],
     T, "ADM7_RESET_REAUTH"),
    ("M2 frase incorrecta aceptada",
     [(OPS, "    if (phrase.trim() !== row.confirm_phrase) throw badRequest(\"La frase de confirmación no coincide\");\n", "")],
     T, "ADM7_RESET_REAUTH"),
    ("M3 otro admin confirma el dry-run ajeno",
     [(SVC, "  if (op.requested_by !== ctx.actorId) {", "  if (false) {")],
     T, "ADM7_RESET_REAUTH"),
    ("M4 el marco genérico confirma un tipo dedicado",
     [(OPS, "    if (DEDICATED_OPERATION_KINDS.includes(row.kind) ? opts.dedicatedKind !== row.kind : opts.dedicatedKind) {", "    if (false) {")],
     T, "ADM7_RESET_GENERICO"),
    ("M5 la huella del cliente no se compara",
     [(SVC, "  if (op.status === \"awaiting_confirmation\" && body.fingerprint !== planFp) {", "  if (false) {")],
     T, "ADM7_RESET_SIN_DRYRUN"),
    ("M6 la huella del plan no se recalcula en el apply",
     [(LIB, "    if (opts.mode === \"apply\" && opts.confirmPlan !== undefined && opts.confirmPlan !== report.planFingerprint) {", "    if (false) {")],
     T, "ADM7_RESET_SIN_DRYRUN"),
    # --- precondiciones
    ("M7 reset sin modo mantenimiento",
     [(SVC, "  if (!m?.effective) {\n    failures.push({\n      code: \"maintenance_required\",", "  if (false) {\n    failures.push({\n      code: \"maintenance_required\","),
      (SVC, "  } else if (m.reason !== \"manual\") {", "  } else if (m?.effective && m.reason !== \"manual\") {")],
     T, "ADM7_RESET_SIN_MANT"),
    ("M8 reset sin copia verificada",
     [(SVC, "  if (m?.effective && m.reason === \"manual\" && !backup) {", "  if (false) {")],
     T, "ADM7_RESET_SIN_BACKUP"),
    ("M9 una copia sin verificar vale",
     [(SVC, "       JOIN LATERAL (", "       LEFT JOIN LATERAL (")],
     T, "ADM7_RESET_SIN_BACKUP"),
    ("M10 una copia anterior al mantenimiento vale",
     [(SVC, "        AND r.started_at >= ? AND", "        AND r.started_at >= ?::timestamptz - interval '1 day' AND")],
     T, "ADM7_RESET_SIN_BACKUP"),
    ("M11 con una batalla en curso",
     [(SVC, "  if (runningBattles) {", "  if (false) {"),
      (LIB, "    if (running) fails.push(`${running} batalla(s) en 'running'`);", "")],
     T, "ADM7_RESET_BATALLA"),
    ("M12 se puede aplicar dos veces",
     [(SVC, "  if (alreadyApplied) failures.push(", "  if (false) failures.push(")],
     T, "ADM7_RESET_APPLY"),
    # --- ejecución
    ("M13 el dry-run confirma (COMMIT)",
     [(LIB, "    if (opts.mode !== \"apply\") {\n      await trx.rollback();", "    if (opts.mode !== \"apply\") {\n      await trx.commit();")],
     T, "ADM7_RESET_DRYRUN"),
    ("M14 borrado fuera de la transacción (no atómico)",
     [(LIB, "      const r = await trx.raw(step.sql);", "      const r = await db.raw(step.sql);"),
      (LIB, "    if (lockable.length) await trx.raw(`LOCK TABLE", "    if (false) await trx.raw(`LOCK TABLE")],
     T, "ADM7_RESET_ATOMICO"),
    ("M15 el plan borra versiones (no se conserva)",
     [(LIB, "  { table: \"standings\", sql: \"DELETE FROM standings\" },\n", "  { table: \"standings\", sql: \"DELETE FROM standings\" },\n  { table: \"bot_versions\", sql: \"DELETE FROM bot_versions\" },\n")],
     T, "ADM7_RESET_APPLY"),
    ("M16 la auditoría guarda el cuerpo (secretos)",
     [(SVC, "    detail: { kind: RESET_OPERATION_KIND, executor: \"api\" },", "    detail: { kind: RESET_OPERATION_KIND, executor: \"api\", body },")],
     T, "ADM7_AUDIT_SIN_SECRETOS"),
    # --- revisión de #364 (R364-02..06): garantías que el carril no cubría
    ("X1 sin precondiciones dentro de la transacción del apply",
     [(SVC, '  return { allowQueuedJobs: true, lockTables: ["maintenance_state"], extraGuards: inTrxPreconditions };',
       '  return { allowQueuedJobs: true, lockTables: ["maintenance_state"] };')],
     T, "ADM7_RESET_PRECOND_EN_TRX"),
    ("X2 sin cerrojo sobre maintenance_state durante el apply",
     [(SVC, '  return { allowQueuedJobs: true, lockTables: ["maintenance_state"], extraGuards: inTrxPreconditions };',
       '  return { allowQueuedJobs: true, lockTables: [], extraGuards: inTrxPreconditions };')],
     T, "ADM7_RESET_CERROJO_MANT"),
    ("X3 un trabajo running no bloquea (ni el servicio ni la librería)",
     [(SVC, "  if (runningJobs) {", "  if (false) {"),
      (LIB, "    if (activeJobs) fails.push(`${activeJobs} job(s) activos (${opts.allowQueuedJobs ? \"running\" : \"queued/running\"})`);\n", "")],
     T, "ADM7_RESET_TRABAJO_RUNNING"),
    ("A1 una restauración anterior a la marca no anula el reset",
     [(LIB, "m.action = ? AND m.target = ? AND NOT ${ANNULLED_BY_RESTORE_SQL}`,", "m.action = ? AND m.target = ?`,")],
     T, "ADM7_RESET_ANULADO_POR_RESTAURACION"),
    ("A2 cualquier restauración posterior anula el reset (aunque su copia sea posterior a la marca)",
     [(LIB, "           ) < m.at)`;", "           ) IS NOT NULL OR true)`;")],
     T, "ADM7_RESET_ANULADO_POR_RESTAURACION"),
    ("S1 una copia desfasada vale",
     [(SVC, "    if (changed) {\n      failures.push({\n        code: \"backup_stale\",", "    if (false) {\n      failures.push({\n        code: \"backup_stale\",")],
     T, "ADM7_RESET_COPIA_DESFASADA"),
    ("H1 la huella del plan ignora los ids de torneos, partidas e inscripciones",
     [(LIB, "schema: schemaFp, counts, ids, others }", "schema: schemaFp, counts, ids }")],
     T, "ADM7_RESET_HUELLA_IDS"),
    ("F1 isMaintenanceActive ignora la caducidad",
     [(BK, "first(db.raw(`(${MAINTENANCE_EFFECTIVE_SQL}) AS active`))) as", "first(\"active\")) as")],
     T, "ADM7_MANT_FONDO_API"),
    # --- mantenimiento
    ("M17 motivo opcional",
     [(BK, "  if (!message) throw badRequest(\"message (motivo del mantenimiento) es obligatorio\");\n", "")],
     T, "ADM7_MANT_MOTIVO"),
    ("M18 sin duración máxima",
     [(BK, "    raw > MAINTENANCE_MAX_MINUTES", "    raw > 100_000")],
     T, "ADM7_MANT_MOTIVO"),
    ("M19 el gate ignora la caducidad",
     [(MW, "      .first(db.raw(`(${MAINTENANCE_EFFECTIVE_SQL}) AS active`), \"reason\", \"started_at\", \"message\")", "      .first(\"active\", \"reason\", \"started_at\", \"message\")")],
     T, "ADM7_MANT_CADUCA"),
    ("M20 la caducidad no se materializa",
     [(BK, "      .where(\"expires_at\", \"<=\", t.fn.now())", "      .where(\"expires_at\", \"<=\", t.raw(\"now() - interval '1 day'\"))")],
     T, "ADM7_MANT_CADUCA"),
    ("M21 el worker ignora la caducidad",
     [(Q, f"WHERE m.active AND {COND})", "WHERE m.active)")],
     WT, "ADM7_WORKER_CADUCADO"),
    ("M22 la batalla no empieza con el mantenimiento vencido",
     [(RUNNER, f"WHERE m.active AND {COND})", "WHERE m.active)")],
     WT, "ADM7_WORKER_CADUCADO"),
    ("M23 el janitor ignora la caducidad",
     [(JAN, "WHERE active AND (expires_at IS NULL OR expires_at > now())) AS ok", "WHERE active) AS ok")],
     WT, "ADM7_JANITOR_CADUCADO"),
    ("M23b el bot-manager ignora la caducidad",
     [("apps/bot-manager/src/build-worker.ts", f"WHERE m.active AND {COND})", "WHERE m.active)")],
     WT, "ADM7_BUILD_Y_FONDO_CADUCADO"),
    ("M23c las tareas de fondo del worker ignoran la caducidad",
     [("apps/tournament-worker/src/maintenance.ts", "(active AND (expires_at IS NULL OR expires_at > now())) AS active", "active")],
     WT, "ADM7_BUILD_Y_FONDO_CADUCADO"),
    # --- migración 035
    ("M24 cualquier motivo puede caducar",
     [(MIGS, "CHECK (expires_at IS NULL OR (reason = 'manual' AND started_at IS NOT NULL AND expires_at > started_at));", "CHECK (expires_at IS NULL OR expires_at > started_at);")],
     MT, "MIG035_CADUCIDAD"),
    ("M25 la vuelta atrás no borra las órdenes de reset",
     [(MIGS, "      DELETE FROM admin_operations WHERE kind = 'maintenance.reset_v1';\n", "")],
     MT, "MIG035_VUELTA_ATRAS"),
    # --- CLI
    ("M26 el CLI no exige la huella del entorno",
     [(SVC, "    const confirmPlan = env.S9_RESET_CONFIRM ?? \"\";", "    const confirmPlan = dry.planFingerprint;")],
     CT, "ADM7_CLI_HUELLA"),
    # --- librería
    ("L1 una FK desde una tabla conservada no aborta",
     [(LIB, "    if (resetSet.has(fk.parent) && !resetSet.has(fk.child) && !reviewSet.has(fk.child)) {", "    if (false) {")],
     LT, "RESET_GUARDAS"),
    ("L2 replays S9R/1 presentes no abortan",
     [(LIB, "    if (s9r)\n", "    if (false)\n")],
     LT, "RESET_GUARDAS"),
    ("L3 allowQueuedJobs ignorado",
     [(LIB, "        ? `SELECT count(*)::int AS n FROM jobs WHERE status = 'running'`", "        ? `SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued','running')`")],
     LT, "RESET_COLA_EN_MANTENIMIENTO"),
    ("L4 el plan olvida las invitaciones (orden por FK)",
     [(LIB, "  { table: \"tournament_invitations\", sql: \"DELETE FROM tournament_invitations\" },\n", "")],
     LT, "RESET_INVENTARIO"),
    ("L5 sin huella del esquema en el apply",
     [(LIB, "    if (opts.mode === \"apply\" && (!opts.confirm || opts.confirm !== report.fingerprint)) {", "    if (false) {")],
     LT, "RESET_CONFIRMACION"),
    # --- web
    ("W1 la confirmación no envía la huella",
     [(PAGE, "          fingerprint: p.operation.impact.planFingerprint,\n", "")],
     UT, "WEB7_DRYRUN_CONFIRMA"),
    ("W2 entrar sin motivo",
     [(BPAGE, "    (!props.askReason || message.trim().length > 0);", "    true;")],
     UT, "WEB7_MOTIVO"),
    ("W3 la caducidad no se muestra",
     [(PAGE, "            {m.expiresAt ? ` Caduca solo el ${when(m.expiresAt)}.` : \" Sin caducidad: sal a mano.\"}", "            {\"\"}")],
     UT, "WEB7_CADUCIDAD_VISIBLE"),
    ("W4 dry-run activo sin precondiciones",
     [(PAGE, "disabled={!pre.ok || busy}", "disabled={busy}")],
     UT, "WEB7_PRECONDICIONES"),
    ("W5 el rechazo no se explica",
     [(PAGE, "  if (code === \"fingerprint_mismatch\" || code === \"reset_rejected\") {", "  if (false) {")],
     UT, "WEB7_RECHAZO"),
]

VITEST = os.environ.get("VITEST_CMD", "npx --no-install vitest")


def sh(cmd):
    return subprocess.run(cmd, cwd=ROOT, shell=True, capture_output=True, text=True)


def wait_prodguard():
    g = os.environ.get("PRODGUARD_SCRIPT")
    if not g:
        return
    while True:
        r = subprocess.run(["bash", g], capture_output=True, text=True)
        if "PRODGUARD_OK" in r.stdout:
            return
        print("  … PRODGUARD no OK, espero 60 s", flush=True)
        time.sleep(60)


ENV_FAIL_RE = re.compile(
    r"beforeAll|beforeEach|afterAll|afterEach|Hook timed out|ECONNREFUSED|ECONNRESET|getaddrinfo|"
    r"Failed to load|Cannot find module|Transform failed|SyntaxError|embedded-postgres|Test timed out",
)
ASSERT_RE = re.compile(r"AssertionError|expected .* to |Expected|toBe|toEqual|toContain|toMatch|toHaveLength")


def run_file(test):
    wait_prodguard()
    fd, out = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    try:
        sh(f"timeout 1500 nice -n 19 ionice -c3 {VITEST} run --maxWorkers=1 {test} "
           f"--reporter=json --outputFile={out} > /dev/null 2>&1")
        try:
            data = json.load(open(out))
        except Exception:
            return None
    finally:
        try:
            os.unlink(out)
        except OSError:
            pass
    res = []
    for f in data.get("testResults", []):
        res.extend(f.get("assertionResults", []))
        if not f.get("assertionResults") and f.get("status") == "failed":
            res.append({"fullName": "<fichero>", "status": "failed", "failureMessages": [f.get("message", "")]})
    return res


def judge(results, ident):
    if results is None:
        return ("SIN-DATOS", "sin reporter JSON")
    mine = [r for r in results if ident in r.get("fullName", "") or ident in r.get("title", "")]
    others = [r for r in results if r not in mine]
    ok = sum(r.get("status") == "passed" for r in mine)
    bad = [r for r in mine if r.get("status") == "failed"]
    others_ok = sum(r.get("status") == "passed" for r in others)
    msg = " ".join(" ".join(r.get("failureMessages", [])) for r in bad)
    det = f"verdes={ok} rojos={len(bad)} otros_verdes={others_ok}/{len(others)}"
    if not bad and ok == 0:
        return ("SIN-EJECUCIÓN", det)
    if not bad:
        return ("VIVO", det)
    if ENV_FAIL_RE.search(msg) and not ASSERT_RE.search(msg):
        return ("ROJO-ENTORNO", det)
    if others_ok >= 1 or ASSERT_RE.search(msg):
        return ("ROJO-OK", det)
    return ("ROJO-DUDOSO", det)


def edit(path, old, new):
    p = os.path.join(ROOT, path)
    s = open(p).read()
    if s.count(old) != 1:
        raise SystemExit(f"ancla no única ({s.count(old)}) en {path}: {old[:70]!r}")
    open(p, "w").write(s.replace(old, new, 1))


def check():
    bad = 0
    for name, edits, test, ident in M:
        for path, old, _ in edits:
            c = open(os.path.join(ROOT, path)).read().count(old)
            if c != 1:
                print(f"ANCLA {name}: {c} apariciones en {path}")
                bad += 1
        if ident not in open(os.path.join(ROOT, test)).read():
            print(f"TEST {name}: {ident} no está en {test}")
            bad += 1
    print("check OK" if not bad else f"check: {bad} problemas")
    return bad


DIRS = "apps scripts infrastructure"


def main():
    args = sys.argv[1:]
    if "--check" in args:
        sys.exit(1 if check() else 0)
    if sh(f"git status --porcelain -- {DIRS}").stdout.strip():
        raise SystemExit("árbol con cambios sin commitear: commitea antes (el harness revierte)")
    if "--baseline" in args:
        fails = 0
        for test in sorted({t for _, _, t, _ in M}):
            results = run_file(test)
            failed = [r.get("fullName") for r in (results or []) if r.get("status") == "failed"]
            for ident in sorted({i for _, _, t, i in M if t == test}):
                mine = [r for r in (results or []) if ident in r.get("fullName", "")]
                ok = sum(r.get("status") == "passed" for r in mine)
                good = results is not None and ok >= 1 and not failed
                fails += not good
                print(f"{'BASE-OK' if good else 'BASE-FALLO'} {ident} verdes={ok} rojos_fichero={len(failed)}", flush=True)
        sys.exit(1 if fails else 0)
    sel = [m for m in M if not args or any(m[0].split()[0] == a for a in args)]
    alive = 0
    for name, edits, test, ident in sel:
        files = sorted({p for p, _, _ in edits})
        try:
            for path, old, new in edits:
                edit(path, old, new)
            res, det = judge(run_file(test), ident)
        finally:
            sh("git checkout -- " + " ".join(files))
        alive += res != "ROJO-OK"
        print(f"{res} {name} → {ident} ({det})", flush=True)
    if sh(f"git status --porcelain -- {DIRS}").stdout.strip():
        raise SystemExit("ÁRBOL SUCIO tras los mutantes")
    print(f"{len(sel) - alive}/{len(sel)} ROJO-OK; árbol limpio")
    sys.exit(1 if alive else 0)


if __name__ == "__main__":
    main()
