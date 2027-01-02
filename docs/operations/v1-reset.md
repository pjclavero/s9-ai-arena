# Reset previo a V1 (ADM-7)

> **La ejecución del reset sobre datos reales es una decisión del operador.** Esta página describe la herramienta; no
> autoriza a usarla.

## Qué es

El historial competitivo anterior a V1 (motor 0.5.0) no es compatible con el motor nuevo. El reset lo borra y conserva
todo lo demás. Es la librería del PR #295 (`apps/api/src/services/competitive-reset.ts`), integrada como operación
**irreversible** del marco `admin_operations` (tipo `maintenance.reset_v1`, migración 035).

| Se borra (DELETE, por orden de FK) | Se conserva |
|---|---|
| `jobs` competitivos (todos sus estados) → `streaming_sessions` con objetivo → `rating_events` → `battle_stats` → `participants` → `battles` → `matches` → `team_entry_consents` → `tournament_invitations` → `entries` → `tournaments` → `ratings` → `standings` | cuentas y roles, sesiones, bots, versiones (las `frozen` siguen `frozen`), builds y artefactos, loadouts, equipos, mapas, rulesets, catálogo, configuración (`system_settings`, ajustes de runtime y de streaming, credenciales selladas), `admin_operations`, estado de instalación y kits de recuperación, estado del janitor y de copias, `audit_log` entero (gana la marca) |

Fallo cerrado:

- toda tabla del esquema debe estar clasificada;
- el esquema de la BD debe ser **exactamente** el del código;
- ninguna FK puede llevar un borrado a una tabla conservada.

`achievements` y `replay_artifacts` deben estar **vacías**:

- el reset va antes del primer replay S9R/1;
- si hubiera alguno, su fichero lo gobiernan la papelera y el janitor, y borrar la fila dejaría un huérfano.

## Vía normal: la web

Va en **Administración → Mantenimiento**, con un solo admin (D-OP-44).

1. **Modo mantenimiento.** Actívalo con motivo y duración máxima. Caduca solo; para el reset, deja margen.
2. **Copia verificada.** En «Backups»: *Hacer una copia ahora* y después *Verificar* ese snapshot (o un ensayo aislado).
   - La copia debe **empezar dentro de esta ventana de mantenimiento**, haber salido con éxito completo y tener menos de 6 h.
   - Con las escrituras bloqueadas, esa copia contiene lo que se va a borrar: es la vuelta atrás.
   - **Copia desfasada (409, `backup_stale`).** Entrar en mantenimiento no detiene una batalla que ya estaba en curso,
     y su resultado se escribe al terminar. Si, después de empezar la copia, una batalla empezó o terminó
     (`started_at`/`finished_at`) o un trabajo competitivo cambió (`updated_at`), la copia no lo contiene y se rechaza:
     espera a que no haya nada en curso, haz otra copia y verifícala.
3. **Dry-run (obligatorio).** Hace todo dentro de una transacción y hace ROLLBACK. Devuelve:
   - los recuentos por tabla;
   - la huella del esquema (`s9fp-…`) y la **huella del plan** (`s9rp-…`: esquema, recuentos y lista exacta de
     batallas, torneos, partidas e inscripciones: con el mismo recuento, otro torneo da otra huella);
   - los torneos que se borran.

   Crea la orden `awaiting_confirmation` con un token de un solo uso (caduca en 120 s) y la frase `RESETEAR <filas> FILAS <huella>`.
4. **Confirmación.** Por el **mismo admin**, con:
   - reautenticación fuerte (contraseña y TOTP de un solo uso);
   - la frase;
   - el token;
   - la huella del plan.

   En la misma petición:
   - se toman bloqueos `EXCLUSIVE` sobre lo que se borra y sobre `maintenance_state` (nadie sale del mantenimiento a mitad);
   - se **vuelven a comprobar** las precondiciones y la huella;
   - se borra, se verifica (PRESERVE con hash por fila, 0 huérfanos, `frozen` intactas) y se escribe la marca en `audit_log`;
   - se cierra la orden (`done`) en **la misma transacción**.

   Cualquier discrepancia o fallo ⇒ ROLLBACK: nada borrado y la orden queda `failed` con el motivo.
5. **Validación.** Recuentos a 0, smoke y una batalla de prueba. Después, salida del mantenimiento.
6. **Vuelta atrás:** restaurar la copia del paso 2 desde «Backups» (restauración viva).
   - La restauración conserva la auditoría posterior a la copia, así que la marca `ops.competitive_reset` sobrevive.
     **Regla (decisión del coordinador, revocable por el operador):** una marca deja de contar como «aplicado» si
     DESPUÉS de ella se completó (`done`) una restauración viva de un snapshot ANTERIOR a la marca. Tras esa vuelta
     atrás el reset vuelve a estar disponible (con sus precondiciones: mantenimiento y una copia nueva verificada).
   - Restaurar un snapshot POSTERIOR a la marca (por ejemplo, la copia previa automática de otra restauración) no
     anula nada: esos datos ya están reseteados.
   - La fecha del snapshot sale de la copia de ADM-6 que lo creó o, si vino del cron, de la lista que publica el
     ejecutor. Si no se conoce, la marca sigue contando (falla en cerrado).
   - La marca nunca se borra (`audit_log` es de sólo inserción): la regla la interpreta. La usan igual la web
     (`GET /admin/maintenance/reset`, el dry-run y la confirmación) y `cli.ts reset-v1`.

Respuestas:

| Respuesta | Causa |
|---|---|
| 401 | sin reautenticación |
| 400 | sin frase o con una frase distinta |
| 403 | otro admin, o no admin |
| 404 | sin dry-run (no hay orden) |
| 409 `reset_preconditions` | falta mantenimiento, copia verificada, o hay batallas o trabajos en curso |
| 409 `fingerprint_mismatch` | huella distinta de la del dry-run |
| 409 `reset_rejected` | los datos cambiaron, una guarda o verificación falló dentro de la transacción, o la base de datos lo impidió (falta un permiso, tablas ocupadas). El mensaje dice cuál |
| 409 `dedicated_operation` | se intenta confirmar por el marco genérico |

## Último recurso: la consola

Sólo si la web no está disponible y la BD sí. Aplica las **mismas** precondiciones; el modo mantenimiento y la copia
verificada se hacen antes, desde la web o por el ejecutor de copias.

```sh
npx tsx apps/api/src/db/cli.ts reset-v1 dry-run            # imprime la huella del plan
S9_RESET_CONFIRM=<huella del plan> npx tsx apps/api/src/db/cli.ts reset-v1 apply
```

- La huella va en el **entorno**, nunca en argv.
- Sin orden en `admin_operations` (no hay admin autenticado): la marca lleva `via: "cli"`.
- Códigos de salida:

  | Código | Significado |
  |---|---|
  | 0 | OK |
  | 1 | verificación o error antes del COMMIT: nada tocado |
  | 2 | uso, precondición o huella |
  | 3 | ya aplicado |
  | 4 | fallo tras el COMMIT: **STOP**, comprobar la marca y restaurar |

## Deuda conocida

- **Orden `pending` huérfana (R364-07).** Si la API muere justo entre la confirmación (`pending`) y el paso a
  `running` (una ventana de milisegundos), la orden queda `pending`: el reaper sólo recoge las `running` con el lease
  caducado y un nuevo dry-run responde «Ya hay un reset en ejecución». Se recupera saliendo del mantenimiento y
  cancelándola desde el marco genérico de órdenes (o desde «Mantenimiento» en cuanto el reaper la cubra).

## Replays del formato antiguo

- **Quedan fuera de este alcance.** El reset **no toca ficheros**: el `replay-files` de #295 borraba con `unlink` y se retiró.
- Tras el reset, ninguna fila apunta a los `.replay`/`.replay.json` antiguos. El janitor de PR-6 los cuenta como `legacy` en su reconciliación y **no los toca**.
- Su borrado debe ir por la papelera o el janitor (PR-6/PR-7), con dry-run, tope por pasada y auditoría, **nunca con `rm`**.
- Necesita una pasada de purga de `legacy` en el janitor, que hoy no existe: es deuda del carril de replays. Mientras tanto ocupan lo que ocupaban (en la última medición, unos 1,5 MB).
