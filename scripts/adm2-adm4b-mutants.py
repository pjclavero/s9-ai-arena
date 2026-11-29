#!/usr/bin/env python3
"""ADM-2 + ADM-4b · Calibración de los tests del worker en caliente y del torneo sin calendario.

Mismo harness que `scripts/adm4-mutants.py` (H-REV354-6 y D3): cada mutante debe poner en ROJO el test que lo nombra
(identificador ADM2_* / ADM4B_* / WEB_* en el título), en SERIE y sobre un árbol COMMITEADO (se revierte con
`git checkout -- <ficheros>`). Si PRODGUARD_SCRIPT apunta a la guardia de carga, espera a PRODGUARD_OK antes de cada
ejecución. Prioridad baja y 1 worker. Se ejecuta el FICHERO entero y se lee el reporter JSON; un rojo de entorno o
de hook no cuenta; «SIN-EJECUCIÓN» es un fallo de calibración.

Uso:
  python3 scripts/adm2-adm4b-mutants.py [A1 B2 ...]   ejecuta (todos o los indicados por su prefijo)
  python3 scripts/adm2-adm4b-mutants.py --check       valida que cada ancla aparece EXACTAMENTE una vez
  python3 scripts/adm2-adm4b-mutants.py --baseline    línea base de cada fichero: ≥1 verde por identificador y 0 rojos
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T2 = "apps/tournament-worker/src/adm2-worker-limits.test.ts"
TE = "apps/tournament-worker/src/adm2-executor-limits.test.ts"
T4 = "apps/tournament-worker/src/adm4b-schedule.test.ts"
WT = "apps/web/tests/adm2-adm4b-pages.test.tsx"
W = "apps/tournament-worker/src/worker.ts"
WL = "apps/tournament-worker/src/worker-limits.ts"
WS = "packages/system-settings/worker-settings.ts"
SS = "apps/api/src/settings/system-settings.ts"
CA = "apps/tournament-worker/src/container-agents.ts"
ER = "apps/tournament-worker/src/errors.ts"
MAIN = "apps/tournament-worker/src/main.ts"
SCHED = "apps/tournament-worker/src/scheduler.ts"
SVC = "apps/api/src/services/admin-battle-queue.ts"
RT = "apps/api/src/routes/admin-battles.ts"
OAPI = "apps/api/openapi.yaml"
PAGE = "apps/web/src/pages/admin/BattleQueuePage.tsx"
SPAGE = "apps/web/src/pages/admin/SettingsPage.tsx"

# (nombre, [(fichero, ancla, sustituto), ...], test, identificador del test que debe fallar)
M = [
    ("A1 la concurrencia sólo se lee al arrancar (sin reconciliación periódica)",
     [(W, "this.reconcileTimer = setInterval(() => this.reconcile(), this.config.reconcileMs ?? 1000);",
       "this.reconcileTimer = setInterval(() => undefined, this.config.reconcileMs ?? 1000);")],
     T2, "ADM2_CONCURRENCIA_CALIENTE"),
    ("A2 bajar la concurrencia no se respeta (los huecos sobrantes no salen)",
     [(W, "while (this.running && index < this.targetConcurrency()) {", "while (this.running) {")],
     T2, "ADM2_CONCURRENCIA_CALIENTE"),
    ("A3 WorkerLimits ignora el valor guardado en la BD",
     [(WL, "e.source === \"database\" ? Number(e.value)", "e.source === \"__nunca__\" ? Number(e.value)")],
     T2, "ADM2_CONCURRENCIA_CALIENTE"),
    ("A4 rango de concurrencia ampliado a 16",
     [(WS, "    max: 2,\n    default: 1,", "    max: 16,\n    default: 1,")],
     T2, "ADM2_FUERA_DE_RANGO_400"),
    ("A5 factor del tope de tiempo admite 1",
     [(WS, "    min: 1.1,", "    min: 1,")],
     T2, "ADM2_FUERA_DE_RANGO_400"),
    ("A6 sin presupuesto de memoria de bots",
     [(WS, "  if (mem > WORKER_BOT_MEMORY_BUDGET_MIB) {", "  if (false) {")],
     T2, "ADM2_CRUZADA_400"),
    ("A16 sin presupuesto de CPU de bots (H-REV356-1)",
     [(WS, "  if (cpu > WORKER_BOT_CPU_BUDGET) {", "  if (false) {")],
     T2, "ADM2_CRUZADA_400"),
    ("A17 las reglas cruzadas no aplican al PATCH (no se llama a workerCrossErrors)",
     [(SS, "          const errs = workerCrossErrors({", "          const errs = ([] as string[]) || workerCrossErrors({")],
     T2, "ADM2_CRUZADA_400"),
    ("A18 sin fila, la regla usa 1 en vez de la concurrencia del entorno (H-REV356-3)",
     [(SS, "        const concurrency = effectiveWorkerConcurrency(",
       "        const concurrency = ((x: number | undefined, _e?: unknown) => x ?? 1)(")],
     T2, "ADM2_CRUZADA_ENTORNO"),
    ("A19 el techo TOURNAMENT_WORKER_CONCURRENCY_MAX no recorta la concurrencia efectiva de la API",
     [(WS, "  return ceil !== null ? Math.min(n, ceil) : n;", "  return n;")],
     T2, "ADM2_CRUZADA_ENTORNO"),
    ("A7 la concurrencia deja de ser crítica (sin reautenticación)",
     [(WS, "    apply: \"hot\",\n    sensitive: true,\n    description:\n      \"Batallas simultáneas",
       "    apply: \"hot\",\n    description:\n      \"Batallas simultáneas")],
     T2, "ADM2_SENSIBLE_401"),
    ("A8 una clave del worker exige reiniciar (consola)",
     [(WS, "    apply: \"hot\",\n    description:\n      \"Fallos de ALMACENAMIENTO",
       "    apply: \"restart\",\n    description:\n      \"Fallos de ALMACENAMIENTO")],
     T2, "ADM2_SIN_RESTART"),
    ("A9 main.ts no cablea WorkerLimits en el worker",
     [(MAIN, "  ...workerLimitOptions(workerLimits),\n", "")],
     T2, "ADM2_MAIN_CABLEA"),
    ("A10 el worker no pasa los topes de reintento al fallo de infraestructura",
     [(W, "          retryOverrides: this.retryOverrides(),\n", "")],
     T2, "ADM2_REINTENTOS_CALIENTE"),
    ("A11 retryPolicyFor ignora los topes configurados",
     [(ER, "if (RETRY_POLICY[code] && typeof o === \"number\"", "if (false && typeof o === \"number\"")],
     T2, "ADM2_REINTENTOS_CALIENTE"),
    ("A12 el techo duro del entorno no acota la concurrencia",
     [(WL, "return Math.max(1, Math.min(n, ceil));", "return Math.max(1, n);")],
     T2, "ADM2_LIMITES_DE_BATALLA"),
    ("A13 fail-closed usa la concurrencia de arranque en vez de 1",
     [(WL, ": e.source === \"fail_closed\" ? 1 : opts.startupConcurrency;", ": opts.startupConcurrency;")],
     T2, "ADM2_LIMITES_DE_BATALLA"),
    ("A14 los límites de bots son siempre los de código",
     [(CA, "const botLimits = typeof opts.limits === \"function\" ? opts.limits() : (opts.limits ?? DEFAULT_LIMITS);",
       "const botLimits = DEFAULT_LIMITS;")],
     TE, "ADM2_LIMITES_BOT_POR_BATALLA"),
    ("A15 el factor del tope de tiempo es siempre el de código",
     [(CA, "typeof opts.guardFactor === \"function\" ? opts.guardFactor() : (opts.guardFactor ?? BATTLE_GUARD_FACTOR);",
       "BATTLE_GUARD_FACTOR;")],
     TE, "ADM2_FACTOR_TOPE_TIEMPO"),
    ("B1 la generación del calendario no es atómica (sin transacción)",
     [(SCHED, "  await db.transaction(async (trx) => {\n    const locked", "  await (async (trx: Knex) => {\n    const locked"),
      (SCHED, "    await persistSchedule(trx, t, tournamentId, frozenCatalog);\n  });",
       "    await persistSchedule(trx, t, tournamentId, frozenCatalog);\n  })(db);")],
     T4, "ADM4B_FALLO_ATOMICO"),
    ("B2 la generación no bloquea la fila del torneo",
     [(SCHED, ".forNoKeyUpdate().first(\"state\")) as", ".first(\"state\")) as")],
     T4, "ADM4B_GENERACION_CONCURRENTE"),
    ("B10 la generación vuelve a FOR UPDATE (bloquea las claves foráneas, H-REV356-2)",
     [(SCHED, ".forNoKeyUpdate().first(\"state\")) as", ".forUpdate().first(\"state\")) as")],
     T4, "ADM4B_CERROJO_MINIMO"),
    ("B11 un torneo cerrado sin trabajo de generación no se considera atascado",
     [(SVC, "const scheduleStuck = (s: ScheduleState) => !s.job ||", "const scheduleStuck = (s: ScheduleState) => (false && !s.job) ||")],
     T4, "ADM4B_SIN_TRABAJO"),
    ("B3 un reintento con la generación ya en cola vuelve a encolar",
     [(SVC, "  if (s.job && (s.job.status === \"queued\" || s.job.status === \"running\")) {", "  if (false) {"),
      (SVC, "        .whereIn(\"status\", [\"needs_review\", \"failed\"])\n        .update({\n          status: \"queued\",",
       "        .update({\n          status: \"queued\",")],
     T4, "ADM4B_REINTENTAR_SIN_DUPLICAR"),
    ("B4 se reintenta sobre un calendario parcial",
     [(SVC, "  if (s.matches > 0 || s.battles > 0) {", "  if (false) {")],
     T4, "ADM4B_PARCIAL_NO_SE_REINTENTA"),
    ("B5 se cancela un torneo cuya generación sigue en cola",
     [(SVC, "    if (!scheduleStuck(s)) {\n      throw conflict(", "    if (false) {\n      throw conflict(")],
     T4, "ADM4B_CANCELAR_NO_ATASCADO"),
    ("B6 cancelar deja el trabajo del calendario en revisión",
     [(SVC, "    if (s.job?.status === \"needs_review\") {\n      await t(\"jobs\")", "    if (false) {\n      await t(\"jobs\")")],
     T4, "ADM4B_CANCELAR_ATASCADO"),
    ("B7 cancelar el torneo sin reautenticación",
     [(RT, "    await reauth(req);\n    const id = idParam(req, \"tournamentId\");\n    requirePhrase(body(req).confirmPhrase, tournamentCancelPhrase(id));",
       "    const id = idParam(req, \"tournamentId\");\n    requirePhrase(body(req).confirmPhrase, tournamentCancelPhrase(id));")],
     T4, "ADM4B_REAUTH_Y_FRASE"),
    ("B8 reintentar el calendario sin frase",
     [(RT, "    requirePhrase(body(req).confirmPhrase, scheduleRetryPhrase(id));\n", "")],
     T4, "ADM4B_REAUTH_Y_FRASE"),
    ("B9 un moderador cancela torneos desde la cola",
     [(OAPI, "        Auditado (`tournament.cancelled`, `via: admin_queue`).\n      x-min-role: admin\n",
       "        Auditado (`tournament.cancelled`, `via: admin_queue`).\n      x-min-role: moderator\n")],
     T4, "ADM4B_NO_ADMIN_403"),
    ("C1 sin botón «Torneo sin calendario» en la fila",
     [(PAGE, "{j.kind === \"generate_schedule\" && j.tournamentId && j.status !== \"done\" && (", "{false && (")],
     WT, "WEB_CALENDARIO_REINTENTAR"),
    ("C2 el botón aparece aunque el calendario ya se generó",
     [(PAGE, "&& j.status !== \"done\" && (", "&& (")],
     WT, "WEB_CALENDARIO_SOLO_SIN_TERMINAR"),
    ("C3 «Reintentar calendario» aunque el servidor no lo permita",
     [(PAGE, "{report.schedule.actions.retry && (", "{true && (")],
     WT, "WEB_CALENDARIO_CANCELAR"),
    ("C4 la frase de cancelar la fija el cliente",
     [(PAGE, "phrase: report.schedule!.confirmPhrases.cancel,", "phrase: \"CANCELAR TORNEO\",")],
     WT, "WEB_CALENDARIO_CANCELAR"),
    ("C5 el motivo de la reautenticación del worker es el de replays",
     [(SPAGE, "if (key.startsWith(\"worker.\")) return \"puede saturar", "if (false) return \"puede saturar")],
     WT, "WEB_AJUSTES_WORKER"),
    ("C6 las claves del worker sin sección propia",
     [(SPAGE, "if (key.startsWith(\"worker.\")) return \"Servicio de batallas", "if (false) return \"Servicio de batallas")],
     WT, "WEB_AJUSTES_WORKER"),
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
    if sh("git status --porcelain -- apps scripts packages").stdout.strip():
        raise SystemExit("árbol con cambios sin commitear en apps/, scripts/ o packages/: commitea antes (el harness revierte)")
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
    if sh("git status --porcelain -- apps scripts packages").stdout.strip():
        raise SystemExit("ÁRBOL SUCIO tras los mutantes")
    print(f"{len(sel) - alive}/{len(sel)} ROJO-OK; árbol limpio")
    sys.exit(1 if alive else 0)


if __name__ == "__main__":
    main()
