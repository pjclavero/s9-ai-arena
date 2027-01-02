# Actualizaciones y cambios de versión

## Resumen

Procedimiento único para cambiar la versión de los servicios: **construir fuera del host
productivo con identidad de build** (o usar las imágenes de la CI), **verificar el contenido**, y
**desplegar con `--no-build`** servicio a servicio, sin tocar `postgres`. Basado en ADR-016
(identidad de build) y ADR-017 (BUILD y DEPLOY son fases distintas) y en los gates de
`infrastructure/scripts/`.

## Índice

- [Principios](#principios)
- [Estado de partida: imágenes mezcladas](#estado-de-partida-imágenes-mezcladas)
- [Construir fuera del host productivo](#construir-fuera-del-host-productivo)
- [Verificar el contenido de la imagen](#verificar-el-contenido-de-la-imagen)
- [Desplegar](#desplegar)
- [RC2: proxy de Docker, red dedicada y firewall](#rc2-proxy-de-docker-red-dedicada-y-firewall)
- [TD-062: migrar el proxy al artefacto instalado](#td-062)
- [Cambiar una imagen de runtime de los bots](#runtime-digest)
- [Override de versión por servicio](#override-de-versión-por-servicio)
- [Alinear todas las imágenes con un mismo `BUILD_COMMIT`](#alinear-todas-las-imágenes-con-un-mismo-build_commit)
- [PostgreSQL y Redis](#postgresql-y-redis)
- [Un solo compose canónico](#un-solo-compose-canónico)
- [Migraciones](#migraciones)
- [Actualizar una instalación 0.4.x a 0.5.0](#actualizar-una-instalación-04x-a-050)
- [Cierre de V1: procedimiento único](#cierre-de-v1)
- [Seguridad previa a terceros](#seguridad-previa-a-terceros)
- [Un rol de base de datos por servicio](#un-rol-de-base-de-datos-por-servicio)
- [Retirada de `map-service`](#retirada-de-map-service)
- [Vuelta atrás](#vuelta-atrás)
- [Errores / limitaciones](#errores--limitaciones)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

> **Cambio de comportamiento (concurrencia del tournament-worker):** con
> `TOURNAMENT_WORKER_CONCURRENCY` vacío o ausente, el worker pasaba antes a cálculo
> automático (`min(vCPU-1, RAM/2 GB)`, con la vista del host) y ahora ejecuta **1** batalla
> simultánea. Los torneos serán más lentos pero estables. Para subirlo, fija un entero
> 1..16 explícito tras medir, o `auto` (cgroup y tamaño de batalla). Ver
> [concurrencia del worker](worker-concurrency.md).

## Principios

1. **Nunca `latest`** ni `v0.0.0` (móvil): siempre `sha-<commit>`.
2. **Nunca construir en el host productivo** (`--profile production build` allí sobrescribe las
   etiquetas locales con código distinto del que dicen y deja sin imagen de vuelta atrás).
3. **`up -d --no-build --no-deps <servicios>`**: nada se construye y `depends_on` no arrastra a
   `postgres` ni a `queue`.
4. **Copia previa**: `backup.sh` manual correcto antes de cualquier cambio ([backup.md](backup.md#copia-manual)).
5. Contar la CI por **todas** sus conclusiones; `skipped`/`neutral` no son verde
   ([../development/ci.md](../development/ci.md)).

## Estado de partida: imágenes mezcladas

La instalación de referencia corre hoy tres orígenes: 9 servicios de un build local sin identidad
(`4d469dc`), `tournament-worker` con override (`0daa500`) y `backup` (`ad0a42b`), y 7 contenedores
lanzados desde un directorio de build fuera del clon ([TD-006](../roadmap/technical-debt.md#td-006),
[TD-027](../roadmap/technical-debt.md#td-027)). Cualquier actualización debe empezar por
inventariarlo ([diagnostics.md](diagnostics.md#qué-versión-corre)) y [runtime-drift-scanner.md](runtime-drift-scanner.md).

## Construir fuera del host productivo

Opción A — **usar las imágenes de la CI** (recomendada): cada merge a `main` publica todas las
imágenes con `BUILD_COMMIT=<sha>` y etiqueta `sha-<sha>` ([../development/releases.md](../development/releases.md)).

Opción B — construir en un **host de build** desde un árbol limpio y declarado:

```bash
git clone https://github.com/pjclavero/s9-ai-arena.git /tmp/arbol-<sha>   # nunca un clon local con hardlinks
cd /tmp/arbol-<sha> && git checkout <sha>
export BUILD_COMMIT=$(git rev-parse HEAD) BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ) TAG=sha-$BUILD_COMMIT
ARBOL=/tmp/arbol-<sha>/infrastructure      # directorio del compose del árbol fuente: contra él se resuelve build.context: ..
node infrastructure/scripts/release-gate.mjs --invocacion build --arbol-fuente "$ARBOL" -- \
  docker compose --project-directory "$ARBOL" -f "$ARBOL/docker-compose.yml" --profile production build
```

`release-gate.mjs --invocacion build` rechaza la invocación si `--project-directory` no es
exactamente el árbol declarado con `--arbol-fuente` (el incidente original: se construyó el árbol
de producción y se etiquetó con el commit nuevo). Revisa su salida antes de ejecutar el build. Sin `BUILD_COMMIT` las imágenes salen con `unknown` y el gate ADR-016 las
rechaza.

## Verificar el contenido de la imagen

Antes de desplegar, por cada servicio que cambia:

```bash
node infrastructure/scripts/verify-image-provenance.mjs \
  --image ghcr.io/pjclavero/s9-ai-arena/<servicio>:sha-<sha> --commit <sha> --service <servicio> [--port <puerto>]
```

Comprueba que coinciden etiqueta, `org.opencontainers.image.revision` y `/version` del contenedor
arrancado en aislado. Para `postgres`/`queue` no aplica (imágenes oficiales por digest).

## Desplegar

En el host productivo, como usuario de despliegue, desde el clon productivo:

1. Preflight: [shutdown.md](shutdown.md#1-preflight) (sin trabajo en vuelo) y copia manual.
2. Cambiar en `infrastructure/.env` la etiqueta (`TAG`, o `<SERVICIO>_TAG` si es un override) y
   **validarla** antes de seguir: `node infrastructure/scripts/check-env.mjs --file infrastructure/.env`
   (rc 0; un `TAG`/`BACKUP_TAG` vacío o `latest` es rc 1: Compose resolvería `:latest` en silencio).
   Y los secretos: `node infrastructure/scripts/check-secrets.mjs`, como el dueño de la carpeta (rc 0;
   sólo necesita Node, no `npm ci`).
3. Comprobar qué va a cambiar **antes** de tocar nada:

   ```bash
   DC="docker compose -f infrastructure/docker-compose.yml --env-file infrastructure/.env --profile production --profile streaming"
   $DC config --hash '*'          # compara con: docker inspect --format '{{index .Config.Labels "com.docker.compose.config-hash"}}' <contenedor>
   $DC pull <servicios>
   ```

   > **Aviso.** Usa siempre los dos perfiles. `--profile` en la línea de órdenes **sustituye** a
   > `COMPOSE_PROFILES` del `.env` (no se suma): con sólo `--profile production` el `streamer` queda
   > fuera de `ps`, `pull`, `up` (no se actualiza) y `stop` (no se para de forma ordenada). En
   > producción no se usa `--remove-orphans`: no aporta nada y, según la versión de Compose, podría
   > afectar a contenedores fuera del perfil activo. Tampoco se hace `prune` de las imágenes
   > `bot-runtime-*` (los bots las usan por digest).

   Sólo deben diferir los servicios que se quieren cambiar; si aparece `postgres`, **STOP**.
   Si la versión nueva trae migraciones, **aplicarlas ahora**, antes del paso 4, con un contenedor
   efímero de la imagen nueva y la API anterior todavía sirviendo ([Migraciones](#migraciones)).
4. Desplegar sólo esos servicios:

   ```bash
   $DC up -d --no-build --no-deps <servicio> [<servicio>…]
   ```

5. Verificar: health ([diagnostics.md](diagnostics.md#salud-por-servicio)), image ID en ejecución
   (`node infrastructure/scripts/check-running-image-id.mjs`), `/version` del servicio y deriva
   ([runtime-drift-scanner.md](runtime-drift-scanner.md)).
6. Registrar fecha, servicios, etiquetas anterior y nueva, y resultado.
7. **Retirar las imágenes de la versión anterior a la anterior**, por nombre (cada versión ocupa unos 5 GB). Conserva la
   que corre y la previa, que es la vuelta atrás. **Nunca `docker image prune -a`:** borraría los runtimes de los bots, que
   no tienen contenedor pero hacen falta en cada batalla.

   ```bash
   sudo docker images --format '{{.Repository}}:{{.Tag}}' | grep ':sha-<commit antiguo>$' | xargs -r -n1 sudo docker rmi
   ```

`release-gate.mjs --invocacion deploy -- <la invocación>` comprueba la invocación de despliegue
(`--no-build` presente, directorio de proyecto productivo) antes de ejecutarla, y
`release-gate.mjs --evidencia despliegue.json` valida que el despliegue responde «qué código, qué
imagen, qué spec, qué runtime».

## RC2: proxy de Docker, red dedicada y firewall

Desplegar una versión que incluya RC2 añade pasos en el **host**, además de recrear servicios. Van
en este orden, con la ejecución real todavía apagada (`DOCKER_PROXY_URL` vacío en
`tournament-worker`):

1. **Runtimes de los bots por digest** (el proxy no permite `pull`):
   `bash scripts/ops/pull-runtime-images.sh` y después `--check-only`, que debe dar
   `RUNTIME_IMAGES_READY=YES` ([installation.md](installation.md#imágenes-de-runtime-de-los-bots)).
2. **Red `bot-control`:** la crea Compose al recrear `bot-build-worker` y `tournament-worker`
   (bridge `s9-botctl0`, `10.89.250.0/24`; [networking.md](networking.md#red-de-control-del-docker-proxy-bot-control)).
3. **Firewall:** `sudo bash infrastructure/firewall/s9-firewall.sh install` y `check` (rc 0). Se
   inserta en caliente; nunca recargar ni hacer flush de nftables ([firewall.md](firewall.md)).
4. **Proxy:** `/etc/s9-ai-arena/docker-proxy.env` con `DOCKER_PROXY_BIND=10.89.250.1` y
   `DOCKER_PROXY_ALLOWED_CLIENTS=10.89.250.0/24`; `install-docker-proxy.sh check-env`, `install` y
   `validate` ([docker-proxy.md](docker-proxy.md#instalación)). Con el entorno de RC1 (bind en
   `docker0`) `install` aborta sin cambiar nada.
5. **Verificación:** `node scripts/ops/network-probe.mjs --project <proyecto> --expect-members
   bot-build-worker,tournament-worker --expect-default-route-blocked` (rc 0).

Encender la ejecución real (fijar `DOCKER_PROXY_URL` en `tournament-worker`) sigue siendo un gate
aparte del operador.

<a id="td-062"></a>
## TD-062: migrar el proxy al artefacto instalado

**Por qué.** La unidad que hay hoy en el host (RC1/RC2) ejecuta `npx tsx` desde el árbol de
despliegue, con `WorkingDirectory` dentro de él, y lee la allowlist de `runtimes/DIGESTS.lock`. Ese
árbol lo puede escribir el usuario de despliegue, y el proxy tiene el grupo `docker`. Resultado: el
usuario de despliegue puede llegar a root ([TD-062](../roadmap/technical-debt.md#td-062)). Tras la
migración, el proxy ejecuta un bundle de root fuera del árbol
([docker-proxy.md](docker-proxy.md#frontera-de-privilegio-td-062)).

**Regla de confianza.** Nada de lo que se ejecuta como root en esta migración sale del árbol de
despliegue (`/opt/s9-ai-arena`). Ese árbol es del usuario de despliegue, y su `install-docker-proxy.sh`
podría estar reescrito. Todo sale de un **clon de root** fijado al SHA revisado, y después, de la
**copia instalada** del preflight (`/usr/local/sbin/s9-docker-proxy-preflight`). El instalador
comprueba su propia procedencia y la de lo que instala: ejecutado desde una copia que no es sólo de
root, se niega con rc 2. Esa comprobación protege del error del operador, no de un atacante que ya
reescribió la copia. Lo que protege del atacante es este procedimiento.

**Precondiciones.**
- `SHA` = el commit fusionado en `main` que contiene TD-062, con la CI de `main` en verde (el push,
  no la de PR).
- `EXPECTED` = el sha256 del bundle que publicó esa CI para ese SHA. Está en el run de `main` →
  job `functional-e2e / container-proxy-e2e`, en el resumen del paso «Veredicto independiente»,
  fila «R11 B1 el bundle construido por root… (sha256)». También está en el artefacto
  `functional-e2e-container-proxy-<intento>`, en `out/proxy-bundle.json`.
  - No sirve el de un run de PR: la CI de PR construye el *merge ref*, otro commit, y el sha no
    coincidiría.
  - El bundle lleva el commit en su cabecera, así que el sha depende de `--commit`.
- La red `bot-control` existe. Si no, el `ExecStartPre` espera y la unidad no arranca.
- Ventana del operador: el proxy se reinicia una vez, durante unos segundos. La ejecución real de
  bots sigue apagada.

Todos los comandos son de root, en una shell con `umask 022`: sin ella, root podría crear ficheros
escribibles por otros, y el preflight los rechazaría con razón. `S=/root/s9-td062/$SHA` es el clon
de confianza.

1. **Clon de root fijado al SHA.** No usar `git` sobre `/opt/s9-ai-arena`: su `.git` es root:root y
   el árbol es de otro usuario («dubious ownership»), y además no es de fiar.

   ```bash
   install -d -m 0700 /root/s9-td062
   git clone -q https://github.com/pjclavero/s9-ai-arena "$S"
   git -C "$S" checkout -q --detach "$SHA"
   test "$(git -C "$S" rev-parse HEAD)" = "$SHA" && echo CLON_OK
   ```

   **PARA** si no imprime `CLON_OK`.

2. **Construir el bundle en el clon y compararlo con la CI.** Se instalan las dependencias del lock
   **sin scripts de instalación**, y se pasa `--commit`: no depende de `git` y da el mismo sha256 que
   la CI.

   ```bash
   cd "$S" && npm ci --ignore-scripts --no-audit --no-fund
   node infrastructure/scripts/build-docker-proxy-bundle.mjs --commit "$SHA"   # imprime "sha256"; no depende del cwd
   test "$(cut -c1-64 dist/s9-docker-proxy/docker-proxy.mjs.sha256)" = "$EXPECTED" && echo SHA_OK
   ```

   **PARA** si no imprime `SHA_OK`. No instales: el bundle no es el que la CI probó.

3. **Estado de partida (sólo lectura, con la copia de root del clon).**

   ```bash
   bash "$S/infrastructure/scripts/install-docker-proxy.sh" preflight; echo rc=$?
   ```

   - `rc=1` (ROJO) con «ExecStart debe ser exactamente…»: es lo esperado con la unidad de RC1/RC2.
     Sigue.
   - `rc=0` (VERDE): **PARA** y averigua por qué antes de tocar nada.
     - Si `systemctl cat s9-docker-proxy` ya muestra `ExecStart=/usr/bin/node --no-addons /usr/local/lib/…`,
       la migración ya está hecha: ve al paso 5.
     - Si muestra `npx tsx` y aun así sale VERDE, el preflight no mide lo que dice: no sigas e
       informa.
   - `rc=2`: el clon no es sólo de root. Repite el paso 1.

4. **Instalar (transaccional).**

   ```bash
   S9PX_EXPECT_SHA256="$EXPECTED" S9PX_MIGRATE_ENV=1 bash "$S/infrastructure/scripts/install-docker-proxy.sh" install
   ```

   Lo que hace, en este orden:
   1. Comprueba su procedencia y la de lo que va a instalar.
   2. Copia el bundle a un temporal de root y exige `sha256 == S9PX_EXPECT_SHA256`. Si no coincide,
      **PARA** sin tocar nada.
   3. **Hace una copia de seguridad** de la unidad, sus drop-ins y el `.env` en
      `/var/lib/s9-docker-proxy/backup/<fecha>-<pid>/` (root 0700). Imprime la ruta: **anótala**.
   4. Instala el bundle, la allowlist (`/etc/s9-docker-proxy/DIGESTS.lock`) y el preflight
      (`/usr/local/sbin/s9-docker-proxy-preflight`).
   5. Sólo entonces, con la copia de root de la allowlist ya en su sitio, cambia en el `.env` **una
      línea**: `DOCKER_PROXY_IMAGE_ALLOWLIST=/etc/s9-docker-proxy/DIGESTS.lock`. Ésa es la razón de
      `S9PX_MIGRATE_ENV=1`.
      - **No hay ventana** en la que un reinicio del proxy viejo lea una allowlist inexistente.
      - El proxy de RC1 ni siquiera lee esa variable.
   6. Pasa `check-env`, escribe la unidad y pasa `preflight --static`. Si sale ROJO, **restaura la
      unidad y el `.env` desde la copia** y sale con 1 sin reiniciar el proxy: no queda un estado a
      medias. El bundle y la allowlist instalados no los usa nadie hasta que la unidad nueva arranca.
   7. `daemon-reload`, reinicia la unidad y pasa el `preflight` completo con la **copia instalada**.

   Sin `S9PX_MIGRATE_ENV=1` y con el `.env` de RC2, aborta antes de escribir la unidad.

5. **Verificar con la copia instalada** (nunca con la del árbol):

   ```bash
   /usr/local/sbin/s9-docker-proxy-preflight validate   # preflight VERDE + escucha + firewall
   journalctl -u s9-docker-proxy -o cat | grep -m1 escuchando   # "artifact":{"kind":"bundle","commit":"<SHA>"} y la allowlist de /etc
   ```

   **Si sale ROJO, vuelve atrás** (abajo) y abre una incidencia con la salida.

6. **Después, y sólo después,** se puede aplicar el chown del árbol de
   [TD-057](../roadmap/technical-debt.md#td-057). A continuación, `/usr/local/sbin/s9-docker-proxy-preflight preflight`
   debe seguir VERDE. Nada de lo que ejecuta el proxy, ni el preflight, vive en el árbol.
7. Borra el clon (`rm -rf /root/s9-td062`). La copia de seguridad se conserva.

**Actualizar la allowlist o el código del proxy** en versiones posteriores: repite los pasos 1, 2,
4 (sin `S9PX_MIGRATE_ENV`) y 5 con el SHA nuevo. Un cambio en `runtimes/DIGESTS.lock` **no** llega
al proxy hasta que se reinstala, y `preflight` avisa si la copia de root y la del árbol difieren. Si cambia
`DIGESTS.lock`, sigue [Cambiar una imagen de runtime](#runtime-digest).

**Vuelta atrás.**

```bash
/usr/local/sbin/s9-docker-proxy-preflight restore /var/lib/s9-docker-proxy/backup/<fecha>-<pid>
```

- Repone exactamente la unidad, los drop-ins y el `.env` anteriores, recarga systemd y reinicia el
  proxy.
- Antes de copiar nada comprueba que la copia de seguridad (el directorio, sus padres y todo su
  contenido) es sólo de root y sin escritura de grupo u otros. Si no lo es, **no restaura nada** y
  sale con error: lo restaurado lo ejecuta systemd como root.
- Si lo restaurado es la unidad de RC1/RC2, **TD-062 vuelve a estar abierta**, y el comando lo avisa.
  Es una medida de emergencia para recuperar el servicio, no un estado admitido: hay que volver a
  migrar en cuanto se corrija la causa.
- El bundle, la allowlist y el preflight instalados se quedan. No molestan a la unidad antigua, y
  el preflight seguirá diciendo ROJO hasta que se migre.

<a id="runtime-digest"></a>
## Cambiar una imagen de runtime de los bots

Cuando una versión cambia `runtimes/DIGESTS.lock`, los servicios nuevos lanzan los bots con el digest nuevo y el proxy
sólo admite los de su copia de la lista. Con las dos cosas desparejadas, ninguna batalla ni validación de ese lenguaje
arranca. Se evita con una **lista de transición** que admite el digest anterior y el nuevo: el proxy vale para los
servicios viejos y los nuevos, y la vuelta atrás no lo toca.

Los bots ya compilados no se recompilan: el artefacto es su código y la imagen se elige al lanzarlo.

**El host necesita Node y npm** para construir el bundle del proxy en el clon de root (paso 3). Es npm del host: no
influye que las imágenes de servicio ya no lo lleven, y el proxy instalado se ejecuta sólo con `/usr/bin/node`.

`SHA` es el commit que se despliega y `ANTERIOR` el que está en uso, los dos completos; `S=/root/s9-td062/$SHA` es el clon
de root y `EXPECTED` el sha256 del bundle que publicó la CI de `main` para `SHA` ([precondiciones](#td-062)): esa CI tiene
que haber terminado. Todo como root con `umask 022`.

Los pasos 1 y 2 y la construcción del bundle no tocan nada en marcha: hazlos **antes** de abrir la ventana.

1. **Clon y lista de transición.** Haz el paso 1 de [TD-062](#td-062) y después:

   ```bash
   L=/root/s9-td062/DIGESTS.transicion.lock
   : "${SHA:?}" "${ANTERIOR:?}" &&   # vacíos, la lista saldría sin el digest anterior y sin avisar
   { git -C "$S" show "$SHA:runtimes/DIGESTS.lock"; git -C "$S" show "$ANTERIOR:runtimes/DIGESTS.lock"; } \
     | grep -E '^(python|node) ' | sort -u >"$L"
   cat "$L"   # una línea por imagen: la que cambia sale dos veces, con dos digests
   ```

2. **Descargar las imágenes** (el proxy no permite `pull`). Las dos órdenes deben acabar en
   `RUNTIME_IMAGES_READY=YES`:

   ```bash
   bash "$S/scripts/ops/pull-runtime-images.sh" --lock "$L"
   bash "$S/scripts/ops/pull-runtime-images.sh" --lock "$L" --check-only
   ```

3. **Reinstalar el proxy con la lista de transición.** Se reinicia y corta lo que esté lanzando, así que antes no debe
   haber batallas ni validaciones en marcha ([shutdown.md](shutdown.md#1-preflight)) y los dos workers deben estar
   parados. Construye el bundle y compáralo con la CI (paso 2 de [TD-062](#td-062)) **antes** de pararlos. Vuelve al
   clon del despliegue y define ahí `$DC` ([Desplegar](#desplegar)): sus rutas son relativas y desde el clon de root
   fallaría. Las órdenes van encadenadas para no reiniciar el proxy si los workers no se han parado:

   ```bash
   cd /opt/s9-ai-arena   # el clon del despliegue
   DC="docker compose -f infrastructure/docker-compose.yml --env-file infrastructure/.env --profile production --profile streaming"
   : "${S:?}" "${L:?}" "${EXPECTED:?}" && test -s "$L" &&   # en otra shell hay que definirlas otra vez
     $DC stop -t 45 tournament-worker bot-build-worker &&
     S9PX_LOCK_SRC="$L" S9PX_EXPECT_SHA256="$EXPECTED" bash "$S/infrastructure/scripts/install-docker-proxy.sh" install &&
     /usr/local/sbin/s9-docker-proxy-preflight validate; echo rc=$?     # 0
   ```

   `validate` avisa de que la lista instalada no es la del árbol: es lo esperado durante la transición.

   **Si no da 0,** no recrees los servicios:
   - Si el instalador aborta antes de reiniciar la unidad, sigue en marcha el proxy anterior: arranca los dos workers.
   - Si la reinició, ejecuta `s9-docker-proxy-preflight validate` por separado. Con 0, el proxy vale para los workers
     anteriores y los nuevos. Con otro valor, reinstala bundle y lista desde un clon de root en `ANTERIOR`, con el
     `EXPECTED` de ese commit, y arranca los workers.

4. **Recrear los servicios** ([Desplegar](#desplegar)), incluidos los dos workers, y
   **probar** con un bot del lenguaje que cambia: una validación y una batalla.

5. **Terminar la transición** cuando ya no se vaya a volver atrás: repite el paso 3 sin `S9PX_LOCK_SRC` y vuelve a
   arrancar los dos workers. Hasta entonces no borres la imagen de runtime anterior.

**Vuelta atrás durante la transición:** vuelve a las imágenes de servicio anteriores. El proxy no se toca, porque sigue
admitiendo el digest anterior.

**Vuelta atrás sin lista de transición** (o ya terminada): **antes** de volver a las imágenes viejas, para los dos
workers y reinstala bundle y lista desde un clon de root en `ANTERIOR`, con el `EXPECTED` de ese commit. `restore` no
sirve para esto: repone la unidad y el `.env`, no el bundle ni la lista.

## Override de versión por servicio

`<SERVICIO>_TAG` en `infrastructure/.env` ancla un servicio a otra etiqueta sin mover los demás
(patrón `${<SERVICIO>_TAG:-${TAG}}`). Reglas:

- Sólo es reproducible si vive en `.env`: pasado en la línea de comandos desaparece y el siguiente
  `up` global revierte el servicio a `TAG` sin avisar.
- `bot-manager` y `bot-build-worker` comparten `BOT_MANAGER_TAG` (son la misma imagen).
- Los overrides activos deben estar declarados en `infrastructure/deploy-contract.json`
  (`overrides_de_version.activos`). El gate genera el comando exacto y comprueba que sólo cambia
  la imagen declarada:

  ```bash
  node infrastructure/scripts/tag-override-gate.mjs --gate         # rc=0 sólo si cambia 1 imagen y nada más
  node infrastructure/scripts/tag-override-gate.mjs --invocacion   # imprime el `up -d --no-build --no-deps …`
  ```

  El contrato renderiza las aplicaciones con el perfil `development` (los mismos 10 servicios que
  `production` **sin** `backup`, que se gestiona aparte); el comando generado es equivalente a
  usar `$DC` (los dos perfiles) con la lista explícita de servicios, que no incluye el `streamer`.

## Alinear todas las imágenes con un mismo `BUILD_COMMIT`

Objetivo pendiente para salir del estado mezclado ([TD-006](../roadmap/technical-debt.md#td-006)):

1. Elegir un commit de `main` con CI completa (todas las conclusiones `success`).
2. Comprobar que las 10 imágenes `sha-<commit>` existen y pasan `verify-image-provenance.mjs`.
3. En `.env`: `TAG=sha-<commit>`, **quitar** los `<SERVICIO>_TAG` (o declararlos), `BACKUP_TAG=sha-<commit>`
   en su propia ventana. Valida el resultado con `node infrastructure/scripts/check-env.mjs --file infrastructure/.env` (rc 0).
4. Desplegar los servicios de aplicación por grupos y en este orden, salvo que las notas de la versión indiquen otro orden
   (`replay-service`, `arena-engine`, `bot-manager bot-build-worker`, `tournament-worker`, `api web`), con
   `--no-deps` y verificando cada grupo. `gateway`, **el último y solo**: si
   en la misma orden falla la parada de otro servicio, el relevo queda a medias y la web deja de responder.
5. `backup` al final, en ventana propia, tras una copia correcta con la versión anterior.
6. `postgres` y `queue` **no** cambian.

## PostgreSQL y Redis

- `postgres` está fijado por digest (`postgres:16.14-alpine@sha256:57c7…`). **No se recrea** en una
  actualización: sólo con autorización explícita, ventana de mantenimiento y copia verificada
  previa. Un cambio de versión mayor de PostgreSQL exige `pg_dump`/`pg_restore`
  ([restore.md](restore.md)), no un cambio de imagen.
- `queue` (Redis) es efímero: la autoridad del trabajo es PostgreSQL. Se recrea vacío en su propia
  ventana si hace falta.

> **DANGER** — recrear `postgres`
>
> **PRECONDITION:** autorización del operador, ventana, preflight `rc=0`, copia verificada del día.
>
> **EFFECT:** reinicia la base de datos; corta todas las conexiones; si la spec cambió, recrea el
> contenedor (los datos siguen en `infrastructure_postgres_data`).
>
> **ROLLBACK:** volver a la spec anterior y `up -d --no-build --no-deps postgres`; si los datos se
> dañaron, [restore.md](restore.md).

## Un solo compose canónico

Todos los contenedores del proyecto deben declarar el mismo `com.docker.compose.project.config_files`
(ver `docker compose ls`). Si hay dos orígenes, el siguiente despliegue debe hacerse desde el clon
productivo para **todos** los servicios afectados, con el procedimiento anterior, y retirar el
árbol de build ajeno ([TD-027](../roadmap/technical-debt.md#td-027)).

## Migraciones

La API no migra al arrancar. Las migraciones de una versión nueva se aplican **ANTES de recrear la
API**, con un contenedor **efímero** de la imagen nueva, mientras la API anterior sigue sirviendo (con
el `TAG` nuevo ya en `.env` y la imagen ya descargada, paso 3 de [Desplegar](#desplegar)):

```bash
# Copia previa hecha (pg_dump -Fc, backup.md) y sin batallas ni trabajos en vuelo.
$DC run --rm --no-deps db-setup     # también deja al día los roles y permisos de cada servicio
# rc 0 y «Migraciones aplicadas.»; comprobar después, por NOMBRE:
#   SELECT name FROM knex_migrations ORDER BY name;
# Sólo entonces: $DC up -d --no-build --no-deps api …
```

**Por qué antes y no con `exec` después (R-08).** Con `exec` hay que arrancar primero la API nueva,
que corre unos minutos sobre el esquema anterior: en el salto a 0.5.0 (022 → 035), el login lee
`users.status` y el asistente `install_state`, que todavía no existen. Al revés el riesgo es menor:
el código anterior no conoce las tablas nuevas y las columnas nuevas llevan `DEFAULT`. Aun así, que
el código anterior tolere el esquema nuevo hay que **validarlo en el LAB** en cada salto, porque es
la vía rápida de vuelta atrás. `exec` sobre la API ya desplegada sólo vale cuando la versión nueva no
trae migraciones o cuando no hay API corriendo (restauración, [restore.md](restore.md)).

**Comprobar por nombre, no por `id`.** `knex_migrations` se compara con la lista esperada ordenada por
`name`. Tras un `rollback:name` seguido de `migrate`, la migración revertida vuelve con un `id` nuevo
(al final), así que una comprobación `ORDER BY id` daría un falso fallo aunque el esquema sea correcto.

Hazlo con copia previa. `rollback:1` revierte exactamente una migración: la última DE LA LISTA
entre las aplicadas, que no tiene por qué ser la última aplicada (ver «Orden 017/018» en «Vuelta
atrás»). Para revertir una migración concreta, usa `rollback:name <NNN_tema>`, que la revierte esté
donde esté. Sólo admite una **lista cerrada** (`NAMED_ROLLBACK_ALLOWED` en
`apps/api/src/db/migrations.ts`): `016_battle_rules`, `017_streaming_admin`, `018_battle_reverted`,
`019_visibility_broadcast`, `020_streaming_ingests`, `021_runtime_settings`, `022_entries_team`,
`024_replay_artifacts`, `026_tournament_invitations`, `027_web_setup_recovery_kit`, `028_replay_janitor`,
`029_battle_admin_cancel`, `030_replay_admin_actions`, `031_backup_admin`, `033_service_heartbeats`,
`034_moderation_content`, `035_maintenance_reset`, `036_build_worker_heartbeat`, `037_pending_accounts`, `038_team_invitations`, `039_seasons`, `040_rule_templates`, `041_scoped_ratings`, `042_lineups`, `043_deployment`, `044_bot_memory`, `045_champion_review`, `046_trial_catalog` y `047_tournament_limits`, las que sólo crean o quitan sus propias tablas o
columnas; la 036 sólo cambia el CHECK de `service_heartbeats`, la 047 sólo pone un CHECK y un disparador en `tournaments` y otro disparador en `battles`, y la 019 además
reescribe la función compartida `s9_bot_version_guard` (ver su vuelta atrás). La **023 y la 025 no
están**: la 025 reescribe las guardas de la 023 y quita una de sus columnas, así que las dos se
revierten sólo en orden, con `rollback:1` (047 → 046 → 045 → 044 → 043 → … → 023, sin la 032, que no existe). Cualquier otra, `001_identity`
incluida, se rechaza sin tocar la BD (#241, R4-2). `rollback:all` destruye el esquema
([first-run.md](first-run.md#comandos-prohibidos-en-producción)).

**Dependencias de la vuelta atrás por nombre (R-09).** Una migración de la lista **no** se revierte
por nombre mientras siga aplicada una posterior que modifica sus tablas: su `down` (`DROP TABLE`) se
llevaría lo que añadió la posterior y `knex_migrations` la seguiría dando por aplicada, así que al
volver a migrar la tabla renacería sin esa columna y nada lo avisaría. `rollback:name` lo rechaza sin
tocar la BD y dice qué revertir antes. Hoy hay cuatro casos (`NAMED_ROLLBACK_DEPENDENTS` en
`apps/api/src/db/migrations.ts`; `named-rollback-dependents.test.ts` lo recalcula desde el SQL y
falla si una migración nueva toca una tabla de otra de la lista sin declararlo):

| Para revertir por nombre | Antes hay que revertir | Por qué |
|---|---|---|
| `024_replay_artifacts` | `030_replay_admin_actions` y `028_replay_janitor` | la 028 añade `replay_artifacts.trash_moved_at` y protege los oficiales; la 030 añade las peticiones de restaurar y purgar y sus CHECK |
| `031_backup_admin` | `035_maintenance_reset` | la 035 añade `maintenance_state.expires_at` y reescribe el CHECK de `admin_operations.kind` |
| `033_service_heartbeats` | `036_build_worker_heartbeat` | la 036 amplía el CHECK de `service_heartbeats` |
| `017_streaming_admin` | `020_streaming_ingests` | la 020 añade `streaming_credentials.sealed_backup` |

El orden es siempre de la más nueva a la más antigua (`rollback:name 030_replay_admin_actions`,
`rollback:name 028_replay_janitor` y después `rollback:name 024_replay_artifacts`). Para deshacer un despliegue entero con datos nuevos, la vía
recomendada no son los `down` sino restaurar la copia previa ([restore.md](restore.md)).

## Actualizar una instalación 0.4.x a 0.5.0

Resumen de lo que cambia al pasar de una instalación con las migraciones hasta la 022 (0.4.x, motor
0.5.0) a V1 0.5.0. El procedimiento es el de [Desplegar](#desplegar) con estas particularidades:

1. **Antes de tocar nada:** sin batallas, builds ni trabajos en vuelo; `tournament-worker` y
   `bot-build-worker` parados; sin emisión de streaming; copia manual del backup **verificada** y un
   `pg_dump -Fc` aparte validado en un PostgreSQL aislado ([backup.md](backup.md)). Si el host es una
   VM, un snapshot de la VM es una vía de recuperación más, nunca la única.
2. **Replays antiguos.** 0.5.0 graba en S9R/1 y el backup sólo copia los replays inventariados en
   `replay_artifacts`: los ficheros del formato anterior **dejan de copiarse** y la web los muestra
   «sin replay», aunque siguen en el volumen (nada los borra; el janitor nace apagado). Haz antes una
   copia con un `RESTIC_HOSTNAME` propio (p. ej. `-e RESTIC_HOSTNAME=<instalación>-pre-050`), que
   la retención no poda porque agrupa por host. **Ojo:** el backup de 0.4.x sólo incluye los replays de
   los últimos `REPLAY_RETENTION_DAYS` días (180 por defecto) además de los oficiales; los más antiguos
   no entran. Si quieres conservarlos todos, haz además una copia de **todo** el volumen
   `arena_replays` fuera del host (p. ej. un `tar` del volumen con el worker parado) o repite esa copia
   con `-e REPLAY_RETENTION_DAYS=<días que cubran el más antiguo>`.
3. **`setup_token.txt` nuevo.** El compose de 0.5.0 declara el secreto `setup_token` y **Compose no
   arranca la API sin el fichero**. Genéralo con `init-secrets.sh` (sólo crea lo que falta) y deja el
   fichero con dueño `1000:1000` y modo `0400`
   ([installation.md](installation.md#ejecutarlo-como-el-usuario-de-despliegue-dueño-de-secrets)).
   Como ya hay administrador, la migración 027 marca la instalación como completada y el asistente
   `#/setup` queda **cerrado**: el token no abre nada.
4. **`.env`:** `TAG` y `BACKUP_TAG` a la misma `sha-<commit>`; `check-env.mjs` rc 0. La concurrencia
   del worker pasa a valer **1** por defecto: si tu `.env` fija otro valor, manda el `.env` hasta que
   se guarde uno desde la web (Ajustes → «Servicio de batallas»). Lo validado es 1 y, con el
   presupuesto de bots de V1, la web sólo admite 1: deja `TOURNAMENT_WORKER_CONCURRENCY=1`.
5. **Cambios del compose** (sólo se aplican al recrear): la `api` deja de montar
   `arena_engine_internal_secret`, monta `setup_token` y recibe `REPLAYS_DIR` (mide el espacio del
   volumen de replays, que ya montaba en sólo lectura) y la concurrencia del worker
   (`TOURNAMENT_WORKER_CONCURRENCY` y `TOURNAMENT_WORKER_CONCURRENCY_MAX`);
   `S9_CTF_PRACTICE_ENABLED` sin valor deja bloqueadas las batallas CTF (se cambia en Administración → Ajustes). El
   `tournament-worker` recibe `NODE_OPTIONS=--max-old-space-size=640`,
   `TOURNAMENT_WORKER_CONCURRENCY_MAX`, `S9_METRICS_ENABLED` (vacío = sin métricas) y
   `WORKER_METRICS_PORT=8086`, y su concurrencia por defecto pasa a 1. El `streamer` pasa a
   `cpus: 3.0` con `cpu_shares: 128` y `oom_score_adj: 500` ([streaming.md](streaming.md)). El
   `backup` recibe `RESTIC_CHECK_SUBSET_PARTS` (por defecto 7, [backup.md](backup.md)), lanza además
   el **ejecutor de órdenes de la web** (Administración → Backups), monta los
   volúmenes de datos en escritura bajo `/restore-target/` sólo para la restauración desde la web (copia
   aditiva, nunca borra) y usa un volumen nuevo, `backup_admin_work`, que Compose crea solo. `postgres`
   y `queue` no cambian: si `config --hash` dice lo contrario, **STOP**.
6. **Migraciones 023-035** antes de recrear la API ([Migraciones](#migraciones)); comprobación por
   nombre: 34 filas, ninguna `032_*`.
7. **Arranque:** primero los servicios sin cola, después `tournament-worker` y `bot-build-worker`, y el
   `streamer` el último. Verificar `/api/v1/healthz`, `/version`, `/api/v1/setup/status` = `{"open":false}`
   y, en la web, «Estado del sistema» (latido del worker, ejecutor de copias, janitor apagado).
8. **Después:** activar la 2FA del administrador y generar su kit de recuperación; una copia desde
   Administración → Backups con su verificación y un ensayo de restauración (no restaura nada).

**Volver al código anterior no revierte las migraciones.** El código 0.4.x funciona sobre el esquema
035: se validó en laboratorio sobre una copia de una instalación real (login, batalla de práctica y
el worker anterior procesando una batalla, sin errores de esquema). Así que la vuelta atrás rápida
es volver a las etiquetas anteriores con el esquema nuevo. Límites: el código anterior no lee los
replays S9R/1 grabados después (se ven «sin replay» hasta volver a 0.5.0; los ficheros quedan) y no
conoce el modo mantenimiento (sal de él antes). Si el problema está en los **datos**, la vía es
restaurar el `pg_dump` previo **con** el código anterior; los `down` de las migraciones no son una vía
de recuperación de datos.

<a id="cierre-de-v1"></a>
## Cierre de V1: procedimiento único

Lleva una instalación en `94852bb9` (migraciones hasta la 037, motor 0.5.0) a la versión que cierra V1: #388, #389, #391,
#392, #393, #394, #395, #396, #397, #398 y #399. **Llegan juntos en el mismo árbol y se despliegan de una vez, en este orden.**
Las secciones y notas de cada PR explican el porqué; si alguna da otro orden, manda éste. `$DC` es el de [Desplegar](#desplegar).

1. **Consulta previa.** Con la versión anterior en marcha, la consulta de sólo lectura de «Tamaño de los torneos», en
   [Vuelta atrás](#vuelta-atrás): los torneos que devuelva no podrán jugarse; decide qué hacer con ellos antes de seguir.
   Adelanta también lo que no toca nada en marcha: los pasos 1 y 2 de [Cambiar una imagen de runtime](#runtime-digest) y
   la construcción del bundle, con `ANTERIOR` en el SHA completo de `94852bb9`. Necesitan la CI de `main` terminada.
   Después vuelve al clon del despliegue y define ahí `$DC`: todo lo que sigue usa rutas relativas.
2. **Sin batallas, builds ni emisión.** Activa el **modo mantenimiento** en Administración → Mantenimiento, con duración
   de sobra, espera a que termine lo que esté en curso y comprueba con `sudo bash infrastructure/scripts/preflight-apagado.sh`
   (rc 0).
3. **Copia** y su verificación ([backup.md](backup.md#copia-manual)): `sudo $DC exec backup /usr/local/bin/backup.sh`. Es
   la que sirve para volver atrás con los datos.
4. **Árbol, etiquetas y secretos.** Apunta `TAG`, `BACKUP_TAG` y todos los `<SERVICIO>_TAG` actuales (también
   `MAP_SERVICE_TAG`): son la vuelta atrás. Pasa el clon a la versión nueva y pon en `.env` `TAG` y `BACKUP_TAG` a la
   misma `sha-<commit>`, sin ningún `<SERVICIO>_TAG`. Las tres órdenes sin `sudo` las ejecuta el dueño de
   `infrastructure/secrets`:

   ```bash
   node infrastructure/scripts/check-env.mjs --file infrastructure/.env; echo rc=$?     # 0
   bash infrastructure/scripts/init-secrets.sh; echo rc=$?     # 0; crea cinco secretos y no toca los que ya existen
   # Sólo si avisa de que no pudo dar los ficheros al uid 1000:
   sudo chown -h 1000:1000 infrastructure/secrets/{spectate_ticket_secret,db_api_password,db_worker_password,db_builder_password,db_replay_password}.txt
   sudo chmod 0640 infrastructure/.env
   node infrastructure/scripts/check-secrets.mjs; echo rc=$?     # 0; con otro valor, parar aquí
   ```

5. **Imágenes.** Descárgalas todas antes de recrear nada:

   ```bash
   sudo $DC pull api web tournament-worker bot-build-worker bot-manager arena-engine replay-service backup streamer gateway
   ```

6. **`backup`, el primero:** con la imagen anterior, restaurar desde la web borraría los permisos de los roles. Trae además
   el tamaño de las copias que no lo llevaban (#398): puede tardar unos minutos en constar en todas.

   ```bash
   sudo $DC up -d --no-build --no-deps backup
   ```

   Cuando esté `healthy`, haz otra copia como en el paso 3. La imagen trae un OpenSSH más nuevo: si no se entiende con tu
   servidor SFTP, se ve ahora, con todo lo demás sin tocar. Si falla, vuelve a poner el `BACKUP_TAG` anterior, repite la orden y para aquí.

7. **Migraciones, roles y permisos**, desde un contenedor efímero. Aplica la 038 (la 039 no existe: los roles no son una
   migración), crea los cuatro roles y da los permisos. Se puede repetir:

   ```bash
   sudo $DC run --rm --no-deps db-setup; echo rc=$?     # 0
   sudo $DC run --rm --no-deps db-setup npx tsx apps/api/src/db/cli.ts roles:check; echo rc=$?     # 0, «Permisos conformes.»
   ```

   Con otro rc, **parar aquí**: los servicios anteriores siguen en marcha, entran como `arena` y toleran la 038.
8. **Runtime de Node y proxy de Docker** (#397): paso 3 de [Cambiar una imagen de runtime](#runtime-digest), con la
   **lista de transición**. Deja parados `tournament-worker` y `bot-build-worker` hasta los pasos 9 y 10. Si no da 0, sigue
   lo que dice allí y **no pases al paso 9**. Terminar la transición (su paso 5) se hace otro día.
9. **API, web y worker, en una sola orden.** La API y el worker comparten el secreto nuevo; la API anterior no verifica
   replays de 0.6.0; y la web anterior no sabe invitar a un equipo:

   ```bash
   sudo $DC up -d --no-build --no-deps api web tournament-worker
   ```

10. **El resto de servicios propios**, cuando los tres anteriores estén `healthy`. `arena-engine` y `replay-service` llevan
    el motor 0.6.0; `bot-manager` es la misma imagen que `bot-build-worker`:

    ```bash
    sudo $DC up -d --no-build --no-deps bot-build-worker bot-manager
    sudo $DC up -d --no-build --no-deps arena-engine replay-service
    sudo $DC up -d --no-build --no-deps streamer     # sólo si está desplegado
    ```

11. **Quitar el contenedor de `map-service`**, que queda huérfano: pasos 2 a 4 de
    [Retirada de `map-service`](#retirada-de-map-service). Nunca con `--remove-orphans`.
12. **`gateway`, el último y solo.** Su configuración, que cambia en #393, se monta desde el árbol:

    ```bash
    sudo $DC up -d --no-build --no-deps gateway
    ```

13. **Copia nueva**, como en el paso 3: «Restaurar en vivo» sólo admite copias del mismo esquema.
14. **Comprobaciones.** Sal del modo mantenimiento y mira:
    - `sudo $DC ps`: 12 servicios (11 de `production` y `streamer`), todos `healthy`, y `/version` con el commit nuevo;
      `sudo node infrastructure/scripts/check-running-image-id.mjs` da rc 0;
    - `bash infrastructure/scripts/smoke.sh <url>` en rc 0; si da `000` porque el servidor no resuelve su propio nombre
      público, usa la dirección local del gateway;
    - un build, una batalla de práctica vista en directo y su replay; un mapa generado y publicado; una invitación a un
      equipo;
    - Administración → Backups: el servicio de copias da señal y las copias enseñan su tamaño;
    - `team_standings_backfill` en el registro del `tournament-worker`;
    - `roles:check` otra vez en rc 0 y ninguna línea `permission denied` en `sudo $DC logs postgres`;
    - `sudo node scripts/ops/network-probe.mjs --project infrastructure --expect-members bot-build-worker,tournament-worker`
      en rc 0.

**Vuelta atrás, con el mismo conjunto.** No se vuelve atrás servicio a servicio: los secretos, los roles y el motor van
juntos.

1. Modo mantenimiento, nada en curso (paso 2) y, si los servicios responden, una copia.
2. Árbol anterior y, en `.env`, las etiquetas apuntadas en el paso 4. `MAP_SERVICE_TAG` sólo si ya estaba: sin ella,
   `map-service` usa `TAG`.
3. Recrear, en este orden:

   ```bash
   sudo $DC up -d --no-build --no-deps api web tournament-worker
   sudo $DC up -d --no-build --no-deps bot-build-worker bot-manager
   sudo $DC up -d --no-build --no-deps arena-engine replay-service map-service
   sudo $DC up -d --no-build --no-deps streamer     # sólo si está desplegado
   sudo $DC up -d --no-build --no-deps backup
   sudo $DC up -d --no-build --no-deps gateway
   ```

4. Salir del mantenimiento y comprobar una batalla y una copia.

Todos vuelven a entrar como `arena`, que no ha cambiado. **No hace falta deshacer nada más:** la 038, los roles, los
secretos nuevos, la carpeta en 0700 y el `.env` en 0640 valen con la versión anterior. Lo que se pierde está en las notas de
cada PR: los replays de 0.6.0 no se verifican, las invitaciones quedan sin efecto, no hay límite de torneos y el reset
previo a V1 se niega mientras siga la 038. Si lo dañado son los **datos**, restaura la copia del paso 3 con la versión
anterior ([restore.md](restore.md)). El proxy
**no se toca** mientras tenga la lista de transición: admite el runtime anterior y el nuevo.

<a id="seguridad-previa-a-terceros"></a>
## Seguridad previa a terceros

> **En el cierre de V1 manda el [procedimiento único](#cierre-de-v1).** Lo de aquí explica esta parte.

Se aplica una vez, al pasar a la primera versión que incluye el PR #389
([TD-043](../roadmap/technical-debt.md#td-043), [TD-060](../roadmap/technical-debt.md#td-060),
[TD-033](../roadmap/technical-debt.md#td-033) capa 1). Sin migraciones. **Trae un secreto nuevo:** sin él, la API y el
`tournament-worker` no arrancan.

**Antes de recrear nada**, con el árbol ya en la versión nueva y los servicios anteriores en marcha:

Los pasos 2 a 4 los ejecuta el **dueño de `infrastructure/secrets`** (`stat -c %U infrastructure/secrets`), sin `sudo`:
como root, `init-secrets.sh` se niega a escribir en una carpeta ajena. Las órdenes con `sudo` y las de Compose van como
root.

1. Sin batallas ni builds en curso ([shutdown.md](shutdown.md#1-preflight)).
2. Crear el secreto y cerrar la carpeta. No toca los secretos que ya existen:

   ```bash
   bash infrastructure/scripts/init-secrets.sh; echo rc=$?
   ```

   Esperado: `generado:  spectate_ticket_secret.txt`, `cerrado: … a 0700` y rc 0. Si avisa de que no pudo dar el
   fichero al uid 1000 (sin privilegios es lo normal), sólo sobre ese fichero:

   ```bash
   sudo chown -h 1000:1000 infrastructure/secrets/spectate_ticket_secret.txt
   sudo stat -c '%F %h %u:%g %a' infrastructure/secrets/spectate_ticket_secret.txt   # regular, 1 enlace, 1000:1000 400
   ```

3. `chmod 0640 infrastructure/.env` (o 0600). Si el `.env` es de otro usuario, con `sudo`.
4. `node infrastructure/scripts/check-secrets.mjs`: **rc 0**. Sólo necesita Node: funciona en un servidor sin
   `node_modules`. Con rc 1 (falta un fichero) o rc 2 (no se pudo mirar), **parar aquí**: todavía no ha cambiado nada en
   marcha.

**Recrear**, como root, con `$DC` de [Desplegar](#desplegar) y en este orden:

```bash
sudo $DC up -d --no-build --no-deps api tournament-worker     # juntos: comparten el secreto nuevo
sudo $DC up -d --no-build --no-deps bot-build-worker
sudo $DC up -d --no-build --no-deps arena-engine
```

El resto de servicios no cambia de configuración: sólo se recrea si cambia su etiqueta. Quien esté viendo una batalla
en directo tiene que volver a abrirla. Las sesiones no se cierran.

**Verificar:** los cuatro servicios `healthy`; una batalla de práctica se ve en directo y termina; un build pasa;
`network-probe.mjs` con `--expect-members bot-build-worker,tournament-worker` da rc 0; y `readiness` da por
verificada `security.host_permissions`.

**Vuelta atrás:** volver al árbol y a las etiquetas anteriores y recrear esos mismos cuatro servicios en el mismo orden.
El compose anterior no usa el secreto nuevo, así que el fichero puede quedarse: no lo borres, servirá al volver a subir.
La carpeta en 0700 y el `.env` en 0640 también valen con la versión anterior.

<a id="un-rol-de-base-de-datos-por-servicio"></a>
## Un rol de base de datos por servicio

> **En el cierre de V1 manda el [procedimiento único](#cierre-de-v1).** Lo de aquí explica esta parte.

Se aplica una vez, al pasar a la primera versión que lo incluye ([TD-033](../roadmap/technical-debt.md#td-033), capa 2,
[ADR-033](../adr/ADR-033-un-rol-de-postgresql-por-servicio.md)). Va **después** de
[Seguridad previa a terceros](#seguridad-previa-a-terceros), o en la misma ventana. **Trae cuatro secretos nuevos.** Sin
SQL manual y sin parar nada hasta recrear: los servicios anteriores siguen entrando como `arena`.

1. Copia verificada ([backup.md](backup.md#copia-manual)) y sin batallas ni builds en curso.
2. Con el árbol ya en la versión nueva, el dueño de `infrastructure/secrets` crea los secretos y comprueba que están todos:

   ```bash
   bash infrastructure/scripts/init-secrets.sh; echo rc=$?
   sudo chown -h 1000:1000 infrastructure/secrets/db_{api,worker,builder,replay}_password.txt   # sólo si avisa de que no pudo
   node infrastructure/scripts/check-secrets.mjs; echo rc=$?     # tiene que dar 0
   ```

3. Con `TAG` y `BACKUP_TAG` nuevos y las imágenes descargadas, como root:

   ```bash
   sudo $DC run --rm --no-deps db-setup; echo rc=$?     # migra, crea los roles y da los permisos; se puede repetir
   sudo $DC run --rm --no-deps db-setup npx tsx apps/api/src/db/cli.ts roles:check; echo rc=$?   # «Permisos conformes.»
   ```

   Con otro rc que no sea 0, **parar aquí**: lo que está en marcha no ha cambiado de usuario.
4. Recrear, en este orden:

   ```bash
   sudo $DC up -d --no-build --no-deps backup     # el primero: con la imagen anterior, restaurar desde la web borraría los permisos
   sudo $DC up -d --no-build --no-deps api tournament-worker
   sudo $DC up -d --no-build --no-deps bot-build-worker replay-service
   ```

**Verificar:** los servicios `healthy`; un build, una batalla vista en directo y su replay; una copia manual; y ninguna
línea `permission denied` en `$DC logs postgres`. Un servicio recreado sin el paso 3 no arranca a medias: termina y dice
que hay que ejecutar `db-setup`.

**Vuelta atrás:** árbol y etiquetas anteriores, y recrear los mismos servicios. Vuelven a entrar como `arena`, que no ha
cambiado; los roles y los secretos nuevos pueden quedarse. Para retirarlos, **antes** de cambiar de árbol y con esos
servicios parados: `sudo $DC run --rm --no-deps db-setup npx tsx apps/api/src/db/cli.ts roles:drop`.

**Cambiar la contraseña de un rol:** escribir el fichero nuevo, repetir el paso 3 y recrear ese servicio.

**Con una base externa** (`DATABASE_URL`), los servicios comparten usuario mientras no se dé a cada uno su dirección
(`API_DATABASE_URL` y las demás de [configuration.md](configuration.md)). Crear los roles con `db-setup` exige que
`ADMIN_DATABASE_URL` sea un **superusuario**: lee y bloquea `pg_authid`. Si el proveedor no lo da, no hay separación.

<a id="retirada-de-map-service"></a>
## Retirada de `map-service`

> **En el cierre de V1 manda el [procedimiento único](#cierre-de-v1).** Lo de aquí explica esta parte.

Se aplica una vez, al pasar a la primera versión sin ese servicio ([ADR-034](../adr/ADR-034-map-service-biblioteca.md)).
Sin migraciones ni secretos nuevos y sin parada: nadie lo usa. El compose nuevo ya no lo declara, pero `up -d` **no**
quita el contenedor antiguo, que seguiría en marcha.

1. Desplegar la versión nueva como siempre ([Desplegar](#desplegar)), con `api` y `web` incluidas: la API anterior
   seguiría preguntando la versión a `map-service` y la enseñaría como no comprobable.
2. Quitar el contenedor, elegido por sus etiquetas. No uses `--remove-orphans`:

   ```bash
   ID=$(sudo docker ps -aq --filter label=com.docker.compose.project=infrastructure \
     --filter label=com.docker.compose.service=map-service)
   echo "$ID"                                       # una sola línea; vacío = ya no está
   [ -n "$ID" ] && sudo docker stop -t 30 "$ID" && sudo docker rm "$ID"   # sin -v
   ```

3. Apuntar el valor de `MAP_SERVICE_TAG` en `infrastructure/.env`: es la etiqueta para volver atrás. Si no está, vale la
   de `TAG` de la versión anterior. Después, borrar `MAP_SERVICE_TAG` y `MAP_SERVICE_ENTRY`, si están. No es urgente:
   Compose las ignora.
4. **No** borres los volúmenes `infrastructure_arena_maps` e `infrastructure_arena_assets`: los monta `backup`. La imagen
   antigua, cuando des por buena la versión.

**Verificar:** `$DC ps` da 12 servicios (11 de `production` y `streamer`); la orden del paso 2 que busca el contenedor no
devuelve nada; y en la web se genera, guarda y publica un mapa.

**Vuelta atrás:** con el árbol anterior y `MAP_SERVICE_TAG=<etiqueta anterior>` en `.env`:

```bash
sudo $DC up -d --no-build --no-deps map-service
```

No hay datos que recuperar: el servicio no guardaba nada.

## Vuelta atrás

- **Servicio de aplicación:** volver a la etiqueta anterior en `.env` y repetir el despliegue de ese
  servicio. Por eso nunca se sobrescriben etiquetas en el host.
- **Datos:** sólo restauración desde restic ([restore.md](restore.md)). **No hay snapshots de VM**
  en la instalación de referencia: cualquier `qm rollback` de documentos anteriores apunta a
  snapshots que ya no existen ([TD-007](../roadmap/technical-debt.md#td-007)).
- **Reglas de batalla y motor 0.4.0 (ADR-021/022, migración 016):**
  - **Antes de desplegar:** que no haya batallas `running` (un checkpoint 0.3.0 no se reanuda con
    0.4.0). Copia de seguridad (`pg_dump -Fc`, `backup.md`) inmediatamente antes de migrar.
  - **Migración 016** (`016_battle_rules`, detrás de `015_bot_retired`) sólo añade `battles.rules` y `tournaments.rules` (jsonb, nullable); no toca
    filas existentes. Probada en `apps/api/src/db/migration-016.test.ts` (upgrade con datos previos,
    rollback, backup/restore lógico) y en un simulacro con `pg_dump -Fc`/`pg_restore` reales sobre
    `postgres:16-alpine` (informe del EQUIPO 2, 2026-11-02).
  - **Tras desplegar:** los replays 0.3.0 se verifican con 0.4.0 (`verifiedWith: "0.4.0"`); los 0.2.0
    y anteriores siguen dando `engine_version_mismatch`.
  - **Vuelta atrás a ≤ RC5.5:** restaurar la copia previa, o bien, ANTES de cambiar de versión, vaciar
    las batallas pendientes con copia de reglas (el worker anterior ignora `battles.rules` y las
    jugaría con otras reglas) y no dejar torneos con copia a medio jugar:

  ```sql
  -- Antes de la vuelta atrás, con copia hecha. Revisa los recuentos antes de ejecutar.
  SELECT status, count(*) FROM battles WHERE rules IS NOT NULL AND status IN ('scheduled','running') GROUP BY status;
  SELECT count(*) FROM tournaments WHERE rules IS NOT NULL AND state NOT IN ('finished','cancelled');
  UPDATE battles SET status = 'failed', failure_kind = 'infrastructure', finished_at = now()
   WHERE status = 'scheduled' AND rules IS NOT NULL;
  ```

  Las batallas `running` con copia deben terminar (o marcarse `failed` igual) antes de parar el
  worker nuevo. Un motor 0.3.0 dará `engine_version_mismatch` («otra versión», no «manipulado») a los
  replays 0.4.0. Revertir la 016 (`rollback:name 016_battle_rules`; ya no es la última) borra las
  copias de reglas (no resultados ni replays).

- **Motor 0.5.0 (OLA 2, ADR-024, sin migración):**
  - **Antes de desplegar:** que no haya batallas `running`, porque un checkpoint no se reanuda entre versiones. Decidir qué se hace con los replays `formatVersion: 1` de producción (archivar o borrar): el motor 0.5.0 no los lee y dan `format_version_mismatch`, que no es «manipulado».
  - **Tras desplegar:** las batallas nuevas graban `engine: "0.5.0"`. Las copias de reglas que ya existían conservan `engineVersion: "0.4.0"`: es sólo un metadato, y se juegan con 0.5.0 y `rearmPolicy` `self` si no la declaran.
  - **Vuelta atrás:** el motor anterior no re-simula los replays 0.5.0. Antes, vaciar las batallas `scheduled` con copia de reglas (procedimiento de 0.4.0, arriba).

- **Motor 0.6.0 y clasificación por equipos (ADR-036, sin migración ni variables nuevas):**
  - **En el cierre de V1 manda el [procedimiento único](#cierre-de-v1)**, también en el orden.
  - **Antes de desplegar:** que no haya batallas `running`, porque un checkpoint no se reanuda entre versiones.
  - **Orden:** `api` y `web` primero y `tournament-worker` después, seguidos. La API anterior no verifica un replay de 0.6.0: da `engine_version_mismatch`, que no es «manipulado».
  - **Tras desplegar:** `tournament-worker` recalcula solo, una vez por arranque, las clasificaciones con torneos por equipos ya jugados (`team_standings_backfill` en su registro). En mantenimiento espera y lo reintenta cada minuto. No cambia ningún resultado ni rating, pero pueden cambiar posiciones nada más desplegar.
  - **Vuelta atrás:** el motor 0.5.0 no verifica los replays 0.6.0. Las filas por equipos de la clasificación desaparecen cuando el worker anterior termine una batalla oficial de Deathmatch por equipos de un torneo que no sea `teams`, porque reescribe la tabla sin ellas; se recuperan solas al arrancar el worker nuevo. El rating no cambia.

- **Primer arranque web y kit de recuperación (V1 ADM-SETUP, migración 027, 0.5.0):**
  - **Antes de desplegar (OBLIGATORIO):** ejecutar `infrastructure/scripts/init-secrets.sh`
    (idempotente: no toca los secretos que ya existen). Genera el secreto nuevo
    `infrastructure/secrets/setup_token.txt`, que el compose monta en `api`. **Sin ese fichero
    Compose no arranca la API** (`secrets: file:` exige que exista).
  - **Comprobarlo:** `node infrastructure/scripts/check-secrets.mjs` (rc 0 = todos los ficheros de
    secreto que declara el compose existen; rc 1 lista los que faltan; no lee su contenido). Si falta
    `setup_token.txt`, vuelve a ejecutar `init-secrets.sh`; no lo crees a mano.
  - **Migración 027** (`027_web_setup_recovery_kit`) crea `install_state` y `admin_recovery_kits`. En
    una instalación que **ya tiene administrador** la instalación nace **completada**
    (`via='migration'`): el asistente de primer arranque no se abre nunca, aunque el token exista.
  - **Tras desplegar:** desde la web, `https://<host-arena>/api/v1/setup/status` responde
    `{"open":false}`; el log de la API no muestra ninguna línea `[setup]`. Cada admin genera su kit en
    Administración → Kit de recuperación.
  - **Vuelta atrás:** `rollback:name 027_web_setup_recovery_kit` borra el estado de instalación y los
    kits (no las cuentas). Con 0 administradores y el token presente, volver a migrar **reabre** el
    asistente: sólo con acceso al host, que ya es prueba de titularidad ([break-glass.md](break-glass.md)).

- **Administración de streaming (ADR-023, migración 017):**
  - **Antes de desplegar:** ejecutar `infrastructure/scripts/init-secrets.sh` (idempotente): genera
    `streamer_control_secret.txt` y el par `stream_secrets_private.pem` / `stream_secrets_public.pem`.
    Sin ellos Compose no arranca la API (son secretos declarados). Copia de seguridad (`pg_dump -Fc`)
    inmediatamente antes de migrar.
  - **Migración 017** (`017_streaming_admin`) sólo CREA `streaming_settings` (una fila, streaming
    DESACTIVADO), `streaming_credentials` (metadatos y sobre sellado; nunca la clave en claro) y
    `streaming_sessions`; no toca ninguna tabla existente. En una BD que ya tenga la 018, `migrate`
    aplica la 017 pendiente (queda DETRÁS de la 018 en `knex_migrations`). Probada en
    `apps/api/src/db/migration-017.test.ts` (upgrade con datos, invariantes, rollback y backup/restore
    lógico, también con la 018 detrás) y en un simulacro `pg_dump -Fc`/`pg_restore` reales sobre
    `postgres:16-alpine`.
  - **Vuelta atrás:** parar antes la emisión desde la web y revertir la 017 POR NOMBRE, nunca con
    `rollback:1` (ver «Orden 017/018» abajo: `rollback:1` revertiría la 018):

    ```bash
    $DC run --rm --no-deps db-setup npx tsx apps/api/src/db/cli.ts rollback:name 017_streaming_admin
    ```

    La 017 sólo crea sus tres tablas, así que revertirla no toca la 018. Pero la 020 añade una
    columna a `streaming_credentials`: con la 020 aplicada, `rollback:name 017_streaming_admin` se
    rechaza, y hay que revertir antes `020_streaming_ingests` (R-09, [Migraciones](#migraciones)).
    Revertirla borra la configuración de streaming, los sobres sellados y el historial de sesiones; la
    auditoría (`audit_log`, acciones `streaming.*`) se conserva. Las claves habría que volver a
    introducirlas.

- **Clasificación: marca de reversión (PR #229, migración 018):**
  - **Migración 018** (`018_battle_reverted`) sólo añade
    `battles.reverted_at` (timestamptz, nullable): la marca de reversión propia de la batalla
    (política de clasificación `official_played_not_reverted`, PR #229). No toca filas existentes ni
    marca nada como revertido. Probada en `apps/api/src/db/migration-018.test.ts` (upgrade con datos,
    rollback y backup/restore lógico).
  - **Vuelta atrás:** revertir la 018 (`rollback:name 018_battle_reverted`) borra SÓLO la marca: el
    Elo de las batallas revertidas sigue devuelto en `rating_events`, pero el código anterior volvería
    a contarlas en V-D-E. Antes de la vuelta atrás, comprobar
    `SELECT count(*) FROM battles WHERE reverted_at IS NOT NULL;` y, si no es 0, hacer copia de esa
    lista.
  - **Orden 017/018 (P3, «N1»):** `rollback:1` (`rollbackLast`) revierte la última migración **de la
    lista** entre las aplicadas, no la última aplicada. Con la lista 017 → 018, `rollback:1` revierte
    SIEMPRE la 018, aunque la 017 se aplicara después (BD que ya tenía la 018): deshacer el
    despliegue del streaming con `rollback:1` borraría `battles.reverted_at` y dejaría puesta la 017.
    Instrucción segura: antes de cualquier vuelta atrás, comprobar
    `SELECT name FROM knex_migrations ORDER BY id;` y revertir la migración que se quiere **por
    nombre** con `rollback:name <NNN_tema>`, no con `rollback:1`.

- **Visibilidad y retransmisión (encargo VISIBILIDAD, migración 019):**
  - **Migración 019** (`019_visibility_broadcast`) hace dos cosas. Añade
    `tournaments.broadcast` (boolean NOT NULL DEFAULT false), con el que el torneo autoriza su
    retransmisión pública; todos los torneos existentes quedan en `false`, así que se comportan igual que
    antes. Y reescribe `s9_bot_version_guard()` sin la cláusula que hacía irreversible `code_public`
    (enmienda a D9); el resto del guardián no cambia. No toca ninguna fila. Probada en
    `apps/api/src/db/migration-019.test.ts` (upgrade con datos, rollback y backup/restore lógico).
  - **Vuelta atrás** (`rollback:name 019_visibility_broadcast`). El guardián vuelve a imponer D9: las
    versiones cuyo código se ocultó siguen ocultas, porque no se toca ninguna fila; sólo deja de poder
    volver a ocultarse lo público. Se pierde **sólo** la marca `broadcast` de los torneos: sus
    batallas con bots no públicos vuelven a ser privadas y su emisión se rechaza. Antes de la vuelta
    atrás, guardar `SELECT id FROM tournaments WHERE broadcast;` para restaurar la marca tras el
    re-upgrade (`UPDATE tournaments SET broadcast = true WHERE id IN (…)`).
  - **Por qué la 019 está en `NAMED_ROLLBACK_ALLOWED`** (#244, P2-1). El procedimiento anterior usa
    `rollback:name`, y desde #242 esa orden sólo acepta la lista cerrada; sin la 019 en ella, la orden
    se rechazaba y esta vuelta atrás no funcionaba (RV-M2, `review-244-migration.test.ts`). Su down
    no sólo quita `tournaments.broadcast`: también **reescribe `s9_bot_version_guard`** con la
    definición de la 012. Por eso **la 019 sale de la lista si otra migración posterior vuelve a
    reescribir `s9_bot_version_guard`**: revertirla por nombre pisaría el guardián más nuevo. Quien
    añada esa migración debe quitarla de la lista (y de la aserción de
    `apps/api/src/streamer-real.test.ts`) y dejar aquí `rollback:1` en orden como única vía.

- **Ingestas de streaming (migración 020, `020_streaming_ingests`):**
  - **Migración 020:** crea `streaming_ingests` (una fila por plataforma, URL `rtmps://` principal y de respaldo) y añade `streaming_credentials.sealed_backup`. No toca filas existentes; sin fila, la API usa las ingestas por defecto del catálogo. Probada en `apps/api/src/db/migration-020.test.ts`.
  - **Vuelta atrás** (`rollback:name 020_streaming_ingests`): se pierden sólo las ingestas editadas y el sobre de respaldo; la clave principal sellada sigue valiendo. Parar antes la emisión desde la web.
- **Ajustes de runtime del acceso público (migración 021, `021_runtime_settings`):**
  - **Migración 021:** crea `app_runtime_settings` (una sola fila, `id = 1`). **La migración no crea la fila**: la crea la primera API que arranca con los valores de `S9_PUBLIC_SPECTATE_ENABLED` y `S9_PUBLIC_REPLAYS_ENABLED` de su entorno, así que desplegar no cambia el comportamiento. Desde ese momento manda la fila (Administración o `PATCH /admin/settings/public-access`) y el entorno se ignora. Probada en `apps/api/src/db/migration-021.test.ts`.
  - **Vuelta atrás** (`rollback:name 021_runtime_settings`): se pierde lo guardado. Con la tabla ausente, el proceso arranca con ambos flags **cerrados** (nunca con el entorno) hasta que la tabla vuelva.
- **Equipos completos en torneos (migración 022, `022_entries_team`):**
  - **Migración 022:** añade `entries.team_id` (nullable, sin rellenar: las inscripciones anteriores siguen deduciendo el equipo de `bots.team_id`) y crea `team_entry_consents` (autorizaciones de los dueños de bots). Probada en `apps/api/src/db/migration-022.test.ts`.
  - **Vuelta atrás** (`rollback:name 022_entries_team`): con la `042_lineups` aplicada se rechaza; hay que revertir antes ésa. Se pierde a qué equipo se inscribió cada entrada (vuelve a deducirse del bot) y las autorizaciones de los dueños.
- **Plantilla y alineaciones (migración 042, `042_lineups`):**
  - **Migración 042:** sólo crea tablas propias y dos disparadores. Un torneo sin reglas de alineación no cambia. Probada en `apps/api/src/db/migration-042.test.ts`.
  - **Antes de volver atrás**, también si sólo se cambia la imagen y la base se queda como está: **no puede quedar ningún torneo con alineaciones en marcha**. Sus batallas por jugar aún no tienen participantes, y una versión anterior del worker las cerraría como **empates oficiales**. Espera a que terminen: un torneo en marcha no se puede cancelar. Para ver si queda alguna: `SELECT b.tournament_id, count(*) FROM battles b JOIN match_lineup_windows w ON w.match_id = b.match_id JOIN tournaments t ON t.id = b.tournament_id WHERE b.status <> 'finished' AND t.state NOT IN ('finished', 'cancelled') AND NOT EXISTS (SELECT 1 FROM participants p WHERE p.battle_id = b.id) GROUP BY 1;`
  - **Vuelta atrás** (`rollback:name 042_lineups`): se niega mientras queden batallas así. Se pierden reglas, suplentes, alineaciones, configuraciones e historial; inscripciones, batallas y resultados siguen. Con esta versión del worker, una batalla de torneo sin participantes es un fallo técnico y va a revisión, nunca un empate.
- **Orden de aplicación:** las migraciones 016 a 022 se aplican en ese orden con `migrate`; ninguna reescribe filas. Para una instalación nueva basta `bootstrap` (migraciones y contenido base, sin usuarios; [installation.md](installation.md)).
- **Salto a 0.5.0 (migraciones 023 a 035):** una sola orden `migrate` (contenedor efímero, ver [Migraciones](#migraciones)) aplica las **doce** en orden (023-031 y 033-035), cada una en su transacción; la **032 no existe** (hueco permanente: ADM-2/ADM-4b no necesitó migración) y nunca aparece en `knex_migrations`, que pasa de 22 a 34 filas. Sobre una copia de una instalación real con PostgreSQL 16 tardó unos 3 s de migraciones (4,4 s en total). Vuelta atrás por nombre o en orden según la tabla de abajo; la vía recomendada con datos nuevos es restaurar la copia previa ([Actualizar una instalación 0.4.x a 0.5.0](#actualizar-una-instalación-04x-a-050)).

  | Migración | Por nombre | Notas de la vuelta atrás |
  |---|---|---|
  | `023_system_settings_operations` | **no** | sólo `rollback:1` en orden, después de la 025 |
  | `024_replay_artifacts` | sí, **tras revertir la 030 y la 028** | se pierde el inventario de artefactos (los ficheros y `battles.replay_ref` quedan) |
  | `025_user_status_recovery` | **no** | sólo `rollback:1` en orden; su `down` restaura la columna y las guardas de la 023 y **desbloquea todas las cuentas** (queda auditado) |
  | `026_tournament_invitations` | sí | se pierden las invitaciones; todos los torneos vuelven a inscripción abierta |
  | `027_web_setup_recovery_kit` | sí | se pierden el estado de instalación y los kits (ver arriba) |
  | `028_replay_janitor` | sí | se pierden el estado del janitor, los planes y `trash_moved_at`; la protección de los oficiales **no** se deshace |
  | `029_battle_admin_cancel` | sí | las batallas `cancelled` pasan a `infrastructure` |
  | `030_replay_admin_actions` | sí | se pierden las peticiones de restaurar o purgar pendientes (su rastro queda en la auditoría); los replays siguen en la papelera |
  | `031_backup_admin` | sí, **tras revertir la 035** | se pierden el estado del ejecutor de copias y el del modo mantenimiento (se sale de él) y el historial de órdenes de copias |
  | `033_service_heartbeats` | sí | se pierde el último latido del worker (lo vuelve a escribir) |
  | `034_moderation_content` | sí | se pierden el estado previo de las versiones suspendidas y las retiradas: los mapas y catálogos retirados vuelven a poder elegirse |
  | `035_maintenance_reset` | sí | se pierde la caducidad del mantenimiento (uno manual en curso pasa a no caducar) y el historial de órdenes de reset |
- **Latido de `bot-build-worker` (migración 036, `036_build_worker_heartbeat`):**
  - **Migración 036:** amplía el CHECK de `service_heartbeats` para admitir `bot-build-worker`. No toca filas ni columnas. Probada en `apps/api/src/db/migration-036.test.ts`.
  - **Orden:** la 036 antes de recrear la API ([Migraciones](#migraciones)); `api` y `web` juntos; `bot-build-worker` después. Mientras el worker de validación no haya latido nunca, sale como desconocido y sin alarma; y uno nuevo sin la 036 lo registra una vez y sigue validando. Con la API nueva y sin la 036, «Estado y avisos» dice que falta una migración; y si el worker ya había latido, pararlo más de 120 s sí da el aviso crítico.
  - **Después, una copia nueva.** Las copias anteriores tienen otro esquema, y **Restaurar en vivo** sólo admite las del mismo. Hasta que se ensaye la nueva, «Versiones y comprobaciones» marca el último ensayo para revisar.
  - **Vuelta atrás:** el código anterior funciona con la 036 aplicada, así que **no hace falta deshacerla**. La excepción es volver atrás **sólo** `bot-build-worker` y conservar la API: su última señal envejece y sale un aviso crítico falso. Se quita con `rollback:name 036_build_worker_heartbeat`, que borra esa señal; con la API nueva, «Estado y avisos» dirá entonces que hay una migración pendiente.
- **Registro de cuentas (migración 037, `037_pending_accounts`):**
  - **Migración 037:** crea la tabla `pending_accounts`. No cambia `users` ni ninguna otra, pero la referencia a `users` **bloquea un instante las escrituras en esa tabla**, y si hay una transacción larga abierta sobre ella, espera y hace esperar a las demás. Aplícala sin actividad. Probada en `apps/api/src/db/migration-037.test.ts`.
  - **Orden:** la 037 antes de recrear la API; `api` y `web` juntos. Con la API nueva y sin la 037, el registro abierto responde 500: consulta esa tabla. El inicio de sesión no depende de ella.
  - **Después, una copia nueva**, por lo mismo que con la 036.
  - **Vuelta atrás:** el código anterior funciona con la 037 aplicada: **no hace falta deshacerla**. Tres efectos: **el registro vuelve a estar abierto aunque se hubiera cerrado**, porque la API anterior no conoce el ajuste (sigue guardado y vale otra vez al volver a la versión nueva); las cuentas pendientes no pueden entrar ni activarse mientras tanto; y las ya activadas son cuentas normales y siguen entrando. `rollback:name 037_pending_accounts` borra las pendientes, que habría que crear otra vez.
- **Últimos huecos de la administración web (contrato 0.45.0):** sin migración ni variables nuevas.
  - **Orden:** `tournament-worker` primero; después `api` y `web`, juntos. No cambies las reglas de plataforma hasta que el worker sea el nuevo: con el anterior, una batalla antigua sin copia de reglas jugaría con el presupuesto nuevo, las categorías prohibidas de un torneo no se comprobarían al jugar, y el límite de espectadores no tendría efecto.
  - **Vuelta atrás:** los límites de uso vuelven a ser los fijos (lo guardado vale otra vez al volver a la versión nueva). **Las reglas de plataforma guardadas siguen valiendo**: si quieres las de fábrica, guárdalas antes (1000 créditos y ninguna categoría prohibida). Los torneos conservan el presupuesto que se les fijó, que el código anterior también aplica; las categorías prohibidas de un torneo, no. Los torneos creados con la versión anterior nacen sin presupuesto ni categorías propias. Al volver a la nueva, cierra sus inscripciones antes de guardar reglas; o, con la versión anterior, créalos con presupuesto explícito.
  - Si alguien puso categorías prohibidas por SQL antes de esta versión, los torneos abiertos de entonces no las llevan en su copia de reglas y no las comprueban.
- **Defectos menores (contrato 0.46.0, #388):** sin migración ni variables nuevas.
  - **En el cierre de V1 manda el [procedimiento único](#cierre-de-v1)**, también en el orden.
  - **Orden:** `tournament-worker` primero; después `api` y `web`, juntos. El streamer sólo cambia en cómo cuenta un proceso que ya ha terminado: puede esperar.
  - **Empates en círculo:** la [regla nueva](../technical/tournaments.md#empates-en-círculo) vale para todos los torneos desde el despliegue. Donde haya un círculo, la tabla de un torneo por equipos, aunque esté terminado, se recalcula al leerla, y la clasificación de la temporada, en su siguiente recálculo. Los puntos, el rating y los campeones ya guardados no cambian.
  - **Lo que se nota:** el `tournament-worker` pasa a `unhealthy` si la base de datos no contesta más de 120 s, y vuelve solo. Una consulta suya que tarde más de 60 s se cancela y se reintenta.
  - **Vuelta atrás:** volver a las imágenes anteriores; no hay datos que deshacer. Las tablas con un círculo volverían a mostrar el orden anterior; un campeón ya guardado no cambia.
- **Tamaño de los torneos (contrato 0.48.0, #391):** sin migración ni variables nuevas.
  - **En el cierre de V1 manda el [procedimiento único](#cierre-de-v1)**, también en el orden.
  - **Orden:** `tournament-worker` primero; después `api` y `web`, juntos. Otro orden tampoco rompe nada: la API ya rechaza los torneos excesivos sin el worker nuevo.
  - **Antes de desplegar:** mira con esta consulta, de sólo lectura, si hay torneos abiertos o cerrados sin calendario que pasen de 500 batallas con lo inscrito. Uno abierto no se podrá cerrar; en uno cerrado, el calendario fallará y quedará en revisión. En los dos casos se cancela. Los demás torneos ya creados siguen igual.

    ```sql
    WITH pendientes AS (
      SELECT t.id, t.name, t.state, t.format,
             COALESCE(t.rounds_per_pairing, 1)::numeric AS partidas,
             (SELECT CASE WHEN t.format = 'teams' THEN count(DISTINCT COALESCE(e.team_id, b.team_id)) ELSE count(*) END
                FROM entries e JOIN bots b ON b.id = e.bot_id WHERE e.tournament_id = t.id) AS n
        FROM tournaments t
       WHERE t.state IN ('open', 'closed')
         AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.tournament_id = t.id)
    ), total AS (
      SELECT p.*, p.partidas * CASE
               WHEN n < 2 THEN 0
               WHEN format IN ('round_robin', 'teams') THEN n * (n - 1) / 2
               WHEN format = 'league' THEN n * (n - 1)
               WHEN format = 'single_elimination' THEN n - 1
               WHEN format = 'double_elimination' THEN 2 * n - 1
               WHEN format = 'swiss' THEN (n / 2) * (SELECT min(k) FROM generate_series(1, 30) k WHERE (1::bigint << k) >= n)
             END AS batallas
        FROM pendientes p
    )
    SELECT id, name, state, format, n AS participantes, partidas, batallas FROM total WHERE batallas > 500 ORDER BY batallas DESC;
    ```

  - **Vuelta atrás:** volver a las imágenes anteriores; no hay datos que deshacer. Deja de haber límite, y lo guardado en Ajustes vuelve a valer con la versión nueva. Los torneos que se creen mientras tanto nacen sin límite propio: al volver a la versión nueva se les aplica el techo de 500, así que repite la consulta antes.
- **Invitaciones a equipos (contrato 0.47.0, migración 038, `038_team_invitations`):**
  - **En el cierre de V1 manda el [procedimiento único](#cierre-de-v1)**, también en el orden.
  - **Migración 038:** crea la tabla `team_invitations`. No cambia `teams` ni `users`, pero sus referencias **bloquean un instante las escrituras en las dos**: aplícala sin actividad, como la 037. Probada en `apps/api/src/db/migration-038.test.ts`.
  - **Orden:** la 038 antes de recrear la API; `api` y `web` juntos. Con la API nueva y sin la 038, fallan las invitaciones y nada más. Con la API nueva y la web anterior, «Añadir miembro» responde 404. Los demás servicios no cambian.
  - **Después, una copia nueva**, por lo mismo que con la 036.
  - **Vuelta atrás:** el código anterior funciona con la 038 aplicada: **no hace falta deshacerla**. Las invitaciones quedan guardadas sin efecto y **vuelve el alta directa por correo**. Mientras siga aplicada, **el reset previo a V1 del código anterior se niega**, porque no conoce esa tabla: para usarlo, deshaz antes la 038. Quien ya aceptó sigue en su equipo, y las inscripciones retiradas al salir alguien no vuelven solas. `rollback:name 038_team_invitations` borra las pendientes.
- **Temporadas (migración 039, `039_seasons`):** ver [seasons.md](../technical/seasons.md).
  - **Migración 039:** crea `seasons` y `championships`, añade tres columnas y dos claves ajenas a `tournaments` y registra `season-1` como oficial abierta. El ranking no cambia. **Bloquea `tournaments` mientras se aplica:** hazlo sin actividad. Probada en `apps/api/src/db/migration-039.test.ts`.
  - **Orden:** la migración y los roles, antes que nada; después `api`, `tournament-worker` y `web`, juntos. Con la API o el worker nuevos y sin la 039 fallan el ranking, los torneos y la puntuación.
  - **Después, una copia nueva**, por lo mismo que con la 036.
  - **Vuelta atrás:** mientras sólo exista `season-1`, el código anterior funciona con la 039 aplicada y no hace falta deshacerla. **Si ya se abrió otra temporada, no vuelvas sólo a las imágenes anteriores:** tienen `season-1` fija, así que los torneos nuevos nacerían en ella, y puntuarían los amistosos y las temporadas cerradas. Mientras siga aplicada, el reset previo a V1 del código anterior se niega. **Deshacer la 039** exige deshacer antes la 045, la 041 y la 040, que sólo se deshacen si no tienen datos: con ellas aplicadas, pide primero `rollback:name 039_seasons`: no toca nada y dice si ya no es posible o cuáles faltan. Sólo lo es mientras `season-1` siga oficial y abierta y no haya otra temporada, ningún torneo amistoso o de prueba ni campeonatos. Con cualquiera de ellos, `rollback:name 039_seasons` y `rollback:1` se niegan: al reaplicarla, las temporadas cerradas se reabrirían y los amistosos contarían. Entonces la única vuelta atrás es **restaurar la copia** previa a la migración, con la versión anterior.
- **Reglas de puntos y campeonatos (migración 040, `040_rule_templates`):** ver [competition-scoring.md](../technical/competition-scoring.md).
  - **Orden:** después de la 039 y antes de los servicios nuevos, que se recrean juntos. Lleva permisos nuevos: aplica los roles. Probada en `apps/api/src/db/migration-040.test.ts`.
  - **Vuelta atrás:** `rollback:name 040_rule_templates` sólo es posible mientras ningún torneo ni campeonato tenga reglas elegidas, las plantillas sean las de fábrica sin cambios y no haya campeones por equipos guardados. Con algo de eso se niega y dice qué hay: no volvería al reaplicarla. Entonces, **restaura la copia** previa.
- **Elo de versiones y de equipos (migración 041, `041_scoped_ratings`):** ver [rating-scopes.md](../technical/rating-scopes.md).
  - **Orden:** después de la 039, con los mismos roles y servicios. Empieza vacío: no recalcula el pasado. Probada en `apps/api/src/db/migration-041.test.ts`.
  - **Vuelta atrás:** el código anterior funciona con ella aplicada. `rollback:name 041_scoped_ratings` sólo es posible si aún no hay ningún Elo de versión o de equipo ni perfiles: no se pueden reconstruir, así que con datos se niega. Entonces déjala aplicada o **restaura la copia** previa. `rollback:1` se niega igual en las tres. Antes hay que deshacer la 045.
- **Anular un resultado y revisar al campeón (migración 045, `045_champion_review`):** ver [champion-review.md](../technical/champion-review.md).
  - **Orden:** después de la 040. Lleva permisos nuevos: aplica los roles. Después `api`, `tournament-worker` y `web`, juntos: con el worker anterior, una batalla anulada no devuelve su Elo. Probada en `apps/api/src/db/migration-045.test.ts`.
  - **Vuelta atrás:** el código anterior funciona con ella aplicada, pero no devuelve el Elo de lo que se acabe de anular: espera a que no queden trabajos `update_standings`. `rollback:name 045_champion_review` se niega si ya hay historial, porque lo borraría.
  - **En las cuatro:** el reset previo a V1 del código anterior se niega mientras sigan aplicadas, y después de aplicarlas conviene una copia nueva.
- **Competición completa (migraciones 039 a 045):** se aplican juntas, en un solo despliegue y sin actividad: `039_seasons`, `040_rule_templates`, `041_scoped_ratings`, `042_lineups`, `043_deployment`, `044_bot_memory` y `045_champion_review`. Después los roles, y por último `api`, `tournament-worker` y `web` a la vez. No rellenan ni cambian resultados anteriores, y la memoria nace apagada.
  - **Vuelta atrás:** en orden inverso, de la 045 a la 039, con `rollback:1`. Cada una se niega, sin tocar nada, en estos casos:

    | Migración | Se niega si |
    |---|---|
    | `045_champion_review` | Hay historial de campeones revisados |
    | `044_bot_memory` | Algún bot ha aprendido algo o se ha importado memoria |
    | `043_deployment` | Hubo un reparto de bandos distinto del de la V1, o queda una secreta por jugar con mapa generado |
    | `042_lineups` | Quedan por jugar batallas de un torneo con alineaciones |
    | `041_scoped_ratings` | Hay Elo de versión o de equipo, o perfiles |
    | `040_rule_templates` | Hay reglas elegidas, plantillas cambiadas o campeones por equipos |
    | `039_seasons` | Hay otra temporada, campeonatos, o torneos amistosos o de prueba |

  - **En la práctica, en cuanto se juegue una batalla oficial** la 041 se niega, y con ella la 039. Entonces la vuelta atrás es restaurar la copia previa.
  - **Lo que no se niega y se pierde:** en la 044, la configuración, las políticas de los torneos y el registro de aprendizaje, si ya no queda ninguna memoria guardada (por ejemplo, porque sus dueños las borraron); en la 042, reglas, suplentes, alineaciones e historial; en la 043, formaciones, preferencias y salidas guardadas. Haz una copia antes.
- **Catálogo de ensayo (migración 046, `046_trial_catalog`):** ver [trial-catalog.md](../technical/trial-catalog.md). Nace apagado: sin encenderlo en Ajustes, todo sigue como antes.
  - **Orden:** después de la 045. Lleva permisos nuevos: aplica los roles. Después `api`, `tournament-worker` y `web`, juntos. Probada en `apps/api/src/db/migration-046.test.ts`.
  - **Vuelta atrás:** apaga el ajuste y espera a que no queden prácticas de ensayo en la cola; el código anterior funciona con ella aplicada, y una práctica de ensayo que quedara en la cola falla por falta de catálogo, no se juega con otro. `rollback:name 046_trial_catalog` se niega si hay variantes, vehículos o batallas de ensayo, porque los borraría. El reset previo a V1 del código anterior se niega mientras siga aplicada.
- **Límites de torneo (migración 047, `047_tournament_limits`):** ver [tournaments.md](../technical/tournaments.md#límites-de-masa-y-de-equipo). Ningún torneo existente cambia. También impide que una práctica de ensayo pase a ser oficial o de torneo.
  - **Orden:** después de la 046. Sin permisos nuevos. Después `api`, `tournament-worker` y `web`, juntos: el worker anterior no comprobaría los límites al empezar una batalla. Probada en `apps/api/src/db/migration-047.test.ts`.
  - **Vuelta atrás:** no borra nada, pero el código anterior no mira estos límites. `rollback:name 047_tournament_limits` se niega mientras haya torneos sin terminar que los lleven: termínalos o cancélalos antes.
- **Dobles envíos y sondas (#393):** sin migración, contrato ni variables nuevas.
  - **En el cierre de V1 manda el [procedimiento único](#cierre-de-v1)**, también en el orden.
  - **Orden:** `api`; después `gateway`, en una orden aparte. La configuración del gateway se monta desde el árbol: antes hay que actualizar en él esa configuración y `infrastructure/scripts/smoke.sh`, que el humo ejecuta desde ahí, y después recrear el contenedor.
  - **Después:** `bash infrastructure/scripts/smoke.sh <url>` debe salir con 0. Con el `smoke.sh` anterior sale siempre en rojo.
  - **Vuelta atrás:** la imagen anterior de `api` y el fichero anterior del gateway, recreándolo. No hay datos que deshacer.

## Errores / limitaciones

| Síntoma | Causa | Remedio |
|---|---|---|
| `config --hash` cambia en servicios que no tocaste | `.env` o compose distintos de los del despliegue anterior | revisar el diff antes de seguir |
| Tras un `up` global un servicio vuelve a otra versión | override pasado por línea de comandos | ponerlo en `.env` y declararlo |
| `verify-image-provenance` dice `unknown` | imagen construida sin `BUILD_COMMIT` | reconstruir con identidad o usar la de la CI |
| `deploy-staging` de la CI en verde | no despliega (el `ssh` está comentado) | no es evidencia de nada ([../development/ci.md](../development/ci.md)) |

## Documentación relacionada

[docker.md](docker.md) · [diagnostics.md](diagnostics.md) · [runtime-drift-scanner.md](runtime-drift-scanner.md) ·
[shutdown.md](shutdown.md) · [../development/releases.md](../development/releases.md) ·
[ADR-016](../adr/ADR-016-identidad-de-build.md) · [ADR-017](../adr/ADR-017-contrato-de-release.md) ·
Históricos: [../history/operaciones/OVERRIDE_VERSION_POR_SERVICIO.md](../history/operaciones/OVERRIDE_VERSION_POR_SERVICIO.md),
[../history/operaciones/COMPOSE_CANONICO.md](../history/operaciones/COMPOSE_CANONICO.md),
[../history/operaciones/CONTRATO_DESPLIEGUE.md](../history/operaciones/CONTRATO_DESPLIEGUE.md).

## Verificación

| Afirmación | Estado | Evidencia |
|---|---|---|
| Patrón `${<SERVICIO>_TAG:-${TAG}}`; `BACKUP_TAG` aparte | CODE_VERIFIED | `image:` de cada servicio en el compose |
| `BOT_MANAGER_TAG` compartido; contrato con perfil `development` y backup aparte | CODE_VERIFIED | `infrastructure/deploy-contract.json` (`overrides_de_version`, `perfiles`, `gestionados_aparte`) |
| `tag-override-gate.mjs --gate/--invocacion` y comando `up -d --no-build --no-deps` | CODE_VERIFIED | `infrastructure/scripts/tag-override-gate.mjs:75-98,527-546` |
| `release-gate.mjs --invocacion build/deploy`, `--evidencia`; BUILD exige `--project-directory` = `--arbol-fuente` | CODE_VERIFIED | ADR-017 §2, §6; `infrastructure/scripts/release-gate.mjs:39-110,619-622` |
| Ejemplo de build de la opción B ejecutado | DESIGN_ONLY | no ejecutado en esta consolidación; la opción A (imágenes de la CI) sí está verificada |
| `verify-image-provenance.mjs` opciones | CODE_VERIFIED | cabecera del script (líneas 19-22, 160) |
| postgres/queue por digest | CODE_VERIFIED | compose |
| Estado mezclado 4d469dc / 0daa500 / ad0a42b y dos orígenes de config | RUNTIME_VERIFIED (auditoría 2026-10-15, sólo lectura) | `docker inspect`, `docker compose ls` |
| La CI publica `sha-<commit>` para los 11 repos de imagen | RUNTIME_VERIFIED | GHCR anónimo, `sha-27f70bb…` → 200 en todos |
| Sin snapshots de VM | RUNTIME_VERIFIED | verificación de la consolidación, 2026-10-15 (listado de snapshots del hipervisor) |
