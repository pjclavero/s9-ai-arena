#!/usr/bin/env python3
"""V1 MOD-WEB + sesiones · Calibración de los tests de moderación, catálogo, mapas, sesiones y login (TOTP usado).

Cada mutante debe poner en ROJO el test que lo nombra (identificador MOD_* / CAT_* / MAP_* / SES_* / MIG034_* / WEB_* en
el título del test). En SERIE, nunca en paralelo, y sobre un árbol COMMITEADO (cada mutante se revierte al terminar con
`git checkout -- <ficheros>`). Si PRODGUARD_SCRIPT apunta a la guardia de carga del entorno, espera a PRODGUARD_OK
antes de cada ejecución. Prioridad baja y 1 worker. Mismo arnés que scripts/adm4-mutants.py (H-REV354-6/D3).

Uso:
  python3 scripts/mod-sessions-mutants.py [N1 N2 ...]   ejecuta (todos o los indicados por su prefijo)
  python3 scripts/mod-sessions-mutants.py --check       valida que cada ancla aparece EXACTAMENTE una vez
  python3 scripts/mod-sessions-mutants.py --baseline    línea base de cada test: ≥1 en verde y 0 en rojo

Reglas: se ejecuta el FICHERO entero (sin -t) y se lee el reporter JSON. (1) BASE: el fichero sin ningún rojo y ≥1
verde con el identificador. (2) MUTANTE: el test nombrado en rojo Y (otro test del mismo fichero en verde, o su fallo
es una aserción); un rojo cuyo mensaje delata entorno o hook (beforeAll, PG, carga) es ROJO-ENTORNO y NO cuenta;
ningún test con el identificador ejecutado = SIN-EJECUCIÓN, que también es fallo de calibración (rc != 0).
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T = "apps/api/src/v1-mod-sessions.test.ts"
MT = "apps/api/src/db/migration-034.test.ts"
WT = "apps/web/tests/v1-mod-sessions-web.test.tsx"
RT = "apps/api/src/routes/moderation.ts"
SVC = "apps/api/src/services/moderation.ts"
OAPI = "apps/api/openapi.yaml"
ELIG = "apps/api/src/services/version-eligibility.ts"
BOTS = "apps/api/src/routes/bots.ts"
TOUR = "apps/api/src/routes/tournaments.ts"
CAT = "apps/api/src/routes/catalog.ts"
AUTH = "apps/api/src/routes/auth.ts"
MW = "apps/api/src/middleware/authenticate.ts"
SV = "apps/api/src/auth/session-view.ts"
MIGS = "apps/api/src/db/migrations.ts"
SES = "apps/web/src/pages/SessionsSection.tsx"
USERS = "apps/web/src/pages/admin/UsersPage.tsx"
MOD = "apps/web/src/pages/admin/ModerationPage.tsx"
CONT = "apps/web/src/pages/admin/ContentPage.tsx"
LOGIN = "apps/web/src/pages/LoginPage.tsx"
MAINT = "apps/api/src/middleware/maintenance.ts"
SCHED = "apps/tournament-worker/src/scheduler.ts"
BRULES = "apps/api/src/services/battle-rules.ts"
CATSVC = "apps/api/src/services/catalog.ts"
WK = "apps/tournament-worker/src/v1-mod-catalog-schedule.test.ts"

# (nombre, [(fichero, ancla, sustituto), ...], test, identificador del test que debe fallar)
M = [
    # ---------------------------------------------------------------- versiones de bot
    ("N1 suspender sin reautenticación",
     [(RT, "    await reauth(req);\n    const { bot, v } = await botVersion(req);", "    const { bot, v } = await botVersion(req);")],
     T, "MOD_SUSPEND_REAUTH_401"),
    ("N2 suspender lo puede un developer",
     [(OAPI, "(va primero: sin credenciales, 401) y frase literal `SUSPENDER <nombre del bot> v<versión>` (400 si no coincide).\n      x-min-role: moderator",
       "(va primero: sin credenciales, 401) y frase literal `SUSPENDER <nombre del bot> v<versión>` (400 si no coincide).\n      x-min-role: developer")],
     T, "MOD_SUSPEND_403"),
    ("N3 suspender sin frase del servidor",
     [(RT, "    if (typeof supplied !== \"string\" || supplied.trim() !== expected) {", "    if (false) {")],
     T, "MOD_SUSPEND_FRASE_400"),
    ("N4 una suspendida sigue siendo de competición",
     [(ELIG, "new Set([\"published\", \"frozen\"]);", "new Set([\"published\", \"frozen\", \"suspended\"]);")],
     T, "MOD_SUSPEND_NO_ELEGIBLE"),
    ("N5 no se guarda el estado previo",
     [(RT, "{ suspend_reason: reason, suspended_from: v.state }", "{ suspend_reason: reason }")],
     T, "MOD_SUSPEND_NO_ELEGIBLE"),
    ("N6 el predicado «compite» no mira el estado de la versión (REV362-6: mutación distinta de N4)",
     [(ELIG, "    if (!isCompetitionState(stateOf.get(eligibilityKey(ref.botId, ref.version)))) issues.push(\"version_not_competing\");\n", "")],
     T, "MOD_SUSPEND_PENDIENTE_NO_COMPITE"),
    ("N7 suspender cancela las batallas en curso",
     [(RT, "      { reason },\n    );\n    res.json(versionToJson(updated));",
       "      { reason },\n    );\n    await db(\"battles\").whereIn(\"id\", db(\"participants\").select(\"battle_id\").where({ bot_id: v.bot_id, version: v.version })).where({ status: \"running\" }).update({ status: \"failed\", failure_kind: \"cancelled\", claimed_by: null });\n    res.json(versionToJson(updated));")],
     T, "MOD_SUSPEND_EN_CURSO_INTACTA"),
    ("N8 reactivar devuelve validating (atascada)",
     [(SVC, "return saved === \"validating\" ? \"rejected\" : saved;", "return saved;")],
     T, "MOD_REINSTATE_ESTADO_PREVIO"),
    ("N9 reactivar siempre a published",
     [(SVC, "  const to = await reinstateTarget(db, v);", "  const to = \"published\" as BotState;")],
     T, "MOD_REINSTATE_ESTADO_PREVIO"),
    ("N10 sin inferencia de las suspensiones antiguas",
     [(SVC, "  if (v.published_at) return \"published\";\n", "")],
     T, "MOD_REINSTATE_LEGADO"),
    ("N11 reactivar sin reautenticación",
     [(RT, "    await reauth(req);\n    const { v } = await botVersion(req);", "    const { v } = await botVersion(req);")],
     T, "MOD_REINSTATE_REAUTH_401_Y_403"),
    ("N12 reactivar una versión que no está suspendida",
     [(SVC, "  if (v.state !== \"suspended\") {\n    throw conflict(", "  if (false) {\n    throw conflict("),
      (SVC, "      .where({ id: v.id, state: \"suspended\" })", "      .where({ id: v.id })")],
     T, "MOD_REINSTATE_REAUTH_401_Y_403"),
    # ------------------------------------------------------------------------ catálogo
    ("N13 importar sin reautenticación",
     [(RT, "    await reauth(req);\n    const { catalogVersion, modules } = body(req);", "    const { catalogVersion, modules } = body(req);")],
     T, "CAT_IMPORT_REAUTH_401"),
    ("N14 importar sin validar el esquema",
     [(RT, "    assertCatalogModules(modules);\n", "")],
     T, "CAT_IMPORT_ESQUEMA_400"),
    ("N15 importar lo puede un moderador",
     [(OAPI, "        y cada módulo se valida contra module.schema.json, sin repetidos y con 1-500 módulos (400).\n      x-min-role: admin",
       "        y cada módulo se valida contra module.schema.json, sin repetidos y con 1-500 módulos (400).\n      x-min-role: moderator")],
     T, "CAT_IMPORT_403"),
    ("N16 un loadout nuevo admite un catálogo retirado",
     [(BOTS, "    await assertCatalogSelectable(db, req.body?.catalogVersion);\n", "")],
     T, "CAT_RETIRAR_EFECTO"),
    ("N17 un torneo nuevo admite un catálogo retirado",
     [(TOUR, "    await assertCatalogSelectable(db, catalogVersion);\n", "")],
     T, "CAT_RETIRAR_EFECTO"),
    ("N18 se puede retirar el catálogo por defecto",
     [(SVC, "    if (retired && catalogVersion === CATALOG_VERSION) {", "    if (false) {")],
     T, "CAT_RETIRAR_GUARDAS"),
    ("N19 retirar un catálogo sin reautenticación",
     [(RT, "    await reauth(req);\n    const catalogVersion = pathParam(req, \"catalogVersion\");",
       "    const catalogVersion = pathParam(req, \"catalogVersion\");")],
     T, "CAT_RETIRAR_GUARDAS"),
    # ---------------------------------------------------------------------------- mapas
    ("N20 una batalla nueva elige una versión retirada",
     [(CAT, "  const mapRow = candidates.find((r: Record<string, unknown>) => r.retired_at == null);",
       "  const mapRow = candidates[0];")],
     T, "MAP_RETIRAR_EFECTO"),
    ("N21 un torneo nuevo admite un mapa retirado",
     [(TOUR, "    await assertMapPoolSelectable(db, mapPool);\n", "")],
     T, "MAP_RETIRAR_EFECTO"),
    ("N22 retirar archiva (cambia el estado de la versión)",
     [(SVC, "        retired ? { retired_at: trx.fn.now(), retired_reason: reason } :",
       "        retired ? { retired_at: trx.fn.now(), retired_reason: reason, state: \"validated\" } :")],
     T, "MAP_RETIRAR_EFECTO"),
    ("N23 retirar un mapa sin reautenticación",
     [(RT, "    await reauth(req);\n    const mapId = pathParam(req, \"mapId\");", "    const mapId = pathParam(req, \"mapId\");")],
     T, "MAP_RETIRAR_GUARDAS"),
    ("N24 retirar un mapa lo puede un organizer",
     [(OAPI, "        / map.reinstated, con el número de batallas que la usan). 409 illegal_transition si la versión no está publicada.\n      x-min-role: admin",
       "        / map.reinstated, con el número de batallas que la usan). 409 illegal_transition si la versión no está publicada.\n      x-min-role: organizer")],
     T, "MAP_RETIRAR_GUARDAS"),
    ("N25 se retira un borrador",
     [(SVC, "    if (row.state !== \"published\") {", "    if (false) {")],
     T, "MAP_RETIRAR_GUARDAS"),
    # ------------------------------------------------------------------------- sesiones
    ("N26 el agente sale en crudo",
     [(SV, "    userAgent: redactUserAgent(s.user_agent),", "    userAgent: s.user_agent,")],
     T, "SES_REDACTADA"),
    ("N27 la IP sale completa",
     [(SV, "    ip: truncateIp(s.ip),", "    ip: s.ip,")],
     T, "SES_REDACTADA"),
    ("N28 la IPv6 no se trunca a /48",
     [(SV, "      .slice(0, 3)\n", "      .slice(0, 8)\n")],
     T, "SES_REDACCION_UNIDAD"),
    ("N29 la IPv4 mapeada no se reconoce",
     [(SV, "  if (mapped) ip = mapped[1];\n", "")],
     T, "SES_REDACCION_UNIDAD"),
    ("N30 la lista no filtra por el dueño del token (IDOR)",
     [(AUTH, "    const sessions = await db(\"sessions\")\n      .where({ user_id: req.auth!.userId })\n",
       "    const sessions = await db(\"sessions\")\n")],
     T, "SES_IDOR"),
    ("N31 se revoca la sesión de otro (IDOR)",
     [(AUTH, "    if (session.user_id !== req.auth!.userId && !isAdmin) throw forbidden();\n", "")],
     T, "SES_IDOR"),
    ("N32 «las demás» también cierra la actual",
     [(AUTH, "    .whereNot({ id: keepSessionId })\n", "")],
     T, "SES_REVOCAR_OTRAS"),
    ("N33 el refresh no mira si la sesión está revocada",
     [(AUTH, "      if (session.revoked_at || new Date(session.expires_at).getTime() <= now", "      if (new Date(session.expires_at).getTime() <= now")],
     T, "SES_REVOCAR_OTRAS"),
    ("N34 el access token no mira si la sesión está revocada",
     [(MW, "      .whereNull(\"revoked_at\")\n", "")],
     T, "SES_REVOCAR_UNA"),
    ("N35 el admin cierra sesiones sin reautenticación",
     [(RT, "    await reauth(req);\n    const userId = pathParam(req, \"userId\");", "    const userId = pathParam(req, \"userId\");")],
     T, "SES_ADMIN_REVOCAR"),
    ("N36 el admin cierra sesiones sin frase",
     [(RT, "    await requireConfirmPhrase(db, userId, \"sessions\", body(req).confirmPhrase);\n", "")],
     T, "SES_ADMIN_REVOCAR"),
    ("N37 cerrar sesiones de otra cuenta lo puede un moderador",
     [(OAPI, "        volver a iniciar sesión (para impedirlo, setUserStatus).\n      x-min-role: admin",
       "        volver a iniciar sesión (para impedirlo, setUserStatus).\n      x-min-role: moderator")],
     T, "SES_ADMIN_REVOCAR"),
    # ------------------------------------------------------------------------ migración
    ("N38 el down de la 034 no quita suspended_from",
     [(MIGS, "      ALTER TABLE bot_versions DROP COLUMN IF EXISTS suspended_from;\n", "")],
     MT, "MIG034_VUELTA_ATRAS"),
    ("N39 la 034 deja retirar un mapa no publicado",
     [(MIGS, "      ALTER TABLE map_versions ADD CONSTRAINT map_versions_retired_published\n        CHECK (retired_at IS NULL OR state = 'published');\n", "")],
     MT, "MIG034_CHECKS"),
    ("N40 suspended_from admite cualquier texto",
     [(MIGS, "      ALTER TABLE bot_versions ADD COLUMN suspended_from text\n        CHECK (suspended_from IS NULL OR suspended_from IN ('draft','validating','rejected','validated','published','frozen'));",
       "      ALTER TABLE bot_versions ADD COLUMN suspended_from text;")],
     MT, "MIG034_CHECKS"),
    # ------------------------------------------------------------------------------ web
    ("N41 la web ofrece cerrar la sesión actual",
     [(SES, "                    {s.current ? (", "                    {false ? (")],
     WT, "WEB_SESIONES_REDACTADAS"),
    ("N42 «cerrar las demás» usa otra operación",
     [(SES, "api<{ revoked: number }>(\"POST\", \"/auth/sessions/revoke-others\", {})",
       "api<{ revoked: number }>(\"DELETE\", \"/auth/sessions/revoke-others\", {})")],
     WT, "WEB_SESIONES_REVOCAR"),
    ("N43 cerrar sesiones de una cuenta sin marcar reautenticación",
     [(USERS, "          `/admin/users/${a.user.id}/sessions/revoke`,\n          { ...reauth, confirmPhrase: c.phrase },\n          { reauth: true },",
       "          `/admin/users/${a.user.id}/sessions/revoke`,\n          { ...reauth, confirmPhrase: c.phrase },\n          {},")],
     WT, "WEB_ADMIN_SESIONES"),
    ("N44 la web inventa otra frase para cerrar sesiones",
     [(USERS, "      return `CERRAR SESIONES ${a.user.email}`;", "      return `CERRAR ${a.user.email}`;")],
     WT, "WEB_ADMIN_SESIONES"),
    ("N45 la frase de suspender no es la del servidor",
     [(MOD, "${a.kind === \"suspend\" ? \"SUSPENDER\" : \"REACTIVAR\"} ${a.bot.name} v${a.v.version}",
       "${a.kind === \"suspend\" ? \"SUSPENDER\" : \"REACTIVAR\"} ${a.bot.id} v${a.v.version}")],
     WT, "WEB_SUSPENDER"),
    ("N46 suspender sin motivo",
     [(MOD, "          busy={busy || !reason.trim()}", "          busy={busy}")],
     WT, "WEB_SUSPENDER"),
    ("N47 se ofrecen borradores para retirar",
     [(CONT, ".then((p) => setMaps(p.items.filter((m) => m.state === \"published\")))", ".then((p) => setMaps(p.items))")],
     WT, "WEB_RETIRAR_MAPA"),
    ("N48 JSON inválido sin aviso",
     [(CONT, "    if (\"error\" in parsed) return setImportError(parsed.error);\n", "    if (\"error\" in parsed) return;\n")],
     WT, "WEB_IMPORTAR_CATALOGO"),
    ("N49 el login no distingue un código TOTP ya usado",
     [(LOGIN, "        isTotpReusedError(err)\n          ? TOTP_REUSED_MESSAGE", "        false\n          ? TOTP_REUSED_MESSAGE")],
     WT, "WEB_LOGIN_TOTP_REUSADO"),
    # ------------------------------------------- revocar sesiones durante el mantenimiento (ADM-6)
    ("N50 «cerrar las demás» bloqueada en mantenimiento",
     [(MAINT, "  { method: \"POST\", path: /^\\/auth\\/sessions\\/revoke-others$/ },\n", "")],
     T, "SES_MANT_REVOCAR_OTRAS"),
    ("N51 cerrar UNA sesión bloqueada en mantenimiento",
     [(MAINT, "  { method: \"DELETE\", path: /^\\/auth\\/sessions\\/[0-9a-f-]{36}$/i },\n", "")],
     T, "SES_MANT_REVOCAR_UNA"),
    ("N52 el admin no puede cerrar sesiones en mantenimiento",
     [(MAINT, "  { method: \"POST\", path: /^\\/admin\\/users\\/[0-9a-f-]{36}\\/sessions\\/revoke$/i },\n", "")],
     T, "SES_MANT_ADMIN_REVOCAR"),
    ("N53 la lista de mantenimiento deja pasar cualquier escritura de sesiones",
     [(MAINT, "  { method: \"DELETE\", path: /^\\/auth\\/sessions\\/[0-9a-f-]{36}$/i },",
       "  { method: \"DELETE\", path: /^\\/auth\\/sessions\\/.+$/i },\n  { method: \"PUT\", path: /^\\/auth\\/sessions\\// },")],
     T, "SES_MANT_OTRAS_503"),
    # ------------------------------------------------------------ revisión #362 (REV362-1/2)
    ("N54 el calendario elige la versión de mapa retirada (sin filtro)",
     [(SCHED, "    const mv = published.find((r: { retired_at: Date | null }) => r.retired_at == null) ?? published[0];",
       "    const mv = published[0];")],
     T, "MAP_POOL_VERSION_ACTIVA"),
    ("N55 la regla única del catálogo vigente no excluye los retirados (API: práctica)",
     [(CATSVC, "db(\"catalog_versions\").whereNull(\"retired_at\").orderBy(\"imported_at\", \"desc\")",
       "db(\"catalog_versions\").orderBy(\"imported_at\", \"desc\")")],
     T, "CAT_PRACTICA_NO_USA_RETIRADO"),
    ("N56 sin caída al catálogo por defecto",
     [(CATSVC, "  const fallback = await db(\"catalog_versions\").where({ catalog_version: CATALOG_VERSION }).first();\n  return (fallback?.catalog_version as string | undefined) ?? null;",
       "  return null;")],
     T, "CAT_PRACTICA_DEFECTO"),
    ("N55b la regla única no excluye los retirados (worker: calendario de torneo web)",
     [(CATSVC, "db(\"catalog_versions\").whereNull(\"retired_at\").orderBy(\"imported_at\", \"desc\")",
       "db(\"catalog_versions\").orderBy(\"imported_at\", \"desc\")")],
     WK, "MOD_CAT_SCHEDULE_NO_RETIRADO"),
    ("N57 el worker congela el último importado sin la regla única",
     [(SCHED, "    const latest = await latestActiveCatalogVersion(db);\n    if (!latest) throw new Error(\"generate_schedule: no hay catálogo importado\");\n    catalogVersion = latest;",
       "    const row = await db(\"catalog_versions\").orderBy(\"imported_at\", \"desc\").first();\n    const latest = row?.catalog_version as string | undefined;\n    if (!latest) throw new Error(\"generate_schedule: no hay catálogo importado\");\n    catalogVersion = latest;")],
     WK, "MOD_CAT_SCHEDULE_NO_RETIRADO"),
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
