#!/usr/bin/env bash
# Humo post-despliegue a través del gateway (sólo lecturas). Sale con 1 si algo no responde.
# Uso: smoke.sh <base_url>   p. ej. smoke.sh https://arena.example.org
#
# TD-020 · no basta con el código HTTP: la web contesta 200 a cualquier ruta desconocida, así que
# cada línea exige además el cuerpo del servicio que dice comprobar.
# NO cubre lo que el gateway no publica (workers, replay-service, bot-manager, streamer, copias):
# eso está en `docker compose ps` y en Administración → Estado y avisos.
set -euo pipefail

BASE="${1:?uso: smoke.sh <base_url>}"
BASE="${BASE%/}"
fail=0

# check <qué> <ruta> <expresión que debe cumplir el cuerpo>
check() {
  local what="$1" path="$2" expect="$3" out code body
  out=$(curl -ks --max-time 10 -w '\n%{http_code}' "$BASE$path") || out=$'\n000'
  code="${out##*$'\n'}"
  body="${out%$'\n'*}"
  if [ "$code" != 200 ]; then
    echo "FALLO $what: $BASE$path → $code (esperado 200)"
    fail=1
  elif ! [[ "$body" =~ $expect ]]; then
    echo "FALLO $what: $BASE$path → 200, pero no contesta $what"
    fail=1
  else
    echo "OK    $what: $BASE$path"
  fi
}

check "el gateway" /healthz '^ok[[:space:]]*$'
check "la API" /api/v1/healthz '"service":"api"'
# /healthz de la API no consulta la base de datos; esta lectura pública, sí.
check "la base de datos" /api/v1/auth/registration '"open":(true|false)'
check "la web" / '<div id="root"'

exit $fail
