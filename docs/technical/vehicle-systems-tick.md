# Orden del tick y sistemas del vehículo

## Resumen

Qué hace hoy el motor en cada tick, en qué orden, y dónde entran los sistemas nuevos del vehículo (energía por prioridades, calor, inventario, masa variable, empuje y restos). El contrato está en [`packages/vehicle-systems/tick.ts`](../../packages/vehicle-systems/tick.ts).

**Estado:** el motor usa energía, calor, inventario, masa variable, terreno, movilidad por partes, monturas, carga entre lo propio, reparación, estorbos de la carga, señales y daño por zona cuando la batalla trae `BattleConfig.systems`; sin ese campo nada cambia. Empuje, restos, estaciones y lo que pasa de un vehículo a otro siguen siendo sólo contrato. La primera parte describe el motor 0.6.0 antes de conectar esto (`main` en `1679591c`), y sus números de línea son de entonces.

## Índice

- [El tick de hoy](#el-tick-de-hoy)
- [Detalles que condicionan lo nuevo](#detalles-que-condicionan-lo-nuevo)
- [Cómo está conectado](#cómo-está-conectado)
- [Marcha y terreno](#marcha-y-terreno)
- [Dónde entra cada fase nueva](#dónde-entra-cada-fase-nueva)
- [Estado mínimo por dominio](#estado-mínimo-por-dominio)
- [Qué entra en el hash](#qué-entra-en-el-hash)
- [Serializar y restaurar](#serializar-y-restaurar)
- [Regla de versión de motor](#regla-de-versión-de-motor)
- [Energía y calor](#energía-y-calor)

## El tick de hoy

Un tick dura 1/30 s (`TICK_DT`). Todo ocurre en `Battle.step()`, `apps/arena-engine/src/sim/battle.ts:499`. Los números de línea de esta tabla son de ese fichero salvo que se diga otro.

| Orden | Qué ocurre | Dónde |
|---|---|---|
| 0 | Lee las poses y copia el rumbo del chasis a cada vehículo | 501-505 |
| 1a | Sólo en tick de decisión (uno de cada 3): congela los sonidos del ciclo anterior | 509-517 |
| 1b | Libera las órdenes retrasadas por la latencia simulada que ya vencen | 525-535 |
| 1c | Por vehículo, en orden de id: construye su observación, le entrega sus eventos, le pide la decisión y graba la orden | 538-612; `sensors.ts:53` |
| 2 | Quien no responde repite su último movimiento sin disparar; con demasiados fallos seguidos queda descalificado | 567-576 |
| 3a | Energía: generación menos consumo pasivo, entre 0 y la capacidad. También para los destruidos | 622; `vehicle.ts:276` |
| 3b | Aplica la orden: movimiento, objetivo de torreta, encender o apagar módulos, radio | 627-690 |
| 4a | Fija la velocidad objetivo según el módulo de movimiento y la masa, y gira la torreta | 694-713; `vehicle.ts:293`, `vehicle.ts:365`; `physics.ts:180` |
| 4b | Un paso de Rapier: integra y resuelve choques | 714; `physics.ts:493` |
| 4c | Devuelve al interior a quien se salga del perímetro y vuelve a leer poses y rumbos | 718-728; `physics.ts:221` |
| 5a | Disparos y colocación de minas: munición, enfriamiento y energía por acción | 732, 838-899; `combat.ts:181-183`, `combat.ts:259` |
| 5b | Proyectiles: avance, impacto, daño directo y explosión | 733, 901-980 |
| 5c | Minas: caducidad, armado y explosión | 734, 982-1012 |
| 5d | Zonas de daño del mapa | 735, 1053-1068 |
| 6 | Reglas del modo: banderas, zonas y puntos | 738-746 |
| 7 | Reapariciones y rearme | 749-786 |
| 8 | Imagen del tick, hash de estado (cada 30) y punto de control (cada 300) | 789-803 |
| 8b | Retira la radio ya entregada, **después** del hash | 807-809 |
| 9 | Fallo de grabación, ganador o `tick++` | 813-834 |

Todo daño a un vehículo pasa por `damageVehicle()` (1076) y se resuelve en `resolveDamage()` (`damage.ts:66`): sector, blindaje, casco y un módulo elegido con el sorteo `combat` entre candidatos ordenados por ranura (`damage.ts:108-115`). Se aplica en el acto: un vehículo destruido por el primer proyectil del tick ya no está vivo para el segundo.

## Detalles que condicionan lo nuevo

1. **La observación abre el tick, no lo cierra.** Un bot ve en el tick T+1 lo que quedó al acabar T. El ciclo «daño y después observación» se cumple entre dos ticks.
2. **La energía se calcula antes que las órdenes** (622 y 627). Apagar un módulo ahorra energía desde el tick siguiente.
3. **El disparo gasta energía en el paso 5**, después del reparto del paso 3.
4. **La masa es fija**: entra al crear el cuerpo (383, `physics.ts:117`) y en `movementCaps()` (`vehicle.ts:308-309`) desde `spec.massKg`.
5. **`spec` no entra en el hash, a ninguna profundidad**: es la lista de exclusión de `battle.ts:1363` que aplica `state-hash.ts:113`. Cambiar `spec.massKg` en plena batalla sería invisible para la verificación. La masa actual tiene que ser estado, nunca una escritura en `spec`.
6. **El hash recorre el vehículo entero** (1227): un campo nuevo entra solo. Si vale `undefined` se omite (`state-hash.ts:115`); si vale `null`, `[]` o `{}` **sí cuenta** y cambia el hash de todas las batallas.
7. **El hash redondea a 1e-5** (`state-hash.ts:63`). Una diferencia menor pasa inadvertida. Lo nuevo se guarda en enteros.
8. **El punto de control no guarda el mundo.** `saveCheckpoint()` (`checkpoint.ts:59`) guarda cabecera, órdenes y hash, y restaurar es volver a simular desde cero y comparar (`checkpoint.ts:136-152`). El replay usa la misma receta (`replay.ts:217`, `replay.ts:262`).
9. **Los participantes se ordenan con `localeCompare`** (376), no por código de carácter. Lo nuevo ordena por código de carácter; no se toca lo de hoy porque cambiaría batallas.
10. **Un choque no hace daño** ni genera eventos: Rapier lo resuelve y nadie lee los contactos salvo para la huella (`physics.ts:509`).

## Cómo está conectado

`apps/arena-engine/src/sim/vehicle-systems.ts` une el tick con las funciones puras de `packages/vehicle-systems`. `Battle` lo crea sólo si hay `systems`. Por qué se hace así: [ADR-040](../adr/ADR-040-sistemas-de-vehiculo-en-el-motor.md).

| Llamada | Cuándo | Qué hace |
|---|---|---|
| `sense` | paso 1b, una vez por ronda | Reúne lo que emite cada vehículo y lo que hay en el campo |
| `observe` y `delivered` | paso 1c | Añade `systems` a la observación, con las señales que capta ese vehículo, y vacía las respuestas entregadas |
| `sensed` | tras la ronda | Olvida las emisiones ya captadas |
| `orders` | paso 3b | Juzga las órdenes del bot. El mando clásico `turret` apunta la montura de la primera arma por ranura; un `aim` del mismo ciclo gana |
| `supply` | entre los pasos 3 y 4 | Reparte energía y calor, aplica el inventario una vez y cambia la masa en Rapier |
| `drive` | paso 4a | Mando y límites de la marcha, con piezas, masa y terreno |
| `turnMounts` | paso 4a | Gira cada montura hacia su último objetivo |
| `actingView` y `acted` | paso 5a | Las reglas de combate de siempre, con la munición, la energía y la dirección del sistema nuevo |
| `zonesOf` | cada daño | Zona de cada pieza: un impacto sólo elige entre las del lado que da y las del centro |
| `transmitted` | paso 3b | Anota qué radio ha emitido |
| `damaged` | cada daño | Anota derrames, destrucciones y el impacto que interrumpe una reparación |
| `close` | tras el paso 5d | Devuelve lo que no se usó y deja los pendientes del tick siguiente |
| `respawned` | paso 7 | Sistemas, existencias y masa de salida, en el acto: el bot los ve en su siguiente decisión |

- **Sin servicio.** Una pieza sin energía, sobrecalentada o un motor sin combustible se ve como `offline` en todo el motor (movimiento, sensores, radio y armas). Queda apuntada en `Vehicle.systems.unpowered`, aparte de lo que el bot apaga.
- **Disparo sin energía.** Se retira sólo el disparo (`no_energy`); el arma sigue encendida. Un arma que admita alimentación parcial se rechaza al crear la batalla.
- **Carga y reparación.** Van por el mismo inventario que el resto: una operación a medias está en `Vehicle.systems.handling` y entra en el hash. La pieza en reparación se ve `offline` mientras dura.
- **Qué detiene una reparación.** Un impacto (`interrupted_by_damage`), un empujón (`not_stopped`) o quedarse el kit sin servicio (`component_inactive`) la interrumpen; cancelarla, apagar el kit o dar una orden de moverse la cancelan. Lo gastado y lo reparado se conservan siempre.
- **Estorbo de la carga exterior.** Tapa los sensores de su lado y recorta el arco de las monturas que lo comparten, según la ficha del chasis. La misma carga en la bodega pesa igual y no estorba.
- **Destruido.** En esta tanda no deja restos: lo que llevaba se pierde.
- **Replay.** La cabecera lleva `systems` entero y su huella `catalog.systemsDigest`, con `formatVersion: 4`. Volver a simular no lee ningún otro catálogo. La 2 y la 3 no cambian.
- **No se admite** un reglamento que rearme a todos cuando uno reaparece (`all_alive_participants`).
- **Generador dañado.** Entrega menos, con la misma escala que cualquier otra pieza dañada.

Cómo se mide el coste y las cifras de referencia: [rendimiento del motor](../testing/engine-performance.md).

## Marcha y terreno

Las cuentas están en `packages/vehicle-systems/motion.ts`; los números, en el catálogo.

- **Partes de la movilidad.** Un vehículo lleva una sola pieza de movimiento, como siempre, o cinco con su papel (`driveRole`). Cada una se daña, se queda sin servicio y se repara como cualquier pieza.

| Parte | Si está dañada | Si está rota |
|---|---|---|
| Motor | Acelera menos | No se mueve |
| Transmisión | Corre menos | No se mueve |
| Un lado | Corre, acelera y gira menos, y se va hacia ese lado | Lo mismo, a la mitad. Con los dos rotos no se mueve |
| Dirección | Hace menos caso al volante | Avanza sin poder corregir el rumbo |

- **Terreno.** `systems.terrain` reparte rectángulos con un terreno del catálogo; donde se solapan manda el último y fuera de todos el suelo es normal. La adherencia afecta a la aceleración, al giro y al deslizamiento lateral; la resistencia, a la velocidad máxima; y cada terreno tiene su consumo y su ruido. Cuenta el suelo que hay bajo el centro del vehículo al empezar el tick.
- **Lo que nota el bot.** `motion` lleva su velocidad hacia delante (`speedMs`), la parte que va de lado (`slip`, de 0 a 1) y el combustible de la marcha en el último tick (`fuelUnits`). No lleva el nombre del terreno, sus números ni dónde está.

## Dónde entra cada fase nueva

`TICK_PHASES` fija este orden. Una fase termina para **todos** los vehículos antes de empezar la siguiente; dentro de ella se recorren por id de vehículo y, después, por id de componente.

| Fase | Punto de inserción en `step()` | Qué hace lo nuevo | Lee y escribe |
|---|---|---|---|
| `observe` | paso 1c (543) | Añade a lo propio potencia, calor, carga y operaciones; a lo ajeno, sólo firmas detectadas | Lee el estado cerrado en el tick anterior |
| `orders` | paso 3b (620-691) | Valida y guarda activación, prioridades, órdenes de carga y de reparación | Escribe intenciones; no mueve recursos |
| `energy` | entre los pasos 3 y 4 (692) | Reparte potencia, gasta combustible y carga o descarga baterías | Con las órdenes de este tick |
| `heat` | tras `energy` | Suma el calor de la actividad, enfría y desconecta o devuelve al servicio | La desconexión cuenta en el `energy` del tick siguiente |
| `inventory` | tras `heat` | Completa unidades de carga, cesión o reparación que vencen en este tick | Recalcula la masa por zona |
| `movement` | paso 4a (694) | Usa la masa actual, el terreno y la potencia concedida | La masa sólo se escribe en el cuerpo si cambió |
| `collisions` | tras el paso 4c (729) | Lee los contactos del paso de Rapier y produce daño de impacto y empuje | Un contacto mantenido no es un impacto nuevo |
| `damage` | paso 5 (731-735) | Daño por componente, depósito o resto | Cierra los disparos: los que no salen devuelven energía y calor ([detalle](#disparo-reserva-y-devolución)). El calor externo se suma aquí y se evalúa en el `heat` siguiente |
| `rules` | pasos 6 y 7 | Estaciones, capturas y reapariciones | Como hoy |
| `record` | pasos 8 y 9 | Imagen, hash y fin | No cambia estado |

Un vehículo sin sistemas nuevos se salta las fases nuevas y sigue con `tickEnergy()`. Uno con sistemas nuevos **no** ejecuta `tickEnergy()`, y `energyEU` deja de ser la fuente para él: nunca hay dos contabilidades de energía. El coste de un disparo o de colocar una mina se pide en `energy` y se concede ahí; en `damage` no se descuenta otra vez, y sólo se devuelve si la acción no sale.

### Masa variable

La masa actual se deriva de la ficha y las existencias. `structuralMaxMassKg` se comprueba en todo momento: una operación que lo supere falla en `inventory` sin mover nada. `maxLoadKg` sólo se comprueba a la salida, y el motor no lo mira.

La masa de salida ya incluye la carga. Después sólo se escribe al cerrar `inventory`, y sólo si cambió, con `PhysicsWorld.setVehicleMass()`. `movementCaps()` usa esa misma masa; el sorteo del módulo dañado sigue usando la de la ficha.

En esta versión de Rapier `collider.setMass()` **no basta**: el cuerpo conserva la masa anterior hasta llamar a `recomputeMassPropertiesFromColliders()`. Con las dos llamadas el resultado es idéntico, bit a bit, al de un cuerpo nacido con esa masa (`variable-mass-physics.test.ts`).

Se escribe antes de `physics.step()` para que el choque de ese tick use la masa nueva. Un disparo o una pérdida en el paso 5 cuentan en el tick siguiente. 
`driveVehicle()` impone la velocidad (`physics.ts:207`), así que la masa sólo se nota en el factor de velocidad de `movementCaps()`, en el giro y en los choques.

### Masa por zona

`massLayout()` (`packages/vehicle-systems/motion.ts`) convierte la masa de cada zona en centro de masas e inercia: el disco del chasis más lo que añade cada zona por estar apartada. Cuanto más lejos del centro va la carga, más despacio gira el vehículo (`turnFactor`). Se recalcula cuando cambian las existencias o su sitio: mover un bidón dentro del vehículo cambia el reparto y no el total. Rapier recibe las dos cosas; no hay una segunda física.

Ejemplo completo. Un impacto en el `damage` del tick T perfora un depósito. En `inventory` de T+1 se pierde contenido y cambia la masa; `movement` de T+1 ya usa la masa nueva; y el bot lo ve en su siguiente tick de decisión.

Si dos vehículos reclaman lo mismo en el mismo tick, decide el orden de la fase, no quién respondió antes. El criterio concreto de las solicitudes simultáneas es del contrato de inventario.

### Inventario: una sola aplicación por tick

El inventario es de la batalla entera, no de un vehículo. `applyInventoryTick()` se llama **una vez por tick**, en la fase `inventory`, con el tick que empieza y todas las operaciones juntas. La única excepción es un vehículo que reaparece: sus existencias entran en el acto, en `rules`, para que el bot las vea en su siguiente decisión.

1. **Lo que dejó el tick anterior.** La munición disparada, las pérdidas y las destrucciones de `damage` esperan en `pendingOps`, que es estado y entra en el hash.
2. **Cancelaciones, en `orders`.** Con las poses del comienzo del tick se cancela la reserva si falla el alcance, si la estación está en disputa, si alguno no está parado o si ha recibido una orden de moverse. El inventario abona antes lo hecho hasta el comienzo del tick, mientras aún se cumplían las condiciones. Si un empujón rompe la condición durante un paso de física, cuenta como mucho ese tick.
3. **Previsión, en `energy`.** El gasto depende de lo que quede después de pérdidas y cancelaciones. `previewInventory()` calcula ese inventario, también sin los gastos pendientes del tick anterior, y se descarta; `feedsOf()` y `unitsBySource()` dan el combustible disponible. Sin esta previsión, un motor funcionaría con el combustible de un depósito ya vacío.
4. **Aplicación.** `drainFeeds()` convierte lo gastado en operaciones `consume`, que se aplican junto a todo lo demás.

Las operaciones del motor se numeran con `numberEngineOps()`, a partir del último número usado: el inventario rechaza uno menor. `consume` y `use` los crea siempre el motor. Un bot que los enviara podría adelantarse al gasto ya concedido.

### Disparo: reserva y devolución

Hoy un disparo que no sale no gasta nada: `canFire()` decide en el paso 5, donde aún puede fallar (avería al azar del arma dañada o vehículo destruido por un disparo anterior del mismo tick). Con el reparto en `energy`, la energía se aparta antes de saberlo. Se cierra dentro del mismo tick:

1. **`orders`.** Se descartan los disparos que ya se sabe que no valen: recarga, munición, arco o pieza apagada. Los demás suben la demanda del arma (`demandQ`: consumo normal más coste del disparo).
2. **`energy`.** El arma recibe todo lo que pide o nada. Lo concedido queda apartado: otra pieza no puede usarlo en este tick aunque el disparo falle después. Si no llega, no hay disparo (`no_energy`).
3. **`inventory`.** Se descuenta el combustible que costó esa energía.
4. **`damage`.** Si el disparo sale, su munición se anota como `consume` en `pendingOps` y se descuenta en el `inventory` del tick siguiente, antes de que nadie pueda moverla. Si no sale, no se anota.
5. **Cierre.** Si alguno no salió, se repite `stepSystems()` con el **mismo estado inicial** y la misma entrada, más `unspentQ` con el coste de esos disparos. Vale el segundo resultado.

El segundo resultado concede lo mismo a las demás piezas. La batería queda como si nadie hubiera pedido el disparo, y su calor no existe. El combustible ya descontado no cambia: la energía sacada de más queda en el resto del conversor (`bufferQ`) y se usa antes de sacar otra unidad. Por eso ese resto puede superar una unidad, con un tope fijo que se comprueba al restaurar.

El calor de un disparo se cuenta **una vez**, por la energía concedida. `addHeat()` es sólo para calor externo, como el daño térmico, y se aplica después del cierre.

El motor guarda el estado inicial y la entrada hasta `damage`, dentro del mismo `step()`. No son estado: no entran en el hash.

El inventario aplica los gastos pendientes antes que `destroy`: un vehículo que dispara y cae en el mismo tick paga su munición.

## Estado mínimo por dominio

Hay dos piezas, las dos opcionales: `systems` en cada vehículo (`VehicleSystemsState`) y una de la batalla (`BattleSystemsState`). Dentro sólo hay enteros, textos, booleanos, listas y objetos.

| Dominio | Qué guarda K | Por qué hace falta |
|---|---|---|
| Componente | prioridad, calor y si está desconectado por calor | Deciden el reparto del tick siguiente. Apagado a voluntad e integridad ya existen en el motor (`ModuleRuntime`) y no se duplican |
| Batería | energía almacenada | Limita lo que puede dar. No es un recurso de inventario y no pesa |
| Conversor (generador o alternador) | energía ya extraída del origen y aún sin usar | Sin él, el redondeo crearía o perdería energía |
| Consumidor de combustible | resto ya pagado de la última unidad (`creditParts`) | Sin él, una fracción se regalaría o se cobraría dos veces. El inventario sólo ve unidades enteras |
| `domains` | datos propios del vehículo de otros equipos (reparación) | K los serializa y los incluye en el hash sin interpretarlos |
| Batalla | `InventoryState` entero y `pendingOps` | Existencias, reservas a medias, contabilidad y operaciones ya aplicadas |

Una operación larga se guarda con ticks absolutos (inicio, ticks por unidad) y unidades ya movidas, nunca con segundos ni porcentajes.

No se guarda lo que se puede calcular: demanda, potencia concedida, masa total o firma térmica salen del estado y de la ficha.

## Qué entra en el hash

| Entra | No entra |
|---|---|
| Todo `systems`, dentro del componente `vehicles`, y todo `BattleSystemsState`, como clave nueva del objeto del componente `mode` | La ficha y los parámetros: van en la cabecera del replay y en su digest (`replay.ts:58`) |
| Las operaciones a medias y los restos de conversión | Potencia concedida, pérdidas, masa total y demás datos calculados |
| Restos y estaciones cuando existan | Observaciones, telemetría, proyecciones y tiempos de ejecución |

Reglas para no mover los hashes actuales:

- `systems` vale `undefined` si el vehículo no tiene nada nuevo (`createSystems()`), y el estado de la batalla, si no hay inventario (`createBattleSystems()`). Nunca `null` ni un objeto vacío.
- No se añaden componentes a `STATE_HASH_COMPONENTS` (`state-hash.ts:26`): cambiaría el hash de todas las batallas.
- El estado de mundo nuevo (restos, estaciones) entra en un componente existente y sólo cuando no está vacío. Si el componente ya es un objeto (`mode`, `radioQueue`), como clave `undefined`. Si es una lista o un mapa, conservando su forma de hoy mientras no haya nada nuevo.
- Ninguna clave puede llamarse `spec`, porque el motor la omitiría en silencio. `serializeSystems()` la rechaza.

## Serializar y restaurar

`serializeSystems()` y `serializeBattleSystems()` producen siempre el mismo texto para el mismo estado: claves ordenadas y listas por id. `restoreSystems()` exige la versión del esquema, rechaza claves desconocidas, ids repetidos, valores fuera de rango y números no enteros, y devuelve un estado que continúa igual.

Restaurar exige además la ficha y nunca corrige: `restoreSystems(texto, ficha)` comprueba que las piezas son las mismas y que ninguna supera sus límites, y `restoreBattleSystems(texto, reglas, inventario de salida)` pasa `auditInventory()` y exige `pendingOps` en su orden. Sin eso, una batería de 100 restaurada con 500 crearía energía. Las dos fallan con `SystemsStateError`:

| `code` | Significado |
|---|---|
| `invalid_state` | Texto roto, esquema, claves, ids o valores no válidos |
| `state_mismatch` | Bien formado, pero de otra ficha, por encima de un límite o con existencias que no cuadran |

Los enteros llegan como mucho a `STATE_INT_MAX` (unos 90 000 millones). Por encima, el redondeo del hash confundiría dos valores vecinos.

El punto de control del motor sigue siendo por resimulación. Esta serialización sirve para las pruebas, para comparar estados y para diagnosticar qué dominio divergió.

## Regla de versión de motor

| Cambio | Qué se hace |
|---|---|
| Ninguna batalla actual cambia de resultado ni de hash y nadie puede usar aún lo nuevo | No se cambia la versión |
| Se puede jugar con sistemas nuevos, pero sólo en prácticas de ensayo | No se cambia la versión: es la excepción de [ADR-040](../adr/ADR-040-sistemas-de-vehiculo-en-el-motor.md). Su replay lleva el formato 4, que un motor anterior rechaza |
| Se puede jugar con sistemas nuevos fuera de ensayo | Sube la versión del motor. La anterior entra en `reproduces` (`engine-deps.json`) si sus replays reales se verifican con su resultado y hash originales, con una prueba que lo demuestre |
| Cambia el hash o el resultado de una batalla sin sistemas nuevos | Sube la versión, con ADR y golden regenerados a conciencia. La anterior sólo entra en `reproduces` si se conserva su regla (`reproduceEngine`, 818) |
| Cambia la forma del hash por componentes | Cambia además `STATE_HASH_SCHEME`: los replays anteriores dejan de verificarse (`replay.ts:325`) |
| Cambia la forma de `systems` | Sube `SYSTEMS_STATE_SCHEMA` y la versión del motor |

Subir la versión del motor cambia el texto `versions.engine` de los resultados. Por eso un golden puede moverse en ese campo sin que se mueva ningún hash; hay que mirar los dos por separado. La versión de Rapier no cambia.

## Energía y calor

Las cifras de los ejemplos son de **ensayo** y no pertenecen a ningún perfil oficial.

- **Unidad.** La energía se guarda en cuantos enteros: 1 EU son 30 000. Una potencia de 0,001 EU/s es un cuanto por tick, así que pasar de potencia a energía no redondea. Un valor de catálogo con más decimales se rechaza.
- **Potencia disponible.** Es lo que pueden producir los conversores más lo que pueden descargar las baterías en ese tick. Una batería llena con poca descarga no alimenta un arma grande.
- **Reparto** (`allocatePower`). Prioridad 0 primero y, a igualdad, por id de instancia. Quien no alcanza su mínimo no recibe nada, y lo que queda pasa al siguiente. Una pieza cuyo mínimo es su demanda no admite alimentación parcial, tampoco cuando un disparo sube lo que pide.
- **Órdenes del bot.** `priorities` es el único dato que llega de un bot y se admite cualquier cosa: lo que no vale acaba en `rejected` y nunca lanza. Se miran como mucho 64 cambios por tick.
- **Generadores.** Un generador sin combustible sólo existe en las fichas clásicas, que siguen con la energía de hoy. En el catálogo nuevo es siempre un conversor con consumo.
- **Sin energía gratuita.** Un conversor rinde como mucho el 100 %, el redondeo va contra el vehículo y sólo se produce lo que se consume o cabe en las baterías. En cada tick: almacenado + restos + origen gastado = almacenado nuevo + restos nuevos + concedido + perdido.
- **Pieza en reparación.** Queda fuera de servicio mientras dura (`underRepair`): ni consume, ni produce, ni actúa. El motor debe enseñarla como `offline` al bot.
- **Combustible** (`stepFuelUse`). Las unidades se pagan enteras y por adelantado; el resto pagado se guarda en el vehículo y se usa antes de gastar otra. Las piezas con el mismo origen comparten las existencias: primero los motores y después los generadores, cada grupo por id. Sin unidades suficientes, el componente no funciona en ese tick.
- **Calor** (`stepHeat`). De 0 a 100, en milésimas. Suma la actividad, resta el enfriamiento, se desconecta al llegar a un umbral y vuelve al bajar a otro menor. Los dos umbrales distintos evitan que se encienda y apague en ticks alternos.
