# Panel web (E7 · T7.4): SPA de React+Vite. No es un servicio Node — se compila
# a estáticos y los sirve nginx. Por eso no usa node-service/Dockerfile.
# Contexto de build: raíz del repo.
FROM node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS build

WORKDIR /app
COPY package.json package-lock.json tsconfig.json vitest.config.ts ./
COPY packages ./packages
COPY sdks/javascript ./sdks/javascript
RUN npm ci --ignore-scripts

COPY apps/web ./apps/web
# UX-EDITOR · el editor de mapas ejecuta en el navegador el validador PURO del
# servidor (sin dependencias de Node); sólo hace falta su código fuente.
# Guarda: apps/web/tests/map-editor-web-image.test.ts.
COPY apps/map-service/src/validate ./apps/map-service/src/validate
# EQ3 · el Centro de Ayuda (apps/web/src/help/sources.ts) EMBEBE en build sus
# fuentes de verdad: registro de modos y versión del motor, versión del SDK que
# lleva la imagen de runtime (sdk-wheel.lock), versión y bot tutorial del SDK de Python y los bots de
# ejemplo (packages/ y sdks/javascript ya están arriba). Sólo ficheros sueltos.
# Guarda: apps/web/tests/eq3-help-sources.test.ts.
COPY apps/arena-engine/src/sim/modes.ts ./apps/arena-engine/src/sim/modes.ts
COPY apps/arena-engine/src/engine-deps.json ./apps/arena-engine/src/engine-deps.json
COPY runtimes/python/sdk-wheel.lock ./runtimes/python/sdk-wheel.lock
COPY sdks/python/pyproject.toml ./sdks/python/pyproject.toml
COPY sdks/python/arena_sdk/__init__.py ./sdks/python/arena_sdk/__init__.py
COPY sdks/python/tests/_tutorial_bot.py ./sdks/python/tests/_tutorial_bot.py
COPY example-bots/javascript/gunner.js example-bots/javascript/miner.js ./example-bots/javascript/
COPY example-bots/python/explorer.py example-bots/python/defender.py ./example-bots/python/
# EQ2 · documento canónico de reglas (lo embebe el Centro de Ayuda, apps/web/src/help/sections/rules.tsx).
COPY docs/user/rules.json ./docs/user/rules.json
# W-18 · Mi cuenta → exportar e importar bots y equipos: mismo código que scripts/portable/portable.mjs.
COPY scripts/portable/lib ./scripts/portable/lib
RUN npx vite build apps/web

FROM nginx:1.30.9-alpine3.24@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce
COPY infrastructure/docker/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 3000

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
ARG SERVICE_NAME=web
ENV BUILD_COMMIT=${BUILD_COMMIT} \
    BUILD_DATE=${BUILD_DATE} \
    SERVICE_NAME=${SERVICE_NAME}
LABEL org.opencontainers.image.revision="${BUILD_COMMIT}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.title="${SERVICE_NAME}" \
      org.opencontainers.image.source="https://github.com/pjclavero/s9-ai-arena"

# ADR-016 - imagen nginx: /version se sirve como fichero estatico generado
# en el build (no hay proceso Node que lo componga). Lo publica el
# `location = /version` de la conf correspondiente.
RUN printf '{"service":"%s","commit":"%s","builtAt":"%s"}' \
      "${SERVICE_NAME}" "${BUILD_COMMIT}" "${BUILD_DATE}" > /usr/share/nginx/html/version.json \
 && chmod 0644 /usr/share/nginx/html/version.json
