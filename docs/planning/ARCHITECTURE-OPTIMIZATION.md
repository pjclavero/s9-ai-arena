# Optimización de la arquitectura

| Campo | Valor |
|---|---|
| Fecha | 2027-01-01 |
| Commit de referencia | `9c37f683` (aplicación desplegada: `4f8116e3`; lo posterior es documentación) |
| Estado | Análisis y propuesta. **No se ha retirado ni cambiado ningún servicio** |
| Alcance | Los 12 servicios propios de [`docker-compose.yml`](../../infrastructure/docker-compose.yml), más el proxy de Docker del host; consumo, límites, imágenes, registros, base de datos y presupuesto de recursos (PR #335) |
| Evidencias | Código en el commit de referencia (`ruta:línea`) y mediciones de sólo lectura del cierre de V1 (31-dic-2026 y 1-ene-2027). Las muestras en bruto no están en el repositorio |
| Dependencias | [TD-024](../roadmap/technical-debt.md#td-024), [TD-026](../roadmap/technical-debt.md#td-026), [TD-033](../roadmap/technical-debt.md#td-033), [TD-035](../roadmap/technical-debt.md#td-035), [TD-055](../roadmap/technical-debt.md#td-055), [TD-074](../roadmap/technical-debt.md#td-074), [TD-086](../roadmap/technical-debt.md#td-086); requisitos de apertura en [PUBLIC-READINESS](PUBLIC-READINESS.md) |
| Trabajo pendiente | [Plan](#plan-propuesto) y [preguntas a producción](#preguntas-a-producción) |
| Criterios de aceptación | [Al final](#criterios-de-aceptación) |

**MEDIDO** es una lectura del sistema real. **ESTIMADO** es un cálculo nuestro. Nada de este documento sale de una prueba de estrés.

## Conclusión

1. **Ningún servicio sobra por consumo.** Los 12 suman 639 MiB y el servidor conserva unos 5,2 GiB disponibles en reposo (MEDIDO).
2. **Tres contenedores no aportan nada a una partida:** `bot-manager`, `arena-engine` y `queue`. Retirarlos ahorraría unos **113 MiB** (1,7 % de la memoria) y un 2,4 % de un núcleo. La razón para hacerlo es tener menos superficie, secretos e imágenes que mantener, no la memoria.
3. **El código de `bot-manager` y `arena-engine` no se puede borrar.** Otros servicios lo importan como librería. Lo retirable es el contenedor.
4. **`replay-service` ya no sirve ni recibe replays.** Es el proceso de limpieza (*janitor*) y como tal es necesario. Se conserva.
5. **El consumo lo marca la grabación de vídeo:** 2,26 CPU de media. Una batalla 4v4 sin vídeo usa unos 0,15 núcleos entre worker y bots.
6. **Lo que crecerá con usuarios externos es la base de datos,** que guarda el código y los artefactos de los bots, y varias tablas que nadie limpia.

## Qué son «los 12 servicios»

El perfil `nucleo` **no** los contiene. Tiene siete: `gateway`, `web`, `api`, `tournament-worker`, `replay-service`, `queue` y `postgres`.

| Servicios | Perfiles |
|---|---|
| `arena-engine` (`:311`), `bot-manager` (`:512`), `bot-build-worker` (`:574`) | `development`, `production`, `external-db` |
| `backup` (`:973`) | `production`, `external-db` |
| `streamer` (`:813`) | `streaming` |

El perfil `nucleo` no incluye la construcción de bots ni las copias de seguridad; para eso hace falta `production`. El [contrato de despliegue](../../infrastructure/deploy-contract.json) lo rechaza por incompleto. `AGENTS.md` lo presentaba como el oficial y ya está corregido ([TD-055](../roadmap/technical-debt.md#td-055)).

## Resumen por servicio

Memoria MEDIDA el 1-ene con `4f8116e3`, en reposo y poco después de desplegar: media de 5 lecturas de `docker stats` en 44 s. «Pico» es el máximo del cgroup desde el arranque e incluye caché recuperable.

| Servicio | Para qué existe | Reposo | Pico | Imprescindible | Propuesta |
|---|---|---:|---:|---|---|
| `gateway` | Única entrada desde fuera | 8 MiB | 20 | Sí | Conservar |
| `web` | Ficheros de la web; página que graba el streamer | 8 MiB | 20 | Sí | Conservar |
| `api` | API, cuentas, administración | 98 MiB | 231 | Sí | Conservar |
| `tournament-worker` | Ejecuta batallas, torneos, Elo y espectador en directo | 84 MiB | 132 | Sí | Conservar; separar el anfitrión de bots |
| `bot-build-worker` | Construye y valida bots | 74 MiB | 93 | Sí, para publicar bots | Conservar |
| `postgres` | Datos y cola de trabajos | 71 MiB | 257 | Sí | Conservar |
| `backup` | Copias, restauración y operaciones desde la web | 5 MiB | 63 | Sí | Conservar; sondear menos |
| `replay-service` | Retención, papelera y purga de replays | 56 MiB | 70 | Sí, por el janitor | Conservar; documentar como janitor |
| `streamer` | Emitir y grabar | 123 MiB (37 sin caché) | 1130 | Sólo para vídeo | Bajo demanda por perfil |
| `arena-engine` | Ruta antigua `/run`, apagada | 56 MiB | 79 | **No** | Retirar el contenedor |
| `bot-manager` | Responder a su propia comprobación de salud | 43 MiB | 54 | **No** | Retirar el contenedor |
| `queue` | Aviso que nadie envía | 14 MiB | 151 | **No** | Retirar |
| **Total** | | **639 MiB** | | | |

Antes del cierre (31-dic, 13 contenedores) eran 998 MiB. El descenso viene de retirar `map-service` ([ADR-034](../adr/ADR-034-map-service-biblioteca.md)), de arrancar sin `npx` y de que la segunda lectura se hizo con los procesos recién arrancados. Falta repetirla tras un día en marcha (pregunta 1).

## Fichas

### `bot-manager`

- **Qué hace.** Sólo `/healthz` y `/version` (`apps/bot-manager/src/main.ts`). Está fuera de la red de control de Docker, así que no podría lanzar un bot.
- **Quién lo llama.** Su propia comprobación de salud y la pantalla de versiones (`apps/api/src/services/platform-checks.ts:84`).
- **Qué duplica.** Comparte imagen con `bot-build-worker`, que hace el trabajo real (`apps/bot-manager/src/build-worker.ts:480`).
- **El código es una librería viva.** Lo importan la API (`apps/api/src/routes/bots.ts:30`, `routes/keys.ts:16`, `services/bot-provenance.ts:10`), el worker, el motor y el proxy de Docker del host.
- **Ahorro.** MEDIDO: 43 MiB y un 0,5 % de un núcleo. No ahorra imagen, porque la usa el otro servicio.
- **Riesgo: bajo.** Hay que tocar a la vez el Compose, el contrato de despliegue, `platform-checks.ts`, readiness, las listas de los E2E y `infrastructure/tests/bot-manager-isolation.test.ts`. Ese test protege el aislamiento: sus garantías deben pasar a `bot-build-worker` en lo que aplique, no borrarse.

### `arena-engine`

- **Qué hace.** `/healthz` (`apps/arena-engine/src/service.ts:262`), `/version` y `POST /run` (`:271`). Este último responde 404 salvo que se active una variable (`:377`) que el Compose no define.
- **Quién lo llama.** Su comprobación de salud, `platform-checks.ts:82` y Prometheus, que no está desplegado. El lanzador `battle-run-http-launcher.ts` no lo importa ningún código que no sea de pruebas (buscado en `apps` y `packages`).
- **Las batallas no pasan por aquí.** El worker ejecuta el motor en su propio proceso.
- **El código es imprescindible.** Lo importan 26 ficheros ajenos a él: ejecutor, verificación de replays, reglas y simulador local del SDK.
- **Ahorro.** MEDIDO: 56 MiB y un 0,7 % de un núcleo. Además desaparecen una imagen y un secreto.
- **Riesgo: medio.** `infrastructure/gateway/nginx.conf:42` (no la variante `nginx-behind-proxy.conf`) declara un `upstream` hacia `arena-engine` que nadie usa. nginx resuelve ese nombre al arrancar, así que **retirar el servicio sin borrar esa línea dejaría la entrada sin arrancar**. Hacerlo junto con [TD-074](../roadmap/technical-debt.md#td-074).

### `queue` (Redis)

- **Qué hace.** Nada en la práctica. La cola real es la tabla `jobs` de PostgreSQL ([ADR-E9-001](../adr/ADR-E9-001-cola-postgres-redis.md)).
- **Quién lo usa.** Sólo `apps/tournament-worker/src/main.ts:207`, que espera avisos. El envío (`redis-signal.ts:207`) sólo se llama desde pruebas. Sin Redis, el worker consulta la tabla cada segundo, que es lo que ya ocurre.
- **Coste oculto.** Cinco servicios declaran que necesitan `queue` sana para arrancar y sólo uno la abre. **Un fallo de Redis puede impedir que arranque la API**, que no lo usa.
- **Sustitución.** Ninguna necesaria. Si algún día importa bajar del segundo de espera, PostgreSQL ya ofrece `LISTEN/NOTIFY`.
- **Ahorro.** MEDIDO: 14 MiB y un 1,2 % de un núcleo; una imagen de terceros menos que parchear.
- **Riesgo: bajo.** Afecta a cinco `depends_on`, `REDIS_URL`, el contrato, readiness y las pruebas del aviso. Es [TD-026](../roadmap/technical-debt.md#td-026).

### `replay-service`

- **Qué hace.** `/healthz`, `/metrics`, `/version`, la comprobación del volumen y **el janitor** (`apps/replay-service/src/main.ts:4-12`): retención, papelera, purga y reconciliación.
- **Qué ya no hace.** Ni servir ni recibir replays. La API los lee del volumen en sólo lectura y usa el paquete como librería (`apps/api/src/services/replay-s9r.ts:23`).
- **Por qué es necesario.** La API sólo marca filas; quien mueve y borra ficheros es el janitor (`apps/api/src/services/replay-cleanup.ts:14`).
- **Alternativa estudiada: llevar el janitor al `tournament-worker`.** Ahorraría 45–56 MiB, pero daría permiso de borrado y otro rol de base de datos al proceso que habla con los bots. Va contra [TD-033](../roadmap/technical-debt.md#td-033). **No se recomienda.**
- **Propuesta.** Conservarlo, documentarlo como janitor y retirar su secreto sin uso (ver [restos](#restos-de-rutas-retiradas)).

### `tournament-worker`

- **Qué hace.** Consume la cola (`worker.ts:399`), ejecuta batallas en su proceso, atiende a los espectadores, calcula resultados y Elo, y recoge batallas y contenedores huérfanos.
- **Imprescindible.** Sin él no hay partidas.
- **Mejora pendiente.** Es de arquitectura, no de consumo: separar el anfitrión de bots en un proceso sin credenciales (TD-033, capa 3). **Añadiría** un proceso Node, unos 50–80 MiB (ESTIMADO por comparación con los actuales). Es un gasto justificado.

### `bot-build-worker`

- **Qué hace.** Construye, analiza y prueba cada versión en un contenedor aislado. Consulta la cola cada segundo.
- **Bajo demanda.** Encaja en teoría, porque está casi siempre parado. En la práctica alguien tendría que arrancarlo, y dar a la API control sobre Docker sería peor que los 74 MiB que ahorra. **Conservar.**

### `streamer`

- **Qué hace.** Abre la página de emisión en Chromium y la codifica con FFmpeg. Ambos sólo existen mientras graba o emite.
- **Bajo demanda.** Ya lo permite el perfil `streaming`. Apagado ahorra 37 MiB de memoria real; los 123 MiB incluyen caché que el sistema recupera solo. Con el perfil apagado, la web debe decir que la emisión no está disponible.
- **Residuos.** Cada grabación deja directorios temporales de Chromium y hasta 45 MB de caché en la capa del contenedor, hasta que se recrea (MEDIDO).

### `backup`

- **Qué hace.** Copia diaria, comprobación, restauración y operaciones encargadas desde la web.
- **Consumo.** Es el servicio que más CPU gasta en reposo: un 2,9 % de un núcleo de media (MEDIDO). La causa probable es el sondeo cada 5 s (`infrastructure/backup/admin-executor.sh:64`), que abre varias conexiones `psql` por vuelta.
- **Simplificar.** Una sola consulta por vuelta, o sondear cada 15 s. Ahorro ESTIMADO: en torno a dos tercios de ese consumo. Coste: las operaciones pedidas desde la web tardarían hasta 10 s más en empezar.
- **Cuidado con la retención.** `backup.sh:910` aplica siempre 14 diarias, 8 semanales y 12 mensuales, también tras una copia manual ([TD-054](../roadmap/technical-debt.md#td-054)).

### `api`, `web`, `gateway` y `postgres`

Imprescindibles. Fundir `web` y `gateway`, dos nginx de 8 MiB, no compensa: mezclaría la entrada pública con el contenido. `postgres` y `queue` no tienen plazo de parada propio y usan los 10 s por defecto ([TD-007](../roadmap/technical-debt.md#td-007)).

### Proxy de Docker del host

No es un contenedor: es un servicio del sistema. Es la única pieza que puede crear contenedores de bots, con lista cerrada de imágenes, red, usuario y límites (`apps/bot-manager/src/docker-proxy.ts`). Imprescindible.

## Restos de rutas retiradas

| Resto | Evidencia | Efecto |
|---|---|---|
| `replay_ingest_secret` en `api` y `replay-service` (**defecto nuevo**) | Compose `:251`, `:272`, `:660`. Ningún código de servicio lo lee; sólo lo exige `packages/readiness/config.ts:158` | Secreto muerto, repartido y obligatorio para instalar |
| `arena_engine_internal_secret` | Sólo lo consume la ruta `/run`, apagada | Secreto sin función |
| `ARENA_ENGINE_URL`, `S9_ENABLE_REAL_BATTLE_RUNS`, `REPLAY_INGEST_REQUIRED` | Compose `:227`, `:230`, `:245` | Configuración que aparenta hacer algo |
| `upstream engine` | `nginx.conf:42` | Ata la entrada a un servicio retirable |
| Volúmenes `arena_bot_sources` y `arena_build_cache` | Compose `:523`, `:610`; ningún código escribe en ellos | Vacíos y copiados a diario ([TD-035](../roadmap/technical-debt.md#td-035)) |

`arena_maps` y `arena_assets` también están vacíos de uso, pero se conservan a propósito para poder restaurar copias antiguas (Compose `:1329`).

## Consumo

### En funcionamiento (MEDIDO)

| Escenario | Worker | Bots (8 en total) | Streamer | Memoria disponible mínima | Presión de CPU máx. |
|---|---|---|---|---:|---:|
| 4v4 a muerte, sin vídeo (321 s) | 7 % de un núcleo; 134 MiB | 7,8 % de un núcleo; hasta 19 MiB cada uno | — | 5030 MiB | 7,9 % |
| 4v4 capturar la bandera, 25 min | 8,7 %; ráfagas de 121 % en 5 s; 173 MiB | 8,8 %; 19 MiB | — | 4959 MiB | sin dato aquí |
| 4v4 con grabación, límite de 3 CPU | 10,1 %; 139 MiB | 8,4 %; 22 MiB | 2,14 CPU; 788 MiB | 4533 MiB | 53,6 % |
| 4v4 con grabación, límite de 4,5 CPU (actual) | — | — | 2,26 CPU; 602–623 MiB | sin dato aquí | 7,8–16,0 % |

- Con 4,5 CPU, las tres grabaciones perdieron 0,86 %, 0,10 % y 1,57 % de fotogramas; el p95 de la API fue de 1,8–2,3 ms. Con 3 CPU se perdió el 3,8 %, en una sola prueba.
- No hubo ningún proceso terminado por falta de memoria.
- CPU en reposo: 17–19 % de un núcleo entre todos los contenedores. La ventana fue corta (44 s).

### Procesos

- **Node:** siete en reposo: `api`, `tournament-worker`, `bot-build-worker`, `bot-manager`, `arena-engine`, `replay-service` y el control del `streamer`. Retirar dos deja cinco.
- **Compilador residente:** los servicios arrancan con `tsx`, que mantiene un proceso `esbuild` de 10–26 MiB por servicio (MEDIDO antes del cierre). Precompilar ahorraría unos 60 MiB en tres servicios (ESTIMADO, método sin probar).
- **Chromium y FFmpeg:** sólo durante una grabación o emisión.

### Liberación tras las batallas

- **Verificado en funcionamiento real:** tras una jornada de validación no quedó ningún contenedor de bot.
- **Implementado en tres capas:** desmontaje explícito, borrado automático de Docker y barridos periódicos (`battle-reaper.ts` y barrendero de huérfanos, cada 60 s).
- **Probado:** `mf-battle-teardown.test.ts`, `mf-runner-reaper.test.ts` y `battle-reaper-bounded.test.ts`, en `apps/tournament-worker/src/`.

### Concurrencia

Una batalla a la vez por defecto. La web admite 1 o 2, pero el presupuesto fijado en el código (4 GiB y 4 CPU para bots, con un margen de 1,25) sólo deja pasar una ([concurrencia](../operations/worker-concurrency.md)). **Nunca se han medido dos batallas simultáneas.** Por los datos anteriores cabrían sin vídeo (ESTIMADO), pero hay que medirlo antes en un entorno aparte.

### Límites declarados

Los límites de los 12 suman **16,25 GiB y 23 CPU**, en un servidor con 6,6 GiB visibles y 6 CPU. Son topes, no reservas, pero así no protegen al conjunto: `arena-engine` y `bot-manager` tienen 2 GiB cada uno y usan unos 50 MiB.

## Imágenes y disco

| Dato (MEDIDO) | Antes | Después |
|---|---|---|
| Imagen de `api` | 842 MB | 320 MB |
| Disco ocupado | 43 % | 18 % tras limpiar (9,8 de 59 GB) |
| Registro del sistema | 616 MB | 272 MB |

- La reducción viene de instalar sin dependencias de desarrollo y quitar `npm` de la imagen. El tamaño actual de las demás está pendiente (pregunta 2).
- Cada servicio Node construye su propia capa de dependencias, aunque sean las mismas. Una base común evitaría repetirla. El ahorro calculado antes (1,6 GB por versión) usaba los tamaños antiguos: **hay que recalcularlo**.
- Las imágenes de versiones anteriores se acumulan y se limpian a mano. **Nunca con `docker image prune -a`:** las imágenes de ejecución de bots figuran sin contenedores y se borrarían.
- Registros de contenedores: tope de 30 MB cada uno, 360 MB en total; ocupaban 9 MB.

## Almacenamiento

### Replays

72 ficheros, 58,65 MB; mediana 56 KB, percentil 90 de 759 KB y máximo 18,6 MB, que es un vídeo (MEDIDO). La cuota es de 20 GiB, con una reserva libre de 5 GiB y 64 MiB como máximo por batalla. La limpieza automática y la retención de vídeos vienen **desactivadas**. Al tamaño medio actual la cuota no aprieta; los vídeos sí lo harán.

### Base de datos

15 MB en total (MEDIDO). Lo que más ocupa: código de bots (103 versiones, 1 MB), artefactos (79, 912 KB) y auditoría (1162 filas, 800 KB).

**Crece con cada bot.** El código (`migrations.ts:230`) y el artefacto (`:639`) van dentro de PostgreSQL. Falta acotarlo por cuenta. Cada copia diaria arrastra ese volumen. Ver [PUBLIC-READINESS](PUBLIC-READINESS.md), requisito R8.3.

**Tablas sin limpieza periódica (defecto nuevo).** Buscadas todas las sentencias de borrado de `apps` y `packages`:

| Tabla | Filas | Qué guarda de más |
|---|---:|---|
| `sessions`, `session_refresh_tokens` | 299 / 390 | Sesiones caducadas, con dirección de red y navegador |
| `password_resets` | — | Enlaces usados o caducados |
| `jobs` | 181 | Trabajos terminados |
| `admin_operations`, `replay_cleanup_plans`, `streaming_sessions` | — | Historial sin plazo |
| `builds`, `artifacts` | 86 / 79 | Construcciones rechazadas o sustituidas |
| `replay_janitor_state` | — | Posiblemente una fila por arranque (pregunta 4) |

`audit_log` tampoco se limpia, a propósito: es de sólo inserción.

### Coste de la auditoría

Insignificante hoy. No tiene índice por fecha, así que las pantallas que la consultan se encarecerán con el uso ([TD-086](../roadmap/technical-debt.md#td-086)). Con usuarios externos hace falta una política de archivo.

## Presupuesto de recursos: actualización del PR #335

El [PR #335](https://github.com/pjclavero/s9-ai-arena/pull/335) sigue en borrador, tiene conflictos con `main` y sus cifras son del 23-nov. **No debe fusionarse tal cual.** La idea es buena: un presupuesto versionado con una prueba que impide superarlo.

### Qué ha cambiado

| Dato del PR | Ahora |
|---|---|
| 13 servicios, con `map-service` | 12 |
| Streamer ESTIMADO: 2,6 CPU y 820 MiB | MEDIDO: 2,26 CPU y 602–623 MiB |
| Límite propuesto del streamer: 3 CPU | **Descartar:** con 3 CPU se perdió el 3,8 % de fotogramas en la única prueba. Mantener 4,5 |
| Pico del worker: 252 MiB | 173 MiB en 25 minutos de 4v4 |
| Memoria por bot: pico de 36 MiB | 17–22 MiB |
| Riesgo de la ruta API → `arena-engine` | Cerrado: la ruta está apagada y sin llamador |

### Límites propuestos

| Servicio | Actual (CPU / MiB) | Propuesto | Base |
|---|---|---|---|
| `gateway` | 0,5 / 256 | 0,5 / 128 | pico 20 |
| `web` | 1 / 512 | 0,5 / 256 | pico 20 |
| `api` | 2 / 1024 | 2 / 768 | pico 231 (337 en otra medición) |
| `arena-engine` | 4 / 2048 | 1 / 512 o retirar | pico 79 |
| `tournament-worker` | 2 / 1024 | sin cambios | pico 173 |
| `bot-manager` | 2 / 2048 | 1 / 512 o retirar | pico 54 |
| `bot-build-worker` | 2 / 2048 | 1 / 1024 | **pico construyendo sin medir** |
| `replay-service` | 1 / 512 | sin cambios | pico 70 |
| `queue` | 1 / 512 | 0,5 / 384 o retirar | pico 151 |
| `postgres` | 2 / 2048 | 2 / 1024 | pico 257 |
| `backup` | 1 / 512 | sin cambios | pico 63; falta medirlo durante una copia |
| `streamer` | 4,5 / 4096 | 4,5 / **2048** | pico 1130; los 1536 del PR quedan justos |
| **Suma de memoria** | **16,25 GiB** | **8,5 GiB** | 7,1 GiB si se retiran los tres |

### Escenario más exigente (ESTIMADO a partir de picos medidos × 1,25)

| Concepto | MiB |
|---|---:|
| 11 servicios sin el streamer (`bot-build-worker` a 256, `backup` a 174) | 1882 |
| 8 bots a 64 | 512 |
| Streamer: 623 × 1,25 (1130 × 1,25, contando caché) | 779 (1413) |
| Un contenedor de validación de bots | 256 |
| Reserva del sistema | 768 |
| **Total** | **4197 (4831)** |
| **Libre de 6778 visibles** | **2581 (1947)** |

Cumple el mínimo de 1024 MiB del PR incluso en el caso alto. Es un cálculo pesimista: la medición directa de 4v4 con grabación dejó 4533 MiB disponibles. En CPU, la media conjunta es de unos 2,6 núcleos de 6; el límite del streamer más una ráfaga del worker (4,5 + 1,2) se acerca al total, así que **dos grabaciones a la vez no caben**.

**Sin medir:** dos batallas a la vez, el pico real de una construcción, una copia de seguridad con la versión actual, la emisión a un servicio externo y varios usuarios simultáneos.

## Plan propuesto

Cada paso es un PR independiente y reversible. Ninguno está autorizado todavía.

| Orden | Paso | Ahorro | Complejidad | Versión |
|---:|---|---|---|---|
| 1 | Corregir documentación de servicios y seguridad ([contradicciones](#contradicciones-con-la-documentación)) | — | S | Hecho |
| 2 | Retirar `replay_ingest_secret` y su configuración | Un secreto | S | V1.2 |
| 3 | Limpieza periódica de sesiones, enlaces y trabajos terminados | Crecimiento | M | V1.2 |
| 4 | Retirar `queue` (TD-026); antes, quitar los `depends_on` que sobran | 14 MiB | M | V1.2 |
| 5 | Retirar el contenedor `bot-manager` | 43 MiB | M | V1.2 |
| 6 | Retirar `arena-engine` con TD-074, empezando por el `upstream` | 56 MiB | M | V1.2 |
| 7 | Rehacer el PR #335 con esta tabla | Protección | M | V1.2 |
| 8 | Separar el anfitrión de bots (TD-033, capa 3) | Ninguno: añade memoria | L | V1.2 |
| 9 | Base común de imágenes y precompilación | Disco y unos 60 MiB | L | Sin versión |

Los pasos 4 a 6 cambian el contrato de despliegue, que ya está desfasado. Conviene cerrar [TD-055](../roadmap/technical-debt.md#td-055) antes.

## Contradicciones con la documentación

Encontradas en la auditoría. **Los documentos se corrigieron el 1 de enero de 2027**, salvo lo que se diga aquí; la tabla queda como registro. El informe de entrega es un documento histórico y no se cambia.

| Documento | Dice | Código |
|---|---|---|
| [security.md](../technical/security.md) | El contenedor de bots «no se ejecuta hoy»; la ingesta de `replay-service` va autenticada; `arena_engine_internal_secret` lo usan API y motor | Los bots se ejecutan así en producción; la ingesta ya no existe; la API no lo usa |
| [security.md](../technical/security.md) | 106 operaciones con rol mínimo | 187 en `apps/api/openapi.yaml` |
| [services.md](../technical/services.md) | 11 servicios; la API llama a `/run` y a la ingesta; el gateway llega a `replay-service` | 12; no llama a ninguna; `/replays` responde 404 en el gateway |
| Informe de entrega de V1 | `replay-service` «sirve y verifica replays» | Sólo hace limpieza |
| `AGENTS.md` | `nucleo` es el perfil oficial | No incluye validación de bots ni copias |

## Preguntas a producción

Respondidas el 1 de enero de 2027 a las 15:38, en reposo y unas siete horas después del despliegue. Todo lo de esta sección está MEDIDO.

- **Memoria:** los 12 servicios sumaban unos 620 MiB y el servidor tenía 5,26 GiB disponibles. Presión de memoria, cero.
- **Redis:** cero claves y ninguna orden de escritura en cola; sólo la espera del worker y las comprobaciones de salud. Confirma que nadie lo alimenta. Ha gastado un 1,3 % de un núcleo de media en 15 días, casi todo en comprobarse a sí mismo.
- **PostgreSQL:** 2,3 % de un núcleo de media en 15 días. La base ocupa 16 MB.
- **Sesiones:** 452 filas, 64 caducadas. Son pocas porque la instalación es joven.
- **Ruta antigua del motor:** apagada.
- **Registro público:** cerrado, y guardado así.
- **Disco:** 9,8 GB de 59 tras borrar las imágenes antiguas.
- **Registros:** cada contenedor está limitado a tres ficheros de 10 MB. Los del sistema ocupan 288 MB.
- **Copias:** última correcta el 1 de enero; 60 instantáneas guardadas.

Queda por medir la memoria tras un día entero en marcha y el pico durante la copia diaria.

## Criterios de aceptación

- [ ] Las preguntas a producción tienen respuesta y las cifras provisionales están sustituidas.
- [ ] Cada retirada va en su propio PR, con la CI verde y revisión independiente, y conserva las garantías de las pruebas que toca.
- [ ] Antes de retirar `arena-engine`, el gateway arranca sin que ese nombre exista, con una prueba que lo demuestre.
- [ ] Con Redis parado, la API arranca y una batalla termina.
- [ ] Tras cada retirada se completa un recorrido real: subir un bot, validarlo, jugar, ver el replay y hacer una copia.
- [ ] El presupuesto de recursos tiene una prueba que falla si la suma supera lo acordado, y los límites se han comprobado en un 4v4 con grabación.
- [ ] [services.md](../technical/services.md) y [security.md](../technical/security.md) coinciden con el código.
