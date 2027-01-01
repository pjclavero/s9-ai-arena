# Hoja de ruta visual: bots, escenario y visor

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683`. La aplicación desplegada es `4f8116e3`; lo posterior es documentación.
- **Estado:** auditoría terminada. Las mejoras que propone no están implementadas.
- **Alcance:** lo que se ve en el directo, en los replays y en la emisión. La emisión en sí está en [STREAMING-ROADMAP.md](STREAMING-ROADMAP.md).
- **Evidencias:** código en el commit de referencia, los [PR #253](https://github.com/pjclavero/s9-ai-arena/pull/253), [#286](https://github.com/pjclavero/s9-ai-arena/pull/286) y [#302](https://github.com/pjclavero/s9-ai-arena/pull/302), y fotogramas de una grabación real del 2026-12-31. No se ha ejecutado ni medido nada nuevo.
- **Dependencias:** una decisión del propietario sobre qué puede saberse de un bot ajeno ([decisión 1](#decisiones-para-el-propietario)).
- **Trabajo pendiente:** el [orden propuesto](#orden-propuesto).
- **Criterios de aceptación:** los de cada fase de ese orden.

## Lo más importante

1. **En la emisión, los bots de los dos equipos salen blancos.** Sólo un aro rojo o un rombo azul los distingue. La web normal sí los colorea. El fallo ya se había anotado en noviembre (#286 y #302), pero se perdió al cerrar esos PR: no figura en la lista de defectos.
2. **Las tres siluetas de chasis existen, pero el público nunca las ve.** Todos los bots se dibujan como el modelo medio. Es consecuencia de una decisión tomada: el equipamiento de un bot es privado.
3. **Varias ayudas visuales están programadas y nunca se activan en público**, porque dependen de datos que no se publican: chispas de impacto, torreta bloqueada y movilidad dañada.
4. **Buena parte del PR #253 ya no puede aplicarse tal como está.** Proponía dibujar el arma, el blindaje y los sensores de cada bot en el directo, y esos datos son ahora privados.

## Estado real de cada punto

«Público» significa directo, emisión y replay. Las rutas del visor cuelgan de `apps/web/src/viewer/`.

### Bots

| Punto | Estado | Qué ocurre hoy | Dónde |
|---|---|---|---|
| Representación de los bots | Implementada, desplegada y vista funcionando | Casco, torreta y cañón dibujados por código, sin imágenes externas, con nombre, barra de vida y marca de equipo | `PhaserViewer.ts`, `atlas-geometry.ts` |
| Chasis diferenciados | Implementados y probados, **sin efecto en público** | Hay tres siluetas (ligera, media y pesada). El dato del chasis es privado y, al faltar, se dibuja siempre la media | `art-direction.ts:41-99`, `PhaserViewer.ts:956-966`, `packages/projection/policy.ts:118`; pruebas `viewer-r34.test.ts` y `viewer-r16.test.ts` |
| Armas visibles | No existen | Un solo cañón genérico; sólo cambiaría de largo según el chasis | `PhaserViewer.ts:966` |
| Blindajes visibles | A medias | La rotura del blindaje de cada lado es pública, pero sólo sale como icono en el panel, no sobre el bot | `HudOverlay.tsx`, `policy.ts:102` |
| Colores de equipo | En la web, correctos. **En la emisión, rotos** | El color se aplica con un tinte que sólo funciona con aceleración gráfica (WebGL); la emisión no la tiene | [detalle](#por-qué-salen-blancos) |
| Personalización | No existe | El dueño no puede elegir color, dibujo ni emblema. Se buscó `skin`, `livery` y campos de apariencia en la API y la web | — |

### Combate

| Punto | Estado | Qué ocurre hoy | Dónde |
|---|---|---|---|
| Efectos de disparo | Implementados, básicos | Fogonazo sin orientar y un único dibujo de proyectil para todas las municiones | `effects.ts`, `ballistics.ts` |
| Impactos | Implementados, **sin efecto en público** | Las chispas esperan los avisos «daño hecho» y «daño recibido», que son privados | `effects.ts:160-161`; lista pública en `packages/projection/project-frame.ts:218-232` |
| Explosiones | Implementadas y vistas | Destello, humo y mancha en el suelo. Las manchas no caducan (máximo declarado, 128) y oscurecen el mapa en batallas largas | `effects.ts:122` |
| Daños visibles | A medias | Hay humo por debajo del 60 % de vida. Torreta bloqueada y movilidad dañada no se ven en público. Un comentario promete oscurecer el casco dañado, pero no está hecho | `damage-visuals.ts:83-95`, `PhaserViewer.ts:905` |
| Destrucciones | De los bots, sí. **De las cajas, no** | Un bot destruido se atenúa y lleva un aspa. Una caja destruida sigue dibujada: el fondo se pinta una vez y no se rehace | `PhaserViewer.ts:643-645`; el motor lo avisa en `apps/arena-engine/src/sim/battle.ts:885-891` |

### Escenario

| Punto | Estado | Qué ocurre hoy | Dónde |
|---|---|---|---|
| Iluminación | No existe | Sin luces ni sombras | — |
| Mapas | Implementados, sobrios | Suelo liso, muros y cajas. Sin texturas de terreno | `PhaserViewer.ts:645` |
| Banderas y objetivos | Implementados y probados | Banderas, bases y zonas con su estado. Desde #404 la bandera no queda en manos de un bot destruido. El juggernaut no se señala sobre el bot, sólo en un texto | `objectives-overlay.ts`, `hud-model.ts:182` |
| Minas | Correcto por diseño | Sólo se ven al explotar: su posición es secreta | `policy.ts:170,217` |
| Sonido | No existe | Se buscó `AudioContext`, `.mp3` y `.ogg` en la web | — |

### Información para el espectador

| Punto | Estado | Qué ocurre hoy | Dónde |
|---|---|---|---|
| Interfaz | Implementada y desplegada | Marcador, reloj, paneles de equipo, registro de bajas, minimapa y capas | `HudOverlay.tsx`, `MinimapPanel.tsx` |
| Información de combate | A medias | Falta el tiempo restante (sólo sale el transcurrido), un aviso fijo de prórroga y las reapariciones que quedan | `hud-model.ts` |
| Nombres de los equipos | Defecto menor | El marcador y el cartel final dicen «blue» y «red». La traducción existe (`sideText`) y se usa sólo en parte de la página | `hud-model.ts:290`, `art-direction.ts:137` |
| Cartel final | **Defecto** | Salen dos a la vez. Si la batalla se detiene por el límite técnico, uno dice «Detenida por límite técnico» y el otro «Empate», contra el [ADR-022](../adr/ADR-022-motor-0-4-0-reglas-ctf-prorroga.md) | `PhaserViewer.ts:729-747`, `hud-model.ts:290`; `technical-limit-ui.test.ts` no lo cubre |
| Estadísticas en directo | A medias, en parte por diseño | Puntos, bots vivos, vida aproximada, banderas, zonas y bajas. Daño y precisión no salen en directo porque son privados | `hud-model.ts`, `packages/projection/policy.ts` |
| Cámaras | Implementadas y probadas | Global, por equipo, por bot (teclas 1-8) y manual, con zoom y movimiento suave | `camera.ts`, `camera-interaction.ts` |
| Repeticiones | Implementadas y desplegadas | De 0,5× a 8×, con saltos y enlace a un instante. No hay repetición de jugadas dentro del directo | `replay-player.ts`, `apps/web/src/pages/ReplayPage.tsx` |

## Por qué salen blancos

Las piezas del bot se dibujan en blanco y se colorean con la función de tinte de Phaser. En la versión instalada, la 4.2.1, esa función está marcada como exclusiva de WebGL, y el dibujo sin aceleración no la usa en ningún punto: se ha comprobado en su código fuente.

La emisión funciona sin aceleración a propósito (`--disable-gpu`, `apps/streamer/src/ffmpeg.ts:39`), porque activarla dejaba la imagen en blanco (#256). El mismo fallo alcanza a banderas, proyectiles, chispas y humo, y a cualquier espectador cuyo navegador no tenga WebGL.

**Arreglo propuesto:** generar el dibujo de cada pieza ya coloreado, una vez por equipo. No exige tarjeta gráfica, no cambia la resolución y sirve para todos los navegadores.

## Qué se aprovecha del PR #253

Contiene un plan de once fases, un inventario de 31 piezas, una matriz, tres decisiones de diseño y una prueba. No dibuja nada. Su base es del 2026-11-09, anterior a la decisión que hizo privado el equipamiento ([ADR-000](../adr/ADR-000-decisiones-fundacionales.md), 2026-11-12).

| Parte | Veredicto |
|---|---|
| Componer el bot por piezas, con capas, orden de dibujo y una pieza de reserva | **Aprovechable** |
| Puntos de montaje y su sistema de coordenadas (ADR-VIS-003) | **Aprovechable** |
| Formato de los dibujos (ADR-VIS-001) | **Aprovechable**, añadiendo que debe funcionar sin WebGL |
| Inventario y matriz de piezas | **Aprovechable**, tras actualizarlos al catálogo vigente |
| Trabajo en PR pequeños con puertas de control | **Aprovechable** |
| Prueba `visual-contract.test.ts` | **Hay que rehacerla**: lee el catálogo de noviembre |
| Dibujar arma, blindaje, sensores o chasis reales en el directo, la emisión y el replay público | **Incompatible**: reabriría datos que hoy son privados |
| Varias fugas que señalaba y preguntas que abría | **Ya resueltas** por la proyección pública (`packages/projection`) |

**Dónde sí caben las piezas reales:** en la ficha y el editor de equipamiento del propio dueño, y en las vistas del personal.

## Orden propuesto

### Fase 1 · Que se vea bien lo que ya hay (V1.1, tamaño mediano)

1. Colores de equipo también sin WebGL.
2. Nombres humanos en la cinta de la emisión, y «rojo» y «azul» en todos los textos.
3. Un solo cartel final, con el motivo correcto.
4. Cajas destruidas que desaparecen.
5. Marcador y cinta que no tapen bots ni registro de bajas.
6. Corregir la guía de usuario.

**Se acepta cuando** una prueba sin WebGL compara el color de cada bot en la emisión y en la web, y cada defecto tiene una prueba que falla sin el arreglo.

### Fase 2 · Contar mejor el combate con datos públicos (V1.5, mediano)

Chispas al bajar la vida visible, rotura de blindaje en el lado correcto del bot, fogonazo orientado, marca del juggernaut, tiempo restante, aviso de prórroga, reapariciones y manchas que se desvanecen.

**Se acepta cuando** ningún efecto usa un dato privado, y la prueba de la proyección lo vigila.

### Fase 3 · Identidad de cada bot (V1.5, mediano o grande)

Depende de la decisión 1. Incluye la personalización: color secundario, emblema o dibujo elegidos por el dueño.

### Fase 4 · Piezas dibujadas en la ficha y el editor (V1.5, grande)

Catálogo visual, puntos de montaje y composición del PR #253, para el dueño.

### Fase 5 · Ambiente (V1.5 o posterior, grande)

Texturas de terreno, sombras sencillas y sonido, este último apagado hasta que el espectador lo active. Los efectos que exigen WebGL (brillos y desenfoques) no llegarían a la emisión, así que no se recomiendan. Cargar imágenes desde servidores ajenos tampoco aporta nada mientras los dibujos se generen por código.

## Decisiones para el propietario

| # | Pregunta | Recomendación | Alternativa |
|---|---|---|---|
| 1 | ¿Qué silueta ve el público? | Que cada dueño elija una silueta **decorativa**, sin relación con el equipo real. Da variedad y no revela nada | Publicar la clase de chasis (ligera, media o pesada). Es más informativa; el tamaño ya puede deducirse de los choques, pero el rival la sabría desde el principio |
| 2 | ¿Cerrar el PR #253? | Mantenerlo abierto hasta empezar la fase 4 y abrir entonces uno nuevo desde `main` | Cerrarlo ya, conservando la rama |

## Documentación que no coincidía con el código

Encontradas en la auditoría. **Los documentos se corrigieron el 1 de enero de 2027**, salvo lo que se diga aquí; la tabla queda como registro.

| Documento | Dice | Realidad |
|---|---|---|
| [Guía del visor](../user/viewer.md), líneas 26-30 | Se ven los vehículos con su chasis, y paneles con los módulos | Ambos datos son privados y no se muestran |
| [Replays](../technical/replays.md), línea 128 | La nómina pública lleva el chasis | No lo lleva |
| [Emisión](../operations/streaming.md), #256-webgl | Sin WebGL «la emisión se ve igual» | Los bots salen blancos |
| [Funciones pendientes](../roadmap/pending-features.md) | Los efectos (R16.2) están hechos | Las chispas de impacto no salen nunca en público |
