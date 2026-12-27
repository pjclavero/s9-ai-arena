# ADR-028 · Ajustes de operación guardados en la base de datos, cada uno por el canal que ya tenía su servicio

**Estado:** propuesto (2026-12-24; huecos W-11, W-12 y W-14 de [pending-features.md](../roadmap/pending-features.md#administración-desde-la-web)) · **Ámbito:** `packages/system-settings/operation-settings.ts`, `apps/api/src/ctf-practice.ts`, `apps/api/src/routes/streaming.ts`, `apps/tournament-worker/src/ctf-gate.ts`, `apps/streamer/src/session.ts`, `infrastructure/backup/lib/schedule.sh` y `apps/api/openapi.yaml` (0.42.0)

## Contexto

Tres decisiones de administración sólo existían como variable de entorno: habilitar la captura de bandera (`S9_CTF_PRACTICE_ENABLED`), el control de tasa de la emisión (`STREAM_RATE_CONTROL`) y el horario y la retención de las copias (`BACKUP_CRON`, `REPLAY_RETENTION_DAYS`). Cambiarlas pedía consola y recrear un contenedor. Desplegar el cambio no debe alterar nada por sí solo, salvo lo que pide W-11: con la captura de bandera deshabilitada, el worker nuevo retiene también las batallas de ese modo **que ya estaban en la cola** (el anterior las ejecutaba).

## Decisión

1. **Mismo almacén.** Cuatro claves nuevas en `system_settings`, con su versión, su auditoría y su `PATCH /admin/settings`. Sin migración. La variable de entorno vale mientras no haya valor guardado, y también si el guardado no es válido.
2. **Captura de bandera: se comprueba en la API y en el claim del worker.** El claim la mira en la misma sentencia que elige trabajo: por ahí pasa toda ejecución (nueva, reencolada, reintento o huérfana) y no queda hueco entre mirar y reclamar. La batalla retenida **no cambia de estado**: su trabajo sigue `queued`, no gasta intentos y se juega sola al habilitar el modo; mientras tanto se puede cancelar. Una batalla ya en juego termina.
3. **Control de tasa: viaja en la orden de inicio.** La API lo manda en cada inicio y reinicio; guardarlo no toca la emisión en curso. Sólo se manda si hay valor guardado y el streamer dice que lo admite (`defaultRateControl` en `/status`), porque uno anterior rechazaría la orden entera.
4. **Copias: el ejecutor lee los ajustes y reescribe el crontab.** El ejecutor del contenedor `backup` ya consultaba la base de datos cada 5 segundos; no gana credenciales ni permisos. `crond` sigue siendo quien copia, y no depende de la base de datos ni del ejecutor.
   - **Hora diaria, no expresión cron.** La web ofrece una hora UTC. Un cron arbitrario sigue siendo posible como valor de la instalación.
   - **El cambio de hora rige desde el día UTC siguiente (el otro, si se guarda en los dos últimos minutos del día).** Cada día lo gobierna entero el horario con el que empezó: así no hay copia doble ni día sin copia. Hasta el relevo, el crontab lleva las dos líneas, cada una con su guarda de fecha, y el relevo ocurre aunque el ejecutor esté parado a medianoche.
   - **Lo aplicado se guarda en el volumen de métricas**, para conservarlo al recrear el contenedor con la base de datos caída. Si falta o está corrupto, se deduce del crontab instalado, y sólo se acepta si reescribirlo da exactamente lo mismo. Al **recrear** el contenedor ese crontab ya no existe: vale `BACKUP_CRON` hasta que el ejecutor vuelve a leer los ajustes y programa la hora guardada para el día siguiente.
   - **La retención vale desde la siguiente copia**, programada o encargada.

## Alternativas descartadas

- **Pasar a `needs_review` las batallas de captura de bandera encoladas:** cerraría como fallido el enfrentamiento de un torneo y obligaría a reencolarlas una a una.
- **Aplicar la hora nueva en el acto:** adelantar o retrasar la hora daría dos copias el mismo día, o ninguna.
- **Que la API escriba el crontab o reinicie el contenedor:** exigiría darle acceso al contenedor de copias o a Docker.
- **Una tabla nueva por ajuste:** `system_settings` ya resuelve versión, auditoría y permisos.

## Consecuencias

- Volver a la versión anterior del código no exige deshacer nada: ignora las claves nuevas y vuelven a mandar las variables de entorno. **Pero el worker anterior ejecutará las batallas de captura de bandera retenidas**: si no se quiere, hay que cancelarlas antes en Batallas y cola.
- El día de un cambio pueden pasar más de 26 horas entre dos copias (si la hora se retrasa más de dos): «Estado y avisos» y el healthcheck pueden dar la copia por atrasada hasta que se haga la nueva.
- El `tournament-worker` recibe también `S9_CTF_PRACTICE_ENABLED`: la API y el worker deben tener el mismo valor por defecto. Con un compose anterior y la variable a `1`, la API crea batallas de este modo y el worker no las ejecuta, sin que la web lo explique. Se evita actualizando el compose o guardando el valor en Administración → Ajustes, que manda en los dos.
- Restaurar un snapshot restaura también estos ajustes, como el resto de `system_settings`.
