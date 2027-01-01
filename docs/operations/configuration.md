# Configuración

## Resumen

Referencia de las variables de configuración de una instalación: dónde se definen, qué servicio
las lee, su valor por defecto y si son obligatorias. Contrastada con
`infrastructure/docker-compose.yml`, `infrastructure/.env.example` y el código; verificado en `27f70bb` (octubre de 2026), sin re-leer entera en `e3bf2fa` (2026-11-02).
Ningún valor secreto aparece aquí.

## Índice

- [Cómo funciona](#cómo-funciona)
- [Funciones de V1 habilitadas y deshabilitadas](#funciones-de-v1-habilitadas-y-deshabilitadas)
- [Variables de interpolación del compose (`infrastructure/.env`)](#variables-de-interpolación-del-compose-infrastructureenv)
- [Variables fijadas por el compose dentro de los contenedores](#variables-fijadas-por-el-compose-dentro-de-los-contenedores)
- [Variables que el código lee pero el compose NO pasa](#variables-que-el-código-lee-pero-el-compose-no-pasa)
- [Secretos](#secretos)
- [Configuración del host (fuera del compose)](#configuración-del-host-fuera-del-compose)
- [Variables sólo de desarrollo y tests](#variables-sólo-de-desarrollo-y-tests)
- [Errores / limitaciones](#errores--limitaciones)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

## Cómo funciona

- `infrastructure/.env` (copia de `infrastructure/.env.example`) sirve **sólo para interpolar**
  `${VAR}` en el compose. El compose **no** usa `env_file:`: una variable puesta en `.env` llega
  a un contenedor únicamente si el bloque `environment:` de ese servicio la referencia.
- Los secretos nunca van en `.env`: se montan como ficheros en `/run/secrets/<nombre>` y el código
  lee la variable `*_FILE` correspondiente.
- El `.env.example` de la **raíz** del repositorio (`ARENA_PORT`, `TICK_RATE`, `VIEWER_PORT`)
  pertenece al prototipo v1 (`apps/arena-server`, `docker-compose.demo.yml`) y no afecta al stack.

## Funciones de V1 habilitadas y deshabilitadas

Estado de una instalación 0.5.0 recién desplegada con el compose de `main` y el `.env.example`.

| Función | Por defecto | Cómo se cambia |
|---|---|---|
| Batallas TDM (1v1 a 4v4), prácticas, torneos en los formatos de la [guía de torneos](../user/tournaments.md) (individuales y por equipos), inscripción por invitación | **habilitadas** (requieren el proxy de Docker y `DOCKER_PROXY_URL`) | — |
| Replays S9R/1: visor, verificación y exportación | **habilitados** | — |
| Administración web de un solo administrador: usuarios, sesiones, 2FA, kit de recuperación, ajustes, cola y batallas, replays, backups, mantenimiento, estado del sistema, moderación, catálogo y mapas | **habilitada** | — |
| Ejecutor de órdenes de Backups (contenedor `backup`) | **encendido** | sólo con un override de compose que pase `S9_ADMIN_EXECUTOR_ENABLED: "0"` al servicio `backup` (ponerlo en `.env` **no** tiene efecto: el compose no la entrega); ver [backup.md](backup.md#desde-la-web-administración--backups). Apagado, la pantalla Backups no puede encargar nada |
| Batallas simultáneas | **1** | Ajustes → «Servicio de batallas» (en caliente) o `TOURNAMENT_WORKER_CONCURRENCY` mientras no haya valor guardado. **Con el presupuesto de bots de V1 (4 CPU, 0,5 CPU por bot, 8 bots por batalla) sólo cabe 1**: subirla exige cambiar ese presupuesto en el código |
| Limpieza automática de replays (janitor: retención, papelera, purga) | **apagada**: sólo limpia grabaciones parciales e incompletas | Administración → Replays (`replays.janitor.enabled`) |
| Retención automática de grabaciones MP4 del streamer | **apagada** | Administración → Streaming → Grabaciones |
| Streaming (perfil `streaming`, opcional) | servicio arriba si se activa el perfil; **desactivado** en la web y sin arranque automático (`STREAM_AUTOSTART=0`) | Administración → Streaming |
| Espectador público y replays públicos | **apagados** (valor inicial del entorno; después manda la fila de la BD) | Administración → Acceso público |
| Creación de batallas de captura de bandera (CTF) | **bloqueada** (temporal) | Administración → Ajustes → Captura de bandera (en caliente) o `S9_CTF_PRACTICE_ENABLED=1` en `api` y `tournament-worker` mientras no haya valor guardado. Bloqueada, las que ya estaban en la cola esperan sin ejecutarse. Con un compose que no pase la variable al `tournament-worker`, éste la da por bloqueada: actualiza el compose o guarda el valor en la web |
| CTF y control de zona en torneos | **fuera de V1** (400 `tournament_mode_not_allowed`) | no configurable |
| `POST /run` de arena-engine y ejecución por la API (vías legadas) | **apagados** | no encender en producción (`ARENA_ENGINE_RUN_ENABLED`, `S9_ENABLE_REAL_BATTLE_RUNS`) |
| Métricas Prometheus de la API y del worker | **apagadas** | `S9_METRICS_ENABLED`; el perfil `observability` es aparte |
| Reset previo a V1 (borra el historial competitivo) | disponible **una sola vez**, sólo en modo mantenimiento y con copia verificada | Administración → Mantenimiento |

## Variables de interpolación del compose (`infrastructure/.env`)

| Variable | Usada por | Por defecto (compose) | Obligatoria | Notas |
|---|---|---|---|---|
| `TAG` | todas las imágenes propias | `latest` | **sí** | fija `sha-<commit>`; `latest` no se publica |
| `<SERVICIO>_TAG` (`API_TAG`, `WEB_TAG`, `GATEWAY_TAG`, `ARENA_ENGINE_TAG`, `REPLAY_SERVICE_TAG`, `BOT_MANAGER_TAG`, `BOT_RUNTIME_TAG`, `STREAMER_TAG`, `TOURNAMENT_WORKER_TAG`) | ese servicio | `${TAG}` | no | override por servicio; sólo reproducible si vive en `.env` ([upgrades.md](upgrades.md#override-de-versión-por-servicio)) |
| `BACKUP_TAG` | `backup` | `latest` | **sí** | no sigue a `TAG` a propósito |
| `IMAGE_PREFIX` | todas las imágenes propias | `ghcr.io/pjclavero/s9-ai-arena` | no | registro alternativo o imágenes locales |
| `COMPOSE_PROFILES` | Compose | — | no | `production,streaming`; se ignora si se pasa cualquier `--profile` en la línea de órdenes |
| `S9_DOMAIN` | `gateway` (entorno) | `arena.local` | sí (readiness lo exige) | el gateway no lo usa en `server_name` (`_`) |
| `HTTP_PORT` / `HTTPS_PORT` | `gateway` (puertos publicados) | `80` / `443` | no | único servicio con puertos al host |
| `GATEWAY_CONF` | `gateway` (fichero montado) | `nginx.conf` | no | `nginx-behind-proxy.conf` detrás de proxy ([networking.md](networking.md)) |
| `TRUST_PROXY_HOPS` | `api` | `1` | no | entero `0..8`; inválido → la API no arranca; `2` detrás de un proxy inverso |
| `DATABASE_URL` | `api`, `tournament-worker`, `bot-build-worker`, `replay-service`, `db-setup` | vacío | no | vacío = Postgres del stack vía `PGHOST`; con perfil `external-db` apunta a un PostgreSQL externo. Con sólo esta, todos comparten usuario |
| `API_DATABASE_URL`, `WORKER_DATABASE_URL`, `BUILD_WORKER_DATABASE_URL`, `REPLAY_DATABASE_URL`, `ADMIN_DATABASE_URL` | el servicio de cada una; la última, `db-setup` | `${DATABASE_URL}` | no | base externa con un usuario por servicio ([upgrades.md](upgrades.md#un-rol-de-base-de-datos-por-servicio)) |
| `ARENA_ENGINE_URL` | `api` | `http://arena-engine:8081` | no | la API sólo la usa para preguntar la versión del servicio en **Versiones y comprobaciones**; no le pide batallas |
| `S9_ENABLE_REAL_BATTLE_RUNS` | `api` | vacío (apagado) | no | **legado**: sólo cambia `realBattleRuns.enabled` en `/system/status`; `POST /battles/{id}/run` ya sólo delega en la cola |
| `S9_MAX_CONCURRENT_REAL_BATTLE_RUNS` | `api` | vacío | no | sin efecto en la ejecución: limitaba el antiguo `/run` ([TD-074](../roadmap/technical-debt.md#td-074)). La concurrencia real es `TOURNAMENT_WORKER_CONCURRENCY` |
| `REPLAY_SERVICE_URL` | `api` | `http://replay-service:8083` | no | la API sólo la usa para conocer la salud y la versión del servicio; no envía replays |
| `REPLAY_INGEST_REQUIRED` | `api` | vacío | no | camino legado `/run` (apagado): `1` = la batalla es `failed` (la ingesta está retirada desde V1 REPLAYS PR-4b; nunca hay archivo) |
| `DOCKER_PROXY_URL` | `tournament-worker` | vacío (sin defecto a propósito) | **sí** para ejecutar batallas | vacío = el worker NO reclama `run_battle` y lo anuncia al arrancar (`battleExecution: disabled`); con valor, ejecuta cada batalla con el artefacto firmado de cada bot |
| `DOCKER_PROXY_URL` | `bot-build-worker` | `http://docker-proxy.internal:2375` | **sí** para validar bots | sin proxy, todo build se rechaza «sandbox no verificado» |
| `ARENA_ENGINE_RUN_ENABLED` | `arena-engine` | sin definir (**apagado**) | no | interruptor de `POST /run` (vía legada, fuera de V1, a retirar: [TD-074](../roadmap/technical-debt.md#td-074)). Sólo `1`/`true` lo enciende; apagado responde 404 antes de comprobar el secreto. El compose no lo define a propósito: `/run` se salta el límite de concurrencia del worker. No encenderlo en producción |
| `DOCKER_PROXY_URL` | `bot-manager` | `http://docker-proxy.internal:2375` | no | sólo se exige no vacía y se publica en `/healthz`; `bot-manager` no consume el proxy y no está en `bot-control` (desde él es ENETUNREACH). El proxy vive en el host ([docker-proxy.md](docker-proxy.md)) |
| `SANDBOX_STARTUP_TIMEOUT_MS` | `tournament-worker`, `bot-build-worker` | `30000` | no | reloj de **plataforma** del arranque de cada bot ([TD-034](../roadmap/technical-debt.md#td-034)): petición de lanzamiento del contenedor → señal `ready` del bootstrap (create/start de la Engine, runtime, descarga y sha256 del artefacto, SDK). Agotarlo es infraestructura (build: reintento → «no verificable»; batalla: `container_unavailable`, se reintenta), nunca rechazo del bot. Entero `1..600000`; inválido → el sandbox no arranca (build-worker no arranca; tournament-worker no ejecuta batallas y lo anuncia). Subirlo sólo si la Engine es lenta de forma sostenida: no afecta al límite del bot |
| `BOT_EXECUTION_TIMEOUT_MS` | `tournament-worker`, `bot-build-worker` | `5000` | no | reloj del **bot** ([TD-034](../roadmap/technical-debt.md#td-034)): empieza en la señal `ready` (nunca antes) y cubre import del código del usuario, constructor, conexión y HELLO. Agotarlo es culpa del bot (`protocol_test` rechazado / `bot_timeout`). Es también el `handshakeTimeoutMs` del ProtocolServer. Las decisiones tienen su propio límite (`maxDecisionMs`, deadline del protocolo). Entero `1..600000`; inválido → como arriba |
| `TOURNAMENT_WORKER_CONCURRENCY` | `tournament-worker`, `api` | `1` (compose y worker) | no | batallas simultáneas por worker **mientras no se guarde un valor desde la web** (Ajustes → «Servicio de batallas», ADM-2, que manda desde entonces); la API la usa para calcular el presupuesto de CPU y memoria de los bots. Entero `1..16` o `auto`; vacío = `1`; cualquier otra cosa **impide arrancar** el worker (no se degrada). `auto` calcula `min((CPU_cgroup − 0,5) / (0,5·bots), RAM_libre_cgroup / (0,25 GiB·bots + 0,5 GiB))` con `bots` = 8 (una 4v4), leyendo los límites efectivos del cgroup (v2 y v1) y no los del host; en 4 vCPU da 1. Cada bot reserva 0,5 CPU / 256 MiB / 64 PIDs, así que una 4v4 son 4 CPU y 2 GiB de límites más el motor en proceso. El defecto 1 viene de AUD2-10 (3 batallas 4v4 en 4 vCPU provocaron soft lockups en el diagnóstico 0.5.0). Instalaciones existentes: el valor de su `.env` manda; si estaba vacío, el worker pasa ahora a 1. **Advertencia:** los contenedores de bot los crea el docker-proxy fuera del cgroup del worker, así que `auto` es optimista; no lo uses en producción sin medir. Medición y límites: `docs/operations/worker-concurrency.md`. |
| `TOURNAMENT_WORKER_CPU_SAMPLE_MS` | `tournament-worker` | `2000` | no | intervalo del muestreo de CPU de cada contenedor de bot (`GET stats?stream=false` vía docker-proxy). Entero `1000..10000`; inválido impide arrancar. Sólo alimenta `participants.cpu_ms` (informativo, cota inferior); no aplica límites ni decide resultados. Antes era fijo, 500 ms. |
| `SPECTATE_WS_URL` | `api` | `/ws/spectate` | no | base del WebSocket de espectador para el NAVEGADOR: ruta del mismo origen (el cliente la ancla a `wss://` bajo https) o `wss://…`; `ws://` en claro se rechaza con `NODE_ENV=production` |
| `CORS_ORIGIN` | `api` | `http://localhost:5173` | no | mismo defecto que el código; la web es same-origin por el gateway |
| `S9_PUBLIC_SPECTATE_ENABLED` | `api` | vacío (apagado) | no | **sólo valor inicial**: la primera API que arranca sobre una BD sin fila `app_runtime_settings` (migración 021) la crea con este valor; **desde entonces manda la fila**, no el entorno. Se cambia en Administración → «Acceso público / Broadcast» (`PATCH /admin/settings/public-access`, sólo admin), sin reiniciar. Quitar o poner la variable con la fila ya creada **no** cierra ni abre nada. Sin lectura válida de la BD el valor es apagado (fail-closed); el entorno no se usa como fallback. El `tournament-worker` no crea la fila: lee la misma que la API y no mira esta variable |
| `S9_PUBLIC_REPLAYS_ENABLED` | `api` | vacío (apagado) | no | **sólo valor inicial**, igual que el anterior: replays públicos (anónimos) sólo de batallas `finished` mostrables en público (todos los bots `public` o torneo con retransmisión). Para cerrarlos, apágalos en Administración (o `PATCH` con `publicReplaysEnabled: false`), no quites la variable; el gateway ya no sirve `/replays/*` ([TD-004](../roadmap/technical-debt.md#td-004)) |
| `S9_RUNTIME_SETTINGS_REFRESH_MS` | `api`, `tournament-worker` | `5000` | no | cada cuánto relee cada proceso la fila `app_runtime_settings`: es la **latencia máxima** con que un cambio hecho en otro proceso llega a éste (el proceso que lo guarda lo aplica en el acto). Entero `500..60000`; otro valor ⇒ `5000`. Si la BD no responde, el último valor se conserva `3 ×` este tiempo y después ambos ajustes valen apagado |
| `S9_METRICS_ENABLED` | `api`, `tournament-worker` | vacío (apagado) | no | `/metrics` |
| `API_ENTRY`, `ENGINE_ENTRY`, `WORKER_ENTRY`, `BOT_MANAGER_ENTRY`, `BOT_BUILD_WORKER_ENTRY`, `REPLAY_SERVICE_ENTRY` | servicios Node (`SERVICE_ENTRY`) | el `main`/`server` de cada app | no | no tocar salvo depuración |
| `RESTIC_REPOSITORY` | `backup` | vacío | **sí** para tener copias | `sftp:usuario@host:/ruta` (ruta dentro del chroot) o ruta montada |
| `RESTIC_HOSTNAME` | `backup` | un nombre lógico fijo | **sí** (vacío aborta el arranque) | agrupa la retención; no cambiarlo en producción |
| `BACKUP_CRON` | `backup` | `15 4 * * *` | no | hora del contenedor (UTC); **valor por defecto**: manda la hora guardada en Administración → Backups ([backup.md](backup.md#horario-y-retención)) |
| `REPLAY_RETENTION_DAYS` | `backup` | `180` | no | entero 1-36500 (validado antes del `pg_dump`); replays publicados de más edad no se copian; oficiales y protegidos (`replay_artifacts`) siempre. **Valor por defecto**: manda el guardado en Administración → Backups |
| `BUILD_COMMIT` / `BUILD_DATE` | `build.args` de todas las imágenes propias | `unknown` | **sí al construir** | identidad ADR-016; sólo afecta a `build` |
| `BROADCAST_URL`, `RTMPS_URL`, `STREAM_MODE`, `STREAM_ENCODER`, `STREAM_RATE_CONTROL`, `STREAM_AUTOSTART` | `streamer` (perfil `streaming`) | ver compose | no | fuera del perfil `production`. `STREAM_RATE_CONTROL` es el valor por defecto: manda el guardado en Administración → Streaming |
| `ALERT_WEBHOOK_URL`, `ALERT_EMAIL`, `PG_EXPORTER_URI` | perfil `observability` | — | no | observabilidad no desplegada en producción. `ALERT_EMAIL` no la usa ningún servicio del compose: fijarla no envía correos |

> **Una sola autoridad de ejecución.** Toda batalla la ejecuta `tournament-worker` (reserva
> atómica + lease + cierre exactamente una vez). La API ya no construye el runner HTTP de `/run`,
> así que `S9_ENABLE_REAL_BATTLE_RUNS` no abre un segundo camino
> ([battles.md](../technical/battles.md#autoridad-única-de-ejecución)).

## Variables fijadas por el compose dentro de los contenedores

No se configuran en `.env`; se documentan para diagnóstico.

| Variable | Servicios | Valor |
|---|---|---|
| `PGHOST` / `PGUSER` / `PGDATABASE` / `PGPASSWORD_FILE` | api, tournament-worker, bot-build-worker, replay-service | `postgres` / `s9_api`, `s9_worker`, `s9_builder`, `s9_replay` / `arena` / `/run/secrets/db_{api,worker,builder,replay}_password` |
| las mismas | db-setup, backup | `postgres` / `arena` / `arena` / `/run/secrets/postgres_password` |
| `REDIS_URL` | los cuatro servicios de la primera fila | `redis://queue:6379` |
| `PORT` | api 8080 · arena-engine 8081 · replay-service 8083 · bot-manager 8084 | — |
| `SPECTATE_PORT` | tournament-worker | `8081` (WebSocket de espectador, enrutado por el gateway en `/ws/`) |
| `REPLAYS_DIR` / `ARENA_DATA_DIRS` | tournament-worker, replay-service | `/data/replays` |
| `LOG_FORMAT` | servicios propios | `json` |
| `POSTGRES_USER` / `POSTGRES_DB` | postgres | `arena` / `arena` |
| `METRICS_DIR` / `WORK_DIR` | backup | `/textfile` / `/tmp/backup-work` |

## Variables que el código lee pero el compose NO pasa

Desde el cierre funcional (REVIEW, [TD-030](../roadmap/technical-debt.md#td-030)) el contrato lo
fija `infrastructure/tests/service-env-contract.test.ts`: para `api`, `tournament-worker` y
`bot-build-worker` recorre el grafo de imports real y exige que cada lectura de entorno esté en el
bloque `environment` o en una lista interna con motivo. Las que siguen sin pasarse, a propósito:

| Variable | Lee | Por defecto en código | Por qué no se pasa |
|---|---|---|---|
| `NODE_ENV` | api (`/system/status`, chequeo `wss://`) | sin definir | no se fija en las imágenes: el rechazo de `ws://` en claro sólo se activa con `production`. Como el compose pasa `SPECTATE_WS_URL=/ws/spectate`, el valor efectivo ya es seguro (deuda registrada en el informe de cierre) |
| `GIT_COMMIT` / `COMMIT_SHA` | api (`/system/status`) | sin definir | **legado**: sólo respaldo si falta `BUILD_COMMIT`; `/system/status` lee primero `BUILD_COMMIT` (ADR-016) y devuelve `null` si no hay ninguno (DIAG-1) |
| `ARENA_ENGINE_RUN_TIMEOUT_MS`, `REPLAY_INGEST_TIMEOUT_MS`, `REPLAY_INGEST_REQUIRED` | api | derivado / `10000` | ajustes del camino legado `/run` |
| `RUNTIME_DIGESTS_LOCK` | tournament-worker, bot-build-worker | `runtimes/DIGESTS.lock` copiado en la imagen | sólo para una ruta distinta |
| `S9_READINESS_CONTAINER`, `S9_READINESS_BACKUP_CONTAINER`, `S9_READINESS_REPO` | `scripts/readiness.ts` (host) | vacío | se pasan en la línea de comandos del host ([readiness.md](readiness.md)) |

## Secretos

Ficheros en `infrastructure/secrets/` (generados por `init-secrets.sh`), montados en
`/run/secrets/`:

| Secreto | Servicios | Variable que lo lee |
|---|---|---|
| `postgres_password` (dueño de la base) | postgres, db-setup, backup (y postgres-exporter en `observability`) | `POSTGRES_PASSWORD_FILE` / `PGPASSWORD_FILE` |
| `db_api_password`, `db_worker_password`, `db_builder_password`, `db_replay_password` | cada una, sólo su servicio (api, tournament-worker, bot-build-worker, replay-service) y db-setup, que las aplica | `PGPASSWORD_FILE` |
| `jwt_secret` | api | `JWT_SECRET_FILE` |
| `spectate_ticket_secret` | api (firma los tickets de espectador), tournament-worker (los verifica) | `SPECTATE_TICKET_SECRET_FILE` |
| `arena_engine_internal_secret` | arena-engine (la API **ya no lo monta**: V1 BLOCK-RUN) | `ARENA_ENGINE_INTERNAL_SECRET_FILE` (la API ya no recibe `ARENA_ENGINE_SHARED_SECRET_FILE`; el residuo de [TD-074](../roadmap/technical-debt.md#td-074) se retiró del compose y del modelo de readiness) |
| `replay_ingest_secret` | api, replay-service (**sin efecto** desde V1 REPLAYS PR-4b: nadie lo lee; retirarlo del Compose es deuda post-V1) | `REPLAY_INGEST_SECRET_FILE` |
| `artifact_signing_key` | bot-build-worker (firma) | `ARTIFACT_SIGNING_KEY_FILE` |
| `artifact_verify_key` (pública, PEM SPKI; la deriva `init-secrets.sh` de la anterior) | api (`/keys/artifact-signing`), tournament-worker (verifica antes de lanzar) | `ARTIFACT_VERIFY_KEY_FILE` |
| `restic_password`, `restic_ssh_key`, `restic_ssh_known_hosts` | backup | `RESTIC_PASSWORD_FILE`, `RESTIC_SSH_KEY_FILE`, `RESTIC_SSH_KNOWN_HOSTS_FILE` |
| `stream_key` | streamer | `STREAM_KEY_FILE` |
| `grafana_admin_password` | grafana (perfil `observability`) | — |
| `tls/` (directorio) | gateway (`/etc/nginx/tls`) | sólo con `nginx.conf` |

Además el servicio `backup` monta todo `infrastructure/secrets` en `/secrets:ro` para copiarlo en
un snapshot aparte (`s9-arena-secrets`).

Sin secreto, los servicios **fallan cerrados** (no arrancan): la API exige `JWT_SECRET_FILE` o
`JWT_SECRET` salvo `ARENA_DEV_INSECURE_SECRETS=1`, que es sólo de desarrollo. La API y el
`tournament-worker` tampoco arrancan si falta el fichero de `SPECTATE_TICKET_SECRET_FILE` o está vacío.

## Configuración del host (fuera del compose)

Dos piezas viven en el host, no en Compose, y tienen su propio fichero de entorno:

| Fichero | Plantilla | Lo lee | Documentación |
|---|---|---|---|
| `/etc/s9-ai-arena/docker-proxy.env` | `infrastructure/systemd/docker-proxy.env.example` | `s9-docker-proxy.service` (`DOCKER_PROXY_BIND`, `DOCKER_PROXY_PORT`, `DOCKER_PROXY_ALLOWED_CLIENTS`, `DOCKER_PROXY_DENIED_CLIENTS`, `DOCKER_PROXY_IMAGE_ALLOWLIST`, `DOCKER_PROXY_INSTANCE`, `DOCKER_PROXY_BRIDGE`, `DOCKER_PROXY_BRIDGE_WAIT`) | [docker-proxy.md](docker-proxy.md#configuración) |
| `/etc/s9-docker-proxy/DIGESTS.lock` | `runtimes/DIGESTS.lock` (copia verificada por `install-docker-proxy.sh install`, root:root 0644) | el proxy (`DOCKER_PROXY_IMAGE_ALLOWLIST`, **obligatoria** y exactamente esta ruta: TD-062) | [docker-proxy.md](docker-proxy.md#frontera-de-privilegio-td-062) |
| `/etc/s9-ai-arena/firewall.env` | `infrastructure/firewall/firewall.env.example` | `s9-firewall.sh` (`S9FW_*`) | [firewall.md](firewall.md#configuración) |

Los valores de producción son las constantes de la red `bot-control` (`10.89.250.1`,
`10.89.250.0/24`, bridge `s9-botctl0`; [networking.md](networking.md#red-de-control-del-docker-proxy-bot-control)).
`install-docker-proxy.sh check-env` rechaza un bind comodín, loopback o de `docker0`, una allowlist
ausente y cualquier `NODE_*`/`LD_*` antes de tocar la unidad. `preflight` exige además que la allowlist
sea la copia de root y que nada de lo que ejecuta o lee el proxy sea escribible por otro usuario
(TD-062).

## Variables sólo de desarrollo y tests

`ARENA_DEV_INSECURE_SECRETS=1` (secretos efímeros por proceso), `RUN_SLOW=1`, `REDIS_TEST_URL`,
`S9_RUN_REAL_DOCKER_E2E`, `SMOKE_*`, `REPLAY_OUT_DIR`, `REPLAY_VERIFY_REQUIRED` (estas dos las lee
sólo `scripts/e2e-real-battle-smoke.ts`; `REPLAY_INGEST_ENABLED`/`RETRIES` se retiraron con la ingesta en V1 REPLAYS PR-4b). Ver
[../development/testing.md](../development/testing.md). **Nunca** en producción.

## Errores / limitaciones

- Variables con nombre parecido que **no existen**: `S9_LOG_LEVEL`, `S9_PUBLIC_BASE_URL`,
  `STAGING_SSH_KEY` (la CI sólo lee `STAGING_HOST`), `S9_WEBRTC_ENABLED`.
- `TRUST_PROXY_HOPS`: con un proxy delante y el valor por defecto `1`, la API ve la IP del proxy
  como IP del cliente; la cuota anónima y el bloqueo de login se comparten entre todos los
  clientes ([TD-012](../roadmap/technical-debt.md#td-012)).

## Documentación relacionada

[installation.md](installation.md) · [docker.md](docker.md) · [networking.md](networking.md) ·
[backup.md](backup.md) · [../technical/services.md](../technical/services.md) ·
[../technical/security.md](../technical/security.md) · [../technical/gateway.md](../technical/gateway.md).

## Verificación

| Afirmación | Estado | Evidencia |
|---|---|---|
| Valores por defecto de la tabla de interpolación | CODE_VERIFIED | `infrastructure/docker-compose.yml` (bloques `environment:`/`image:`/`ports:`), renderizado con `docker compose config` |
| El compose no usa `env_file:` | CODE_VERIFIED | `grep env_file infrastructure/docker-compose.yml` → 0 |
| Toda lectura de entorno de api, tournament-worker y bot-build-worker está en su `environment` o es interna con motivo; toda interpolación está en `.env.example` (TD-030) | CODE_VERIFIED | `infrastructure/tests/service-env-contract.test.ts` (rc=0; mutación «quitar `SPECTATE_WS_URL` del compose» ⇒ rc=1) |
| `SPECTATE_WS_URL` relativa aceptada; `ws://` y `//host` rechazadas en producción | CODE_VERIFIED | `apps/api/src/routes/battles.ts` (`spectateWsBase`); `apps/api/src/public-api.test.ts` (R2.6) |
| `TRUST_PROXY_HOPS`: compose `1`, código `0` si falta, `0..8`, inválido no arranca | CODE_VERIFIED | `apps/api/src/middleware/proxy-trust.ts:15-27`; `server.ts:20` |
| `/run` ya no ejecuta; la API no cablea el launcher HTTP | CODE_VERIFIED | `apps/api/src/server.ts`; `apps/api/src/server-wiring.test.ts` (AST) |
| `REPLAY_OUT_DIR`/`REPLAY_VERIFY_REQUIRED` sólo en el smoke (ingesta retirada, PR-4b) | CODE_VERIFIED | `scripts/e2e-real-battle-smoke.ts` (`readHarnessConfig`) |
| `/system/status` lee `BUILD_COMMIT` (respaldo `GIT_COMMIT`/`COMMIT_SHA`); la capacidad de ejecución sale del latido del worker, no de `S9_RUN_REAL_DOCKER_E2E` (DIAG-1) | CODE_VERIFIED | `apps/api/src/routes/system.ts`; `apps/api/src/system.test.ts` (DIAG-1) |
| Secreto de ticket derivado por HKDF | CODE_VERIFIED | `apps/api/src/auth/tokens.ts:84-97` |
