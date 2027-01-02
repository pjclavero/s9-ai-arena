#!/usr/bin/env bash
# v2x:I · Prueba los SDK de este commit dentro de las imágenes de bots, sin publicar nada.
# Lo lanza .github/workflows/sdk-containers.yml en un runner efímero. Explicación: docs/technical/sdk-en-contenedores.md.
#
#   run.sh prepare <carpeta> rama      construye las imágenes, las sube a un registro local y escribe <carpeta>/DIGESTS.lock
#   run.sh prepare <carpeta> fijadas   usa las ya publicadas que fija runtimes/DIGESTS.lock: la prueba de después de publicar
#   run.sh cleanup
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REGISTRY_IMAGE=registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373
REGISTRY_NAME=s9-sdk-registry
REGISTRY=localhost:5000
RUNTIMES="python node"

build() {
  local lock="$1" rt ref base digest
  # Sólo en esta máquina: el digest de una imagen existe cuando está en un registro.
  docker run -d --name "$REGISTRY_NAME" -p 127.0.0.1:5000:5000 "$REGISTRY_IMAGE" >/dev/null
  for rt in $RUNTIMES; do
    ref="$REGISTRY/bot-runtime-$rt"
    # El mismo Dockerfile, contexto y opciones que runtimes-publish.yml.
    docker buildx build --provenance=false --load -f "runtimes/$rt/Dockerfile" -t "$ref:sdk" .
    docker push -q "$ref:sdk" >/dev/null
    digest="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$ref:sdk" | grep -F "$ref@" | head -1)"
    [[ "$digest" =~ @sha256:[0-9a-f]{64}$ ]] || { echo "sin digest para $rt" >&2; exit 1; }
    base="$(awk -v r="$rt" '$1 == r { print $2 }' runtimes/DIGESTS.lock)"
    echo "$rt $base $digest" >>"$lock"
  done
}

prepare() {
  local out="${1:?falta la carpeta de salida}" lock
  mkdir -p "$out"
  lock="$out/DIGESTS.lock"
  : >"$lock"
  cd "$ROOT"
  bash scripts/ops/pull-runtime-images.sh --lock tests/sdk-containers/SDK-ANTERIOR.lock
  case "${2:-}" in
    rama) build "$lock" ;;
    fijadas)
      cp runtimes/DIGESTS.lock "$lock"
      bash scripts/ops/pull-runtime-images.sh --lock "$lock"
      ;;
    *) echo "di qué imágenes: rama | fijadas" >&2; exit 2 ;;
  esac

  # Sin salida a Internet, como en el despliegue. El motor corre en el anfitrión, al que se llega por la puerta de enlace.
  docker network create --internal arena >/dev/null
  docker network inspect --format '{{(index .IPAM.Config 0).Gateway}}' arena >"$out/engine-host"
  grep -v "^#" "$lock"
}

cleanup() {
  docker ps -aq --filter 'name=^bot-' | xargs -r docker rm -f >/dev/null
  docker rm -f "$REGISTRY_NAME" >/dev/null 2>&1 || true
  docker network rm arena >/dev/null 2>&1 || true
}

# Borra todos los contenedores de bots y la red de la máquina: sólo vale en una que no tenga nada más.
[ "${CI:-}" = true ] || { echo "run.sh: sólo en una máquina de CI" >&2; exit 2; }

case "${1:-}" in
  prepare) prepare "${2:-}" "${3:-}" ;;
  cleanup) cleanup ;;
  *) echo "uso: run.sh prepare <carpeta> rama|fijadas | cleanup" >&2; exit 2 ;;
esac
