#!/usr/bin/env python3
"""ADM-8 · Calibración de los tests del panel «Estado y avisos», de la migración 033 y del latido del worker.

Cada mutante debe poner en ROJO el test que lo nombra (identificador ADM8_* / MIG033_* / HB_* / WEB8_* en el título
del test). En SERIE, nunca en paralelo, y sobre un árbol COMMITEADO (cada mutante se revierte al terminar con
`git checkout -- <ficheros>`). Si PRODGUARD_SCRIPT apunta a la guardia de carga del entorno, espera a PRODGUARD_OK
antes de cada ejecución. Prioridad baja y 1 worker. Mismo juez que scripts/adm4-mutants.py.

Uso:
  python3 scripts/adm8-mutants.py [N1 N2 ...]   ejecuta (todos o los indicados por su prefijo, p. ej. N3)
  python3 scripts/adm8-mutants.py --check       valida que cada ancla aparece EXACTAMENTE una vez
  python3 scripts/adm8-mutants.py --baseline    línea base de cada test: ≥1 en verde y 0 en rojo en su fichero

Reglas: se ejecuta el FICHERO entero (sin -t) y se lee el reporter JSON. (1) BASE: el fichero sin ningún rojo y ≥1
verde con el identificador. (2) MUTANTE: el test nombrado en rojo Y (otro test del mismo fichero en verde, o su fallo
es una aserción); un rojo cuyo mensaje delata entorno o hook (beforeAll, PG, carga) es ROJO-ENTORNO y NO cuenta;
ningún test con el identificador ejecutado es SIN-EJECUCIÓN y cuenta como fallo de calibración.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T = "apps/api/src/adm8-overview.test.ts"
MT = "apps/api/src/db/migration-033.test.ts"
HT = "apps/tournament-worker/src/adm8-heartbeat-wiring.test.ts"
WT = "apps/web/tests/adm8-status-page.test.tsx"
SVC = "apps/api/src/services/admin-overview.ts"
OAPI = "apps/api/openapi.yaml"
MIGS = "apps/api/src/db/migrations.ts"
HB = "apps/tournament-worker/src/service-heartbeat.ts"
MAIN = "apps/tournament-worker/src/main.ts"
PAGE = "apps/web/src/pages/admin/StatusPage.tsx"
NAV = "apps/web/src/admin-nav.tsx"
RT361 = "apps/replay-service/tests/r361-leaks.test.ts"
HEALTH = "apps/replay-service/src/health.ts"
JAN = "apps/replay-service/src/janitor.ts"
OWN = "apps/replay-service/src/janitor-owner.ts"
EXE = "infrastructure/backup/admin-executor.sh"
EXT = "infrastructure/tests/admin-executor.test.ts"

# (nombre, [(fichero, ancla, sustituto), ...], test, identificador del test que debe fallar)
M = [
    ("N1 el panel lo lee cualquier usuario",
     [(OAPI, "      operationId: getAdminOverview\n", "      operationId: getAdminOverview\n      x-min-role: user\n"),
      (OAPI, "        URLs internas, rutas de disco, nombres de host ni mensajes de error crudos (sólo códigos fijos).\n      x-min-role: admin\n",
       "        URLs internas, rutas de disco, nombres de host ni mensajes de error crudos (sólo códigos fijos).\n")],
     T, "ADM8_NO_ADMIN_403"),
    ("N2 se publica el owner del janitor (hostname y pid)",
     [(SVC, "      settingsReadable: janitor.value.settingsError === null,\n    };",
       "      settingsReadable: janitor.value.settingsError === null,\n      owner: last?.owner ?? null,\n    } as never;")],
     T, "ADM8_SIN_FUGAS"),
    ("N3 se reenvía el /status crudo del streamer (destino y error)",
     [(SVC, "    streamerView = { reachable: true, state: safeWord(streamerSt.value.body.state) };",
       "    streamerView = { reachable: true, state: streamerSt.value.body as never };")],
     T, "ADM8_SIN_FUGAS"),
    ("N4 needs_review sólo avisa con más de uno",
     [(SVC, "  if (queue.ok && queue.value.needsReview > 0) {", "  if (queue.ok && queue.value.needsReview > 1) {")],
     T, "ADM8_AVISO_NEEDS_REVIEW"),
    ("N5 una batalla con trabajo en cola cuenta como atascada",
     [(SVC, "   AND (j.id IS NULL OR j.status NOT IN ('queued', 'running'))`;", "`;")],
     T, "ADM8_AVISO_ATASCADAS"),
    ("N6 el lease vivo no protege de «atascada»",
     [(SVC, "   AND NOT (b.status = 'running' AND b.claimed_by IS NOT NULL AND b.lease_expires_at >= now())\n", "")],
     T, "ADM8_AVISO_LEASE"),
    ("N7 un latido viejo cuenta como vivo",
     [(SVC, "    const stale = age === null || age > WORKER_HEARTBEAT_STALE_S;", "    const stale = age === null;")],
     T, "ADM8_AVISO_WORKER"),
    ("N8 el umbral de cuota sube al 90 %",
     [(SVC, "export const QUOTA_WARN_RATIO = 0.8;", "export const QUOTA_WARN_RATIO = 0.9;")],
     T, "ADM8_AVISO_CUOTA"),
    ("N9 la papelera llena avisa aunque el janitor esté encendido",
     [(SVC, "      janitorView &&\n      !janitorView.enabled &&\n", "      janitorView &&\n")],
     T, "ADM8_AVISO_PAPELERA"),
    ("N10 el aviso de 2FA cuenta los admins CON 2FA",
     [(SVC, "count(DISTINCT u.id) FILTER (WHERE u.totp_secret IS NULL)::int AS without_2fa",
       "count(DISTINCT u.id) FILTER (WHERE u.totp_secret IS NOT NULL)::int AS without_2fa")],
     T, "ADM8_AVISO_2FA"),
    ("N11 una copia en fallo total no se marca como fallida",
     [(SVC, "    const failed = b.exitCode === 1;", "    const failed = b.exitCode === 2;")],
     T, "ADM8_AVISO_BACKUP"),
    ("N12 la sonda por defecto nunca lee el estado del ejecutor de copias",
     [(SVC, "  if (!reg.rows[0]?.t) return null;\n  const row = (await db(\"backup_executor_state\")",
       "  return null;\n  const row = (await db(\"backup_executor_state\")")],
     T, "ADM8_BACKUP_TABLA"),
    ("N13 la sonda del backup no está aislada (su error tumba el panel: 500)",
     [(SVC, "      backup: await dbBlock(t, (x) => o.backupFn(x)),",
       "      backup: { ok: true as const, value: await o.backupFn(t), reason: null },")],
     T, "ADM8_DEGRADADO_SERVICIOS"),
    ("N14 con la BD caída se siguen lanzando todas las consultas",
     [(SVC, "(dbOk ? dbPart.value!.blocks[k] : { ok: false, value: null, reason: \"database_down\" })",
       "(dbPart.value?.blocks[k] ?? { ok: false, value: null, reason: \"error\" })")],
     T, "ADM8_DEGRADADO_BD"),
    ("N15 lo no observable degrada el estado general",
     [(SVC, "(s.state === \"unknown\" && s.reason !== \"not_observable\" && s.reason !== \"not_reported\")", "s.state === \"unknown\"")],
     T, "ADM8_SANO"),
    # Lote C · el CHECK VIGENTE es el de la 036 (amplía el de la 033).
    ("N16 la tabla de latidos sin CHECK del servicio",
     [(MIGS, "        CHECK (service IN ('tournament-worker', 'bot-build-worker'));",
       "        CHECK (service IS NOT NULL);")],
     MT, "MIG033_CHECK"),
    ("N17 la 033 no se puede revertir por nombre",
     [(MIGS, "  // V1 ADM-8 · tabla propia (service_heartbeats). Con la 036 aplicada (que amplía su CHECK), antes hay que revertir la 036.\n  \"033_service_heartbeats\",\n", "")],
     MT, "MIG033_APLICADA"),
    ("N18 el latido no refresca la fila existente",
     [(HB, "           ON CONFLICT (service) DO UPDATE\n                 SET beat_at = now(), started_at = EXCLUDED.started_at, build_commit = EXCLUDED.build_commit`,",
       "           ON CONFLICT (service) DO NOTHING`,")],
     MT, "HB_UPSERT"),
    ("N19 el latido rechaza si la BD falla",
     [(HB, "      failing = true;\n      return false;", "      failing = true;\n      throw err;")],
     MT, "HB_NO_LANZA"),
    ("N20 main.ts no escribe el latido en la BD",
     [(MAIN, "  void dbBeat();\n", "")],
     HT, "HB_CABLEADO"),
    ("N21 los avisos no enlazan a la pantalla que los resuelve",
     [(PAGE, "<a href={a.href} data-testid={`alert-${a.id}-link`}>", "<a href=\"#/\" data-testid={`alert-${a.id}-link`}>")],
     WT, "WEB8_AVISOS"),
    ("N22 un servicio caído se pinta como correcto",
     [(PAGE, "  down: \"caído\",\n", "  down: \"correcto\",\n")],
     WT, "WEB8_DEGRADADO"),
    ("N23 el error (403) no se muestra",
     [(PAGE, "  if (error && !data) {\n    return (", "  if (false) {\n    return (")],
     WT, "WEB8_403"),
    ("N24 la entrada de navegación no declara la operación que consume",
     [(NAV, "    operations: [\"getAdminOverview\"],", "    operations: [\"getSystemStatus\"],")],
     WT, "WEB8_NAV"),
    # R361 P2-1 / P3
    ("N25 las consultas del panel sin plazo en la BD (esperan el cerrojo y retienen conexiones)",
     [(SVC, "      await t.raw(`SET LOCAL statement_timeout = ${msInt(o.statementTimeoutMs)}`);\n      await t.raw(`SET LOCAL lock_timeout = ${msInt(o.lockTimeoutMs)}`);\n", "")],
     T, "ADM8_POOL"),
    ("N26 sin cálculo compartido: cada panel simultáneo recalcula",
     [(SVC, "    if (!inflight) {\n      inflight = getAdminOverview(db, deps)", "    if (true) {\n      inflight = getAdminOverview(db, deps)")],
     T, "ADM8_UN_CALCULO"),
    ("N27 sin caché corta",
     [(SVC, "    if (cached && Date.now() - cached.at < cacheMs) return cached.value;\n", "")],
     T, "ADM8_UN_CALCULO"),
    ("N28 el latido se solapa con la escritura anterior",
     [(HB, "    if (inFlight) return \"skipped\";\n", "")],
     MT, "HB_SIN_SOLAPE"),
    ("N29 el latido sin statement_timeout",
     [(HB, "        await trx.raw(`SET LOCAL statement_timeout = ${HEARTBEAT_STATEMENT_TIMEOUT_MS}`);\n", "")],
     MT, "HB_TIMEOUT"),
    # R361 · fugas internas del replay-service
    ("N31 /healthz vuelve a publicar el directorio de datos",
     [(HEALTH, "  return {\n    status: \"ok\" as const,", "  return {\n    dir: \"/data/replays\",\n    status: \"ok\" as const,")],
     RT361, "R361_HEALTHZ_SIN_DIR"),
    ("N32 el owner del janitor vuelve a llevar el pid",
     [(JAN, "    this.owner = o.owner ?? newJanitorOwner();", "    this.owner = o.owner ?? `replay-service:${process.pid}`;")],
     RT361, "R361_OWNER_OPACO"),
    ("N33 las filas antiguas del janitor se publican tal cual",
     [(OWN, "  return OPAQUE_OWNER_RE.test(stored) ? stored : opaqueOwner(stored);", "  return stored;")],
     RT361, "R361_OWNER_OPACO"),
    # R361 · disco con la medida de ADM-5
    ("N34 el disco por debajo de la reserva no se marca",
     [(SVC, "            : fs.availableBytes < minFree\n", "            : false\n")],
     T, "ADM8_DISCO"),
    ("N35 la medida de disco fallida sale como correcta",
     [(SVC, "    services.push({\n      id: \"storage\",\n      label: \"Almacenamiento de replays\",\n      state: \"degraded\",",
       "    services.push({\n      id: \"storage\",\n      label: \"Almacenamiento de replays\",\n      state: \"ok\",")],
     T, "ADM8_DISCO_DEGRADADO"),
    ("N36 el aviso de cuota vuelve a enlazar a Ajustes",
     [(SVC, "          \"Al llenarla dejan de grabarse batallas: libera espacio (limpieza de replays) o amplía la cuota.\",\n        href: \"#/admin-replays\",",
       "          \"Al llenarla dejan de grabarse batallas: libera espacio (limpieza de replays) o amplía la cuota.\",\n        href: \"#/settings\",")],
     T, "ADM8_AVISO_CUOTA"),
    # R361 · el latido del worker es volátil en la verificación posterior de la restauración (ADM-6)
    ("N37 el ejecutor de copias cuenta el latido del worker al verificar la restauración",
     [(EXE, " replay_janitor_state knex_migrations_lock service_heartbeats \"", " replay_janitor_state knex_migrations_lock \"")],
     EXT, "ADM6_EXEC_LATIDO_VOLATIL"),
    ("N30 «nunca visto» vuelve a ser crítico",
     [(SVC, "        severity: beat.value.beatAt === null ? \"warning\" : \"critical\",", "        severity: \"critical\",")],
     T, "ADM8_AVISO_WORKER"),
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


ENV_FAIL_RE = re.compile(
    r"beforeAll|beforeEach|afterAll|afterEach|Hook timed out|ECONNRESET|getaddrinfo|"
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


def main():
    args = sys.argv[1:]
    if "--check" in args:
        sys.exit(1 if check() else 0)
    if sh("git status --porcelain -- apps scripts").stdout.strip():
        raise SystemExit("árbol con cambios sin commitear en apps/ o scripts/: commitea antes (el harness revierte)")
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
    if sh("git status --porcelain -- apps scripts").stdout.strip():
        raise SystemExit("ÁRBOL SUCIO tras los mutantes")
    print(f"{len(sel) - alive}/{len(sel)} ROJO-OK; árbol limpio")
    sys.exit(1 if alive else 0)


if __name__ == "__main__":
    main()
