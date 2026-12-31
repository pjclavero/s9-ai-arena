# Operación de S9 AI Arena

## Resumen

Manual del **operador** de una instalación de S9 AI Arena: instalar desde una máquina
nueva, configurar, arrancar, comprobar, copiar y restaurar, actualizar, apagar y
diagnosticar. Lo que aquí se afirma se contrastó con el código de `main` en `27f70bb` (octubre de 2026)
o medido en un entorno aislado en la fecha de cada tabla «Verificación»; la reorganización del
2026-11-02 (`main` `e3bf2fa`) sólo tocó la estructura y los enlaces. Lo que no funciona hoy se dice
y se enlaza a la deuda técnica.

## Operador del servidor y administrador del juego

Son dos papeles distintos y este manual es **sólo para el primero**:

| | Operador del servidor | Administrador dentro del juego |
|---|---|---|
| Qué es | quien instala y mantiene la máquina y los contenedores | usuario con rol `admin` (u `organizer`, `moderator`) en la web |
| Qué hace | instalación, configuración, primer arranque, copias y restauración, actualizaciones, red, diagnóstico, observabilidad, streaming, apagado | gestiona roles, mapas, equipos, torneos y auditoría desde la web |
| Cómo | línea de comandos del host (este manual) | la interfaz web ([../user/administration.md](../user/administration.md)) |

Lo que no es de este manual: cómo jugar ([../user/index.md](../user/index.md)), cómo está construido el sistema
([../technical/index.md](../technical/index.md)), cómo se prueba y se desarrolla
([../development/index.md](../development/index.md)) y la historia ([../history/index.md](../history/index.md)).

## Índice

- [Qué es](#qué-es)
- [Mapa de tareas](#mapa-de-tareas)
- [Mantenimiento periódico](#mantenimiento-periódico)
- [Reglas de oro](#reglas-de-oro)
- [Convenciones de este manual](#convenciones-de-este-manual)
- [Estado actual](#estado-actual)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

## Qué es

S9 AI Arena se despliega como un proyecto Docker Compose (`infrastructure/docker-compose.yml`)
con **perfiles**. El perfil de producción real es `production` (12 servicios; 13 con el perfil
opcional `streaming`). Desde V1 0.5.0 un único administrador gestiona la plataforma **desde la web**
(usuarios, sesiones, ajustes, cola y batallas, replays, copias y restauración, mantenimiento, estado
del sistema, moderación; [../user/administration.md](../user/administration.md)). La línea de
comandos del host queda para instalar, actualizar, readiness, deriva, secretos y restaurar en un host
nuevo ([TD-023](../roadmap/technical-debt.md#td-023)).

## Mapa de tareas

| Quiero… | Documento | Dónde se hace |
|---|---|---|
| Instalar desde cero | [installation.md](installation.md) | host (SSH) |
| Hacer la puesta en marcha (contenido base, primer administrador en el asistente web, repositorio de copias) | [first-run.md](first-run.md) | host + navegador |
| Recuperar el acceso cuando no queda ningún administrador que pueda entrar (último recurso) | [break-glass.md](break-glass.md) | web primero; host sólo si no hay otra vía |
| Saber qué variable hace qué | [configuration.md](configuration.md) | `infrastructure/.env` |
| Entender servicios, perfiles, volúmenes y redes | [docker.md](docker.md) | host |
| Operar el proxy de Docker del host (ejecución de bots) | [docker-proxy.md](docker-proxy.md) | host (systemd) |
| Cerrar el puerto del proxy y el sshd del host a los contenedores (firewall como código) | [firewall.md](firewall.md) | host (systemd, root) |
| Descargar las imágenes de runtime de los bots antes de activar la ejecución | [installation.md](installation.md#imágenes-de-runtime-de-los-bots) | host |
| Publicar detrás de un proxy inverso / TLS | [networking.md](networking.md) | host + proxy |
| Retransmitir (`/broadcast`, streamer, RTMPS, grabación MP4) y saber qué está verificado | [streaming.md](streaming.md) | host (perfil `streaming`) |
| Ver métricas, alertas y logs | [observability.md](observability.md) | host (perfil `observability`) |
| Comprobar las copias, verificarlas y ensayar una restauración | [backup.md](backup.md) | web (Administración → Backups); host como último recurso |
| Mantenimiento periódico | [Mantenimiento periódico](#mantenimiento-periódico) | web |
| Recuperar una cuenta (contraseña olvidada; CLI local con un solo admin) | [account-recovery.md](account-recovery.md) | web + host |
| Restaurar | [restore.md](restore.md) | host nuevo o aislado |
| Borrar el historial competitivo anterior a V1 (reset previo a V1, irreversible, en modo mantenimiento) | [v1-reset.md](v1-reset.md) | web (Administración → Mantenimiento); CLI sólo como último recurso |
| Llevar bots y equipos a una instalación nueva (export/import portable) | [portable-export.md](portable-export.md) | cualquier host con Node y acceso a las dos APIs |
| Saber si la instalación está lista | [readiness.md](readiness.md) | host |
| Validar la captura de bandera antes de habilitarla | [ctf-validation.md](ctf-validation.md) | web + host |
| Diagnosticar | [diagnostics.md](diagnostics.md) · [troubleshooting.md](troubleshooting.md) | host |
| Actualizar o cambiar la versión de un servicio | [upgrades.md](upgrades.md) | host de build + host productivo |
| Detectar deriva entre lo declarado y lo que corre | [runtime-drift-scanner.md](runtime-drift-scanner.md) | host |
| Apagar y encender la máquina | [shutdown.md](shutdown.md) | host + hipervisor |

## Mantenimiento periódico

Todo desde la web con la cuenta del administrador, salvo lo indicado:

| Cuándo | Qué | Dónde |
|---|---|---|
| A diario | «Estado del sistema»: sin avisos (backup fallido o antiguo, worker sin latido, disco bajo, cuota de replays, batallas o torneos atascados, administrador sin 2FA) y ningún servicio degradado (p. ej. el ejecutor de copias sin latido) | Administración → Estado del sistema (`#/system`) |
| A diario | Última copia correcta (el cron por defecto es `15 4 * * *` UTC) | Administración → Backups |
| Semanal | Verificar un snapshot reciente y **ensayar su restauración** (no toca los datos vivos) | Administración → Backups |
| Semanal | Cola de trabajos en `needs_review` y batallas atascadas: reintentar, descartar o cancelar con motivo | Administración → Cola (`#/queue`) |
| Semanal | Espacio de replays frente a su cuota y su reserva; grabaciones MP4 del streamer | Administración → Replays; Administración → Streaming → Grabaciones |
| Según necesidad | Retención de replays: el janitor nace **apagado**; encenderlo exige revisar antes su simulación | Administración → Replays |
| Antes de cualquier intervención | Modo mantenimiento con motivo y caducidad (bloquea escrituras, batallas y tareas automáticas) | Administración → Mantenimiento |
| En cada versión nueva | Actualización con copia previa y migraciones antes de recrear la API | host: [upgrades.md](upgrades.md) |
| Una vez | 2FA del administrador y kit de recuperación guardado fuera del servidor | Mi cuenta; Administración → Kit de recuperación |

## Reglas de oro

1. **Nunca `latest`.** La CI no publica esa etiqueta; las imágenes se fijan por `sha-<commit>`
   ([installation.md](installation.md#4-elegir-la-versión-de-las-imágenes)).
2. **Nunca recrear `postgres` sin ventana de mantenimiento.** Su imagen está fijada por digest; no
   hay razón para tocarla en una actualización normal ([upgrades.md](upgrades.md)).
3. **Construir y desplegar son fases distintas** (ADR-017): en el host productivo se despliega con
   `--no-build` ([upgrades.md](upgrades.md)).
4. **Nunca `seed` en producción**: crea usuarios con contraseñas conocidas del repositorio. El
   comando apto es `bootstrap` ([first-run.md](first-run.md)).
5. **Nunca `down` sobre el stack productivo** salvo que se quiera eliminar contenedores, y nunca
   `down -v` (borra volúmenes con los datos).
6. **Comprobar con lo que de verdad responde**: `/healthz` del gateway y `/api/v1/healthz` de la API.
   `/api/healthz` y `infrastructure/scripts/smoke.sh` dan resultados engañosos
   ([TD-020](../roadmap/technical-debt.md#td-020)).

## Convenciones de este manual

- Los comandos se ejecutan desde la raíz del clon en el host (`/opt/s9-ai-arena` en los
  ejemplos; puede ser otra) con el **usuario de despliegue** que posee el clon, salvo que se
  indique otra cosa.
- Abreviatura usada en los ejemplos:

  ```bash
  DC="docker compose -f infrastructure/docker-compose.yml --env-file infrastructure/.env --profile production --profile streaming"
  ```

  > **Aviso.** Usa siempre los dos perfiles. `--profile` en la línea de órdenes **sustituye** a
  > `COMPOSE_PROFILES` del `.env` (no se suma): con sólo `--profile production` el `streamer` queda
  > fuera de `ps`, `pull`, `up` (no se actualiza) y `stop` (no se para de forma ordenada). En
  > producción no se usa `--remove-orphans`: no aporta nada y, según la versión de Compose, podría
  > afectar a contenedores fuera del perfil activo. Tampoco se hace `prune` de las imágenes
  > `bot-runtime-*` (los bots las usan por digest).

  El nombre de proyecto resultante es `infrastructure` (el directorio del fichero compose): de él
  salen los nombres de volúmenes (`infrastructure_postgres_data`, …) y redes.
- Direcciones y nombres de ejemplo: `192.0.2.x`, `203.0.113.x`, `arena.example.internal`,
  `<host-arena>`, `<backup-host>`. Ninguno corresponde a una instalación real.
- Los comandos con efectos destructivos van en un bloque **DANGER / PRECONDITION / EFFECT / ROLLBACK**.

## Estado actual

- **FUNCIONA ACTUALMENTE:** despliegue del perfil `production` desde imágenes publicadas por la CI,
  `bootstrap` del contenido base, copias diarias con restic, restauración por snapshot, gates de
  versión y de deriva por línea de comandos.
- **PARCIAL:** readiness (sólo por CLI y nunca puede dar `READY`, ver [readiness.md](readiness.md));
  identidad de versión en runtime ([TD-006](../roadmap/technical-debt.md#td-006)); copias sin
  alertas ni snapshots de VM y apagado no limpio ([TD-007](../roadmap/technical-debt.md#td-007)).
- **V1 0.5.0 (en `main`):** asistente web de primer arranque y kit de recuperación del administrador
  ([first-run.md](first-run.md#3-primer-administrador), [break-glass.md](break-glass.md)); `create-admin`
  sin SQL como último recurso; copias, verificación, ensayo y restauración viva desde la web
  ([backup.md](backup.md)); avisos en «Estado del sistema». Limitaciones: [../roadmap/known-issues.md](../roadmap/known-issues.md).
- **PENDIENTE:** instalación de un solo paso y readiness desplegado ([TD-024](../roadmap/technical-debt.md#td-024)),
  ensayo periódico registrado de restauración ([TD-025](../roadmap/technical-debt.md#td-025)).

## Documentación relacionada

- Arquitectura y servicios: [../technical/architecture.md](../technical/architecture.md),
  [../technical/services.md](../technical/services.md), [../technical/gateway.md](../technical/gateway.md),
  [../technical/database.md](../technical/database.md), [../technical/queue.md](../technical/queue.md),
  [../technical/workers.md](../technical/workers.md), [../technical/security.md](../technical/security.md).
- Estado y deuda: [../roadmap/current-status.md](../roadmap/current-status.md),
  [../roadmap/technical-debt.md](../roadmap/technical-debt.md).
- Administración desde la web: [../user/administration.md](../user/administration.md).
- Desarrollo: [../development/index.md](../development/index.md).
- Decisiones: [../adr/index.md](../adr/index.md) (ADR-010 copias, ADR-016 identidad de build,
  ADR-017 contrato de release, ADR-018 semántica del escaneo).
- Runbooks anteriores (históricos, no vigentes): [../history/index.md](../history/index.md#operaciones).
- Recuperación total (histórico, sólo lo lee un test; no seguir): [../recuperacion.md](../recuperacion.md). El procedimiento vigente es [restore.md](restore.md).

## Verificación

| Afirmación | Estado | Evidencia |
|---|---|---|
| El perfil `production` tiene 12 servicios; `nucleo` 7; sin perfil, 0 | RUNTIME_VERIFIED | `docker compose -f infrastructure/docker-compose.yml --profile production config --services` (máquina de desarrollo, sin daemon productivo) |
| El nombre de proyecto es `infrastructure` | RUNTIME_VERIFIED | `docker compose … config` → `name: infrastructure`; el compose no declara `name:` |
| La CI no publica `latest` | RUNTIME_VERIFIED | GHCR anónimo: `api:latest` → 404; `api:sha-27f70bb…` → 200 (2026-10-15) |
| `seed` crea usuarios de desarrollo; `bootstrap` no crea usuarios | CODE_VERIFIED | `apps/api/src/db/cli.ts:11-13,52-59` |
| `/api/healthz` no es la salud de la API | CODE_VERIFIED | `infrastructure/gateway/nginx.conf:88` sólo proxea `/api/v1/`; `apps/api/src/server.ts:46` |
