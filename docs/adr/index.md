# Registro de decisiones de arquitectura (ADR)

## Resumen

Las decisiones de arquitectura del proyecto, con su número original. Hasta la consolidación de
2026-10 vivían en `docs/decisiones/` (y el ADR de WebRTC suelto en `docs/`). Un ADR registra **por
qué** se decidió algo en su fecha: **no es documentación de estado**. Para saber qué hace hoy el
sistema, ver [../technical/index.md](../technical/index.md) y
[../roadmap/current-status.md](../roadmap/current-status.md).

## Índice de ADR

| ADR | Título | Estado declarado | Notas de vigencia (revisadas el 2026-11-02, `main` `e3bf2fa`) |
|---|---|---|---|
| [ADR-000](ADR-000-decisiones-fundacionales.md) | Decisiones fundacionales | aceptado | cita `packages/game-rules/engine-deps.json`; el fichero está en `apps/arena-engine/src/engine-deps.json`. `packages/game-rules/constants.ts` lo declara su fuente de verdad |
| [ADR-010](ADR-010-devops-ci-observabilidad-backup.md) | DevOps: workspace, versionado, observabilidad y copias | aceptado | el perfil de observabilidad existe pero es opcional ([../operations/observability.md](../operations/observability.md)); copias en [../operations/backup.md](../operations/backup.md) |
| [ADR-016](ADR-016-identidad-de-build.md) | Identidad de build: procedencia de imagen observable | aceptado | `main` la implementa (`/version`); si producción la cumple en todos los servicios lo confirma el escaneo de deriva ([TD-006](../roadmap/technical-debt.md#td-006)) |
| [ADR-017](ADR-017-contrato-de-release.md) | Contrato de release: BUILD y DEPLOY son fases distintas | aceptado | procedimiento en [../operations/upgrades.md](../operations/upgrades.md) |
| [ADR-018](ADR-018-semantica-del-scan.md) | Semántica del scan: cinco estados | aceptado | aplicado por `infrastructure/scripts/scan-gate.mjs` |
| [ADR-019](ADR-019-perimetro-y-version-del-motor.md) | Perímetro de la arena: el motor pasa a 0.2.0 | aceptado | sustituido en la versión por ADR-020; la regla de versión sigue vigente |
| [ADR-020](ADR-020-spawns-4v4-y-version-del-motor.md) | Spawns seguros para 4v4: el motor pasa a 0.3.0 | aceptado | sustituido en la versión por ADR-022 (el motor está en 0.4.0, `apps/arena-engine/src/engine-deps.json`); la regla de spawns sigue vigente |
| [ADR-021](ADR-021-reglas-de-batalla-presets-y-copia.md) | Reglas de batalla: presets, personalizado y copia inmutable | aceptado | implementado en `main` por el PR #201 (migración `016_battle_rules`); en parte sustituido por ADR-022 (versión del motor, desempates, `maxRespawns`) |
| [ADR-022](ADR-022-motor-0-4-0-reglas-ctf-prorroga.md) | Motor 0.4.0: reglas, desempates, CTF con prórroga y verificación de replays 0.3.0 | aceptado | implementado por el PR #201 (fusionado el 2026-11-02, motor 0.4.0); reglas y desempates canónicos en [../user/rules.md](../user/rules.md) |
| [ADR-023](ADR-023-streaming-rele-rtmp-y-credenciales-selladas.md) | Streaming: relé RTMP en el propio streamer (clave fuera del argv) y credenciales de emisión selladas | aceptado | PR #227; operación en [../operations/streaming.md](../operations/streaming.md) |
| [ADR-024](ADR-024-motor-0-5-0-ola2.md) | Motor 0.5.0: una sola subida de versión para la OLA 2 (engine hardening) | aceptado | integrado en `main` por los PR #293 y #294; desplegado en la instalación del 19-nov |
| [ADR-025](ADR-025-torneos-por-invitacion.md) | Torneos por invitación: la modalidad decide la inscripción, no la visibilidad (D-OP-43) | propuesto | rama `feat/v1-tournament-invitation`, sin integrar |
| [ADR-026](ADR-026-anuncios-sin-efecto.md) | Lo que el motor no aplica no se anuncia ni se acepta en silencio, sin subir la versión del motor | propuesto | #232 y #233 |
| [ADR-027](ADR-027-cuando-se-revela-la-semilla.md) | La semilla de una batalla se revela al terminar; el lote del torneo, al terminar el torneo | aceptado | issue #264; `apps/api/src/seed-disclosure.ts` |
| [ADR-028](ADR-028-ajustes-de-operacion-en-la-web.md) | Captura de bandera, control de tasa y horario de copias se guardan en `system_settings`; el entorno queda como valor por defecto | propuesto | #383 |
| [ADR-029](ADR-029-lo-que-la-web-ensena-de-auditoria-y-versiones.md) | El detalle de la auditoría sale por lista permitida; lo que la plataforma no puede comprobar se dice; latido de `bot-build-worker` (migración 036) | propuesto | #384 |
| [ADR-030](ADR-030-cuentas-creadas-por-un-administrador.md) | Registro abierto o cerrado; una cuenta sin activar no está en `users` (migración 037); un ajuste ilegible cuenta como cerrado | propuesto | #385 |
| [ADR-031](ADR-031-reglas-de-plataforma.md) | Presupuesto y categorías prohibidas: un solo par de valores para la plataforma, con vista previa; lo ya creado conserva los suyos | propuesto | #386 |
| [ADR-032](ADR-032-tamano-de-los-torneos.md) | Máximo de partidas por enfrentamiento y de batallas por torneo; cada torneo conserva el límite con el que nació | aprobado | #391 |
| [ADR-033](ADR-033-un-rol-de-postgresql-por-servicio.md) | Un rol de PostgreSQL por servicio con lo mínimo; los crea y mantiene `db-setup`, no una migración | propuesto | TD-033, capa 2 |
| [ADR-034](ADR-034-map-service-biblioteca.md) | `map-service` deja de ser un servicio y queda como biblioteca | propuesto | [TD-017](../roadmap/technical-debt.md#td-017) |
| [ADR-035](ADR-035-invitaciones-a-equipos.md) | A un equipo se entra aceptando una invitación, con un código que entrega quien invita; no se revela si un correo tiene cuenta (migración 038) | propuesto | #395 |
| [ADR-036](ADR-036-motor-0-6-0-descalificacion.md) | Motor 0.6.0: un bando con todos sus bots descalificados pierde; los replays de 0.5.0 se verifican con su resultado original | propuesto | #396 |
| [ADR-037](ADR-037-reglamento-equipos-v11.md) | Reglamento de equipos para V1.1: arranques fallidos, descalificados, partidas sin resultado, series, Elo y clasificaciones | propuesto | **sin implementar**; 7 decisiones pendientes del operador; [TD-091](../roadmap/technical-debt.md#td-091); [TD-088](../roadmap/technical-debt.md#td-088) |
| [ADR-038](ADR-038-2fa-desactivable.md) | La verificación en dos pasos se puede apagar en toda la plataforma | aceptado | `accounts.two_factor_enabled`; no borra los secretos |
| [ADR-039](ADR-039-salida-inicial-en-el-motor.md) | Salidas iniciales opcionales en el motor: no suben su versión; el replay que las lleva usa el formato 3 | propuesto | #419 |
| [ADR-040](ADR-040-sistemas-de-vehiculo-en-el-motor.md) | Energía, existencias y masa variable en el motor, sólo con el catálogo de ensayo; su replay usa el formato 4 | propuesto | #434 |
| [ADR-042](ADR-042-limites-de-torneo.md) | Los límites de masa y de equipo de un torneo van aparte de sus reglas, no cambian y se comprueban también al jugar | propuesto | tanda 2 |
| [ADR-E7-001](ADR-E7-001-migraciones-knex.md) | Migraciones con Knex (programático) | aceptado | vigente: `apps/api/src/db/migrations.ts` |
| [ADR-E7-002](ADR-E7-002-postgres-embebido-en-tests.md) | PostgreSQL embebido en tests | aceptado | vigente ([../development/testing.md](../development/testing.md)) |
| [ADR-E7-003](ADR-E7-003-panel-react-vite.md) | Panel web: React + Vite | aceptado | vigente |
| [ADR-E9-001](ADR-E9-001-cola-postgres-redis.md) | Cola: PostgreSQL como verdad, Redis como despacho | aceptado | vigente; ver [TD-026](../roadmap/technical-debt.md#td-026) (canal de aviso sin productor) |
| [ADR-E9-002](ADR-E9-002-rating-elo.md) | Rating Elo con K por liga | aceptado | vigente |
| [ADR-R14-webrtc](ADR-R14-webrtc.md) | WebRTC para espectadores: no implementar | decidido | el diseño previo está archivado en [../history/disenos/R14_WEBRTC_STREAMING.md](../history/disenos/R14_WEBRTC_STREAMING.md); nota de corrección 2026-11-02: la emisión RTMPS de E11 existía antes del ADR y está fuera de su ámbito ([../operations/streaming.md](../operations/streaming.md)) |

La numeración tiene huecos (001-009, 011-015) heredados del dosier original: no faltan ficheros.

## Cómo añadir un ADR

Nuevo fichero `ADR-<número>-<tema>.md` con: contexto, decisión, alternativas, consecuencias,
estado y fecha. Un ADR aceptado no se reescribe: si la decisión cambia, se crea otro que lo
sustituye y se anota aquí. Ver [../development/workflow.md](../development/workflow.md#5-documentar).

## Documentación relacionada

[../technical/architecture.md](../technical/architecture.md) · [../development/index.md](../development/index.md) ·
[../DOC-MIGRATION-MAP.md](../DOC-MIGRATION-MAP.md).

## Verificación

| Afirmación | Estado | Evidencia |
|---|---|---|
| Estado declarado de cada ADR | CODE_VERIFIED | cabecera `Estado` de cada fichero |
| `engine-deps.json` en `apps/arena-engine/src/` | CODE_VERIFIED | `git ls-files` en `27f70bb` |
| Movidos con `git mv` desde `docs/decisiones/` y `docs/R14_ADR_WEBRTC.md` | CODE_VERIFIED | historial de esta rama; [../DOC-MIGRATION-MAP.md](../DOC-MIGRATION-MAP.md) |
