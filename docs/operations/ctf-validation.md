# Validar la captura de bandera antes de habilitarla

La captura de bandera viene **deshabilitada** de fábrica. En esta instalación se activó el 2027-01-01, sólo en prácticas, tras validarla como se explica aquí. El fallo que obligó a cerrarla (noviembre de 2026) era del
`tournament-worker`, no de las reglas: una batalla empatada dura hasta 45 000 ticks (25 min y medio), cinco veces más que
un combate de 5 minutos, y el motor guardaba el replay entero en memoria. El proceso agotaba su heap, moría, y la cola
volvía a lanzar la batalla. Hoy se graba por fragmentos y `ctf-long-battle.test.ts` juega una 4v4 completa con el heap a
128 MB. Lo que la CI **no** prueba es esa batalla con contenedores de bot reales en el servidor: es lo que se hace aquí.

Tampoco está probada, ni aquí ni en la CI, la batalla personalizada más larga que admiten las reglas: 30 minutos y la
prórroga, 90 000 ticks (unos 51 min).

## Antes de empezar

- El worker está `healthy`. Anota su `RestartCount`.
- **Ajustes → Servicio de batallas**: una batalla simultánea. Sin otras batallas en juego ni en cola, sin emisión, y fuera
  del horario de la copia de seguridad.
- **Batallas y cola**: ninguna captura de bandera esperando en la cola; al habilitar el modo se jugaría sola. Las que están
  en `needs_review` no se reclaman solas: no las reencoles.
- Al menos **1 GiB** disponible en el servidor (columna `available` de `free -m`).
- Si el servidor es una máquina virtual, la vigilancia del **hipervisor** está en marcha y sin avisos, y seguirá así durante
  las dos batallas. Sin ella no se empieza.
- Dos equipos de 2 y dos de 4 bots elegibles. Al menos una de las dos batallas tiene que llegar al límite técnico: para la
  4 contra 4 elige bots que no vayan a por la bandera.

## Pasos

El modo sólo está abierto el rato de crear la batalla. Deshabilitarlo no corta la que ya se está jugando, y si esa batalla
volviera a la cola, se quedaría retenida en vez de repetirse.

1. **Administración → Ajustes → Captura de bandera: Habilitadas.**
2. Crea **una** 2 contra 2: reglas **Personalizado**, captura de bandera, **1 minuto** y **1 captura**. Si nadie captura hay
   prórroga: hasta 37 800 ticks (unos 22 min).
3. En cuanto esté **en juego**, vuelve a **Deshabilitadas**.
4. Vigílala hasta que aparezcan sus estadísticas y evalúa con los criterios de abajo. Si no se cumplen, no sigas.
5. **Habilitadas** otra vez; crea **una** 4 contra 4 con el conjunto oficial de captura de bandera (hasta 45 000 ticks, 25 min
   y medio a ritmo ideal); en cuanto esté **en juego**, **Deshabilitadas**.
6. Vigílala y evalúa igual. El modo se queda deshabilitado hasta decidir con los resultados.

## Vigilancia

Cada minuto, en el servidor (`<worker>` es el contenedor del `tournament-worker`):

```bash
free -m
cat /proc/pressure/memory
docker inspect -f '{{.RestartCount}} {{.State.OOMKilled}} {{.State.Health.Status}}' <worker>
docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}'
docker ps --format '{{.Names}} {{.Status}}'
docker logs --since 2m <worker> 2>&1 | grep -E 'FATAL|heap|battle_closed|infrastructure'
```

La batalla pasa a `finished` **antes** de calcular sus estadísticas, que vuelven a simularla entera: sigue mirando
`docker stats` hasta que salgan. Mientras tanto, mira también la vigilancia del hipervisor.

## Criterio de parada

Parar es, por este orden: **deshabilitar el modo** (si estuviera abierto) y después **Cancelar** la batalla en **Batallas y
cola**. Se para si ocurre cualquiera de estas cosas:

- `RestartCount` sube, `OOMKilled` es `true` o aparece `FATAL ERROR`;
- el worker pasa de **500 MiB** (su límite es 1 GiB) o crece durante **5 minutos** seguidos;
- quedan menos de **1 GiB** disponibles en el servidor;
- la batalla empieza un segundo intento;
- cualquier otro servicio deja de estar `healthy`;
- la vigilancia del hipervisor avisa o deja de funcionar;
- la 2 contra 2 pasa de **26 min** o la 4 contra 4 de **30 min**.

Si el worker cayó, guarda sus registros (`docker logs`) antes de recrear nada.

## Se da por buena si

- las dos batallas acaban `finished` al primer intento, y **al menos una** con `technical_limit`; si ninguna llega, repite la
  4 contra 4 con otros bots, porque la batalla larga es justo lo que falta por probar;
- las dos tienen estadísticas y **Comprobar integridad** confirma su replay;
- `RestartCount` no cambió y el RSS de `RAM_PEAK` en `battle_closed` queda por debajo de **400 MB**;
- `(finished_at − started_at) / ticks` no pasa de **40 ms** (lo ideal son 34; el tope de tiempo corta hacia los 42,5);
- al acabar quedan **0** contenedores de bot: `docker ps -aq --filter label=arena.battle-id | wc -l`.

Sólo entonces tiene sentido dejar el modo habilitado. Si falla sólo el ritmo, apunta a la carga del servidor y no a la
memoria: no lo habilites, y repite con menos bots por equipo para acotarlo.

## Resultados del 2026-12-31

Versión `13ea6c57`, motor 0.6.0, bots públicos de combate (no van a por la bandera). Las tres batallas acabaron `finished`
al primer intento, con estadísticas y replay verificado (repetido el 2027-01-01: las tres `ready` y con el mismo hash al recalcularlo), 0 contenedores de bot y sin reinicios del worker.

| Batalla | Ticks | Final | Ritmo | `RAM_PEAK` (RSS) |
|---|---|---|---|---|
| 2 contra 2 personalizada, 1 min y 1 captura | 37 800 | `technical_limit` | 34,3 ms/tick | 155 MB |
| 4 contra 4 sin conjunto oficial (sin prórroga) | 9 000 | empate | 35,5 ms/tick | 160 MB |
| 4 contra 4, conjunto oficial | 45 000 | `technical_limit` | 34,4 ms/tick | 166 MB |

Se cumplen todos los criterios. **No probado:** la personalizada de 90 000 ticks.

## Resultados del 2027-01-01: bots que juegan al objetivo

Versión `13ea6c57`, motor 0.6.0, `mvp-arena-01`. Diez bots Python escritos para esto, en contenedores, que cogen la bandera,
la llevan a su base, defienden y devuelven la suya. Siete batallas seguidas, sin repetir ninguna:

| Batalla | Ticks | Rojo-azul | Qué demuestra |
|---|---|---|---|
| 2 contra 2, conjunto oficial | 1 999 | 3-0 | recogida, transporte, tres entregas y victoria por capturas |
| 2 contra 2, 1 min | 2 483 | 1-0 | prórroga desde 0-0, ganada con una captura |
| 2 contra 2, 2 min | 4 150 | 2-1 | prórroga desde 1-1, ganada con una captura |
| 2 contra 2, 1 min | 1 800 | 1-0 | final por tiempo con ventaja, sin prórroga |
| 2 contra 2, 3 min | 5 400 | 0-1 | cinco caídas del portador; las cinco banderas, devueltas tocándolas |
| 2 contra 2, vuelta a los 5 s | 3 101 | 0-3 | cuatro caídas; las cuatro banderas vuelven solas |
| 4 contra 4, conjunto oficial | 5 499 | 3-1 | partida disputada, con nueve recogidas y cinco caídas |

- El marcador coincide con los sucesos del replay en las siete, y los siete replays dan el mismo hash al recalcularlos.
- Memoria del worker: 158 MB como máximo y 147 MB o menos al limpiar. Memoria libre del servidor: 4,9 GB como mínimo. 0
  contenedores de bot al acabar y ningún reinicio.
- Ritmo: 36-39 ms por tick, contando el arranque de los contenedores. Consulta a la API durante las batallas: p95 1,4 ms.
- Repetida la primera tras desplegar `4f8116e3`: mismo resultado (1 999 ticks, 3-0) y replay verificado.
- **Ojo con las reglas:** si cada bando tiene la bandera del otro y los dos esperan en casa, nadie puede puntuar. Con empate,
  la partida acabaría en el límite técnico, 20 minutos después.

**No probado:** otros mapas con bots que capturan, y seguir una de estas batallas en el visor en directo.
