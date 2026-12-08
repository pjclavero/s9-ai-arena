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

## Mediciones (ffmpeg real, entrada sintética de 1080p30 durante 15 s, 6800k)

Medido con el ffmpeg 7.1.5 del equipo de desarrollo (Debian). La prueba automatizada `CBR_REAL_ESTATICA` pasó en la CI con ffmpeg 8.0.1 (el del runner de Ubuntu). La imagen de producción (Alpine 3.20) trae ffmpeg 6.1.1 y **no se ha ejecutado** con esa versión: se propone comprobarlo con una codificación corta dentro de la imagen nueva antes de la primera emisión.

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
Fichero: `apps/streamer/src/cbr.test.ts`.
- **`CBR_ARGS_*`:** argumentos en cada combinación (rtmps o record, x264 o nvenc, cbr o capped), con el bitrate tomado de la sesión (6800 ⇒ `6800k`, búfer `13600k`).
- **`CBR_CONFIG_ENV`:** lectura de `STREAM_RATE_CONTROL`.
- **`CBR_REAL_ESTATICA`:** ffmpeg real con los mismos argumentos de `buildFfmpegArgs`. Sólo se sustituyen la captura (por una escena estática) y el fd 3 (por un fichero FLV).
  - Exige 6800 ±3 % en cada segundo.
  - Su control `capped` exige quedar por debajo del 20 %, así que la prueba puede ponerse en rojo.
  - En la CI es obligatoria porque `CI=true` (no se salta aunque falte ffmpeg); los jobs que la ejecutan instalan ffmpeg y ffprobe.

## Pendiente (fuera de este cambio)
- La API recomienda 3000-6000 kbit/s para 1080p30 (`bitrateRecommendation`); 6800 produce un aviso de «fuera del rango recomendado» en la administración, no un error. No está comprobado si 4500 en CBR evita el aviso de YouTube.
- `-minrate` probablemente no tiene efecto en el libx264 de ffmpeg (el relleno lo dan `nal-hrd=cbr` y `-b:v` = `-maxrate`); se mantiene por ser la receta habitual e inocua.
