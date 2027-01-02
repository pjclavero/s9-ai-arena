# Orden del tick y sistemas del vehículo

## Resumen

Qué hace hoy el motor en cada tick, en qué orden, y dónde entran los sistemas nuevos del vehículo (energía por prioridades, calor, inventario, masa variable, empuje y restos). El contrato está en [`packages/vehicle-systems/tick.ts`](../../packages/vehicle-systems/tick.ts).

**Estado:** la primera parte describe el código del motor 0.6.0 (`main` en `1679591c`). La segunda es un contrato con funciones puras probadas; **el motor todavía no lo usa**.

## Índice

- [El tick de hoy](#el-tick-de-hoy)
- [Detalles que condicionan lo nuevo](#detalles-que-condicionan-lo-nuevo)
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
| `damage` | paso 5 (731-735) | Daño por componente, depósito o resto | El calor del disparo se suma al componente y se evalúa en el `heat` siguiente |
| `rules` | pasos 6 y 7 | Estaciones, capturas y reapariciones | Como hoy |
| `record` | pasos 8 y 9 | Imagen, hash y fin | No cambia estado |

Un vehículo sin sistemas nuevos se salta las fases nuevas y sigue con `tickEnergy()`. Uno con sistemas nuevos **no** ejecuta `tickEnergy()`, y `energyEU` deja de ser la fuente para él: nunca hay dos contabilidades de energía. El coste de un disparo o de colocar una mina se pide en `energy` y se concede ahí; en `damage` ya no se descuenta otra vez.

### Masa variable

La masa actual se deriva de la ficha y las existencias. `structuralMaxMassKg` se comprueba en todo momento: una operación que lo supere falla en `inventory` sin mover nada. `maxLoadKg` sólo se comprueba a la salida, y el motor no lo mira.

Hoy la masa se fija una vez, al crear el cuerpo, y `PhysicsWorld` no tiene forma de cambiarla. Puntos que hay que tocar en la tanda 1:

| Dónde | Hoy | Con masa variable |
|---|---|---|
| `battle.ts:383` y `physics.ts:117` | `addVehicle(…, p.spec.massKg)` fija la masa del collider | La de salida, ya con la carga inicial |
| `battle.ts:692`, entre los pasos 3 y 4, al cerrar `inventory` | Nada | **Único punto de actualización**: se recalcula desde las existencias y, sólo si cambió, se llama a un método nuevo de `PhysicsWorld` sobre `collider.setMass()` |
| `vehicle.ts:308-309` | `movementCaps()` usa `spec.massKg` | Usa la masa actual; sin sistemas nuevos sigue usando `spec.massKg` |
| `battle.ts:770` y `784` | Reaparecer y rearmar no tocan la masa | Al reponer existencias, la masa se recalcula en el `inventory` del tick siguiente |
| `damage.ts:114` | El peso del sorteo de módulo usa la masa de la ficha | Se queda con la de la ficha: no cambia el sorteo al vaciarse |

Se escribe antes de `physics.step()` para que el choque de ese tick use la masa nueva. Un disparo o una pérdida en el paso 5 cuentan en el tick siguiente. Falta comprobar en la tanda 1, con una prueba sobre Rapier, que `setMass()` surte efecto en el mismo paso y que no llamarlo deja el hash intacto. El reparto por zonas necesitará `setMassProperties()` (centro de masas e inercia), en la tanda 2.

`driveVehicle()` impone la velocidad (`physics.ts:207`), así que la masa sólo se nota en el factor de velocidad de `movementCaps()` y en los choques.

Ejemplo completo. Un impacto en el `damage` del tick T perfora un depósito. En `inventory` de T+1 se pierde contenido y cambia la masa; `movement` de T+1 ya usa la masa nueva; y el bot lo ve en su siguiente tick de decisión.

Si dos vehículos reclaman lo mismo en el mismo tick, decide el orden de la fase, no quién respondió antes. El criterio concreto de las solicitudes simultáneas es del contrato de inventario.

## Estado mínimo por dominio

Todo cuelga de un único campo opcional del vehículo, `systems`. Dentro sólo hay enteros, textos, booleanos, listas y objetos.

| Dominio | Qué guarda K | Por qué hace falta |
|---|---|---|
| Componente | prioridad, calor y si está desconectado por calor | Deciden el reparto del tick siguiente. Apagado a voluntad e integridad ya existen en el motor (`ModuleRuntime`) y no se duplican |
| Batería | energía almacenada | Limita lo que puede dar. No es un recurso de inventario y no pesa |
| Conversor (generador o alternador) | resto de energía ya extraída de la última unidad de origen | Sin él, el redondeo crearía o perdería energía |
| `domains` | una parte por equipo (inventario, reparación), con su propio contrato | K la serializa y la incluye en el hash sin interpretarla |

Una operación larga se guarda con ticks absolutos (inicio, ticks por unidad) y unidades ya movidas, nunca con segundos ni porcentajes.

No se guarda lo que se puede calcular: demanda, potencia concedida, masa total o firma térmica salen del estado y de la ficha.

## Qué entra en el hash

| Entra | No entra |
|---|---|
| Todo `systems`, dentro del componente `vehicles` | La ficha y los parámetros: van en la cabecera del replay y en su digest (`replay.ts:58`) |
| Las operaciones a medias y los restos de conversión | Potencia concedida, pérdidas, masa total y demás datos calculados |
| Restos y estaciones cuando existan | Observaciones, telemetría, proyecciones y tiempos de ejecución |

Reglas para no mover los hashes actuales:

- `systems` vale `undefined` si el vehículo no tiene nada nuevo. Nunca `null` ni un objeto vacío.
- No se añaden componentes a `STATE_HASH_COMPONENTS` (`state-hash.ts:26`): cambiaría el hash de todas las batallas.
- El estado de mundo nuevo (restos, estaciones) entra en un componente existente y sólo cuando no está vacío. Si el componente ya es un objeto (`mode`, `radioQueue`), como clave `undefined`. Si es una lista o un mapa, conservando su forma de hoy mientras no haya nada nuevo.
- Ninguna clave puede llamarse `spec`, porque el motor la omitiría en silencio. `serializeSystems()` la rechaza.

## Serializar y restaurar

`serializeSystems()` produce siempre el mismo texto para el mismo estado: claves ordenadas y listas por id. `restoreSystems()` exige la versión del esquema, rechaza claves desconocidas, ids repetidos, valores fuera de rango y números no enteros, y devuelve un estado que continúa igual.

El punto de control del motor sigue siendo por resimulación. Esta serialización sirve para las pruebas, para comparar estados y para diagnosticar qué dominio divergió.

## Regla de versión de motor

| Cambio | Qué se hace |
|---|---|
| Ninguna batalla actual cambia de resultado ni de hash y nadie puede usar aún lo nuevo | No se cambia la versión |
| Se puede jugar con sistemas nuevos | Sube la versión del motor. La anterior entra en `reproduces` (`engine-deps.json`) si sus replays reales se verifican con su resultado y hash originales, con una prueba que lo demuestre |
| Cambia el hash o el resultado de una batalla sin sistemas nuevos | Sube la versión, con ADR y golden regenerados a conciencia. La anterior sólo entra en `reproduces` si se conserva su regla (`reproduceEngine`, 818) |
| Cambia la forma del hash por componentes | Cambia además `STATE_HASH_SCHEME`: los replays anteriores dejan de verificarse (`replay.ts:325`) |
| Cambia la forma de `systems` | Sube `SYSTEMS_STATE_SCHEMA` y la versión del motor |

Subir la versión del motor cambia el texto `versions.engine` de los resultados. Por eso un golden puede moverse en ese campo sin que se mueva ningún hash; hay que mirar los dos por separado. La versión de Rapier no cambia.

## Energía y calor

Las cifras de los ejemplos son de **ensayo** y no pertenecen a ningún perfil oficial.

- **Unidad.** La energía se guarda en cuantos enteros: 1 EU son 30 000. Una potencia de 0,001 EU/s es un cuanto por tick, así que pasar de potencia a energía no redondea. Un valor de catálogo con más decimales se rechaza.
- **Potencia disponible.** Es lo que pueden producir los conversores más lo que pueden descargar las baterías en ese tick. Una batería llena con poca descarga no alimenta un arma grande.
- **Reparto** (`allocatePower`). Prioridad 0 primero y, a igualdad, por id de instancia. Quien no alcanza su mínimo no recibe nada, y lo que queda pasa al siguiente.
- **Sin energía gratuita.** Un conversor rinde como mucho el 100 %, el redondeo va contra el vehículo y sólo se produce lo que se consume o cabe en las baterías. En cada tick: almacenado + restos + origen gastado = almacenado nuevo + restos nuevos + concedido + perdido.
- **Pieza en reparación.** Queda fuera de servicio mientras dura (`underRepair`): ni consume, ni produce, ni actúa. El motor debe enseñarla como `offline` al bot.
- **Combustible** (`stepFuelUse`). Las unidades se pagan enteras y por adelantado; el resto pagado se guarda y se usa antes de gastar otra. Sin unidades suficientes, el componente no funciona en ese tick.
- **Calor** (`stepHeat`). De 0 a 100, en milésimas. Suma la actividad, resta el enfriamiento, se desconecta al llegar a un umbral y vuelve al bajar a otro menor. Los dos umbrales distintos evitan que se encienda y apague en ticks alternos.
