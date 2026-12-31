# ADR-036 · Motor 0.6.0: un bando con todos sus bots descalificados pierde

**Estado:** propuesto (rama `fix/v1-validacion-motor`) · **Sustituye en la versión a:** ADR-024 · **Ámbito:** `apps/arena-engine/src/sim/{modes,battle}.ts`, `replay.ts`, `checkpoint.ts`, `engine-deps.json`.

## Contexto

La guía de los bots dice que un bot descalificado pierde la batalla. El motor sólo lo cumplía sin reaparición, donde el descalificado cuenta como eliminado. Con reaparición decidía el marcador: una batalla con un bando entero descalificado podía acabar en empate, y un descalificado que fuera por delante ganaba.

La documentación no decía qué pasa por equipos, cuando se descalifican todos ni cuando coincide con el final.

## Decisión

1. **Un bando pierde cuando todos sus bots están descalificados.** En individual, el bando es el bot.
2. Si de varios bandos sólo queda uno sin descalificar, **gana en ese tick**, sea cual sea el marcador. Va por delante del objetivo de puntos, el límite de tiempo, la prórroga y la eliminación si coinciden en el mismo tick.
3. Si quedan dos o más, la batalla sigue entre ellos. El bando descalificado conserva sus puntos en el marcador, pero no puede ganar.
4. En una batalla de un solo bando (entrenamiento) no hay rival: sigue hasta su final normal y el descalificado no gana.

Casos que la documentación no resolvía, decididos por lo más conservador:

- **Un miembro descalificado con compañeros en juego:** el equipo sigue y puede ganar. Ese bot conserva `outcome = disqualified`, que para su Elo vale lo mismo que una derrota (ADR-E9-002). Como el Elo compara por parejas de rivales, si su equipo gana queda empatado con cada rival derrotado: no suma como sus compañeros y, frente a rivales de más rating, puede subir algo. En la clasificación recibe la victoria del equipo.
- **Todos los bandos que quedaban, en el mismo tick:** empate, sin mirar el marcador. Una serie de torneo igualada se sigue resolviendo con su criterio de siempre.

## Versión del motor

- Cambia el resultado de algunas batallas, así que `engine.version` pasa a **`0.6.0`** (ADR-022, ADR-024). No cambian la física, el hash de estado ni el formato de replay.
- Vuelve `engine.reproduces`, con `["0.5.0"]`. Un replay de 0.5.0 se vuelve a simular **con la regla de entonces** y se verifica con su resultado original. Aquí es posible, al contrario que en ADR-024, porque la trayectoria es idéntica y sólo cambia cuándo y para quién termina.
- Como pide ADR-022, lo prueban replays reales de 0.5.0 (`apps/replay-service/tests/engine-0.5.0-compat.test.ts`). Dos tendrían otro ganador con la regla nueva.
- Un checkpoint de 0.5.0 **no se reanuda** con 0.6.0: la batalla mezclaría dos reglas.
- El siguiente cambio de simulación debe volver a decidir `reproduces`: sólo vale mientras el motor sepa repetir 0.5.0 exactamente.

## Alternativas descartadas

- **Aplicar la regla sin subir la versión:** los replays ya grabados se declararían alterados.
- **Subir la versión sin `reproduces`:** los replays de 0.5.0 dejarían de poder verificarse.
- **Que un solo descalificado hunda a su equipo:** castiga a los compañeros que siguen jugando y ningún documento lo dice.
- **Seguir hasta el límite de tiempo y decidir entonces:** el resultado sería el mismo, con el rival jugando solo varios minutos.

## Consecuencias

- Las batallas ya jugadas conservan su resultado, su Elo y su clasificación.
- Algunas batallas terminan antes.
- **No cambia:** un bot que no llega a arrancar o a conectarse hace perder a todo su equipo en el acto, y si fallan bots de los dos bandos sólo se culpa al primero (TD-088).
- Despliegue y vuelta atrás: `docs/operations/upgrades.md`.
