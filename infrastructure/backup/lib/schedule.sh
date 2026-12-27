# shellcheck shell=bash
# W-14 · Hora de la copia diaria y retención de replays dentro de la copia, editables desde la web (Administración →
# Copias de seguridad) sin recrear el contenedor. Lo cargan entrypoint.sh (arranque) y admin-executor.sh (cada 5 s).
# ADR-028.
#
# QUIÉN MANDA. Sin valor guardado, BACKUP_CRON y REPLAY_RETENTION_DAYS, como siempre: la línea de crontab es la de
# antes, byte a byte. Con valor guardado, ese valor. Si no se puede leer (BD caída, tabla ausente) o no vale, sigue lo
# último válido; crond nunca se queda sin línea y no depende de la BD ni del ejecutor para copiar.
#
# UNA COPIA PROGRAMADA AL DÍA. Cada día UTC lo rige entero el horario vigente cuando empezó: un cambio entra al empezar
# el día UTC siguiente. Así no hay copia doble (la de hoy ya se hizo y la hora nueva es posterior) ni día sin copia (la
# hora nueva ya pasó). Mientras tanto el crontab lleva las DOS líneas, cada una con su guarda de fecha: el relevo
# ocurre aunque el ejecutor o la BD estén caídos a medianoche.
#
# ESTADO en un fichero del volumen de métricas (sobrevive a recrear el contenedor), validado al leerlo y nunca
# ejecutado: active/next = «env» o HH:MM; from = AAAAMMDD desde el que rige `next` (0 = nada pendiente);
# retention = «env» o días. Si falta o está corrupto se deduce del crontab instalado (sigue ahí mientras no se recree el
# contenedor) y, si tampoco se puede, equivale a «sin valor guardado».

: "${BACKUP_CRON:=15 4 * * *}"
: "${METRICS_DIR:=/textfile}"
: "${CRONTAB_FILE:=/etc/crontabs/root}"
: "${BACKUP_SCHEDULE_STATE:=$METRICS_DIR/.s9-backup-schedule}"

SCHED_ACTIVE="env"
SCHED_NEXT="env"
SCHED_FROM=0
SCHED_RETENTION="env"
SCHED_DEDUCED=0

sched_valid_time() { [[ "$1" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]]; }
sched_valid_retention() { [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$1" -le 36500 ]; }

# Fecha y hora UTC. En UNA llamada: dos llamadas podrían caer en días distintos.
sched_now() { date -u '+%Y%m%d %H%M'; }
sched_tomorrow() { date -u -d "$1 + 1 day" +%Y%m%d; }

# «env» o HH:MM ⇒ expresión cron.
sched_cron_of() {
  if [ "$1" = env ]; then printf '%s' "$BACKUP_CRON"; else printf '%d %d * * *' "$((10#${1#*:}))" "$((10#${1%%:*}))"; fi
}

sched_load() {
  SCHED_DEDUCED=0
  sched_read_state || sched_read_crontab
}

# Fichero de estado ⇒ SCHED_*. Devuelve 1, sin tocarlos, si falta o no vale.
sched_read_state() {
  local k v a=env n=env f=0 r=env
  [ -s "$BACKUP_SCHEDULE_STATE" ] && [ -r "$BACKUP_SCHEDULE_STATE" ] || return 1
  while IFS='=' read -r k v; do
    case "$k" in active) a="$v" ;; next) n="$v" ;; from) f="$v" ;; retention) r="$v" ;; esac
  done <"$BACKUP_SCHEDULE_STATE"
  # Todo o nada: con un campo inválido no se aprovecha ninguno.
  { [ "$a" = env ] || sched_valid_time "$a"; } || return 1
  { [ "$n" = env ] || sched_valid_time "$n"; } || return 1
  { [ "$r" = env ] || sched_valid_retention "$r"; } || return 1
  [[ "$f" =~ ^(0|2[0-9]{7})$ ]] || return 1
  SCHED_ACTIVE="$a" SCHED_NEXT="$n" SCHED_FROM="$f" SCHED_RETENTION="$r"
}

# Expresión cron ⇒ «env» o HH:MM (vacío si no es ninguna de las dos).
sched_time_of() {
  if [ "$1" = "$BACKUP_CRON" ]; then
    printf env
  elif [[ "$1" =~ ^([0-9]{1,2})\ ([0-9]{1,2})\ \*\ \*\ \*$ ]]; then
    printf '%02d:%02d' "$((10#${BASH_REMATCH[2]}))" "$((10#${BASH_REMATCH[1]}))"
  fi
}

# Crontab instalado ⇒ SCHED_*. Sólo se acepta si, vuelto a escribir, da EXACTAMENTE lo mismo: un crontab ajeno o tocado
# a mano no se interpreta. SCHED_INSTALLED: el de antes de que entrypoint.sh lo reescribiera.
sched_read_crontab() {
  local installed="${SCHED_INSTALLED-$(cat "$CRONTAB_FILE" 2>/dev/null)}" first second
  SCHED_ACTIVE="env" SCHED_NEXT="env" SCHED_FROM=0 SCHED_RETENTION="env"
  [ -n "$installed" ] || return 0
  first="${installed%%$'\n'*}" second="${installed##*$'\n'}"
  SCHED_ACTIVE="$(sched_time_of "$(cut -d' ' -f1-5 <<<"$first")")"
  SCHED_NEXT="$(sched_time_of "$(cut -d' ' -f1-5 <<<"$second")")"
  if [[ "$second" =~ \ -ge\ (2[0-9]{7})\ \] ]]; then SCHED_FROM="${BASH_REMATCH[1]}"; fi
  if [[ "$first" =~ REPLAY_RETENTION_DAYS=([0-9]+)\  ]]; then SCHED_RETENTION="${BASH_REMATCH[1]}"; fi
  if { [ "$SCHED_ACTIVE" = env ] || sched_valid_time "$SCHED_ACTIVE"; } &&
    { [ "$SCHED_NEXT" = env ] || sched_valid_time "$SCHED_NEXT"; } &&
    { [ "$SCHED_RETENTION" = env ] || sched_valid_retention "$SCHED_RETENTION"; } &&
    [ "$(sched_render)" = "$installed" ]; then
    [ "$SCHED_ACTIVE$SCHED_NEXT$SCHED_FROM$SCHED_RETENTION" = envenv0env ] || SCHED_DEDUCED=1
  else
    SCHED_ACTIVE="env" SCHED_NEXT="env" SCHED_FROM=0 SCHED_RETENTION="env"
  fi
}

sched_save() {
  local tmp="$BACKUP_SCHEDULE_STATE.tmp"
  printf 'active=%s\nnext=%s\nfrom=%s\nretention=%s\n' \
    "$SCHED_ACTIVE" "$SCHED_NEXT" "$SCHED_FROM" "$SCHED_RETENTION" >"$tmp" 2>/dev/null || return 1
  mv -f "$tmp" "$BACKUP_SCHEDULE_STATE"
}

# Contenido del crontab para el estado cargado. Sin `%` (cron lo trata aparte en algunas implementaciones).
sched_render() {
  # shellcheck disable=SC2016 # la fecha la calcula cron al ejecutar, no aquí
  local cmd="/usr/local/bin/backup.sh >> /proc/1/fd/1 2>&1" today='[ "$(date -u -I | tr -d -)"'
  [ "$SCHED_RETENTION" = env ] || cmd="REPLAY_RETENTION_DAYS=$SCHED_RETENTION $cmd"
  if [ "$SCHED_FROM" = 0 ]; then
    printf '%s %s\n' "$(sched_cron_of "$SCHED_ACTIVE")" "$cmd"
  else
    printf '%s %s -lt %s ] && %s\n' "$(sched_cron_of "$SCHED_ACTIVE")" "$today" "$SCHED_FROM" "$cmd"
    printf '%s %s -ge %s ] && %s\n' "$(sched_cron_of "$SCHED_NEXT")" "$today" "$SCHED_FROM" "$cmd"
  fi
}

# Deja el crontab como dice el estado (sin tocarlo si ya lo está). Escritura atómica: crond ignora los nombres con punto
# y relee al empezar cada minuto, ANTES de decidir qué toca, si cambió el directorio o existe `cron.update` (por si el
# cambio cae en el mismo segundo que su última lectura).
sched_install() {
  local want dir
  want="$(sched_render)"
  [ -f "$CRONTAB_FILE" ] && [ "$(cat "$CRONTAB_FILE" 2>/dev/null)" = "$want" ] && return 0
  dir="$(dirname "$CRONTAB_FILE")"
  printf '%s\n' "$want" 2>/dev/null >"$CRONTAB_FILE.new" || return 1
  mv -f "$CRONTAB_FILE.new" "$CRONTAB_FILE" || return 1
  basename "$CRONTAB_FILE" >>"$dir/cron.update" 2>/dev/null || true
}

# Lleva el estado hacia lo guardado en la web: $1 hora («env» o HH:MM), $2 retención («env» o días). Sólo escribe si algo
# cambia. Devuelve 1 si no se pudo guardar o instalar (se reintenta en el siguiente ciclo; crond sigue con lo anterior).
sched_apply() {
  local want_time="$1" want_ret="$2" now today hhmm tomorrow before
  sched_load
  before="$SCHED_ACTIVE|$SCHED_NEXT|$SCHED_FROM|$SCHED_RETENTION"
  # Deducido del crontab: se vuelve a guardar aunque no cambie nada.
  [ "$SCHED_DEDUCED" = 0 ] || before=""
  now="$(sched_now)" || return 1
  today="${now% *}" hhmm="${now#* }"
  tomorrow="$(sched_tomorrow "$today")" || return 1
  # El día del relevo ya llegó: lo pendiente pasa a ser lo vigente.
  if [ "$SCHED_FROM" != 0 ] && [ "$today" -ge "$SCHED_FROM" ]; then SCHED_ACTIVE="$SCHED_NEXT" SCHED_FROM=0; fi
  SCHED_RETENTION="$want_ret"
  # En los dos últimos minutos del día no se programa ningún relevo: podría instalarse ya pasada la medianoche y perder
  # una copia de las 00:00. Se hace en el ciclo siguiente.
  if [ "$((10#$hhmm))" -lt 2358 ]; then
    if [ "$(sched_cron_of "$want_time")" = "$(sched_cron_of "$SCHED_ACTIVE")" ]; then
      # La misma hora, aunque cambie de dónde sale (instalación o web): no hay relevo.
      SCHED_ACTIVE="$want_time" SCHED_FROM=0
    elif [ "$SCHED_FROM" = 0 ] || [ "$want_time" != "$SCHED_NEXT" ] || [ "$SCHED_FROM" -gt "$tomorrow" ]; then
      # La última condición: el reloj retrocedió y el relevo quedaría a días vista.
      SCHED_NEXT="$want_time" SCHED_FROM="$tomorrow"
    fi
  fi
  [ "$SCHED_FROM" != 0 ] || SCHED_NEXT="$SCHED_ACTIVE"
  if [ "$before" != "$SCHED_ACTIVE|$SCHED_NEXT|$SCHED_FROM|$SCHED_RETENTION" ]; then
    # Sin estado persistente no se cambia el horario: al recrear el contenedor se perdería a mitad de un relevo.
    sched_save || { sched_load; return 1; }
  fi
  sched_install
}
