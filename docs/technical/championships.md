# Campeonatos

## Resumen

Un campeonato reúne, en orden, varios torneos de una misma temporada. Está en la tabla `championships` (migración 039) y se ve en `#/championships`. Aquí se describen su estructura, su ciclo y de dónde sale su clasificación; el cálculo está en [puntos deportivos](competition-scoring.md#campeonato).

**Estado:** implementado en la rama de desarrollo, sin desplegar.

## Índice

- [Reglas](#reglas)
- [Estados](#estados)
- [Reglas de puntos y clasificación](#reglas-de-puntos-y-clasificación)
- [API](#api)
- [Evidencias](#evidencias)
- [Documentación relacionada](#documentación-relacionada)

## Reglas

- Un torneo no necesita campeonato, y como mucho está en uno.
- Sólo entran torneos oficiales, de la misma temporada y del mismo tipo de participante: bots o equipos.
- **Un torneo que ya ha jugado ni entra, ni sale, ni cambia de puesto.** El orden puede decidir cuánto vale.
- Mientras está en un campeonato, un torneo no cambia de temporada.
- **El de una temporada de pruebas** no sale en la lista para visitantes ni usuarios; quien organiza sí lo ve. Su ficha se abre por identificador, con `seasonKind: "test"`.
- Nada de esto toca batallas, Elo ni la clasificación de la temporada.

## Estados

| Estado | Quién lo ve | Qué se puede hacer |
|---|---|---|
| `draft` | Administradores | Cambiar nombre, torneos y reglas de puntos, abrirlo con al menos uno, cancelarlo |
| `active` | Todos | Cambiar nombre y torneos, cancelarlo, y cerrarlo cuando sus torneos hayan terminado. Impide cerrar la temporada |
| `closed` | Todos | Nada |
| `cancelled` | Todos | Nada. Al cancelarlo se sueltan los torneos que no han jugado |

## Reglas de puntos y clasificación

- En el borrador se elige una plantilla de plataforma de tipo `championship`: la ficha es pública y la nombra. No admite ajustes propios: para cambiar algo se duplica la plantilla.
- **Al abrirlo** se guarda en `championships.rules` una copia con huella (`buildFrozenRules`). Sin plantilla se guardan las reglas de la V1: suma de los puntos de cada torneo. Un trigger impide cambiarla después, y una versión nueva de la plantilla no la toca.
- El multiplicador no es del campeonato, sino de cada torneo: una final doble se marca en las reglas de esa final.
- La clasificación no se guarda. `getChampionshipTable` la calcula al pedirla con los torneos terminados, y nombra los que aún no suman.
- Una batalla anulada deja de contar, también con el campeonato cerrado. La vista previa de la anulación lo avisa, y después un administrador ve en el campeonato qué se anuló tras el cierre (`annulledAfterClose`). Ratificar o rectificar al campeón de un torneo no cambia los puntos ([resultados anulados](champion-review.md)).
- **Bots privados:** conservan su puesto y su total como «Bot privado», sin identificador ni cuenta. La cuenta diría en qué torneos jugó y bastaría para saber cuál es. Que uno de los torneos se emita no lo descubre.

## API

| Operación | Ruta | Rol |
|---|---|---|
| `listChampionships`, `getChampionship` | `GET /championships` y `/championships/{id}` | Visitante |
| `createChampionship` | `POST /championships` | Administrador |
| `updateChampionship` | `PATCH /championships/{id}` | Administrador |
| `setChampionshipState` | `POST /championships/{id}/state` | Administrador |
| `setChampionshipTournaments` | `PUT /championships/{id}/tournaments` | Administrador |
| `setChampionshipRules` | `PUT /championships/{id}/rules` | Administrador. Sólo en borrador; después, 409 `rules_frozen` |
| `getChampionshipTable` | `GET /championships/{id}/table` | Visitante; la de un borrador, sólo administradores |

Quien modifica manda la `version` que leyó. La lista de torneos se envía entera y en orden. El campeonato, sus torneos y la temporada se bloquean siempre en ese orden.

## Evidencias

- `apps/api/src/v1x-championships.test.ts`
- `apps/api/src/v1x-integration.test.ts`: ocho torneos con seis computables y final doble, reglas congeladas, privacidad y anuladas.
- `apps/web/tests/v1x-competition-pages.test.tsx`

## Documentación relacionada

- [Temporadas](seasons.md)
- [Plantillas y puntos deportivos](competition-scoring.md)
- [Torneos](tournaments.md)
