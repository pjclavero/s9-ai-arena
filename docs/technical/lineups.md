# Plantilla inscrita y alineaciones

Un torneo por equipos puede llevar una **política de plantilla**. Con ella, cada equipo inscribe a sus titulares como en V1 y, además, suplentes; el capitán prepara quién juega y el servidor lo fija al llegar el plazo, aunque nadie esté conectado. **Sin política, el torneo funciona como en V1**: juega quien está en `entries`.

- Reglas puras (sin BD, red ni reloj): `packages/competition/lineup.ts`.
- Tablas: migración `042_lineups` (`apps/api/src/db/migration-042.ts`).
- Servicio que comparten la API y `tournament-worker`: `apps/api/src/services/lineups.ts`. Rutas: `apps/api/src/routes/lineups.ts`.
- Pantallas: `apps/web/src/pages/competition/` (`#/lineups`). Guía de uso: [../user/lineups.md](../user/lineups.md).
- Tipos comunes: [competition-contracts.md](competition-contracts.md).

## Políticas

| Tipo | Qué prepara el capitán | Actualizaciones de los bots |
|---|---|---|
| `closed` | sólo la alineación por defecto | ninguna |
| `strategic` | cualquier enfrentamiento sin bloquear | ninguna |
| `per_round` | el próximo enfrentamiento de su equipo | las que se permitan |
| `evolving` | cualquier enfrentamiento sin bloquear | al menos una |
| `custom` | lo que se elija (`scope`) | las que se permitan |

El número de titulares lo fijan las reglas del torneo. Además se configuran: máximo de suplentes, minutos de bloqueo antes del inicio, cambios por enfrentamiento, cuándo ve el rival la alineación (`at_lock` o `at_start`), fecha del primer enfrentamiento y minutos entre jornadas. Código, chasis, armas y equipamiento se permiten por separado, cada uno con su periodo.

`maxChanges` cuenta los titulares (bot y versión) que no están en la alineación por defecto. Cambiar de puesto no cuenta, y las sustituciones automáticas tampoco. Con límite de cambios, o si sólo se prepara la alineación por defecto, ésta se congela al cerrar inscripciones: si no, serviría para saltarse el límite.

## Quién juega

`resolveLineup` recorre las alineaciones en orden: la elegida para ese enfrentamiento, la de por defecto y la de la inscripción.

1. Un titular que no puede jugar lo sustituye, en su mismo puesto, el primer suplente disponible de **esa** alineación. Queda el motivo. Si el torneo tiene [límites de equipo](tournaments.md#límites-de-masa-y-de-equipo), un suplente con el que se pasarían no entra y se prueba el siguiente.
2. Si no hay suplentes bastantes, se prueba la siguiente alineación.
3. Si ninguna da un equipo completo, se usa la que más bots disponibles reúne, con el ausente en su puesto: decide la regla de V1 (descalificación del ausente; incomparecencia si no queda nadie).

Guardar una alineación cuyos titulares pasan de un límite de equipo se rechaza con `team_over_limits`; los suplentes no cuentan. Las cifras sólo salen si todos los bots que suman son de quien pregunta.

No hay azar ni reloj: las mismas entradas dan siempre el mismo resultado.

## Datos

| Tabla | Contenido |
|---|---|
| `tournament_roster_policies` | política del torneo, con versión |
| `tournament_reserves` | suplentes, en orden. Los titulares siguen en `entries` |
| `tournament_bot_versions` | versiones que el dueño de un bot añadió después de inscribirlo |
| `match_lineup_windows` | inicio y bloqueo de cada enfrentamiento: una fila para los dos bandos, así que se bloquean a la vez |
| `team_lineups` | alineación por defecto (`match_id` nulo) y por enfrentamiento. Una fila bloqueada no se puede modificar: lo impide la base |
| `battle_lineups` | quién jugó cada batalla y en qué puesto |
| `team_lineup_presets` | configuraciones reutilizables del equipo |
| `lineup_history` | historial privado del equipo. No se copia a `audit_log` |

Un suplente necesita la autorización de su dueño (`team_entry_consents`), igual que un titular. Si la retira, o si el bot sale del equipo con las inscripciones abiertas, deja la plantilla: lo hacen dos disparadores de la base, porque las rutas de V1 no conocen estas tablas. Tras el cierre la plantilla es fija, como en V1.

## Recorrido

1. **Política.** Quien gestiona el torneo la fija con `putRosterPolicy` antes de que se inscriba ningún equipo. Después no cambia (`rules_frozen`).
2. **Inscripción.** Los titulares entran como en V1. El capitán registra suplentes con `putTeamReserves` mientras las inscripciones están abiertas.
3. **Calendario.** `materializeBattles` crea el plazo del enfrentamiento y sus batallas **sin participantes**, y encola cada `run_battle` para su hora (`run_after`). Hay siempre 10 minutos entre crear el calendario y el primer bloqueo, salvo en la inscripción cerrada: si se cierra tarde, se retrasa todo y se conserva el intervalo entre jornadas.
4. **Preparación.** El capitán guarda la alineación por defecto o la de un enfrentamiento. Guardar o quitar una alineación y registrar suplentes llevan la versión que se leyó: si otra persona cambió algo, 409 `version_conflict`.
5. **Bloqueo.** Ninguna batalla se reserva (`claimBattle`) antes de su hora; así, un mapa secreto no se ve con la alineación abierta. Manda el reloj de la base. Pasado `lock_at` nadie puede cambiar nada, aunque todavía no se haya escrito el resultado. Lo escribe quien llegue primero —una lectura, otro cambio o el inicio—, los dos bandos en la misma transacción y con un cerrojo por torneo. El cerrojo se toma SIEMPRE antes que la fila del torneo; al revés hay interbloqueo. No hay ninguna tarea que deba llegar a tiempo.
6. **Inicio.** `settleBattleLineups` vuelve a comprobar a cada bot con las reglas de V1 (versión, equipamiento, presupuesto, suspensión y firma), sustituye si hace falta y crea los participantes, en el bando que diga `homeTeamOf`. Un reintento de la misma batalla reutiliza `battle_lineups`: una batalla empezada no cambia. Nada se fija antes de `starts_at` según la base: si el worker se adelanta, el trabajo vuelve a la cola sin gastar intento (`BattleNotDue`). Una batalla de torneo sin participantes es un fallo técnico, no un empate.

Una versión añadida después de la inscripción juega con **su** revisión de equipamiento, no con la inscrita.

## Quién ve qué

| | Su equipo y un administrador | Rival, espectador, organización y moderación |
|---|---|---|
| Plazos y política | sí | sí |
| Alineación antes de revelarse | sí | no; tampoco si existe |
| Alineación revelada | sí | titulares; un bot privado sale como «Bot privado» |
| Suplentes, motivos de las sustituciones e historial | sí | nunca |

Lo que lo sostiene, y la prueba que se pone roja si se quita (`apps/tournament-worker/src/lineups-secrecy.test.ts`):

- no hay participantes hasta el inicio, así que las lecturas de V1 no tienen nada que enseñar;
- los trabajos de la cola sólo llevan el identificador de la batalla;
- el historial no pasa por `audit_log`, y su número es propio de cada equipo: un identificador común diría cuánto ha cambiado el rival;
- quien no es del equipo recibe el mismo 404 haya o no algo guardado, y toda respuesta lleva `private, no-store`.

La prueba lee cada vía con dos alineaciones secretas distintas y sin ninguna, y exige respuestas idénticas.

Un administrador puede verlo todo (D-OP-44). Si compite en ese torneo, cada lectura o cambio de la alineación de otro equipo queda en la auditoría como `lineup.rival_access`, hasta que el torneo termina. Con las inscripciones abiertas basta con que tenga un equipo, aunque aún no lo haya inscrito: podría hacerlo después de mirar. Se decide en un solo sitio: `auditRivalAccess`.

## Para otros equipos

- `lockedLineup(tx, matchId, teamId)`: el puerto del contrato. `null` sólo si el torneo no usa alineaciones. Si las usa y aún no hay una bloqueada, falla con `lineup_pending`: no se puede seguir como en V1.
- `battleStarters(db, battleId)`: el puesto real de cada bot tras las sustituciones del inicio. Es lo que debe usar el despliegue.
- `lockedFormation(db, matchId, teamId)`: la copia de la formación con la que se bloqueó.

## Formación de salida

Una alineación puede llevar una formación **del equipo** que valga para cualquier mapa y tenga sitio para todos los titulares. Si no lleva ninguna, vale la de la [preparación del torneo](deployment.md). Una formación ajena, personal o inexistente responde igual: 404 `formation_not_found`.

`team_lineups.formation` guarda una **copia**:

- mientras la alineación está abierta, cambiar la formación actualiza la copia, si le sigue valiendo;
- pasado el plazo no cambia, aunque la formación se edite o se borre. Editarla escribe antes las alineaciones vencidas;
- borrada antes del plazo, la alineación conserva la copia.

Los puestos son los de `battle_lineups`: un suplente sale en el sitio de quien sustituye.

## Límites conocidos

- Sólo torneos por equipos con tamaño de equipo fijado.
- Los plazos se calculan al crear el calendario y no se pueden mover después.
- Si no queda equipo completo, decide la regla de V1. Lo que cambie depende de [ADR-037](../adr/ADR-037-reglamento-equipos-v11.md).
