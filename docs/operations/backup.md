# Copias de seguridad

## Resumen

El servicio `backup` del perfil `production` hace cada día un `pg_dump` de PostgreSQL, copia los
volúmenes de contenido y sube todo a un repositorio **restic** (con los secretos en un snapshot
aparte). Este documento explica qué se copia, cómo saber si la copia de anoche está bien, qué
significa cada estado del healthcheck y qué falta. Desde V1 0.5.0 lo normal es operarlo **desde la
web** (Administración → Backups): copia, verificación, ensayo y restauración. Restauración:
[restore.md](restore.md).

## Índice

- [Qué es](#qué-es)
- [Cómo funciona](#cómo-funciona)
- [Puesta en marcha](#puesta-en-marcha)
- [Comprobación diaria](#comprobación-diaria)
- [Estados del healthcheck](#estados-del-healthcheck)
- [Retención](#retención)
- [Copia manual](#copia-manual)
- [Desde la web (Administración → Backups)](#desde-la-web-administración--backups)
- [Errores / limitaciones](#errores--limitaciones)
- [Estado actual](#estado-actual)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

## Qué es

| Elemento | Dónde |
|---|---|
| Servicio | `backup` (imagen `…/backup:${BACKUP_TAG}`, Alpine + restic + `pg_dump`), perfiles `production` y `external-db` |
| Scripts | `infrastructure/backup/{entrypoint,backup,restore,healthcheck,evidence}.sh` (copiados a `/usr/local/bin/` en la imagen) |
| Programación | `crond` dentro del contenedor, a la hora UTC guardada en **Administración → Backups** y, sin valor guardado, `BACKUP_CRON` (por defecto `15 4 * * *`, hora del contenedor = UTC). Ver [Horario y retención](#horario-y-retención) |
| Destino | `RESTIC_REPOSITORY` (SFTP con cuenta confinada por `ChrootDirectory`, o ruta montada) |
| Métricas | `s9_backup_*` en el volumen `infrastructure_backup_metrics` (`/textfile/s9_backup.prom`) |
| Decisión | [ADR-010](../adr/ADR-010-devops-ci-observabilidad-backup.md) |

## Horario y retención

Se cambian en **Administración → Backups → Horario y retención**, sin recrear el contenedor ([ADR-028](../adr/ADR-028-ajustes-de-operacion-en-la-web.md)). `BACKUP_CRON` y `REPLAY_RETENTION_DAYS` valen mientras no haya valor guardado.

- **La hora** rige desde el día UTC siguiente (el otro, si se guarda en los dos últimos minutos del día). Hasta entonces el crontab lleva dos líneas, cada una con su guarda de fecha, para que cada día haya una copia programada y sólo una. Si la hora se retrasa más de dos horas, ese día pasan más de 26 horas entre copias y el healthcheck y «Estado y avisos» pueden dar la copia por atrasada hasta que se haga la nueva.
- **Los vídeos MP4** de «Sólo grabar» **no entran en la copia**. Descárgalos en Administración → Streaming → [Grabaciones](streaming.md#grabaciones).
- **La retención** vale desde la siguiente copia, programada o encargada desde la web. No borra replays del servidor.
- **Cómo se aplica:** el ejecutor (`admin-executor.sh`) lee los dos ajustes cada 5 segundos, con la misma conexión que ya usaba, y actualiza el crontab (`lib/schedule.sh`). El estado aplicado se guarda en el volumen de métricas (`.s9-backup-schedule`) y `entrypoint.sh` lo recupera al recrear el contenedor.
- **Si algo falla, se sigue copiando:** con la base de datos caída o un valor inválido sigue el último horario válido; sin fichero de estado o con uno corrupto, el del crontab instalado y, si el contenedor es nuevo, `BACKUP_CRON` hasta que se relean los ajustes. La web avisa si un valor no es válido, no se puede leer o no se ha podido aplicar.
- **Comprobar:** `docker compose exec backup cat /etc/crontabs/root`.
- **Volver al valor de la instalación:** guarda en la web la hora y los días de siempre. Para dejar de tener valor guardado habría que borrar las filas `backup.*` de `system_settings`.

## Cómo funciona

Cada ejecución de `backup.sh`:

1. `pg_dump -Fc` de la base `arena` con el usuario `arena` (**fuente crítica**).
2. Copia al staging de `arena_maps`, `arena_bot_sources`, `arena_assets` y `arena_replays`
   (replays **seleccionados por `replay_artifacts`**, V1 REPLAYS PR-6/D-13: oficiales y protegidos publicados
   siempre; el resto de publicados creados en los últimos días que fija la retención (la guardada en la web o `REPLAY_RETENTION_DAYS`); consulta en
   `infrastructure/backup/lib/replay-selection.sql`. Sólo se copian los nombres canónicos
   `<battle_id>.<intento>.s9r|s9v` de la raíz del volumen: `.partial/`, `.trash/`, `.quarantine/` y el formato
   anterior nunca entran. Un enlace simbólico seleccionado es error de la fuente y no se copia; un fichero que
   desapareció entre la consulta y la copia es un aviso. Borrar un replay desde la web **no** lo purga de las
   copias ya hechas, que lo conservan hasta su propia retención).
3. `manifest.sha256` (incluye el dump) y `manifest.json` (cobertura por fuente).
4. `restic backup --tag s9-arena-data --host $RESTIC_HOSTNAME <staging>` y, aparte,
   `restic backup --tag s9-arena-secrets` de `infrastructure/secrets` (**fuente crítica**).
5. `restic forget --keep-daily 14 --keep-weekly 8 --keep-monthly 12 --prune --host … --group-by host,tags`
   y `restic check --read-data-subset=<n>/N`: cada copia lee los **datos** de 1/N del repositorio,
   rotando la franja por día (`RESTIC_CHECK_SUBSET_PARTS`, por defecto 7: todo el repositorio en 7
   copias correctas seguidas; `1` = lectura completa cada vez). El resultado va a la métrica
   `s9_backup_check_ok`.

Una fuente no crítica vacía o con error se registra en el manifest y en métricas, pero no impide
la copia de las demás; un fallo de PostgreSQL o de los secretos es `FULL FAILURE`.

El `entrypoint.sh` escribe el crontab, hace un `--dry-run` de validación (si el backend SFTP está
mal configurado **aborta el arranque**), lanza en segundo plano el **ejecutor de órdenes de la web**
(`admin-executor.sh`; se relanza si muere) y deja `crond` en primer plano. El ejecutor se apaga
con `S9_ADMIN_EXECUTOR_ENABLED=0` **en el entorno del contenedor**, que sólo se consigue con un
override de compose ([abajo](#desde-la-web-administración--backups)): en `infrastructure/.env` no
tiene efecto.

**Replays tras actualizar desde 0.4.x.** Los ficheros del formato anterior (`*.replay`,
`*.replay.json`) no están en `replay_artifacts` y **dejan de copiarse**; siguen en el volumen y en
los snapshots previos hasta que la retención los pode. Antes de actualizar, haz una copia con un
`RESTIC_HOSTNAME` propio para conservarlos ([upgrades.md](upgrades.md#actualizar-una-instalación-04x-a-050)).

## Puesta en marcha

Una vez por instalación ([first-run.md](first-run.md#4-repositorio-de-copias)):

```bash
DC="docker compose -f infrastructure/docker-compose.yml --env-file infrastructure/.env --profile production --profile streaming"
$DC exec backup /usr/local/bin/backup.sh --init-repo
$DC exec backup /usr/local/bin/backup.sh --dry-run    # plan, sin escribir nada
```

`RESTIC_HOSTNAME` debe ser un nombre lógico fijo: con el hostname del contenedor (que cambia en
cada recreación) la retención nunca podaría nada.

## Comprobación diaria

Tres lecturas, de menos a más profundas (ninguna modifica nada):

```bash
# 1. Estado del contenedor y motivo
docker inspect --format '{{.State.Health.Status}}' infrastructure-backup-1
$DC exec backup /usr/local/bin/healthcheck.sh          # imprime BACKUP OK / STARTING / UNHEALTHY: <motivo>

# 2. Últimos snapshots (sin lock)
$DC exec backup sh -c 'restic snapshots --no-lock --latest 3'

# 3. Evidencia completa de un snapshot: dump real, checksum recalculado, manifest (JSON)
$DC exec backup /usr/local/bin/evidence.sh            # o --snapshot <id>
```

Con backend SFTP, `restic` dentro del contenedor necesita el `~/.ssh` que prepara `backup.sh` en
su primera ejecución (ni `evidence.sh` ni una orden `restic` suelta lo preparan): en un contenedor
recién recreado que aún no ha hecho ninguna copia, las lecturas 2 y 3 fallan con
`Host key verification failed` hasta la primera copia.

`evidence.sh` usa siempre `--no-lock`, nunca ejecuta `check`, `forget`, `prune` ni `unlock` y no
imprime secretos ni el destino. Demuestra que la copia **existe y es íntegra**, no que se pueda
**restaurar**: eso sólo lo demuestra un ensayo ([restore.md](restore.md#ensayo)).

Logs de la última ejecución:

```bash
$DC logs --since 26h backup | grep -E 'SUCCESS|FAILURE|ERROR'
```

## Estados del healthcheck

`healthcheck.sh` exige, en este orden: `crond` vivo; fichero de métricas; última ejecución con
código 0, `run_success=1`, `postgres_success=1`, `snapshot_created=1`; y último éxito con
**≤ 26 h** (`BACKUP_MAX_AGE_HOURS`).

| Salida | Estado Docker | Significa |
|---|---|---|
| `BACKUP OK: último éxito hace Nh` | healthy | copia reciente y completa |
| `BACKUP STARTING: sin copia todavía` | healthy | contenedor recién creado, dentro de la ventana de gracia (26 h) |
| `BACKUP UNHEALTHY: el último éxito tiene Nh (> 26h): copia rancia` | unhealthy | típico tras tener la máquina apagada más de un día; vuelve a `healthy` tras la siguiente copia correcta |
| `BACKUP UNHEALTHY: la última ejecución terminó con código …` / `fuente crítica falló` | unhealthy | revisar logs; ver tabla de errores |
| `BACKUP UNHEALTHY: crond no está vivo` | unhealthy | nada disparará la copia |

**Nadie recibe aviso** de un `unhealthy`: no hay alertas desplegadas (el perfil `observability`
no corre). La comprobación diaria es manual ([TD-007](../roadmap/technical-debt.md#td-007)).

## Retención

`--keep-daily 14 --keep-weekly 8 --keep-monthly 12`, agrupada por `host,tags`, aplicada al final de
cada copia correcta. Cambiar `RESTIC_HOSTNAME` deja los snapshots anteriores en un grupo que la
política ya no toca.

> **DANGER** — `restic forget … --prune` a mano
>
> **PRECONDITION:** decisión explícita del operador sobre qué snapshots eliminar, con `--dry-run`
> revisado y una copia del repositorio fuera de este host.
>
> **EFFECT:** borra snapshots y sus datos del repositorio de forma irreversible.
>
> **ROLLBACK:** ninguno. No forma parte de la operación normal: la retención ya la aplica `backup.sh`.

## Copia manual

```bash
$DC exec backup /usr/local/bin/backup.sh
```

Útil tras un apagado largo o antes de una actualización. Escribe en el repositorio (crea un
snapshot y aplica la retención). Duración típica observada: decenas de segundos con el volumen de
datos actual.

## Desde la web (Administración → Backups)

Desde 0.5.0 la pantalla **Administración → Backups** (`#/backups`) es el procedimiento normal para un
único administrador ([guía de administración](../user/administration.md#backups)):

- **Hacer una copia ahora** (`backup.run`): la misma copia que la programada.
- **Verificar** (`backup.verify`): `restic check` con lectura de datos y, desde la fila de un
  snapshot, restauración a un directorio temporal con comprobación del manifiesto.
- **Ensayar restauración** (`restore.rehearsal`): restaura en un temporal aislado y comprueba
  manifiesto, volcado, filas por tabla, versión de los datos (migraciones) y sha256 de los replays.
  **No toca la base de datos viva ni los ficheros.**
- **Restaurar…** (`restore.live`): restauración viva con modo mantenimiento y copia previa verificada;
  ver [restore.md](restore.md#procedimiento-normal-desde-la-web).

La web nunca recibe las credenciales de restic: encarga la orden en `admin_operations` y la ejecuta
el ejecutor del contenedor `backup`, que publica su latido, la salud del repositorio y la lista de
snapshots en `backup_executor_state`. La copia programada y la web comparten un cerrojo: nunca hay dos
copias a la vez. En «Estado del sistema», un ejecutor sin latido aparece como servicio **degradado**
(«Copias de seguridad», motivo `executor_stale`); los **avisos** se dan si la última copia falló o es
antigua.

**Apagar el ejecutor.** El compose no entrega `S9_ADMIN_EXECUTOR_ENABLED` al servicio `backup`, así
que ponerla en `infrastructure/.env` no hace nada. Para apagarlo sin tocar el compose canónico se usa
un override y se recrea sólo `backup`:

```yaml
# infrastructure/docker-compose.backup-executor-off.yml
services:
  backup:
    environment:
      S9_ADMIN_EXECUTOR_ENABLED: "0"
```

```bash
$DC -f infrastructure/docker-compose.backup-executor-off.yml up -d --no-build --no-deps backup
# el log dice «ejecutor de órdenes de la web DESACTIVADO»; la copia programada sigue
```

El override hay que pasarlo en **todas** las órdenes siguientes de ese servicio: si no, la próxima
recreación vuelve a encenderlo. Sin override, la única forma de pararlo es parar el contenedor
(`$DC stop backup`), que detiene también la copia programada.

## Errores / limitaciones

| Síntoma | Causa | Remedio |
|---|---|---|
| `Is there a repository at the following location?` → `FULL FAILURE` | repositorio no inicializado o `RESTIC_REPOSITORY` con errata | `--init-repo` (revisa antes la ruta) |
| «CONFIG INCOMPLETA» y el contenedor reinicia | `RESTIC_HOSTNAME` vacío | definirlo en `.env` |
| «ARRANQUE ABORTADO: backend sftp mal configurado» | falta `ssh`, la clave o `known_hosts` (o está vacío) | rellenar los secretos `restic_ssh_*` |
| `SSH_BOOTSTRAP_RESULT=HOST_KEY_MISMATCH` | la huella del host no coincide con `known_hosts` | verificar el host; nunca desactivar la comprobación |
| `pg_dump FALLÓ` | BD caída o contraseña distinta de `postgres_password` | `$DC ps postgres`, logs |
| Disco del host lleno durante la copia | el staging duplica los volúmenes en `backup_work` | más espacio o menos retención de replays |
| La pantalla Backups dice «servicio de copias no disponible» (409 `executor_unavailable`) | el ejecutor no late (contenedor caído, o apagado con el override de [Apagar el ejecutor](#desde-la-web-administración--backups)) | `$DC ps backup` y sus logs |
| Justo tras arrancar el ejecutor, la primera verificación de un snapshot da 409 `unknown_snapshot` | el ejecutor aún no ha publicado la lista de snapshots | recargar la pantalla y repetir |

## Estado actual

- **FUNCIONA ACTUALMENTE:** copia diaria con `pg_dump`, volúmenes, secretos en snapshot aparte,
  manifest con checksum del dump, retención y `restic check` con lectura rotativa de datos.
- **V1 0.5.0 (en `main`):** copia, verificación, ensayo y restauración viva desde la web, validados en
  laboratorio el 2026-11-30 sobre una copia anonimizada de una instalación real (backup real,
  restauración y verificación con sha256, detección de un pack corrompido con `--read-data`, y una
  restauración viva por la web sin diferencias en 41 tablas).
- **PARCIAL:** las alertas son avisos de «Estado del sistema» en la web; sin el perfil `observability`
  no hay Alertmanager. El destino de las copias y la máquina que las produce pueden compartir dominio
  de fallo físico ([TD-007](../roadmap/technical-debt.md#td-007)).
- **PENDIENTE:** ensayo periódico registrado ([TD-025](../roadmap/technical-debt.md#td-025)).

## Documentación relacionada

[restore.md](restore.md) · [first-run.md](first-run.md) · [readiness.md](readiness.md) ·
[shutdown.md](shutdown.md) · [docker.md](docker.md#volúmenes) ·
[ADR-010](../adr/ADR-010-devops-ci-observabilidad-backup.md) ·
Históricos: [../history/operaciones/BACKUP_RUNTIME_ALIGNMENT.md](../history/operaciones/BACKUP_RUNTIME_ALIGNMENT.md),
[../testing/drills/backup-evidencia.md](../testing/drills/backup-evidencia.md).

## Verificación

| Afirmación | Estado | Evidencia |
|---|---|---|
| Qué copia y en qué orden | CODE_VERIFIED | `infrastructure/backup/backup.sh:55-80,531-772` |
| Tags `s9-arena-data` / `s9-arena-secrets`, retención 14/8/12 | CODE_VERIFIED | `backup.sh:747,753,771` |
| `--init-repo` idempotente; nunca automático | CODE_VERIFIED | `backup.sh:505-517` |
| El entrypoint aborta si el SFTP está mal configurado | CODE_VERIFIED | `infrastructure/backup/entrypoint.sh` (dry-run rc=3 → exit 1) |
| Criterios y umbral de 26 h del healthcheck | CODE_VERIFIED | `infrastructure/backup/healthcheck.sh:36-107` |
| `evidence.sh` sólo lectura (`--no-lock`) y sin preparación SSH propia | CODE_VERIFIED | `infrastructure/backup/evidence.sh:1-30,99`; `grep setup_ssh evidence.sh` → 0 |
| Última copia 2026-10-15 04:15 UTC correcta, `restic check` sin errores | RUNTIME_VERIFIED (sólo lectura) | verificación de la consolidación, 2026-10-15 (logs y health del contenedor `backup`) |
| Sin alertas desplegadas | RUNTIME_VERIFIED (auditoría) | perfil `observability` no en ejecución |
