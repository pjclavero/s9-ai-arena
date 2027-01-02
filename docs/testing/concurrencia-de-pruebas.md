# Concurrencia de pruebas: mediciones

## Resumen

Cuántas pruebas caben a la vez en una máquina de desarrollo que comparte hardware con otras, y cuánto tarda la CI antes y
después de repartir sus dos trabajos largos. Dos trabajos a la vez acortan un 41 % sin estorbarse; la CI pasa de 42-47 a
20 minutos de reloj con los mismos minutos de ejecutor.

## CI antes del reparto (PR #430 a #441, 2 de enero de 2027)

| Medida | Valor |
|---|---|
| Ejecución verde de `ci`, de reloj | 42-47 min (siete ejecuciones) |
| Ejecución verde de `ci`, minutos de ejecutor | 105-117 |
| Trabajo más largo | `golden`, 44 min |
| Segundo | `unit`, 30 min; imágenes y escaneo esperan por él |
| Minutos de ejecutor en total | 1.992, en 74 ejecuciones |
| De ellos, en ejecuciones canceladas | 632 (32 %) |
| De ellos, en ejecuciones rojas | 478 (24 %) |

Se repite con `node scripts/ci/actions-metrics.mjs --repo <dueño/repo> --desde <fecha> --hasta <fecha> --ramas <lista>`.

## CI después del reparto (PR #442, misma fecha)

| Medida | Antes | Después |
|---|---|---|
| `ci` en verde, de reloj | 42-47 min (7 ejecuciones) | 20 min (2 ejecuciones: `38d07c55` y `9080d7da`) |
| `ci` en verde, minutos de ejecutor | 105-117 | 120 |
| Unitarias, hasta el veredicto | 28-30 min | 13,5 min |
| Navegador, hasta el veredicto | 44-45 min | 19 min |
| Ficheros de pruebas unitarias | 709 | 711: los mismos y dos nuevos |
| Pruebas unitarias, contando saltadas | 9.815 | 9.865: las mismas y 50 nuevas |
| Pruebas de navegador | 97 | 97 |

Once pruebas de navegador (emisión, retransmisión pública y batallas por reglas) usan un entorno propio. Ni antes ni ahora
corren en esta CI; el veredicto lo dice.

Controles negativos vistos en la CI real: con las partes de unitarias rotas, `unit` salió en rojo; con una diferencia entre
inventario y ejecución, `golden` y `semaforo` salieron en rojo.

## Trabajos a la vez en una máquina compartida

Ocho procesadores virtuales y 9 GB. El mismo conjunto de seis trabajos cada vez: motor, torneo con PostgreSQL, dos grupos de
pruebas con PostgreSQL embebido, mutaciones y SDK. Procesos internos fijos: dos en motor, torneo y SDK; uno en el resto.

| A la vez | Duración | Ganancia | CPU media | Memoria libre mínima | Fallos |
|---|---|---|---|---|---|
| 1 | 488 s | - | 27 % | 5,2 GB | 0 |
| 2 | 285-290 s | 41 % | 44 % | 4,8 GB | 0 |
| 3 | cortado a los 106 s | - | - | - | presión de disco en el hipervisor |

Con dos, cada trabajo tarda casi lo mismo que solo (la suma pasa de 488 a 496-501 s). La latencia mediana de la máquina
vecina no cambia.

**Con tres no se ha demostrado que sea estable.** El único intento (motor y dos grupos de PostgreSQL a la vez) lo cortó el
vigilante tras dos lecturas seguidas de presión. La máquina no llegó a paginar y la vecina siguió bien, pero el hipervisor sí
mostraba paginación, así que la causa puede ser ajena al ensayo. Por eso el tope recomendado es dos.

El recurso que se agota primero es el **disco**, no el procesador. Un `npm ci` o una búsqueda recursiva por muchas copias de
trabajo bastan para que la guardia externa dé presión; los seis trabajos de arriba, no.

## Sin medir

- Navegador y Docker en la máquina compartida: le faltan bibliotecas de Chromium. Van en la CI.
- Tres trabajos a la vez con el hipervisor en calma.

## Documentación relacionada

- [../development/lab.md](../development/lab.md), [../development/ci.md](../development/ci.md).
