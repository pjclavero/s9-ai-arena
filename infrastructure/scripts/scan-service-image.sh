#!/usr/bin/env bash
# TD-031 · Escaneo de UNA imagen de servicio ya construida (lo usa `build-images` en ci.yml).
#
#   scan-service-image.sh <imagen>            imagen local o de un registro
#   scan-service-image.sh --input <fichero>   imagen exportada con `docker save` o buildx
#
# Bloquea (exit 1) si hay alguna CRITICAL con arreglo publicado. Las HIGH con arreglo salen en la
# tabla del registro, pero no bloquean. Requiere trivy y node.
#
# El veredicto sale del informe y lo da scan-gate.mjs (ADR-018): si no se pudo escanear, también
# bloquea, con su nombre. Sólo se reintenta un escaneo que no se pudo hacer, nunca un hallazgo.
set -euo pipefail

GATE="$(cd "$(dirname "$0")" && pwd)/scan-gate.mjs"
ESPERA_S="${S9_SCAN_ESPERA_S:-20}"
[ "$#" -ge 1 ] || { echo "uso: scan-service-image.sh <imagen> | --input <fichero>" >&2; exit 2; }
command -v trivy >/dev/null 2>&1 || { echo "ERROR: trivy no está instalado: no hay escaneo" >&2; exit 2; }

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
informe="$dir/trivy.json"

export S9_TRIVY_OUTCOME=failure
for intento in 1 2 3; do
  rm -f "$informe"
  if trivy image --quiet --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 0 \
    --format json --output "$informe" "$@"; then
    S9_TRIVY_OUTCOME=success
    break
  fi
  echo "::warning::trivy no pudo escanear $* (intento $intento de 3)"
  [ "$intento" = 3 ] || sleep "$ESPERA_S"
done

[ "$S9_TRIVY_OUTCOME" = failure ] || trivy convert --quiet --format table "$informe" || true
node "$GATE" clasificar trivy "$informe" --exigir --severidades=CRITICAL
