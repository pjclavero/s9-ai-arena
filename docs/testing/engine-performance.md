# Rendimiento del motor

## Resumen

Cuánto cuesta una batalla en CPU, memoria y disco, con sistemas de vehículo y sin ellos, cómo repetir la medida y qué se ha
comprobado de la capacidad de la máquina. Es la referencia con la que se compara cada tanda. **Vigente, no histórico.**

Los resultados completos están en [`engine-performance/`](engine-performance/), un JSON por medición.

## Índice

- [Cómo repetirlo](#cómo-repetirlo)
- [Cómo leer las cifras](#cómo-leer-las-cifras)
- [Batallas de 45.000 ticks](#batallas-de-45000-ticks)
- [Batallas seguidas en el mismo proceso](#batallas-seguidas-en-el-mismo-proceso)
- [Ocho bots en contenedores](#ocho-bots-en-contenedores)
- [¿Cabe en la máquina?](#cabe-en-la-máquina)
- [En qué se va el tiempo](#en-qué-se-va-el-tiempo)
- [¿Se encareció la batalla clásica?](#se-encareció-la-batalla-clásica)
- [Qué falta por medir](#qué-falta-por-medir)

## Cómo repetirlo

Sólo a mano y una vez por SHA, con el flujo `engine-cost`. No se lanza en cada subida y no es obligatorio para fusionar.

```sh
gh workflow run engine-cost.yml --ref <rama> -f plan=long -f base=<SHA completo>
```

| Plan | Qué mide |
|---|---|
| `short` | 1v1, 2v2 y 4v4 de 3000 ticks: ruido, clásica antes y después, y clásica frente a sistemas |
| `long` | Lo mismo sin la prueba de ruido, con 45.000 ticks |
| `systems` | Antes y después de un cambio que no debe alterar ninguna batalla; exige el mismo hash |
| `bisect` | La clásica 1v1 en varios SHA (`also`) contra una base |
| `release` | Doce 4v4 de 45.000 ticks en el mismo proceso: busca fugas |
| `containers` | Un 4v4 clásico y otro con sistemas a ritmo real, con ocho bots en contenedores |

Todo va en serie en un solo trabajo. La medición falla si la batalla no llega a su último tick, si los bots dejan de moverse o de
disparar en alguna décima de una batalla larga, o si cambia un hash que no debía.

## Cómo leer las cifras

- **Los cocientes valen entre ejecuciones; los microsegundos, no.** Cada cociente compara dos versiones alternadas (A-B-B-A) en la
  misma máquina. Los tiempos absolutos dependen de la máquina que toque y sólo dan el orden de magnitud.
- **El ruido es grande.** Comparar una versión consigo misma ha dado entre 0,93 y 1,10. Una diferencia menor del 5 % no se
  puede afirmar con una sola medición.
- Los bots de medición patrullan, disparan y se rearman al reaparecer. Son iguales en todas las versiones. La semilla es fija.

## Batallas de 45.000 ticks

Ejecución 53328927317, candidato `dcfc4583`, base `0b019089`, tres rondas. Los 45.000 ticks se ejecutan enteros, con disparos en todas las décimas.

| | 1v1 clásica | 1v1 sistemas | 2v2 clásica | 2v2 sistemas | 4v4 clásica | 4v4 sistemas |
|---|---|---|---|---|---|---|
| CPU por tick (µs) | 87 | 315 | 129 | 487 | 196 | 819 |
| **Coste frente a la clásica** | | **×3,6** | | **×3,8** | | **×4,1** |
| Tick p50 (µs) | 24 | 111 | 34 | 174 | 52 | 290 |
| Tick p95 (µs) | 137 | 524 | 233 | 940 | 397 | 1743 |
| Tick p99 (µs) | 259 | 736 | 373 | 1308 | 612 | 2273 |
| Peor tick (ms) | 1,2 | 2,8 | 1,5 | 3,5 | 2,3 | 6,8 |
| RAM del proceso al empezar (MB) | 112 | 114 | 111 | 115 | 112 | 118 |
| RAM del proceso, máxima (MB) | 205 | 227 | 228 | 260 | 272 | 279 |
| Memoria viva, primera → última décima (MB) | 19,7 → 18,1 | 20,3 → 18,9 | 20,3 → 19,2 | 22,3 → 20,8 | 21,4 → 20,9 | 24,5 → 23,1 |
| Receta del replay, `.s9r` (MB) | 0,71 | 0,72 | 1,41 | 1,43 | 2,91 | 2,96 |
| Vista del replay, `.s9v` (MB) | 0,86 | 0,92 | 1,72 | 1,83 | 3,46 | 3,73 |

- El límite de un tick es de 33,3 ms. Ninguno lo supera.
- Cada columna es la mediana de seis batallas, salvo la memoria viva, que es de una.
- **La memoria viva no crece** durante la batalla.
- Al acabar no queda ningún descriptor ni fichero temporal abierto, y la física se libera.

## Batallas seguidas en el mismo proceso

El worker es un proceso duradero, así que lo que importa es lo que suma cada batalla. Ejecución 53331321766, `dd0436ee`: doce 4v4 de
45.000 ticks seguidas, la misma batalla y el mismo hash en todas.

| Batalla | 1 | 2 | 3 | 4 | 6 | 8 | 9 | 10 | 11 | 12 |
|---|---|---|---|---|---|---|---|---|---|---|
| Clásica: RAM del proceso al liberarla (MB) | 277 | 271 | 267 | 277 | 270 | 279 | 280 | 280 | 280 | 280 |
| Clásica: memoria viva en la primera décima (MB) | 21,4 | 21,8 | 19,1 | 19,1 | 19,2 | 19,3 | 19,3 | 19,3 | 19,3 | 19,3 |
| Sistemas: RAM del proceso al liberarla (MB) | 258 | 276 | 285 | 289 | 295 | 305 | 307 | 308 | 308 | 308 |
| Sistemas: memoria viva en la primera décima (MB) | 24,5 | 23,3 | 23,4 | 23,5 | 23,5 | 23,7 | 23,7 | 23,7 | 23,6 | 23,7 |

- **No se aprecia una fuga.** La memoria viva, medida en el mismo punto de cada batalla, sube 0,4 MB entre la segunda y la duodécima, y
  la de fuera del heap no se mueve de 5,45 MB. Nunca quedan descriptores, temporales ni física sin liberar.
- **La RAM del proceso es memoria retenida:** sube por escalones y se para, en 280 MB la clásica y en 308 MB la de sistemas. Con
  sistemas tarda nueve batallas en pararse, y sólo se han visto cuatro ya estables.
- Aquí no se aplica el heap de 640 MiB del worker, y el banco recoge basura a mano diez veces por batalla.

## Ocho bots en contenedores

Ejecución 53331285194, `dd0436ee`: dos 4v4 de 9000 ticks a ritmo real, sin repetir, en una máquina de 4 núcleos. El mismo bot
(`sentinel`, cuatro en Python y cuatro en JavaScript) juega las dos. Cada bot tiene los límites de producción, 0,5 CPU y 256 MiB;
worker, motor y proxy van en un solo proceso con los del worker, 2 CPU y 1 GiB.

| | Clásica | Con sistemas |
|---|---|---|
| CPU de los 8 contenedores (núcleos) | 0,05 | 0,07 |
| RAM de los 8 contenedores, máxima (MiB) | 167 | 172 |
| RAM del contenedor que más gasta (MiB) | 30 | 28 |
| CPU de worker, motor y proxy (núcleos) | 0,05 | 0,10 |
| RAM de worker, motor y proxy, máxima (MiB) | 187 | 205 |
| RAM disponible que perdió la máquina, máxima (MiB) | 226 | 264 |
| Observación, bytes p50 / p95 / máx. | 1649 / 1895 / 2006 | 6291 / 6787 / 6948 |
| Respuesta del bot, ms p50 / p95 / p99 | 1,1 / 2,2 / 2,9 | 2,8 / 4,5 / 5,5 |
| Turnos sin responder, de 24 008 | 0 | 0 |
| Órdenes tarde | 0 | 0 |
| Retraso del bucle, ms p50 / p99 / máx. | 5,1 / 6,4 / 13,7 | 5,1 / 8,2 / 15,9 |
| Duración (s); ideal, 300 | 306,2 | 307,4 |

- La observación con sistemas ocupa **3,8 veces más**, y aun así el bot responde en menos de 6 ms en el 99 % de los turnos.
- La CPU de los contenedores es una cota inferior: se lee cada 2 s y no cuenta lo posterior a la última lectura.
- El retraso del bucle se mide con pasos de 5 ms: 5,1 ms es no tener retraso.
- En las diez décimas de las dos batallas hubo marcha y disparos.

## ¿Cabe en la máquina?

El servidor de referencia tiene 6 vCPU y 6,84 GB. **Estimado: un 4v4 con sistemas cabe con mucho margen**, con bots como los medidos y
una batalla a la vez.

| | Medido | Estimado para el servidor |
|---|---|---|
| CPU que añaden los sistemas | 0,08 núcleos en la máquina de CI | Unos 0,3 núcleos: los bots de una 4v4 gastan allí unas 4 veces más (0,2 CPU frente a 0,05) |
| RAM que añaden los sistemas | 39 MiB | Lo mismo |
| RAM libre con una 4v4 clásica | 4,9 GiB, y 4,3 GiB si además se graba ([medido en el servidor](../operations/streaming.md#medicion-2026-12-31)) | Con sistemas, unos 40 MiB menos |
| CPU del streamer al grabar | 2,26 ([medido en el servidor](../operations/streaming.md#medicion-2027-01-01)) | Igual |

- La RAM libre del servidor ya descuenta el resto de servicios. **Su CPU no está documentada**, así que no hay una suma total de CPU.
- El factor 4 compara bots y batallas distintos: es un orden de magnitud.
- **El tope lo ponen los bots.** Ocho que agoten su límite suman 4 CPU y 2 GiB. Con una grabación de 2,26 CPU pasarían de las 6 vCPU, con
  sistemas o sin ellos.

## En qué se va el tiempo

Perfil de CPU de una 4v4 con sistemas, antes y después de guardar las fichas de las monturas (`19838c60`). Cada porcentaje incluye lo
que llama la función, así que **no suman 100**.

| Función | Qué hace | Antes | Después |
|---|---|---|---|
| `supply` | Energía, calor e inventario del tick | 21,1 % | 32,1 % |
| `stepCargo` | Inventario, dentro de `supply` | 19,8 % | 30,2 % |
| `observe` | Bloque `systems` de la observación | 14,1 % | 23,7 % |
| `selfOf` | Estado propio, para observar y para juzgar órdenes | 44,4 % | 19,3 % |
| `ownComponents` | Lista de piezas propias | 31,9 % | 12,4 % |
| `mounts` | Monturas y su arco | 34,0 % | no aparece |
| `state-hash` | Huella del estado | 2,2 % | 3,2 % |
| Recogida de basura | | 3,7 % | 4,9 % |

- **Qué se arregló.** Las fichas de las monturas se recalculaban varias veces por tick y casi nunca cambian. Guardarlas quita un
  **17 % de la CPU en 4v4** (cociente 0,832; 0,877 en 1v1 y 0,830 en 2v2), con los mismos hashes. Ejecución 53327272220.
- **Qué queda.** Copiar y ordenar el inventario entero en cada tick, aunque nadie mueva nada. En memoria, una 4v4 de 3000 ticks
  reserva 774 KB por tick con sistemas y 163 KB sin ellos; la mitad de esos 774 KB sale de `stepCargo`.
- **La clásica** se va en construir observaciones (29,7 %), trazar líneas de visión (15,6 %), recoger basura (10,7 %), grabar
  (7,1 %) y la física (6,4 %).

## ¿Se encareció la batalla clásica?

La tanda 1 dio entre un 1 y un 6 % más. **Con más repeticiones no se confirma en 1v1.** Ejecución 53328945330, diez rondas de 12.000
ticks contra `0b019089`:

| Versión | CPU por tick, cociente (mín.–máx.) |
|---|---|
| La misma base: ruido | 0,973 (0,933–1,053) |
| `e5453d3b` | 1,013 (0,914–1,084) |
| `354356e2` | 0,985 (0,900–1,075) |
| `75b8fa83` | 0,978 (0,926–1,037) |
| `dcfc4583` | 1,008 (0,906–1,085) |

Ninguna se distingue del ruido, así que no hay un commit al que atribuirlo. En 4v4 de 45.000 ticks el cociente fue 1,038 (1,013–1,041)
en tres rondas: puede quedar un encarecimiento pequeño que esta bisección, hecha en 1v1, no vería.

## Qué falta por medir

- El 4v4 con sistemas en el propio servidor, con el resto de servicios en marcha.
- La CPU del resto de servicios, para poder dar la suma.
- Ocho bots que agoten su CPU, y mapas con obstáculos: aquí todo ocurre en un mapa vacío.
- La tanda 2. Estas cifras son del motor con energía, existencias, masa variable y monturas, sin señales, carga en marcha ni reparación.
