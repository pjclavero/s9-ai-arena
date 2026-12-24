# ADR-026 · Lo que el motor no aplica no se anuncia ni se acepta en silencio

**Estado:** propuesto (2026-12-24; implementado en la rama `fix/motor-anuncios-sin-efecto`) · **Issues:** #232 y #233 · **Ámbito:** `packages/game-rules`, `packages/protocol`, `apps/arena-engine`, `apps/replay-service` (estadísticas) y los SDK.

## Contexto

- `sharedTeamVision` ([ADR-000](ADR-000-decisiones-fundacionales.md)) viaja en el WELCOME con el valor del ruleset, pero la simulación nunca lo lee.
- `utility` se acepta en el COMMAND y el motor lo ignora sin avisar. El catálogo no tiene ninguna pieza de utilidad.

El operador no abre funcionalidades nuevas: no se implementa ninguna de las dos.

## Decisión

1. **`sharedTeamVision`.** El campo se conserva en el esquema y en el tipo `Ruleset`. El WELCOME anuncia siempre el valor efectivo, `false`. `loadRuleset` rechaza cualquier otro valor: es el punto por el que pasa todo ruleset al crearse. No se comprueba al leer un replay, un checkpoint o una copia de reglas ya guardada, para que ninguna batalla existente deje de cargarse.
2. **`utility`.** El campo se conserva: retirarlo haría inválida la orden entera, y un bot que lo mande acabaría descalificado por timeouts. Cada ranura distinta se rechaza con `rejected_action` y el motivo `utility_unavailable`, una vez por orden y con el mismo tope que el esquema (8). El resto de la orden se aplica.
3. **El aviso no pasa por la cola de eventos del motor.** `pendingEvents` forma parte del `stateHash` (componente `radioQueue`). Un evento nuevo en esa cola cambiaría el hash de toda batalla con `utility`, y sus replays ya grabados darían «no coincide». El motor entrega el aviso directamente al agente en el mismo ciclo en que recibe la orden.
4. **La versión del motor sigue en 0.5.0.** El verificador es de versión única: subirla dejaría sin verificar todos los replays 0.5.0. ADR-022 y ADR-024 exigen versión nueva cuando cambia la simulación, y aquí no cambia: mismos hashes en cada tick, mismos eventos públicos y mismo resultado. Es el criterio que ya se aplicó a la radio de equipo (ADR-022, PR #234).
5. **Las estadísticas sólo restan de los intentos los rechazos de `fire` y `deployMine`.** La lista es cerrada y es la misma de la que salen los tipos de `canFire` y `canDeployMine` (`FIRE_REJECTIONS`, `MINE_REJECTIONS`). Antes se restaba cualquier rechazo o descarte sobre la ranura, así que un bot podía bajar sus disparos y falsear su precisión nombrando el arma en otra parte de la orden.

## Alternativas descartadas

- **Emitir el rechazo con `emit()`, como los demás:** cambia el `stateHash` y rompe la verificación de replays 0.5.0 con `utility`.
- **Emitirlo así y subir a 0.6.0:** todos los replays 0.5.0 pasarían a `engine_version_mismatch`.
- **Avisar sólo desde `ProtocolServer`:** no llegaría a los agentes en proceso ni a las estadísticas.
- **Rechazar `sharedTeamVision: true` al crear la batalla (`createMode`):** también se ejecuta al re-simular, así que un replay guardado dejaría de verificarse.

## Consecuencias

- Con latencia simulada, el aviso llega al entregar la orden y no cuando surte efecto.
- **Estadísticas, diagnóstico privado:** los rechazos de `utility` cuentan en `rejectionsByReason` y, si la ranura existe, en `perModule[].rejections`. Si se **reprocesa** una batalla anterior con `utility`, ambos suben.
- **Estadísticas públicas:** `utility` no las cambia. La decisión 5 sí corrige, en batallas nuevas y al reprocesar antiguas, las de un bot que hubiera recibido `reactivating` o un descarte de radio sobre la ranura de un arma o de una mina a la que también ordenaba actuar: `shotsFired` y los usos suben a su valor real, y con ellos cambian la precisión y el reparto del daño por módulo. No hay reproceso masivo ni automático del histórico; sólo se recalcula una batalla terminada si se vuelve a entregar su trabajo (`ensureRichStats`, `apps/tournament-worker/src/battle-runner.ts`).
- Ambas quedan como **funcionalidades futuras** en el roadmap: [visión compartida](../roadmap/pending-features.md#vision-compartida) y [utilidades](../roadmap/pending-features.md#utilidades). Cambiarán la simulación: harán falta versión nueva del motor y otro ADR.
