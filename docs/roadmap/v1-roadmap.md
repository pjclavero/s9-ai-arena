# Roadmap de V1 0.5.0

## Resumen

Clasificación de **todas** las funcionalidades conocidas en cuatro cajones: **V1 0.5.0** (lo que
contiene la versión desplegada el 2026-12-04), **OLA 2** (endurecimiento y residuos que no bloquean V1), **versión futura** y
**defectos y exclusiones** (lo que existe pero falla, o lo que se deja fuera a propósito). Cada fila
enlaza su código, sus tests y, cuando existen, su issue o su PR.

Este documento clasifica; no mide el estado de despliegue. Para saber qué está implementado,
integrado, probado, validado en laboratorio, desplegado y verificado en producción, lee
[current-status.md](current-status.md). Los defectos con identificador viven en
[technical-debt.md](technical-debt.md); los síntomas en [known-issues.md](known-issues.md).

Base: `main` en `94852bb9` (2026-12-29). El trabajo pendiente, en un solo sitio y por orden: [Pendientes por prioridad](#pendientes-por-prioridad). Referencias de PR e issues: `https://github.com/pjclavero/s9-ai-arena/pull/<n>` y `…/issues/<n>`.

## Índice

- [Cómo se clasifica](#cómo-se-clasifica)
- [V1 0.5.0 — en main](#v1-050--en-main)
- [Pendientes por prioridad](#pendientes-por-prioridad)
- [OLA 2](#ola-2)
- [Versión futura](#versión-futura)
- [Defectos y exclusiones de V1](#defectos-y-exclusiones-de-v1)
- [Streaming V2 y Broadcast Manager](#streaming-v2-y-broadcast-manager)
- [Verificación](#verificación)

## Cómo se clasifica

| Cajón | Criterio |
|---|---|
| **V1 0.5.0** | Funciona de punta a punta con una prueba citada: «CI» = CI obligatoria de `main` (navegador y contenedores reales); «lab» = ciclo completo con API, base de datos y motor reales, pero con bots simulados en proceso. |
| **OLA 2** | Endurecimiento y residuos de la plataforma. La OLA 2 del motor ya está integrada (motor 0.5.0, [ADR-024](../adr/ADR-024-motor-0-5-0-ola2.md)); aquí van sus P3 abiertos y lo que depende de ella. No bloquea V1. |
| **Versión futura** | No existe en el código de `main` o existe sólo como diseño. |
| **Defecto / exclusión** | Existe y falla, o se deja fuera de V1 por decisión del operador (D-OP-2) y **no se anuncia como funcional**. |

Reglas que se aplican al clasificar:

- Una función sin validación de extremo a extremo no se anuncia como disponible: se oculta y se rechaza en la web y en la API.
- El producto debe funcionar en la configuración de referencia (6 vCPU, ≈ 7 GB). Fugas, agotamiento de memoria, residuos y falta de cuotas son defectos, no optimización.
- Después de V1: primero lo que quedó a medias, luego las funciones nuevas y por último la optimización general.

## V1 0.5.0 — en main

| Funcionalidad | Código | Tests y pruebas | Referencias |
|---|---|---|---|
| Registro, inicio de sesión, refresh rotatorio, roles, auditoría | `apps/api/src/routes/auth.ts` | `rbac-matrix.test.ts`, `conformance.test.ts`; recorrido en CI | — |
| Crear bot, versionar (inmutable), clonar, diff, historial | `apps/api/src/routes/bots.ts` | `tests/browser/specs/versioning.spec.ts`; CI | — |
| Editor de loadout y validación (presupuesto, masa, energía, arma↔munición) | `packages/module-catalog`; catálogo generado `docs/user/equipment-catalog.md` | `equipment-doc.test.ts`, `apps/tournament-worker/src/elig-execution.test.ts` | — |
| Build en sandbox real y publicación de versiones | `apps/bot-manager`, proxy de Docker | `functional-e2e / golden` y `docker-e2e` (CI) | — |
| Elegibilidad de versiones (publicada ≠ elegible) | `apps/api/src/services/version-eligibility.ts` | `battle-selector-explains-ineligible-bot.spec.ts` | — |
| Visibilidad de bot y de código; publicación masiva del equipo | `apps/api/src/routes/bots.ts`, `teams.ts` | `ux255-bots-equipos-batallas.spec.ts`, `vis-broadcast.spec.ts` | — |
| Equipos (crear, miembros por correo, bots de equipo) | `apps/api/src/routes/teams.ts` | `tests/browser/specs/teams.spec.ts` | — |
| Batallas de práctica 1v1 y por equipos hasta 4v4 | `apps/api/src/routes/battles.ts` | `team-battle-4v4.spec.ts` y recorrido (CI) | — |
| Reglas de batalla (presets, personalizado, clásico; copia inmutable) | `packages/game-rules` | `rules-040-api.test.ts`, `rules-battles.spec.ts` | [ADR-021](../adr/ADR-021-reglas-de-batalla-presets-y-copia.md) |
| Motor determinista 0.5.0 y replays v2 verificables | `apps/arena-engine` | `apps/arena-engine/tests`, `regression-battles` (CI) | [ADR-024](../adr/ADR-024-motor-0-5-0-ola2.md) |
| Visor en directo y reproductor de replays (zoom, minimapa, móvil) | `apps/web` | `viewer.spec.ts`, `replay.spec.ts` (CI) | — |
| Política única de acceso a replays y batallas (`404` uniforme) | `apps/api/src/replay-access.ts`, `battle-access.ts` | tests de acceso | — |
| Torneos todos contra todos, eliminación simple y suizo, de punta a punta | `apps/tournament-worker/src` (`scheduler.ts`, `results.ts`) | `tournament-e2e.test.ts`, `tournament-lifecycle-failed.test.ts`; ciclo completo en `v1-tournament-cycle.e2e.test.ts` | #317 |
| **Torneos Team Deathmatch por equipos 2v2, 3v3 y 4v4** (inscripción de equipos completos, consentimiento de dueños, selección en la web) | `apps/api/src/routes/tournaments.ts`, `apps/web/src/pages/TournamentsPage.tsx` | `team-enrollment.test.ts`, `team4v4-runner.test.ts`; ciclo completo en `v1-tournament-cycle.e2e.test.ts` | #287, #290, #309 (mergeado), [#310](https://github.com/pjclavero/s9-ai-arena/issues/310) (la API exige las reglas) |
| Cancelar torneo; cerrar o cancelar sólo su dueño o el staff; mínimo de 2 inscritos | `apps/api/src/services/tournament-access.ts` | `tournament-cancel.test.ts`, `tournament-action-ownership.test.ts` | #288, #289, #291 |
| Una batalla `failed` ya no bloquea el cierre del torneo | `apps/tournament-worker/src/results.ts` (`settleMatch`) | `tournament-lifecycle-failed.test.ts` | #299, #301 |
| Ranking Elo por modo y temporada; V-D-E por enfrentamientos | `apps/tournament-worker/src/ratings.ts`, `season.ts`, `standings.ts` | `ratings.test.ts`, `standings-season.test.ts` | — |
| Mapas: importar, generar, editor visual, publicar | `apps/map-service` (como librería), `apps/api/src/routes/maps.ts` | `map-editor.spec.ts`, `maps.spec.ts` | — |
| Centro de Ayuda y onboarding | Ayuda generada desde `docs/user` | `eq3-help-center.spec.ts`, `onboarding.spec.ts` | — |
| Copias restic, restauración y verificación | `infrastructure/backup` | `e2e-backup-sftp`, `e2e-restore-sftp-bootstrap` (CI) | — |
| Export e import portable de bots y equipos | `scripts/portable/portable.mjs` | `portable-roundtrip.test.ts` | #300 |
| `init-secrets.sh` sin seguimiento de enlaces y `S9_SECRETS_ADOPT` | `infrastructure/scripts/init-secrets.sh` | `infrastructure/tests/init-secrets-nofollow.test.ts` | #169 |
| Ajustes de runtime del acceso público (la fila de base de datos manda; el entorno sólo la siembra) | `apps/api/src/runtime-settings.ts`, `routes/runtime-settings.ts` | `mg-runtime-settings.test.ts`, `mg-runtime-failclosed.test.ts` | migración 021 |
| Espectador y replays públicos (capacidades, **apagadas por defecto**) | `apps/api/src/public-spectate.ts`, `public-replays.ts` | `vis-broadcast.spec.ts` | activarlas es decisión del operador |
| Administración de streaming y relé RTMPS con credenciales selladas (emisión real en YouTube el 2026-12-07) | `apps/streamer/src`, `apps/api/src/routes/streaming.ts`, `apps/web/src/pages/BroadcastPage.tsx` | `eq5b-streaming-admin.spec.ts`, `streamer-real.test.ts`, `r3-relay-break.test.ts` | [ADR-023](../adr/ADR-023-streaming-rele-rtmp-y-credenciales-selladas.md), #274, #278, #279, #282, #284 |
| Cuenta: cambio de contraseña, 2FA, sesiones y recuperación con token de un administrador | `apps/web/src/pages/TwoFactorSection.tsx`, `SessionsSection.tsx` | pruebas de API y web de cada PR | #315, #347, #351, #362 |
| Primer arranque en el navegador y kit de recuperación | `apps/web/src/pages/SetupPage.tsx` | — | #352 |
| Administración web: ajustes del worker, usuarios, batallas y cola, copias y restauración, mantenimiento, estado y avisos, moderación, catálogo y mapas | `apps/web/src/pages/`, `apps/api/src/routes/admin*.ts` | `adm4-battles-queue.test.ts`, `adm6-backups.test.ts` y otras | #334, #347, #354, #356, #359, #361, #362, #364, #370, #371 |
| Replays S9R/1 con cuota, retención, papelera y exportación | `packages`, `apps/replay-service`, `apps/tournament-worker` | `replay-admin.test.ts`, `replay-cleanup.test.ts` | #332, #333, #339, #340, #345, #346, #355, #357 |
| Torneos por invitación | `apps/api/src/routes/tournaments.ts` | — | #350 |
| OLA 2 del motor integrada (daño, alcance real, HE contra muro, rearme) | `apps/arena-engine/src` | `g1-he-wall-los.test.ts`, `packages/module-catalog/range-characterization.test.ts` | #272, #273, #276, #280, #281, #285, #293, #294 |

## Pendientes por prioridad

Lista única a 2026-12-23. Los bloques van en el orden propuesto; dentro de cada uno, de más a menos importante.

### 1. Cierre de V1

| Qué | Depende de | Referencias |
|---|---|---|
| Streamer con bitrate constante, ya desplegado: fijar 6800 kbit/s, grabación corta y comprobarlo en una emisión real | sesión de administrador del operador | #372 |
| Descartar desde la web las cuatro batallas CTF en `needs_review` | sesión de administrador del operador; autorizado | TD-076 |

### 2. Incidencia de infraestructura (independiente)

Congelaciones de la máquina de producción por presión de memoria del hipervisor, sin disparador identificado. No se resuelve en este repositorio. Detalle: [current-status.md](current-status.md#incidencia-de-infraestructura-abierta).

### 3. Defectos funcionales

| Prioridad | Qué | Referencias |
|---|---|---|
| Baja | La ayuda de Streaming dice «el bitrate se ajusta solo» y sí es configurable | `apps/web/src/help/sections/streaming.tsx` |
| Baja | Enviar una versión a validación no es transaccional: un corte a mitad puede dejarla `validating` sin build | TD-082 |
| Baja | El worker de batallas no registra los cortes de la base de datos | TD-083 |
| Baja | Las partidas por enfrentamiento de un torneo no tienen límite práctico (decisión del operador) | TD-085 |
| Baja | Coste de la auditoría y de las comprobaciones si crece el uso | TD-086 |
| Baja | Filtro de replays abortados, errores de cursor, desempates no transitivos | TD-071, TD-067, TD-069, TD-073 |
| Baja | Pruebas inestables o con puntos ciegos | #254, TD-078, TD-072, TD-087, #94 |

Corregidos en `main` y sin desplegar (#376): reencolar una batalla de un modo deshabilitado (TD-076) y cerrar un `bot_build` en `needs_review` (TD-077). También sin desplegar (#377): excluir desde la web la inscripción que bloquea el cierre de un torneo (W-01) y no revelar si un bot privado existe al inscribir (#247). Y con el contrato 0.41.0: rechazar un torneo por equipos sin reglas (#310) y no publicar las semillas hasta el final (#264, [ADR-027](../adr/ADR-027-cuando-se-revela-la-semilla.md)). Además, el motor ya no anuncia lo que no aplica: `sharedTeamVision` siempre `false` y `utility` rechazado (#232, #233, #380). Y en #381, que el worker de builds espere los cortes de la base de datos en vez de terminar (TD-081). Y en #382, seis huecos de la administración web (W-02 a W-05, W-16 y W-21) y el cursor de la cola, que podía saltarse filas creadas en el mismo milisegundo. Y en #383, con el contrato 0.42.0, la captura de bandera (W-11), el control de tasa (W-12) y el horario de las copias (W-14) desde la web. Y en #384, con el contrato 0.43.0 y la migración 036, la auditoría completa (W-15), las versiones y comprobaciones (W-17), la supervisión del worker de validación de bots y el cursor del listado de replays (TD-084). Y en #385, con el contrato 0.44.0 y la migración 037, abrir o cerrar el registro y crear cuentas desde la web (W-13). Y en #386, con el contrato 0.45.0 y sin migración, los nueve huecos restantes de la administración web (W-06 a W-09, W-18 a W-20, W-22 y W-23).

### 4. Administración completa desde la web

El requisito del operador es **poder gestionarlo todo desde la web**. Los huecos (W-01 a W-23), con su prioridad, están en [pending-features.md](pending-features.md#administración-desde-la-web). **Los 23 están programados e integrados en `main`** (el último lote, #386); falta desplegarlos y comprobarlos en producción.

### 5. Endurecimiento antes de abrir a terceros

TD-012 (IP real), TD-041, TD-043, TD-033, TD-079 (prueba de aislamiento de red), TD-031, TD-008 y TD-060.

### 6. Optimización y simplificación

| Qué | Referencias |
|---|---|
| Decidir si se retiran `map-service`, `bot-manager` y `arena-engine` como servicios; en reposo ocupan unos 270 MiB entre los tres. Antes hay que demostrar que nada los usa | TD-017, TD-039, TD-074 |
| Memoria de los procesos Node y del worker | #185 |
| Capturas de bandera: corregir, validar en laboratorio y volver a habilitar | #331 |
| Emisión y batalla 4v4 a la vez: medir el margen con el hardware actual, que es fijo | [worker-concurrency.md](../operations/worker-concurrency.md) |

### 7. Mejoras visuales y funcionalidades nuevas

Composición visual de bots (#253), Streaming V2 (#275) y el resto de [Versión futura](#versión-futura). No empiezan antes que los bloques anteriores.

## OLA 2

| Funcionalidad | Código y pruebas | Referencias |
|---|---|---|
| Residuos de la OLA 2 del motor: autodaño del tirador con fuego amigo ON pegado a un muro, muros finos | `docs/technical/engine.md` (G1.5) | P3-5, P3-6 |
| Campos del catálogo sin efecto en el motor | `packages/module-catalog/effect-status.ts` | TD-016 |
| Desempate por enfrentamientos directos no transitivo | `apps/tournament-worker/src/results.ts` | TD-069, TD-073 |
| Doble eliminación y liga: ciclo completo con el motor | sólo `apps/tournament-worker/src/formats.test.ts` (generador) | TD-015 |
| Torneos con 13 participantes y byes de punta a punta | sólo unitarios | #317 |
| Carga y concurrencia del worker, pruebas dependientes del reloj | `apps/tournament-worker/src/load-config.ts` | #297 |
| Hardening antes de abrir a terceros | `docs/roadmap/technical-debt.md` | TD-031, TD-033, TD-041, TD-043 |
| Reproducir una batalla en vivo por semilla | — | TD-038 |
| Filtración por inferencia en la proyección pública del motor (identidad de entidades, torreta, blindaje) | `packages/projection` | #261, #262, #263 |
| Rendimiento de memoria | — | #185 |
| Observaciones P3 del streaming administrado | `apps/streamer`, `apps/web` | #241, #252 |
| Pruebas de la ejecución por contenedores: ruido conocido de `container-proxy-e2e` (sonda R8) | `tests/browser` | — |

## Versión futura

| Funcionalidad | Estado real en main | Referencias |
|---|---|---|
| **Streaming V2 y Broadcast Manager** (`StreamSession`, `BroadcastItem`, `BroadcastQueue`, control de retención por batalla, pestañas de Retransmisión) | **Sólo diseño**: ni los tipos ni las tablas existen en `main`. Ver la [sección propia](#streaming-v2-y-broadcast-manager) | [#275](https://github.com/pjclavero/s9-ai-arena/pull/275) (MS-1, borrador) |
| Matchmaking, `prepare-battle`, auto-run de torneos | No existe (`git grep` vacío en `apps`, `packages`, `infrastructure`) | diseños archivados en `docs/history/disenos` |
| Borrado de mapas, versiones de mapa y bots; cesión de capitanía | No hay operaciones | TD-042 |
| Campeón del torneo en la API (`championBotId` / `championTeamId`) | `champion_bot_id` sólo en base de datos y nulo en equipos | observación V1C-D02 |
| Fases visuales R16.4–R16.8 (sonido, texturas, niebla y sombreado, shaders, CDN) | R16.1–R16.3 hechas | `docs/roadmap/pending-features.md` |
| Utilidades (comando `utility`) | El catálogo no trae piezas de utilidad y el comando se rechaza. Exige versión nueva del motor | [pending-features.md](pending-features.md#utilidades), #233 |
| Visión compartida de equipo (`sharedTeamVision`) | Se anuncia siempre `false`; la simulación no la tiene. Exige versión nueva del motor | [pending-features.md](pending-features.md#vision-compartida), #232 |
| SDK .NET y SDK Java | Sólo `README.md` | `sdks/dotnet`, `sdks/java` |
| Percepción de objetivos en captura de bandera | `observation.objectives` sólo da la posición de la bandera en su base; ningún sensor detecta la caída ni la transportada | rescatado de #326; [objetivos](../user/bots/objetivos.md) |
| Ampliar blindajes, chasis y energía | Hoy hay 5 chasis, 8 blindajes y 3 piezas de energía. Auditar primero las diferencias reales; piezas nuevas sólo con un hueco demostrado | rescatado de #326; `docs/user/equipment-catalog.md` |
| Catálogo modular v2: efectos, interferencia, desplegables, guiado y tipos de daño | Sólo contratos declarativos | [engine-v2-contracts.md](../technical/engine-v2-contracts.md) |
| Presupuesto de recursos verificable por servicio | Propuesta sin aplicar. **Se conserva en #335** (abierto): prueba que cruza presupuesto y compose, guion de medición y pruebas de liberación de recursos. Sus cifras son de noviembre: antes de aplicarla hay que repetirlas con las imágenes vigentes, incluida una 4v4 con emisión; la memoria del streamer que propone (1,5 GB) está sin validar | #335, #185 |
| Composición visual de bots | Sólo inventario, matriz de piezas, contrato y su prueba. **Se conserva en #253** (abierto, sobre la rama `mejoras-visuales`) como punto de partida de las mejoras gráficas | #253 |
| WebRTC para espectadores | Descartado | [ADR-R14](../adr/ADR-R14-webrtc.md) |
| Retirar o convertir en autoridad `map-service` y `arena-engine` como servicios | Sin consumidor | TD-017, TD-039 |

## Defectos y exclusiones de V1

Los defectos abiertos están en [Pendientes por prioridad](#pendientes-por-prioridad). Aquí quedan las exclusiones y el resultado de los defectos que esta tabla seguía desde noviembre.

| ID | Qué | Estado | Referencias |
|---|---|---|---|
| EX-1 | Torneos de captura de bandera | **fuera de V1**; `POST /tournaments` responde 400 `tournament_mode_not_allowed` y la web no los ofrece | TD-070, #337 |
| EX-2 | Torneos de control de zona | **fuera de V1**, igual que EX-1 | TD-070, #337 |
| EX-3 | Batallas de práctica CTF | **deshabilitadas** hasta corregirlas y validarlas (Administración → Ajustes, #383 sin desplegar; hoy, `S9_CTF_PRACTICE_ENABLED`) | #331 |
| DEF-1 | Rol `organizer` con visibilidad global | RESUELTO | #306, #311, #312 |
| DEF-2, DEF-3 | 500 en `GET /bots?ownerId` y `DELETE /auth/sessions` | RESUELTOS | #305, #313 |
| DEF-4 | Cambiar y recuperar la contraseña | RESUELTO (recuperación con token de un administrador) | #315, #347 |
| DEF-5 | Páginas cortas en `listBots` | RESUELTO | TD-068, #316 |
| DEF-6 | `result=aborted` no incluye `technical_limit` | ABIERTO | TD-071 |
| DEF-7 | `nightly` en rojo | RESUELTO; queda `deploy-staging` | TD-019, #314, #324 |
| DEF-8 | El bye contaba como victoria | RESUELTO | #328 |
| DEF-9 | Emisión en blanco en YouTube | RESUELTO; confirmado en la emisión del 2026-12-07 | #256, #260 |
| DEF-10 | La inscripción revela si un bot existe | RESUELTO en `main`, sin desplegar | #247, #377 |

## Streaming V2 y Broadcast Manager

Comprobado contra `main` (`4e2fe305`, 2026-12-23) antes de clasificarlos como futuros:

- **Existe y se queda en V1 (Streaming V1):** el servicio `apps/streamer` (Chromium sin cabeza,
  FFmpeg y relé RTMP interno con clave sellada), la ruta `apps/api/src/routes/streaming.ts`
  (administración de la emisión y sus credenciales), la página `/broadcast` con su director
  (`apps/web/src/pages/BroadcastPage.tsx`, línea temporal pública retrasada, #284), el espectador
  con retardo (#282) y el tap de diagnóstico de la señal enviada (#279). Pruebas:
  `streamer-real.test.ts`, `eq5b-streaming-admin.spec.ts`, `r3-relay-break.test.ts`,
  `r4-relay-break.test.ts`, `streaming-ux-failover.test.ts`. Diseño vigente:
  [streaming.md](../operations/streaming.md) y
  [streaming-architecture.md](../technical/streaming-architecture.md).
- **No existe (Streaming V2 y Broadcast Manager):** `git grep` de `StreamSession`,
  `BroadcastQueue` y `battle_broadcast_controls` en `apps`, `packages` e `infrastructure` no da
  resultados. El PR [#275](https://github.com/pjclavero/s9-ai-arena/pull/275) (MS-1) es **sólo
  diseño** (borrador, sin código ni cambios en el streamer) y deja los PR MS-2…MS-8 por abrir. Sus
  cuatro decisiones de producto las tomó el operador el 2026-11-12: entrada con ticket firmado sólo
  para la cola del programa; batalla suelta en manual y torneo en automático; torneo en serie; y una
  batalla retenida nunca arranca sola.
- **Conclusión:** Streaming V2 y el Broadcast Manager son **versión futura**. Lo que está en `main`
  es Streaming V1, dentro de V1 y con una emisión real en YouTube. El aviso de
  bitrate bajo está corregido y desplegado (#372); falta comprobarlo en una emisión.

## Verificación

| Afirmación | Estado | Fuente |
|---|---|---|
| Streaming V2 y Broadcast Manager no existen en `main` | CODE_VERIFIED (2026-12-23, `4e2fe305`) | `git grep -n "StreamSession\|BroadcastQueue\|battle_broadcast_controls" -- apps packages infrastructure` (vacío) |
| El PR #275 es sólo diseño y sigue en borrador | RUNTIME_VERIFIED (GitHub, 2026-12-23) | `gh pr view 275` |
| CTF y zona se rechazan al crear un torneo | CODE_VERIFIED | `apps/tournament-worker/src/tournament-modes.ts` |
| Reencolar no consulta el bloqueo de CTF | CODE_VERIFIED (lectura; no ejecutado) | `apps/api/src/services/admin-battle-queue.ts` (`requeueJob`) |
| Memoria en reposo de `map-service`, `bot-manager` y `arena-engine` | RUNTIME_VERIFIED (una lectura, 2026-12-23) | `docker stats` en producción |
| Contrato 0.45.0 en `main` (0.38.0 en producción) con 180 operaciones, motor 0.5.0, migraciones hasta la 037 (035 en producción) | CODE_VERIFIED | `apps/api/openapi.yaml`, `packages/game-rules/rules-doc.ts`, `apps/api/src/db/migrations.ts` |
