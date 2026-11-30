#!/usr/bin/env bash
# Mutantes de calibración de packages/test-process/start-service.ts (antes
# apps/bot-manager/tests/support/spawn-main.ts, #336; generalizado en fix/v1-flaky-random-ports).
# Cada mutante reintroduce una de las carreras de puerto/identidad/lectura y debe morir por UN test
# concreto y nombrado de packages/test-process/start-service.test.ts. Línea base en verde y árbol limpio al final.
# IMPORTANTE: commitea antes de lanzarlo (el script revierte el fichero con `git checkout`).
set -u
cd "$(dirname "$0")/.."
F=packages/test-process/start-service.ts
T=packages/test-process/start-service.test.ts
RUN() { nice -n 19 node node_modules/vitest/vitest.mjs run --maxWorkers=1 "$T" 2>&1; }

if ! git diff --quiet -- "$F" "$T"; then echo "ABORTA: hay cambios sin commitear en $F/$T"; exit 2; fi

out=$(RUN); rc=$?
echo "BASE rc=$rc"
[ "$rc" -eq 0 ] || { echo "línea base NO verde"; echo "$out" | tail -20; exit 1; }
echo "$out" | grep -Eq "Tests +[1-9][0-9]* passed" || { echo "línea base SIN-EJECUCIÓN"; exit 1; }

fail=0
mutant() { # nombre, test que debe morir, old, new
  local name=$1 expect=$2 old=$3 new=$4
  python3 - "$F" "$old" "$new" <<'EOF'
import sys
f, old, new = sys.argv[1:4]
s = open(f).read()
assert s.count(old) == 1, f"patrón no único/ausente: {old}"
open(f, "w").write(s.replace(old, new))
EOF
  [ $? -eq 0 ] || { echo "MUTANTE $name: no se pudo aplicar"; fail=1; git checkout -q -- "$F"; return; }
  out=$(RUN); rc=$?
  git checkout -q -- "$F"
  if [ "$rc" -ne 0 ] && echo "$out" | grep -q "FAIL .*$expect"; then
    echo "MUTANTE $name: MUERTO por «$expect» (rc=$rc)"
  else
    echo "MUTANTE $name: SUPERVIVIENTE (rc=$rc, esperaba que muriera «$expect»)"; fail=1
  fi
}

# M1 · waitFor deja de esperar al evento: resuelve en el acto (vuelve la carrera de lectura).
mutant M1-waitfor-sin-esperar "LECTURA" \
  "      listeners.add(check);" \
  "      listeners.add(check); done(resolve);"
# M2 · startMain no relanza ante EADDRINUSE (vuelve la carrera del puerto).
mutant M2-sin-relanzar-eaddrinuse "si el puerto elegido ya está ocupado" \
  "if (!EADDRINUSE_RE.test(p.output()) || attempt >= max) throw e;" \
  "throw e;"
# M3 · relanza ante CUALQUIER salida (reintento ciego).
mutant M3-reintento-ciego "sólo EADDRINUSE se relanza" \
  "if (!EADDRINUSE_RE.test(p.output()) || attempt >= max) throw e;" \
  "if (attempt >= max) throw e;"
# M4 · no mata ni espera al hijo en el camino de fallo (huérfano).
mutant M4-hijo-sin-matar "si el hijo no llega a anunciar" \
  "      await killTree(p.child, \"SIGTERM\");
      await p.exited;
      if (!EADDRINUSE_RE" \
  "      if (!EADDRINUSE_RE"
# M5 · startOrExit no relanza ante EADDRINUSE (el flaky de replay-service en 72a40ce4).
mutant M5-orexit-sin-relanzar "OR-EXIT PUERTO" \
  "if (EADDRINUSE_RE.test(p.output()) && attempt < max) {" \
  "if (false) {"
# M6 · startOrExit relanza ante cualquier muerte (ocultaría un servicio que se niega a arrancar).
mutant M6-orexit-reintento-ciego "OR-EXIT SALIDA" \
  "if (EADDRINUSE_RE.test(p.output()) && attempt < max) {" \
  "if (attempt < max) {"
# M7 · un cuelgue se toma por «arrancado» (el patrón antiguo resolvía null al vencer el plazo).
mutant M7-orexit-cuelgue-arrancado "OR-EXIT CUELGUE" \
  "        await p.exited;
        throw e;" \
  "        await p.exited;
        return { p, port, attempts: attempt, code: null };"
# M8 · la línea de escucha no se ata al puerto (cualquier «escuchando» vale).
mutant M8-ready-sin-puerto "OR-EXIT IDENTIDAD" \
  'typeof o.untilLog === "function" ? o.untilLog(port) : o.untilLog' \
  'typeof o.untilLog === "function" ? /escuchando/ : o.untilLog'

git diff --quiet -- "$F" || { echo "ÁRBOL SUCIO tras los mutantes"; fail=1; }
[ "$fail" -eq 0 ] && echo "TODOS LOS MUTANTES MUERTOS, árbol limpio" || echo "HAY FALLOS"
exit "$fail"
