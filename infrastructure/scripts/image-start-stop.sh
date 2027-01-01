#!/usr/bin/env bash
# TD-031 · Arranque y parada de un servicio Node DENTRO de su imagen (lo usa `build-images` en ci.yml).
#
#   image-start-stop.sh <api|tournament-worker|replay-service|arena-engine> <imagen>
#
# Comprueba: queda sano; corre un solo proceso node y nada de npm; el proceso 1 recoge los huérfanos; `docker stop`
# termina dentro del plazo, sin SIGKILL. Todo en una red propia sin salida, que se borra al acabar.
set -euo pipefail

svc="${1:?servicio}"
img="${2:?imagen}"
RAIZ="$(cd "$(dirname "$0")/../.." && pwd)"
PLAZO_S=10
id="s9iss-$$"
trap 'docker rm -f "$id" "$id-pg" >/dev/null 2>&1; docker network rm "$id" >/dev/null 2>&1' EXIT

fallo() {
  echo "::error::$svc: $1"
  docker logs --tail 40 "$id" 2>&1 || true
  exit 1
}
# espera <segundos> <orden...>
espera() {
  local fin=$((SECONDS + $1))
  shift
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$fin" ] || return 1
    sleep 1
  done
}

docker network create --internal "$id" >/dev/null
# Credencial de usar y tirar de una base que sólo existe en esta red.
entorno=(-e ARENA_DEV_INSECURE_SECRETS=1 -e "DATABASE_URL=postgres://arena:prueba@$id-pg:5432/arena")
case "$svc" in
  api) entry=apps/api/src/server.ts sano='wget -qO- http://127.0.0.1:8080/healthz' ;;
  tournament-worker) entry=apps/tournament-worker/src/main.ts sano='test -s /tmp/heartbeat' ;;
  replay-service) entry=apps/replay-service/src/main.ts sano='wget -qO- http://127.0.0.1:8083/healthz' ;;
  arena-engine) entry=apps/arena-engine/src/service.ts sano='wget -qO- http://127.0.0.1:8081/healthz' ;;
  *) fallo "servicio desconocido" ;;
esac

if [ "$svc" != arena-engine ]; then
  pg="$(grep -oE 'postgres:[^ ]+@sha256:[0-9a-f]{64}' "$RAIZ/infrastructure/docker-compose.yml" | head -1)"
  docker run -d --name "$id-pg" --network "$id" -e POSTGRES_USER=arena -e POSTGRES_PASSWORD=prueba "$pg" >/dev/null
  espera 60 docker exec "$id-pg" pg_isready -h 127.0.0.1 -U arena -d arena || fallo "PostgreSQL no arranca"
  # De paso prueba el atajo `npx tsx` de las órdenes documentadas.
  docker run --rm --name "$id" --network "$id" "${entorno[@]}" "$img" npx tsx apps/api/src/db/cli.ts migrate ||
    fallo "las migraciones no se aplican desde la imagen"
  # `seed` crea cuentas con contraseña conocida: dentro de una imagen se niega, y por ese motivo.
  rc=0
  salida="$(docker run --rm --name "$id" --network "$id" "${entorno[@]}" "$img" npx tsx apps/api/src/db/cli.ts seed 2>&1)" || rc=$?
  { [ "$rc" = 2 ] && grep -q 'sólo para desarrollo' <<<"$salida"; } || fallo "la imagen admite cli.ts seed (código $rc)"
fi

docker run -d --name "$id" --network "$id" --tmpfs /tmp "${entorno[@]}" -e SERVICE_ENTRY="$entry" "$img" >/dev/null
espera 90 docker exec "$id" sh -c "$sano" || fallo "no queda sano"

procesos="$(docker exec "$id" ps -o pid,stat,args)"
echo "$procesos"
[ "$(grep -cE '[0-9] +\S+ +(\S*/)?node ' <<<"$procesos")" = 1 ] || fallo "se esperaba un solo proceso node"
! grep -qE 'npm|npx|\.bin/tsx' <<<"$procesos" || fallo "queda npm o la CLI de tsx en marcha"
docker stats --no-stream --format "$svc: {{.MemUsage}}, {{.PIDs}} hilos" "$id"

# Un huérfano: su padre termina y él acaba después. Si el proceso 1 no lo recoge, queda como zombi (Z).
docker exec "$id" sh -c '(sleep 1 &) ; exit 0'
sleep 3
procesos="$(docker exec "$id" ps -o stat,args)"
! grep -E '^ *Z' <<<"$procesos" || fallo "quedan procesos zombis"

inicio=$SECONDS
docker stop -t "$PLAZO_S" "$id" >/dev/null
rc="$(docker inspect -f '{{.State.ExitCode}}' "$id")"
echo "$svc: parado en $((SECONDS - inicio)) s, código $rc"
[ "$rc" != 137 ] || fallo "docker stop acabó en SIGKILL"
