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
| `containers` | 4v4 clásico y con sistemas a ritmo real, con ocho bots en contenedores, ligeros y pesados |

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

Ejecución 53334931541, `a5bdb9ec`: seis 4v4 de 9000 ticks a ritmo real, cada una en un proceso nuevo, en una máquina de 4 núcleos. El
mismo bot (`sentinel`, cuatro en Python y cuatro en JavaScript) juega todas. Cada bot tiene los límites de producción, 0,5 CPU y
256 MiB; worker, motor y proxy van en un solo proceso con los del worker, 2 CPU y 1 GiB. Los **bots pesados** son los mismos, pero
gastan 45 ms de CPU en cada turno de 100 ms: casi su tope.

| | Clásica (dos) | Sistemas (dos) | Clásica, pesados | Sistemas, pesados |
|---|---|---|---|---|
| CPU de los 8 contenedores (núcleos) | 0,061 · 0,063 | 0,121 · 0,125 | 3,52 | 3,55 |
| CPU del contenedor que más gasta | 0,012 · 0,013 | 0,028 · 0,029 | 0,44 | 0,45 |
| CPU de worker, motor y proxy (núcleos) | 0,067 · 0,067 | 0,148 · 0,150 | 0,065 | 0,137 |
| RAM de los 8 contenedores, máxima (MiB) | 177 · 170 | 175 · 188 | 206 | 231 |
| RAM del contenedor que más gasta (MiB) | 30 · 26 | 30 · 33 | 34 | 41 |
| RAM de worker, motor y proxy, máxima (MiB) | 194 · 185 | 196 · 198 | 194 | 212 |
| Observación, bytes p50 / p95 / máx. | 1649 / 1895 / 2006 | 6290 / 6786 / 6946 | 1655 / 1889 / 1997 | 6298 / 6776 / 7008 |
| Respuesta del bot, ms p50 / p95 / p99 | 1,9 / 3,4 / 4,3 | 4,6 / 7,6 / 9,1 | no vale | no vale |
| Turnos sin respuesta antes del siguiente, de 24 008 | 0 · 0 | 0 · 0 | 621 (2,6 %) | 2153 (9,0 %) |
| Órdenes fuera de plazo (200 ms) | 0 · 0 | 0 · 0 | 0 | 0 |
| Retraso del bucle, ms p99 / máx. | 7,5 / 20,0 | 11,6 / 23,0 | 14,4 / 85,1 | 28,1 / 107,1 |
| Duración (s); ideal, 300 | 305,8 · 305,7 | 303,7 · 303,8 | 310,2 | 312,7 |

- **Con bots ligeros, los sistemas doblan la CPU**, la de los bots y la del worker, pero suman sólo 0,14 núcleos. La observación ocupa
  3,8 veces más y el bot contesta en menos de 10 ms en el 99 % de los turnos.
- **En RAM no se distingue la diferencia**: entre clásica y sistemas hay lo mismo que entre dos clásicas.
- **Con bots pesados, algunas respuestas llegan después de la observación siguiente**, aunque dentro del plazo. Nadie queda
  descalificado. Los bots y el worker gastan 3,7 de los 4 núcleos de esa máquina, así que puede ser falta de CPU allí y no en el
  servidor. Cada caso se midió una vez: que con sistemas haya más (2153 frente a 621) está por confirmar.
- Con pesados no se da el tiempo de respuesta: la que llega tarde se cuenta desde la observación siguiente y sale más corta.
- El ritmo real va entre un 1 y un 2 % más lento que el ideal; con bots pesados, entre un 3 y un 4 %.
- La CPU de los bots se cuenta desde el primer tick, sin el arranque. Se lee cada 2 s, así que puede faltar el último tramo.
- En las diez décimas de todas las batallas hubo marcha y disparos.

## ¿Cabe en la máquina?

El servidor de referencia tiene 6 vCPU y 6,84 GB, y juega una batalla a la vez. **Con bots ligeros, una 4v4 con sistemas cabe. Con ocho
bots cerca de su tope cabe sólo si no se graba a la vez.** Nada de esto se ha medido con sistemas en el propio servidor.

Medido en el servidor con una versión anterior, una sola 4v4 clásica de 196 s, sin emitir (23 de noviembre de 2026):

| | CPU (núcleos) | RAM |
|---|---|---|
| Ocho bots | 0,06–0,11; 0,2 en [otra 4v4 más reciente](../operations/streaming.md#medicion-2026-12-31) | 19 MiB cada uno |
| `tournament-worker` | 0,09 de media; pico de 1,55 | 252 MiB de pico |
| El resto de servicios, en batalla o en reposo | menos de 0,10 en total | |
| Disponible en la máquina | | 5,0 GiB como mínimo |

Estimado para el servidor, sumando lo anterior y las proporciones de los contenedores:

| | 4v4 clásica | 4v4 con sistemas | Ocho bots en su tope |
|---|---|---|---|
| Bots (núcleos) | 0,2 | 0,4 | 4,0 |
| Worker (núcleos) | 0,1 | 0,2 | 0,2 |
| Resto de servicios (núcleos) | 0,1 | 0,1 | 0,1 |
| **Suma, de 6** | **0,4** | **0,7** | **4,3** |
| Suma si además se graba: 2,26 más ([medido](../operations/streaming.md#medicion-2027-01-01)) | 2,7 | 3,0 | **6,6: no cabe** |

- **El riesgo son los bots, no los sistemas.** Quien escribe el bot decide cuánto gasta, y en una clásica pasa lo mismo.
- La grabación ya pierde a veces más del 1 % de fotogramas con una 4v4 clásica y bots ligeros: su margen se acaba antes que la CPU.
- De RAM quedan [4,9 GiB](../operations/streaming.md#medicion-2026-12-31) libres con una 4v4 clásica y
  [4,3 GiB](../operations/streaming.md#medicion-2027-01-01) si se graba. Aunque
  los ocho bots y el worker llenaran sus límites, que son 2,6 GiB más de lo que gastan, quedarían 1,7 GiB. Es un cálculo, no una medida.
- Las sumas son de medias: un pico del worker puede coincidir con otro.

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
- Los bots pesados en una máquina con CPU de sobra, y repetidos: hace falta para saber si los sistemas retrasan más respuestas.
- Mapas con obstáculos: aquí todo ocurre en un mapa vacío.
- La tanda 2. Estas cifras son del motor con energía, existencias, masa variable y monturas, sin señales, carga en marcha ni reparación.
