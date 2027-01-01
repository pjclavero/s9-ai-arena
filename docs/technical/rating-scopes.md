# Elo de versión y Elo de equipo

## Resumen

Hay tres valoraciones independientes. La individual de cada bot es la de V1 y no cambia. Se añaden la de cada **versión** de un bot y la de cada **equipo**, con su propio historial y sus propios rivales.

**Estado:** implementado en la rama de desarrollo, sin desplegar.

## Índice

- [Los tres ámbitos](#los-tres-ámbitos)
- [Cuándo puntúa una batalla](#cuándo-puntúa-una-batalla)
- [Tablas](#tablas)
- [Garantías](#garantías)
- [Perfiles de Elo](#perfiles-de-elo)
- [API y pantallas](#api-y-pantallas)
- [Comparación con el recálculo](#comparación-con-el-recálculo)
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

La unidad es la **batalla**, como en V1, no el enfrentamiento: un mejor de tres puede mover el Elo tres veces. Por eso no parte de `MatchOutcome`, que es de los puntos.

## Cuándo puntúa una batalla

Hay un criterio, `countsForOfficial`, y un sitio que lo aplica a las filas: [`official-battle.ts`](../../apps/tournament-worker/src/official-battle.ts). Lo usan los tres Elo, la clasificación de la temporada y la comparación. Puntúa una batalla oficial, terminada, con resultado deportivo (ni `technical_limit` ni `recording_limit`), sin anular y que no sea un descanso, de un torneo oficial que no esté en borrador. Los amistosos y las pruebas no puntúan.

La temporada tiene que admitir resultados: una cerrada no cambia en ninguno de los tres. Se comprueba dentro de la transacción que escribe. Una temporada de pruebas lleva su propia cuenta con las mismas reglas.

El Elo de equipo exige que **los dos** equipos tengan identidad persistente, es decir, que el torneo sea por equipos y que sus inscripciones lleven el equipo (`entries.team_id`). Si falta uno, no puntúa ninguno: la suma dejaría de ser cero. Las versiones sí puntúan.

Qué equipo jugó en cada bando lo dice `homeTeamOf` ([`sides.ts`](../../packages/competition/sides.ts)): el local guardado en la batalla o, si no hay, la paridad del juego.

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
- **Anular devuelve el cambio exacto** en los tres ámbitos (`returnAnnulledRatings`, en el worker) y deja el apunte marcado. No recalcula las batallas posteriores ([detalle](champion-review.md#anular-un-resultado)).
- **No bloquea a V1.** Se calcula al final del trabajo `update_standings`, en otra transacción: si falla, el Elo individual y la clasificación ya están guardados.

## Perfiles de Elo

Una temporada sin perfil usa las reglas de V1: 1000 de partida y la K del torneo (24 por defecto). Con perfil, éste fija valor inicial, K, modalidades y tamaños de equipo de los **ámbitos de versión y equipo**. El individual sigue siempre las reglas de V1.

| Al cambiar de temporada | Base | Estado |
|---|---|---|
| Reinicio | El valor inicial | Disponible |
| Continuidad | La valoración de la temporada de origen, que tiene que estar **cerrada** | Disponible |
| Herencia parcial | `inicial + fracción × (anterior − inicial)` | **Propuesta**: la base de datos no admite una temporada que la use hasta la revisión deportiva |

La temporada tiene que existir y no estar cerrada. Guarda una copia del perfil. Se puede asignar o quitar mientras no tenga ningún apunte en los ámbitos nuevos; después la API responde `rules_frozen`. Un cerrojo por temporada impide asignarlo a la vez que se guarda el primer apunte.

El mínimo de batallas y la inactividad sólo quitan el puesto en la lista (`ladderStatus`): no cambian el Elo.

`ratingProfile` (`apps/tournament-worker/src/scoped-ratings.ts`) es el puerto del [contrato](competition-contracts.md#puertos).

## API y pantallas

| Operación | Ruta | Rol |
|---|---|---|
| `listRatings` | `GET /ratings?scope=bot\|bot_version\|team` | cualquiera |
| `getRatingHistory` | `GET /ratings/history?scope=…&subjectId=…` | cualquiera |
| `listRatingProfiles`, `createRatingProfile` | `/admin/rating-profiles` | `admin` |
| `updateRatingProfile`, `deleteRatingProfile` | `/admin/rating-profiles/{profileId}` | `admin` |
| `assignRatingProfile` | `PUT /admin/rating-seasons/{seasonId}` | `admin` |
| `compareRatings` | `GET /admin/ratings/compare` | `admin` |

Un bot privado ajeno no se identifica en las listas ni entre los integrantes de un equipo, y su historial responde igual que si no existiera.

Pantallas: `#/ratings` (`RatingsPage.tsx`) y `#/rating-profiles` (`RatingProfilesPage.tsx`), en `apps/web/src/pages/competition/`.

## Comparación con el recálculo

`compareSeasonRatings` (`apps/tournament-worker/src/rating-compare.ts`) cubre MB-004. Corre en una transacción `READ ONLY` y enseña:

- cambios que no son los que da la fórmula, o que no parten de donde acabó el anterior;
- valoraciones y V-D-E que no son la suma de sus apuntes;
- batallas que tenían que puntuar y no lo hicieron, o al revés; las que siguen en cola no cuentan como diferencia. En versión y equipo sólo se echa en falta lo jugado después de aplicar la migración 041: lo anterior (`beforeScopes`) y lo que el perfil deja fuera (`outsideProfile`) se cuenta aparte;
- filas de la clasificación por puntos distintas de las recalculadas.

Límite: una anulación no guarda cuándo ocurrió. Si un sujeto tiene alguna, no se comprueba que sus apuntes encadenen; lo demás, sí.

## Permisos

El worker lee la copia congelada, añade apuntes y actualiza la valoración vigente. No puede modificar un apunte, cambiar una base ni leer los perfiles editables. Anular lo marca la API y el worker devuelve los apuntes: ninguno de los dos puede hacer la parte del otro ([detalle](champion-review.md#para-quien-desarrolla)).

Un equipo con apuntes no se puede borrar: la API responde `team_in_use`.

## Documentación relacionada

- [Contratos de competición](competition-contracts.md)
- [Elo con K por liga](../adr/ADR-E9-002-rating-elo.md)
- [Base de datos](database.md)
