# Diagnóstico

## Resumen

Cómo averiguar qué está corriendo, en qué versión, si responde y qué hay que resolver.

- **La vía habitual es la web:** **Administración → Estado y avisos** (sólo admin). Reúne en una pantalla la salud de los
  servicios, la versión y las migraciones, la cola, los torneos atascados, el almacenamiento de replays, la última copia
  de seguridad y los avisos que hay que atender, cada uno con un enlace a la pantalla que lo resuelve.
- **La consola es el último recurso:** sólo cuando la propia web o la API no responden (ver
  [Último recurso: consola](#último-recurso-consola)). Todo lo de esta página es de **solo lectura**.

Para síntomas concretos y su remedio, ver [troubleshooting.md](troubleshooting.md).

## Índice

- [Vía habitual: Estado y avisos](#vía-habitual-estado-y-avisos)
- [Avisos y dónde se resuelven](#avisos-y-dónde-se-resuelven)
- [Estado de cada servicio](#estado-de-cada-servicio)
- [Lo que el panel no puede ver](#lo-que-el-panel-no-puede-ver)
- [Alertas de Prometheus](#alertas-de-prometheus)
- [Otras pantallas útiles](#otras-pantallas-útiles)
- [Último recurso: consola](#último-recurso-consola)
- [Errores / limitaciones](#errores--limitaciones)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

## Vía habitual: Estado y avisos

**Administración → Estado y avisos** (`#/status`) llama a `GET /api/v1/admin/overview`. Es de solo lectura: no
reinicia nada ni cambia ningún dato. La pantalla muestra:

| Bloque | Qué enseña |
|---|---|
| Avisos | Lo que hay que resolver ahora, de más grave a menos, con el enlace a la pantalla que lo arregla. |
| Servicios | BD, cola de trabajos, worker de torneos, worker de validación de bots, servicio de replays, limpieza de replays (janitor), streamer y copias. Cada uno sale como *correcto*, *degradado*, *caído*, *desconocido* o *no configurado*, con un motivo legible. |
| Versión | Commit de build de la API y de los dos workers ([ADR-016](../adr/ADR-016-identidad-de-build.md)), y migraciones aplicadas frente a las que espera esta versión (pendientes o desconocidas, si las hay). |
| Cola y torneos | Validación de bots (en espera, en curso y desde cuándo, y con el plazo vencido). Trabajos en `needs_review` (y cuántos nuevos en 24 h), en cola y en curso, el más antiguo que espera, batallas atascadas y con el lease vencido, y los torneos en curso atascados. |
| Almacenamiento | Espacio que ocupan los replays frente a su cuota lógica, lo que hay en la papelera y el espacio libre del disco de replays frente a la reserva mínima. Es la misma medida que la pantalla **Replays**. |
| Copias de seguridad | Última copia correcta, última ejecución y si el ejecutor late (ver [lo que el panel no puede ver](#lo-que-el-panel-no-puede-ver)). |
| Administradores | Administradores activos y cuántos no tienen verificación en dos pasos. |

Si un servicio no responde, el panel lo muestra como caído o desconocido y **sigue enseñando el resto**: cada
comprobación tiene un plazo propio y ninguna tumba la pantalla. Con la base de datos caída, el panel lo dice y el resto
queda como desconocido.

El panel no carga la base de datos:

- todas sus consultas van en una sola conexión, de sólo lectura;
- PostgreSQL impone los plazos (`statement_timeout` de 1,5 s y `lock_timeout` de 0,5 s): una tabla bloqueada no retiene
  conexiones de la API, y ese bloque sale como «no responde a tiempo»;
- varios paneles abiertos a la vez comparten un único cálculo, y el resultado se reutiliza durante 5 s.

El panel no publica secretos, URLs internas, rutas de disco ni nombres de máquina: sólo estados, recuentos, fechas,
identificadores y nombres de torneos y commits de build. Los fallos se describen con códigos fijos.

## Avisos y dónde se resuelven

| Aviso | Cuándo aparece | Se resuelve en |
|---|---|---|
| La base de datos no responde (crítico) | La API no puede consultar PostgreSQL. | Consola: [último recurso](#último-recurso-consola). |
| El worker de torneos no late (crítico; aviso si nunca ha latido) | El último latido del worker en la BD tiene más de 120 s. Si no hay ningún latido registrado (p. ej. un despliegue a medias), es un aviso. | **Batallas y cola** para ver lo pendiente; si no vuelve solo, la consola. |
| El worker de validación de bots no da señal (crítico) | Su último latido tiene más de 120 s. Si nunca ha latido no hay aviso: puede ser una versión anterior. | Consola: [último recurso](#último-recurso-consola). |
| Hay versiones de bots esperando validación (aviso) | El worker late, no tiene ninguna validación en curso, hay una lista desde hace más de 10 min y no hay mantenimiento. | Consola: los logs de `bot-build-worker`. |
| La última copia falló (crítico) | El último backup terminó en fallo total (exit 1). | **Backups**. |
| No hay una copia reciente (crítico) | No hay ninguna copia correcta en las últimas 26 h. | **Backups**. |
| Los replays se acercan a su cuota (aviso a partir del 80 %, crítico a partir del 90 %) | El uso lógico supera ese porcentaje de `replays.quota.max_bytes`. | **Replays** (limpieza o cuota). |
| El disco de replays se acerca a la reserva mínima (aviso por debajo de 1,5 × la reserva, crítico por debajo de la reserva) | El espacio disponible del volumen de replays baja de `replays.quota.min_free_bytes` × 1,5, o de la reserva. Por debajo de la reserva no arranca ninguna batalla. | **Replays** (liberar espacio). |
| Papelera llena con la limpieza apagada | El janitor está apagado y la papelera ocupa al menos el 10 % de la cuota. | **Replays** (simulación y encendido del janitor). |
| Trabajos esperando revisión | Hay trabajos en `needs_review`: el worker agotó sus intentos y no los volverá a tomar solo. | **Batallas y cola** (reencolar o descartar). |
| Batallas atascadas | Hay batallas programadas o en curso que nada va a ejecutar: no tienen trabajo en cola o tienen el lease vencido. | **Batallas y cola** (cancelar, o desatascar su torneo). |
| Torneos atascados | Hay torneos en curso con batallas atascadas o con enfrentamientos listos para cerrar. | **Batallas y cola** (diagnóstico y desatasco del torneo). |
| Administrador sin 2FA | El único administrador, u otro administrador activo, no tiene verificación en dos pasos. | **Mi cuenta** (verificación en dos pasos). |

Cada aviso desaparece en cuanto se resuelve su condición: basta con pulsar **Actualizar**.

## Estado de cada servicio

| Servicio | Cómo lo observa la API | Motivos que puede mostrar |
|---|---|---|
| Base de datos | `SELECT 1` con plazo. | no responde a tiempo, la consulta falló |
| Cola de trabajos | Tabla `jobs`, que es la autoridad: Redis sólo avisa ([queue.md](../technical/queue.md)). | hay trabajos listos que nadie toma desde hace más de 10 min |
| Worker de torneos | Latido en la tabla `service_heartbeats` (migración 033), escrito cada 30 s junto al fichero del healthcheck. | sin señal reciente, no hay ningún latido registrado, falta la migración 033 |
| Worker de validación de bots | Latido en la misma tabla (migración 036), como mucho cada 30 s y sólo si la BD contesta; y sus trabajos `bot_build`. | sin señal reciente, sin señal con una validación fuera de plazo (10 min), late y no toma trabajo, todavía no ha publicado ninguna señal |
| Servicio de replays | Su `/healthz` por la red interna que la API ya usa; sólo se lee si se declara sano. | no se puede contactar, error HTTP, no se declara sano, sin base de datos para la limpieza |
| Limpieza de replays | Su estado en la BD (`replay_janitor_state`) y sus ajustes. | apagado en Ajustes, su configuración no se puede leer |
| Almacenamiento de replays | La medida de la pantalla **Replays**: suma de la BD frente a la cuota y `statfs` del volumen, montado en sólo lectura en la API, frente a la reserva. Si no se puede medir, sale degradado (nunca un error de la pantalla). | por debajo o cerca de la reserva, el volumen no está disponible para la API, no responde a tiempo |
| Streamer | La misma API de control que **Streaming**; si el perfil de streaming no está activo, sale como *no configurado*. | no se puede contactar, error HTTP |
| Copias de seguridad | El estado que publica el ejecutor de copias (ADM-6) en la BD (`backup_executor_state`): última copia, desenlace y latido del ejecutor. Es lo mismo que enseña la pantalla **Backups**. | la última copia falló o fue parcial, sin señal reciente, el ejecutor no late, no observable |

## Versiones y comprobaciones

**Administración → Versiones y comprobaciones** (`#/checks`) llama a `GET /api/v1/admin/platform-checks`, también de sólo
lectura. Compara el commit de cada servicio con el de la API, y enseña el último resultado conocido de base de datos,
migraciones, copias y ensayo de restauración, con su fecha. Avisa si falta, si falló o si la
última copia tiene más de 26 h; del ensayo enseña la antigüedad, sin juzgarla. Una versión distinta de la de la API no
cuenta como fallo.

No sustituye a [readiness](readiness.md) ni al [escáner de deriva](runtime-drift-scanner.md): se ejecutan en el servidor
y su resultado no llega a la API. Lo que sólo ellos saben sale como «No se puede comprobar desde aquí», y la pantalla no
da un veredicto general.

## Lo que el panel no puede ver

- **La propia API caída:** si la API no responde, tampoco carga la pantalla. Para eso está la alerta `ApiDown` de
  Prometheus ([alertas](#alertas-de-prometheus)) y, sin observabilidad, la [consola](#último-recurso-consola).
- **Copias de seguridad en una base de datos sin la migración 031:** sin la tabla del ejecutor de copias, el backup sólo
  publica sus métricas para Prometheus (`s9_backup_*`) y su healthcheck vive dentro de su contenedor. El panel lo
  muestra como *desconocido (no observable)* y no lo cuenta como fallo; se vigila con las alertas `Backup*` y con
  [backup.md](backup.md#estados-del-healthcheck). Con la 031 aplicada y un ejecutor que todavía no ha publicado ninguna
  copia, el panel avisa de que no consta ninguna copia correcta.
- **El disco del host:** el panel mide el volumen de **replays**, no el resto del disco del host (base de datos, imágenes,
  logs). Eso lo vigila la alerta `DiskAlmostFull`.
- **Redis:** la API no tiene cliente de Redis. Pierde avisos rápidos, pero no trabajo: la cola real es la tabla `jobs`.

## Alertas de Prometheus

Con el perfil `observability` activo, Prometheus evalúa `infrastructure/observability/prometheus/alerts.yml` y avisa a
Alertmanager. Las alertas críticas cubren lo mismo que el panel y lo que el panel no puede ver:

- `ApiDown`;
- `PostgresDown`;
- `DiskAlmostFull`;
- `BackupFailed` y `BackupTooOld`;
- `WorkerMetricsDown` y `WorkerBattlesLeaseExpired`;
- `ReplayQuotaCritical`, `ReplayStorageAbort` y `ReplayPreflightRejected`;
- `StreamerDown`, `StreamerNoProgress` y `StreamerRenderNotReady`;
- `EngineDown` y `EngineTickStalled`.

Avisos de menor gravedad:

- `WorkerJobsNeedReview` (aumento de `needs_review`);
- `QueueBacklog`;
- `BackupPartialSuccess`;
- `ReplayQuotaNearFull`.

Todas las de métricas propias llevan una guarda de presencia: con las métricas apagadas no saltan por falta de datos.
La de `ApiDown` mira los últimos 7 días, así que la alerta no se da por resuelta sola mientras la API sigue caída.
Se prueban con `promtool` en la CI (`alerts-*.test.yml`).

El único canal de notificación es el que ya trae el perfil `observability`: Alertmanager envía las alertas al webhook
`ALERT_WEBHOOK_URL` del `.env` ([observability.md](observability.md)). Sin ese perfil o sin webhook, **el panel es el
canal**: los avisos se ven en Administración → Estado y avisos. El panel no envía correos ni notificaciones.

## Otras pantallas útiles

- **Sistema** (`#/system`): recuentos de batallas, builds y versiones por estado, el estado de las puertas del runner, del
  espectador y de los replays públicos, y la política de seguridad fija del runtime.
- **Batallas y cola** (`#/queue`): la cola y sus trabajos `needs_review`, con cancelar, reencolar, descartar y desatascar
  torneos ([administración](../user/administration.md#batallas-y-cola)).
- **Streaming** (`#/streaming`): estado del streamer, prueba de configuración sin emisión pública y auditoría.
- **Replays** (`#/admin-replays`): uso, cuota y reserva, limpieza y janitor.
- **Ajustes** (`#/settings`): el resto de claves del sistema.
- **Auditoría** (`#/audit`): quién hizo qué.

## Último recurso: consola

Sólo cuando la web o la API no responden. Todos los comandos son de **solo lectura**. Para lo poco que exige consola
por diseño, ver [break-glass.md](break-glass.md).

```bash
DC="docker compose -f infrastructure/docker-compose.yml --env-file infrastructure/.env --profile production --profile streaming"
```

### Primer vistazo

```bash
docker compose ls                                     # proyecto infrastructure, running(12), CONFIG FILES
$DC ps --format '{{.Service}}\t{{.Status}}'           # 12 servicios; backup puede estar unhealthy
docker ps --filter label=com.docker.compose.project=infrastructure --format '{{.Names}}\t{{.Status}}'
df -h /var/lib/docker; docker system df
```

Si `CONFIG FILES` muestra más de una ruta, hay contenedores lanzados desde otro árbol: ver
[upgrades.md](upgrades.md#un-solo-compose-canónico).

### Salud por servicio

| Comprobación | Comando | Esperado |
|---|---|---|
| Gateway | `curl -s http://127.0.0.1:${HTTP_PORT:-80}/healthz` | `ok` |
| API | `curl -s http://127.0.0.1:${HTTP_PORT:-80}/api/v1/healthz` | `{"status":"ok","service":"api"}` |
| Web | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${HTTP_PORT:-80}/` | `200` |
| Servicios internos | `$DC exec <servicio> wget -qO- http://127.0.0.1:<puerto>/healthz` | respuesta del servicio |
| Workers | `$DC exec tournament-worker sh -c 'echo $(( $(date +%s) - $(cat /tmp/heartbeat) ))'` | < 120 (segundos desde el último latido) |
| PostgreSQL | `$DC exec postgres pg_isready -U arena -d arena` | `accepting connections` |
| Redis | `$DC exec queue redis-cli ping` | `PONG` |
| Backup | `$DC exec backup /usr/local/bin/healthcheck.sh` | `BACKUP OK …` ([backup.md](backup.md#estados-del-healthcheck)) |

`infrastructure/scripts/smoke.sh <url>` comprueba de una vez el gateway, la API, la base de datos y la web. No ve
los servicios internos. Rutas que **no** sirven como diagnóstico: `/api/healthz`, `/replays/healthz` y `/api/v1/` (404).

### Qué versión corre

En la web, el bloque **Versión** del panel. Desde la consola, la referencia declarada y la imagen real se comparan con
`docker inspect`, nunca con `docker ps` (trunca y muestra la etiqueta, no el contenido):

```bash
for c in $(docker ps --filter label=com.docker.compose.project=infrastructure --format '{{.Names}}'); do
  docker inspect --format '{{.Name}} {{.Config.Image}} {{.Image}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$c"
done
node infrastructure/scripts/check-running-image-id.mjs          # la image ID en ejecución existe y es la de la etiqueta
```

Identidad de build (ADR-016): las imágenes construidas con `BUILD_COMMIT` exponen
`GET /version` dentro de la red del stack (`$DC exec api wget -qO- http://127.0.0.1:8080/version`)
y la etiqueta OCI `org.opencontainers.image.revision`. En la instalación de referencia 9 de 12
contenedores no tienen identidad verificable ([TD-006](../roadmap/technical-debt.md#td-006)). El
`/version` del gateway sólo describe al gateway.

Verificación completa de una imagen antes de desplegarla:
`node infrastructure/scripts/verify-image-provenance.mjs --image <ref> --commit <sha> --service <svc>`
(ver [upgrades.md](upgrades.md)).

### Logs

Los servicios propios escriben JSON (`LOG_FORMAT=json`) por stdout, con `correlation_id` propagado
desde el gateway.

```bash
$DC logs --since 30m --tail 300 api
$DC logs --since 30m gateway | grep '"status":5'
$DC logs --since 26h backup | grep -E 'SUCCESS|FAILURE'
```

No hay agregación desplegada (Loki/Grafana están en el perfil `observability`, no activo).

### Base de datos y cola

Lo normal es verlo y resolverlo en **Estado y avisos** y **Batallas y cola**. Estas consultas son sólo para cuando la API
no responde; son de **solo lectura**. Nunca escribas en `battles` ni en `jobs` a mano.

```bash
$DC exec postgres psql -U arena -d arena -tAc "SELECT status, count(*) FROM battles GROUP BY 1;"
$DC exec postgres psql -U arena -d arena -tAc "SELECT status, count(*) FROM jobs GROUP BY 1;"
$DC exec postgres psql -U arena -d arena -tAc "SELECT service, beat_at FROM service_heartbeats;"
$DC exec postgres psql -U arena -d arena -tAc "SELECT state, count(*) FROM pg_stat_activity WHERE datname='arena' GROUP BY 1;"
$DC exec queue redis-cli dbsize
```

### Proxy de Docker: qué se está ejecutando de verdad

Sólo lectura. Responde a «¿el proxy ejecuta el artefacto de root o algo del árbol?» (TD-062):

```bash
sudo /usr/local/sbin/s9-docker-proxy-preflight preflight   # copia de root instalada; una línea «ROJO:» por problema
systemctl show s9-docker-proxy -p ExecStart -p WorkingDirectory -p DropInPaths -p NeedDaemonReload
pid=$(systemctl show -p MainPID --value s9-docker-proxy); sudo readlink -f /proc/$pid/exe; sudo tr '\0' ' ' </proc/$pid/cmdline
sudo journalctl -u s9-docker-proxy -o cat | grep -m1 'escuchando'   # "artifact":{"kind":"bundle",…} y la ruta de la allowlist
```

Síntomas típicos:

- `ExecStart … npx tsx`: la unidad es la de RC1. Hay que migrar
  ([upgrades.md](upgrades.md#td-062)).
- `DOCKER_PROXY_IMAGE_ALLOWLIST=… (debe ser la copia de root …)`: falta el paso 3 de la migración.
- `exit 78` con «DOCKER_PROXY_IMAGE_ALLOWLIST es obligatoria»: el bundle arrancó sin la variable.
- `rc 2` con «esta copia o lo que instala NO es sólo de root»: se está ejecutando el script del árbol
  (`/opt/...`). Usa `/usr/local/sbin/s9-docker-proxy-preflight` o el clon de root.

### Deriva entre lo declarado y lo que corre

[runtime-drift-scanner.md](runtime-drift-scanner.md): `runtime-drift-scan.mjs --collect` recoge
hechos del host en solo lectura y los compara con el objetivo declarado.

## Errores / limitaciones

- El panel ve lo que la API puede observar sin privilegios nuevos (ni socket de Docker ni `docker exec`). Lo demás sale
  como *desconocido* o se cubre con las alertas: ver [lo que el panel no puede ver](#lo-que-el-panel-no-puede-ver).
- **API, worker y migración 033 se despliegan juntos.** El latido del worker en la BD exige la 033 y un worker que la
  incluya. Con una API nueva y un worker antiguo, el worker sale como degradado («no hay ningún latido registrado»)
  aunque funcione. Se comprueba con el healthcheck desde la consola.
- **`bot-build-worker` y la migración 036.** Con un worker anterior, o sin la 036, el servicio sale como desconocido y sin
  aviso. Si se vuelve atrás sólo ese worker después de haber latido, sale caído aunque funcione: ver
  [upgrades.md](upgrades.md#vuelta-atrás).
- **Una fila por servicio:** con varias réplicas del worker, el latido dice que *alguna* réplica latió, no que todas
  vivan. V1 ejecuta un único worker.
- Sin observabilidad desplegada no hay métricas históricas ni alertas
  ([TD-007](../roadmap/technical-debt.md#td-007)): el panel muestra el estado del momento, no la historia.

## Documentación relacionada

[troubleshooting.md](troubleshooting.md) · [docker.md](docker.md) · [readiness.md](readiness.md) ·
[observability.md](observability.md) · [backup.md](backup.md) · [break-glass.md](break-glass.md) ·
[runtime-drift-scanner.md](runtime-drift-scanner.md) · [../technical/services.md](../technical/services.md) ·
[../technical/gateway.md](../technical/gateway.md) · [../technical/workers.md](../technical/workers.md).

## Verificación

| Afirmación | Estado | Evidencia |
|---|---|---|
| Panel «Estado y avisos»: `GET /admin/overview`, sólo admin, solo lectura | CODE_VERIFIED + TEST | `apps/api/src/routes/admin-overview.ts`, `apps/api/src/services/admin-overview.ts`; `apps/api/src/adm8-overview.test.ts` (ADM8_NO_ADMIN_403) |
| Cada aviso aparece con su condición y desaparece al resolverse | TEST | `adm8-overview.test.ts` (ADM8_AVISO_*) |
| Sin secretos, URLs internas, rutas ni hostnames en la respuesta | TEST | `adm8-overview.test.ts` (ADM8_SIN_FUGAS) |
| Un servicio caído o la BD caída no dan 500 | TEST | `adm8-overview.test.ts` (ADM8_DEGRADADO_*) |
| Latido del worker en `service_heartbeats` (033) | CODE_VERIFIED + TEST | `apps/tournament-worker/src/service-heartbeat.ts`, `main.ts`; `apps/api/src/db/migration-033.test.ts` |
| Latido de `bot-build-worker` (036) y sus avisos | CODE_VERIFIED + TEST | `apps/api/src/db/migration-036.test.ts`; `apps/api/src/admin-web-lote-c.test.ts` (LOTEC_BUILD_*) |
| Versiones y comprobaciones: lo no comprobable nunca sale correcto | TEST | `admin-web-lote-c.test.ts` (LOTEC_CHECKS_*) |
| Alerta `ApiDown` con guarda de presencia | TEST (promtool) | `alerts.yml`; `alerts-platform.test.yml` |
| Healthchecks y puertos | CODE_VERIFIED | compose `healthcheck:`; `apps/*/src` `PORT` |
| `/api/v1/healthz` JSON, `/api/healthz` y `/replays/healthz` 404 | TEST | `infrastructure/gateway/tests/replay-gateway.test.ts` |
| `/version` montado por `packages/build-info` en el envolvente de la API | CODE_VERIFIED | `apps/api/src/server.ts:50` |
| `check-running-image-id.mjs` y `verify-image-provenance.mjs` existen con esas opciones | CODE_VERIFIED | `infrastructure/scripts/*.mjs` (cabeceras de uso) |
| 9/12 sin identidad en la instalación de referencia | RUNTIME_VERIFIED (auditoría, sólo lectura) | `docker inspect` en producción, 2026-10-15 |
