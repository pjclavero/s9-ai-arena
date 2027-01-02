# Plantillas y puntos deportivos

## Resumen

Cómo se calculan las tablas de un torneo y de un campeonato y qué admite una plantilla de reglamento. El cálculo es puro y está en [`packages/competition/scoring.ts`](../../packages/competition/scoring.ts); la validación de las plantillas, en [`templates.ts`](../../packages/competition/templates.ts). Un torneo sin plantilla puntúa igual que en la V1.

**Estado:** implementado en la rama de desarrollo, sin desplegar.

## Índice

- [Dos niveles](#dos-niveles)
- [Torneo](#torneo)
- [Campeonato](#campeonato)
- [Desempate](#desempate)
- [Qué admite una plantilla](#qué-admite-una-plantilla)
- [Límites del administrador](#límites-del-administrador)
- [De las batallas a los puntos](#de-las-batallas-a-los-puntos)
- [Equivalencia con la V1](#equivalencia-con-la-v1)
- [Dónde se guarda](#dónde-se-guarda)
- [Quién puede qué](#quién-puede-qué)
- [Reglas congeladas](#reglas-congeladas)
- [Batallas anuladas](#batallas-anuladas)
- [Pruebas](#pruebas)
- [Documentación relacionada](#documentación-relacionada)

## Dos niveles

| Nivel | Qué suma | Función |
|---|---|---|
| Torneo | Puntos de cada enfrentamiento, bonificaciones y penalizaciones | `scoreTournament` |
| Campeonato | Un resultado por torneo | `scoreChampionship` |

Un enfrentamiento no cuenta dos veces:

- Si el campeonato reparte puntos por puesto, cada torneo aporta los de su puesto, más sus bonificaciones y menos sus penalizaciones. Los puntos de los enfrentamientos sólo sirven para ordenar ese torneo.
- Si no los reparte, cada torneo aporta su total. Nunca se suman las dos cosas.
- La clasificación de la temporada sigue siendo la de la V1: cada enfrentamiento oficial, una vez. Ganar un campeonato no suma en ella.
- El mismo enfrentamiento o el mismo torneo recibido dos veces cuenta una. Si llega con datos distintos, el cálculo se detiene con un error.

## Torneo

- **Formatos de liga** (liga, todos contra todos, suizo y equipos): se ordena por puntos y desempate. El campeón es el primero, si ha jugado algo.
- **Eliminatorias:** manda la ronda alcanzada, no los puntos. Quienes caen en la misma ronda comparten puesto: los dos semifinalistas son terceros. El campeón es quien gana la final. Si la final queda sin resultado no hay campeón y los dos finalistas son segundos.
- **Descanso:** vale lo que diga la plantilla. En la V1, cero. No es una victoria ni cuenta como partida.
- **Sin resultado deportivo** (fallo técnico agotado): cero puntos para los dos. No es un empate.

## Campeonato

El orden es siempre el mismo:

1. Resultado de cada torneo.
2. **Multiplicador** del torneo.
3. Elección de los mejores N.
4. Suma.
5. Desempate.

**El multiplicador se aplica antes de elegir los mejores resultados.** Ejemplo con seis computables: siete torneos de 15 puntos y una final doble en la que se hacen 10. Multiplicando antes, la final vale 20 y entra: 5 × 15 + 20 = 95. Eligiendo antes, los 10 se descartarían y quedarían 6 × 15 = 90.

- Sólo aportan los torneos oficiales y terminados. Amistosos, pruebas, cancelados y torneos en juego no aportan, y la tabla dice cuáles quedan fuera.
- Un torneo cuenta como participación si se jugó al menos un enfrentamiento. Inscribirse no basta.
- Quien no llega a la participación mínima aparece detrás de todos los clasificados, aunque tenga más puntos.
- El multiplicador es de cada torneo, no del campeonato. Así una final puede valer doble.
- Una penalización forma parte del resultado de su torneo: se multiplica y se descarta con él.

## Desempate

El orden es el de la plantilla. Empieza siempre por los puntos y acaba siempre en la cabeza de serie, el único criterio que nunca empata.

| Criterio | Gana |
|---|---|
| `wins` | Más victorias |
| `head_to_head` | El balance de los enfrentamientos directos. Si forman un círculo (A gana a B, B a C y C a A), se usa el balance dentro del círculo y, si sigue igual, el criterio siguiente |
| `score_difference` | Mayor diferencia de puntuación en las batallas |
| `score_for` | Más puntuación en las batallas |
| `best_position` | Mejor puesto en un torneo (sólo campeonatos) |
| `fewer_penalties` | Menos puntos perdidos por penalización |
| `seed` | El primero en inscribirse |

En un campeonato, victorias, directos y diferencias son los de todos sus torneos terminados, también los descartados. Cada fila empatada a puntos dice qué criterio la colocó y con qué valor.

## Qué admite una plantilla

| Campo | Torneo | Campeonato |
|---|---|---|
| Puntos por victoria, empate, derrota y descanso | sí | no: los fija cada torneo |
| Bonificaciones y penalizaciones | sí | no: van en cada torneo |
| Multiplicador | sí, salvo amistoso y entrenamiento | no: va en cada torneo |
| Puntos por puesto, mejores N y participación mínima | no | sí |
| Desempate | sí | sí |

Un valor que no se iba a usar se rechaza en lugar de guardarse. También se rechaza que perder valga como ganar, que descansar valga más que ganar o que un puesto peor dé más puntos.

Los puntos van de medio en medio y el multiplicador de cuarto en cuarto. Son exactos en binario, así que las sumas no arrastran decimales.

**Objetivos que se pueden bonificar:** bajas de rivales y bots en pie al terminar. Son los que las estadísticas de batalla calculan en los modos permitidos en torneos. Banderas y zonas no están, porque esos modos siguen fuera de los torneos. **Penalizaciones:** bots descalificados. Las plantillas de fábrica no traen ninguna.

## Límites del administrador

Cada plantilla de plataforma dice qué puede cambiar un organizador y entre qué valores. Un campo sin límite declarado queda fijo. Dejar el valor de la plantilla siempre vale. Contar «todos los resultados» sólo se permite si no hay máximo.

## De las batallas a los puntos

[`apps/tournament-worker/src/match-outcomes.ts`](../../apps/tournament-worker/src/match-outcomes.ts) convierte las filas de un torneo en `MatchOutcome`. Es el único sitio que lo hace para los puntos. El Elo no parte de ahí: va por batalla, no por enfrentamiento ([cuándo puntúa](rating-scopes.md#cuándo-puntúa-una-batalla)).

Qué bando es el local lo dice `homeTeamOf` ([`sides.ts`](../../packages/competition/sides.ts)): el guardado en la batalla o, si no hay, la paridad del juego.

Las estadísticas de una batalla pueden llegar un poco después que su resultado. Con bonificaciones, `battlesWithoutStats` dice cuántas faltan.

## Equivalencia con la V1

La plantilla «Liga clásica» tiene los valores de la V1: 3, 1 y 0, descanso a cero y desempate por puntos, directos, diferencia y cabeza de serie. `match-outcomes.test.ts` la compara fila a fila con `leagueTable` en torneos al azar de los cuatro formatos de tabla, con empates, series, descansos, partidas fallidas y límites técnicos.

## Dónde se guarda

Migración `040_rule_templates`:

| Tabla | Qué guarda |
|---|---|
| `rule_templates` | Nombre, tipo, dueño, versión vigente y, en las de un organizador, la plantilla de plataforma que le pone los límites |
| `rule_template_versions` | Las reglas de cada versión. Un trigger impide cambiarlas o borrarlas |
| `championships` (de la 039) | La plantilla elegida y, desde que se abre, la copia de sus reglas. Un trigger impide cambiarla |
| `tournament_rules` | La plantilla elegida por un torneo, sus ajustes y la copia congelada. Otro trigger impide cambiar una fila congelada; se borra con su torneo |

Un torneo sin fila en `tournament_rules`, o con la fila vacía, puntúa como en la V1. La fila vacía es la de quien volvió a «las de siempre»: conserva el contador de versión.

La 040 siembra las seis plantillas de fábrica con valores escritos en la propia migración.

Editar guarda siempre una versión nueva. Quien edita manda la versión que leyó: si cambió mientras tanto, recibe `409 template_version_conflict`. Lo mismo al elegir las reglas de un torneo.

## Quién puede qué

- **Administrador:** lleva las plantillas de plataforma y sus límites, y puede leer las de todos.
- **Organizador y moderador:** usan las de plataforma y llevan las suyas. Sus reglas se comparan con los límites que la plantilla de plataforma tenga **en ese momento**, también al importar un fichero. Una plantilla ajena da 404.
- **Cualquiera:** lee las reglas y la tabla explicada de un torneo. Si salen de la plantilla de un organizador, no se dice cuál. Un bot privado ajeno sale como «Bot privado».

Cada escritura deja su apunte en la auditoría (`rule_template.*` y `tournament.rules`).

## Reglas congeladas

`closeEntries` fija las reglas en su misma transacción y con el torneo bloqueado. Elegir reglas toma el mismo cerrojo, así que no puede quedar un torneo cerrado con reglas a medio cambiar. La copia lleva su huella SHA-256 y se comprueba en cada lectura: si no casa, no se puntúa.

[`frozen-rules.ts`](../../apps/tournament-worker/src/frozen-rules.ts) tiene el puerto `frozenRules` y a quien lo usa: el campeón, los emparejamientos del suizo y la clasificación por equipos. Con bonificaciones, el torneo espera hasta diez minutos a las estadísticas de la última batalla antes de coronar a nadie; lo termina la pasada periódica de rescate.

Dos cosas no dependen de la plantilla. En una eliminatoria, el campeón es quien gana la final. Y la clasificación de la temporada sigue sumando 3, 1 y 0.

Un campeonato congela las suyas al abrirse ([campeonatos](championships.md#reglas-de-puntos-y-clasificación)). Las plantillas de amistoso y de entrenamiento sólo sirven en un torneo con `purpose` distinto de `official`, y las demás, en uno oficial.

## Batallas anuladas

Una batalla anulada no cuenta en ningún sitio: ni en la tabla de su torneo, con plantilla o sin ella, ni en el suizo, ni en un campeonato, ni en el Elo o la clasificación de la temporada. La serie se decide con las demás partidas; sin ninguna válida, el enfrentamiento queda sin resultado. En la doble eliminación, la segunda gran final que no hizo falta jugar sólo vale mientras el invicto siga ganando la primera; si no, no hay campeón calculado. Lo resuelven `countedMatch` y `countedInTournament` ([`results.ts`](../../apps/tournament-worker/src/results.ts)).

La V1 sí las contaba en la tabla del torneo. Es un cambio aprobado por el propietario el 2027-01-01.

Lo ya decidido no se rehace:

- En una eliminatoria, quien pasó de ronda sigue habiendo pasado.
- El campeón de un torneo terminado se conserva. `tournamentChampion` da el guardado, el que sale hoy y si difieren, también por equipos (`tournaments.champion_team_id`, desde la 040). La tabla lo avisa con `championDiffers`. Si difieren, queda provisional hasta que un administrador lo ratifica o lo rectifica ([resultados anulados](champion-review.md)).

## Pruebas

- `packages/competition/scoring.test.ts`: liga clásica, copa, campeonato de ocho torneos con seis computables y final doble, desempates y validación.
- `apps/tournament-worker/src/match-outcomes.test.ts`: equivalencia con la V1 y lectura de las filas.
- `apps/api/src/v1x-rule-templates.test.ts`: permisos, límites, concurrencia, congelado, campeón y privacidad contra PostgreSQL.
- `apps/api/src/db/migration-040.test.ts`: ida, vuelta, datos de la V1 e inmutabilidad.
- `apps/api/src/v1x-integration.test.ts`: campeonato completo con la API y el worker reales.
- `apps/web/tests/v1x-rule-templates.test.tsx`: pantallas.

## Documentación relacionada

- [Contratos de competición](competition-contracts.md)
- [Torneos](tournaments.md)
- [Reglas de puntos, para quien organiza](../user/scoring-rules.md)
- [Reglamento de equipos, propuesto](../adr/ADR-037-reglamento-equipos-v11.md)
