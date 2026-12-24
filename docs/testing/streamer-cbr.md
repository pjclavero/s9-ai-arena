# STREAMER · CBR real con x264 (2026-12-07)

## Síntoma
En la primera emisión 4v4 real a 1080p30, YouTube avisó de lo siguiente: «La tasa de bits actual de la emisión (366,49 Kbps) es inferior al valor mínimo recomendado. Te recomendamos que utilices una tasa de 6800 Kbps».

## Diagnóstico (sólo lectura, en producción)
- **Argumentos efectivos:** `libx264 -preset veryfast -tune zerolatency -b:v 4500k -maxrate 4500k -bufsize 9000k -g 60`, con AAC a 128k y salida FLV hacia el relé RTMPS.
- **Salida real de la VM** (RRD del hipervisor, medias de 1 min):
  - durante la batalla, 1,3-1,5 Mbit/s;
  - durante la pantalla final, casi estática, unos 430 kbit/s, que es cuando YouTube midió los 366.
- **La subida no tuvo problemas:**
  - 30 fps;
  - 7 fotogramas perdidos de 27 620;
  - 0 reinicios y 0 reconexiones del relé;
  - 0 pings perdidos.
- **Causa:** `-maxrate` es sólo un techo. Sin `-minrate` ni `nal-hrd=cbr`, x264 gasta únicamente lo que pide la escena.

## Corrección
- En modo `rtmps` con x264, la tasa pasa a ser CBR real:
  - `-minrate` = `-maxrate` = `-b:v`;
  - `-x264-params nal-hrd=cbr`;
  - `-bufsize` sin cambios (2 × `-b:v`).
- **Configuración:**
  - el bitrate se sigue eligiendo en Administración → Streaming (de 1000 a 12000 kbit/s);
  - `STREAM_RATE_CONTROL=capped` restaura el comportamiento anterior al recrear el contenedor (no es un cambio en caliente); un valor no reconocido deja `cbr` y se avisa en el log. `/status` muestra `rateControl`.
- **Lo que no cambia:** el modo `record` (MP4) y NVENC.

## Validación en la imagen de producción (2026-12-23, ffmpeg 6.1.1)

La CI ejecuta `apps/streamer/src/cbr-selftest.ts` **dentro de la imagen del streamer** recién construida (Alpine, ffmpeg 6.1.1), con los límites de CPU, memoria, procesos y `/dev/shm` del compose y sin red. Captura en tiempo real una página a 1080p30 en Xvfb + Chromium que se mueve a pantalla completa y luego se queda quieta. Los argumentos son los de `buildFfmpegArgs`; sólo se añaden la duración y las estadísticas, y el fd 3 es un fichero en vez del relé.

Resultado a 6800 kbit/s (commit `2ae312b7`, job `build-images (streamer)`):

| Caso | Vídeo por segundo | Fotogramas (perdidos + repetidos) | CPU de ffmpeg | Memoria de ffmpeg |
|---|---|---|---|---|
| CBR, en movimiento | media 6873, mínimo 6604 kbit/s | 1200 en 40 s (0 + 0), los dos tramos | 0,83 | 118 MiB |
| CBR, quieta | **6801 kbit/s en cada segundo** | (incluidos arriba) | (incluida) | (incluida) |
| Control `capped`, en movimiento | de 6920 a 6981 kbit/s | 600 en 20 s (0 + 0) | 0,83 | 111 MiB |
| Control `capped`, quieta | de 31 a 39 kbit/s | (incluidos arriba) | (incluida) | (incluida) |
| `record` (MP4), quieta | de 30 a 37 kbit/s: sin relleno, como antes | 360 en 12 s (0 + 0) | 0,52 | 109 MiB |

- **Cambio de escena:** al pasar de movimiento a quieto la tasa baja dos segundos (5537 y 5032 kbit/s) y se recupera. Son 3032 kbit de déficit, por debajo del búfer de 13 600.
- **Criterio (corregido el 2026-12-24):** la prueba exige el tramo quieto a 6800 ±3 % en cada segundo, la media en movimiento a 6800 ±5 % y que en ningún intervalo falten más kbit de los que caben en el búfer (13 600). Los excesos anteriores no compensan una caída posterior. Antes exigía además que ningún segundo en movimiento bajara del 90 %, y eso falló una vez sin defecto: un segundo a 6061 kbit/s con una media de 6801 y 1790 kbit de déficit (run 51469649921). Con búfer, la tasa de un segundo suelto oscila.
- **Qué deja de detectar:** los baches, aislados o repetidos, cuyo déficit neto en cualquier intervalo quepa en el búfer y que no muevan la media más del 5 %; por ejemplo, un segundo a 2100 kbit/s o tres seguidos a 5400. En el cambio de escena, el déficit pasa de bruto (sólo se sumaban las caídas) a neto dentro de cada intervalo. A cambio, ahora se mira toda la captura y no sólo los seis segundos del cambio.
- **Qué no cubre:** NVENC, que exige GPU (sus argumentos son idénticos a los de antes, `CBR_ARGS_NVENC`); la contrapresión del relé y la ingesta real de YouTube; y 720p o 60 fps. La CPU y la memoria son sólo las de ffmpeg, en un runner de GitHub: no incluyen Chromium ni miden la máquina de producción.

## Mediciones previas (ffmpeg real, entrada sintética de 1080p30 durante 15 s, 6800k)

Medido con el ffmpeg 7.1.5 del equipo de desarrollo (Debian). La prueba automatizada `CBR_REAL_ESTATICA` pasa además en la CI con ffmpeg 8.0.1 (el del runner de Ubuntu).

| Escena | Variante | Vídeo por segundo (media / mín. / máx.) | CPU | RSS |
|---|---|---|---|---|
| estática | techo (antes) | 51 / 48 / 54 kbit/s | 7,3 s | 195 MiB |
| estática | CBR, búfer 2 s | 6802 / 6802 / 6802 kbit/s | 7,6 s | 197 MiB |
| estática | CBR, búfer 1 s | 6802 / 6802 / 6802 kbit/s | 7,2 s | 197 MiB |
| en movimiento (`testsrc2`) | techo | 6950 / 6634 / 7213 kbit/s | 11,7 s | 193 MiB |
| en movimiento | CBR, búfer 1 s | 6936 / 6642 / 7198 kbit/s | 11,3 s | 195 MiB |

- **Conclusiones:**
  - el relleno lleva la escena estática exactamente a la tasa configurada;
  - la CPU y la memoria no cambian de forma medible;
  - el búfer de 2 s (el actual) se mantiene porque da el mismo resultado.
- **Red:** el coste es el ancho de banda. La subida pasa a ser siempre la tasa configurada más el audio y la sobrecarga RTMP/TLS, unos 7,1 Mbit/s a 6800k.
- **Subida desde la VM de producción**, medida con bajo impacto y velocidad limitada, sin saturar:
  - envíos de 15-20 s a un servicio público de prueba de velocidad, limitados a 4 y a 8 Mbit/s: ambos sostuvieron el límite (8,2 Mbit/s de media en el segundo);
  - no se midió el máximo;
  - la conexión TCP con la ingesta de YouTube tarda 162 ms.

## Pruebas automatizadas
- **En la imagen:** `apps/streamer/src/cbr-selftest.ts` (arriba). Bloquea el semáforo de la CI.
- **El criterio:** `apps/streamer/src/cbr-criteria.test.ts` lo prueba con la serie que falló y con caídas sostenidas, compensadas, leves, en el cambio de escena y sin relleno.

Fichero `apps/streamer/src/cbr.test.ts`:
- **`CBR_ARGS_*`:** argumentos en cada combinación (rtmps o record, x264 o nvenc, cbr o capped), con el bitrate tomado de la sesión (6800 ⇒ `6800k`, búfer `13600k`).
- **`CBR_CONFIG_ENV`:** lectura de `STREAM_RATE_CONTROL`.
- **`CBR_REAL_ESTATICA`:** ffmpeg real con los mismos argumentos de `buildFfmpegArgs`. Sólo se sustituyen la captura (por una escena estática) y el fd 3 (por un fichero FLV).
  - Exige 6800 ±3 % en cada segundo.
  - Su control `capped` exige quedar por debajo del 20 %, así que la prueba puede ponerse en rojo.
  - En la CI es obligatoria porque `CI=true` (no se salta aunque falte ffmpeg); los jobs que la ejecutan instalan ffmpeg y ffprobe.

## Pendiente (fuera de este cambio)
- En `main`, la imagen se publica en el mismo paso que se construye y la prueba corre después. Si fallara allí, la etiqueta `sha-…` ya existiría: no desplegar nunca un commit cuya CI no esté en verde.
- La API recomienda 3000-6000 kbit/s para 1080p30 (`bitrateRecommendation`); 6800 produce un aviso de «fuera del rango recomendado» en la administración, no un error. No está comprobado si 4500 en CBR evita el aviso de YouTube.
- `-minrate` probablemente no tiene efecto en el libx264 de ffmpeg (el relleno lo dan `nal-hrd=cbr` y `-b:v` = `-maxrate`); se mantiene por ser la receta habitual e inocua.
