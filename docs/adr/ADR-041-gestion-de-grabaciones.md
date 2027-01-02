# ADR-041 · Gestión de las grabaciones MP4 desde la web

**Estado:** PROPUESTO · **Ámbito:** `apps/api/src/services/recordings.ts`, `apps/api/src/routes/recordings.ts`, `apps/streamer/src/recordings.ts`, migración 048.

## Contexto

El streamer graba un MP4 por emisión en `video/`, dentro del volumen de replays. La web sólo enseñaba los últimos, y nada si el streamer estaba parado. Para sacar o borrar un vídeo había que entrar al servidor, y la limpieza automática no distinguía los que se querían conservar.

## Decisión

1. **La API lee, el streamer borra.** La API ya tenía montado el volumen de replays en sólo lectura: lista, mide y envía los vídeos sin el streamer. Borrar sigue siendo cosa del streamer, el único que escribe ahí y el único que sabe qué se está grabando. No cambian ni los volúmenes ni los contenedores.
2. **Una fila por vídeo** (`streaming_recordings`): identificador público, estado, duración, tamaño de imagen, sesión y protección. El nombre del fichero nunca llega del cliente. La tabla se pone al día al listar.
3. **Los datos salen de las cabeceras del MP4**, con unas pocas lecturas pequeñas. Sin índice, o con una caja más larga que el fichero, está incompleto. Lo que no se puede leer queda sin valor: la web dice «No se sabe».
4. **La sesión** la dice el streamer. Para las antiguas vale la única sesión que estaba abierta cuando empezó el vídeo; si hubo varias o ninguna, no se sabe. Las batallas son las que se emitieron mientras se grababa, contando el retardo del directo: haber elegido una no basta.
5. **Proteger, borrar y limpiar van por turno.** El turno es una fila con caducidad, no un cerrojo: ni quien lo tiene ni quien lo espera retiene una conexión, así que un streamer colgado no para la API. A los tres segundos, quien espera recibe «hay otra operación en marcha». Simular y limpiar son la misma función con los mismos datos.
   - Antes de cada borrado, el streamer mira dos cosas: que nadie la haya protegido entretanto y que la orden siga en plazo.
   - Para proteger, la API avisa primero al streamer y después comprueba que el vídeo sigue en disco. Sólo entonces lo da por protegido.
   - Si la API se queda sin respuesta a un borrado, el turno sigue ocupado hasta que vence el plazo.
6. **Con un streamer anterior y alguna protegida, no se limpia.** La API comprueba antes que el streamer sabe respetarlas.
7. **Un vídeo sigue «en curso» hasta que ffmpeg termina**, también después de parar: mientras escribe el índice no se puede borrar.
8. **Ver y descargar usan una cookie** httpOnly, limitada a la ruta de ese vídeo y a seis horas. Un `<video>` o un enlace no pueden mandar la cabecera de autorización, y un token en la dirección acabaría en los registros. La sesión y el rol se comprueban en cada petición.

## Alternativas descartadas

- **Que el streamer sirva los vídeos:** sin él no habría descarga, que es justo el caso que fallaba.
- **Montar el volumen con escritura en la API:** la API pública podría borrar replays.
- **ffprobe:** no está en la imagen de la API y habría que añadirlo.
- **Descargar con `fetch` y un Blob:** el vídeo entero pasaría por la memoria del navegador.

## Consecuencias

- Para borrar o limpiar hace falta el streamer en marcha. Para ver, descargar y proteger, no.
- Queda un margen: si el streamer tarda más de tres segundos en borrar un solo fichero y justo entonces se protege ese mismo, la API puede darlo por protegido cuando ya se está borrando.
- Las protegidas cuentan para el tamaño máximo de la limpieza: si ocupan más que el límite, se borra todo lo demás que se pueda borrar.
- Las protecciones van en la copia de la base de datos; los vídeos, no.
- El vídeo es H.264: un navegador que no lo admita no lo reproduce, pero sí lo descarga.
