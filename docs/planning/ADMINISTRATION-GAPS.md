# Huecos de la administración web

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683` (aplicación desplegada: `4f8116e3`)
- **Estado:** auditoría de lectura terminada. Propuesta pendiente de aprobar.
- **Alcance:** lo que exige entrar al servidor, usar Docker, SQL, el fichero de configuración o un script. Incluye todas las variables del compose y de su ejemplo.
- **Evidencias:** `infrastructure/docker-compose.yml`, `infrastructure/.env.example`, `apps/api/src/db/cli.ts`, los scripts de `infrastructure/` y `scripts/`, y la [documentación de operaciones](../operations/index.md).
- **Dependencias:** la matriz de administración (WEB-REP, WEB-STR y WEB-SIS).
- **Trabajo pendiente:** lo de la tabla «Debe pasar a la web».
- **Criterios de aceptación:** ninguna tarea semanal o mensual de quien administra exige consola, y la web sigue sin poder ejecutar órdenes del servidor.

## La regla para decidir

- **A la web:** lo que forma parte del uso normal, trabaja con datos de la aplicación y se puede acotar, confirmar y auditar.
- **Fuera de la web:** lo que da poder sobre el servidor entero, maneja secretos o sirve precisamente cuando la web no funciona.

Un botón que ejecute órdenes libres, reinicie contenedores o edite la configuración del servidor convertiría cualquier fallo de la web en la pérdida del servidor. No se propone ninguno.

## Debe pasar a la web

| Tarea | Cómo se hace hoy | Por qué debe estar en la web | Propuesta | Matriz |
|---|---|---|---|---|
| Recibir avisos sin entrar a mirar | desplegar el perfil de observabilidad y fijar una dirección | es lo que avisa de una copia fallida | dirección configurable y botón de prueba | WEB-SIS-02 |
| Descargar, borrar o proteger un vídeo | copiar o borrar el fichero en el servidor | es contenido del propietario | acciones por vídeo | WEB-STR-14, 15 |
| Retirar datos de prueba | no hay vía soportada, ni siquiera por consola; habría que usar SQL | hoy son la mayoría de los datos | marcar, filtrar y después retirar | WEB-REP-20, WEB-SIS-15 |
| Ver y vaciar la cuarentena de replays | mirar la carpeta en el servidor | son ficheros de la aplicación | lista y borrado confirmado | WEB-REP-18 |
| Ensayo periódico de restauración | acordarse de pedirlo (el botón sí está en la web) | una copia no ensayada no es una garantía | ensayo mensual programado | WEB-SIS-20 |
| Copiar sin retirar copias antiguas | no existe; el script siempre aplica la retención | es lo que se quiere antes de un cambio | opción en «Copia ahora» | WEB-SIS-16 |
| Saber si se pueden ejecutar batallas | mirar registros y el proxy de contenedores | es la función principal | estado real del ejecutor | WEB-SIS-05 |

## Debe verse en la web, pero sólo para leer

| Dato | Cómo se ve hoy | Propuesta |
|---|---|---|
| CPU y memoria del servidor y del streaming | herramientas del sistema y de Docker | cifra con su hora |
| Tamaño de la base de datos y de las copias | SQL y herramienta de copias | cifra diaria |
| Último error de cada servicio | `docker logs` | sólo el error clasificado; nunca el registro en bruto |
| Resultado de las comprobaciones del servidor | `scripts/readiness.ts`, `infrastructure/scripts/runtime-drift-scan.mjs`, `check-running-image-id.mjs` | el script publica su resultado y la web lo enseña; la web no lo lanza |

## Debe quedarse fuera de la web

| Tarea | Cómo se hace | Por qué se queda fuera |
|---|---|---|
| Instalar en un servidor nuevo | [instalación](../operations/installation.md) | todavía no hay web |
| Desplegar, actualizar y volver atrás | [actualizaciones](../operations/upgrades.md) | sustituye a la propia web; si falla, no habría desde dónde volver |
| Migraciones, roles y permisos de la base de datos | `docker compose run --rm db-setup`; `cli.ts migrate`, `rollback`, `roles:*` | usa la contraseña del dueño de la base de datos |
| Contenido base de una instalación nueva | `cli.ts bootstrap` | una vez, antes de abrir la web. `seed` sólo es para desarrollo |
| Crear y cambiar secretos y certificados | `infrastructure/scripts/init-secrets.sh` | la web no debe poder leerlos ni escribirlos |
| Restaurar secretos o recuperar el servidor completo | [restauración](../operations/restore.md) | se usa cuando no hay web |
| Salir de una restauración interrumpida | SQL documentado en [restauración](../operations/restore.md) | último recurso con la web bloqueada |
| Recuperar el acceso si falla todo lo demás | `cli.ts reset-password`, [último recurso](../operations/break-glass.md) | antes están el token y el kit, que sí son web |
| Crear la primera cuenta de administración | web (puesta en marcha) o `cli.ts create-admin` | la consola es la alternativa |
| Activar la ejecución de batallas y el proxy de contenedores | variable `DOCKER_PROXY_URL`, `install-docker-proxy.sh`, [proxy](../operations/docker-proxy.md) | concede el lanzamiento de contenedores |
| Cortafuegos y red | `infrastructure/firewall/s9-firewall.sh`, [cortafuegos](../operations/firewall.md) | protege al servidor de los propios bots |
| Apagar y encender el servidor | `preflight-apagado.sh`, [apagado](../operations/shutdown.md) | la web se apaga con él |
| Arrancar, parar o reiniciar un servicio | Docker Compose, [contenedores](../operations/docker.md) | daría control sobre contenedores |
| Activar los perfiles de streaming u observabilidad | `COMPOSE_PROFILES` | añade servicios y consume recursos |
| Limpiar imágenes, cachés y registros del servidor | Docker y herramientas del sistema | permisos sobre todo el servidor; necesita una receta escrita |
| Publicar o escanear imágenes y contratos de despliegue | `verify-image-provenance`, `scan-*`, `tag-override-gate`, `scripts/scan-runtime-vulns.sh` | pertenece a la integración continua y al despliegue |
| Apagar el ejecutor de copias | `S9_ADMIN_EXECUTOR_ENABLED`, [copias](../operations/backup.md) | medida de emergencia |
| Capturas técnicas del vídeo, medición de red y coste de batallas | `scripts/ops/stream-tap-read.sh`, `network-probe`, `measure-battle-cost` | diagnóstico puntual |

## Ya está en la web, aunque exista una vía por consola

Inventario de versiones no elegibles (W-03), exportar e importar bots y equipos (W-18), verificar replays (W-07), copia, verificación, ensayo y restauración de datos, mantenimiento, cola de trabajos (W-10), reglas de plataforma (W-19) y el borrado previo a V1 (`cli.ts reset-v1`), que hoy no se puede usar por ninguna de las dos vías.

## Variables de entorno

### Se cambian en la web; la variable sólo da el valor inicial

| Variable | Dónde se cambia |
|---|---|
| `TOURNAMENT_WORKER_CONCURRENCY` | Ajustes → Servicio de batallas |
| `S9_PUBLIC_SPECTATE_ENABLED`, `S9_PUBLIC_REPLAYS_ENABLED` | Ajustes → Acceso público |
| `S9_CTF_PRACTICE_ENABLED` | Ajustes → Captura de bandera |
| `STREAM_RATE_CONTROL` | Streaming → Configuración avanzada |
| `STREAM_MODE`, `STREAM_ENCODER`, `RTMPS_URL` | Streaming; sólo valen si se arranca sin la web |
| `BACKUP_CRON`, `REPLAY_RETENTION_DAYS` | Backups → Horario y retención |

### Sólo por consola, y debe seguir así

| Variables | Para qué sirven | Por qué no van en la web |
|---|---|---|
| `IMAGE_PREFIX`, `TAG`, `API_TAG`, `WEB_TAG`, `GATEWAY_TAG`, `ARENA_ENGINE_TAG`, `REPLAY_SERVICE_TAG`, `BOT_MANAGER_TAG`, `BOT_RUNTIME_TAG`, `STREAMER_TAG`, `TOURNAMENT_WORKER_TAG`, `BACKUP_TAG` | versión de cada imagen | es desplegar |
| `BUILD_COMMIT`, `BUILD_DATE` | identificar la versión | las pone la construcción; la web las enseña |
| `COMPOSE_PROFILES` | qué servicios existen | es desplegar |
| `S9_DOMAIN`, `HTTP_PORT`, `HTTPS_PORT`, `GATEWAY_CONF`, `TRUST_PROXY_HOPS`, `CORS_ORIGIN` | dirección y entrada | un error deja la web inaccesible o falsea la dirección del visitante |
| `DATABASE_URL`, `ADMIN_DATABASE_URL`, `API_DATABASE_URL`, `WORKER_DATABASE_URL`, `BUILD_WORKER_DATABASE_URL`, `REPLAY_DATABASE_URL`, `PG_EXPORTER_URI` | acceso a la base de datos | la web no puede configurar aquello de lo que depende |
| `DOCKER_PROXY_URL` | permitir el lanzamiento de contenedores | es la llave de la ejecución de bots |
| `REPLAY_SERVICE_URL`, `STREAMER_CONTROL_URL`, `BROADCAST_URL`, `SPECTATE_WS_URL` | direcciones internas | fijas por diseño |
| `TOURNAMENT_WORKER_CONCURRENCY_MAX` | techo de batallas simultáneas | protege al servidor de un ajuste excesivo |
| `SANDBOX_STARTUP_TIMEOUT_MS`, `BOT_EXECUTION_TIMEOUT_MS` | plazos de un bot | cambiarlos altera la igualdad entre batallas |
| `RESTIC_REPOSITORY`, `RESTIC_HOSTNAME`, `RESTIC_CHECK_SUBSET_PARTS` | destino y comprobación de las copias | un cambio erróneo deja copias sin retirar o sin destino |
| `ALERT_WEBHOOK_URL` | avisos del perfil de observabilidad | quedaría sustituida por los avisos configurables en la web |

### No hace falta tocarlas

| Variables | Qué son |
|---|---|
| `API_ENTRY`, `ENGINE_ENTRY`, `WORKER_ENTRY`, `BOT_MANAGER_ENTRY`, `BOT_BUILD_WORKER_ENTRY`, `REPLAY_SERVICE_ENTRY` | fichero de arranque de cada servicio; para desarrollo |
| `S9_RUNTIME_SETTINGS_REFRESH_MS`, `TOURNAMENT_WORKER_CPU_SAMPLE_MS` | ritmos internos |
| `S9_METRICS_ENABLED` | métricas para Prometheus; apagadas |
| `STREAM_TAP_ENABLED`, `STREAM_TAP_INTERVAL_SEC`, `STREAM_TAP_MAX_FILES`, `STREAM_TAP_MAX_MB` | capturas técnicas del vídeo; apagadas |
| `PORT`, carpetas de datos, direcciones de escucha, `NODE_OPTIONS` y límites de CPU y memoria | escritos en el compose, sin variable |

### Restos sin uso, o casi, que conviene retirar

| Variable o secreto | Situación |
|---|---|
| `S9_ENABLE_REAL_BATTLE_RUNS`, `S9_MAX_CONCURRENT_REAL_BATTLE_RUNS`, `REPLAY_INGEST_REQUIRED` | del lanzador antiguo, apagado (TD-074) |
| `ARENA_ENGINE_URL` | del mismo lanzador; aún la usa la pantalla de versiones para preguntar al motor: se conserva sólo para eso |
| `STREAM_AUTOSTART` | arranque de la emisión sin la web; camino heredado |
| secreto `replay_ingest_secret` y su variable `REPLAY_INGEST_SECRET_FILE` | se entrega a dos servicios y ninguno lo lee; lo exige todavía la comprobación de `packages/readiness/config.ts` |
| `WEB_ENTRY`, `ALERT_EMAIL` | están en el ejemplo, pero el compose no las usa |

### Las lee el código, pero el compose no las entrega

`STREAM_FPS`, `STREAM_BITRATE_KBPS`, `STREAM_MAX_RETRIES` y `STREAM_RETRY_DELAY_MS` (`apps/streamer/src/config.ts:96-102`), los techos `REPLAYS_QUOTA_MAX_BYTES`, `REPLAYS_MIN_FREE_BYTES` y `REPLAYS_MAX_BYTES_PER_BATTLE`, y `S9_ADMIN_EXECUTOR_ENABLED`. Escribirlas en el fichero de configuración no tiene efecto. Las dos primeras se eligen en la web; los reintentos quedan fijos en 20 intentos cada 3 segundos.

## Preguntas a producción

1. ¿Tiene el fichero de configuración real alguna variable de la tabla de restos?
2. ¿Está activo algún perfil aparte de producción y streaming?
