# Hoja de ruta de la emisión

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683`. La aplicación desplegada es `4f8116e3`; lo posterior es documentación.
- **Estado:** auditoría terminada. Streaming V1 está desplegado; Streaming V2 es sólo un diseño.
- **Alcance:** emisión a YouTube, grabación, página de emisión, realización automática, torneos y fotogramas perdidos. El aspecto de los bots está en [VISUAL-ROADMAP.md](VISUAL-ROADMAP.md).
- **Evidencias:** código en el commit de referencia, el [PR #275](https://github.com/pjclavero/s9-ai-arena/pull/275), la [guía de emisión](../operations/streaming.md) y los datos sin procesar de las medidas de cierre de V1. No se ha medido nada nuevo.
- **Dependencias:** una emisión real con la versión actual y una batalla a la vez, que es lo validado.
- **Trabajo pendiente:** el [orden propuesto](#orden-propuesto).
- **Criterios de aceptación:** los de cada paso de ese orden.

## Lo más importante

1. **La emisión funciona**, comprobada en YouTube el 2026-12-07. La corrección del bitrate está desplegada desde el 2026-12-23, pero nadie la ha visto aún en una emisión real.
2. **No hay realización automática.** La cámara muestra siempre el mapa entero. El sistema elige qué batalla sale, no qué mirar dentro de ella.
3. **Los fotogramas perdidos no siguen un goteo.** Con el límite actual llegan en pocas ráfagas de segundos. Todo apunta a paradas breves, no a falta continua de potencia, pero **la causa está sin demostrar**.
4. **El diseño de Streaming V2 (#275) se aprovecha casi entero**, con una lista corta de actualizaciones.

## Estado real de cada punto

| Punto | Estado | Qué ocurre hoy | Dónde |
|---|---|---|---|
| Emisión a YouTube | Verificada en uso real el 2026-12-07 | Navegador sin pantalla, FFmpeg y un relé propio que guarda la clave fuera de los procesos de vídeo | `apps/streamer/src/ffmpeg.ts`, `supervisor.ts`, `rtmp/`; [ADR-023](../adr/ADR-023-streaming-rele-rtmp-y-credenciales-selladas.md) |
| Bitrate constante | Desplegado, sin verificar emitiendo | Falta fijar 6800 kbit/s en Administración → Streaming y mirar el aviso de YouTube | #372; [pruebas](../testing/streamer-cbr.md) |
| Selección de enfrentamientos | Implementada, básica | Sigue una batalla o un torneo. Mantiene la que está en pantalla y después toma la primera en curso | `apps/web/src/broadcast/director.ts` |
| Realización automática | **No existe** | Sin seguimiento de la acción, cortes ni repeticiones. Se buscó en `apps/web/src/broadcast` y `apps/web/src/viewer` | `apps/web/src/pages/BroadcastPage.tsx:388` |
| Cámaras en la emisión | Fija | Las cámaras por bot y por equipo existen en el visor; la emisión no las usa | `BroadcastPage.tsx:388`, `viewer/camera.ts` |
| Seguimiento de bots | Sólo en la web | Lo elige el espectador a mano | `viewer/camera.ts` |
| Transiciones | No existen | Corte seco entre pantallas: espera, directo, entre batallas y final | `BroadcastPage.tsx` |
| Marcadores | Implementados, con defectos | El marcador tapa parte del mapa; dice «blue» y «red»; la cinta inferior muestra códigos internos («v_6 destruido») | `BroadcastPage.tsx:188,531`; STR-6 y EQ5-12 |
| Emisión de un torneo completo | Implementada y probada | En un torneo la señal no se corta entre batallas. Falta anunciar la siguiente batalla. Si hubiera varias a la vez, sólo se vería una | `director.ts`, `delayed-timeline.ts`; EQ5-10 |
| Emisión entre batallas sueltas | Limitada | Cambiar de batalla suelta obliga a parar y volver a empezar | `apps/web/src/pages/StreamingPage.tsx` |
| Retardo contra trampas | Implementado, desplegado | 30 s en torneos, fijo. El resultado puede conocerse antes por otras páginas: es un destripe, no una ventaja para jugar | `packages/game-rules/battle-rules.ts:84-92`, `delayed-timeline.ts` |
| Emitir replays | No existe | La página lo dice: «La repetición de esta batalla no se retransmite» | `BroadcastPage.tsx:299` |
| Sonido | Pista muda | Se envía silencio porque YouTube exige audio | `ffmpeg.ts:109` |
| Detección de imagen congelada | **No existe** | Se detecta una imagen en blanco. Si la página se cuelga, se emite una foto fija sin alerta | `apps/streamer/src/frame-check.ts` |
| Streaming V2 | Sólo diseño | Se buscó `StreamSession`, `BroadcastQueue` y `battle_broadcast_controls` en aplicaciones, paquetes e infraestructura: nada | #275 |

## Fotogramas perdidos

### Cifras medidas

Todas a 1080p y 30 fotogramas por segundo. Son grabaciones, salvo la del 7 de diciembre. Fuente: la [guía de emisión](../operations/streaming.md#medicion-2027-01-01); la primera fila, las [pruebas del emisor](../testing/streamer-cbr.md), y la segunda, las medidas de cierre de V1.

| Fecha | Situación | Perdidos | Qué se observó |
|---|---|---|---|
| 2026-12-07 | Emisión real en YouTube | 7 de 27 620 (0,03 %) | Sin reinicios |
| 2026-12-30 | Grabación, máquina con presión de memoria | 696 (unos 11 %) | 525 ya estaban en la primera lectura |
| 2026-12-31 | 4v4, límite de 3 CPU | 3,8 % en régimen | La cuota frenó el 5,5 % de los periodos |
| 2026-12-31 | 4v4, límite de 4,5 CPU | 1,5 % en régimen | Sin frenado |
| 2027-01-01 | Tres 4v4, límite de 4,5 CPU | 0,86 %, 0,10 % y **1,57 %** del total (85, 10 y 154) | Sin frenado; gasto medio de 2,26 CPU |

Las tres últimas suman 249 de unos 29 300: el 0,85 %. El objetivo es no pasar del 1 % en cada prueba, y una lo incumple.

### Cuándo se pierden

Con los datos sin procesar, tomados cada 5 segundos:

| Prueba del 2027-01-01 | Ráfagas |
|---|---|
| 1 (85) | 34 entre los segundos 148 y 153; 51 entre el 194 y el 209 |
| 2 (10) | 8 entre el 263 y el 268; 2 justo después |
| 3 (154) | 5 entre el 268 y el 273; **132 entre el 273 y el 278**; 17 entre el 298 y el 303 |

En la prueba 3, el intervalo anterior a la gran ráfaga avanzó unos 100 fotogramas en lugar de 150, y el siguiente unos 204. **Interpretación, no medida:** la captura se paró alrededor de segundo y medio o más, y luego recuperó el terreno saltándose fotogramas.

### Qué se sabe y qué no

| Posible causa | Situación |
|---|---|
| Cuota de CPU del contenedor | **Era una causa** con 3 CPU. **Descartada** con 4,5: no hubo frenado |
| Falta de memoria del emisor | Descartada: usa unos 620 MiB de 4 GiB |
| Pausas del hipervisor | Posible. Sólo la ráfaga pequeña de 17 coincide con paginación |
| Picos de CPU de la máquina | Posible en la prueba 3: la presión llegó al 16 % |
| El navegador, la captura o el codificador | **Sin comprobar**: la cifra llega agregada cada 5 segundos y no dice qué parte se paró |

### Qué hacer, sin bajar la calidad ni pedir más máquina

1. **Primero, saber qué se para.** Anotar la hora de cada ráfaga y el último avance de cada etapa: página, captura, codificador y disco. Es barato y no cambia la imagen.
2. **Pintar a 30 en la página de emisión.** Hoy Phaser pinta a 60 aunque se capture a 30: `targetFps` sólo es una preferencia (`PhaserViewer.ts:1206`) y el límite real es otra opción. En la CI ahorra un 21 % de CPU. Hay que comprobar que el movimiento no dé tirones.
3. **Dos hilos en el codificador**, que en la CI ahorran un 17 % de FFmpeg, y un hilo para los filtros.
4. **Empezar a emitir dos minutos antes de la batalla**, como ya recomienda la guía.

Los pasos 2 y 3 dan margen ante los picos. Nada demuestra que eliminen las ráfagas: **son mejoras de eficiencia, no un arreglo confirmado**. La guía cita también bajar a 720p o reducir el bitrate; aquí no se propone.

**Se acepta cuando** tres 4v4 seguidas pierden menos del 1 % cada una y, si queda alguna ráfaga, el registro dice qué etapa se paró.

## Realización automática

No hay diseño previo en el repositorio. La propuesta es de este documento, sólo usa datos públicos y respeta el retardo de 30 segundos:

1. **Plano automático sencillo.** Encuadrar a los bots vivos en lugar de todo el mapa, con movimientos lentos y un mínimo de segundos por plano.
2. **Interés.** Puntuar cada zona por disparos, pérdidas de vida, bots cerca y banderas, y mover el plano a la mayor.
3. **Anticipación.** La emisión va con retardo; la página podría saber segundos antes que llega un derribo y encuadrarlo a tiempo. Sólo valdría si esos datos llegan al emisor y no al público.
4. **Repetición de jugadas.** Volver a pasar un derribo entre batallas, con el replay.

El interruptor «plano fijo» debe seguir existiendo. El plano 1 exige más dibujo por segundo, así que va después de los ahorros de CPU.

## Qué se aprovecha del PR #275

Diseña un «programa» estable: cambiar de batalla, de torneo o de pantalla es cambiar datos, sin reiniciar el navegador ni cortar la señal. Añade cola de emisión, batallas que esperan a estar en antena, intermedios, listas de replays y una web con pestañas. Sus cuatro decisiones de producto las tomó el propietario el 2026-11-12.

| Parte | Veredicto |
|---|---|
| Programa estable, sesión, elementos, cola e intermedios | **Aprovechable tal cual**: resuelve el corte entre batallas sueltas |
| Batalla retenida hasta que la emisión esté lista | **Aprovechable**. Toca la cola de batallas: es la parte más delicada |
| Políticas: torneo en serie y automático; batalla suelta, manual; una retenida nunca arranca sola | **Aprovechable**: decidido. Con una batalla a la vez, la serie ya se cumple de hecho |
| Fuentes para programas de emisión externos (OBS) | **Aprovechable**, para más adelante |
| Errores del director que se callaban (su punto L4) | **Ya resuelto** |
| Línea temporal retrasada | **Falta en el diseño**: es posterior. El programa debe conservarla |
| Emisión de replays | **Hay que adaptarla** al formato S9R/1 y a los datos públicos |
| Pantallas de administración | **Hay que adaptarlas**: la página se rehízo (#250, #305) |
| Migraciones, referencias y un solo administrador | **Hay que actualizarlos**: la última migración es la 038 |

**Conclusión:** mantener #275 como fuente hasta traspasar el diseño, revisado, a `docs/technical/`.

## Orden propuesto

| Paso | Qué | Versión | Tamaño | Se acepta cuando |
|---|---|---|---|---|
| 1 | Emisión real de control: 6800 kbit/s y bitrate constante | V1.1 | Pequeño | YouTube no avisa durante 15 minutos |
| 2 | Defectos visibles: colores, nombres, solapes y cartel final ([fase 1 visual](VISUAL-ROADMAP.md#orden-propuesto)) | V1.1 | Mediano | Pruebas sin WebGL en verde |
| 3 | Registro por etapas, pintar a 30 y dos hilos | V1.1 | Mediano | Criterio de los fotogramas perdidos |
| 4 | Aviso de imagen congelada, reintento tras fallo y mensajes claros (#241, #252) | V1.2 | Mediano | Una página colgada a propósito dispara el aviso |
| 5 | Anuncio de la siguiente batalla, clasificación entre batallas y transición suave | V1.5 | Mediano | Torneo completo emitido sin pantallas engañosas |
| 6 | Streaming V2: programa, cola y retención | V1.6 | Muy grande | Tres batallas sueltas seguidas sin cortar la señal |
| 7 | Emitir replays y listas | V1.6 | Grande | Un torneo terminado se emite en su orden |
| 8 | Realización automática | V1.6 | Grande | El plano no cambia más rápido del mínimo ni usa datos privados |

Un ensayo de varias horas debe preceder al primer torneo largo: lo más largo medido y documentado son minutos, y el diseño V2 mantendría la misma página abierta todo el día.

## Preguntas a producción

El 1 de enero de 2027 había tres grabaciones del propietario (37 MB) y la retención de vídeos estaba apagada. El emisor ha llegado a 1130 MB de memoria, caché incluida. Sin medir: cuánto sube en una emisión de varias horas.

## Documentación

La guía de emisión ya explica que sin WebGL los bots salen sin color. El fallo está en [problemas conocidos](../roadmap/known-issues.md) y en el backlog ([MB-019](backlog/v1-1.md#mb-019)).
