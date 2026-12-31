# arena-engine (dosier 6.2): motor determinista + servidor de protocolo arena/1.
# Contexto de build: raíz del repo.
#
# El motor (apps/arena-engine/src/sim) y el ProtocolServer (protocol-server.ts)
# existen y están probados. El entrypoint de SERVICIO de larga duración
# (apps/arena-engine/src/service.ts, B1) es el que fija el Compose por
# defecto (SERVICE_ENTRY); la CLI (cli.ts, una batalla y termina) sigue
# disponible como valor por defecto de esta imagen para uso auditable manual.
FROM node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75

WORKDIR /app

COPY package.json package-lock.json tsconfig.json vitest.config.ts ./
COPY packages ./packages
COPY sdks/javascript ./sdks/javascript
# TD-031 · Sin dependencias de desarrollo, npm, corepack ni yarn en la imagen: el servicio no los usa y arrastran vulnerabilidades propias. En el
# mismo RUN, para que su caché no quede en la capa. `npx` es un atajo que sólo entiende `npx tsx <fichero>`.
RUN npm ci --omit=dev --ignore-scripts \
 && rm -rf /root/.npm /opt/yarn-* /usr/local/lib/node_modules \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY infrastructure/docker/node-service/npx /usr/local/bin/npx

COPY apps/arena-engine ./apps/arena-engine
# service.ts (B1) importa por ruta relativa
# apps/bot-manager/src/container-battle.js y .../container-runner.js: el
# entrypoint de servicio delega la orquestación de la batalla en el
# bot-manager (R6.2). Es el mismo import cruzado entre apps del monorepo
# que documenta infrastructure/docker/node-service/Dockerfile — aquí se
# copia solo apps/bot-manager (no apps/ completo) porque arena-engine no
# necesita el resto (api, web, gateway...). Sin este COPY la imagen arranca
# y muere con ERR_MODULE_NOT_FOUND en el primer import cruzado.
COPY apps/bot-manager ./apps/bot-manager
# V1 REPLAYS PR-4b · la CLI (cli.ts, CMD por defecto) graba y verifica replays en S9R/1, cuyo
# formato vive en apps/replay-service (import() en `run --out` y `verify`). Sin este COPY esos
# subcomandos morían con ERR_MODULE_NOT_FOUND (revisión de #345, P2-1).
COPY apps/replay-service ./apps/replay-service
COPY maps ./maps

# B13 · Aquí NO se siembra ningún directorio de datos, y es deliberado.
# B7 añadió `mkdir -p /data/replays /data/logs` porque este servicio montaba
# esos volúmenes y podía ser el primero en crearlos (root:root) para quien sí
# escribe en ellos. B13 comprobó que arena-engine no toca /data en NINGÚN
# archivo y le retiró los tres montajes en el Compose: sin montajes, sembrar
# directorios en la imagen sería código muerto que solo confunde sobre quién es
# el dueño del volumen.

USER node

ENV APP_PATH=apps/arena-engine \
    SERVICE_ENTRY=apps/arena-engine/src/cli.ts
# TD-081 · El shell es el PID 1 y hace de init mínimo: pasa la señal de `docker stop` al servicio (antes no llegaba y
# cada parada acababa en SIGKILL a los 10 s), recoge en `wait` los procesos huérfanos, cosa que node no hace, y sale
# con el código del servicio. Así no depende de `init: true` en el Compose del servidor.
CMD if [ -f "$SERVICE_ENTRY" ]; then \
      node --import tsx "$SERVICE_ENTRY" & p=$!; s=0; trap 's=1; kill -TERM "$p"' TERM INT; \
      wait "$p"; rc=$?; while [ "$s" = 1 ]; do s=0; wait "$p"; rc=$?; done; exit "$rc"; \
    else echo "{\"level\":\"error\",\"service\":\"$APP_PATH\",\"msg\":\"SERVICE_ENTRY $SERVICE_ENTRY no existe: revisa el entrypoint del servicio en el Compose\"}" && exit 1; fi

# -- ADR-016 - IDENTIDAD DE BUILD (procedencia de imagen) ---------------------
# Va AL FINAL a proposito: un ARG invalida la cache de todas las capas que le
# siguen, y estos tres valores cambian en CADA build. Puestos aqui, cambiar de
# commit no obliga a repetir `npm ci` ni los COPY.
#
# Por que existe: dos incidentes reales (docs/decisiones/ADR-016-identidad-de-build.md).
# Uno construyo el arbol VIEJO y lo etiqueto con el commit NUEVO; el gate de
# entonces solo comparaba "imagen declarada == imagen desplegada", una
# tautologia cuando la etiqueta miente. Con esto el commit VIAJA DENTRO de la
# imagen: como ENV (lo lee el proceso y lo sirve en /version) y como LABEL OCI
# (lo lee `docker image inspect` sin arrancar nada).
ARG BUILD_COMMIT=unknown
ARG BUILD_DATE=unknown
ARG SERVICE_NAME=arena-engine
ENV BUILD_COMMIT=${BUILD_COMMIT} \
    BUILD_DATE=${BUILD_DATE} \
    SERVICE_NAME=${SERVICE_NAME}
LABEL org.opencontainers.image.revision="${BUILD_COMMIT}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.title="${SERVICE_NAME}" \
      org.opencontainers.image.source="https://github.com/pjclavero/s9-ai-arena"
