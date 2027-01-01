#!/usr/bin/env bash
# V1 ADM-6 · EJECUTOR de las órdenes de copias que se piden desde la web (Administración → Backups).
#
# Vive en el contenedor `backup`, que YA tiene restic, pg_dump, la contraseña del repositorio y los volúmenes: la API
# nunca recibe esas credenciales. El canal es la BD (el marco ADM-1, `admin_operations`), con el rol que este servicio
# ya usaba para `pg_dump`; no abre puertos. Ver apps/api/src/services/admin-backups.ts para el lado de la API.
#
# BUCLE (cada EXEC_POLL_SECONDS):
#   0. W-14 · Lee en `system_settings` la hora de la copia y la retención de replays guardadas en la web y, si han
#      cambiado, actualiza el crontab (lib/schedule.sh). Si no puede leerlas o no valen, sigue lo último válido.
#   1. Publica su latido y lo que la web enseña en `backup_executor_state`: horario vigente, retención, última
#      copia (de las métricas de backup.sh) y, cada EXEC_SNAPSHOTS_EVERY s y con cada orden, la lista de snapshots y la
#      salud del repositorio. NUNCA credenciales, rutas ni contenido del dump.
#   2. Reclama UNA orden `pending` de sus tipos (UPDATE … FOR UPDATE SKIP LOCKED, lease renovado en segundo plano),
#      VUELVE A VALIDAR sus parámetros (la fila no es de fiar) y la ejecuta con el cerrojo de copias (flock, el mismo
#      que toma backup.sh del cron: nunca dos copias a la vez).
#   3. Escribe el resultado (JSON acotado, sin secretos) y la auditoría en la misma sentencia.
#
# TIPOS:
#   backup.run          backup.sh (el mismo del cron) y el id del snapshot creado.
#   backup.verify       restic check --read-data-subset=N% y, con snapshotId, restore.sh --restore + --verify en temporal.
#   restore.rehearsal   ENSAYO AISLADO: restaura en un directorio temporal, verifica manifest y dump, cuenta filas por
#                       tabla y migraciones DESDE EL DUMP (sin cargarlo en ninguna BD), comprueba el sha256 de cada
#                       replay contra replay_artifacts del dump y lo borra. Jamás escribe en la BD viva ni en volúmenes.
#   restore.live        RESTAURACIÓN VIVA (D-2). Exige el modo mantenimiento ligado a ESTA orden (lo activa la API al
#                       confirmarla). Fases: espera a que no haya nada en juego → valida el snapshot (como el ensayo, y
#                       migraciones IGUALES a las vivas) → COPIA PREVIA con backup.sh y su verificación (sin copia previa
#                       verificada NO se toca nada) → BD en UNA transacción (pg_restore --clean | psql -1, con la orden,
#                       el mantenimiento y la auditoría reescritos dentro) → volúmenes (copia aditiva: nunca borra) →
#                       verificación (recuentos, migraciones, sha256) → sale del mantenimiento. Si algo falla tras tocar
#                       algo, vuelve a la COPIA PREVIA por el mismo camino; si también eso falla, deja el mantenimiento
#                       activo y la orden fallida con el id de la copia previa (la web permite salir y reintentar).
#                       Antes de tocar nada exige que la orden la haya CONFIRMADO un admin activo (`confirmed_by` +
#                       `admin.op.confirmed`): la fila no es de fiar. La auditoría posterior al snapshot se CONSERVA
#                       (se exporta antes y se reinserta, con su id y su fecha, en la misma transacción). La vuelta
#                       atrás deja los volúmenes IDÉNTICOS a la copia previa: retira sólo lo que trajo el snapshot
#                       fallido (registrado antes de copiar), sin seguir enlaces ni salir de /restore-target/*.
#   Ningún volcado SQL toca el disco (pg_restore | psql por tubería); el directorio de trabajo es 0700/0600 y se vacía
#   al terminar CADA orden (y al arrancar, por si el anterior murió).
#
# Variables (todas con valor por defecto del contenedor; los tests las apuntan a dobles):
#   PGHOST PGUSER PGDATABASE PGPASSWORD_FILE  conexión (la contraseña va en el ENTORNO del proceso, nunca en argv)
#   BACKUP_SH RESTORE_SH                      scripts de copia y restauración
#   RESTORE_TARGET_{MAPS,BOT_SOURCES,REPLAYS,ASSETS}  volúmenes de datos montados en escritura SÓLO para restore.live
#   EXEC_WORK_DIR                             temporales (distinto de WORK_DIR: backup.sh borra el suyo al salir)
#   BACKUP_LOCK_FILE                          cerrojo compartido con backup.sh
set -uo pipefail

: "${PGHOST:=postgres}"
: "${PGUSER:=arena}"
: "${PGDATABASE:=arena}"
: "${BACKUP_SH:=/usr/local/bin/backup.sh}"
: "${RESTORE_SH:=/usr/local/bin/restore.sh}"
: "${EXEC_WORK_DIR:=/tmp/backup-admin}"
: "${METRICS_DIR:=/textfile}"
: "${BACKUP_LOCK_FILE:=$METRICS_DIR/.s9-backup.lock}"
: "${BACKUP_CRON:=15 4 * * *}"
: "${RESTIC_HOSTNAME:=arena-backup-host}"
: "${RESTIC_REPOSITORY:=}"
: "${RESTORE_TARGET_MAPS:=/restore-target/maps}"
: "${RESTORE_TARGET_BOT_SOURCES:=/restore-target/bot-sources}"
: "${RESTORE_TARGET_REPLAYS:=/restore-target/replays}"
: "${RESTORE_TARGET_ASSETS:=/restore-target/assets}"
: "${EXEC_POLL_SECONDS:=5}"
: "${EXEC_SNAPSHOTS_EVERY:=600}"
# Plazo para listar los snapshots: un repositorio que no contesta no deja una orden sin cerrar.
: "${EXEC_LIST_TIMEOUT:=60}"
: "${EXEC_LEASE_SECONDS:=300}"
: "${EXEC_LIVE_LEASE_SECONDS:=1800}"
# Cada cuánto renueva el lease el subproceso de renovación (que muere si muere el ejecutor: REV359-F1).
: "${EXEC_RENEW_SECONDS:=30}"
# Un trabajo o build `running` tocado en esta ventana cuenta como «en juego» (cubre el lock de 10 min de los builds).
: "${EXEC_QUIESCE_STALE_SECONDS:=900}"
: "${EXEC_QUIESCE_TIMEOUT:=900}"
: "${EXEC_LOCK_TIMEOUT:=7200}"
: "${EXEC_DB_LOCK_TIMEOUT:=120}"
: "${EXEC_ONCE:=0}"
: "${HOME:=/root}"
export HOME

KINDS_SQL="'backup.run','backup.verify','restore.rehearsal','restore.live'"
# Tablas cuyo recuento puede cambiar legítimamente durante una restauración (la propia orden, la auditoría reescrita,
# el mantenimiento, el latido, inicios de sesión permitidos en mantenimiento, límites de uso y la cola): no cuentan
# en la verificación posterior.
# R361 (ADM-8) · `service_heartbeats` (033): el worker sigue vivo durante la restauración y escribe su latido en cuanto
# la BD restaurada está confirmada. Un snapshot sin latido (0 filas) frente a la BD viva (1 fila) hacía fallar SIEMPRE
# la verificación y volvía atrás. Es estado de proceso, no un dato: no se restaura ni cuenta.
VOLATILE_TABLES=" audit_log admin_operations maintenance_state backup_executor_state api_usage sessions session_refresh_tokens jobs replay_janitor_state knex_migrations_lock service_heartbeats "

log() { printf '{"ts":"%s","level":"%s","service":"backup-admin","msg":"%s"}\n' "$(date -u +%FT%TZ)" "$1" "$(printf '%s' "$2" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

_dir="${BASH_SOURCE[0]%/*}"
[ "$_dir" = "${BASH_SOURCE[0]}" ] && _dir="."
# shellcheck source=lib/setup-ssh.sh
source "$_dir/lib/setup-ssh.sh"
# shellcheck source=lib/schedule.sh
source "$_dir/lib/schedule.sh"
unset _dir

OWNER="backup-executor:$(hostname 2>/dev/null | tr -cd 'A-Za-z0-9._-' | cut -c1-60):$$"

# ------------------------------------------------------------------------------------------------ utilidades BD

# psql con la contraseña en el ENTORNO de este proceso (nunca en argv) y SQL por stdin (así psql interpola :'var').
pq() { psql -X -q -At -v ON_ERROR_STOP=1 -h "$PGHOST" -U "$PGUSER" -d "$PGDATABASE" "$@"; }

# Literal SQL seguro para un texto arbitrario (comillas simples duplicadas).
sqlq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"; }

is_uuid() { [[ "$1" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; }
is_snapshot_id() { [[ "$1" =~ ^[0-9a-f]{8,64}$ ]]; }

# JSON acotado (el marco guarda como mucho 16 KiB de resultado).
bounded_json() {
  local j="$1"
  if [ "${#j}" -gt 15000 ]; then
    jq -cn --argjson n "${#j}" '{truncated:true, bytes:$n}'
  else
    printf '%s' "$j"
  fi
}

# Vacía el directorio de trabajo (restauraciones, dumps, listas): nada de datos en claro entre órdenes (REV359-F6).
clean_workdir() {
  [ -n "$EXEC_WORK_DIR" ] && [ "$EXEC_WORK_DIR" != "/" ] && [ -d "$EXEC_WORK_DIR" ] || return 0
  find "$EXEC_WORK_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + 2>/dev/null || true
}

# ------------------------------------------------------------------------------------------- protocolo de órdenes

claim_op() {
  pq -v owner="$OWNER" -v lease="$EXEC_LEASE_SECONDS" -f - <<SQL
WITH c AS (
  UPDATE admin_operations
     SET status = 'running', lease_owner = :'owner',
         lease_expires_at = now() + make_interval(secs => :lease),
         attempts = attempts + 1, started_at = COALESCE(started_at, now())
   WHERE id = (SELECT id FROM admin_operations
                WHERE status = 'pending' AND kind IN ($KINDS_SQL)
                ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1)
  RETURNING id, kind, params, attempts
), a AS (
  INSERT INTO audit_log (actor_id, action, target, detail)
  SELECT NULL, 'admin.op.started', 'operation:' || id,
         jsonb_build_object('kind', kind, 'executor', :'owner', 'attempt', attempts) FROM c
)
SELECT json_build_object('id', id, 'kind', kind, 'params', params)::text FROM c;
SQL
}

renew_lease() { # $1 id $2 segundos
  pq -v id="$1" -v owner="$OWNER" -v lease="$2" -f - <<'SQL' >/dev/null 2>&1
UPDATE admin_operations SET lease_expires_at = now() + make_interval(secs => :lease)
 WHERE id = :'id' AND status = 'running' AND lease_owner = :'owner' AND lease_expires_at > now();
SQL
}

progress() { # $1 id $2 json
  pq -v id="$1" -v owner="$OWNER" -v result="$(bounded_json "$2")" -f - <<'SQL' >/dev/null 2>&1
UPDATE admin_operations SET result = :'result'::jsonb
 WHERE id = :'id' AND status = 'running' AND lease_owner = :'owner';
SQL
}

finish_op() { # $1 id $2 done|failed $3 json
  local out
  # F3-02 · La web deja de consultar en cuanto ve la orden terminada: la lista de copias y la última copia se publican
  # ANTES de cerrarla. Sólo en las órdenes que crean copias (`kind` es el de run_one). Si no se puede publicar, o restic
  # no contesta a tiempo, la orden se cierra igual. Tras una restauración en vivo no se piden los tamaños que falten (hasta
  # 5 consultas de 30 s): los completa la siguiente publicación.
  case "${kind:-}" in
    backup.run)
      publish_snapshots
      publish_heartbeat
      ;;
    restore.live)
      publish_snapshots sin-tamanos
      publish_heartbeat
      ;;
  esac
  out="$(pq -v id="$1" -v owner="$OWNER" -v st="$2" -v result="$(bounded_json "$3")" -f - <<'SQL'
WITH u AS (
  UPDATE admin_operations SET status = :'st', result = :'result'::jsonb, finished_at = now(), lease_expires_at = NULL
   WHERE id = :'id' AND status = 'running' AND lease_owner = :'owner' AND lease_expires_at > now()
  RETURNING kind
)
INSERT INTO audit_log (actor_id, action, target, detail)
SELECT NULL, CASE WHEN :'st' = 'done' THEN 'admin.op.succeeded' ELSE 'admin.op.failed' END, 'operation:' || :'id',
       jsonb_build_object('kind', kind, 'executor', :'owner') FROM u
RETURNING 1;
SQL
)"
  [ "$out" = "1" ] || log error "la orden $1 ya no era de este ejecutor (lease perdido): no se escribe su resultado"
}

# Órdenes de sus tipos con el lease CADUCADO (ejecutor anterior muerto): fallidas. Nunca se reintentan solas (una
# restauración a medias la decide el admin desde la web, con la copia previa que dejó escrita en su resultado).
reap_expired() {
  pq -f - <<SQL >/dev/null 2>&1
WITH f AS (
  UPDATE admin_operations
     SET status = 'failed', finished_at = now(), lease_owner = NULL, lease_expires_at = NULL,
         result = COALESCE(result, '{}'::jsonb) || '{"error":"executor_lost"}'::jsonb
   WHERE status = 'running' AND kind IN ($KINDS_SQL) AND lease_expires_at <= now()
  RETURNING id, kind
)
INSERT INTO audit_log (actor_id, action, target, detail)
SELECT NULL, 'admin.op.failed', 'operation:' || id, jsonb_build_object('kind', kind, 'reason', 'lease_expired') FROM f;
SQL
}

# ---------------------------------------------------------------------------------------------- estado publicado

metrics_json() {
  local f="$METRICS_DIR/s9_backup.prom"
  [ -r "$f" ] || { printf '{}'; return 0; }
  awk '
    /^s9_backup_last_exit_code / { ec = $2 }
    /^s9_backup_duration_seconds / { du = $2 }
    /^s9_backup_last_success_timestamp_seconds / { ls = $2 }
    /^s9_backup_source_(files|empty|error)\{source="[a-z_]+"\} / {
      split($1, a, "\""); src = a[2]; k = $1; sub(/\{.*/, "", k); sub(/^s9_backup_source_/, "", k)
      v[src "|" k] = $2; srcs[src] = 1
    }
    END {
      printf "{"
      sep = ""
      if (ec != "") { printf "%s\"exitCode\":%d", sep, ec; sep = "," }
      if (du != "") { printf "%s\"durationSeconds\":%d", sep, du; sep = "," }
      if (ls != "") { printf "%s\"lastSuccessEpoch\":%d", sep, ls; sep = "," }
      printf "%s\"sources\":{", sep
      s2 = ""
      for (s in srcs) {
        printf "%s\"%s\":{\"files\":%d,\"empty\":%d,\"error\":%d}", s2, s, v[s "|files"], v[s "|empty"], v[s "|error"]
        s2 = ","
      }
      printf "}}"
    }' "$f" | jq -c --arg mt "$(date -u -r "$f" +%FT%TZ 2>/dev/null)" '
      . + {finishedAt: (if $mt == "" then null else $mt end),
           lastSuccessAt: (if .lastSuccessEpoch then (.lastSuccessEpoch | todate) else null end),
           outcome: (if .exitCode == null then null elif .exitCode == 0 then "success" elif .exitCode == 2 then "partial" else "failure" end)}
      | del(.lastSuccessEpoch)' 2>/dev/null || printf '{}'
}

# W-14 · Ajustes de la web. SCHED_STATUS: ok | invalid (hay un valor guardado que no vale) | unreadable (la consulta falló)
# | failed (no se pudo escribir el estado o el crontab).
# Sólo se escribe en el log al cambiar de situación: el bucle pasa por aquí cada pocos segundos.
SCHED_STATUS=ok
SCHED_LOGGED=""
sched_note() { # $1 clave de la situación $2 nivel $3 mensaje
  [ "$SCHED_LOGGED" = "$1" ] && return 0
  SCHED_LOGGED="$1"
  [ -z "$3" ] || log "$2" "$3"
}

sync_schedule() {
  local rows line want_time=env want_ret=env
  SCHED_STATUS=ok
  if ! rows="$(pq -f - 2>/dev/null <<'SQL'
SELECT key || '=' || left(value::text, 64) FROM system_settings
 WHERE key IN ('backup.daily_time_utc', 'backup.replay_retention_days');
SQL
  )"; then
    # Ilegible NO es «sin valor guardado»: sigue lo que hubiera (el crontab ya lo lleva).
    SCHED_STATUS=unreadable
    sched_load
    sched_note unreadable warn "no se pueden leer los ajustes de copias: sigue el último horario válido"
    return 0
  fi
  sched_load
  while IFS= read -r line; do
    case "$line" in
      backup.daily_time_utc=*)
        want_time="${line#*=}"
        want_time="${want_time#\"}"
        want_time="${want_time%\"}"
        # Inválido: el último que valía (el pendiente, si lo hay; si no, el vigente).
        sched_valid_time "$want_time" || { want_time="$SCHED_NEXT"; SCHED_STATUS=invalid; }
        ;;
      backup.replay_retention_days=*)
        want_ret="${line#*=}"
        sched_valid_retention "$want_ret" || { want_ret="$SCHED_RETENTION"; SCHED_STATUS=invalid; }
        ;;
    esac
  done <<<"$rows"
  if ! sched_apply "$want_time" "$want_ret"; then
    SCHED_STATUS=failed
    sched_note failed error "no se pudo aplicar el horario de copias guardado: sigue el anterior y se reintenta"
  elif [ "$SCHED_STATUS" = invalid ]; then
    sched_note invalid warn "hay un ajuste de copias guardado que no es válido: se ignora y sigue el último válido"
  else
    sched_note "ok|$SCHED_ACTIVE|$SCHED_NEXT|$SCHED_FROM|$SCHED_RETENTION" info \
      "horario de copias: $(sched_cron_of "$SCHED_ACTIVE")$([ "$SCHED_FROM" = 0 ] || printf ' y desde %s, %s' "$SCHED_FROM" "$(sched_cron_of "$SCHED_NEXT")")"
  fi
}

# Retención de replays que usará la siguiente copia.
retention_days() { if [ "$SCHED_RETENTION" = env ]; then printf '%s' "${REPLAY_RETENTION_DAYS:-180}"; else printf '%s' "$SCHED_RETENTION"; fi; }

# Lo que la web enseña del horario, dentro de `last_run` (sin columnas nuevas).
schedule_json() {
  jq -cn --arg active "$(sched_cron_of "$SCHED_ACTIVE")" --arg next "$(sched_cron_of "$SCHED_NEXT")" --arg from "$SCHED_FROM" \
    --arg ret "$(retention_days)" --arg status "$SCHED_STATUS" \
    --argjson savedTime "$([ "$SCHED_NEXT" = env ] && printf false || printf true)" \
    --argjson savedRet "$([ "$SCHED_RETENTION" = env ] && printf false || printf true)" '
    {activeCron: $active, nextCron: (if $from == "0" then null else $next end),
     nextFrom: (if $from == "0" then null else $from[0:4] + "-" + $from[4:6] + "-" + $from[6:8] end),
     replayRetentionDays: ($ret | tonumber? // null), timeFromWeb: $savedTime, retentionFromWeb: $savedRet, status: $status}'
}

publish_heartbeat() {
  local run
  run="$(metrics_json)"
  run="$(jq -c --argjson s "$(schedule_json)" '. + {settings: $s}' <<<"$run" 2>/dev/null)" || run="$(metrics_json)"
  pq -v owner="$OWNER" -v schedule="$(sched_cron_of "$SCHED_ACTIVE")" \
     -v retention="restic forget --keep-daily 14 --keep-weekly 8 --keep-monthly 12; replays $(retention_days) días" \
     -v last_run="$run" -f - <<'SQL' >/dev/null 2>&1 || log warn "no se pudo publicar el latido en backup_executor_state"
UPDATE backup_executor_state
   SET executor = :'owner', heartbeat_at = now(), schedule = :'schedule', retention = :'retention',
       last_run = :'last_run'::jsonb, updated_at = now();
SQL
}

# V-10 · Tamaño de los snapshots que no lo traen: restic < 0.17 no guarda `summary`. Se pide a `restic stats` una sola vez
# por snapshot (no cambian) y como mucho 5 por publicación: lee sus índices. Sin cerrojo, para no estorbar a la copia
# programada. Cada consulta puede tardar 30 s y la web da por parado al ejecutor sin latido en 120 s: se publica tras cada
# una. Si falla, el tamaño sigue sin constar y ese snapshot pasa detrás de los que han fallado menos.
declare -A SNAP_BYTES=() SNAP_FAILS=()
fill_sizes() { # $1 lista JSON, de la más reciente a la más antigua. Deja FILLED.
  local id n asked=0
  local -a ids=()
  FILLED="$1"
  mapfile -t ids < <(jq -r '.[] | select(.sizeBytes == null) | .id' <<<"$1" |
    while IFS= read -r id; do printf '%s %s\n' "${SNAP_FAILS[$id]:-0}" "$id"; done | sort -s -n -k1,1 | cut -d' ' -f2)
  for id in "${ids[@]}"; do
    if [ -z "${SNAP_BYTES[$id]:-}" ]; then
      [ "$asked" -lt 5 ] || continue
      asked=$((asked + 1))
      n="$(timeout 30 restic stats --no-lock --json --mode restore-size "$id" 2>/dev/null </dev/null | jq -r '.total_size // empty' 2>/dev/null)"
      publish_heartbeat
      if ! [[ "$n" =~ ^[0-9]+$ ]]; then
        SNAP_FAILS[$id]=$((${SNAP_FAILS[$id]:-0} + 1))
        log warn "restic stats falló o venció para el snapshot ${id:0:8}: su tamaño sigue sin constar y se reintentará"
        continue
      fi
      SNAP_BYTES[$id]="$n"
    fi
    FILLED="$(jq -c --arg id "$id" --argjson n "${SNAP_BYTES[$id]}" 'map(if .id == $id then .sizeBytes = $n else . end)' <<<"$FILLED")"
  done
}

# Lista de snapshots (sin rutas) y salud del repositorio: `restic snapshots --json` + jq.
publish_snapshots() { # $1 `sin-tamanos`: no pedir los que falten
  local raw snaps repo
  if raw="$(timeout -k 10 "$EXEC_LIST_TIMEOUT" restic snapshots --json 2>/dev/null)" && snaps="$(printf '%s' "$raw" | jq -c '
        [ .[] | select(.id | test("^[0-9a-f]{8,64}$"))
          | {id, shortId: .short_id, time, tags: (.tags // []), host: .hostname,
             sizeBytes: (.summary.total_bytes_processed // null), files: (.summary.total_files_processed // null)} ]
        | sort_by(.time) | reverse | .[:60]' 2>/dev/null)"; then
    if [ "${1:-}" != sin-tamanos ]; then
      fill_sizes "$snaps"
      snaps="$FILLED"
    fi
    repo="$(jq -cn --arg t "$(date -u +%FT%TZ)" '{ok:true, checkedAt:$t, error:null}')"
  else
    snaps=""
    repo="$(jq -cn --arg t "$(date -u +%FT%TZ)" '{ok:false, checkedAt:$t, error:"restic no pudo listar el repositorio"}')"
  fi
  if [ -n "$snaps" ]; then
    pq -v snaps="$snaps" -v repo="$repo" -f - <<'SQL' >/dev/null 2>&1
UPDATE backup_executor_state SET snapshots = :'snaps'::jsonb, snapshots_at = now(), repo = :'repo'::jsonb, updated_at = now();
SQL
  else
    pq -v repo="$repo" -f - <<'SQL' >/dev/null 2>&1
UPDATE backup_executor_state SET repo = :'repo'::jsonb, updated_at = now();
SQL
  fi
}

# ----------------------------------------------------------------------------------------------- piezas comunes

latest_data_snapshot() {
  restic snapshots --tag s9-arena-data --host "$RESTIC_HOSTNAME" --latest 1 --json 2>/dev/null \
    | jq -r 'if length == 1 then .[0].id else empty end' 2>/dev/null
}

# backup.sh (el mismo del cron) con el cerrojo YA tomado por este ejecutor. Deja BK_RC y BK_SNAPSHOT.
run_backup() {
  local before
  before="$(latest_data_snapshot)"
  # W-14 · la misma retención que la copia programada (la guardada en la web o la del entorno).
  REPLAY_RETENTION_DAYS="$(retention_days)" S9_BACKUP_LOCK_HELD=1 "$BACKUP_SH" >"$EXEC_WORK_DIR/backup.log" 2>&1
  BK_RC=$?
  BK_SNAPSHOT="$(latest_data_snapshot)"
  if [ -n "$BK_SNAPSHOT" ] && [ "$BK_SNAPSHOT" = "$before" ]; then BK_SNAPSHOT=""; fi
  tail -n 40 "$EXEC_WORK_DIR/backup.log" >&2 || true
}

# Restaura un snapshot de datos en un directorio VACÍO y verifica su manifest. Deja STAGE y DUMP.
restore_and_verify() { # $1 id $2 dir
  rm -rf "$2"
  mkdir -p "$2"
  "$RESTORE_SH" --restore "$2" --snapshot "$1" >&2 || { RV_ERR="restore_failed"; return 1; }
  "$RESTORE_SH" --verify "$2" >&2 || { RV_ERR="manifest_mismatch"; return 1; }
  local m
  m="$(find "$2" -name manifest.sha256 ! -path '*/maps/*' ! -path '*/bot_sources/*' ! -path '*/assets/*' ! -path '*/replays/*' | head -1)"
  STAGE="$(dirname "$m")"
  DUMP="$(find "$STAGE" -maxdepth 1 -name 'pgdump-*.dump' | sort | tail -1)"
  [ -n "$DUMP" ] || { RV_ERR="dump_missing"; return 1; }
  pg_restore --list "$DUMP" >/dev/null 2>&1 || { RV_ERR="dump_unreadable"; return 1; }
  return 0
}

# Recuento de filas por tabla, leído DEL DUMP (bloques COPY de `pg_restore -a`), sin cargarlo en ninguna BD.
dump_counts() { # $1 dump ⇒ JSON {tabla: n}
  pg_restore -a -f - "$1" 2>/dev/null | awk '
    incopy && $0 == "\\." { incopy = 0; next }
    incopy { n[t]++; next }
    /^COPY [A-Za-z0-9_."]+ / { t = $2; sub(/^public\./, "", t); gsub(/"/, "", t); n[t] += 0; incopy = 1 }
    END { printf "{"; s = ""; for (k in n) { printf "%s\"%s\":%d", s, k, n[k]; s = "," } printf "}" }'
}

# Migraciones registradas en el dump (knex_migrations.name), una por línea, ordenadas.
dump_migrations() {
  pg_restore -a -t knex_migrations -f - "$1" 2>/dev/null | awk '
    incopy && $0 == "\\." { incopy = 0; next }
    incopy { print $ci; next }
    /^COPY [A-Za-z0-9_."]*knex_migrations \(/ {
      cols = $0; sub(/^[^(]*\(/, "", cols); sub(/\).*$/, "", cols); n = split(cols, c, /, */)
      for (i = 1; i <= n; i++) if (c[i] == "name") ci = i
      FS = "\t"; incopy = 1
    }' | sort
}

live_migrations() { pq -f - <<<"SELECT name FROM knex_migrations ORDER BY name;" | sort; }

# sha256 de cada replay restaurado frente a replay_artifacts DEL DUMP. Deja RP_JSON.
check_replays() { # $1 stage $2 dump
  local map="$EXEC_WORK_DIR/replay-shas.txt" f base want got files=0 ok=0 bad=0 orphan=0
  pg_restore -a -t replay_artifacts -f - "$2" 2>/dev/null | awk '
    incopy && $0 == "\\." { incopy = 0; next }
    incopy { print $bi "." $ai ".s9r " $ri; if ($vi != "\\N") print $bi "." $ai ".s9v " $vi; next }
    /^COPY [A-Za-z0-9_."]*replay_artifacts \(/ {
      cols = $0; sub(/^[^(]*\(/, "", cols); sub(/\).*$/, "", cols); n = split(cols, c, /, */)
      for (i = 1; i <= n; i++) { if (c[i]=="battle_id") bi=i; if (c[i]=="attempt") ai=i; if (c[i]=="recipe_sha256") ri=i; if (c[i]=="view_sha256") vi=i }
      FS = "\t"; incopy = 1
    }' > "$map"
  if [ -d "$1/replays" ]; then
    for f in "$1"/replays/*; do
      [ -f "$f" ] || continue
      base="${f##*/}"
      files=$((files + 1))
      want="$(awk -v n="$base" '$1 == n { print $2; exit }' "$map")"
      if [ -z "$want" ]; then orphan=$((orphan + 1)); continue; fi
      got="$(sha256sum "$f" | cut -d' ' -f1)"
      if [ "$got" = "$want" ]; then ok=$((ok + 1)); else bad=$((bad + 1)); fi
    done
  fi
  RP_JSON="$(jq -cn --argjson f "$files" --argjson o "$ok" --argjson b "$bad" --argjson r "$orphan" \
    '{files:$f, verified:$o, mismatched:$b, withoutRow:$r}')"
  [ "$bad" -eq 0 ] && [ "$orphan" -eq 0 ]
}

# Ensayo de un directorio ya restaurado: recuentos, migraciones (frente a las vivas) y replays. Deja RH_JSON y RH_OK.
analyze_stage() { # $1 stage $2 dump
  local counts dm lm compatible=false missing extra
  counts="$(dump_counts "$2")"
  [ -n "$counts" ] || counts='{}'
  dm="$(dump_migrations "$2")"
  lm="$(live_migrations)"
  missing="$(comm -13 <(printf '%s\n' "$dm" | sed '/^$/d') <(printf '%s\n' "$lm" | sed '/^$/d') | wc -l)"
  extra="$(comm -23 <(printf '%s\n' "$dm" | sed '/^$/d') <(printf '%s\n' "$lm" | sed '/^$/d') | wc -l)"
  [ -n "$dm" ] && [ "$missing" -eq 0 ] && [ "$extra" -eq 0 ] && compatible=true
  RH_OK=1
  check_replays "$1" "$2" || RH_OK=0
  RH_JSON="$(jq -cn --argjson c "$counts" --argjson rp "$RP_JSON" --argjson comp "$compatible" \
    --argjson ns "$(printf '%s\n' "$dm" | sed '/^$/d' | wc -l)" --argjson nl "$(printf '%s\n' "$lm" | sed '/^$/d' | wc -l)" \
    --argjson mi "$missing" --argjson ex "$extra" \
    '{tables:$c, migrations:{snapshot:$ns, live:$nl, missingInSnapshot:$mi, unknownToLive:$ex, compatible:$comp}, replays:$rp}')"
  MIG_COMPATIBLE="$compatible"
}

# ---------------------------------------------------------------------------------------------------- órdenes

op_backup_run() { # $1 id
  run_backup
  local outcome
  case "$BK_RC" in 0) outcome=success ;; 2) outcome=partial ;; *) outcome=failure ;; esac
  local r
  r="$(jq -cn --argjson rc "$BK_RC" --arg o "$outcome" --arg s "$BK_SNAPSHOT" \
      '{exitCode:$rc, outcome:$o, snapshotId:(if $s == "" then null else $s end), shortId:(if $s == "" then null else $s[0:8] end)}')"
  if [ "$BK_RC" = 0 ] || [ "$BK_RC" = 2 ]; then
    [ -n "$BK_SNAPSHOT" ] || { finish_op "$1" failed "$(jq -c '. + {error:"backup.sh terminó sin crear un snapshot nuevo"}' <<<"$r")"; return; }
    finish_op "$1" "done" "$r"
  else
    finish_op "$1" failed "$(jq -c '. + {error:"backup.sh falló (FULL FAILURE): revisa el registro del servicio backup"}' <<<"$r")"
  fi
}

op_backup_verify() { # $1 id $2 params
  local pct sid check=failed manifest=skipped
  pct="$(jq -r '.readDataPercent // 5' <<<"$2")"
  sid="$(jq -r '.snapshotId // ""' <<<"$2")"
  [[ "$pct" =~ ^[0-9]{1,3}$ ]] && [ "$pct" -le 100 ] || { finish_op "$1" failed '{"error":"readDataPercent inválido"}'; return; }
  [ -z "$sid" ] || is_snapshot_id "$sid" || { finish_op "$1" failed '{"error":"snapshotId inválido"}'; return; }
  if [ "$pct" -gt 0 ]; then
    restic check --read-data-subset="${pct}%" >&2 && check=ok
  else
    restic check >&2 && check=ok
  fi
  if [ -n "$sid" ]; then
    if restore_and_verify "$sid" "$EXEC_WORK_DIR/verify"; then manifest=ok; else manifest=failed; fi
    rm -rf "$EXEC_WORK_DIR/verify"
  fi
  local r
  r="$(jq -cn --arg c "$check" --arg m "$manifest" --argjson p "$pct" --arg s "$sid" \
      '{check:$c, readDataPercent:$p, manifest:$m, snapshotId:(if $s == "" then null else $s end)}')"
  pq -v repo="$(jq -cn --arg t "$(date -u +%FT%TZ)" --arg c "$check" '{ok:($c=="ok"), checkedAt:$t, error:(if $c=="ok" then null else "restic check falló" end)}')" \
     -f - <<'SQL' >/dev/null 2>&1
UPDATE backup_executor_state SET repo = :'repo'::jsonb, updated_at = now();
SQL
  if [ "$check" = ok ] && [ "$manifest" != failed ]; then finish_op "$1" "done" "$r"; else finish_op "$1" failed "$(jq -c '. + {error:"la verificación encontró errores"}' <<<"$r")"; fi
}

op_rehearsal() { # $1 id $2 params
  local sid t0 dir="$EXEC_WORK_DIR/rehearsal"
  sid="$(jq -r '.snapshotId // ""' <<<"$2")"
  is_snapshot_id "$sid" || { finish_op "$1" failed '{"error":"snapshotId inválido"}'; return; }
  t0=$(date +%s)
  RV_ERR=""
  if ! restore_and_verify "$sid" "$dir"; then
    rm -rf "$dir"
    finish_op "$1" failed "$(jq -cn --arg s "$sid" --arg e "$RV_ERR" '{snapshotId:$s, isolated:true, error:$e}')"
    return
  fi
  analyze_stage "$STAGE" "$DUMP"
  rm -rf "$dir"
  local r
  r="$(jq -c --arg s "$sid" --argjson d "$(( $(date +%s) - t0 ))" '. + {snapshotId:$s, isolated:true, manifest:"ok", dump:"ok", durationSeconds:$d}' <<<"$RH_JSON")"
  if [ "$RH_OK" = 1 ]; then finish_op "$1" "done" "$r"; else finish_op "$1" failed "$(jq -c '. + {error:"hay replays sin fila o con sha256 distinto"}' <<<"$r")"; fi
}

# --- restauración viva -------------------------------------------------------------------------------------------

maintenance_bound() { # $1 id ⇒ 0 si el mantenimiento está activo y ligado a esta orden
  [ "$(pq -v id="$1" -f - <<<"SELECT (active AND operation_id = :'id')::text FROM maintenance_state;")" = "true" ]
}

release_maintenance() { # $1 id $2 exitMaintenance(true|false)
  pq -v id="$1" -v exitm="$2" -v owner="$OWNER" -f - <<'SQL' >/dev/null 2>&1 || log error "no se pudo salir del modo mantenimiento (sal desde la web)"
WITH m AS (
  UPDATE maintenance_state
     SET active = CASE WHEN :'exitm' = 'true' THEN false ELSE true END,
         reason = CASE WHEN :'exitm' = 'true' THEN NULL ELSE 'manual' END,
         operation_id = NULL,
         expires_at = NULL,
         message = CASE WHEN :'exitm' = 'true' THEN NULL ELSE message END,
         started_by = CASE WHEN :'exitm' = 'true' THEN NULL ELSE started_by END,
         started_at = CASE WHEN :'exitm' = 'true' THEN NULL ELSE started_at END,
         updated_at = now()
   WHERE operation_id = :'id'
  RETURNING active
)
INSERT INTO audit_log (actor_id, action, target, detail)
SELECT NULL, CASE WHEN active THEN 'maintenance.handover' ELSE 'maintenance.exit' END, 'maintenance',
       jsonb_build_object('operationId', :'id', 'by', 'executor', 'executor', :'owner') FROM m;
SQL
}

# Espera a que no quede nada en juego (los claims del worker y del bot-manager ya no toman nada nuevo). Cuenta las
# batallas con lease vivo y los trabajos y builds `running` tocados en EXEC_QUIESCE_STALE_SECONDS (un build largo
# mantiene su trabajo `running` con el `locked_at` del claim; el lock de los builds es de 10 min: REV359-F3).
quiesce() {
  local waited=0 busy
  while :; do
    busy="$(pq -v stale="$EXEC_QUIESCE_STALE_SECONDS" -f - <<'SQL'
SELECT (SELECT count(*) FROM battles WHERE status = 'running' AND lease_expires_at > now())
     + (SELECT count(*) FROM jobs WHERE status = 'running' AND locked_at > now() - make_interval(secs => :stale))
     + (SELECT count(*) FROM builds WHERE status = 'running' AND updated_at > now() - make_interval(secs => :stale));
SQL
)" || return 1
    [ "$busy" = "0" ] && return 0
    [ "$waited" -ge "$EXEC_QUIESCE_TIMEOUT" ] && return 1
    sleep 5
    waited=$((waited + 5))
  done
}

# La orden la confirmó un ADMIN ACTIVO y consta su confirmación auditada (la fila no es de fiar: REV359-P3c).
confirmed_by_admin() { # $1 id
  [ "$(pq -v id="$1" -f - <<'SQL'
SELECT (EXISTS (SELECT 1 FROM admin_operations o
                  JOIN users u ON u.id = o.confirmed_by
                  JOIN user_roles ur ON ur.user_id = u.id AND ur.role = 'admin'
                 WHERE o.id = :'id' AND o.confirmed_at IS NOT NULL AND u.status = 'active')
    AND EXISTS (SELECT 1 FROM audit_log a WHERE a.target = 'operation:' || :'id' AND a.action = 'admin.op.confirmed'))::text;
SQL
)" = "true" ]
}

# Mayor id de audit_log en un volcado (0 si no hay): lo posterior a él es la auditoría que la restauración pisaría.
dump_max_audit_id() { # $1 dump
  pg_restore -a -t audit_log -f - "$1" 2>/dev/null | awk '
    incopy && $0 == "\\." { incopy = 0; next }
    incopy { v = $ci + 0; if (v > m) m = v; next }
    /^COPY [A-Za-z0-9_."]*audit_log \(/ {
      cols = $0; sub(/^[^(]*\(/, "", cols); sub(/\).*$/, "", cols); n = split(cols, c, /, */)
      for (i = 1; i <= n; i++) if (c[i] == "id") ci = i
      FS = "\t"; incopy = 1
    }
    END { printf "%d", m + 0 }'
}

restore_targets_ok() {
  local d
  for d in "$RESTORE_TARGET_MAPS" "$RESTORE_TARGET_BOT_SOURCES" "$RESTORE_TARGET_REPLAYS" "$RESTORE_TARGET_ASSETS"; do
    [ -d "$d" ] && [ -w "$d" ] || return 1
  done
}

# Aplica la BD de un directorio restaurado en UNA transacción: el SQL de pg_restore --clean POR TUBERÍA (ningún volcado
# en claro toca el disco: REV359-F6) y, dentro de la MISMA transacción, la orden en curso (con su progreso), el modo
# mantenimiento y TODA la auditoría posterior al volcado (exportada antes en audit.json y reinsertada con su id y su
# fecha: el rastro no se puede borrar restaurando: REV359-F7). Si pg_restore falla a mitad, se inyecta un error para
# que psql revierta en vez de confirmar un SQL incompleto.
#
# TD-033 (capa 2): recrear las tablas borra los permisos de los roles de servicio (y `--no-acl` descarta los del volcado,
# que serían los de otro momento). Se anotan los VIVOS al empezar y se vuelven a conceder antes de confirmar. No depende
# de la versión de esta imagen: las migraciones del volcado son las vivas. Sin roles de servicio no hay nada que anotar.
save_grants_sql() {
  cat <<'SQL'
CREATE TEMP TABLE s9_service_grants ON COMMIT DROP AS
SELECT format('GRANT %s ON TABLE public.%I TO %I', a.privilege_type, c.relname, r.rolname) AS stmt
  FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND a.grantee <> c.relowner
UNION ALL
SELECT format('GRANT %s (%I) ON TABLE public.%I TO %I', a.privilege_type, t.attname, c.relname, r.rolname)
  FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid
 CROSS JOIN LATERAL aclexplode(t.attacl) a JOIN pg_roles r ON r.oid = a.grantee
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND a.grantee <> c.relowner;
SQL
}
restore_grants_sql() {
  cat <<'SQL'
DO $grants$
DECLARE s text;
BEGIN
  FOR s IN SELECT stmt FROM pg_temp.s9_service_grants LOOP EXECUTE s; END LOOP;
END
$grants$;
SQL
}

apply_db() { # $1 dump $2 id $3 etiqueta(target|precopy) $4 snapshotId $5 id máximo de auditoría del volcado $6 progreso
  local opj auj post
  opj="$(cat "$EXEC_WORK_DIR/op.json")"
  auj="$(cat "$EXEC_WORK_DIR/audit.json")"
  [[ "$5" =~ ^[0-9]+$ ]] || return 1
  post="$(
    echo "-- V1 ADM-6 · reescritura tras restaurar (misma transacción). pg_restore deja search_path vacío."
    echo "SET search_path = public, pg_catalog;"
    echo "UPDATE admin_operations SET status = 'failed', finished_at = now(), lease_owner = NULL, lease_expires_at = NULL,"
    echo "       result = COALESCE(result, '{}'::jsonb) || '{\"error\":\"superseded_by_restore\"}'::jsonb"
    echo " WHERE status = 'running' AND id <> $(sqlq "$2")::uuid;"
    echo "UPDATE admin_operations SET status = 'cancelled', finished_at = now(), confirm_token_hash = NULL"
    echo " WHERE status IN ('pending','awaiting_confirmation') AND id <> $(sqlq "$2")::uuid;"
    echo "INSERT INTO admin_operations (id, kind, params, status, requested_by, impact, confirm_phrase, created_at)"
    echo "SELECT (j->>'id')::uuid, 'restore.live', j->'params', 'pending',"
    echo "       (SELECT u.id FROM users u WHERE u.id = (j->>'requested_by')::uuid), COALESCE(j->'impact', '{}'::jsonb),"
    echo "       j->>'confirm_phrase', (j->>'created_at')::timestamptz"
    echo "  FROM (SELECT $(sqlq "$opj")::jsonb AS j) s ON CONFLICT (id) DO NOTHING;"
    echo "UPDATE admin_operations SET status = 'running', lease_owner = $(sqlq "$OWNER"),"
    echo "       lease_expires_at = now() + make_interval(secs => $EXEC_LIVE_LEASE_SECONDS),"
    echo "       attempts = GREATEST(attempts, 1), started_at = COALESCE(started_at, now()),"
    echo "       result = $(sqlq "$6")::jsonb"
    echo " WHERE id = $(sqlq "$2")::uuid AND status IN ('pending','running');"
    echo "UPDATE maintenance_state SET active = true, reason = 'restore', operation_id = $(sqlq "$2")::uuid,"
    echo "       expires_at = NULL, started_at = COALESCE(started_at, now()), updated_at = now();"
    echo "UPDATE streaming_sessions SET state = 'stopped', stopped_at = now(), stop_reason = 'restore' WHERE state = 'active';"
    echo "INSERT INTO audit_log (id, actor_id, action, target, detail, correlation_id, at) OVERRIDING SYSTEM VALUE"
    echo "SELECT (e->>'id')::bigint, (SELECT u.id FROM users u WHERE u.id = (e->>'actor_id')::uuid), e->>'action', e->>'target',"
    echo "       COALESCE(e->'detail', '{}'::jsonb), e->>'correlation_id', (e->>'at')::timestamptz"
    echo "  FROM jsonb_array_elements($(sqlq "$auj")::jsonb) e"
    echo " WHERE (e->>'id')::bigint > $5"
    echo "   AND NOT EXISTS (SELECT 1 FROM audit_log x WHERE x.id = (e->>'id')::bigint);"
    echo "SELECT setval(pg_get_serial_sequence('public.audit_log', 'id'), GREATEST((SELECT max(id) FROM audit_log), 1));"
    echo "INSERT INTO audit_log (actor_id, action, target, detail)"
    echo "VALUES (NULL, 'backup.restore.applied', 'operation:' || $(sqlq "$2"),"
    echo "        jsonb_build_object('phase', $(sqlq "$3"), 'snapshotId', $(sqlq "$4"), 'executor', $(sqlq "$OWNER"),"
    echo "          'preservedAuditRows', (SELECT count(*) FROM jsonb_array_elements($(sqlq "$auj")::jsonb) e WHERE (e->>'id')::bigint > $5)));"
  )"
  {
    printf "SET lock_timeout = '%ss';\n" "$EXEC_DB_LOCK_TIMEOUT"
    save_grants_sql
    if ! pg_restore --clean --if-exists --no-owner --no-acl -f - "$1"; then
      # Termina un posible COPY a medias y fuerza el error: ON_ERROR_STOP + --single-transaction ⇒ no se confirma nada.
      printf '\n\\.\nSELECT 1 / 0; -- pg_restore falló: la transacción NO se confirma\n'
    fi
    printf '%s\n' "$post"
    restore_grants_sql
  } | psql -X -q -v ON_ERROR_STOP=1 --single-transaction -h "$PGHOST" -U "$PGUSER" -d "$PGDATABASE" -f - >/dev/null
}

vol_dst() { # $1 nombre ⇒ destino
  case "$1" in
    maps) printf '%s' "$RESTORE_TARGET_MAPS" ;; bot_sources) printf '%s' "$RESTORE_TARGET_BOT_SOURCES" ;;
    assets) printf '%s' "$RESTORE_TARGET_ASSETS" ;; replays) printf '%s' "$RESTORE_TARGET_REPLAYS" ;;
  esac
}

# Volúmenes: copia ADITIVA desde el directorio restaurado (sobrescribe lo que trae el snapshot; nunca borra nada). Con
# `target`, ANTES de copiar se registra en new-<volumen>.list (NUL, 0600) cada entrada que el snapshot va a CREAR (no
# existía): es exactamente lo que la vuelta atrás tendrá que retirar.
apply_volumes() { # $1 stage $2 target|precopy
  local name dst rel
  for name in maps bot_sources assets replays; do
    [ -d "$1/$name" ] || continue
    dst="$(vol_dst "$name")"
    if [ "$2" = target ]; then
      : > "$EXEC_WORK_DIR/new-$name.list"
      while IFS= read -r -d '' rel; do
        rel="${rel#./}"
        [ -e "$dst/$rel" ] || [ -L "$dst/$rel" ] || printf '%s\0' "$rel" >> "$EXEC_WORK_DIR/new-$name.list"
      done < <(cd "$1/$name" && find . -mindepth 1 -print0)
    fi
    cp -a "$1/$name/." "$dst/" || return 1
  done
}

# Vuelta atrás de los volúmenes: retira (de lo más profundo a lo más alto) SÓLO lo registrado en new-*.list, sin seguir
# enlaces ni salir del destino (cada padre debe resolverse DENTRO del destino), y vuelve a copiar la copia previa.
rollback_volumes() { # $1 stage de la copia previa
  local name dst root rel p parent errs=0
  for name in maps bot_sources assets replays; do
    dst="$(vol_dst "$name")"
    [ -f "$EXEC_WORK_DIR/new-$name.list" ] || continue
    root="$(realpath -e "$dst" 2>/dev/null)" || { errs=$((errs + 1)); continue; }
    while IFS= read -r -d '' rel; do
      case "/$rel/" in */../*|*/./*|//*) errs=$((errs + 1)); continue ;; esac
      p="$dst/$rel"
      [ -e "$p" ] || [ -L "$p" ] || continue
      parent="$(realpath -e "$(dirname "$p")" 2>/dev/null)" || { errs=$((errs + 1)); continue; }
      case "$parent/" in "$root"/*) ;; *) errs=$((errs + 1)); continue ;; esac
      if [ -d "$p" ] && [ ! -L "$p" ]; then
        rmdir -- "$p" 2>/dev/null || errs=$((errs + 1))
      else
        rm -f -- "$p" || errs=$((errs + 1))
      fi
    done < <(tr '\0' '\n' < "$EXEC_WORK_DIR/new-$name.list" | sort -r | tr '\n' '\0')
  done
  [ "$errs" -eq 0 ] || { log error "vuelta atrás: $errs entradas del snapshot fallido no se pudieron retirar"; return 1; }
  apply_volumes "$1" precopy
}

# Verificación posterior: recuentos de la BD viva = los del dump (salvo tablas volátiles); migraciones vivas = las del
# dump Y = las que había ANTES de restaurar (LIVE_MIGS_BEFORE: un snapshot de otra versión no puede pasar aunque se
# colara la comprobación previa: REV359-F5); sha256 de lo copiado = manifest. En la VUELTA ATRÁS, además, el volumen
# debe ser IDÉNTICO a la copia previa: no queda nada de lo que trajo el snapshot fallido y, en mapas, fuentes y
# recursos, los ficheros son exactamente los del manifest (REV359-F4). Deja PV_JSON.
post_verify() { # $1 stage $2 dump $3 target|precopy
  local expected t n live mism=0 checked=0 name dst vol_ok=true leftovers=0 rel lm
  expected="$(dump_counts "$2")"
  for t in $(jq -r 'keys[]' <<<"$expected"); do
    [[ "$t" =~ ^[a-z_][a-z0-9_]*$ ]] || continue
    case "$VOLATILE_TABLES" in *" $t "*) continue ;; esac
    n="$(jq -r --arg t "$t" '.[$t]' <<<"$expected")"
    live="$(pq -f - <<<"SELECT count(*) FROM public.\"$t\";")" || { mism=$((mism + 1)); continue; }
    checked=$((checked + 1))
    [ "$live" = "$n" ] || { log error "verificación: $t tiene $live filas y el snapshot $n"; mism=$((mism + 1)); }
  done
  lm="$(live_migrations)"
  [ "$(dump_migrations "$2")" = "$lm" ] || mism=$((mism + 1))
  [ "$lm" = "${LIVE_MIGS_BEFORE:-}" ] || { log error "verificación: las migraciones vivas ya no son las de esta versión"; mism=$((mism + 1)); }
  for name in maps bot_sources assets replays; do
    dst="$(vol_dst "$name")"
    if [ -d "$1/$name" ]; then
      grep "  $name/" "$1/manifest.sha256" | sed "s|  $name/|  |" | (cd "$dst" && sha256sum -c --quiet - >/dev/null 2>&1) || vol_ok=false
    fi
    [ "$3" = precopy ] || continue
    if [ -f "$EXEC_WORK_DIR/new-$name.list" ]; then
      while IFS= read -r -d '' rel; do
        if [ -e "$dst/$rel" ] || [ -L "$dst/$rel" ]; then leftovers=$((leftovers + 1)); fi
      done < "$EXEC_WORK_DIR/new-$name.list"
    fi
    if [ "$name" != replays ]; then
      diff <(cd "$dst" && find . -type f | sed 's|^\./||' | sort) \
           <(grep "  $name/" "$1/manifest.sha256" | sed "s|^[0-9a-f]*  $name/||" | sort) >/dev/null 2>&1 || vol_ok=false
    fi
  done
  [ "$leftovers" -eq 0 ] || vol_ok=false
  PV_JSON="$(jq -cn --argjson c "$checked" --argjson m "$mism" --argjson v "$vol_ok" --argjson l "$leftovers" \
    '{tablesChecked:$c, mismatches:$m, volumes:$v, leftoverFromFailedSnapshot:$l}')"
  [ "$mism" -eq 0 ] && [ "$vol_ok" = true ]
}

op_restore_live() { # $1 id $2 params
  local id="$1" sid exitm phases='[]' pre="" r
  sid="$(jq -r '.snapshotId // ""' <<<"$2")"
  exitm="$(jq -r 'if .exitMaintenance == false then "false" else "true" end' <<<"$2")"
  prog() { jq -cn --argjson p "$phases" --arg s "$sid" --arg pre "$pre" '{snapshotId:$s, precopySnapshotId:(if $pre=="" then null else $pre end), phases:$p}'; }
  ph() { phases="$(jq -c --arg p "$1" --arg s "$2" '. + [{phase:$p, status:$s}]' <<<"$phases")"; progress "$id" "$(prog)"; }
  fail_untouched() { # nada tocado: se sale del mantenimiento ligado a la orden
    ph "$1" failed
    finish_op "$id" failed "$(jq -cn --arg e "$2" --argjson p "$phases" --arg s "$sid" --arg pre "$pre" '{snapshotId:$s, precopySnapshotId:(if $pre=="" then null else $pre end), phases:$p, touched:false, error:$e}')"
    release_maintenance "$id" "$exitm"
  }

  if ! is_snapshot_id "$sid"; then
    finish_op "$id" failed '{"error":"snapshotId inválido","touched":false}'; release_maintenance "$id" "$exitm"; return
  fi
  if ! maintenance_bound "$id"; then
    # Sin el mantenimiento ligado a ESTA orden no se toca nada (ni siquiera el mantenimiento, que no es suyo).
    finish_op "$id" failed '{"error":"maintenance_not_bound","touched":false}'; return
  fi
  confirmed_by_admin "$id" || { fail_untouched precheck "la orden no la confirmó un administrador activo"; return; }
  restore_targets_ok || { fail_untouched precheck "los volúmenes de destino no están montados en escritura"; return; }
  ph precheck ok

  quiesce || { fail_untouched quiesce "quedan batallas o trabajos en juego tras ${EXEC_QUIESCE_TIMEOUT}s"; return; }
  ph quiesce ok
  LIVE_MIGS_BEFORE="$(live_migrations)"

  RV_ERR=""
  restore_and_verify "$sid" "$EXEC_WORK_DIR/target" || { fail_untouched validate "snapshot no válido: $RV_ERR"; return; }
  local tstage="$STAGE" tdump="$DUMP"
  analyze_stage "$tstage" "$tdump"
  [ "$MIG_COMPATIBLE" = true ] || { fail_untouched validate "las migraciones del snapshot no son las de esta versión"; return; }
  [ "$RH_OK" = 1 ] || { fail_untouched validate "replays del snapshot sin fila o con sha256 distinto"; return; }
  ph validate ok

  # COPIA PREVIA automática y VERIFICADA: sin ella no se toca nada.
  run_backup
  pre="$BK_SNAPSHOT"
  if [ "$BK_RC" != 0 ] || [ -z "$pre" ]; then pre=""; fail_untouched precopy "la copia previa no terminó en SUCCESS (código $BK_RC)"; return; fi
  restore_and_verify "$pre" "$EXEC_WORK_DIR/pre" || { fail_untouched precopy "la copia previa no se pudo verificar: $RV_ERR"; return; }
  local pstage="$STAGE" pdump="$DUMP"
  analyze_stage "$pstage" "$pdump"
  [ "$MIG_COMPATIBLE" = true ] && [ "$RH_OK" = 1 ] || { fail_untouched precopy "la copia previa no supera la verificación"; return; }
  ph precopy ok

  # Lo que la restauración pisaría: la propia orden y TODA la auditoría posterior al volcado más antiguo de los dos
  # (se reinsertan dentro de la transacción: REV359-F7).
  local tmax pmax
  tmax="$(dump_max_audit_id "$tdump")"
  pmax="$(dump_max_audit_id "$pdump")"
  pq -v id="$id" -f - <<<"SELECT row_to_json(o)::text FROM admin_operations o WHERE id = :'id';" > "$EXEC_WORK_DIR/op.json" || { fail_untouched precopy "no se pudo leer la orden"; return; }
  pq -v from="$tmax" -f - > "$EXEC_WORK_DIR/audit.json" <<'SQL' || { fail_untouched precopy "no se pudo leer la auditoría"; return; }
SELECT COALESCE(json_agg(row_to_json(a) ORDER BY a.id), '[]'::json)::text FROM audit_log a WHERE a.id > :from;
SQL
  local preserved
  preserved="$(jq 'length' "$EXEC_WORK_DIR/audit.json")"

  local applied=0 err=""
  if apply_db "$tdump" "$id" target "$sid" "$tmax" "$(prog)"; then
    applied=1
    ph apply_db ok
    if apply_volumes "$tstage" target; then
      ph apply_volumes ok
      if post_verify "$tstage" "$tdump" target; then
        ph verify ok
        r="$(jq -cn --arg s "$sid" --arg pre "$pre" --argjson p "$phases" --argjson v "$PV_JSON" --argjson n "$preserved" \
            --argjson a "$(jq -c --arg t "operation:$id" '[.[] | select(.target == $t)]' "$EXEC_WORK_DIR/audit.json")" \
            '{snapshotId:$s, precopySnapshotId:$pre, phases:$p, verify:$v, touched:true, rolledBack:false, preservedAuditRows:$n, auditCopy:($a | map({action, target, at}) | .[-20:])}')"
        finish_op "$id" "done" "$r"
        release_maintenance "$id" "$exitm"
        return
      fi
      err="la verificación posterior falló"; ph verify failed
    else
      err="falló la copia de los volúmenes"; ph apply_volumes failed
    fi
  else
    err="falló la restauración de la BD (transacción revertida)"; ph apply_db failed
  fi

  # VUELTA ATRÁS a la copia previa: BD por el mismo camino y volúmenes IDÉNTICOS a la copia previa. Sólo se declara
  # `rolledBack:true` si la verificación estricta lo confirma.
  # La auditoría a conservar se vuelve a exportar AHORA: incluye lo escrito durante el intento (p. ej. el
  # `backup.restore.applied` de la fase target), que el volcado de la copia previa tampoco tiene.
  pq -v from="$pmax" -f - > "$EXEC_WORK_DIR/audit.json" <<'SQL' || log error "vuelta atrás: no se pudo volver a exportar la auditoría"
SELECT COALESCE(json_agg(row_to_json(a) ORDER BY a.id), '[]'::json)::text FROM audit_log a WHERE a.id > :from;
SQL
  if apply_db "$pdump" "$id" precopy "$pre" "$pmax" "$(prog)" && rollback_volumes "$pstage" && post_verify "$pstage" "$pdump" precopy; then
    ph rollback ok
    r="$(jq -cn --arg s "$sid" --arg pre "$pre" --argjson p "$phases" --arg e "$err" --argjson v "$PV_JSON" --argjson ap "$applied" \
        '{snapshotId:$s, precopySnapshotId:$pre, phases:$p, touched:true, rolledBack:true, verify:$v, appliedDb:($ap==1), error:$e}')"
    finish_op "$id" failed "$r"
    release_maintenance "$id" "$exitm"
  else
    ph rollback failed
    # Se deja el mantenimiento ACTIVO: los datos pueden estar a medias. La orden queda fallida con la copia previa: el
    # admin puede restaurar esa copia (o reintentar) desde la web SIN salir del mantenimiento (REV359-F2).
    r="$(jq -cn --arg s "$sid" --arg pre "$pre" --argjson p "$phases" --arg e "$err" --argjson v "${PV_JSON:-null}" \
        '{snapshotId:$s, precopySnapshotId:$pre, phases:$p, touched:true, rolledBack:false, verify:$v, error:("rollback_failed: " + $e)}')"
    finish_op "$id" failed "$r"
    pq -v id="$id" -f - <<'SQL' >/dev/null 2>&1
UPDATE maintenance_state SET reason = 'manual', operation_id = NULL, expires_at = NULL, message = 'Restauración fallida sin vuelta atrás: revisa «Backups»', updated_at = now()
 WHERE operation_id = :'id';
SQL
  fi
}

# ----------------------------------------------------------------------------------------------------- bucle

run_one() { # reclama y ejecuta una orden; 0 si había
  local claimed id kind params renew_pid lease
  claimed="$(claim_op 2>/dev/null)" || return 1
  [ -n "$claimed" ] || return 1
  id="$(jq -r '.id' <<<"$claimed")"
  kind="$(jq -r '.kind' <<<"$claimed")"
  params="$(jq -c '.params // {}' <<<"$claimed")"
  is_uuid "$id" || return 1
  lease="$EXEC_LEASE_SECONDS"
  [ "$kind" = "restore.live" ] && lease="$EXEC_LIVE_LEASE_SECONDS"
  renew_lease "$id" "$lease"
  # El renovador muere con el ejecutor: antes de CADA renovación comprueba que su padre sigue vivo. Si el ejecutor muere
  # (SIGKILL, OOM, `set -u`…), deja de renovar y el lease CADUCA de verdad: la web puede salir del mantenimiento y el
  # ejecutor siguiente la da por perdida (REV359-F1). El EXIT de main() lo mata además en una salida normal.
  local parent=$$
  ( trap - EXIT; while sleep "$EXEC_RENEW_SECONDS"; do kill -0 "$parent" 2>/dev/null || exit 0; renew_lease "$id" "$lease"; done ) &
  renew_pid=$!
  RENEW_PID=$renew_pid
  log info "orden $id ($kind) tomada"
  mkdir -p "$EXEC_WORK_DIR"
  exec 8>"$BACKUP_LOCK_FILE"
  # 75 = cerrojo ocupado (-E). Cualquier otro código es un fallo del propio flock, no otra copia en marcha.
  local lock_rc=0
  flock -E 75 -w "$EXEC_LOCK_TIMEOUT" 8 || lock_rc=$?
  if [ "$lock_rc" != 0 ]; then
    if [ "$lock_rc" = 75 ]; then
      finish_op "$id" failed '{"error":"el cerrojo de copias no se liberó a tiempo"}'
    else
      log error "'flock' falló (código $lock_rc): la orden $id no se ejecuta"
      finish_op "$id" failed '{"error":"no se pudo usar el cerrojo de copias: falló flock"}'
    fi
    [ "$kind" = "restore.live" ] && release_maintenance "$id" "$(jq -r 'if .exitMaintenance == false then "false" else "true" end' <<<"$params")"
  else
    case "$kind" in
      backup.run) op_backup_run "$id" ;;
      backup.verify) op_backup_verify "$id" "$params" ;;
      restore.rehearsal) op_rehearsal "$id" "$params" ;;
      restore.live) op_restore_live "$id" "$params" ;;
      *) finish_op "$id" failed '{"error":"tipo no admitido por este ejecutor"}' ;;
    esac
  fi
  flock -u 8 2>/dev/null || true
  exec 8>&-
  kill "$renew_pid" 2>/dev/null
  wait "$renew_pid" 2>/dev/null
  RENEW_PID=""
  # Nada de la orden queda en disco (restauraciones, volcados, listas, registro de backup.sh): REV359-F6.
  clean_workdir
  log info "orden $id ($kind) terminada"
  return 0
}

main() {
  if [ -n "${PGPASSWORD_FILE:-}" ] && [ -r "$PGPASSWORD_FILE" ]; then
    PGPASSWORD="$(cat "$PGPASSWORD_FILE")"
    export PGPASSWORD
  fi
  for c in psql pg_restore restic jq flock sha256sum; do
    command -v "$c" >/dev/null 2>&1 || { log error "falta '$c' en la imagen: el ejecutor no arranca"; exit 1; }
  done
  setup_ssh || { log error "no se pudo preparar ~/.ssh para el backend sftp"; exit 1; }
  umask 077
  mkdir -p "$EXEC_WORK_DIR" "$(dirname "$BACKUP_LOCK_FILE")"
  chmod 700 "$EXEC_WORK_DIR" 2>/dev/null || true
  # Restos de un ejecutor anterior que murió a mitad: fuera antes de empezar.
  clean_workdir
  # Salida normal o por señal: el renovador muere con el ejecutor. Los restos de una orden a medias los limpia el
  # siguiente arranque (arriba); cada orden terminada limpia lo suyo en run_one.
  trap '[ -n "${RENEW_PID:-}" ] && kill "$RENEW_PID" 2>/dev/null' EXIT
  trap 'exit 143' TERM INT
  log info "ejecutor de órdenes de copias en marcha ($OWNER)"
  local last_snap=0 now
  while :; do
    reap_expired
    sync_schedule
    publish_heartbeat
    now=$(date +%s)
    if [ $((now - last_snap)) -ge "$EXEC_SNAPSHOTS_EVERY" ]; then publish_snapshots; last_snap=$now; fi
    if run_one; then
      publish_snapshots
      last_snap=$(date +%s)
      publish_heartbeat
      [ "$EXEC_ONCE" = 1 ] && break
      continue
    fi
    [ "$EXEC_ONCE" = 1 ] && break
    sleep "$EXEC_POLL_SECONDS"
  done
}

[ "${S9_ADMIN_EXECUTOR_SOURCE_ONLY:-0}" = 1 ] || main "$@"
