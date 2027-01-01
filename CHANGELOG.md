# Changelog

Todos los cambios relevantes de este proyecto se documentan aquí.
El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el proyecto
adopta [Versionado Semántico](https://semver.org/lang/es/) a partir de la 0.5.0.

## [Sin publicar]

### Añadido
- Administración → **Ajustes**: apagar la verificación en dos pasos en toda la plataforma. Apagada, se entra sólo con el
  email y la contraseña; no se borra nada y se puede volver a encender (ADR-038). Contrato de API 0.50.0.
- Bots: el dueño retira una versión publicada desde **Versiones y build**, con una confirmación que explica qué pasa
  con las batallas, los equipos y los torneos (#382).
- Administración → **Versiones no elegibles**: todas las versiones de la plataforma que ya no pueden jugar, con su
  motivo y filtros (#382).
- Torneos: clasificación por equipos en la ficha, y al crear uno se eligen los mapas, el presupuesto, las partidas por
  enfrentamiento y la fecha prevista de cierre, que la ficha enseña. Sin rellenarlos, nada cambia (#382).
- Mi cuenta: cambiar el nombre visible (#382).
- Administración → **Ajustes**: habilitar o deshabilitar la captura de bandera sin consola. Deshabilitada, las que ya
  estaban en la cola tampoco se ejecutan: esperan sin perderse y se juegan al habilitarla (#383).
- Administración → **Streaming**: elegir el control de tasa, constante o con techo, para la siguiente emisión (#383).
- Administración → **Backups**: cambiar la hora de la copia diaria y los días de replays que entran en ella, sin
  recrear el contenedor ni saltarse o repetir la copia del día (#383).
- Batallas y cola: **Cargar más** recorre todas las batallas y todos los trabajos (#382).
- Administración → **Auditoría**: filtros por acción, autor y fecha, detalle de cada entrada y **Cargar más** hasta el
  principio del historial. Lo que no es seguro enseñar no sale, y se dice cuántos datos son (#384).
- Administración → **Versiones y comprobaciones**: qué versión corre cada servicio y el último resultado conocido de
  copias, ensayo de restauración y migraciones, con su fecha. Lo que no se puede comprobar desde la web se dice (#384).
- Administración → **Ajustes**: abrir o cerrar el registro de cuentas, al momento. Sigue abierto mientras no se cambie
  (#385).
- Administración → **Usuarios y seguridad**: crear cuentas, también con el registro cerrado. El administrador entrega a
  mano un enlace de activación de un solo uso, que puede regenerar o revocar y cuya caducidad se elige en Ajustes; la
  persona pone su contraseña. No hace falta correo. **Trae la migración 037** (#385).
- Ficha del bot: cambiarle el nombre, y sección **Puntuación** con su evolución por temporada y modo (#386).
- Replays: **Comprobar integridad** dice si es correcto, está alterado o no se puede verificar (#386).
- Torneos: **Simular el torneo** comprueba el calendario y enseña el informe, sin crear batallas (#386).
- Mi cuenta: exportar e importar bots y equipos en un fichero compatible con el script de siempre (#386).
- Administración → **Catálogo y mapas**: reglas de plataforma (presupuesto y categorías prohibidas), con vista previa.
  Lo ya creado no cambia (#386).
- Administración → **Ajustes**: límites de registro, inicio de sesión, versiones por hora y espectadores, sin reiniciar.
  De fábrica son los de siempre (#386).
- Administración → **Replays**: la simulación de limpieza se puede recorrer entera, no sólo los 50 primeros (#386).
- Con los replays públicos activados, un visitante sin cuenta ve la lista en **Replays** (#386).
- Torneos: máximo de partidas por enfrentamiento (10) y de batallas por torneo (150), configurables en Administración →
  **Ajustes**. El formulario enseña cuántas batallas saldrían y una duración estimada, y la ficha, las que salen con lo
  inscrito. Un torneo que llega a su máximo no admite más inscripciones. Los ya creados no cambian (#391).
- Estado y avisos: el worker que valida los bots, con su señal, el trabajo en curso y la espera de la cola. **Trae la
  migración 036** (#384).
- Equipos: invitar desde la web. La persona ve un aviso al entrar y acepta, con el código que le da quien la invita, o
  rechaza; el capitán puede cancelar. También abandonar un equipo y nombrar a otro capitán, y el administrador gestiona
  cualquier equipo. **Trae la migración 038** (#395).

### Corregido
- Torneos: ya no se crea uno con un ruleset de otro modo, cuyas batallas fallaban todas (#391).
- Batallas: un bando con todos sus bots descalificados pierde; antes podía empatar o ganar por puntos. Motor 0.6.0, que
  sigue verificando los replays de 0.5.0 con su resultado original (ADR-036).
- Ranking: Deathmatch por equipos ya tiene clasificación, también con los torneos ya jugados.
- Mapas: el generador respeta los modos pedidos y rechaza los que no existen.
- Un doble envío ya no da un error interno: al registrarse, o al crear o renombrar un equipo, avisa de que el correo o el
  nombre está en uso; al guardar un loadout o un mapa nuevo, se guardan los dos (TD-013, #393).
- `smoke.sh` comprueba de verdad el gateway, la API, la base de datos y la web. `/api/healthz` responde 404 en vez de la
  página web con 200, y `/grafana/` sin Grafana, 404 en vez de 502 (TD-020, #393).
- Cambiar el nombre de un bot por uno que ya tienes da un aviso claro en vez de un error interno (#386).
- Auditoría y Replays: al pasar de página ya no se repite la primera (auditoría) ni se saltan filas creadas en el mismo
  milisegundo (replays, TD-084) (#384).
- Estado y avisos: si falla **Actualizar**, los datos anteriores siguen en pantalla con un aviso (#384).
- Batallas y cola: al pasar de página ya no se saltan filas creadas en el mismo milisegundo (#382).
- Torneos: crear uno con unas partidas por enfrentamiento, una fecha de cierre o unos mapas no válidos responde 400;
  antes, 500 o se guardaban tal cual (#382).
- Emisión: bitrate constante también con la escena quieta, para que YouTube no avise de bitrate bajo
  (`STREAM_RATE_CONTROL`) (#372).
- Batallas y cola: reencolar una batalla de un modo deshabilitado responde 409 `mode_disabled`, y la fila muestra
  el modo. La validación de un bot pendiente de revisión se puede descartar, y su dueño puede reenviarla (#376).
- Builds de bots: un worker lento ya no reabre un trabajo descartado ni un build cerrado, y un build que no se
  puede cerrar acaba pendiente de revisión en lugar de reclamarse sin fin (#376).
- Torneos: quien administra el torneo ve en la ficha qué inscripciones no compiten y por qué, y puede excluirlas
  para cerrar; los mensajes del cierre ya no remiten a la API (#377).
- Builds de bots: un corte de la base de datos ya no termina el worker, que espera, se recupera y no repite el
  trabajo ni gasta un intento. Un build que mata al proceso deja de repetirse al agotar sus intentos y queda
  pendiente de revisión. El servicio atiende la señal de parada (TD-081, #381).
- Workers: una conexión que la base de datos corta mientras se abre cuenta como corte. Antes terminaba el worker de
  builds (TD-081).
- Torneos: crear uno por equipos sin reglas responde 400 `rules_required`; antes nacía sin tamaño de equipo y admitía
  bots sueltos. Los que ya existen siguen igual (#310).
- Bots: el WELCOME ya no puede anunciar una visión compartida que no existe (`sharedTeamVision` es siempre `false`,
  y un ruleset nuevo que la pida se rechaza) (#232).
- Bots: pedir una utilidad (`utility`) ya no se ignora en silencio: se rechaza con `utility_unavailable` y el resto
  de la orden se aplica. Los replays ya grabados se verifican igual (#233).
- Estadísticas: los disparos y la precisión ya no se alteran cuando el motor rechaza otra parte de la orden (encender
  un módulo, radio o utilidad) sobre la ranura del arma (#380).
- Bots: enviar una versión a validación es todo o nada. Un corte a mitad ya no la deja «validando» sin nadie que la
  termine (TD-082, #388).
- Worker de batallas: un corte de la base de datos se registra una vez, igual que su recuperación, y mientras dura el
  servicio deja de darse por sano (TD-083, #388).
- Torneos y ranking: tres o más empatados a puntos que se han ganado en círculo tienen un orden fijo: balance de
  directos entre ellos, diferencia e inscripción. Vale también para las
  clasificaciones ya existentes que tengan un círculo; los puntos y los campeones guardados no cambian (TD-069, #388).
- Replays: «Abortada o con incidencia» incluye las batallas detenidas por el límite técnico o por el tope de grabación
  (TD-071, #388).
- Listados: un filtro mal formado ya no se presenta como «cursor inválido» (TD-067, #388).
- Ayuda de Streaming: explica que el bitrate recomendado se puede cambiar; decía que se ajusta solo (#388).
- Validación de la V1: quien crea una batalla de práctica la ve siempre, aunque ningún bot sea suyo; un bot público con
  su versión congelada por un torneo se puede elegir como rival; subir un fichero con el formulario mal formado da 400,
  no 500; cerrar las inscripciones pide confirmación; la ficha de un torneo no arrastra avisos ni permisos del anterior;
  el Ranking redondea; consta el tamaño de las copias; Moderación enseña el dueño y busca (#398).
- Web: la copia encargada en **Backups** aparece en la lista en cuanto termina; **Mapas** distingue los retirados; el
  cuadro de un torneo por equipos agrupa a los compañeros; estados de cola, replays y copias en palabras; y el consejo
  correcto para un bot cuya última versión está retirada.
- Emisión: la barra de Google Translate ya no sale en el vídeo. La autoprueba de la imagen del streamer mira el vídeo y
  falla si el navegador pinta algo encima de la página.
- Visor: un bot destruido ya no aparece con la bandera en la mano y la prórroga se anuncia con palabras. La ayuda y la
  guía de bots dicen que la radio tiene alcance, como ya hacía el motor.

### Cambiado
- Streaming: el límite de CPU del retransmisor pasa de 3 a 4,5, con la misma prioridad baja. Grabando una 4v4 a 1080p30
  se pierden menos fotogramas, aunque una de tres pruebas pasó del 1 % admitido.
- Equipos: ya no se añade a nadie directamente por su correo, tampoco como administrador. Quitar a un miembro retira
  además la inscripción del equipo en los torneos abiertos donde contaba con sus bots (#395).
- Contrato de API (OpenAPI) 0.39.0, aditivo: `battleMode` en los trabajos de la cola (#376).
- Contrato de API (OpenAPI) 0.40.0: `enterTournament` responde 404 a un bot inexistente, con id mal formado o que
  quien pide no puede ver (antes 400 o 403) (#377).
- Contrato de API (OpenAPI) 0.41.0: `rules` es obligatorio al crear un torneo por equipos, y la auditoría de batalla y
  los torneos no llevan las semillas hasta el final (#310, #264).
- Contrato de API (OpenAPI) 0.42.0, aditivo: cuatro ajustes nuevos, `heldBy` en batallas y trabajos, `heldByMode` en el
  estado de la cola y lo que aplican el streamer y el servicio de copias (#383).
- Contrato de API (OpenAPI) 0.43.0, aditivo: `GET /admin/platform-checks`; filtros, `cursor` y detalle en
  `GET /admin/audit-log`; `builds` y `version.buildWorker` en `GET /admin/overview` (#384).
- Migración 036, aditiva: `service_heartbeats` admite también `bot-build-worker` (#384).
- Compose: el `tournament-worker` recibe `S9_CTF_PRACTICE_ENABLED`, como la API (#383).
- Contrato de API (OpenAPI) 0.46.0: `result=aborted` incluye las batallas detenidas sin resultado (#388).
- Contrato de API (OpenAPI) 0.48.0: límites de tamaño de los torneos, `creationLimits` y `battlePlan` (#391).
- Contrato de API (OpenAPI) 0.49.0, aditivo: `q` y `ownerName` en `GET /bots`, y 400 y 413 al importar un mapa (#398).
- `map-service` deja de ser un servicio: `production` tiene uno menos y los mapas funcionan igual. Al actualizar hay
  que quitar su contenedor una vez (TD-017, ADR-034).

### Seguridad
- El repositorio ya no contiene direcciones reales ni el dominio de la instalación, y la CI se para si entra una dirección
  sin justificar (TD-008).
- Equipos: invitar no revela si un correo tiene cuenta, y nadie entra sin aceptar (TD-041) (#395).
- Inscribir en un torneo ya no revela si un bot privado existe (#247, #377).
- La semilla de una batalla sólo se publica cuando termina, y el lote de un torneo, cuando termina el torneo; antes se
  veían con batallas por jugar. El compromiso sigue siendo público, y la web explica por qué falta la semilla (#264).
- Dependencias: `vite` 8.1.7, `parse5` 8.1.1 y `semver` 7.8.6 (sólo la última llega a producción,
  en las imágenes de Node) (#375).
- Imágenes de servicio: Node 22.24.0, nginx 1.30.9 y Alpine 3.24.4 (3.22.8 en el streamer), fijadas por digest, y sin
  npm dentro. La CI escanea cada una y se para si hay una vulnerabilidad crítica con arreglo. Los servicios arrancan sin
  `npx` y paran al momento (TD-031).
- Runtime de bots de Node: `ws` 8.23.4. Los bots ya publicados lo usan sin recompilarse; hay que descargar la imagen
  nueva y reinstalar la lista del proxy de Docker (`docs/operations/upgrades.md`).
- Dependencias: `ws` 8.23.4, por cuatro avisos de denegación de servicio que alcanzan a los puertos que ven los bots y
  los espectadores, y `js-yaml` 4.3.3, sólo de desarrollo (#390).
- **Paso previo al desplegar:** los tickets de espectador llevan un secreto propio (`spectate_ticket_secret.txt`, que crea
  `init-secrets.sh`), y el proceso que juega las batallas ya no recibe el de las sesiones. Sin el fichero, la API y el
  `tournament-worker` no arrancan (TD-043, #389).
- La carpeta de secretos queda en 0700, y `readiness` falla si el `.env` o los secretos están abiertos a otros usuarios
  del servidor (TD-060, #389).
- Un bot ya no llega al WebSocket de espectador ni a las métricas: cada puerto escucha sólo en su red. `arena-engine`,
  que no juega batallas, sale de la red de los bots y de la del proxy de Docker (TD-033, capa 1, #389).
- **Paso previo al desplegar:** cada servicio entra en PostgreSQL con su propio usuario y los permisos justos. Los que
  tratan con bots no alcanzan contraseñas, sesiones, tokens ni claves de streaming. Hay que crear cuatro secretos con
  `init-secrets.sh` y ejecutar `docker compose run --rm db-setup`, que ahora también es quien migra (TD-033, capa 2,
  #392).
- Las imágenes de servicio parten de bases al día, sin npm ni dependencias de desarrollo: la de la API baja de 690 a unos
  215 MB. La CI bloquea las que tengan una vulnerabilidad crítica con arreglo. Ya no se pueden lanzar pruebas dentro de
  ellas (TD-031, #397, #401).

### Problemas conocidos
- Los defectos abiertos están en `docs/roadmap/known-issues.md` y `docs/roadmap/v1-roadmap.md`.

## [0.5.0] - 2026-12-04

Desplegada sin etiqueta de git (`966ba1b3`; API y web en `4e2fe305` desde el 2026-12-06,
y el streamer en `dd93b003` desde el 2026-12-23).
Motor 0.5.0 · Contrato de API (OpenAPI) 0.38.0 · Migración 035.

### Añadido
- Administración desde la web con un solo administrador: ajustes, usuarios y recuperación de cuentas,
  batallas y cola, copias y restauración, mantenimiento, estado y avisos, moderación, catálogo y mapas
  (#334, #347, #354, #356, #359, #361, #362, #364, #370, #371).
- Primer arranque en el navegador y kit de recuperación (#352); verificación en dos pasos (#351) y
  gestión de sesiones (#362).
- Replays incrementales S9R/1 con cuota, retención, papelera y exportación
  (#332, #333, #340, #345, #346, #355, #357).
- Torneos por invitación (#350).
- Torneos: cancelación segura (`cancelTournament`): `draft|open` pasan a `cancelled` de forma
  terminal, idempotente y auditada; `closed` (salvo en modos excluidos), `running` y `finished` devuelven 409 (#289).
- Torneos por equipos: inscripción atómica del equipo completo (`enterTournamentTeam`,
  migración 022 `entries.team_id`); o entran todos los miembros o ninguno (#290).
- Exportación e importación portable de bots y equipos entre instalaciones
  (`scripts/portable/portable.mjs`: export, import, verify; formato versionado con
  checksums, verificación previa y sin secretos) (#300).
- Motor 0.5.0 (ADR-024): proyección pública con identificadores públicos y equipamiento
  privado, daño/blindaje/torreta en montura, replay v2 con `stateHash` completo y RNG con
  nombre, `armorBroken` público, política de reaparición `all_alive_participants`,
  catálogo veraz (`weapon.rangeM`, `radio.rangeM` reales) con puerta de contrato (#293, #294).
- Ajustes de ejecución del servicio de torneos configurables:
  `TOURNAMENT_WORKER_CONCURRENCY` y `TOURNAMENT_WORKER_CPU_SAMPLE_MS` (#297).
- Cierre de inscripciones exige un mínimo de 2 participantes (#299, #301).

### Cambiado
- Muestreo de CPU de contenedores: de 500 ms a 2 s, una petición en vuelo por contenedor
  y sólo contenedores vivos (#297).
- Tiempo máximo de batalla proporcional a los ticks máximos del ruleset
  (`ceil(maxBattleTicks × ms × 1,25) + 15 s`) en lugar de un margen fijo; avisa si se recorta
  al techo del temporizador (#298).
- Ciclo de vida de batalla: cierre único de recursos, reaper, proxy acotado, display a
  demanda (#270, #294).
- Las acciones de gestión de torneos comprueban la propiedad y no sólo el rol (ver
  Seguridad). `GET /tournaments/{id}` añade `viewerCanManage` (#292).

### Corregido
- El rol `organizer` queda acotado a sus torneos (#306, #311) y `GET /bots?ownerId` valida el
  identificador (#305, #313).
- El bye ya no cuenta como victoria (#328). `budgetCredits` se aplica con una sola fuente de coste (#322).
- Un timeout de batalla con el motor ya en marcha se clasifica `battle_timeout` (un único
  reintento) y no `engine_start_failure` (3 reintentos de la batalla entera) (#298).
- Los errores de conexión a la base de datos se clasifican por su origen y se reintentan
  en lugar de ir a revisión manual (#298).
- Una batalla fallida de forma definitiva cierra su emparejamiento y el torneo termina;
  rescate idempotente de torneos atascados (#299).
- Espectador con retardo anti-coaching: latidos sin retardo y vigilancia coherente (#282);
  la emisión sigue la línea temporal pública retrasada (#284).
- Emisión en blanco del streamer y destino de emisión inválido (#260, #278, #274).
- Reutilización de versiones `frozen` en varios torneos (#283).

### Seguridad
- `POST /run` de `arena-engine` bloqueado y secreto interno retirado de la API (#344).
- Batallas de captura de bandera deshabilitadas y excluidas de los torneos, igual que el control de
  zona en torneos (#331, #337).
- Dependencias: `ws` 8.23.0 y `cross-spawn` 7.1.2 (#368).
- Autorización horizontal en torneos: `closeEntries`, `dryRunTournament` y la exclusión de
  inscripciones por el organizador exigen ser el creador del torneo o personal de
  moderación; antes bastaba con el rol de organizador (#292).
- `infrastructure/scripts/init-secrets.sh` ya no sigue enlaces simbólicos ni escribe en directorios
  ajenos (TD-064, #169).
- Dependencias: `vitest` 4.1.12 y `fast-uri` 3.1.9 (esta última en producción) (#296).
- Replay crudo restringido y proyección pública de competición (#259); visibilidad pública
  segura de bot, código y retransmisión (#244).

### Anterior a 0.5.0 (resumen)
Streaming real con relé RTMP y credenciales selladas (#227, #242, #250), partidas por
equipos 4v4 con radio aislada por equipo (#234), clasificación de temporada (#220, #229),
documentación consolidada por audiencia (#226, #228, #235).

[Sin publicar]: https://github.com/pjclavero/s9-ai-arena/compare/966ba1b3...main
[0.5.0]: https://github.com/pjclavero/s9-ai-arena/commit/966ba1b3
