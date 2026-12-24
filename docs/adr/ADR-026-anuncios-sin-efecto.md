# ADR-026 · Lo que el motor no aplica no se anuncia ni se acepta en silencio

**Estado:** propuesto (2026-12-24; implementado en la rama `fix/motor-anuncios-sin-efecto`) · **Issues:** #232 y #233 · **Ámbito:** `packages/game-rules`, `packages/protocol`, `apps/arena-engine` y los SDK.

## Contexto

- `sharedTeamVision` ([ADR-000](ADR-000-decisiones-fundacionales.md)) viaja en el WELCOME con el valor del ruleset, pero la simulación nunca lo lee.
- `utility` se acepta en el COMMAND y el motor lo ignora sin avisar. El catálogo no tiene ninguna pieza de utilidad.

El operador no abre funcionalidades nuevas: no se implementa ninguna de las dos.

## Decisión

1. **`sharedTeamVision`.** El campo se conserva en el esquema y en el tipo `Ruleset`. El WELCOME anuncia siempre el valor efectivo, `false`. `loadRuleset` rechaza cualquier otro valor: es el punto por el que pasa todo ruleset al crearse. No se comprueba al leer un replay, un checkpoint o una copia de reglas ya guardada, para que ninguna batalla existente deje de cargarse.
2. **`utility`.** El campo se conserva: retirarlo haría inválida la orden entera, y un bot que lo mande acabaría descalificado por timeouts. Cada ranura distinta se rechaza con `rejected_action` y el motivo `utility_unavailable`, una vez por orden y con el mismo tope que el esquema (8). El resto de la orden se aplica.
3. **El aviso no pasa por la cola de eventos del motor.** `pendingEvents` forma parte del `stateHash` (componente `radioQueue`). Un evento nuevo en esa cola cambiaría el hash de toda batalla con `utility`, y sus replays ya grabados darían «no coincide». El motor entrega el aviso directamente al agente en el mismo ciclo en que recibe la orden.
4. **La versión del motor sigue en 0.5.0.** El verificador es de versión única: subirla dejaría sin verificar todos los replays 0.5.0. ADR-022 y ADR-024 exigen versión nueva cuando cambia la simulación, y aquí no cambia: mismos hashes en cada tick, mismos eventos públicos y mismo resultado. Es el criterio que ya se aplicó a la radio de equipo (ADR-022, PR #234).

## Alternativas descartadas

- **Emitir el rechazo con `emit()`, como los demás:** cambia el `stateHash` y rompe la verificación de replays 0.5.0 con `utility`.
- **Emitirlo así y subir a 0.6.0:** todos los replays 0.5.0 pasarían a `engine_version_mismatch`.
- **Avisar sólo desde `ProtocolServer`:** no llegaría a los agentes en proceso ni a las estadísticas.
- **Rechazar `sharedTeamVision: true` al crear la batalla (`createMode`):** también se ejecuta al re-simular, así que un replay guardado dejaría de verificarse.

## Consecuencias

- Con latencia simulada, el aviso llega al entregar la orden y no cuando surte efecto.
- **Estadísticas:** los rechazos aparecen en el diagnóstico privado del dueño (`rejectionsByReason`). Si se **reprocesan** las de una batalla anterior con `utility`, sus rechazos suben. Lo deportivo no cambia.
- Cuando existan utilidades o visión compartida, cambiará la simulación: harán falta versión de motor y otro ADR.
