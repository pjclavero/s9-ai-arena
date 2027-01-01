# Funciones pendientes — S9 AI Arena

## Resumen

Este documento recoge lo que **falta por construir o por terminar** en el producto. Cada elemento se ha
comprobado contra `main` (`e3bf2fa`, revisión del 2026-11-02; actualizado el 2026-12-23 contra `4e2fe305` en las filas que han cambiado): código, contrato OpenAPI, migraciones,
tests y CI. La clasificación completa, con la evidencia de cada fila, está en
[la auditoría del roadmap](../audits/2026-11/PENDING-AUDIT.md).

Categorías:
- **PARCIAL:** hay piezas en el código y falta completarlas o activarlas. Se dice qué existe y qué falta.
- **PENDIENTE:** no existe. Cada fila lleva la búsqueda que lo demuestra.
- **DESCARTADA:** decisión registrada de no hacerla. Se lista para que nadie la reabra por error.

Lo que ya está hecho **no** está aquí: se anota en [el registro de completadas](../history/status/completadas-2026-11.md).
Lo que está roto **no** es una función pendiente: es deuda y está en [technical-debt.md](technical-debt.md).

## Índice

- [Parciales](#parciales)
- [Administración desde la web](#administración-desde-la-web)
- [Pendientes](#pendientes)
- [Descartadas por decisión](#descartadas-por-decisión)
- [Completadas (ya no son pendientes)](#completadas-ya-no-son-pendientes)
- [Reglas que siguen vigentes](#reglas-que-siguen-vigentes)
- [Verificación](#verificación)

## Parciales

| Función | Qué existe | Qué falta | Deuda / referencia |
|---|---|---|---|
| Autorización de `/run` | `POST /battles/{id}/run` ya no ejecuta: sólo asegura el trabajo `run_battle` en la cola, de forma idempotente (`apps/api/src/routes/battles.ts:887-905`); rol mínimo `user` y política de lectura única | restringir el encolado al dueño o a un rol de moderación (hoy puede pedirlo quien puede leer la batalla) | [TD-039](technical-debt.md#td-039) |
| Espectador público | capability apagada por defecto (ajuste de runtime en `app_runtime_settings`; `S9_PUBLIC_SPECTATE_ENABLED` sólo siembra la fila), `#/live`, `GET /public/battles/live`, WebSocket con ticket de un uso | decidir su activación y cumplir las condiciones del gate: superficie de `/api/v1/` en el borde, `limit_conn`/`limit_req` en `/ws/`, cuota anónima calibrada | [TD-028](technical-debt.md#td-028) (cerrada) |
| Replays públicos | capability apagada por defecto (ajuste de runtime en `app_runtime_settings`; `S9_PUBLIC_REPLAYS_ENABLED` sólo siembra la fila), rutas `/public/replays*` | activarla (decisión del operador) | [TD-004](technical-debt.md#td-004) (cerrada) |
| Observabilidad con alertas | perfil compose `observability` (Prometheus, Alertmanager, Grafana, Loki, Promtail, exporters) con 33 alertas, entre ellas las del backup y las del streamer; métricas de la API tras `S9_METRICS_ENABLED` | desplegar el perfil y probar que la alerta del backup se dispara | [TD-007](technical-debt.md#td-007) |
| Streaming a plataformas (RTMPS) | servicio `streamer` y su administración web; emisión real en YouTube el 2026-12-07 con la imagen correcta; retención de MP4 y alertas con prueba | comprobar en una emisión real el bitrate constante (#372, desplegado); sin E2E en CI contra una plataforma real | issues #241 y #252 |
| Formatos de torneo | los seis (`league`, `round_robin`, `single_elimination`, `double_elimination`, `swiss`, `teams`) en API y web; generadores con tests de oro y de propiedades | todos tienen ciclo completo con el motor (#317, #393); CTF y control de zona en torneos fuera de V1 (se rechazan al crear con 400 `tournament_mode_not_allowed`) | [TD-015](technical-debt.md#td-015), [TD-070](technical-debt.md#td-070) |
| Administración web de operación | usuarios, ajustes, cola, replays, copias y restauración, mantenimiento, estado y avisos, moderación, catálogo, mapas y streaming | W-01 a W-23 están comprobados en producción, 4 de ellos en parte ([Administración desde la web](#administración-desde-la-web)). Fuera de esa lista siguen sin web descargar o borrar un vídeo, los avisos fuera de la web, retirar datos de prueba, limpiar el disco y desplegar | [TD-023](technical-debt.md#td-023) |
| Fases visuales posteriores a R16.3 | R16.1 (sprites), R16.2 (efectos) y R16.3 (panel de estadísticas) hechas. Las chispas de impacto de R16.2 no se ven en público: dependen de eventos privados | R16.4 sonido, R16.5 texturas de terreno, R16.6 niebla y sombreado deterministas, R16.7 shaders, R16.8 CDN | — |
| Futuro de `map-service` | hecho: el servicio se retiró de producción el 2026-12-31 y queda la librería ([ADR-034](../adr/ADR-034-map-service-biblioteca.md)) | — | [TD-017](technical-debt.md#td-017) |

## Administración desde la web

Requisito del operador: **toda la administración funcional se hace desde la web**. Estos son los huecos encontrados al contrastar las 169 operaciones del contrato con las llamadas de `apps/web/src` y los procedimientos de consola documentados (2026-12-23, lectura de código).

A 2026-12-28 no queda ningún hueco **de esta lista** pendiente de programar: los 23 están integrados. La auditoría del 2027-01-01 encontró otros que no estaban en ella (ver [Problemas conocidos](known-issues.md)). Se desplegaron el 2026-12-30 y el 2026-12-31 se comprobaron en producción con cuentas de prueba: 19 completos y 4 en parte (W-03, W-07, W-10 y W-12).

**La administración web no está terminada** mientras alguna operación funcional dependa sólo de consola, SQL o edición manual de la configuración. Un hueco se cierra cuando cumple su criterio y además:

- permisos comprobados en la API, no sólo en la web, con prueba negativa;
- las acciones destructivas o que afectan a otros piden confirmación, y los cambios de administración quedan en la auditoría;
- hay pruebas de API y de web, y la ayuda y la documentación de usuario lo explican;
- está desplegado y comprobado en producción.

### Huecos entre la API y la web

La operación existe y no tiene pantalla.

| Id | Qué falta | Operación | Prioridad | Estado | Se acepta cuando |
|---|---|---|---|---|---|
| W-01 | **Excluir una inscripción** que ya no puede competir. En producción bloquea el cierre y el organizador sólo puede cancelar el torneo o esperar al dueño | `excludeTournamentEntry`; en `main`, **Excluir** en la ficha del torneo (#377) | Alta | Comprobado en producción | Quien administra el torneo ve qué inscripciones no compiten y por qué, las excluye con confirmación y cierra el torneo sin consola. Un organizador ajeno no puede |
| W-02 | Retirar **una versión** de un bot; la web sólo retira el bot entero | `retireBotVersion`; en `main`, **Retirar vN** en Versiones y build del bot (#382) | Media | Comprobado en producción | El dueño retira una versión publicada desde el bot; deja de poder elegirse y las batallas pasadas no cambian |
| W-03 | Inventario de versiones no elegibles de toda la plataforma | `getBotVersionEligibilityInventory`; en `main`, **Administración → Versiones no elegibles** (#382) | Media | Comprobado en parte: no hay ninguna versión no elegible que filtrar | Un administrador ve y filtra todas las versiones no elegibles con su motivo |
| W-04 | Clasificación por equipos de un torneo | `getTeamStandings`; en `main`, en la ficha del torneo (#382) | Media | Comprobado en producción | El torneo por equipos muestra la clasificación por equipos, igual a la de la API |
| W-05 | Cambiar el nombre visible de la cuenta | `updateMe`; en `main`, **Mi cuenta → Nombre visible** (#382) | Media | Comprobado en producción | El usuario cambia su nombre desde Cuenta y se ve en el resto de páginas |
| W-21 | Configurar al crear un torneo el conjunto de mapas, el presupuesto, las partidas por enfrentamiento y el cierre de inscripciones | campos de `createTournament`; en `main`, en el formulario y en la ficha del torneo (#382). La API guarda el cierre de inscripciones, pero no cierra sola | Media | Comprobado en producción | El formulario envía los cuatro campos, valida como la API y el torneo creado los conserva |
| W-16 | Ver más de 50 batallas o trabajos en la cola | `listAdminBattles` y `listAdminJobs`; en `main`, **Cargar más** en cada lista (#382) | Media | Comprobado en producción | Se recorren todas las páginas sin repetir ni saltar filas mientras entran trabajos |
| W-06 | Historial de puntuación de un bot | `getBotRatingHistory`; en `main`, sección **Puntuación** de la ficha del bot (#386) | Baja | Comprobado en producción | La ficha del bot muestra su evolución por temporada, con estado vacío y de error |
| W-07 | Verificar la integridad de un replay | `verifyReplay`; en `main`, **Comprobar integridad** en el replay (#386) | Baja | Comprobado en parte: sólo se ha visto «Correcto» | El resultado de verificar se ve en el replay: correcto, alterado o no verificable |
| W-08 | Simular un torneo; además del botón falta poder leer el informe | `dryRunTournament` y `getTournamentDryRun` (nueva); en `main`, **Simular el torneo** en la ficha del torneo (#386) | Baja | Comprobado en producción | Se lanza la simulación y se lee su informe en la web, sin crear batallas |
| W-22 | Cambiar el nombre de un bot. Hay que tocar también la API: no trata los nombres duplicados | `updateBot`; en `main`, en el Resumen de la ficha del bot (#386) | Baja | Comprobado en producción | El dueño cambia el nombre; los duplicados e inválidos dan un error claro |
| W-23 | Listar los replays públicos sin iniciar sesión, si se activan | `listPublicReplays`; en `main`, **Replays** sin sesión (#386) | Baja | Comprobado en producción | Con la capacidad activada, un visitante ve la lista; desactivada, no hay enlace ni datos |
| W-09 | Ver más de 50 elementos del plan de limpieza de replays | `getReplayCleanupPlanItems`; en `main`, **Cargar más** en la simulación de limpieza (#386) | Baja | Comprobado en producción | Se recorre el plan completo antes de confirmar la limpieza |

**No necesitan pantalla** (sin llamada desde la web): `getBotSource`, `getBotVersion`, `getBotVersionArtifact`, `getBuild` y `getTeam` (la web usa las listas y los ficheros); `getUserPublic` (perfil público, sin página propia); `getReplay` (fichero completo; la web usa el índice, los segmentos y la exportación); `getPublicLiveBattle`, `getPublicReplay` y `downloadPublicReplay` (usa las equivalentes generales); `replaceMapVersion` (usa los borradores); `runBattle` (crear la batalla ya la encola; sigue activa y sólo reencola; restos del camino antiguo en [TD-039](technical-debt.md#td-039)); `enable2fa` (retirada, responde 410); y las órdenes genéricas `/admin/operations*` y `getAdminBackupOperation` (cada pantalla tiene la suya).

### Operaciones que todavía exigen consola

| Id | Qué | Cómo se hace hoy | Prioridad | Estado | Se acepta cuando |
|---|---|---|---|---|---|
| W-10 | Cerrar un `bot_build` en `needs_review` | SQL en producción; en `main`, **Descartar** en Batallas y cola (#376, [TD-077](technical-debt.md#td-077)) | Media | Comprobado en parte: con batallas, no con una validación de bot | Un administrador cierra el trabajo con reautenticación y auditoría; el aviso se apaga y el dueño puede volver a enviar su versión |
| W-11 | Habilitar o deshabilitar las batallas de captura de bandera | `S9_CTF_PRACTICE_ENABLED` y recrear la API; en `main`, **Administración → Ajustes → Captura de bandera** (#383) | Media | Comprobado en producción | Se cambia sin recrear la API, queda auditado y sigue afectando igual a crear y a reencolar. Con CTF deshabilitada no se ejecuta ninguna |
| W-12 | Control de tasa de la emisión (constante o con techo) | `STREAM_RATE_CONTROL` y recrear el streamer; en `main`, **Administración → Streaming → Configuración avanzada** (#383) | Media | Comprobado en parte: se guarda; falta verlo en una emisión | Se elige en Streaming y se aplica en la siguiente emisión sin recrear el contenedor |
| W-13 | Abrir o cerrar el registro de cuentas | no existía, ni como variable ([TD-012](technical-debt.md#td-012)); en `main`, **Administración → Ajustes → Registro de cuentas** y **Usuarios y seguridad → Crear una cuenta** (#385) | Media | Comprobado en producción | El registro se abre o se cierra en **Administración → Ajustes**: efecto inmediato, persistente, sin reiniciar y abierto por defecto. Cerrado, la API rechaza altas y la web lo explica. En ambos casos el administrador crea cuentas desde **Usuarios** (correo y nombre visible) y entrega a mano, sin SMTP, un enlace de activación de un solo uso, regenerable, revocable y con caducidad configurable en la web; la persona fija su contraseña. Hay lista de cuentas pendientes. Todo queda auditado, sin guardar enlaces ni tokens. El primer arranque sigue funcionando y no hay requisitos de autenticación nuevos |
| W-14 | Horario de las copias y retención de replays dentro de la copia | `BACKUP_CRON`, `REPLAY_RETENTION_DAYS`; en `main`, **Administración → Backups → Horario y retención** (#383) | Media | Comprobado en producción | Se cambian desde Copias, se ve la próxima ejecución y se aplican sin recrear el contenedor |
| W-15 | Auditoría: filtros, detalle y más de 100 filas | SQL; en `main`, **Administración → Auditoría** (#384) | Media | Comprobado en producción | Se filtra por acción, autor y fecha, se ve el detalle sin secretos y se recorre todo el historial |
| W-17 | Resultado de readiness y del escáner de deriva, en sólo lectura | scripts en el host; en `main`, **Administración → Versiones y comprobaciones** (#384), con lo que la plataforma puede ver. Lo que sólo saben los scripts sale como «no se puede comprobar desde aquí» | Media | Comprobado en producción | Se ve el último resultado y su fecha; si es antiguo o falta, se avisa |
| W-18 | Exportar e importar bots y equipos | `scripts/portable/portable.mjs`; en `main`, **Mi cuenta → Exportar e importar bots y equipos** (#386) | Baja | Comprobado en producción | El dueño exporta e importa desde la web con las mismas comprobaciones que el script y sin secretos |
| W-19 | Reglas de plataforma: presupuesto y categorías prohibidas | `bootstrap` o SQL; en `main`, **Administración → Catálogo y mapas → Reglas de plataforma** (#386, [ADR-031](../adr/ADR-031-reglas-de-plataforma.md)) | Baja | Comprobado en producción | Se cambian con vista previa y auditoría; los torneos y batallas ya creados no cambian |
| W-20 | Límites de registro, inicio de sesión, versiones por hora y espectadores | fijos en el código; en `main`, **Administración → Ajustes → Límites** (#386) | Baja | Comprobado en producción | Se cambian dentro de márgenes seguros, se aplican sin reiniciar y quedan auditados |

### Lo que se queda en el host

No es administración funcional: activar la ejecución de batallas (configuración del proxy de Docker); instalar, actualizar y volver atrás; migraciones; secretos y certificados; cortafuegos y proxy de Docker; montar un host nuevo; activar los perfiles de streaming y observabilidad; y recuperar el sistema cuando la base de datos o el worker no arrancan.

## Pendientes

| Función | Comprobado que no existe | Diseño |
|---|---|---|
| **prepare-battle** (puente match de torneo -> batalla preparada) | `git grep -niE "prepare-?battle\|matchmaking" -- apps packages infrastructure` sin resultados; ninguna de las 180 operaciones de `apps/api/openapi.yaml` se llama así | [R12_PREPARE_BATTLE_MATCHMAKING](../history/disenos/R12_PREPARE_BATTLE_MATCHMAKING.md) §1 |
| **Matchmaking** (tickets, estados, `#/matchmaking`) | misma búsqueda; ninguna tabla en `apps/api/src/db/migrations.ts` (001–038); ninguna página en `apps/web/src/pages/` | mismo documento, §2 |
| **Auto-run** de torneos y batallas desde la UI | `git grep -niE "auto-?run" -- apps infrastructure scripts` sin resultados; no hay operación de «arrancar torneo» (el calendario se genera en `closeEntries`) | bloqueado: exige autorización del operador y validación en el host |
| **Retención de `audit_log` y de trabajos terminados** | no hay purga ni archivado; `audit_log` es de sólo inserción por diseño. Rescatado de #106: medir primero el tamaño | — |
| **Reglas del torneo elegibles de una lista** | el campo de ruleset sigue siendo texto libre (`apps/web/src/pages/TournamentsPage.tsx`). Rescatado de #286 | — |
| **Retransmitir un replay** y **buscar en Mis bots** | no existen. Rescatados de #286 | — |
| **Casos extremos de interfaz sin prueba** | sin prueba equivalente en `tests/browser/specs`: bots superpuestos al inicio de una 4v4 en el visor, y el diálogo «Nuevo» del editor de mapas con teclado, Esc y descartar (cancelar ya está probado). Rescatados de #205 (`review-ux.spec.ts`) | — |
| <a id="vision-compartida"></a>**Visión compartida de equipo** (`sharedTeamVision`) | Funcionalidad futura. Hoy sólo se conserva el campo: el WELCOME anuncia siempre `false` y `loadRuleset` rechaza un ruleset nuevo que la pida (#232). Falta aplicarla en `buildObservation` (`apps/arena-engine/src/sim/sensors.ts`), con el equipo del estado de batalla, y una prueba de que nada llega al rival. Cambia la simulación: **exige versión nueva del motor** | [ADR-026](../adr/ADR-026-anuncios-sin-efecto.md) |
| <a id="utilidades"></a>**Utilidades** (humo, reparación, inhibidor…; orden `utility`) | Funcionalidad futura. Hoy sólo se conserva el campo de la orden: cada ranura pedida se rechaza con `utility_unavailable` (#233), y el catálogo no tiene ninguna pieza. Faltan las piezas del catálogo, sus efectos en la simulación y sus estadísticas. Cambia la simulación: **exige versión nueva del motor** | [ADR-026](../adr/ADR-026-anuncios-sin-efecto.md); contratos en [engine-v2-contracts.md](../technical/engine-v2-contracts.md) |
| <a id="reglamento-equipos"></a>**Reglamento de equipos (V1.1)** | Aprobado en concepto por el operador; sólo diseño. Hoy, si un bot no arranca por su culpa, su equipo pierde sin jugar ([TD-088](technical-debt.md#td-088)), y un descalificado recibe en la clasificación la victoria de su equipo | [ADR-037](../adr/ADR-037-reglamento-equipos-v11.md) |
| **SDK .NET** | `sdks/dotnet/` sólo contiene un `README.md` | — |
| **Enfrentar dos versiones del mismo bot** | la clave de participantes es `(battle_id, bot_id)` (`apps/api/src/db/migrations.ts:351`) | antes [TD-037](technical-debt.md#td-037) |
| **Captura de bandera y control de zona en torneos** | la API los rechaza con 400 `tournament_mode_not_allowed`; los bandos del torneo son A y B (`apps/tournament-worker/src/scheduler.ts:224-225`) y ningún mapa de serie tiene zona de captura | antes [TD-070](technical-debt.md#td-070) |
| **SDK Java** | `sdks/java/` sólo contiene un `README.md` de plantilla («post-MVP») | — |

Los SDK reales son JavaScript (`sdks/javascript`) y Python (`sdks/python`).

## Descartadas por decisión

| Función | Decisión | Dónde |
|---|---|---|
| WebRTC para espectadores | no se implementa; la alternativa es el fan-out por el gateway WS. Se reabre sólo con demanda medida y autorización de infraestructura. Comprobado: no hay código WebRTC en `apps/` ni `packages/` | [ADR-R14](../adr/ADR-R14-webrtc.md) |
| Sharding intra-batalla | rechazado; el sharding es inter-batalla por `battleId` | [R13_5_SAVE_SHARDING](../history/disenos/R13_5_SAVE_SHARDING.md) |
| Calor y recarga de armas | fuera del modelo por decisión fundacional | [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) |
| Actualizar Rapier directamente | prohibido; sólo una rama de evaluación con golden replays. El motor fija Rapier 0.19.3 por sha256 y no arranca si no coincide (`apps/arena-engine/src/engine-deps.json`) | [R13_ENGINE_RUNTIME_QUALITY](../history/disenos/R13_ENGINE_RUNTIME_QUALITY.md) |

## Completadas (ya no son pendientes)

Estas funciones figuraban como pendientes en la versión anterior de este documento y ya existen en `main`.
Su evidencia está en [el registro de completadas](../history/status/completadas-2026-11.md):

- Cierre del ciclo de vida de la batalla en el camino real (PR #152).
- Gobernanza de la lectura anónima de replays (PR #158) y política única de lectura de batallas (PR #178).
- Guardado del editor de mapas: guardar, reabrir, publicar (PR #152, PR #196).
- Ejecución real de las batallas con el código de cada bot (PR #152).
- Onboarding en la web con enlace a las plantillas y a la ayuda (PR #175, PR #210).
- Pool de mapas de los torneos (PR #152).
- Reglas oficiales de batalla con copia inmutable, motor 0.4.0 (PR #201).
- 2FA y sesiones en la web, recuperación de cuenta con token de un administrador, y emisión real en YouTube (PR #351, #362, #347, #260).
- OLA 2 del motor 0.5.0 (PR #272, #273, #276, #280, #281, #285, #293, #294), cancelación de torneos (PR #289), inscripción atómica de equipos (PR #290), export e import portable (PR #300), política de batalla `failed` definitiva (PR #299, #301) y ajustes de runtime del acceso público (migración 021).

## Reglas que siguen vigentes

Estas reglas vienen del roadmap anterior y siguen aplicándose a toda función nueva:

- Las funciones experimentales están **apagadas por defecto** y se activan con su gate.
- Ningún servicio monta `docker.sock` ni corre `privileged`. El código no confiable sólo se ejecuta en contenedores aislados, a través del proxy Docker del host.
- No se declara terminado lo que sólo está diseñado. En la documentación, lo diseñado se marca DESIGN_ONLY.
- Un bloque funcional por PR, con tests y mutaciones de no-vacuidad.

## Documentación relacionada

- [current-status.md](current-status.md) · [technical-debt.md](technical-debt.md) · [known-issues.md](known-issues.md)
- [Auditoría de este documento](../audits/2026-11/PENDING-AUDIT.md)
- [Batallas](../technical/battles.md) · [Torneos](../technical/tournaments.md) · [ADR](../adr/index.md)

## Verificación

| Afirmación | Estado | Fuente |
|---|---|---|
| prepare-battle y matchmaking no existen | CODE_VERIFIED (`e3bf2fa`) | `git grep -niE "prepare-?battle\|matchmaking" -- apps packages infrastructure` (vacío) |
| `/run` delega en la cola | CODE_VERIFIED | `apps/api/src/routes/battles.ts:887-905` |
| Seis formatos aceptados por la API | CODE_VERIFIED | `apps/api/src/routes/tournaments.ts:112` |
| SDK .NET/Java vacíos | CODE_VERIFIED | `sdks/dotnet/README.md`, `sdks/java/README.md` |
| Alertas del backup en el perfil de observabilidad | CODE_VERIFIED | `infrastructure/observability/prometheus/alerts.yml:74-100` |
| Clave RTMPS fuera del argv de FFmpeg (RETIRADA la línea de octubre) | CODE_VERIFIED (2026-11-20) | `apps/streamer/src/ffmpeg.ts` (descriptor 3 y relé RTMP) |
| Huecos W-01 a W-23 | CODE_VERIFIED (2026-12-23, `4e2fe305`; lectura, sin ejecutar) | `apps/api/openapi.yaml` frente a `apps/web/src`; `docs/operations/` |
| Diseños citados | DESIGN_ONLY | documentos de diseño archivados |
