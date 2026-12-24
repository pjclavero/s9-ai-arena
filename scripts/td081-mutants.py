#!/usr/bin/env python3
"""TD-081 · Calibración de los tests del corte de BD en el worker de builds. Mismo arnés, reglas y uso que
scripts/adm4-mutants.py (que se carga tal cual); aquí sólo cambia la lista de mutantes.

  python3 scripts/td081-mutants.py [D1 W3 ...] | --check | --baseline
"""
import importlib.util
import os

spec = importlib.util.spec_from_file_location(
    "adm4_mutants", os.path.join(os.path.dirname(os.path.abspath(__file__)), "adm4-mutants.py"))
harness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(harness)

U = "apps/bot-manager/tests/db-outage.test.ts"
T = "apps/bot-manager/tests/build-worker-db-outage.test.ts"
Q = "apps/tournament-worker/src/adm4-battles-queue.test.ts"
DO = "apps/bot-manager/src/db-outage.ts"
BW = "apps/bot-manager/src/build-worker.ts"
MAIN = "apps/bot-manager/src/build-worker-main.ts"
WIRING = "apps/bot-manager/src/build-worker-wiring.ts"
CONN = "apps/api/src/db/connection.ts"
BM = "apps/api/src/services/bot-manager.ts"
DOCKERFILE = "infrastructure/docker/bot-manager/Dockerfile"

harness.M = [
    ("D1 ningún error es un corte",
     [(DO, "  return classifyDbError(err, endpoint) ?? null;", "  return null;")], U, "TD081_CLASIFICACION"),
    ("D2 todo error es un corte",
     [(DO, "classifyDbError(err, endpoint) ?? null", "classifyDbError(err, endpoint) ?? \"db_unavailable\"")],
     U, "TD081_CLASIFICACION"),
    ("D3 todo error es un corte (con errores reales de PostgreSQL)",
     [(DO, "classifyDbError(err, endpoint) ?? null", "classifyDbError(err, endpoint) ?? \"db_unavailable\"")],
     T, "TD081_ERRORES_REALES"),
    ("D4 el plazo de consulta del cliente no cuenta como corte",
     [(DO, "CLIENT_QUERY_TIMEOUT.test(err.message)", "false")], U, "TD081_CLASIFICACION"),
    ("D5 la espera no tiene tope",
     [(DO, "Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.streak - 1, 30))",
       "this.baseMs * 2 ** Math.min(this.streak - 1, 30)")], U, "TD081_ESPERA"),
    ("D6 la espera no tiene azar",
     [(DO, "(this.opts.random ?? Math.random)()", "1")], U, "TD081_ESPERA"),
    ("D7 una recuperación breve reinicia la espera",
     [(DO, "Date.now() - this.recoveredAt > this.maxMs", "true")], U, "TD081_ESPERA"),
    ("D8 se registra cada intento",
     [(DO, "    if (this.downSince === null) {", "    if (true) {")], U, "TD081_REGISTRO"),
    ("D9 parar no interrumpe los reintentos",
     [(DO, "      if (this.down && this.opts.signal?.aborted) throw new WorkerStopping();\n", "")],
     U, "TD081_PARADA"),
    ("D10 parar espera al intento colgado",
     [(DO, "if (!this.down || !signal) return attempt;", "return attempt;")], U, "TD081_PARADA"),
    ("D11 late aunque la BD no conteste",
     [(DO, "    this.failures++;\n", "    this.failures++;\n    this.opts.onContact?.();\n")], U, "TD081_LATIDO"),
    ("D12 un build colgado late siempre",
     [(BW, "if (Date.now() < until && !guard?.down) onBuilding();", "onBuilding();")], U, "TD081_LATIDO"),
    ("W1 un trabajo agotado se vuelve a reclamar",
     [(BW, " AND attempts < max_attempts)", ")")], T, "TD081_MUERTO"),
    ("W2 un trabajo agotado no se aparca",
     [(BW, "  if (!found) return null;", "  return null;")], T, "TD081_MUERTO"),
    ("W3 un trabajo agotado no se aparca (visto desde la cola de la web)",
     [(BW, "  if (!found) return null;", "  return null;")], Q, "BUILD_MUERTO"),
    ("W4 aparcar con el lock vivo",
     [(BW, "      .where(\"locked_at\", \"<\", staleBefore(opts))\n", "")], T, "TD081_MUERTO"),
    ("W5 aparcar no mira si el build ya estaba cerrado",
     [(BW, "const closed = build && !", "const closed = false && !")], T, "TD081_MUERTO"),
    ("W6 el claim cuya respuesta se perdió no se retoma",
     [(BW, "    if (adopted) return adopted;\n", "")], T, "TD081_CLAIM_PERDIDO"),
    ("W7 el final aplicado sin respuesta se da por ajeno",
     [(BW, "return same ? (", "return false ? (")], T, "TD081_FINAL_PERDIDO"),
    ("W8 un corte al guardar repite el build",
     [(WIRING, "...(guard ? {", "...(false ? {")], T, "TD081_GUARDAR"),
    ("W9 un corte gasta intento",
     [(BW, "const spared = outage &&", "const spared = false &&")], T, "TD081_INTENTOS"),
    ("W10 los cortes no tienen tope",
     [(BW, "const spared = outage && job.max_attempts < MAX_ATTEMPTS_WITH_OUTAGES;", "const spared = outage;")],
     T, "TD081_INTENTOS"),
    ("W11 el final no comprueba al titular",
     [(BW, "where({ id: job.id, status: \"running\", locked_by: job.locked_by, attempts: job.attempts })",
       "where({ id: job.id })")], T, "TD081_DOS_DUENOS"),
    ("W12 la consulta no tiene plazo en el cliente",
     [(CONN, "        query_timeout: timeouts.queryMs,\n", "")], T, "TD081_SIN_RESPUESTA"),
    ("W13 el pool reutiliza la conexión de una consulta vencida",
     [(CONN, "c.readyForQuery !== false", "true")], T, "TD081_SIN_RESPUESTA"),
    ("W14 el registro no dice la clase del error",
     [(DO, "name: typeof name === \"string\" ? name : null", "name: null")], T, "TD081_CIERRE_FALLIDO"),
    ("W15 el corte se propaga y termina el proceso",
     [(BW, "(guard ? guard.run(fn) : fn())", "fn()")], T, "TD081_PROCESO"),
    ("W16 el latido no depende del bucle",
     [(MAIN, "const stop = new AbortController();",
       "setInterval(() => writeFileSync(HEARTBEAT_PATH, \"1\"), 500);\nconst stop = new AbortController();")],
     T, "TD081_PROCESO"),
    ("W17 la imagen no entrega SIGTERM al servicio",
     [(DOCKERFILE, "then exec node --import tsx", "then npx tsx")], T, "TD081_PROCESO"),
    ("W18 el servicio no atiende SIGTERM",
     [(MAIN, "process.on(\"SIGTERM\", () => shutdown(\"SIGTERM\"));\n", "")], T, "TD081_PROCESO"),
    ("W19 knex avisa de cada intento de conexión",
     [(CONN, "/^Acquire connection error/", "/^$/")], T, "TD081_PROCESO"),
    ("W20 repetir el guardado publica otra vez un build ya cerrado",
     # Dos barreras: el build abierto y la versión `validating`. Quitar sólo una no publica dos veces.
     [(BM, "      .whereIn(\"status\", [\"queued\", \"running\"])\n", ""),
      (BM, "if (version?.state !== \"validating\") return true;", "")], T, "TD081_COMMIT_PERDIDO"),
]

if __name__ == "__main__":
    harness.main()
