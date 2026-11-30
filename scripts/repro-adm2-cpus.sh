#!/usr/bin/env bash
# Reproducción DETERMINISTA del flaky ADM2_LIMITES_DE_BATALLA (CI de #362: `cpus` 0,5 en vez de 1) y su mutante.
#
# Carrera: el test escribe guard_factor, memory_mib y concurrency por la API y, AL FINAL, `worker.bots.cpus`
# directamente en la tabla; el `until` sólo esperaba a factor y concurrencia. Si un sondeo del lector (cada
# 50 ms) cae entre el PATCH de concurrencia y esa última escritura, el `until` se cumple con cpus aún en 0,5.
# Aquí se RETRASA a propósito esa última escritura (S9_REPRO_CPUS_DELAY_MS, 400 ms ≫ 50 ms) en copias
# temporales del test:
#   ANTERIOR ($BASE)            ⇒ ROJO con la huella `"cpus": 0.5`
#   ACTUAL                      ⇒ VERDE (≥1 test ejecutado)
#   MUTANTE (sin la condición de cpus en el `until`) ⇒ ROJO con la misma huella
# Uso: BASE=<sha anterior al arreglo> scripts/repro-adm2-cpus.sh   (PostgreSQL embebido: es una tanda pesada)
set -u
cd "$(dirname "$0")/.."
BASE=${BASE:?define BASE=<sha anterior al arreglo>}
F=apps/tournament-worker/src/adm2-worker-limits.test.ts
DIR=$(dirname "$F")
T=ADM2_LIMITES_DE_BATALLA
export S9_REPRO_CPUS_DELAY_MS=${S9_REPRO_CPUS_DELAY_MS:-400}
VT() { nice -n 19 node node_modules/vitest/vitest.mjs run --maxWorkers=1 "$1" -t "$T" 2>&1; }

# Inserta el retraso justo antes de la última escritura (y, para el mutante, quita la condición de cpus).
mk() { # origen destino [mutante]
  python3 - "$1" "$2" "${3:-}" <<'PY'
import sys
src, dst, mut = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(src).read()
w = '    await setRaw("worker.bots.cpus", 1);'
assert s.count(w) == 1, "no se encuentra la última escritura (worker.bots.cpus)"
s = s.replace(w, '    await sleep(Number(process.env.S9_REPRO_CPUS_DELAY_MS ?? "400")); // REPRO: retrasa la ÚLTIMA escritura\n' + w)
if mut:
    c = " &&\n        limits.botLimits().cpus === 1,"
    assert s.count(c) == 1, "no se encuentra la condición de cpus en el until"
    s = s.replace(c, ",")
open(dst, "w").write(s)
PY
}

fail=0
judge() { # nombre esperado(rojo|verde) rc salida
  local name=$1 want=$2 rc=$3 out=$4
  if [ "$want" = rojo ]; then
    if [ "$rc" -ne 0 ] && echo "$out" | grep -q '"cpus": 0.5'; then
      echo "$name: ROJO como se esperaba (rc=$rc; huella: $(echo "$out" | grep -m1 -o '.\{0,10\}"cpus": 0.5.\{0,5\}'))"
    else echo "$name: NO rojo por la carrera (rc=$rc)"; echo "$out" | grep -E "FAIL|Error|passed|failed" | head -6; fail=1; fi
  else
    if [ "$rc" -eq 0 ] && echo "$out" | grep -Eq "Tests +[1-9][0-9]* passed"; then echo "$name: VERDE como se esperaba (rc=$rc)"
    else echo "$name: NO verde (rc=$rc)"; echo "$out" | grep -E "FAIL|Error|passed|failed" | head -6; fail=1; fi
  fi
}

old="$DIR/zz-repro-adm2-old.test.ts"; new="$DIR/zz-repro-adm2-new.test.ts"; mut="$DIR/zz-repro-adm2-mut.test.ts"
git show "$BASE:$F" >"$old.src" && mk "$old.src" "$old"; rm -f "$old.src"
mk "$F" "$new"
mk "$F" "$mut" mutante
out=$(VT "$old"); rc=$?; judge "ANTERIOR ($BASE) con retraso" rojo "$rc" "$out"
out=$(VT "$new"); rc=$?; judge "ACTUAL con retraso" verde "$rc" "$out"
out=$(VT "$mut"); rc=$?; judge "MUTANTE sin la condición de cpus, con retraso" rojo "$rc" "$out"
rm -f "$old" "$new" "$mut"
git status --porcelain | grep -q "zz-repro-adm2" && { echo "ÁRBOL SUCIO"; fail=1; }
[ "$fail" -eq 0 ] && echo "REPRODUCCIÓN ADM2 OK" || echo "HAY FALLOS"
exit "$fail"
