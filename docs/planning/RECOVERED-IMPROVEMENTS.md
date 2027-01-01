# Inventario de mejoras recuperadas

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683`. La aplicación desplegada es `4f8116e3`; lo posterior es documentación.
- **Estado:** inventario terminado. Ninguna mejora pendiente se ha empezado.
- **Alcance:** mejoras diseñadas, pendientes o abandonadas en la documentación, las decisiones, los issues, los PR y las ramas que no están en `main`.
- **Evidencias:** cada estado se ha contrastado con el código. «No existe» indica qué se buscó cuando no es evidente. No se han ejecutado pruebas.
- **Dependencias:** las versiones propuestas siguen el reparto V1.1 a V1.6.
- **Trabajo pendiente:** revisar los destinos con el propietario.
- **Criterios de aceptación:** cada mejora pendiente acaba en una versión o en un descarte escrito, y ningún PR se vuelve a cerrar sin comprobar uno por uno sus puntos.

Estados: **hecha**, **a medias**, **pendiente**, **abandonada** (se decidió no hacerla) y **obsoleta** (ya no tiene sentido).

## Lo que se había perdido

El 2026-12-24 se cerraron muchos PR antiguos con la nota «lo vigente está recogido». **No era del todo cierto.** Estos puntos seguían sin resolver y no figuraban en ninguna lista:

| Qué | Dónde se anotó | Comprobado hoy |
|---|---|---|
| Los bots salen blancos en la emisión | #286 §9.2, #302 STR-05 | Sigue igual ([detalle](VISUAL-ROADMAP.md#por-qué-salen-blancos)) |
| El código público de una versión deja de poder leerse cuando la versión se congela | #286 §11.1 | Sigue: `canReadSource` sólo admite `published` (`apps/api/src/routes/bots.ts:126-137`) |
| Una emisión congelada no avisa a nadie | #302 STR-02 | Sigue (`apps/streamer/src/frame-check.ts` sólo busca imagen blanca o plana) |
| La web no envía cabeceras de seguridad propias | #302 SEC-01 | Sigue: sólo las pone la API (`apps/api/src/middleware/context.ts:28-31`); nada en `infrastructure/gateway` ni `infrastructure/docker/web`. No se ha mirado si las añade un proxy externo |
| El repositorio es público y no tiene licencia | #302 DOC-02 | Sigue: no hay `LICENSE` |
| Quien está registrado puede encolar batallas de práctica sin límite | #302 REV-03, #174 G-22 | Sigue: sin cuota en la creación (`apps/api/src/routes/battles.ts`) |
| No se puede borrar la cuenta ni hay página de privacidad | #302 UX-14 | Sigue: sin operación en `apps/api/openapi.yaml` |
| La validación aprueba bots que no hacen nada | #174 G-05 | Sin aviso encontrado (se buscó «inerte», `inert` y `no_commands`) |

## Visor y emisión

El detalle está en [VISUAL-ROADMAP.md](VISUAL-ROADMAP.md) y [STREAMING-ROADMAP.md](STREAMING-ROADMAP.md).

| Mejora | Origen | Estado | Evidencia | Destino |
|---|---|---|---|---|
| Color de los bots en la emisión | #286, #302 | Pendiente, defecto | `setTint` no actúa sin WebGL | V1.1 |
| Siluetas por chasis | R16.1, #253 | A medias: dibujadas, sin dato público | `packages/projection/policy.ts:118` | V1.5, con decisión |
| Chispas, daños por lado y avisos de objetivo | R16.2, #253 | A medias | `packages/projection/project-frame.ts:218-232` | V1.5 |
| Composición de bots por piezas | #253 | Pendiente, sólo diseño | Sin código en `main` | V1.5 |
| Sonido (R16.4) | `R16_VISUAL_UPGRADE.md` | Pendiente | No existe | V1.5 |
| Texturas de terreno (R16.5) y sombreado (R16.6) | El mismo | Pendiente | Sólo niebla de espectador (`viewer/fog.ts`) | V1.5 |
| Efectos con shaders (R16.7) | El mismo | Propuesta de descarte | La emisión no tiene WebGL | Sin versión |
| Imágenes desde servidores externos (R16.8) | El mismo | Propuesta de descarte | Los dibujos se generan por código | Sin versión |
| Movimiento reducido y otros temas de color | #302 UX-06 | Pendiente | Se buscó `prefers-reduced-motion` | V1.5 |
| Programa estable, cola y retención | #275 | Pendiente, sólo diseño | Sin código en `main` | V1.6 |
| Emitir un replay o un torneo terminado | #286 §10, #275 | Pendiente | `BroadcastPage.tsx:299` | V1.6 |
| Retardo configurable desde la web | #286 §9.1 | Pendiente | 30 s fijos (`packages/game-rules/battle-rules.ts:84-92`) | V1.6 |
| Evitar que el resultado se conozca antes que la emisión | #286 §9.5, STR-06 | Pendiente | La API enseña el resultado real | V1.6 |
| Diagnóstico de fotogramas perdidos por etapa | #286 §12.1, STR-16 | Pendiente | Sólo hay un total | V1.1 |
| Pintar a 30 y codificar con dos hilos | Medidas de cierre de V1 | Pendiente, medido en CI | `PhaserViewer.ts:1206`, `ffmpeg.ts:82` | V1.1 |
| Ensayo de emisión de varias horas | STR-01, STR-10 | Pendiente | Lo documentado dura minutos | V1.2 |
| Pequeños defectos de la administración de emisión | #241, #252 | A medias | De #241, la vuelta atrás por nombre ya usa lista cerrada (`NAMED_ROLLBACK_ALLOWED`) | V1.2 |
| WebRTC | R14, #99 | Abandonada | [ADR-R14](../adr/ADR-R14-webrtc.md) | — |

## Motor, sensores y equipamiento

| Mejora | Origen | Estado | Evidencia | Destino |
|---|---|---|---|---|
| Identificadores públicos que no delatan minas | #261, #266 | Hecha; el issue sigue abierto | `packages/projection/public-id-mapper.ts` | Cerrar el issue |
| Qué revela la torreta | #262 | Hecha como política, con riesgo aceptado; issue abierto | `packages/projection/policy.ts:95-97,210` | Cerrar el issue |
| Qué revela el daño | #263 | Hecha: vida en 20 niveles; issue abierto | `policy.ts:98-102` | Cerrar el issue |
| Masa y coste de la munición del arma | #198 | **Hecha**; el issue sigue abierto | `packages/module-catalog/validator/index.ts:236-297` | Cerrar el issue |
| Munición con dos armas | #197 | Pendiente, preventiva | Ningún chasis lleva dos armas | V1.3, antes de crear uno |
| Estado de cada campo del catálogo y prueba que lo vigila | #266 fases 6-7 | Hecha | `packages/module-catalog/field-status.ts` | — |
| Efectos, interferencias, desplegables, guiado y tipos de daño | #266 fases 8-14 | A medias: sólo contratos | [engine-v2-contracts.md](../technical/engine-v2-contracts.md) | V1.3 |
| Utilidades: humo, reparación e inhibidor | ADR-026, #233 | Pendiente | La orden se rechaza con `utility_unavailable` | V1.3 |
| Visión compartida de equipo | ADR-026, #232 | Pendiente | Siempre se anuncia `false` | V1.3 |
| Percibir banderas caídas y portadores | #326 | A medias: un evento da la posición al caer; los sensores no la ven | [objetivos](../user/bots/objetivos.md) | V1.3 |
| Más blindajes, chasis y energía | #326 | Pendiente, con estudio previo | 5 chasis, 8 blindajes y 3 piezas de energía | V1.3 |
| Autodaño del tirador con fuego amigo | P3-6 | Pendiente de decisión | [motor](../technical/engine.md) | V1.3 |
| Muros y geometría en el mensaje de bienvenida del bot | #174 G-21 | Pendiente | Sin muros en `packages/protocol/schemas` | V1.3 |
| Guardar y reanudar una batalla al instante | #100, R13.5 | Abandonada: demostrada, pero sin necesidad | `docs/testing/spikes/R13_5_SLICE2_SPIKE.md` | — |
| Repartir una batalla entre máquinas | R13.5 | Abandonada | `docs/history/disenos/R13_5_SAVE_SHARDING.md` | — |
| Calor y recarga de armas; subir Rapier sin evaluación | ADR-000, R13 | Abandonadas | [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) | — |
| SDK para .NET y Java | `sdks/` | Pendiente | Sólo `README.md` | Sin versión |

## Torneos, batallas y reglamento

| Mejora | Origen | Estado | Evidencia | Destino |
|---|---|---|---|---|
| Reglamento de equipos | [ADR-037](../adr/ADR-037-reglamento-equipos-v11.md) | Pendiente: cinco reglas aprobadas y **siete decisiones abiertas** | TD-088, TD-091 y TD-093 siguen abiertas | V1.1 |
| Elegir las reglas del torneo de una lista | #286 §5.2, UX-07 | A medias: la API ya las lista (`listRulesets`), la web pide escribirlas | `apps/web/src/pages/TournamentsPage.tsx:222` | V1.1 |
| Campeón del torneo visible por la API | V1C-D02 | Pendiente | Sólo en la base de datos, y vacío en equipos (`results.ts:538`) | V1.1 |
| Cuota de batallas de práctica por persona | REV-03, G-22 | Pendiente | `apps/api/src/routes/battles.ts` | V1.2 |
| Captura de bandera y zonas en torneos | TD-070 | Pendiente | 400 `tournament_mode_not_allowed` | V1.4 |
| Cuadros eliminatorios por equipos | ADR-037 | Pendiente | `formats.ts` sólo genera todos contra todos | V1.4 |
| Preparar batallas desde el cuadro | R12 | Obsoleta: el planificador ya crea las batallas | `apps/tournament-worker/src/scheduler.ts` | — |
| Emparejamiento automático (matchmaking) | R12 | Pendiente, sólo diseño | Sin código | V1.4 |
| Torneos que arrancan solos | R11, R12 | Pendiente; exige autorización | Sin código | V1.4 |
| Un bot contra otra versión de sí mismo | TD-037, UX-01 | Pendiente | TD-037 | V1.4 |
| Bots rivales «de la casa» para practicar | #302 UX-01 | Pendiente | Un usuario nuevo necesita dos bots (`HomePage.tsx:27`) | V1.4 |
| Revisar versiones al cerrar inscripciones | #286 §11.2 | Hecha | `entries_not_eligible` en `version-eligibility.ts` | — |
| Torneos por equipos, por invitación y cancelación | #287-#291, #350 | Hecha | `apps/api/src/routes/tournaments.ts` | — |

## Web y autores de bots

| Mejora | Origen | Estado | Evidencia | Destino |
|---|---|---|---|---|
| Buscar y filtrar en «Mis bots» | #286 §2.3 | Pendiente | Sólo separa los retirados (`BotsPage.tsx`) | V1.1 |
| Mostrar bots retirados aparte | #286 §2.2 | Hecha | `BotsPage.tsx:1578` | — |
| Filtro de replays por fecha | #286 §4 | Hecha | `ReplaysPage.tsx:257-259` | — |
| Editor de código con colores y números de línea | UX-04 | Pendiente | Cuadro de texto simple (`BotsPage.tsx:1128`) | V1.4 |
| Editar en la web bots de varios ficheros | #174 G-15 | A medias: ya no se pierden, pero no se editan | `BotsPage.tsx:287` | V1.4 |
| Avisos al terminar un build, batalla o torneo | UX-13 | Pendiente | Se buscaron correo y notificaciones | V1.4 |
| Leer el código público de una versión congelada | #286 §11.1 | Pendiente, defecto | `routes/bots.ts:126-137` | V1.1 |
| Motivo de suspensión visible para el dueño | Problemas conocidos | Pendiente | [known-issues.md](../roadmap/known-issues.md) | V1.1 |
| Clave de acceso para programas, documentación de la API servida y guía para asistentes de IA | #174 G-10, G-11, G-23 | Pendiente | Se buscaron claves de API y `llms.txt` | V1.4 |
| Publicar los SDK en PyPI y npm, o reservar sus nombres | G-24, UX-09 | Pendiente | Sólo se instalan desde el repositorio | V1.2 |
| Avisar de un bot que no hace nada | G-05 | Pendiente | Ver arriba | V1.1 |
| Interfaz en inglés | DOC-09 | Pendiente | Textos fijos en español | Sin versión |
| Diagnóstico por bot en la batalla | G-07 | Hecha | `BattleDetailPage.tsx:14` | — |
| Plantillas de bot y centro de ayuda | #174, #286 | Hecha | `apps/web/src/bot-templates.ts` | — |

## Administración, datos y operación

| Mejora | Origen | Estado | Evidencia | Destino |
|---|---|---|---|---|
| Administración completa por web (W-01 a W-23) | `pending-features.md` | Hecha; cuatro comprobadas en parte | [pending-features.md](../roadmap/pending-features.md) | — |
| Borrar mapas, versiones y bots de prueba | TD-042 | Pendiente | Sin operaciones de borrado en el contrato | V1.1 |
| Conservación de la auditoría | #106 | Pendiente: decidido no borrar nunca; falta medir | Sin archivado | V1.2 |
| Limpieza de sesiones, tokens y trabajos terminados | Plan de optimización de cierre de V1, #106 | Pendiente | No se encontró ninguna tarea periódica que los borre | V1.2 |
| Registrar en auditoría las acciones que faltan | Problemas conocidos | Pendiente | [known-issues.md](../roadmap/known-issues.md) | V1.1 |
| Presupuesto de recursos comprobado por prueba | #335 | Pendiente. Aprovechar la prueba, el guion y las pruebas de liberación; **no las cifras** | El streamer pide allí 3 CPU y 1,5 GB; hoy tiene 4,5 CPU y usa unos 620 MiB | V1.2 |
| Reducir la memoria de los servicios | #185 | A medias | Imágenes sin dependencias de desarrollo (#404) | V1.2 |
| Retirar Redis o darle uso | TD-026 | Pendiente | `notify()` sin llamadas | V1.2 |
| Retirar servicios sin uso | TD-074 | Pendiente | `/run` apagado | V1.2 |
| Alertas fuera de la web | TD-007 | A medias: escritas, sin desplegar | `infrastructure/observability` | V1.2 |
| Ensayo periódico de restauración | #105, TD-025 | A medias: ensayo por web; sin calendario | #359 | V1.2 |
| Comprobar los datos de la copia, no sólo su estructura | #321 | Hecha | `infrastructure/backup/backup.sh:412-414` (#358) | — |
| Instalación de un solo paso, actualización y vuelta atrás con una orden | #302 OPS-01, OPS-08, TD-024 | A medias | Etiqueta `latest` por defecto en el compose | V1.2 |
| Asistente de primer arranque | #113, R17 | Hecha | `apps/web/src/pages/SetupPage.tsx` (#352) | — |
| Reinicio competitivo antes de V1 | #295 | Hecha por web (#364) | `apps/api/src/services/competitive-reset.ts` | — |

## Seguridad y apertura al público

| Mejora | Origen | Estado | Evidencia | Destino |
|---|---|---|---|---|
| Separar el programa que atiende a los bots de las credenciales | TD-033, capa 3 | Pendiente | Capas 1 y 2 hechas | V1.2 |
| Vulnerabilidades altas de las imágenes | TD-031, SEC-05 | A medias | Sólo bloquean las críticas | V1.2 |
| Cabeceras de seguridad en la web | SEC-01 | Pendiente | Ver arriba | V1.2 |
| Límites de conexión del directo público | Auditoría de noviembre, STR-08 | Pendiente | Hay tope por batalla; falta completar los límites ([MB-085](backlog/v1-2.md#mb-085)) | V1.2 |
| Aislar a los bots entre sí | REV-04 | Por comprobar | No se encontró `enable_icc` en el compose ni en el proxy | V1.2 |
| Privacidad y baja de la cuenta | UX-14 | Pendiente | Ver arriba | V1.2, antes de abrir |
| Licencia del repositorio | DOC-02 | Pendiente, decide el propietario | Sin `LICENSE` | V1.1 |
| Limpiar la raíz del repositorio | DOC-07 | Pendiente | Siguen un `.zip` y un `.docx` | V1.1 |
| Despliegue de pruebas que siempre se omite | TD-019, QA-04 | Pendiente | `.github/workflows/ci.yml:997,1030` | V1.2 |
| `SECURITY.md` y `CHANGELOG.md` | #307 | Hecha (#374) | Raíz del repositorio | — |
| Moderar contenidos y crear cuentas desde la web | UX-08, UX-15 | Hecha | #371, #385 | — |
| Política única de lectura de replays | #136, TD-004 | Hecha con otro diseño | `apps/api/src/replay-access.ts` | — |

## PR abiertos

| PR | Contenido | Propuesta |
|---|---|---|
| #253 | Aspecto de los bots, sólo diseño | Mantener hasta la fase de composición. [Qué sirve](VISUAL-ROADMAP.md#qué-se-aprovecha-del-pr-253) |
| #275 | Streaming V2, sólo diseño | Mantener hasta traspasarlo. [Qué sirve](STREAMING-ROADMAP.md#qué-se-aprovecha-del-pr-275) |
| #335 | Presupuesto de recursos | Rescatar sólo pruebas y guion en un PR nuevo; luego cerrar |
| #406 | Apagar la verificación en dos pasos | Hecho ([ADR-038](../adr/ADR-038-2fa-desactivable.md)) |

## PR cerrados sin fusionar

| PR | Rama | Contenido | ¿Queda algo aprovechable? |
|---|---|---|---|
| #330 | `docs/v1-cierre-consolidado-20261122` | Plan de cierre de V1 | No: cumplido |
| #326 | `docs/roadmap-sensores-objetivos-ctf` | Sensores, blindajes, chasis y energía | Sí: los criterios de estudio, más completos que el resumen de `main` |
| #321 | `fix/v1-backup-replays` | Copia de replays y comprobación de datos | No: sustituido por #355 y #358 |
| #308 | `docs/rescate-168-td064-nightly` | Deuda TD-064 | No |
| #307 | `docs/security-changelog` | Seguridad y cambios | No: recuperado en #374 |
| #302 | `audit/product-release-readiness-2026-11` | Auditoría de producto, 27 informes y unas 70 tareas | **Sí, la fuente más rica.** Lo que sigue vigente se recoge aquí |
| #295 | `ops/pre-0.5-competitive-reset` | Reinicio por consola | No: sustituido por #364 |
| #286 | `docs/next-web-streaming-wave-2026-11-16` | Ola de web y emisión | **Sí:** §9.2, §9.1, §9.5, §10, §11.1 y §12.1 |
| #277, #258 | `docs/refresh-2026-11-12`, `docs/rc8-status-refresh` | Estados antiguos | No |
| #266 | `docs/engine-hardening-module-catalog-v2` | Plan del motor en 20 fases | Sí: fases 8 a 14 y 20 |
| #174 | `docs/external-developer-audit-2026-10-27` | Auditoría de un autor externo | Sí: G-05, G-10, G-11, G-21, G-23 y G-24 |
| #173, #168 | `docs/rc4-deployment-verified`, `docs/rc3-release-gates` | Informes de despliegue | No |
| #153 a #166 (diez PR de calibración) | `prc/*`, `rc2rev/*`, `calibration/*` | Fallos a propósito para probar los controles | No |
| #136 | `carril/replay-access-governance` | Acceso a replays | No: contradice la política vigente |
| #113, #111 | `worktree-agent-aad67e3acfeae01e8`, `docs/r17-architecture` | Configuración e instalación | Casi nada: asistente hecho. El segundo se cerró por publicar datos internos |
| #110 | `fix/backup-verification-107` | Verificación de copias | No: sustituido por #112 |
| #106 | `design/audit-log-retencion` | Conservar la auditoría | **Sí:** consultas de medida, umbrales y tres formas de archivar |
| #105 | `docs/restore-drill-runbook` | Ensayo de restauración | No |
| #101, #100, #99 | `design/r16-visual-audit`, `design/r13-5-save-sharding`, `design/r14-webrtc-adr` | Diseños | No: su resultado está en `main` |
| #98, #97, #96 | `prep/r11-spectator-audit`, `prep/r13-1-runtime-audit`, `prep/r12-bracket-audit` | Auditorías previas | No |
| #41 | `worktree-agent-a21b7e948345390dc` | Otra forma de ejecutar batallas | No: diseño descartado |
| #17 a #31 | `ronda2/*` | Trabajos de la ronda 2 | No: integrados juntos en #32 |

### Pruebas de revisión

Los PR «NO MERGEAR» contenían pruebas para romper el producto. Se ha comprobado **si cada fichero existe en `main`**; no si otra prueba cubre lo mismo.

| PR | Rama | Ficheros que no están en `main` |
|---|---|---|
| #240 | `review/227-r4` | `r4-migrations-break.test.ts`, `r4-streaming-break.test.ts` |
| #239 | `review/229-r2` | `review-229-r2-migration-018.test.ts` |
| #243 | `review/streamer-242` | `r242-streaming-break.test.ts` y dos guiones |
| #222 | `review/eq6-220` | `eq6-standings-break.test.ts` |
| #219, #218 | `review/eq6-201-final`, `review/eq6-201` | `eq6-overtime-break.test.ts`, `eq6-custom-break.test.ts`, `eq6-detach-delay.test.ts`, `migration-015.test.ts` y compatibilidad con el motor 0.3.0 |
| #217 | `review/eq6-211` | `eq6-delay-init-break.test.ts` |
| #212 | `review/eq6-208` | `eq6-initphysics-break.test.ts` |
| #206 | `review/rules-2` | `rules-review-break-2.test.ts` |
| #205 | `review/ux` | `review-ux.spec.ts`. Dos casos sin cubrir ya figuran en funciones pendientes |
| #202 | `review/elig` | `elig-review-break.test.ts` y `elig-review-break2.test.ts` |
| #194 | `review/ammo` | `loadout-ammo.review.test.ts` |
| #190 | `review/team-4v4` | `review-4v4-engine-0.2.0.test.ts` y sus dos replays (motor antiguo: obsoleto) |
| #182, 192, 204, 213, 215, 216, 223, 224, 230, 231, 236, 237, 238, 245, 246, 248 | Resto de `review/*` | Ninguno: todas sus pruebas están en `main` |

Conviene revisarlos en una sola tarea corta y rescatar únicamente lo que no esté cubierto.

## Otras ramas que no están en `main`

| Rama | Qué es | ¿Algo aprovechable? |
|---|---|---|
| `feat/b9-catalog-map-resolution`, `b13-ci-images-y-volumenes`, `feat/v1-replay-pr6-janitor`, `fix/v1-password-change`, `fix/v1-password-policy`, `fix/backup-sftp-scheduled-runtime`, `fix/backup-source-classification-110b` | Ramas de PR ya fusionados (#87, #89, #355, #315, #348, #115, #112) | No: todos sus ficheros nuevos están en `main` |
| `mejoras-visuales`, `mejoras-visuales-fase-0-inventario` | Plan e inventario del PR #253 | Sí, conservar |
| `ms/architecture-v2` | Diseño del PR #275 | Sí, conservar |
| `fix/v1-resource-budget` | PR #335 | Sí: pruebas y guion |
| `feat/2fa-desactivable` | PR #406 | No: integrado |
| `rc2/dev-ci-integrated` | Integración de la RC2, sin PR propio | No: sólo falta un guion auxiliar de una prueba |
| `ronda2/r3.3-rendimiento-front`, `ronda2/r3.4-arte-sprites`, `ronda2/r3.5-efectos-objetivos` | Ronda 2 | No: no aportan ninguna diferencia |
| `ronda2/r3.7-panel` | Ronda 2, #29 | No: sólo falta un informe, archivado en otra ruta |
| `chore/sanitize-infrastructure-examples`, `docs/replays-semilla-no-es-la-defensa` | Retoques de documentación, ya fusionados (#114 y #265) | No |

**No se ha borrado ni cerrado nada.** Si el propietario autoriza una limpieza, las ramas marcadas «No» son las candidatas; su contenido seguiría disponible en GitHub a través de su PR, salvo `rc2/dev-ci-integrated`, que no tiene PR propio.

## Lo que falta por comprobar

- Si los bots de una misma batalla pueden conectarse entre sí: exige una prueba de red.
- Si cada prueba de revisión ausente está cubierta por otra.
- El tamaño real de la auditoría, las sesiones y los trabajos terminados, que es una **pregunta a producción**.
