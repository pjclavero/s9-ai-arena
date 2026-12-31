#!/usr/bin/env bash
# Genera los archivos de secretos del stack (paso 1 de docs/despliegue.md).
# Idempotente: nunca sobrescribe un secreto existente.
#
# TD-064 · Este script lo ejecuta root en producción. La versión anterior
# seguía enlaces simbólicos ([ -s ], `> f`, chown/chmod sin -h, `openssl -out
# f.tmp`) dentro de un directorio que controlaba un usuario sin privilegios: un
# enlace plantado acababa en escritura o cambio de dueño de un fichero
# arbitrario del host. Reglas de esta versión:
#   1. El directorio se FIJA con `cd -P` y todo se hace con rutas relativas a
#      él: renombrar o sustituir padres después no cambia dónde se escribe.
#   2. Root sólo escribe en un directorio que sea suyo y no escribible por
#      grupo/otros. Si no lo es, se NIEGA (rc 3) salvo S9_SECRETS_ADOPT=1, que
#      primero se lo apropia (chown root:root, chmod 0755) y después valida
#      cada nombre: lo plantado antes de la apropiación sigue bloqueando.
#   3. Cada nombre que el script toca se mira con lstat: o no existe, o es un
#      fichero regular con nlink 1, o es un enlace ADMITIDO (destino literal
#      sin '/', a un fichero regular del mismo directorio, creado por root o
#      por el usuario que ejecuta). Cualquier otra cosa => abortar sin tocar.
#   4. Nada se escribe sobre un nombre existente: se escribe en un temporal
#      nuevo (mktemp, O_EXCL) y se instala con rename(2) (`mv -T`), que
#      sustituye la entrada de directorio y nunca sigue un enlace.
#   4b. Con root, un regular preexistente sólo se acepta si es de root o del uid
#      del runtime (un fichero plantado por otro usuario se rechaza).
#   5. chown con -h y sólo sobre ficheros ya comprobados como regulares.
#   6. (TD-060) El directorio termina SIEMPRE en 0700: ningún otro usuario del host
#      lista los secretos. Los contenedores los siguen leyendo: Compose monta cada
#      uno por fichero y es el daemon (root) quien resuelve la ruta.
# S9_SECRETS_DIR (absoluta) permite ejecutar una COPIA de confianza del script
# contra el directorio real sin depender de la ubicación del script.
set -euo pipefail
umask 077

# REV352-14 · el entorno de quien lo ejecuta no elige las herramientas con las que se generan los
# secretos: PATH fijo (un `head` falso delante no se usa), sin BASH_ENV/ENV para los hijos y sin
# funciones heredadas (`BASH_FUNC_head%%=…`) con nombre de herramienta o de builtin. Las de la
# generación se invocan además con `command` (salta cualquier función). Residual declarado: quien ya
# controla el entorno puede ejecutar código antes de esta línea (BASH_ENV, LD_PRELOAD); eso ya es
# control del host.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
unset BASH_ENV ENV CDPATH
builtin unset -f head tr cat stat mkdir chown chmod mv mktemp openssl cmp rm id dirname readlink \
  ssh-keygen printf echo test command local return exit 2>/dev/null || true

die() { echo "init-secrets: ERROR (TD-064): $*" >&2; exit 3; }

if [ -n "${S9_SECRETS_DIR:-}" ]; then
  DIR=$S9_SECRETS_DIR
else
  # Por stdin (bash -s) BASH_SOURCE está vacío: antes eso daba DIR=/secrets.
  [ -n "${BASH_SOURCE[0]:-}" ] || die "ejecutado sin ruta de script (¿por stdin?): define S9_SECRETS_DIR"
  DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/secrets"
fi
case "$DIR" in /*) ;; *) die "el directorio de secretos debe ser una ruta absoluta: $DIR" ;; esac

# Los contenedores corren como usuario sin privilegios (USER node, uid 1000) y
# Compose monta cada secreto con el owner del archivo del host: fuera de swarm
# ignora uid/gid/mode, así que un 0600 root:root da EACCES al leer
# /run/secrets/*. El dueño pasa a ser el uid del runtime; el modo sigue 0400.
RUNTIME_UID="${RUNTIME_UID:-1000}"
RUNTIME_GID="${RUNTIME_GID:-1000}"
ME=$(id -u)
ADOPT="${S9_SECRETS_ADOPT:-0}"

lkind() { # tipo SIN seguir enlaces: absent | file | link | dir | other
  local t
  t=$(stat -c '%F' -- "$1" 2>/dev/null) || { echo absent; return; }
  case "$t" in
    "regular file"|"regular empty file") echo file ;;
    "symbolic link") echo link ;;
    directory) echo dir ;;
    *) echo other ;;
  esac
}

# Directorio de confianza: tipo directorio real, dueño root (o quien ejecuta si
# no es root) y sin escritura para grupo/otros.
trust_dir() {
  local d=$1 label=$2 st owner mode
  [ "$(lkind "$d")" = dir ] || die "$label no es un directorio real (¿enlace?)"
  st=$(stat -c '%u|%a' -- "$d")
  owner=${st%%|*}; mode=${st#*|}
  if [ "$owner" != 0 ] && [ "$owner" != "$ME" ]; then
    if [ "$ME" = 0 ] && [ "$ADOPT" = 1 ]; then
      chown -h 0:0 -- "$d"; chmod 0755 -- "$d"
      echo "apropiado: $label (era de uid $owner; ahora root:root 0755)"
    else
      die "$label es de uid $owner: root no escribe en un directorio que controla otro usuario. Corrige con 'chown root:root' y 'chmod 0755' (o S9_SECRETS_ADOPT=1)."
    fi
  elif (( 8#$mode & 8#022 )); then
    if [ "$ADOPT" = 1 ] || [ "$owner" = "$ME" ]; then
      chmod go-w -- "$d"
    else
      die "$label es escribible por grupo/otros (modo $mode)"
    fi
  fi
}

# Resuelve un nombre del directorio actual al fichero REGULAR sobre el que se
# opera. Deja el resultado en RES ("" si no existe). Aborta en cualquier otro caso.
# Cuando ejecuta root, un fichero preexistente sólo se acepta si es de root o del
# uid del runtime (lo que el script mismo deja): un regular plantado por otro
# usuario (secreto conocido, descriptor abierto) se rechaza.
owner_ok() {
  [ "$ME" = 0 ] || return 0
  local o; o=$(stat -c '%u' -- "$1")
  [ "$o" = 0 ] || [ "$o" = "$RUNTIME_UID" ] || die "$1 es de uid $o (ni root ni el uid del runtime $RUNTIME_UID): no se adopta"
}
RES=""
resolve() {
  local n=$1 k t lo
  RES=""
  k=$(lkind "$n")
  case "$k" in
    absent) return 0 ;;
    file)
      [ "$(stat -c '%h' -- "$n")" = 1 ] || die "$n tiene enlaces duros (nlink > 1)"
      owner_ok "$n"
      RES=$n; return 0 ;;
    link)
      t=$(readlink -- "$n")
      lo=$(stat -c '%u' -- "$n")
      case "$t" in ""|.|..|*/*) die "$n es un enlace con destino no admitido ('$t')" ;; esac
      [ "$lo" = 0 ] || [ "$lo" = "$ME" ] || die "$n es un enlace de uid $lo (no admitido)"
      [ "$(lkind "$t")" = file ] || die "$n -> $t: el destino no es un fichero regular existente"
      [ "$(stat -c '%h' -- "$t")" = 1 ] || die "$t tiene enlaces duros (nlink > 1)"
      owner_ok "$t"
      RES=$t; return 0 ;;
    *) die "$n existe y no es un fichero regular (tipo $k)" ;;
  esac
}

# Temporales: siempre RELATIVOS al directorio fijado (nunca se sale de él con cd).
TMPS=()
cleanup() { local f; for f in "${TMPS[@]}"; do rm -rf -- "$f" 2>/dev/null || true; done; }
trap cleanup EXIT
newtmp() { mktemp -- "${1:-}.init-secrets.XXXXXX"; }  # $1 = "" o "tls/"
track() { TMPS+=("$1"); }

harden_file() { # $1 = fichero regular ya comprobado; $2 = "-" para un temporal (sin aviso)
  [ "$(lkind "$1")" = file ] || die "harden: $1 no es un fichero regular"
  local st owner group mode
  st=$(stat -c '%u|%g|%a' -- "$1")
  owner=${st%%|*}; st=${st#*|}; group=${st%%|*}; mode=${st#*|}
  # D-03 · un secreto YA seguro (regular, 0400, del uid:gid del runtime) no se toca: ni chown ni
  # chmod. Así el dueño sin privilegios del directorio (opción B del despliegue) puede ejecutar el
  # script sobre secretos de otro dueño sin recibir EPERM por un cambio que no hacía falta.
  [ "$owner:$group:$mode" != "$RUNTIME_UID:$RUNTIME_GID:400" ] || return 0
  # EQ5c (revisión EQ6b, P2-3) · el chown no falla en silencio: si no se puede
  # (sin privilegios) y el dueño no es el uid del runtime, el contenedor no podrá
  # leer el secreto y los servicios que lo EXIGEN fallan en cerrado (p. ej. el
  # control del streamer: 401 y /healthz 503), así que se avisa aquí, en voz alta.
  if [ "$owner:$group" != "$RUNTIME_UID:$RUNTIME_GID" ] && ! chown -h "$RUNTIME_UID:$RUNTIME_GID" -- "$1" 2>/dev/null; then
    owner="$(stat -c %u -- "$1")"
    if [ "$owner" != "$RUNTIME_UID" ]; then
      # D-03 · sólo se tolera (con AVISO) el fichero de quien ejecuta, que es quien lo acaba de
      # crear o quien puede corregirlo; uno de un tercero que no es el runtime falla en cerrado.
      [ "$owner" = "$ME" ] || die "$1 es de uid $owner (ni del runtime $RUNTIME_UID ni de quien ejecuta, uid $ME) y no se puede corregir sin privilegios: no se toca."
      if [ "${2:-}" != "-" ]; then
        echo "AVISO: no se pudo dar $1 al uid $RUNTIME_UID (dueño actual: $owner); el contenedor no podrá leerlo." \
          "Repite init-secrets.sh con privilegios o ajusta RUNTIME_UID/RUNTIME_GID." >&2
      fi
    fi
  fi
  # D-03 · el modo sólo se cambia si no es ya 0400; si no se puede (fichero de otro dueño), falla
  # en cerrado: un secreto legible por grupo/otros no se da nunca por bueno.
  mode=$(stat -c '%a' -- "$1")
  [ "$mode" = 400 ] || chmod 0400 -- "$1" 2>/dev/null \
    || die "$1 tiene modo $mode y no se puede dejar en 0400 (dueño uid $(stat -c %u -- "$1"), ejecuta uid $ME): no se toca."
}
harden() { resolve "$1"; [ -n "$RES" ] || die "harden: falta $1"; harden_file "$RES"; }

# Instala el temporal $1 en el nombre $2 (o en el destino de su enlace admitido).
install_as() {
  local tmp=$1 n=$2
  resolve "$n"
  mv -fT -- "$tmp" "${RES:-$n}"
}

# ------------------------------------------------------------- directorio
# Una sola llamada a stat da tipo e identidad (dispositivo:inodo); tras `cd -P` se
# comprueba que "." es ESE directorio: si el último componente se cambia por un
# enlace entre ambos pasos, no coincide y se aborta. Los componentes PADRE de
# $DIR no se validan (residual documentado en docs/operations/installation.md).
dir_id() { stat -c '%F|%d:%i' -- "$1" 2>/dev/null || echo "absent|"; }
case "$(dir_id "$DIR")" in
  absent*) mkdir -m 0700 -- "$DIR" ;;
esac
DIR_ID=$(dir_id "$DIR")
[ "${DIR_ID%%|*}" = directory ] || die "$DIR no es un directorio real (¿enlace?)"
cd -P -- "$DIR" || die "no se puede entrar en $DIR"
[ "$(dir_id .)" = "$DIR_ID" ] || die "$DIR cambió entre la comprobación y la entrada (¿carrera?)"
trust_dir . "$DIR"
# TD-060 · cierre a 0700, también en una instalación existente. No toca ningún fichero de dentro.
DIR_MODE=$(stat -c '%a' -- .)
if (( 8#$DIR_MODE & 8#077 )); then
  chmod 0700 -- . 2>/dev/null \
    || die "$DIR tiene modo $DIR_MODE y sólo su dueño (uid $(stat -c %u -- .)) o root puede cerrarlo: ejecuta 'chmod 0700' sobre él"
  echo "cerrado:   $DIR a 0700 (tenía $DIR_MODE)"
fi
# D-03 · tls/ sólo se valida aquí si ya existe; si no, se crea justo antes de generar el
# autofirmado, y eso sólo en una instalación NUEVA (ninguno de los secretos que genera el propio
# script existe; los que puede aportar el operador, como restic_ssh_key, no cuentan). En una
# instalación existente sin tls/ (modo detrás de proxy) no se crea nada.
[ "$(lkind tls)" = absent ] || trust_dir tls "$DIR/tls"
FRESH=1
for n in postgres_password.txt jwt_secret.txt grafana_admin_password.txt restic_password.txt \
  arena_engine_internal_secret.txt replay_ingest_secret.txt setup_token.txt spectate_ticket_secret.txt \
  db_api_password.txt db_worker_password.txt db_builder_password.txt db_replay_password.txt \
  artifact_signing_key.pem \
  artifact_verify_key.pem streamer_control_secret.txt stream_secrets_private.pem stream_secrets_public.pem; do
  [ "$(lkind "$n")" = absent ] || FRESH=0
done

# REV352-11 · N caracteres alfanuméricos EXACTOS y uniformes (62 símbolos ⇒ 40 ≈ 238 bits).
# Antes: `head -c 32 urandom | base64 | tr -d '=+/' | head -c 40`, que con 5 o más `+`/`/`
# en el base64 dejaba MENOS de 40 caracteres (≈3,75 % de las veces) y un secreto más débil de lo
# diseñado. Ahora se filtran bytes aleatorios a [A-Za-z0-9] (cada símbolo es un único valor de byte:
# la distribución sigue siendo uniforme) y se repite hasta completar. Sin tuberías que reciban
# SIGPIPE (pipefail): `head` termina antes de que `tr` lea. REV352-12 · la fuente es SIEMPRE
# /dev/urandom: NINGUNA variable de entorno la cambia. El segundo argumento sólo lo pasa el test, que
# extrae esta función del script (el script nunca lo pasa).
rand_alnum() {
  local n=$1 out="" chunk src="${2:-/dev/urandom}" tries=0
  while [ "${#out}" -lt "$n" ]; do
    tries=$((tries + 1))
    [ "$tries" -le 1000 ] || die "rand_alnum: la fuente aleatoria no produce caracteres válidos"
    chunk=$(command head -c 256 -- "$src" | LC_ALL=C command tr -dc 'A-Za-z0-9')
    out="$out$chunk"
  done
  printf '%s' "${out:0:$n}"
}

# REV352-14 · dos secretos generados en la MISMA ejecución nunca pueden coincidir: si coinciden, la
# fuente no es aleatoria (o alguien la ha sustituido) y se aborta sin instalar nada más.
SEEN_SECRETS=()
remember_secret() {
  local v=$1 s
  for s in "${SEEN_SECRETS[@]+"${SEEN_SECRETS[@]}"}"; do
    [ "$s" != "$v" ] || die "dos secretos generados en esta ejecución son IGUALES: la fuente aleatoria no es fiable"
  done
  SEEN_SECRETS+=("$v")
}

gen() {
  resolve "$1"
  if [ -n "$RES" ] && [ "$(stat -c '%s' -- "$RES")" -gt 0 ]; then
    echo "ya existe: $1 (no se toca)"
  else
    local t v; t=$(newtmp); track "$t"
    v=$(rand_alnum 40)
    remember_secret "$v"
    printf '%s' "$v" > "$t"
    harden_file "$t" -
    install_as "$t" "$1"
    echo "generado:  $1"
  fi
  harden "$1"
}

gen postgres_password.txt
gen jwt_secret.txt
gen grafana_admin_password.txt
gen restic_password.txt
# B2 · secreto interno api<->arena-engine (POST /run). Mismo fichero montado
# en ambos servicios (docker-compose.yml): generarlo aquí basta para que
# coincidan. Sin este secreto, /battles/:id/run sigue en 503
# runner_unavailable (aunque S9_ENABLE_REAL_BATTLE_RUNS=1) y POST /run de
# arena-engine responde 401 a cualquier petición: fail closed por defecto.
gen arena_engine_internal_secret.txt
# B8 · secreto interno api<->replay-service para la INGESTA de replays y el
# barrido de retención (cabecera x-replay-ingest-auth). Mismo fichero montado en
# ambos servicios (docker-compose.yml). Sin él, replay-service responde 401 a
# toda escritura y la API reporta `replay.ingested: false`: fail closed.
gen replay_ingest_secret.txt
# V1 ADM-SETUP (D-OP-44) · token de instalación del asistente de primer arranque web
# (#/setup). Montado SÓLO en `api` (SETUP_TOKEN_FILE). Sólo lo lee quien tiene el
# host: pegarlo en el navegador prueba que quien crea el primer administrador es el
# operador de la instalación. Tras crear el primer admin deja de tener efecto (el
# cierre lo marca la BD, no el fichero); vaciarlo cierra el asistente aunque no se
# haya usado. Si se vacía, este script lo vuelve a generar: con la instalación YA completada no reabre
# nada; ANTES del primer admin, el fichero nuevo vuelve a abrir el asistente (REV352-08).
gen setup_token.txt
# TD-043 · secreto propio de los tickets de espectador: lo montan `api` (firma) y `tournament-worker` (verifica). Así el
# worker, que escucha a los bots, no monta `jwt_secret`. Es nuevo e independiente: crearlo no cierra ninguna sesión.
gen spectate_ticket_secret.txt
# TD-033 (capa 2) · contraseña del rol de PostgreSQL de cada servicio. Crearlas no cambia nada en marcha: las aplica
# `docker compose run --rm db-setup`. `postgres_password.txt` sigue siendo la del rol dueño (postgres, db-setup, backup).
gen db_api_password.txt
gen db_worker_password.txt
gen db_builder_password.txt
gen db_replay_password.txt

# R-DEPLOY · R2: clave de firma de artefactos (ed25519, PEM PKCS8) para el
# bot-build-worker (ARTIFACT_SIGNING_KEY_FILE, ERR-SEC-15). Idempotente.
resolve artifact_signing_key.pem
if [ -z "$RES" ] || [ "$(stat -c '%s' -- "$RES")" -eq 0 ]; then
  if command -v openssl >/dev/null; then
    t=$(newtmp); track "$t"
    openssl genpkey -algorithm ed25519 -out "$t" 2>/dev/null
    harden_file "$t" -
    install_as "$t" artifact_signing_key.pem
    echo "generado:  artifact_signing_key.pem (ed25519)"
  else
    echo "AVISO: sin openssl; el bot-build-worker exige artifact_signing_key.pem (ed25519 PEM PKCS8)"
  fi
fi
resolve artifact_signing_key.pem
[ -n "$RES" ] && harden artifact_signing_key.pem

# REVIEW (cierre funcional) · clave PÚBLICA de verificación (PEM SPKI) para el
# tournament-worker (ARTIFACT_VERIFY_KEY_FILE): se DERIVA siempre de la privada,
# así que no puede divergir; se regenera si falta o si no casa con la privada.
resolve artifact_signing_key.pem; SIGN=$RES
if [ -n "$SIGN" ] && [ "$(stat -c '%s' -- "$SIGN")" -gt 0 ] && command -v openssl >/dev/null; then
  t=$(newtmp); track "$t"
  if openssl pkey -in "$SIGN" -pubout -out "$t" 2>/dev/null; then
    resolve artifact_verify_key.pem
    if [ -z "$RES" ] || ! cmp -s -- "$t" "$RES"; then
      harden_file "$t" -
      install_as "$t" artifact_verify_key.pem
      echo "generado:  artifact_verify_key.pem (pública de artifact_signing_key.pem)"
    fi
  fi
fi
resolve artifact_verify_key.pem
[ -n "$RES" ] && harden artifact_verify_key.pem

# stream_key es del proveedor (YouTube): placeholder vacío que el operador rellena.
resolve stream_key.txt
if [ -z "$RES" ]; then
  t=$(newtmp); track "$t"; harden_file "$t" -; install_as "$t" stream_key.txt
  echo "creado vacío: stream_key.txt (rellenar con la clave de YouTube si se usa streaming)"
fi
harden stream_key.txt

# EQ5b §19 · Administración de streaming desde la web: secreto compartido
# api<->streamer para la API interna de control (cabecera x-streamer-auth).
gen streamer_control_secret.txt
# EQ5b §19 · par RSA-3072 para SELLAR las claves de emisión que se configuran
# desde la web: la API sólo tiene la PÚBLICA (cifra y guarda el sobre en la BD;
# no puede descifrar), el streamer la PRIVADA (abre en memoria al emitir).
# Rotarla invalida las credenciales guardadas: hay que volver a introducirlas.
resolve stream_secrets_private.pem
if [ -z "$RES" ] || [ "$(stat -c '%s' -- "$RES")" -eq 0 ]; then
  if command -v openssl >/dev/null; then
    t=$(newtmp); track "$t"
    openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$t" 2>/dev/null
    harden_file "$t" -
    install_as "$t" stream_secrets_private.pem
    echo "generado:  stream_secrets_private.pem (RSA-3072)"
  else
    echo "AVISO: sin openssl; sin stream_secrets_private.pem no se pueden guardar claves de emisión desde la web"
  fi
fi
resolve stream_secrets_private.pem
[ -n "$RES" ] && harden stream_secrets_private.pem
resolve stream_secrets_private.pem; SIGN2=$RES
if [ -n "$SIGN2" ] && [ "$(stat -c '%s' -- "$SIGN2")" -gt 0 ] && command -v openssl >/dev/null; then
  t=$(newtmp); track "$t"
  if openssl pkey -in "$SIGN2" -pubout -out "$t" 2>/dev/null; then
    resolve stream_secrets_public.pem
    if [ -z "$RES" ] || ! cmp -s -- "$t" "$RES"; then
      harden_file "$t" -
      install_as "$t" stream_secrets_public.pem
      echo "generado:  stream_secrets_public.pem (pública de stream_secrets_private.pem)"
    fi
  fi
fi
resolve stream_secrets_public.pem
[ -n "$RES" ] && harden stream_secrets_public.pem

# fix/backup-sftp-scheduled-runtime: clave SSH dedicada al backend sftp: de
# restic. Se puede generar sin intervención del operador (es sólo un par de
# claves; la parte pública hay que añadirla a authorized_keys en el host de
# respaldo). El known_hosts NO: aceptar a ciegas la huella del host de
# respaldo sería StrictHostKeyChecking=no con otro nombre, así que se deja
# vacío para que el operador lo rellene tras VERIFICAR la huella fuera de
# banda (ver infrastructure/.env.example).
resolve restic_ssh_key
if [ -z "$RES" ] || [ "$(stat -c '%s' -- "$RES")" -eq 0 ]; then
  if command -v ssh-keygen >/dev/null; then
    td=$(mktemp -d -- ".init-secrets.XXXXXX"); track "$td"
    ssh-keygen -t ed25519 -N "" -C "s9-ai-arena-backup" -f "$td/k" >/dev/null
    harden_file "$td/k" -
    chmod 0644 -- "$td/k.pub"
    install_as "$td/k" restic_ssh_key
    install_as "$td/k.pub" restic_ssh_key.pub
    echo "generado:  restic_ssh_key (ed25519) — añadir $DIR/restic_ssh_key.pub a authorized_keys del host de respaldo"
  else
    echo "AVISO: sin ssh-keygen; el backend sftp exige restic_ssh_key (clave privada OpenSSH)"
  fi
fi
resolve restic_ssh_key
[ -n "$RES" ] && harden restic_ssh_key
resolve restic_ssh_known_hosts
if [ -z "$RES" ]; then
  t=$(newtmp); track "$t"; harden_file "$t" -; install_as "$t" restic_ssh_known_hosts
  echo "creado vacío: restic_ssh_known_hosts (rellenar con 'ssh-keyscan -t ed25519 <backup-host>' TRAS verificar la huella; NUNCA StrictHostKeyChecking=no)"
fi
harden restic_ssh_known_hosts

# TLS solo en modo standalone: autofirmado si no hay certificados (docs/despliegue.md).
# D-03 · tls/ ausente: se crea (y se genera) sólo en una instalación nueva; si no, nada.
if [ "$(lkind tls)" = absent ]; then
  if [ "$FRESH" = 1 ]; then
    mkdir -m 0755 tls   # recién creado por quien ejecuta dentro del directorio de confianza
  else
    echo "sin tls/: instalación existente, no se genera TLS autofirmado (en modo standalone aporta tls/fullchain.pem y tls/privkey.pem)"
  fi
fi
# En tls/ no se admite ningún enlace: cada nombre o no existe o es regular.
[ "$(lkind tls)" = absent ] || for n in tls/fullchain.pem tls/privkey.pem; do
  case "$(lkind "$n")" in absent|file) ;; *) die "$n existe y no es un fichero regular" ;; esac
  # Un regular preexistente en tls/ obedece la misma regla que el resto (N-1): con root,
  # sólo de root o del uid del runtime; si no, no se adopta.
  if [ "$(lkind "$n")" = file ]; then owner_ok "$n"; fi
done
if [ "$(lkind tls)" != absent ] && [ "$(lkind tls/fullchain.pem)" = absent ]; then
  if command -v openssl >/dev/null; then
    tk=$(newtmp tls/); track "$tk"; tc=$(newtmp tls/); track "$tc"
    openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
      -subj "/CN=${S9_DOMAIN:-arena.local}" \
      -keyout "$tk" -out "$tc" 2>/dev/null
    mv -fT -- "$tk" tls/privkey.pem
    mv -fT -- "$tc" tls/fullchain.pem
    echo "generado:  tls/ autofirmado (sustituir por certificados reales en producción standalone)"
  else
    echo "AVISO: sin openssl; en modo standalone hay que aportar tls/fullchain.pem y tls/privkey.pem"
  fi
fi

echo "Secretos en $DIR (fuera del control de versiones)."
