#!/usr/bin/env bash
# Mutantes de calibración de fix/v1-flaky-random-ports: cada mutante reintroduce, en UN fichero, el
# patrón antiguo (un solo intento / puerto sorteado sin reservar) y debe morir por SU test nombrado.
#  - ficheros vitest: por el caso «PUERTO: …» del propio fichero (primer puerto ocupado a voluntad);
#  - arneses tsx (eq6b/eq6c): bajo el entorno hostil de scripts/repro/port-race.setup.mjs, el arnés
#    debe dejar de coincidir con su línea base sin hostilidad (ver harness_sig).
# Línea base en verde y árbol limpio al final. IMPORTANTE: commitea antes (revierte con `git checkout`).
# Uso: scripts/mutants-random-ports.sh [vitest|harness]   (por defecto, ambos)
set -u
cd "$(dirname "$0")/.."
ONLY=${1:-all}
SETUP=scripts/repro/port-race.setup.mjs
TMPD=${TMPD:-.local/repro-tmp}
mkdir -p "$TMPD" && chmod 700 "$TMPD"
VT() { nice -n 19 node node_modules/vitest/vitest.mjs run --maxWorkers=1 "$1" -t PUERTO 2>&1; }
HN() { # arnés bajo el entorno hostil
  local d; d=$(mktemp -d "$TMPD/h.XXXXXX")
  EQ6B_DIR="$d" EQ6C_DIR="$d" S9_REPRO_RANDOM=0.75 S9_REPRO_OCCUPY=35000,36000,37000 \
    nice -n 19 node --import tsx --import "./$SETUP" "$1" 2>&1
}
HNC() { # arnés sin hostilidad (línea base)
  local d; d=$(mktemp -d "$TMPD/h.XXXXXX")
  EQ6B_DIR="$d" EQ6C_DIR="$d" nice -n 19 node --import tsx "$1" 2>&1
}

FILES=(apps/replay-service/tests/service-bootstrap.test.ts apps/streamer/tests/record-dir.test.ts
  apps/streamer/tests/secret-surfaces.test.ts infrastructure/tests/docker-proxy-privilege.test.ts
  tests/eq6b/key-surfaces.ts tests/eq6c/argv-harness.ts)
if ! git diff --quiet -- "${FILES[@]}"; then echo "ABORTA: hay cambios sin commitear"; exit 2; fi

fail=0
apply() { # fichero old new
  python3 - "$1" "$2" "$3" <<'EOF'
import sys
f, old, new = sys.argv[1:4]
s = open(f).read()
assert s.count(old) == 1, f"patrón no único/ausente en {f}: {old}"
open(f, "w").write(s.replace(old, new))
EOF
}
base_vitest() {
  local out rc; out=$(VT "$1"); rc=$?
  if [ "$rc" -ne 0 ] || ! echo "$out" | grep -Eq "Tests +[1-9][0-9]* passed"; then
    echo "BASE $1: NO verde o SIN-EJECUCIÓN (rc=$rc)"; echo "$out" | tail -15; fail=1; return 1
  fi
  echo "BASE $1 rc=$rc"
}
mut_vitest() { # nombre fichero test-esperado old new
  local name=$1 f=$2 expect=$3 out rc
  apply "$f" "$4" "$5" || { echo "MUTANTE $name: no se pudo aplicar"; fail=1; git checkout -q -- "$f"; return; }
  out=$(VT "$f"); rc=$?
  git checkout -q -- "$f"
  if [ "$rc" -ne 0 ] && echo "$out" | grep -q "FAIL .*$expect"; then echo "MUTANTE $name: MUERTO por «$expect» (rc=$rc)"
  else echo "MUTANTE $name: SUPERVIVIENTE (rc=$rc, esperaba «$expect»)"; fail=1; fi
}
# Arneses: sus controles positivos están en rojo por causa ajena a los puertos (FLK-P08, igual en
# c419ea88), así que no se exige FALLOS=0. Firma = llegó a la tabla con /control/start 200 + FALLOS=n.
# BASE: bajo el entorno hostil, la firma es la de su línea base SIN hostilidad. MUTANTE: firma distinta
# y con huella de que no mide a su streamer.
HUELLA_ARNES='EADDRINUSE|ECONNREFUSED|ECONNRESET|other side closed|no arrancó'
harness_sig() {
  echo "$1" | grep -Eq '/control/start( status)? \| 200' || { echo NO-ARRANCA; return; }
  echo "$1" | grep -E '^FALLOS=' | tail -1
}
SIG_B=""
base_harness() {
  local out rc sig
  out=$(S9_REPRO_THIEF=0 HNC "$1"); rc=$?; SIG_B=$(harness_sig "$out")
  [ "$SIG_B" = NO-ARRANCA ] && { echo "BASE $1: la línea base sin hostilidad no arranca (rc=$rc)"; fail=1; return 1; }
  out=$(HN "$1"); rc=$?; sig=$(harness_sig "$out")
  if [ "$sig" != "$SIG_B" ] || ! echo "$out" | grep -q "\[repro-puertos\] ocupado"; then
    echo "BASE $1 (entorno hostil): $sig ≠ línea base $SIG_B (rc=$rc)"; echo "$out" | tail -8; fail=1; return 1
  fi
  echo "BASE $1 (entorno hostil) = línea base $SIG_B"
}
mut_harness() { # nombre fichero old new
  local name=$1 f=$2 out rc sig
  apply "$f" "$3" "$4" || { echo "MUTANTE $name: no se pudo aplicar"; fail=1; git checkout -q -- "$f"; return; }
  out=$(HN "$f"); rc=$?
  git checkout -q -- "$f"
  sig=$(harness_sig "$out")
  if [ "$sig" != "$SIG_B" ] && echo "$out" | grep -Eq "$HUELLA_ARNES"; then
    echo "MUTANTE $name: MUERTO ($sig ≠ línea base $SIG_B; huella: $(echo "$out" | grep -Em1 -o ".{0,30}($HUELLA_ARNES).{0,30}"))"
  else echo "MUTANTE $name: SUPERVIVIENTE ($sig, rc=$rc)"; fail=1; fi
}

if [ "$ONLY" != harness ]; then
  F=apps/replay-service/tests/service-bootstrap.test.ts
  base_vitest "$F" && mut_vitest R1-replay-un-intento "$F" "PUERTO: si el puerto elegido ya lo ocupa otro" \
    "      timeoutMs: 30_000," "      timeoutMs: 30_000,
      maxAttempts: 1,"
  F=apps/streamer/tests/record-dir.test.ts
  base_vitest "$F" && mut_vitest R2-record-dir-un-intento "$F" "PUERTO: si el puerto elegido ya lo ocupa otro" \
    "      timeoutMs: 30_000," "      timeoutMs: 30_000,
      maxAttempts: 1,"
  F=apps/streamer/tests/secret-surfaces.test.ts
  base_vitest "$F" && mut_vitest R3-secret-surfaces-un-intento "$F" "PUERTO: si el puerto elegido ya lo ocupa otro" \
    "      timeoutMs: 30_000," "      timeoutMs: 30_000,
      maxAttempts: 1,"
  F=infrastructure/tests/docker-proxy-privilege.test.ts
  if base_vitest "$F"; then
    mut_vitest R4-bundle-copiado-un-intento "$F" "el bundle copiado se relanza" \
      "        timeoutMs: 15_000," "        timeoutMs: 15_000,
        maxAttempts: 1,"
    mut_vitest R5-bundle-sandbox-un-intento "$F" "en el sandbox, si el puerto elegido" \
      "attempt >= 5) return" "attempt >= 1) return"
  fi
fi

if [ "$ONLY" != vitest ]; then
  F=tests/eq6b/key-surfaces.ts
  base_harness "$F" && mut_harness H1-eq6b-puerto-sorteado "$F" \
    "const s = await startStreamer(env);" \
    "const s = await startStreamer(env, { pickPort: async () => 21000 + Math.floor(Math.random() * 20000), maxAttempts: 1 });"
  F=tests/eq6c/argv-harness.ts
  base_harness "$F" && mut_harness H2-eq6c-puerto-sorteado "$F" \
    '    STREAMER_XVFB_ON_DEMAND: "0",
  });' \
    '    STREAMER_XVFB_ON_DEMAND: "0",
  }, { pickPort: async () => 22000 + Math.floor(Math.random() * 20000), maxAttempts: 1 });'
fi

git diff --quiet -- "${FILES[@]}" || { echo "ÁRBOL SUCIO tras los mutantes"; fail=1; }
[ "$fail" -eq 0 ] && echo "TODOS LOS MUTANTES MUERTOS, árbol limpio" || echo "HAY FALLOS"
exit "$fail"
