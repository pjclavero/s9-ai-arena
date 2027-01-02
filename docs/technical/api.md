# API de plataforma (REST)

## Resumen

La API (`apps/api`, Express) es la única puerta de escritura de la plataforma. Detrás del gateway se publica bajo **`/api/v1`**; nginx quita el prefijo antes de llegar al proceso. El contrato es `apps/api/openapi.yaml`: cada ruta se registra por su `operationId` y el **rol mínimo sale de `x-min-role`**, así que no se puede montar una ruta sin RBAC. Hay **8 extensiones** fuera del contrato, registradas con `defineExtension`.

Autenticación:

- *access token* JWT de 15 min, enviado como Bearer;
- *refresh token* rotatorio, también en la cookie httpOnly `s9_refresh`;
- TOTP opcional.

## Índice

- [Estructura](#estructura)
- [Autenticación y sesión](#autenticación-y-sesión)
- [Autorización (RBAC)](#autorización-rbac)
- [Convenciones](#convenciones)
- [Errores](#errores)
- [Recursos por área](#recursos-por-área)
- [Rutas del contrato no recogidas en las tablas anteriores](#rutas-del-contrato-no-recogidas-en-las-tablas-anteriores)
- [Extensiones fuera del contrato](#extensiones-fuera-del-contrato)
- [Límites de ritmo y cuotas](#límites-de-ritmo-y-cuotas)
- [Endpoints sin pantalla en la web](#endpoints-sin-pantalla-en-la-web)
- [Estado actual](#estado-actual)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

## Estructura

| Pieza | Fichero |
|---|---|
| Entrada | `src/server.ts`: `/healthz` y `/version` en un envolvente aparte; `trust proxy` = `TRUST_PROXY_HOPS` |
| App | `src/app.ts`: JSON ≤ 1 MB, contexto de petición (correlación), cabeceras de seguridad y CORS, autenticación, routers, 404 genérico y manejador de errores |
| Contrato | `openapi.yaml` + `src/openapi.ts` (carga y `ROLE_RANK`) |
| Registro | `src/registry.ts` (`defineOperation`, `defineExtension`, `rbacGuard`) |
| Routers | `src/routes/{auth,users,teams,bots,catalog,keys,admin,battles,battle-rules,standings,tournaments,maps,replays,runtime-settings,streaming,system}.ts` |
| Errores | `src/errors.ts` |

`servers` del contrato: `https://arena.example/api/v1`, un ejemplo.

## Autenticación y sesión

- **`POST /auth/register`**:
  - `{email, password (12-128, [política](security.md#política-de-contraseñas)), displayName ≤48}` → `201`;
  - **concede los roles `user` y `developer`**;
  - email duplicado: `409 email_taken`;
  - `409 email_taken` también si un administrador creó esa cuenta y su enlace sigue vivo;
  - el registro está abierto salvo que el ajuste `accounts.registration_open` lo cierre: entonces `403 registration_closed`, sin mirar los datos enviados. `GET /auth/registration` dice si está abierto.
- **`POST /auth/activate`**: `{token, password}` → `200 {email}`. Canjea el enlace de una cuenta creada por un administrador; no inicia sesión. `401` igual para un enlace caducado, usado, sustituido, revocado o inexistente; una contraseña rechazada (`400`) no lo gasta; 30 intentos/min por IP ([ADR-030](../adr/ADR-030-cuentas-creadas-por-un-administrador.md)).
- **`POST /auth/login`**:
  - `{email, password, totp?}` → `{accessToken, refreshToken, expiresIn}` y cookie `s9_refresh` (httpOnly, `SameSite=Lax`, `Secure` si la petición llegó por HTTPS);
  - errores: `401 Credenciales inválidas`; `401 Se requiere un código TOTP válido (2FA activo)`;
  - Argon2id con hash señuelo, para que el tiempo de respuesta no revele qué cuentas existen;
  - bloqueo por clave `IP|email` tras **20 fallos**, durante 15 min (`429`);
  - además, 60 intentos/min por IP.
  - La auditoría hizo 12 fallos seguidos y no obtuvo `429`, lo que encaja con el umbral de 20. La IP efectiva depende de `TRUST_PROXY_HOPS` ([security.md](security.md), [TD-012](../roadmap/technical-debt.md#td-012)).
- **`POST /auth/refresh`**:
  - acepta el token en el cuerpo o la cookie;
  - **rota** el token; reutilizar uno ya rotado revoca toda la familia;
  - vida deslizante de 14 días y absoluta de 30 días.
- **`POST /auth/logout`** (extensión): revoca la sesión de la cookie.
- **Otras**: `GET/DELETE /auth/sessions[/{id}]`, `POST/DELETE /auth/2fa`, `POST /auth/reset`.
  - `reset` es una extensión: canjea el token de recuperación (un solo uso, atómico, con límite por IP; cierra todas las sesiones).
  - **`POST /auth/recover` se retiró (ADM-3, contrato 0.27.0)**: creaba el token y lo descartaba, una vía rota. El token lo emite un administrador (`POST /admin/users/{userId}/recovery-token`) y se entrega fuera de banda; sin correo.
  - Un usuario **bloqueado** (`users.status = 'blocked'`) recibe 403 `account_blocked` en `login` (tras acertar la contraseña) y no puede refrescar.
- **Usuarios y recuperación (ADM-3, modelo de UN administrador)**: `GET /admin/users` (búsqueda y cursor, sin hashes ni secretos), `GET /admin/users/{userId}`, `PUT /admin/users/{userId}/status` y `POST /admin/users/{userId}/recovery-token` (ambos `x-reauth` y con límite por admin). Los hace UN admin sobre cualquier cuenta (también otro admin), sin aprobación de nadie; 409 `last_admin` si dejarían 0 admins activos. `PUT /users/{id}/roles`: reautenticación al conceder o quitar `admin` y anulación de los tokens de recuperación abiertos al cambiar roles; ver [known-issues](../roadmap/known-issues.md).
- **Verificación en dos pasos** (ACC-2FA, contrato 0.30.0):
  - apagada en Ajustes (`accounts.two_factor_enabled`, contrato 0.50.0), ninguna operación pide código; `setup`, `confirm`, `recovery-codes` y la baja responden `409 two_factor_off`, y `GET /users/me` da `twoFactorAvailable: false`;
  - `POST /auth/2fa/setup` `{password}` → `{otpauthUrl, secret, enrollmentToken, expiresIn}`; no activa nada; `401` sin contraseña válida; `409` si ya está activa; `429` tras 5 fallos;
  - `POST /auth/2fa/confirm` `{enrollmentToken, totp}` → `{recoveryCodes}` (una vez); `400` token caducado, manipulado o de otra sesión; `401` código inválido; `409` ya activa; `429` tras 5 fallos;
  - `POST /auth/2fa/recovery-codes` `{password, totp}` → `{recoveryCodes}`; invalida los anteriores; auditado como `auth.2fa.recovery_codes_regenerated` con `{count}`;
  - `DELETE /auth/2fa` comparte el límite de 5 fallos (`429`);
  - `POST /auth/2fa` (alta directa) está **retirada**: responde `410 enable2fa_removed` y no cambia la cuenta;
  - `GET /users/me` añade `recoveryCodesRemaining` con la 2FA activa;
  - todo código TOTP o de recuperación vale una sola vez, también en el login (**cambio de contrato** V1); un TOTP de un paso igual o anterior al último usado da `401 totp_code_reused`, que no suma a los bloqueos.
- **Cambio de contraseña**: `POST /auth/password` (extensión, rol `user`), con `{currentPassword, newPassword, totp?}`. Exige la contraseña actual (y el código, si la cuenta tiene 2FA), limita los fallos y cierra las demás sesiones.

## Autorización (RBAC)

Roles en orden de rango (`ROLES`, `migrations.ts:20`): `visitor < user < developer < team_captain < organizer < moderator < admin`. El rango es acumulativo: un rol superior hereda lo de los inferiores.

`rbacGuard`:

- con `x-min-role: visitor` deja pasar a anónimos;
- si hace falta sesión y no la hay, `401`;
- con rango insuficiente, `403 Requiere rol <rol>`.

La autorización por recurso va dentro de cada ruta (dueño del bot, capitán del equipo…). La matriz completa se consulta en `GET /system/rbac` (admin) y en la página `#/roles`.

## Convenciones

- **Paginación**: `?limit` (por defecto 20, máximo 100) y `?cursor` opaco (`created_at`+`id`), con `nextCursor` en la respuesta. Afecta a bots, batallas, mapas, torneos y equipos.
- **Transiciones** como acciones: `POST …/actions/{submit|publish|suspend|retire|clone|close-entries|dry-run|cancel}`.
- **Caché**: hay `Cache-Control` en las lecturas públicas (5–60 s; los replays, `immutable`).
- **Correlación**: cada respuesta de error incluye `correlationId`.

## Errores

Forma única (`errors.ts`): `{error: <código>, message, correlationId, …extra}`.

| HTTP | Código | Ejemplos |
|---|---|---|
| 400 | `bad_request` | «rulesetId desconocido», «JSON inválido», «name obligatorio (máx. 48)» |
| 401 | `unauthorized` | Sin credencial o credencial inválida |
| 403 | `forbidden` | «Requiere rol organizer», «Solo el dueño del bot puede hacer esto» |
| 404 | `not_found` | Recurso inexistente **o no visible** (no revela existencia); «Ruta no encontrada» |
| 409 | varios | `illegal_transition` (con `currentState`, `allowedTransitions`), `bot_not_published`, `email_taken`, `immutable`, `already_entered`, `invalid_state`, `bot_version_not_eligible` (con `notEligible`), `entries_not_eligible` (con `notEligibleEntries`), `not_enough_participants` (cerrar inscripciones con menos de 2; con `required`, `current`, `unit`), `tournament_not_cancellable`, `entries_closed` |
| 413 | `source_too_large` | Código > 10 MB |
| 422 | `loadout_invalid` (`violations`), `map_invalid` (`checks`) | Validadores del catálogo y de mapas |
| 429 | `too_many_requests` | Límites |
| 500 | `internal` | «Error interno»: excepciones no previstas, p. ej. importar el JSON del editor ([TD-010](../roadmap/technical-debt.md#td-010)) |

## Recursos por área

Rol mínimo según `x-min-role`. «anón.» = `visitor` sin credencial.

**Cuentas y usuarios**:

| Método y ruta | Rol |
|---|---|
| `POST /auth/register`, `/auth/login`, `/auth/refresh` | anón. |
| `GET /auth/registration`, `POST /auth/activate` | anón. (contrato 0.44.0) |
| `GET /auth/sessions`, `DELETE /auth/sessions/{sessionId}`, `POST/DELETE /auth/2fa`, `POST /auth/2fa/setup`, `POST /auth/2fa/confirm`, `POST /auth/2fa/recovery-codes` | user |
| `GET /users/me`, `PATCH /users/me` (sólo `displayName`) | user |
| `GET /users/{userId}` | anón. |
| `PUT /users/{userId}/roles` | admin |

**Equipos**:

| Método y ruta | Rol |
|---|---|
| `GET /teams` | anón. (expone `captainId` y `memberIds`, [TD-011](../roadmap/technical-debt.md#td-011)) |
| `POST /teams` | user |
| `GET/POST /teams/{teamId}/invitations`, `DELETE /teams/{teamId}/invitations/{invitationId}`, `PUT /teams/{teamId}/captain`, `DELETE /teams/{teamId}/members/{userId}` | team_captain (y ser el capitán, o admin) |
| `POST /teams/{teamId}/leave` | user (y ser miembro; el capitán, 409 `captain_required`) |
| `GET /users/me/team-invitations`, `POST /users/me/team-invitations/{invitationId}/accept` y `/decline` | user (sólo las dirigidas a su correo; aceptar exige el código, [ADR-035](../adr/ADR-035-invitaciones-a-equipos.md)) |

**Bots** ([bots.md](bots.md)):

| Método y ruta | Rol |
|---|---|
| `GET /bots`, `GET /bots/{botId}`, `GET /bots/{botId}/versions` | anón. (filtrado por visibilidad) |
| `POST /bots`, `PATCH /bots/{botId}`, `POST /bots/{botId}/loadouts` | user (dueño) |
| `POST /bots/{botId}/versions` (multipart) | developer |
| `GET /bots/{botId}/versions/{version}/source` | user (reglas de visibilidad del código) |
| `POST …/versions/{version}/actions/submit` y `…/publish` | developer |
| `POST …/actions/retire` | developer |
| `POST …/actions/suspend` | moderator |
| `GET /builds/{buildId}` | developer |

**Catálogo** ([equipment.md](equipment.md)):

| Método y ruta | Rol |
|---|---|
| `GET /catalog/versions`, `GET /catalog/{catalogVersion}/modules` | anón. |
| `POST /catalog/versions` | admin |
| `GET/PUT /admin/platform-rules`, `POST /admin/platform-rules/preview` | admin (contrato 0.45.0: presupuesto y categorías prohibidas; guardar exige la `revision` de la vista previa, 409 `version_conflict`; [ADR-031](../adr/ADR-031-reglas-de-plataforma.md)) |

**Mapas** ([maps.md](maps.md)):

| Método y ruta | Rol |
|---|---|
| `GET /maps`, `GET /maps/{mapId}/versions/{version}` | anón. |
| `POST /maps`, `POST /maps/drafts` | user |
| `POST /maps/generate`, `POST …/actions/publish` | organizer |
| `PUT /maps/{mapId}/versions/{version}` | admin (siempre 409) |

**Torneos y clasificación** ([tournaments.md](tournaments.md)):

| Método y ruta | Rol |
|---|---|
| `GET /tournaments`, `GET /tournaments/{id}/matches`, `GET /tournaments/{id}/team-standings` | anón. |
| `POST /tournaments`, `POST …/actions/close-entries`, `POST …/actions/dry-run`, `POST …/actions/cancel` | organizer (y ser quien creó el torneo, o staff: `canManageTournament`) |
| `POST /tournaments/{id}/entries` | user (en un torneo por invitación, con `invitationToken` válido: [tournament-invitations.md](tournament-invitations.md)) |
| `PUT /tournaments/{id}/enrollment`, `GET`/`POST`/`DELETE /tournaments/{id}/invitation` | organizer (y ser quien creó el torneo, o staff: `canManageTournament`); V1 invitación, contrato 0.28.0 |
| `POST /tournaments/{id}/invitation/check` | user (comprueba un enlace; no inscribe) |
| `GET /standings`, `GET /bots/{botId}/rating-history` | anón. |

**Batallas, espectador y replays** ([battles.md](battles.md), [websocket.md](websocket.md), [replays.md](replays.md)):

| Método y ruta | Rol |
|---|---|
| `GET /battles`, `GET /battles/{battleId}`, `GET /battles/{battleId}/audit`, `GET /battles/{battleId}/stats` | anón. (la semilla, sólo con la batalla terminada: [regla](tournaments.md#cuándo-se-publican-las-semillas)) |
| `POST /battles` | user |
| `POST /battles/{battleId}/run` | user |
| `POST /battles/{battleId}/spectate-ticket` | anón. (404 sin sesión con la bandera apagada) |
| `GET /replays/{battleId}` | anón. (cuota) para leer; el fichero crudo sólo a `moderator`/`admin` o al dueño de todos los bots ([PRE-1](replays.md#replay-crudo-y-proyección-pública-pre-1)); el resto, 404 |
| `GET /replays/{battleId}/index`, `GET /replays/{battleId}/segment`, `POST /replays/{battleId}/verify` | anón. (cuota); sin acceso al crudo, índice y segmentos proyectados |
| `GET /public/battles/live`, `GET /public/battles/{battleId}` | anón. (ajuste de runtime «espectador público»; `S9_PUBLIC_SPECTATE_ENABLED` es sólo el valor inicial) |
| `GET /public/replays`, `GET /public/replays/{battleId}`, `GET /public/replays/{battleId}/download` | anón. (ajuste de runtime «replays públicos»; `S9_PUBLIC_REPLAYS_ENABLED` es sólo el valor inicial) |

**Administración** ([../user/administration.md](../user/administration.md)):

| Método y ruta | Rol |
|---|---|
| `GET /admin/security-findings` | admin |
| `GET /admin/pending-accounts`, `POST /admin/pending-accounts`, `POST/DELETE /admin/pending-accounts/{accountId}/link` | admin (contrato 0.44.0: cuentas sin activar y su enlace; el token sólo sale en la respuesta que lo genera) |
| `GET /admin/audit-log` | admin (contrato 0.43.0: filtros `action`, `actor`, `from` y `to`; sigue siendo una lista, cada entrada lleva su `cursor` y el detalle sale por lista permitida, [ADR-029](../adr/ADR-029-lo-que-la-web-ensena-de-auditoria-y-versiones.md)) |
| `GET /admin/platform-checks` | admin (sólo lectura: versiones de los servicios y comprobaciones; lo que la API no puede saber sale `not_checkable`) |
| `GET /system/status`, `GET /system/rbac` | admin |
| `GET /admin/settings/public-access`, `PATCH /admin/settings/public-access` | admin (MG, contrato 0.18.0: espectador y replays públicos en caliente, auditados; la fila `app_runtime_settings` manda sobre el entorno) |
| `GET /admin/settings`, `PATCH /admin/settings` | admin (ADM-1, contrato 0.26.0: ajustes del sistema de un registro en código; validación en servidor, techo del entorno, versión optimista, auditoría atómica; cada clave indica si requiere reinicio) |
| `POST/GET /admin/operations`, `GET /admin/operations/{id}`, `POST …/confirm`, `POST …/cancel` | admin (ADM-1: órdenes de tipos cerrados con confirmación en dos pasos: token de un solo uso, frase literal, reautenticación y límite de intentos; las irreversibles las aprueba otro admin desde su propia sesión, sin token) |
| `GET /admin/streaming`, `PUT …/settings`, `PUT/DELETE …/credentials/{platform}`, `PUT …/ingests/{platform}`, `GET …/destinations`, `GET …/target`, `POST …/test`, `POST …/start`, `POST …/restart`, `POST …/stop`, `GET …/recordings`, `POST …/retention`, `GET …/audit` | admin (administración de la emisión; ver [streaming.md](../operations/streaming.md)) |

## Rutas del contrato no recogidas en las tablas anteriores

Las tablas de «Recursos por área» se escribieron sobre `27f70bb` (octubre de 2026) y se han ido ampliando. El contrato `apps/api/openapi.yaml` tiene hoy 274 operaciones (versión 0.52.0, 2027-01-02); ésta es la lista de las que no aparecen arriba. El rol mínimo sale de `x-min-role`. El contrato manda sobre este documento. Las de competición se explican en [temporadas](seasons.md), [campeonatos](championships.md), [puntos](competition-scoring.md), [Elo](rating-scopes.md), [resultados anulados](champion-review.md), [alineaciones](lineups.md), [mapas, bandos y salida](deployment.md) y [memoria](bot-memory.md). Las de ensayo, en [trial-catalog.md](trial-catalog.md).

| operationId | Método y ruta | Rol mínimo |
|---|---|---|
| `addTeamBot` | `POST /teams/{teamId}/bots` | user |
| `removeTeamBot` | `DELETE /teams/{teamId}/bots/{botId}` | user |
| `publishTeamBots` | `POST /teams/{teamId}/actions/publish-bots` | user (miembro; cada bot sólo si eres su dueño; retirados → `retired`; `expectBotIds` → 409 `team_bots_changed` si cambió el conjunto · #255, contrato 0.17.0) |
| `getBotVersionFiles` | `GET /bots/{botId}/versions/{version}/files` | user |
| `getBotVersionArtifact` | `GET /bots/{botId}/versions/{version}/artifact` | visitor |
| `diffBotVersions` | `GET /bots/{botId}/versions/{version}/diff` | user |
| `cloneBotVersion` | `POST /bots/{botId}/versions/{version}/actions/clone` | developer |
| `submitBotVersion` | `POST /bots/{botId}/versions/{version}/actions/submit` | developer |
| `publishBotVersion` | `POST /bots/{botId}/versions/{version}/actions/publish` | developer |
| `suspendBotVersion` | `POST /bots/{botId}/versions/{version}/actions/suspend` | moderator |
| `retireBotVersion` | `POST /bots/{botId}/versions/{version}/actions/retire` | developer |
| `getMapVersionContent` | `GET /maps/{mapId}/versions/{version}/content` | visitor |
| `publishMapVersion` | `POST /maps/{mapId}/versions/{version}/actions/publish` | user |
| `listRulesets` | `GET /rulesets` | visitor |
| `enterTournament` | `POST /tournaments/{tournamentId}/entries` | user |
| `closeEntries` | `POST /tournaments/{tournamentId}/actions/close-entries` | organizer |
| `excludeTournamentEntry` | `POST /tournaments/{tournamentId}/entries/{entryId}/actions/exclude` | user |
| `dryRunTournament` | `POST /tournaments/{tournamentId}/actions/dry-run` | organizer |
| `getTournamentDryRun` | `GET /tournaments/{tournamentId}/actions/dry-run` | organizer (y ser quien creó el torneo, o staff; última simulación y su informe) |
| `listTournamentMatches` | `GET /tournaments/{tournamentId}/matches` | visitor |
| `checkBattleRules` | `POST /battles/rules-check` | user |
| `getReplayIndex` | `GET /replays/{battleId}/index` | visitor |
| `getReplaySegment` | `GET /replays/{battleId}/segment` | visitor |
| `getTeamStandings` | `GET /tournaments/{tournamentId}/team-standings` | visitor |
| `getPlatformChecks` | `GET /admin/platform-checks` | admin |
| `getBotVersionEligibilityInventory` | `GET /admin/bot-version-eligibility` | admin |
| `getTeam` | `GET /teams/{teamId}` | visitor |
| `updateTeam` | `PATCH /teams/{teamId}` | team_captain |
| `setBotVersionCodeVisibility` | `PUT /bots/{botId}/versions/{version}/code-visibility` | user |
| `enterTournamentTeam` | `POST /tournaments/{tournamentId}/team-entries` | user (inscripción atómica de un equipo completo, #290) |
| `listTeamEntryConsents` | `GET /tournaments/{tournamentId}/team-consents` | user |
| `putTeamEntryConsent` | `PUT /tournaments/{tournamentId}/team-consents/{botId}` | user (autorización del dueño del bot) |
| `deleteTeamEntryConsent` | `DELETE /tournaments/{tournamentId}/team-consents/{botId}` | user |
| `cancelTournament` | `POST /tournaments/{tournamentId}/actions/cancel` | organizer (dueño del torneo o staff, #289) |
| `setTournamentEnrollment` | `PUT /tournaments/{tournamentId}/enrollment` | organizer (dueño del torneo o staff; sólo draft/open) |
| `getTournamentInvitation` | `GET /tournaments/{tournamentId}/invitation` | organizer (dueño del torneo o staff; nunca devuelve el token) |
| `createTournamentInvitation` | `POST /tournaments/{tournamentId}/invitation` | organizer (dueño del torneo o staff; token una sola vez) |
| `revokeTournamentInvitation` | `DELETE /tournaments/{tournamentId}/invitation` | organizer (dueño del torneo o staff) |
| `checkTournamentInvitation` | `POST /tournaments/{tournamentId}/invitation/check` | user |
| `revokeOtherSessions` | `POST /auth/sessions/revoke-others` | user |
| `getRecoveryKitStatus` | `GET /auth/recovery-kit` | admin |
| `regenerateRecoveryKit` | `POST /auth/recovery-kit` | admin |
| `redeemRecoveryKit` | `POST /auth/recovery-kit/redeem` | visitor |
| `getSetupStatus` | `GET /setup/status` | visitor |
| `createFirstAdmin` | `POST /setup/admin` | visitor |
| `declineTeamInvitation` | `POST /users/me/team-invitations/{invitationId}/decline` | user |
| `reinstateBotVersion` | `POST /bots/{botId}/versions/{version}/actions/reinstate` | moderator |
| `setMapVersionRetirement` | `PUT /maps/{mapId}/versions/{version}/retirement` | admin |
| `setCatalogVersionStatus` | `PUT /admin/catalog/{catalogVersion}/status` | admin |
| `exportReplay` | `GET /replays/{battleId}/export` | visitor |
| `confirmAdminOperation` | `POST /admin/operations/{id}/confirm` | admin |
| `cancelAdminOperation` | `POST /admin/operations/{id}/cancel` | admin |
| `revokeUserSessions` | `POST /admin/users/{userId}/sessions/revoke` | admin |
| `replayCleanup` | `POST /admin/replays/cleanup` | admin |
| `getReplayCleanupPlanItems` | `GET /admin/replays/cleanup/plans/{id}/items` | admin |
| `getReplayJanitorStatus` | `GET /admin/replays/janitor` | admin |
| `listAdminReplays` | `GET /admin/replays` | admin |
| `getReplayStorageUsage` | `GET /admin/replays/usage` | admin |
| `deleteAdminReplay` | `DELETE /admin/replays/{battleId}` | admin |
| `restoreAdminReplay` | `POST /admin/replays/{battleId}/restore` | admin |
| `purgeAdminReplay` | `POST /admin/replays/{battleId}/purge` | admin |
| `protectAdminReplay` | `POST /admin/replays/{battleId}/protect` | admin |
| `unprotectAdminReplay` | `POST /admin/replays/{battleId}/unprotect` | admin |
| `getMaintenanceStatus` | `GET /maintenance` | visitor |
| `setMaintenanceMode` | `PUT /admin/maintenance` | admin |
| `getAdminResetStatus` | `GET /admin/maintenance/reset` | admin |
| `previewAdminReset` | `POST /admin/maintenance/reset` | admin |
| `confirmAdminReset` | `POST /admin/maintenance/reset/{id}/confirm` | admin |
| `cancelAdminReset` | `POST /admin/maintenance/reset/{id}/cancel` | admin |
| `getAdminBackups` | `GET /admin/backups` | admin |
| `getAdminBackupOperation` | `GET /admin/backups/operations/{id}` | admin |
| `runAdminBackup` | `POST /admin/backups/run` | admin |
| `verifyAdminBackup` | `POST /admin/backups/verify` | admin |
| `rehearseAdminRestore` | `POST /admin/backups/rehearsal` | admin |
| `restoreAdminBackup` | `POST /admin/backups/restore` | admin |
| `listAdminBattles` | `GET /admin/battles` | admin |
| `cancelAdminBattle` | `POST /admin/battles/{battleId}/cancel` | admin |
| `listAdminJobs` | `GET /admin/jobs` | admin |
| `getAdminJob` | `GET /admin/jobs/{jobId}` | admin |
| `requeueAdminJob` | `POST /admin/jobs/{jobId}/requeue` | admin |
| `discardAdminJob` | `POST /admin/jobs/{jobId}/discard` | admin |
| `getTournamentStuckReport` | `GET /admin/tournaments/{tournamentId}/stuck` | admin |
| `unstickAdminTournament` | `POST /admin/tournaments/{tournamentId}/unstick` | admin |
| `retryAdminTournamentSchedule` | `POST /admin/tournaments/{tournamentId}/schedule/retry` | admin |
| `cancelAdminTournament` | `POST /admin/tournaments/{tournamentId}/cancel` | admin |
| `getAdminOverview` | `GET /admin/overview` | admin |
| `getStreamingAdmin` y las demás de `/admin/streaming…` | ver la tabla «Administración» | admin |
| `getBaseTrialCatalog` | `GET /trial/base-catalog` | user |
| `listTrialCatalogs` | `GET /trial/catalogs` | user |
| `createTrialCatalog` | `POST /trial/catalogs` | user |
| `getTrialCatalog` | `GET /trial/catalogs/{catalogId}` | user |
| `createTrialCatalogVersion` | `POST /trial/catalogs/{catalogId}/versions` | user |
| `listBotVehicles` | `GET /bots/{botId}/vehicles` | user |
| `createBotVehicle` | `POST /bots/{botId}/vehicles` | user |
| `getBattleVehicles` | `GET /battles/{battleId}/vehicles` | user |
| `listSeasons` | `GET /seasons` | visitor |
| `listAdminSeasons` | `GET /admin/seasons` | admin |
| `createSeason` | `POST /admin/seasons` | admin |
| `updateSeason` | `PATCH /admin/seasons/{seasonId}` | admin |
| `previewSeasonAction` | `POST /admin/seasons/{seasonId}/preview` | admin |
| `activateSeason` | `POST /admin/seasons/{seasonId}/activate` | admin |
| `closeSeason` | `POST /admin/seasons/{seasonId}/close` | admin |
| `convertSeason` | `POST /admin/seasons/{seasonId}/convert` | admin |
| `setTournamentSeason` | `PUT /tournaments/{tournamentId}/season` | organizer |
| `previewBattleAnnulment` | `POST /admin/battles/{battleId}/annul/preview` | admin |
| `annulBattle` | `POST /admin/battles/{battleId}/annul` | admin |
| `retryRatingReturn` | `POST /admin/battles/{battleId}/annul/retry` | admin |
| `getChampionReview` | `GET /admin/tournaments/{tournamentId}/champion` | admin |
| `decideChampion` | `POST /admin/tournaments/{tournamentId}/champion` | admin |
| `listChampionships` | `GET /championships` | visitor |
| `createChampionship` | `POST /championships` | admin |
| `getChampionship` | `GET /championships/{championshipId}` | visitor |
| `updateChampionship` | `PATCH /championships/{championshipId}` | admin |
| `setChampionshipState` | `POST /championships/{championshipId}/state` | admin |
| `setChampionshipTournaments` | `PUT /championships/{championshipId}/tournaments` | admin |
| `setChampionshipRules` | `PUT /championships/{championshipId}/rules` | admin |
| `getChampionshipTable` | `GET /championships/{championshipId}/table` | visitor |
| `listRuleTemplates` | `GET /rule-templates` | organizer |
| `previewRuleTemplate` | `POST /rule-templates/preview` | organizer |
| `importRuleTemplate` | `POST /rule-templates/import` | organizer |
| `getRuleTemplate` | `GET /rule-templates/{templateId}` | organizer |
| `duplicateRuleTemplate` | `POST /rule-templates/{templateId}/duplicate` | organizer |
| `createRuleTemplateVersion` | `POST /rule-templates/{templateId}/versions` | organizer |
| `setRuleTemplateArchived` | `PUT /rule-templates/{templateId}/archive` | organizer |
| `exportRuleTemplate` | `GET /rule-templates/{templateId}/export` | organizer |
| `getTournamentRules` | `GET /tournaments/{tournamentId}/rules` | visitor |
| `setTournamentRules` | `PUT /tournaments/{tournamentId}/rules` | organizer |
| `getTournamentPointsTable` | `GET /tournaments/{tournamentId}/points-table` | visitor |
| `listRatings` | `GET /ratings` | visitor |
| `getRatingHistory` | `GET /ratings/history` | visitor |
| `listRatingProfiles` | `GET /admin/rating-profiles` | admin |
| `createRatingProfile` | `POST /admin/rating-profiles` | admin |
| `updateRatingProfile` | `PUT /admin/rating-profiles/{profileId}` | admin |
| `deleteRatingProfile` | `DELETE /admin/rating-profiles/{profileId}` | admin |
| `assignRatingProfile` | `PUT /admin/rating-seasons/{seasonId}` | admin |
| `compareRatings` | `GET /admin/ratings/compare` | admin |
| `getRosterPolicy` | `GET /tournaments/{tournamentId}/roster-policy` | visitor |
| `putRosterPolicy` | `PUT /tournaments/{tournamentId}/roster-policy` | organizer |
| `getMatchLineups` | `GET /tournaments/{tournamentId}/matches/{matchId}/lineups` | visitor |
| `getTeamLineups` | `GET /tournaments/{tournamentId}/teams/{teamId}/lineups` | user |
| `putTeamReserves` | `PUT /tournaments/{tournamentId}/teams/{teamId}/roster` | team_captain |
| `addRosterBotVersion` | `POST /tournaments/{tournamentId}/teams/{teamId}/roster/{botId}/versions` | user |
| `putDefaultLineup` | `PUT /tournaments/{tournamentId}/teams/{teamId}/lineups/default` | team_captain |
| `putMatchLineup` | `PUT /tournaments/{tournamentId}/teams/{teamId}/lineups/{matchId}` | team_captain |
| `deleteMatchLineup` | `DELETE /tournaments/{tournamentId}/teams/{teamId}/lineups/{matchId}` | team_captain |
| `listLineupPresets` | `GET /teams/{teamId}/lineup-presets` | user |
| `putLineupPreset` | `PUT /teams/{teamId}/lineup-presets` | team_captain |
| `deleteLineupPreset` | `DELETE /teams/{teamId}/lineup-presets/{presetId}` | team_captain |
| `listFormations` | `GET /formations` | user |
| `createFormation` | `POST /formations` | user |
| `updateFormation` | `PUT /formations/{formationId}` | user |
| `deleteFormation` | `DELETE /formations/{formationId}` | user |
| `getTournamentMapPolicy` | `GET /tournaments/{tournamentId}/map-policy` | visitor |
| `setTournamentMapPolicy` | `PUT /tournaments/{tournamentId}/map-policy` | organizer |
| `listTournamentSetups` | `GET /tournaments/{tournamentId}/setups` | user |
| `saveTournamentSetup` | `PUT /tournaments/{tournamentId}/setups/{participantId}` | user |
| `listTournamentMapDecisions` | `GET /tournaments/{tournamentId}/map-decisions` | visitor |
| `getBattleDeployment` | `GET /battles/{battleId}/deployment` | visitor |
| `getMemorySettings` | `GET /memory/settings` | user |
| `updateMemorySettings` | `PUT /memory/settings` | admin |
| `getTournamentMemoryPolicy` | `GET /tournaments/{tournamentId}/memory-policy` | user |
| `setTournamentMemoryPolicy` | `PUT /tournaments/{tournamentId}/memory-policy` | organizer |
| `listMemorySpaces` | `GET /memory/spaces` | user |
| `getMemorySpace` | `GET /memory/spaces/{spaceId}` | user |
| `deleteMemorySpace` | `DELETE /memory/spaces/{spaceId}` | user |
| `useMemoryBranch` | `PUT /memory/spaces/{spaceId}/practice` | user |
| `updateMemorySnapshot` | `PATCH /memory/snapshots/{snapshotId}` | user |
| `deleteMemorySnapshot` | `DELETE /memory/snapshots/{snapshotId}` | user |
| `exportMemory` | `GET /memory/snapshots/{snapshotId}/export` | user |
| `branchMemory` | `POST /memory/snapshots/{snapshotId}/branches` | user |
| `importMemory` | `POST /memory/import` | user |
| `compareMemory` | `GET /memory/compare` | user |
| `listMemoryJournal` | `GET /memory/journal` | user |
| `clearMemoryJournal` | `DELETE /memory/journal` | user |

## Extensiones fuera del contrato

Están registradas con `defineExtension` y **no aparecen en `openapi.yaml`**. El test de conformidad las admite como extensiones documentadas.

| operationId | Método y ruta | Rol |
|---|---|---|
| `logout` | `POST /auth/logout` | visitor |
| `changePassword` | `POST /auth/password` | user |
| `resetPassword` | `POST /auth/reset` | visitor |
| `getSigningPublicKey` | `GET /keys/artifact-signing` | visitor |
| `listBotLoadouts` | `GET /bots/{botId}/loadouts` | user |
| `listBotVersionBuilds` | `GET /bots/{botId}/versions/{version}/builds` | user |
| `getTournament` | `GET /tournaments/{tournamentId}` | visitor |
| `listTournamentBattles` | `GET /tournaments/{tournamentId}/battles` | visitor |

Fuera de `createApp`, en el envolvente: `GET /healthz` y `GET /version` (este último no se publica en el servidor TLS del gateway; ver [gateway.md](gateway.md)). `GET /metrics` sólo existe con la bandera de métricas.

## Límites de ritmo y cuotas

Los contadores se guardan en la tabla `api_usage`, compartidos entre réplicas.

| Ámbito | Límite |
|---|---|
| Registro | 30/min por IP (`limits.registrations_per_minute`) |
| Login | 60/min por IP (`limits.logins_per_minute`); bloqueo tras 20 fallos por IP+email (`limits.login_failures`) |
| Refresh | 60/min |
| `POST /bots/{id}/versions` y `submit` | 60/hora cada uno (`limits.bot_versions_per_hour`) |
| Crear un torneo | 10 partidas por enfrentamiento y 150 batallas (`tournaments.max_rounds_per_pairing`, `tournaments.max_battles`; [ADR-032](../adr/ADR-032-tamano-de-los-torneos.md)) |
| Rutas públicas anónimas | Cuota por ruta (300/hora por defecto), sólo para anónimos |

## Endpoints sin pantalla en la web

La lista vigente, con lo que falta y lo que no necesita pantalla, está en [pending-features.md](../roadmap/pending-features.md#administración-desde-la-web). Mapa completo de páginas a endpoints en [frontend.md](frontend.md#mapa-de-páginas--endpoints).

## Estado actual

- **FUNCIONA ACTUALMENTE**: contrato con RBAC, autenticación con rotación de refresh, paginación y validaciones.
- **PARCIAL**: no hay transporte de correo (decisión de producto: la recuperación usa un token que entrega el administrador).
- **PENDIENTE**: incorporar las extensiones al contrato. La costura `rulesetId` está cerrada ([TD-003](../roadmap/technical-debt.md#td-003)).

## Documentación relacionada

- Técnica: [frontend.md](frontend.md), [battles.md](battles.md), [bots.md](bots.md), [maps.md](maps.md), [tournaments.md](tournaments.md), [replays.md](replays.md), [websocket.md](websocket.md)
- Arquitectura (A): [security.md](security.md), [gateway.md](gateway.md), [database.md](database.md), [services.md](services.md)
- Operación (C): [configuration.md](../operations/configuration.md)
- Usuario: [Cuentas](../user/accounts.md), [Administración](../user/administration.md)

## Verificación

Verificado contra `27f70bb`.

| Afirmación | Estado | Evidencia |
|---|---|---|
| Rutas y roles del contrato (tablas anteriores) | CODE_VERIFIED | `apps/api/openapi.yaml` (operaciones con `x-min-role` volcadas con un script) |
| El rol mínimo sale del contrato | CODE_VERIFIED | `apps/api/src/registry.ts:20-60` |
| Rutas del contrato que faltan en las tablas (0.52.0, 274 operaciones) | CODE_VERIFIED (2027-01-02) | contraste por script de las operaciones de `apps/api/openapi.yaml` con este documento |
| Los endpoints «sin pantalla» (lista corregida el 2026-11-20: ya tienen pantalla bots, borradores de mapa, auditoría y estadísticas de batalla, quitar miembro y la emisión) | CODE_VERIFIED (`80f4952`) | llamadas `api(...)` de `apps/web/src` |
| 8 extensiones con `defineExtension` | CODE_VERIFIED | `grep -rn "defineExtension(" apps/api/src/routes` |
| Prefijo `/api/v1` quitado por nginx | CODE_VERIFIED | `infrastructure/gateway/nginx-behind-proxy.conf:72-76` |
| Registro con `user`+`developer`, que se puede cerrar | CODE_VERIFIED + TEST | `apps/api/src/routes/auth.ts` (`register`); `apps/api/src/admin-web-lote-d.test.ts` |
| Bloqueo tras 20 fallos y límites de ritmo | CODE_VERIFIED | `apps/api/src/middleware/shared-rate-limit.ts:115-155`; `apps/api/src/app.ts:126-151` |
| 12 fallos sin 429 | RUNTIME_VERIFIED | Auditoría 2026-10-15, B pasada 2 §5 |
| Rotación de refresh con revocación de familia | CODE_VERIFIED / RUNTIME_VERIFIED | `routes/auth.ts:229-292`; auditoría B p2 §5 |
| TTL 15 min, 14 días y 30 días; cookie `s9_refresh` | CODE_VERIFIED | `apps/api/src/auth/tokens.ts:25-32`; `routes/auth.ts:35,57-69` |
| Forma de los errores y 500 genérico | CODE_VERIFIED | `apps/api/src/errors.ts`; `app.ts:175-194` |
| Paginación con `limit` 20/100 | CODE_VERIFIED | `apps/api/src/serialize.ts:58-62` |
| Cuota anónima 300/hora | CODE_VERIFIED | `apps/api/src/middleware/anon-quota.ts:15-20` |
