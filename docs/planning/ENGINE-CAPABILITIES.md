# Capacidades reales del motor

| | |
|---|---|
| **Fecha** | 2027-01-01 |
| **Commit de referencia** | `9c37f683` (`main`). La versión desplegada, `4f8116e3`, es anterior; no se ha comparado aquí fichero a fichero |
| **Estado** | Auditoría terminada. No se ha cambiado nada |
| **Alcance** | Motor de simulación (versión 0.6.0), catálogo de piezas, protocolo, SDK de Python y de JavaScript, modos, mapas, editor de loadout y selector de modos |
| **Evidencias** | Lectura del código (`ruta:línea`) y pequeñas simulaciones del motor, sin plataforma ni contenedores. Lo simulado va marcado **Medido**; todo lo demás es lectura |
| **Dependencias** | Casi cualquier arreglo que cambie la simulación exige subir la versión del motor ([ADR-026](../adr/ADR-026-anuncios-sin-efecto.md)). Conviene agruparlos |
| **Trabajo pendiente** | El de [GAMEPLAY-BACKLOG.md](GAMEPLAY-BACKLOG.md) y las [preguntas a producción](#preguntas-a-producción) |
| **Criterios de aceptación** | Cada propiedad del catálogo tiene su consumidor o la frase «ninguno»; cada contradicción con la documentación tiene su evidencia |

## Resumen en lenguaje llano

### Qué puede hacer hoy un bot

- Conducir uno de tres tamaños de vehículo, con ruedas u orugas, y girar la torreta aparte del chasis.
- Ver con cuatro tipos de sensor: radar, lidar (rayos), proximidad y escucha. Cada uno informa de cosas distintas.
- Disparar **una** arma (cañón o ametralladora) con **un** tipo de munición, y soltar minas si su chasis es medio o pesado.
- Proteger cada lado con blindaje, que se gasta. Las piezas se dañan por separado y rinden menos.
- Encender y apagar piezas para ahorrar energía.
- Mandar mensajes cortos por radio a su equipo, dentro de un alcance.
- Jugar a combate libre, combate por equipos, captura de bandera y control de zona.
- Escribirse en Python o en JavaScript. En batalla, los dos lenguajes reciben lo mismo y pueden ordenar lo mismo.

### Qué no puede hacer

- Repararse, recargar munición por su cuenta, usar humo, inhibidores, misiles ni cualquier otra utilidad.
- Llevar dos armas, cambiar de munición en combate o, salvo el chasis pesado, llevar dos sensores.
- Ver lo que ven sus compañeros, salvo que se lo cuenten por radio.
- Detectar una bandera con un sensor, o recibir el plano de los muros.
- Aprender de una batalla a otra: cada batalla empieza de cero.
- Probarse en el simulador local con **su** loadout o con un mapa propio.

### Lo que se anuncia y no se cumple

Estas son las diferencias más importantes entre lo que se ve y lo que pasa. Ninguna constaba como deuda.

| # | Qué se anuncia | Qué pasa | Cómo se sabe |
|---|---|---|---|
| 1 | Los proyectiles atraviesan a los compañeros sin dañarlos | El proyectil se salta también **lo que hay justo detrás** del compañero. Un enemigo cuyo centro está a 3 m del compañero es inmune; con ametralladora pasa a veces hasta los 5 m. También se cruzan muros de 1 m | **Medido** |
| 2 | La ametralladora (versión 2) dispara más rápido y hace 108 de daño por segundo | Dispara **igual** que la versión 1: 50 disparos en 10 segundos las dos. El máximo real es 90 | **Medido** |
| 3 | Las velocidades y giros del catálogo «son las que usa el simulador» | La velocidad real es entre un 14 % y un 17 % menor, y el giro un 12 % menor | **Medido** |
| 4 | La munición perforante está «pensada contra blindaje» | No perfora: sólo hace un 20 % más de daño contra todo | Lectura |
| 5 | El chasis ligero tiene cuatro huecos de blindaje | Ninguna pieza del catálogo cabe en ellos | Lectura |
| 6 | Un mapa con una zona o una base poligonal se valida y se puede publicar | En la batalla esa zona aparece en la esquina (0, 0), no donde se dibujó | **Medido** (validador y conversión, sin publicar) |
| 7 | Un bot destruido ya no cuenta | Sus restos paran las balas para siempre y el atacante sigue anotando impactos: 23 en la prueba | **Medido** |
| 8 | Para recibir radio hace falta una radio, según la decisión fundacional | Un compañero sin radio recibe igual. La guía de usuario sí lo avisa | **Medido** |

### Cómo leer las tablas

- **Estado:** *Existe* (implementado e integrado), *Parcial*, *Sólo documentada* (hay texto o diseño, no código) o *No existe*.
- **Interfaz:** se puede configurar en la web. **Simulación:** cambia la batalla. **SDK:** el bot puede usarlo o verlo.
- **Mejoras:** «P» es una propuesta de esta auditoría. Las demás llevan su documento.
- Las rutas abreviadas `sim/…` están en `apps/arena-engine/src/sim/`.

## 7.1 Chasis y movimiento

| Característica | Estado | Interfaz | Simulación | SDK | Qué falta | Mejoras previstas | Evidencia |
|---|---|---|---|---|---|---|---|
| Tres tamaños de chasis (5 versiones) | Existe | Sí | Sí: casco, radio, ranuras, giro de torreta | Ve su vida y su loadout | Las versiones 1 del ligero y del medio son peores y siguen a la venta: cuestan menos y aguantan menos | P: avisar de la versión recomendada | `packages/module-catalog/data/chassis.*.json` |
| Peso | Existe | Sí, se suma en directo | Sí: por encima de la carga nominal frena velocidad, aceleración y giro, con suelo del 40 % | No lo recibe en cada observación | — | — | `sim/vehicle.ts:293-318` |
| Velocidad | Parcial | Sí | Sí, pero un rozamiento fijo (0,8) la deja por debajo de la anunciada | Ve su velocidad real | Que lo anunciado y lo real coincidan | P: motor o catálogo, a elegir | `sim/physics.ts:110,180-209` |
| Aceleración | Existe | Sí | Sí, gradual | Indirecto | — | — | `sim/physics.ts:200-207` |
| Giro | Parcial | Sí | Sí, pero **inmediato**: alcanza todo el giro en la primera decisión. Además pierde un 12 % por rozamiento (4,0) | Ve su velocidad de giro | La decisión fundacional pide aceleración de giro limitada y la guía dice que se gira «poco a poco» | [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) (D3) | `sim/physics.ts:111,208` |
| Inercia y derrape | No existe | No | El motor fija la velocidad en la dirección del morro; no hay deriva | — | — | P, opcional | `sim/physics.ts:207` |
| Colisiones | Parcial | No | Chocar frena y desvía; **no hace daño** | No recibe ningún aviso de choque | Daño o aviso por choque | P | `sim/physics.ts:113-118`; no hay ningún evento de choque en `packages/protocol/schemas/event.schema.json` |
| Dimensiones | Parcial | Se muestran | Todos los vehículos son **círculos** (1,2 / 1,6 / 2 m) aunque se dibujen alargados | — | — | — | `sim/physics.ts:113-118` |
| Tracción y terreno | Sólo documentada | No | Ninguna. El esquema de mapas admite un factor de velocidad por material (`speedFactor`) y nadie lo lee | No | Todo | P; «terreno» se retiró del catálogo ([contratos v2](../technical/engine-v2-contracts.md), P-2) | `packages/map-schema/map.schema.json`; sólo aparece en `apps/map-service/src/types.ts:32` |
| Empuje y retroceso | No existe | No | La función existe y nadie la llama | — | — | P | `sim/physics.ts:238` |

**Velocidad y giro reales** (Medido: ocho segundos a fondo, sólo con propulsión y generador).

| Chasis y propulsión | Masa | Velocidad anunciada* | Real | Giro anunciado* | Real |
|---|---|---|---|---|---|
| Ligero, ruedas | 1030 kg | 13,00 m/s | 11,23 | 1,80 rad/s | 1,59 |
| Medio, ruedas | 1730 kg | 12,02 m/s | 10,39 | 1,67 rad/s | 1,47 |
| Medio, orugas | 1930 kg | 9,00 m/s | 7,49 | 1,20 rad/s | 1,06 |
| Pesado, orugas | 3130 kg | 7,48 m/s | 6,22 | 1,00 rad/s | 0,88 |

\* La del catálogo, ya corregida por el peso.

**Diferencias reales entre chasis.** El ligero es el único con torreta rápida (2,2 frente a 1 rad/s), pero no admite cañón, minas ni blindaje. El medio y el pesado lo admiten todo. Sólo el pesado lleva dos sensores, y el segundo ha de ser pequeño.

## 7.2 Blindaje y daños

| Característica | Estado | Interfaz | Simulación | SDK | Qué falta | Mejoras previstas | Evidencia |
|---|---|---|---|---|---|---|---|
| Blindaje de acero y compuesto | Existe, salvo en el ligero | Sí | Reduce del 16 % al 35 % según la pieza. Nunca se baja del 10 % del daño original | Ve el desgaste por lado, de 0 a 1 | Piezas pequeñas para el chasis ligero | P | `sim/damage.ts:77-99` |
| Daño por zonas (frontal, izquierda, derecha, trasera) | Existe | Sí | El lado lo decide el ángulo del impacto | Recibe el lado en `hit_taken` | Sin blindaje, todos los lados reciben lo mismo | — | `sim/damage.ts:77-79` |
| Desgaste | Existe | No | El blindaje pierde la vida que absorbe y desaparece de golpe. Hay un desgaste gradual programado que ninguna pieza usa | Sí | Decidir si se usa | [Contratos v2](../technical/engine-v2-contracts.md) (D-B4) | `sim/damage.ts:86-96` |
| Daño a componentes | Existe | No | 70 % al casco y 30 % a una pieza al azar; las pesadas tienen más probabilidad. El sorteo es entre **todas** las piezas, no sólo las del lado golpeado | Ve el estado de cada pieza | — | [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) (D6) pedía la pieza del lado; el código documenta el cambio | `sim/damage.ts:99-121` |
| Piezas averiadas | Existe | No | Dañada: rinde al 60 %. Crítica: al 25 % y falla el 35 % de las veces. Destruida: nada | Sí | La batería destruida conserva su capacidad | P | `packages/game-rules/index.ts:42`; `sim/vehicle.ts:252` |
| Penetración | Sólo documentada | El nombre de la munición la sugiere | El motor la admite, pero siempre vale 0 | No | Un valor por munición | [Contratos v2](../technical/engine-v2-contracts.md) §6 | `sim/battle.ts:1037` |
| Tipos de daño (térmico, electrónico) | Sólo documentada | No | Declarados; ningún arma los usa | No | Armas que los produzcan | [Contratos v2](../technical/engine-v2-contracts.md) §6 | `packages/game-rules/damage-contract.ts` |
| Destrucción | Parcial | No | Con el casco a 0 el vehículo muere, pero **los restos siguen parando balas** sin romperse | El lidar los muestra como un vehículo más | Decidir qué pasa con los restos | P | `sim/battle.ts:865-884` |
| Reparación | No existe | No | Sólo se recupera todo al reaparecer | No | Una pieza de reparación | [Utilidades](../roadmap/pending-features.md#utilidades) | `sim/vehicle.ts:427-441` |

## 7.3 Energía

| Característica | Estado | Interfaz | Simulación | SDK | Qué falta | Mejoras previstas | Evidencia |
|---|---|---|---|---|---|---|---|
| Generación | Existe | Sí, balance en directo | Baja si la fuente se daña | Ve reserva, máximo y saldo por segundo | — | — | `sim/vehicle.ts:257-262` |
| Almacenamiento | Parcial | Sí | Capacidad fija aunque la fuente esté rota | Sí | Que la avería la reduzca | P | `sim/vehicle.ts:252-254` |
| Coste de sensores, radio y movimiento | Parcial | Sí | Coste fijo por estar encendidos. Moverse a fondo cuesta lo mismo que estar parado | Puede apagar piezas; volver a encender tarda medio segundo | Coste según el uso | P | `sim/vehicle.ts:265-279` |
| Coste de disparar y minar | Existe | Sí | Sin energía se rechaza la acción | `no_energy` | — | — | `sim/combat.ts:126-127,182,239,259` |
| Quedarse sin energía | Parcial | El editor bloquea un loadout en déficit | **Sólo impide disparar y minar.** Moverse, ver y hablar siguen gratis | Sí | La penalización prevista: piezas intermitentes | [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) (D7) | `sim/vehicle.ts:265-279`; los únicos rechazos por energía están en `sim/combat.ts` |
| Sobrecalentamiento | Descartada | No | No | No | Nada: fuera por decisión | [Descartadas](../roadmap/pending-features.md#descartadas-por-decisión) | [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) |

**Calculado con los valores del catálogo:** con generador, la energía casi nunca limita. Un medio con orugas, radar, radio y cañón consume 9,5 EU/s encendido y 12 más disparando sin parar: 21,5 frente a los 22 que genera la versión 1. Con batería (8 EU/s y 500 de reserva) sí se agota.

## 7.4 Sensores

| Sensor | Qué detecta | Alcance y ángulo | Precisión | ¿Los muros lo tapan? | ¿Distingue aliado de enemigo? |
|---|---|---|---|---|---|
| Radar | Vehículos vivos | 50 m, 360° | Hasta 2 m de error por eje; la velocidad es exacta | Sí | Sí: el contacto sin equipo es un rival. La identidad sólo se da a menos de 25 m |
| Lidar frontal | Lo primero que toca cada rayo | 45 m, 90°, 16 rayos | Distancia exacta | Sí | No. Un resto cuenta como vehículo |
| Lidar 360 | Igual | 40 m, 360°, 48 rayos | Distancia exacta. El primer y el último rayo coinciden: 47 direcciones útiles | Sí | No |
| Proximidad | Vehículos vivos y minas, propias incluidas | 15 m, 360° | Sólo dirección | **No** | No |
| Escucha | Disparos, motores y explosiones | 60 m, 360° | Dirección e intensidad | **No** | No. Oye también su propio motor y sus disparos |

Evidencia: `sim/sensors.ts:100-205`. Probado en `apps/arena-engine/tests/sensors-fog.test.ts` y `acoustic-sensor-regression.test.ts`.

| Característica | Estado | Interfaz | Simulación | SDK | Qué falta | Mejoras previstas | Evidencia |
|---|---|---|---|---|---|---|---|
| Los cuatro sensores | Existe | Sí | Sí; averiados pierden alcance y, en crítico, lecturas | Sí, en los dos lenguajes | — | — | `sim/sensors.ts:100-205` |
| Línea de visión | Existe | No | Muros y cajas tapan; los vehículos no tapan al radar | — | El humo | [Contratos v2](../technical/engine-v2-contracts.md) §9 | `sim/physics.ts:471` |
| Ver banderas | No existe | No | Ningún sensor las detecta. El contrato dice que hay que verlas con uno | Sabe su estado; su posición sólo si está en base o cuando cae (`flag_dropped`) | Que un sensor la vea, o corregir el contrato y la guía | P | `sim/sensors.ts:112-199`; [guía de objetivos](../user/bots/objetivos.md) |
| Ver zonas y bases | Existe | No | Son públicas | Posición de las zonas; de las bases no llega el radio | El radio | P | `apps/arena-engine/src/protocol-server.ts:648-658` |
| Ver minas | Parcial | — | Sólo con proximidad, sin distinguir de quién son. `detectable` está fijo en «sí» | Dirección sin tipo | Distinguirlas de un vehículo | P | `sim/combat.ts:273`; `sim/sensors.ts:172-184` |
| Ignorar el propio ruido | No existe | No | El sonido no lleva dueño | Un bot en marcha se oye a sí mismo | Filtrarlo o avisarlo en la guía, que hoy no lo dice | P | `sim/battle.ts:649-652,814` |
| Dos sensores a la vez | Parcial | Sólo el pesado | Funcionan a la vez | Una entrada por ranura | — | P | `packages/module-catalog/data/chassis.heavy@1.json` |
| Plano del mapa | Sólo documentada | No | — | El protocolo declara `staticGeometry` y **nunca se envía** | Enviarlo o retirarlo | P | `packages/protocol/schemas/welcome.schema.json:140`; sin uso en `apps/arena-engine/src` |

## 7.5 Armamento y munición

| Característica | Estado | Interfaz | Simulación | SDK | Qué falta | Mejoras previstas | Evidencia |
|---|---|---|---|---|---|---|---|
| Cañón y ametralladora | Existe | Sí | Sí | Sí | Más variedad | P | `sim/combat.ts:110-215` |
| Cadencia | Parcial | Sí | Sólo se dispara cuando el bot decide, cada 3 ticks. Una recarga de 5 equivale a una de 6 | Ve la recarga restante | Recargas múltiplos de 3, o disparar entre decisiones | P | `sim/battle.ts:456,785-789` |
| Alcance | Existe | Sí | El proyectil desaparece al llegar. Con 360 y 600 m, en mapas de 120 × 80 no limita nunca | Sí | Alcances que importen | P | `sim/combat.ts:159-173` |
| Precisión | Existe | Sí | Dispersión al azar | No se le dice | — | — | `sim/combat.ts:186` |
| Un arma por vehículo | Parcial | Una ranura de torreta | El motor admite varias; ningún chasis las ofrece | `fire` acepta hasta 8 ranuras | Ranura secundaria | P | `packages/module-catalog/data/chassis.*.json` |
| Munición | Existe | Sí, sólo la compatible | Estándar, perforante y explosiva. Una sola por batalla | Ve los disparos restantes | Llevar dos | P | `sim/combat.ts:145-156` |
| Recarga de munición | Parcial | No | Sólo cuando alguien reaparece, y entonces se rearman **todos**. Sin reaparición es finita | Ve la cuenta | Puntos de recarga | P | `sim/battle.ts:730`; [Reglas](../user/rules.md) |
| Explosiones | Existe | Sí | Decae con la distancia y los muros la paran | Impactos | — | — | `sim/battle.ts:895-998` |
| Minas | Existe | Medio y pesado | Tres cargas y tres activas a la vez como máximo | `deployMine` | — | Detonación a distancia: [contratos v2](../technical/engine-v2-contracts.md) §10 | `sim/battle.ts:64,932-943` |
| Disparar con un aliado delante | Parcial | — | **Defecto:** se pierde lo que haya detrás | El bot no recibe aviso | Volver a trazar el resto del recorrido | P | `sim/battle.ts:869-873` |
| Utilidades (humo, reparación, inhibidor) | Sólo documentada | La ranura de minas dice admitirlas; no hay piezas | La orden se rechaza | `utility_unavailable` | Todo | [Utilidades](../roadmap/pending-features.md#utilidades) | `sim/battle.ts:427-437` |
| Armas guiadas | Sólo documentada | No | No | No | Todo | [Contratos v2](../technical/engine-v2-contracts.md) §11 | — |
| Presupuesto | Existe | Sí, en directo | No: sólo valida. 1000 créditos y ninguna pieza por encima del 35 % | — | — | — | `packages/module-catalog/validator/index.ts` |

**Daño real por segundo, sin blindaje y acertando todo** (calculado; la cadencia de las ametralladoras está medida).

| Arma | Por impacto | Disparos por segundo | Daño por segundo |
|---|---|---|---|
| Cañón, perforante | 54 | 1 | 54 |
| Cañón, explosiva | 40,5 y explosión de 5 m | 1 | 40,5 |
| Ametralladora, versión 1 | 12 | 5 | 60 |
| Ametralladora, versión 2 | 18 | 5 (el catálogo sugiere 6) | 90 (el catálogo dice 108) |

**Alcance del defecto del aliado** (Medido: ocho posiciones por fila; impactos con el aliado en medio frente a 6 y 10 sin él).

| Enemigo, medido desde el centro del aliado | Cañón | Ametralladora |
|---|---|---|
| a 3 m | 0 impactos en las 8 | 0 impactos en las 8 |
| a 4 m | normal | 0 en 2 de las 8 |
| a 5 m | normal | 0 en 1 de las 8 |
| a 6, 8 y 10 m | normal | normal |

## 7.6 Comunicación y estrategia

| Característica | Estado | Interfaz | Simulación | SDK | Qué falta | Mejoras previstas | Evidencia |
|---|---|---|---|---|---|---|---|
| Radio de equipo | Existe | Sí | 80 m, 32 bytes, 2 mensajes por segundo, una decisión de retraso. Los rivales no la reciben | Sí | — | — | `sim/sensors.ts:229-266`; probado en `radio-team-isolation.test.ts` |
| Alcance | Existe | Sí | Cuenta sólo el emisor | No se sabe si el mensaje llegó: `out_of_range` está reservado y no se emite | Avisar o retirar el motivo | [Guía de eventos](../user/bots/eventos.md) ya lo avisa | `sim/sensors.ts:235` |
| Radio del receptor | Parcial | — | **No hace falta tenerla** ni que funcione | La [guía](../user/bots/radio.md) avisa de que puede cambiar | Exigirla | [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) (D8) | `sim/sensors.ts:229-235` |
| Visión compartida | Sólo documentada | No | No; siempre se anuncia «no» | `sharedTeamVision: false` | Todo | [Visión compartida](../roadmap/pending-features.md#vision-compartida) | `packages/game-rules/index.ts` (`sharedTeamVisionProblems`) |
| Coordinación y roles | Parcial | No hay roles en la web | El motor no los conoce | El bot conoce a sus compañeros y se los reparte solo | Ayudas en el SDK | P | [Ejemplo de equipo](../user/bots/ejemplos.md#6-equipo) |
| Inhibir la radio rival | Sólo documentada | No | No | No | Todo | [Contratos v2](../technical/engine-v2-contracts.md) §9 | — |

## 7.7 Inteligencia de los bots

| Característica | Estado | Interfaz | Simulación | SDK | Qué falta | Mejoras previstas | Evidencia |
|---|---|---|---|---|---|---|---|
| Python 3.11 y JavaScript | Existe | Sí | Mismo protocolo | — | La imagen de Python no se puede republicar ([TD-089](../roadmap/technical-debt.md#td-089)) | TD-089 | `runtimes/`; `sdks/` |
| TypeScript | No existe | Se rechaza al validar | — | Los tipos ayudan al editor | — | — | [SDK de JavaScript](../user/bots/javascript.md) |
| SDK de Java y .NET | Sólo documentada | No | — | Sólo un `README` cada uno | Todo, más un conjunto de pruebas de certificación | [Pendientes](../roadmap/pending-features.md#pendientes); [Dosier](../history/planes/Dosier_tareas_S9_AI_Arena.md) (E5.M) | `sdks/java/README.md`; `sdks/dotnet/README.md` |
| Tiempo para decidir | Existe | No | 10 decisiones por segundo; 80 ms cada una. Veinte seguidas sin responder descalifican | `decision_timeout` | — | — | `packages/game-rules/constants.ts` |
| Recursos y aislamiento | Existe | No | Medio núcleo, 256 MB, 64 procesos, 32 MB de disco temporal, disco de sólo lectura y red sólo con el motor | — | — | — | `apps/bot-manager/src/container-runner.ts:34-40`; `docker-proxy.ts:929-935` |
| Memoria entre batallas | No existe | No | El disco temporal muere con el contenedor | No | Un almacén pequeño por versión | P | `apps/bot-manager/src/docker-proxy.ts:929-935`, sin montajes persistentes |
| Aprendizaje en la plataforma | No existe | No | — | `numpy` permite llevar un modelo ya entrenado dentro del paquete (10 MB) | — | P | `apps/bot-manager/src/config.ts` |
| Entrenar en el ordenador propio | Parcial | No | El simulador local usa el motor real | Un bot contra un rival interno; 4 loadouts y 3 mapas fijos | Loadout, mapa y equipos propios; lotes de batallas | P | `sdks/javascript/src/arena-sim.ts`; `sdks/python/arena_sdk/simulator.py` |
| Simulación acelerada | Parcial | No | El motor va más rápido que el tiempo real cuando nadie espera | Sólo en local, una batalla cada vez | Lotes | P | `packages/module-catalog/balance/run.ts` (interno) |
| Comparar dos versiones de un bot | No existe | No; una versión no puede jugar contra otra del mismo bot | — | No | Herramienta y permiso | [TD-037](../roadmap/technical-debt.md#td-037) | Buscado en `apps/web/src`, `apps/api/openapi.yaml` y `docs/user` |

### Paridad entre los dos SDK, campo a campo

En ejecución **los dos bots reciben el mismo mensaje y pueden enviar las mismas órdenes**. Las diferencias están en los tipos, que sólo ayudan al editor, y en las herramientas.

| Elemento | Python | JavaScript |
|---|---|---|
| Bienvenida, observación, evento y cierre | Sí | Sí |
| Ayudas de geometría (`distance`, `angle_to`, `angle_diff`) | Sí | Sí |
| Cálculo del tick de la orden | Automático | Automático |
| Reconexión y validación de órdenes | No | No |
| Origen de los tipos | A mano (`types.py`) | Generados del contrato (`generated-types.ts`) |
| `encoding` de la bienvenida | **Falta** | Sí |
| `vehicle`, `rules`, `map` y `versions` de la bienvenida | Diccionario sin detalle | Detallados |
| `angularVelocity` y `respawningInTicks` del propio vehículo | **Faltan** | Sí |
| `armor` | Diccionario sin detalle | Detallado |
| Radar y lidar | Sí | Sí |
| `proximity`, `acoustic`, `objectives` y `radio` | Diccionario sin detalle | Detallados |
| Evento: `tick` y `kind` | Sí | Sí |
| Evento: `sector`, `slot`, `state`, `damage`, `sourceId`, `targetId`, `team`, `position`, `score`, `reason`, `ticksRemaining` | **Faltan los once** | Sí |
| Órdenes: `move`, `turret`, `fire` | Sí | Sí |
| Órdenes: `deployMine`, `modules`, `radio`, `utility` | Diccionario sin detalle | Detalladas |
| Función de decisión asíncrona (`async`) | No aplica | **Se acepta y envía órdenes vacías sin avisar** |
| Al terminar | Cierra la conexión | No la cierra por su cuenta |
| Simulador: intervalo entre ticks en la línea de órdenes | **Falta** (existe en la clase) | Sí |
| Simulador: mapa o rival mal escrito | **Usa otro sin avisar** | Error claro |
| Publicado en un registro | No | No |

Evidencia: `sdks/python/arena_sdk/{bot,types,simulator}.py`; `sdks/javascript/src/{index,generated-types,local-simulator,arena-sim}.ts`. Por lectura, no ejecutado.

### Lo que el protocolo anuncia y el motor no envía

Buscado en `apps/arena-engine/src`, sin pruebas: no aparece ningún uso de estos campos.

| Campo | Dónde se anuncia | ¿Lo avisa la guía? |
|---|---|---|
| `round_ending` y `ticksRemaining` | `packages/protocol/schemas/event.schema.json:29,55` | **No:** la [guía de eventos](../user/bots/eventos.md) los da por buenos |
| `staticGeometry` | `welcome.schema.json:140` | Dice que los muros no llegan como lista |
| `contested` y `captureProgress` | `observation.schema.json:218,224` | No los menciona |
| Motivo `out_of_range` | `event.schema.json:53` | Sí |
| Motivo `out_of_arc` | El motor lo tiene, pero todas las torretas giran 360° | Sí |

La bienvenida tampoco informa de las reglas de bandera, la prórroga, el desempate ni los puntos por zona (`apps/arena-engine/src/protocol-server.ts:600-660`).

## 7.8 Modos de juego

| Modo | Estado | Interfaz | En torneos | Cómo se gana | Al acabar el tiempo | Reaparición | Qué falta |
|---|---|---|---|---|---|---|---|
| Combate libre | Existe | Sí | Sí | Bajas o último en pie | Desempate por familia, o empate | Según reglas | La web lo ofrece como 1 contra 1 |
| Combate por equipos | Existe | Sí | Sí | Límite de bajas o eliminación | Puntos, luego bajas, luego empate | Ninguna, limitada o ilimitada | — |
| Captura de bandera | Existe | Sí, si el administrador la habilita | **No** | Capturas | **Prórroga** sin límite deportivo; a los 20 minutos se detiene sin resultado | Ilimitada | Torneos ([TD-070](../roadmap/technical-debt.md#td-070)); «derrota» para todos en el corte técnico ([TD-093](../roadmap/technical-debt.md#td-093)) |
| Control de zona | Parcial | Sí, sólo con reglas clásicas | **No** | Puntos por ocupar | Más puntos | Sí | **Ningún mapa de serie lo admite**; conjunto oficial y personalizado |
| Rey de la colina | Parcial | No | No | Igual, con 100 puntos: 3,3 s dentro bastan | Más puntos | Sí | Ofrecerlo y revisar la meta |
| Último en pie, al mejor de 3 | Parcial: sólo motor | No | No | Rondas | Por ronda | No | Plataforma. Las rondas las juega `runMatch`, que la plataforma no usa |
| Dominación | Parcial: sólo motor | No | No | Zonas en propiedad | Más puntos | Sí | Plataforma y mapas con dos zonas |
| Juggernaut | Parcial: sólo motor | No | No | Destruir al marcado | Más puntos | Obligatoria | Plataforma y protocolo |

Evidencia: `sim/modes.ts:925-985`; `packages/game-rules/index.ts:236-316`; `packages/game-rules/battle-rules.ts`; `apps/api/src/routes/catalog.ts:29`; `apps/tournament-worker/src/tournament-modes.ts`. Probado en `apps/arena-engine/tests/modes.test.ts`, `modes-r38.test.ts` y `rules-040-engine.test.ts`. Hay cinco escenarios de captura de bandera jugados en CI con bots que van al objetivo, prórroga incluida.

- **Desempates y límites:** en [Reglas de batalla](../user/rules.md), que se genera del código. Las personalizadas admiten equipos de 1 a 4, de 1 a 30 minutos y hasta 10 reapariciones.
- **Un bloqueo posible en captura de bandera:** si cada equipo lleva la bandera rival y las reglas exigen la propia en la base, nadie puede puntuar hasta que muera un portador. En la prórroga puede durar hasta el corte técnico. Es una deducción del código (`sim/modes.ts:545-640`), no un caso visto.

## Mapas: qué llega de verdad a la batalla

| Elemento del mapa | ¿Llega? | Detalle |
|---|---|---|
| Muros rectangulares, giro incluido | Sí | — |
| Muros poligonales | Deformados | Se convierten en el rectángulo que los contiene: un triángulo ocupa el doble de lo dibujado |
| Cajas destructibles | Casi | **Pierden el giro** (Medido). La vida sale del material |
| Puntos de aparición, banderas | Sí | El tamaño máximo de chasis del punto no se aplica |
| Bases y zonas circulares o rectangulares | Sí | Como el círculo que cabe dentro |
| Bases y zonas **poligonales** | **Mal** | Aparecen en la esquina (0, 0) y el validador da el mapa por publicable (Medido) |
| Zonas de daño | Sí | Usan su propio valor |
| Zonas `no_entry` y `cover` | No | Sólo validan; la ayuda de la web lo dice |
| Tiempo de captura y equipo de la zona | No | La ayuda de la web lo dice |
| Suelo, `speedFactor`, `damagePerSecond` y `blocksVision` del material | No | Ningún código del motor los lee |

Evidencia: `apps/map-service/src/to-engine-map.ts:20-123`; `sim/battle.ts:339-345`. El editor no dibuja polígonos, pero los acepta al importar: los mapas de Tiled los producen sin posición (`apps/map-service/src/import-tiled.ts:194-201`).

## Catálogo completo (`mvp@1`, 31 piezas)

Los mismos ficheros alimentan la base de datos al instalar (`apps/api/src/db/seeds/dev.ts:132`). Tamaños: S, M, L y XL.

### Chasis

| Pieza | Masa kg | Coste | Casco | Radio m | Carga máx. kg | Torreta rad/s |
|---|---|---|---|---|---|---|
| Ligero, versión 1 | 700 | 150 | 180 | 1,2 | 1200 | 2,2 |
| Ligero, versión 2 | 700 | 190 | 280 | 1,2 | 1200 | 2,2 |
| Medio, versión 1 | 1400 | 220 | 300 | 1,6 | 1600 | 1,0 |
| Medio, versión 2 | 1400 | 240 | 350 | 1,6 | 1600 | 1,0 |
| Pesado | 2600 | 280 | 480 | 2,0 | 2400 | 1,0 |

| Ranura | Ligero | Medio | Pesado |
|---|---|---|---|
| Propulsión / energía | M / M | L / M | XL / L |
| Sensor A / sensor B | M / no | M / no | M / S |
| Torreta / munición | M / M | L / M | XL / L |
| Minas / radio | no / S | M / S | M / S |
| Blindaje frontal / resto | M / S (**nada cabe**) | L / M | XL / L |

### Movimiento, energía y radio

| Pieza | Masa | Coste | Tamaño | Vida | Consumo EU/s | Valores |
|---|---|---|---|---|---|---|
| Orugas | 400 | 120 | L | 100 | 2 | 9 m/s, 6 m/s², 1,2 rad/s, carga nominal 2600 kg |
| Ruedas | 200 | 90 | M | 60 | 1,5 | 13 m/s, 9 m/s², 1,8 rad/s, carga nominal 1600 kg |
| Batería | 150 | 60 | M | 50 | — | 500 EU, genera 8 EU/s |
| Generador, versión 1 | 130 | 70 | M | 45 | — | 150 EU, genera 22 EU/s |
| Generador, versión 2 | 130 | 85 | M | 45 | — | 150 EU, genera 30 EU/s |
| Radio corta | 20 | 40 | S | 25 | 1 | 80 m, 32 bytes, 2 mensajes/s |

### Sensores

| Pieza | Masa | Coste | Tamaño | Vida | Consumo EU/s | Valores |
|---|---|---|---|---|---|---|
| Escucha acústica | 15 | 40 | S | 20 | 1 | 60 m |
| Lidar 360 | 60 | 140 | M | 40 | 4 | 40 m, 360°, 48 rayos |
| Lidar frontal | 35 | 80 | S | 40 | 2 | 45 m, 90°, 16 rayos |
| Proximidad | 20 | 50 | S | 25 | 2 | 15 m |
| Radar | 50 | 130 | M | 35 | 5 | 50 m, error 2 m |

### Armas, munición y minas

| Pieza | Masa | Coste | Tamaño | Vida | Consumo | Valores |
|---|---|---|---|---|---|---|
| Cañón de 60 mm | 380 | 190 | L | 90 | 1,5 EU/s y 12 por disparo | daño 45, recarga 30 ticks, 120 m/s, dispersión 0,01, 360 m |
| Ametralladora, versión 1 | 120 | 90 | M | 50 | 1 EU/s y 3 por disparo | daño 12, recarga 6, 200 m/s, dispersión 0,05, 600 m |
| Ametralladora, versión 2 | 120 | 115 | M | 50 | 1 EU/s y 2,5 por disparo | daño 18, recarga 5 (**real 6**), 200 m/s, dispersión 0,05, 600 m |
| Munición perforante | 80 | 50 | M | 30 | — | 40 disparos, ×1,2 |
| Munición explosiva | 90 | 60 | M | 30 | — | 30 disparos, ×0,9, explosión de 5 m |
| Munición estándar | 50 | 30 | S | 25 | — | 300 disparos, ×1 |
| Mina explosiva | 120 | 100 | M | 40 | 8 por mina | 3 cargas, daño 90, se activa a 2,5 m, explota a 6 m, arma en 30 ticks, recarga 90, dura 5400 |

### Blindaje

| Pieza | Masa | Coste | Tamaño | Vida | Reduce |
|---|---|---|---|---|---|
| Acero frontal | 420 | 120 | L | 200 | 35 % |
| Acero izquierdo o derecho (dos piezas) | 280 | 80 | M | 140 | 25 % |
| Acero trasero | 260 | 70 | M | 120 | 20 % |
| Compuesto frontal | 220 | 160 | L | 150 | 28 % |
| Compuesto izquierdo o derecho (dos piezas) | 150 | 110 | M | 100 | 20 % |
| Compuesto trasero | 140 | 95 | M | 90 | 16 % |

**Utilidades:** ninguna.

## Qué línea consume cada propiedad del catálogo

| Propiedad | Quién la usa en la batalla |
|---|---|
| Masa | `sim/vehicle.ts:308-311` (movimiento); `sim/physics.ts:115-117` (choques); `sim/damage.ts:113-115` (sorteo de la pieza dañada) |
| Vida de la pieza | `sim/vehicle.ts:228-232`; `sim/damage.ts:108-121` |
| Consumo encendido / por acción | `sim/vehicle.ts:265-279` / `sim/combat.ts:126-127,182,239,259` |
| Coste, tamaño, máximo por vehículo, chasis exigido, carga máxima y qué admite cada ranura | **Ninguna.** Sólo validan (`packages/module-catalog/validator/index.ts`) |
| Casco | `sim/vehicle.ts:190`; `sim/damage.ts:100,124` |
| Radio del chasis | `sim/physics.ts:115`; `sim/battle.ts:666-669,807-810` |
| Giro de torreta | `sim/vehicle.ts:332-340` |
| Arco de torreta | `sim/vehicle.ts:347-358`; `sim/combat.ts:134-141`. Sin efecto hoy: todos los arcos son completos |
| Velocidad, aceleración, giro y carga nominal | `sim/vehicle.ts:293-318`, aplicadas en `sim/physics.ts:180-209` |
| Capacidad y generación | `sim/vehicle.ts:252-254` y `257-262` |
| Tipo de sensor, alcance, ángulo, rayos y error | `sim/sensors.ts:112`, `:110`, `:114`, `:115`, `:139` |
| Daño, recarga, velocidad y dispersión del arma | `sim/combat.ts:190`, `:183`, `:188`, `:186` |
| Alcance del arma | `sim/combat.ts:159-173`; `sim/battle.ts:923-924` |
| Munición aceptada | `sim/combat.ts:145-156` |
| Disparos, multiplicador y explosión | `sim/vehicle.ts:199` y `sim/combat.ts:124,181`; `:190`; `:205` y `sim/battle.ts:895-998` |
| Mina: cargas, daño, activación, explosión | `sim/combat.ts:238,258`, `:268`, `:269`, `:270` |
| Mina: armado, recarga, duración | `sim/combat.ts:262`, `:260`, `:272` |
| Blindaje: sector y reducción | `sim/vehicle.ts:202-221`; `sim/damage.ts:77-90` |
| Radio: alcance, tamaño y ritmo | `sim/sensors.ts:229-235,262-266`, `:249-251`, `:253-254` |

Ninguna propiedad con valor en el catálogo está huérfana: lo vigilan `packages/module-catalog/catalog-contract.test.ts` y `effect-status.test.ts`. Pero esas pruebas comprueban que **un cambio grande** se nota. No ven que pasar la recarga de 6 a 5 no cambia nada.

Tres reglas del validador no pueden saltar nunca con las piezas actuales: el máximo por vehículo del cañón y del lidar 360, y el chasis exigido, que ninguna pieza declara.

Hay además código sin uso: `disconnectGraceTicks`, `tickReactivation` (vacía) y `applyImpulse`.

## Qué enseña la web

| Pantalla | ¿Es fiel? | Detalle |
|---|---|---|
| Editor de loadout: insignias de efecto | En general, sí | Cada propiedad dice si cambia la batalla (`apps/web/src/pages/LoadoutEditor.tsx:45-75`) |
| Editor: ranuras de blindaje del ligero | **No** | Ofrece las piezas, las marca «cambia la batalla» y, al elegirlas, da error de tamaño. No filtra por tamaño (`LoadoutEditor.tsx`, `candidates`) |
| Editor: recarga de la ametralladora 2 | **No** | Figura como efecto completo |
| Editor: velocidad resultante | No se muestra | Sólo la masa; el freno por peso no se ve |
| Nueva batalla: modos | Sí | Oculta los mapas que no sirven y explica por qué; muestra los modos deshabilitados |
| Torneos: modos | Sí | Sólo los dos admitidos |
| Editor de mapas: caja girada | A medias | Avisa de que el **visor** la dibuja sin girar; no dice que la batalla tampoco la gira |

## Contradicciones con la documentación

Encontradas en la auditoría. **Los documentos se corrigieron el 1 de enero de 2027**, salvo lo que se diga aquí; la tabla queda como registro. Sigue abierta la fila del catálogo, que se genera desde el código.

| Documento | Dice | Realidad |
|---|---|---|
| [Órdenes](../user/bots/comandos.md) y [Armas](../user/bots/armas-y-municion.md) | El giro de la torreta depende del arma | Depende del **chasis** (`sim/vehicle.ts:332-340`) |
| [Órdenes](../user/bots/comandos.md) | Se gira poco a poco | El giro es inmediato (Medido) |
| [Eventos](../user/bots/eventos.md) | Existe `round_ending` | No se emite |
| [Objetivos](../user/bots/objetivos.md) | La bandera robada se puede ver con un sensor | El sensor ve el vehículo, no que lleve la bandera |
| [Catálogo](../user/equipment-catalog.md) | «Las cifras son las que usa el simulador» | La velocidad y el giro reales son menores |
| [Balance v1](../balance/v1.md) | El compuesto es «la opción del chasis ligero» | No cabe. El mismo documento reconoce más abajo que el ligero no tiene blindaje frontal posible |
| [Modos, guía técnica](../technical/game-modes.md) | La tabla por capas marca torneos «Sí» en bandera y zona | La API los rechaza |
| [Modos, guía de usuario](../user/game-modes.md) | La práctica de captura de bandera está «deshabilitada temporalmente» | Es un ajuste del administrador; el texto sólo vale mientras esté apagado |
| [TD-016](../roadmap/technical-debt.md#td-016) (cerrada) | No quedan campos sin efecto | Cierto campo a campo; quedan **valores** sin efecto (filas 2, 4 y 5 del resumen) |

## Preguntas a producción

Medido el 1 de enero de 2027:

- La captura de bandera está deshabilitada en los ajustes, a la espera de descartar cuatro batallas antiguas.
- El catálogo activo es `mvp@1`, con 31 piezas.
- Un mapa publicado, `ocupacion-1`, ofrece control de zona.

Sin medir: cuántos equipamientos usan la ametralladora 2 y si algún mapa publicado tiene polígonos o cajas giradas.

## Límites de esta auditoría

- Las simulaciones son pequeñas y artificiales: vehículos quietos y en línea. Demuestran el mecanismo, no su frecuencia en partidas reales.
- No se ha jugado ninguna batalla en la plataforma ni ejecutado la batería de pruebas.
- El equilibrio sólo está medido 1 contra 1, en arena vacía y con un único bot interno ([informe](../balance/informe-v1.md)). Para equipos no hay datos.
