#!/usr/bin/env python3
"""ADM-6 · Calibración de los tests de copias, restauración desde la web y modo mantenimiento.

Cada mutante debe poner en ROJO el test que lo nombra (identificador ADM6_* / MIG031_* / WEB6_* en su título). En
SERIE, nunca en paralelo, y sobre un árbol COMMITEADO (cada mutante se revierte con `git checkout -- <ficheros>`).
Si PRODGUARD_SCRIPT apunta a la guardia de carga del entorno, espera a PRODGUARD_OK antes de cada ejecución.
Prioridad baja y 1 worker. VITEST_CMD permite fijar el ejecutable (por defecto `npx --no-install vitest`).

Uso:
  python3 scripts/adm6-mutants.py [M1 M2 ...]   ejecuta (todos o los indicados por su prefijo)
  python3 scripts/adm6-mutants.py --check       valida que cada ancla aparece EXACTAMENTE una vez
  python3 scripts/adm6-mutants.py --baseline    línea base: cada fichero sin rojos y ≥1 verde por identificador

Reglas (como adm4-mutants.py, H-REV354-6): se ejecuta el FICHERO entero (sin -t) y se lee el reporter JSON. MUTANTE:
el test nombrado en rojo Y (otro test del fichero en verde, o su fallo es una aserción); un rojo que delata entorno o
hook (beforeAll, PG, carga) es ROJO-ENTORNO y NO cuenta. Ningún test del identificador ejecutado = SIN-EJECUCIÓN
(fallo de calibración, rc != 0).
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T = "apps/api/src/adm6-backups.test.ts"
MT = "apps/api/src/db/migration-031.test.ts"
WT = "apps/tournament-worker/src/adm6-maintenance.test.ts"
ET = "infrastructure/tests/admin-executor.test.ts"
UT = "apps/web/tests/adm6-backups-page.test.tsx"
SVC = "apps/api/src/services/admin-backups.ts"
RT = "apps/api/src/routes/admin-backups.ts"
MW = "apps/api/src/middleware/maintenance.ts"
MIGS = "apps/api/src/db/migrations.ts"
Q = "apps/tournament-worker/src/queue.ts"
RUNNER = "apps/tournament-worker/src/battle-runner.ts"
JAN = "apps/replay-service/src/janitor.ts"
EX = "infrastructure/backup/admin-executor.sh"
PAGE = "apps/web/src/pages/admin/BackupsPage.tsx"
BANNER = "apps/web/src/MaintenanceBanner.tsx"
BM = "apps/bot-manager/src/build-worker.ts"
ORPH = "apps/tournament-worker/src/orphan-recovery.ts"
RES = "apps/tournament-worker/src/results.ts"
STR = "apps/api/src/routes/streaming.ts"

M = [
    # --- API
    ("M1 restauración viva sin reautenticación",
     [(RT, "    await reauth(req);\n    const { snapshot, phrase }", "    const { snapshot, phrase }")],
     T, "ADM6_API_REAUTH_401"),
    ("M2 restauración viva sin frase",
     [(RT, "    requirePhrase(body(req).confirmPhrase, phrase);\n", "")],
     T, "ADM6_API_FRASE_400"),
    ("M3 sin cerrojo de familia (dos operaciones de copias a la vez)",
     [(SVC, "  if (busy) {\n    throw conflict(\n      \"backup_busy\",", "  if (false) {\n    throw conflict(\n      \"backup_busy\",")],
     T, "ADM6_API_UN_TRABAJO"),
    ("M4 se encarga aunque el ejecutor no dé latido",
     [(SVC, "  if (!executorAlive(st, now)) {", "  if (false) {")],
     T, "ADM6_API_EJECUTOR_CAIDO"),
    ("M5 snapshot fuera de la lista del servidor",
     [(SVC, "  if (hits.length !== 1) {", "  if (false) {")],
     T, "ADM6_API_SNAPSHOT_LISTA"),
    ("M6 la restauración no liga el modo mantenimiento",
     [(SVC, "        reason: \"restore\",\n        operation_id: ins!.id,", "        reason: \"manual\",\n        operation_id: null,")],
     T, "ADM6_API_RESTAURAR"),
    ("M7 el middleware no bloquea escrituras en mantenimiento",
     [(MW, "        if (!m?.active) return next();", "        return next();")],
     T, "ADM6_API_MANTENIMIENTO_ESCRITURAS"),
    ("M8 en mantenimiento no se puede iniciar sesión (sin salida)",
     [(MW, "  { method: \"POST\", path: /^\\/auth\\/login$/ },\n", "")],
     T, "ADM6_API_MANTENIMIENTO_ESCRITURAS"),
    ("M9 la salida no distingue un ejecutor muerto (bloqueo para siempre)",
     [(SVC, "      if (liveIds.has(op.id)) {", "      if (op.status === \"running\") {")],
     T, "ADM6_API_SALIDA_MANTENIMIENTO"),
    ("M10 salir del mantenimiento sin reautenticación",
     [(RT, "    await reauth(req);\n    const b = body(req);", "    const b = body(req);")],
     T, "ADM6_API_SALIDA_MANTENIMIENTO"),
    ("M11 el resultado del ejecutor sale sin redactar",
     [(SVC, "          ? redactError(x)\n", "          ? x\n")],
     T, "ADM6_API_SIN_CREDENCIALES"),
    ("M12 cron: día del mes Y de la semana (no OR)",
     [(SVC, ": dom.has(t.getUTCDate()) || dow.has(t.getUTCDay());", ": dom.has(t.getUTCDate()) && dow.has(t.getUTCDay());")],
     T, "ADM6_API_CRON"),
    # --- stack
    ("M13 el worker reclama trabajos en mantenimiento",
     # V1 ADM-7 · la condición incluye la caducidad del mantenimiento manual (035).
     [(Q, "        AND NOT EXISTS (SELECT 1 FROM maintenance_state m WHERE m.active AND (m.expires_at IS NULL OR m.expires_at > now()))\n        -- W-11 · con la captura de bandera deshabilitada sus batallas esperan en la cola (ctf-gate.ts).", "        -- W-11 · con la captura de bandera deshabilitada sus batallas esperan en la cola (ctf-gate.ts).")],
     WT, "ADM6_WORKER_NO_RECLAMA"),
    ("M14 una batalla empieza en mantenimiento",
     [(RUNNER, "      AND NOT EXISTS (SELECT 1 FROM maintenance_state m WHERE m.active AND (m.expires_at IS NULL OR m.expires_at > now()))\n    RETURNING *", "    RETURNING *")],
     WT, "ADM6_WORKER_NO_EMPIEZA"),
    ("M15 el janitor pasa en mantenimiento",
     [(JAN, "      if (got.rows[0]?.ok && (await maintenanceActive(conn!))) {", "      if (false) {")],
     WT, "ADM6_JANITOR_PAUSA"),
    # --- migración
    # V1 ADM-7 · la 035 reescribe el CHECK de `kind` de la 031: el CHECK VIGENTE es el de la 035 (el de la 031 sólo
    # existe entre ambas), así que el mutante quita restore.live del de la 035.
    ("M16 el esquema vigente no admite restore.live",
     [(MIGS, "        CHECK (kind IN ('system.noop','backup.run','backup.verify','restore.rehearsal','restore.live','maintenance.reset_v1'));",
       "        CHECK (kind IN ('system.noop','backup.run','backup.verify','restore.rehearsal','maintenance.reset_v1'));")],
     MT, "MIG031_TIPOS"),
    ("M17 la 031 deja ligar una orden a un mantenimiento manual",
     [(MIGS, "        CHECK (active = (started_at IS NOT NULL)),\n        CHECK (operation_id IS NULL OR reason = 'restore')",
       "        CHECK (active = (started_at IS NOT NULL))")],
     MT, "MIG031_COHERENCIA"),
    # --- ejecutor
    ("M18 sin vuelta atrás a la copia previa",
     [(EX, "  if apply_db \"$pdump\" \"$id\" precopy \"$pre\" \"$pmax\" \"$(prog)\" && rollback_volumes \"$pstage\" && post_verify \"$pstage\" \"$pdump\" precopy; then",
       "  if false; then")],
     ET, "ADM6_EXEC_FALLO_A_MITAD"),
    ("M19 se restaura antes de tener la copia previa",
     [(EX, "  # COPIA PREVIA automática y VERIFICADA: sin ella no se toca nada.\n  run_backup",
       "  # COPIA PREVIA automática y VERIFICADA: sin ella no se toca nada.\n  apply_db \"$tdump\" \"$id\" target \"$sid\" 0 '{}'\n  run_backup")],
     ET, "ADM6_EXEC_SIN_COPIA_PREVIA"),
    ("M20 el ensayo escribe en la BD viva",
     [(EX, "  analyze_stage \"$STAGE\" \"$DUMP\"\n  rm -rf \"$dir\"",
       "  analyze_stage \"$STAGE\" \"$DUMP\"\n  echo '{}' > \"$EXEC_WORK_DIR/op.json\"; echo '[]' > \"$EXEC_WORK_DIR/audit.json\"; apply_db \"$DUMP\" \"$1\" target \"$sid\" 0 '{}'\n  rm -rf \"$dir\"")],
     ET, "ADM6_EXEC_ENSAYO_AISLADO"),
    ("M21 se restaura sin el mantenimiento ligado a la orden",
     [(EX, "  if ! maintenance_bound \"$id\"; then", "  if false; then")],
     ET, "ADM6_EXEC_MANTENIMIENTO_AJENO"),
    ("M22 sin cerrojo con el cron",
     [(EX, "  flock -E 75 -w \"$EXEC_LOCK_TIMEOUT\" 8 || lock_rc=$?", "  :")],
     ET, "ADM6_EXEC_CERROJO"),
    ("M23 la contraseña de la BD viaja en argv",
     [(EX, "pq() { psql -X -q -At -v ON_ERROR_STOP=1 ", "pq() { psql -X -q -At -v ON_ERROR_STOP=1 -v pgpw=\"$PGPASSWORD\" ")],
     ET, "ADM6_EXEC_SIN_CREDENCIALES"),
    ("M24 sólo se conserva la auditoría de la propia orden (se pierde el resto de lo posterior al snapshot)",
     [(EX, "    echo \" WHERE (e->>'id')::bigint > $5\"\n",
       "    echo \" WHERE (e->>'id')::bigint > $5 AND e->>'target' LIKE 'operation:%'\"\n")],
     ET, "ADM6_EXEC_AUDITORIA_CONSERVADA"),
    ("M25 no sale del mantenimiento al terminar bien",
     [(EX, "        finish_op \"$id\" \"done\" \"$r\"\n        release_maintenance \"$id\" \"$exitm\"", "        finish_op \"$id\" \"done\" \"$r\"")],
     ET, "ADM6_EXEC_RESTAURACION_VIVA"),
    ("M26 la lista publicada pierde las etiquetas",
     [(EX, "{id, shortId: .short_id, time, tags: (.tags // []), host: .hostname,", "{id, shortId: .short_id, time, tags: [], host: .hostname,")],
     ET, "ADM6_EXEC_BACKUP_RUN"),
    # --- revisión de #359 (REV359-F1..F7, P3a/P3c)
    ("M27 se acepta un snapshot de otra versión de esquema",
     [(EX, "  [ \"$MIG_COMPATIBLE\" = true ] || { fail_untouched validate \"las migraciones del snapshot no son las de esta versión\"; return; }\n", "")],
     ET, "ADM6_EXEC_OTRA_VERSION"),
    ("M28 la verificación posterior no compara con las migraciones de antes",
     [(EX, "  [ \"$lm\" = \"${LIVE_MIGS_BEFORE:-}\" ] || { log error \"verificación: las migraciones vivas ya no son las de esta versión\"; mism=$((mism + 1)); }\n", "")],
     ET, "ADM6_EXEC_POSTVERIFY_MIGRACIONES"),
    ("M29 el renovador del lease sobrevive al ejecutor",
     [(EX, "kill -0 \"$parent\" 2>/dev/null || exit 0; ", "")],
     ET, "ADM6_EXEC_LEASE_HUERFANO"),
    ("M30 el directorio de trabajo no se vacía tras cada orden",
     [(EX, "  clean_workdir\n  log info \"orden $id ($kind) terminada\"", "  log info \"orden $id ($kind) terminada\"")],
     ET, "ADM6_EXEC_SIN_RESTOS"),
    ("M31 la vuelta atrás no retira lo que trajo el snapshot fallido",
     [(EX, "&& rollback_volumes \"$pstage\" &&", "&& apply_volumes \"$pstage\" precopy &&")],
     ET, "ADM6_EXEC_FALLO_A_MITAD"),
    ("M32 la verificación de la vuelta atrás no busca restos del snapshot fallido",
     [(EX, "  [ \"$leftovers\" -eq 0 ] || vol_ok=false\n", ""),
      (EX, "    if [ \"$name\" != replays ]; then\n      diff", "    if false; then\n      diff")],
     ET, "ADM6_EXEC_VUELTA_ATRAS_HONESTA"),
    ("M33 quiesce sólo ve trabajos de los últimos 5 min",
     [(EX, "AND locked_at > now() - make_interval(secs => :stale))", "AND locked_at > now() - interval '5 minutes')")],
     ET, "ADM6_EXEC_QUIESCE_LARGO"),
    ("M34 se restaura sin comprobar la confirmación de un admin",
     [(EX, "  confirmed_by_admin \"$id\" || {", "  true || {")],
     ET, "ADM6_EXEC_SIN_CONFIRMACION"),
    ("M35 el bot-manager reclama builds en mantenimiento",
     # V1 ADM-7 · la condición incluye la caducidad del mantenimiento manual (035).
     [(BM, "        AND ${NOT_IN_MAINTENANCE}\n", "")],
     WT, "ADM6_BUILD_NO_RECLAMA"),
    ("M36 el barredor de huérfanos escribe en mantenimiento",
     [(ORPH, "  if (await maintenanceActive(db)) return report;\n", "")],
     WT, "ADM6_BARREDOR_PAUSA"),
    ("M37 el rescate de torneos escribe en mantenimiento",
     [(RES, "  if (!opts.tournamentId && (await maintenanceActive(db))) return [];\n", "")],
     WT, "ADM6_RESCATE_PAUSA"),
    ("M38 el reconciliador de emisiones actúa en mantenimiento",
     [(STR, "  if (await isMaintenanceActive(db)) return null;\n", "")],
     T, "ADM6_API_RECONCILIADOR_PAUSA"),
    ("M39 la retención programada borra en mantenimiento",
     [(STR, "  if (o.trigger === \"auto\" && (await isMaintenanceActive(db))) return { skipped: \"maintenance\" };\n", "")],
     T, "ADM6_API_RETENCION_PAUSA"),
    ("M40 tras morir el ejecutor sólo se puede reintentar abriendo antes las escrituras",
     [(SVC, "        if (linked && [\"awaiting_confirmation\", \"pending\", \"running\"].includes(linked.status)) {", "        if (true) {")],
     T, "ADM6_API_REINTENTO_EN_MANTENIMIENTO"),
    ("M41 la vuelta atrás pierde la auditoría del intento fallido",
     [(EX, "  pq -v from=\"$pmax\" -f - > \"$EXEC_WORK_DIR/audit.json\" <<'SQL' || log error", "  false && pq -v from=\"$pmax\" -f - > \"$EXEC_WORK_DIR/audit.json\" <<'SQL' || log error")],
     ET, "ADM6_EXEC_FALLO_A_MITAD"),
    # --- web
    ("W1 la restauración no pide reautenticación",
     [(PAGE, "        { reauth: true },\n      );\n      setRestoreOf(null);", "        {},\n      );\n      setRestoreOf(null);")],
     UT, "WEB6_RESTAURAR"),
    ("W2 botones activos con una operación en marcha",
     [(PAGE, "  const canOrder = data.executor.alive && !data.activeOperation && !busy;", "  const canOrder = data.executor.alive && !busy;")],
     UT, "WEB6_ORDENES"),
    ("W3 sin botón para salir del mantenimiento",
     [(PAGE, "        ) : m.active ? (", "        ) : false ? (")],
     UT, "WEB6_MANTENIMIENTO_SALIR"),
    ("W4 el aviso público no aparece",
     [(BANNER, "  if (!m?.active) return null;", "  if (m || !m) return null;")],
     UT, "WEB6_AVISO_PUBLICO"),
    ("W5 servicio caído sin explicar",
     [(PAGE, "  if (code === \"executor_unavailable\")", "  if (code === \"__nunca__\")")],
     UT, "WEB6_MENSAJES"),
    ("W6 el estado del servicio no se muestra",
     [(PAGE, "{data.executor.alive ? \"en marcha\" : \"sin respuesta\"}", "{\"sin respuesta\"}")],
     UT, "WEB6_ESTADO"),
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
