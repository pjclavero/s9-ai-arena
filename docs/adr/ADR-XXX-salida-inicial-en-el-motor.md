# ADR-XXX · Salidas iniciales opcionales, sin subir la versión del motor

**Estado:** propuesto (número provisional; lo asigna el coordinador) · **Ámbito:** `apps/arena-engine/src/sim/battle.ts`, `replay.ts`, `checkpoint.ts`, `apps/replay-service/src/s9r/completeness.ts`.

## Contexto

Un equipo puede preparar desde la web dónde sale cada bot. El motor sólo sabía colocar los vehículos en las salidas del mapa, y el replay tiene que poder repetir la batalla desde la salida real.

## Decisión

1. `BattleConfig.initialPoses` es opcional. Trae la posición, el rumbo y la torreta de **todos** los participantes. Sin él, el motor coloca como siempre.
2. El motor no corrige nada: si falta un bot, sobra uno, o un valor no es un número o cae fuera de la arena, la batalla no arranca. Adaptar la formación al mapa es cosa de `packages/competition/deployment.ts`.
3. Sólo cambia el tick 0. Las reapariciones siguen usando las salidas del mapa.
4. La salida viaja en la cabecera del replay. Esa cabecera lleva `formatVersion: 3`; sin despliegue sigue siendo la 2, con los mismos campos. Un 3 sin salidas, o un 2 con ellas, se rechaza.
5. **`engine.version` sigue en 0.6.0**, y `engine.reproduces` no cambia.

Los bots no reciben ningún campo nuevo. Cada uno ve su propia posición, como antes, y del rival sólo lo que detecten sus sensores.

## Por qué no sube la versión

La regla de ADR-020 y ADR-022 obliga a subirla cuando cambia la simulación de una batalla que ya se podía grabar. Aquí no cambia ninguna: ni física, ni reglas, ni hash de estado, ni Rapier. Lo prueban los hashes fijados antes de este cambio, y una batalla a la que se le piden justo sus salidas por defecto, que da los mismos hashes.

Queda el caso contrario: un motor anterior que lea un replay con despliegue. Sin más, ignoraría el campo, colocaría a los bots en otro sitio y diría «no coincide», como si el replay estuviera manipulado. Por eso el formato 3: ese motor responde `unsupported_format`, que es la verdad.

## Alternativas descartadas

- **Subir a 0.7.0 con `reproduces: ["0.5.0", "0.6.0"]`:** también es correcto, pero cambia la versión de todas las batallas por algo que la mayoría no usa.
- **No marcar el replay:** la vuelta atrás acusaría de manipulación a replays buenos (el riesgo que ADR-021 dejó aceptado).
- **Mover los vehículos después de crear la batalla:** la salida no quedaría en la receta.

## Consecuencias

- Los replays de 0.5.0 y 0.6.0 se siguen verificando igual.
- Tras volver a una versión anterior, los replays con despliegue no se pueden verificar hasta volver a actualizar. Las batallas ya jugadas conservan su resultado.
- Un cambio en la regla de colocación de `deployment.ts` no afecta a ningún replay: guarda la salida, no la formación.
