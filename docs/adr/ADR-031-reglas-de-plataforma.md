# ADR-031 · Las reglas de plataforma son un solo par de valores y no alcanzan a lo ya creado

**Estado:** propuesto (2026-12-28; hueco W-19 de [pending-features.md](../roadmap/pending-features.md#administración-desde-la-web)) · **Ámbito:** `apps/api/src/services/platform-rules.ts`, `apps/api/src/services/battle-ruleset-resolver.ts`, `apps/tournament-worker/src/engine-executor.ts`, `apps/web/src/pages/admin/PlatformRulesPanel.tsx` y `apps/api/openapi.yaml` (0.45.0)

## Contexto

El presupuesto y las categorías prohibidas están en cada fila de `rulesets`, una por modo. Pero el equipamiento de un bot se valida siempre con la misma fila (`mvp-default`), porque un bot se equipa antes de saber a qué va a jugar. Sólo se podían cambiar con SQL. El criterio pide cambiarlos desde la web, con vista previa y auditoría, sin que cambien los torneos y las batallas ya creados.

## Decisión

1. **Un solo presupuesto y una sola lista de categorías para toda la plataforma.** Guardar escribe todas las filas. Un valor por modo sería engañoso: la validación del equipamiento sólo mira una. Los torneos y las reglas personalizadas siguen pudiendo fijar su propio presupuesto.
2. **Vale desde que se guarda, para lo que se cree después:** revisiones de equipamiento y versiones que se creen, se envíen a validación o se publiquen. Una versión ya publicada sigue siendo elegible, como hasta ahora: el presupuesto y las categorías nunca han quitado la elegibilidad.
3. **Lo ya creado no cambia.** Las batallas y los torneos llevan su copia de las reglas ([ADR-021](ADR-021-reglas-de-batalla-presets-y-copia.md), [ADR-022](ADR-022-motor-0-4-0-reglas-ctf-prorroga.md)). Los que son anteriores a esas copias leían el presupuesto de `rulesets` al ejecutarse; el primer cambio guarda el que había en `config.legacyBudgetCredits` de cada fila, y el worker usa ese para ellos. No hace falta migración.
4. **Se confirma lo que se ha visto.** La vista previa da los valores de antes y de después, los bots cuyo último equipamiento dejaría de valer y una huella de lo guardado. Guardar exige esa huella: si otro administrador cambió algo entretanto, 409 y no se guarda nada.
5. **Márgenes:** de 200 a 5000 créditos, los que ya imponía la base de datos. El chasis no se puede prohibir: sin él no hay bot.
6. **Sin reautenticación.** Es un ajuste de juego reversible, como la captura de bandera. Queda en la auditoría como `rules.platform.update`.

## Alternativas descartadas

- **Guardarlo en `system_settings`:** habría dos sitios con el mismo dato, y el que leen las batallas y los torneos es `rulesets`.
- **Retirar o marcar los bots afectados:** no se ha pedido, y cambiaría versiones publicadas.

## Consecuencias

- Hay que desplegar `tournament-worker` antes de cambiar las reglas: el anterior no conoce `legacyBudgetCredits`, y una batalla antigua sin copia jugaría con el presupuesto nuevo.
- Al volver a la versión anterior, las reglas guardadas **siguen valiendo**. Para dejar las de fábrica hay que guardarlas antes (1000 créditos y ninguna categoría).
- `bootstrap` no sobrescribe filas que ya existen, así que no deshace el cambio.
