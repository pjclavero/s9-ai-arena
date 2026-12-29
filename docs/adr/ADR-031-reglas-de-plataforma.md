# ADR-031 · Las reglas de plataforma son un solo par de valores y no alcanzan a lo ya creado

**Estado:** propuesto (2026-12-28; hueco W-19 de [pending-features.md](../roadmap/pending-features.md#administración-desde-la-web)) · **Ámbito:** `apps/api/src/services/platform-rules.ts`, `apps/api/src/services/battle-ruleset-resolver.ts`, `apps/tournament-worker/src/engine-executor.ts`, `apps/web/src/pages/admin/PlatformRulesPanel.tsx` y `apps/api/openapi.yaml` (0.45.0)

## Contexto

El presupuesto y las categorías prohibidas están en cada fila de `rulesets`, una por modo. Pero el equipamiento de un bot se valida siempre con la misma fila (`mvp-default`), porque un bot se equipa antes de saber a qué va a jugar. Sólo se podían cambiar con SQL. El criterio pide cambiarlos desde la web, con vista previa y auditoría, sin que cambien los torneos y las batallas ya creados.

## Decisión

1. **Un solo presupuesto y una sola lista de categorías para toda la plataforma.** Guardar escribe todas las filas. Un valor por modo sería engañoso: la validación del equipamiento sólo mira una. Los torneos y las reglas personalizadas siguen pudiendo fijar su propio presupuesto.
2. **Vale desde que se guarda, para lo que se cree después:** revisiones de equipamiento y versiones que se creen, se envíen a validación o se publiquen. Una versión ya publicada sigue siendo elegible, como hasta ahora: el presupuesto y las categorías nunca han quitado la elegibilidad.
3. **Lo ya creado no cambia.** Las batallas y los torneos llevan su copia de las reglas ([ADR-021](ADR-021-reglas-de-batalla-presets-y-copia.md), [ADR-022](ADR-022-motor-0-4-0-reglas-ctf-prorroga.md)). Los que son anteriores a esas copias leían el presupuesto de `rulesets` al ejecutarse; el primer cambio guarda el que había en `config.legacyBudgetCredits` de cada fila, y el worker usa ese para ellos. No hace falta migración.
   - **Un torneo nace con las reglas de plataforma de ese momento y las conserva.** Tras el primer cambio, crearlo sin presupuesto propio fija el vigente en `tournaments.budget_credits`, y las categorías prohibidas van en su copia de reglas (`forbiddenCategories`, sólo si hay alguna). Las aplican la inscripción, el cierre y el worker. Por eso un bot publicado antes de bajar el presupuesto o de prohibir una categoría puede no entrar en los torneos que se creen después.
   - **Los torneos sin presupuesto propio** (los creados con las reglas de fábrica) no comprobaban ninguno. Al subirlo entrarían bots más caros en un torneo ya abierto, así que la misma transacción les fija el presupuesto **con el que nacieron**: `legacyBudgetCredits` de su fila de `rulesets` o, en el primer cambio, el valor que tenía. Sólo si el nuevo es mayor que ése y sólo en `draft` y `open`: con 1000 → 500 → 900 no se fija nada, y con 1000 → 500 → 3000 se fija 1000. En `closed` y `running` ya no hay altas, y fijarlo descalificaría a quien ya está inscrito.
   - **Caso residual:** si al subir el presupuesto un torneo abierto ya tenía inscrito un bot que costaba más que el de nacimiento, ese bot bloquea el cierre. El organizador puede excluirlo o el dueño inscribir otra versión.
   - **Las categorías** sólo se guardan al crear el torneo. Prohibir una después no afecta a los ya creados, en ningún estado.
   - **Crear un torneo y cambiar las reglas a la vez:** la creación bloquea la fila de `rulesets` en modo compartido y el cambio en modo de escritura, así que uno espera al otro. El cambio no estorba a quien crea batallas.
4. **Se confirma lo que se ha visto.** La vista previa da los valores de antes y de después, lo que tenía cada fila que se sobrescribe, los bots cuyo último equipamiento dejaría de valer y una huella de lo guardado. Guardar exige esa huella: si otro administrador cambió algo entretanto, 409 y no se guarda nada.
5. **Márgenes:** de 200 a 5000 créditos, los que ya imponía la base de datos. El chasis no se puede prohibir: sin él no hay bot.
6. **Sin reautenticación.** Es un ajuste de juego reversible, como la captura de bandera. Queda en la auditoría como `rules.platform.update`, con los valores anteriores de todas las filas sobrescritas y a cuántos torneos se les ha fijado el presupuesto.

## Alternativas descartadas

- **Guardarlo en `system_settings`:** habría dos sitios con el mismo dato, y el que leen las batallas y los torneos es `rulesets`.
- **Retirar o marcar los bots afectados:** no se ha pedido, y cambiaría versiones publicadas.

## Consecuencias

- Una batalla suelta con preajuste, o personalizada sin tope por bot, anuncia a los bots el presupuesto vigente en vez de 1000 fijo. Va en la copia de reglas de las batallas nuevas; los hashes de estado no lo incluyen y los replays ya grabados no cambian.
- Hay que desplegar `tournament-worker` antes de cambiar las reglas: el anterior no conoce `legacyBudgetCredits`, y una batalla antigua sin copia jugaría con el presupuesto nuevo.
- Al volver a la versión anterior, las reglas guardadas **siguen valiendo**. Para dejar los valores de fábrica hay que guardarlos antes (1000 créditos y ninguna categoría). Los torneos creados con la versión anterior nacen sin presupuesto ni categorías propias. Al volver a la nueva, cierra sus inscripciones antes de guardar reglas; o, con la versión anterior, créalos con presupuesto explícito.
- Si alguien puso categorías prohibidas por SQL antes de esta versión, los torneos abiertos de entonces no las llevan en su copia de reglas y no las comprueban.
- Volver a guardar 1000 créditos y ninguna categoría no devuelve exactamente el comportamiento de fábrica. Desde el primer cambio de presupuesto, los torneos nuevos nacen con el vigente fijado, también si es 1000, y por tanto lo comprueban; de fábrica nacen sin presupuesto propio y no comprueban ninguno.
- `bootstrap` no sobrescribe filas que ya existen, así que no deshace el cambio.
