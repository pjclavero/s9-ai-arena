# Replays

Cada batalla terminada deja un **replay** que puedes volver a ver. **«Replays»** los lista y el **reproductor** los reproduce, con velocidades, salto en el tiempo y enlace para compartir un instante.

## Quién puede ver un replay

Puedes ver el replay de una batalla (lista y reproductor) si:

- **uno de tus bots participó** en ella;
- **la creaste tú** con «Nueva batalla», aunque ninguno de sus bots sea tuyo;
- eres **miembro del equipo** de un bot participante y ese bot no es privado (visibilidad «equipo» o «pública»);
- tienes rol de **moderador o administrador** (ven todos los replays);
- tienes rol de **organizador** y la batalla es de un **torneo que creaste tú**: de los torneos de otros organizadores y de las batallas de práctica no ves nada que no veas ya como usuario normal;
- o la plataforma tiene activado el **acceso público a replays** (un ajuste de administración, no una variable de entorno; ver [Administración](administration.md#acceso-público)) y **todos** los bots de la batalla son públicos, o la batalla es de un torneo con **retransmisión pública** ([Visibilidad](visibility.md)). Activarlo no hace públicas las demás batallas en las que participa algún bot privado o de equipo. En un replay público de un bot privado se ven su nombre, su equipo, sus acciones en el campo y sus estadísticas deportivas; nunca su código ni su ficha.

### Qué ves: la proyección de competición

Lo que reproduce el visor (y lo que entrega la descarga pública) es la **proyección de competición**: lo mismo que ve un espectador en directo (posiciones, vida, blindaje roto, proyectiles, marcador, objetivos, eventos públicos y resultado). No incluye la semilla de la batalla, las órdenes de los bots (radio, minas, campo `debug`…), el chasis ni el equipamiento, ni datos internos del almacén. La regla la aplica el servidor y no cambia aunque el acceso público a replays esté activado.

El **fichero completo** del replay (con semilla y órdenes de todos los bots) sólo lo reciben **moderadores y administradores**, y tú si **todos** los bots de la batalla son tuyos. En una batalla contra bots de otras personas recibes la proyección, como el resto: el fichero llevaría también las órdenes y el equipamiento de tus rivales. Un organizador ve los replays de **sus** torneos, también proyectados (nunca el fichero completo); para comprobar una batalla está la verificación en servidor, que no necesita el fichero.

Con el acceso público activado, **Replays** también se ve sin cuenta, con la lista de los replays públicos. Desactivado, no hay enlace ni lista.

**«Comprobar integridad»**, en el reproductor, compara el archivo con la huella que se guardó y vuelve a simular la batalla:

- **Correcto**: el archivo es el original y sale el mismo resultado.
- **Alterado**: está dañado, no es el que se guardó o no reproduce el resultado oficial.
- **No verificable**: no se ha podido comprobar, por ejemplo porque se grabó con otra versión del motor. No significa que esté alterado.

Sólo se comprueba un replay a la vez. Si hay otro en marcha, te lo dice: espera a que termine y vuelve a pulsar.

La **descarga pública** (`/public/replays/<id>/download`, sólo con el acceso público activado) entrega un documento JSON con la proyección de la batalla entera, no el fichero completo.

En cualquier otro caso el replay **no existe para ti**: la lista no lo muestra y el reproductor dice «no existe o no está disponible», exactamente igual que con un identificador inventado. Un enlace a un replay público se abre sin cuenta.

## Lista de replays

**«Replays»** (requiere sesión) muestra sólo los replays que puedes ver. Columnas: batalla, resultado («gana *equipo*» o «empate»), duración, oficial (sí o no), fecha y «Ver replay».

**Buscar y filtrar.** El panel «Filtros» busca en el servidor, no sólo en lo que ves en pantalla:

| Filtro | Qué hace |
|---|---|
| ID de batalla | Un identificador concreto. |
| Desde / Hasta | Un intervalo de fechas. |
| Modo | Uno de los cuatro modos. |
| Resultado | Victoria, derrota, empate o «Abortada o con incidencia» (también las detenidas sin resultado por el límite técnico o por el tope de grabación). Se refiere al bot, equipo o usuario filtrado; sin ellos, a tus bots. |
| Bot, Equipo, Usuario | Por nombre o identificador (hasta 48 caracteres). |

«Quitar filtros» vuelve a la lista completa. Los filtros viajan en la dirección de la página, así que puedes guardarla o compartirla. La lista se pagina; si no hay replays, «No hay replays todavía. Se crean al terminar una batalla.», con enlace a «Batallas». Si la plataforma no responde verás «Servicio no disponible» o «El servidor tarda demasiado» con **«Reintentar»**, nunca una lista vacía engañosa.

## Reproductor

Controles:

- **reproducir / pausa** (al terminar, «Reproducir» vuelve a empezar);
- velocidades de **0,5× a 8×**;
- **línea de tiempo** para saltar a cualquier momento;
- las mismas **cámaras y atajos** que el [visor](viewer.md): «Vista global», una por bando, seguir a un vehículo (teclas 1–8), zoom, minimapa y, si las reglas lo permiten, **niebla de guerra** desde la perspectiva de un bando;
- «← Todos los replays».

Estados: «cargando…» → «inicializando visor…» → «reproduciendo» → «fin del replay». Si el replay no existe o no tienes permiso: «replay no disponible: No existe o no está disponible». Si el servicio falla a mitad: «error al cargar el replay: …» con «Reintentar». El título dice quién juega («Replay: Alfa vs Beta»).

## Compartir

**«Compartir este instante»** copia un enlace al momento actual (`…?t=<tick>`). Quien lo abra empieza en ese punto, **si tiene permiso** para ver ese replay.

## Cuánto se conservan

Los replays de las batallas oficiales de torneo se conservan siempre. Los de las batallas de práctica están pensados como **temporales**: hoy no se borra ninguno, pero la plataforma podrá limpiarlos en el futuro. Si un replay de práctica te importa, míralo pronto.

## Para depurar tu bot

El replay es la mejor forma de ver **qué hizo tu código de verdad**. El reproductor **no muestra las órdenes** de los bots: la antigua capa de depuración del replay (abrir los comandos en el visor) se ha retirado y no se puede activar. Junto con el campo `debug` de tus órdenes (se guarda en el fichero completo del replay, que sólo recibes si todos los bots de la batalla son tuyos: para depurar, enfréntalo a bots tuyos) y el [diagnóstico](statistics.md#diagnóstico-de-tus-bots) de la batalla, es la base para mejorar: [Probar tu bot](bots/probar.md).

Siguiente: [Estadísticas](statistics.md).
