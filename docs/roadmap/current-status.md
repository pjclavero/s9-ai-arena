# Estado actual — S9 AI Arena

## Resumen

Esta es la **fuente única del estado actual del proyecto**. Solo contiene el estado de hoy; los estados anteriores están archivados en [../history/status/](../history/status/) y no son vigentes.

**V1 0.5.0 está desplegada y en uso desde el 2026-12-04.** No queda ningún defecto de código conocido que la bloquee. Para darla por cerrada faltan tres cosas, y ninguna es desarrollo nuevo: fijar los 6800 kbit/s, descartar cuatro batallas antiguas aparcadas y la confirmación del operador. Las congelaciones de la máquina de producción son una incidencia de infraestructura, independiente del producto y sin resolver.

```
MAIN_SHA:        2e4f9bddccc45d9ee3589b491a0cd552624b8e38  (merge del PR #408)
REVISADO:        2027-01-01
CÓDIGO:          main protegida, 4 checks obligatorios; los del commit, en verde
DESPLEGADO:      los 10 servicios propios en 2e4f9bdd (medido el 2027-01-01); map-service, retirado
MAIN VS PROD:    iguales en 2e4f9bdd; lo posterior es sólo documentación
MOTOR / API:     motor 0.6.0 · contrato OpenAPI 0.50.0 (187 operaciones) · migraciones hasta la 038
P0 / P1 / P2:    0 P0, 1 P1 y 14 P2 abiertos en el registro de deuda
P3 CONOCIDOS:    13 P3 y 6 P4 abiertos en el registro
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
| `main` | `2e4f9bdd` (merge del PR #408). Cuatro checks obligatorios (`semaforo` y los tres de `functional-e2e`), también para administradores | API de GitHub, 2027-01-01 |
| Producción | 12 servicios, todos `healthy`: los 10 propios en `2e4f9bdd`, PostgreSQL y Redis. V1 se desplegó el 2026-12-04 sobre `966ba1b3` | lectura directa, 2027-01-01 |

Ningún servicio tiene ya etiqueta propia: todos usan la del mismo commit.

## Diferencia entre main y producción

El 2027-01-01 por la tarde se desplegó `2e4f9bdd` (#406 y #408): la verificación en dos pasos se puede apagar desde Ajustes ([ADR-038](../adr/ADR-038-2fa-desactivable.md)); sin migraciones. Esa mañana, `4f8116e3` (#404): imágenes de Node sin dependencias de desarrollo, el streamer con 4,5 CPU y sin la barra del traductor, y defectos menores; sin migraciones. Antes, el 2026-12-31, `13ea6c57`: #388 a #400, con la migración 038, un rol de PostgreSQL por servicio, el secreto de los tickets, el motor 0.6.0 y sin `map-service` ([procedimiento](../operations/upgrades.md)).

- **Comprobado al desplegar `2e4f9bdd`:** 12 servicios `healthy`, el commit de cada uno, los mismos datos que antes, copia previa verificada y una batalla con contenedores y su replay verificado.
- **Comprobado al desplegar `4f8116e3`:** 12 servicios `healthy`, el commit de cada uno, sin deriva en los 10 propios, los mismos datos que antes, copia previa verificada y una batalla con capturas de control. Terminada también la transición de las imágenes de los bots: el proxy de Docker sólo admite las vigentes, comprobado con una batalla entre un bot de Node y otro de Python.
- **Comprobado al desplegar `13ea6c57`:** 12 servicios `healthy`, el commit de cada uno, los mismos datos que antes, ningún permiso denegado en la base de datos, la red de los bots aislada y una copia nueva completa.
- **Comprobado en uso, el mismo día:** bots en Python y Node, batallas y replays (también los grabados con el motor 0.5.0), invitaciones a equipos, torneos, mapas sin `map-service`, ensayo aislado de restauración y administración. Sin defectos graves; seis menores.
- **Captura de bandera, validada en el servidor:** batallas hasta el límite técnico y, el 2027-01-01, siete con bots que capturan de verdad ([resultados](../operations/ctf-validation.md)). El operador autorizó habilitarla en práctica en cuanto se descarten cuatro batallas antiguas; en torneos sigue fuera.
- **Emisión y batalla a la vez, sólo grabando:** tres 4v4 seguidas a 1080p30 con 4,5 CPU, a 30 FPS. Se pierde el 0,86 %, el 0,10 % y el 1,57 % de los fotogramas: **una de las tres supera el 1 % admitido**, y en esa la presión de CPU llegó un momento al 16 % (límite, 10 %) ([medición](../operations/streaming.md#medicion-2027-01-01)).
- **No comprobado:** una restauración sobre la base de datos activa.
- **Sin guardar ningún ajuste, el comportamiento es el de antes**, con una excepción: con la captura de bandera deshabilitada, el worker no ejecuta las batallas de ese modo que ya estuvieran en la cola ([ADR-028](../adr/ADR-028-ajustes-de-operacion-en-la-web.md)).
- **Vuelta atrás:** los efectos de volver a una versión anterior están en [upgrades.md](../operations/upgrades.md). Además, el worker anterior ejecutaría las batallas de captura de bandera retenidas en la cola ([ADR-028](../adr/ADR-028-ajustes-de-operacion-en-la-web.md)). Volver a `13ea6c57` no exige tocar la lista que admite el proxy de Docker, porque usa las mismas imágenes de bots; volver a una versión anterior a esa exige cambiarla antes.

## Estado por área

| Área | Integrado | Probado | Desplegado | Verificado en producción |
|---|---|---|---|---|
| Recorrido del jugador (cuenta, bot, build en sandbox, publicación, batalla, visor, replay) | sí | CI (`golden`, `docker-e2e`) | sí | sí: batalla 1v1 y su replay |
| Batallas por equipos hasta 4v4 | sí | CI (`team-battle-4v4.spec.ts`) | sí | sí |
| Torneos individuales y por equipos (Team Deathmatch) | sí | ciclo completo: `v1-tournament-cycle.e2e.test.ts` | sí | sí: uno individual y uno 4v4 |
| Doble eliminación y liga | sí | ciclo completo: `v1-tournament-cycle.e2e.test.ts` (#393) | sí | liga: sí; doble eliminación: sólo la vista previa del cuadro |
| Captura de bandera en práctica | sí | CI (`ctf-long-battle.test.ts`) | sí, **deshabilitada** | sí: hasta el límite técnico y con capturas, prórroga y devoluciones (2027-01-01) |
| CTF y control de zona en torneos | se rechazan (400) | sí | sí | fuera de V1 ([TD-070](technical-debt.md#td-070)) |
| Replays S9R/1, retención, papelera y exportación | sí | sí | sí | sí: grabación y verificación |
| Copias, verificación, ensayo y restauración desde la web | sí | CI (E2E con SFTP) | sí | sí: copia y restauración de prueba. La restauración viva no se ha ejecutado |
| Cuenta: contraseña, 2FA, sesiones, recuperación | sí | sí | sí | parcial |
| Administración: usuarios, ajustes, cola, moderación, catálogo, mantenimiento, avisos | sí | sí | sí | sí: 19 de las 23 operaciones de administración completas y 4 en parte (2026-12-31) |
| Espectador público y replays públicos | sí | sí | sí | replays: lista y replay sin sesión, el 2026-12-31 sobre `94852bb9`; directo público: no verificado. Se activan en la web |
| Streaming a YouTube | sí | CI (imagen y alertas) | sí | sí: emisión 4v4 real el 2026-12-07 con la imagen correcta y **aviso de bitrate bajo**. La corrección (#372) está desplegada; falta comprobarla en una emisión real |
| Streaming V2 y Broadcast Manager | no: sólo diseño | — | — | ver [v1-roadmap.md](v1-roadmap.md#streaming-v2-y-broadcast-manager) |

## Qué falta para cerrar V1

| # | Qué | Quién | Estado |
|---|---|---|---|
| 1 | Streamer con bitrate constante (#372): fijar 6800 kbit/s en **Administración → Streaming**. La imagen y la estabilidad ya se comprobaron grabando (2027-01-01); el bitrate constante sólo se aplica al emitir (RTMPS) y se validará en la próxima emisión | operador (exige su sesión de administrador) | desplegado el 2026-12-23 |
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

Recuento del índice de [technical-debt.md](technical-debt.md) a 2027-01-01, contando como abiertas las que no están CERRADAS: 34 en total (0 P0, 1 P1, 14 P2, 13 P3 y 6 P4). Las prioridades se revisaron ese día. La tabla recoge las que eran P0 o P1.

| Id | Prioridad | Estado | Qué falta |
|---|---|---|---|
| [TD-007](technical-debt.md#td-007) | P2 | MEJORADA | probar que llega el aviso de copia fallida; instantánea base de la máquina; apagado limpio |
| [TD-025](technical-debt.md#td-025) | P2 | MEJORADA | fijar la periodicidad del ensayo de restauración |
| [TD-031](technical-debt.md#td-031) | P2 | PARCIAL | vulnerabilidades HIGH en imágenes de servicio; ninguna CRITICAL con arreglo |
| [TD-033](technical-debt.md#td-033) | P1 | PARCIAL | el proceso que habla con los bots aún tiene credenciales de BD, ya con permisos mínimos (falta la capa 3) |

## Blocked

1. **Captura de bandera:** deshabilitada desde el 22-nov. La causa está corregida y [validada en el servidor](../operations/ctf-validation.md); autorizada en práctica; falta descartar cuatro batallas antiguas.
2. **Causa de las congelaciones del hipervisor:** sin disparador identificado; la investigación corresponde a infraestructura.

## Security

| Problema | Estado | Deuda |
|---|---|---|
| Anfitrión de bots con credenciales de BD en la red `arena` | PARCIAL: cada puerto escucha sólo en su red (#389) y cada servicio tiene su rol con lo mínimo (#392), desplegado el 2026-12-31. Ejecutar código de terceros no está plenamente asegurado | [TD-033](technical-debt.md#td-033) |
| Worker con el secreto de sesión raíz | CERRADO (#389), desplegado el 2026-12-31 | [TD-043](technical-debt.md#td-043) |
| Altas de equipo por correo: revelan si una cuenta existe | CORREGIDO (#395), desplegado el 2026-12-31 | [TD-041](technical-debt.md#td-041) |
| Inscribir en un torneo revela si un bot privado existe (400 frente a 403) | CORREGIDO (#377), desplegado el 2026-12-30 | issue #247 |
| Registro de cuentas | CERRADO en producción por decisión del operador; las altas las hace un administrador con enlace de activación (#385) | [TD-012](technical-debt.md#td-012) |
| Imágenes con vulnerabilidades HIGH | PARCIAL | [TD-031](technical-debt.md#td-031) |
| Topología interna en el repositorio público | CERRADO (#404), con gate en la CI | [TD-008](technical-debt.md#td-008) |
| Permisos de `.env` y `secrets/` en el host | CERRADO (#389), aplicado en el host el 2026-12-31 | [TD-060](technical-debt.md#td-060) |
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
| Producción: 12 de 12 `healthy`, commit por servicio, 37 migraciones hasta la 038, roles de base de datos, copia posterior y ensayo de restauración correctos | RUNTIME_VERIFIED (2026-12-31) | `docker inspect`, `runtime-drift-scan`, `roles:check`, `network-probe` y registro del servicio de copias |
| Batalla, torneos individual y 4v4, replay, copias, ajustes y mantenimiento tras el despliegue | REPORTADO (2026-12-04) | informe de despliegue de V1, no versionado |
| Emisión 4v4 en YouTube con imagen correcta | REPORTADO por el operador (2026-12-07) | issue #256; [medición del bitrate en #372](https://github.com/pjclavero/s9-ai-arena/pull/372) |
| 187 operaciones, contrato 0.50.0, motor 0.6.0 | CODE_VERIFIED | `apps/api/openapi.yaml`, `packages/game-rules/rules-doc.ts` |
| Recuento de deuda | CODE_VERIFIED | índice de [technical-debt.md](technical-debt.md) |
