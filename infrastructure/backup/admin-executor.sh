#!/usr/bin/env bash
# V1 ADM-6 · EJECUTOR de las órdenes de copias que se piden desde la web (Administración → Backups).
#
# Vive en el contenedor `backup`, que YA tiene restic, pg_dump, la contraseña del repositorio y los volúmenes: la API
# nunca recibe esas credenciales. El canal es la BD (el marco ADM-1, `admin_operations`), con el rol que este servicio
# ya usaba para `pg_dump`; no abre puertos. Ver apps/api/src/services/admin-backups.ts para el lado de la API.
#
# BUCLE (cada EXEC_POLL_SECONDS):
#   1. Publica su latido y lo que la web enseña en `backup_executor_state`: horario (BACKUP_CRON), retención, última
#      copia (de las métricas de backup.sh) y, cada EXEC_SNAPSHOTS_EVERY s o tras cada orden, la lista de snapshots y la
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
: "${EXEC_LEASE_SECONDS:=300}"
: "${EXEC_LIVE_LEASE_SECONDS:=1800}"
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
VOLATILE_TABLES=" audit_log admin_operations maintenance_state backup_executor_state api_usage sessions session_refresh_tokens jobs replay_janitor_state knex_migrations_lock "

log() { printf '{"ts":"%s","level":"%s","service":"backup-admin","msg":"%s"}\n' "$(date -u +%FT%TZ)" "$1" "$(printf '%s' "$2" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

_dir="${BASH_SOURCE[0]%/*}"
[ "$_dir" = "${BASH_SOURCE[0]}" ] && _dir="."
# shellcheck source=lib/setup-ssh.sh
source "$_dir/lib/setup-ssh.sh"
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

publish_heartbeat() {
  pq -v owner="$OWNER" -v schedule="$BACKUP_CRON" \
     -v retention="restic forget --keep-daily 14 --keep-weekly 8 --keep-monthly 12; replays ${REPLAY_RETENTION_DAYS:-180} días" \
     -v last_run="$(metrics_json)" -f - <<'SQL' >/dev/null 2>&1 || log warn "no se pudo publicar el latido en backup_executor_state"
UPDATE backup_executor_state
   SET executor = :'owner', heartbeat_at = now(), schedule = :'schedule', retention = :'retention',
       last_run = :'last_run'::jsonb, updated_at = now();
SQL
}

# Lista de snapshots (sin rutas) y salud del repositorio: `restic snapshots --json` + jq.
publish_snapshots() {
  local raw snaps repo
  if raw="$(restic snapshots --json 2>/dev/null)" && snaps="$(printf '%s' "$raw" | jq -c '
        [ .[] | select(.id | test("^[0-9a-f]{8,64}$"))
          | {id, shortId: .short_id, time, tags: (.tags // []), host: .hostname,
             sizeBytes: (.summary.total_bytes_processed // null), files: (.summary.total_files_processed // null)} ]
        | sort_by(.time) | reverse | .[:60]' 2>/dev/null)"; then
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
  S9_BACKUP_LOCK_HELD=1 "$BACKUP_SH" >"$EXEC_WORK_DIR/backup.log" 2>&1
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

quiesce() { # espera a que no quede nada en juego (el claim del worker ya no toma nada nuevo)
  local waited=0 busy
  while :; do
    busy="$(pq -f - <<'SQL'
SELECT (SELECT count(*) FROM battles WHERE status = 'running' AND lease_expires_at > now())
     + (SELECT count(*) FROM jobs WHERE status = 'running' AND locked_at > now() - interval '5 minutes');
SQL
)" || return 1
    [ "$busy" = "0" ] && return 0
    [ "$waited" -ge "$EXEC_QUIESCE_TIMEOUT" ] && return 1
    sleep 5
    waited=$((waited + 5))
  done
}

restore_targets_ok() {
  local d
  for d in "$RESTORE_TARGET_MAPS" "$RESTORE_TARGET_BOT_SOURCES" "$RESTORE_TARGET_REPLAYS" "$RESTORE_TARGET_ASSETS"; do
    [ -d "$d" ] && [ -w "$d" ] || return 1
  done
}

# Aplica la BD de un directorio restaurado en UNA transacción: el SQL de pg_restore --clean y, dentro de la MISMA
# transacción, la orden en curso, el modo mantenimiento y la auditoría reescritos (la restauración los pisaría).
apply_db() { # $1 dump $2 id $3 etiqueta(target|precopy) $4 snapshotId
  local sqlf="$EXEC_WORK_DIR/apply-$3.sql" post="$EXEC_WORK_DIR/post-$3.sql"
  pg_restore --clean --if-exists --no-owner --no-acl -f "$sqlf" "$1" 2>&2 || return 1
  local opj auj
  opj="$(cat "$EXEC_WORK_DIR/op.json")"
  auj="$(cat "$EXEC_WORK_DIR/audit.json")"
  {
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
    echo "       attempts = GREATEST(attempts, 1), started_at = COALESCE(started_at, now())"
    echo " WHERE id = $(sqlq "$2")::uuid AND status IN ('pending','running');"
    echo "UPDATE maintenance_state SET active = true, reason = 'restore', operation_id = $(sqlq "$2")::uuid,"
    echo "       expires_at = NULL, started_at = COALESCE(started_at, now()), updated_at = now();"
    echo "UPDATE streaming_sessions SET state = 'stopped', stopped_at = now(), stop_reason = 'restore' WHERE state = 'active';"
    echo "INSERT INTO audit_log (actor_id, action, target, detail, correlation_id, at)"
    echo "SELECT (SELECT u.id FROM users u WHERE u.id = (e->>'actor_id')::uuid), e->>'action', e->>'target',"
    echo "       COALESCE(e->'detail', '{}'::jsonb) || '{\"rewrittenAfterRestore\":true}'::jsonb, e->>'correlation_id', (e->>'at')::timestamptz"
    echo "  FROM jsonb_array_elements($(sqlq "$auj")::jsonb) e"
    echo " WHERE NOT EXISTS (SELECT 1 FROM audit_log x WHERE x.action = e->>'action' AND x.target = e->>'target' AND x.at = (e->>'at')::timestamptz);"
    echo "INSERT INTO audit_log (actor_id, action, target, detail)"
    echo "VALUES (NULL, 'backup.restore.applied', 'operation:' || $(sqlq "$2"),"
    echo "        jsonb_build_object('phase', $(sqlq "$3"), 'snapshotId', $(sqlq "$4"), 'executor', $(sqlq "$OWNER")));"
  } > "$post"
  { printf "SET lock_timeout = '%ss';\n" "$EXEC_DB_LOCK_TIMEOUT"; cat "$sqlf"; cat "$post"; } \
    | psql -X -q -v ON_ERROR_STOP=1 --single-transaction -h "$PGHOST" -U "$PGUSER" -d "$PGDATABASE" -f - >/dev/null
}

# Volúmenes: copia ADITIVA desde el directorio restaurado (sobrescribe lo que trae el snapshot; nunca borra nada).
apply_volumes() { # $1 stage
  local name dst
  for name in maps bot_sources assets replays; do
    [ -d "$1/$name" ] || continue
    case "$name" in
      maps) dst="$RESTORE_TARGET_MAPS" ;; bot_sources) dst="$RESTORE_TARGET_BOT_SOURCES" ;;
      assets) dst="$RESTORE_TARGET_ASSETS" ;; replays) dst="$RESTORE_TARGET_REPLAYS" ;;
    esac
    cp -a "$1/$name/." "$dst/" || return 1
  done
}

# Verificación posterior: recuentos de la BD viva = los del dump (salvo tablas volátiles), migraciones iguales y
# sha256 de lo copiado en cada volumen = manifest. Deja PV_JSON.
post_verify() { # $1 stage $2 dump
  local expected t n live mism=0 checked=0 name dst vol_ok=true
  expected="$(dump_counts "$2")"
  for t in $(jq -r 'keys[]' <<<"$expected"); do
    [[ "$t" =~ ^[a-z_][a-z0-9_]*$ ]] || continue
    case "$VOLATILE_TABLES" in *" $t "*) continue ;; esac
    n="$(jq -r --arg t "$t" '.[$t]' <<<"$expected")"
    live="$(pq -f - <<<"SELECT count(*) FROM public.\"$t\";")" || { mism=$((mism + 1)); continue; }
    checked=$((checked + 1))
    [ "$live" = "$n" ] || { log error "verificación: $t tiene $live filas y el snapshot $n"; mism=$((mism + 1)); }
  done
  [ "$(dump_migrations "$2")" = "$(live_migrations)" ] || mism=$((mism + 1))
  for name in maps bot_sources assets replays; do
    [ -d "$1/$name" ] || continue
    case "$name" in
      maps) dst="$RESTORE_TARGET_MAPS" ;; bot_sources) dst="$RESTORE_TARGET_BOT_SOURCES" ;;
      assets) dst="$RESTORE_TARGET_ASSETS" ;; replays) dst="$RESTORE_TARGET_REPLAYS" ;;
    esac
    grep "  $name/" "$1/manifest.sha256" | sed "s|  $name/|  |" | (cd "$dst" && sha256sum -c --quiet - >/dev/null 2>&1) || vol_ok=false
  done
  PV_JSON="$(jq -cn --argjson c "$checked" --argjson m "$mism" --argjson v "$vol_ok" '{tablesChecked:$c, mismatches:$m, volumes:$v}')"
  [ "$mism" -eq 0 ] && [ "$vol_ok" = true ]
}

op_restore_live() { # $1 id $2 params
  local id="$1" sid exitm phases='[]' pre="" r
  sid="$(jq -r '.snapshotId // ""' <<<"$2")"
  exitm="$(jq -r 'if .exitMaintenance == false then "false" else "true" end' <<<"$2")"
  ph() { phases="$(jq -c --arg p "$1" --arg s "$2" '. + [{phase:$p, status:$s}]' <<<"$phases")"; progress "$id" "$(jq -cn --argjson p "$phases" --arg s "$sid" --arg pre "$pre" '{snapshotId:$s, precopySnapshotId:(if $pre=="" then null else $pre end), phases:$p}')"; }
  fail_untouched() { # nada tocado: se sale del mantenimiento ligado a la orden
    ph "$1" failed
    finish_op "$id" failed "$(jq -cn --arg e "$2" --argjson p "$phases" --arg s "$sid" --arg pre "$pre" '{snapshotId:$s, precopySnapshotId:(if $pre=="" then null else $pre end), phases:$p, touched:false, error:$e}')"
    release_maintenance "$id" "$exitm"
    rm -rf "$EXEC_WORK_DIR/target" "$EXEC_WORK_DIR/pre"
  }

  if ! is_snapshot_id "$sid"; then
    finish_op "$id" failed '{"error":"snapshotId inválido","touched":false}'; release_maintenance "$id" "$exitm"; return
  fi
  if ! maintenance_bound "$id"; then
    # Sin el mantenimiento ligado a ESTA orden no se toca nada (ni siquiera el mantenimiento, que no es suyo).
    finish_op "$id" failed '{"error":"maintenance_not_bound","touched":false}'; return
  fi
  restore_targets_ok || { fail_untouched precheck "los volúmenes de destino no están montados en escritura"; return; }
  ph precheck ok

  quiesce || { fail_untouched quiesce "quedan batallas o trabajos en juego tras ${EXEC_QUIESCE_TIMEOUT}s"; return; }
  ph quiesce ok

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

  # Lo que la restauración pisaría: la propia orden y su auditoría (se reescriben dentro de la transacción).
  pq -v id="$id" -f - <<<"SELECT row_to_json(o)::text FROM admin_operations o WHERE id = :'id';" > "$EXEC_WORK_DIR/op.json" || { fail_untouched precopy "no se pudo leer la orden"; return; }
  pq -v id="$id" -f - > "$EXEC_WORK_DIR/audit.json" <<'SQL' || { fail_untouched precopy "no se pudo leer la auditoría"; return; }
SELECT COALESCE(json_agg(row_to_json(a) ORDER BY a.id), '[]'::json)::text FROM audit_log a
 WHERE a.target = 'operation:' || :'id'
    OR (a.action LIKE 'maintenance.%' AND (a.detail->>'operationId') = :'id');
SQL

  local applied=0 err=""
  if apply_db "$tdump" "$id" target "$sid"; then
    applied=1
    ph apply_db ok
    if apply_volumes "$tstage"; then
      ph apply_volumes ok
      if post_verify "$tstage" "$tdump"; then
        ph verify ok
        r="$(jq -cn --arg s "$sid" --arg pre "$pre" --argjson p "$phases" --argjson v "$PV_JSON" --argjson a "$(cat "$EXEC_WORK_DIR/audit.json")" \
            '{snapshotId:$s, precopySnapshotId:$pre, phases:$p, verify:$v, touched:true, rolledBack:false, auditCopy:($a | map({action, target, at}) | .[-20:])}')"
        finish_op "$id" "done" "$r"
        release_maintenance "$id" "$exitm"
        rm -rf "$EXEC_WORK_DIR/target" "$EXEC_WORK_DIR/pre"
        return
      fi
      err="la verificación posterior falló"; ph verify failed
    else
      err="falló la copia de los volúmenes"; ph apply_volumes failed
    fi
  else
    err="falló la restauración de la BD (transacción revertida)"; ph apply_db failed
  fi

  # VUELTA ATRÁS a la copia previa (BD y volúmenes por el mismo camino).
  if apply_db "$pdump" "$id" precopy "$pre" && apply_volumes "$pstage" && post_verify "$pstage" "$pdump"; then

    ph rollback ok
    r="$(jq -cn --arg s "$sid" --arg pre "$pre" --argjson p "$phases" --arg e "$err" --argjson v "$PV_JSON" --argjson ap "$applied" \
        '{snapshotId:$s, precopySnapshotId:$pre, phases:$p, touched:true, rolledBack:true, verify:$v, appliedDb:($ap==1), error:$e}')"
    finish_op "$id" failed "$r"
    release_maintenance "$id" "$exitm"
  else
    ph rollback failed
    # Se deja el mantenimiento ACTIVO: los datos pueden estar a medias. La orden queda fallida con la copia previa: el
    # admin puede reintentar la restauración de esa copia (o salir del mantenimiento) desde la web.
    r="$(jq -cn --arg s "$sid" --arg pre "$pre" --argjson p "$phases" --arg e "$err" \
        '{snapshotId:$s, precopySnapshotId:$pre, phases:$p, touched:true, rolledBack:false, error:("rollback_failed: " + $e)}')"
    finish_op "$id" failed "$r"
    pq -v id="$id" -f - <<'SQL' >/dev/null 2>&1
UPDATE maintenance_state SET reason = 'manual', operation_id = NULL, expires_at = NULL, message = 'Restauración fallida sin vuelta atrás: revisa «Backups»', updated_at = now()
 WHERE operation_id = :'id';
SQL
  fi
  rm -rf "$EXEC_WORK_DIR/target" "$EXEC_WORK_DIR/pre"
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
  ( while sleep 30; do renew_lease "$id" "$lease"; done ) &
  renew_pid=$!
  log info "orden $id ($kind) tomada"
  mkdir -p "$EXEC_WORK_DIR"
  exec 8>"$BACKUP_LOCK_FILE"
  if ! flock -w "$EXEC_LOCK_TIMEOUT" 8; then
    finish_op "$id" failed '{"error":"el cerrojo de copias no se liberó a tiempo"}'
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
  mkdir -p "$EXEC_WORK_DIR" "$(dirname "$BACKUP_LOCK_FILE")"
  chmod 700 "$EXEC_WORK_DIR" 2>/dev/null || true
  log info "ejecutor de órdenes de copias en marcha ($OWNER)"
  local last_snap=0 now
  while :; do
    reap_expired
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
