# Problemas conocidos — S9 AI Arena

## Resumen

**Limitaciones conocidas de V1 0.5.0**: síntomas vigentes que puede ver un **usuario** o un **operador**,
con su causa resumida y la entrada de deuda que los sigue. La causa técnica completa está en
[technical-debt.md](technical-debt.md).

- Revisado el 2026-12-23 contra `main` (`60acf35d`, V1 0.5.0 desplegada).
- Los síntomas de la auditoría de octubre que ya están resueltos se han archivado en
  [../history/status/known-issues-2026-10.md](../history/status/known-issues-2026-10.md).
- «Sin re-comprobar» = viene de una auditoría anterior y ningún cambio posterior de `main` lo cita.

## Índice

- [Usuario web](#usuario-web)
- [Operador](#operador)
- [Documentación relacionada](#documentación-relacionada)
- [Verificación](#verificación)

## Usuario web

| Síntoma | Causa resumida | Deuda |
|---|---|---|
| Los replays de batallas jugadas **antes de 0.5.0** aparecen «sin replay» | 0.5.0 sólo reproduce el formato S9R/1; el formato anterior no se convierte (decisión D-OP-30). Los ficheros no se borran | (decisión, sin deuda) |
| Si olvidas la contraseña no llega ningún correo: un administrador te da un token de recuperación de un solo uso (caduca a los 30 min) por un canal aparte; también puede restablecer tu 2FA | la plataforma no envía correo; el registro sigue abierto | [TD-012](technical-debt.md#td-012) |
| No se pueden crear batallas de captura de bandera (la web no ofrece el modo; `POST /battles` y `POST /battles/rules-check` responden 400 `mode_disabled`). Las ya existentes y sus replays siguen visibles | bloqueo **temporal** mientras CTF no esté corregido y validado; se levanta con `S9_CTF_PRACTICE_ENABLED=1` y, desde #383 (sin desplegar), en **Administración → Ajustes** | (temporal) |
| Captura de bandera y control de zona no se admiten en torneos: `POST /tournaments` responde 400 `tournament_mode_not_allowed`. Los torneos antiguos con esos modos siguen visibles pero no avanzan (cierre 409, calendario a revisión; se pueden cancelar) | los bandos del torneo son A/B y los mapas CTF usan red/blue; el mapa por defecto no tiene zonas. Fuera de V1 | [TD-070](technical-debt.md#td-070) |
| En producción, no se puede cerrar un torneo con una inscripción que ha dejado de ser elegible, y el organizador no puede excluirla desde la web | corregido en `main` (#377), sin desplegar: la ficha del torneo la enseña y permite excluirla | W-01 en [pending-features.md](pending-features.md#administración-desde-la-web) |
| Si un moderador suspende una versión de tu bot, no ves el motivo | el motivo queda en la auditoría, pero la web no se lo muestra al dueño | (P3, post-V1) |
| El filtro «Abortada o con incidencia» de los replays no muestra las batallas detenidas por el límite técnico | el filtro no incluye `technical_limit` | [TD-071](technical-debt.md#td-071) |
| Un error de filtro al paginar se presenta como «cursor inválido» | el cursor se hace responsable de cualquier error de conversión | [TD-067](technical-debt.md#td-067) |
| Un doble clic en «Crear bot» puede dar un error | carrera con `UNIQUE(owner_id, name)` (sin re-comprobar) | [TD-013](technical-debt.md#td-013) |
| Al añadir un miembro por email, el mensaje revela si la cuenta existe | alta inmediata sin invitación (sin re-comprobar) | [TD-041](technical-debt.md#td-041) |
| No se puede **borrar** un mapa ni una versión de mapa; un administrador sí puede **retirar** una versión publicada para que deje de elegirse | la plataforma no borra mapas (las batallas y replays que los usan seguirían apuntando a ellos) | [TD-042](technical-debt.md#td-042) |
| Un replay que superó el tope de grabación (`recording_limit`) no se reproduce ni se verifica: el visor responde «sin replay» y `verify` da `matches:false` (`truncated`); sigue descargable para quien tenga acceso | la batalla superó `replays.limits.max_bytes_per_battle` (64 MiB por defecto) y el replay quedó truncado; reproducir un truncado queda fuera de V1 | (post-V1) |
| **Cambio de contrato (ADM-3):** un solo administrador gestiona toda la plataforma desde la web; ninguna operación pide un segundo admin. Las sensibles piden reautenticación (contraseña y TOTP si lo tiene) y quedan en la auditoría. Nunca puede quedar 0 admins activos (409 `last_admin`) | decisión del operador | (decisión, sin deuda) |
| **Cambio de contrato (ACC-2FA):** cada código TOTP vale UNA vez por usuario y paso de 30 s; repetirlo da 401 `totp_code_reused`. Dos acciones sensibles en menos de 30 s necesitan dos códigos distintos. El alta de 2FA es `POST /auth/2fa/setup` + `POST /auth/2fa/confirm` (`POST /auth/2fa` responde 410) | anti-replay del segundo factor | (decisión, sin deuda) |
| **Cambio de contrato (torneos por invitación):** en un torneo `invitation`, inscribir sin el `invitationToken` vigente da 403 `invitation_required` / `invitation_invalid`. Todos los torneos se siguen listando | decisión del operador ([tournament-invitations.md](../technical/tournament-invitations.md)) | (decisión, sin deuda) |
| **Cambio de contrato (replays S9R/1):** el índice de `GET /api/v1/replays/{id}/index` ya no lleva `debugOpen` y ningún segmento trae `commands`; `battles.result.endReason` admite `recording_limit` (`winner: null`, sin Elo) | el visor nunca sirvió comandos; el tope de grabación es nuevo | (decisión, sin deuda) |

## Operador

| Síntoma | Causa resumida | Deuda |
|---|---|---|
| Restaurar desde la papelera un replay que **ya superó su retención** sin marcarlo «Proteger»: el janitor, que es quien devuelve los ficheros de la papelera, lo vuelve a retirar en esa misma pasada | la restauración no cambia su antigüedad; «Proteger» sí lo excluye de la retención (O-2). Protégelo antes o a la vez que lo restauras | (P3, post-V1) |
| Justo después de arrancar el contenedor `backup`, la primera verificación de un snapshot desde la web puede dar 409 `unknown_snapshot` | el ejecutor aún no ha publicado la lista de snapshots (O-1) | recargar y repetir (P3) |
| La restauración viva desde la web no restaura los **secretos** y su copia de ficheros es **aditiva**: no borra los ficheros creados después del snapshot | cambiar secretos con los servicios en marcha los dejaría sin acceso; no borrar es deliberado | [restore.md](../operations/restore.md) |
| Concurrencia validada: **1** batalla a la vez. Más de una, o una emisión 1080p30 con una 4v4 a la vez, no está medido en la configuración de referencia (6 vCPU, ≈ 7 GB) | presupuesto de recursos fijo; el streamer tiene un techo de 3 CPU | [worker-concurrency.md](../operations/worker-concurrency.md) |
| «Estado del sistema» dice que el worker late aunque haya varias réplicas y una esté caída | una fila de latido por servicio; V1 ejecuta un único worker | (P3) |
| Sin el perfil `observability` no hay Alertmanager: los avisos (backup fallido o antiguo, worker sin latido, disco, cuota de replays, administrador sin 2FA…) se ven en «Estado del sistema» de la web | el perfil de observabilidad es opcional y aparte | [TD-007](technical-debt.md#td-007) |
| YouTube avisa de bitrate bajo durante la emisión, sobre todo con la escena quieta | `libx264` trata la tasa como un techo. Corregido (#372) y desplegado el 2026-12-23. La tasa configurada sigue en 4500 kbit/s; hay que fijar 6800. Falta comprobarlo en una emisión real | #372 |
| Las grabaciones MP4 sólo se borran si se activa su retención (Administración → Streaming → Grabaciones) | la retención nace apagada | (decisión, sin deuda) |
| La máquina se congela a ratos, hasta unos 30 s: se corta el directo o la emisión, y algún trabajo puede reintentarse | presión de memoria del hipervisor, no de la arena; disparador sin identificar | incidencia de infraestructura ([detalle](current-status.md#incidencia-de-infraestructura-abierta)) |
| Cuatro batallas CTF del 22-nov siguen en `needs_review` y mantienen un aviso en «Estado y avisos» | agotaron sus intentos por fallos de infraestructura. Se pueden **descartar** desde Batallas y cola; no conviene reencolarlas: en producción se ejecutarían aunque CTF esté deshabilitado. En `main` ya se rechaza (#376), sin desplegar | [TD-076](technical-debt.md#td-076) |
| En producción, un `bot_build` en `needs_review` no se puede cerrar desde la web | corregido en `main` (#376), sin desplegar: se podrá descartar; reencolar no, porque el dueño reenvía la versión | [TD-077](technical-debt.md#td-077) |
| Readiness y el escáner de deriva se ejecutan por consola, y su resultado no llega a la web: **Versiones y comprobaciones** (#384, sin desplegar) enseña lo que la plataforma ve y marca el resto como no comprobable. Activar la ejecución de batallas, restaurar secretos o montar en un host nuevo también son de consola | administración de host fuera de la web | [TD-023](technical-debt.md#td-023) |
| La pantalla de moderación no tiene búsqueda | P3 de la revisión de MOD-WEB | (post-V1) |
| El replay-service ya no acepta replays y las variables `REPLAY_SERVICE_URL`, `REPLAY_INGEST_REQUIRED` y `REPLAY_INGEST_SECRET[_FILE]` del compose no tienen efecto | el único productor de replays es el tournament-worker (S9R/1); limpiar las variables queda para después de V1 | (post-V1) |
| `GET /api/healthz` responde 200 aunque la API esté caída | el gateway lo sirve con la SPA; la salud real es `/api/v1/healthz` | [TD-020](technical-debt.md#td-020) |
| `map-service` aparece `healthy` y no sirve mapas a nadie | servicio sin uso | [TD-017](technical-debt.md#td-017) |
| El worker tarda hasta ~1 s en tomar trabajo | el aviso por Redis nunca se emite (`notify()` sin llamadas) | [TD-026](technical-debt.md#td-026) |
| Los logins externos quedan con la misma IP | `TRUST_PROXY_HOPS` no cuenta el proxy externo (sin re-comprobar) | [TD-012](technical-debt.md#td-012) |

Diagnóstico y procedimientos: [docs/operations/diagnostics.md](../operations/diagnostics.md) y
[docs/operations/troubleshooting.md](../operations/troubleshooting.md).

## Documentación relacionada

- [current-status.md](current-status.md) · [technical-debt.md](technical-debt.md) · [pending-features.md](pending-features.md)
- [Guía del jugador](../user/index.md) · [Operación](../operations/index.md)
- Problemas de octubre ya resueltos: [../history/status/known-issues-2026-10.md](../history/status/known-issues-2026-10.md)

## Verificación

| Afirmación | Estado | Fuente |
|---|---|---|
| Sesiones con pantalla en «Mi cuenta» | CODE_VERIFIED (2026-12-02, `170b4d58`) | `apps/web/src/pages/SessionsSection.tsx` |
| CTF y zona rechazados al crear torneos | CODE_VERIFIED | `apps/tournament-worker/src/tournament-modes.ts` |
| Filtro `aborted` sin `technical_limit` | CODE_VERIFIED | `apps/api/src/services/replay-list.ts` (rama `aborted`) |
| `listBots` filtra la visibilidad en SQL (TD-068 resuelto) | CODE_VERIFIED | `apps/api/src/routes/bots.ts` (comentario TD-068 / D-OP-6) |
| `runCursorQuery` convierte los errores de conversión en `CURSOR_INVALID` | CODE_VERIFIED | `apps/api/src/serialize.ts` |
| Nightly en verde | RUNTIME_VERIFIED (GitHub) | `gh run list --workflow nightly.yml`: 23 de 24 `success` a 2026-12-23 (falló el 19-dic) |
| `notify()` sin llamadas | CODE_VERIFIED | `apps/tournament-worker/src/redis-signal.ts`; ninguna llamada fuera de tests |
| `/healthz` estático en el gateway | CODE_VERIFIED | `infrastructure/gateway/nginx-behind-proxy.conf` |
| O-1 y O-2 | RUNTIME_VERIFIED en laboratorio (2026-11-30) | informe del LAB integral de cierre de V1 (no versionado) |
| Avisos de «Estado del sistema» | CODE_VERIFIED | `apps/api/src/services/admin-overview.ts` |
