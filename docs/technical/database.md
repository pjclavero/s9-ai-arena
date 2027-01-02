# Base de datos

## Resumen

PostgreSQL 16.14 es la base de datos de negocio **y** la cola de trabajos. El esquema se define en
código, con 22 migraciones (`001`–`022`) en `apps/api/src/db/migrations.ts` aplicadas mediante Knex, y tiene 41
tablas (39 de negocio más las 2 de control de Knex; cifra de `main` el 2026-11-20 y coincide con las 41 tablas comparadas en la restauración real del 19-nov). **No hay tabla de replays**: los replays viven
en disco. Todo está verificado en `27f70bb` (octubre de 2026). Este documento no contiene secretos.

## Índice

- [Migraciones](#migraciones)
- [Cómo se aplican](#cómo-se-aplican)
- [Tablas por área](#tablas-por-área)
- [Quién escribe y quién lee](#quién-escribe-y-quién-lee)
- [Constraints relevantes](#constraints-relevantes)
- [Roles de PostgreSQL](#roles-de-postgresql)
- [Errores / limitaciones](#errores--limitaciones)
- [Verificación](#verificación)

## Migraciones

| Id | Contenido |
|---|---|
| `001_identity` | `users`, `roles`, `user_roles`, `sessions`, `password_resets`, `teams`, `team_members` |
| `002_content` | `catalog_versions`, `module_definitions`, `rulesets`, `maps`, `map_versions` |
| `003_bots` | `bots`, `bot_loadouts`, `loadout_modules`, `bot_versions`, `builds`, `artifacts` |
| `004_competition` | `tournaments`, `entries`, `matches`, `battles`, `participants` |
| `005_results` | `battle_stats`, `ratings`, `standings`, `achievements` |
| `006_operations` | `jobs`, `audit_log`, `security_findings`, `api_usage` |
| `007_e9_queue` | columnas de cola en `jobs` (`run_after`, `error_class`…), estado `needs_review`, índice parcial `jobs_claim_idx` |
| `008_e9_competition` | slot y emparejamiento en `matches`; temporada y K de Elo en `tournaments`; `battles.game_index` y `spectator_mode`; `rating_events` |
| `009_r24_refresh_families` | `sessions.absolute_expires_at`; `session_refresh_tokens` (familias de refresh) |
| `010_r25_shared_limits` | `api_usage.expires_at` y `blocked_until` (límites compartidos); `artifacts.bytes` |
| `011_battle_cpu_ms` | `participants.cpu_ms`, con un CHECK que exige un valor finito |
| `012_bot_versioning` | `bot_versions.source_sha256`, `parent_version` (clonado) y `validated_build_id`; `artifacts.build_id` único |
| `013_battle_claim` | `battles.claimed_by`, `lease_expires_at` y `run_attempts` (reserva atómica con lease) |
| `014_battle_diagnostics` | `participants.diagnostics` (JSON de diagnóstico por bot) |
| `015_bot_retired` | `bots.retired_at` (retirar un bot de la lista principal; no borra nada) |
| `016_battle_rules` | `battles.rules` y `tournaments.rules` (copia inmutable de las reglas; nullable, sin relleno de filas históricas) |
| `017_streaming_admin` | `streaming_settings` (una fila), `streaming_credentials` (claves selladas) y `streaming_sessions` |
| `018_battle_reverted` | `battles.reverted_at` (marca de reversión; la clasificación sólo cuenta batallas no revertidas) |
| `019_visibility_broadcast` | `tournaments.broadcast` (autoriza la retransmisión pública) y reescritura de `s9_bot_version_guard()` (enmienda a D9) |
| `020_streaming_ingests` | `streaming_ingests` (ingestas RTMPS por plataforma) y `streaming_credentials.sealed_backup` |
| `021_runtime_settings` | `app_runtime_settings` (una fila: espectador y replays públicos; la crea la primera API que arranca) |
| `022_entries_team` | `entries.team_id` e índice parcial; `team_entry_consents` (autorizaciones de los dueños para inscribir un equipo) |
| `026_tournament_invitations` | `tournaments.enrollment` (`open` por defecto) y `tournament_invitations` (sólo el sha256 del token; una activa por torneo). Va detrás de la 025 (ADM-3, #347). Ver [tournament-invitations.md](tournament-invitations.md) |
| `036_build_worker_heartbeat` | amplía el CHECK de `service_heartbeats` (latidos de los workers) para admitir `bot-build-worker`; no toca filas |
| `037_pending_accounts` | `pending_accounts`: cuentas creadas por un administrador y sin activar (sólo la huella del enlace; sin huella = revocado). No toca `users` ([ADR-030](../adr/ADR-030-cuentas-creadas-por-un-administrador.md)) |
| `038_team_invitations` | `team_invitations`: invitaciones a equipos sin aceptar, por correo y sin mirar si tiene cuenta (sólo la huella del código; `declined_at` no lo ve quien invita). No toca `users` ni `team_members` ([ADR-035](../adr/ADR-035-invitaciones-a-equipos.md)) |
| `039_seasons` | `seasons` (una sola oficial abierta; registra `season-1`) y `championships`; en `tournaments`, `purpose`, `championship_id`, `stage` y la clave ajena de `season_id`. Ver [seasons.md](seasons.md) |
| `040_rule_templates` | `rule_templates`, `rule_template_versions` (inmutables) y `tournament_rules` (reglas de puntos de un torneo, congeladas al cerrar inscripciones). Añade `tournaments.champion_team_id`, el campeón por equipos. En `championships`, la clave ajena a la plantilla y el trigger que congela las reglas al abrir. No toca filas: un torneo sin reglas propias puntúa como siempre ([competition-scoring.md](competition-scoring.md)) |
| `041_scoped_ratings` | `scoped_ratings`, `scoped_rating_events`, `rating_profiles` y `rating_season_profiles`: Elo de versión y de equipo, y el perfil de cada temporada. No rellena el pasado ni toca el Elo individual ([rating-scopes.md](rating-scopes.md)) |
| `042_lineups` | plantilla inscrita y alineaciones: política por torneo, suplentes, versiones admitidas, plazo por enfrentamiento, alineaciones, con copia de su formación, quién jugó cada batalla, configuraciones del equipo e historial privado. Un torneo sin política funciona como en V1. Se puede revertir por nombre. Ver [lineups.md](lineups.md) |
| `043_deployment` | `formations`, `tournament_map_policies`, `tournament_setups`, `map_decisions` y `battle_deployments`; en `battles`, `home_team`, y el mapa puede faltar en una batalla sin empezar ([mapas, bandos y despliegue](deployment.md)) |
| `044_bot_memory` | memoria de los bots: configuración, política por torneo, espacios, instantáneas, memoria con la que empieza cada batalla y registro legible. Apagada al nacer. Ver [bot-memory.md](bot-memory.md) |
| `045_champion_review` | `tournaments.champion_status` (`firm` en los que ya había) y `tournament_champion_events`, el historial del campeón, que sólo crece ([champion-review.md](champion-review.md)) |
| `046_trial_catalog` | catálogo de ensayo: `trial_catalogs`, `trial_catalog_versions`, `bot_vehicles` y `battle_systems`, la copia que juega cada práctica. Vacías mientras no se use ([trial-catalog.md](trial-catalog.md)) |
| `047_tournament_limits` | sin tablas ni columnas: los límites de masa y de equipo van en `tournaments.rules.composition`. Un CHECK impide guardar uno fuera de rango y un disparador, cambiarlo después ([tournaments.md](tournaments.md#límites-de-masa-y-de-equipo)). Otro, en `battles`, impide que una práctica de ensayo pase a oficial o a un torneo |

## Cómo se aplican

Con el CLI `apps/api/src/db/cli.ts`, contra `DATABASE_URL`:

| Comando | Efecto |
|---|---|
| `migrate` | aplica las migraciones pendientes y deja al día los roles y permisos (lo ejecuta `db-setup`) |
| `roles:apply`, `roles:check`, `roles:drop` | repara los roles y permisos, los compara con lo declarado, los retira |
| `bootstrap` | `migrate` + contenido base: ruleset `mvp-default`, catálogo y mapa `mvp-arena-01`. Es idempotente |
| `seed` | **sólo para desarrollo**: crea usuarios con contraseña conocida |
| `demo-teams <email>` | equipos y bots de demostración para un usuario que ya existe |
| `rollback:1` | revierte la última migración |
| `rollback:all` | **destructivo**: borra el esquema entero |

Los procedimientos de operación, con sus advertencias, están en
[docs/operations/first-run.md](../operations/first-run.md) y
[docs/operations/upgrades.md](../operations/upgrades.md).

## Tablas por área

| Área | Tablas |
|---|---|
| Identidad | `users`, `roles`, `user_roles`, `sessions`, `session_refresh_tokens`, `password_resets`, `pending_accounts` |
| Equipos | `teams`, `team_members`, `team_invitations` |
| Contenido | `catalog_versions`, `module_definitions`, `rulesets`, `maps`, `map_versions` |
| Bots | `bots`, `bot_loadouts`, `loadout_modules`, `bot_versions`, `builds`, `artifacts` |
| Competición | `tournaments`, `entries`, `matches`, `battles`, `participants` |
| Resultados | `battle_stats`, `ratings`, `rating_events`, `standings`, `achievements` |
| Operación | `jobs`, `audit_log`, `security_findings`, `api_usage` |
| Control de Knex | `knex_migrations`, `knex_migrations_lock` |

## Quién escribe y quién lee

Se indica el **proceso** que ejecuta el código. Por ejemplo, `battle_stats` lo escribe código de
`apps/replay-service/src/stats.ts`, pero lo ejecuta el tournament-worker.

| Tabla | Escribe | Lee |
|---|---|---|
| `users`, `user_roles`, `sessions`, `session_refresh_tokens`, `password_resets`, `pending_accounts` | api | api |
| `roles` | sólo la migración (valores fijos) | api |
| `teams`, `team_members`, `team_invitations` | api; CLI `demo-teams` | api |
| `catalog_versions`, `module_definitions` | api; `bootstrap` | api, tournament-worker |
| `rulesets` | `bootstrap`/`seed` crean las filas; la **api** cambia presupuesto, categorías prohibidas y `config.legacyBudgetCredits` (`PUT /admin/platform-rules`), y ninguna ruta crea ni borra | api, tournament-worker |
| `maps`, `map_versions` | **api** (import, borrador, generación, publicación); `bootstrap` | api, tournament-worker |
| `bots`, `bot_loadouts`, `loadout_modules` | api | api, tournament-worker |
| `bot_versions` | api (alta y transiciones); bot-build-worker (resultado del build) | api, tournament-worker |
| `builds`, `artifacts` | api (alta del build); bot-build-worker (pipeline) | api, bot-build-worker |
| `tournaments`, `entries` | api; tournament-worker (estado) | api, tournament-worker |
| `matches` | tournament-worker | api |
| `battles` | api (alta `scheduled`); tournament-worker (`running`/`finished`/`failed`, resultado, `replay_ref`, hashes) | api, tournament-worker |
| `participants` | api (alta); tournament-worker (`outcome`); api (`cpu_ms`, sólo en el camino real) | api, tournament-worker, cálculo de estadísticas |
| `battle_stats` | tournament-worker (código de `replay-service/src/stats.ts`) | api |
| `ratings`, `rating_events` | tournament-worker (sólo en batallas `official`) | api |
| `standings` | tournament-worker (handler `update_standings`, código de `api/src/services/standings.ts`) | api |
| `jobs` | api (encola `run_battle`, `generate_schedule`, `tournament_dry_run`, `bot_build`); tournament-worker (encola `process_result`, `update_standings`, `run_battle` de calendario); ambos workers (claim y cierre) | workers |
| `audit_log` | api y bot-build-worker (código de `apps/api/src/audit.ts`) | api (admin) |
| `security_findings` | **ningún escritor en el código de producción** | api (admin) |
| `api_usage` | api (limitadores y bloqueo de login) | api |
| `achievements` | ninguno | ninguno |

## Constraints relevantes

| Constraint | Dónde |
|---|---|
| `users.email` en minúsculas y único; `display_name` ≤ 48 | `migrations.ts:40-42` |
| `team_members.role` ∈ {`captain`, `member`} | `:91` |
| `rulesets.budget_credits` entre 200 y 5000 | `:142` |
| `map_versions.state` ∈ {`draft`, `validated`, `published`}; PK (`map_id`, `version`) | `:158` |
| `bots.visibility` ∈ {`private`, `team`, `public`}; único (`owner_id`, `name`) | `:189` |
| `bot_versions.state` ∈ los 8 estados de `BOT_STATES`; `runtime` ∈ {`python`, `node`} | `:23-32`, `:227-228` |
| `builds.status` ∈ {`queued`, `running`, `passed`, `failed`} | `:246` |
| `tournaments.format` (6 formatos), `mode` (4 modos), `state` (6 estados) | `:279-290` |
| `battles.status` ∈ {`scheduled`, `running`, `finished`, `failed`}; `failure_kind` ∈ {`none`, `bot_timeout`, `bot_crash`, `infrastructure`} | `:323`, `:334` |
| `participants.outcome` ∈ {`win`, `loss`, `draw`, `disqualified`} | `:350` |
| `jobs.status` ∈ {`queued`, `running`, `done`, `failed`, `needs_review`}; índice parcial de claim | `:497-498` |
| `matches` (`tournament_id`, `slot`) único | `:540` |
| `participants.cpu_ms` finito y ≥ 0 | `:664` |

Crear dos veces a la vez el mismo bot, cuenta o equipo choca con su unicidad, y la API responde 409.

## Roles de PostgreSQL

Cada servicio entra con el suyo ([ADR-033](../adr/ADR-033-un-rol-de-postgresql-por-servicio.md)). La lista exacta de
privilegios, tabla a tabla y columna a columna, es `GRANTS` en `apps/api/src/db/service-roles.ts`; una tabla que no esté
ahí queda cerrada a todos y pone en rojo `service-roles.test.ts`. **Quien añade una tabla, o una columna que escribe un
worker, la declara ahí.**

| Rol | Servicio | Puede | Por qué |
|---|---|---|---|
| `arena` (dueño, superusuario) | postgres, `db-setup`, backup | todo | migrar, dar permisos, `pg_dump` y restaurar |
| `s9_api` | api | leer los datos de la aplicación y, en cada tabla, sólo las altas, cambios o borrados que su código hace (en resultados, Elo y estadísticas, sólo el borrado del reset previo a V1); auditoría y artefactos, sólo leer y añadir | es la única que gestiona cuentas, sesiones, roles y streaming |
| `s9_worker` | tournament-worker | leer bots, artefactos, mapas, catálogo, reglas y ajustes; crear batallas y emparejamientos; escribir resultado, estadísticas, Elo, clasificación, cola y su latido | juega batallas y lleva el calendario |
| `s9_builder` | bot-build-worker | leer bots, versiones y equipamiento; escribir el estado del build y de la versión, su trabajo y su latido; añadir artefactos | compila y prueba el código de los bots |
| `s9_replay` | replay-service | leer batallas y participantes; mover replays a la papelera y purgarlos; su estado | limpieza de replays |

Ningún rol de servicio es superusuario, crea roles ni bases, ni es dueño de nada; en la base `arena` tampoco crea tablas, ni
temporales. (En `postgres`, la base vacía que trae el servidor, sí puede conectarse y crear temporales: no hay datos.) Los tres
workers no pueden leer ni escribir `users`, `user_roles`, `sessions`, `session_refresh_tokens`, `password_resets`,
`pending_accounts`, `admin_recovery_kits`, `team_invitations` ni las tablas `streaming_*`. En `audit_log` los cuatro roles
sólo añaden, sin elegir número ni fecha, y los workers tampoco leen. Al anular un resultado, la API
sólo marca la batalla y el worker devuelve su Elo: ni ella escribe en el Elo ni él puede anular. En
`tournament_champion_events` ningún servicio puede cambiar ni borrar: el reset previo a V1 lo vacía al borrar sus torneos
(`cascadeFrom` en `competitive-reset.ts`). `bot-manager`,
`arena-engine`, `web` y `streamer` no tienen credenciales de la base. **No existe el rol `postgres`**: un
comando con `-U postgres` falla.

## Errores / limitaciones

- No hay tabla de replays. Si se pierde el volumen `arena_replays`, quedan `replay_ref` que apuntan a ficheros inexistentes.
- `rulesets` sólo contiene lo que siembre `bootstrap` (un ruleset por modo); la web ya no lleva ids propios y usa `GET /rulesets` ([TD-003](../roadmap/technical-debt.md#td-003), cerrada).
- `achievements` y `security_findings` no tienen escritor.
- `postgres-exporter` (perfil opcional `observability`) sigue entrando como `arena`.
- `s9_replay` escribe `audit_log.actor_id` (quién pidió limpiar o recuperar un replay), así que quien tomara ese servicio podría anotar una acción a nombre de otra persona. No puede antedatarla ni borrar nada.
- Un rol de servicio puede cambiar su propia contraseña y sus ajustes de sesión (`roles:check` detecta los ajustes), tomar bloqueos consultivos y ocupar conexiones: PostgreSQL no lo separa.

## Documentación relacionada

- [queue.md](queue.md) · [services.md](services.md) · [battles.md](battles.md) · [replays.md](replays.md)
- [docs/operations/backup.md](../operations/backup.md) · [docs/operations/restore.md](../operations/restore.md)

## Verificación

| Afirmación | Estado | Fuente |
|---|---|---|
| 22 migraciones y sus tablas (017–022 añadidas el 2026-11-20; 39 `CREATE TABLE` en `migrations.ts`) | CODE_VERIFIED (`80f4952`) | `apps/api/src/db/migrations.ts` (`name: "0xx_…"`, `CREATE TABLE`) |
| 11 migraciones aplicadas y 35 tablas en producción | RUNTIME_VERIFIED (en la auditoría del 2026-10-15; hoy hay 22 migraciones en `main`; la instalación nueva del 19-nov llegó a la 022 con 41 tablas, informe de migración MIG6/MIG16) | `knex_migrations` y `\dt` (sólo lectura) |
| Comandos del CLI | CODE_VERIFIED | `apps/api/src/db/cli.ts:2-69` |
| Contenido de `bootstrap` | CODE_VERIFIED | `apps/api/src/db/seeds/dev.ts:75-95` |
| Escritores y lectores | CODE_VERIFIED | análisis de `db("<tabla>")…insert/update` y SQL crudo en `apps/*/src` (sin tests) |
| `security_findings` sin escritor | CODE_VERIFIED | mismo análisis; `apps/bot-manager/src/audit.ts` es un almacén en memoria |
| Rol único `arena` | CODE_VERIFIED + RUNTIME_VERIFIED (en la auditoría) | `infrastructure/docker-compose.yml` (`POSTGRES_USER`); `pg_roles` |
| Constraints | CODE_VERIFIED | líneas citadas en `migrations.ts` |
