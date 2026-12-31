# Workers

## Resumen

Hay dos procesos sin HTTP de negocio que reclaman trabajos de la tabla `jobs` (ver [queue.md](queue.md)):

| Worker | Qué hace | Estado |
|---|---|---|
| **tournament-worker** | **autoridad única de ejecución**: reserva cada batalla, lanza un contenedor por bot con su código, aloja motor + `ProtocolServer` + espectador, cierra la batalla una vez; procesa resultados, calendarios y clasificaciones | **FUNCIONA EN `main`** (golden path en CI). Reclama `run_battle` sólo si tiene `DOCKER_PROXY_URL` y `ARENA_ENGINE_HOST`; sin ellos lo anuncia en el log y no reclama (`apps/tournament-worker/src/main.ts:77-111`) |
| **bot-build-worker** | ejecuta el pipeline de validación de versiones de bot | **FUNCIONA EN `main`**: ejecuta tres etapas en el sandbox de contenedor; sin `DOCKER_PROXY_URL`/`BUILD_SANDBOX_HOST` rechaza todo build (`build-worker-wiring.ts:42-45`) |

El tournament-worker ejecuta el código de usuario en contenedores cuando tiene configurado el sandbox; sin él **no ejecuta batallas** (ya no cae al stub). Ver [TD-001](../roadmap/technical-debt.md#td-001) y [TD-002](../roadmap/technical-debt.md#td-002).

## Índice

- [tournament-worker](#tournament-worker)
- [bot-build-worker](#bot-build-worker)
- [Señales de vida e identidad](#señales-de-vida-e-identidad)
- [Errores / limitaciones](#errores--limitaciones)
- [Tests](#tests)
- [Verificación](#verificación)

## tournament-worker

### Trabajos que atiende

| `kind` | Handler | Efecto |
|---|---|---|
| `run_battle` | `makeRunBattleHandler` (`battle-runner.ts`) | simula la batalla y la cierra (ver más abajo) |
| `generate_schedule` | `handleGenerateSchedule` (`scheduler.ts`) | crea `matches` y `battles` del torneo y encola sus `run_battle` |
| `process_result` | `handleProcessResult` (`results.ts`) | avanza el match o el torneo; ratings y standings sólo si la batalla es `official` |
| `update_standings` | `handleUpdateStandings` (`standings.ts`) | materializa la clasificación |
| `tournament_dry_run` | `handleTournamentDryRun` | ensayo del calendario |

### Ciclo de `run_battle`

Detalle paso a paso en [battles.md](battles.md#flujo-de-datos-paso-a-paso). Resumen:

1. **Reserva atómica** `claimBattle`: `UPDATE battles … WHERE status='scheduled'` (o `running` con lease caducado) `RETURNING *`, con `claimed_by` y `lease_expires_at`. Si no la gana: `finished` → sólo stats que falten; `failed` → nada; `running` con lease vivo → `battle_busy` (duplicado).
2. **Lease** renovado cada `lease/3` (def. 45 s) junto con `jobs.locked_at`; si no se puede renovar, la ejecución se aborta y no se escribe nada.
3. **Descalificaciones administrativas**: versión fuera de `published|frozen`, `suspensions` (si se inyecta; `main.ts` no la cablea) y `artifactGuard` (cableado en `main.ts` desde la integración).
4. **Motor + agentes** (`engine-executor.ts`): mapa, ruleset (`resolveBattleRuleset`), catálogo y loadout reales; el `AgentDriver` es obligatorio. En producción `containerAgents` (`container-agents.ts`): contenedores por `ProxyContainerRunner`, postura comprobada, handshake de todos, ritmo real, CPU muestreada.
5. **Cierre** `finishBattle` en una transacción condicionada al titular: resultado (`battle-result/v1`), replay, `participants.outcome`/`cpu_ms`, `process_result`. Después `runStatsJob`.
6. **Fallos**: `SportingFailure` → derrota del culpable, sin reintento. `InfrastructureFailure` → la batalla vuelve a `scheduled` (si sigue siendo nuestra) y la cola reintenta; agotado, `failed (infrastructure)`. Error no clasificado tras reservar → se libera la reserva y el trabajo va a `needs_review`.

Una batalla `failed` sigue impidiendo que el match o el torneo se cierren ([TD-015](../roadmap/technical-debt.md#td-015)).

### Arranque de los bots: dos relojes (TD-034)

`containerAgents` aplica a **cada bot**, en paralelo, los dos relojes de `apps/bot-manager/src/startup-clock.ts` (los mismos que el build, ver [bots.md](bots.md#arranque-dos-relojes-td-034)):

| Reloj | Variable (def.) | Desde → hasta | Si se agota o falla |
|---|---|---|---|
| Plataforma | `SANDBOX_STARTUP_TIMEOUT_MS` (30000) | petición de lanzamiento de SU contenedor → señal `ready` de su bootstrap | `InfrastructureFailure(container_unavailable)` con `[sandbox_start_timeout]` o `[sandbox_start_failed]`: la batalla se reintenta, nadie pierde |
| Bot | `BOT_EXECUTION_TIMEOUT_MS` (5000) | `ready` → HELLO aceptado (`ProtocolServer.helloAt`) | `SportingFailure(bot_timeout)` de ese bot; si su código revienta o el proceso sale tras `ready`, `SportingFailure(bot_crash)` |

- Un fallo de plataforma de cualquier bot manda sobre los fallos de bot de los demás: se reintenta la batalla entera.
- Docker lento ya no se convierte en derrota: antes, si un bot conectaba y otro tardaba más de 20 s en total, el lento perdía con `bot_crash`.
- Las señales las da `createBattleLaunchHost` (`plan().startup`). Un proveedor sin señales (sólo tests) usa un plazo único `connectTimeoutMs` (def. la suma de los dos) y la clasificación anterior.
- `main.ts` parsea las variables con `startupTimeoutsFromEnv`; un valor inválido deja el worker sin ejecutar batallas y lo anuncia.
- Tras el HELLO, la batalla sigue con su guard global (`ticks × tickIntervalMs + 15 s`) y el deadline de decisión del protocolo, sin cambios.

### Sin stub en producción

`HunterBot` sólo existe ya en `testing/stub-agents.ts`, se pide explícitamente y **lanza con `NODE_ENV=production`**. `main.ts` construye `containerAgents` si hay `DOCKER_PROXY_URL` + `ARENA_ENGINE_HOST` y cargan la clave PÚBLICA de verificación (`ARTIFACT_VERIFY_KEY_FILE`) y los digests de runtime (`createBattleLaunchHost` de DEV-A, importación estática); cablea además `DbArtifactLaunchGuard` (firma por participante antes de lanzar); si falta algo, registra «EJECUCIÓN DE BATALLAS DESACTIVADA» y **no registra el handler** `run_battle` (las batallas quedan `scheduled`, visibles como pendientes). Un test comprueba que `main.ts` no importa stubs.

### Concurrencia

Lanza tantos bucles como `TOURNAMENT_WORKER_CONCURRENCY` (entero de 1 a 16; cualquier otro valor impide arrancar el worker, `concurrencyFromEnv` en `worker.ts`) o, si está vacía, `computeConcurrency()` bucles, como mínimo 1: `min(cpus − 1, floor(RAM_MB / 2048))`. Cada
bucle procesa un trabajo a la vez. Sin trabajo, espera `pollMs` (1 s) en `BLPOP` o en `sleep`.

### Clasificación de fallos de infraestructura de la batalla

`run_battle` etiqueta los fallos de infraestructura con un código que decide el reintento (`errors.ts`):

- `battle_timeout`: el guard global (margen PROPORCIONAL a la duración teórica) saltó con el motor ya jugando (tick > 0); un reintento y a revisión. Si no hubo ni un tick es `engine_start_failure`.
- `db_unavailable`: BD o red hacia ella caídas; backoff creciente, tope de 8 fallos (~8,5 min) y a revisión.
- `db_query_timeout` (SQLSTATE 57014): tope de 2 fallos.
- El contador es POR CLASE (`payload._failureCounts`), no el total de intentos.

La atribución de un error de red (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, `EAI_AGAIN`, `ENOTFOUND`, `EHOSTUNREACH`, `ENETUNREACH`, `ECONNABORTED`) a la BD se decide por su ORIGEN (puerto/IP del DSN, `cause`, `AggregateError`, pila de pg/knex o SQL antepuesto), no por el código.

**Límite conocido (P2-11):** con el DSN por nombre (producción) Node deja en `address` la IP resuelta, que no se puede comparar con el nombre; sólo queda el puerto. Un error de red al puerto de la BD con la IP de otro servicio que escuche en ese mismo puerto se clasifica como `db_unavailable`. La forma del error no permite distinguirlo. Impacto acotado: backoff con tope de 8 fallos y a revisión, sin bucles ni daño. Un test lo fija (`P2-11 · límite conocido`) para que no se amplíe sin querer.

### Espectador en directo

El worker crea un `SpectateGateway` en `SPECTATE_PORT`, porque la batalla vive en su memoria (también ahora que la conducen contenedores: el `ProtocolServer` y el motor están en este proceso). El
gateway verifica el ticket con un secreto que **este contenedor no recibe**, así que hoy rechaza
todos los tickets ([TD-028](../roadmap/technical-debt.md#td-028)). Protocolo: [websocket.md](websocket.md).

## bot-build-worker

### Trabajos que atiende

Sólo `bot_build`, con payload `{ buildId, botId, version, runtime }`. Los encola la API cuando se
envía una versión a validación (`QueueBotManager`).

### Ciclo

1. Reclama el trabajo con `FOR UPDATE SKIP LOCKED`. Los trabajos `running` cuyo bloqueo tiene más de 10 min se consideran huérfanos y se vuelven a reclamar, hasta agotar `max_attempts` (3). Uno agotado no se ejecuta más: se aparca en `needs_review` y se cierra su build (o queda `done` si el build ya estaba cerrado).
2. Ejecuta `E6PipelineBotManager.enqueueBuild`, que recorre estas etapas: `structure`, `static_analysis` (AST: `acorn` para Node y `python3` para Python), `dependencies`, `build`, **`protocol_test`, `smoke_battle`, `resource_limits`**, `secret_scan`, `sign` y `publish`.
3. Las tres etapas en negrita ejecutan el bot en el sandbox de contenedor (`build-worker-wiring.ts`), con los dos relojes de arranque de TD-034 (`SANDBOX_STARTUP_TIMEOUT_MS`, `BOT_EXECUTION_TIMEOUT_MS`; ver [bots.md](bots.md#arranque-dos-relojes-td-034)). Un valor inválido de esas variables impide arrancar el proceso. Si el sandbox no está configurado (faltan `DOCKER_PROXY_URL` o `BUILD_SANDBOX_HOST`), esas etapas son «no ejecutables»: el build queda `failed` y la versión `rejected` con este motivo: *«sandbox no verificado: etapa(s) de ejecución no ejecutable(s) [...]»*.
4. Si el ejecutor lanza una excepción y se agotan los reintentos, el resultado es el mismo: `failed`/`rejected` «no verificable». **Nunca** queda `validated` sin el pipeline completo. Aparcar el trabajo y cerrar build y versión van en una única transacción. Si ese cierre falla, el error se registra sin parar el proceso, el trabajo sigue `running` y se reintenta al vencer su bloqueo; si vuelve a fallar, se aparca sólo el trabajo y un administrador lo descarta (lo que cierra su build).
5. **Testigo de titularidad**: el final del trabajo sólo se escribe si sigue `running` con el `locked_by` y los `attempts` del claim, y sólo se cierran builds `queued` o `running`. Un worker lento no resucita un trabajo descartado ni un build cerrado.

### Cortes de la base de datos

`apps/bot-manager/src/db-outage.ts` distingue un corte (conexión rechazada o cortada, pool agotado, consulta que vence su plazo) de cualquier otro error, que sigue terminando el proceso.

- **Espera:** reintenta con una espera creciente de 1 a 30 s, con azar. Registra una línea al empezar el corte, otra cada 10 min mientras dure y otra al recuperarse.
- **Consulta atascada:** si una consulta vence su plazo pero la BD contesta a un `select 1`, no es un corte. Se repite una vez y se abandona: la cola sigue. Si guardaba un build, el trabajo gasta su intento; agotados, acaba en `needs_review`, que se descarta desde la web, o en `done` si el build ya tenía resultado.
- **Plazos** (`build-worker-main.ts`): 10 s para conectar, 15 s para obtener conexión, 25 s por consulta en el servidor y 30 s en el cliente.
- **Sin duplicados:** si se pierde la respuesta del claim, el worker retoma ese mismo trabajo, también si PostgreSQL lo aplica más tarde. Si se pierde al guardar, repite sólo el guardado; un build ya cerrado no se vuelve a publicar.
- **Intentos:** un corte durante el build no gasta intento, con un máximo de 8 entregas. Excepción: si la misma operación vence su plazo dos veces y entre medias la BD contesta (dos congelaciones cortas seguidas), cuenta como consulta atascada y sí gasta uno.
- **Corte más largo que el bloqueo (10 min):** otro worker puede tomar el trabajo. El primero, al volver, ya no es el titular y no escribe nada.

### Parada

SIGTERM y SIGINT interrumpen la espera y el proceso sale con código 0. Con un build en curso espera hasta 8 s; si no termina, el trabajo queda `running` y se reclama al vencer su bloqueo. En la imagen, el shell es el PID 1: pasa la señal y recoge los procesos huérfanos, así que no hace falta `init: true` en el compose.

### Fail-closed

| Falta | Efecto |
|---|---|
| Clave de firma (`ARTIFACT_SIGNING_KEY_FILE`) | el proceso **no arranca** |
| Configuración de BD | el proceso no arranca |
| Sandbox (`DOCKER_PROXY_URL` y `BUILD_SANDBOX_HOST`, que dan el `agentResolver`) | todo build se rechaza; con el sandbox configurado, no |

El rechazo sin sandbox es la medida de seguridad deliberada. El sandbox ya está cableado
([TD-001](../roadmap/technical-debt.md#td-001), cerrada).

## Señales de vida e identidad

| Worker | Latido | Identidad de build |
|---|---|---|
| tournament-worker | `/tmp/heartbeat` y su fila de `service_heartbeats` cada 30 s, si la BD contesta y el bucle consigue reclamar trabajo; healthcheck < 120 s | `/tmp/version.json` (mismo cuerpo que `/version`), que lee el gate con `docker exec` |
| bot-build-worker | `/tmp/heartbeat` cuando la BD contesta (como mucho cada 5 s) y durante un build, dentro de su bloqueo; healthcheck < 120 s. Con el mismo contacto, y como mucho cada 30 s, su fila de `service_heartbeats` (migración 036) | `/version` en la imagen de bot-manager |

Con la BD caída o sin contestar más de 120 s, los dos pasan a `unhealthy`. Docker no los reinicia por eso, y vuelven a
`healthy` solos. El tournament-worker tampoco late si reclamar trabajo falla por otra causa (esquema ausente, SQL
incorrecto); en los dos casos lo registra una vez, y otra al recuperarse. Durante una batalla sigue latiendo: su latido
demuestra que puede trabajar, **no** que la batalla avance. Para ver el avance hay que consultar `jobs` (ver [docs/operations/diagnostics.md](../operations/diagnostics.md)).

## Errores / limitaciones

- [TD-001](../roadmap/technical-debt.md#td-001) y [TD-002](../roadmap/technical-debt.md#td-002): cerradas (PR #152); ya no hay límite de «ningún build aprobado» ni stub.
- [TD-015](../roadmap/technical-debt.md#td-015): guardas no cableadas; `failed` bloquea los torneos.
- [TD-026](../roadmap/technical-debt.md#td-026): el aviso Redis no tiene productor.
- [TD-028](../roadmap/technical-debt.md#td-028): espectador sin secreto.

## Tests

- tournament-worker: `tournament-e2e.test.ts` (BD real, torneo completo con stub), `queue.test.ts`, `worker-degradation.test.ts`, `ratings.test.ts`, `battle-stats-canonical.test.ts`, `spectate-live.test.ts`, `redis-signal-semantics.test.ts` (requiere `REDIS_TEST_URL`; sin ella se omite).
- bot-build-worker: `apps/bot-manager/tests/pipeline.test.ts`, `static-analysis.test.ts`, `ast-analysis.test.ts`, `db-outage.test.ts`, `build-worker-db-outage.test.ts` (cortes reales de PostgreSQL y proceso real); `apps/api/src/r25-cola-builds.test.ts`.
- `battle-lifecycle.test.ts` (reserva, lease, cierre único, sin driver por defecto, DQ del motor).
- `container-agents-startup.test.ts`: TD-034 sin Docker (SandboxHost y ProtocolServer reales, contenedor simulado con el contrato del bootstrap): plataforma lenta ⇒ la batalla se juega; plataforma que no llega ⇒ infraestructura; bot lento o que revienta ⇒ `bot_timeout`/`bot_crash` de ese bot; plazos del entorno = plazos aplicados.
- `container-battle-e2e.test.ts`: batalla REAL con el código de dos bots en contenedores (opt-in `S9_RUN_REAL_DOCKER_E2E=1`, necesita Docker; no corre en el CI normal).

## Documentación relacionada

- [queue.md](queue.md) · [battles.md](battles.md) · [bots.md](bots.md) · [tournaments.md](tournaments.md) · [engine.md](engine.md) · [services.md](services.md)

## Verificación

| Afirmación | Estado | Fuente |
|---|---|---|
| Handlers del worker | CODE_VERIFIED | `apps/tournament-worker/src/main.ts:78-85` |
| Idempotencia sobre `finished` | CODE_VERIFIED | `battle-runner.ts:275` |
| Reserva atómica con lease | CODE_VERIFIED + test | `battle-runner.ts:164`; `battle-lifecycle.test.ts` |
| Versión no jugable ⇒ DQ administrativa (siempre); `suspensions`/`artifactGuard` siguen sin cablearse en `main.ts` | CODE_VERIFIED + test | `battle-runner.ts:232`; `battle-lifecycle.test.ts` («SUSPENDIDA…») |
| Driver obligatorio; contenedores en producción | CODE_VERIFIED + RUNTIME_VERIFIED (aislado) | `engine-executor.ts:133`; `main.ts:72`; `container-battle-e2e.test.ts` |
| Cierre condicionado y `process_result` en la misma transacción | CODE_VERIFIED + test | `battle-runner.ts:452-515` |
| Revisión manual al agotar (sin tocar leases vivos) | CODE_VERIFIED | `battle-runner.ts:522` |
| Concurrencia | CODE_VERIFIED | `apps/tournament-worker/src/worker.ts:71-80,178-183` |
| Etapas del pipeline | CODE_VERIFIED | `apps/bot-manager/src/pipeline.ts:239-453` |
| Rechazo sin `agentResolver` | CODE_VERIFIED | `pipeline.ts:172,467-473`; `build-worker-main.ts:31` |
| Bloqueo huérfano de 10 min | CODE_VERIFIED | `apps/bot-manager/src/build-worker.ts` (`claimBuildJob`) |
| Cortes de BD, parada y latido del bot-build-worker | CODE_VERIFIED + test | `build-worker-db-outage.test.ts`; `scripts/td081-mutants.py` |
| Producción: 22 builds `failed` | RUNTIME_VERIFIED (en la auditoría) | consulta de sólo lectura a la BD |
| TD-034 · dos relojes por bot en `containerAgents`; plataforma ⇒ infraestructura, bot ⇒ `bot_timeout`/`bot_crash` | CODE_VERIFIED + test (`integration/production-readiness`) | `container-agents.ts`; `container-agents-startup.test.ts` (8/8); mutaciones de reloj y clasificación → rojo |
