# Estado actual — S9 AI Arena

## Resumen

Esta es la **fuente única del estado actual del proyecto**. Solo contiene el estado de hoy; los estados anteriores están archivados en [../history/status/](../history/status/) y no son vigentes.

**V1 0.5.0 está desplegada y en uso desde el 2026-12-04.** No queda ningún defecto de código conocido que la bloquee. Para darla por cerrada faltan tres cosas, y ninguna es desarrollo nuevo: fijar los 6800 kbit/s y hacer una grabación corta con el streamer nuevo, descartar cuatro batallas antiguas aparcadas y la confirmación del operador. Las congelaciones de la máquina de producción son una incidencia de infraestructura, independiente del producto y sin resolver.

```
MAIN_SHA:        94852bb9cab1a15added0a97f3fddc580e46b433  (merge del PR #386)
REVISADO:        2026-12-30
CÓDIGO:          main protegida, 4 checks obligatorios; los del commit, en verde
DESPLEGADO:      los servicios propios en 94852bb9, salvo map-service, que sigue en 966ba1b3 (medido el 2026-12-30)
MAIN VS PROD:    falta desplegar los lotes de cierre de V1 (#402 y el siguiente): seguridad de los bots, límites de torneo, motor 0.6.0, invitaciones a equipos (migración 038) y defectos menores. `map-service` deja de ser un servicio (#394) y cada servicio entra en la base con su rol (#392). La administración web está desplegada; falta comprobarla en uso
MOTOR / API:     motor 0.6.0 en main y 0.5.0 en producción · contrato OpenAPI 0.48.0 (187 operaciones) y migraciones hasta la 038 en main; 0.45.0 (180) y hasta la 037 en producción
P0 / P1 / P2:    3 P0, 7 P1 y 9 P2 abiertos en el registro de deuda
P3 CONOCIDOS:    18 P3 y 4 P4 abiertos en el registro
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
| Producción | 13 servicios, todos `healthy`. V1 se desplegó el 2026-12-04 sobre `966ba1b3`; el 2026-12-30 pasaron a `94852bb9` todos los servicios propios menos `map-service`, con las migraciones 036 y 037 | lectura directa, 2026-12-30 |

El despliegue del 2026-12-30 quitó las etiquetas propias de `api`, `web` y `streamer`. Queda sólo la de `map-service`, a propósito, porque su código propio no cambia y así se evita descargar otra imagen de Node ([TD-006](technical-debt.md#td-006)).

## Diferencia entre main y producción

El 2026-12-30 se desplegó `94852bb9`: todo lo integrado de #375 a #386, con las migraciones 036 y 037 y el compose de ese commit. Desde entonces, `main` sólo añade los defectos menores de #388, sin migración: se despliegan con `tournament-worker`, `api` y `web` ([orden](../operations/upgrades.md)).

- **Comprobado al desplegar:** 13 servicios `healthy`, la versión de cada servicio, las migraciones por nombre, los mismos datos que antes (mismo número de cuentas, bots, versiones, batallas, torneos, inscripciones y trabajos), el latido de los dos workers y una copia nueva completa.
- **Falta comprobar en uso:** una batalla de práctica con la versión nueva, las pantallas nuevas de administración y un ensayo de restauración con la copia nueva. Las copias anteriores tienen otro esquema y la web no las restaura.
- **Incidencia:** la web dejó de responder unos 11 minutos. Docker agotó su plazo para parar el `bot-build-worker` anterior (causa probable: el disco cargado) y la orden conjunta dejó a medias el relevo de `gateway`. Conviene recrear `gateway` en una orden aparte.
- **Sin guardar ningún ajuste, el comportamiento es el de antes**, con una excepción: con la captura de bandera deshabilitada, el worker no ejecuta las batallas de ese modo que ya estuvieran en la cola ([ADR-028](../adr/ADR-028-ajustes-de-operacion-en-la-web.md)).
- **Vuelta atrás:** los efectos de volver a una versión anterior están en [upgrades.md](../operations/upgrades.md). Además, el worker anterior ejecutaría las batallas de captura de bandera retenidas en la cola ([ADR-028](../adr/ADR-028-ajustes-de-operacion-en-la-web.md)).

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
| 2 | Cuatro batallas CTF del 22-nov en `needs_review`: descartarlas desde **Administración → Batallas y cola** (reencolarlas se rechaza mientras CTF esté deshabilitada, [TD-076](technical-debt.md#td-076)) | operador (exige su sesión de administrador) | descarte autorizado, sin ejecutar |
| 3 | Dar V1 por cerrada | operador | pendiente |

Lo que se hará después, por orden, está en [v1-roadmap.md](v1-roadmap.md#pendientes-por-prioridad).

## Incidencia de infraestructura abierta

La máquina de producción se **congela** a ratos: varios segundos, hasta unos 30, en los que nada avanza. Afecta también a otras máquinas del mismo hipervisor.

- **Lo que sí es nuestro:** en producción, `bot-build-worker` se reinicia cuando un bloqueo corta la base de datos. Corregido y desplegado el 2026-12-30 ([TD-081](technical-debt.md#td-081), #381).
- **El bloqueo no es un defecto de la arena.** En esos episodios el hipervisor muestra presión de memoria muy alta aun con memoria disponible. El disparador **no está identificado**.
- **Efecto en el producto:** cortes en el directo y en la emisión y, en el peor caso, trabajos que agotan su tiempo y se reintentan.
- **Estado:** pendiente de resolución, con vigilancia activa. Se sigue aparte y no bloquea el código de V1.
- **Mientras tanto:** no coincidir con las copias nocturnas del hipervisor, y comprobar que el sistema está desahogado antes de emitir, desplegar o hacer pruebas pesadas.

## Prioridades abiertas

Recuento del índice de [technical-debt.md](technical-debt.md) a 2026-12-31, contando como abiertas las que no están CERRADAS: 3 P0, 7 P1, 9 P2, 18 P3 y 4 P4. Las prioridades heredadas de la auditoría de octubre no se han reordenado; las altas posteriores llevan la suya.

| Id | Prioridad | Estado | Qué falta |
|---|---|---|---|
| [TD-006](technical-debt.md#td-006) | P0 | MEJORADA | un único commit en producción (falta sólo `map-service`) |
| [TD-007](technical-debt.md#td-007) | P0 | MEJORADA | probar que llega el aviso de copia fallida; instantánea base de la máquina; apagado limpio |
| [TD-008](technical-debt.md#td-008) | P0 | ABIERTA | nombres internos en código, tests, CI y configuración |
| [TD-012](technical-debt.md#td-012) | P1 | PARCIAL | IP real del cliente |
| [TD-013](technical-debt.md#td-013) | P1 | PARCIAL | carreras de doble envío |
| [TD-015](technical-debt.md#td-015) | P1 | PARCIAL | ciclo completo de doble eliminación y liga |
| [TD-016](technical-debt.md#td-016) | P1 | PARCIAL | piezas del catálogo sin efecto en el motor |
| [TD-025](technical-debt.md#td-025) | P1 | MEJORADA | fijar la periodicidad del ensayo de restauración |
| [TD-031](technical-debt.md#td-031) | P1 | ABIERTA | vulnerabilidades en imágenes de servicio |
| [TD-033](technical-debt.md#td-033) | P1 | PARCIAL | el proceso que habla con los bots aún tiene credenciales de BD, ya con permisos mínimos (falta la capa 3) |

## Blocked

1. **Captura de bandera:** deshabilitada desde el 22-nov, cuando cuatro batallas de práctica agotaron sus intentos por un fallo de infraestructura. La causa está corregida; volver a habilitarla exige [validarla en el servidor](../operations/ctf-validation.md).
2. **Causa de las congelaciones del hipervisor:** sin disparador identificado; la investigación corresponde a infraestructura.

## Security

| Problema | Estado | Deuda |
|---|---|---|
| Anfitrión de bots con credenciales de BD en la red `arena` | PARCIAL: cada puerto escucha sólo en su red (#389) y cada servicio tiene su rol con lo mínimo (#392), sin desplegar. Ejecutar código de terceros no está plenamente asegurado | [TD-033](technical-debt.md#td-033) |
| Worker con el secreto de sesión raíz | CERRADO (#389, sin desplegar) | [TD-043](technical-debt.md#td-043) |
| Altas de equipo por correo: revelan si una cuenta existe | CORREGIDO (#395), sin desplegar | [TD-041](technical-debt.md#td-041) |
| Inscribir en un torneo revela si un bot privado existe (400 frente a 403) | CORREGIDO (#377), desplegado el 2026-12-30 | issue #247 |
| Registro abierto por defecto, con límite por IP; se cierra en Administración → Ajustes (#385) | falta la IP real del cliente | [TD-012](technical-debt.md#td-012) |
| Imágenes con vulnerabilidades HIGH/CRITICAL | ABIERTO | [TD-031](technical-debt.md#td-031) |
| Nombres internos en código, tests, CI y configuración | ABIERTO | [TD-008](technical-debt.md#td-008) |
| Permisos de `.env` y `secrets/` en el host | CERRADO en código (#389); en el host, al aplicar el paso previo | [TD-060](technical-debt.md#td-060) |
| Rol `organizer` con visibilidad global | CERRADO (#311) | issue #306 |

## Documentación relacionada

- [v1-roadmap.md](v1-roadmap.md) · [technical-debt.md](technical-debt.md) · [known-issues.md](known-issues.md) · [pending-features.md](pending-features.md)
- [Auditoría de pendientes](../audits/2026-11/PENDING-AUDIT.md)
- [Visión general](../overview/project.md) · [Arquitectura](../overview/architecture.md) · [Operación](../operations/index.md)
- Estados anteriores (históricos): [../history/status/](../history/status/)

## Verificación

| Afirmación | Estado | Fuente |
|---|---|---|
| Checks obligatorios y administradores incluidos | RUNTIME_VERIFIED (GitHub, 2026-12-23) | `gh api repos/pjclavero/s9-ai-arena/branches/main/protection` |
| CI de `dd93b003`: completa en verde | RUNTIME_VERIFIED (GitHub, 2026-12-23) | `gh api repos/pjclavero/s9-ai-arena/commits/dd93b003/check-runs` |
| CI de `4e2fe305` (su `scan` es del 6-dic, anterior a los avisos que corrige #375): 96 `success`, 1 `neutral` y 2 `failure` | RUNTIME_VERIFIED (GitHub, 2026-12-23) | los dos fallos son de ejecuciones programadas: `acceptance` del 18-dic ([TD-078](technical-debt.md#td-078)) y `nightly` del 19-dic (causa sin identificar); las siguientes pasaron |
| Producción: 13 de 13 `healthy`, imágenes y `BUILD_COMMIT` por servicio, 36 migraciones hasta la 037, cuatro trabajos en `needs_review`, copia posterior correcta | RUNTIME_VERIFIED (2026-12-30) | `docker inspect`, `/version`, consultas `SELECT` y registro del servicio de copias |
| Batalla, torneos individual y 4v4, replay, copias, ajustes y mantenimiento tras el despliegue | REPORTADO (2026-12-04) | informe de despliegue de V1, no versionado |
| Emisión 4v4 en YouTube con imagen correcta | REPORTADO por el operador (2026-12-07) | issue #256; [medición del bitrate en #372](https://github.com/pjclavero/s9-ai-arena/pull/372) |
| 187 operaciones, contrato 0.48.0, motor 0.6.0 | CODE_VERIFIED | `apps/api/openapi.yaml`, `packages/game-rules/rules-doc.ts` |
| Recuento de deuda | CODE_VERIFIED | índice de [technical-debt.md](technical-debt.md) |
