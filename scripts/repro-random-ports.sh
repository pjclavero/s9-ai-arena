#!/usr/bin/env bash
# Reproducción DETERMINISTA de las carreras de puerto (fix/v1-flaky-random-ports): cada fichero se
# ejecuta en su versión ANTERIOR (de $BASE, copiada al lado como zz-repro-old-*) y en la ACTUAL con
# el MISMO entorno hostil de scripts/repro/port-race.setup.mjs:
#   - el primer puerto de sondeo `listen(0)` que se cierra lo ocupa «otro proceso» (TOCTOU);
#   - Math.random fijado a 0.75 y ocupados los puertos que el sorteo antiguo elegiría
#     (20000/21000/22000 + 15000).
# Esperado: ANTERIOR rojo (rc≠0, con la marca de puerto ocupado) y ACTUAL verde (rc=0).
# Uso: BASE=<sha anterior al arreglo> scripts/repro-random-ports.sh [caso…]   (por defecto, todos)
# Ligero: un fichero cada vez, nice 19, --maxWorkers=1. Deja el árbol limpio (borra sus copias).
set -u
cd "$(dirname "$0")/.."
BASE=${BASE:?define BASE=<sha anterior al arreglo>}
CFG=scripts/repro/vitest.port-race.config.mjs
SETUP=scripts/repro/port-race.setup.mjs
export S9_REPRO_RANDOM=0.75 S9_REPRO_OCCUPY=35000,36000,37000
TMPD=${TMPD:-.local/repro-tmp}
mkdir -p "$TMPD" && chmod 700 "$TMPD"

VT() { nice -n 19 node node_modules/vitest/vitest.mjs run --config "$CFG" --maxWorkers=1 "$@" 2>&1; }
HN() { # arnés tsx: dir de secretos propio por ejecución
  local d; d=$(mktemp -d "$TMPD/h.XXXXXX")
  EQ6B_DIR="$d" EQ6C_DIR="$d" nice -n 19 node --import tsx --import "./$SETUP" "$1" 2>&1
}

fail=0
verdict() { # caso, versión, rc, salida, esperado(rojo|verde), tipo(vitest|harness)
  local caso=$1 ver=$2 rc=$3 out=$4 want=$5 kind=$6 ok=0
  if ! echo "$out" | grep -q "\[repro-puertos\] ocupado"; then
    echo "$caso $ver: SIN-EJECUCIÓN del entorno hostil (no hay marca de puerto ocupado) rc=$rc"; fail=1; return
  fi
  if [ "$want" = rojo ]; then [ "$rc" -ne 0 ] && ok=1; else [ "$rc" -eq 0 ] && ok=1; fi
  # Verde vacío no vale: vitest debe ejecutar ≥1 test; el arnés, terminar su tabla con FALLOS=0.
  if [ "$want" = verde ] && [ "$kind" = vitest ] && ! echo "$out" | grep -Eq "Tests +[1-9][0-9]* passed"; then ok=0; fi
  if [ "$want" = verde ] && [ "$kind" = harness ] && ! echo "$out" | grep -q "^FALLOS=0"; then ok=0; fi
  if [ $ok -eq 1 ]; then echo "$caso $ver: $want como se esperaba (rc=$rc)"; else
    echo "$caso $ver: NO $want (rc=$rc)"; echo "$out" | grep -E "FAIL|Error|EADDRINUSE|FALLOS|repro-puertos" | head -8; fail=1
  fi
}

case_vitest() { # nombre, fichero, [filtro -t sin metacaracteres]
  local name=$1 f=$2 t=${3:-} dir base old out rc
  dir=$(dirname "$f"); base=$(basename "$f"); old="$dir/zz-repro-old-$base"
  git show "$BASE:$f" >"$old" || { echo "$name: no existe $f en $BASE"; fail=1; return; }
  if [ -n "$t" ]; then out=$(VT "$old" -t "$t"); else out=$(VT "$old"); fi; rc=$?
  rm -f "$old"
  verdict "$name" ANTERIOR "$rc" "$out" rojo vitest
  if [ -n "$t" ]; then out=$(VT "$f" -t "$t"); else out=$(VT "$f"); fi; rc=$?
  verdict "$name" ACTUAL "$rc" "$out" verde vitest
}

case_harness() { # nombre, fichero
  local name=$1 f=$2 dir base old out rc
  dir=$(dirname "$f"); base=$(basename "$f"); old="$dir/zz-repro-old-$base"
  git show "$BASE:$f" >"$old" || { echo "$name: no existe $f en $BASE"; fail=1; return; }
  out=$(HN "$old"); rc=$?
  rm -f "$old"
  verdict "$name" ANTERIOR "$rc" "$out" rojo harness
  out=$(HN "$f"); rc=$?
  verdict "$name" ACTUAL "$rc" "$out" verde harness
}

ARGS=("$@")
sel() { [ ${#ARGS[@]} -eq 0 ] && return 0; for a in "${ARGS[@]}"; do [ "$a" = "$1" ] && return 0; done; return 1; }

sel replay-bootstrap && case_vitest replay-bootstrap apps/replay-service/tests/service-bootstrap.test.ts
sel streamer-record-dir && case_vitest streamer-record-dir apps/streamer/tests/record-dir.test.ts
sel streamer-secret-surfaces && case_vitest streamer-secret-surfaces apps/streamer/tests/secret-surfaces.test.ts
sel proxy-bundle-copiado && case_vitest proxy-bundle-copiado infrastructure/tests/docker-proxy-privilege.test.ts "copiado fuera del repo"
sel proxy-bundle-sandbox && case_vitest proxy-bundle-sandbox infrastructure/tests/docker-proxy-privilege.test.ts "el bundle arranca con node"
sel eq6b-key-surfaces && case_harness eq6b-key-surfaces tests/eq6b/key-surfaces.ts
sel eq6c-argv-harness && case_harness eq6c-argv-harness tests/eq6c/argv-harness.ts

git status --porcelain | grep -q "zz-repro-old-" && { echo "ÁRBOL SUCIO: quedan copias zz-repro-old-*"; fail=1; }
[ "$fail" -eq 0 ] && echo "REPRODUCCIÓN OK: anterior rojo / actual verde en todos los casos" || echo "HAY FALLOS"
exit "$fail"
