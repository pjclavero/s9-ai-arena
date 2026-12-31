#!/usr/bin/env bash
# TD-064 · escenarios con ROOT y propietarios reales. Se ejecuta como root de un
# user namespace (unshare --map-root-user --map-auto), donde chown a 1000/1002
# funciona de verdad. Uso: init-secrets-root-scenarios.sh <script-bajo-prueba> <tmp>
# Imprime una línea JSON por escenario.
set -u
SUT=$1; BASE=$2
APPUID=1002   # el "s9arena" del escenario: dueño del árbol, sin privilegios

mk() { # árbol de app de uid 1002 con el script de root dentro
  rm -rf "$BASE/t"; mkdir -p "$BASE/t/infrastructure/scripts" "$BASE/t/infrastructure/secrets"
  cp "$SUT" "$BASE/t/infrastructure/scripts/init-secrets.sh"
  chown -R $APPUID:$APPUID "$BASE/t"; chmod 0755 "$BASE/t" "$BASE/t/infrastructure" "$BASE/t/infrastructure/secrets"
  chown 0:0 "$BASE/t/infrastructure/scripts/init-secrets.sh"
  rm -f "$BASE/victim"; printf 'victima\n' > "$BASE/victim"; chown 0:0 "$BASE/victim"; chmod 0644 "$BASE/victim"
}
S() { echo "$BASE/t/infrastructure/secrets"; }
run() { env -u S9_SECRETS_ADOPT "$@" bash "$BASE/t/infrastructure/scripts/init-secrets.sh" >"$BASE/out.log" 2>&1; echo $?; }
vstate() { stat -c '%a %u:%g' "$BASE/victim" 2>/dev/null; sha256sum < "$BASE/victim" | cut -c1-16; }
json() { printf '{"id":"%s","rc":%s,"victim_before":"%s","victim_after":"%s","dir_owner":"%s","files":%s}\n' \
  "$1" "$2" "$(echo $3)" "$(echo $4)" "$(stat -c '%u:%g %a' "$(S)")" "$(find -P "$(S)" -mindepth 1 -maxdepth 1 ! -name '.*' | wc -l)"; }

# R1: dir de s9arena, root sin ADOPT => se niega y no crea nada
mk; b=$(vstate); rc=$(run); json R1-refuse "$rc" "$b" "$(vstate)"

# R2: dir de s9arena, root con ADOPT => se lo apropia y genera
mk; b=$(vstate); rc=$(run S9_SECRETS_ADOPT=1); json R2-adopt "$rc" "$b" "$(vstate)"

# R3: con ADOPT y un enlace plantado por s9arena antes => aborta, víctima intacta
mk; ln -s "$BASE/victim" "$(S)/jwt_secret.txt"; chown -h $APPUID:$APPUID "$(S)/jwt_secret.txt"
b=$(vstate); rc=$(run S9_SECRETS_ADOPT=1); json R3-adopt-planted-link "$rc" "$b" "$(vstate)"

# R4: con ADOPT y artifact_verify_key.pem.tmp -> víctima (vector openssl -out)
mk; ln -s "$BASE/victim" "$(S)/artifact_verify_key.pem.tmp"; chown -h $APPUID:$APPUID "$(S)/artifact_verify_key.pem.tmp"
b=$(vstate); rc=$(run S9_SECRETS_ADOPT=1); json R4-adopt-tmp-link "$rc" "$b" "$(vstate)"

# R5: con ADOPT y enlace a destino inexistente (gen crearía el destino)
mk; rm -f "$BASE/victim"; ln -s "$BASE/victim" "$(S)/replay_ingest_secret.txt"; chown -h $APPUID:$APPUID "$(S)/replay_ingest_secret.txt"
rc=$(run S9_SECRETS_ADOPT=1); a=$(stat -c '%F' "$BASE/victim" 2>/dev/null || echo absent)
printf 'victima\n' > "$BASE/victim"; json R5-adopt-dangling "$rc" "absent" "$a"

# R6: dir de root (estado objetivo) y enlace restic_ssh_key de root admitido
mk; chown 0:0 "$(S)"; printf 'k\n' > "$(S)/s9backup_ssh_key"; chown 1000:1000 "$(S)/s9backup_ssh_key"; chmod 0400 "$(S)/s9backup_ssh_key"
ln -s s9backup_ssh_key "$(S)/restic_ssh_key"; chown -h 0:0 "$(S)/restic_ssh_key"
b=$(vstate); rc=$(run); json R6-root-dir-allowed-link "$rc" "$b" "$(stat -c '%F' "$(S)/restic_ssh_key") $(stat -c '%a %u:%g' "$(S)/s9backup_ssh_key")"

# R7: secrets/ sustituido por un enlace (s9arena controla el padre)
mk; mkdir "$BASE/t/infrastructure/evil"; chown $APPUID:$APPUID "$BASE/t/infrastructure/evil"
rmdir "$(S)"; ln -s evil "$(S)"; chown -h $APPUID:$APPUID "$(S)"
b=$(vstate); rc=$(run S9_SECRETS_ADOPT=1)
printf '{"id":"R7-secrets-is-link","rc":%s,"evil_files":%s}\n' "$rc" "$(find -P "$BASE/t/infrastructure/evil" -mindepth 1 | wc -l)"

# R8: CARRERA. Tras la apropiación (root:root 0755) el antiguo dueño (uid 1002)
# intenta plantar enlaces EN BUCLE mientras root trabaja. Debe fallar siempre
# (EACCES): el directorio ya no es suyo. Víctima intacta, 0 enlaces plantados.
mk; b=$(vstate); rm -f "$BASE/race.try"
chmod 0711 "$BASE"   # el atacante (uid 1002) debe poder ALCANZAR el árbol; si no, la prueba sería vacía
( cd / && setpriv --reuid=$APPUID --regid=$APPUID --clear-groups bash -c '
  end=$((SECONDS+5)); n=0; ok=0
  while [ $SECONDS -lt $end ]; do
    # sólo cuenta intentos DESPUÉS de la apropiación (antes plantar es legítimo y bloquea)
    [ "$(stat -c %u "$2" 2>/dev/null)" = 0 ] || { sleep 0.01; continue; }
    for f in jwt_secret.txt artifact_verify_key.pem.tmp stream_key.txt restic_ssh_known_hosts; do
      n=$((n+1)); ln -sf "$1/victim" "$2/$f" 2>/dev/null && ok=$((ok+1))
    done
  done
  echo "$n $ok"' _ "$BASE" "$(S)" ) > "$BASE/race.try" &
RP=$!
sleep 0.2
rc=$(run S9_SECRETS_ADOPT=1)
wait "$RP"
read -r tries planted < "$BASE/race.try"
printf '{"id":"R8-race-after-adopt","rc":%s,"victim_before":"%s","victim_after":"%s","tries":%s,"planted":%s}\n' \
  "$rc" "$(echo $b)" "$(echo $(vstate))" "$tries" "$planted"

# --- bloque stream_secrets (H1 de la revisión) y defensas secundarias (H2/H3) ---
plant_link() { ln -s "$2" "$(S)/$1"; chown -h $APPUID:$APPUID "$(S)/$1"; }
vgen() { if [ -e "$BASE/victim" ]; then vstate; else echo absent; fi; }

# R9: ADOPT, stream_secrets_public.pem.tmp -> víctima (el nombre antiguo del .tmp)
mk; plant_link stream_secrets_public.pem.tmp "$BASE/victim"; b=$(vstate); rc=$(run S9_SECRETS_ADOPT=1)
json R9-stream-pub-tmp-link "$rc" "$b" "$(vstate)"
# R10: ADOPT, stream_secrets_private.pem colgante (la clave privada se crearía fuera)
mk; rm -f "$BASE/victim"; plant_link stream_secrets_private.pem "$BASE/victim"; rc=$(run S9_SECRETS_ADOPT=1)
json R10-stream-priv-dangling "$rc" "absent" "$(vgen)"; printf 'victima\n' > "$BASE/victim"
# R11: ADOPT, stream_secrets_public.pem -> directorio ajeno (el mv depositaría el .tmp dentro)
mk; mkdir "$BASE/vdir"; chown 0:0 "$BASE/vdir"; chmod 0755 "$BASE/vdir"; plant_link stream_secrets_public.pem "$BASE/vdir"
rc=$(run S9_SECRETS_ADOPT=1); printf '{"id":"R11-stream-pub-dir-link","rc":%s,"vdir_files":%s}\n' "$rc" "$(find -P "$BASE/vdir" -mindepth 1 | wc -l)"; rm -rf "$BASE/vdir"
# R12: ADOPT, stream_secrets_private.pem -> víctima VACÍA (se sobrescribiría con la clave)
mk; : > "$BASE/victim"; plant_link stream_secrets_private.pem "$BASE/victim"; b=$(vstate); rc=$(run S9_SECRETS_ADOPT=1)
json R12-stream-priv-empty-victim "$rc" "$b" "$(vstate)"; printf 'victima\n' > "$BASE/victim"
# R13: ADOPT, fichero REGULAR vacío plantado por el atacante con un descriptor abierto
# antes. El atacante lo conserva abierto mientras corre root; después lee por ese fd.
leak() { # $1 = fichero ya plantado; deja en $BASE/leak los bytes que el atacante lee por su fd
  RV=$BASE/rv; rm -rf "$RV"; mkdir -m 1777 "$RV"   # punto de encuentro escribible por el atacante
  ( cd / && setpriv --reuid=$APPUID --regid=$APPUID --clear-groups bash -c '
    exec 3<"$1"; : > "$2/ready"
    while [ ! -e "$2/done" ]; do sleep 0.05; done
    wc -c <&3 > "$2/leak"' _ "$1" "$RV" ) &
  LP=$!
  for _ in $(seq 100); do [ -e "$RV/ready" ] && break; sleep 0.05; done
}
chmod 0711 "$BASE"
mk; : > "$(S)/stream_secrets_private.pem"; chown $APPUID:$APPUID "$(S)/stream_secrets_private.pem"; chmod 0600 "$(S)/stream_secrets_private.pem"
leak "$(S)/stream_secrets_private.pem"; rc=$(run S9_SECRETS_ADOPT=1); : > "$RV/done"; wait "$LP"
printf '{"id":"R13-stream-priv-planted-fd","rc":%s,"leaked":%s}\n' "$rc" "$(cat "$RV/leak" 2>/dev/null || echo -1)"
# R14: igual, pero el fichero ya es de root cuando corre el script (el fd del atacante
# se abrió antes del chown): se debe SUSTITUIR por rename, no escribir en el sitio.
mk; : > "$(S)/stream_secrets_private.pem"; chown $APPUID:$APPUID "$(S)/stream_secrets_private.pem"; chmod 0644 "$(S)/stream_secrets_private.pem"
leak "$(S)/stream_secrets_private.pem"; chown 0:0 "$(S)/stream_secrets_private.pem"; rc=$(run S9_SECRETS_ADOPT=1); : > "$RV/done"; wait "$LP"
printf '{"id":"R14-stream-priv-rootowned-fd","rc":%s,"leaked":%s,"final_size_gt0":%s}\n' "$rc" "$(cat "$RV/leak" 2>/dev/null || echo -1)" \
  "$([ -s "$(S)/stream_secrets_private.pem" ] && echo true || echo false)"
# R15 (H2/R1): secrets/ de root pero tls/ de otro usuario, sin ADOPT => se niega
mk; chown 0:0 "$(S)"; mkdir "$(S)/tls"; chown $APPUID:$APPUID "$(S)/tls"; chmod 0755 "$(S)/tls"
rc=$(run); printf '{"id":"R15-tls-foreign-owner","rc":%s,"files":%s}\n' "$rc" "$(find -P "$(S)" -mindepth 1 -maxdepth 1 ! -name tls | wc -l)"
# R16 (H2/R3): dir de root, enlace restic_ssh_key de OTRO uid -> destino de uid 1000: se niega
mk; chown 0:0 "$(S)"; printf 'k\n' > "$(S)/s9b"; chown 1000:1000 "$(S)/s9b"; chmod 0644 "$(S)/s9b"
ln -s s9b "$(S)/restic_ssh_key"; chown -h $APPUID:$APPUID "$(S)/restic_ssh_key"
rc=$(run); printf '{"id":"R16-link-foreign-owner","rc":%s,"target_mode":"%s"}\n' "$rc" "$(stat -c '%a' "$(S)/s9b")"
# R17 (H3): ADOPT con un REGULAR plantado por otro usuario (secreto conocido) => se rechaza
mk; printf 'conocido\n' > "$(S)/jwt_secret.txt"; chown $APPUID:$APPUID "$(S)/jwt_secret.txt"
rc=$(run S9_SECRETS_ADOPT=1); printf '{"id":"R17-adopt-foreign-regular","rc":%s,"content":"%s","owner":"%s"}\n' "$rc" "$(cat "$(S)/jwt_secret.txt")" "$(stat -c %u "$(S)/jwt_secret.txt")"

# R18 (N-1): ADOPT con tls/fullchain.pem y tls/privkey.pem REGULARES plantados por otro usuario => se rechaza
mk; mkdir "$(S)/tls"; chown $APPUID:$APPUID "$(S)/tls"
for f in fullchain.pem privkey.pem; do printf 'atacante\n' > "$(S)/tls/$f"; chown $APPUID:$APPUID "$(S)/tls/$f"; chmod 0644 "$(S)/tls/$f"; done
rc=$(run S9_SECRETS_ADOPT=1)
printf '{"id":"R18-adopt-tls-foreign-regular","rc":%s,"privkey":"%s","owner":"%s","mode":"%s"}\n' "$rc" "$(cat "$(S)/tls/privkey.pem")" "$(stat -c %u "$(S)/tls/privkey.pem")" "$(stat -c %a "$(S)/tls/privkey.pem")"
# R19 (N-3): enlace admitido (de root) cuyo DESTINO es un regular de otro uid => se rechaza y no se toca
mk; chown 0:0 "$(S)"; printf 'ajeno\n' > "$(S)/s9b"; chown $APPUID:$APPUID "$(S)/s9b"; chmod 0644 "$(S)/s9b"
ln -s s9b "$(S)/restic_ssh_key"; chown -h 0:0 "$(S)/restic_ssh_key"
rc=$(run); printf '{"id":"R19-link-target-foreign-owner","rc":%s,"target_owner":"%s","target_mode":"%s"}\n' "$rc" "$(stat -c %u "$(S)/s9b")" "$(stat -c %a "$(S)/s9b")"

# --- D-03 · opción B: el script lo ejecuta el DUEÑO sin privilegios del directorio (uid 1002) sobre
# secretos que ya son del runtime en 0400 (instalación existente sin setup_token.txt ni tls/).
D03_14="arena_engine_internal_secret.txt artifact_signing_key.pem artifact_verify_key.pem grafana_admin_password.txt jwt_secret.txt postgres_password.txt replay_ingest_secret.txt restic_password.txt restic_ssh_key restic_ssh_known_hosts stream_key.txt stream_secrets_private.pem stream_secrets_public.pem streamer_control_secret.txt"
mk14() {
  mk; local s f; s=$(S)
  for f in arena_engine_internal_secret.txt grafana_admin_password.txt jwt_secret.txt postgres_password.txt \
    replay_ingest_secret.txt restic_password.txt streamer_control_secret.txt; do
    head -c 30 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$s/$f"
  done
  openssl genpkey -algorithm ed25519 -out "$s/artifact_signing_key.pem" 2>/dev/null
  openssl pkey -in "$s/artifact_signing_key.pem" -pubout -out "$s/artifact_verify_key.pem" 2>/dev/null
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$s/stream_secrets_private.pem" 2>/dev/null
  openssl pkey -in "$s/stream_secrets_private.pem" -pubout -out "$s/stream_secrets_public.pem" 2>/dev/null
  rm -f "$BASE/d03k" "$BASE/d03k.pub"; ssh-keygen -q -t ed25519 -N "" -C d03 -f "$BASE/d03k" >/dev/null
  mv "$BASE/d03k" "$s/restic_ssh_key"; rm -f "$BASE/d03k.pub"
  printf 'backup ssh-ed25519 AAAAd03\n' > "$s/restic_ssh_known_hosts"; : > "$s/stream_key.txt"
  for f in $D03_14; do chown 1000:1000 "$s/$f"; chmod 0400 "$s/$f"; touch -d '2026-11-01 10:00:00' "$s/$f"; done
  chmod 0711 "$BASE"   # el uid 1002 debe poder ALCANZAR su árbol
}
# Foto de los 14 (dueño, modo, nlink, tamaño, mtime, ctime y sha256): igual => no se tocó nada.
snap14() { local f; for f in $D03_14; do echo "$f $(stat -c '%u:%g %a %h %s %Y %Z' "$(S)/$f") $(sha256sum < "$(S)/$f")"; done | sha256sum | cut -c1-16; }
# Foto de TODO el directorio (incluidos setup_token.txt y tls/, si existen): cada entrada con dueño,
# modo, nlink, tamaño, mtime, ctime y sha256. Del propio directorio, dueño y modo (su mtime cambia
# con los temporales que el script crea y borra; el paso 3.2d del despliegue tampoco lo compara).
snapall() { (cd "$(S)" && stat -c '. %U:%G %a' .; find -P . -mindepth 1 -printf '%p %y %U:%G %m %n %s %T@ %C@\n' | sort; find -P . -type f -exec sha256sum {} + | sort) | sha256sum | cut -c1-16; }
RUNAS=$APPUID
runas() { # como $RUNAS (por defecto 1002) sin privilegios; RUNTIME_UID/GID por defecto (1000)
  ( cd / && setpriv --reuid=$RUNAS --regid=$RUNAS --clear-groups env -u S9_SECRETS_ADOPT -u RUNTIME_UID -u RUNTIME_GID \
      bash "$BASE/t/infrastructure/scripts/init-secrets.sh" ) >"$BASE/out.log" 2>&1; echo $?; }
tok() { local t; t="$(S)/setup_token.txt"; if [ -e "$t" ] || [ -L "$t" ]; then echo "$(stat -c '%F %u:%g %a %h %s' "$t")"; else echo absent; fi; }
tlsk() { if [ -e "$(S)/tls" ] || [ -L "$(S)/tls" ]; then echo present; else echo absent; fi; }
# ¿Aparece el token en la salida? El patrón se lee del FICHERO (-f): el token nunca va en argv.
leaks() { local t; t="$(S)/setup_token.txt"; if [ -s "$t" ]; then grep -c -F -f "$t" "$BASE/out.log"; else echo 0; fi; }
d03json() { # id rc antes14 despues14
  printf '{"id":"%s","rc":%s,"same14":%s,"token":"%s","ticket":"%s","tls":"%s","leaks":%s,"aviso":%s,"refused":%s}\n' "$1" "$2" \
    "$([ "$3" = "$4" ] && echo true || echo false)" "$(tok)" \
    "$(stat -c '%F %u:%g %a %h %s' "$(S)/spectate_ticket_secret.txt" 2>/dev/null || echo absent)" "$(tlsk)" "$(leaks)" \
    "$(grep -c '^AVISO' "$BASE/out.log")" "$(grep -c 'ERROR (TD-064)' "$BASE/out.log")"; }

# R20 (D-03, regresión exacta): 14 secretos 1000:1000 0400 en un dir de 1002 0755; ejecuta 1002.
mk14; b=$(snap14); rc=$(runas); d03json R20-d03-optionB "$rc" "$b" "$(snap14)"
# R21 (D-03, idempotencia): la segunda ejecución no cambia NADA del directorio (tampoco el token).
mk14; rc1=$(runas); a1=$(snapall); rc2=$(runas); a2=$(snapall)
printf '{"id":"R21-d03-idempotent","rc1":%s,"rc2":%s,"same_all":%s,"token":"%s","tls":"%s"}\n' "$rc1" "$rc2" \
  "$([ "$a1" = "$a2" ] && echo true || echo false)" "$(tok)" "$(tlsk)"
# R22 (D-03, token existente y ya seguro): no se regenera ni se toca nada del directorio; sin AVISO.
mk14; printf 'TokenPrevioD03TokenPrevioD03TokenPrevio' > "$(S)/setup_token.txt"
printf 'TicketPrevioTicketPrevioTicketPrevio1234' > "$(S)/spectate_ticket_secret.txt"   # TD-043: ya creado
for r in api worker builder replay; do printf 'RolPrevio%s1234567890123456789012345678' "$r" > "$(S)/db_${r}_password.txt"; done   # TD-033
for f in setup_token.txt spectate_ticket_secret.txt db_{api,worker,builder,replay}_password.txt; do
  chown 1000:1000 "$(S)/$f"; chmod 0400 "$(S)/$f"; touch -d '2026-11-01 10:00:00' "$(S)/$f"
done
chmod 0700 "$(S)"   # TD-060: ya cerrada; si no, el script la cerraría y la foto cambiaría con razón
b=$(snapall); rc=$(runas); a=$(snapall)
printf '{"id":"R22-d03-token-kept","rc":%s,"same_all":%s,"content":"%s","aviso":%s,"tls":"%s"}\n' "$rc" \
  "$([ "$a" = "$b" ] && echo true || echo false)" "$(cat "$(S)/setup_token.txt")" "$(grep -c '^AVISO' "$BASE/out.log")" "$(tlsk)"
# R23 (D-03, instalación limpia sin privilegios): lo genera todo en 0400 (a nombre de quien ejecuta, con
# AVISO: no puede dar el uid 1000) y tls/. Con 65534 (nobody) porque ssh-keygen exige una entrada en
# passwd, y el uid 1002 del escenario no la tiene en el runner (en el host real el usuario existe).
mk; chown -R 65534:65534 "$BASE/t"; chown 0:0 "$BASE/t/infrastructure/scripts/init-secrets.sh"; chmod 0711 "$BASE"
RUNAS=65534; rc=$(runas); RUNAS=$APPUID
printf '{"id":"R23-d03-clean","rc":%s,"files":%s,"not_0400":%s,"token":"%s","tls_fullchain":"%s","leaks":%s}\n' "$rc" \
  "$(find -P "$(S)" -maxdepth 1 -type f ! -name '.*' | wc -l)" "$(find -P "$(S)" -maxdepth 1 -type f ! -name '*.pub' ! -perm 0400 | wc -l)" \
  "$(tok)" "$(stat -c '%F' "$(S)/tls/fullchain.pem" 2>/dev/null || echo absent)" "$(leaks)"
# R24 (D-03, negativa): un secreto 1000:1000 0644 (legible por otros) que 1002 no puede corregir => falla en cerrado.
mk14; chmod 0644 "$(S)/jwt_secret.txt"; b=$(snap14); rc=$(runas); d03json R24-d03-insecure-mode "$rc" "$b" "$(snap14)"
# R25 (D-03, negativa): un secreto 0400 de un TERCER uid (ni el runtime ni quien ejecuta) => falla en cerrado.
mk14; chown 1003:1003 "$(S)/grafana_admin_password.txt"; b=$(snap14); rc=$(runas); d03json R25-d03-foreign-owner "$rc" "$b" "$(snap14)"
# R26 (D-03, negativa): jwt_secret.txt es un ENLACE (del uid del runtime) a un regular seguro del mismo dir => se rechaza.
mk14; mv "$(S)/jwt_secret.txt" "$(S)/jwt_real"; ln -s jwt_real "$(S)/jwt_secret.txt"; chown -h 1000:1000 "$(S)/jwt_secret.txt"
b=$(stat -c '%u:%g %a %Y %Z' "$(S)/jwt_real"); rc=$(runas)
printf '{"id":"R26-d03-link","rc":%s,"target_same":%s,"link":"%s","token":"%s","tls":"%s","refused":%s}\n' "$rc" \
  "$([ "$b" = "$(stat -c '%u:%g %a %Y %Z' "$(S)/jwt_real")" ] && echo true || echo false)" "$(stat -c '%F' "$(S)/jwt_secret.txt")" \
  "$(tok)" "$(tlsk)" "$(grep -c 'ERROR (TD-064)' "$BASE/out.log")"
rm -f "$BASE/d03k" "$BASE/d03k.pub"

# Limpieza DENTRO del namespace o contenedor: fuera, los ficheros de subuids no se pueden borrar.
rm -rf "$BASE/t" "$BASE/victim" "$BASE/out.log" "$BASE/rv"
