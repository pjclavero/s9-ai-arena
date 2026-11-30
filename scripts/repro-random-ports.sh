#!/usr/bin/env bash
# Reproducción DETERMINISTA de las carreras de puerto (fix/v1-flaky-random-ports): cada fichero se
# ejecuta en su versión ANTERIOR (de $BASE, copiada al lado como zz-repro-old-*) y en la ACTUAL con
# el MISMO entorno hostil de scripts/repro/port-race.setup.mjs:
#   - el primer puerto de sondeo `listen(0)` que se cierra lo ocupa «otro proceso» (TOCTOU);
#   - Math.random fijado a 0.75 y ocupados los puertos que el sorteo antiguo elegiría
#     (20000/21000/22000 + 15000).
# Esperado: ANTERIOR rojo (rc≠0, con la marca de puerto ocupado) y ACTUAL verde (rc=0); en los
# arneses, ACTUAL = su línea base sin hostilidad y ANTERIOR distinto (ver harness_sig).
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
  # Un rojo sólo vale si es POR EL PUERTO (veredicto ≠ diagnóstico): se exige la huella y se muestra.
  if [ "$want" = rojo ] && [ $ok -eq 1 ] && ! echo "$out" | grep -q "EADDRINUSE"; then
    echo "$caso $ver: rojo, pero SIN huella EADDRINUSE: no cuenta"; fail=1; return
  fi
  if [ $ok -eq 1 ]; then
    echo "$caso $ver: $want como se esperaba (rc=$rc)"
    [ "$want" = rojo ] && echo "    huella: $(echo "$out" | grep -m1 -o '.\{0,60\}EADDRINUSE.\{0,40\}')"
  else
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

# Los arneses eq6b/eq6c tienen controles positivos en rojo AJENOS a los puertos (FLK-P08: la ingesta
# no recibe publish ni medios; igual en c419ea88, sin diagnosticar en este carril). Por eso no se exige FALLOS=0: se exige
# que, bajo el entorno hostil, la versión ACTUAL llegue a la tabla con /control/start 200 y el MISMO
# FALLOS que su línea base sin hostilidad, y que la ANTERIOR no (no arranca o mide otra cosa).
# Huella de un arnés que no mide a SU streamer: el hijo no escucha (no arrancó / ECONNREFUSED) o el
# puerto lo tiene OTRO proceso (aquí, el ocupante del entorno hostil, que cierra la conexión).
HUELLA_ARNES='EADDRINUSE|ECONNREFUSED|ECONNRESET|other side closed|no arrancó'
harness_sig() {
  echo "$1" | grep -Eq '/control/start( status)? \| 200' || { echo NO-ARRANCA; return; }
  echo "$1" | grep -E '^FALLOS=' | tail -1
}
# La copia anterior recibe el mismo modo de display externo que la actual (sin Xvfb a demanda): si no,
# moriría por `spawn Xvfb ENOENT` y su rojo no diría nada de los puertos.
patch_xvfb() {
  python3 - "$1" <<'PY'
import re, sys
f = sys.argv[1]
s = open(f).read()
s2, n = re.subn(r'^( +)STREAM_RETRY_DELAY_MS: "500",\n', lambda m: m.group(0) + m.group(1) + 'STREAMER_XVFB_ON_DEMAND: "0",\n', s, count=1, flags=re.M)
assert n == 1, "no se pudo fijar el modo de display en la copia anterior"
open(f, "w").write(s2)
PY
}
case_harness() { # nombre, fichero
  local name=$1 f=$2 dir base old out rc sigB sig
  out=$(S9_REPRO_THIEF=0 S9_REPRO_RANDOM= S9_REPRO_OCCUPY= HN "$f"); rc=$?
  sigB=$(harness_sig "$out")
  echo "$name LÍNEA BASE actual sin hostilidad: $sigB (rc=$rc)"
  [ "$sigB" = NO-ARRANCA ] && { echo "$name: la línea base no arranca: calibración NO válida"; fail=1; return; }
  dir=$(dirname "$f"); base=$(basename "$f"); old="$dir/zz-repro-old-$base"
  git show "$BASE:$f" >"$old" || { echo "$name: no existe $f en $BASE"; fail=1; return; }
  patch_xvfb "$old" || { rm -f "$old"; fail=1; return; }
  out=$(HN "$old"); rc=$?
  rm -f "$old"
  sig=$(harness_sig "$out")
  if ! echo "$out" | grep -q "\[repro-puertos\] ocupado"; then echo "$name ANTERIOR: SIN-EJECUCIÓN del entorno hostil"; fail=1
  elif [ "$sig" != "$sigB" ] && echo "$out" | grep -Eq "$HUELLA_ARNES"; then
    echo "$name ANTERIOR: rojo como se esperaba ($sig ≠ línea base, rc=$rc)"
    echo "    huella: $(echo "$out" | grep -Em1 -o ".{0,40}($HUELLA_ARNES).{0,40}")"
  else echo "$name ANTERIOR: NO rojo o sin huella del puerto ($sig vs línea base $sigB, rc=$rc)"; echo "$out" | grep -vE "repro-puertos" | tail -6; fail=1; fi
  out=$(HN "$f"); rc=$?
  sig=$(harness_sig "$out")
  if ! echo "$out" | grep -q "\[repro-puertos\] ocupado"; then echo "$name ACTUAL: SIN-EJECUCIÓN del entorno hostil"; fail=1
  elif [ "$sig" = "$sigB" ]; then echo "$name ACTUAL: verde como se esperaba (= línea base $sig, rc=$rc)"
  else echo "$name ACTUAL: NO verde ($sig ≠ línea base $sigB, rc=$rc)"; echo "$out" | grep -E "repro-puertos|Error|error" | head -6; fail=1; fi
}

ARGS=("$@")
sel() { [ ${#ARGS[@]} -eq 0 ] && return 0; for a in "${ARGS[@]}"; do [ "$a" = "$1" ] && return 0; done; return 1; }

sel replay-bootstrap && case_vitest replay-bootstrap apps/replay-service/tests/service-bootstrap.test.ts
# record-dir: el 1.er arranque es el caso «NO escribible», que no llega a escuchar; se roba el 2.º sondeo.
sel streamer-record-dir && S9_REPRO_STEAL_NTH=2 case_vitest streamer-record-dir apps/streamer/tests/record-dir.test.ts
sel streamer-secret-surfaces && case_vitest streamer-secret-surfaces apps/streamer/tests/secret-surfaces.test.ts
sel proxy-bundle-copiado && case_vitest proxy-bundle-copiado infrastructure/tests/docker-proxy-privilege.test.ts "copiado fuera del repo"
sel proxy-bundle-sandbox && case_vitest proxy-bundle-sandbox infrastructure/tests/docker-proxy-privilege.test.ts "el bundle arranca con node"
sel eq6b-key-surfaces && case_harness eq6b-key-surfaces tests/eq6b/key-surfaces.ts
sel eq6c-argv-harness && case_harness eq6c-argv-harness tests/eq6c/argv-harness.ts

git status --porcelain | grep -q "zz-repro-old-" && { echo "ÁRBOL SUCIO: quedan copias zz-repro-old-*"; fail=1; }
[ "$fail" -eq 0 ] && echo "REPRODUCCIÓN OK: anterior rojo / actual verde en todos los casos" || echo "HAY FALLOS"
exit "$fail"
