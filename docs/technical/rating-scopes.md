# Elo de versión y Elo de equipo

## Resumen

Hay tres valoraciones independientes. La individual de cada bot es la de V1 y no cambia. Se añaden la de cada **versión** de un bot y la de cada **equipo**, con su propio historial y sus propios rivales.

**Estado:** implementado y probado en la rama `v1x/c-elo`; sin desplegar.

## Índice

- [Los tres ámbitos](#los-tres-ámbitos)
- [Cuándo puntúa una batalla](#cuándo-puntúa-una-batalla)
- [Tablas](#tablas)
- [Garantías](#garantías)
- [Perfiles de Elo](#perfiles-de-elo)
- [Permisos](#permisos)
- [Documentación relacionada](#documentación-relacionada)

## Los tres ámbitos

| Ámbito | Sujeto | Rivales | Dónde se guarda |
|---|---|---|---|
| Individual | El bot, con cualquier versión | Los bots del otro bando | `ratings` y `rating_events` (V1) |
| Versión | Una versión exacta: `<bot>@<versión>` | Las versiones del otro bando, con su valoración de versión | `scoped_ratings` y `scoped_rating_events` |
| Equipo | El equipo inscrito | El otro equipo | `scoped_ratings` y `scoped_rating_events` |

- **La fórmula es una sola:** `EloSystem`, en `apps/tournament-worker/src/ratings.ts`. Los ámbitos nuevos la llaman; no la copian.
- **En el de equipo hay un único intercambio por batalla.** No es la media de sus bots y un 4 contra 4 mueve lo mismo que un 2 contra 2.
- **Una versión nueva abre la suya desde el valor inicial.** El Elo individual del bot sigue donde estaba.
- **Ninguno depende de los puntos deportivos.** Ganar un campeonato no suma Elo.

La unidad es la **batalla**, como en V1, no el enfrentamiento: un mejor de tres puede mover el Elo tres veces.

## Cuándo puntúa una batalla

Los mismos filtros que el Elo individual: oficial, terminada, con resultado deportivo, sin anular, de un torneo que no esté en borrador y que no sea un descanso. Además se aplica `countsForOfficial`: los amistosos y las pruebas no puntúan. Un torneo sin propósito guardado cuenta como oficial.

El Elo de equipo exige que **los dos** equipos tengan identidad persistente, es decir, que el torneo sea por equipos y que sus inscripciones lleven el equipo (`entries.team_id`). Si falta uno, no puntúa ninguno: la suma dejaría de ser cero. Las versiones sí puntúan.

El resultado del equipo es el de la batalla. Un integrante descalificado no lo cambia; en el Elo de versión cuenta como derrota, igual que en V1. Las decisiones de [ADR-037](../adr/ADR-037-reglamento-equipos-v11.md) siguen pendientes.

## Tablas

Migración `041_scoped_ratings`. Sólo crea tablas y no rellena nada del pasado: los ámbitos nuevos empiezan con la primera batalla posterior.

| Tabla | Contenido |
|---|---|
| `scoped_ratings` | Valoración vigente y V-D-E por ámbito, sujeto, temporada y modo. Guarda la base de la que partió y, si se heredó, de qué temporada y con qué valor |
| `scoped_rating_events` | Libro mayor: antes, cambio, después, K y resultado. En los de equipo, `members` dice quién jugó |
| `rating_profiles` | Perfiles editables |
| `rating_season_profiles` | Copia congelada del perfil de cada temporada |

Para reconstruir un historial basta con `base` y los apuntes no anulados.

## Garantías

- **Repetir un trabajo no duplica nada.** Clave única por batalla, ámbito y sujeto.
- **Dos resultados a la vez no se pisan.** Se bloquea la batalla y después las valoraciones, siempre en el mismo orden.
- **Anular devuelve el cambio exacto** en los tres ámbitos (`revertOfficialBattle`) y deja el apunte marcado.
- **No bloquea a V1.** Se calcula al final del trabajo `update_standings`, en otra transacción: si falla, el Elo individual y la clasificación ya están guardados.

## Perfiles de Elo

Una temporada sin perfil usa las reglas de V1: 1000 de partida y la K del torneo (24 por defecto). Con perfil, éste fija valor inicial, K, modalidades y tamaños de equipo de los **ámbitos de versión y equipo**. El individual sigue siempre las reglas de V1.

| Al cambiar de temporada | Base | Estado |
|---|---|---|
| Reinicio | El valor inicial | Disponible |
| Continuidad | La valoración de la temporada de origen | Disponible |
| Herencia parcial | `inicial + fracción × (anterior − inicial)` | **Propuesta**: la base de datos no admite una temporada que la use hasta la revisión deportiva |

`ratingProfile` (`apps/tournament-worker/src/scoped-ratings.ts`) es el puerto del [contrato](competition-contracts.md#puertos).

## Permisos

El worker lee la copia congelada, añade apuntes y actualiza la valoración vigente. No puede modificar un apunte, cambiar una base ni leer los perfiles editables. Anular exige el rol dueño, como en V1.

Un equipo con apuntes no se puede borrar: la API responde `team_in_use`.

## Documentación relacionada

- [Contratos de competición](competition-contracts.md)
- [Elo con K por liga](../adr/ADR-E9-002-rating-elo.md)
- [Base de datos](database.md)
