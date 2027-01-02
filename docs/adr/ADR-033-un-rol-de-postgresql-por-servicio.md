# ADR-033 · Un rol de PostgreSQL por servicio, aplicado por un servicio puntual

**Estado:** propuesto (2026-12-31; [TD-033](../roadmap/technical-debt.md#td-033), capa 2) · **Ámbito:** `apps/api/src/db/service-roles.ts`, `apps/api/src/db/cli.ts`, `infrastructure/docker-compose.yml` (`db-setup`), `infrastructure/scripts/init-secrets.sh` e `infrastructure/backup/admin-executor.sh`

## Contexto

Todos los servicios entraban en PostgreSQL como `arena`, dueño y superusuario. Los dos que hablan con el código de los bots (`tournament-worker` y `bot-build-worker`) también: quien tomara uno de esos procesos leía contraseñas, sesiones y claves de streaming, se hacía administrador y ejecutaba programas en el servidor de la base.

## Decisión

1. **Cuatro roles**, uno por servicio que usa la base: `s9_api`, `s9_worker`, `s9_builder` y `s9_replay`. Sin superusuario, sin crear roles, bases ni tablas en `arena`, y sin heredar de nadie. `arena` queda para PostgreSQL, las migraciones y las copias.
2. **Los permisos se declaran en un solo sitio** (`GRANTS`), por tabla y, donde un worker actualiza, por columna. Aplicarlos deja la base exactamente así: retira lo que sobre y repone lo que falte.
3. **No es una migración.** Los roles son del servidor y no viajan en la copia, y recrear una tabla borra sus permisos. Se aplican al terminar cada `migrate` o `bootstrap`, que ahora ejecuta `db-setup`, un servicio puntual con la contraseña del dueño. El número 039 queda sin usar.
4. **Una tabla nueva sin declarar queda cerrada y falla en las pruebas**, no en el servidor.
5. **Transición sin medias tintas.** Mientras no se ejecute `db-setup`, nada cambia. Un servicio nuevo sin su rol o sin sus permisos termina al arrancar y dice qué falta.
6. **Las contraseñas van por fichero.** Al servidor sólo llega su verificador SCRAM, así que no pueden acabar en sus registros.
7. **La restauración desde la web** anota los permisos vivos y los repone en la misma transacción.

## Alternativas descartadas

- **Una migración con los GRANT:** se perdería al restaurar en un servidor vacío, y no puede llevar contraseñas.
- **`ALTER DEFAULT PRIVILEGES`:** abriría cada tabla nueva a los workers sin que nadie lo decidiera.
- **Separar también las lecturas de la API, seguridad por filas o permisos por columna para ella:** la API es quien aplica los permisos de usuario y necesita casi todas las tablas; no reduce lo que alcanza un bot. Sí se le quitan las órdenes de escritura que su código no usa en cada tabla, y en `audit_log` va por columnas como los demás.

## Consecuencias

- Quien añade una tabla, o una columna que escribe un worker, la declara en `GRANTS`.
- `migrate`, `bootstrap` y `rollback:*` ya no funcionan desde el contenedor de la API: se niegan con rc 2 y dan la orden correcta.
- `revertOfficialBattle`, que hoy no llama ningún servicio, exige el rol dueño: quien la conecte a un endpoint o a un trabajo tiene que ampliar `GRANTS`. *(Nota 2027-01-01: hecho. La API marca la batalla anulada y el worker, con `UPDATE (reverted)` en los dos libros de Elo, lo devuelve; ver [resultados anulados](../technical/champion-review.md).)*
- Los E2E de batalla, espectador, build y limpieza de replays entran en la base con el rol de cada servicio.
- **No cierra TD-033.** El proceso que habla con los bots sigue teniendo una credencial de la base: puede falsear resultados y puntuaciones, y leer el código de los bots. Falta separar ese anfitrión en un proceso sin credenciales, así que ejecutar código de terceros no está plenamente asegurado.
- `postgres-exporter`, opcional, sigue entrando como `arena`. Con una base externa y un solo `DATABASE_URL` no hay separación.
