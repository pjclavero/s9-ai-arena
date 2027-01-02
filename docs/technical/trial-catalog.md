# Catálogo de ensayo

## Resumen

Permite probar piezas y vehículos nuevos (depósitos, bodegas, bidones, monturas giratorias) en **batallas de práctica**, con los números que elija quien prueba. No toca el catálogo de juego, los montajes actuales ni la competición. El contrato de piezas y vehículos está en [vehicle-systems.md](vehicle-systems.md).

**Estado:** implementados y probados el interruptor, la base de datos, la API, la copia congelada de cada batalla, la pantalla «Ensayo» (`#/trial`, [guía de uso](../user/trial.md)) y el worker, que la juega con [el motor](vehicle-systems-tick.md).

**Antes de que un bot pueda dar órdenes a sus monturas hay que publicar los runtimes.** Los bots se ejecutan con las imágenes fijadas en [`DIGESTS.lock`](../../runtimes/DIGESTS.lock), que llevan el SDK anterior: no tienen `find_components` ni las demás ayudas, y un bot que las importe se rechaza al validarlo ([TD-089](../roadmap/technical-debt.md#td-089)). Un bot que devuelva `orders` a mano sí puede validarse, pero ese SDK no declara los sistemas y el motor rechaza el `COMMAND` entero de ese ciclo, también `move`, `turret` y `fire`. Mientras tanto se juega con las órdenes de siempre: `turret` mueve la montura del arma.

## Índice

- [Interruptor](#interruptor)
- [Variantes](#variantes)
- [Vehículos](#vehículos)
- [Batalla de práctica](#batalla-de-práctica)
- [Competición](#competición)
- [El chasis es la identidad del bot](#el-chasis-es-la-identidad-del-bot)
- [Quién ve qué](#quién-ve-qué)
- [Base de datos](#base-de-datos)
- [Documentación relacionada](#documentación-relacionada)

## Interruptor

`battles.trial_catalog_enabled`, en Administración → Ajustes. **Apagado de fábrica**, y también si el valor guardado no se entiende.

| | Apagado | Encendido |
|---|---|---|
| Rutas de variantes y vehículos | 404, como si no existieran | funcionan |
| Pantalla «Ensayo» | no está en el menú y su dirección da «no existe» | la ve quien tenga cuenta; `GET /users/me` lleva `trialCatalogAvailable: true` |
| `trial` en una práctica | 400 `trial_disabled` | se comprueba y se congela |
| Práctica de ensayo que ya esperaba en la cola | falla al empezar, con el motivo | se intenta jugar |
| Batallas, montajes y versiones de siempre | igual | igual, salvo [el chasis](#el-chasis-es-la-identidad-del-bot) |

Apagarlo no borra nada.

## Variantes

Una variante es un catálogo completo, con nombre y dueño. La primera versión es una copia del [catálogo base](../../packages/vehicle-systems/examples/vehicles.ts) o el que se envíe. Guardar cambios crea otra versión; las anteriores no cambian. Hay que decir de qué versión se parte (`basedOn`): si ya hay otra más nueva, 409 `version_conflict`.

El servidor valida cada versión con `validateCatalog`; si algo está mal, 422 `catalog_invalid` con la ficha, el campo y el motivo. El nombre interno, `trial.<variante>@<versión>`, lo pone él.

Topes técnicos: 30 variantes por cuenta, 100 versiones por variante, 200 vehículos por bot y 256 KiB por catálogo.

## Vehículos

Un vehículo es de un bot y se monta con una versión concreta de una variante propia. Cada cambio es otra revisión. El servidor lo valida con `validateVehicle` (422 `vehicle_invalid`, con todos los problemas) y calcula masa, coste y masa por zona: lo que diga el cliente no cuenta.

Una ficha sólo se nombra de una forma: `radio.short@01` se rechaza, aunque se lea como la versión 1.

## Batalla de práctica

`POST /battles` admite `trial: { vehicles: [{ botId, revision }] }`:

- un vehículo por cada bot, todos de la **misma versión de la misma variante**;
- sólo con bots de quien crea la batalla;
- con reglas sin reaparición, o en las que sólo se rearme quien reaparece. Hoy las que tienen reaparición rearman a todos: 409 `trial_rules_unsupported`;
- los topes de créditos y masa de las reglas cuentan el vehículo de ensayo, con su carga.

Al crearla se guarda la copia **entera** del catálogo y de los vehículos (`battle_systems`), con su huella. Editar después la variante o montar otro vehículo no cambia la batalla. El worker comprueba la huella antes de empezar; es lo que recibirá el motor, [`BattleSystemsInput`](../../packages/vehicle-systems/battle-input.ts).

## Competición

El catálogo de ensayo no entra en torneos ni da Elo, esté el interruptor como esté:

- crear un torneo, o importar un catálogo, con `trial` o con un nombre `trial.…` responde 422 `trial_catalog_forbidden`;
- lo que se inscribe es el montaje de siempre, que sólo admite catálogos importados;
- un trigger de la base de datos impide guardar la copia de ensayo en una batalla oficial o de torneo.

## El chasis es la identidad del bot

Cambiar de chasis es crear otro bot. Otra versión del mismo chasis no cuenta como cambio.

- **Vehículos de ensayo:** el del último vehículo del bot. En el primero, el de su última versión publicada, si la variante lo ofrece.
- **Versiones nuevas de código:** el de la última publicada o congelada (422 `chassis_identity_changed`). **Sólo con el interruptor encendido.**

Lo ya publicado no se toca.

## Quién ve qué

| Dato | Quién |
|---|---|
| Variante | su dueño; un administrador puede leerla, no cambiarla |
| Vehículos de un bot | su dueño y moderación, también si el bot es público |
| Existencias al salir y al final (`supplies` en `GET /battles/{id}/stats`) | el dueño del bot y moderación |
| Con qué se jugó una práctica (`GET /battles/{id}/vehicles`) | cada cual, sus vehículos; moderación, todos |

Para los demás, 404. Que una práctica es de ensayo (`trial: true`) lo ve quien puede ver la batalla, con el identificador de la variante y su versión en las reglas; no da acceso a ella.

## Base de datos

Migración `046_trial_catalog`: `trial_catalogs`, `trial_catalog_versions`, `bot_vehicles` y `battle_systems`. Un trigger impide cambiar lo guardado. El worker sólo lee `battle_systems`. La vuelta atrás se niega si hay algo guardado. El reset previo a V1 borra las copias de las batallas y conserva variantes y vehículos.

## Documentación relacionada

- [Contrato de los sistemas del vehículo](vehicle-systems.md)
- [Base de datos](database.md)
- [API](api.md)
- Pruebas: `apps/api/src/v2x-trial-catalog.test.ts`, `apps/api/src/db/migration-046.test.ts` y `packages/vehicle-systems/battle-input.test.ts`
