# Temporadas

## Resumen

Una temporada agrupa torneos y tiene su propio Elo y su propia clasificación. Está en la tabla `seasons` (migración 039) y se gestiona en Administración → Temporadas. Sólo puede haber **una oficial abierta**: es la que enseña el ranking público.

**Estado:** implementado en la rama de desarrollo, sin desplegar. El diseño de partida está en [SEASONS](../planning/SEASONS.md).

## Índice

- [Tipos y estados](#tipos-y-estados)
- [Qué cuenta](#qué-cuenta)
- [Cerrar mientras se juega](#cerrar-mientras-se-juega)
- [API](#api)
- [Qué hace la migración 039](#qué-hace-la-migración-039)
- [Para quien desarrolla](#para-quien-desarrolla)
- [Evidencias](#evidencias)
- [Documentación relacionada](#documentación-relacionada)

## Tipos y estados

| Tipo | Ranking | Cuántas abiertas |
|---|---|---|
| `official` | El público | Una; lo impone un índice único |
| `test` | El suyo, aparte | Las que hagan falta |

El estado va de `draft` a `active` y de ahí a `closed`, sin vuelta atrás. Un borrador no admite torneos y sólo lo ven los administradores.

- **Abrir** copia las reglas con las que puntúa (`rules_summary`). Si es oficial, cierra la anterior en la misma transacción.
- **Cerrar** fija el Elo y la clasificación. No admite torneos nuevos.
- **Pasar a pruebas** cambia el tipo de una oficial, abierta o cerrada, una sola vez. La vista previa enseña los torneos y campeonatos sin terminar, que siguen en ella y no lo impiden. No toca torneos, Elo ni clasificación.

Las tres piden la versión leída, la frase de la vista previa y la contraseña (y el código, con 2FA). Quedan en la auditoría.

## Qué cuenta

Lo decide únicamente `countsForOfficial` ([contrato](competition-contracts.md)): batalla oficial, con resultado deportivo y sin anular, de un torneo con `purpose = 'official'` que no esté en borrador. Lo usan, a través de `official-battle.ts`, los tres Elo, la clasificación y la comparación. Los torneos `friendly` y `test` se juegan igual, pero no cambian ni el Elo ni la clasificación de su temporada.

En una temporada de pruebas valen las mismas reglas: sus batallas mueven los tres Elo y la clasificación **de esa temporada**, nunca los de la oficial.

El perfil de Elo de una temporada se elige en [Perfiles de Elo](rating-scopes.md#perfiles-de-elo) y se guarda en `rating_season_profiles`; `ratingProfileId` lo lee de ahí.

Manda la temporada **del torneo**, no la fecha. Un torneo sólo cambia de temporada mientras no tenga ninguna batalla: el Elo no se puede recalcular.

Sin ninguna oficial abierta, `GET /standings` sin `seasonId` devuelve una lista vacía y crear un torneo sin decir la temporada responde 409 `season_closed`. Pedir una temporada que no existe, o que aún es un borrador, responde 404 `season_not_found`.

El ranking de la web pide siempre la temporada por su identificador. La caché de la API y la del navegador van por temporada: al abrir otra no se mezclan. Un resultado aplicado por el worker, que es otro proceso, puede tardar hasta 60 segundos en verse, como en la V1.

## Cerrar mientras se juega

El cierre se niega, con la lista, si queda un torneo sin terminar ni cancelar, un campeonato en juego o un resultado sin aplicar (una batalla todavía en marcha de un torneo cancelado, o trabajos `process_result` y `update_standings` en cola, en curso o en revisión).

Quien escribe un resultado toma un cerrojo compartido de la temporada, y quien la cierra, el exclusivo. Así, lo que ya se estaba escribiendo entra entero, y lo que llega después no cuenta. Crear un torneo bloquea la fila de su temporada, con el mismo efecto.

Las tres valoraciones comprueban la temporada con el mismo cerrojo y dentro de su transacción. Una temporada cerrada no cambia ni al arrancar el worker, que recalcula las demás, ni al revertir una batalla (`season_closed`).

## API

| Operación | Ruta | Rol |
|---|---|---|
| `listSeasons` | `GET /seasons` | Visitante: oficiales abiertas y cerradas. Organizador: también las de pruebas |
| `listAdminSeasons`, `createSeason` | `GET` y `POST /admin/seasons` | Administrador |
| `updateSeason` | `PATCH /admin/seasons/{id}` | Administrador. Tras abrirla, sólo el nombre |
| `previewSeasonAction` | `POST /admin/seasons/{id}/preview` | Administrador. No cambia nada |
| `activateSeason`, `closeSeason`, `convertSeason` | `POST /admin/seasons/{id}/activate`, `/close` y `/convert` | Administrador, con contraseña |
| `setTournamentSeason` | `PUT /tournaments/{id}/season` | Quien creó el torneo o el personal |

`createTournament` admite `seasonId` (por defecto, la oficial abierta) y `purpose` (por defecto, `official`).

## Qué hace la migración 039

- Registra `season-1`, la de la V1, como **oficial y abierta**: al aplicarla no cambia nada de lo que se ve. Pasarla a pruebas lo decide el propietario desde la web.
- Si los datos mencionan otra temporada, la registra como de pruebas.
- Añade a `tournaments` las columnas `purpose`, `championship_id` y `stage`, y una clave ajena de `season_id` a `seasons`.
- Crea `championships` ([campeonatos](championships.md)).

No cambia ni borra ninguna batalla, Elo ni clasificación.

**No se puede deshacer** si hay otra temporada, si `season-1` ya no es oficial y abierta, o si existe algún torneo amistoso o de prueba o algún campeonato: habría que restaurar la copia ([actualizaciones](../operations/upgrades.md)).

## Para quien desarrolla

- La temporada vigente se lee de la base de datos con `activeSeasonId(db)`, en `apps/tournament-worker/src/season.ts`. `resolveSeasonId` es asíncrona y puede devolver `null`.
- `tournamentCompetition(db, id)`, en el mismo fichero, es el puerto del contrato.
- Una prueba que inserte un torneo con una temporada inventada tiene que registrarla antes, con `registerSeason` (`testing/fixtures.ts`).

## Evidencias

- `apps/api/src/v1x-seasons.test.ts`: recorrido completo, permisos, dos activaciones a la vez y cierre con un resultado a medias.
- `apps/api/src/db/migration-039.test.ts`: datos de la V1, restricciones y vuelta atrás.
- `apps/web/tests/v1x-seasons-page.test.tsx`: la pantalla de administración.
- `apps/web/tests/v1x-competition-pages.test.tsx`: ranking, torneos y ficha del bot.

## Documentación relacionada

- [Torneos](tournaments.md#clasificación-y-rating)
- [Contratos de competición](competition-contracts.md)
- [Administración desde la web](../user/administration.md#temporadas)
