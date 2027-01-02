# Sistemas del vehículo: contrato de los bloques 26 y 27

## Resumen

Los equipos que amplían el vehículo (catálogo, percepción y combate, carga, simulación) comparten un contrato en [`packages/vehicle-systems`](../../packages/vehicle-systems/index.ts): tipos, funciones puras y dos vehículos de ejemplo.

**Estado:** diseñado, probado y en uso en las prácticas con el [catálogo de ensayo](trial-catalog.md), apagado de fábrica. El catálogo de juego sigue siendo `mvp@1`.

## Índice

- [Qué hay hoy y dónde se queda corto](#qué-hay-hoy-y-dónde-se-queda-corto)
- [Matriz de límites](#matriz-de-límites)
- [Qué añade el contrato](#qué-añade-el-contrato)
- [Unidades](#unidades)
- [Masa y coste sin contar dos veces](#masa-y-coste-sin-contar-dos-veces)
- [Los dos vehículos de ejemplo](#los-dos-vehículos-de-ejemplo)
- [Códigos de error](#códigos-de-error)
- [Compatibilidad](#compatibilidad)
- [Quién es dueño de qué](#quién-es-dueño-de-qué)
- [Documentación relacionada](#documentación-relacionada)

## Qué hay hoy y dónde se queda corto

| Pieza | Dónde | Qué se aprovecha | Limitación real |
|---|---|---|---|
| Tipos del catálogo | `packages/module-catalog/types.ts` | ranura, tamaño, sector, montura, energía, cuatro sensores | la ranura no dice dónde está ni hacia dónde mira; sólo el blindaje tiene sector |
| Resolución | `packages/module-catalog/resolve/index.ts` | `resolveVehicle` es la única puerta al motor y convierte la munición del arma en módulo | la masa es un número fijo: gastar munición no aligera el vehículo |
| Validador | `packages/module-catalog/validator/index.ts` | ranuras, duplicados, energía, tope por pieza, arma y munición | no conoce volumen, zonas, recipientes ni masa total, sólo `maxLoadKg` de módulos |
| Coste | `loadoutCostCredits`, en el validador | una sola suma para editor, práctica y torneo | no hay existencias: la munición va en lotes cerrados |
| Composición | `checkComposition`, en `packages/game-rules/battle-rules.ts` | topes por bot y por equipo, inclusivos | sólo la usa la práctica |
| Límites de torneo | `evaluateTournamentBudget`, en `apps/api/src/services/version-eligibility.ts` | un único cálculo para inscripción, cierre y ejecución | por bot; los de equipo, en `teamFigures` y `teamReport`, del mismo fichero |
| Motor | `vehicle.ts` y `physics.ts`, en `apps/arena-engine/src/sim` | un estado por vehículo, daño por sector y por módulo | la masa se fija al crear el cuerpo; no hay reparto por zonas |
| Identidad | tablas `bots` y `bot_loadouts` | revisiones inmutables y versión inscrita fija | nada impide que una revisión nueva cambie de chasis |

## Matriz de límites

Qué se comprueba hoy en el servidor:

| Límite | Práctica | Torneo |
|---|---|---|
| Créditos por bot | `botCredits`, 200 a 5.000, opcional | `budgetCredits`, 200 a 5.000, opcional; con él, ninguna pieza pasa del 35 % |
| Créditos por equipo | `teamCredits`, 200 a 20.000, opcional; no en 1 contra 1 | `limits.teamCredits`, el mismo rango; sólo por equipos |
| Masa por bot | `botMassKg`, 500 a 10.000 kg, opcional | `limits.botMassKg`, el mismo rango |
| Masa por equipo | `teamMassKg`, 500 a 40.000 kg, opcional; no en 1 contra 1 | `limits.teamMassKg`, el mismo rango; sólo por equipos |

Además, al guardar cualquier equipamiento se aplican el presupuesto de la plataforma (1.000 de fábrica) y el `maxLoadKg` del chasis.

La suma y el redondeo son siempre los de `checkComposition`, también en torneos. Cuándo se comprueban los de un torneo: [límites de masa y de equipo](tournaments.md#límites-de-masa-y-de-equipo). El catálogo de ensayo no entra en torneos, con límites o sin ellos.

## Qué añade el contrato

Una ficha nueva es un `ModuleDefinition` con bloques opcionales. Una configuración nueva es un `LoadoutInput` ampliado. Ver [`catalog.ts`](../../packages/vehicle-systems/catalog.ts).

- **Instancia.** Cada pieza y cada recipiente tienen `instanceId`, único dentro del vehículo. Dos radares iguales son dos instancias con su propia vida. En un loadout clásico, la instancia es la ranura.
- **Ranura.** Añade zona (`front`, `left`, `right`, `rear`, `center`), posición, orientación y si es interior o exterior. Las posiciones son metros desde el centro: +x hacia el morro, +y a la izquierda.
- **Montura giratoria.** Un componente `mount` da giro a las armas o sensores que se vinculan a él con `linkedTo`, hasta `maxLinked`. Sin vínculo vale la montura de la ranura, como hoy.
- **Recurso.** Munición, combustible o suministro de reparación. La carga de una batería no es un recurso: no pesa y es estado del componente.
- **Recipiente.** Lleva un solo recurso. Con `feeds`, alimenta directamente; un bidón no, hay que transferir antes.
- **Bodega y soporte.** Alojan recipientes enteros. El soporte exterior sólo cabe en una zona que el chasis autorice, y esa zona declara qué estorba mientras lleve carga.
- **Dos topes de masa.** `maxLoadKg` limita la carga de salida. `structuralMaxMassKg` limita la masa total en todo momento.

- **Energía.** `battery` separa lo que se guarda de lo que se puede dar por segundo. `converter` es un generador que gasta combustible. `power` admite mínimo de funcionamiento y prioridad. `heat` lleva los cuatro valores del calor.

- **Tren por partes.** `driveRole` reparte el movimiento en cinco piezas: izquierda, derecha, motor, dirección y transmisión. O van las cinco, una de cada y cada lado en su zona, o una sola pieza sin papel, como hoy. Los números de marcha y el consumo de combustible van sólo en el motor; la energía eléctrica, en la pieza que la gaste.
- **Firma.** `signature` dice cuánto se nota algo por cada canal, de 0 a 10; 1 es lo normal y ausente es nada. La llevan el chasis, las piezas, los recursos y los bidones.
- **Penetración.** `penetration`, sólo en la munición y de 0 a 1, se resta a la reducción del blindaje.
- **Terreno.** El catálogo describe los terrenos en milésimas del suelo normal: agarre, resistencia, consumo y ruido. Dónde están lo dice la copia de la batalla (`BattleSystemsInput.terrain`), en rectángulos; si dos se solapan, manda el último. El borde inferior es de la zona y el superior no, así que dos contiguas no se pisan. Cuenta el centro del vehículo al empezar el tick.

Refrigeración y alternador no están en las fichas: se añadirán con la tanda que los use.

### Dos modelos de catálogo

- `classic` es el de hoy: genera energía sin gastar combustible y no lleva ningún bloque nuevo.
- `systems` es el nuevo: toda generación gasta combustible.

`validateCatalog` rechaza la mezcla. Comprueba además referencias, números enteros y positivos, y que ningún recipiente ocupe menos de lo que le cabe. Antes mira la forma exacta (`shape.ts`): tipos, listas, campos desconocidos y topes, que garantizan sumas exactas. La configuración pasa por la misma comprobación. Si el catálogo no pasa, `validateVehicle` responde `catalog_invalid` y no hace más cuentas.

## Unidades

Ver [`units.ts`](../../packages/vehicle-systems/units.ts). La unidad va en el nombre del campo.

- Las existencias son enteros de la unidad mínima: mililitros, disparos o piezas. Así una cesión interrumpida no crea ni pierde nada.
- La masa y el volumen de un contenido se derivan de sus unidades cada vez. No se guardan ni se acumulan aparte.
- El tiempo va en ticks. `secondsToTicks` rechaza lo que no cae en un tick exacto.

## Masa y coste sin contar dos veces

`vehicleLedger` da una línea por chasis, pieza, recipiente y contenido, con su zona. El total es la suma de las líneas.

La munición entra por un solo camino: como `ammo` del arma (su masa ya incluye los disparos) o como existencias en un recipiente. Las dos a la vez dan `ammo_counted_twice`. En el ejemplo, el cargador de 40 disparos pesa y cuesta lo mismo de las dos formas.

## Los dos vehículos de ejemplo

En [`examples/vehicles.ts`](../../packages/vehicle-systems/examples/vehicles.ts). Los dos tienen el mismo chasis y las mismas piezas: depósito, kit de reparación, soporte exterior, montura giratoria y radar redundante. Cambia dónde va un bidón de 50 litros. Hay un tercero, `VEHICLE_SPLIT`, igual que el primero pero con el tren por partes.

| | `VEHICLE_HOLD` | `VEHICLE_RACK` |
|---|---|---|
| Bidón | en la bodega | en el soporte trasero |
| Masa total | 3.370 kg | 3.370 kg |
| Coste | 1.380 créditos | 1.380 créditos |
| Estorbo | ninguno | el radar trasero no ve detrás y el cañón gira menos |

**Los números son de ensayo.** Todo lo que lleva `trial` en el identificador está elegido para que las pruebas se lean bien. No es una propuesta de equilibrio, no está en el catálogo real y el validador lo rechaza para competir.

## Códigos de error

`validateVehicle` nunca lanza: devuelve una lista, vacía si el vehículo es legal. Los límites son inclusivos. Reutiliza los códigos del validador actual (`mass_exceeded`, `budget_exceeded`, `slot_type_mismatch`…) y añade:

| Código | Cuándo |
|---|---|
| `catalog_invalid` | el catálogo no pasa `validateCatalog` |
| `malformed_config` | la configuración no tiene la forma esperada |
| `catalog_version_mismatch` | la configuración es de otro catálogo |
| `trial_catalog_forbidden` | se quiere competir con un catálogo de ensayo |
| `chassis_identity_changed` | el bot nació con otro chasis |
| `invalid_instance`, `duplicate_instance` | identificador mal formado o repetido |
| `invalid_units` | cantidad negativa o con decimales |
| `unknown_resource`, `unknown_container` | no existe en el catálogo o en el vehículo |
| `container_incompatible` | el recipiente o el soporte no admite eso |
| `volume_exceeded` | no cabe en el recipiente, la bodega o la zona |
| `carrier_mass_exceeded`, `zone_mass_exceeded` | demasiado peso para el soporte o para la zona exterior |
| `zone_not_allowed` | la ranura o la zona no admite ese soporte |
| `structural_mass_exceeded` | el total pasa de la masa máxima del chasis |
| `mount_link_invalid` | vínculo a algo que no es una montura, o demasiados |
| `ammo_counted_twice` | munición con el arma y además en un recipiente |
| `ammo_not_applicable` | `ammo` en una pieza que no es un arma |
| `drive_incomplete` | el tren por partes no lleva las cinco piezas, repite alguna, la mezcla con una entera o tiene un lado en el otro |
| `weapon_underpowered` | baterías y generadores juntos no dan en un tick lo que pide un disparo (sólo en catálogos `systems`) |

## Compatibilidad

`fromLoadout` y `catalogFromModules` leen lo actual con el contrato nuevo. Las pruebas comprueban, con los cuatro arquetipos y sus golden existentes, que la ficha del motor, la masa, el coste y el veredicto son los de hoy.

## Quién es dueño de qué

| Equipo | Ficheros |
|---|---|
| H | `units.ts`, `catalog.ts`, `shape.ts`, `validate.ts`, `validate-catalog.ts`, `index.ts`, `examples/vehicles.ts`, `connection.test.ts` |
| I | `control.ts`: capacidades, órdenes, observaciones y señales |
| J | `inventory.ts`: reservar, consumir, mover, cancelar y recuperar |
| K | `tick.ts`: orden del tick, estado mínimo, serialización y hash |

Sólo el dueño cambia su parte. Un cambio incompatible sube `VEHICLE_SYSTEMS_CONTRACT_VERSION`. Los demás lo piden con un ejemplo de entrada y salida, y fijan el SHA que usan.

## Documentación relacionada

- [Orden del tick, energía y calor](vehicle-systems-tick.md)
- [Equipamiento actual](equipment.md)
- [Contratos del motor v2](engine-v2-contracts.md)
- [Contratos de competición](competition-contracts.md)
