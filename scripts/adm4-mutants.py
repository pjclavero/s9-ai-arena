#!/usr/bin/env python3
"""ADM-4 · Calibración de los tests de batallas y cola desde la web.

Cada mutante debe poner en ROJO el test que lo nombra (identificador ADM4_* / MIG029_* / WEB_* en el título del
test). En SERIE, nunca en paralelo, y sobre un árbol COMMITEADO (cada mutante se revierte al terminar con
`git checkout -- <ficheros>`). Si PRODGUARD_SCRIPT apunta a la guardia de carga del entorno, espera a PRODGUARD_OK
antes de cada ejecución. Prioridad baja y 1 worker.

Uso:
  python3 scripts/adm4-mutants.py [N1 N2 ...]   ejecuta (todos o los indicados por su prefijo, p. ej. N3)
  python3 scripts/adm4-mutants.py --check       valida que cada ancla aparece EXACTAMENTE una vez
  python3 scripts/adm4-mutants.py --baseline    línea base de cada test: ≥1 en verde y 0 en rojo

Reglas (H-REV354-6): se ejecuta el FICHERO entero (sin -t) y se lee el reporter JSON. (1) BASE: el fichero sin
ningún rojo y ≥1 verde con el identificador; se comprueba SIEMPRE antes de juzgar, y si falla el mutante no cuenta. (2) MUTANTE: el test nombrado en rojo Y (otro test del mismo fichero
en verde, o su fallo es una aserción); un rojo cuyo mensaje delata entorno o hook (beforeAll, PG, carga) es
ROJO-ENTORNO y NO cuenta.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T = "apps/tournament-worker/src/adm4-battles-queue.test.ts"
MT = "apps/api/src/db/migration-029.test.ts"
WT = "apps/web/tests/adm4-battle-queue-page.test.tsx"
SVC = "apps/api/src/services/admin-battle-queue.ts"
RT = "apps/api/src/routes/admin-battles.ts"
CTF = "apps/api/src/ctf-practice.ts"
BW = "apps/bot-manager/src/build-worker.ts"
BM = "apps/api/src/services/bot-manager.ts"
OAPI = "apps/api/openapi.yaml"
Q = "apps/tournament-worker/src/queue.ts"
MIGS = "apps/api/src/db/migrations.ts"
PAGE = "apps/web/src/pages/admin/BattleQueuePage.tsx"
RUNNER = "apps/tournament-worker/src/battle-runner.ts"
SCHED = "apps/tournament-worker/src/scheduler.ts"

# (nombre, [(fichero, ancla, sustituto), ...], test, identificador del test que debe fallar)
M = [
    ("N1 el final tardío del worker pisa la cancelación (sin testigo)",
     [(Q, "const n = await fenced(db(\"jobs\").where({ id: job.id }), fenceOf(job)).update({\n    status: parked",
       "const n = await fenced(db(\"jobs\").where({ id: job.id }), undefined).update({\n    status: parked")],
     T, "ADM4_CANCELAR_RUNNING"),
    ("N2 cancelar no termina el trabajo de la cola",
     [(SVC, "if (job && [\"queued\", \"running\", \"needs_review\"].includes(job.status)) {",
       "if (job && [\"__nunca__\"].includes(job.status)) {")],
     T, "ADM4_CANCELAR_EN_COLA"),
    ("N3 cancelar no libera la reserva (claimed_by se conserva)",
     [(SVC, ".update({ status: \"failed\", failure_kind: \"cancelled\", claimed_by: null, lease_expires_at: null });\n    if (n !== 1) throw conflict(\"battle_not_cancellable\"",
       ".update({ status: \"failed\", failure_kind: \"cancelled\", lease_expires_at: null });\n    if (n !== 1) throw conflict(\"battle_not_cancellable\"")],
     T, "ADM4_CANCELAR_RUNNING"),
    ("N4 cancelar dos veces da 409 (no idempotente)",
     [(SVC, "    if (b.status === \"failed\" && b.failure_kind === \"cancelled\") {\n      return",
       "    if (b.status === \"__nunca__\" && b.failure_kind === \"cancelled\") {\n      return")],
     T, "ADM4_CANCELAR_IDEMPOTENTE"),
    ("N5 cancelar sin reautenticación",
     [(RT, "    await reauth(req);\n    const id = idParam(req, \"battleId\");", "    const id = idParam(req, \"battleId\");")],
     T, "ADM4_REAUTH_401"),
    ("N6 reencolar sin frase",
     [(RT, "    requirePhrase(body(req).confirmPhrase, jobRequeuePhrase(id));\n", "")],
     T, "ADM4_FRASE_400"),
    ("N7 la cola la lee un moderador",
     [(OAPI, "      operationId: listAdminJobs\n", "      operationId: listAdminJobs\n      x-min-role: moderator\n"),
      (OAPI, "        `kind`, `tournamentId` y `battleId`. Paginación por cursor. Sin payload crudo y con `lastError` REDACTADO.\n      x-min-role: admin\n",
       "        `kind`, `tournamentId` y `battleId`. Paginación por cursor. Sin payload crudo y con `lastError` REDACTADO.\n")],
     T, "ADM4_NO_ADMIN_403"),
    ("N8 reencolar aunque la batalla esté en juego",
     [(SVC, "      if (liveLease(battle)) {\n        throw conflict(\"battle_busy\", \"La batalla se está ejecutando ahora mismo: no se reencola",
       "      if (false) {\n        throw conflict(\"battle_busy\", \"La batalla se está ejecutando ahora mismo: no se reencola")],
     T, "ADM4_REENCOLAR_OCUPADA"),
    ("N9 reencolar sin cerrojo de fila ni guarda de estado",
     [(SVC, "  const job = (await t(\"jobs\").where({ id: jobId }).forUpdate().first()) as JobRow | undefined;\n  if (!job) throw notFound();\n  if (job.status !== \"needs_review\") {",
       "  const job = (await t(\"jobs\").where({ id: jobId }).first()) as JobRow | undefined;\n  if (!job) throw notFound();\n  if (job.status !== \"needs_review\") {"),
      (SVC, "      .where({ id: job.id, status: \"needs_review\" })\n      .update({\n        status: \"queued\",",
       "      .where({ id: job.id })\n      .update({\n        status: \"queued\",")],
     T, "ADM4_REENCOLAR_CERROJO"),
    ("N10 reencolar no concede intentos nuevos",
     [(SVC, "    const newMax = job.attempts + base;", "    const newMax = job.max_attempts;")],
     T, "ADM4_REENCOLAR_CONTROLADO"),
    ("N11 reencolar sin límite de reencolados",
     [(SVC, "    if (requeues >= MAX_ADMIN_REQUEUES) {\n      throw conflict(", "    if (false) {\n      throw conflict(")],
     T, "ADM4_REENCOLAR_CONTROLADO"),
    ("N12 reencolar reabre un enfrentamiento cerrado",
     [(SVC, "      if (battle.tournament_id) await assertBattleReopenable(t, battle);\n", "")],
     T, "ADM4_REENCOLAR_NO_REABRE"),
    ("N13 reencolar una batalla cancelada",
     [(SVC, "      if (battle.failure_kind === \"cancelled\") {\n        throw conflict(\"battle_cancelled\"",
       "      if (battle.failure_kind === \"__nunca__\") {\n        throw conflict(\"battle_cancelled\"")],
     T, "ADM4_REENCOLAR_NO_REABRE"),
    ("N14 descartar deja la batalla abierta",
     [(SVC, "      if (battle.status === \"scheduled\" || battle.status === \"running\") {\n        const n = await t(\"battles\")\n          .where({ id: battle.id, status: battle.status })\n          .update({ status: \"failed\"",
       "      if (battle.status === \"__nunca__\") {\n        const n = await t(\"battles\")\n          .where({ id: battle.id, status: battle.status })\n          .update({ status: \"failed\"")],
     T, "ADM4_DESCARTAR"),
    ("N15 desatascar no pide el avance del torneo",
     [(SVC, "    await enqueueSettle(t, tournamentId, [...closed, ...a.failedOpen]);\n", "")],
     T, "ADM4_DESATASCAR_FINAL"),
    ("N16 desatascar cierra también las que esperan en cola",
     [(SVC, "    else if (job && (job.status === \"queued\" || job.status === \"running\")) cls = \"waiting\";\n", "")],
     T, "ADM4_DESATASCAR_NO_TOCA_VIVAS"),
    ("N17 desatascar cierra también las que están en juego",
     [(SVC, "    if (liveLease(b)) cls = \"live\";\n    else if", "    if (false) cls = \"live\";\n    else if")],
     T, "ADM4_DESATASCAR_NO_TOCA_VIVAS"),
    ("N18 last_error sin redactar",
     [(SVC, "  let s = String(raw);\n", "  return String(raw);\n  let s = String(raw);\n")],
     T, "ADM4_SIN_SECRETOS"),
    ("N19 la auditoría copia el last_error crudo",
     [(SVC, "        adminRequeues: requeues + 1,\n        lastErrorCode: errorCodeOf(job.last_error),",
       "        adminRequeues: requeues + 1,\n        lastError: job.last_error,\n        lastErrorCode: errorCodeOf(job.last_error),")],
     T, "ADM4_SIN_SECRETOS"),
    ("N20 la cancelación se audita sin actor",
     [(SVC, "      actorId: ctx.actorId,\n      action: \"admin.battle.cancelled\",", "      actorId: null,\n      action: \"admin.battle.cancelled\",")],
     T, "ADM4_UN_ADMIN_TODO"),
    ("N21 la 029 no admite cancelled",
     [(MIGS, "        CHECK (failure_kind IN ('none','bot_timeout','bot_crash','infrastructure','cancelled'));\n      CREATE INDEX jobs_status_created_idx",
       "        CHECK (failure_kind IN ('none','bot_timeout','bot_crash','infrastructure'));\n      CREATE INDEX jobs_status_created_idx")],
     MT, "MIG029_CANCELLED_ADMITIDO"),
    ("N22 el down de la 029 no reclasifica las canceladas",
     [(MIGS, "      UPDATE battles SET failure_kind = 'infrastructure' WHERE failure_kind = 'cancelled';\n", "")],
     MT, "MIG029_VUELTA_ATRAS"),
    ("N23 la cola no pasa el error de la confirmación a ConfirmDestructive",
     [(PAGE, "          error={confirmError}\n", "")],
     WT, "WEB_TOTP_REUSADO"),
    ("N24 la web cancela sin marcar reautenticación",
     [(PAGE, "          `/admin/battles/${a.battleId}/cancel`,\n          body,\n          { reauth: true },",
       "          `/admin/battles/${a.battleId}/cancel`,\n          body,\n          {},")],
     WT, "WEB_CANCELAR"),
    ("N25 la web muestra reencolar aunque el servidor no lo permita",
     [(PAGE, "                  {j.status === \"needs_review\" && (j.actions.requeue || j.blockedBy?.requeue) && (", "                  {true && (")],
     WT, "WEB_SIN_ACCIONES"),
    ("N26 la web inventa la frase de desatasco",
     [(PAGE, "                  phrase: report.confirmPhrase,", "                  phrase: `DESATASCAR ${report.tournament.id}`,")],
     WT, "WEB_DESATASCAR"),
    # ---- revisión #354 (H-REV354-1..5)
    ("N27 claves sensibles sólo por palabra entera (sin PGPASSWORD, db_password como fragmento)",
     [(SVC, "  if (SENSITIVE_KEY_SUBSTRINGS.some((s) => joined.includes(s))) return true;",
       "  if (SENSITIVE_KEY_SUBSTRINGS.some((s) => words.includes(s))) return true;")],
     T, "ADM4_REDACCION_LISTA"),
    ("N28 sin redacción de rutas con esquema (file:///, unix:///)",
     [(SVC, "  s = s.replace(/\\b([a-z][a-z0-9+.-]*):\\/\\/\\/[^\\s\"'<>)]*/gi, \"$1://[ruta]\");\n", "")],
     T, "ADM4_REDACCION_LISTA"),
    ("N29 sin redacción de JWT",
     [(SVC, "  s = s.replace(/\\beyJ[A-Za-z0-9_-]*\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]*/g, \"[jwt]\");\n", "")],
     T, "ADM4_REDACCION_LISTA"),
    ("N30 sin redacción de nombres con dos o más puntos",
     [(SVC, "    if (labels.some((l) => /[a-z][A-Z]/.test(l))) return m;\n    return \"[host]\";",
       "    if (labels.some((l) => /[a-z][A-Z]/.test(l))) return m;\n    return m;")],
     T, "ADM4_REDACCION_LISTA"),
    ("N31 el cierre tardío del aparcado ignora un reencolado",
     [(RUNNER, "      if (cur && (cur.status !== \"needs_review\" || cur.attempts !== job.attempts)) return;\n", "")],
     T, "ADM4_REENCOLAR_TRAS_APARCAR"),
    ("N32 la renovación del lock no mira attempts",
     [(RUNNER, "        if (typeof job.attempts === \"number\") q.where({ attempts: job.attempts });\n", "")],
     T, "ADM4_RENOVAR_TESTIGO"),
    ("N33 el informe del dry-run se escribe sin testigo",
     [(SCHED, "      if (fence) q.where({ status: \"running\", locked_by: fence.lockedBy, attempts: fence.attempts });\n", "")],
     T, "ADM4_DRYRUN_TESTIGO"),
    ("N34 la fila no ofrece diagnosticar su torneo",
     [(PAGE, "                  {b.tournament && (", "                  {false && b.tournament && (")],
     WT, "WEB_DIAGNOSTICAR_FILA"),
    # ---- revisión delta #354 (H-REV354-D1/D2) y #351
    ("N35 Authorization sólo tapa la primera palabra (sin la regla de cabecera)",
     [(SVC, '  s = s.replace(/\\b((?:proxy-)?authorization)(\\s*[:=]\\s*)[^\\r\\n,;]*/gi, "$1$2***");\n', "")],
     T, "ADM4_REDACCION_D1"),
    ("N36 sin claves en otros idiomas (senha)",
     [(SVC, '  "senha",\n', "")],
     T, "ADM4_REDACCION_D1"),
    ("N37 sin abreviaturas pass/pw/key",
     [(SVC, 'export const SENSITIVE_KEY_WORDS = ["pwd", "pw", "pass", "token", "auth", "key", "session", "clave"] as const;',
       'export const SENSITIVE_KEY_WORDS = ["pwd", "token", "auth", "session", "clave"] as const;')],
     T, "ADM4_REDACCION_D1"),
    ("N38 sin base64url con guion",
     [(SVC, "  s = s.replace(/(?<![\\w-])[A-Za-z0-9_-]{40,}(?![\\w-])/g, (m: string) =>", "  s = s.replace(/(?!)/g, (m: string) =>")],
     T, "ADM4_REDACCION_D1"),
    ("N39 el valor JSON entre comillas no admite comilla escapada",
     [(SVC, '(\\s*[=:]\\s*)(?!\\/\\/)("(?:[^"\\\\]|\\\\.)*"|', '(\\s*[=:]\\s*)(?!\\/\\/)("[^"]*"|')],
     T, "ADM4_REDACCION_D1"),
    ("N40 los ficheros con varios puntos se toman por host",
     [(SVC, "    if (FILE_EXTENSIONS.has(labels[labels.length - 1]!.toLowerCase())) return m;\n", "")],
     T, "ADM4_REDACCION_LEGIT"),
    ("N41 las rutas de propiedad (camelCase) se toman por host",
     [(SVC, "    if (labels.some((l) => /[a-z][A-Z]/.test(l))) return m;\n", "")],
     T, "ADM4_REDACCION_LEGIT"),
    ("N42 auth/token por fragmento (se come Unauthorized:, author:, tokenizer:)",
     [(SVC, "  return words.some((w) => (SENSITIVE_KEY_WORDS as readonly string[]).includes(w));",
       "  return (SENSITIVE_KEY_WORDS as readonly string[]).some((w) => joined.includes(w));")],
     T, "ADM4_REDACCION_LEGIT"),
    ("N43 la cola usa su propio texto de código usado (no el de errors.ts)",
     [(PAGE, "  if (isTotpReusedError(err)) return TOTP_REUSED_MESSAGE;",
       '  if (isTotpReusedError(err)) return "Ese código ya se ha usado.";')],
     WT, "WEB_MENSAJES"),
    ("N44 reencolar no comprueba el modo deshabilitado",
     [(SVC, "      if (modeDisabled !== null) throw conflict(", "      if (false) throw conflict(")],
     T, "COLA_CTF_DESHABILITADO"),
    ("N45 la vista ofrece reencolar un modo deshabilitado",
     [(SVC, "    else if (modeDisabled !== null) requeue =", "    else if (false) requeue =")],
     T, "COLA_CTF_DESHABILITADO"),
    ("N46 el bloqueo ignora el interruptor de CTF",
     [(CTF, "return ctfPracticeEnabledFromEnv(env) ? [] :", "return false ? [] :")],
     T, "COLA_CTF_HABILITADO"),
    ("N47 el bloqueo alcanza a otros modos",
     [(CTF, ".find((m) => m.mode === mode)", ".find(() => mode !== \"deathmatch\")")],
     T, "COLA_OTROS_MODOS"),
    ("N48 bot_build no se puede descartar",
     [(SVC, "readonly string[] = ALL_JOB_KINDS;", "readonly string[] = WORKER_JOB_KINDS;")],
     T, "BUILD_DESCARTAR"),
    ("N49 bot_build se puede reencolar",
     [(SVC, "action === \"discard\" ? DISCARDABLE_JOB_KINDS : WORKER_JOB_KINDS;", "ALL_JOB_KINDS;")],
     T, "BUILD_DESCARTAR"),
    ("N50 descartar no libera la versión atascada",
     [(SVC, "    if (open.length === 1) {", "    if (false) {")],
     T, "BUILD_CORTE"),
    ("N51 descartar rechaza la versión aunque ya se haya reenviado",
     [(SVC, "    if (open.length === 1) {", "    if (true) {")],
     T, "BUILD_REENVIADA"),
    ("N52 descartar sin cerrojo de fila ni guarda de estado",
     [(SVC, "  const job = (await t(\"jobs\").where({ id: jobId }).forUpdate().first()) as JobRow | undefined;\n  if (!job) throw notFound();\n  if (job.status !== \"needs_review\") {",
       "  const job = (await t(\"jobs\").where({ id: jobId }).first()) as JobRow | undefined;\n  await new Promise((r) => setTimeout(r, 300));\n  if (!job) throw notFound();\n  if (job.status !== \"needs_review\") {")],
     T, "BUILD_DOBLE"),
    ("N53 la fila del trabajo no dice el modo de su batalla",
     [(PAGE, "{j.battleMode && <small", "{false && <small")],
     WT, "WEB_MODO_DESHABILITADO"),
    ("N54 la confirmación de un bot_build no explica qué pasa con la versión",
     [(PAGE, "if (a.jobKind === \"bot_build\") {", "if (a.jobKind === \"__nunca__\") {")],
     WT, "WEB_BUILD_SOLO_DESCARTAR"),
    ("N55 el final del bot_build no comprueba la titularidad",
     [(BW, "where({ id: job.id, status: \"running\", locked_by: job.locked_by, attempts: job.attempts })", "where({ id: job.id })")],
     T, "BUILD_LENTO"),
    ("N56 un resultado tardío reabre un build cerrado",
     [(BM, "      .whereIn(\"status\", [\"queued\", \"running\"])\n", "")],
     T, "BUILD_LENTO"),
    ("N57 aparcar pisa un build ya validado",
     [(BW, "    .whereIn(\"status\", [\"queued\", \"running\"])\n", "")],
     T, "BUILD_CERRADO"),
    ("N58 aparcar el trabajo y cerrar el build no van en la misma transacción",
     [(BW, "await release(trx);", "await release(db);")],
     T, "BUILD_ATOMICO"),
    ("N59 un cierre imposible deja el trabajo reclamándose sin fin",
     [(BW, "    status = (await finishJob(db, job, parked(\"(build sin cerrar) \"))) === \"lost\" ? null : \"needs_review\";", "    return null;")],
     T, "BUILD_SIN_CIERRE"),
    ("N60 un cierre imposible se propaga y mata el proceso",
     [(BW, "    if (!exhausted || closeError instanceof", "    if (true || closeError instanceof")],
     T, "BUILD_SIN_CIERRE"),
]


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


# H-REV354-6 · señales de que el rojo NO viene de la aserción del test sino del entorno o de un hook.
ENV_FAIL_RE = re.compile(
    r"beforeAll|beforeEach|afterAll|afterEach|Hook timed out|ECONNREFUSED|ECONNRESET|getaddrinfo|"
    r"Failed to load|Cannot find module|Transform failed|SyntaxError|embedded-postgres|Test timed out",
)
ASSERT_RE = re.compile(r"AssertionError|expected .* to |Expected|toBe|toEqual|toContain|toMatch|toHaveLength")


def run_file(test):
    """Ejecuta el FICHERO completo (sin -t) y devuelve sus assertionResults del reporter JSON (o None)."""
    wait_prodguard()
    fd, out = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    try:
        sh(f"timeout 1200 nice -n 19 ionice -c3 npx --no-install vitest run --maxWorkers=1 {test} "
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
    """(veredicto, detalle). ROJO legítimo: el test nombrado falla Y (otro test del fichero pasa, o su fallo es una
    aserción); nunca si el mensaje delata entorno/hook. Así un fallo de beforeAll o de PG no cuenta como ROJO-OK."""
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
        # H-REV354-D3 · ningún test con el identificador se ejecutó: NO demuestra nada. Cuenta como fallo de
        # calibración (igual que un vivo: la pasada sale con rc != 0), nunca como neutro.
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


def main():
    args = sys.argv[1:]
    if "--check" in args:
        sys.exit(1 if check() else 0)
    if sh("git status --porcelain -- apps scripts").stdout.strip():
        raise SystemExit("árbol con cambios sin commitear en apps/ o scripts/: commitea antes (el harness revierte)")
    if "--baseline" in args:
        fails = 0
        files = sorted({t for _, _, t, _ in M})
        for test in files:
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
    # Base en verde ANTES de juzgar: sobre un test ya rojo cualquier mutante parecería ROJO-OK.
    base = {test: run_file(test) for test in sorted({m[2] for m in sel})}
    for name, edits, test, ident in sel:
        red = [r.get("fullName") for r in (base[test] or []) if r.get("status") == "failed"]
        green = any(ident in r.get("fullName", "") and r.get("status") == "passed" for r in (base[test] or []))
        if red or not green:
            alive += 1
            print(f"BASE-FALLO {name} → {ident} (rojos en la base: {red})", flush=True)
            continue
        files = sorted({p for p, _, _ in edits})
        try:
            for path, old, new in edits:
                edit(path, old, new)
            res, det = judge(run_file(test), ident)
        finally:
            sh("git checkout -- " + " ".join(files))
        alive += res != "ROJO-OK"
        print(f"{res} {name} → {ident} ({det})", flush=True)
    if sh("git status --porcelain -- apps scripts").stdout.strip():
        raise SystemExit("ÁRBOL SUCIO tras los mutantes")
    print(f"{len(sel) - alive}/{len(sel)} ROJO-OK; árbol limpio")
    sys.exit(1 if alive else 0)


if __name__ == "__main__":
    main()
