# Resultados anulados y campeón provisional

## Resumen

Un administrador puede anular, desde la web, el resultado de una batalla oficial de un torneo. Si con eso el campeón de un torneo terminado deja de ser el que sale de sus resultados, se conserva como **provisional** hasta que un administrador lo ratifica o lo rectifica. Nunca cambia solo.

**Estado:** implementado en la rama de desarrollo, sin desplegar.

## Índice

- [Anular un resultado](#anular-un-resultado)
- [Estados del campeón](#estados-del-campeón)
- [Campeonatos y temporadas cerradas](#campeonatos-y-temporadas-cerradas)
- [API](#api)
- [Para quien desarrolla](#para-quien-desarrolla)
- [Evidencias](#evidencias)
- [Documentación relacionada](#documentación-relacionada)

## Anular un resultado

Sólo una batalla **oficial, terminada, con resultado deportivo y de un torneo**, y una sola vez.

1. La API marca `battles.reverted_at`, revisa al campeón, apunta la auditoría (`battle.annulled`) y encola `update_standings`, todo en una transacción. Desde ahí la batalla [no cuenta en ninguna tabla](competition-scoring.md#batallas-anuladas).
2. El worker devuelve el Elo del bot, de su versión y de su equipo, y recalcula la clasificación. Si la batalla aún no había puntuado, ya no puntuará.

Hasta que termina el segundo paso, la temporada no se puede cerrar: lo impide cualquier batalla anulada con apuntes de Elo sin devolver, siga o no su trabajo en la cola. Si se descartó, la ficha de la batalla ofrece **«Reintentar la devolución del Elo»**. Los cruces que salieron de ese resultado no se rehacen: la vista previa los enumera.

**Qué se conserva.** Anular quita el resultado, no la batalla: quedan su replay, quién jugó (con sus suplentes), el mapa, los bandos, la salida y [lo que los bots aprendieron](bot-memory.md#límites-conocidos). El enfrentamiento se decide con los juegos válidos que queden.

**Devolver no es recalcular.** Se resta a cada uno el cambio exacto que le dio esa batalla. Las que jugó después se puntuaron con el Elo que tenía entonces y no se tocan, así que el resultado puede diferir en algún punto del que saldría de volver a jugar la temporada entera sin ella.

La vista previa anula de verdad dentro de una transacción y la deshace, así que no hay otra cuenta que pueda equivocarse. La excepción es el Elo, que calcula a partir de los apuntes: si entre medias se juega otra batalla, el de partida será otro, pero lo que se devuelve es lo mismo.

## Estados del campeón

| Estado | Cómo se llega | Qué ve el público |
|---|---|---|
| `firm` | Al terminar el torneo | Lo de siempre |
| `provisional` | Se anula una batalla y el calculado es otro, o ninguno. Si ya se había ratificado o rectificado, con cualquier anulación | «provisional» |
| `ratified` | Un administrador confirma al que consta | «confirmado» |
| `rectified` | Un administrador elige a otro participante del torneo | «rectificado» |

- Se propone el calculado. Si no sale ninguno (por ejemplo, la final anulada), no se propone a nadie.
- Una decisión se puede corregir rectificando otra vez. Cada paso queda en `tournament_champion_events` con motivo, quién, cuándo, el anterior, el nuevo y el calculado. Un trigger impide cambiarlo.
- El motivo y quién lo decidió sólo los ve un administrador. Un bot privado sale como «Bot privado».
- Por equipos es igual. En un torneo por equipos de la V1, que no guardaba al campeón, se guarda al que se enseñaba cuando queda en duda.

## Campeonatos y temporadas cerradas

- Un campeonato suma por la **tabla** de cada torneo, con sus reglas fijadas: anular una batalla puede cambiarlo aunque esté cerrado, y la vista previa lo dice. **Ratificar o rectificar no cambia sus puntos.**
- Con la temporada cerrada no se anula (409 `season_closed`), pero sí se decide un campeón que ya era provisional: no toca Elo ni clasificación.

## API

| Operación | Ruta |
|---|---|
| `previewBattleAnnulment` | `POST /admin/battles/{battleId}/annul/preview` |
| `annulBattle` | `POST /admin/battles/{battleId}/annul` |
| `retryRatingReturn` | `POST /admin/battles/{battleId}/annul/retry` |
| `getChampionReview` | `GET /admin/tournaments/{tournamentId}/champion` |
| `decideChampion` | `POST /admin/tournaments/{tournamentId}/champion` |

Las cinco son de administrador. `annulBattle` y `decideChampion` piden motivo, la frase que da el servidor y la contraseña (y el código, con 2FA). `decideChampion` pide además la `version` leída: si otro decidió antes, 409 `version_conflict`. En público, `getBattle` lleva `annulled` y `getTournament`, `championReview`, `null` si es firme.

## Para quien desarrolla

- Anular: `annulBattleInTrx` y `returnAnnulledRatings` (`apps/tournament-worker/src/standings.ts`). Campeón: `reviewChampion` (`champion.ts`). Cerrojos, siempre en este orden: torneo, batalla, temporada, valoraciones.
- La API no tiene permiso para escribir en el Elo, ni el worker para anular: un trigger sólo le deja marcar como devueltos los apuntes de una batalla ya anulada ([roles](database.md#roles-de-postgresql)).

## Evidencias

- `apps/api/src/v1x-champion.test.ts`, con el rol de cada servicio
- `apps/api/src/db/migration-045.test.ts`
- `apps/tournament-worker/src/v1x-integration.e2e.test.ts`: con alineaciones, mapas secretos, cambio de bando y memoria
- `apps/web/tests/v1x-champion-review.test.tsx`

## Documentación relacionada

- [Puntos deportivos](competition-scoring.md)
- [Campeonatos](championships.md)
- [Temporadas](seasons.md)
- [Elo por ámbitos](rating-scopes.md)
