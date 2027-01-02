# Restauración

## Resumen

**Con la plataforma en marcha, la restauración se hace desde la web** (Administración → Backups:
copia previa automática verificada, modo mantenimiento, verificación y vuelta atrás; ver
[Procedimiento normal: desde la web](#procedimiento-normal-desde-la-web)). Esta página describe además el **último
recurso por consola**: cómo recuperar la plataforma en un **host nuevo** (o un entorno aislado de ensayo) a partir del
repositorio restic: secretos, datos, base de datos y volúmenes, con verificación de integridad.
Corrige los errores de los runbooks anteriores: los volúmenes reales se llaman
`infrastructure_*`, el usuario de base de datos es `arena`, la versión a desplegar es un
`sha-<commit>` conocido (no `v0.0.0`) y la verificación usa rutas que existen.

## Índice

- [Procedimiento normal: desde la web](#procedimiento-normal-desde-la-web)
- [Último recurso por consola](#último-recurso-por-consola)
- [Qué es](#qué-es)
- [Custodia](#custodia)
- [Elegir el snapshot](#elegir-el-snapshot)
- [Fase 1 · Host limpio](#fase-1--host-limpio)
- [Fase 2 · Secretos](#fase-2--secretos)
- [Fase 3 · Datos](#fase-3--datos)
- [Fase 4 · Configuración, imágenes y contenedores](#fase-4--configuración-imágenes-y-contenedores)
- [Fase 5 · Base de datos](#fase-5--base-de-datos)
- [Fase 6 · Volúmenes](#fase-6--volúmenes)
- [Fase 7 · Arranque y verificación](#fase-7--arranque-y-verificación)
- [Ensayo](#ensayo)
- [Errores / limitaciones](#errores--limitaciones)
- [Estado actual](#estado-actual)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

## Procedimiento normal: desde la web

**Con la plataforma en marcha, la restauración se hace desde la web** (D-2): **Administración → Backups**. Allí está, paso a paso, en [administration.md](../user/administration.md#backups). Un solo admin, con reautenticación fuerte, la frase `RESTAURAR <id corto>` y auditoría.

Cómo funciona por dentro:

- **Canal.** La API **no** recibe las credenciales de restic. Inserta una orden de tipo cerrado (`backup.run`, `backup.verify`, `restore.rehearsal` o `restore.live`) en `admin_operations`, con un id de snapshot de la lista que publica el servicio. El ejecutor `infrastructure/backup/admin-executor.sh`, que corre dentro del contenedor `backup` junto al cron, la reclama con lease y vuelve a validar sus parámetros. Después llama a los mismos `backup.sh` y `restore.sh` de esta página, bajo el mismo cerrojo (`flock`) que la copia programada. Publica su latido, el horario, la última copia y los snapshots en `backup_executor_state`, sin rutas ni secretos.
- **Ensayo aislado.** Restaura en un directorio temporal y verifica:
  - el manifiesto (`restore.sh --verify`);
  - `pg_restore --list`;
  - las filas por tabla, leídas del propio volcado sin cargarlo en ninguna base;
  - las migraciones del volcado frente a las de la BD viva;
  - el sha256 de cada replay frente a `replay_artifacts` del volcado.

  No escribe en la BD viva ni en los volúmenes.
- **Restauración viva.**
  - **Mantenimiento.** Exige el modo mantenimiento ligado a la orden; la API lo activa al confirmarla.
  - **Espera y validación.** Espera a que no haya batallas con lease vivo ni trabajos en curso y valida el snapshot. Sus migraciones deben ser **iguales** a las de la BD viva; si no, se rechaza sin tocar nada.
  - **Copia previa.** Hace una copia previa con `backup.sh` (exit 0 obligatorio) y la verifica igual. **Sin copia previa verificada no toca nada.**
  - **Confirmación.** Antes de tocar nada, comprueba que la orden la confirmó un admin activo: debe existir `confirmed_by` y la fila `admin.op.confirmed`.
  - **BD.** Pasa `pg_restore --clean --if-exists --no-owner --no-acl -f -` por tubería a `psql --single-transaction`. Ningún volcado SQL en claro toca el disco. Si `pg_restore` falla a mitad, se inyecta un error para que psql revierta.
    - Al final de esa misma transacción reescribe la orden en curso, con su progreso, y el modo mantenimiento.
    - **Conserva TODA la auditoría posterior al volcado.** La exporta antes y la reinserta con su `id` y su fecha, para que restaurar una copia antigua no borre ningún rastro.
    - Añade `backup.restore.applied`, con el snapshot y `preservedAuditRows`.
    - Para la sesión de streaming activa del snapshot.
  - **Directorio de trabajo.** Es `0700`/`0600` y se vacía al terminar cada orden, y también al arrancar si el ejecutor anterior murió.
  - **Volúmenes.** Copia los volúmenes de forma **aditiva** (`cp -a`, nunca borra) a `/restore-target/*`, el único montaje en escritura del servicio. Antes de copiar registra cada entrada que el snapshot va a **crear**.
  - **Verificación y salida.** Verifica las filas, las migraciones y los sha256, y sale del mantenimiento.
    - No cuentan las tablas **volátiles**, que cambian legítimamente durante la restauración: la propia orden, la auditoría, el mantenimiento, el estado del ejecutor, las sesiones, los límites de uso, la cola, el estado del janitor y el **latido del worker** (`service_heartbeats`).
    - El latido del worker **no se restaura**: es estado del proceso, no un dato. El worker sigue vivo y lo vuelve a escribir en cuanto la BD restaurada está confirmada.
  - **Fallo.** Si algo falla tras tocar la BD o los volúmenes, aplica la **copia previa** por el mismo camino.
    - Los volúmenes vuelven a quedar **idénticos** a la copia previa: retira sólo lo registrado, sin seguir enlaces ni salir de `/restore-target/*`, y verifica contra el manifiesto de la copia previa.
    - Sólo informa `rolledBack:true` si esa verificación pasa. Si no, deja el mantenimiento activo con el id de la copia previa en el resultado de la orden.
    - Desde la web se puede restaurar esa copia, o reintentar, **sin salir del mantenimiento**.
  - **Ejecutor muerto.** El renovador del lease comprueba antes de cada renovación que el ejecutor sigue vivo. Si muere (SIGKILL, OOM…), el lease caduca: la web puede salir del mantenimiento o reintentar.
- **Modo mantenimiento** (`maintenance_state`):
  - la API rechaza las escrituras con 503 `maintenance`, salvo iniciar, renovar y cerrar sesión, **revocar sesiones** (`DELETE /auth/sessions/{id}`, `POST /auth/sessions/revoke-others`, `POST /admin/users/{id}/sessions/revoke`), el propio interruptor y las órdenes de «Backups»;
  - el claim del worker y el de las batallas llevan `NOT EXISTS (… maintenance_state WHERE active)` en la misma sentencia;
  - el janitor de replays no hace pasadas.

  Se sale desde la web, salvo mientras un ejecutor **vivo** restaura. Si el ejecutor murió, su lease caduca y salir marca la orden como fallida.
- **Sesiones tras restaurar.** La restauración devuelve `sessions` al estado de la copia: una sesión revocada DURANTE la restauración (o después de la copia) puede volver a estar viva al terminar. Si se revocó alguna sesión comprometida, revócala otra vez (o cierra todas las de la cuenta) en cuanto termine.
- **Registro de cuentas tras restaurar.** También vuelve al estado de la copia: si es anterior a que cerraras el registro, **queda abierto otra vez**. Compruébalo en **Ajustes → Registro de cuentas**.
- **Enlaces de activación tras restaurar.** Por lo mismo, un enlace revocado, sustituido o ya usado después de la copia puede volver a valer hasta su fecha. Tras restaurar, revisa **Pendientes de activar** en «Usuarios y seguridad» y revoca o regenera lo que no reconozcas.
- **Qué no hace la web.** No restaura los **secretos** ni monta un **host nuevo**. Eso es lo que describe el resto de esta página.

### Último recurso por consola

Sólo si la web no está disponible: la API no arranca, no queda ningún admin que pueda entrar o el contenedor `backup` no funciona.

- **Modo mantenimiento atascado.** Si se queda activo y la web no responde:

  ```bash
  $DC exec postgres psql -U arena -d arena -c "UPDATE maintenance_state SET active=false, reason=NULL, operation_id=NULL, message=NULL, started_by=NULL, started_at=NULL;"
  ```

  Antes, comprueba que ninguna orden `restore.live` está `running` con lease vivo:

  ```bash
  $DC exec postgres psql -U arena -d arena -c "SELECT id, status, lease_expires_at FROM admin_operations WHERE kind='restore.live' ORDER BY created_at DESC LIMIT 3;"
  ```

  (`$DC` se define en la [fase 4](#fase-4--configuración-imágenes-y-contenedores).)

- **Restauración completa.** Para restaurar sin API viva, o en un host nuevo, sigue las fases de abajo.

## Qué es

`infrastructure/backup/restore.sh` es la herramienta de restauración:

| Orden | Hace |
|---|---|
| `restore.sh --list` | lista snapshots |
| `restore.sh --restore <destino> [--snapshot <id> \| --latest]` | restaura el snapshot de **datos** (`s9-arena-data`) en `<destino>`; sin selector = `latest` |
| `restore.sh --restore-secrets <destino> [--snapshot <id> \| --latest]` | restaura el snapshot de **secretos** (`s9-arena-secrets`) |
| `restore.sh --verify <dir>` | verifica `manifest.sha256` (falla si hay 0 o más de 1 manifest) |
| `restore.sh --dry-run` | imprime el plan sin tocar nada |

Un `--snapshot` inexistente, o de la etiqueta equivocada, **falla cerrado**; nunca cae a `latest`.
El ID pedido y el resuelto quedan en el log JSON. Con backend SFTP el script prepara `~/.ssh` a
partir de `RESTIC_SSH_KEY_FILE` y `RESTIC_SSH_KNOWN_HOSTS_FILE` e imprime
`SSH_BOOTSTRAP_RESULT=<OK|HOST_KEY_MISMATCH|AUTH_FAILURE|NETWORK_FAILURE|UNKNOWN_ENDPOINT>` antes
de llamar a restic.

Los vídeos MP4 de `video/` no están en la copia y no se recuperan. La web los quitará de la lista; su protección se conserva por si el fichero vuelve.

Replays (V1 REPLAYS PR-6): la copia contiene los replays elegidos por `replay_artifacts` en `staging/replays/`
con su nombre canónico. Tras restaurar la BD y el volumen del mismo instante son coherentes; si no lo son
(por ejemplo, un replay borrado después de la copia que reaparece), el janitor del replay-service lo informa en
su reconciliación (`replay.retention.run`: `orphanFiles`, `missingFiles`) y no borra nada por su cuenta. Lo que
SÍ mueve a `.quarantine/` (nunca borra), pasados 30 min de gracia por `mtime`:

- los ficheros finales **incompletos** (sin pie válido), **siempre**, también con el janitor apagado;
- los ficheros finales válidos **sin fila**, sólo con el janitor encendido.

Como los ficheros restaurados conservan su `mtime` antiguo, **apaga el janitor durante la restauración**
(`replays.janitor.enabled = false` en «Ajustes», con reautenticación) y no lo enciendas hasta haber restaurado la
BD y el volumen del mismo instante: si el volumen llega antes que la BD, sus replays válidos parecerían huérfanos.
Antes de mover nada, el janitor vuelve a comprobar en la BD, bloqueando la batalla, que no hay fila para ese
replay. Lo apartado se recupera moviéndolo de vuelta a la raíz del volumen. Para comprobar un replay restaurado:
`npx tsx apps/replay-service/src/cli.ts verify --file <receta.s9r>`.

`restore.sh` **no** escribe en volúmenes ni en la base de datos: deja los datos en un directorio;
las fases 5 y 6 los colocan.

## Custodia

Sin estos tres elementos, **guardados fuera del servidor**, no hay restauración posible: la
contraseña del repositorio (`restic_password`), la clave SSH (`restic_ssh_key`) y el
`restic_ssh_known_hosts` verificado. Viajan también dentro del snapshot de secretos, pero ese
snapshot está en el repositorio al que sólo se llega con ellos. Además conviene custodiar el
contenido de `infrastructure/.env` (no está en el backup) y el **commit/etiqueta desplegados**.

## Elegir el snapshot

```bash
bash infrastructure/backup/restore.sh --list
```

Anota el ID exacto del snapshot de datos y del de secretos **en el momento de decidir** y úsalos con
`--snapshot <id>`. `--latest` sólo es aceptable si decisión y ejecución son el mismo instante: entre
ambas el cron puede haber subido otro snapshot (ocurrió en el simulacro de agosto de 2026).

## Fase 1 · Host limpio

Requisitos de [installation.md](installation.md#1-prerrequisitos) más `restic` en el host.

```bash
git clone https://github.com/pjclavero/s9-ai-arena.git /opt/s9-ai-arena
cd /opt/s9-ai-arena
git checkout <commit-desplegado>
```

## Fase 2 · Secretos

```bash
export RESTIC_REPOSITORY='<repositorio>'
export RESTIC_PASSWORD_FILE=<ruta al fichero custodiado, 0600>
export RESTIC_SSH_KEY_FILE=<ruta a la clave custodiada, 0600>
export RESTIC_SSH_KNOWN_HOSTS_FILE=<ruta al known_hosts verificado>
bash infrastructure/backup/restore.sh --restore-secrets /tmp/restore-secrets --snapshot <id-secretos>
mkdir -p infrastructure/secrets
cp -a /tmp/restore-secrets/secrets/. infrastructure/secrets/      # comprobar antes la ruta interna con ls (sin cat)
rm -rf /tmp/restore-secrets
```

Una copia anterior a la 0.5.0 o al secreto de los tickets de espectador (#389) no trae todos los ficheros que el compose
actual exige, y `cp -a` deja la carpeta con los permisos que tenía entonces (`0755`). Antes de seguir, **como el dueño de
`infrastructure/secrets`** (`stat -c %U infrastructure/secrets`):

```bash
bash infrastructure/scripts/init-secrets.sh; echo rc=$?      # crea sólo lo que falta y cierra la carpeta a 0700
node infrastructure/scripts/check-secrets.mjs; echo rc=$?    # rc 0: están todos los que declara el compose
```

Si el primero avisa de que no pudo dar un fichero nuevo al uid 1000 (lo normal sin privilegios), sobre cada fichero
del que avise (si la carpeta se copió sin root, pueden ser todos); por ejemplo:

```bash
sudo chown -h 1000:1000 infrastructure/secrets/spectate_ticket_secret.txt     # y los db_*_password.txt nuevos
```

Comprobación, sin abrir ninguno: la carpeta en `700` y cada secreto en `400` del uid 1000. Un `spectate_ticket_secret.txt`
nuevo no pierde nada: sólo hay que volver a abrir las batallas que se estuvieran viendo en directo.

```bash
sudo stat -c '%a %u:%g %n' infrastructure/secrets
sudo find infrastructure/secrets -maxdepth 1 -type f -printf '%m %U:%G %f\n'
```

No imprimas ni copies los secretos a pantalla o logs.

## Fase 3 · Datos

```bash
bash infrastructure/backup/restore.sh --restore /tmp/restore-data --snapshot <id-datos>
STAGE="$(dirname "$(find /tmp/restore-data -name manifest.sha256)")"
echo "STAGE=$STAGE"     # debe ser un único directorio .../staging
bash infrastructure/backup/restore.sh --verify /tmp/restore-data   # integridad ANTES de colocar nada
```

## Fase 4 · Configuración, imágenes y contenedores

1. Repón `infrastructure/.env` desde la copia custodiada. Si no la hay, parte de
   `infrastructure/.env.example` y fija **como mínimo** `TAG` y `BACKUP_TAG` a la etiqueta
   `sha-<commit>` del último despliegue conocido (no `v0.0.0`, que es móvil, ni `latest`, que no
   existe), `RESTIC_REPOSITORY`, `RESTIC_HOSTNAME` (el **mismo** que antes) y los parámetros de red
   ([configuration.md](configuration.md)).
2. Descarga, crea contenedores y volúmenes sin arrancar nada, y arranca sólo PostgreSQL:

```bash
DC="docker compose -f infrastructure/docker-compose.yml --env-file infrastructure/.env --profile production --profile streaming"
$DC pull
$DC create --no-build          # crea contenedores y volúmenes infrastructure_* con las etiquetas de Compose
$DC start postgres
```

## Fase 5 · Base de datos

> **DANGER** — `pg_restore -c`
>
> **PRECONDITION:** PostgreSQL **recién creado** de este host de recuperación, sin datos que
> conservar; ningún otro servicio arrancado; `STAGE` verificado en la fase 3.
>
> **EFFECT:** borra (`-c --if-exists`) y recrea todos los objetos de la base `arena` desde el dump.
> Ejecutado contra una base viva, **sustituye los datos actuales** por los del snapshot.
>
> **ROLLBACK:** ninguno sobre la misma base; sólo otra restauración.

```bash
DUMP=$(find "$STAGE" -maxdepth 1 -name 'pgdump-*.dump' | sort | tail -1)
$DC cp "$DUMP" postgres:/tmp/restore.dump
$DC exec postgres sh -c 'pg_restore -c --if-exists --no-owner --no-acl -U arena -d arena /tmp/restore.dump && rm /tmp/restore.dump'
```

Usuario **`arena`**: el rol `postgres` no existe en esta instalación. Los roles de cada servicio son del servidor, no de
la base, y **no van en la copia**: se crean con sus permisos, y se aplican las migraciones que falten, antes de arrancar
nada más:

```bash
$DC run --rm db-setup
$DC run --rm db-setup npx tsx apps/api/src/db/cli.ts roles:check     # «Permisos conformes.»
```

## Fase 6 · Volúmenes

Nombres de staging → volúmenes reales del proyecto `infrastructure`:

```bash
declare -A VOLUME_FOR=( [maps]=infrastructure_arena_maps [bot_sources]=infrastructure_arena_bot_sources \
                        [replays]=infrastructure_arena_replays [assets]=infrastructure_arena_assets )
for name in maps bot_sources replays assets; do
  src="$STAGE/$name"
  [ -d "$src" ] || { echo "skip $name (vacío o con error en este backup)"; continue; }
  docker volume inspect "${VOLUME_FOR[$name]}" >/dev/null || { echo "FALTA ${VOLUME_FOR[$name]}: ¿se hizo la fase 4?"; break; }
  docker run --rm -v "${VOLUME_FOR[$name]}:/dst" -v "$src:/src:ro" alpine:3.20 sh -c 'cp -a /src/. /dst/'
done
```

La comprobación `docker volume inspect` evita el fallo de los runbooks anteriores: un nombre de
volumen erróneo en `docker run -v` **crea un volumen nuevo vacío** y la restauración «sale bien» sin
restaurar nada.

## Fase 7 · Arranque y verificación

```bash
$DC up -d --no-build
$DC ps --format '{{.Service}} {{.Status}}'
curl -s http://127.0.0.1:${HTTP_PORT:-80}/healthz
curl -s http://127.0.0.1:${HTTP_PORT:-80}/api/v1/healthz
$DC exec postgres psql -U arena -d arena -tAc "SELECT count(*) FROM users;"   # comparar con lo esperado
rm -rf /tmp/restore-data                                                       # no dejar datos en claro
```

`/api/v1/healthz` **no** informa de migraciones; `smoke.sh` tampoco. Lanza después una copia manual
([backup.md](backup.md#copia-manual)) para comprobar que el nuevo host también copia.

## Ensayo

El ensayo se hace en un **host aislado**, nunca sobre la instalación productiva, y se registra con
fecha, snapshot restaurado, tiempos por fase y resultado de `--verify`. El último ensayo completo
documentado es de agosto de 2026 (citado en [../recuperacion.md](../recuperacion.md) y en la cabecera de `restore.sh`);
antes de desplegar V1 (2026-12-04) se restauró además una copia real y se verificaron sus checksums, sin arrancar el sistema restaurado ([TD-025](../roadmap/technical-debt.md#td-025)).

## Errores / limitaciones

| Síntoma | Causa | Remedio |
|---|---|---|
| `SSH_BOOTSTRAP_RESULT=HOST_KEY_MISMATCH` (y luego `unexpected EOF`) | huella del host distinta de la custodiada | verificar el host de respaldo; no desactivar la comprobación |
| `--snapshot` falla «no existe / no tiene el tag» | ID equivocado o de la otra etiqueta | `--list` y usar el ID de `s9-arena-data` o `s9-arena-secrets` según el caso |
| `--verify` «no encontrado» o «ambiguo» | 0 o varios `manifest.sha256` bajo el directorio | restaurar en un directorio vacío |
| Snapshot antiguo: «el dump de PostgreSQL NO tiene checksum» | snapshot anterior al manifest con dump | aceptable, pero la integridad del dump no queda probada |
| Volumen vacío tras restaurar | nombre de volumen equivocado | usar los `infrastructure_*` y la comprobación de la fase 6 |
| `role "postgres" does not exist` | comando antiguo con `-U postgres` | `-U arena` |
| Rollback a nivel de VM | no existen snapshots de VM de la instalación de referencia | sólo restauración desde restic ([TD-007](../roadmap/technical-debt.md#td-007)) |

## Estado actual

- **FUNCIONA ACTUALMENTE:** `restore.sh` con selección de snapshot, preparación SSH y verificación
  de manifest (cubierto por E2E en CI: `e2e-restore-sftp-bootstrap`).
- **FUNCIONA (V1 0.5.0, en `main`):** copia, verificación, ensayo aislado y restauración viva desde la web
  (`admin-executor.sh`), probados con PostgreSQL real y dobles fieles de restic/pg_dump/pg_restore
  (`infrastructure/tests/admin-executor.test.ts`), con la imagen `backup` real, postgres 16 y restic local en el E2E de CI (`infrastructure/tests/admin-executor-e2e.test.ts`: copia, ensayo, restauración viva y vuelta atrás), y validados en laboratorio el 2026-11-30 sobre una copia anonimizada de una instalación real: restauración viva por la web en 7 fases y 25 s, 0 diferencias en 41 tablas, salida del mantenimiento y sin secretos en el log.
- **PARCIAL:** en un host nuevo, la colocación en BD y volúmenes sigue siendo manual; el último ensayo completo, con arranque, es de agosto.
- **PENDIENTE:** ensayo periódico registrado ([TD-025](../roadmap/technical-debt.md#td-025)).

## Documentación relacionada

[backup.md](backup.md) · [installation.md](installation.md) · [docker.md](docker.md#volúmenes) ·
[../technical/database.md](../technical/database.md) · [ADR-010](../adr/ADR-010-devops-ci-observabilidad-backup.md) ·
Runbook anterior (histórico, con errores conocidos): [../recuperacion.md](../recuperacion.md).

## Verificación

| Afirmación | Estado | Evidencia |
|---|---|---|
| Opciones de `restore.sh`, incluido `--snapshot <id>`; sin selector = `latest`; fallo cerrado | CODE_VERIFIED | `infrastructure/backup/restore.sh:1-34,456-506`; también presente en la imagen de backup `ad0a42b` desplegada (`git show ad0a42b:infrastructure/backup/restore.sh`) |
| `SSH_BOOTSTRAP_RESULT` y preparación de `~/.ssh` | CODE_VERIFIED | `restore.sh:123-196`; `infrastructure/backup/lib/setup-ssh.sh` |
| Tags `s9-arena-data`/`s9-arena-secrets` | CODE_VERIFIED | `infrastructure/backup/backup.sh:747,753`; `restore.sh:514-517` |
| Volúmenes reales `infrastructure_arena_*` | RUNTIME_VERIFIED | `docker compose … config`; auditoría (`docker volume ls` en producción) |
| `docker run -v <nombre-inexistente>` crea un volumen vacío | CODE_VERIFIED (comportamiento de Docker) | documentado en la auditoría 2026-10-15 |
| Rol `arena`; `postgres` no existe | CODE_VERIFIED + RUNTIME_VERIFIED | compose `POSTGRES_USER: arena`; `pg_roles` en el entorno aislado y en la auditoría |
| `/api/v1/healthz` no informa de migraciones | CODE_VERIFIED | `apps/api/src/server.ts:46` |
| `.env` no está en el backup | CODE_VERIFIED | `backup.sh` copia `SECRETS_DIR` (`infrastructure/secrets`), no `infrastructure/.env` |
| `$DC create --no-build` crea los volúmenes del proyecto (y `up` de un subconjunto sólo los de ese subconjunto) | RUNTIME_VERIFIED | entorno aislado: tras `up` de 5 servicios había 3 volúmenes; tras `create --no-build`, los 9 del perfil |
| Bucle de la fase 6 (copia a volumen, `skip` de fuentes ausentes, detección de volumen inexistente) | RUNTIME_VERIFIED | entorno aislado con un staging sintético |
| `restore.sh --dry-run` imprime el plan sin tocar nada | RUNTIME_VERIFIED | ejecutado en la máquina de desarrollo (rc=0) |
| `pg_dump -Fc -U arena arena` funciona con el rol `arena` | RUNTIME_VERIFIED | entorno aislado |

Nota: el resumen de la auditoría 2026-10-15 indica «`restore.sh` solo `latest`»; el código de
`27f70bb` (y el de la imagen desplegada) **sí** admite `--snapshot <id>`. Lo que es cierto es que,
sin selector, restaura `latest`.
