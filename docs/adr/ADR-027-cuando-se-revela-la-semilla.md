# ADR-027 · La semilla de una batalla se revela cuando ya no queda nada en juego

**Estado:** aceptado (decisión del operador, 2026-12-24; issue #264) · **Ámbito:** `apps/api/src/seed-disclosure.ts`, `apps/api/src/routes/battles.ts`, `apps/api/src/routes/tournaments.ts`, `apps/api/src/replay-projection.ts`, `apps/api/openapi.yaml` (0.41.0) y `apps/web/src/pages/BattleDetailPage.tsx`

## Contexto

`GET /battles/{id}/audit` entregaba la semilla a quien pudiera leer la batalla, también en cola o en juego. En los torneos había además una vía más ancha: al cerrar inscripciones, `seedsRevealed` publicaba el lote entero. La semilla de cada batalla es `sha256(lote|slot|juego)`, así que con el lote se calculan las de todas las batallas que aún no se han jugado. El mismo lote va dentro de la prueba de cada batalla (`seedRevealProof`).

Conocer la semilla no permite re-simular la batalla: faltan los comandos privados de los bots. Pero publicarla antes da a quien la mira una ventaja que el resto no tiene.

## Decisión

1. **Batalla.** `seed` sale sólo con la batalla en estado terminal (`finished` o `failed`).
2. **Lote y prueba.** `seedsRevealed` y `seedRevealProof` salen sólo con el torneo `finished` o `cancelled`; la prueba exige además que su batalla haya terminado. Una batalla terminada de un torneo en juego enseña su semilla y todavía no su prueba.
3. **Compromiso.** `seedCommitment` sale siempre: es lo que permite comprobar al final que las semillas no cambiaron. Si quien organiza no publicó uno, lo fija el servidor al cerrar inscripciones.
4. **Una sola regla, para todos los roles.** Vive en `seed-disclosure.ts` y la usan la auditoría, los torneos y la entrega del replay crudo. No hay excepción para el staff ni para quien organiza: ninguna operación necesita la semilla antes. El worker y el motor la leen de la base de datos.
5. **Batallas de práctica sin semilla pedida.** El servidor sortea una al crearlas. Antes la columna quedaba vacía y el worker usaba el identificador de la batalla, que es público desde el principio.

## Alternativas descartadas

- **Revelar la prueba con cada batalla terminada**: entregaría el lote con el torneo a medias.
- **Dejar la semilla al staff**: el acceso existía sólo porque nadie miraba el estado; no hay ninguna pantalla ni procedimiento que la use.
- **Cambiar la derivación para dar una prueba por batalla sin el lote** (por ejemplo, un árbol de hashes): cambia el esquema de los torneos y no hace falta para este defecto.

## Consecuencias

- La verificación externa no pierde nada: con el torneo terminado, la API da compromiso, lote, prueba y semillas (`justice.test.ts`, `SEED264_WORKER`).
- Quien organiza y publica su propio compromiso conoce el lote, porque lo ha creado. El compromiso le impide cambiarlo, no saberlo. Lo mismo vale para quien escribe la semilla de su batalla de práctica.
- Una batalla `failed` enseña su semilla y, si un administrador la reencola, se juega con la misma. Es un límite aceptado y no es explotable: la batalla fija la versión de cada bot, y en un torneo esas versiones están congeladas (`frozen`), así que nadie puede adaptar su bot a la semilla ya vista.
- **La seguridad no depende de ocultar la semilla.** La proyección pública no permite re-simular porque no lleva los comandos privados (PRE-1).
- Sin migración. Las batallas y los torneos existentes siguen la regla según su estado.
