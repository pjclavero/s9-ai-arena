# Pruebas en una máquina compartida

## Resumen

`scripts/lab/lab.py` reparte los turnos de prueba cuando varias personas o agentes trabajan en la misma
máquina, y esa máquina comparte hardware con otras. Deja correr dos trabajos a la vez si caben, guarda las mediciones
de rendimiento en exclusiva, mira la presión antes y durante, y limpia lo de cada trabajo al terminar, falle o
se cancele. No hay servicio, base de datos ni dependencia nueva: Python 3 y systemd de usuario.

Las cifras que justifican el aforo están en
[../testing/concurrencia-de-pruebas.md](../testing/concurrencia-de-pruebas.md).

## Uso

```bash
python3 scripts/lab/lab.py npx vitest run packages/protocol/schema.test.ts   # deduce la clase
python3 scripts/lab/lab.py --clase pesada npx vitest run apps/arena-engine/tests
python3 scripts/lab/lab.py --clase exclusiva node --import tsx apps/arena-engine/scripts/engine-bench.ts
python3 scripts/lab/lab.py --estado      # qué corre, qué espera y por qué
python3 scripts/lab/lab.py --resumen     # esperas, duraciones y memoria de lo ya ejecutado
```

Devuelve el código de la orden; `124` si agota su tiempo; `75` si no hubo turno o se cortó por presión. Un 75
no dice nada del código: se repite más tarde.

## Clases

| Clase | Qué va aquí | Puntos | Hilos internos | Tope de memoria |
|---|---|---|---|---|
| `ligera` | hasta tres ficheros de prueba puros | 1 | 1 | 2 GB |
| `media` | tipos, ficheros con PostgreSQL embebido, guiones de mutación | 2 | 1 | 2,5 GB |
| `pesada` | carpetas enteras, compilaciones, navegador | 3 | 2 | 2,5 GB |
| `exclusiva` | mediciones de rendimiento | sola | 2 | 2,5 GB |

El aforo es de dos trabajos y 5 puntos: una pesada con una media o una ligera, o dos menores cualesquiera. Además
entra **un solo trabajo de mucho disco** a la vez (`--disco`; se deduce en `npm ci`, comprobación de tipos, formato de todo
el árbol o copias de trabajo nuevas).

## Cómo decide

1. **Nivel.** Con presión no empieza nada (nivel 0). Tampoco sin una lectura reciente de la guardia, ni con menos de
   2.500 MB libres. Cada tres lecturas buenas sube uno, hasta `LAB_NIVEL_MAX`.
2. **Orden.** Pasa antes el equipo que menos turnos ocupa y menos ha usado en la última media hora. Quien lleva diez
   minutos esperando va delante de todos. Un trabajo que no cabe deja pasar a otros menores durante
   90 segundos (diez minutos si es `exclusiva`, que obliga a vaciar la máquina); después, no.
3. **Presión sostenida.** Se corta el último en entrar (75) y se vuelve a mirar. Con poca memoria o paginación real, en el acto.
4. **Turno abandonado.** Si matan al vigilante, el núcleo suelta su cerrojo; el siguiente que llega para sus procesos, borra su
   temporal y lo anota.

## Aislamiento y limpieza

Cada trabajo corre en su propio *scope* de systemd. El límite y la parada alcanzan a todos sus procesos, también a los que se
separaron con `setsid`, y a ninguno más. Recibe `TMPDIR` propio, que se borra al salir: lo que haya que conservar se
escribe fuera. Los puertos y las bases los elige cada prueba (`startTestDb` coge uno libre y reintenta si se lo quitan).

Las mutaciones que **modifican ficheros** necesitan su propio worktree: dos trabajos en el mismo árbol se contaminan, y eso no
lo arregla ninguna cola.

## Configuración

| Variable | Para qué |
|---|---|
| `LAB_GUARD` | orden que imprime `PRODGUARD_OK` si las máquinas vecinas admiten carga; otra cosa, o silencio, es presión |
| `LAB_CIERRE` | ventana sin trabajos, `HHMM-HHMM` |
| `LAB_NIVEL_MAX` | tope de trabajos a la vez (2); con `1` vuelve el turno único. Con `3` el aforo es de 6 puntos: no se ha demostrado estable |
| `LAB_CLASE`, `LAB_EQUIPO`, `LAB_TMAX`, `LAB_WAIT` | clase, equipo, tiempo máximo (600 s) y espera máxima (1500 s) |
| `LAB_CERROJO_VIEJO` | cerrojo de un turno único anterior: mientras alguien lo use o lo espere, pasa antes |
| `LAB_CEDE` | segundos que cede el paso el primero de la cola si no cabe, y si es `exclusiva` (`90,600`) |
| `LAB_DIR`, `LAB_REGISTRO` | estado de la cola y registro de trabajos |

Sin `LAB_GUARD` sólo se mira la presión de la propia máquina.

## Documentación relacionada

- [testing.md](testing.md), [ci.md](ci.md), [workflow.md](workflow.md).

## Verificación

| Afirmación | Evidencia |
|---|---|
| Aforo, exclusividad, reparto, presión, abandono | `infrastructure/tests/lab.test.ts` |
| Clases, puntos y límites | `CLASES` y `AFORO` en `scripts/lab/lab.py` |
