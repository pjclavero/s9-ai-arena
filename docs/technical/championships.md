# Campeonatos

## Resumen

Un campeonato reúne, en orden, varios torneos de una misma temporada. Está en la tabla `championships` (migración 039) y se ve en `#/championships`. Aquí se describen su estructura y su ciclo; los puntos los pone el [reglamento](competition-contracts.md#quién-es-dueño-de-qué).

**Estado:** implementado en la rama de desarrollo, sin desplegar y sin puntuación propia.

## Índice

- [Reglas](#reglas)
- [Estados](#estados)
- [API](#api)
- [Evidencias](#evidencias)
- [Documentación relacionada](#documentación-relacionada)

## Reglas

- Un torneo no necesita campeonato, y como mucho está en uno.
- Sólo entran torneos oficiales, de la misma temporada y del mismo tipo de participante: bots o equipos.
- **Un torneo que ya ha jugado ni entra, ni sale, ni cambia de puesto.** El orden puede decidir cuánto vale.
- Mientras está en un campeonato, un torneo no cambia de temporada.
- Nada de esto toca batallas, Elo ni la clasificación de la temporada.

## Estados

| Estado | Quién lo ve | Qué se puede hacer |
|---|---|---|
| `draft` | Administradores | Cambiar nombre y torneos, abrirlo con al menos uno, cancelarlo |
| `active` | Todos | Lo mismo, y cerrarlo cuando sus torneos hayan terminado. Impide cerrar la temporada |
| `closed` | Todos | Nada |
| `cancelled` | Todos | Nada. Al cancelarlo se sueltan los torneos que no han jugado |

## API

| Operación | Ruta | Rol |
|---|---|---|
| `listChampionships`, `getChampionship` | `GET /championships` y `/championships/{id}` | Visitante |
| `createChampionship` | `POST /championships` | Administrador |
| `updateChampionship` | `PATCH /championships/{id}` | Administrador |
| `setChampionshipState` | `POST /championships/{id}/state` | Administrador |
| `setChampionshipTournaments` | `PUT /championships/{id}/tournaments` | Administrador |

Quien modifica manda la `version` que leyó. La lista de torneos se envía entera y en orden. El campeonato, sus torneos y la temporada se bloquean siempre en ese orden.

## Evidencias

- `apps/api/src/v1x-championships.test.ts`
- `apps/web/tests/v1x-competition-pages.test.tsx`

## Documentación relacionada

- [Temporadas](seasons.md)
- [Torneos](tournaments.md)
