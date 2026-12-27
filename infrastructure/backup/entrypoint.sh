#!/bin/bash
# Entrypoint del servicio backup: programa el cron diario (BACKUP_CRON o, si hay
# una hora guardada en la web, ésa: ver lib/schedule.sh) y
# ejecuta un dry-run inicial para validar la configuración al arrancar.
set -euo pipefail

: "${BACKUP_CRON:=15 4 * * *}"
# CRONTAB_FILE es overrideable SÓLO para que los tests (sin Docker) puedan
# ejecutar este entrypoint de verdad contra un directorio temporal en vez de
# /etc/crontabs/root (que no existe fuera de la imagen alpine). En producción
# siempre vale el valor por defecto.
: "${CRONTAB_FILE:=/etc/crontabs/root}"
# Idéntica razón de ser que CRONTAB_FILE: permite a los tests apuntar a un
# backup.sh de prueba sin Docker. En producción siempre vale el valor por
# defecto (el real, instalado por el Dockerfile).
: "${BACKUP_SH:=/usr/local/bin/backup.sh}"

# Lo que hubiera (reinicio sin recrear): con el fichero de estado perdido, lib/schedule.sh lo deduce de aquí.
SCHED_INSTALLED="$(cat "$CRONTAB_FILE" 2>/dev/null || true)"
# Lo PRIMERO es la línea de siempre: pase lo que pase con lo de abajo, crond copia.
echo "$BACKUP_CRON /usr/local/bin/backup.sh >> /proc/1/fd/1 2>&1" > "$CRONTAB_FILE"

# CARRIL E: marca de arranque para healthcheck.sh. Sin ella, un contenedor
# recién creado (que aún no ha ejecutado su primer cron) no se puede
# distinguir de uno que lleva días sin hacer una sola copia — y el segundo es
# exactamente el fallo que el healthcheck debe ver. No sirve `/proc/uptime`:
# dentro del contenedor es el del HOST. Se escribe con `|| true` porque no
# poder fechar el arranque no debe impedir arrancar: healthcheck.sh falla en
# cerrado si la marca no está, que es la respuesta segura.
: "${METRICS_DIR:=/textfile}"
: "${BACKUP_BOOT_MARKER:=$METRICS_DIR/.container_started}"
mkdir -p "$METRICS_DIR" 2>/dev/null || true
date +%s > "$BACKUP_BOOT_MARKER" 2>/dev/null || true
# W-14 · Si hay una hora o una retención guardadas en la web, el fichero de estado del volumen las conserva al recrear
# el contenedor, también con la BD caída.
: "${SCHEDULE_LIB:=/usr/local/bin/lib/schedule.sh}"
if [ -r "$SCHEDULE_LIB" ]; then
  # shellcheck source=lib/schedule.sh
  source "$SCHEDULE_LIB"
  sched_load
  sched_install || printf '{"level":"warn","service":"backup","msg":"no se pudo aplicar el horario guardado en la web: sigue BACKUP_CRON"}\n'
  printf '{"level":"info","service":"backup","msg":"cron programado: %s"}\n' "$(sched_cron_of "$SCHED_ACTIVE")"
else
  printf '{"level":"info","service":"backup","msg":"cron programado: %s"}\n' "$BACKUP_CRON"
fi

# Validación temprana de arranque.
# fix/backup-sftp-scheduled-runtime: este dry-run comprueba que 'ssh' esté
# instalado y que RESTIC_SSH_KEY_FILE/RESTIC_SSH_KNOWN_HOSTS_FILE estén
# presentes cuando RESTIC_REPOSITORY usa el backend sftp:.
#
# Dos clases de fallo, dos respuestas distintas (revisión del operador tras
# el primer intento de este fix):
#   - config "de bootstrap" incompleta (p.ej. RESTIC_REPOSITORY aún sin
#     definir, el día 1 antes de terminar `.env`): NO se aborta el arranque
#     — la alerta BackupTooOld ya avisa a las 26 h, y bloquear el contenedor
#     entero por una variable que el operador va a rellenar en un momento
#     sería peor que el problema que resuelve.
#   - backend sftp CONFIGURADO pero roto (ssh ausente de la imagen, o falta
#     la clave/el known_hosts, o el known_hosts está vacío): esto no es un
#     estado transitorio, es un defecto de imagen/despliegue — exactamente
#     el que motivó este fix. backup.sh señala este caso con el código de
#     salida 3 (ver backup.sh). Dejar que el contenedor arranque igual sólo
#     pospone el descubrimiento del fallo al primer cron, 24 h después: el
#     contenedor se NIEGA a arrancar y lo dice con un mensaje claro.
set +e
"$BACKUP_SH" --dry-run
dry_run_status=$?
set -e
if [ "$dry_run_status" -eq 3 ]; then
  printf '{"level":"error","service":"backup","msg":"ARRANQUE ABORTADO: backend sftp mal configurado (ssh ausente y/o clave/known_hosts faltante o vacío) — ver el log de backup.sh justo arriba para el detalle exacto"}\n' >&2
  exit 1
fi

# V1 ADM-6 · ejecutor de las órdenes de la web (Administración → Backups) en segundo plano, junto al cron. Si muere se
# relanza (las órdenes que tenía en curso caducan por lease y quedan fallidas, nunca se reintentan solas). Overrideable
# (ADMIN_EXECUTOR) por la misma razón que BACKUP_SH; si no existe (tests sin Docker) o se apaga con
# S9_ADMIN_EXECUTOR_ENABLED=0, el contenedor sigue haciendo sólo las copias programadas.
: "${ADMIN_EXECUTOR:=/usr/local/bin/admin-executor.sh}"
if [ "${S9_ADMIN_EXECUTOR_ENABLED:-1}" = 1 ] && [ -x "$ADMIN_EXECUTOR" ]; then
  ( while :; do "$ADMIN_EXECUTOR"; sleep 10; done ) >> /proc/1/fd/1 2>&1 &
  printf '{"level":"info","service":"backup","msg":"ejecutor de órdenes de la web en marcha"}\n'
else
  printf '{"level":"warn","service":"backup","msg":"ejecutor de órdenes de la web DESACTIVADO: la pantalla Backups no podrá encargar nada"}\n'
fi

exec crond -f -l 2
