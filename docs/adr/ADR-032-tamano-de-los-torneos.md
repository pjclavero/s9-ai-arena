# ADR-032 · Un torneo nace con su límite de batallas y lo conserva

**Estado:** aprobado (decisión del operador, 2026-12-31; [TD-085](../roadmap/technical-debt.md#td-085)) · **Ámbito:** `packages/game-rules/tournament-size.ts`, `packages/system-settings/tournament-settings.ts`, `apps/api/src/services/tournament-size.ts`, `apps/tournament-worker/src/scheduler.ts`, `apps/web/src/pages/TournamentSizePreview.tsx` y `apps/api/openapi.yaml` (0.48.0)

## Contexto

Al crear un torneo se aceptaba cualquier número de partidas por enfrentamiento, hasta 2 147 483 647, y el calendario las creaba todas en una transacción. Tampoco había un máximo de batallas por torneo. En producción se juega **una batalla a la vez**, así que un torneo grande ocupa la cola de todos.

El operador decidió: 10 partidas por enfrentamiento como máximo, 1 si no se indica nada, máximo configurable en Ajustes, un límite de batallas por torneo basado en mediciones, vista previa del total, y validación en la web, la API y el worker, sin escrituras parciales.

## Decisión

1. **Una sola fórmula.** `tournamentBattles(formato, participantes, partidas)` la usan la web, la API y el worker. Los generadores del calendario toman de ese fichero las vueltas de la liga y las rondas del suizo. Con *n* participantes (equipos, en un torneo por equipos) y *g* partidas:

   | Formato | Batallas | ¿Exacto? |
   |---|---|---|
   | Todos contra todos, por equipos | n(n−1)/2 · g | sí |
   | Liga (ida y vuelta) | n(n−1) · g | sí |
   | Eliminación directa | (n−1) · g | sí |
   | Doble eliminación | de (2n−2) · g a (2n−1) · g | cota: la segunda final sólo se juega si el invicto pierde la primera |
   | Suizo | ⌊n/2⌋ · ⌈log₂ n⌉ · g | sí |

   Se compara con el límite la cota superior. Un fallo técnico durante el torneo sólo puede reducir el número.
2. **Dos ajustes**, en **Administración → Ajustes → Límites**: partidas por enfrentamiento (de 1 a 50; de fábrica, 10) y batallas por torneo (de 10 a 500; de fábrica, 150). La API los lee en cada petición. Un valor guardado que no se entiende vuelve al de fábrica, nunca a «sin límite».
3. **Un torneo nace con el límite de batallas vigente y lo conserva**, en su copia de reglas (`rules.tournamentMaxBattles`), como las categorías prohibidas de la [ADR-031](ADR-031-reglas-de-plataforma.md). Cambiar el ajuste, hacia arriba o hacia abajo, no toca los torneos ya creados. El máximo de partidas sólo se comprueba al crear, porque después no se puede cambiar. Para que ningún torneo nuevo nazca sin límite, crear uno con un ruleset que no juega el modo pedido, o que el motor no conoce, se rechaza (409 `ruleset_mode_mismatch`, `ruleset_unresolvable`): antes se creaba sin copia de reglas y todas sus batallas fallaban.
4. **Dónde se rechaza**, siempre dentro de la transacción y sin dejar nada escrito:
   - al **crear**, si se piden más partidas de las permitidas o si no cabría ni un torneo de 2 participantes (400);
   - al **inscribir** un bot o un equipo, si con él se pasaría del límite (409). Sólo se rechaza al que llega: quien ya estaba, sigue;
   - al **cerrar** las inscripciones (409, sin congelar nada);
   - en el **worker**, antes de crear el primer enfrentamiento. El trabajo falla y pasa a revisión. El torneo queda cerrado y vacío, y se cancela desde «Batallas y cola».
5. **Los torneos anteriores a este cambio** no llevan límite propio. Se les aplica un techo fijo de 500 batallas, que no depende del ajuste. Los que quepan siguen como estaban. Uno mayor no se puede cerrar: hay que cancelarlo. Nunca se descalifica a nadie.

No hay edición de torneos: la única que existe, la modalidad de inscripción, no cambia el tamaño.

## De dónde sale el 150

Duraciones medidas en el servidor, con una batalla a la vez:

| Modo | Batallas medidas | Media | La más larga |
|---|---|---|---|
| Deathmatch | 23 | 157 s | 349 s |
| Deathmatch por equipos | 11 | 343 s | 522 s |

Un torneo de 150 batallas duraría:

| Modo | Con la media | Si todas fueran como la más larga |
|---|---|---|
| Deathmatch | 150 × 157 s = 6,5 h | 150 × 349 s = 14,5 h |
| Deathmatch por equipos | 150 × 343 s = 14,3 h | 150 × 522 s = 21,8 h |

Es decir, cabe en un día incluso en el peor caso medido. **Es una estimación, no una garantía:** la muestra es pequeña (sobre todo por equipos), no cuenta los reintentos ni la espera si hay otras batallas en la cola, y un torneo con reglas propias puede tener batallas más largas.

Participantes que caben con 150 batallas:

| Partidas | Todos contra todos, por equipos | Liga | Eliminación directa | Doble eliminación | Suizo |
|---|---|---|---|---|---|
| 1 | 17 | 12 | 151 | 75 | 51 |
| 10 | 6 | 4 | 16 | 8 | 8 |

## Alternativas descartadas

- **Aplicar el ajuste vigente a los torneos abiertos:** bajarlo dejaría sin poder cerrarse un torneo con inscripciones ya admitidas, o la API y el worker podrían discrepar si cambia entre el cierre y el calendario.
- **Una columna nueva:** obliga a una migración, y la copia de reglas ya es el sitio de lo que el torneo conserva.
- **Dejar sin límite a los torneos anteriores:** el worker seguiría pudiendo crear un calendario enorme.
- **Limitar los participantes:** el mismo número de inscritos da totales muy distintos según el formato.

## Consecuencias

- Un torneo puede llenarse. La ficha enseña cuántas batallas salen con lo inscrito y cuál es su límite.
- En un suizo, un participante más puede añadir una ronda, así que el total sube a saltos.
- **Vuelta atrás:** volver a las imágenes anteriores. No hay migración. El dato guardado en las reglas no molesta al código anterior, los ajustes quedan sin efecto y deja de haber límite. Los torneos creados mientras tanto tendrán después el techo de 500.
