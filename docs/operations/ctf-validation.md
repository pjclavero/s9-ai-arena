# Validar la captura de bandera antes de habilitarla

La captura de bandera viene **deshabilitada**. El fallo que obligó a cerrarla (noviembre de 2026) era del
`tournament-worker`, no de las reglas: una batalla empatada dura hasta 45 000 ticks (25 min y medio), cinco veces más que
un combate de 5 minutos, y el motor guardaba el replay entero en memoria. El proceso agotaba su heap, moría, y la cola
volvía a lanzar la batalla. Hoy se graba por fragmentos y `ctf-long-battle.test.ts` juega una 4v4 completa con el heap a
128 MB. Lo que la CI **no** prueba es esa batalla con contenedores de bot reales en el servidor: es lo que se hace aquí.

## Antes de empezar

- El worker desplegado incluye el arreglo y está `healthy`; anota su `RestartCount`.
- **Ajustes → Servicio de batallas**: una batalla simultánea. Sin otras batallas en juego ni en cola, sin emisión, y fuera
  del horario de la copia de seguridad.
- **Batallas y cola**: no debe haber ninguna captura de bandera esperando en la cola; al habilitar el modo se jugaría sola.
  Las que están en `needs_review` no se reclaman solas: no las reencoles.
- Ten a mano dos equipos de 2 y dos de 4 bots elegibles.

## Pasos

1. **Administración → Ajustes → Captura de bandera: Habilitadas.**
2. Crea **una** batalla 2 contra 2, regla **Personalizado**, captura de bandera, **1 minuto** y **1 captura**. Si nadie
   captura habrá prórroga: puede llegar a 37 800 ticks (unos 22 min). Vigílala hasta el final.
3. Si pasa los criterios, crea **una** 4 contra 4 con el conjunto oficial de captura de bandera (hasta 26-28 min).
4. **Vuelve a deshabilitar el modo** en cuanto la batalla esté en juego: la que se está jugando termina y no entra otra.
   Déjalo así hasta decidir con los resultados.

## Vigilancia

Cada minuto, desde el host (`<worker>` es el contenedor del `tournament-worker`):

```bash
docker inspect -f '{{.RestartCount}} {{.State.OOMKilled}} {{.State.Health.Status}}' <worker>
docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}'
docker logs --since 2m <worker> 2>&1 | grep -E 'FATAL|heap|battle_closed|infrastructure'
```

## Criterio de parada

**Cancelar** la batalla en **Batallas y cola** y deshabilitar el modo si ocurre cualquiera de estas cosas:

- `RestartCount` aumenta, `OOMKilled` es `true`, el worker deja de estar `healthy` o aparece `FATAL ERROR`;
- el worker pasa de **500 MiB** (su límite es 1 GiB), o crece sin parar durante 5 minutos seguidos;
- la batalla vuelve a la cola o empieza un segundo intento;
- la 2 contra 2 sigue en juego a los **26 min**, o la 4 contra 4 a los **30 min**;
- cualquier otro servicio deja de estar `healthy` o el servidor empieza a paginar de forma sostenida.

Si el worker cayó, no reencoles: guarda `docker logs` del worker antes de recrear nada.

## Se da por buena si

- las dos batallas acaban `finished` al primer intento (`completed`, o `technical_limit` si nadie captura) y con
  estadísticas;
- `RestartCount` no cambió y el `RAM_PEAK` de `battle_closed` queda por debajo de 400 MB de RSS;
- el ritmo, `(finished_at − started_at) / ticks`, no pasa de **40 ms** por tick (lo ideal son 34; el tope de tiempo de la
  batalla corta a 42,5);
- el replay se abre en la web y **Verificar** responde que coincide.

Sólo entonces tiene sentido dejar el modo habilitado. Si falla sólo el ritmo, la causa es la carga del servidor y no la
memoria: no lo habilites, y repite con menos bots por equipo para acotarlo.
