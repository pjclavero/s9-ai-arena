# Matriz web 2 · replays, streaming y sistema

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683` (la aplicación desplegada es `4f8116e3`; lo posterior es documentación)
- **Estado:** auditoría de lectura terminada. No se ha cambiado nada.
- **Alcance:** apartados 4.8, 4.9 y 4.10 del encargo. Los apartados 4.1 a 4.7 están en la [primera mitad](WEB-FUNCTIONAL-MATRIX-1.md).
- **Evidencias:** código y contrato de la API en el commit indicado, tests citados por su nombre de fichero, informe final de la V1 e inventario de producción del 2027-01-01. No se ha ejecutado ningún test ni se ha entrado en producción.
- **Dependencias:** la parte que sólo se hace por consola está en `ADMINISTRATION-GAPS.md`; el crecimiento de los datos, en `DATA-LIFECYCLE.md`.
- **Trabajo pendiente:** el de la columna correspondiente de cada fila y las preguntas del final.
- **Criterios de aceptación:** uno por fila; una fila se cierra sólo cuando se cumple en la web desplegada.

## Resumen

Son 82 funciones. La mayoría existe de punta a punta. Lo que más importa de lo que falla o falta:

1. **«Hallazgos de seguridad» no funciona.** La validación de bots detecta los problemas pero nadie los guarda, así que la pantalla está siempre vacía y parece que todo va bien (WEB-SIS-25).
2. **Nadie recibe un aviso si no entra en la web** (WEB-SIS-02).
3. **Ningún replay se borra de verdad desde la web** mientras la limpieza automática esté apagada. Y al encenderla puede quedarse bloqueada sola, porque en una instalación pequeña el tope por pasada es de dos o tres replays (WEB-REP-11, 13 y 15).
4. **Los vídeos grabados no se pueden descargar, borrar uno a uno ni proteger**, y no entran en la copia de seguridad (WEB-STR-14, 15 y WEB-SIS-22).
5. **Cambiar la calidad en Streaming devuelve el bitrate a 4500** sin avisar, aunque se hubiera fijado en 6800 (WEB-STR-03).
6. **El borrado previo a la V1 ya no se puede usar**: exige que no exista ningún registro de replay (WEB-SIS-15).

## Cómo leer las tablas

Cada área tiene dos tablas unidas por el identificador. «Probada» cita ficheros de test sin su terminación. «Verificada» significa vista en el funcionamiento real; «no consta» significa que no se ha encontrado evidencia, no que falle. «A propósito» indica que no debe estar en la web. W-xx son los huecos ya cerrados de [funciones pendientes](../roadmap/pending-features.md#administración-desde-la-web) y TD-xxx, fichas de [deuda técnica](../roadmap/technical-debt.md).

Por brevedad, las pantallas citadas sólo por su nombre están en `apps/web/src/pages/` o en `apps/web/src/pages/admin/`.

## Replays y almacenamiento (4.8)

### Qué existe y qué se ha comprobado

| Identificador | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-REP-01 | Listado de replays de quien ha iniciado sesión, con filtros (batalla, fechas, modo, resultado, bot, equipo, usuario) | Replays y almacenamiento | sí | `listReplays` | sí | cualquier cuenta | sí: `eq4-replays-filters`, `eq6-replays-filters-break` | sí | sí (informe V1) | en parte |
| WEB-REP-02 | Reproducción de un replay | Replays y almacenamiento | sí | `getReplayIndex`, `getReplaySegment` | sí | quien puede ver la batalla | sí: `replay-pages`, `uxd-replay-index`, `tests/browser/specs/replay.spec.ts` | sí | sí (informe V1) | sí |
| WEB-REP-03 | Comprobar la integridad de un replay (W-07) | Replays y almacenamiento | sí | `verifyReplay` | sí | quien puede ver la batalla | sí: `e8-replay-verify`, `replay-verify-slot` | sí | en parte: en producción sólo se ha visto «Correcto» | sí |
| WEB-REP-04 | Exportar un replay a un fichero | Replays y almacenamiento | sí | `exportReplay`, `downloadPublicReplay` | sí | quien puede ver la batalla; público si se activa | sí: `seed-disclosure`, `conformance` | sí | no consta por separado | sí |
| WEB-REP-05 | Importar un replay | Replays y almacenamiento | no | no | no | — | no aplica | — | no aplica | no existe |
| WEB-REP-06 | Replays públicos sin iniciar sesión (W-23) | Replays y almacenamiento | sí | `listPublicReplays`, `getPublicReplay` | sí | público, si se activa | sí: `r11-public-replays`, `mg-runtime-settings` | sí | sí (informe V1) | sí |
| WEB-REP-07 | Listado de administración con estado, clase, protección, tamaño y fecha | Replays y almacenamiento | sí | `listAdminReplays` | sí | admin | sí: `replay-admin`, `pr8-admin-replays-page` | sí | sí (informe V1) | en parte |
| WEB-REP-08 | Borrar un replay (papelera) | Replays y almacenamiento | sí | `deleteAdminReplay` | sí | admin | sí: `replay-admin`, `tests/browser/specs/admin-replays.spec.ts` | sí | sí: había replays en la papelera | sí |
| WEB-REP-09 | Borrado múltiple por selección | Replays y almacenamiento | no | no | no | admin | no aplica | — | no aplica | no existe |
| WEB-REP-10 | Restaurar desde la papelera | Replays y almacenamiento | sí | `restoreAdminReplay` | sí | admin | sí: `replay-admin`, `janitor` | sí | no consta | sí |
| WEB-REP-11 | Purgar (borrado definitivo) | Replays y almacenamiento | sí | `purgeAdminReplay` | sí | admin | sí: `replay-admin`, `janitor` | sí | **no**: no se ha visto purgar en producción | en parte |
| WEB-REP-12 | Proteger y desproteger | Replays y almacenamiento | sí | `protectAdminReplay`, `unprotectAdminReplay` | sí | admin | sí: `replay-admin`, `artifacts-official-protected` | sí | no consta | sí |
| WEB-REP-13 | Limpieza manual con simulación previa (W-09) | Replays y almacenamiento | sí | `replayCleanup`, `getReplayCleanupPlanItems` | sí | admin | sí: `replay-cleanup` | sí | en parte: simulada, no ejecutada | en parte |
| WEB-REP-14 | Retención por clase (práctica 30 días, torneo 90, oficial indefinida, papelera 7, diagnósticos 30) | Replays y almacenamiento | sí | `updateSystemSettings` | sí | admin | sí: `janitor`, `pr6-settings-reauth` | sí | sólo guardar ajustes | en parte |
| WEB-REP-15 | Limpieza programada (janitor) | Replays y almacenamiento | sí | `getReplayJanitorStatus` | sí | admin | sí: `janitor`, `janitor-metrics` | sí | **no**: nunca ha corrido encendida en producción | en parte |
| WEB-REP-16 | Cuota total, reserva de disco y tope por batalla | Replays y almacenamiento | sí | `getReplayStorageUsage`, `updateSystemSettings` | sí | admin | sí: `replay-admin`, `replays-volume` | sí | sí: se leen y se guardan | en parte |
| WEB-REP-17 | Espacio por usuario, batalla y torneo | Replays y almacenamiento | en parte: por clase, por estado y los 5 mayores | `getReplayStorageUsage` | en parte | admin | sí: `replay-admin` | sí | no aplica | en parte |
| WEB-REP-18 | Ficheros huérfanos, incompletos y desajustes | Replays y almacenamiento | sí, sólo recuentos | `getReplayStorageUsage`, `getReplayJanitorStatus` | en parte | admin | sí: `janitor` | sí | no consta | en parte |
| WEB-REP-19 | Replays truncados | Replays y almacenamiento | sí | `listAdminReplays` | en parte: etiqueta en la fila | admin | sí: `pr5-replays-truncated-link` | sí | no consta | en parte |
| WEB-REP-20 | Separar pruebas de datos oficiales | Replays y almacenamiento | en parte: clases oficial, torneo y práctica | no | no | admin | no aplica | — | no aplica | no existe |
| WEB-REP-21 | Estadísticas recalculadas desde el replay | Replays y almacenamiento | sí | `getBattleStats` | sí | quien puede ver la batalla | sí: `stats`, `stats-team4v4` | sí | sí | sí |
| WEB-REP-22 | Registros internos del mantenimiento de replays | Replays y almacenamiento | sí | no | no | — | no | sí | medido: 9 filas de estado, 3 planes | en parte |

### Limitaciones, trabajo pendiente y cierre

| Identificador | Limitaciones | Ficheros que la implementan | Trabajo pendiente | Prioridad | Versión propuesta | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-REP-01 | No se puede filtrar por torneo ni separar oficiales de prácticas. | `apps/api/src/services/replay-list.ts:97-204`; `apps/web/src/pages/ReplaysPage.tsx` | Filtros por torneo y por clase. | P2 | V1.1 | Al filtrar por un torneo salen sólo sus replays, también al pasar de página. |
| WEB-REP-02 | Las batallas anteriores a 0.5.0 salen «sin replay»: el formato antiguo no se convierte, por decisión. | `apps/api/src/routes/replays.ts`; `apps/web/src/pages/ReplayPage.tsx` | Ninguno. | — | — | Se mantiene. |
| WEB-REP-03 | Se comprueba de uno en uno; no hay comprobación periódica del conjunto. | `apps/web/src/pages/ReplayVerify.tsx:77`; `apps/replay-service/src/cli.ts` | Resultado de integridad en la lista de administración. | P3 | V1.2 | Un replay alterado a propósito en un entorno de pruebas se ve como dañado en la web. |
| WEB-REP-04 | Los truncados salen marcados y sin certificar. | `apps/api/src/replay-export.ts`; `apps/web/src/pages/admin/AdminReplaysPage.tsx:429-461` | Ninguno. | — | — | Se mantiene. |
| WEB-REP-05 | La recepción de replays por red se retiró a propósito. Buscado: rutas de la API, `apps/replay-service/src/main.ts` y su línea de comandos (sólo `verify`). El secreto de aquella función se sigue entregando a dos servicios que no lo leen. | `apps/replay-service/src/main.ts`; `infrastructure/docker-compose.yml:251,660` | Retirar el secreto sobrante. Importar sólo interesaría para ver, nunca para puntuar. | P2 | V1.2 | El secreto desaparece del compose y todo arranca igual. |
| WEB-REP-06 | Apagado de fábrica. | `apps/web/src/pages/PublicReplaysPage.tsx` | Ninguno. | — | — | Se mantiene. |
| WEB-REP-07 | Sólo filtra por estado, clase, protección y comienzo del identificador. No filtra ni ordena por tamaño, fecha, usuario, torneo o truncado, y no muestra qué bots jugaron. | `apps/api/src/replay-admin.ts:202`; `AdminReplaysPage.tsx:751` | Añadir esos filtros, el orden por tamaño y los nombres de los bots. | P2 | V1.1 | Quien administra encuentra los replays más pesados de una cuenta sin abrirlos uno a uno. |
| WEB-REP-08 | Uno a uno, con frase, motivo y contraseña. No libera espacio hasta la purga. | `apps/api/src/replay-admin.ts:278` | Véase la fila de borrado múltiple. | — | — | Se mantiene. |
| WEB-REP-09 | Sólo existe la limpieza por antigüedad. Buscado en las rutas de `admin-replays.ts` y en la pantalla: ninguna casilla de selección. | `AdminReplaysPage.tsx:751-970` | Selección con simulación, recuento, tamaño y una sola confirmación, hacia la papelera. | P2 | V1.1 | Se eligen 20 replays de prueba, se ve qué se borrará y van juntos a la papelera; los protegidos se rechazan con su motivo. |
| WEB-REP-10 | Funciona también con la limpieza automática apagada; si el fichero ya se movió, espera a la siguiente pasada. | `apps/api/src/replay-admin.ts:332`; `apps/replay-service/src/janitor.ts:391-392` | Ninguno. | — | — | Se mantiene. |
| WEB-REP-11 | La orden se acepta, pero sólo se ejecuta con la limpieza automática encendida, y en producción sigue apagada (valor de fábrica). Hoy, por tanto, ningún borrado libera espacio. | `apps/api/src/replay-admin.ts:410`; `apps/replay-service/src/janitor.ts:393` | Ejecutar las purgas pedidas a mano aunque la retención automática siga apagada. | P2 | V1.1 | Con la limpieza apagada, una purga confirmada borra los ficheros en la siguiente pasada y nada más. |
| WEB-REP-12 | Los oficiales nacen protegidos. | `apps/api/src/replay-admin.ts:449,481` | Ninguno. | — | — | Se mantiene. |
| WEB-REP-13 | Si hay más candidatos que el tope por pasada, no deja limpiar nada. El tope es el 10 % de los publicados (con 28 publicados, 3 replays). | `apps/api/src/replay-cleanup.ts:145-215`; `apps/replay-service/src/janitor-policy.ts:127` | Permitir limpiar «los más antiguos hasta el tope», o un mínimo fijo para instalaciones pequeñas. | P2 | V1.1 | Con 28 replays publicados y 10 caducados, la limpieza manual puede completarse sin tocar los topes. |
| WEB-REP-14 | No actúa mientras la limpieza automática esté apagada. | `packages/system-settings/replay-janitor-settings.ts:100-150` | Véanse las dos filas siguientes. | — | — | Se mantiene. |
| WEB-REP-15 | Cuando los candidatos superan el tope, la pasada se aborta entera, y tampoco mueve ni purga la papelera. Como los candidatos sólo aumentan, no se desbloquea sola. Además, el botón de encenderla se desactiva mientras la simulación salga bloqueada. Se sale subiendo los topes (máximo, el 50 %). | `apps/replay-service/src/janitor.ts:393-418`; `AdminReplaysPage.tsx` (botón «Encender el janitor») | Hacer que procese por tandas dentro del tope y que la papelera no dependa de ello. | P2 | V1.1 | Con más candidatos que el tope, cada pasada borra hasta el tope y la siguiente continúa; la papelera se vacía siempre. |
| WEB-REP-16 | La cuota (20 GiB) sólo cuenta replays: las grabaciones de vídeo comparten el volumen y no se suman. No hay cuota por usuario. | `apps/api/src/replay-admin.ts:516`; `packages/system-settings/replay-settings.ts` | Sumar grabaciones, cuarentena y parciales a lo que se enseña. | P2 | V1.1 | La pantalla muestra lo que ocupa cada parte del volumen y la suma cuadra con el disco. |
| WEB-REP-17 | No hay desglose por usuario ni por torneo; el tamaño por batalla sí sale en cada fila. | `apps/api/src/replay-admin.ts:516-600` | Desglose por cuenta y por torneo, en sólo lectura. | P2 | V1.1 | Una tabla dice cuánto ocupa cada cuenta y cada torneo. |
| WEB-REP-18 | La web sólo da números. Los incompletos pasan a una carpeta de cuarentena que nadie vacía, mide ni enseña. | `apps/replay-service/src/janitor.ts:770-835`; `janitor-fs.ts:25` | Lista de huérfanos y cuarentena, con tamaño y acción de borrar confirmada. | P3 | V1.1 | La web enseña qué hay en cuarentena y permite vaciarla con confirmación. |
| WEB-REP-19 | No se pueden filtrar. | `apps/tournament-worker/src/replay-limits.ts` | Incluido en los filtros de la lista de administración. | P2 | V1.1 | El filtro «truncados» los muestra todos. |
| WEB-REP-20 | No hay marca de «prueba». En producción conviven 37 batallas con bots de prueba y 17 del propietario, y sólo se distinguen mirando la cuenta. | `apps/replay-service/src/artifacts.ts` | Marca de prueba en la cuenta o en el torneo, heredada por batallas y replays. Coordinar con la otra mitad de la matriz. | P1 | V1.1 | Se filtran y se retiran juntos todos los datos marcados como prueba. |
| WEB-REP-21 | Necesitan el replay: si se purga, quedan las ya guardadas. | `apps/replay-service/src/stats.ts` | Ninguno. | — | — | Se mantiene. |
| WEB-REP-22 | Cada arranque del servicio deja una fila de estado que no se borra, y los planes de limpieza se guardan para siempre con su lista completa. | `apps/replay-service/src/janitor-owner.ts`; tablas `replay_janitor_state`, `replay_cleanup_plans` | Borrar estados sin latido de más de 30 días y planes caducados. | P3 | V1.2 | Tras 10 reinicios no hay 10 filas muertas en la tabla. |

## Streaming (4.9)

### Qué existe y qué se ha comprobado

| Identificador | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-STR-01 | Activar o desactivar el streaming y elegir canal (YouTube, propio o sólo grabar) | Streaming | sí | `updateStreamingSettings` | sí | admin | sí: `eq5b-streaming-admin`, `streaming-ux-page` | sí | sí | sí |
| WEB-STR-02 | Resolución y FPS (1080p o 720p, 30 o 60) | Streaming | sí | `updateStreamingSettings` | sí | admin | sí: `eq5b-streaming-admin` | sí | sí, 1080p a 30 grabando | en parte |
| WEB-STR-03 | Bitrate | Streaming | sí | `updateStreamingSettings` | sí | admin | sí: `streaming`, `cbr` | sí | sin comprobar emitiendo | en parte |
| WEB-STR-04 | Control de tasa: constante o con techo (W-12) | Streaming | sí | `updateSystemSettings` | sí | admin | sí: `cbr-criteria`, `admin-web-lote-b` | sí | en parte: se guarda; falta verlo emitiendo | sin comprobar |
| WEB-STR-05 | Servidores de emisión y destino propio | Streaming | sí | `setStreamingIngests` | sí | admin | sí: `eq5d-streaming-correcciones`, `streaming-ux-failover` | sí | sí, el principal | sí |
| WEB-STR-06 | Clave de emisión: guardar y borrar | Streaming | sí | `setStreamingCredential`, `deleteStreamingCredential` | sí | admin | sí: `secret-surfaces`, `eq5e-redaccion` | sí | sí | sí |
| WEB-STR-07 | Probar, iniciar, reiniciar y detener | Streaming | sí | `testStreaming`, `startStreaming`, `restartStreaming`, `stopStreaming` | sí | admin | sí: `streamer-real`, `control-admin` | sí | sí: una emisión real y varias grabaciones | sí |
| WEB-STR-08 | Elegir destino: batalla o torneo | Streaming | sí | `listStreamingDestinations`, `getStreamingTarget` | sí | admin | sí: `fix-broadcast-admin`, `vis-broadcast` | sí | sí | en parte |
| WEB-STR-09 | Cola de retransmisiones | Streaming | no | no | no | admin | no aplica | — | no aplica | no existe |
| WEB-STR-10 | Escenas | Streaming | no | no | no | admin | no aplica | — | no aplica | no existe |
| WEB-STR-11 | Marca propia (título, logotipo, colores) y vista previa | Streaming | sí | `updateStreamingSettings` | sí | admin | sí: `eq5b-streaming-page` | sí | no consta | sí |
| WEB-STR-12 | Nombres correctos de los bots en la emisión | Streaming | en parte | — | en parte | público | no para la cinta inferior | sí | **defecto visto** en las grabaciones | no |
| WEB-STR-13 | Listado de grabaciones | Streaming | sí | `listStreamingRecordings` | en parte | admin | sí: `eq5b-streaming-admin` | sí | sí | en parte |
| WEB-STR-14 | Descargar, ver o borrar una grabación concreta | Streaming | no | no | no | admin | no aplica | — | no aplica | no existe |
| WEB-STR-15 | Retención de grabaciones | Streaming | sí | `applyStreamingRetention` | sí | admin | sí: `eq5b-streaming-admin`, `eq6b-streaming-break` | sí | no consta | en parte |
| WEB-STR-16 | Estado y diagnóstico en directo | Streaming | sí | `getStreamingAdmin` | sí | admin | sí: `streaming-ux-api`, `render-gate` | sí | sí | sí |
| WEB-STR-17 | Fotogramas perdidos | Streaming | sí | `getStreamingAdmin` | sí: cifra absoluta | admin | sí: `r242r2-streamer-break` | sí | sí: entre 0,10 % y 1,57 % en tres grabaciones 4v4 | en parte |
| WEB-STR-18 | Consumo de CPU y memoria del streamer | Streaming | no | no | no | admin | no aplica | — | medido sólo por consola | no existe |
| WEB-STR-19 | Historial de emisiones | Streaming | sí, en la base de datos | sólo la última sesión | no | admin | sí: `eq6c-streaming-break` | sí | medido: 13 sesiones guardadas | en parte |
| WEB-STR-20 | Auditoría de streaming | Streaming | sí | `listStreamingAudit` | sí | admin | sí: `streaming-ux-api` | sí | sí | sí |
| WEB-STR-21 | Capturas de diagnóstico del vídeo | Streaming | sí | no | no | consola | sí: `stream-tap` | sí | sí, por consola | en parte |
| WEB-STR-22 | Recuperación tras una interrupción | Streaming | sí | — | sí: estado y motivo | admin | sí: `streamer-2`, `r4-relay-break` | sí | no consta | en parte |

### Limitaciones, trabajo pendiente y cierre

| Identificador | Limitaciones | Ficheros que la implementan | Trabajo pendiente | Prioridad | Versión propuesta | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-STR-01 | — | `apps/api/src/routes/streaming.ts:481`; `StreamingPage.tsx:967` | Ninguno. | — | — | Se mantiene. |
| WEB-STR-02 | 1080p a 60 no es realista con el hardware actual (codificación por CPU); la web sólo pide confirmación. | `StreamingPage.tsx:591-596` | Indicar en la propia lista qué opciones se han probado. | P4 | V1.2 | La opción no probada sale marcada como tal. |
| WEB-STR-03 | YouTube recomienda 6800 kbit/s, y es lo que piden los documentos. La web recomienda 4500 con un máximo sugerido de 6000, y al cambiar la calidad en la vista sencilla **vuelve a poner 4500 sin avisar**. | `StreamingPage.tsx:946-953,1838-1843`; `apps/api/src/services/streaming.ts` (`bitrateRecommendation`) | Recomendar 6800 para 1080p a 30 y conservar el valor elegido a mano. | P2 | V1.1 | Tras fijar 6800 y cambiar de calidad y volver, sigue en 6800 o la web avisa antes de cambiarlo. |
| WEB-STR-04 | La grabación local usa siempre el modo con techo. | `StreamingPage.tsx:1356`; `apps/streamer/src/config.ts` | Una emisión real con 6800 kbit/s. | P2 | V1.1 | YouTube no muestra el aviso de bitrate bajo durante 10 minutos. |
| WEB-STR-05 | El de respaldo no se ha probado con YouTube. | `apps/api/src/routes/streaming.ts:571` | Ninguno. | — | — | Se mantiene. |
| WEB-STR-06 | Se guarda cifrada y sólo se ven sus últimos caracteres. | `apps/api/src/routes/streaming.ts:640,692` | Ninguno. | — | — | Se mantiene. |
| WEB-STR-07 | — | `apps/api/src/routes/streaming.ts:749-1123` | Ninguno. | — | — | Se mantiene. |
| WEB-STR-08 | Muestra como mucho 50 batallas. Un replay suelto no se puede retransmitir como programa. | `apps/api/src/routes/streaming.ts:471,632` | Buscador de batallas; retransmisión de replays con Streaming V2. | P3 | V1.6 | Se encuentra y se emite una batalla de hace meses. |
| WEB-STR-09 | Un torneo encadena solo sus batallas, pero no se pueden ordenar varias emisiones. Buscado en `apps/api/openapi.yaml`, `apps/streamer/src` y la pantalla. | — | Diseñarla con Streaming V2. | P3 | V1.6 | Se programan tres batallas y se emiten seguidas. |
| WEB-STR-10 | Hay una única vista (espera, combate y resultado) que cambia sola. Buscado «escena» y «scene» en la pantalla, la vista de emisión y el streamer. | `apps/web/src/broadcast/director.ts` | Diseñarlas con Streaming V2. | P3 | V1.6 | Se elige entre al menos dos composiciones desde la web. |
| WEB-STR-11 | La vista previa enseña la pantalla de espera, no el combate. | `StreamingPage.tsx:1954,2019` | Ninguno. | — | — | Se mantiene. |
| WEB-STR-12 | La cinta de sucesos escribe el identificador interno («v_7 destruido», «Bandera tomada por v_3»). El visor normal usa el mismo texto. | `apps/web/src/viewer/overlay.ts:110,143`; `apps/web/src/pages/BroadcastPage.tsx:516-533` | Traducir el identificador a nombre con la nómina de la batalla. | P2 | V1.1 | Ningún texto de la emisión ni del visor enseña «v_» seguido de un número. |
| WEB-STR-13 | La web sólo pinta las 10 últimas, con nombre técnico y tamaño: no dice de qué batalla es cada una. Con el streamer parado no se ve ninguna. | `StreamingPage.tsx:2094-2104`; `apps/streamer/src/recordings.ts` | Lista completa con batalla o torneo, duración y fecha. | P2 | V1.1 | Cada grabación dice qué batalla contiene. |
| WEB-STR-14 | El streamer sólo ofrece listar y aplicar retención. Para sacar un vídeo hay que entrar al servidor. | `apps/streamer/src/control.ts` | Descarga, borrado con confirmación y protección. | P2 | V1.1 | Quien administra descarga un vídeo desde la web y se reproduce entero. |
| WEB-STR-15 | Apagada de fábrica. No hay forma de proteger un vídeo: al activarla con 14 días se borrarían los vídeos personales del propietario. El borrado no se recupera. | `apps/streamer/src/recordings.ts`; `apps/api/src/routes/streaming.ts:1138` | Protección por vídeo y lista de lo que se borraría, no sólo el número. | P2 | V1.1 | Un vídeo protegido sobrevive a la retención; la simulación enseña los nombres. |
| WEB-STR-16 | — | `StreamingPage.tsx:1190-1345` | Ninguno. | — | — | Se mantiene. |
| WEB-STR-17 | Sale el número, no el porcentaje, ni hay aviso al pasar del 1 %. Al terminar se pierde. | `apps/streamer/src/metrics.ts:70-77`; `StreamingPage.tsx:1259,1312` | Porcentaje, aviso y resumen guardado por sesión. | P3 | V1.6 | Al acabar una emisión se consulta su porcentaje de pérdidas. |
| WEB-STR-18 | Buscado en `getStreamingAdmin` y en el estado del streamer: no hay campo de CPU ni de memoria. | `apps/streamer/src/metrics.ts` | Dato de sólo lectura en el diagnóstico. | P3 | V1.6 | La pantalla enseña CPU y memoria durante la emisión. |
| WEB-STR-19 | La tabla guarda todas; la web no las enseña. | tabla `streaming_sessions`; `apps/api/src/routes/streaming.ts:432` | Lista de sesiones con inicio, fin, destino y motivo del final. | P3 | V1.6 | Se ven las últimas 20 emisiones. |
| WEB-STR-20 | — | `StreamingPage.tsx:2219` | Ninguno. | — | — | Se mantiene. |
| WEB-STR-21 | Se activan con variables y se leen con un script. | `apps/streamer/src/main.ts`; `scripts/ops/stream-tap-read.sh` | Mantener como herramienta técnica. | P4 | sin versión | Documentado como diagnóstico. |
| WEB-STR-22 | Con un corte de más de un minuto aproximadamente se agotan los reintentos y hay que iniciar a mano. | `apps/streamer/src/supervisor.ts`; `apps/streamer/src/config.ts:101-102` | Reintento más espaciado o aviso externo. | P3 | V1.2 | Un corte de cinco minutos se recupera solo o avisa. |

## Administración del sistema (4.10)

### Qué existe y qué se ha comprobado

| Identificador | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-SIS-01 | Estado y avisos | Administración del sistema | sí | `getAdminOverview` | sí | admin | sí: `adm8-overview`, `adm8-status-page` | sí | sí | en parte |
| WEB-SIS-02 | Avisos fuera de la web | Administración del sistema | en parte: perfil de observabilidad | no | no | consola | sí: `observability` | no: perfil apagado | no: perfil no desplegado | no |
| WEB-SIS-03 | Silenciar o aceptar un aviso | Administración del sistema | no | no | no | admin | no aplica | — | no aplica | no existe |
| WEB-SIS-04 | Versiones y comprobaciones (W-17) | Administración del sistema | sí | `getPlatformChecks` | sí | admin | sí: `admin-web-lote-c` | sí | sí | en parte |
| WEB-SIS-05 | Estado del sistema y capacidad de ejecutar batallas | Administración del sistema | sí | `getSystemStatus` | sí | admin | sí: `system` | sí | sí | en parte |
| WEB-SIS-06 | Trabajos y batallas bloqueados (W-10, W-16) | Administración del sistema | sí | `listAdminJobs`, `listAdminBattles` | sí | admin | sí: `adm4-battle-queue-page` | sí | en parte | sí |
| WEB-SIS-07 | Activar la captura de bandera (W-11) | Administración del sistema | sí | `updateSystemSettings` | sí | admin | sí: `admin-web-lote-b` | sí | sí | sí |
| WEB-SIS-08 | Concurrencia y recursos por bot | Administración del sistema | sí | `updateSystemSettings` | sí | admin | sí: `system-settings`, `registry` | sí | no consta con valores distintos | en parte |
| WEB-SIS-09 | Plazos de arranque y de respuesta de un bot | Administración del sistema | sí | no | no | consola | sí: `service-env-contract` | sí | sí | en parte |
| WEB-SIS-10 | Límites de uso (W-20) | Administración del sistema | sí | `updateSystemSettings` | sí | admin | sí: `r25-rate-limit-compartido`, `admin-web-lote-e` | sí | en parte: dos de cinco ejercidos | sí |
| WEB-SIS-11 | Límites de torneos | Administración del sistema | sí | `updateSystemSettings` | sí | admin | sí: `system-settings` | sí | sí: guardados en producción | sí |
| WEB-SIS-12 | Registro de cuentas abierto o cerrado (W-13) | Administración del sistema | sí | `updateSystemSettings` | sí | admin | sí: `admin-web-lote-b` | sí | sí: hoy cerrado | sí |
| WEB-SIS-13 | Acceso público a directos y replays | Administración del sistema | sí | `getPublicAccessSettings`, `updatePublicAccessSettings` | sí | admin | sí: `mg-runtime-settings`, `mg-public-access-settings` | sí | replays sí; directo no | en parte |
| WEB-SIS-14 | Modo mantenimiento | Administración del sistema | sí | `getMaintenanceStatus`, `setMaintenanceMode` | sí | admin | sí: `adm7-maintenance-reset`, `adm7-maintenance-page` | sí | sí | sí |
| WEB-SIS-15 | Borrado competitivo previo a V1 | Administración del sistema | sí | `previewAdminReset`, `confirmAdminReset` | sí | admin | sí: `competitive-reset`, `adm7-maintenance-reset` | sí | no: no se ha ejecutado | **inutilizable hoy** |
| WEB-SIS-16 | Copia de seguridad ahora | Administración del sistema | sí | `runAdminBackup` | sí | admin | sí: `adm6-backups`, `admin-executor` | sí | sí | en parte |
| WEB-SIS-17 | Horario diario de las copias (W-14) | Administración del sistema | sí | `updateSystemSettings` | sí | admin | sí: `backup-schedule`, `admin-web-lote-b` | sí | guardado; no consta la espera a una programada | sí |
| WEB-SIS-18 | Retención de las copias | Administración del sistema | sí, fija | no: se muestra, no se cambia | en parte | consola | sí: `backup` | sí | sí | en parte |
| WEB-SIS-19 | Verificar una copia | Administración del sistema | sí | `verifyAdminBackup` | sí | admin | sí: `adm6-backups` | sí | sí | sí |
| WEB-SIS-20 | Ensayo aislado de restauración | Administración del sistema | sí | `rehearseAdminRestore` | sí | admin | sí: `admin-executor-e2e` | sí | sí | en parte |
| WEB-SIS-21 | Restauración de los datos vivos | Administración del sistema | sí | `restoreAdminBackup` | sí | admin | sí: `admin-executor-e2e`, `adm6-backups` | sí | **no** en producción | sin comprobar |
| WEB-SIS-22 | Grabaciones dentro de la copia | Administración del sistema | no | no | no | — | no aplica | — | no aplica | no existe |
| WEB-SIS-23 | Espacio del repositorio de copias | Administración del sistema | no | sólo tamaño por copia | en parte | admin | no aplica | sí | no aplica | en parte |
| WEB-SIS-24 | Auditoría (W-15) | Administración del sistema | sí | `listAuditLog` | sí | admin | sí: `admin-web-lote-c`, `audit-detail` | sí | sí | en parte |
| WEB-SIS-25 | Hallazgos de seguridad | Administración del sistema | **no: nadie los guarda** | `listSecurityFindings` | sí, siempre vacía | admin | sólo que la pantalla respeta los permisos | sí | **medido: 0 filas en producción** | **no funciona** |
| WEB-SIS-26 | Roles y permisos | Administración del sistema | sí | `getRbacMatrix` | sí | admin | sí: `rbac-matrix` | sí | sí | sí |
| WEB-SIS-27 | Kit de recuperación de la cuenta de administración | Administración del sistema | sí | `getRecoveryKitStatus`, `regenerateRecoveryKit`, `redeemRecoveryKit` | sí | admin; canje público | sí: `recovery-kit` | sí | no consta un uso completo | sí |
| WEB-SIS-28 | Espacio en disco | Administración del sistema | en parte: volumen de replays | `getAdminOverview`, `getReplayStorageUsage` | en parte | admin | sí: `adm8-overview` | sí | sí | en parte |
| WEB-SIS-29 | CPU y memoria del servidor | Administración del sistema | no | no | no | consola | no aplica | — | no aplica | no existe |
| WEB-SIS-30 | Limpieza segura de imágenes, cachés y registros del servidor | Administración del sistema | no | no | no | consola | no aplica | sí | hecha a mano el 2027-01-01 (6,35 GB) | a propósito |
| WEB-SIS-31 | Retención de los registros que crecen en la base de datos | Administración del sistema | no | no | no | — | no aplica | — | medido: 16 MB en total | no existe |
| WEB-SIS-32 | Órdenes administrativas genéricas | Administración del sistema | sí | `createAdminOperation`, `confirmAdminOperation` y otras tres | no | admin | sí: `admin-operations` | sí | en parte: las usan copias y mantenimiento | sí |
| WEB-SIS-33 | Métricas internas | Administración del sistema | sí | `/metrics` interno | no | consola | sí: `observability`, `janitor-metrics` | sí | apagadas | a propósito |
| WEB-SIS-34 | Registros de los servicios | Administración del sistema | no | no | no | consola | no aplica | sí | no aplica | a propósito |
| WEB-SIS-35 | Reiniciar un servicio | Administración del sistema | no | no | no | consola | no aplica | sí | no aplica | a propósito |
| WEB-SIS-36 | Desplegar, actualizar y volver atrás | Administración del sistema | sí, por consola | no | no | consola | sí: `release-gate`, `deploy-contract-gate` | sí | sí | a propósito |
| WEB-SIS-37 | Activar la ejecución de batallas | Administración del sistema | sí, por consola | no | no | consola | sí: `container-proxy-e2e-gate` | sí | sí | a propósito |
| WEB-SIS-38 | Primera puesta en marcha desde la web | Administración del sistema | sí | rutas de `setup.ts` | sí | token de instalación | sí: `setup-page`, `setup-token` | sí | sí | sí |

### Limitaciones, trabajo pendiente y cierre

| Identificador | Limitaciones | Ficheros que la implementan | Trabajo pendiente | Prioridad | Versión propuesta | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-SIS-01 | No aparecen la puerta de entrada, la web, el motor, el gestor de bots, el proxy de contenedores ni la cola Redis (parte sale en «Versiones y comprobaciones»). | `apps/api/src/services/admin-overview.ts:603-993`; `apps/web/src/pages/admin/StatusPage.tsx` | Unir el estado de los servicios que ya se consultan en la otra pantalla. | P3 | V1.2 | Parar un servicio en pruebas se ve en «Estado y avisos». |
| WEB-SIS-02 | Una copia fallida o el disco lleno sólo se ven si alguien entra a mirar. El servicio de avisos existe, pero no está desplegado y su destino se fija por consola. | `infrastructure/docker-compose.yml:1100-1126`; `docs/operations/observability.md` | Aviso a una dirección configurable desde la web, con botón de prueba. Sin desplegar más servicios. Relacionado con TD-007. | P1 | V1.1 | Una copia fallida provocada en pruebas llega al teléfono de quien administra en menos de 15 minutos. |
| WEB-SIS-03 | Un aviso que responde a una decisión tomada no se puede apartar. El del segundo factor desaparece si se apaga en Ajustes. | `apps/api/src/services/admin-overview.ts:1006-1019` | Aceptar un aviso con motivo y fecha de revisión. | P4 | V1.1 | Un aviso aceptado deja de contar y se puede volver a activar. |
| WEB-SIS-04 | Lo que sólo sabe el servidor sale como «no se puede comprobar desde aquí». Sin caché (TD-086). | `apps/api/src/services/platform-checks.ts:79-89,283-319` | Publicar el último resultado de los scripts del servidor, sólo para leer. | P3 | V1.2 | La pantalla enseña el último resultado y su fecha. |
| WEB-SIS-05 | Dice que el servicio de batallas late, no que pueda lanzar contenedores (TD-075). Enseña dos indicadores de un camino retirado que confunden (TD-074) y una política de ejecución que son textos fijos, no una medida. | `apps/api/src/routes/system.ts`; `apps/web/src/pages/SystemPage.tsx` | Informar de si el ejecutor está listo y quitar lo heredado. | P2 | V1.1 | Sin acceso al ejecutor, la web dice «no puede ejecutar batallas» aunque el servicio siga vivo. |
| WEB-SIS-06 | Detallado en la primera mitad de la matriz. | `apps/api/src/services/admin-battle-queue.ts`; `BattleQueuePage.tsx` | Ver la primera mitad. | — | — | Se mantiene. |
| WEB-SIS-07 | Es el único modo con interruptor; los demás están siempre activos. | `packages/system-settings/operation-settings.ts` | Ninguno. | — | — | Se mantiene. |
| WEB-SIS-08 | La web ofrece 1 o 2 batallas a la vez, pero con el presupuesto fijado en el código sólo cabe 1. | `packages/system-settings/worker-settings.ts`; `docs/operations/worker-concurrency.md` | No ofrecer valores que siempre se rechazan. | P4 | V1.2 | La pantalla sólo ofrece lo que se puede guardar. |
| WEB-SIS-09 | Se cambian con dos variables y reiniciando dos servicios. | `infrastructure/docker-compose.yml:401-402,604-605` | Mantener fuera de la web salvo necesidad: afectan a la igualdad entre batallas. | P4 | sin versión | Documentado. |
| WEB-SIS-10 | — | `packages/system-settings/limit-settings.ts` | Ninguno. | — | — | Se mantiene. |
| WEB-SIS-11 | — | `packages/system-settings/tournament-settings.ts` | Ninguno. | — | — | Se mantiene. |
| WEB-SIS-12 | — | `packages/system-settings/account-settings.ts` | Ninguno. | — | — | Se mantiene. |
| WEB-SIS-13 | El directo público no se ha comprobado en producción. | `apps/web/src/pages/PublicAccessSettings.tsx` | Una comprobación sin iniciar sesión. | P2 | V1.1 | Un visitante sigue una batalla en directo y no ve datos privados. |
| WEB-SIS-14 | De 5 a 480 minutos y caduca solo. No se puede programar para más tarde ni anunciar. | `apps/api/src/routes/admin-maintenance.ts` | Anuncio previo con fecha, opcional. | P4 | V1.2 | Los usuarios ven el aviso antes de que empiece. |
| WEB-SIS-15 | Exige que no haya ningún registro de replay. Hay 52, y las filas no se borran ni al purgar. La guía de uso no lo dice; la de operación sí. | `apps/api/src/services/competitive-reset.ts:120,690-693`; `docs/user/administration.md:330` | Decidir: retirarlo o rehacerlo como limpieza de datos de prueba. | P2 | V1.1 | La pantalla no ofrece una acción imposible, o la acción funciona en una copia de producción. |
| WEB-SIS-16 | Una copia pedida a mano aplica también la retención (TD-054). | `infrastructure/backup/admin-executor.sh`; `infrastructure/backup/backup.sh:910` | Opción de copiar sin retirar nada. | P2 | V1.2 | La copia manual no borra ninguna anterior. |
| WEB-SIS-17 | Una vez al día. | `packages/system-settings/operation-settings.ts` | Ninguno. | — | — | Se mantiene. |
| WEB-SIS-18 | 14 diarias, 8 semanales y 12 mensuales escritas en el script. | `infrastructure/backup/backup.sh:910` | Dejarla fija y documentada: cambiarla mal borra historia. | P4 | sin versión | La web la muestra junto a las copias. |
| WEB-SIS-19 | Sólo a mano, aparte de la comprobación parcial diaria. | `apps/web/src/pages/admin/BackupsPage.tsx:640-700` | Ninguno. | — | — | Se mantiene. |
| WEB-SIS-20 | Sin periodicidad: depende de acordarse (TD-025). | `infrastructure/backup/admin-executor.sh` | Ensayo mensual programado y aviso si lleva más de 45 días sin hacerse. | P2 | V1.2 | La web enseña la fecha del último ensayo y avisa si es antigua. |
| WEB-SIS-21 | Hace copia previa, entra en mantenimiento y tiene vuelta atrás. No recupera las grabaciones ni los secretos. | `infrastructure/backup/admin-executor.sh`; `docs/operations/restore.md` | Probarla completa en una instalación aparte. | P2 | V1.2 | Una restauración completa en entorno aislado, con tiempos y comprobación de datos. |
| WEB-SIS-22 | La copia elige ficheros sólo por la tabla de replays; la carpeta de vídeo queda fuera y ni la web ni la guía lo dicen. Si se pierde el disco, se pierden. | `infrastructure/backup/backup.sh:666-692` | Avisarlo en la web y ofrecer la descarga. | P2 | V1.1 | La pantalla de grabaciones dice que no entran en la copia. |
| WEB-SIS-23 | No se ve cuánto ocupa el conjunto ni cuánto queda en el destino. | `BackupsPage.tsx:664` | Publicar el tamaño total con cada copia. | P3 | V1.2 | La web enseña el tamaño total y su evolución. |
| WEB-SIS-24 | No se exporta. No recoge renombrar o retirar un bot, importar bots, mapas o equipos, inscripciones individuales ni batallas de práctica. La fila de cada pasada de limpieza de replays hace ruido. | `apps/web/src/pages/AuditPage.tsx`; `apps/api/src/services/audit-log.ts` | Registrar lo que falta, excluir tareas automáticas por defecto y exportar lo filtrado. | P2 | V1.1 | Retirar un bot deja registro; el filtro inicial enseña acciones de personas. |
| WEB-SIS-25 | La validación de bots detecta los hallazgos, pero se construye sin el destino donde guardarlos y los descarta. Ningún servicio tiene permiso para escribir en esa tabla. | `apps/api/src/services/e6-bot-manager.ts:147-158`; `apps/bot-manager/src/pipeline.ts:101`; `apps/api/src/db/service-roles.ts:129`; `apps/web/src/pages/AdminPage.tsx:94` | Conectar el destino, dar permiso de inserción y probarlo de punta a punta. | P2 | V1.1 | Un bot con una dependencia prohibida aparece en «Hallazgos de seguridad» con su bot, versión y gravedad. |
| WEB-SIS-26 | Sólo lectura de la tabla de permisos; los roles se asignan en Usuarios. | `apps/web/src/pages/RolesPage.tsx` | Ninguno. | — | — | Se mantiene. |
| WEB-SIS-27 | Sólo sirve si se genera y se guarda antes de necesitarlo. | `apps/web/src/pages/RecoveryKitPages.tsx` | Nada: generado el 2027-01-01 y guardado fuera del servidor, según el propietario. | P4 | sin versión | Existe un kit vigente guardado fuera del servidor. |
| WEB-SIS-28 | Si todo comparte disco, la cifra sirve para el servidor entero, pero no dice qué lo ocupa (base de datos, imágenes, registros). | `apps/api/src/services/admin-overview.ts:936-962` | Añadir el tamaño de la base de datos y de sus tablas mayores. | P2 | V1.1 | Se ve cuánto ocupan base de datos, replays y vídeos. |
| WEB-SIS-29 | Buscado en `getAdminOverview`, `getSystemStatus` y `getPlatformChecks`: ningún dato. Sólo con el perfil de observabilidad, no desplegado. | — | Dato de sólo lectura, sin instalar más servicios. | P3 | V1.2 | La pantalla enseña carga y memoria con su hora. |
| WEB-SIS-30 | Exige permisos sobre todo el servidor. | `docs/operations/docker.md` | Receta escrita y revisión mensual; nunca desde la web. | P2 | V1.2 | La receta conserva siempre la versión actual y la anterior. |
| WEB-SIS-31 | Auditoría, trabajos, sesiones, planes y órdenes no se limpian nunca. Hoy no es un problema de espacio. | véase `DATA-LIFECYCLE.md` | Medir primero; limpiar sólo sesiones y planes caducados. | P3 | V1.2 | Una simulación enseña qué se retiraría sin borrar nada. |
| WEB-SIS-32 | Mecanismo interno; sólo admite una lista cerrada de órdenes. | `apps/api/src/routes/admin-operations.ts` | Ninguno: no necesita pantalla. | — | — | Se mantiene cerrada. |
| WEB-SIS-33 | — | `apps/api/src/metrics.ts`; `apps/tournament-worker/src/worker-metrics.ts:137` | Ninguno. | — | — | Se mantiene. |
| WEB-SIS-34 | Ver el fallo de un servicio exige entrar al servidor. | `docs/operations/diagnostics.md` | Enseñar sólo el último error clasificado de cada servicio, nunca el registro en bruto. | P3 | V1.2 | Un fallo del servicio de batallas se entiende sin consola y sin secretos a la vista. |
| WEB-SIS-35 | Daría a la web control sobre los contenedores. | `docs/operations/docker.md` | Mantener fuera. | — | — | Se mantiene. |
| WEB-SIS-36 | Por pasos manuales. | `docs/operations/upgrades.md` | Ver `ADMINISTRATION-GAPS.md`. | P2 | V1.2 | Actualizar y volver atrás con una receta ensayada. |
| WEB-SIS-37 | Concede el lanzamiento de contenedores. | `infrastructure/docker-compose.yml:395`; `docs/operations/docker-proxy.md` | Mantener fuera. | — | — | Se mantiene. |
| WEB-SIS-38 | La instalación del servidor sigue siendo por consola (TD-024). | `apps/api/src/routes/setup.ts`; `docs/operations/first-run.md` | Ver TD-024. | — | — | Se mantiene. |

## Contradicciones con la documentación

Encontradas en la auditoría. **Los documentos se corrigieron el 1 de enero de 2027**, salvo lo que se diga aquí; la tabla queda como registro. Sigue abierta la fila de `.env.example` ([MB-206](backlog/v1-1.md#mb-206)).

| Qué dice | Dónde | Qué hay en realidad |
|---|---|---|
| «Hallazgos de seguridad: lo que detecta la validación de bots» | `docs/user/administration.md:13` | No se guarda ninguno |
| El borrado previo a V1 se puede hacer una vez | `docs/user/administration.md:330-352` | Exige que no haya registros de replay, y los hay. `docs/operations/v1-reset.md:22-24` sí lo advierte |
| Sólo queda fuera de la web desplegar, secretos, instalar y activar batallas | `docs/user/administration.md:399` e informe de cierre de la V1 | También quedan fuera descargar o borrar un vídeo, recibir avisos, retirar datos de prueba y limpiar el disco |
| W-01 a W-23 «comprobar en producción» | `docs/roadmap/pending-features.md:38` | El mismo documento, en la línea 46, dice que ya se comprobaron |
| `S9_METRICS_ENABLED` es sólo de la API | `docs/operations/configuration.md:88` | También la recibe el servicio de batallas |
| `ALERT_EMAIL` pertenece a los avisos | `docs/operations/configuration.md:96` | El compose no la usa en ningún sitio |
| Ver `docs/despliegue.md`; ejemplos `apps/api/src/main.ts` y `apps/web/src/main.ts` | `infrastructure/.env.example:5,90-91` | Ninguno de los tres ficheros existe |

## Preguntas a producción

Las respuestas están en [DATA-LIFECYCLE](DATA-LIFECYCLE.md#preguntas-a-producción). Falta comprobar el tamaño del repositorio de copias.
