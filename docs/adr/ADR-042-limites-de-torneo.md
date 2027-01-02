# ADR-042 · Límites de masa y de equipo en los torneos

**Estado:** PROPUESTO · **Ámbito:** `POST /tournaments`, `version-eligibility.ts`, `packages/competition/lineup.ts`, `apps/tournament-worker/src/battle-runner.ts`, migración 047.

## Contexto

Un torneo sólo podía limitar los créditos por bot. Las prácticas ya admitían topes de masa y de equipo, dentro de las reglas personalizadas, y [ADR-022](ADR-022-motor-0-4-0-reglas-ctf-prorroga.md) los rechazaba en torneos hasta que se comprobaran al inscribir.

## Decisión

1. Van en un campo propio, `limits`, y no en `rules.params`. Así valen también con un conjunto de reglas oficial, que no admite parámetros, y en un torneo individual sin reglas.
2. Se guardan en la copia del torneo y no cambian. También lo impide la base.
3. Una sola cuenta, `checkComposition`, para práctica y torneo. El límite es inclusivo.
4. Se comprueban con el equipamiento fijado al inscribir, al cerrar, al guardar una alineación, al sustituir y al empezar la batalla. Si un montaje no se puede calcular, no cabe.
5. Los suplentes no cuentan hasta que entran. Un suplente con el que se pasaría no entra.
6. Si un equipo llega a la batalla pasándose, queda descalificado entero.
7. El total de un equipo con algún bot ajeno sale sin cifras.

## Alternativas descartadas

- **Admitir los topes en `rules.params`:** obligaría a dejar los conjuntos de reglas oficiales para poner un límite, y habría dos sitios para los créditos por bot.
- **Quitar bots hasta que el equipo quepa:** elegiría el servidor quién juega.
- **Contar a los suplentes:** castigaría llevar banquillo.

## Consecuencias

- Los torneos anteriores no cambian.
- El código anterior no mira estos límites, así que la migración no se deja deshacer mientras haya torneos sin terminar que los lleven.
- El catálogo de ensayo sigue sin entrar en torneos.
