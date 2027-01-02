# Deuda técnica — S9 AI Arena

## Resumen

Registro único de la **deuda técnica confirmada** del proyecto. Cada entrada tiene un id estable
(`TD-XXX`) que el resto de la documentación enlaza. Sólo entra aquí lo que está verificado
contra el código de `main` o contra el runtime medido (cada entrada dice cuál). Las ideas y las funciones diseñadas que
nunca se implementaron van en [pending-features.md](pending-features.md). Los síntomas que ve el
usuario o el operador van en [known-issues.md](known-issues.md).

- **MAIN_SHA auditado:** `9c37f683332abbd814b6e8650eb0937afeb478df` (`main`, 2027-01-01). Las fichas abiertas llevan una línea «Auditoría 2027-01-01» con lo comprobado en ese commit; en las cerradas se ha comprobado que existe la solución y su prueba, y que la CI de ese commit está en verde, sin volver a ejecutarla. TD-006, TD-012, TD-053, TD-057, TD-058, TD-060 y TD-062 dependen en parte del servidor y conservan su última medición. Las líneas «Auditoría 2026-11-02» y «Evidencia» son las de su fecha.
- **Repaso parcial 2026-12-23 (main `4e2fe305`):** TD-006, TD-012, TD-019, TD-023, TD-025, TD-066 y TD-068, y altas de TD-064 (rescatada de #308), TD-076, TD-077, TD-078, TD-079, TD-080, TD-081 y TD-082; cierre de TD-076 y TD-077 (#376). El 2026-12-24, cierre de TD-081 y alta de TD-083 (#381), y altas de TD-084 y TD-085 (#382). El 2026-12-27, cierre de TD-084 y alta de TD-086 (#384), y TD-012 (#385). El 2026-12-29, alta de TD-087 (#386). El 2026-12-30, cierre de TD-067, TD-069 (con TD-073, duplicada), TD-071, TD-072, TD-078, TD-082, TD-083 y TD-087 (#388). El 2026-12-31, cierre de TD-085 (#391). También el 2026-12-31, alta de TD-089 (#397). El resto conserva la fecha de su última comprobación. El 2026-12-31, cierre de TD-041, parte de TD-042 y alta de TD-090 (#395).
- **LAST VERIFIED:** 2027-01-01 (auditoría posterior a V1 contra `9c37f683`). Antes: 2026-11-02 (DOC-B contra `e3bf2fa`), 2026-10-21 (RC2), 2026-10-18 (cierre funcional) y 2026-10-15 (auditoría original).
- **Origen:** auditoría del 2026-10-15 ([resumen público](../audits/2026-10-15/README.md),
  [delta](../audits/2026-10-15/AUDIT-DELTA-2026-10.md)). Las excepciones son TD-026, TD-028,
  TD-029 y TD-030, que salieron de la verificación de esta consolidación, y TD-031, que salió del
  refresco de dependencias de PR #151.

Prioridades:
- **P0:** fallo grave o riesgo crítico de seguridad u operación.
- **P1:** necesaria para la estabilidad, la integridad o la apertura al público.
- **P2:** funcionalidad incompleta o limitación importante.
- **P3:** mejora o deuda de alcance limitado.
- **P4:** opcional o pulido.

Estados posibles:
- `ABIERTA`
- `MEJORADA` (avanza, pero no se cierra)
- `PARCIAL` (parte de la condición de cierre cumplida; se dice qué falta)
- `CERRADA` (condición de cierre cumplida en la integración, con test que se pone rojo). «Integrado, sin desplegar» se sigue en [current-status.md](current-status.md): el cierre funcional no despliega nada.

## Índice

| Id | Título | Prioridad | Área | Estado |
|---|---|---|---|---|
| [TD-001](#td-001) | Build de bots sin sandbox real | P0 | Bots / build | CERRADA (PR #152; condición cumplida en CI) |
| [TD-002](#td-002) | Stub HunterBot y doble camino de ejecución | P0 | Batallas | CERRADA (PR #152) |
| [TD-003](#td-003) | Costura `rulesetId` web ↔ BD | P0 | Batallas | CERRADA |
| [TD-004](#td-004) | Replays a anónimos por el gateway | P0 | Seguridad | CERRADA (PR #158) |
| [TD-005](#td-005) | Autorización de participantes | P0 | Seguridad | CERRADA (PR #152) |
| [TD-006](#td-006) | Runtime mezclado sin identidad de build | P0 | Runtime | CERRADA (2026-12-31, medido en producción) |
| [TD-007](#td-007) | Backup sin alertas, sin snapshots de VM, apagado no limpio | P2 | Operación | MEJORADA |
| [TD-008](#td-008) | Topología en el repo público | P0 | Seguridad | CERRADA (PR #404) |
| [TD-009](#td-009) | Reproductor y visor rotos (Phaser) | P1 | Web | CERRADA en `main` (PR #152); incluida en producción |
| [TD-010](#td-010) | Editor de mapas sólo cliente | P1 | Mapas | CERRADA |
| [TD-011](#td-011) | Equipos incompletos, listado anónimo | P1 | Equipos | CERRADA |
| [TD-012](#td-012) | Autenticación incompleta | P1 | Seguridad | CERRADA (2026-12-31) |
| [TD-013](#td-013) | Carreras de doble envío e integridad | P1 | API | CERRADA (PR #393) |
| [TD-014](#td-014) | 301 a http en `/replays` | P1 | Gateway / web | CERRADA |
| [TD-015](#td-015) | Torneos incompletos | P1 | Torneos | CERRADA (PR #393) |
| [TD-016](#td-016) | Loadout con efecto parcial | P1 | Motor / equipamiento | CERRADA (2026-12-31) |
| [TD-017](#td-017) | map-service sin uso | P2 | Arquitectura | CERRADA (ADR-034; retirado de producción) |
| [TD-018](#td-018) | Pruebas que no detectan regresiones | P2 | Pruebas | MEJORADA |
| [TD-019](#td-019) | Nightly rojo, deploy-staging falso verde | P3 | CI | PARCIAL (nightly en verde; falta `deploy-staging`) |
| [TD-020](#td-020) | Endpoints de salud/identidad engañosos | P2 | Operación | CERRADA (PR #393) |
| [TD-021](#td-021) | Código muerto | P4 | Motor / ratings | PARCIAL |
| [TD-022](#td-022) | Errores y estados de la web | P2 | Web | CERRADA (2026-12-31) |
| [TD-023](#td-023) | Administración sólo por SSH | P2 | Administración | CERRADA (2026-12-31) |
| [TD-024](#td-024) | Instalación no reproducible | P2 | Instalación | PARCIAL |
| [TD-025](#td-025) | Restauración sin ensayo reciente | P2 | Operación | MEJORADA (ensayo real el 2026-12-04; sin periodicidad) |
| [TD-026](#td-026) | Canal Redis sin productor | P4 | Cola | ABIERTA |
| [TD-027](#td-027) | Artefactos de despliegue fuera del repo | P4 | Operación | ABIERTA |
| [TD-028](#td-028) | Espectador en directo sin secreto en el worker | P1 | Espectador | CERRADA |
| [TD-029](#td-029) | Clasificación pública vacía por desajuste de temporada | P1 | Ranking | CERRADA |
| [TD-030](#td-030) | Variables de la API que el compose no entrega | P2 | Configuración | CERRADA |
| [TD-031](#td-031) | Imágenes de servicio vulnerables y sin escaneo | P2 | Seguridad / imágenes | PARCIAL (quedan vulnerabilidades HIGH con arreglo) |
| [TD-032](#td-032) | Compatibilidad modo ↔ ruleset ↔ mapa sin validar en `POST /battles` | P1 | API / batallas | CERRADA |
| [TD-033](#td-033) | Anfitrión de bots con credenciales de BD en la red `arena` | P1 | Seguridad / arquitectura | PARCIAL (capas 1 y 2 hechas, #389 y #392) |
| [TD-034](#td-034) | Límite de arranque del bot medido en tiempo de pared | P1 | Bots / build | CERRADA en la integración `integration/production-readiness` (REVIEW + CI real); incluida en el commit de producción RC5.5 |
| [TD-035](#td-035) | Volúmenes `arena_bot_sources` y `arena_build_cache` sin uso | P4 | Infraestructura | ABIERTA |
| [TD-036](#td-036) | Procedencia del código no expuesta en la API de batallas | P3 | API / bots | ABIERTA |
| [TD-037](#td-037) | Un bot no puede enfrentarse a otra versión de sí mismo | P3 | Batallas / BD | CERRADA (no es deuda: función pendiente) |
| [TD-038](#td-038) | Una batalla en vivo no se reproduce por semilla | P3 | Motor | CERRADA (documentado) |
| [TD-039](#td-039) | Camino legado `/run` sin consumidor | P3 | Código muerto | CERRADA (DUPLICADA de TD-074) |
| [TD-040](#td-040) | Contenedores de bots parados sin borrar | P3 | Operación | CERRADA |
| [TD-041](#td-041) | Altas de miembros por email: oráculo de cuentas y sin consentimiento | P2 | Seguridad / equipos | CERRADA (PR #395) |
| [TD-042](#td-042) | Sin borrado de mapas ni versiones, ni cesión de capitanía | P2 | Mapas / equipos | PARCIAL (la cesión, hecha en #395) |
| [TD-043](#td-043) | El worker recibe el secreto de sesión raíz para verificar tickets | P2 | Seguridad / espectador | CERRADA (#389), desplegada el 2026-12-31 |
| [TD-044](#td-044) | `SPECTATE_WS_URL` inservible para el navegador | P1 | Configuración / espectador | CERRADA |
| [TD-045](#td-045) | E2E de navegador y E2E con Docker fuera de CI | P1 | CI | CERRADA (2026-10-19): `functional-e2e` obligatorio por protección de rama en `main` |
| [TD-046](#td-046) | `absolute_redirect off` falta en la conf del contenedor web | P4 | Gateway / web | ABIERTA |
| [TD-047](#td-047) | Batallas y estadísticas exponen participantes de bots privados | P1 | Seguridad / batallas | CERRADA (PR #178) |
| [TD-048](#td-048) | `NODE_ENV` no se fija en las imágenes | P3 | Configuración | ABIERTA |
| [TD-049](#td-049) | Fallbacks silenciosos menores | P3 | Web / API | PARCIAL |
| [TD-051](#td-051) | Proxy de Docker sin límite de imagen, contenedor ni cliente | P0 | Seguridad / bots | CERRADA (PR #164, RC2) |
| [TD-052](#td-052) | Sin E2E contenedor → proxy | P0 | CI | CERRADA (RC2): `container-proxy-e2e` obligatorio en `main` |
| [TD-053](#td-053) | Sin firewall de host en 2375; redes internas alcanzan sshd | P1 | Seguridad / operación | CERRADA (PR #164, RC2); aplicación en el host a cargo del operador |
| [TD-054](#td-054) | `backup.sh` sin modo sin retención | P2 | Operación / backup | ABIERTA |
| [TD-055](#td-055) | `deploy-contract.json` desfasado | P3 | Operación / despliegue | ABIERTA |
| [TD-056](#td-056) | `Documentation=` de la unidad del proxy roto | P3 | Operación | CERRADA (PR #164, RC2) |
| [TD-057](#td-057) | Árbol de despliegue con ficheros de root | P2 | Operación | CERRADA (2026-12-31, medido en producción) |
| [TD-058](#td-058) | Restos de un smoke manual en producción | P3 | Operación | CERRADA (2026-12-31, medido en producción) |
| [TD-059](#td-059) | `/healthz` de la API ciego al nivel de migraciones | P2 | Operación / API | ABIERTA |
| [TD-060](#td-060) | `.env` 0644 y `secrets/` 0755 en el host | P2 | Seguridad / operación | CERRADA (#389), desplegada el 2026-12-31 |
| [TD-061](#td-061) | Seccomp de los bots sin `sendmmsg` (DNS roto) | P0 | Bots / sandbox | CERRADA (PR #164, RC2) |
| [TD-062](#td-062) | El proxy ejecuta código de un árbol no sólo de root | P1 | Seguridad / operación | CERRADA en `main` (PR #167); migración de producción a cargo del operador |
| [TD-063](#td-063) | Otros servicios del host en todas las interfaces | P2 | Seguridad / red | ABIERTA (un bot sólo alcanza la resolución de nombres local del servidor) |
| [TD-064](#td-064) | `init-secrets.sh` seguía enlaces simbólicos al endurecer los secretos | P1 | Seguridad / operación | CERRADA (PR #169) |
| [TD-065](#td-065) | `status=finished` no garantiza stats materializados | P3 | API / contrato de batallas | CERRADA (PR #178) |
| [TD-066](#td-066) | Streaming: clave en argv de FFmpeg, sin retención de MP4 ni alerta; YouTube sin probar | P3 | Streaming / operación | CERRADA (emisión real verificada el 2026-12-07; el bitrate va en #372) |
| [TD-067](#td-067) | `runCursorQuery` atribuye al cursor errores de conversión que vienen de los filtros | P3 | API | CERRADA (PR #388) |
| [TD-068](#td-068) | `listBots` puede devolver páginas más cortas que `limit` | P3 | API | CERRADA (PR #316) |
| [TD-069](#td-069) | El comparador del desempate por enfrentamientos directos no es transitivo | P3 | Torneos | CERRADA (PR #388) |
| [TD-070](#td-070) | CTF en torneos: bandos A/B frente a bases y banderas red/blue | P3 | Torneos / reglas | CERRADA (no es deuda: función pendiente) |
| [TD-071](#td-071) | El filtro `result=aborted` de replays no incluye `technical_limit` | P3 | API / replays | CERRADA (PR #388) |
| [TD-072](#td-072) | Carrera en la spec de navegador `review-h3-perimeter` | P3 | Pruebas | CERRADA (PR #388) |
| [TD-073](#td-073) | `sortTable` no transitivo con ciclos de enfrentamientos directos | P3 | Clasificación | CERRADA (DUPLICADA de TD-069) |
| [TD-074](#td-074) | Retirar el lanzador HTTP legado y `POST /run` de arena-engine | P3 | Motor / API | ABIERTA (bloqueado en V1: `/run` apagado y API sin secreto) |
| [TD-075](#td-075) | El latido del worker no informa de si el ejecutor de batallas está cableado | P3 | Observabilidad | ABIERTA (mitigada en el panel: «worker activo», no «operativa») |
| [TD-076](#td-076) | Reencolar una batalla no comprueba si su modo está deshabilitado | P2 | API / cola | CERRADA (PR #376) |
| [TD-077](#td-077) | Un `bot_build` en `needs_review` no se puede cerrar desde ningún sitio | P2 | API / cola | CERRADA (PR #376) |
| [TD-078](#td-078) | `R361_OWNER_OPACO` falla si el identificador aleatorio contiene el pid | P3 | Pruebas | CERRADA (PR #388) |
| [TD-079](#td-079) | La prueba de aislamiento de red de los bots se ejecuta sobre una red vacía | P1 | Pruebas / seguridad | CERRADA (#389) |
| [TD-080](#td-080) | En `main`, las imágenes se publican antes de probarlas | P3 | CI | ABIERTA |
| [TD-081](#td-081) | `bot-build-worker` termina ante cualquier corte de la base de datos | P2 | Builds | CERRADA |
| [TD-082](#td-082) | Enviar una versión a validación no es transaccional | P3 | API / builds | CERRADA (PR #388) |
| [TD-083](#td-083) | `tournament-worker` calla los cortes de la base de datos y late aunque esté parado | P3 | Batallas / operación | CERRADA (PR #388) |
| [TD-084](#td-084) | El cursor de `GET /admin/replays` puede saltarse filas | P3 | API / replays | CERRADA |
| [TD-085](#td-085) | `roundsPerPairing` no tiene límite práctico | P3 | Torneos | CERRADA |
| [TD-086](#td-086) | Coste de la auditoría y de «Versiones y comprobaciones» si crece el uso | P3 | API / administración | ABIERTA |
| [TD-087](#td-087) | `scripts/frozen-reuse-mutants.mjs` busca una línea que ya no existe | P3 | Pruebas | CERRADA (PR #388) |
| [TD-088](#td-088) | Un bot que no arranca hace perder a todo su equipo, y si fallan de los dos bandos sólo se culpa al primero | P2 | Batallas | ABIERTA |
| [TD-089](#td-089) | La imagen de runtime de Python está corregida y se construye en la CI; falta publicarla | P2 | Bots / imágenes | ABIERTA |
| [TD-090](#td-090) | Un capitán solo no puede dejar un equipo que ya ha competido | P3 | Equipos | CERRADA (consolidada en TD-042) |
| [TD-091](#td-091) | Un fallo de la plataforma con el código guardado de un bot lo descalifica | P2 | Batallas | ABIERTA |
| [TD-092](#td-092) | El visor puede mostrar la bandera en manos de un bot destruido, y no señala la prórroga | P3 | Motor / visor | CERRADA (PR #404) |
| [TD-093](#td-093) | Con la salvaguarda técnica, todos los bots reciben «derrota» | P3 | Motor / protocolo | ABIERTA |
| [TD-094](#td-094) | Las acciones de terceros de la CI no están fijadas | P2 | CI / seguridad | ABIERTA |
| [TD-095](#td-095) | Las imágenes de terceros no se escanean ni se renuevan | P2 | Seguridad / imágenes | ABIERTA |
| [TD-096](#td-096) | Las sesiones caducadas no se borran nunca | P3 | API / privacidad | ABIERTA |
| [TD-097](#td-097) | Crear un bot en un equipo mientras se sale de él | P3 | Equipos / bots | ABIERTA |
| [TD-098](#td-098) | Dos servicios en marcha sin función propia | P3 | Infraestructura | ABIERTA |
| [TD-099](#td-099) | Referencias a documentos que ya no existen | P4 | Documentación | ABIERTA |

---

<a id="td-001"></a>
## TD-001 — Build de bots sin sandbox real: ningún bot llega a published

- **Estado:** CERRADA (PR #152; condición cumplida en CI)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `apps/bot-manager/src/build-worker-wiring.ts:28,51`; prueba `fc-a-bot-pipeline-e2e.test.ts` y `build-sandbox-docker.test.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** La condición de cierre se cumple: un bot pegado llega a `published` por el sandbox real sin tocar la BD (`apps/api/src/fc-a-bot-pipeline-e2e.test.ts`, `apps/bot-manager/src/build-worker-wiring.ts`, `build-sandbox.ts`) y lo ejercita la CI obligatoria (`functional-e2e / golden` y `docker-e2e`). El proxy del host lo cubre RC2 (TD-051/TD-052). incluida en el commit de producción RC5.5 (`a1a6c4e` es descendiente de su merge).
- **Prioridad:** P0 (auditoría P0-1)
- **Área:** Bots / build (`bot-build-worker`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/bot-manager/src/build-worker-main.ts:31` construye `new E6PipelineBotManager(db, { signer })` sin `agentResolver`.
  - `apps/bot-manager/src/pipeline.ts:172` escribe el motivo del rechazo: «sandbox no verificado».
  - En producción hay 22 builds `failed` y 12 versiones `rejected`.
- **Problema:** el pipeline de validación necesita un resolutor de agente (sandbox en contenedor) para tres etapas: `protocol_test`, `smoke_battle` y `resource_limits`. El código de producción no lo inyecta en ningún sitio. Sin él, el pipeline **falla cerrado** por diseño y rechaza la versión como «no verificable».
- **Impacto:** ninguna versión pasa a `validated`, así que ninguna llega a `published`. Sin bots publicados no hay batallas ni torneos con bots de usuario. Ocurre en cualquier entorno y no depende de tener Docker.
- **Solución prevista:** cablear un `agentResolver` real que ejecute el bot en el sandbox de contenedor (a través del proxy Docker del host), manteniendo el comportamiento fail-closed si falta.
- **Condición de cierre:** un bot de ejemplo llega a `published` sin tocar la BD, y un E2E de build real en CI (con Docker) lo demuestra.
- **Avance (cierre funcional 2026-10, DEV-A):**
  - `ContainerBuildSandbox` (`apps/bot-manager/src/build-sandbox.ts`) ejecuta las etapas 5-7 en un contenedor real, a través de `s9-docker-proxy`. Lo cablea `build-worker-wiring.ts` y lo usan `build-worker-main.ts` y el E2E. Sin `DOCKER_PROXY_URL`/`BUILD_SANDBOX_HOST`, sigue fallando cerrado.
  - **Cumplido en local** (Docker rootless, no producción):
    - `apps/api/src/fc-a-bot-pipeline-e2e.test.ts`: código pegado → `published` sin UPDATE manual, 5/5, rc=0;
    - `apps/bot-manager/tests/build-sandbox-docker.test.ts`: 9/9, rc=0, con los negativos.
  - Mutación «quitar el sandbox del cableado» → 3 tests en rojo.
- **Falta para CERRAR:**
  1. Compose del `bot-build-worker`: red `arena`, `DOCKER_PROXY_URL`, `extra_hosts: docker-proxy.internal:host-gateway` y `BUILD_SANDBOX_HOST=bot-build-worker`.
  2. Imagen del bot-manager con `runtimes/DIGESTS.lock` (o `RUNTIME_DIGESTS_LOCK`).
  3. `s9-docker-proxy` operativo en el host.
  4. Job de CI con Docker que ejecute `S9_RUN_DOCKER_SANDBOX_E2E=1`.
- **Integración (REVIEW, 2026-10-18):** compose (`bot-build-worker`: red `arena`, `DOCKER_PROXY_URL`, `BUILD_SANDBOX_HOST`, `ARENA_NETWORK`, `extra_hosts`) y `COPY runtimes/DIGESTS.lock` en las imágenes `bot-manager` y `node-service` aplicados. Golden path en navegador: dos bots pegados en la web llegan a `published` por el sandbox real (`tests/browser/specs/golden-path.spec.ts`, rc=0). Mutación «el pipeline ignora el sandbox» ⇒ el E2E A+B en rojo (rc=1). Observado 1 rechazo espurio por arranque > 5 s bajo carga ([TD-034](#td-034)).

<a id="td-002"></a>
## TD-002 — Batallas ejecutadas con stub HunterBot y doble camino de ejecución

- **Estado:** CERRADA (PR #152)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Una sola vía: `claimBattle` en `battle-runner.ts:243,410`; `battle-lifecycle.test.ts:183`, `server-wiring.test.ts` y `container-battle-e2e.test.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sin cambios: autoridad única en el worker (`apps/tournament-worker/src/battle-runner.ts:164,470,534`); `POST /battles/{id}/run` solo delega en la cola (`apps/api/src/routes/battles.ts:827-847`). incluida en el commit de producción RC5.5 (`a1a6c4e` es descendiente de su merge).
- **Prioridad:** P0 (auditoría P0-2)
- **Área:** Batallas (`api`, `tournament-worker`, `arena-engine`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/api/src/routes/battles.ts:441`: `POST /battles` siempre encola `run_battle`.
  - `apps/tournament-worker/src/engine-executor.ts:51`: `defaultAgentResolver = (botId) => new HunterBot(botId)`.
  - `apps/tournament-worker/src/main.ts:80`: no se pasa ningún `agentResolver`.
  - `apps/tournament-worker/src/battle-runner.ts:142`: `UPDATE status='running'` sin condición de estado.
  - `battles.ts:596-600`: `/run` responde 503 `real_battle_runs_disabled` si la flag está vacía.
- **Problema:** existen dos caminos de ejecución:
  - **Camino del worker:** usa el loadout completo del bot, pero con el **comportamiento** del stub HunterBot, no con el código del usuario. Es el único camino que cierra el ciclo de vida.
  - **Camino real** (`POST /battles/:id/run` → `arena-engine` → contenedores): está apagado. Lo impiden la flag `S9_ENABLE_REAL_BATTLE_RUNS` vacía y `DOCKER_PROXY_URL` vacío en `arena-engine`. Además, este camino no escribe el cierre (resultado, ganador, `replay_ref`, estadísticas).
- **Impacto:**
  - Ninguna batalla ejecuta el código del usuario.
  - Si se activara el camino real, una misma batalla se ejecutaría dos veces (contenedores reales y stub), y quedaría escrito el resultado del stub.
- **Solución prevista:**
  - Un único camino de ejecución con el código del usuario.
  - Sacar el stub de producción.
  - Que la transición de estado sea idempotente y condicionada al estado anterior.
- **Condición de cierre:** una batalla entre dos bots de usuario da el resultado de **su** código, se ejecuta una sola vez y queda `finished` con estadísticas. Un test de carrera lo demuestra.
- **Avance (cierre funcional 2026-10, DEV-B):**
  - Autoridad única: la API sólo agenda (`jobs.run_battle`, dedupe `run_battle:<id>`, en la misma transacción); `POST /battles/{id}/run` delega en la cola y ya no ejecuta (`apps/api/src/routes/battles.ts:626`).
  - Reserva atómica con lease (`apps/tournament-worker/src/battle-runner.ts:164`) y cierre condicionado al titular (`:470`); sin `UPDATE running` incondicional.
  - Sin stub por defecto: `makeEngineExecutor` exige un `AgentDriver` (`engine-executor.ts:133`); `HunterBot` sólo en `testing/stub-agents.ts`, que lanza con `NODE_ENV=production`; `main.ts` usa `containerAgents` o no reclama `run_battle`.
  - RUNTIME_VERIFIED en aislado (Docker rootless): batalla creada por la API, ejecutada por el worker con el código de dos bots en contenedores (runtime Python de `runtimes/DIGESTS.lock`); el Artillero gana con 1 kill y 13 disparos, el Pacifista hace 0 intentos de disparo (`container-battle-e2e.test.ts`). Mutaciones «volver a HunterBot», «quitar la reserva atómica» y «permitir segunda finalización» ponen los tests en rojo.
  - **Falta para CERRADA:** integrar el proveedor de artefactos de DEV-A (`createBattleLaunchHost` en `apps/bot-manager/src/bot-launch.ts`, TD-001) y los cambios de compose (worker en red `arena`, `DOCKER_PROXY_URL`, `ARENA_ENGINE_HOST`); activarlo en producción con su gate.
- **Cierre (REVIEW, integración 2026-10-18):** el worker lanza el ARTEFACTO FIRMADO de la versión exacta de cada bot (`createBattleLaunchHost`, `apps/bot-manager/src/bot-launch.ts`); ya no hay imagen por versión. La API ya no construye el launcher HTTP legado (`apps/api/src/server.ts`, fijado por `server-wiring.test.ts`). E2E A+B (`container-battle-e2e.test.ts`, rc=0) y golden path (rc=0): el Artillero gana con disparos, el Pacifista hace 0 intentos. Mutaciones: HunterBot disfrazado de `container` en `main.ts` ⇒ golden rc=1; cierre sin condición ⇒ `battle-lifecycle.test.ts` rc=1. El código legado sin consumidor sigue en [TD-039](#td-039).

<a id="td-003"></a>
## TD-003 — Costura rulesetId entre web y base de datos

- **Estado:** CERRADA
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `BattleNewPage.tsx:301` pide la lista a la API; `battle-new-page.test.tsx` y recorrido principal en navegador.
- **Prioridad:** P0 (auditoría P0-3)
- **Área:** Batallas (`web` ↔ `api`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/web/src/pages/BattleNewPage.tsx:17-21` envía `dm_practice@1`, `tdm_mvp@1`, `ctf_mvp@1` o `zc_mvp@1`.
  - `apps/api/src/routes/battles.ts:400-401` responde `400 rulesetId desconocido` si el id no está en la tabla `rulesets`.
  - `apps/api/src/db/seeds/dev.ts:37`: el contenido base sólo siembra `mvp-default`.
  - En producción, `rulesets` = {`mvp-default`}.
- **Problema:** la web usa ids de ruleset del motor y la BD sólo conoce el ruleset del contenido base.
- **Impacto:** crear una batalla desde la web falla siempre, en los cuatro modos.
- **Solución prevista:** una de dos:
  - que el contenido base siembre los rulesets que usa la web;
  - que la web use ids que existan en la BD (a través de un catálogo servido por la API).
- **Condición de cierre:** crear una batalla desde la UI devuelve 202, y lo demuestra un test de contrato web ↔ API **sin mocks**.
- **Evidencia de cierre (FC-C, rama `fc/dev-c-maps-teams`):**
  - El contenido base (`seedContent` = `cli.ts bootstrap`, idempotente, sin usuarios) siembra un ruleset de BD por modo: `deathmatch-mvp`, `team-deathmatch-mvp`, `capture-the-flag-mvp` y `zone-control-mvp`, con `config.mode` y `config.engineRulesetId`.
  - `GET /rulesets` los sirve, y `BattleNewPage` ya no tiene ids de ruleset.
  - Un E2E de Chromium contra API, PostgreSQL y SPA reales (`tests/browser/specs/golden-path.spec.ts`, unificado por REVIEW) crea la batalla desde la UI, recibe **202** y la batalla termina con el código real de los bots: rc=0.
  - Mutación «volver al id hardcodeado»: E2E rc=1 (`400` en vez de `202`) y `apps/web/tests/battle-new-page.test.tsx` rc=1.
  - Residual, área de B: `POST /battles` aún no rechaza un ruleset de otro modo. `checkBattleContent` está lista para que la llame.
- **Residual cerrado (REVIEW):** `POST /battles` llama a `checkBattleContent` (`apps/api/src/battles-create-content.test.ts`; mutación «saltar la comprobación» ⇒ 4 rojos).

<a id="td-004"></a>
## TD-004 — Replays servidos a anónimos por el gateway

- **Estado:** CERRADA (PR #158)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. La entrada responde 404 (`nginx.conf:124-129`, `nginx-behind-proxy.conf:103-108`); `td004-replay-access.test.ts` y `replay-gateway.test.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sin cambios: `apps/api/src/replay-access.ts`, gateway 404 en `/replays*`. incluida en el commit de producción RC5.5 (`a1a6c4e` es descendiente de su merge).
- **Prioridad:** P0 (auditoría P0-4)
- **Área:** Seguridad (`gateway`, `replay-service`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `infrastructure/gateway/nginx.conf` y `nginx-behind-proxy.conf` (`location /replays/`) hacen proxy sin autenticación.
  - Las rutas de lectura de `apps/replay-service/src/server.ts:105-232` no exigen credencial.
  - El runtime medido respondió 200 a una petición anónima.
  - La mutación de auditoría M1a (cerrar el bloque) dejó todos los tests en verde.
- **Problema:** las rutas de lectura del replay-service quedan expuestas sin autenticación a través del gateway: inventario, contenido e índice/segmentos. También queda expuesta la re-verificación, que tiene coste de CPU. Esto ocurre al margen de la capability `S9_PUBLIC_REPLAYS_ENABLED`, que sólo gobierna la ruta pública de la API.
- **Impacto:** la política de visibilidad de replays no se aplica en el borde. Ningún test lo detectaría.
- **Solución prevista:** gobernar el acceso a `/replays/*` en el gateway o en el servicio, según la política de visibilidad, y cubrirlo con un test sobre la configuración real de nginx.
- **Condición de cierre:**
  - Un anónimo recibe 401/404.
  - El acceso autenticado sigue la política.
  - Hay un test sobre la config real que se pone rojo con la mutación M1a.
- **Verificación (REVIEW, 2026-10-18):** sigue ABIERTA. En el E2E de la integración, `GET /replays` anónimo a través de TLS y del gateway real responde 200 con el inventario (`replay.spec.ts`).
- **Cierre (DEV-SEC, 2026-10, rama `prc/dev-sec`):**
  - **Una autoridad**: la API (`apps/api/src/replay-access.ts`) autoriza ANTES de leer el fichero. Staff (rol ≥ `moderator`), dueño o equipo (bot no `private`) de un bot participante; público sólo con el acceso público a replays activado (ajuste `app_runtime_settings`; `S9_PUBLIC_REPLAYS_ENABLED` sólo siembra el valor inicial) y batalla mostrable en público. **Corrección V1 (#306, D-OP-7, `eb1a3f9f`):** el cierre original daba lectura a todo rol ≥ `organizer`; ahora un `organizer` sólo lee las batallas de los torneos que él creó (`replay-access.ts:62-64,70-78,90-96`). Resto: 404 idéntico a inexistente.
  - **Borde**: `location = /replays` y `/replays/` responden 404 en `nginx.conf` y `nginx-behind-proxy.conf`; el navegador lee por `/api/v1/replays/{id}`, `/index`, `/segment` y `GET /api/v1/replays` (contrato 0.9.0). Ingesta del worker sin cambios.
  - **Tests**: `apps/api/src/td004-replay-access.test.ts` (87/87); `infrastructure/gateway/tests/replay-gateway.test.ts` con nginx real (11/11, opt-in `S9_RUN_GATEWAY_SECURITY_E2E=1`); E2E de navegador (`tests/browser/specs/replay.spec.ts`).
  - **Mutación** (la inversa de M1a): re-exponer el `proxy_pass` de `/replays/` ⇒ 5 tests rojos (rc=1) sobre la conf real.
  - **Pendiente**: desplegar; las lecturas del replay-service no llevan credencial dentro de la red `platform` (riesgo residual).
- **Verificación REVIEW (2026-10-18, integración `6a4c177`):**
  - Local: `replay-gateway.test.ts` 11/11 con nginx real; `td004-replay-access.test.ts` dentro de la suite completa (rc=0); dos ejecuciones completas de `npm run test:browser` (rc=0) en las que el reproductor del golden lee por `/api/v1/replays/<id>/index` y `/segment` (200) y hace 0 peticiones a `/replays*`.
  - Mutación «re-exponer `proxy_pass` en `/replays*`» ⇒ 5 rojos locales (rc=1); en CI real (PR #159) `functional-e2e/golden` (fase1), `functional-e2e/docker-e2e` (gateway), `unit` y `semaforo` en ROJO.
  - CI real (PR #158, run 39141675080): el test del gateway corre en `functional-e2e/docker-e2e` con `S9_RUN_GATEWAY_SECURITY_E2E=1`, 11/11 `passed` (un `skipped` haría fallar el veredicto).
  - Costura encontrada y corregida: `container-battle-e2e.test.ts` (opt-in) verificaba el replay sin sesión; ahora anónimo ⇒ 404 y dueño ⇒ 200.

<a id="td-005"></a>
## TD-005 — Autorización de participantes y datos de bots ajenos

- **Estado:** CERRADA (PR #152)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `battle-participants.ts` y `standings.ts:47-62`; `battles-create-ownership.test.ts:60`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sin cambios. incluida en el commit de producción RC5.5 (`a1a6c4e` es descendiente de su merge).
- **Prioridad:** P0 (auditoría P0-5)
- **Área:** Seguridad (`api`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/api/src/routes/battles.ts:411-419` sólo comprueba que la versión esté `published`/`frozen`. No comprueba propiedad ni visibilidad.
  - `getBotRatingHistory` (`apps/api/openapi.yaml:1000`) es público.
  - En un entorno aislado: batalla con bots privados ajenos → 202 → `finished`.
- **Problema:** un usuario puede inscribir en su batalla los bots privados de otro usuario, y puede leer el historial de rating de un bot privado ajeno.
- **Impacto:** se usa el trabajo de otros sin su consentimiento y se filtran metadatos de bots privados.
- **Solución prevista:** autorizar a cada participante por propiedad o visibilidad, y acotar `rating-history` a la visibilidad del bot.
- **Condición de cierre:** con un bot privado ajeno, la batalla responde 403/404 y `rating-history` también. Lo cubren tests negativos.
- **Cierre (DEV-B, 2026-10):** `POST /battles` sólo admite bots propios, públicos o de un equipo del que el solicitante es miembro (admin: cualquiera); un privado ajeno da `404 bot_not_found`, indistinguible de uno inexistente (`apps/api/src/routes/battles.ts:416`). `GET /bots/{id}/rating-history` de un bot no público: `404` salvo dueño/equipo/admin (`apps/api/src/routes/standings.ts:42`). Tests negativos en `apps/api/src/battles-create-ownership.test.ts`; las mutaciones «aceptar bot privado ajeno» y «rating-history sin control» los ponen en rojo.

<a id="td-006"></a>
## TD-006 — Runtime con versiones mezcladas y sin identidad de build

- **Estado:** CERRADA (2026-12-31)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Cuatro servicios exponen su versión (`mountVersionEndpoint`). La igualdad en marcha sólo se mide en producción. Comprobada en parte desde el código.
- **Cierre:** medido en producción tras el despliegue de `13ea6c57`: `map-service` retirado y los 10 servicios propios en ese commit. `runtime-drift-scan` da `OK` en los 10, con montajes, secretos y entorno comparados. PostgreSQL y Redis salen `NOT_EXERCISED` porque son imágenes de terceros, sin commit propio.
- **Actualización 2026-12-31:** medido el 2026-12-30: cada servicio propio declara su commit, igual en la etiqueta de la imagen que en `BUILD_COMMIT`, y 10 de los 11 van en `94852bb9`. El otro es `map-service`, que no usa nadie: el operador aprobó retirarlo el 2026-12-31 (#394, [TD-017](#td-017)).
- **Actualización 2026-12-30:** todas las imágenes propias corren en `94852bb9`, menos `map-service`, que sigue en `966ba1b3` a propósito: su código propio no cambia, sólo `semver` y código compartido que no usa.
- **Actualización 2026-12-23 (main `4e2fe305`):** las 11 imágenes propias de producción llevan etiqueta `sha-<commit>`; `streamer` va en `dd93b003`, `api` y `web` en `4e2fe305` y las otras 8 en `966ba1b3`, a propósito (despliegues parciales de #370, #371 y #372). La condición de cierre pide un único commit, así que se cumplirá con el próximo despliegue completo, que debe retirar las etiquetas por servicio.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** main tiene identidad de build (`/version` en `apps/api/src/server.ts:29`, ADR-016). La mezcla de commits que midió la auditoría de 2026-10-15 ya no describe producción: según el registro del operador, producción corre RC5.5 (`a1a6c4e`) tras varios despliegues completos. Este repositorio no puede comprobar el 12/12 de `/version` en producción; el cierre exige esa medición (`runtime-drift-scan`) y queda a cargo del operador.
- **Prioridad:** P0 (auditoría P0-6)
- **Área:** Runtime / despliegue
- **Detectado:** 2026-10-15
- **Evidencia (RUNTIME, medido en la auditoría):**
  - 9 servicios corren la imagen `4d469dc`, sin `BUILD_COMMIT` ni `/version` (404).
  - `tournament-worker` corre `0daa500`.
  - `backup` corre `ad0a42b`.
  - La etiqueta del gateway no identifica su imagen.
  - Las dependencias de la API en runtime son anteriores al parche de `multer`/`js-yaml` de main.
- **Problema:**
  - El runtime no corresponde a ningún commit único.
  - La identidad de build que exige ADR-016 no existe en producción.
  - El Carril I (reserva atómica y techo de concurrencia) y el Carril J (ticket anónimo marcado) de main no están desplegados. La mezcla api antigua + worker nuevo anula la segunda línea de defensa del Carril J.
- **Impacto:**
  - No se puede saber qué código corre.
  - Hay parches de seguridad sin desplegar.
  - Las garantías de main no aplican a producción.
- **Solución prevista:** alinear el runtime a un único commit con `BUILD_COMMIT` y `/version`. La ventana tiene que respetar la regla de no reiniciar PostgreSQL sin ventana de BD y el gate de activación.
- **Condición de cierre (2026-12-31):** `map-service` retirado de producción (#394), todos los demás servicios propios en el mismo commit y `runtime-drift-scan` limpio en producción.

<a id="td-007"></a>
## TD-007 — Copia de seguridad sin alertas, sin snapshots de VM y apagado no limpio

- **Estado:** MEJORADA (2026-10-15)
- **Auditoría 2027-01-01 (main `9c37f683`):** En parte. Las copias funcionan y la web avisa, con prueba, si una copia falla o es antigua. Siguen faltando un apagado limpio de PostgreSQL y de la cola, un aviso que llegue sin abrir la web y la instantánea base de la máquina, que no se puede comprobar desde el repositorio. Dónde: `infrastructure/docker-compose.yml:721-773` (`postgres` no declara `stop_grace_period`; el único del fichero es el del worker, línea 369); `infrastructure/observability/prometheus/alerts.yml:87-113` (alertas de un perfil que no está desplegado). Prioridad P0 → P2: el motivo del P0 era que no había copias ni nadie se enteraba. Hoy hay copia diaria, aviso en la web con prueba y ensayo de restauración correcto.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** No re-medida (es del host). En main, las alertas de backup existen en el perfil `observability` (`infrastructure/observability/prometheus/alerts.yml:74-100`: `BackupFailed`, `BackupTooOld`, `BackupPartialSuccess`, `BackupMetricsMissing`); falta desplegar el perfil y probar que se disparan.
- **Prioridad:** P2 (hasta el 2027-01-01, P0)
- **Planificación orientativa:** dificultad pequeña; versión V1.2.
- **Área:** Operación (`backup`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - **En la auditoría:**
    - Último éxito del backup: 2026-09-13.
    - Healthcheck `unhealthy`.
    - Sin perfil de observabilidad en marcha: nada consume `backup_metrics`.
    - Ningún snapshot de la VM.
    - El servicio `postgres` no declara `stop_grace_period`; en el arranque se recuperó el WAL.
  - **Re-medido el 2026-10-15** (RUNTIME, sólo lectura):
    - `backup SUCCESS` a las 04:15 UTC.
    - `restic check`: «no errors were found».
    - Healthcheck `healthy`.
- **Problema:** la copia vuelve a existir, pero tres cosas siguen sin resolver:
  - nada avisa si vuelve a fallar;
  - no hay snapshot de la VM como red de seguridad;
  - el apagado de PostgreSQL no está garantizado limpio.
- **Impacto:** un fallo de la copia puede pasar semanas sin detectarse, como ya pasó. No hay vuelta atrás rápida a nivel de VM.
- **Solución prevista:**
  - alerta activa sobre la métrica o el healthcheck del backup;
  - snapshot base de la VM;
  - `stop_grace_period` en `postgres` y prueba de apagado limpio.
- **Condición de cierre:** se cumplen los cuatro puntos:
  - copia nueva verificada;
  - alerta probada (que se dispara);
  - snapshot base existente;
  - apagado limpio probado.

<a id="td-008"></a>
## TD-008 — Topología de infraestructura en el repositorio público

- **Estado:** CERRADA (PR #404): en `main` desde el 2027-01-01, con el gate en verde en la CI.
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `tests/acceptance/no-real-addresses.test.ts`, con su control de no vacuidad.
- **Medida 2026-12-31 (por parseo de todo lo que sigue git, `docs/history/` incluido):**
  - Antes: 1 dirección real, en un comentario de `nginx-behind-proxy.conf`, y 1 de prueba con forma de red doméstica (2 usos). Ahora, 0 y 0.
  - Nombres de máquinas, identificadores de VM y dominio propio: fuera de comentarios, mensajes, pruebas y del dominio de `infrastructure/.env.example`. No cambia ninguna configuración efectiva.
  - Gate: `tests/acceptance/no-real-addresses.test.ts`, en el job `unit`. Toda dirección que no sea de documentación o loopback necesita una entrada con motivo en `address-allowlist.json`.
  - `NO_INTERNAL_TOPOLOGY` guarda ahora como hash los nombres que busca.
- **Qué queda y por qué:** la subred fija `bot-control` del compose, las rutas `/opt/s9-ai-arena` y el prefijo de imagen `s9arena` son funcionales. El nombre del equipo de desarrollo sigue en cinco guardas que impiden lanzar allí pruebas pesadas. Un identificador de VM sigue en comentarios de `docker-compose.demo.yml` (legado), `runtimes/DIGESTS.lock` e `install-docker-proxy.sh` (cambiarlos haría diferir las copias instaladas).
- **Fuera de alcance:** el historial de git no se reescribe (decisión del operador). El gate no abre binarios ni comprimidos; se revisaron a mano el dosier `.docx` y el `.zip` de la raíz.
- **Límites del gate:** sólo reconoce direcciones IPv4 completas: no ve redes abreviadas (`10.0/16`), octetos separados por guiones ni puntos entre corchetes (`[.]`). Los nombres de máquinas sólo se buscan en la documentación vigente, no en el código. Sus hashes no llevan sal: evitan que se lean, no que alguien los adivine probando.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Los documentos vigentes de `docs/` (fuera de `docs/history/`) no contienen topología: lo vigila el test `NO_INTERNAL_TOPOLOGY` (`tests/acceptance/doc-b-roadmap-docs.test.ts`). Quedan 122 líneas con nombres internos (hosts, VM, dominios) en código, tests, CI y configuración fuera de la historia (búsqueda por nombres de host, de máquina virtual y de dominio sobre todo el árbol salvo `docs/history/`), p. ej. `infrastructure/gateway/nginx-behind-proxy.conf:3`, `infrastructure/.env.example`, `.github/workflows/ci.yml:317`. El PR #225 limpió dos comentarios. No hay gate de CI que parsee direcciones.
- **Prioridad:** P0 (auditoría P0-8)
- **Área:** Seguridad / repositorio
- **Detectado:** 2026-10-15
- **Evidencia:**
  - Recuento por parseo en la auditoría: direcciones de red internas, de la VPN y WAN, e identificadores de máquinas virtuales, repartidos en documentos, tests, fixtures y en la configuración del gateway (`nginx-behind-proxy.conf`, comentario de cabecera).
  - La consolidación documental de 2026-10 limpia los documentos que mueve, pero no el código, los tests ni el historial de git.
- **Problema:** el repositorio es público y describe la infraestructura interna.
- **Impacto:** facilita el reconocimiento a un atacante.
- **Solución prevista:**
  - sacar la topología de documentos, fixtures y comentarios;
  - sustituirla por valores de documentación (`192.0.2.x`, `<host-arena>`);
  - añadir un gate de CI anti-topología que parsee direcciones.
- **Condición de cierre:** 0 direcciones privadas, de la VPN o WAN reales en `main`, medidas por parseo, con el gate en CI.

<a id="td-009"></a>
## TD-009 — Reproductor y visor rotos en navegador por arranque de Phaser

- **Estado:** CERRADA en `main` (PR #152); incluida en producción
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `waitForViewerScene` en `ReplayPage.tsx:155`, `ViewerPage.tsx:156` y `BroadcastPage.tsx:382`; `replay.spec.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sin cambios. incluida en el commit de producción RC5.5 (`a1a6c4e` es descendiente de su merge).
- **Prioridad:** P1 (auditoría P1-1)
- **Área:** Web (`apps/web`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/web/src/pages/ReplayPage.tsx:75`, `ViewerPage.tsx:38` y `BroadcastPage.tsx:228` llaman a `game.scene.getScene("viewer")` justo después de `new Phaser.Game(...)`.
  - En Phaser 4 las escenas se registran en el evento `READY`. Hasta entonces `getScene` devuelve `null`.
  - Reproducido con Chromium real, también contra producción.
- **Problema:** la escena no existe todavía cuando la página la usa. El error resultante es `TypeError ... setPlaybackClock`.
- **Impacto:**
  - Replay: el lienzo queda vacío y el contador se queda en «tick 0/N».
  - Visor en directo: se queda en «conectando…» sin pedir el ticket.
  - Los tests (jsdom con Phaser simulado) no lo ven.
- **Solución prevista:** esperar al evento `ready` del juego antes de obtener la escena en las tres páginas.
- **Condición de cierre:** un replay se reproduce en un navegador real y un E2E con Chromium en CI lo demuestra.
- **Cierre (FC-D, 2026-10-16):**
  - Las tres páginas esperan `waitForViewerScene(game)`: `READY` del juego + `CREATE` de la escena, sin `sleep` (`apps/web/src/viewer/scene-ready.ts`, `PhaserViewer.ts`; `ReplayPage.tsx`, `ViewerPage.tsx`, `BroadcastPage.tsx`).
  - RUNTIME_VERIFIED: `tests/browser/specs/replay.spec.ts` en Chromium 130 real tras TLS (lista → abrir → canvas → ticks que avanzan → pausa → fin), fase 1 rc=0.
  - Mutación: `getScene` directo en `ReplayPage` ⇒ 2 specs rojas (rc=1). Unitario con juego falso que reproduce el orden de eventos de Phaser: saltarse la espera de `READY` ⇒ rojo (rc=1).
  - Resta para el cierre definitivo según la condición: ejecutar `npm run test:browser` en CI (REVIEW decide el job).

<a id="td-010"></a>
## TD-010 — Editor de mapas sólo en cliente e import incompatible

- **Estado:** CERRADA
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `MapEditorPage.tsx:279` guarda en la API; `fc-c-content.test.ts:118-178`.
- **Prioridad:** P1 (auditoría P1-2)
- **Área:** Mapas (`web`, `api`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/web/src/pages/MapEditorPage.tsx:14-16` lo declara: «NO persiste en el servidor».
  - La API sí tiene `saveMapDraft` (`apps/api/openapi.yaml:518`), pero la web no lo usa.
  - Importar el JSON exportado por el editor da 500, porque el JSON no trae `map.layers`.
  - La propiedad de los mapas no se comprueba: un `organizer` puede añadir versiones al mapa de otro.
- **Problema:** el editor no guarda, F5 pierde la edición, no se puede reabrir ni duplicar un mapa, y su exportación no es compatible con el import. Tampoco se valida la compatibilidad modo ↔ mapa.
- **Impacto:** un usuario no puede tener un mapa propio en una batalla ni en un torneo.
- **Solución prevista:** cablear el editor a `saveMapDraft`, unificar el formato de exportación e import, permitir reabrir y duplicar, y comprobar la propiedad por mapa.
- **Condición de cierre:** el flujo editor → guardar → reabrir → publicar → usar en batalla funciona en navegador real.
- **Evidencia de cierre (FC-C):**
  - El editor trabaja sobre InternalMap y guarda con `POST /maps/drafts`; el borrador es mutable en sitio.
  - Reabre desde la API (`GET …/content`) tras F5 o tras logout y login. Export e import son simétricos: la autoría antigua da `400`, ya no `500`.
  - Hay propiedad por mapa (sólo dueño o admin) y los borradores son privados. El contenido se normaliza (versión y checksum canónico), así que el mapa publicado es jugable por `resolveBattleMap`.
  - Navegador real: editor → guardar → F5 → editar → guardar → publicar → batalla 202, rc=0.
  - Mutaciones:
    - persistencia rota: E2E rc=1, API rc=1;
    - mapa ajeno editable: rc=1;
    - borradores públicos: rc=1.
  - Residual, área de B: `POST /battles` no cruza modo ↔ `supported_modes`. La web ya filtra y `checkBattleContent` existe.

<a id="td-011"></a>
## TD-011 — Equipos incompletos y listado anónimo con identificadores

- **Estado:** CERRADA
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `fc-c-content.test.ts:227`: el listado anónimo no muestra identificadores.
- **Prioridad:** P1 (auditoría P1-3)
- **Área:** Equipos (`api`, `web`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/api/src/routes/bots.ts:148-164`: un bot sólo se asigna a un equipo (`teamId`) al crearlo. `updateBot` no lo acepta (`:178-191`) y la web no lo envía.
  - `listTeams` es `x-min-role: visitor` (`apps/api/openapi.yaml:239`) y devuelve los ids de capitán y miembros.
- **Problema:**
  - No se puede asignar ni quitar un bot de un equipo desde la UI.
  - No se puede borrar un equipo.
  - Para invitar hay que teclear un UUID.
  - El formato de torneo `teams` no es alcanzable.
  - El listado anónimo expone identificadores de usuarios.
- **Impacto:** los equipos sólo se pueblan por CLI (`demo-teams`) y se filtran identificadores.
- **Solución prevista:** gestión completa de miembros y bots desde la UI, borrado de equipos y un listado anónimo sin identificadores de usuarios.
- **Condición de cierre:** un usuario gestiona su equipo entero desde la web, y el listado anónimo no contiene UUID de usuarios.
- **Evidencia de cierre (FC-C):**
  - Nuevas operaciones: `GET/PATCH/DELETE /teams/{id}`, `POST /teams/{id}/bots` y `DELETE /teams/{id}/bots/{botId}`. `addTeamMember` acepta `email`.
  - `TeamsPage` gestiona el equipo entero, y el formulario de batalla elige bots por equipo.
  - `GET /teams` anónimo y de ajenos sin UUID de usuarios: `apps/api/src/routes/fc-c-content.test.ts`, que contiene la mutación de fuga, rc=1.
  - Mutación «equipo ajeno editable»: rc=1.
  - E2E de navegador: crear equipo, añadir bot, recuperarlo tras logout y login, usarlo en la batalla.
  - Fuera de alcance: el formato de torneo `teams` (B).

<a id="td-012"></a>
## TD-012 — Autenticación: registro abierto, IP de cliente colapsada y gestión de cuenta incompleta

- **Estado:** CERRADA (2026-12-31)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `proxy-trust.test.ts:71-91` y `admin-web-lote-d.test.ts`. La dirección real del cliente sólo se ve en producción. Comprobada en parte desde el código.
- **Cierre 2026-12-31:** la IP real, lo último que faltaba, se comprobó en producción el 2026-12-30: las sesiones abiertas a través del proxy externo guardan la IP del cliente. `TRUST_PROXY_HOPS` sigue valiendo 1 por defecto, correcto sin proxy delante; con uno son 2 ([networking.md](../operations/networking.md)). Test: `apps/api/src/proxy-trust.test.ts`.
- **Actualización 2026-12-27 (#385, desplegado el 2026-12-30):** el registro se abre y se cierra desde la web y un administrador crea cuentas con un enlace de activación ([ADR-030](../adr/ADR-030-cuentas-creadas-por-un-administrador.md)). Sólo queda abierta la IP real del cliente.
- **Actualización 2026-12-23 (main `4e2fe305`):** ya existen el cambio de contraseña (#315), la recuperación con token emitido por un administrador (#347), la 2FA (#351) y la gestión de sesiones (#362), todo desde la web, y el primer administrador se crea en el navegador (#352). Sigue abierto: el registro no es configurable (siempre abierto, con límite por IP) y no se ha comprobado que las sesiones externas registren la IP real (`TRUST_PROXY_HOPS`).
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sigue ABIERTA. Verificado: (corregido en ADM-3: `POST /auth/recover` se retiró y el token lo emite un admin) la recuperación de cuenta era inoperante, porque `POST /auth/recover` creaba el token y lo descartaba (`apps/api/src/routes/auth.ts:392`, `:440`) y no existe ningún transporte (`git grep -niE "nodemailer|smtp|sendMail" -- apps packages` vacío); no hay pantallas de 2FA (activar/desactivar), de sesiones ni de recuperación en la web (`git grep -nE "auth/(2fa|sessions|recover|reset)" -- apps/web/src` vacío). El login sí pide TOTP (`LoginPage.tsx:61-97`).
- **Prioridad:** P1 (auditoría P1-4)
- **Área:** Seguridad (`api`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/api/src/routes/auth.ts:147-175`: el registro está abierto, sin interruptor, y concede `user` + `developer`.
  - En producción `TRUST_PROXY_HOPS=1` (por defecto en `infrastructure/docker-compose.yml:191`), aunque detrás de un proxy inverso externo hay dos saltos. Las sesiones registran la IP del proxy.
  - No existe operación de cambio de contraseña. La recuperación no tiene canal (email) ni UI.
- **Problema:** los limitadores y el bloqueo de login usan la clave `req.ip` o `ip|email`. Con un salto de menos, todos los clientes externos comparten la misma IP, así que:
  - el bloqueo tras 20 fallos (`apps/api/src/middleware/shared-rate-limit.ts:118-119`) y el límite por minuto se aplican de forma global;
  - la auditoría por IP pierde valor.

  Nota de verificación: la auditoría observó 12 fallos de login sin 429. El umbral del código es 20, así que esa prueba no demuestra que falte el límite. La deuda real es que la clave colapsa.
- **Impacto:**
  - Cualquiera puede registrarse con el rol `developer`.
  - Un atacante puede bloquear el login de todos.
  - No hay gestión de cuenta.
- **Solución prevista:**
  - `TRUST_PROXY_HOPS` acorde al número real de saltos;
  - interruptor o invitación para el registro;
  - cambio de contraseña;
  - recuperación con canal;
  - alta del primer admin documentada (sin `seed`).
- **Condición de cierre:**
  - las sesiones registran la IP real del cliente;
  - el registro es configurable;
  - el cambio de contraseña existe y tiene test.

<a id="td-013"></a>
## TD-013 — Carreras de doble envío y reglas de integridad

- **Estado:** CERRADA (PR #393), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `td013-register-race.test.ts:50`, `td013-team-name-race.test.ts` y `td013-save-race.test.ts`.
- **Cierre (#393):** dos envíos a la vez dan lo mismo que uno detrás de otro, nunca un 500. Registrar el mismo correo, o crear o renombrar un equipo con un nombre ocupado: 409. Guardar el loadout de un bot: dos revisiones distintas. Guardar o importar por primera vez el mismo mapa: se añade al que ya existe, o 403 si es de otro. Crear bot, crear versiones y `close-entries` ya lo resolvían. Tests `td013-*-race.test.ts`, que fuerzan la carrera.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sin cambios verificados: solo hay reintento por colisión en la creación de bots (`apps/api/src/routes/bots.ts:132`, código 23505); no se ha encontrado el mapeo general de violaciones de unicidad a 409.
- **Prioridad:** P1 (auditoría P1-5)
- **Área:** API
- **Detectado:** 2026-10-15
- **Evidencia (RT-ISO en la auditoría):**
  - Registro concurrente con el mismo email: 201 + 3×500.
  - `POST /bots` con el mismo nombre, o doble clic: 500 por violación de unicidad.
  - `close-entries` concurrente: 200 + 2×500.
- **Problema:**
  - Las violaciones de unicidad y las carreras se traducen en un 500 genérico, no en 409.
  - Una versión `frozen` tras un torneo no puede volver a inscribirse, pero `POST /battles` la acepta.
- **Impacto:** el usuario ve errores internos con un doble clic, y las reglas de ciclo de vida son incoherentes.
- **Solución prevista:** mapear las violaciones de unicidad a 409, hacer idempotentes las transiciones de torneo y decidir la política de `frozen`.
- **Condición de cierre:** los tests concurrentes devuelven 409 en lugar de 500 y la política de `frozen` es coherente en batallas y torneos.
- **Avance (DEV-B, parte batallas):** `POST /battles` con un bot repetido o `team` inválido da `400` (antes `500` por la PK de `participants`); el alta es una transacción (batalla + participantes + trabajo); doble `POST /run` = un único trabajo. **Pendiente:** el resto de rutas (registro, bots, `close-entries`).
- **Avance (FROZEN-REUSE, rama `fix/frozen-version-reuse`):** política de `frozen` decidida y coherente: `frozen` = inmutable, NO «usada una vez». Batallas y torneos usan la misma regla de estado (`isCompetitionState`: `published|frozen`) y la misma elegibilidad; la inscripción no clona, no republica ni descongela, y `close-entries` no vuelve a congelar una versión que ya llega `frozen`. Tests en `apps/api/src/frozen-reuse.test.ts`.

<a id="td-014"></a>
## TD-014 — Redirección 301 a http en la lista de replays

- **Estado:** CERRADA en la integración (E2E de navegador tras TLS en verde); incluida en el commit de producción RC5.5
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `ReplaysPage.tsx` usa `/api/v1/replays`; `replay.spec.ts`.
- **Prioridad:** P1 (auditoría P1-6)
- **Área:** Gateway / web
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/web/src/pages/ReplaysPage.tsx:28` hace `fetch("/replays")`, sin barra final.
  - nginx sólo tiene `location /replays/` y redirige con 301 a una URL absoluta `http://`.
  - Detrás de TLS, el navegador bloquea la petición por contenido mixto (BROWSER contra producción).
- **Problema:** la página `#/replays` no carga cuando se sirve por HTTPS.
- **Impacto:** el usuario con sesión ve «Servicio de replays no disponible».
- **Solución prevista:** usar `/replays/` en el cliente, o una redirección relativa (o una `location` exacta) en el gateway.
- **Condición de cierre:** `#/replays` lista los replays detrás de TLS en navegador real.
- **Cierre (FC-D, 2026-10-16):**
  - Cliente: `fetchJson("/replays/")` con barra final (`ReplaysPage.tsx`).
  - Gateway (`nginx.conf` y `nginx-behind-proxy.conf`): `location = /replays` sin redirección y `absolute_redirect off` en cada `server`.
  - RUNTIME_VERIFIED tras TLS: `GET /replays` sin barra ⇒ 200 sin redirección; la página registra 0 peticiones `http://` y 0 avisos de contenido mixto (`replay.spec.ts`).
  - Mutación (quitar ambas reglas del gateway) ⇒ `Location=http://127.0.0.1:…/replays/`, spec roja (rc=1).
  - Pendiente fuera de D: `infrastructure/docker/web/nginx.conf` (`try_files $uri/`) también podría emitir redirecciones absolutas; propuesto `absolute_redirect off` allí (propiedad de REVIEW).
- **Integración (REVIEW):** `GET /replays` bajo TLS responde 200 sin redirección en el E2E de la integración (`replay.spec.ts`, rc=0).

<a id="td-015"></a>
## TD-015 — Torneos: sin pool de mapas, cierre bloqueado por failed y guardas no cableadas

- **Estado:** CERRADA (PR #393)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `v1-tournament-cycle.e2e.test.ts:362-402`, `tournament-lifecycle-failed.test.ts` y `r25-firma-lanzamiento.test.ts`.
- **Cierre (#393):** liga y doble eliminación se juegan con el motor de la creación al campeón, también la segunda gran final (`V1C_LG_cycle`, `V1C_DE_reset` y `V1C_DE_no_reset` en `v1-tournament-cycle.e2e.test.ts`); sólo eran pruebas, sin defecto que corregir. La condición de abajo ya se cumplía: `tournament-lifecycle-failed.test.ts` y `r25-firma-lanzamiento.test.ts`.
- **Actualización 2026-11-20 (main `80f4952`):** la batalla `failed` ya NO bloquea el cierre: la política definitiva (#299/#301, `apps/tournament-worker/src/results.ts`, `settleMatch`) cierra el match con todos los juegos terminales y el torneo llega siempre a `finished` (test `tournament-lifecycle-failed.test.ts`). El «Problema» y la «Evidencia» de abajo describen la medición original. Sigue abierto: `double_elimination` y `league` sin prueba de ciclo completo; el resto del registro de la política está en [TD-070](#td-070).
- **Actualización 2026-12-24 (#382):** la web ya ofrece el selector de `mapPool` al crear un torneo; sin elegir mapas sigue enviándose vacío y se juega en `mvp-arena-01`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Cambios desde la medición: `artifactGuard` ya está cableado en el worker (`apps/tournament-worker/src/main.ts:75,90,129`); el pool de mapas funciona en el scheduler (`scheduler.ts:108-134,168`) y la API (`routes/tournaments.ts:155,191`). Sigue pendiente: el cierre de match/torneo exige batallas `finished` (`results.ts:378,408`, una `failed` bloquea) y la web no ofrece selector de `mapPool` (`git grep mapPool -- apps/web/src` vacío).
- **Prioridad:** P1 (auditoría P1-7)
- **Área:** Torneos (`tournament-worker`, `web`)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/tournament-worker/src/results.ts:341,371`: una batalla que no está `finished` (incluida `failed`) impide cerrar el match o el torneo.
  - `battle-runner.ts:122-139`: las guardas `artifactGuard` y `suspensions` no se pasan en `main.ts:80`.
  - La web crea torneos con `mapPool: []`.
- **Problema:**
  - No se puede elegir mapa.
  - Un torneo con una batalla `failed` no termina nunca.
  - La verificación de firma de artefactos y las suspensiones administrativas no están activas en el camino del worker.
- **Impacto:** los torneos son frágiles y faltan las garantías documentadas de la Ronda 2.
- **Solución prevista:** selector de `mapPool`, tratamiento de `failed` en el cierre y cableado de las dos guardas.
- **Condición de cierre:** un torneo con una batalla fallida termina, y un artefacto manipulado queda descalificado en el camino del worker.
- **Avance (DEV-B):** el worker descalifica administrativamente, siempre, una versión que ya no está `published|frozen` (p. ej. `suspended` tras agendar) (`battle-runner.ts:232`, test «SUSPENDIDA…»). El artefacto se verifica (firma + sha256) en el proveedor de lanzamiento de DEV-A, que falla cerrado. **Pendiente:** cablear `artifactGuard`/`suspensions` en `main.ts` (necesita la clave pública en el worker), tratar `failed` en el cierre de match/torneo, y `mapPool` (web, DEV-C).

<a id="td-016"></a>
## TD-016 — Loadout y catálogo con efecto parcial en batalla

- **Estado:** CERRADA (2026-12-31)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `catalog-effects.test.ts:38-52`. Todos los campos tienen efecto; aun así, algunos valores concretos no cambian nada en la práctica (por ejemplo, la segunda versión de la ametralladora dispara al mismo ritmo que la primera).
- **Cierre 2026-12-31:** `effect-status.ts` ya no tiene ningún campo sin efecto: `weapon.rangeM` decide la vida del proyectil, `radio.rangeM` limita el alcance, y `terrain` y los efectos de utilidad se retiraron. Lo exige `apps/arena-engine/tests/contract-pending/catalog-effects.test.ts`. El lanzador que describe la evidencia ya no se usa ([TD-039](#td-039)).
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Matiz: ya solo existe el camino del worker, que conduce con el artefacto del bot y su loadout; el texto sobre el lanzador HTTP legado describe código sin consumidor (TD-039). El catálogo sigue marcando campos como FUTURE (`packages/module-catalog/effect-status.ts:71,92,93,118-126`: `terrain`, `weapon.rangeM`, `turretArcRad`, efectos de utilidad). `radioReaches` sigue sin llamarse (TD-021).
- **Prioridad:** P1
- **Área:** Motor / equipamiento
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/api/src/services/battle-run-http-launcher.ts:141-146,638`: el camino real traduce el chasis a uno de 3 arquetipos.
  - `apps/arena-engine/src/sim/combat.ts:198`: TTL fijo de 90 ticks; `rangeM` no se usa.
  - `apps/arena-engine/src/sim/sensors.ts:227`: `radioReaches` nunca se llama.
  - ~~`radio-regression.test.ts:98` acepta que un enemigo intercepte la radio.~~ Corregido: la radio sólo llega al propio equipo (`radioDeliverableTo`, `radio-team-isolation.test.ts`).
- **Problema:**
  - En el camino real sólo cuenta el chasis.
  - Algunos campos del catálogo no tienen efecto: `radio.rangeM`, `weapon.rangeM`, `movement.terrain`, `utility.*` y otros.
  - La radio no tiene alcance, en contra de lo que decide ADR-000 (el filtro de equipo ya se aplica).
- **Impacto:** el usuario configura cosas que no cambian la batalla.
- **Solución prevista:** llevar el loadout completo al camino real, dar efecto a los campos o retirarlos del catálogo, e implementar el alcance y el filtro de la radio.
- **Condición de cierre:** hay un test por campo que demuestra su efecto en la simulación, y el test de radio exige el filtro de equipo.
- **Avance (FC-C):**
  - Auditoría por propiedad, ACTIVE/PARTIAL/FUTURE, en `packages/module-catalog/effect-status.ts`, con un test de completitud.
  - Hallazgo: en el camino real sólo viaja la familia del chasis (`battle-run-http-launcher.ts:141-146,638`).
  - La UI (`LoadoutEditor`, comprobada en el E2E) y la documentación ya no presentan como funcional lo que el motor ignora.
  - Pendiente, motor/launcher (B): llevar el loadout al camino real, dar efecto a `rangeM`/`terrain`/radio o retirarlos, y un test por campo.

<a id="td-017"></a>
## TD-017 — map-service desplegado sin uso

- **Estado:** CERRADA. Retirado de producción el 2026-12-31 ([procedimiento](../operations/upgrades.md#retirada-de-map-service)). [ADR-034](../adr/ADR-034-map-service-biblioteca.md) lo decide y el compose ya no lo declara. Prueba que se pone roja: `infrastructure/tests/map-service-retired.test.ts`. Lo de abajo describe la situación anterior.
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `map-service` no está en el compose; `map-service-retired.test.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sigue PARCIAL: `map-service` continúa en el compose (`infrastructure/docker-compose.yml:555`) y en `infrastructure/deploy-contract.json:33`; ningún ADR decide su futuro.
- **Prioridad:** P2
- **Área:** Arquitectura
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/map-service/src/main.ts:20-42` sirve un `MapService` en memoria, vacío y sólo de lectura.
  - Ningún componente llama al servicio: no existe `MAP_SERVICE_URL`.
  - La persistencia de mapas la hace la API, importando la librería (`apps/api/src/routes/maps.ts`).
- **Problema:** un contenedor consume recursos y aparenta una frontera de servicio que no existe.
- **Impacto:** confunde al operador y a quien desarrolla; el healthcheck verde no significa nada.
- **Solución prevista:** decidir entre retirarlo del perfil `production` o convertirlo en la autoridad real de mapas.
- **Condición de cierre:** decisión registrada en un ADR y compose coherente con ella.
- **Avance (FC-C):**
  - Decisión documentada en `docs/technical/maps.md`: la autoridad es la API; `apps/map-service` se mantiene como librería y el **servicio** se retira del perfil `production`.
  - Pendiente: el ADR y el cambio de compose, que hace REVIEW (propuesto en el informe DEV-C).
- **Decisión (REVIEW):** `map-service` se queda en el perfil `production`: sacarlo cambia el conjunto desplegado que fija `deploy-contract.json` (12 servicios medidos) y rompe sus gates. La API usa `apps/map-service/src` como librería. Falta el ADR y retirarlo con el próximo despliegue.

<a id="td-018"></a>
## TD-018 — Pruebas que no detectan regresiones de producto y seguridad

- **Estado:** MEJORADA (cierre funcional: nuevas pruebas con mutación; navegador y Docker ya corren en la CI obligatoria; falta una tabla de permisos escrita a mano)
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí, en la parte de permisos. La prueba de la matriz de permisos toma del mismo contrato lo que comprueba y lo que espera: si alguien rebaja un permiso en el contrato, la prueba sigue en verde. El resto de la ficha está resuelto. Dónde: `apps/api/src/rbac-matrix.test.ts:57-95`; cubre sólo una parte por comportamiento `apps/api/src/fc-review-security.test.ts`. Prioridad P3 → P2: protege la autorización de toda la API, no es sólo una mejora de pruebas.
- **Prioridad:** P2 (hasta el 2027-01-01, P3)
- **Planificación orientativa:** dificultad media; versión V1.2.
- **Área:** Pruebas
- **Detectado:** 2026-10-15
- **Evidencia:**
  - No hay ningún E2E de navegador real del producto: `acceptance/visual/visor.spec.ts` sólo carga el login.
  - La suite web corre con la API mockeada.
  - Mutaciones de la auditoría:
    - M1a (cerrar `/replays/` en nginx): 0 tests rojos.
    - M3 (rebajar `x-min-role` en mapas): 0 tests rojos. `rbac-matrix.test.ts` se genera desde el OpenAPI, así que la comparación es tautológica.
- **Problema:** las suites están en verde y no ven ni TD-003, ni TD-009, ni TD-004, ni cambios de RBAC.
- **Impacto:** las regresiones de producto y de seguridad llegan a `main` sin aviso.
- **Solución prevista:**
  - E2E con Chromium del recorrido principal;
  - test sobre la configuración real de nginx;
  - test de autorización con expectativas independientes del contrato.
- **Condición de cierre:** las mutaciones M1a y M3 ponen al menos un test en rojo, y existe un E2E de navegador en CI.
- **Mejora (REVIEW):** golden path de navegador sin mocks, matriz de seguridad transversal (`apps/api/src/fc-review-security.test.ts`), contrato de entorno por servicio y orden de migraciones; cada uno con su mutación roja. Lo que necesita Docker y navegador corre desde 2026-10-19 en el job obligatorio `functional-e2e` ([TD-045](#td-045)); la mutación M3 no se ha vuelto a medir, por eso esta entrada sigue abierta.

<a id="td-019"></a>
## TD-019 — CI: nightly en rojo crónico y deploy-staging con verde falso latente

- **Estado:** PARCIAL
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. La prueba nocturna está en verde (12 de las 12 últimas). Queda el trabajo `deploy-staging`, que escribiría «desplegado» con la orden de despliegue comentada. Hay un segundo caso que la ficha no recogía: `smoke-and-promote` escribe «promocionado» sin promocionar nada. Dónde: `.github/workflows/ci.yml:997-1027` y `:1030-1058`.
- **Actualización 2026-12-23 (main `4e2fe305`):** el nightly está en verde: 23 de las 24 últimas ejecuciones (el 19-dic falló `slow-suites`, causa sin identificar, y las cuatro siguientes pasaron), y abre una issue cuando falla (#314, #324). Sigue abierto `deploy-staging`: con `STAGING_HOST` configurado declararía «desplegado» con el `ssh` comentado; sin él se declara omitido.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Verificado: el job `nightly.yml` sigue en rojo (5 de las últimas 5 ejecuciones, hasta 2026-11-02, `gh run list --workflow nightly.yml`).
- **Prioridad:** P3
- **Planificación orientativa:** dificultad pequeña; versión V1.1. Enfoque: retirar los dos trabajos o hacer que fallen si no despliegan.
- **Área:** CI
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `nightly.yml`: 40/40 ejecuciones en `failure`. Hay dos causas: `unshare` no está disponible en el runner, y la imagen `backup:e2e-test` no se carga en el job.
  - `.github/workflows/ci.yml:945-947`: el `ssh … docker compose up` de `deploy-staging` está comentado.
- **Problema:**
  - Un rojo permanente que se ha normalizado.
  - Si se configurara `STAGING_HOST`, el job declararía «desplegado» sin desplegar.
- **Impacto:** se pierde la señal de CI, y queda un verde falso latente.
- **Solución prevista:** arreglar los dos fallos del nightly, y hacer que `deploy-staging` despliegue de verdad o falle cuando no despliega.
- **Condición de cierre:** el nightly pasa a verde, y `deploy-staging` no puede dar verde sin desplegar (lo demuestra un test o una mutación).
- **RC2 (2026-10-21):** la propuesta TD-050 de RC1 («nightly `slow-suites` en rojo crónico por el arnés») es esta misma deuda y no se abre aparte. Evidencia nueva: `nightly.yml` en `failure` las 10 noches del 12 al 21 de octubre, sobre 3 commits distintos (`gh run list --workflow nightly.yml`).

<a id="td-020"></a>
## TD-020 — Endpoints de salud e identidad engañosos

- **Estado:** CERRADA (PR #393), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `nginx.conf:137-140`; `smoke.test.ts:56,79`.
- **Cierre (#393):** `smoke.sh` exige el cuerpo de cada servicio (gateway, API, base de datos y web), no sólo un 200. En el gateway, `/api/healthz` responde 404, y `/grafana/` también si Grafana no está. `/healthz` no cambia. Tests `infrastructure/tests/smoke.test.ts` y `replay-gateway.test.ts`, éste con el nginx real y la API parada.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Matiz: main ya expone `/version` (`apps/api/src/server.ts:29`), pero `/healthz` sigue siendo estático (`server.ts:28`).
- **Prioridad:** P2
- **Área:** Operación / observabilidad
- **Detectado:** 2026-10-15
- **Evidencia:**
  - El gateway no tiene `location` para `/api/healthz`: cae en `location /` y devuelve la SPA con 200.
  - `apps/api/src/routes/system.ts:51`: `commit` se lee de `GIT_COMMIT`/`COMMIT_SHA`, que ningún despliegue fija, así que vale `unknown`. No usa `BUILD_COMMIT` (ADR-016).
  - `/grafana/` da 502 si el perfil de observabilidad no está activo.
- **Avance DIAG-1 (2026-12-04):** `/system/status` ya lee `BUILD_COMMIT` (ADR-016) y muestra el commit real; `null` cuando no se embebió. Además deriva la capacidad de ejecutar batallas del latido del worker y no de la bandera del arnés E2E. Siguen abiertos el healthcheck a través del gateway y `/grafana/`.
- **Problema:** las sondas y las pantallas de estado dicen «ok» o «unknown» sin medir nada real.
- **Impacto:** el diagnóstico es falso; por ejemplo, `smoke.sh` no puede validar lo que dice validar.
- **Solución prevista:**
  - un healthcheck real de la API a través del gateway;
  - `/system/status` alimentado por la identidad de build;
  - no enrutar `/grafana/` si el perfil está apagado.
- **Condición de cierre:** la sonda a través del gateway falla cuando la API está caída, y `/system/status` muestra el commit real.

<a id="td-021"></a>
## TD-021 — Código muerto en motor y ratings

- **Estado:** PARCIAL: `radioReaches` ya no existe. Quedan `revertBattleRating` y `revertOfficialBattle`, que sólo usan las pruebas; la web anula con las piezas de la segunda ([resultados anulados](../technical/champion-review.md)).
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. Quedan `revertBattleRating` y `revertOfficialBattle`, a las que sólo llaman las pruebas. Dónde: `apps/tournament-worker/src/ratings.ts:210`; `apps/tournament-worker/src/standings.ts:293`; prueba `standings-season.test.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sigue ABIERTA: `radioReaches` (`apps/arena-engine/src/sim/sensors.ts:227`) solo se importa en `sim/battle.ts:48` y no se llama; `revertBattleRating` (`apps/tournament-worker/src/ratings.ts:166`) solo lo usan los tests.
- **Prioridad:** P4
- **Planificación orientativa:** dificultad pequeña; versión V1.4. Enfoque: borrar `revertBattleRating` y conservar `revertOfficialBattle`.
- **Área:** Motor / ratings
- **Detectado:** 2026-10-15
- **Evidencia:**
  - `apps/arena-engine/src/sim/sensors.ts:227` define `radioReaches`, sin llamadas.
  - `apps/tournament-worker/src/ratings.ts:162` define `revertBattleRating`, que sólo se usa en tests.
- **Problema:** hay código que aparenta garantías que no se ejercen.
- **Impacto:** quien lee el código se lleva una idea falsa de lo que hace el sistema.
- **Solución prevista:** cablear estas funciones (ver TD-016) o eliminarlas.
- **Condición de cierre:** cada función tiene un uso en producción o ya no existe.

<a id="td-022"></a>
## TD-022 — Errores y estados de la web sin resolver

- **Estado:** CERRADA (2026-12-31)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `ux.spec.ts` y `degraded.spec.ts:15-50`.
- **Cierre 2026-12-31:** los tres pendientes de FC-D están hechos: «Crear bot», Equipos y «Nueva batalla» muestran el error junto al formulario. La página 404 y la API caída se prueban en navegador (`ux.spec.ts`, `degraded.spec.ts`).
- **Auditoría 2026-11-02 (main `e3bf2fa`):** El onboarding existe (PR #175 y #210: portada, checklist de primeros pasos, plantillas Python/JavaScript, Centro de Ayuda; `tests/browser/specs/onboarding.spec.ts`). Los formularios ya se ocultan según el rol en Mapas (`apps/web/src/pages/MapsPage.tsx:65`); no se ha re-comprobado el resto de formularios («Crear torneo»).
- **Prioridad:** P2
- **Área:** Web
- **Detectado:** 2026-10-15
- **Evidencia (BROWSER en la auditoría; CODE en `BotsPage.tsx:374-384` frente a `:617-621`):**
  - No hay página 404: una ruta desconocida muestra «Mis bots».
  - El cliente no tiene timeout: «Cargando…» puede quedarse indefinidamente.
  - Los errores al crear un bot no se muestran.
  - Equipos se traga un 502 y aparece vacío.
  - F5 con la API caída lleva al login.
  - `failure_kind=none` se pinta como error.
  - La lista de batallas no muestra el ganador.
  - No hay onboarding ni enlace al SDK.
- **Problema:** la UI no informa de los fallos y muestra estados internos.
- **Impacto:** un usuario nuevo no sabe qué hacer ni qué ha fallado.
- **Solución prevista:** página 404, timeouts en el cliente, errores visibles, ganador y estadísticas por batalla, y onboarding.
- **Condición de cierre:** los estados de la tabla B12 de la auditoría se comportan como se espera en navegador real.
- **Avance (FC-D, 2026-10-16):**
  - HECHO (navegador real): página 404; timeout del cliente (`API_TIMEOUT_MS`); F5 con la API caída ⇒ «No se puede contactar» con «Reintentar», no login (`degraded.spec.ts` @fase3, API parada de verdad); 502 real del replay-service visible con «Reintentar» (@fase2); 403 real clasificado (`ux.spec.ts`); `failure_kind=none` ya no se pinta como error; ganador, marcador, duración y motivo en `#/battles` (unitarios; sin batallas reales en el E2E todavía).
  - Componentes comunes publicados (`ErrorState` con `error`, `FormError`, `describeApiError`, `fetchJson`) para A y C (COORD.md).
  - PENDIENTE (otros carriles): error de «Crear bot» fuera del detalle (A, `BotsPage.tsx`); `TeamsPage` traga el error (C); `BattleNewPage` traga el 403 (C); onboarding/enlace al SDK.
- **Integración (REVIEW):** `TeamsPage` (`ErrorState` en la carga, `FormError` en acciones), `BattleNewPage` (`ErrorState` + `FormError`; ya no consulta `/system/status`) y «Crear bot» (`FormError` junto al formulario). Tests `battle-new-page.test.tsx` y `r16-pages-primitives.test.tsx`.

<a id="td-023"></a>
## TD-023 — Administración operativa sólo por SSH

- **Estado:** CERRADA (2026-12-31)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `adm8-overview.test.ts` y `admin-web-lote-c.test.ts:414-471`.
- **Cierre 2026-12-31:** la condición se cumple: copias, ensayo, migraciones, versiones y servicios se ven en la web en sólo lectura (tests `adm8-overview.test.ts` y `admin-web-lote-c.test.ts`). Siguen siendo de consola, y la pantalla lo dice, readiness, deriva y actualizar de versión.
- **Actualización 2026-12-28 (#386, desplegado el 2026-12-30):** ya no queda ninguna operación funcional que sólo exista en consola; falta comprobarlo en uso.
- **Actualización 2026-12-27 (#384, desplegado el 2026-12-30):** la web enseña versiones, copias, ensayo de restauración y migraciones en sólo lectura. El resultado de los scripts de readiness y de deriva sigue sin llegar a la web, y la pantalla lo dice.
- **Actualización 2026-12-23 (main `4e2fe305`):** la administración funcional se hace desde la web: usuarios, 2FA y sesiones, ajustes del worker, batallas y cola, replays, copias y restauración, mantenimiento, estado y avisos, moderación, catálogo y mapas (#334, #347, #351, #354, #356, #357, #359, #361, #362, #364). Lo que aún exige consola está enumerado en [pending-features.md](pending-features.md#administración-desde-la-web).
- **Actualización V1 (ADM-4):** batallas y cola desde la web (**Administración → Batallas y cola**): ver la cola y las batallas con filtros (estado, `needs_review`, tipo de fallo, torneo), cancelar una batalla, reencolar o descartar un trabajo `needs_review` y desatascar un torneo con calendario, con reautenticación, frase del servidor y auditoría. Deja de hacer falta SQL para la cola ([administration.md](../user/administration.md#batallas-y-cola)). Sigue abierto lo demás (backup, restore, readiness, drift, logs).
- **Actualización V1 (carril B2):** el primer administrador ya se crea sin SQL con `cli.ts create-admin` (contraseña por stdin o fichero 0600; ver [first-run.md](../operations/first-run.md#3-primer-administrador)); el resto sigue abierto.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sigue ABIERTA: `GET /system/status` no expone backup, restore, readiness ni drift (`apps/api/src/routes/system.ts:49-85`).
- **Prioridad:** P2
- **Área:** Administración
- **Detectado:** 2026-10-15
- **Evidencia:**
  - La web cubre roles (por UUID), mapas, equipos y auditoría.
  - Sólo por SSH o CLI: primer admin, `bootstrap`, backup, restore, readiness, drift, logs y activación de la ejecución o del espectador. La suspensión o retirada de bots sólo existe por API.
  - No hay listado ni baja de usuarios.
- **Problema:** operar el sistema exige acceso al host.
- **Impacto:** el producto no se puede administrar sin conocer la infraestructura.
- **Solución prevista:** listado y baja de usuarios, y estado de backup, readiness, versión y drift visible en la web en modo sólo lectura.
- **Condición de cierre:** las operaciones de sólo lectura de estado son visibles desde la web de administración.

<a id="td-024"></a>
## TD-024 — Instalación no reproducible y readiness no desplegado

- **Estado:** PARCIAL: el primer administrador se crea en el navegador y `check-env.mjs` rechaza etiquetas vacías. Falta quitar `latest` del compose y probar una instalación limpia.
- **Auditoría 2027-01-01 (main `9c37f683`):** En parte. La instalación está documentada y el primer administrador se crea en el navegador, pero el compose todavía admite la etiqueta `latest` y ninguna prueba instala siguiendo el documento. Dónde: `infrastructure/docker-compose.yml:107,155,182,310,364,511,573,641,777,812,923`; `docs/operations/installation.md`.
- **Prioridad:** P2
- **Planificación orientativa:** dificultad media; versión V1.2. Enfoque: que el compose exija la versión (`${TAG:?…}`) en vez de usar `latest`.
- **Área:** Instalación
- **Detectado:** 2026-10-15
- **Evidencia:**
  - Las referencias de imagen tienen por defecto `${…_TAG:-${TAG:-latest}}` (`infrastructure/docker-compose.yml`), y `latest` no existe en el registro.
  - No hay alta del primer admin sin `seed`.
  - `packages/readiness` y `packages/first-run` existen en `main`, pero no en las imágenes desplegadas.
- **Problema:** una instalación limpia siguiendo la documentación no es reproducible.
- **Impacto:** cada instalación depende de conocimiento tácito.
- **Solución prevista:** etiquetas explícitas obligatorias, alta del primer admin documentada y readiness ejecutado contra el despliegue.
- **Condición de cierre:** una instalación limpia desde [docs/operations/installation.md](../operations/installation.md) llega a readiness verde sin pasos fuera del documento.

<a id="td-025"></a>
## TD-025 — Restauración limitada y sin ensayo reciente

- **Estado:** MEJORADA
- **Auditoría 2027-01-01 (main `9c37f683`):** En parte. La restauración se prueba de punta a punta en cada cambio y el ensayo aislado del 31 de diciembre recuperó 37 de 37 migraciones y 48 de 48 ficheros. Falta acreditar que el sistema arranca con los datos restaurados y decidir cada cuánto se ensaya. Dónde: `.github/workflows/ci.yml` (trabajo `e2e-restore-sftp-bootstrap`); `docs/operations/restore.md:315` (último ensayo completo, de agosto). Prioridad P1 → P2: ya hay ensayo reciente correcto y prueba automática; lo que falta es completarlo. Debe estar antes de abrir a terceros.
- **Actualización 2026-12-31:** ensayo aislado desde la web, correcto (37 de 37 migraciones y 48 de 48 ficheros). Sigue sin periodicidad fijada.
- **Actualización 2026-12-23 (main `4e2fe305`):** la administración web verifica snapshots y ensaya la restauración (#359), y antes del despliegue de V1 (2026-12-04) se restauró una copia real con los checksums correctos. Los E2E de restauración van en la CI. Para cerrar falta acreditar el arranque del sistema restaurado y un job programado de restauración en verde; aparte, fijar la periodicidad.
- **Prioridad:** P2 (hasta el 2027-01-01, P1)
- **Planificación orientativa:** dificultad media; versión V1.2; relacionada con [TD-007](#td-007) y [TD-054](#td-054).
- **Área:** Operación (restore)
- **Detectado:** 2026-10-15
- **Evidencia:**
  - El último drill de restore es de agosto.
  - El job nightly de restore falla (ver TD-019).
  - `pg_dumpall -U postgres` de la documentación antigua falla, porque el único rol es `arena`.
  - El procedimiento de recuperación antiguo usaba nombres de volumen que no son los del proyecto real.
  - `restore.sh` sí permite `--snapshot <id>` tanto en `main` como en la imagen de backup desplegada. La afirmación «sólo `latest`» de la auditoría no se sostiene en el código.
- **Problema:** no hay evidencia reciente de que la copia se pueda restaurar en el entorno real.
- **Impacto:** el RPO/RTO es desconocido.
- **Solución prevista:** un drill de restore periódico en un entorno aislado, con procedimiento canónico en [docs/operations/restore.md](../operations/restore.md).
- **Condición de cierre:** un drill reciente verificado (checksums y arranque) y el job nightly de restore en verde.

<a id="td-026"></a>
## TD-026 — Canal de aviso Redis sin productor

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. La función que avisaría al worker sólo se llama en las pruebas y la API no lee la dirección de Redis, aunque el compose se la da. Dónde: `apps/tournament-worker/src/redis-signal.ts:207`; `apps/tournament-worker/src/main.ts:207-208`; `infrastructure/docker-compose.yml:61`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sigue ABIERTA: `notify()` (`apps/tournament-worker/src/redis-signal.ts:207`) no se llama desde ningún código de producción: solo aparece su definición.
- **Prioridad:** P4
- **Planificación orientativa:** dificultad media; versión V1.2. Enfoque: retirar Redis o usar el aviso de PostgreSQL.
- **Área:** Cola
- **Detectado:** 2026-10-15 (verificación de esta consolidación)
- **Evidencia:**
  - `apps/tournament-worker/src/redis-signal.ts:207-215`: `notify()` hace `LPUSH s9:wake:<cola>` y `wait()` hace `BLPOP`.
  - `notify()` sólo se llama en tests.
  - La API no usa Redis (no lee `REDIS_URL`), aunque el compose se lo pasa.
- **Problema:** la cola real es la tabla `jobs` de PostgreSQL. El aviso por Redis nunca se emite, así que el worker sólo avanza cuando vence el `BLPOP` (~1 s).
- **Impacto:** el impacto es bajo: añade una latencia de hasta ~1 s por trabajo. A cambio, el diseño aparenta un canal de aviso que no existe.
- **Solución prevista:** una de dos:
  - que la API (y el worker, al encolar trabajos derivados) llamen a `notify()` tras insertar en `jobs`;
  - retirar Redis y documentar el polling.
- **Condición de cierre:** un trabajo encolado despierta al worker sin esperar al vencimiento (lo demuestra un test con Redis real), o Redis ya no forma parte del stack.

<a id="td-027"></a>
## TD-027 — Artefactos de despliegue fuera del repositorio en el host

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sigue en parte. Ese día se borraron las 10 imágenes antiguas (6,35 GB). Quedan carpetas de copias de despliegue, unos 15 MB en total. El dato es del operador: el repositorio no lo puede mostrar.
- **Prioridad:** P4
- **Planificación orientativa:** dificultad pequeña; versión V1.2.
- **Área:** Operación
- **Detectado:** 2026-10-15
- **Evidencia (inventario interno de la auditoría):**
  - En el host hay clones usados para construir imágenes, scripts de rollout manual y copias de `.env` sin seguimiento.
  - Hay un volcado SQL con permisos laxos dentro de un directorio restringido.
- **Problema:** el procedimiento real de despliegue vive en parte fuera del repo, y quedan copias de datos y configuración sin gestionar.
- **Impacto:** el despliegue no es reproducible y hay riesgo de exposición si cambian los permisos del directorio padre.
- **Solución prevista:** llevar el procedimiento al repo (ver [docs/operations/upgrades.md](../operations/upgrades.md)), y retirar o asegurar las copias. Esto exige confirmación del operador.
- **Condición de cierre:** el inventario del host no contiene artefactos de despliegue sin justificar.

<a id="td-028"></a>
## TD-028 — Espectador en directo sin secreto de verificación en el worker

- **Estado:** CERRADA en la integración — el visor del golden path pide el ticket a la RUTA REAL de la API y recibe la batalla VIVA por TLS → gateway (conf real) → worker; no se ha medido en el stack de compose desplegado
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `SPECTATE_TICKET_SECRET_FILE` en el compose, líneas 269 y 447; `ticket-secret-compose.test.ts:132`.
- **Prioridad:** P1
- **Área:** Espectador (`tournament-worker`)
- **Detectado:** 2026-10-15, en la verificación de esta consolidación; no figuraba en la auditoría.
- **Evidencia:**
  - El gateway WebSocket de espectador (`apps/api/src/spectate/gateway.ts`) se instancia dentro del `tournament-worker` (`apps/tournament-worker/src/main.ts:59-60`).
  - El gateway verifica los tickets con `verifySpectateTicket()` (`apps/api/src/auth/tokens.ts:165-177`). Esa función deriva su clave de `JWT_SECRET_FILE`/`JWT_SECRET` o de `SPECTATE_TICKET_SECRET_FILE` (`tokens.ts:73-97`).
  - En `infrastructure/docker-compose.yml`, `tournament-worker` sólo monta `postgres_password` y no define ninguna de esas variables.
  - CODE_VERIFIED. Además, los nombres de las variables del contenedor en runtime se leyeron sin valores el 2026-10-15: ninguna de las tres está presente.
- **Problema:** sin secreto, `sessionSecret()` lanza una excepción, `verifySpectateTicket()` la captura y devuelve `null`, y el gateway cierra con `4401 invalid_ticket` **todo** ticket, también los de sesión.
- **Impacto:**
  - El espectador en directo no puede funcionar en el stack tal como está declarado, aunque se corrija TD-009.
  - Falla cerrado: no es una fuga, sino una función inutilizable.
- **Solución prevista:** montar en el worker el mismo secreto (o un `SPECTATE_TICKET_SECRET_FILE` compartido con la API) y añadir un test de compose que exija la coherencia entre el emisor y el verificador del ticket.
- **Condición de cierre:** un ticket emitido por la API abre el canal del worker en el stack real, y hay un test de compose que se pone rojo si falta el secreto.
- **Cierre (FC-D, 2026-10-16):**
  - Compose (bloque `tournament-worker`): `JWT_SECRET_FILE: /run/secrets/jwt_secret` y `secrets: [postgres_password, jwt_secret]`: mismo secreto por fichero que la API; nada en claro.
  - Test de compose `apps/api/src/spectate/ticket-secret-compose.test.ts`: descubre el verificador por su entrypoint (`new SpectateGateway`), comprueba montaje y declaración del secreto y EJECUTA firma (entorno de la API) y verificación (entorno del worker). Mutaciones: sin secreto ⇒ 2 rojos; secreto ajeno ⇒ 1 rojo (rc=1 ambas).
  - RUNTIME_VERIFIED en entorno aislado: ticket → TLS → gateway real → worker: `4404 battle_not_live` (verificado) con el secreto compartido, `4401 invalid_ticket` con uno ajeno.
  - Consecuencia: desplegar exige recrear `tournament-worker` (`compose-canonical-check.test.ts` actualizado).
  - La sonda firma con `signSpectateTicket` y el MISMO fichero de secreto que la API (no por la ruta HTTP, que exige una batalla existente); el visor en navegador sí pide el ticket a la ruta real (404 sin batalla).
  - Mejora propuesta (deuda nueva, REVIEW): secreto de ticket dedicado para no dar al worker el secreto de sesión.
- **Cierre (REVIEW):** golden path: el visor pide el ticket a `POST /battles/{id}/spectate-ticket` (ruta real), abre `wss://…/ws/spectate/<id>` por TLS y el gateway con la conf real, y su marcador recibe la baja decisiva de la batalla VIVA (`golden-path.spec.ts`, rc=0). La API entrega `SPECTATE_WS_URL=/ws/spectate`. El secreto dedicado del ticket queda como [TD-043](#td-043).

<a id="td-029"></a>

## TD-029 — Clasificación pública siempre vacía por desajuste de temporada

- **Estado:** CERRADA en la integración; incluida en el commit de producción RC5.5
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `stat-season.test.ts:30-44`.
- **Prioridad:** P1
- **Área:** Ranking (`api` ↔ `tournament-worker`)
- **Detectado:** 2026-10-15, en la verificación de esta consolidación. La auditoría vio la clasificación vacía, pero no encontró la causa.
- **Evidencia:**
  - `GET /standings` usa por defecto la temporada `"current"` si no se le pasa `seasonId` (`apps/api/src/routes/standings.ts:17`).
  - El worker escribe ratings y clasificación con `tournaments.season_id`, que vale `'season-1'` por defecto (`apps/tournament-worker/src/ratings.ts:94`; `apps/api/src/db/migrations.ts:543`).
  - La página `#/ranking` sólo envía `mode` (`apps/web/src/pages/RankingPage.tsx:38`).
  - `GET /bots/{id}/rating-history` sí usa `season-1` por defecto (`routes/standings.ts:36`), así que las dos rutas de la misma API no coinciden.
  - CODE_VERIFIED.
- **Problema:** la API busca la clasificación en una temporada en la que nunca se escribe nada.
- **Impacto:** aunque haya torneos terminados, la clasificación pública se ve vacía. Los tests de la API usan `"current"` en los dos lados y no lo detectan.
- **Solución prevista:** una única fuente de la temporada activa (constante compartida o temporada vigente en BD) que usen la API, el worker y la web, y un test que cruce la escritura del worker con la lectura pública.
- **Condición de cierre:** un torneo terminado aparece en `#/ranking` sin pasar `seasonId`, y un test que mezcle temporadas entre el escritor y el lector se pone rojo.
- **Cierre (DEV-B, 2026-10):** STAT_SEASON = `ACTIVE_SEASON_ID` en `apps/tournament-worker/src/season.ts`, única fuente para API y worker; `seasonId` ausente/`current` ⇒ temporada activa (`routes/standings.ts:22`, cabecera `X-S9-Season`); el worker resuelve con la misma función (`ratings.ts:96`). `apps/api/src/stat-season.test.ts` cruza la escritura (temporada del worker) con la lectura pública sin `seasonId` y compara la constante con el DEFAULT de la columna; la mutación «quitar el alias current» lo pone en rojo. La web no necesita cambios.

<a id="td-030"></a>

## TD-030 — Variables de la API que el compose no entrega

- **Estado:** CERRADA en la integración
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `service-env-contract.test.ts:181-188`.
- **Prioridad:** P2
- **Área:** Configuración (`api`, `infrastructure/docker-compose.yml`)
- **Detectado:** 2026-10-15, en la verificación de esta consolidación.
- **Evidencia:**
  - La API lee `CORS_ORIGIN` (`apps/api/src/app.ts:120`), `S9_PUBLIC_*` (`public-spectate.ts:12`, `public-replays.ts:20`), `S9_METRICS_ENABLED` (`metrics.ts:31`), `SPECTATE_WS_URL` y `NODE_ENV` (`routes/battles.ts:37-38`).
  - Ninguna de ellas aparece en el bloque `api` del compose, y el compose no usa `env_file:`.
  - CODE_VERIFIED ([configuration.md](../operations/configuration.md#verificación)).
- **Problema:** si un operador pone esas variables en `infrastructure/.env`, no tienen ningún efecto y no se avisa. La API funciona siempre con los valores por defecto del código.
- **Impacto:**
  - El ticket de espectador apunta a `ws://localhost:8081/spectate`.
  - Sin `NODE_ENV=production` no se exige `wss://`.
  - Las capacidades públicas no pueden activarse por configuración aunque se quisiera.
- **Solución prevista:** declarar en el compose las variables que la API admite (con valores por defecto explícitos) y un test de contrato entre las lecturas `process.env` de la API y el bloque `environment` del servicio.
- **Condición de cierre:** cada variable que la API lee está declarada en el compose o documentada como interna, y el test de contrato se pone rojo si aparece una lectura nueva sin declarar.
- **Cierre (REVIEW):** `infrastructure/tests/service-env-contract.test.ts` recorre el grafo de imports real (AST) de `api`, `tournament-worker` y `bot-build-worker` y exige que cada lectura de entorno esté en su `environment` o en una lista interna con motivo, y que cada interpolación del compose esté en `infrastructure/.env.example`. El compose entrega ahora `SPECTATE_WS_URL`, `CORS_ORIGIN`, `S9_PUBLIC_*` y `S9_METRICS_ENABLED` (defaults idénticos al código). Mutación «quitar `SPECTATE_WS_URL` del compose» ⇒ rc=1. Techo declarado: nombres calculados (`resolveSecret(...)`) y desestructuración no se ven. `NODE_ENV` sigue sin fijarse: [TD-048](#td-048).

<a id="td-031"></a>

## TD-031 — Imágenes de servicio vulnerables y sin escaneo

- **Estado:** PARCIAL: bases renovadas y escaneo, desplegados el 2026-12-31; imágenes Node sin dependencias de desarrollo, desplegadas el 2027-01-01 (#404). El escaneo sólo bloquea las CRITICAL con arreglo: quedan HIGH.
- **Auditoría 2027-01-01 (main `9c37f683`):** En parte. Las imágenes se construyen sobre bases fijadas, sin herramientas de desarrollo, y se escanean en cada cambio. El control sólo bloquea las críticas. La condición de cierre escrita ya se cumple al pie de la letra, pero no cubre las vulnerabilidades altas que quedan. Dónde: `infrastructure/scripts/scan-service-image.sh` (bloquea `--severidades=CRITICAL`); `infrastructure/docker/bot-runtime/Dockerfile:8` (base por etiqueta, sin fijar). Prioridad P1 → P2: no queda ninguna crítica con arreglo y el control está probado. Sigue siendo necesaria antes de abrir a terceros.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sin re-medir en esta pasada. El gate de escaneo corre en la CI (`.github/workflows/ci.yml:848-876`, `scan-gate.mjs`).
- **Prioridad:** P2 (hasta el 2027-01-01, P1)
- **Planificación orientativa:** dificultad media; versión V1.2; relacionada con [TD-095](#td-095) (misma obra).
- **Área:** Seguridad / imágenes Docker de los servicios Node (`infrastructure/docker/node-service/Dockerfile` y afines)
- **Detectado:** 2026-10-16, durante el refresco de dependencias de PR #151.
- **Evidencia:**
  - Trivy (`HIGH,CRITICAL`, `--ignore-unfixed`) sobre la imagen de la API construida desde `main` encuentra **74 hallazgos con fix publicado**:
    - en la base: OpenSSL (`libcrypto3`/`libssl3`, uno CRITICAL), `musl` y `zlib`;
    - en el CLI de npm que la imagen incluye: `tar` (uno CRITICAL), `minimatch`, `glob`, `brace-expansion`, `pacote`, `sigstore` e `ip-address`;
    - en un binario Go de una dependencia de desarrollo de TypeScript.
    - RUNTIME_VERIFIED en entorno aislado, nunca en producción.
  - La base es `node:22.15-alpine`, fijada por etiqueta y no por digest (`node-service/Dockerfile:9`).
  - La imagen instala dependencias con `npm ci --ignore-scripts`, sin `--omit=dev`, así que las devDependencies están dentro de la imagen. Verificado con `npm ls` en la imagen construida.
  - Ningún gate escanea estas imágenes:
    - `scan` analiza el lockfile del repositorio;
    - `runtime-vuln-scan` sólo analiza las imágenes de runtime de bots.
- **Problema:** las seis imágenes Node de servicio se construyen sobre una base antigua y llevan herramientas de desarrollo y el CLI de npm, sin que la CI lo vea.
- **Impacto:** superficie vulnerable en todos los servicios Node. El verde de `scan` no cubre lo que se despliega.
- **Solución prevista:**
  - base Alpine reciente fijada por digest;
  - etapa final con `npm ci --omit=dev` y sin el CLI de npm;
  - un gate que escanee las imágenes de servicio construidas (como `runtime-vuln-scan` con los runtimes), probado con un control negativo.
- **Avance 2026-12-31:** bases renovadas y fijadas por digest, npm fuera de las imágenes finales y escaneo de cada imagen
  en `build-images` (`infrastructure/scripts/scan-service-image.sh`), con la base antigua como control en rojo. Las
  imágenes Node se instalan con `npm ci --omit=dev`; `runtime-deps.test.ts` comprueba que ningún servicio
  importe algo de desarrollo.
  - Medido con Trivy 0.72.0: ninguna CRITICAL con arreglo. HIGH con arreglo, que no bloquean: 13 en cada imagen Node,
    9 en `gateway` y `web`, 13 en `backup` y 13 en `streamer`.
  - El streamer sigue en Alpine 3.22 porque con ffmpeg 8 falla la autoprueba de render. `community` de la 3.22, de donde
    salen ffmpeg y Chromium, ya no tiene soporte regular (`main`, hasta mayo de 2027), y el escaneo sólo ve los avisos
    que Alpine publica. Hay que corregir esa autoprueba con ffmpeg 8 y subir de versión.
  - `backup` está en Alpine 3.24, donde `restic` y `postgresql16-client` vienen de `community`, que perdió el soporte
    regular al salir la 3.25. En la 3.25 ya no existe `postgresql16-client`.
- **Condición de cierre:** toda vulnerabilidad HIGH o CRITICAL con arreglo en una imagen propia está corregida o tiene una aceptación escrita con fecha de caducidad, y la CI se pone roja si falta o ha caducado.

<a id="td-032"></a>
## TD-032 — Compatibilidad modo ↔ ruleset ↔ mapa sin validar en `POST /battles`

- **Estado:** CERRADA
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `battles.ts:655-658`; `battles-create-content.test.ts`.
- **Prioridad:** P1
- **Área:** API / batallas
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** Propuesta como TD-NEW-C1 (DEV-C) y por DEV-B («mapa↔modo»), fusionadas. `createPracticeBattle` no llamaba a `checkBattleContent`.
- **Problema:** Una batalla con un ruleset de otro modo o un mapa que no soporta el modo se aceptaba (202) y fallaba en el worker.
- **Solución prevista:** Llamar a `checkBattleContent` desde `createPracticeBattle`.
- **Cierre:** Cerrada en la integración: `apps/api/src/routes/battles.ts` (`createPracticeBattle`); `apps/api/src/battles-create-content.test.ts` (6 casos, control positivo incluido); mutación ⇒ 4 rojos.

<a id="td-033"></a>
## TD-033 — Anfitrión de bots con credenciales de BD en la red `arena`

- **Estado:** PARCIAL (capa 1 en #389 y capa 2 en #392; falta la 3). **Ejecutar código de terceros no está plenamente asegurado** hasta completarla y validarla.
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí, en parte. Cada puerto escucha sólo en su red y cada servicio tiene permisos mínimos, las dos cosas con prueba. Falta separar de verdad el proceso que habla con los bots. La ficha no destacaba que `bot-build-worker` monta además la clave que firma los bots. Dónde: `infrastructure/docker-compose.yml:378-385` (`tournament-worker`) y `:582-589` (`bot-build-worker`, con `artifact_signing_key`); pruebas R13 a R15 en `scripts/ci/assert-container-proxy-e2e.mjs`.
- **Hecho, capa 1 (#389):** cada puerto escucha sólo en la interfaz de su red. Un bot ya no llega al espectador ni a las métricas: sólo al puerto efímero de su sesión, con token. `arena-engine`, que no juega batallas, sale de `arena` y de `bot-control`. Lo miden R13 y R14 de `container-proxy-e2e`.
- **Hecho, capa 2 (#392):** cada servicio entra en PostgreSQL con su propio rol, sin superusuario y con lo mínimo ([ADR-033](../adr/ADR-033-un-rol-de-postgresql-por-servicio.md)). Los que tratan con bots no pueden leer ni escribir contraseñas, TOTP, sesiones, tokens ni credenciales de streaming, ni conceder roles. Lo miden `service-roles.test.ts` y R15 de `container-proxy-e2e`.
- **Falta:** separar el anfitrión de bots en un proceso sin credenciales (capa 3). Hasta entonces, quien tome ese proceso puede falsear resultados y puntuaciones y leer el código de los bots, con el rol de su servicio. Además, el host tiene una IP en el bridge de `arena`: `s9-firewall` tapa ahí el `sshd` y el proxy de Docker (medido en R14), pero cualquier otro servicio del host que escuche en todas las interfaces es alcanzable desde un bot.
- **Prioridad:** P1
- **Planificación orientativa:** dificultad muy grande; versión V1.2. Enfoque: proceso intermedio sin credenciales y firma en un proceso aparte.
- **Área:** Seguridad / arquitectura
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** TD-A1 (DEV-A). `tournament-worker` y `bot-build-worker` están en `data` (credenciales de PostgreSQL) y en `arena`, donde abren el `SandboxHost`/`ProtocolServer` (puertos efímeros con token) y, el worker, el gateway de espectador (`infrastructure/docker-compose.yml`).
- **Problema:** Un bot que comprometa el proceso anfitrión por esos puertos llegaría a un proceso con credenciales de BD.
- **Solución prevista:** Separar el anfitrión de la sesión (protocolo + artefacto) en un proceso sin credenciales, o restringir por red/cortafuegos los puertos visibles en `arena`.
- **Condición de cierre:** Ningún proceso con secretos de BD expone puertos en `arena`; test de compose que lo exija.

<a id="td-034"></a>
## TD-034 — Límite de arranque del bot medido en tiempo de pared

- **Estado:** CERRADA en la integración `integration/production-readiness` (Production Readiness Closure: DEV-SANDBOX, verificada por REVIEW y en CI real); incluida en el commit de producción RC5.5
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `startup-clock.ts`; `build-sandbox-timing-docker.test.ts:132-140`.
- **Prioridad:** P1
- **Área:** Bots / build
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** TD-A2 (DEV-A). En la integración, 1 de 2 ejecuciones del E2E A+B rechazó un bot válido: «arranque 6580 ms > 5000 ms» (lanzamiento del contenedor 4250 ms) con la máquina cargada.
- **Problema:** Un bot correcto puede quedar `rejected` según la carga del host: falso negativo no determinista.
- **Causa medida (SAN-1):** el único reloj era `State.StartedAt` → HELLO ≤ `maxStartupMs` (5000 ms), con un margen de plataforma de +20 s sólo para *esperar* el handshake. Ese tramo incluye init del intérprete, descarga y sha256 del artefacto, materialización y carga del SDK, que son de la plataforma. En el lanzamiento de batalla, `whenAllConnected(20 s)` corría tras lanzar todos los contenedores y un bot lento con otro ya conectado perdía con `bot_crash`.
- **Solución aplicada:**
  - `apps/bot-manager/src/startup-clock.ts`: dos relojes separados por una señal real del bootstrap (`POST /s9/artifact/<id>/ready`, con token, justo antes de ejecutar código del usuario).
    - `SANDBOX_STARTUP_TIMEOUT_MS` (def. 30000): lanzamiento → `ready`. Agotarlo es infraestructura.
    - `BOT_EXECUTION_TIMEOUT_MS` (def. 5000): `ready` → HELLO aceptado (`ProtocolServer.helloAt`). Agotarlo es culpa del bot.
  - Clasificación: antes de `ready` (Docker lento o que falla, runtime ausente, contenedor muerto, informes `config`/`fetch`/`integrity`/`materialize`/`sdk`) ⇒ infraestructura; después (cualquier informe, salida del proceso o cuelgue; un `kind` de plataforma enviado tras `ready` lo pudo falsear el código del usuario) o paquete sin entrada (`manifest`/`entry`) ⇒ bot.
  - Build (`build-sandbox.ts`) y batalla (`container-agents.ts`) usan el mismo módulo. Métricas por etapa: `launchMs`, `artifactFetchMs`, `startupMs`, `botReadyToHelloMs`, `executionMs`, `startedAtToHelloMs` y los plazos efectivos; el motivo lleva `timeout_reason=`.
  - Configuración: parser único (inválido ⇒ el servicio no arranca), compose y `.env.example` (commit aparte, OWNER REVIEW), cubierta por `service-env-contract.test.ts`.
- **Verificación (Docker rootless local):**
  - Plataforma lenta real (7 s antes de `ready`) + bot de ~500 ms ⇒ `validated`; `startedAtToHelloMs` = 9062 ms (la regla anterior lo habría rechazado).
  - Bot de 4 s tras `ready` con `BOT_EXECUTION_TIMEOUT_MS=1500` ⇒ `rejected` (`bot_execution_timeout`); bot infinito ⇒ `rejected`.
  - Plataforma que no llega a `ready` en 3000 ms y runtime ausente ⇒ `SandboxInfrastructureError`, nunca `rejected`.
  - Saturación acotada: 44 builds en 4 ejecuciones (6 y 8 en paralelo, Python y Node, con 3 y 8 procesos ocupando CPU del host): 44/44 `validated`; `launchMs` hasta 7,6 s, `startupMs` hasta 8,3 s, `botReadyToHelloMs` máx. 619 ms.
  - Mutaciones: reloj del bot desde el lanzamiento, sin timeout del bot, «nunca ready» como culpa del bot, informes de plataforma como culpa del bot, informe falseado tras `ready` como plataforma, entorno ignorado, cableado sin plazos y bootstrap sin `ready` ⇒ rojo.
- **Límite que queda:** el reloj del bot sigue siendo de pared (no CPU): un import muy pesado con 0,5 CPU y el host saturado puede acercarse a 5 s. Bajo la saturación probada, el máximo fue 619 ms.
- **Condición de cierre:** Ningún rechazo de un bot válido por carga en N ejecuciones bajo estrés controlado. Cumplida (N = 44 bajo estrés + plataforma lenta real), y slow-start/slow-execution distinguen los dos límites.
- **Verificación REVIEW (2026-10-18, integración `6a4c177`):** `build-sandbox-timing-docker.test.ts` 7/7 en local y en CI real (`functional-e2e/docker-e2e`, ahora obligatorio): plataforma lenta (7 s) + bot válido ⇒ `validated`; arranque rápido + bot lento ⇒ `bot_execution_timeout`; nunca `ready` ⇒ infraestructura. El golden y el job de CI corren con los relojes de producción (30000/5000, fijados en `run.sh`; G6 de `functional-e2e-gate.test.ts` lo exige). Mutación «reloj del bot desde el lanzamiento» ⇒ 4 rojos (rc=1). Compose y `.env.example` aplicados por el owner (commit `32b7e16`), cubiertos por `service-env-contract.test.ts`.

<a id="td-035"></a>
## TD-035 — Volúmenes `arena_bot_sources` y `arena_build_cache` sin uso

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí, pero la ficha es inexacta. `arena_build_cache` no lo lee nadie. `arena_bot_sources` está siempre vacío, pero sí lo leen la copia, la restauración y las comprobaciones del primer arranque. Dónde: `infrastructure/docker-compose.yml:523-524,610-611,1010,1027,1333-1334`; `infrastructure/backup/backup.sh:123,665-666`; `packages/first-run/checks.ts:62-68`.
- **Prioridad:** P4
- **Planificación orientativa:** dificultad media; versión V1.2. Enfoque: empezar por `arena_build_cache`.
- **Área:** Infraestructura
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** TD-A3 (DEV-A): declarados y montados en `bot-manager`/`bot-build-worker`, `arena_build_cache` no lo lee nadie; `arena_bot_sources` está vacío (el código vive en la BD), pero lo leen la copia, la restauración y `packages/first-run/checks.ts`.
- **Problema:** Superficie y confusión operativa.
- **Solución prevista:** Retirarlos o darles uso documentado.
- **Condición de cierre:** Ningún volumen montado sin lector.

<a id="td-036"></a>
## TD-036 — Procedencia del código no expuesta en la API de batallas

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. La función que lo averigua existe y sólo la usan las pruebas. El efecto es menor de lo que decía la ficha: dos versiones con el mismo hash tienen los mismos bytes y, mientras no cambie la clave de firma, la misma firma. Dónde: `apps/api/src/services/bot-provenance.ts:23`; `apps/api/src/routes/battles.ts:766-795`.
- **Prioridad:** P3
- **Planificación orientativa:** dificultad pequeña; versión V1.3.
- **Área:** API / bots
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** TD-A4 (DEV-A). `battleCodeProvenance` (`apps/api/src/services/bot-provenance.ts`) no se expone en `GET /battles/{id}`; `getBattleAudit` busca el artefacto por `hash` (`routes/battles.ts`) en vez de por el build de la versión.
- **Problema:** El usuario no puede ver qué código exacto jugó; la auditoría busca el artefacto por hash, así que puede atribuirlo a otra versión con los mismos bytes.
- **Solución prevista:** Exponer la procedencia por participante y usar `findVersionArtifact` en la auditoría.
- **Condición de cierre:** Test que distinga dos versiones con el mismo código.

<a id="td-037"></a>
## TD-037 — Un bot no puede enfrentarse a otra versión de sí mismo

- **Estado:** CERRADA (2027-01-01): no es deuda, es una función por construir. Pasa a [pending-features.md](pending-features.md).
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí, la limitación existe: la clave de participantes es batalla más bot. No es un defecto, sino una función que no se ha construido. Dónde: `apps/api/src/db/migrations.ts:351,371,565`.
- **Prioridad:** P3
- **Área:** Batallas / BD
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** DEV-B: la PK de `participants` es `(battle_id, bot_id)`.
- **Problema:** No se puede probar v1 contra v2 del mismo bot.
- **Solución prevista:** Incluir `version` en la clave o usar un id de participante.
- **Condición de cierre:** Batalla v1 vs v2 del mismo bot en E2E.

<a id="td-038"></a>
## TD-038 — Una batalla en vivo no se reproduce por semilla

- **Estado:** CERRADA (2027-01-01): es así por diseño y ya está documentado en [project.md](../overview/project.md).
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Documentado en `docs/overview/project.md:30`.
- **Prioridad:** P3
- **Área:** Motor
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** DEV-B: misma semilla, 726 frente a 700 ticks (el ritmo real de los agentes influye). El replay grabado sí verifica (`matches: true`).
- **Problema:** La semilla no basta para reproducir una batalla con contenedores.
- **Solución prevista:** Documentarlo o hacer determinista la entrega de comandos.
- **Condición de cierre:** Decisión documentada o test de determinismo.

<a id="td-039"></a>
## TD-039 — Camino legado `/run` sin consumidor

- **Estado:** CERRADA (DUPLICADA de [TD-074](#td-074)).
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Duplicada de TD-074, que sigue abierta.
- **Prioridad:** P3
- **Área:** Código muerto
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** DEV-B (+ TD-NEW-C2 de DEV-C): `apps/api/src/services/battle-run-http-launcher.ts` (usa `artifact_hash` como imagen y descarta loadout), `apps/api/src/battle-run.ts` (capability de `/system/status`), `/run` de `arena-engine` y las variables `ARENA_ENGINE_URL`, `S9_ENABLE_REAL_BATTLE_RUNS`, `REPLAY_*` del bloque `api` del compose. `server.ts` ya no lo cablea (REVIEW).
- **Problema:** Código y configuración que parecen activos y no lo están.
- **Solución prevista:** Retirarlos (con sus tests) en un cambio propio.
- **Condición de cierre:** Ninguna referencia en código, compose ni docs operativas.

<a id="td-040"></a>
## TD-040 — Contenedores de bots parados sin borrar

- **Estado:** CERRADA
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `docker-proxy.ts:937` (borrado automático); `docker-proxy.test.ts`.
- **Prioridad:** P3
- **Área:** Operación
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** DEV-B: el proxy no expone `DELETE` y los contenedores quedaban parados.
- **Problema:** Acumulación de contenedores.
- **Solución prevista:** `AutoRemove` en el `SandboxSpec` del lanzamiento.
- **Cierre:** Cerrada en la integración: el plan de `createBattleLaunchHost` pide `autoRemove` y `containerAgents` lo traslada; `leftoverBotContainers()` = `[]` tras el E2E A+B (rc=0).

<a id="td-041"></a>
## TD-041 — Altas de miembros por email: oráculo de cuentas y sin consentimiento

- **Estado:** CERRADA (PR #395), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `v1-team-invitations.test.ts:128-208`. El resto que dejó fuera pasa a TD-097.
- **Prioridad:** P2
- **Área:** Seguridad / equipos
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** TD-NEW-C3 (DEV-C) + revisión: `POST /teams/{id}/members` con `email` responde 201 o 400 «Usuario no encontrado» (`apps/api/src/routes/teams.ts`); el alta es inmediata, sin aceptación, y da a ese usuario lectura del código de los bots del equipo (`canReadSource`).
- **Problema:** Enumeración de emails registrados creando un equipo propio; incorporar a terceros sin su consentimiento.
- **Solución prevista:** Invitaciones que el invitado acepta; respuesta indistinguible exista o no la cuenta.
- **Condición de cierre:** Test: misma respuesta para email existente e inexistente; sin acceso hasta aceptar.
- **Cierre:** el alta directa desaparece y se entra aceptando una invitación ([ADR-035](../adr/ADR-035-invitaciones-a-equipos.md)). Pruebas en `apps/api/src/v1-team-invitations.test.ts`: `TD041_NO_ORACLE` compara respuestas, listado y consultas con y sin cuenta, y `TD041_CONSENT`, que nadie entra sin aceptar.
- **Queda fuera:** el registro público sigue diciendo si un correo está en uso, y crear un bot dentro de un equipo (`createBot`) comprueba la membresía sin bloquearla: si coincide con la salida de su dueño, el bot podría quedarse en el equipo.

<a id="td-042"></a>
## TD-042 — Sin borrado de mapas ni versiones, ni cesión de capitanía

- **Estado:** PARCIAL: la capitanía ya se cede desde la web (#395); falta el borrado
- **Auditoría 2027-01-01 (main `9c37f683`):** En parte. Ceder la capitanía y retirar versiones ya funciona. No hay operación para borrar ni archivar bots, mapas, cuentas, torneos o batallas. La ficha sólo hablaba de mapas. Dónde: `apps/api/openapi.yaml` (sin operación DELETE para esos elementos); `apps/api/src/db/migrations.ts:299,305,341,347,352` (las relaciones impiden el borrado). Prioridad P3 → P2: es la limitación de administración más visible y bloquea la limpieza de las pruebas.
- **Prioridad:** P2 (hasta el 2027-01-01, P3)
- **Planificación orientativa:** dificultad grande; versión V1.1; relacionada con [TD-021](#td-021).
- **Área:** Mapas / equipos
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** TD-NEW-C4 (DEV-C).
- **Problema:** se pueden retirar versiones de bot y de mapa y ceder la capitanía, pero no borrar ni archivar nada: ni bots, equipos, mapas, cuentas, torneos o batallas. Un capitán solo no puede dejar un equipo que ya ha competido (antes, TD-090).
- **Solución prevista:** archivar sin perder el historial, desde la web, con vista previa, reautenticación y auditoría.
- **Condición de cierre:** lo archivado no aparece en los listados ni se puede inscribir, se puede recuperar, y las clasificaciones no cambian; un capitán solo puede dejar un equipo con torneos terminados. Con prueba de extremo a extremo.

<a id="td-043"></a>
## TD-043 — El worker recibe el secreto de sesión raíz para verificar tickets

- **Estado:** CERRADA (#389), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `jwt_secret` sólo lo monta la API; `ticket-secret-compose.test.ts:104-132`.
- **Solución aplicada:** `spectate_ticket_secret`, montado sólo en `api` y `tournament-worker`; el worker ya no monta `jwt_secret`. Sin el fichero no arrancan, y `check-secrets.mjs` lo detecta antes ([paso previo](../operations/upgrades.md#seguridad-previa-a-terceros)). Lo exige `apps/api/src/spectate/ticket-secret-compose.test.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sigue ABIERTA: `tournament-worker` monta `jwt_secret` (`infrastructure/docker-compose.yml:381-382`).
- **Prioridad:** P2
- **Área:** Seguridad / espectador
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** D1 (DEV-D) + revisión: `tournament-worker` monta `jwt_secret` (`infrastructure/docker-compose.yml`) aunque sólo verifica tickets de espectador; `SPECTATE_TICKET_SECRET_FILE` existe en `tokens.ts` pero el compose no lo usa.
- **Problema:** Un compromiso del worker permitiría firmar tokens de sesión.
- **Solución prevista:** Secreto dedicado del ticket en API y worker.
- **Condición de cierre:** El worker no monta `jwt_secret`; test de compose.

<a id="td-044"></a>
## TD-044 — `SPECTATE_WS_URL` inservible para el navegador

- **Estado:** CERRADA
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Compose, línea 201 (dirección relativa); `public-api.test.ts`.
- **Prioridad:** P1
- **Área:** Configuración / espectador
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** D2 (DEV-D): el compose no la pasaba y el defecto era `ws://localhost:8081/spectate`.
- **Problema:** El visor en directo no conectaba en el stack.
- **Solución prevista:** Ruta del mismo origen `/ws/spectate`.
- **Cierre:** Cerrada en la integración: compose `SPECTATE_WS_URL: ${SPECTATE_WS_URL:-/ws/spectate}`; `spectateWsBase` acepta la ruta relativa y rechaza `ws://` y `//host` en producción (`public-api.test.ts`); golden path con visor en directo (rc=0).

<a id="td-045"></a>
## TD-045 — E2E de navegador y E2E con Docker fuera de CI

- **Estado:** CERRADA (2026-10-19) — `functional-e2e` corre en todo PR y en `main`, está calibrado en CI real y la protección de rama de `main` impide mergear si falla (ver «Cierre de gobernanza»)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Los cuatro controles obligatorios de `main`, leídos en GitHub; `functional-e2e-gate.test.ts:111-122`.
- **Prioridad:** P1
- **Área:** CI
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** D3 (DEV-D) + DEV-A: `npm run test:browser` (golden incluido) y los E2E con `S9_RUN_REAL_DOCKER_E2E`/`S9_RUN_DOCKER_SANDBOX_E2E` sólo corren a mano; en CI quedan `skipped`.
- **Problema:** Las garantías más fuertes del cierre no protegen `main`.
- **Solución prevista:** Job de CI con Docker (rootless o runner propio) para ambos.
- **Condición de cierre:** Job obligatorio en `ci.yml` con rc real.
- **Avance (Production Readiness Closure 2026-10, DEV-CI):**
  - Job `functional-e2e` en `ci.yml` (reusable `.github/workflows/functional-e2e.yml`) en todo PR y push a `main`, más `workflow_dispatch` como gate manual de release. Dos jobs: `golden` (`npm run test:browser` completo: golden + fases 1-3 + sonda TD-028, con PostgreSQL 16.14 y Redis 7.4.9 fijados, Docker real del runner, Chromium fijado) y `docker-e2e` (los tres E2E de vitest con `S9_RUN_DOCKER_SANDBOX_E2E=1`/`S9_RUN_REAL_DOCKER_E2E=1`).
  - Veredicto independiente `scripts/ci/assert-functional-e2e.mjs`: `skipped`, 0 tests, batalla sin contenedores o bots que no corrieron su código ⇒ rojo. El semáforo lo exige como `obligatorio` (skipped/cancelled/ausente ⇒ ROJO). Tests: `infrastructure/tests/functional-e2e-gate.test.ts`.
  - RUNTIME_VERIFIED en GitHub Actions: PASS en el PR #153; ROJO en las cuatro calibraciones (PR #154 sandbox fuera del pipeline, #155 executor de batalla roto, #156 reproducción de replay sin esperar a READY, #157 `functional-e2e` skipped). En #154 y #156 **sólo** `functional-e2e` detectó la regresión (`unit` en verde).
- **Verificación REVIEW (2026-10-18, integración):** PASS en CI real sobre `6a4c177` (PR #158, run 39141675080: `golden`, `docker-e2e` con 5 ficheros/35 tests y `semaforo` en verde). ROJO en dos calibraciones nuevas sobre la integración: #159 (bypass de `/replays*`) y #160 (el reproductor lee `/replays` del gateway; sólo `functional-e2e` lo detecta, `unit` verde). El primer run de #158 (`84cfb3a`) ya salió rojo por una costura real (`container-battle-e2e.test.ts`). `main` sigue sin protección ni rulesets (API: 404 «Branch not protected», `rulesets: []`).
- **Cierre de gobernanza (2026-10-19):**
  - PR #152 fusionado (`main` = `debdf8a`; CI de `main` sin fallos). PR #158 re-apuntado a `main` y actualizado sin force push (`c7f69b5`, mismo árbol que el revisado `367ca36`).
  - Protección de rama de `main` activa (API `GET /branches/main/protection`): checks obligatorios `semaforo`, `functional-e2e / golden (navegador real + build y batalla reales)` y `functional-e2e / docker-e2e (sandbox real + build → published + batalla A+B)`, los tres de GitHub Actions (`app_id` 15368) y con la rama al día; PR obligatorio (0 aprobaciones: un solo desarrollador); **incluye a los administradores**; force push y borrado bloqueados. Detalle en [ci.md](../development/ci.md#protección-de-rama).
  - Control negativo en GitHub real: PR #161 (desechable, `ReplayPage` sin esperar al READY de Phaser) ⇒ `functional-e2e / golden` y `semaforo` en ROJO con `unit` en verde; el merge se **rechazó** sin privilegios («the base branch policy prohibits the merge») y con `--admin` («2 of 3 required status checks are failing»); `main` no se movió. PR cerrado y rama borrada.
  - PR #158 fusionado por la vía normal (sin `--admin`) con los tres checks obligatorios en verde (run 39172930109): `main` = `59322e2`.
  - CI post-merge de `main` (`59322e2`, run 39173546382): 25 jobs en verde, incluidos los dos `functional-e2e` y `semaforo`; el golden ejecutó batalla real (`agents=container`) y replay por `/api/v1/replays`.

<a id="td-046"></a>
## TD-046 — `absolute_redirect off` falta en la conf del contenedor web

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. La directiva está en las dos configuraciones de la entrada y falta en la del contenedor web. Dónde: `infrastructure/docker/web/nginx.conf`; presente en `infrastructure/gateway/nginx.conf:50,80` y `nginx-behind-proxy.conf:52`. Prioridad P3 → P4: el efecto es casi nulo.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sigue ABIERTA: `absolute_redirect off` está en la conf del gateway (`infrastructure/gateway/nginx.conf:50,80`) pero no en `infrastructure/docker/web/nginx.conf` (`git grep absolute_redirect` no lo encuentra allí).
- **Prioridad:** P4 (hasta el 2027-01-01, P3)
- **Planificación orientativa:** dificultad pequeña; versión V1.1.
- **Área:** Gateway / web
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** D4 (DEV-D): `infrastructure/docker/web/nginx.conf`.
- **Problema:** Posible redirección a `http://` detrás de TLS en rutas del web.
- **Solución prevista:** Añadirlo con test de la conf real.
- **Condición de cierre:** E2E sin `redirect-to-http`.

<a id="td-047"></a>
## TD-047 — Batallas y estadísticas exponen participantes de bots privados

- **Estado:** CERRADA (PR #178)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `uxd-battle-access.test.ts:213-254`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Una sola política de lectura para lista, detalle, stats, auditoría y ticket (`apps/api/src/battle-access.ts`, commit `0ed915e`); el anónimo no ve batallas con bots privados; la CPU deja de ser pública. Tests `apps/api/src/uxd-battle-access.test.ts` y `tests/browser/specs/review-h3-perimeter.spec.ts`. incluida en el commit de producción RC5.5 (`a1a6c4e` es descendiente de su merge).
- **Prioridad:** P1
- **Área:** Seguridad / batallas
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** Revisión REVIEW (preexistente): `GET /battles`, `GET /battles/{id}` y `GET /battles/{id}/stats` (x-min-role visitor) devuelven `botId`, versión, `cpuMs` y stats de bots `private` a cualquiera, anónimos incluidos (`apps/api/src/routes/battles.ts`).
- **Problema:** Se filtran metadatos y rendimiento de bots privados.
- **Solución prevista:** Definir la política (batallas de práctica privadas o participantes anonimizados) y aplicarla en lista, detalle, stats y replays.
- **Condición de cierre:** Matriz de seguridad con anónimo y ajeno en rojo bajo la mutación.

<a id="td-048"></a>
## TD-048 — `NODE_ENV` no se fija en las imágenes

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. Ninguna imagen de servicio ni el compose fijan `NODE_ENV`. Además de la comprobación de la dirección del directo, están inactivas la que prohíbe el bot de pruebas en producción y la identidad del entorno, que en «Estado del sistema» sale como no declarada. Dónde: `apps/api/src/routes/battles.ts:119,126`; `apps/tournament-worker/src/testing/stub-agents.ts:14`; `apps/api/src/routes/system.ts:104`; `apps/web/src/pages/SystemPage.tsx:179`. Prioridad P2 → P3: las protecciones inactivas están cubiertas por otra vía.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Sigue ABIERTA: `git grep -n NODE_ENV -- infrastructure/docker infrastructure/docker-compose.yml` no encuentra ningún valor fijado.
- **Prioridad:** P3 (hasta el 2027-01-01, P2)
- **Planificación orientativa:** dificultad pequeña; versión V1.2.
- **Área:** Configuración
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** Revisión REVIEW: ningún Dockerfile ni el compose fijan `NODE_ENV`; el único guard que lo usa (rechazo de `ws://` en `spectateWsBase`) nunca se activa en el stack.
- **Problema:** Un guard de seguridad inactivo en producción (mitigado: el compose pasa `/ws/spectate`).
- **Solución prevista:** Fijar `NODE_ENV=production` en las imágenes tras revisar su efecto en Express, o quitar la dependencia del guard.
- **Condición de cierre:** Guard activo en el stack con test de compose.

<a id="td-049"></a>
## TD-049 — Fallbacks silenciosos menores

- **Estado:** PARCIAL: los loadouts ya muestran el error. Quedan `apps/web/src/api.ts` y las rutas `maps.ts` y `battles.ts` de la API.
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí, y en más sitios de los registrados. Muchas rutas convierten cualquier error de la base de datos en «no encontrado» y una, en «no perteneces a ese equipo». Dónde: `apps/web/src/api.ts:172-176`; `apps/api/src/routes/maps.ts:244`; `battles.ts:288,298`; `bots.ts:319,730`; `standings.ts:52`; nueve casos en `tournaments.ts` (442, 476, 648, 966, 1214, 1259, 1275, 1322 y 1374); `battle-access.ts:82`; `replay-access.ts:78,154,199,223`; `services/bots.ts:77`; `services/battle-participants.ts:57,69`.
- **Prioridad:** P3
- **Planificación orientativa:** dificultad media; versión V1.1. Enfoque: un único ayudante que sólo convierta en 404 el identificador mal formado.
- **Área:** Web / API
- **Detectado:** 2026-10-18, cierre funcional (REVIEW)
- **Evidencia:** Revisión REVIEW: `apps/web/src/api.ts` devuelve `undefined` ante un 200 JSON ilegible; `BotDetailPage.tsx` convierte el fallo de `/loadouts` en «sin loadouts»; `maps.ts` (`getVersionRow`) y `battles.ts` convierten un error de BD en 404; `API_TIMEOUT_MS` (15 s) aborta también subidas grandes; `getBotVersionArtifact` muestra hash/firma de bots públicos con código privado.
- **Problema:** Errores reales presentados como estados normales.
- **Solución prevista:** Propagar el error con los componentes comunes y separar 404 de 5xx.
- **Condición de cierre:** Tests con fallo inyectado por cada caso.

<a id="td-051"></a>
## TD-051 — El proxy de Docker no limitaba imagen, contenedor ni cliente

- **Estado:** CERRADA (PR #164, RC2)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `docker-proxy.test.ts:57-100` y `docker-proxy-docker.test.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** incluida en el commit de producción RC5.5 (`a1a6c4e` es descendiente de su merge).
- **Prioridad:** P0
- **Área:** Seguridad / bots
- **Detectado:** 2026-10-20, RC1 (OPS-C, controles N20–N23; REVIEW)
- **Evidencia:** RC1: `create` con el digest de la imagen del gateway = 201; `start`/`stop`/`inspect` de un contenedor ajeno = 2xx (podía parar `postgres`); `gateway` y `backup` alcanzaban el proxy.
- **Problema:** Quien alcanzaba el proxy podía lanzar cualquier imagen fijada por digest y operar cualquier contenedor del host.
- **Solución prevista:** Control de cliente por IP de origen, allowlist de imágenes de `runtimes/DIGESTS.lock`, propiedad por labels impuestas y default deny.
- **Condición de cierre:** N20–N23 dan 403 con la víctima intacta, con pruebas capaces de ponerse rojas.
- **Cierre (RC2):**
  - Código: `apps/bot-manager/src/docker-proxy.ts` (cliente en la conexión, imagen = 3.ª columna exacta del lock, labels `s9.managed`/`s9.proxy.instance` impuestas y exigidas tras inspect previo, Id de 64 hex, límites obligatorios) y `docker-proxy-config.ts` (bind obligatorio, nunca comodín/`docker0`/`host-gateway`; exclusión de la IP de bind y de las direcciones locales del host). Ver [docker-proxy.md](../operations/docker-proxy.md#política-rc2).
  - Pruebas: en proceso (`docker-proxy.test.ts`, `cpu-ms.test.ts`) y contra Docker real (`docker-proxy-docker.test.ts`, en el job `docker-e2e` con 0 skipped).
  - CI real: el job `container-proxy-e2e` (stack Compose real) da 403 a imagen ajena, base del lock, digest fuera del lock, labels `s9.*` forjadas, y a stop/start/inspect/stats de `postgres` y stop del `gateway`, con `postgres` intacto. Calibración: allowlist desactivada y propiedad desactivada ⇒ ROJO.

<a id="td-052"></a>
## TD-052 — No había E2E contenedor → proxy

- **Estado:** CERRADA (RC2): `functional-e2e / container-proxy-e2e` es check obligatorio de `main`
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `container-proxy-e2e` es obligatorio y está en verde; controles R11 a R15.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Vigente: `functional-e2e / container-proxy-e2e` es check obligatorio de `main` (protección de rama verificada con `gh api` el 2026-11-02).
- **Prioridad:** P0
- **Área:** CI
- **Detectado:** 2026-10-20, RC1 (REVIEW, P0-3)
- **Evidencia:** RC1: la CI ejecutaba los servicios como procesos del host (`tests/browser/run.sh` con el proxy en `127.0.0.1`); en el stack real los consumidores daban ENETUNREACH. Las piezas pasaban en verde por separado y fallaban juntas.
- **Problema:** El camino que falló en producción no estaba cubierto por ningún gate.
- **Solución prevista:** Job con el Compose real (perfil `production`, imágenes del propio commit), proxy como proceso del host en la IP de la red dedicada y firewall aplicado.
- **Condición de cierre:** Job obligatorio en la protección de `main`, con veredicto independiente (skipped, 0 sondas o sin batalla `finished` ⇒ rojo).
- **Cierre (RC2):** job `container-proxy-e2e` en `.github/workflows/functional-e2e.yml` (`tests/container-proxy-e2e/run.sh`, veredicto `scripts/ci/assert-container-proxy-e2e.mjs`). Calibrado con cuatro mutaciones (worker sin `bot-control`, gateway en `bot-control`, allowlist de imágenes desactivada, propiedad desactivada), todas ROJO. Añadido a los checks obligatorios de `main` y calibrado con un PR de control negativo (detalle en [ci.md](../development/ci.md#protección-de-rama)). En el camino destapó [TD-061](#td-061).

<a id="td-053"></a>
## TD-053 — Sin firewall de host en 2375, y redes internas alcanzan sshd del host

- **Estado:** CERRADA (PR #164, RC2); aplicación en el host a cargo del operador
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `infrastructure/firewall/s9-firewall.sh` y su prueba en `tests/container-proxy-e2e/run.sh:460,517`. Que esté aplicado sólo se ve en el servidor. Comprobada en parte desde el código.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** El código está en el commit de producción; que el firewall esté aplicado en el host no se puede comprobar desde el repositorio.
- **Prioridad:** P1
- **Área:** Seguridad / operación
- **Detectado:** 2026-10-20, RC1 (OPS-C, REVIEW P1-1)
- **Evidencia:** RC1: `gateway` y `backup` (red `public`, con ruta por defecto al host) alcanzaban el puerto del proxy; contenedores de redes internas alcanzaban el sshd del host por la IP de su bridge.
- **Problema:** Una IP propiedad del host es alcanzable desde cualquier contenedor con ruta por defecto, aunque no comparta red.
- **Solución prevista:** Reglas idempotentes en caliente (sin recargar nftables ni tocar las cadenas de Docker): 2375 sólo desde `s9-botctl0` + `10.89.250.0/24` hacia `10.89.250.1`; DROP de 22 desde los bridges de Docker.
- **Condición de cierre:** gateway → 2375 timeout; bridge → 22 timeout; servicios de Docker sanos tras aplicarlas.
- **Cierre (RC2):** `infrastructure/firewall/s9-firewall.sh` (`apply|check|remove`), unidades `s9-firewall.service` y `s9-firewall-reassert.timer`, [firewall.md](../operations/firewall.md). Probado en netns aislado (`infrastructure/firewall/tests/netns-harness.sh`, con siete mutaciones ROJO) y aplicado con sudo en el runner del job `container-proxy-e2e`: con firewall, `gateway` y el equivalente de `backup` dan TIMEOUT y los consumidores siguen llegando (201). Aplicarlo en producción es un paso del gate de despliegue.

<a id="td-054"></a>
## TD-054 — `backup.sh` sin modo sin retención

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. Cada copia, también la manual desde la web y la previa a una restauración, termina borrando copias antiguas. Con la regla de una copia por día, una copia posterior del mismo día hace desaparecer la anterior. Dónde: `infrastructure/backup/backup.sh:910`; `:360-362` (fecha del último éxito); `infrastructure/backup/admin-executor.sh:388-397`.
- **Prioridad:** P2
- **Planificación orientativa:** dificultad media; versión V1.2. Enfoque: marcar las copias manuales y previas.
- **Área:** Operación / backup
- **Detectado:** 2026-10-20, RC1 (REVIEW, P2-3)
- **Evidencia:** `infrastructure/backup/backup.sh:771`: toda ejecución termina en `restic forget … --prune`; no hay `--no-retention` ni variable equivalente (RC2: verificado en el código).
- **Problema:** Una copia pre-despliegue manual aplica la retención del nocturno y pisa sus métricas (`last_success`).
- **Solución prevista:** Modo `--no-retention` / `S9_BACKUP_SKIP_RETENTION=1` con su propio `RESTIC_HOSTNAME`.
- **Condición de cierre:** Test que demuestra que en ese modo no se invoca `forget` ni `prune` y que `last_success` del nocturno no cambia.

<a id="td-055"></a>
## TD-055 — `deploy-contract.json` desfasado

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. Declara etiquetas de octubre, un riesgo «vivo» que ya no lo es y no declara el streamer: el perfil `production` tiene once servicios y, con la emisión en marcha (perfil `streaming`), son doce. Dónde: `infrastructure/deploy-contract.json` (`entorno`, `overrides_de_version`, `imagenes_esperadas`). Prioridad P2 → P3: es una herramienta interna; el escáner de versiones en marcha ya cubre el riesgo principal.
- **Prioridad:** P3 (hasta el 2027-01-01, P2)
- **Planificación orientativa:** dificultad media; versión V1.2.
- **Área:** Operación / despliegue
- **Detectado:** 2026-10-20, RC1 (REVIEW, P2-1)
- **Evidencia:** `infrastructure/deploy-contract.json:22-25`: `TAG=4d469dc`, `BACKUP_TAG=ad0a42b`, `TOURNAMENT_WORKER_TAG=82c74a8` (RC2: sin cambios).
- **Problema:** El contrato de despliegue no describe el candidato que se quiere desplegar.
- **Solución prevista:** Actualizarlo al commit del RC y al prefijo de imagen de GHCR, y retirar `TOURNAMENT_WORKER_TAG`.
- **Condición de cierre:** `deploy-contract-gate` renderiza exactamente las imágenes del manifiesto del RC.

<a id="td-056"></a>
## TD-056 — `Documentation=` de la unidad del proxy roto

- **Estado:** CERRADA (PR #164, RC2)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `s9-docker-proxy.service:30`; `docker-proxy-env.test.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** incluida en el commit de producción RC5.5 (`a1a6c4e` es descendiente de su merge).
- **Prioridad:** P3
- **Área:** Operación
- **Detectado:** 2026-10-20, RC1 (REVIEW, P2-2)
- **Evidencia:** La unidad instalada apunta a `docs/ops/docker-proxy.md`, que no existe en el árbol de `main` (el runbook está en `docs/operations/`).
- **Cierre (RC2):** `infrastructure/systemd/s9-docker-proxy.service` apunta a `docs/operations/docker-proxy.md`; `infrastructure/tests/docker-proxy-env.test.ts` comprueba que la ruta existe en el árbol. Se corrige en el host al reinstalar la unidad (`install-docker-proxy.sh install`).

<a id="td-057"></a>
## TD-057 — Árbol de despliegue con `.git` y ficheros versionados propiedad de root

- **Estado:** CERRADA (2026-12-31)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Sólo se mide en el servidor; última medición, 2026-12-31. No se puede comprobar desde el código.
- **Cierre:** tras el despliegue de `13ea6c57`, hecho con el usuario de despliegue, el preflight instalado da VERDE (rc 0) y no hay ficheros de otro usuario en el árbol, salvo los secretos, que son del usuario de los contenedores.
- **Actualización 2026-12-31:** medido el 2026-12-30: `.git` y los ficheros versionados son ya del usuario de despliegue. **Falta** ejecutar el preflight instalado después de ese cambio de dueño y que salga VERDE (rc 0): se hará en el próximo despliegue. Orden: `sudo /usr/local/sbin/s9-docker-proxy-preflight preflight; echo "rc=$?"`.
- **Prioridad:** P2
- **Área:** Operación
- **Detectado:** 2026-10-20, RC1 (REVIEW)
- **Evidencia:** RC2 (lectura, 2026-10-21): en el árbol de despliegue del host `.git` es `root:root` y ~640 ficheros son de root, mientras que el procedimiento opera como el usuario de despliegue.
- **Problema:** Un `git` hecho como root rompe el procedimiento normal (permisos), y obliga a usar root para actualizar.
- **Relación con [TD-062](#td-062) (reescrito 2026-10-21):**
  - Antes, el chown del árbol reabría TD-062, porque el proxy ejecutaba código del árbol.
  - Con el proxy instalado fuera del árbol, **el árbol de despliegue deja de ser autoridad del proxy**, y eso ya no ocurre. Queda una condición: que lo vigile el preflight **instalado** (`/usr/local/sbin/s9-docker-proxy-preflight`, de root), que falla si la unidad, el entorno o el proceso vuelven a apuntar a `/opt`.
  - **Nunca** se usa para esto el `install-docker-proxy.sh` del árbol. Tras el chown sería del usuario de despliegue y podría imprimir VERDE a voluntad (REVIEW #167, B1). Además, ese script se niega a dar veredicto con rc 2 cuando no es sólo de root.
  - El instalador sale de un clon de root fijado al SHA revisado ([upgrades.md](../operations/upgrades.md#td-062)), no del árbol.
  - Ya no hay lista de excepciones: dentro del árbol no queda nada que deba seguir siendo de root por el proxy.
  - La evidencia del cambio está en `infrastructure/tests/docker-proxy-privilege.test.ts` y en la regla R11 de `container-proxy-e2e`.
  - Las mutaciones `env-allowlist-in-tree`, `unit-npx-tsx` y `unit-workdir-opt` ⇒ ROJO.
- **Solución prevista:**
  - **Orden:** primero migrar el proxy ([upgrades.md](../operations/upgrades.md#td-062)) y obtener VERDE con el preflight **instalado** (`/usr/local/sbin/s9-docker-proxy-preflight preflight`) en el host. **No antes.**
  - Después, `chown -R` **del árbol de despliegue** (y sólo de él) al usuario de despliegue.
  - Por último, `/usr/local/sbin/s9-docker-proxy-preflight preflight` otra vez: debe seguir VERDE, porque nada de lo que el proxy ejecuta o lee, ni el propio preflight, vive en el árbol.
  - **No ejecutado** en este cambio.
- **Condición de cierre:** 0 ficheros de root en el árbol, procedimiento de actualización sin root y el preflight **instalado** VERDE después del chown.

<a id="td-058"></a>
## TD-058 — Restos de un smoke manual en producción

- **Estado:** CERRADA (2026-12-31, medido en producción): sólo hay contenedores del compose.
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Sólo se mide en el servidor; última medición, 2026-12-31. No se puede comprobar desde el código.
- **Prioridad:** P3
- **Área:** Operación
- **Detectado:** 2026-10-20, RC1 (REVIEW)
- **Evidencia:** RC2 (lectura, 2026-10-21): seis contenedores `bot-bot_smoke*` en `exited (0)` desde julio y un `s9-localreg` (`registry:2`) en `exited (255)`, creados por `scripts/e2e-real-battle-smoke.ts` y `bots/s9-smoke-bot/build.sh --local`; ninguno pertenece al Compose. No los cubre [TD-040](#td-040) (`AutoRemove` del lanzamiento normal).
- **Problema:** Inventario sucio; tras RC2 el proxy ya no puede operarlos (no llevan las labels `s9.*`).
- **Solución prevista:** Guardar sus logs como evidencia y borrarlos; decidir sobre el volumen anónimo del registro local.
- **Condición de cierre:** El inventario del host no contiene contenedores fuera del Compose sin justificar.

<a id="td-059"></a>
## TD-059 — `/healthz` de la API no detecta un esquema por detrás del código

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. La señal de salud responde siempre lo mismo y el arranque no comprueba las migraciones. La web sí avisa al administrador. Dónde: `apps/api/src/server.ts:41`; aviso en `apps/api/src/services/platform-checks.ts:318-325`.
- **Prioridad:** P2
- **Planificación orientativa:** dificultad pequeña; versión V1.2. Enfoque: no incluirlo en la señal que provoca reinicios.
- **Área:** Operación / API
- **Detectado:** 2026-10-20, RC1 (REVIEW, B6)
- **Evidencia:** `apps/api/src/server.ts:28`: `/healthz` responde `{status:"ok"}` sin consultar el nivel de migraciones. Distinto de [TD-020](#td-020) (healthcheck a través del gateway e identidad de build).
- **Problema:** Una API nueva sobre una BD sin migrar se declara sana.
- **Solución prevista:** Comprobación del nivel de migración en el arranque o en readiness.
- **Condición de cierre:** Test con una BD un nivel por detrás ⇒ `/healthz` (o readiness) en rojo.

<a id="td-060"></a>
## TD-060 — `.env` legible por todos y `secrets/` en 0755 en el host

- **Estado:** CERRADA (#389; aplicado en el host el 2026-12-31)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `packages/readiness/probes-permissions.test.ts` y R12. Los permisos reales sólo se ven en el servidor. Comprobada en parte desde el código.
- **Solución aplicada:** `init-secrets.sh` deja la carpeta en 0700 y la comprobación `security.host_permissions` de `readiness` falla con permisos más laxos en `.env`, carpeta o secretos. Se acepta 0640 en el `.env`. El stack arranca con la carpeta cerrada (R12 de `container-proxy-e2e`).
- **Prioridad:** P2
- **Área:** Seguridad / operación
- **Detectado:** 2026-10-20, RC1 (REVIEW)
- **Evidencia:** RC2 (lectura, 2026-10-21): `infrastructure/.env` en 0644 y `infrastructure/secrets/` en 0755 en el host de producción.
- **Problema:** Cualquier usuario local lee la configuración (con topología) y lista los secretos.
- **Solución prevista:** `.env` 0600 y `secrets/` 0700 del usuario de despliegue, comprobados por readiness.
- **Condición de cierre:** Readiness falla con permisos más laxos (mutación ROJO).

<a id="td-061"></a>
## TD-061 — El perfil seccomp de los bots rompía la resolución de nombres

- **Estado:** CERRADA (PR #164, RC2)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `seccomp-bot.json:109`; `seccomp-bot-dns.test.ts`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** El seccomp incluye `sendmmsg` (`apps/bot-manager/security/seccomp-bot.json:109`). incluida en el commit de producción RC5.5 (`a1a6c4e` es descendiente de su merge).
- **Prioridad:** P0
- **Área:** Bots / sandbox
- **Detectado:** 2026-10-21, RC2 (DEV-CI, run de GitHub 39606703262)
- **Evidencia:** `apps/bot-manager/security/seccomp-bot.json` no permitía `sendmmsg`; glibc lo usa en `getaddrinfo` (A y AAAA en paralelo) y fallaba con `EAI_AGAIN`. En el Compose real los workers se anuncian por nombre (`bot-build-worker`, `tournament-worker`), el bootstrap del bot salía con código 3 y no se publicaba ningún build ni corría ninguna batalla. Oculto en golden y vitest porque anuncian una IP.
- **Cierre (RC2):** `sendmmsg` añadido al perfil (está en el perfil por defecto de Docker; `defaultAction` sigue en ERRNO). Test `apps/bot-manager/tests/seccomp-bot-dns.test.ts` (estático + Docker real python/node por nombre, en `docker-e2e` con 0 skipped); mutación sin `sendmmsg` ⇒ `EAI_AGAIN` ROJO.

<a id="td-062"></a>
## TD-062 — El proxy ejecuta código de un árbol que no es sólo de root

- **Estado:** CERRADA en `main` (PR #167); migración de producción a cargo del operador
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Unidad del proxy, línea 73; `docker-proxy-privilege.test.ts` y R11. La migración sólo se ve en el servidor. Comprobada en parte desde el código.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** Fusionada el 2026-10-21 (PR #167, descendiente incluido en el commit de producción). La migración de la unidad instalada en el host no se puede comprobar desde el repositorio.
- **Prioridad:** P1
- **Área:** Seguridad / operación
- **Detectado:** 2026-10-21, RC2 (DEV-SECOPS; REVIEW)
- **Evidencia:** la unidad instalada en producción (RC1/RC2, lectura del 2026-10-21) corre con `User=s9proxy` en el grupo `docker` (= root en el host), `WorkingDirectory=` en el árbol de despliegue y `ExecStart=/usr/bin/npx tsx apps/bot-manager/src/docker-proxy-main.ts`. El proceso real es `node --require <árbol>/node_modules/tsx/dist/preflight.cjs --import <árbol>/node_modules/tsx/dist/loader.mjs …`. En ese árbol, la raíz, `apps/bot-manager/src/`, `node_modules/` (tsx, esbuild), `node_modules/.bin/`, `package.json`, `tsconfig.json` y `runtimes/DIGESTS.lock` son del usuario de despliegue; `docker-proxy.ts` y `container-runner.ts` son de root, pero su directorio padre no. **TD-062 está abierta HOY, no sólo «tras el chown de TD-057»:** el usuario de despliegue puede reescribir la allowlist, sustituir el intérprete/loader o renombrar el código, y lo que ejecute el proxy corre con acceso al socket de Docker. `ReadOnlyPaths` sólo impide que escriba el propio proxy, no que otro cambie lo que ejecuta.
- **Problema:** Escalada del usuario de despliegue a root a través del proxy.
- **Regla:** «el llamador puede pedir una operación; no puede modificar la autoridad que la aplica». Todo lo que el proxy EJECUTA o LEE como política es de root y no lo escribe nadie más, con todos sus directorios padre hasta `/`.
- **Cierre (código):**
  - **Artefacto instalado:** `infrastructure/scripts/build-docker-proxy-bundle.mjs` genera un bundle ESM autocontenido. Comprueba con el metafile de esbuild que todas las entradas vienen de `apps/bot-manager/src/` y que sólo importa `node:*`. Es determinista: el mismo `--commit` da el mismo sha256 con cualquier cwd y en cualquier máquina (`absWorkingDir`; regresión real en la CI, corregida y probada).
  - **Ancla de confianza (REVIEW #167, B1):**
    - el instalador se ejecuta desde un **clon de root fijado al SHA revisado**, y el bundle se construye en ese clon (`npm ci --ignore-scripts`, `--commit <SHA>`);
    - `install`, `preflight` y `validate` comprueban su propia procedencia y la de lo que instalan, y se niegan con rc 2 si no son sólo de root;
    - `install` instala el preflight en `/usr/local/sbin/s9-docker-proxy-preflight` (root 0755), y `validate`, `preflight`, `restore` y TD-057 usan **sólo** esa copia.
  - **Instalación:**
    - copia el bundle a `/usr/local/lib/s9-docker-proxy/docker-proxy.mjs` (dir 0755, ficheros 0644, root:root): primero a un temporal de root, cuyo sha256 tiene que ser `S9PX_EXPECT_SHA256`, y registra ese sha256 junto al bundle;
    - `S9PX_EXPECT_SHA256` es **obligatorio**: es el sha256 que publica la CI de `main` para el SHA, una medida independiente. Sólo tiene valor porque lo compara una copia de root: ejecutado desde una copia escribible por otro, el mismo script podría saltárselo (por eso el ancla es la procedencia, no la variable).
  - **Migración transaccional (B2):**
    - `install` hace copia de seguridad de la unidad, los drop-ins y el `.env` (root 0700);
    - con `S9PX_MIGRATE_ENV=1` cambia **sólo** la línea de la allowlist, y sólo cuando la copia de root ya está instalada, así que no hay ventana;
    - si `preflight --static` sale ROJO tras escribir la unidad, restaura todo;
    - `restore <copia>` deshace un install.
  - **Allowlist:** se copia a `/etc/s9-docker-proxy/DIGESTS.lock` (root:root 0644) tras validar su formato.
  - **Unidad:** ejecuta `/usr/bin/node --no-addons <bundle>`, sin `npx`/`tsx` y sin `WorkingDirectory`; el árbol queda inaccesible (`InaccessiblePaths=-/opt/s9-ai-arena`) y el endurecimiento S6 baja la exposición de `systemd-analyze security` de 6.5 a 1.5.
  - **Entorno:** `DOCKER_PROXY_IMAGE_ALLOWLIST` pasa a ser obligatoria y explícita. En el bundle no se deduce del árbol (exit 78), y `check-env` rechaza `NODE_*`/`LD_*` y el opt-in de tests.
  - **`preflight [--static]`** (también dentro de `validate`) falla:
    - si cualquier ruta ejecutada o leída como política, o un padre suyo hasta `/`, no es de root, es escribible por grupo u otros o tiene ACL;
    - si la unidad (fichero y lo que systemd tiene cargado) invoca otra cosa, apunta al árbol, fija `DOCKER_PROXY_INSECURE_BIND_FOR_TESTS` o `S9PX_*`, o tiene drop-ins (también los globales `service.d` de `/etc` y `/run` y un fragmento en `/run`, visibles incluso con `--static`);
    - si el proceso en marcha no es `node` + el bundle, o ve el árbol;
    - si el entorno apunta la allowlist fuera de la copia de root.
  - **Firewall:** las unidades se comprueban con la misma regla (sólo `/usr/local/sbin/s9-firewall`).
- **Pruebas:**
  - `infrastructure/tests/docker-proxy-privilege.test.ts` (job `unit`):
    - el bundle copiado fuera del repo arranca, y el build es determinista con otro cwd;
    - install y preflight sobre un árbol de pruebas con propietarios reales (userns con subuids o `sudo -n`), con el instalador ejecutado desde una copia de root;
    - 26 mutaciones de fixture en ROJO por su motivo;
    - B1: se niega desde una copia de no root, y `S9PX_EXPECT_SHA256` es obligatorio y se comprueba;
    - B2: migración de una sola línea con copia de seguridad, restauración tras un `--static` en ROJO y `restore`;
    - EACCES real para un usuario no root.
  - `container-proxy-e2e` (R11, check obligatorio):
    - copia de root del commit, bundle construido por root desde otro cwd e igual al del usuario;
    - el instalador real como unidad systemd real, y el preflight **instalado**;
    - el instalador del checkout se niega (rc 2);
    - proceso efectivo, EACCES para `s9cpx-arena` y `s9proxy` (también sobre el preflight instalado);
    - 7 mutaciones de root ROJO → revertidas → VERDE.
  - `docker-e2e` y `golden` ejecutan el bundle.
- **Condición de cierre (cumplida en código):** el instalador y el preflight rechazan un `WorkingDirectory`/`ExecStart` o una política escribible por un usuario no root (calibrado con mutaciones). **Queda:** migrar producción (operador, [upgrades.md](../operations/upgrades.md#td-062)) y que `preflight` dé VERDE allí.
- **Riesgo residual (declarado):**
  - se confía en GitHub y en el SHA revisado. El clon de root se obtiene por HTTPS y se fija por commit; las dependencias del build salen del lock de ese SHA (integridad sha512), sin ejecutar sus scripts;
  - la autocomprobación de procedencia protege del error del operador, no de una copia ya reescrita: lo que protege de eso es el procedimiento (clon de root, preflight instalado);
  - `s9-firewall.sh install` debe ejecutarse también desde el clon de root ([firewall.md](../operations/firewall.md)). No tiene autocomprobación propia; el preflight vigila lo que instala;
  - el preflight no audita las bibliotecas dinámicas de `node` (`/usr/lib`, paquetes de la distribución).

<a id="td-063"></a>
## TD-063 — Otros servicios del host escuchan en todas las interfaces

- **Estado:** ABIERTA. Sondeado el 2027-01-01 desde la red de un bot en plena batalla: no alcanza SSH, el proxy de Docker, la base de datos, la cola, la API ni la web. Del servidor sólo le responde la resolución de nombres local (LLMNR). Falta apagarla.
- **Auditoría 2027-01-01 (main `9c37f683`):** En parte. Según el sondeo del 1 de enero, desde la red de un bot sólo responde la resolución de nombres local. El cortafuegos cubre el proxy de Docker y el acceso remoto, no ese puerto. Dónde: `infrastructure/firewall/s9-firewall.sh:52-53,128-133`; el resto está en el servidor.
- **Prioridad:** P2 (hasta el 2027-01-01, P3). La red de los bots ejecuta código ajeno: lo que no se necesita debe estar cerrado de partida, no sólo lo que se conoce.
- **Planificación orientativa:** dificultad pequeña; versión V1.2; relacionada con [TD-033](#td-033) (misma obra).
- **Área:** Seguridad / red
- **Detectado:** 2026-10-21, RC2 (DEV-SECOPS)
- **Evidencia:** Lectura del host: hay escuchas en `0.0.0.0` además de sshd (proxy de usuario de Docker, LLMNR). El firewall de RC2 sólo cubre 2375 y 22. Medido después: ver el estado.
- **Problema:** Superficie del host alcanzable desde contenedores con ruta por defecto.
- **Solución prevista:** Denegar por defecto en el cortafuegos todo lo que llegue desde la red de los bots al servidor, salvo lo imprescindible, y apagar la resolución de nombres local.
- **Condición de cierre:** Un puerto abierto a propósito en el servidor no se alcanza desde la red de los bots; desde cada red sólo responden los puertos justificados.

<a id="td-064"></a>
## TD-064 — `init-secrets.sh` seguía enlaces simbólicos al endurecer los secretos

- **Estado:** CERRADA (PR #169, `main` `32954415`). Registro rescatado del PR #168 para que las referencias a «TD-064» del código y de los tests tengan su entrada.
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `init-secrets-nofollow.test.ts`.
- **Prioridad:** P1
- **Área:** Seguridad / operación
- **Detectado:** 2026-10-22, RC3
- **Evidencia (versión anterior del script):**
  - `harden()` hacía `chown` y `chmod` sin `-h`, de modo que actuaban sobre el destino de un enlace simbólico.
  - Las comprobaciones `-s` y las escrituras con `>` y `openssl -out` seguían también el enlace.
  - El script lo ejecuta root, y el directorio de secretos pertenecía a un usuario sin privilegios.
- **Problema:** un enlace plantado en ese directorio acababa en un cambio de dueño o modo, o en una escritura, sobre un fichero ajeno al directorio.
- **Cierre:** `infrastructure/scripts/init-secrets.sh` fija el directorio con `cd -P`, mira cada nombre con `lstat` (sólo acepta inexistente, regular con un único enlace duro o un enlace admitido), escribe en un temporal nuevo (`mktemp`) que instala con `mv -T`, y usa `chown -h` sólo sobre regulares. Con root se niega a escribir en un directorio que no sea suyo (rc 3) salvo `S9_SECRETS_ADOPT=1`.
- **Cobertura:** `infrastructure/tests/init-secrets-nofollow.test.ts` y los mutantes de `infrastructure/tests/init-secrets-mutations.sh`.
- **Operación:** ejecutar siempre el script desde un fichero, nunca por la entrada estándar: calcula su directorio a partir de su propia ruta (o de `S9_SECRETS_DIR`).
- **Ajuste posterior (#367):** un secreto ya seguro (regular, 0400 y del usuario del runtime) no se toca, y `tls/` sólo se crea cuando hace falta.

<a id="td-065"></a>
## TD-065 — `status=finished` no garantiza que existan los stats de la batalla

- **Estado:** CERRADA (PR #178)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `battles.ts:855-862`; `uxd-battle-access.test.ts:338-342`.
- **Auditoría 2026-11-02 (main `e3bf2fa`):** `GET /battles/{id}/stats` devuelve `status: ready|pending|unavailable` y `Cache-Control: no-store` (`apps/api/src/routes/battles.ts:795-815`); lo cubre `apps/api/src/uxd-battle-access.test.ts:329-335` (el test del golden espera de todos modos).
- **Prioridad:** P3
- **Área:** API / contrato de batallas
- **Detectado:** 2026-10-26, golden de la ventana RC4 en producción
- **Evidencia:**
  - `battle-runner.ts` cierra la batalla (`status='finished'`) en una transacción. `battle_stats` la escribe después el trabajo de stats (H3, issue #7).
  - En producción, `GET /battles/:id/stats` devolvió `perBot` vacío justo tras `finished`; las filas aparecieron unos 1,4 s después, con los valores correctos.
  - En CI no se manifiesta porque la escritura llega antes.
- **Problema:** Un cliente que lea los stats en cuanto ve `finished` puede recibir `perBot: {}` sin ninguna señal de «aún no disponibles».
- **Mitigación:** `tests/browser/specs/golden-path.spec.ts` espera con `expect.poll` acotado hasta que existan las entradas de los dos participantes; si no aparecen en el plazo, falla.
- **Solución prevista:** Que la API indique si los stats están pendientes (por ejemplo, un campo de estado o 202 mientras no existan), o materializarlos en la misma transacción de cierre.
- **Condición de cierre:** Tras `finished`, la API nunca devuelve stats vacíos sin indicar que están pendientes; con un test que se ponga ROJO si vuelve a ocurrir.

## Documentación relacionada

- [current-status.md](current-status.md): estado actual.
- [known-issues.md](known-issues.md): síntomas visibles para el usuario o el operador.
- [pending-features.md](pending-features.md): funciones pendientes.
- [AUDIT-DELTA-2026-10.md](../audits/2026-10-15/AUDIT-DELTA-2026-10.md): hallazgos de la auditoría frente al estado actual.
- [docs/technical/security.md](../technical/security.md): modelo de seguridad.
- [docs/technical/battles.md](../technical/battles.md): ciclo de batalla.

## Verificación

> Tabla de la auditoría del 2026-10-15, conservada como historia: varias filas ya no son ciertas. El estado vigente es el de cada ficha.

| Afirmación | Estado | Fuente |
|---|---|---|
| Build sin `agentResolver` | CODE_VERIFIED | `apps/bot-manager/src/build-worker-main.ts:31`; `pipeline.ts:172` |
| Stub HunterBot en el worker | CODE_VERIFIED | `apps/tournament-worker/src/engine-executor.ts:51`; `main.ts:80` |
| `UPDATE running` sin condición | CODE_VERIFIED | `apps/tournament-worker/src/battle-runner.ts:142` |
| `POST /battles` siempre encola | CODE_VERIFIED | `apps/api/src/routes/battles.ts:441` |
| 400 `rulesetId desconocido` | CODE_VERIFIED | `battles.ts:400-401`; `BattleNewPage.tsx:17-21`; `seeds/dev.ts:37` |
| Participantes sin comprobación de propiedad | CODE_VERIFIED | `battles.ts:411-419` |
| Phaser `getScene` antes de `READY` | CODE_VERIFIED | `ReplayPage.tsx:75`, `ViewerPage.tsx:38`, `BroadcastPage.tsx:228` |
| Umbral de bloqueo de login = 20 | CODE_VERIFIED | `apps/api/src/middleware/shared-rate-limit.ts:118-119` |
| `TRUST_PROXY_HOPS` por defecto 1 | CODE_VERIFIED | `infrastructure/docker-compose.yml:191` |
| `restore.sh --snapshot` existe | CODE_VERIFIED | `infrastructure/backup/restore.sh:5`; incluido en la imagen `ad0a42b` (`git merge-base --is-ancestor 2c72ff3 ad0a42b`) |
| `notify()` sólo en tests | CODE_VERIFIED | `grep -rn "notify(" apps packages` |
| Worker sin secreto de ticket | CODE_VERIFIED + RUNTIME_VERIFIED (sólo nombres de variables) | compose bloque `tournament-worker`; `docker inspect` de nombres de variables, 2026-10-15 |
| Backup healthy tras la copia de las 04:15 UTC | RUNTIME_VERIFIED | `docker inspect .State.Health` y logs del contenedor `backup`, 2026-10-15 21:01 UTC |
| `deploy-staging` con `ssh` comentado | CODE_VERIFIED | `.github/workflows/ci.yml:945-947` |
| Nightly 40/40 rojo | RUNTIME_VERIFIED (en la auditoría) | historial de GitHub Actions, sin cambios desde entonces |

<a id="td-066"></a>
## TD-066 — Streaming: clave en argv de FFmpeg, sin retención de MP4 ni alerta; YouTube sin probar

- **Estado:** CERRADA
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `apps/streamer/src/ffmpeg.ts:10-12`; `alerts-streamer.test.yml`.
- **Actualización 2026-12-23 (main `4e2fe305`):** la clave no va en el argv (#227); la retención de MP4 se configura en la web y tiene pruebas; las alertas del streamer se evalúan en la CI con `promtool` (`alerts-streamer.test.yml`); y el 2026-12-07 se emitió en YouTube una batalla 4v4 real, con la imagen correcta según el operador. El aviso de bitrate bajo de esa emisión se corrige aparte, en #372.
- **Actualización 2026-11-20 (main `80f4952`):** la clave RTMPS YA NO va en el argv: FFmpeg escribe FLV por el descriptor 3 y el relé RTMP del propio streamer la publica (`apps/streamer/src/ffmpeg.ts`, EQ5b, [ADR-023](../adr/ADR-023-streaming-rele-rtmp-y-credenciales-selladas.md)). La «Evidencia» y el «Problema» de abajo describen la medición original. Siguen abiertas la retención de MP4, la alerta sobre `streamer_up` y la prueba real contra YouTube.
- **Prioridad:** P3
- **Área:** Streaming / operación (`apps/streamer`)
- **Detectado:** 2026-11-02, auditoría EQ5 y revisión de integración
- **Evidencia:**
  - La URL de salida, con la clave, entra en el argv de FFmpeg: `apps/streamer/src/ffmpeg.ts:115-118` (`${cfg.rtmpsUrl}/${streamKey}`). Se redacta en logs (`redactArgs`, `:123`) pero es visible con `ps` en el host.
  - Sin retención de los MP4 del modo grabación y sin alerta sobre `streamer_up`: `infrastructure/observability/prometheus/alerts.yml` solo tiene `StreamDown` (`:49`), basada en cAdvisor. Detalle en [streaming.md](../operations/streaming.md) (EQ5-5, EQ5-7, EQ5-9).
  - La emisión real a YouTube está BLOCKED: no hay clave ni canal de prueba.
- **Problema:** la clave de emisión es visible a quien pueda leer `/proc` del host; el disco puede llenarse de vídeos; nadie se entera si el streamer cae.
- **Solución prevista:** un relé que lea la clave de un fichero; política de retención; alerta sobre `streamer_up`; una prueba real contra YouTube con una clave del operador.
- **Condición de cierre:** `ps` no muestra la clave, existe retención probada, la alerta se dispara en una prueba y hay una emisión de prueba verificada.

<a id="td-067"></a>
## TD-067 — `runCursorQuery` atribuye al cursor errores de conversión que vienen de los filtros

- **Estado:** CERRADA (PR #388), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `eq6-cursor-mask-break.test.ts:62-72`.
- **Prioridad:** P3
- **Área:** API (`apps/api/src/serialize.ts`)
- **Detectado:** 2026-11-02, revisión de integración
- **Evidencia:** `serialize.ts:168-175`: con cursor presente, cualquier error de PostgreSQL con código 22P02, 22008, 22007 o 22003 se convierte en `400 Cursor de paginación inválido`, aunque el fallo lo cause un valor de otro filtro de la misma consulta (por ejemplo, un `ownerId` que no es un UUID, en `listBots`).
- **Problema:** el mensaje de error apunta al cursor cuando el culpable es el filtro.
- **Impacto:** bajo; es un 400 en ambos casos, solo cambia el motivo que ve el cliente.
- **Solución prevista:** validar los filtros antes de la consulta, o distinguir el origen del valor.
- **Condición de cierre:** un test con un filtro inválido y cursor válido recibe el motivo del filtro.
- **Cierre (#388):** el caso de esta ficha (`ownerId` en `listBots`) ya lo corrigió #305: todos los listados validan sus filtros antes de la consulta. Lo que quedaba era la red de `runCursorQuery`: sigue siendo 400, pero sólo culpa al cursor si el valor que PostgreSQL rechaza es del cursor. Tests `TD067` en `eq6-cursor-mask-break.test.ts`, con errores reales de PostgreSQL.

<a id="td-068"></a>
## TD-068 — `listBots` puede devolver páginas más cortas que `limit`

- **Estado:** CERRADA (PR #316)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `services/bots.ts:54`; `v1b-bots-pagination.test.ts:213`.
- **Actualización 2026-12-23 (main `4e2fe305`):** fusionado el 2026-11-20, con `apps/api/src/v1b-bots-pagination.test.ts`.
- **Prioridad:** P3
- **Área:** API (`apps/api/src/routes/bots.ts`, `apps/api/src/services/bots.ts`)
- **Detectado:** 2026-11-02, revisión de integración
- **Problema original:** la consulta traía 200 filas y la visibilidad se filtraba después en memoria con `canSeeBot`; con muchos bots privados ajenos la página salía corta o vacía, y sin `nextCursor`.
- **Solución:** `listBots` filtra la visibilidad en SQL con `whereBotVisible` (`services/bots.ts`), que replica `canSeeBot` cláusula por cláusula (público; propios y staff = rango moderador o superior; `team` con `team_id` y miembro). El cursor es el del último elemento visible; coste O(limit) por petición; sin cifrado de cursores.
- **Coherencia entre reglas:** `whereBotVisible` sigue a la ficha del bot (`canSeeBot`, staff = moderador). `whereBotIdentifiable` (`battle-access.ts`) sigue a los replays (`isReplayStaff`; moderador/admin tras #311). Pueden diferir por diseño; el test diferencial `v1b-bots-pagination` G5 compara el listado con `canSeeBot` para cada rol.
- **Condición de cierre:** test con 2300 bots (casi todos privados ajenos) que devuelve páginas completas y el conjunto visible exacto: `apps/api/src/v1b-bots-pagination.test.ts`.

<a id="td-069"></a>
## TD-069 — El comparador del desempate por enfrentamientos directos no es transitivo

- **Estado:** CERRADA (PR #388), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `cycle-tiebreak.test.ts:43-63`.
- **Prioridad:** P3
- **Área:** Torneos (`apps/tournament-worker/src/results.ts`)
- **Detectado:** 2026-11-02, revisión de integración
- **Evidencia:** `results.ts:275-285` (`sortTable`): ordena por puntos y, a igualdad de puntos, por el resultado directo entre los dos competidores (`headToHead`), después por diferencia de marcador, semilla e id. En un empate a puntos entre tres o más competidores con resultados cíclicos (A gana a B, B a C, C a A) la relación «va por delante» no es transitiva y el orden depende del algoritmo de ordenación.
- **Problema:** una clasificación con un ciclo puede ordenar distinto según el orden de entrada.
- **Impacto:** bajo; solo con ciclos de enfrentamientos directos y misma puntuación.
- **Solución prevista:** el criterio de minitorneo (calcular los directos solo entre los empatados y ordenar por esa sub-tabla).
- **Condición de cierre:** una propiedad con ciclos genera el mismo orden con cualquier permutación de entrada.
- **Cierre (#388):** los del círculo, y sólo ellos, se ordenan por su balance de directos dentro de él, después por diferencia, inscripción e id; sin círculo, el orden no cambia. Rige para todos los torneos desde el despliegue; [regla y efecto sobre las clasificaciones existentes](../technical/tournaments.md#empates-en-círculo). Regla aprobada por el operador el 2026-12-31. Tests en `cycle-tiebreak.test.ts`. Incluye TD-073, que era la misma.

<a id="td-070"></a>
## TD-070 — CTF en torneos: bandos A/B frente a bases y banderas red/blue

- **Estado:** CERRADA (2027-01-01): no es deuda, es una función fuera de V1 (decisión del operador D-OP-2). Pasa a [pending-features.md](pending-features.md).
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí, la limitación existe y es una decisión de V1: la API rechaza esos modos con un motivo claro. Para la zona hace falta además un mapa, porque ninguno de serie tiene zona de captura. Dónde: `apps/tournament-worker/src/tournament-modes.ts`; `apps/tournament-worker/src/scheduler.ts:224-225` (la ficha citaba la línea 192).
- **Actualización 2027-01-01:** desde #337 la API rechaza ambos modos al crear el torneo, con o sin reglas (400 `tournament_mode_not_allowed`).
- **Actualización 2026-11-20 (main `80f4952`):** el rechazo sólo existe con `rules.preset`. Con reglas clásicas (lo que envía la web) `POST /tournaments` acepta CTF y control de zona, se inscriben bots y se cierran inscripciones; la única batalla falla al arrancar (`engine_start_failure`), el torneo termina sin campeón y consume reintentos de cola. Caracterización: `apps/tournament-worker/src/v1-tournament-ctf-zone.e2e.test.ts` (PR #317, abierto). Propuesta pendiente de decisión: rechazar ambos modos en `createTournament` (cambio de contrato) y quitarlos del selector web.
- **Prioridad:** P3
- **Área:** Torneos / reglas
- **Detectado:** 2026-11-02, EQ2 (hallazgo preexistente)
- **Evidencia:** los bandos de torneo se llaman «A» y «B» (`apps/tournament-worker/src/scheduler.ts:224-225`), pero los mapas CTF tienen bases y banderas «red» y «blue». La API rechaza con motivo un torneo CTF con reglas: `apps/api/src/services/battle-rules.ts:353-361` («CTF todavía no se admite en torneos…»), commit `6081964`.
- **Problema:** no se pueden jugar torneos de captura de bandera.
- **Solución prevista:** mapear los bandos del torneo a los colores del mapa, con tests de motor.
- **Condición de cierre:** un torneo CTF se juega de extremo a extremo con bandera, captura y devolución.

<a id="td-071"></a>
## TD-071 — El filtro `result=aborted` de replays no incluye `technical_limit`

- **Estado:** CERRADA (PR #388), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `eq4-replays-filters.test.ts:328`.
- **Prioridad:** P3
- **Área:** API / replays (`apps/api/src/services/replay-list.ts`)
- **Detectado:** 2026-11-02, revisión de integración
- **Evidencia:** `replay-list.ts:222-226`: `aborted` = `failure_kind` distinto de `none` o `endReason` en (`walkover`, `sporting_failure`). El final por límite técnico (`endReason = technical_limit`, PR #201, `routes/replays.ts:174-179`) no entra, de modo que esas batallas, que se detienen sin resultado deportivo, no aparecen al filtrar por «Abortada o con incidencia» (`ReplaysPage.tsx:68`).
- **Problema:** el filtro no encuentra un tipo de batalla detenida.
- **Solución prevista:** añadir `technical_limit` a la condición, con test.
- **Condición de cierre:** un test lista una batalla `technical_limit` con `result=aborted`.
- **Cierre (#388):** `aborted` incluye `technical_limit` y también `recording_limit`, el otro final sin resultado deportivo; la lista sale de `battle-end-reasons.ts`. Contrato 0.46.0. Test `TD071` en `eq4-replays-filters.test.ts`.

<a id="td-072"></a>
## TD-072 — Carrera en la spec de navegador `review-h3-perimeter`

- **Estado:** CERRADA (PR #388), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `review-h3-perimeter.spec.ts:142-153`.
- **Prioridad:** P3
- **Área:** Pruebas (`tests/browser/specs/review-h3-perimeter.spec.ts`)
- **Detectado:** 2026-11-02, revisión de integración
- **Evidencia:** la revisión de integración informó de una carrera en esta spec. En esta auditoría no se ha podido aislar la condición exacta. Sí se ha comprobado que localiza sus bots con `GET /bots?limit=100` y `find` por nombre (`:109`, `:135`), lo que depende de la paginación de `listBots` (TD-068) en una base con muchos bots.
- **Problema:** una spec de la suite de navegador puede fallar de forma intermitente.
- **Condición de cierre:** la causa identificada, corregida y la spec estable en N ejecuciones consecutivas.
- **Cierre (#388):** causa identificada: tras elegir el bot, el selector sólo ofrece su última versión publicada hasta que llega la petición de sus versiones, y la spec leía las opciones una sola vez. La paginación (TD-068, #316) no era la causa. Ahora espera a la lista y retrasa esa petición a propósito: con la lectura anterior, la spec falla ahí mismo. Medido en la CI el 2026-12-30 (run 52860996780): 5 de 5 ejecuciones correctas, cada una en su runner y con la petición retrasada; con la lectura anterior, la lista llega como `["3"]` y la spec falla.

<a id="td-073"></a>
## TD-073 — `sortTable` no es transitivo con ciclos de enfrentamientos directos

- **Estado:** CERRADA (DUPLICADA de TD-069)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Duplicada de TD-069.
- **Prioridad:** P3
- **Área:** Clasificación (`apps/tournament-worker/src/results.ts`, `sortTable`)
- **Detectado:** 2026-11-04, revisión independiente de #229 (hallazgo H6)
- **Evidencia:** el criterio de enfrentamientos directos se compara por parejas. Con un ciclo a>b, b>c, c>a entre bots empatados a puntos el comparador no es transitivo y el orden resultante depende del algoritmo de ordenación. Está anotado en el comentario de `sortTable`.
- **Problema:** en un empate a puntos con ciclo, el orden mostrado en la clasificación no está bien definido.
- **Solución prevista:** calcular una mini-tabla entre los empatados. Cambia una regla de orden visible.
- **Condición de cierre:** mini-tabla implementada y un test con un ciclo de tres que da siempre el mismo orden.
- **Cierre (#388):** es el mismo defecto que [TD-069](#td-069); su cierre está allí.

<a id="td-074"></a>
## TD-074 — Retirar el lanzador HTTP legado y `POST /run` de arena-engine

- **Estado:** ABIERTA (mitigada en V1)
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. Está apagado y bloqueado con pruebas, pero el código sigue. Los documentos técnicos que describían el comportamiento anterior se corrigieron el mismo día. Dónde: `apps/arena-engine/src/service.ts:271`; `apps/api/src/services/battle-run-http-launcher.ts`; `infrastructure/docker-compose.yml:227-235,326-327,1417`.
- **Prioridad:** P3
- **Planificación orientativa:** dificultad grande; versión V1.2; relacionada con [TD-098](#td-098).
- **Área:** Motor / API (`apps/arena-engine/src/service.ts`, `apps/api/src/services/battle-run-http-launcher.ts`, `infrastructure/docker-compose.yml`)
- **Detectado:** 2026-11-23, riesgo RB-R4 del informe de recursos V1 (la ruta API → arena-engine ejecuta fuera de la concurrencia del worker)
- **Evidencia:** `POST /run` ejecutaba batallas con contenedores reales sin pasar por el límite de concurrencia del tournament-worker; el runner estaba cableado en producción (`DOCKER_PROXY_URL`). El lanzador HTTP de la API no lo importa nadie (`server-wiring.test.ts`), pero el secreto interno estaba montado en la API y el motor aceptaba la llamada.
- **Mitigación aplicada (V1 BLOCK-RUN):** `/run` responde 404 salvo `ARENA_ENGINE_RUN_ENABLED=1`/`true` (el compose no lo define), antes de comprobar la credencial; la API ya no monta `arena_engine_internal_secret`. Tests `V1-RUN-*` y `infrastructure/tests/engine-run-blocked.test.ts`, con mutantes en `scripts/mutants-v1-block-run.sh`. El riesgo RB-R4 queda **cerrado por este bloqueo** (no por la retirada del código). El cambio de compose sólo surte efecto al desplegar.
- **Problema residual:** código muerto y superficie: la ruta, el lanzador, sus tests y `ARENA_ENGINE_URL` y `S9_ENABLE_REAL_BATTLE_RUNS` en el compose; `ARENA_ENGINE_RUN_TIMEOUT_MS` sólo la lee el lanzador muerto. `ARENA_ENGINE_SHARED_SECRET_FILE` ya se retiró del compose de la API y del modelo de readiness (V1 deploy-prep, R-10); el lanzador muerto aún la lee si se le pasa.
- **Solución prevista (después de V1):** borrar el lanzador y sus tests, `POST /run` y el interruptor, el secreto `arena_engine_internal_secret` (y su generación en `init-secrets.sh`), las variables huérfanas de la API y la clave del modelo de readiness; arena-engine quedaría como librería.
- **Condición de cierre:** ningún `git grep` de `/run` de arena-engine, del lanzador ni del secreto; readiness sin la clave; stack desplegado verificado.
- **Fixtures de deriva (estáticos):** `infrastructure/tests/compose-canonical-check.test.ts` y `runtime-drift-scan.test.ts` esperan hoy un `SECRETO_INESPERADO`/«secreto no declarado: arena_engine_internal_secret» en la API porque el fixture de deriva de producción (`infrastructure/tests/fixtures`) es una captura estática del contenedor vivo. NO se cierra sola al desplegar: cuando se recapturen los hechos tras el despliegue (la API sin el secreto), esas dos aserciones se pondrán rojas y habrá que revertirlas a la lista anterior (sólo los tres secretos ausentes), de forma intencionada.

<a id="td-075"></a>
## TD-075 — El latido del worker no informa de si el ejecutor de batallas está cableado

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí, y afecta también al worker de validación de bots: sin su entorno aislado arranca, late y rechaza todo. Dónde: `apps/tournament-worker/src/main.ts:164,195-199,346-355`; `apps/bot-manager/src/build-worker-main.ts:68-79`.
- **Prioridad:** P3
- **Planificación orientativa:** dificultad media; versión V1.1.
- **Área:** Observabilidad (`apps/tournament-worker/src/main.ts`, `service_heartbeats`, `GET /system/status`)
- **Detectado:** 2026-12-04, revisión independiente de DIAG-1 (#370)
- **Evidencia:** si faltan `DOCKER_PROXY_URL`/`ARENA_ENGINE_HOST`, la clave de verificación o los digests, el worker arranca con `executor = undefined`, no reclama `run_battle` y sigue latiendo (`main.ts`, `setInterval(beat, …)`). El latido prueba que el proceso vive, no que pueda ejecutar batallas.
- **Mitigación (DIAG-1):** «Estado del sistema» dice «worker de torneos activo», no «operativa», y remite a «Estado y avisos», que detecta la cola sin consumir (`QUEUE_STALL_S`).
- **Solución prevista:** que el latido publique si el ejecutor está cableado (columna nueva en `service_heartbeats`, con migración) y que ambos paneles lo muestren.
- **Condición de cierre:** un worker arrancado sin ejecutor aparece en los dos paneles como «sin ejecutor», con un test que lo cubra.

<a id="td-076"></a>
## TD-076 — Reencolar una batalla no comprueba si su modo está deshabilitado

- **Estado:** CERRADA (PR #376); desplegada el 2026-12-30
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `apps/tournament-worker/src/adm4-battles-queue.test.ts:1073-1188`.
- **Prioridad:** P2
- **Área:** API / cola (`apps/api/src/services/admin-battle-queue.ts`)
- **Detectado:** 2026-12-23, auditoría de cierre de V1 (lectura de código; no ejecutado)
- **Evidencia:** el bloqueo de captura de bandera (`S9_CTF_PRACTICE_ENABLED`) sólo se comprueba al crear la batalla y en `rules-check` (`apps/api/src/ctf-practice.ts`). `requeueJob` no lo consulta y el worker tampoco.
- **Problema:** un administrador puede volver a ejecutar desde la cola una batalla CTF que hoy no se podría crear. La fila del trabajo no muestra el modo, así que tampoco lo ve venir.
- **Mitigación:** descartar esos trabajos en vez de reencolarlos.
- **Solución prevista:** que `requeueJob` y `reviewBlockers` rechacen los modos deshabilitados con el mismo motivo que la creación, y que la fila muestre el modo.
- **Condición de cierre:** un test reencola una batalla CTF con el modo deshabilitado y recibe 409; el descarte del mismo trabajo sigue funcionando.
- **Cierre (#376):** `requeueJob` responde 409 `mode_disabled` con el mensaje de la creación, `blockedBy.requeue` lo anticipa y la fila muestra el modo. Tests `COLA_CTF_DESHABILITADO`, `COLA_CTF_HABILITADO` y `COLA_OTROS_MODOS` (`adm4-battles-queue.test.ts`) y `WEB_MODO_DESHABILITADO`; mutantes N44 a N47 y N53 de `scripts/adm4-mutants.py`. Desde #383 el worker también lo comprueba: con el modo deshabilitado no reclama las ya encoladas.

<a id="td-077"></a>
## TD-077 — Un `bot_build` en `needs_review` no se puede cerrar desde ningún sitio

- **Estado:** CERRADA (PR #376); desplegada el 2026-12-30
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `apps/tournament-worker/src/adm4-battles-queue.test.ts:1270-1360`.
- **Prioridad:** P2
- **Área:** API / cola (`apps/api/src/services/admin-battle-queue.ts`, `admin-overview.ts`)
- **Detectado:** 2026-12-23, auditoría de cierre de V1 (lectura de código; no ejecutado)
- **Evidencia:** `WORKER_JOB_KINDS` no incluye `bot_build`, así que reencolar o descartar responde 409 `job_kind_not_supported`. El recuento de `needs_review` de «Estado y avisos» sí lo cuenta (`queueBlock`).
- **Problema:** el dueño puede reenviar la versión, pero el trabajo antiguo queda aparcado y mantiene el aviso encendido. Sólo se cierra con SQL.
- **Solución prevista:** permitir al menos «Descartar» para `bot_build`, con la misma reautenticación y auditoría.
- **Condición de cierre:** un `bot_build` en `needs_review` se descarta desde la web, queda auditado y el aviso se apaga.
- **Cierre (#376):** «Descartar» admite `bot_build`, cierra el build que siguiera abierto y deja la versión lista para que su dueño la reenvíe. Reencolar sigue sin admitirse, con el motivo. Tests `BUILD_*` (`adm4-battles-queue.test.ts`) y `WEB_BUILD_SOLO_DESCARTAR`; mutantes N48 a N52 y N54 a N60.

<a id="td-078"></a>
## TD-078 — `R361_OWNER_OPACO` falla si el identificador aleatorio contiene el pid

- **Estado:** CERRADA (PR #388), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `r361-leaks.test.ts:35`.
- **Prioridad:** P3
- **Área:** Pruebas (`apps/replay-service/tests/r361-leaks.test.ts`)
- **Detectado:** 2026-12-18, fallo de `acceptance` programado; analizado el 2026-12-23
- **Evidencia:** la prueba exige que el identificador opaco (hexadecimal aleatorio) no contenga `String(process.pid)`. El 18-dic el hash contenía por azar las cuatro cifras del pid.
- **Problema:** rojo esporádico sin defecto real.
- **Solución prevista:** comprobar que el identificador no depende del pid (misma sal ⇒ mismo valor con otro pid) en lugar de buscar una subcadena.
- **Condición de cierre:** la prueba pasa con un pid forzado a coincidir con el hash y sigue fallando si el pid se publica.
- **Cierre (#388):** un dato publicado sale en todos los identificadores y uno que coincide por azar, no: la prueba mira 64. Test `TD078`, con un pid que coincide a propósito.

<a id="td-079"></a>
## TD-079 — La prueba de aislamiento de red de los bots se ejecuta sobre una red vacía

- **Estado:** CERRADA (#389)
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. Control R14 en `assert-container-proxy-e2e.mjs:601-611`, con los contenedores reales.
- **Solución aplicada:** `container-proxy-e2e` mide desde la posición de un bot en la red `arena` del stack real, con lista cerrada (R14), y en cada ejecución conecta `postgres` y `api` a `arena` y exige que salga rojo. También mide la IP que el host tiene en `arena`, con y sin `s9-firewall`. `run-escape-suite.sh` sigue en su red vacía, con los nombres reales: prueba el sandbox, no la red.
- **Límite de la medida:** en la IP del host sólo se prueban los puertos que usa la plataforma (16, `sshd` y proxy incluidos), en el runner de CI y con el cortafuegos puesto. En cada servidor depende de que `s9-firewall` esté aplicado y cubra el puerto real de `sshd` (`S9FW_SSH_PORTS`); otro servicio que el host abra en todas las interfaces no lo ve esta prueba. UDP no se mide.
- **Prioridad:** P1 (la fijada en la auditoría de #302)
- **Área:** Pruebas / seguridad (`tests/sandbox-escape`)
- **Detectado:** auditoría del PR #302 (REV-01); confirmado por lectura el 2026-12-23
- **Evidencia:** `run-escape-suite.sh` crea por defecto una red interna propia sin otros contenedores (`ARENA_NETWORK` permite otra), y `05_internal_network_scan` busca en ella servicios que no existen ahí.
- **Problema:** el bot nunca encuentra nada, haya segmentación o no, así que la prueba no puede ponerse en rojo. No demuestra una vulnerabilidad: demuestra que falta la prueba. Se relaciona con [TD-033](#td-033).
- **Solución prevista:** ejecutar el escaneo en una red con la misma composición que `arena` y corregir los nombres que busca (busca `arena-api`; el servicio se llama `api`).
- **Condición de cierre:** la prueba corre en esa red y un control positivo (un servicio alcanzable a propósito) la pone en rojo.

<a id="td-080"></a>
## TD-080 — En `main`, las imágenes se publican antes de probarlas

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. En `main`, construir y publicar es un solo paso; la prueba de arranque y el escaneo van después. Dónde: `.github/workflows/ci.yml:394-404` (publicación), `:468` (arranque) y `:481-489` (escaneo).
- **Prioridad:** P3
- **Planificación orientativa:** dificultad media; versión V1.2.
- **Área:** CI (`build-images` en `.github/workflows/ci.yml`)
- **Detectado:** 2026-12-23, revisión de #372
- **Evidencia:** el build y el push a GHCR van en el mismo paso; `scan` y las pruebas que usan la imagen (`backup` y `streamer`) corren después.
- **Problema:** si una prueba falla en `main`, `sha-<commit>` ya está publicada y la etiqueta móvil `v<versión>` ya apunta a ella. El semáforo rojo no las retira.
- **Mitigación:** no desplegar nunca un commit cuya CI de `main` no esté entera en verde.
- **Solución prevista:** construir y cargar la imagen, probarla y publicar después.
- **Condición de cierre:** una prueba que falla a propósito impide que aparezca `sha-<commit>` y que se mueva `v<versión>`.

<a id="td-081"></a>
## TD-081 — `bot-build-worker` termina ante cualquier corte de la base de datos

- **Estado:** CERRADA (PR #381); desplegada el 2026-12-30
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `build-worker-db-outage.test.ts:125-161`.
- **Prioridad:** P2
- **Área:** builds (`apps/bot-manager/src/build-worker.ts`, `build-worker-main.ts`)
- **Detectado:** 2026-12-23, por seis reinicios automáticos en producción desde el 2026-12-16
- **Evidencia:** `startBuildWorker` no captura los errores de la base de datos al reclamar trabajo ni al registrar un fallo; el primero llega a `process.exit(1)` y Docker relanza el contenedor. `tournament-worker` recibió los mismos errores en las mismas ventanas y siguió en marcha.
- **Qué lo dispara:** la base de datos estaba viva y sin reiniciarse, pero no completaba conexiones porque la máquina entera estaba bloqueada (incidencia de infraestructura en [current-status.md](current-status.md#incidencia-de-infraestructura-abierta)). El origen de cada bloqueo no está demostrado.
- **Impacto:** los builds en cola esperan al reinicio. En los episodios con traza no se perdió ninguno, porque el worker no había reclamado trabajo.
- **Avance (#376):** el final del trabajo ya comprueba al titular, y un cierre de build imposible no termina el proceso. Los cortes de la base de datos siguen terminándolo.
- **Defecto cercano, leído en el código y no observado:** guardar el resultado comparte `try` con el build. Si falla sólo ese guardado, un build correcto se repite o acaba en `failed`.
- **Otros dos huecos, leídos en el código y no observados (revisión de #376):** reclamar un `bot_build` no tiene tope de intentos si el proceso muere dentro del ejecutor, así que el trabajo se puede volver a reclamar sin límite; y el registro de un cierre fallido puede quedar con `code: null`, sin nada que identifique el error (registrar también `name`).
- **Solución prevista:** reintentar con espera creciente los errores transitorios y seguir terminando ante los demás; separar ejecución y guardado; ligar el latido al bucle; y arrancar con `init` y atender SIGTERM. Evita los reinicios, no los bloqueos.
- **Condición de cierre:** con la base de datos parada y con una que acepta la conexión y no contesta, el mismo proceso se recupera y ejecuta el trabajo una sola vez; un error no transitorio sí lo termina.
- **Cierre (#381):**
  - Un corte se registra una vez, se reintenta con espera creciente (de 1 a 30 s, con azar) y se registra la recuperación; si dura, se recuerda cada 10 min. Una consulta atascada con la base de datos disponible se abandona al segundo plazo vencido y la cola sigue. Los demás errores siguen terminando el proceso.
  - Guardar el resultado se repite aparte: no repite el build ni gasta un intento. Un corte dentro del build tampoco lo gasta, hasta 8 entregas (una consulta atascada sí).
  - Un `bot_build` cuyo proceso muere tres veces se aparca en `needs_review` sin volver a ejecutarse, y el registro de un cierre fallido incluye `name`.
  - El latido depende de que la base de datos conteste: tras más de 120 s caída, el servicio pasa a `unhealthy` y se recupera solo. SIGTERM llega al proceso y lo para limpio.
  - Tests `TD081_*` (`build-worker-db-outage.test.ts`, con PostgreSQL real y cortes reales, y `db-outage.test.ts`) y `BUILD_MUERTO`; mutantes de `scripts/td081-mutants.py`.
- **Lo que no cubría:** la web no mostraba el estado de este worker, porque la tabla de latidos sólo admitía `tournament-worker`. Lo resuelve #384 con la migración 036. Si el corte cae entre guardar el resultado y anotar la auditoría, esa línea de auditoría se pierde, como antes.
- **Hueco posterior, corregido y desplegado (2026-12-31):** si la base de datos aceptaba la conexión y la cortaba antes de terminar de conectar, el error (`read ECONNRESET`, sin dirección, SQL ni pila de pg) no se reconocía como suyo y el worker terminaba. En `tournament-worker` no terminaba el proceso, pero el fallo se atribuía al motor y no a la base de datos, con menos reintentos. `createDb` marca ahora los errores al conectar. Lo destapó un fallo intermitente de `TD081_PROCESO` en la CI. Tests en `db-connect-reset.test.ts`.

<a id="td-082"></a>
## TD-082 — Enviar una versión a validación no es transaccional

- **Estado:** CERRADA (PR #388), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `r25-cola-builds.test.ts:104`.
- **Prioridad:** P3
- **Área:** API / builds (`submitBotVersion` en `apps/api/src/routes/bots.ts`)
- **Detectado:** 2026-12-23, revisión independiente de #376 (lectura de código; no observado)
- **Evidencia:** pasar la versión a `validating`, crear el build y encolar el trabajo son tres escrituras sueltas.
- **Problema:** si la API cae entre ellas, la versión queda `validating` sin un trabajo que la cierre, y su dueño no puede reenviarla. Tampoco hay trabajo que descartar en la cola.
- **Mitigación:** suspender y reactivar la versión desde Moderación la devuelve a `rejected`.
- **Solución prevista:** hacer las tres escrituras en una transacción.
- **Condición de cierre:** un test que falla al encolar deja la versión en su estado anterior y sin build.
- **Cierre (#388):** las tres escrituras y la auditoría van en una transacción. Test `TD082_TRANSACCION` en `r25-cola-builds.test.ts`: si falla el alta en la cola, la versión sigue en `draft` o `rejected`, sin build, y se puede reenviar.

<a id="td-083"></a>
## TD-083 — `tournament-worker` calla los cortes de la base de datos y late aunque esté parado

- **Estado:** CERRADA (PR #388), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `worker-db-outage.test.ts:80-115`.
- **Prioridad:** P3
- **Área:** batallas / operación (`apps/tournament-worker/src/worker.ts`, `main.ts`)
- **Detectado:** 2026-12-24, al cerrar TD-081 (lectura de código; no observado)
- **Evidencia:** `loop()` descarta con un `catch` vacío cualquier error al reclamar trabajo; la conexión no tiene plazo de consulta; y `/tmp/heartbeat` lo escribe un temporizador ajeno al bucle.
- **Problema:** sobrevive a los cortes, pero no los registra y reintenta a ritmo fijo. Un error que no es un corte (esquema ausente, SQL incorrecto) queda igual de callado. Con una base de datos que acepta la conexión y no contesta, el bucle se queda esperando y el contenedor sigue `healthy`.
- **Mitigación:** la web sí lo delata, porque su latido en la base de datos caduca.
- **Solución prevista:** reutilizar `apps/bot-manager/src/db-outage.ts` y los plazos de `createDb`.
- **Condición de cierre:** un test con la base de datos sin respuesta: el worker lo registra una vez, deja de latir y se recupera; un error de esquema es visible.
- **Cierre (#388):** reclamar trabajo espera los cortes con `DbOutageGuard` (una línea al empezar, otra cada 10 min y otra al volver); un error que no es un corte se registra una vez por tipo; la conexión tiene plazos; y el worker no late, ni en el fichero ni en la base de datos, mientras no pueda reclamar. Tests `TD083_*` en `worker-db-outage.test.ts`, con cortes reales.
- **Límite:** si la base de datos aplica una reclamación y su respuesta se pierde, ese trabajo queda `running` hasta que vence su bloqueo, como antes.

<a id="td-084"></a>
## TD-084 — El cursor de `GET /admin/replays` puede saltarse filas

- **Estado:** CERRADA (PR #384); desplegada el 2026-12-30
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `replay-admin.test.ts:428`.
- **Prioridad:** P3
- **Área:** API / replays (`encodeCursor`, `decodeCursor` y `listAdminReplays` en `apps/api/src/replay-admin.ts`)
- **Detectado:** 2026-12-24, al corregir el mismo fallo en la cola (#382); confirmado en su revisión independiente
- **Evidencia:** el cursor guarda `created_at` en milisegundos y PostgreSQL guarda microsegundos.
- **Problema:** al pasar de página en **Administración → Replays** se pueden perder filas creadas en el mismo milisegundo que la última mostrada.
- **Mitigación:** buscar el replay por el identificador de su batalla.
- **Solución prevista:** usar el cursor compartido de `apps/api/src/serialize.ts`, como la cola.
- **Condición de cierre:** un test con PostgreSQL real recorre todas las páginas con filas del mismo milisegundo sin saltar ni repetir ninguna.
- **Cierre (#384):** usa el cursor compartido; test `ADM5-listado-cursor` en `apps/api/src/replay-admin.test.ts`.

<a id="td-085"></a>
## TD-085 — `roundsPerPairing` no tiene límite práctico

- **Estado:** CERRADA (PR #391), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `tournament-size.test.ts:96-123`.
- **Prioridad:** P3
- **Área:** torneos (`createTournament` en `apps/api/src/routes/tournaments.ts`, `materializeBattles` en `apps/tournament-worker/src/scheduler.ts`)
- **Detectado:** 2026-12-24, revisión independiente de #382 (lectura de código; no observado)
- **Evidencia:** al crear un torneo se acepta cualquier entero desde 1 hasta 2147483647, y el calendario crea esa cantidad de batallas por enfrentamiento.
- **Problema:** un valor enorme genera muchísimas batallas en una sola transacción.
- **Mitigación:** sólo un organizador o un administrador crea torneos.
- **Solución prevista:** la que decida el operador.
- **Condición de cierre:** hay una decisión registrada y, si fija un límite, la API lo aplica con su prueba.
- **Cierre (#391):** el operador fijó 10 partidas por enfrentamiento y un máximo de batallas por torneo (150), configurables en Ajustes. Lo aplican la web, la API y el worker con la misma fórmula, y cada torneo conserva el límite con el que nació ([ADR-032](../adr/ADR-032-tamano-de-los-torneos.md)). Tests `TD085_*` en `apps/tournament-worker/src/tournament-size.test.ts`, `tournament-size-worker.test.ts`, `apps/api/src/tournament-size.test.ts` y `apps/web/tests/tournament-size.test.tsx`.

<a id="td-086"></a>
## TD-086 — Coste de la auditoría y de «Versiones y comprobaciones» si crece el uso

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. La tabla de auditoría no tiene índice por fecha y la página de comprobaciones no reutiliza cálculos. La ficha decía 7 peticiones por carga; la lista del código tiene 6. Dónde: `apps/api/src/services/audit-log.ts:53-76`; `apps/api/src/services/platform-checks.ts:79-86,230-250`; `apps/api/src/db/migrations.ts:429-446`.
- **Prioridad:** P3
- **Planificación orientativa:** dificultad pequeña; versión V1.2.
- **Área:** API / administración (`apps/api/src/services/audit-log.ts`, `apps/api/src/services/platform-checks.ts`)
- **Detectado:** 2026-12-27, revisión independiente de #384 (lectura de código; no medido)
- **Evidencia y problema:**
  - La auditoría se ordena por `at, id`. `audit_log` no tiene índice por `at` ni purga, así que cada página recorre y ordena toda la tabla.
  - `GET /admin/platform-checks` no comparte cálculo ni caché, al contrario que `/admin/overview`: cada carga hace 6 peticiones HTTP y ocupa una conexión de un pool de 8.
- **Mitigación:** con el tamaño actual no se nota. Las comprobaciones tienen plazos, no se refrescan solas y sólo las abre un administrador.
- **Solución prevista:** un índice `(at, id)`, o un cursor sólo por `id`; y la misma caché que `overview`.
- **Condición de cierre:** el plan de una página de auditoría no recorre la tabla entera, y varias cargas simultáneas de las comprobaciones comparten un cálculo.

<a id="td-087"></a>
## TD-087 — `scripts/frozen-reuse-mutants.mjs` busca una línea que ya no existe

- **Estado:** CERRADA (PR #388), desplegada el 2026-12-31
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `frozen-reuse-mutants-anchors.test.ts:11`.
- **Prioridad:** P3
- **Área:** pruebas (`ENTRY_CHECK` en `scripts/frozen-reuse-mutants.mjs`)
- **Detectado:** 2026-12-29, segunda revisión independiente de #386 (lectura de código)
- **Evidencia:** el script busca la llamada a `assertTournamentEligible` sin el presupuesto del torneo. La llamada de `apps/api/src/routes/tournaments.ts` lo lleva desde B4, antes de #386.
- **Problema:** los mutantes que usan esa línea no se pueden aplicar, así que esa calibración no se puede repetir.
- **Mitigación:** las pruebas de `apps/api/src/frozen-reuse.test.ts` siguen en la CI; sólo falta su calibración.
- **Solución prevista:** actualizar la línea en el script y volver a pasarlo entero.
- **Condición de cierre:** todos los mutantes del script se aplican y caen por su prueba.
- **Cierre (#388):** las líneas del script están al día (también las de M6a y M8, que tampoco existían). Medido en la CI el 2026-12-30 (run 52860996780): los 17 mutantes se aplican y los 17 caen por su prueba. Además, `tests/acceptance/frozen-reuse-mutants-anchors.test.ts` falla si vuelven a perderse.

<a id="td-088"></a>
## TD-088 — Un bot que no arranca hace perder a todo su equipo, y si fallan de los dos bandos sólo se culpa al primero

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. Al preparar la batalla, el primer bot que falla por su culpa la termina y gana el rival, aunque también haya fallado alguno del rival. Dónde: `apps/tournament-worker/src/container-agents.ts:461,484`; `apps/tournament-worker/src/battle-runner.ts:506-519`. Prioridad P3 → P2: afecta a la justicia del resultado y el propietario ya la aprobó en concepto para V1.1.
- **Prioridad:** P2 (hasta el 2027-01-01, P3)
- **Planificación orientativa:** dificultad grande; versión V1.1; relacionada con [TD-091](#td-091) y [TD-093](#td-093) (una sola obra, ADR-037).
- **Área:** batallas (`apps/tournament-worker/src/container-agents.ts`)
- **Detectado:** 2026-12-31, revisión independiente de #396 (lectura de código); anterior a ese PR
- **Evidencia:** al preparar los contenedores, el primer bot que falla por su culpa termina la batalla con un fallo deportivo y gana el rival. Si un bot se cae ya empezada la batalla, su equipo sigue ([ADR-036](../adr/ADR-036-motor-0-6-0-descalificacion.md)).
- **Problema:** dos tratamientos distintos para casos parecidos. Si fallan bots de los dos bandos, gana uno que tampoco arrancó.
- **Mitigación:** está dicho en la guía de los bots.
- **Solución prevista:** el equipo sigue con los que arrancan y, si no arranca nadie de los dos bandos, no hay resultado. Aprobado en concepto por el operador para V1.1, sin implementar ([ADR-037](../adr/ADR-037-reglamento-equipos-v11.md)).
- **Condición de cierre:** regla decidida y probada en los dos casos.

<a id="td-089"></a>
## TD-089 — La imagen de runtime de Python está corregida, pero sin publicar

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. Los dos intentos del 31 de diciembre fallaron en la parte de Python, porque la huella fijada del SDK es de julio. Lo que había cambiado en el SDK es texto de ayuda y un comentario: no hay diferencia de funcionamiento. Dónde: `runtimes/python/sdk-wheel.lock`; `.github/workflows/runtimes-publish.yml`; cambios en `sdks/python/README.md` y `sdks/python/arena_sdk/types.py`.
- **Prioridad:** P2
- **Situación (2027-01-02, #441):** **corregida en el código, falta publicar.** La huella fijada es la del SDK actual, y `sdk-containers` construye las dos imágenes en la CI y juega con ellas en contenedores reales ([qué demuestra](../technical/sdk-en-contenedores.md)). Las imágenes publicadas siguen siendo las anteriores: no llevan la memoria ni las órdenes por pieza.
- **Planificación orientativa:** dificultad pequeña; versión V1.2.
- **Área:** runtimes de bots (`runtimes/python/sdk-wheel.lock`, `.github/workflows/runtimes-publish.yml`)
- **Detectado:** 2026-12-31, al publicar el runtime de Node con `ws` 8.23.4 (#397)
- **Evidencia:** el trabajo de Python de `runtimes-publish` falla: el wheel construido desde `sdks/python` no tiene el sha256 de `sdk-wheel.lock`. El SDK cambió después de la última publicación. El fallo es deliberado: obliga a fijar el SDK que entra en la imagen.
- **Problema:** el runtime publicado lleva un SDK anterior al del repositorio, y un arreglo urgente de esa imagen no se podría publicar sin resolver esto antes.
- **Mitigación:** la imagen en uso está fijada por digest y sigue funcionando. Trivy no encuentra en ella ninguna CRITICAL.
- **Solución prevista:** publicar y cambiar el digest en `runtimes/DIGESTS.lock`, con una batalla real de un bot de Python.
- **Condición de cierre:** `runtimes-publish` termina bien con los dos runtimes y `DIGESTS.lock` apunta a la imagen nueva.

<a id="td-090"></a>
## TD-090 — Un capitán solo no puede dejar un equipo que ya ha competido

- **Estado:** CERRADA (2027-01-01): consolidada en [TD-042](#td-042), que incluye archivar equipos.
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. Salir y borrar responden con un conflicto si el equipo tiene alguna inscripción. Dónde: `apps/api/src/services/team-membership.ts:143-148`; `deleteTeam` en `apps/api/src/routes/teams.ts`; `apps/api/src/db/migrations.ts:1120`.
- **Prioridad:** P3
- **Área:** equipos (`apps/api/src/services/team-membership.ts`, `deleteTeam` en `apps/api/src/routes/teams.ts`)
- **Detectado:** 2026-12-31, revisión independiente de #395 (lectura de código)
- **Evidencia:** salir responde 409 `captain_required`, y borrar el equipo, 409 `team_in_use` si alguna inscripción de torneo lo referencia (`entries.team_id`), también de torneos terminados.
- **Problema:** si no hay nadie más en el equipo, la persona no tiene forma de dejarlo por sí sola.
- **Mitigación:** invitar a alguien y cederle la capitanía. La web y la guía lo dicen.
- **Solución prevista:** archivar el equipo sin perder el historial de sus torneos.
- **Condición de cierre:** un capitán solo puede dejar un equipo con torneos terminados y las clasificaciones no cambian.

<a id="td-091"></a>
## TD-091 — Un fallo de la plataforma con el código guardado de un bot lo descalifica

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí. Si el fichero guardado de un bot falta o está dañado, el bot queda descalificado antes de empezar. A mitad de batalla, 20 decisiones seguidas sin respuesta descalifican sin mirar la causa. Dónde: `apps/tournament-worker/src/battle-runner.ts:393-398`; `apps/bot-manager/src/launch-verify.ts:57-73`; `apps/arena-engine/src/sim/battle.ts:513-521`.
- **Prioridad:** P2 para V1.1 (elevada por el operador el 2027-01-01)
- **Planificación orientativa:** dificultad grande; versión V1.1; relacionada con [TD-088](#td-088) y [TD-093](#td-093) (una sola obra, ADR-037).
- **Área:** batallas (`apps/tournament-worker/src/battle-runner.ts`, `apps/bot-manager/src/launch-verify.ts`)
- **Detectado:** 2027-01-01, al diseñar el [ADR-037](../adr/ADR-037-reglamento-equipos-v11.md) (lectura de código, sin reproducir)
- **Evidencia:** si el artefacto de una versión falta, no tiene firma o está alterado, el bot queda descalificado antes de lanzar. Su autor no puede provocarlo. A mitad de batalla, 20 decisiones seguidas sin respuesta descalifican sin mirar si el fallo fue de la máquina.
- **Problema:** contradice la regla aprobada de que la infraestructura nunca penaliza.
- **Mitigación:** el artefacto dañado no se ejecuta, y el motivo queda en el resultado.
- **Solución prevista:** la del ADR-037, en V1.1.
- **Condición de cierre:** un artefacto ausente o dañado deja la batalla sin resultado, con su prueba, y la causa de una caída a mitad se distingue cuando hay evidencia de la plataforma.

<a id="td-092"></a>
## TD-092 — El visor puede mostrar la bandera en manos de un bot destruido, y no señala la prórroga

- **Estado:** CERRADA (PR #404), corregida en el visor; desplegada el 2027-01-01
- **Auditoría 2027-01-01 (main `9c37f683`):** sigue cerrada. `apps/web/src/viewer/overlay.ts:92-100`; `viewer-r36.test.ts:36`.
- **Prioridad:** P3
- **Área:** motor (`apps/arena-engine/src/sim/modes.ts`) y visor (`apps/web/src/viewer/overlay.ts`)
- **Detectado:** 2027-01-01, al validar la captura de bandera con bots que juegan al objetivo
- **Evidencia:** al morir el portador la bandera cae, pero su `carryingFlag` sólo se limpia al reaparecer. Medido en las 15 batallas con caídas de la prueba en CI. El visor se fía de ese dato (leído en el código, no visto en pantalla). Tampoco tiene un texto para `overtime_started`.
- **Problema:** durante unos segundos la web puede decir que la bandera la lleva un bot destruido. El resultado, los puntos y los eventos son correctos.
- **Solución:** el visor ignora `carryingFlag` si el vehículo está destruido, y anuncia la prórroga con un texto. El motor no cambia: el dato entra en el hash de estado y obligaría a subir su versión.
- **Condición de cierre:** tras `flag_dropped` el visor muestra la bandera en el suelo, y la prórroga se anuncia con palabras. Cumplida con pruebas (`apps/web/tests/viewer-r36.test.ts`).

<a id="td-093"></a>
## TD-093 — Con la salvaguarda técnica, todos los bots reciben «derrota»

- **Estado:** ABIERTA
- **Auditoría 2027-01-01 (main `9c37f683`):** Sí, y en un caso más de los registrados: también cuando falla la grabación de la batalla. Dónde: `apps/arena-engine/src/protocol-server.ts:708-725`; `apps/arena-engine/src/sim/battle.ts:1204-1219`; `packages/protocol/schemas/shutdown.schema.json:21`.
- **Prioridad:** P3
- **Planificación orientativa:** dificultad media; versión V1.1; relacionada con [TD-088](#td-088) y [TD-091](#td-091) (una sola obra, ADR-037).
- **Área:** motor y protocolo (`apps/arena-engine/src/protocol-server.ts`)
- **Detectado:** 2027-01-01, con la misma prueba
- **Evidencia:** si la batalla acaba en `technical_limit` o falla su grabación, `winner` es nulo y `finish()` envía `outcome: "loss"` a los dos bandos. El protocolo no tiene un valor para «sin resultado».
- **Problema:** sólo afecta al aviso final que recibe el bot. La plataforma guarda bien la batalla: sin ganador, sin puntos y sin Elo.
- **Mitigación:** la guía de bots lo avisa.
- **Solución prevista:** añadir el valor que falta al protocolo junto con el «sin resultado» del [ADR-037](../adr/ADR-037-reglamento-equipos-v11.md).
- **Condición de cierre:** ningún bot recibe `loss` en una batalla sin ganador, con su prueba.

<a id="td-094"></a>
## TD-094 — Las acciones de terceros de la CI no están fijadas

- **Estado:** ABIERTA
- **Prioridad:** P2
- **Planificación orientativa:** dificultad pequeña; versión V1.2.
- **Área:** CI / seguridad
- **Detectado:** 2027-01-01, auditoría posterior a V1 (lectura de código)
- **Evidencia:** Sí. Todas se usan por etiqueta, que su autor puede mover, y no hay renovación automática. Dos flujos pueden publicar imágenes del proyecto. Dónde: `.github/workflows/*.yml` (65 usos de 11 acciones externas, ninguno por huella); permiso `packages: write` en `ci.yml:298` y `runtimes-publish.yml:37`. En `.github/` no hay configuración de Dependabot ni de Renovate.
- **Problema:** Es la forma habitual de usarlas y nunca se revisó. Si una acción se viera comprometida, podría publicar imágenes alteradas con el nombre del proyecto.
- **Solución prevista:** Fijar cada acción por su huella y activar avisos de actualización.
- **Condición de cierre:** Una comprobación de CI que rechace cualquier acción externa sin huella.

<a id="td-095"></a>
## TD-095 — Las imágenes de terceros no se escanean ni se renuevan

- **Estado:** ABIERTA
- **Prioridad:** P2
- **Planificación orientativa:** dificultad media; versión V1.2; relacionada con [TD-031](#td-031) (misma obra).
- **Área:** Seguridad / imágenes
- **Detectado:** 2027-01-01, auditoría posterior a V1 (lectura de código)
- **Evidencia:** Sí. El control de vulnerabilidades sólo mira las imágenes propias. El propio compose anota que PostgreSQL 16.15 es una versión de seguridad y sigue fijada la 16.14. Dónde: `infrastructure/docker-compose.yml:734,748` (PostgreSQL), `:702` (Redis) y `:1075-1261` (observabilidad, por etiqueta); `infrastructure/scripts/scan-service-image.sh`.
- **Problema:** El escaneo se añadió al construir las imágenes, y éstas no se construyen aquí. La base de datos puede llevar vulnerabilidades conocidas sin que nada avise. No se ha escaneado, así que no se sabe cuáles.
- **Solución prevista:** Escanear también esas imágenes, fijar las de observabilidad y actualizar PostgreSQL en una ventana.
- **Condición de cierre:** El control incluye todas las imágenes del compose. Una imagen nueva sin escanear pone la CI en rojo.

<a id="td-096"></a>
## TD-096 — Las sesiones caducadas no se borran nunca

- **Estado:** ABIERTA
- **Prioridad:** P3
- **Planificación orientativa:** dificultad pequeña; versión V1.2.
- **Área:** API / privacidad
- **Detectado:** 2027-01-01, auditoría posterior a V1 (lectura de código)
- **Evidencia:** Sí. Buscando órdenes de borrado en el código de la API, los workers y el servicio de replays no hay ninguna para las sesiones ni para su historial de renovación. Guardan dirección de red y navegador. Dónde: `apps/api/src/db/migrations.ts:60-71,594-601`; `apps/api/src/routes/auth.ts:134,146,438`.
- **Problema:** Se revocan, pero no se retiran. Datos personales guardados sin plazo y tablas que sólo crecen. El tamaño real no se conoce.
- **Solución prevista:** Borrar cada día las sesiones caducadas hace más de un plazo configurable, sin perder la detección de un código robado y reutilizado.
- **Condición de cierre:** Una sesión vencida desaparece pasado el plazo y una viva no. Reutilizar un código antiguo sigue cerrando la sesión.

<a id="td-097"></a>
## TD-097 — Crear un bot en un equipo mientras se sale de él

- **Estado:** ABIERTA
- **Prioridad:** P3
- **Planificación orientativa:** dificultad pequeña; versión V1.1.
- **Área:** Equipos / bots
- **Detectado:** 2027-01-01, auditoría posterior a V1 (lectura de código)
- **Evidencia:** Sí, por lectura del código; no se ha reproducido. Crear un bot comprueba la pertenencia al equipo sin reservarla. Añadir un bot existente sí la reserva. Dónde: `apps/api/src/routes/bots.ts:315-332`; el camino correcto está en `apps/api/src/routes/teams.ts:301-310`.
- **Problema:** La comprobación se hace antes de la transacción que crea el bot. Un bot podría quedar en un equipo del que su dueño acaba de salir. Muy improbable. Estaba anotado en TD-041 como fuera de alcance, sin ficha.
- **Solución prevista:** Mover la comprobación dentro de la transacción, con la misma reserva que al añadir.
- **Condición de cierre:** Una prueba con las dos operaciones a la vez: nunca queda un bot en un equipo ajeno.

<a id="td-098"></a>
## TD-098 — Dos servicios en marcha sin función propia

- **Estado:** ABIERTA
- **Prioridad:** P3
- **Planificación orientativa:** dificultad media; versión V1.2; relacionada con [TD-074](#td-074).
- **Área:** Infraestructura
- **Detectado:** 2027-01-01, auditoría posterior a V1 (lectura de código)
- **Evidencia:** Sí. `bot-manager` sólo contesta a su salud y a su versión. `arena-engine` hace lo mismo, salvo la ruta antigua, que está apagada. El trabajo real lo hacen los dos workers. Dónde: `apps/bot-manager/src/main.ts`; `apps/arena-engine/src/service.ts`; los consultan `apps/api/src/services/platform-checks.ts:82,84` y la configuración de Prometheus.
- **Problema:** Su función pasó a los workers y a las librerías. Memoria, imágenes y comprobaciones para nada. No se ha medido cuánta memoria.
- **Solución prevista:** Retirarlos del despliegue y conservar su código como librería.
- **Condición de cierre:** Batalla y validación de un bot, de punta a punta, sin los dos servicios.

<a id="td-099"></a>
## TD-099 — Referencias a documentos que ya no existen

- **Estado:** ABIERTA
- **Avance 2027-01-01:** corregidos los README de paquete. Los comentarios y mensajes del código, de la CI y de `infrastructure/.env.example` siguen igual: se cambiarán en un PR aparte, porque el de esta auditoría sólo toca documentación. El prototipo v1 (`docker-compose.demo.yml`) no se toca.
- **Prioridad:** P4
- **Planificación orientativa:** dificultad pequeña; versión V1.1.
- **Área:** Documentación
- **Detectado:** 2027-01-01, auditoría posterior a V1 (lectura de código)
- **Evidencia:** los comentarios de varios ficheros remiten a `docs/despliegue.md` y a la antigua carpeta `docs/ops/`. Dónde: `.github/CODEOWNERS:11`; `.github/workflows/ci.yml:1012,1020,1036,1053` y `acceptance.yml:6`; `infrastructure/docker-compose.yml:25,29,118`; `infrastructure/.env.example:5,16`; `infrastructure/scripts/init-secrets.sh:2,404`; configuración de la entrada, `apps/api/src/middleware/proxy-trust.ts:5` y `acceptance/`.
- **Problema:** La documentación se reorganizó y los comentarios no. Quien instala u opera acaba en un enlace muerto.
- **Solución prevista:** Sustituirlas por la ruta actual, según `docs/DOC-MIGRATION-MAP.md`.
- **Condición de cierre:** Una comprobación de CI: toda ruta `docs/…` citada en el código existe.
