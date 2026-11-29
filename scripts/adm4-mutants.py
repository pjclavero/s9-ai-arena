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

Reglas: (1) BASE ≥1 test en verde con el árbol sin tocar (un filtro que no casa da «verde vacío» y es un fallo de
calibración); (2) MUTANTE ≥1 test en ROJO cuyo título contiene el identificador. Los resultados se leen del
reporter JSON de vitest (no del texto), y el filtro `-t` es el identificador literal, sin metacaracteres.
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
OAPI = "apps/api/openapi.yaml"
Q = "apps/tournament-worker/src/queue.ts"
MIGS = "apps/api/src/db/migrations.ts"
PAGE = "apps/web/src/pages/admin/BattleQueuePage.tsx"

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
    ("N23 la web no explica totp_code_reused",
     [(PAGE, "  if (e?.body?.error === \"totp_code_reused\") {", "  if (e?.body?.error === \"__nunca__\") {")],
     WT, "WEB_TOTP_REUSADO"),
    ("N24 la web cancela sin marcar reautenticación",
     [(PAGE, "          `/admin/battles/${a.battleId}/cancel`,\n          body,\n          { reauth: true },",
       "          `/admin/battles/${a.battleId}/cancel`,\n          body,\n          {},")],
     WT, "WEB_CANCELAR"),
    ("N25 la web muestra reencolar aunque el servidor no lo permita",
     [(PAGE, "                  {j.actions.requeue && (", "                  {true && (")],
     WT, "WEB_SIN_ACCIONES"),
    ("N26 la web inventa la frase de desatasco",
     [(PAGE, "                  phrase: report.confirmPhrase,", "                  phrase: `DESATASCAR ${report.tournament.id}`,")],
     WT, "WEB_DESATASCAR"),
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


def run(test, ident):
    """(verdes, rojos) entre los tests cuyo título contiene `ident`, leídos del reporter JSON."""
    wait_prodguard()
    fd, out = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    try:
        sh(f'timeout 900 nice -n 19 ionice -c3 npx --no-install vitest run --maxWorkers=1 {test} -t {ident} '
           f'--reporter=json --outputFile={out} > /dev/null 2>&1')
        try:
            data = json.load(open(out))
        except Exception:
            return (0, 0)
    finally:
        try:
            os.unlink(out)
        except OSError:
            pass
    ok = bad = 0
    for f in data.get("testResults", []):
        for a in f.get("assertionResults", []):
            if ident not in a.get("fullName", "") and ident not in a.get("title", ""):
                continue
            if a.get("status") == "passed":
                ok += 1
            elif a.get("status") == "failed":
                bad += 1
    # un fichero que no compila/carga ⇒ todos sus tests en rojo sin assertionResults
    if ok == 0 and bad == 0 and any(f.get("status") == "failed" for f in data.get("testResults", [])):
        bad = 1
    return (ok, bad)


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
        for test, ident in sorted({(t, i) for _, _, t, i in M}):
            ok, bad = run(test, ident)
            res = "BASE-OK" if ok >= 1 and bad == 0 else "BASE-FALLO"
            fails += res != "BASE-OK"
            print(f"{res} {ident} verdes={ok} rojos={bad}", flush=True)
        sys.exit(1 if fails else 0)
    sel = [m for m in M if not args or any(m[0].split()[0] == a for a in args)]
    alive = 0
    for name, edits, test, ident in sel:
        files = sorted({p for p, _, _ in edits})
        try:
            for path, old, new in edits:
                edit(path, old, new)
            ok, bad = run(test, ident)
        finally:
            sh("git checkout -- " + " ".join(files))
        res = "ROJO-OK" if bad >= 1 else "VIVO"
        alive += res == "VIVO"
        print(f"{res} {name} → {ident} (verdes={ok} rojos={bad})", flush=True)
    if sh("git status --porcelain -- apps scripts").stdout.strip():
        raise SystemExit("ÁRBOL SUCIO tras los mutantes")
    print(f"{len(sel) - alive}/{len(sel)} ROJO-OK; árbol limpio")
    sys.exit(1 if alive else 0)


if __name__ == "__main__":
    main()
