# Estado actual — S9 AI Arena

## Resumen

Esta es la **fuente única del estado actual del proyecto**. Solo contiene el estado de hoy; los estados anteriores están archivados en [../history/status/](../history/status/) y no son vigentes.

**V1 0.5.0 está desplegada y en uso desde el 2026-12-04.** No queda ningún defecto de código conocido que la bloquee. Para darla por cerrada faltan tres cosas, y ninguna es desarrollo nuevo: fijar los 6800 kbit/s y hacer una grabación corta con el streamer nuevo, descartar cuatro batallas antiguas aparcadas y la confirmación del operador. Las congelaciones de la máquina de producción son una incidencia de infraestructura, independiente del producto y sin resolver.

```
MAIN_SHA:        94852bb9cab1a15added0a97f3fddc580e46b433  (merge del PR #386)
REVISADO:        2026-12-29
CÓDIGO:          main protegida, 4 checks obligatorios; los del commit, en verde
DESPLEGADO:      streamer en dd93b003; api y web en 4e2fe305; los otros 8 servicios propios en 966ba1b3 (medido el 2026-12-29)
MAIN VS PROD:    pendientes de desplegar `semver` de #375 (imágenes de Node), #376 (bot-build-worker, api y web) y #377 (api y web, juntos); los arreglos de #310 y #264, también api y web juntos; #380 (replay-service, tournament-worker, api y web); TD-081 (#381: bot-manager y bot-build-worker); seis huecos de la administración web (#382: api y web, juntos); otros tres (#383: backup, streamer, tournament-worker, api y web); dos más, con la migración 036 (#384: api, web y bot-build-worker); el registro de cuentas, con la migración 037 (#385: api y web); y los nueve huecos restantes de la administración web (#386: tournament-worker, api y web)
MOTOR / API:     motor 0.5.0 · contrato OpenAPI 0.45.0 en main (180 operaciones), 0.38.0 en producción · migraciones hasta la 037 en main, hasta la 035 en producción
P0 / P1 / P2:    3 P0, 8 P1 y 13 P2 abiertos en el registro de deuda
P3 CONOCIDOS:    25 P3 y 4 P4 abiertos en el registro
```

## Índice

- [Fases de madurez](#fases-de-madurez)
- [Código y despliegue](#código-y-despliegue)
- [Diferencia entre main y producción](#diferencia-entre-main-y-producción)
- [Estado por área](#estado-por-área)
- [Qué falta para cerrar V1](#qué-falta-para-cerrar-v1)
- [Incidencia de infraestructura abierta](#incidencia-de-infraestructura-abierta)
- [Prioridades abiertas](#prioridades-abiertas)
- [Blocked](#blocked)
- [Security](#security)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

## Fases de madurez

| Fase | Qué significa |
|---|---|
| **Integrado** | Está en `main` (la rama protegida). |
| **Probado** | Lo ejerce la CI de `main` o una suite de tests citada. |
| **Desplegado** | Corre en producción. |
| **Verificado en producción** | Hay evidencia de que, ya desplegado, se comprobó en producción. Sin evidencia se escribe «no verificado». |

## Código y despliegue

| Plano | Estado | Cómo se sabe |
|---|---|---|
| `main` | `94852bb9` (merge del PR #386). Cuatro checks obligatorios (`semaforo` y los tres de `functional-e2e`), también para administradores | API de GitHub, 2026-12-29 |
| Producción | 13 servicios, todos `healthy`. V1 se desplegó el 2026-12-04 sobre `966ba1b3`; el 5 y el 6 de diciembre se actualizaron sólo `api` y `web` (#370 y #371), y el 23 sólo el `streamer` (#372) | lectura directa, 2026-12-29 |

El próximo despliegue **completo** debe quitar las etiquetas propias de `api`, `web` y `streamer` para que todos los servicios vuelvan a un único commit ([TD-006](technical-debt.md#td-006)).

## Diferencia entre main y producción

Entre `966ba1b3` y `4e2fe305` hay 10 commits, los de #370 y #371. Tocan la API, la web, un test del `tournament-worker` y documentación. `api` y `web` ya están en `4e2fe305`; el código de ejecución de los demás servicios no cambia.

Después entraron #375 (dependencias; de ellas sólo `semver` llega a producción) y #372 (bitrate constante del streamer). #372 está desplegado desde el 2026-12-23, sólo en el `streamer`; #375, no: `semver` cambia en todas las imágenes de Node, no sólo en la API.

#376 (cola de batallas y builds, contrato 0.39.0) tampoco está desplegado. Afecta a `bot-build-worker`, `api` y `web`, en ese orden: primero el worker, después la API y la web. No trae migraciones.

#377 (excluir inscripciones desde la ficha del torneo y 404 uniforme al inscribir, contrato 0.40.0) tampoco. Afecta a `api` y `web`, que se despliegan juntos. No trae migraciones.

Los arreglos de #310 (un torneo por equipos exige reglas) y #264 (las semillas se publican al terminar), contrato 0.41.0, tampoco. Afectan a `api` y `web`, que se despliegan juntos. No traen migraciones.

#380 (el motor no anuncia ni acepta en silencio lo que no aplica, y las estadísticas sólo restan de los disparos los disparos rechazados) tampoco. Afecta a `replay-service`, `tournament-worker`, `api` y `web`, en ese orden. El motor sigue en 0.5.0, los replays existentes se verifican igual y no trae migraciones ([ADR-026](../adr/ADR-026-anuncios-sin-efecto.md)).

#381 (cortes de la base de datos en el worker de builds, TD-081) tampoco. Afecta a `bot-manager` y `bot-build-worker`, que comparten imagen (`BOT_MANAGER_TAG`). No trae migraciones ni variables nuevas. Esa imagen incluye también el worker de #376 y los cambios de motor de #380, que se aplican en la partida de humo del build. Un build que agota sus intentos se ve en la cola con la web actual, pero **descartarlo** exige desplegar `api` y `web` con #376.

#382 (administración web: retirar una versión de un bot, versiones no elegibles, clasificación por equipos, nombre visible, cola completa y opciones al crear un torneo) tampoco. Afecta a `api` y `web`, que se despliegan juntos. El contrato sigue en 0.41.0 y no trae migraciones.

#383 (captura de bandera, control de tasa de la emisión y horario y retención de las copias desde la web, contrato 0.42.0) tampoco. Afecta a `backup`, `streamer` (si se usa), `tournament-worker`, `api` y `web`, en ese orden; los tres últimos, juntos. No trae migraciones, y desplegarlo no cambia ningún comportamiento hasta que se guarde un valor, con una excepción: con la captura de bandera deshabilitada, el worker deja de ejecutar las batallas de ese modo que ya estuvieran en la cola ([ADR-028](../adr/ADR-028-ajustes-de-operacion-en-la-web.md)).

#384 (auditoría con filtros y detalle, versiones y comprobaciones, y supervisión de `bot-build-worker`, contrato 0.43.0) tampoco. **Trae la migración 036**, aditiva: se aplica antes de recrear la API. Afecta a `api` y `web`, juntos, y después a `bot-build-worker`. Volver atrás no obliga a deshacer la migración. Después de desplegar hay que hacer una copia: las anteriores tienen otro esquema y la restauración desde la web no las admite ([ADR-029](../adr/ADR-029-lo-que-la-web-ensena-de-auditoria-y-versiones.md)).

#385 (registro abierto o cerrado y cuentas creadas por un administrador, contrato 0.44.0) tampoco. **Trae la migración 037**, aditiva: una tabla nueva, que se crea antes de recrear la API. Afecta a `api` y `web`, juntos. Desplegarlo no cambia nada: el registro sigue abierto hasta que se cierre en Ajustes. Volver atrás no obliga a deshacer la migración, pero **vuelve a abrir el registro**, porque la API anterior no conoce el ajuste. Después de desplegar hay que hacer una copia, como con #384 ([ADR-030](../adr/ADR-030-cuentas-creadas-por-un-administrador.md)).

#386 (los nueve huecos de prioridad baja: W-06 a W-09, W-18 a W-20, W-22 y W-23; contrato 0.45.0) tampoco. **Sin migración.** Afecta a `tournament-worker` y después a `api` y `web`, juntos. Desplegarlo no cambia nada hasta que se guarde un ajuste. Volver atrás devuelve los límites a los valores fijos, pero **las reglas de plataforma guardadas siguen valiendo** ([ADR-031](../adr/ADR-031-reglas-de-plataforma.md)). Con esto no queda ningún hueco de la administración web por programar; falta desplegarlos y comprobarlos.

## Estado por área

| Área | Integrado | Probado | Desplegado | Verificado en producción |
|---|---|---|---|---|
| Recorrido del jugador (cuenta, bot, build en sandbox, publicación, batalla, visor, replay) | sí | CI (`golden`, `docker-e2e`) | sí | sí: batalla 1v1 y su replay |
| Batallas por equipos hasta 4v4 | sí | CI (`team-battle-4v4.spec.ts`) | sí | sí |
| Torneos individuales y por equipos (Team Deathmatch) | sí | ciclo completo: `v1-tournament-cycle.e2e.test.ts` | sí | sí: uno individual y uno 4v4 |
| Doble eliminación y liga | sí | sólo el generador ([TD-015](technical-debt.md#td-015)) | sí | no verificado |
| Captura de bandera en práctica | sí | — | sí, **deshabilitada** | falló el 22-nov; ver [Blocked](#blocked) |
| CTF y control de zona en torneos | se rechazan (400) | sí | sí | fuera de V1 ([TD-070](technical-debt.md#td-070)) |
| Replays S9R/1, retención, papelera y exportación | sí | sí | sí | sí: grabación y verificación |
| Copias, verificación, ensayo y restauración desde la web | sí | CI (E2E con SFTP) | sí | sí: copia y restauración de prueba. La restauración viva no se ha ejecutado |
| Cuenta: contraseña, 2FA, sesiones, recuperación | sí | sí | sí | parcial |
| Administración: usuarios, ajustes, cola, moderación, catálogo, mantenimiento, avisos | sí | sí | sí | ajustes, cola, copias, mantenimiento y estado: sí; resto no verificado |
| Espectador público y replays públicos | sí | sí | sí | no verificado; se activan en la web |
| Streaming a YouTube | sí | CI (imagen y alertas) | sí | sí: emisión 4v4 real el 2026-12-07 con la imagen correcta y **aviso de bitrate bajo**. La corrección (#372) está desplegada; falta comprobarla en una emisión real |
| Streaming V2 y Broadcast Manager | no: sólo diseño | — | — | ver [v1-roadmap.md](v1-roadmap.md#streaming-v2-y-broadcast-manager) |

## Qué falta para cerrar V1

| # | Qué | Quién | Estado |
|---|---|---|---|
| 1 | Streamer con bitrate constante (#372): fijar 6800 kbit/s en **Administración → Streaming** y hacer una grabación corta. La grabación comprueba imagen y estabilidad, no el bitrate constante, que sólo se aplica al emitir (RTMPS): eso se validará en la próxima emisión | operador (exige su sesión de administrador) | desplegado el 2026-12-23 |
| 2 | Cuatro batallas CTF del 22-nov en `needs_review`: descartarlas desde **Administración → Batallas y cola** (no reencolarlas: el bloqueo de [TD-076](technical-debt.md#td-076) aún no está en producción) | operador (exige su sesión de administrador) | descarte autorizado, sin ejecutar |
| 3 | Dar V1 por cerrada | operador | pendiente |

Lo que se hará después, por orden, está en [v1-roadmap.md](v1-roadmap.md#pendientes-por-prioridad).

## Incidencia de infraestructura abierta

La máquina de producción se **congela** a ratos: varios segundos, hasta unos 30, en los que nada avanza. Afecta también a otras máquinas del mismo hipervisor.

- **Lo que sí es nuestro:** en producción, `bot-build-worker` se reinicia cuando un bloqueo corta la base de datos. Corregido en `main`, sin desplegar ([TD-081](technical-debt.md#td-081), #381).
- **El bloqueo no es un defecto de la arena.** En esos episodios el hipervisor muestra presión de memoria muy alta aun con memoria disponible. El disparador **no está identificado**.
- **Efecto en el producto:** cortes en el directo y en la emisión y, en el peor caso, trabajos que agotan su tiempo y se reintentan.
- **Estado:** pendiente de resolución, con vigilancia activa. Se sigue aparte y no bloquea el código de V1.
- **Mientras tanto:** no coincidir con las copias nocturnas del hipervisor, y comprobar que el sistema está desahogado antes de emitir, desplegar o hacer pruebas pesadas.

## Prioridades abiertas

Recuento del índice de [technical-debt.md](technical-debt.md) a 2026-12-24, contando como abiertas las que no están CERRADAS: 3 P0, 8 P1, 13 P2, 25 P3 y 4 P4. Las prioridades heredadas de la auditoría de octubre no se han reordenado; las altas posteriores llevan la suya.

| Id | Prioridad | Estado | Qué falta |
|---|---|---|---|
| [TD-006](technical-debt.md#td-006) | P0 | MEJORADA | un único commit en producción (próximo despliegue completo) |
| [TD-007](technical-debt.md#td-007) | P0 | MEJORADA | probar que llega el aviso de copia fallida; instantánea base de la máquina; apagado limpio |
| [TD-008](technical-debt.md#td-008) | P0 | ABIERTA | nombres internos en código, tests, CI y configuración |
| [TD-012](technical-debt.md#td-012) | P1 | PARCIAL | registro configurable e IP real del cliente |
| [TD-013](technical-debt.md#td-013) | P1 | PARCIAL | carreras de doble envío |
| [TD-015](technical-debt.md#td-015) | P1 | PARCIAL | ciclo completo de doble eliminación y liga |
| [TD-016](technical-debt.md#td-016) | P1 | PARCIAL | piezas del catálogo sin efecto en el motor |
| [TD-025](technical-debt.md#td-025) | P1 | MEJORADA | fijar la periodicidad del ensayo de restauración |
| [TD-031](technical-debt.md#td-031) | P1 | ABIERTA | vulnerabilidades en imágenes de servicio |
| [TD-033](technical-debt.md#td-033) | P1 | ABIERTA (aceptada) | credenciales de BD en la red de los bots |
| [TD-079](technical-debt.md#td-079) | P1 | ABIERTA | la prueba de aislamiento de red no se ejerce sobre la red real |

## Blocked

1. **Captura de bandera:** deshabilitada desde el 22-nov, cuando cuatro batallas de práctica agotaron sus intentos por un fallo de infraestructura. Volver a habilitarla exige corregirla y validarla en laboratorio.
2. **Causa de las congelaciones del hipervisor:** sin disparador identificado; la investigación corresponde a infraestructura.

## Security

| Problema | Estado | Deuda |
|---|---|---|
| Anfitrión de bots con credenciales de BD en la red `arena` | ABIERTO (aceptado) | [TD-033](technical-debt.md#td-033) |
| Worker con el secreto de sesión raíz | ABIERTO | [TD-043](technical-debt.md#td-043) |
| Altas de equipo por correo: revelan si una cuenta existe | ABIERTO (sin re-comprobar) | [TD-041](technical-debt.md#td-041) |
| Inscribir en un torneo revela si un bot privado existe (400 frente a 403) | CORREGIDO en `main` (#377), sin desplegar | issue #247 |
| Registro siempre abierto, con límite por IP | ABIERTO | [TD-012](technical-debt.md#td-012) |
| Imágenes con vulnerabilidades HIGH/CRITICAL | ABIERTO | [TD-031](technical-debt.md#td-031) |
| Nombres internos en código, tests, CI y configuración | ABIERTO | [TD-008](technical-debt.md#td-008) |
| Permisos de `.env` y `secrets/` en el host | ABIERTO (sin re-medir) | [TD-060](technical-debt.md#td-060) |
| Rol `organizer` con visibilidad global | CERRADO (#311) | issue #306 |

## Documentación relacionada

- [v1-roadmap.md](v1-roadmap.md) · [technical-debt.md](technical-debt.md) · [known-issues.md](known-issues.md) · [pending-features.md](pending-features.md)
- [Auditoría de pendientes](../audits/2026-11/PENDING-AUDIT.md)
- [Visión general](../overview/project.md) · [Arquitectura](../overview/architecture.md) · [Operación](../operations/index.md)
- Estados anteriores (históricos): [../history/status/](../history/status/)

## Verificación

| Afirmación | Estado | Fuente |
|---|---|---|
| Diferencia de 10 commits entre `966ba1b3` y `4e2fe305` | CODE_VERIFIED (2026-12-23) | `git rev-list --count 966ba1b3..4e2fe305` |
| Checks obligatorios y administradores incluidos | RUNTIME_VERIFIED (GitHub, 2026-12-23) | `gh api repos/pjclavero/s9-ai-arena/branches/main/protection` |
| CI de `dd93b003`: completa en verde | RUNTIME_VERIFIED (GitHub, 2026-12-23) | `gh api repos/pjclavero/s9-ai-arena/commits/dd93b003/check-runs` |
| CI de `4e2fe305` (su `scan` es del 6-dic, anterior a los avisos que corrige #375): 96 `success`, 1 `neutral` y 2 `failure` | RUNTIME_VERIFIED (GitHub, 2026-12-23) | los dos fallos son de ejecuciones programadas: `acceptance` del 18-dic ([TD-078](technical-debt.md#td-078)) y `nightly` del 19-dic (causa sin identificar); las siguientes pasaron |
| Producción: 13 de 13 `healthy`, imágenes por servicio, última migración 035, cuatro trabajos en `needs_review` | RUNTIME_VERIFIED (sólo lectura, 2026-12-23) | `docker inspect` y consultas `SELECT` del operador |
| Batalla, torneos individual y 4v4, replay, copias, ajustes y mantenimiento tras el despliegue | REPORTADO (2026-12-04) | informe de despliegue de V1, no versionado |
| Emisión 4v4 en YouTube con imagen correcta | REPORTADO por el operador (2026-12-07) | issue #256; [medición del bitrate en #372](https://github.com/pjclavero/s9-ai-arena/pull/372) |
| 180 operaciones, contrato 0.45.0 en `main` (0.38.0 en producción), motor 0.5.0 | CODE_VERIFIED | `apps/api/openapi.yaml`, `packages/game-rules/rules-doc.ts` |
| Recuento de deuda | CODE_VERIFIED | índice de [technical-debt.md](technical-debt.md) |
