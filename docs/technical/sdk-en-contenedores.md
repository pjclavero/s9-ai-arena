# Probar un SDK nuevo en contenedores

Los bots se ejecutan dentro de dos imágenes, una de Python y otra de Node, que llevan el SDK **ya instalado**. Un cambio en `sdks/` no llega a ningún bot hasta que se publican imágenes nuevas y se fija su digest en `runtimes/DIGESTS.lock`. Publicarlas lo autoriza el propietario del proyecto.

El trabajo de CI [`sdk-containers`](../../.github/workflows/sdk-containers.yml) prueba el SDK **antes** de publicar, con el sandbox real y sin publicar nada. Se lanza con los cambios en `sdks/`, `runtimes/`, `packages/protocol/` o `example-bots/`, o a mano. Informa: no es una comprobación obligatoria para fusionar.

## Cómo funciona

1. Construye las dos imágenes con los mismos Dockerfile y opciones que la publicación.
2. Las sube a un registro que sólo existe en la máquina de CI. Hace falta porque una imagen sólo tiene digest cuando está en un registro, y el sandbox no lanza nada que no vaya por digest.
3. Escribe una lista de digests temporal y se la da al lanzador y al proxy de Docker. `runtimes/DIGESTS.lock` no se toca.
4. Crea la red de los bots sin salida a Internet.
5. Juega las batallas con el mismo ejecutor, proxy y límites que una batalla normal: 0,5 CPU, 256 MiB, 64 procesos, disco de sólo lectura y sin privilegios.

## Qué queda probado

| Prueba | Qué exige |
|---|---|
| `sentinel.py` contra `sentinel.js`, con piezas de ensayo | Cada uno manda más de 50 órdenes de giro y todas se aceptan. La montura gira, el cargador y el depósito bajan. Al volver a simular salen los mismos hashes de estado y, sin las órdenes de un bot, salen otros. |
| Los dos centinelas, dañados y sin verse | Cada uno se para, ordena una reparación, el cañón vuelve a su salud máxima y faltan justo los repuestos que cuesta. |
| Red | Desde la imagen se llega al motor y no a Internet. |
| Bots de antes | Cuatro bots de ejemplo escritos con el SDK anterior juegan batallas clásicas con las imágenes anteriores y con las nuevas, sin mensajes inválidos. |
| Funciones del SDK anterior | Siguen todas. En Python, con los mismos argumentos obligatorios; en JavaScript, con el mismo número de ellos. |
| Subir, validar, publicar y jugar | Las pruebas que ya existían, repetidas con las imágenes nuevas. |
| SDK antiguo | Un bot que usa funciones nuevas sobre la imagen anterior no pasa la validación al subirlo: el motivo nombra la función que falta y la línea. Si llega a una batalla, la pierde por fallo propio y no se repite. |

Las «imágenes anteriores» están fijadas en `tests/sdk-containers/SDK-ANTERIOR.lock`. No cambian al publicar.

## Qué no queda probado

- **Las imágenes publicadas en sí.** Construir dos veces el mismo commit da digests distintos, así que la imagen publicada no es bit a bit la que se probó. Se prueba después de publicar, con el mismo trabajo en modo `fijadas`.
- **Sus vulnerabilidades y la suite de escape del sandbox.** La CI las pasa sobre lo que fija `runtimes/DIGESTS.lock`.
- **El servidor:** su proxy, su red y su carga.
- **Los bots de los usuarios.** Su código no está en el repositorio. Se prueban los bots de ejemplo y que el SDK no ha perdido nada.

## Publicar

Nadie lanza estos pasos sin autorización del propietario.

1. **El hash del SDK de Python.** Si `sdks/python` ha cambiado, la construcción se para hasta que `runtimes/python/sdk-wheel.lock` lleve el hash nuevo, que sale en el propio error. `sdk-containers` tiene que estar en verde.
2. **Publicar** desde la rama: `gh workflow run runtimes-publish.yml --ref <rama>`. Sube las dos imágenes; todavía no las usa nadie.
3. **Fijar** en `runtimes/DIGESTS.lock`, tercera columna, los dos digests que salen en el resumen. En la misma PR.
4. **Probar las publicadas:** `gh workflow run sdk-containers.yml --ref <rama> -f images=fijadas`, y la CI de la PR, que con ese fichero ya usa las nuevas.
5. **Fusionar y desplegar** con la [lista de transición](../operations/upgrades.md#runtime-digest), que admite a la vez el digest anterior y el nuevo.

Los bots ya publicados no se vuelven a validar: su artefacto es su código, y la imagen se elige al lanzarlo. Desde el despliegue juegan con la imagen nueva.

## Volver atrás

- **Antes de desplegar:** revertir el cambio de `runtimes/DIGESTS.lock`. Las imágenes anteriores siguen en el registro; no hay que borrarlas.
- **Después de desplegar:** volver a las imágenes de servicio anteriores. Con la lista de transición puesta, el proxy no se toca ([pasos](../operations/upgrades.md#runtime-digest)).
- **Cuidado:** los bots publicados mientras tanto que usen funciones nuevas dejarán de arrancar y perderán sus batallas por fallo propio. Su dueño sólo verá que «el proceso del bot falló al arrancar»: en una batalla no se guarda el motivo. Antes de volver atrás hay que localizarlos y avisar a sus dueños.

## Un caso que no avisa

Un bot que sólo pone `vehicle_systems = True`, sin usar ninguna función nueva, arranca también sobre la imagen anterior. Ese SDK no conoce la opción y no la envía, así que el bot juega sin ver sus sistemas y nadie le dice por qué.

## Siguiente

- [Tu equipo pieza a pieza](../user/bots/equipo-propio.md)
- [Bots: de subir el código a jugar](bots.md)
