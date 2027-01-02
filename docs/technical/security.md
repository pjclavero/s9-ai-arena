# Seguridad

## Resumen

Modelo de seguridad **real** de S9 AI Arena en `27f70bb` (octubre de 2026):
- autenticación y sesiones;
- roles RBAC;
- aislamiento del código no confiable;
- secretos, mencionados sólo por nombre;
- funciones gateadas;
- superficies conocidas que siguen abiertas.

Las superficies abiertas se describen por su clase y se enlazan a su deuda, sin receta de
explotación. Los gates de activación de la ejecución real (Carril I) y del espectador público
(Carril J) se resumen aquí. Sus documentos de diseño originales están archivados en
`docs/history/disenos/`.

## Índice

- [Autenticación](#autenticación)
- [Sesiones y refresh](#sesiones-y-refresh)
- [Roles y RBAC](#roles-y-rbac)
- [Límites de tasa y bloqueo](#límites-de-tasa-y-bloqueo)
- [Cabeceras HTTP](#cabeceras-http)
- [Código no confiable: pipeline y sandbox](#código-no-confiable-pipeline-y-sandbox)
- [Secretos](#secretos)
- [Funciones gateadas](#funciones-gateadas)
- [Autorización de replays](#autorización-de-replays)
- [Superficies abiertas conocidas](#superficies-abiertas-conocidas)
- [Tests de seguridad](#tests-de-seguridad)
- [Verificación](#verificación)

## Autenticación

| Pieza | Implementación |
|---|---|
| Contraseñas | Argon2id (`apps/api/src/auth/passwords.ts`) |
| Token de acceso | JWT HS256, `iss = s9-ai-arena`, `aud = s9-arena/session`; caduca en **15 min**; enviado como `Authorization: Bearer` |
| 2FA | Se apaga para toda la plataforma en Ajustes (`accounts.two_factor_enabled`, encendida de fábrica): entonces no se pide en ninguna operación y no se borra nada ([ADR-038](../adr/ADR-038-2fa-desactivable.md)). TOTP (`otplib`, ±30 s) con 8 códigos de recuperación hasheados (SHA-256). Pantalla en «Mi cuenta» (ACC-2FA): alta en dos fases (`start2faEnrollment` devuelve un token de alta AES-256-GCM con clave HKDF del secreto de sesión, atado a usuario y sesión, 10 min; `confirm2faEnrollment` activa sólo con un código válido), `regenerateRecoveryCodes` y `disable2fa` con reautenticación fuerte. Límite de 5 intentos por usuario ⇒ 429 15 min, con el intento RESERVADO de forma atómica antes de comprobar nada (`INSERT … ON CONFLICT … RETURNING` en `api_usage`, ruta `auth.2fa.attempts`): una ráfaga simultánea no evalúa más de 5; además `rateLimit` de 60/min por usuario en las cuatro rutas de 2FA. Anti-replay MONÓTONO: se guarda el último paso TOTP aceptado por usuario (`auth.totp.last_step`) y sólo vale un paso estrictamente posterior; repetir el código recién usado responde 401 `totp_code_reused` («ese código ya se ha usado») y NO cuenta para ningún bloqueo (login, 2FA, cambio de contraseña). El token de alta va atado además a `users.updated_at`: tras confirmar o desactivar ya no se abre (un solo uso) y, en general, **cualquier cambio de la cuenta** que escriba `updated_at` (contraseña, nombre, estado bloqueado o activo, 2FA) invalida un alta en curso (OBS-D1: hay que pedir otro setup). El canje del kit de recuperación usa el mismo segundo factor de un uso (`verifySecondFactor`) y toma los cerrojos en el orden de ADM-3 (cerrojo consultivo de cambios de admin → fila de `users` FOR UPDATE → kit), revalidando estado y rol dentro de la transacción; quitar el rol `admin` revoca el kit. Cada código de recuperación se borra en la misma sentencia que lo acepta. Respuestas con secretos: `Cache-Control: no-store`. `start2faEnrollment` exige la contraseña (un access token robado no basta para poner una 2FA que deje fuera a la víctima). `enable2fa` (alta directa) está RETIRADA: responde 410 `enable2fa_removed`. **Cambio de contrato V1:** el mismo código TOTP no vale dos veces en el login ni en ninguna reautenticación ([known-issues](../roadmap/known-issues.md)) |
| Registro | `POST /auth/register`, para `visitor`; concede `user` + `developer`. Un administrador lo abre o lo cierra en Ajustes (`accounts.registration_open`; abierto de fábrica, y cerrado si el valor guardado no se entiende). Cerrado, `403 registration_closed` sin mirar los datos enviados |
| Cuentas creadas por un admin | Pendientes en `pending_accounts`, fuera de `users`, hasta que la persona canjea su enlace en `POST /auth/activate`: token de **192 bits, un solo uso**, caducidad configurable (72 h), en BD sólo su SHA-256; viaja en el fragmento de la dirección y en el cuerpo del POST ([ADR-030](../adr/ADR-030-cuentas-creadas-por-un-administrador.md)) |
| Recuperación | Sin correo. Un admin emite desde la web (`POST /admin/users/{id}/recovery-token`, reautenticación + límite) un token de **192 bits, un solo uso y 30 min** para CUALQUIER cuenta (también la de otro admin); en BD sólo su hash SHA-256; el usuario lo canjea en `POST /auth/reset` (consumo atómico, política de contraseñas, límite por IP, cierra todas sus sesiones; por defecto sin tocar la 2FA, salvo que el admin marcara «restablecer también la 2FA» al emitir: entonces el canje borra el secreto y los códigos y lo audita). Cada acción sensible exige reautenticación y la frase de confirmación (`confirmPhrase`) en el servidor, y revalida al admin que actúa bajo el cerrojo del último admin. Modelo de un administrador: ninguna operación exige un segundo admin; nunca queda 0 admins activos (409 `last_admin`). La consola (`reset-password`) es el último recurso. `POST /auth/recover` se retiró. Detalle en [account-recovery](../operations/account-recovery.md) |
| Sesiones (V1) | `GET /auth/sessions` sólo las del token (filtro por `user_id` del token: sin IDOR), con el agente REDACTADO a familia de cliente y sistema y la IP TRUNCADA (/24, /48) (`apps/api/src/auth/session-view.ts`); `DELETE /auth/sessions/{id}` (propia; la de otro ⇒ 403), `POST /auth/sessions/revoke-others` y, para el admin, `POST /admin/users/{id}/sessions/revoke` (reautenticación, frase `CERRAR SESIONES <email>`, auditoría). **Revocar invalida en el acto** el refresh token (refresh ⇒ 401) y el access token: `authenticate.ts` comprueba la sesión en BD en CADA petición, así que la ventana residual de un access token ya emitido es **0** para la API HTTP (su caducidad nominal sigue siendo 15 min). Excepción: un ticket de espectador ya emitido vive su propio TTL corto y una conexión WebSocket ya abierta no se corta al revocar |
| Cambio de contraseña | `POST /auth/password` (usuario autenticado): exige la contraseña actual (y TOTP o código de recuperación si hay 2FA), aplica la [política de contraseñas](#política-de-contraseñas), limita los intentos fallidos (429) y cierra las demás sesiones |

### Política de contraseñas

Una única función, `passwordPolicyViolation` (`apps/api/src/auth/passwords.ts`), la aplican el registro, el cambio (`/auth/password`), la recuperación (`/auth/reset`), el servicio de primer administrador, el CLI `create-admin` y el CLI `reset-password` (que además rechaza el email o el nombre visible de la cuenta con el código de salida 2). No hay copias de la política.

- **Longitud: 12 a 128 caracteres.** Se cuenta en puntos de código Unicode tras normalizar a NFC: un emoji o una letra acentuada cuentan 1, y «é» precompuesta y «e»+acento combinante son lo mismo. El tope es de 128 caracteres (hasta 512 bytes en UTF-8), no de bytes.
- **Algoritmo y límite de bytes:** Argon2id no trunca la entrada (bcrypt sí, a 72 bytes), así que no hace falta prehash ni un límite de bytes distinto; el tope sólo acota el coste de procesar una petición. La normalización NFC se usa **sólo** para evaluar la política: el hash y el login usan la cadena tal como llega.
- **Texto bien formado:** se rechazan los sustitutos UTF-16 solitarios (Argon2 los codificaría como U+FFFD y claves distintas colisionarían). Las entradas de más de 512 unidades UTF-16 se rechazan sin normalizar.
- **Lista de contraseñas comunes:** `apps/api/src/auth/common-passwords.ts` (versionada con `COMMON_PASSWORDS_VERSION`; unas 10 000 entradas de 12 o más caracteres tomadas de listas públicas de contraseñas filtradas, ver la cabecera del fichero y [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md); sin direcciones de email ni dominios, vigilado por `common-passwords.test.ts`). Se compara en minúsculas y NFC, sin distinguir mayúsculas. Es un módulo estático: sin servicios externos y sin red en ejecución. Contraseñas como `aaaaaaaaaaaa` o `qwertyqwerty` se rechazan **por estar en la lista**, no por composición.
- **Derivadas de la cuenta:** se rechaza la contraseña igual al email, a su parte local o al nombre visible (también con cifras o signos al final, p. ej. `nombre2024!`). La comprobación sale de la cuenta (usuario autenticado, dueño del token de recuperación o datos de alta), nunca de datos del cuerpo ajenos a ella. Al recuperar la contraseña, un rechazo no consume el token.
- **Sin reglas de composición:** no se exigen mayúsculas, cifras ni símbolos (recomendación NIST SP 800-63B).
- **Mensajes:** dicen qué regla falló, sin repetir la contraseña ni indicar qué entrada de la lista coincidió.
- **Alcance:** la política se evalúa al fijar una contraseña. Las contraseñas ya guardadas no se revisan y siguen sirviendo para entrar.

## Sesiones y refresh

| Pieza | Implementación |
|---|---|
| Refresh | token opaco en una cookie `httpOnly`, `SameSite=Lax`, `Secure` cuando la conexión es segura; también se acepta en el body (contrato) |
| Caducidad | 14 días deslizantes, **30 días absolutos** por sesión |
| Rotación | cada refresh rota el token. Si se reutiliza un token ya rotado, se revoca **toda la familia** y queda registrado en la auditoría (`rotated_token_replayed`) |
| Gestión | `listSessions` y `revokeSession` por API; no hay pantalla web |
| IP de sesión | `req.ip`, que depende de `TRUST_PROXY_HOPS` ([TD-012](../roadmap/technical-debt.md#td-012)) |

## Roles y RBAC

Los roles son jerárquicos (rango = posición en la lista):

`visitor` (0) < `user` (1) < `developer` (2) < `team_captain` (3) < `organizer` (4) < `moderator` (5) < `admin` (6)

- **El rol `organizer` no es staff** (D-OP-7, #306): `isReplayStaff` empieza en `moderator` (`replay-access.ts:57-59`). Sobre lo ajeno, el organizador sólo ve las batallas, los replays y el nombre de los bots de los torneos que creó (`replay-access.ts:70-78,90-96`; `battle-access.ts:114-115,157-166`); nunca ficha ni código de un bot privado, ni diagnóstico ni CPU (`canSeeBotDiagnostics`, `battle-access.ts:88-91`). Moderador y admin no cambian.
- Cada operación del contrato `apps/api/openapi.yaml` declara `x-min-role`. `defineOperation` aplica el guard, de modo que un usuario pasa si **su rango máximo** ≥ el exigido.
- Un `x-min-role` desconocido hace que el arranque falle (fallo cerrado contra `__proto__` y erratas).
- Reparto actual en el contrato:

  | `x-min-role` | Operaciones |
  |---|---|
  | `visitor` | 56 |
  | `user` | 70 |
  | `developer` | 6 |
  | `team_captain` | 13 |
  | `organizer` | 23 |
  | `moderator` | 2 |
  | `admin` | 104 |

  Recuento de las líneas `x-min-role:` de `apps/api/openapi.yaml` el 2027-01-02 (contrato 0.52.0, 274). Las 23 de `organizer` son generar mapas, crear, cerrar, cancelar y simular un torneo, gestionar su invitación, elegir su temporada, sus reglas y sus políticas de alineación, mapas y memoria, y llevar las plantillas propias; el alcance «sólo mis torneos» no lo expresa `x-min-role` sino la comprobación de propiedad de cada ruta.

- Además del rol, las rutas de bots, loadouts, versiones y código fuente comprueban la **propiedad**: con un recurso ajeno responden 404, sin revelar que existe.
- Las rutas fuera del contrato se declaran explícitamente con `defineExtension` (8 operaciones: claves, auxiliares de bots, cambio y recuperación de contraseña, cierre de sesión, auxiliares de torneos).
- **Limitación de las pruebas:** `rbac-matrix.test.ts` genera sus expectativas a partir del propio contrato, así que no detecta que se rebaje un `x-min-role` ([TD-018](../roadmap/technical-debt.md#td-018)).

## Límites de tasa y bloqueo

Todos se guardan en PostgreSQL (`api_usage`), así que se comparten entre réplicas y sobreviven a
reinicios:

| Límite | Valor | Clave |
|---|---|---|
| Registro | 30/min (ajustable) | IP |
| Activación de cuenta | 30/min | IP |
| Login | 60/min (ajustable) | IP |
| Refresh | 60/min | IP |
| Recuperación | usa el limitador de login | IP |
| Crear versión / enviar a validación | 60/h cada uno (ajustable) | usuario |
| Bloqueo de login | **20 fallos** (ajustable) ⇒ bloqueo de 15 min; los fallos caducan en 1 h | `ip\|email` |
| Cuota anónima (lecturas públicas, re-verificación de replays) | `anon-quota` | IP |
| Comprobar un replay (vuelve a simular la batalla) | 1 a la vez; si no, 429 `verify_busy` | proceso de la API |
| Espectadores a la vez | 100 (ajustable) | batalla; en memoria del `tournament-worker` |

Los «ajustables» son las claves `limits.*` de **Administración → Ajustes**, con márgenes que no dejan quitar la protección (`packages/system-settings/limit-settings.ts`). La API lee el tope cada vez que cuenta, así que un cambio vale para la petición siguiente en todas las réplicas; el de espectadores lo relee el worker cada pocos segundos. Un valor guardado que no se entiende vuelve al de fábrica, nunca a «sin límite». Cada cambio queda en la auditoría.

Todas las claves usan `req.ip`. Con un salto de proxy sin contar, colapsan en una única IP
([TD-012](../roadmap/technical-debt.md#td-012)).

## Cabeceras HTTP

- **API:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`.
- **CORS:** sólo se refleja un origen que coincida **exactamente** con `CORS_ORIGIN`. La SPA es del mismo origen.
- **Gateway:** `Strict-Transport-Security`. Ver [gateway.md](gateway.md).

## Código no confiable: pipeline y sandbox

| Capa | Implementación | Estado |
|---|---|---|
| Análisis | estructura, análisis estático y AST (`acorn` para JS, `python3` para Python), dependencias permitidas (`runtimes/*/ALLOWED-PACKAGES.md`), detección de secretos (`secret-scan.ts`) | FUNCIONA |
| Ejecución de validación | `protocol_test`, `smoke_battle`, `resource_limits` en sandbox de contenedor | FUNCIONA en `main` (`ContainerBuildSandbox`); sin sandbox configurado el build falla cerrado ([TD-001](../roadmap/technical-debt.md#td-001), cerrada) |
| Firma | artefactos firmados con `artifact_signing_key`; sin clave, el worker no arranca | FUNCIONA |
| Verificación antes de lanzar | `artifactGuard` en el worker | activo: un artefacto manipulado queda descalificado (`r25-firma-lanzamiento.test.ts`) |
| Contenedores de bot | sólo la red `arena` (sin ruta a BD, Redis ni API), `read_only`, `cap_drop: ALL`, `no-new-privileges`, límites de CPU, memoria y `pids`; imágenes de runtime fijadas por digest | en producción: así se valida cada bot y se juega cada batalla |
| Acceso a Docker | ningún contenedor monta `docker.sock`. El proxy del host (`s9-docker-proxy`) sólo permite crear, arrancar, parar, inspeccionar y ver estadísticas, y rechaza `privileged`, bind-mounts, red del host y cambio de usuario. RC2 añade: bind obligatorio (nunca comodín, `docker0` ni `host-gateway`), **control del cliente por IP de origen** (`DOCKER_PROXY_ALLOWED_CLIENTS`, sólo la subred de `bot-control`), **allowlist de imágenes** (3.ª columna de `runtimes/DIGESTS.lock`), **propiedad por labels impuestas** (`s9.managed`, `s9.proxy.instance`; un contenedor ajeno como `postgres` → 403) y límites obligatorios. Ver [docker-proxy.md](../operations/docker-proxy.md#política-rc2) | código y tests (en proceso y Docker real); despliegue pendiente |
| Alcance del proxy (RC2, tres capas independientes) | (a) red `bot-control` (`internal`, sólo los dos consumidores; [networking.md](../operations/networking.md#red-de-control-del-docker-proxy-bot-control)); (b) firewall de host `S9-HOST-GUARD`: 2375 sólo desde `s9-botctl0` + `10.89.250.0/24`, y DROP de sshd desde los bridges de Docker ([firewall.md](../operations/firewall.md)); (c) control de cliente en el proxy, que además excluye la IP de bind y las direcciones locales del host | integrado; medido en el stack Compose real por `container-proxy-e2e` (gateway/backup ⇒ 403 sin firewall, TIMEOUT con él); sin aplicar en producción ([TD-053](../roadmap/technical-debt.md#td-053)) |
| Frontera de privilegio del proxy (TD-062) | el proxy tiene el grupo `docker` (= root): todo lo que ejecuta o lee como política es de root y no lo escribe nadie más, con sus padres hasta `/`. Bundle autocontenido en `/usr/local/lib/s9-docker-proxy/` (root:root 0644, sólo importa `node:*`) ejecutado por `/usr/bin/node --no-addons`; allowlist en `/etc/s9-docker-proxy/DIGESTS.lock`; la unidad no usa `npx`/`tsx` ni `WorkingDirectory` y el árbol de despliegue le es inaccesible. El instalador corre desde un clon de root fijado al SHA revisado (nunca desde el árbol: se niega con rc 2) y el preflight instalado (`/usr/local/sbin/s9-docker-proxy-preflight`) falla con cualquier ruta, padre, unidad, entorno o proceso que no cumpla. Ver [docker-proxy.md](../operations/docker-proxy.md#frontera-de-privilegio-td-062) | código + tests (propietarios reales, EACCES, 20 mutaciones) + CI (`container-proxy-e2e` R11, unidad systemd real); **producción: unidad de RC1, abierta hasta migrar** ([TD-062](../roadmap/technical-debt.md#td-062)) |
| Seccomp de los bots | `apps/bot-manager/security/seccomp-bot.json`, `defaultAction` ERRNO; desde RC2 incluye `sendmmsg` (sin él glibc no resuelve nombres y el bot no descarga su artefacto, [TD-061](../roadmap/technical-debt.md#td-061)) | integrado; test estático + Docker real por nombre |
| Verificación de no-privilegios | `infrastructure/scripts/scan-compose.mjs` en CI; `sandbox-escape-suite.test.ts`; job `sandbox-escape` en `e6-security.yml` | FUNCIONA en CI |

**Señal `ready` del sandbox ([TD-034](../roadmap/technical-debt.md#td-034)).** `SandboxHost` expone, además de
`GET /s9/artifact/<id>` y `POST …/report`, `POST /s9/artifact/<id>/ready`. Exige el mismo token aleatorio de
la oferta (32 bytes, comparación en tiempo constante): sin token o con un token ajeno responde 403; con la
oferta revocada, 404. No tiene cuerpo, registra sólo la primera señal y no concede nada: sólo marca el paso
del reloj de plataforma al del bot. Como la envía el bootstrap de la plataforma antes de ejecutar código del
usuario, ese código no puede adelantarla ni retrasarla en su favor.

**Informes falseados.** El código del usuario ve `ARTIFACT_URL`/`ARTIFACT_TOKEN` y puede hacer POST a
`/report`; por eso, tras `ready`, todo informe se atribuye al bot y no puede disfrazar su fallo de
infraestructura. Riesgo residual: si la señal `ready` se pierde, un informe falseado con `kind` de plataforma
antes del HELLO contaría como infraestructura; aun así falla cerrado (nunca `validated` ni victoria).

## Secretos

Todos los secretos son ficheros de Docker secrets bajo `infrastructure/secrets/`, que git ignora.
El código los lee por la variable `*_FILE` y falla cerrado si el fichero no existe o está vacío.
La carpeta está en `0700` y cada fichero en `0400` ([TD-060](../roadmap/technical-debt.md#td-060)).
Sólo se listan por nombre:

| Secreto | Lo consumen |
|---|---|
| `postgres_password` | postgres, db-setup, backup |
| `db_api_password`, `db_worker_password`, `db_builder_password`, `db_replay_password` | cada una, sólo su servicio (y db-setup): un rol de PostgreSQL por servicio ([database.md](database.md#roles-de-postgresql)) |
| `jwt_secret` | sólo api (sesión) |
| `spectate_ticket_secret` | api (firma los tickets de espectador) y tournament-worker (los verifica) |
| `arena_engine_internal_secret` | sólo arena-engine, para `POST /run`, que está apagado ([TD-074](../roadmap/technical-debt.md#td-074)) |
| `replay_ingest_secret` | se entrega a api y replay-service, pero **nadie lo lee** desde que se retiró la ingesta por HTTP |
| `artifact_signing_key` | bot-build-worker |
| `restic_password`, `restic_ssh_key`, `restic_ssh_known_hosts` | backup |
| `stream_key` | streamer (perfil `streaming`) |
| `grafana_admin_password` | grafana (perfil `observability`) |

Hay que tener en cuenta dos cosas:
- `ARENA_DEV_INSECURE_SECRETS=1` genera secretos efímeros. Es **sólo** para desarrollo y tests.
- El `tournament-worker` verifica tickets de espectador con un secreto propio y no recibe `jwt_secret`: escucha a los bots, y con él podría fabricar sesiones ([TD-043](../roadmap/technical-debt.md#td-043)).

Procedimientos: [docs/operations/configuration.md](../operations/configuration.md).

## Funciones gateadas

| Flag | Por defecto | Gate | Estado |
|---|---|---|---|
| `S9_ENABLE_REAL_BATTLE_RUNS` | apagada; **ya no abre ni cierra nada**: sólo cambia un dato de `/system/status` | `POST /battles/{id}/run` no ejecuta batallas: asegura el trabajo en la cola y responde 202. Las ejecuta sólo el tournament-worker, cuando tiene `DOCKER_PROXY_URL` | resto del camino antiguo, pendiente de retirar ([TD-074](../roadmap/technical-debt.md#td-074)) |
| `S9_PUBLIC_SPECTATE_ENABLED` | apagada (sólo **valor inicial**: el control vigente es la fila `app_runtime_settings`, Administración → «Acceso público / Broadcast») | Carril J: la API no emite tickets anónimos y el gateway de espectador rechaza los marcados `anon` | desplegado; lo enciende o lo apaga un administrador |
| `S9_PUBLIC_REPLAYS_ENABLED` | apagada (sólo **valor inicial**; el control vigente es la fila `app_runtime_settings`) | encendido el acceso público, deja **leer** (anónimos incluidos) **sólo** la proyección pública de competición de las batallas `finished` mostrables en público (todos sus bots `public` o torneo con `broadcast`); nunca el replay crudo ([PRE-1](replays.md#replay-crudo-y-proyección-pública-pre-1)); el gateway ya no sirve `/replays/*` ([TD-004](../roadmap/technical-debt.md#td-004)) | desplegado; lo enciende o lo apaga un administrador |
| `S9_METRICS_ENABLED` | apagada ⇒ `/metrics` no existe | — | — |

La activación es una decisión de operación con sus precondiciones. Ver
[docs/operations/readiness.md](../operations/readiness.md).

## Autorización de replays

[TD-004](../roadmap/technical-debt.md#td-004), PR #158 (incluida en el commit de producción RC5.5).

- **Una autoridad**: la API (`apps/api/src/replay-access.ts`) decide **antes** de leer el fichero. Leen el replay de una batalla: staff (rol ≥ `moderator`: `moderator`, `admin`); un `organizer` **sólo** en las batallas de los torneos que él creó (`tournaments.created_by`, #306/D-OP-7: el rol es global, lo que concede sobre datos ajenos no); el dueño de un bot participante; los miembros del equipo de un bot participante no `private`; y cualquiera sólo si el acceso público a replays está activado (ajuste `app_runtime_settings`; `S9_PUBLIC_REPLAYS_ENABLED` sólo siembra el valor inicial) y la batalla es mostrable en público.
- **Crudo restringido (PRE-1)**: leer no es recibir el fichero. El replay crudo (semilla, comandos de los bots con radio y minas, loadouts) sólo lo reciben `moderator`/`admin` y el dueño de **todos** los bots de la batalla, con la bandera pública activada o no. Todos los demás lectores, y toda ruta pública, reciben la proyección saneada de competición (`apps/api/src/replay-projection.ts`): lo que ya ve un espectador. No permite re-simular la batalla porque no lleva los comandos privados de los bots; no depende de ocultar la semilla, que la auditoría publica al terminar (#264). El crudo no se entrega a nadie con la batalla sin terminar. La decisión es del backend; el visor no la toma.
- **Sin enumeración**: «no autorizado», «no existe» e «id inválido» responden el mismo 404 (código, `error` y mensaje).
- **Borde cerrado**: el gateway responde 404 en `/replays` y `/replays/*` (cualquier método). El replay-service sólo es alcanzable por la red interna `platform`; no sirve ni acepta replays: sólo publica salud, versión y métricas, y limpia el almacén.
- **Sin caché compartida**: las respuestas autorizadas llevan `Cache-Control: private, no-store`.

Detalle en [replays.md](replays.md#autorización-de-acceso-td-004).

## Frontera de proyección pública y equipamiento privado

OLA 2 (MA). Contrato completo en [engine-v2-contracts.md](engine-v2-contracts.md) (§2-§5).

```text
ENGINE INTERNAL STATE  (Battle.snapshots = frames internos, publicEvents con ids internos)
        ↓ projectFrame()           packages/projection  — la ÚNICA frontera
VIEWER / PUBLIC STATE  (espectador, broadcast, replay público, API pública, WELCOME)
```

- **Una sola frontera.** El motor ya no fabrica un snapshot «público»: `captureInternalFrame()` produce el estado interno exacto (con las minas y su dueño) y todo consumidor externo recibe `projectFrame()` de `packages/projection`. El gateway proyecta cada frame y cada evento **por audiencia** (`public_live`, `broadcast`, `staff`), con mapper de ids, historial del retardo y nómina propios; la audiencia viaja **firmada** en el ticket (claim `view`) y un ticket sin ella se rechaza. El replay público, la descarga pública y el inspector pasan por la misma frontera. Eventos y objetivos son lista blanca por tipo **y por campo**.
- **Ids públicos por audiencia (#261).** `v_`, `p_`, `d_`… densos, en orden de primera visibilidad para esa audiencia, sin derivar de la semilla (que se publica al terminar la batalla, #264). Lo que una audiencia no ve no consume número: la secuencia pública no tiene huecos que delaten entidades ocultas. Los ids internos del motor no salen nunca; una referencia que no se puede traducir se omite.
- **visibilityEpoch.** Vive en la proyección y en las claves de caché (`buildProjectionKey`: audiencia, entidad, relación, perfil, políticas, digest de epochs, versión, destino), nunca en `stateHash`. Proyectar no cambia la simulación.
- **HTTP público.** Las respuestas públicas proyectadas no son `immutable`; su ETag incluye la versión de proyección y las políticas.

### Equipamiento privado (D-B1 = R2)

El equipamiento y el loadout completo son privados por defecto para terceros (ver la enmienda de [ADR-000 D9](../adr/ADR-000-decisiones-fundacionales.md)). La política es un dato (`DEFAULT_DISCLOSURE_POLICY` en `packages/projection/policy.ts`, régimen `R2`):

| Superficie | Qué deja de salir para terceros |
|---|---|
| Espectador, broadcast, replay público | `hullHp` exacto (sale `hullLevel` 0..20), `hullHpMax`, estado por ranura (`modules`), minas |
| Nómina pública (init, índice, descarga) | chasis |
| `getBattleStats` | `perModule` (moduleId por ranura), `supplies` (existencias, sólo con catálogo de ensayo), `minesDeployed`, `minesTriggered`, `radio`, `decisionTimeouts`, id interno del vehículo; `shotsHit` (pasos de 5) y `accuracy` (derivada de los aciertos cuantizados, pasos de 1/20) salen cuantizados, y el daño ABSOLUTO (`damageDealt`, `damageTaken`: en un 1v1 reconstruye el casco del destruido) no sale a terceros ni a equipo, ni por bot ni en `perTeam` (sólo dueño y staff, exacto): el valor exacto es sólo del dueño y del staff |
| `GET /bots/{id}/loadouts` | todo para quien no sea dueño ni staff, **también con un bot público** (404 uniforme) |
| HUD del visor | no hay «N/M módulos» ni «módulos caídos»: el recuento es privado; el visor sólo pinta lo que la proyección emite (casco cuantizado) |
| Canal del bot (WELCOME, OBSERVATION, EVENT, COMMAND) | ids públicos de la audiencia del bot (`v_N`, estables en la batalla); nunca `veh_N`/`proj_N`/`mine_N`, tampoco en `objectives[].id` (el marcado del juggernaut) ni en ningún otro campo (red de seguridad `BotIdBook.scrub`); un `radio.to` con id interno o desconocido no se entrega; una radio de un rival aún no percibido se DESCARTA (no se le revela) |
| 409 `bot_version_not_eligible` (POST /battles, rules-check, inscripción en torneo) | para quien no es dueño ni staff del bot (también si es público): veredicto («la versión no es elegible»), `violations: []`, y SÍ `reason` (`loadout_no_longer_valid` / `loadout_unverifiable`) y `category` (una de `INVALID_AMMO`, `MISSING_AMMO`, `ORPHAN_AMMO`, `OTHER_INVALID`, `UNKNOWN`: la CLASE del fallo, p. ej. «problema de munición», no qué módulo, ranura, munición ni límite; ni mensajes del loadout). Es decisión consciente: la UI y el cliente distinguen «hay que actualizar la versión» de «no verificable» |
| 409 `loadout_unavailable` (POST /battles y rules-check con topes de composición; P2-C, revisión 3) | para quien no es dueño ni staff del bot: «no se puede calcular su composición» sin moduleId, ranura ni catálogo; dueño y staff, el detalle del error del catálogo |
| WELCOME | el bot recibe sólo SUS módulos y, de cada uno, sólo propiedades de catálogo con efecto real o de validación (nunca el `ModuleSpec` entero); de sus aliados, sólo el id |

**Residual aceptado (ACCEPTED_RESIDUAL).** Es lo que se puede inferir de lo que sí es público a lo largo del tiempo. No se emite como dato y no justifica dejar salir un campo que se pueda quitar:

| Inferencia | De dónde sale |
|---|---|
| Trayectoria, velocidad máxima, aceleración y giro del casco | posiciones y rumbo públicos |
| Giro de la torreta | ángulo público de la torreta; la tasa es de la montura, pública (D-B2) |
| Cadencia de disparo | cada proyectil aparece en el frame público |
| Velocidad y alcance efectivo del proyectil | dos frames y la distancia a la que desaparece |
| Radio de una explosión visible | su efecto sobre el casco cuantizado de los vehículos cercanos |
| Impactos hasta destruir | `hullLevel` (cuantizado a 20 niveles) |
| Tamaño del vehículo | distancias de contacto en las colisiones |
| Posición de una mina | sólo en el instante en que explota (`mine_triggered`) |
| Que un sector TENÍA blindaje (D-B4) | `armorBroken` (`{ sector: true }`) aparece en el frame en que ese blindaje se rompe. Antes de romperse, un sector íntegro y uno sin blindaje son indistinguibles: nunca sale `false`, ni `{}`, ni hp/hpMax; las claves van en orden canónico fijo (front, left, right, rear), no derivado del blindaje |
| Aguante del blindaje de un sector (hp × reducción), acotado | el instante de la rotura: el atacante cuenta sus impactos en ese sector hasta que aparece `armorBroken` y acota cuánto absorbió. Es la misma clase de inferencia que «impactos hasta destruir» con `hullLevel`; el hp y la reducción exactos no salen |

**Masa y coste de composición (cerrado, D-B1=R2).** `POST /battles/rules-check` y el 422 `composition_invalid` (crear batalla) dan masa (kg) y coste (cr) exactos sólo de los bots PROPIOS del solicitante (staff, rol ≥ moderador: de todos). De un bot ajeno, también público, sólo «cumple»/«excede» y el límite (`figuresHidden:true`, sin `actual`/`excess` ni cifras en el mensaje). El total de un bando que contiene algún bot ajeno va sin cifras (restando las propias se obtendría lo ajeno); si todos los bots del bando son propios, o es staff, cifras exactas. Revisadas sin cifras ajenas: ficha del bot, versiones, torneos (sin topes de composición; su 409 de elegibilidad lleva veredicto, `reason` y `category` gruesa, ver la fila del 409) y elegibilidad. Residual: el «cumple/excede» repetido con composiciones distintas permite acotar por búsqueda binaria el coste de un bot ajeno frente a los topes; es inherente a poder componer. Aplica por separado a la masa y al coste (códigos de violación distintos) y, en un bando mixto, al umbral propio+ajeno. `rules-check` no crea batalla ni escribe, y no tiene cota de tasa propia (sólo la general de la API); un límite de tasa por usuario sólo ralentizaría la búsqueda (cuentas baratas), así que NO se añade: el límite real es que el resultado es un cumple/excede por bot, nunca la cifra. Fuga por error interno: revisados todos los `err.message` de `apps/api/src/{routes,services}`; los únicos que mezclan datos de un bot ajeno en una respuesta HTTP eran el 409 `loadout_unavailable` (cerrado) y el 409 de elegibilidad (cerrado en P2-B); el resto (rutas del propio dueño, mapa/ruleset, lanzador interno) no lleva datos de bots de terceros.

## Superficies abiertas conocidas

| Clase de problema | Estado | Deuda |
|---|---|---|
| Lectura anónima de replays a través del borde, al margen de la política de visibilidad | CERRADO (PR #158, incluida en el commit de producción RC5.5) | [TD-004](../roadmap/technical-debt.md#td-004) |
| Autorización de participantes en batallas y lectura de datos de bots privados ajenos | CERRADO (PR #152 y PR #178) | [TD-005](../roadmap/technical-debt.md#td-005) |
| Runtime con versiones anteriores a parches de seguridad y a los gates I/J | CERRADO: todos los servicios en la misma versión desde el 2026-12-31 | [TD-006](../roadmap/technical-debt.md#td-006) |
| Registro abierto con rol de desarrollador; límites por IP debilitados | CERRADO: el registro se puede cerrar desde la web y los límites usan la IP real (con `TRUST_PROXY_HOPS` acorde a los saltos) | [TD-012](../roadmap/technical-debt.md#td-012) |
| Listado anónimo de equipos con identificadores de usuarios | CERRADO | [TD-011](../roadmap/technical-debt.md#td-011) |
| Alta de miembros por correo: revelaba cuentas y no pedía consentimiento | CERRADO, desplegado el 2026-12-31 | [TD-041](../roadmap/technical-debt.md#td-041) |
| Información de infraestructura en el repositorio público | CERRADO (#404): el árbol está limpio y la CI lo vigila; el historial de git no se reescribe | [TD-008](../roadmap/technical-debt.md#td-008) |
| Garantías documentadas no cableadas (verificación de firma y suspensiones) | CERRADO: `artifactGuard` activo en el worker, que tampoco lanza una versión suspendida | [TD-015](../roadmap/technical-debt.md#td-015) |
| Pruebas que no detectan regresiones de seguridad | ABIERTO | [TD-018](../roadmap/technical-debt.md#td-018) |

Las vulnerabilidades se reportan al responsable del repositorio, no en issues públicos.

## Tests de seguridad

| Qué cubren | Ficheros |
|---|---|
| Autenticación | `apps/api/src/r24-auth.test.ts`, `auth.test.ts`, `proxy-trust.test.ts` |
| Límites compartidos | `r25-rate-limit-compartido.test.ts` |
| Fallo cerrado del ticket | `j-fail-closed-ticket.test.ts` |
| Rutas públicas | `h6-public-routes.test.ts` |
| Autorización de replays (matriz actor × batalla × recurso, enumeración, bandera pública) | `apps/api/src/td004-replay-access.test.ts` |
| Replay crudo restringido y proyección pública (matriz con bandera on/off, ausencia de semilla/comandos/radio/minas/loadout, no re-simulación, visor con la proyección) | `apps/api/src/pre1-replay-projection.test.ts` |
| Bypass del gateway con nginx real (conf del repo, API y replay-service reales) | `infrastructure/gateway/tests/replay-gateway.test.ts` (opt-in `S9_RUN_GATEWAY_SECURITY_E2E=1`, Docker; obligatorio en el job `functional-e2e / docker-e2e` de CI) |
| Sandbox | `apps/bot-manager/tests/sandbox-escape-suite.test.ts` y `tests/sandbox-escape/` |
| Análisis estático y secretos | `static-analysis`, `secret-scan` |
| Proxy de Docker y lanzamiento | `docker-proxy`, `cpu-ms`, `launch-guard`, `digest-guard`; contra Docker real `docker-proxy-docker.test.ts` (opt-in `S9_RUN_DOCKER_SANDBOX_E2E=1`) |
| Aislamiento de bot-manager | `infrastructure/tests/bot-manager-isolation.test.ts` |
| Escaneo del compose | `scan-compose.test.ts` |

Mutaciones medidas en la auditoría:
- cerrar `/replays/` en nginx: **0 rojos** (en la base; desde TD-004 la mutación pertinente es la inversa, re-exponerlo con `proxy_pass`: **5 rojos**, rc=1, en `replay-gateway.test.ts` y `replay-page-gateway-path.test.ts`);
- rebajar el rol de mapas: **0 rojos**;
- reserva y techo del Carril I: con rojos.

## Documentación relacionada

- [gateway.md](gateway.md) · [api.md](api.md) · [bots.md](bots.md) · [websocket.md](websocket.md) · [replays.md](replays.md) · [battles.md](battles.md)
- [docs/operations/readiness.md](../operations/readiness.md) · [docs/operations/docker-proxy.md](../operations/docker-proxy.md)
- [docs/roadmap/technical-debt.md](../roadmap/technical-debt.md)

## Verificación

| Afirmación | Estado | Fuente |
|---|---|---|
| Argon2id | CODE_VERIFIED | `apps/api/src/auth/passwords.ts:5` |
| JWT HS256, iss/aud, 15 min | CODE_VERIFIED | `apps/api/src/auth/tokens.ts:25,35-39,105-110` |
| Refresh de 14 d y 30 d absoluto | CODE_VERIFIED | `tokens.ts:26,32` |
| Cookie `httpOnly`, `Lax` | CODE_VERIFIED | `apps/api/src/routes/auth.ts:59-62` |
| Revocación de la familia al reutilizar | CODE_VERIFIED | `routes/auth.ts:234-257` |
| Registro con `user` + `developer`; registro cerrado y activación | CODE_VERIFIED + TEST | `apps/api/src/routes/auth.ts` (`register`), `apps/api/src/services/{registration,pending-accounts}.ts`; `apps/api/src/admin-web-lote-d.test.ts` |
| Recuperación sin canal | CODE_VERIFIED | `routes/auth.ts:384-420` |
| Roles y rango | CODE_VERIFIED | `apps/api/src/db/migrations.ts:20`; `openapi.ts:37`; `middleware/authenticate.ts:47`; `registry.ts:20-30` |
| Reparto de `x-min-role` | CODE_VERIFIED | `grep -o "x-min-role: [a-z_]*" apps/api/openapi.yaml \| sort \| uniq -c` |
| 8 `defineExtension` | CODE_VERIFIED | `grep -rn "defineExtension(" apps/api/src/routes` |
| Límites y bloqueo | CODE_VERIFIED | `apps/api/src/app.ts:126-151`; `middleware/shared-rate-limit.ts:118-121` |
| Cabeceras de la API | CODE_VERIFIED | `apps/api/src/middleware/context.ts:28-31` |
| Contenedor de bot restringido | CODE_VERIFIED | `infrastructure/docker-compose.yml`, servicio `bot-runtime-template` |
| Proxy de Docker: bind obligatorio que falla cerrado, control de cliente, allowlist de imágenes y propiedad por labels | CODE_VERIFIED + TEST (mutación: cada control retirado ⇒ rojo) | `apps/bot-manager/src/docker-proxy.ts`, `docker-proxy-config.ts`; `apps/bot-manager/tests/docker-proxy.test.ts`, `docker-proxy-docker.test.ts` |
| Frontera de privilegio del proxy: artefacto de root, preflight que falla ante cualquier pieza escribible por no root | TEST + CI | `infrastructure/tests/docker-proxy-privilege.test.ts`; `scripts/ci/assert-container-proxy-e2e.mjs` R11 |
| Secretos y consumidores | CODE_VERIFIED | `infrastructure/docker-compose.yml` (`secrets:` de cada servicio y bloque `secrets:`) |
| Clave HKDF de tickets | CODE_VERIFIED | `apps/api/src/auth/tokens.ts:92-97` |
| `POST /battles/{id}/run` no ejecuta: asegura el trabajo en la cola y responde 202 | CODE_VERIFIED (2027-01-01) | `apps/api/src/routes/battles.ts` (`runBattle`) |
| Autorización de replays (TD-004) | TEST_VERIFIED / RUNTIME_VERIFIED (entorno aislado) | `apps/api/src/replay-access.ts`; `td004-replay-access.test.ts`; `infrastructure/gateway/tests/replay-gateway.test.ts` |
| Mutaciones | RUNTIME_VERIFIED (en la auditoría) | auditoría del 2026-10-15, pasada 2 (evidencia interna; [resumen](../audits/2026-10-15/README.md)) |
