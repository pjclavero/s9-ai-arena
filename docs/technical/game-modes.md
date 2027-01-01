# Modos de juego y rulesets

## Resumen

El motor implementa **7 modos** (`GameModeId`), configurados por **9 rulesets** del motor (`RULESETS`). La plataforma (API, BD, web y validador de mapas) sólo conoce **4** de esos modos: `deathmatch`, `team_deathmatch`, `capture_the_flag` y `zone_control`. `last_man_standing`, `domination` y `juggernaut` existen sólo en el motor (tests, CLI, simulador local y SDK). No hay forma de jugarlos desde la API ni desde la web.

Además, la plataforma tiene un **segundo catálogo de rulesets**: la tabla `rulesets` de la BD. Desde FC-C, el contenido base siembra **uno por cada modo de plataforma**, enlazado explícitamente con el motor (`config.engineRulesetId`) y con su modo (`config.mode`).

La web ya **no tiene ids de ruleset**: los pide a `GET /rulesets`. Eso cierra el `400 rulesetId desconocido` de la web ([TD-003](../roadmap/technical-debt.md#td-003)).

## Índice

- [Qué es](#qué-es)
- [Cómo funciona](#cómo-funciona)
- [Inventario de modos](#inventario-de-modos)
- [Inventario de rulesets del motor](#inventario-de-rulesets-del-motor)
- [Los dos catálogos de rulesets](#los-dos-catálogos-de-rulesets)
- [Compatibilidad con mapas](#compatibilidad-con-mapas)
- [Estado de implementación por capa](#estado-de-implementación-por-capa)
- [Errores / limitaciones](#errores--limitaciones)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

## Qué es

- **Modo**: lógica de puntuación, objetivos y fin de partida (clase `GameMode` en `apps/arena-engine/src/sim/modes.ts`).
- **Ruleset del motor**: datos que parametrizan el modo, como límite de tiempo, puntos para ganar, respawn, fuego amigo y presupuesto (`packages/game-rules/index.ts`). Lo que haga cada ruleset se lee del ruleset, no del código del modo.
- **Registro de modos** (`MODE_REGISTRY`): equipos mínimos y máximos, política de respawn, requisitos del mapa y desempate. `createMode()` lo aplica siempre: una combinación incompatible **no crea la batalla**.

## Cómo funciona

Ruleset base que heredan todos (`packages/game-rules/index.ts:124-133`):

| Campo | Valor base | ¿Lo aplica el motor? |
|---|---|---|
| `timeLimitTicks` | 9000 (5 min a 30 Hz) | Sí (fin por tiempo) |
| `scoreToWin` | 3 | Sí (salvo LMS) |
| `friendlyFire` | false | Sí (proyectiles, explosiones, minas) |
| `respawn` | `{enabled:true, delayTicks:150, rearmPolicy:"all_alive_participants"}` | Sí (paso 7 del bucle; ver «Rearme al reaparecer») |
| `maxConsecutiveTimeouts` | 20 | Sí (descalifica) |
| `budgetCredits` | 1000 | Lo valida el validador de loadout. El motor sólo lo propaga |
| `sharedTeamVision` | false | **No implementado**. `loadRuleset` rechaza cualquier valor que no sea `false`, y el WELCOME anuncia siempre `false` (`EFFECTIVE_SHARED_TEAM_VISION`). Los replays y copias de reglas ya guardados no se comprueban: se cargan igual ([ADR-026](../adr/ADR-026-anuncios-sin-efecto.md)) |
| `disconnectGraceTicks` | 60 | **Ningún código lo lee** |
| `spectator` | — | Lo usa el gateway de espectador (niebla y retardo) |
| `match` | — | Sólo lo lee `MatchRunner` (`match.ts`), que **no usa la plataforma** |

Antes que nada, la descalificación (`battleWinner`, [ADR-036](../adr/ADR-036-motor-0-6-0-descalificacion.md)): un bando con todos sus bots descalificados no puede ganar; si sólo queda otro, gana en ese tick, y si no queda ninguno hay empate.

Ganador por defecto (`BaseMode.winner`):

1. Un equipo alcanza `scoreToWin`.
2. Se agota el tiempo: gana la mayor puntuación, con empate si hay igualdad.
3. Sin respawn y con un solo equipo vivo, gana ese equipo; si no queda nadie vivo, empate.

## Rearme al reaparecer (`RESPAWN_REARM_POLICY`, OLA2-G3)

Decisión del usuario (2026-11-12): una batalla válida con respawn no debe quedar estancada porque los supervivientes agoten su munición de forma irreversible. La munición es por vehículo (rondas de los módulos `ammo`, cargas de los módulos `mine`) y no hay otro reabastecimiento en la arena. La regla es un DATO del ruleset, no un `if` por modo:

| `respawn.rearmPolicy` | Qué se rearma cuando un vehículo reaparece |
|---|---|
| `self` | Sólo el que reaparece (comportamiento anterior a G3). Es también el valor efectivo si el campo falta o si no hay respawn. |
| `all_alive_participants` | El que reaparece y TODOS los vehículos vivos y no descalificados, de cualquier bando. **Valor por defecto** de todos los rulesets del catálogo con respawn y de `engineRulesetFor` (presets y personalizado con respawn limitado o ilimitado). |

- **Tipos y validación:** `RespawnRearmPolicy`, `RESPAWN_REARM_POLICIES`, `DEFAULT_RESPAWN_REARM_POLICY`, `respawnRearmPolicyOf()` y `respawnRearmPolicyProblems()` en `packages/game-rules/index.ts`. `modeMapIncompatibilities` (motor) rechaza un valor desconocido y la política declarada con `respawn.enabled: false`: la batalla no se crea.
- **No la elige el jugador:** el personalizado prohíbe `rearmPolicy` (`CUSTOM_FORBIDDEN_FIELDS`, error `forbidden_field`), igual que el resto de reglas de munición. Por eso NO está en `RulesParams`: la fija `engineRulesetFor` y viaja en la copia inmutable (`engineRuleset`).
- **Semántica:** rearmar = munición al MÁXIMO de catálogo (`m.ammo = rounds`, `m.charges = charges`), asignación y no suma: idempotente, nunca por encima del máximo. No repara módulos, no recarga energía ni reinicia cooldowns.
- **Orden dentro del tick:** PASO 5 (combate) → PASO 6 (reglas del modo, puntuación y fin) → PASO 7 (reapariciones de todos los vehículos cuyo `respawnAtTick` vence, en el orden de `this.vehicles`) → **rearme** (una sola pasada si en el PASO 7 reapareció al menos uno, aunque sean varios) → PASO 8 (snapshot y hash). Un vehículo que muere en el PASO 5 de ese mismo tick no está vivo y no se rearma; una batalla que el PASO 6 da por terminada no llega al PASO 7.
- **Determinismo y replay:** el rearme cambia la munición de los vehículos, que entra en el componente `vehicles` del `stateHash`. La política viaja SIEMPRE explícita en la cabecera del replay y del checkpoint (`header.ruleset.respawn.rearmPolicy`): `buildHeaderV2` escribe la política EFECTIVA aunque la config en vivo la deje implícita (`rulesetForHeader`), de modo que la re-simulación no depende de ningún valor por defecto del motor que la lea. `verify()`/`verifyAndRecompute()`/`restoreCheckpoint()` rechazan una cabecera con respawn y sin política (`rules_incomplete`) o con un valor no admitido (`rules_invalid`), y `configFromHeader` (reconstrucción, también la de `resimulateWithEvents`) lanza en lugar de completarla. Cambiar la política en la cabecera hace divergir la verificación (tests `respawn-rearm.test.ts`; mutantes en `scripts/hardening/g3-rearm-mutants.py`). El ruleset no entra en el `stateHash`: declarar la política no cambia ningún hash. No se emite evento: la munición es privada (D-B1), y no hay evento público nuevo.
- **Bots:** el WELCOME envía `rules.respawn` tal cual, así que el bot recibe `rearmPolicy` (añadido a `welcome.schema.json` y a los tipos generados del SDK de JavaScript).
- **Sin respawn** la munición es finita. Si se agota, la batalla sigue hasta `timeLimitTicks` y se resuelve con el desempate del modo (ver el diagnóstico de `tdm_4v4_norespawn` justo debajo).

### Batallas sin respawn que llegan al límite de tiempo (`tdm_4v4_norespawn`)

El escenario de anclas `tdm_4v4_norespawn` (`rules-respawn-tiebreak.test.ts`, `tdm_mvp@1` sin respawn, HunterBot, semilla `rules-seed`) ya no acaba por eliminación. Diagnóstico de G3: **no es munición**. Tras la última baja (tick 768) quedan 3 azules y 1 rojo, todos con radar y con munición (19-25 AP de 40) y sin un solo `no_ammo`. Desde el tick 800 ningún rival se acerca a menos de 58,58 m (el radar alcanza 50 m), no hay proyectiles en vuelo y los supervivientes acaban contra los bordes: el patrón de búsqueda de `HunterBot` no los reencuentra. El ancla corta a 6000 ticks; con el `timeLimitTicks` real (9000) la batalla termina por tiempo y el desempate del ruleset (más puntos, 3 a 1) da la victoria a azul. Lo fija un test de caracterización en `respawn-rearm.test.ts`.

La regla de rearme no aplica sin respawn. Cuando un modo sin respawn se queda sin munición, hoy termina por tiempo con desempate. Una regla aparte, por ejemplo `ammoExhaustionPolicy: "sudden_death_on_exhaustion"` (si todos los vivos se quedan sin munición útil, terminar en ese tick con el desempate del modo), queda **propuesta y sin implementar**: la decide el usuario.

## Inventario de modos

### `deathmatch`

- **Objetivo**: destruir vehículos rivales. Cada vehículo es su propio equipo.
- **Puntuación**: +1 al equipo del autor por cada kill de otro equipo (`onKill`).
- **Victoria**: `scoreToWin`, tiempo o último vivo (si no hay respawn).
- **Restricción**: si dos participantes comparten `team`, el constructor lanza un error: «deathmatch exige que cada vehículo sea su propio equipo…».
- **Mapa**: sin requisitos en el motor. El validador de mapas exige al menos 2 spawns.

### `team_deathmatch`

- **Objetivo**: kills por equipos.
- **Puntuación**: +1 por kill. Con fuego amigo, matar a un compañero da el punto a los rivales.
- **Victoria**: regla por defecto.
- **Mapa**: el validador exige spawns de al menos 2 equipos.

### `capture_the_flag`

- **Objetivo**: llevar la bandera rival a la base propia.
- **Reglas**: máquina de estados por bandera (`at_base`, `carried`, `dropped`, `returning`, `captured`):
  - se toma tocándola (2 m);
  - cae al morir el portador;
  - vuelve sola tras `flagReturnTicks`, o al tocarla su equipo;
  - con `requireOwnFlagAtBase`, no se puntúa si la bandera propia no está en base.
- **Puntuación**: +1 por captura.
- **Victoria**: regla por defecto.
- **Mapa**: exactamente 2 equipos y **una bandera y una base por equipo**.

### `zone_control` (incluye King of the Hill)

- **Objetivo**: ocupar zonas de captura.
- **Reglas**:
  - sólo puntúa una zona con **un único equipo dentro**; vacía o disputada, no puntúa nadie;
  - suma `zone.pointsPerTickHeld` por tick;
  - KotH es este mismo modo con una sola zona.
- **Victoria**: `scoreToWin` (500 en `zc_mvp@1`, 100 en `koth_mvp@1`) o tiempo.
- **Mapa**: mínimo 2 equipos y **al menos 1 zona `capture`**.

### `last_man_standing` (sólo motor)

- **Objetivo**: eliminación.
- **Reglas**: respawn **prohibido**. Las kills sólo sirven de desempate.
- **Victoria**: último equipo con vivos. Si se agota el tiempo, gana quien tenga más vivos y, después, más kills.
- **Rondas**: el nivel de varias rondas con cambio de lado (`lms_bo3@1`) vive en `MatchRunner`. **Ni el worker ni la API lo usan**: una batalla de plataforma sería una sola ronda.
- **Mapa**: mínimo 2 equipos.

### `domination` (sólo motor)

- **Objetivo**: mantener la propiedad de varias zonas permanentes.
- **Reglas**: la zona se toma estando solo dentro y **la propiedad persiste** al salir.
- **Puntuación**: `pointsPerTickPerZone` × zonas en propiedad.
- **Mapa**: mínimo 2 equipos y **al menos 2 zonas `capture`**.

### `juggernaut` (sólo motor)

- **Objetivo**: un vehículo marcado al que el resto puntúa destruir.
- **Reglas**: la marca rota al equipo que lo derriba; respawn **obligatorio**.
- **Puntuación**: 3 por derribar al marcado y 1 por cada kill del equipo del marcado (`jugg_mvp@1`).
- **Mapa**: mínimo 2 equipos.

## Inventario de rulesets del motor

| Id | Modo | Diferencias con la base |
|---|---|---|
| `dm_practice@1` | deathmatch | `scoreToWin` 5, **sin respawn** |
| `tdm_mvp@1` | team_deathmatch | `scoreToWin` 8 |
| `ctf_mvp@1` | capture_the_flag | `scoreToWin` 3; `ctf:{requireOwnFlagAtBase:true, flagReturnTicks:300}` |
| `zc_mvp@1` | zone_control | `scoreToWin` 500; 1 punto/tick |
| `koth_mvp@1` | zone_control | `scoreToWin` 100; 1 punto/tick |
| `lms_bo3@1` | last_man_standing | sin respawn, 6000 ticks, `match:{rounds:3, swapSides:true}` |
| `dom_mvp@1` | domination | `scoreToWin` 300; 1 punto/tick/zona |
| `jugg_mvp@1` | juggernaut | `scoreToWin` 3 |
| `skirmish_low@1` | team_deathmatch | presupuesto 600, 4500 ticks, `scoreToWin` 5 |

Correspondencia **modo → ruleset por defecto** usada por la plataforma (`MODE_DEFAULT_ENGINE_RULESET`, `apps/api/src/services/battle-ruleset-resolver.ts:53-61`):

| Modo | Ruleset |
|---|---|
| `deathmatch` | `dm_practice@1` |
| `team_deathmatch` | `tdm_mvp@1` |
| `capture_the_flag` | `ctf_mvp@1` |
| `zone_control` | `zc_mvp@1` |
| `last_man_standing` | `lms_bo3@1` |
| `domination` | `dom_mvp@1` |
| `juggernaut` | `jugg_mvp@1` |

`koth_mvp@1` y `skirmish_low@1` no son accesibles por modo en la plataforma.

## Los dos catálogos de rulesets

| | Rulesets del motor | Tabla `rulesets` (BD) |
|---|---|---|
| Dónde | `packages/game-rules/index.ts` | Migración `002`. El modo y el enlace al motor van en `config` (jsonb); no hace falta migración nueva |
| Contenido base | 9 ids `*@1` | `deathmatch-mvp`, `team-deathmatch-mvp`, `capture-the-flag-mvp`, `zone-control-mvp` (con `config.mode` + `config.engineRulesetId` = `dm_practice@1`, `tdm_mvp@1`, `ctf_mvp@1`, `zc_mvp@1`) y `mvp-default` (agnóstico, `mode: null`) |
| Quién lo siembra | — | `seedContent` = `cli.ts bootstrap`. Es idempotente (`onConflict ignore`), **no crea usuarios** y no sobrescribe un ruleset que un operador haya ajustado |
| Quién lo usa | Worker (por modo) y launcher real | La API: `GET /rulesets` (web), `POST /battles` y `POST /tournaments` (el id debe existir), `resolveBattleRuleset` (`config.engineRulesetId`) y `checkBattleContent` (`config.mode`) |

Los ids de la BD son **de la plataforma** y, a propósito, distintos de los del motor. El enlace va en `config.engineRulesetId`. Así, si la web volviera a enviar un id del motor, la API respondería `400` y el E2E se pondría rojo (mutación comprobada).

### `GET /rulesets`

`x-min-role visitor`, anónimo. Acepta `?mode=<modo>` (con un modo que no es de plataforma, `400`).

```json
{ "modes": ["deathmatch","team_deathmatch","capture_the_flag","zone_control"],
  "items": [ { "id": "deathmatch-mvp", "name": "Deathmatch (práctica)", "mode": "deathmatch",
               "engineRulesetId": "dm_practice@1", "budgetCredits": 1000, "forbiddenCategories": [] } ] }
```

Con `?mode=X` devuelve los de ese modo y los agnósticos (`mode: null`).

### `checkBattleContent` (para quien crea batallas)

`apps/api/src/routes/catalog.ts`: `checkBattleContent(db, {mode, rulesetId, mapId, mapVersion?})`. Es fail-closed y devuelve:

| Código | Estado | Cuándo |
|---|---|---|
| `mode_invalid` | 400 | El modo no es de plataforma |
| `ruleset_unknown` | 400 | El ruleset no existe en la BD |
| `ruleset_mode_mismatch` | 409 | `config.mode` es otro modo |
| `map_not_published` | 400 | El mapa o la versión no están publicados |
| `map_mode_unsupported` | 409 | El modo no está en `supported_modes` |

**Pendiente de B:** `createPracticeBattle` (`battles.ts`, área de B) todavía hace sus propias consultas y no comprueba ni el modo del ruleset ni el del mapa. La propuesta está en COORD y en el informe DEV-C.

## Reglas de batalla: presets, personalizado y copia inmutable (ADR-021/022, motor 0.4.0 y vigente en el 0.5.0)

- **Referencia de reglas y desempates:** [../user/rules.md](../user/rules.md) / `rules.json`, GENERADOS desde el registro (`scripts/generate-rules-doc.ts`; `packages/game-rules/rules-doc.test.ts` exige que estén al día).
- **Modelo:** `packages/game-rules/battle-rules.ts` (`RulesParams` con `game`/`ctf`/`maxRespawns`, `RULES_PRESETS` congelados con clave `id@versión`, `TIEBREAK_RULES`, `RULES_LIMITS`, `resolveRulesRequest`, `engineRulesetFor`, `checkComposition`, `statsProfileOf`). Compatibilidad mapa↔modo en `packages/game-rules/map-compat.ts`.
- **Motor 0.4.0 (ADR-022):** campos opcionales del `Ruleset`: `respawn.maxRespawns`, `timeoutTiebreak` (`score`/`alive`/`lives`/`respawns_left`/`kills`/`hull`) y `overtime` (`next_score_wins` + `maxTicks`). Desde la OLA 2 (enmienda de ADR-022) no hay compatibilidad con replays anteriores: `engine.reproduces` se eliminó y los replays 0.2.0/0.3.0 (y 0.4.0 previos al contrato) ya no se reproducen. La OLA 2 sube el motor a 0.5.0 ([ADR-024](../adr/ADR-024-motor-0-5-0-ola2.md)): un replay v2 de 0.4.0 da `engine_version_mismatch`. Eventos públicos `vehicle_eliminated` y `overtime_started` (no van a los bots).
- **API:** `POST /battles` y `POST /tournaments` aceptan `rules: { preset | "custom", teamSize, params? }` y guardan la copia en `battles.rules` / `tournaments.rules` (migración `016_battle_rules`); 400 `rules_required` (torneo `teams` sin `rules`, #310) / `rules_invalid` (incluye `forbidden_field`) / `rules_team_size`, 409 `rules_mode_mismatch` / `map_team_mismatch` / `map_mode_unsupported`, 422 `composition_invalid`. `POST /battles/rules-check` hace lo mismo sin crear. `GET /rulesets` añade `presets` (vigentes), `tiebreaks` y `custom` (límites y defectos, también de CTF). `GET /maps` añade `modeCompatibility`.
- **Worker:** con copia juega `rules.engineRuleset` con `rules.catalogVersion`; el scheduler copia la del torneo en cada batalla; sin copia (anteriores), el camino de siempre. El temporizador de contenedores usa `maxBattleTicks()` (tiempo + prórroga).
- **Stats:** con respawn limitado, `lives`, `respawnsRemaining`, `eliminated` por bot y `respawnsRemaining` por bando; `respawns` por bando siempre. `GET /battles/{id}/stats` añade `profile` (`elimination`, `limited_respawn`, `deathmatch`, `time`, `capture_the_flag`, `classic`).

## Compatibilidad con mapas

Hay tres comprobaciones distintas, que no se coordinan entre sí:

1. **Validador de mapas** (`apps/map-service/src/validate/mode.ts`). Revisa cada modo de `meta.supportedModes`, pero **sólo conoce los 4 modos de plataforma**.
2. **Motor** (`modeMapIncompatibilities`). Al crear la batalla comprueba equipos, respawn, banderas y bases, y número de zonas `capture`.
3. **API**: `checkBattleContent` comprueba `supported_modes` y el modo del ruleset y la llama `POST /battles` (`apps/api/src/routes/battles.ts:606`). La web de nueva batalla sólo ofrece los mapas que soportan el modo elegido.

Mapas del repositorio:

| Mapa | `meta.supportedModes` | Banderas/bases | Zonas `capture` | Juega en (motor) |
|---|---|---|---|---|
| `maps/mvp-arena-01.json` (v1) | capture_the_flag, team_deathmatch | 2/2 | 0 (2 zonas de daño) | deathmatch, team_deathmatch, capture_the_flag. **No** zone_control ni domination |
| `mvp-arena-02` v1 (contenido base, misma geometría) | deathmatch, team_deathmatch, capture_the_flag | 2/2 | 0 | Igual que la fila anterior |

Corregido en FC-C: el seed guardaba `supported_modes=["deathmatch"]` para `mvp-arena-01`, porque leía de la raíz del documento. Ahora lo deriva de `meta.supportedModes`, y `bootstrap` corrige esa columna en BD ya sembradas.

Ningún mapa de serie soporta `zone_control`. Para jugarlo hay que crear un mapa con una zona de captura en el editor.

## Estado de implementación por capa

| Modo | Motor | API práctica | Torneos (API/BD) | Web (crear batalla) | Web (torneo) | Validador mapas |
|---|---|---|---|---|---|---|
| deathmatch | Sí | Sí | Sí | Sí (202, E2E de navegador) | Sí | Sí |
| team_deathmatch | Sí | Sí | Sí | Sí (ruleset de la BD) | Sí | Sí |
| capture_the_flag | Sí | Según el ajuste de CTF (apagado de fábrica: `400 mode_disabled`) | No (`400 tournament_mode_not_allowed`) | Según el mismo ajuste | No | Sí |
| zone_control | Sí | Sí | No (`400 tournament_mode_not_allowed`) | Sí, con un mapa que tenga zona de captura | No | Sí |
| last_man_standing | Sí | No (`400 mode inválido`) | No (CHECK de BD) | No | No | No |
| domination | Sí | No | No | No | No | No |
| juggernaut | Sí | No | No | No | No | No |

En el visor, el HUD reconoce objetivos de bandera, zona y juggernaut (`apps/web/src/viewer/hud-model.ts`). El visor funciona en navegador: lo ejerce el golden path de CI ([TD-009](../roadmap/technical-debt.md#td-009), cerrada).

## Errores / limitaciones

- **Los bots deciden si persiguen objetivos**: los vehículos de plataforma los conduce el código de cada bot; un bot que no persiga banderas o zonas agota el tiempo y la batalla se decide por los desempates de la familia del modo ([rules.md](../user/rules.md)). La antigua observación sobre el stub `HunterBot` ya no aplica ([TD-002](../roadmap/technical-debt.md#td-002), cerrada).
- **Incompatibilidad de modo y mapa**: la API rechaza al crear un mapa que no declara el modo (409 `map_mode_unsupported`, `checkBattleContent`). Si aun así llegara al motor una batalla `zone_control` en un mapa sin zonas de captura, el motor lanza en `createMode` y el worker lo trata como fallo técnico: 3 reintentos y `failed (infrastructure)`. Derivado del código; no ejecutado en esta consolidación.
- **Deathmatch por equipos**: la web asigna `red`/`blue` a 2 bots, así que nunca choca con la regla de equipos de deathmatch. Por API, 3 bots en 2 equipos fallan igual que el caso anterior.

## Documentación relacionada

- Usuario: [Modos de juego](../user/game-modes.md), [Batallas](../user/battles.md), [Mapas](../user/maps.md)
- Técnica: [engine.md](engine.md), [battles.md](battles.md), [maps.md](maps.md), [tournaments.md](tournaments.md)
- Decisión fundacional: [ADR-000](../adr/ADR-000-decisiones-fundacionales.md)

## Verificación

Verificado contra `27f70bb`. Las filas FC-C, la integración del cierre funcional (`integration/functional-closure`) (base `0b8c12b`).

| Afirmación | Estado | Evidencia |
|---|---|---|
| 7 modos en el motor | CODE_VERIFIED | `packages/game-rules/index.ts:55-62`; `apps/arena-engine/src/sim/modes.ts:575-635,682-699` |
| 9 rulesets del motor y sus valores | CODE_VERIFIED | `packages/game-rules/index.ts:124-215` |
| Requisitos por modo (equipos, respawn, banderas, zonas) | CODE_VERIFIED | `modes.ts:575-668` |
| Deathmatch rechaza equipos compartidos | CODE_VERIFIED | `modes.ts:126-147` |
| API práctica: 4 modos | CODE_VERIFIED | `apps/api/src/routes/battles.ts:394` |
| Torneos: 2 modos admitidos (`deathmatch`, `team_deathmatch`); el CHECK de la BD aún admite 4, para los torneos antiguos | CODE_VERIFIED (2027-01-01) | `apps/tournament-worker/src/tournament-modes.ts`; `apps/api/src/db/migrations.ts:280` |
| Web de nueva batalla: modos y rulesets desde `GET /rulesets`, sin ids hardcodeados | CODE_VERIFIED / RUNTIME_VERIFIED | `apps/web/src/pages/BattleNewPage.tsx` (`/rulesets`, `effectiveRuleset`); `tests/browser/specs/golden-path.spec.ts` (Chromium 1.48.2, fase golden de `npm run test:browser`, rc=0) |
| `GET /rulesets` y los 4 rulesets sembrados, resolubles por `resolveBattleRuleset` | CODE_VERIFIED / RUNTIME_VERIFIED | `apps/api/src/routes/catalog.ts:133-140`; `apps/api/src/db/seeds/dev.ts:48`; `apps/api/src/routes/fc-c-content.test.ts:233` |
| `checkBattleContent` rechaza ruleset y mapa incompatibles | CODE_VERIFIED / RUNTIME_VERIFIED | `catalog.ts:71-130`; `fc-c-content.test.ts:253` |
| Web de torneo: campo de ruleset de texto libre | CODE_VERIFIED | `TournamentsPage.tsx:20` (área de B/D) |
| Validador de mapas: 4 modos | CODE_VERIFIED | `apps/map-service/src/validate/mode.ts:13-63`; `apps/map-service/src/types.ts:11` |
| Worker: modo → ruleset, sin leer `rulesets.config` | CODE_VERIFIED | `apps/tournament-worker/src/engine-executor.ts:101-117` |
| `MatchRunner` sólo lo usa el banco de balance | CODE_VERIFIED | búsqueda de `runMatch`: `apps/arena-engine/src/match.ts`, `packages/module-catalog/balance/run.ts` |
| `disconnectGraceTicks` sin lector | CODE_VERIFIED | búsqueda en `apps/` y `packages/` |
| `sharedTeamVision` se anuncia siempre `false` y se rechaza a `true` al crear un ruleset | CODE_VERIFIED | `apps/arena-engine/tests/announced-without-effect.test.ts` |
| `mvp-arena-01` tiene banderas/bases y 0 zonas capture | CODE_VERIFIED | `maps/mvp-arena-01.json` (`layers.flags`, `layers.bases`, `layers.zones[].zoneType`) |
| `supported_modes` del seed derivado de `meta` (corregido) | CODE_VERIFIED / RUNTIME_VERIFIED | `apps/api/src/db/seeds/dev.ts:150,158`; `fc-c-content.test.ts:276` |
| CTF en mvp-arena-01 termina en empate por tiempo | RUNTIME_VERIFIED | Auditoría 2026-10-15, B pasada 1 §B6 (entorno aislado) |
| `zone_control` en mapa sin zonas acaba `failed (infrastructure)` | DESIGN_ONLY (derivado del código, no ejecutado) | `modes.ts:661-680`; `engine-executor.ts:271-274`; `battle-runner.ts:190-193` |
