# P1-COLA · Recuperación de trabajos y torneos desde Administración → Batallas y cola

## Síntoma
**Reencolar** y **Descartar** (en trabajos `needs_review`) y **Desatascar** (en torneos) no producían ningún efecto visible.

## Causa raíz
- Cada acción abre una confirmación en línea: frase literal, contraseña y, si procede, TOTP.
- La confirmación, los avisos de resultado y de error, y el informe de desatasco se pintaban lejos del botón que los abre. La página lista hasta 50 batallas y 50 trabajos, y no había desplazamiento ni foco.
- El administrador no veía la confirmación y la acción nunca llegaba a enviarse.
- El registro de accesos del gateway lo confirma:
  - no hay ningún `POST` a `/admin/jobs/{id}/requeue`, `/discard` ni `/admin/tournaments/{id}/unstick`;
  - sí hay otros `POST` de administración y los `GET` del detalle y del diagnóstico.

## Defectos secundarios
- **`actions.requeue` ofrecía reencolar lo que la API rechaza con 409:** batalla terminada, cancelada o en juego; límite de reencolados; torneo que no está en curso; enfrentamiento cerrado.
  - Corrección: ahora `actions` refleja lo que la API aceptaría.
  - `blockedBy` da el mismo código y el mismo texto que el 409.
  - La transacción con cerrojo sigue siendo la autoridad.
- **Contadores N/M con N > M (por ejemplo 4/3):**
  - Son reales y los produjo una versión anterior del worker: volvía a reclamar trabajos abandonados sin mirar el máximo. Esa versión ya está corregida.
  - `attemptsOverMax` los marca y la web lo explica.

## Pruebas
- **Integración con PostgreSQL real:** `apps/tournament-worker/src/adm4-battles-queue.test.ts`, bloque «P1-COLA».
  - Para cada caso bloqueado, la lista y el detalle devuelven el código y el texto exactos del 409 real.
  - Casos: `battle_already_finished`, `battle_cancelled`, `battle_busy` (también al descartar), `requeue_limit`, `tournament_not_running`, `match_closed` y `battle_missing`.
  - Además: un trabajo recuperable y un trabajo con más intentos que el máximo.
- **Web:** `apps/web/tests/p1-cola-recuperacion.test.tsx`.
  - Confirmación visible y enfocada.
  - Un solo envío ante una doble pulsación.
  - Errores 409, 403, 500 y fallo de red visibles.
  - Recarga tras un 409.
  - Botones desactivados con el motivo, y ningún botón fuera de `needs_review`.
  - Límite de reencolados, 4/3 y compatibilidad con la API anterior.
  - Desatascar un torneo terminado o uno recuperable.
- **Concurrencia entre administradores y carreras:** cubiertas por `ADM4_REENCOLAR_CARRERA` y `ADM4_REENCOLAR_CERROJO`, que no cambian.
- **No vacuidad (web):** cada pieza de la corrección se retiró por separado y en cada caso algún test se puso en rojo. Lista en la descripción del PR.

## Modos deshabilitados y validaciones de bots
- **Reencolar respetando el modo:** `COLA_CTF_DESHABILITADO` parte de una batalla ya `failed`/`infrastructure`: 409 `mode_disabled` al reencolar, descarte 200 y fila de la batalla idéntica. `COLA_CTF_HABILITADO` y `COLA_OTROS_MODOS` fijan que lo demás se reencola como antes.
- **Descartar un `bot_build`:** `BUILD_DESCARTAR` (permisos, auditoría, aviso apagado y reenvío del dueño hasta `validated`), `BUILD_CORTE` (worker muerto entre aparcar y cerrar), `BUILD_REENVIADA` (no toca la validación nueva), `BUILD_DOBLE` (envío simultáneo), `BUILD_LENTO` (un worker lento no resucita lo descartado), `BUILD_CERRADO`, `BUILD_ATOMICO` (aparcar y cerrar, todo o nada) y `BUILD_SIN_CIERRE` (un cierre imposible acaba aparcado y descartable).
- **Web:** `WEB_MODO_DESHABILITADO` y `WEB_BUILD_SOLO_DESCARTAR` en `apps/web/tests/adm4-battle-queue-page.test.tsx`.
- **No vacuidad:** mutantes N44 a N60 de `scripts/adm4-mutants.py`, que ahora exige la base en verde antes de juzgar cada mutante.

## Datos de producción
- No se han modificado trabajos ni batallas reales.
- Reencolar un trabajo `run_battle` vuelve a jugar su batalla: lo decide el operador.
