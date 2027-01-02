# Ciclo de vida de los datos

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683` (aplicación desplegada: `4f8116e3`)
- **Estado:** propuesta. **No activa ningún borrado.**
- **Alcance:** todo lo que ocupa espacio y crece: base de datos, replays, vídeos, copias, registros, imágenes y cachés.
- **Evidencias:** código en el commit indicado, e inventarios de producción del 2026-12-31 y del 2027-01-01. Los tamaños son medidos salvo que se diga «estimado».
- **Dependencias:** [copias de seguridad](../operations/backup.md), [contenedores y volúmenes](../operations/docker.md), [deuda técnica](../roadmap/technical-debt.md).
- **Trabajo pendiente:** aprobar los plazos, medir el ritmo real y construir la simulación.
- **Criterios de aceptación:** cada tipo de dato tiene dueño, plazo y límite; cualquier limpieza se simula antes y el propietario la aprueba.

## Resumen

**No hay un problema de espacio.** El disco, de 59 GB, está al 18 % tras retirar imágenes antiguas el 1 de enero. La base de datos ocupa 16 MB y el volumen de replays y vídeos, 68 MB.

El crecimiento que de verdad importa es éste:

1. **Las imágenes de cada despliegue.** Son lo más pesado con diferencia: la última limpieza recuperó 6,35 GB. Nada las limpia solo.
2. **Los vídeos.** No tienen límite activo, la cuota de replays no los cuenta y no entran en la copia.
3. **Los replays.** Tienen cuota y plazos, pero la limpieza automática está apagada y, encendida, puede bloquearse.
4. **Varias tablas de la base de datos** nunca se limpian. Hoy pesan poco, así que basta con vigilarlas.

## Qué hay, qué lo limita y qué crece

### Ficheros de la aplicación

| Dato | Dónde se genera | Qué lo limita o borra hoy | ¿Crece sin fin? |
|---|---|---|---|
| Replays publicados | el servicio de batallas, al terminar cada una | cuota de 20 GiB, reserva libre de 5 GiB y 64 MiB por batalla; al llegar a la cuota se dejan de jugar batallas. Plazos de 30 días (práctica) y 90 (torneo), **sin efecto con la limpieza apagada** | hasta la cuota |
| Replays oficiales | igual | protegidos y sin caducidad, a propósito | hasta la cuota |
| Papelera | al borrar desde la web | 7 días, sólo con la limpieza encendida | sí, mientras esté apagada (cuenta para la cuota) |
| Parciales de batallas interrumpidas | una batalla que se corta | se borran a las 2 horas, siempre | no |
| Cuarentena | la revisión del servicio de replays aparta ficheros incompletos o sin dueño | **nada** (`apps/replay-service/src/janitor.ts:830`) | sí; volumen previsible muy bajo |
| Vídeos grabados | el streamer, en modo «Sólo grabar» | retención de 14 días **apagada**; exige 2 GiB libres para empezar | **sí** |
| Capturas técnicas del vídeo | sólo si se activan | 10 ficheros y 32 MB | no |

El 31 de diciembre había cuatro vídeos, unos 46 MB de los 57 MB del volumen en ese momento.

### Base de datos (16 MB en total)

| Tabla | Filas y tamaño | Qué la hace crecer | Qué la limpia |
|---|---|---|---|
| `bot_versions` y `artifacts` | 122 y 97 filas; 2,0 MB | cada versión guarda su código y su paquete | nada |
| `audit_log` | 1.466 filas; 0,8 MB | acciones y **una fila por cada pasada de limpieza de replays, aunque esté apagada** | nada: un disparador impide borrar y modificar, a propósito |
| `battles`, `participants`, `battle_stats` | 72, 298 y 258 filas; 0,9 MB | cada batalla | sólo se recortan los diagnósticos a los 30 días, con la limpieza encendida |
| `builds` | 105 filas; 0,4 MB | cada validación de un bot | nada |
| `jobs` | 267 filas; 0,2 MB | cada trabajo de la cola | nada |
| `sessions` y `session_refresh_tokens` | 452 y 553 filas; 0,5 MB | cada inicio de sesión y cada renovación | nada, ni caducadas |
| `password_resets` | 7 filas | cada recuperación | nada |
| `replay_artifacts` | 52 filas; 0,1 MB | cada replay; la fila queda después de purgar | nada |
| `replay_cleanup_plans` | 3 filas | cada simulación guarda su lista entera | nada |
| `replay_janitor_state` | 9 filas | **una por cada arranque del servicio** | nada |
| `admin_operations` | 14 filas | copias, ensayos, restauraciones | nada |
| `streaming_sessions` | 13 filas | cada emisión o grabación | nada |
| `streaming_recordings` (048, sin desplegar) | — | cada vídeo MP4; la fila queda al borrarlo | nada |
| `streaming_recordings_turn` (048, sin desplegar) | — | una fila fija: quién está borrando | nada |
| `rating_events` | 48 filas | cada batalla puntuable | nada: es el historial deportivo |
| `security_findings` | 0 filas | nadie escribe en ella (WEB-SIS-25) | no aplica |
| `api_usage` | 60 filas | contadores de uso | se limpia sola al caducar |
| invitaciones de equipo y cuentas pendientes | 1 y 1 | invitaciones y altas | las invitaciones, al caducar; las cuentas pendientes, sólo al activarse |

Para afirmar que nada las limpia se han buscado las órdenes de borrado en los servicios (`apps/*/src`), sin contar tests ni migraciones. El borrado previo a V1 sí vacía varias, pero hoy no se puede usar.

**Ritmo estimado de la auditoría:** la pasada de replays es cada hora, así que añade unas 24 filas al día y unas 8.760 al año, del orden de 5 a 10 MB. Con el intervalo mínimo de 5 minutos serían unas 105.000 filas al año. No es un problema de espacio, sino de ruido.

### Copias, registros, imágenes y cachés

| Dato | Qué lo limita hoy | ¿Crece sin fin? |
|---|---|---|
| Copias de seguridad | 14 diarias, 8 semanales y 12 mensuales | no en número; el tamaño sigue a los datos |
| Ficheros temporales de copia y ensayo | se borran al terminar | no |
| Registros de los contenedores | 3 ficheros de 10 MB por servicio | no: unos 30 MB por servicio |
| Registros del sistema operativo | los propios del sistema; 288 MB medidos | no, pero su tope no está fijado por el proyecto |
| Cola Redis | 256 MB de memoria; 20 KB en disco medidos | no |
| Imágenes de versiones anteriores | **nada** | **sí, en cada despliegue** |
| Copias previas a cada despliegue | nada; unos 3 MB en total | sí, muy despacio |
| Cachés del sistema | nada; 84 MB medidos | poco |
| Métricas de Prometheus | 30 días; perfil no desplegado | no aplica |
| Volúmenes sin uso (mapas, recursos, código de bots, caché de validación) | vacíos | no (TD-035) |

## Política propuesta

Ninguna de estas reglas se activa con este documento.

| Dato | Plazo propuesto | Cómo | Quién decide |
|---|---|---|---|
| Replays de práctica y torneo | 30 y 90 días, los actuales | arreglar antes el bloqueo de la limpieza; después, encender desde la web tras simular | propietario |
| Replays oficiales | para siempre | ninguno | — |
| Papelera | 7 días | la misma limpieza | propietario |
| Cuarentena | aviso a los 30 días; borrado manual | web | propietario |
| Vídeos | sin borrado automático hasta poder protegerlos; aviso al superar 5 GB | web | propietario |
| Resultados, estadísticas y puntuaciones | para siempre | ninguno | — |
| Código y paquetes de bots | para siempre si han competido | ninguno; estudiar los rechazados si llegan a pesar | propietario |
| Auditoría | para siempre | no anotar las pasadas que no hacen nada; no tocar la protección contra borrado | propietario |
| Trabajos terminados | 180 días | tarea interna con simulación | propietario |
| Sesiones y renovaciones caducadas o anuladas | 90 días después de caducar | tarea interna; nunca una sesión vigente, ni su cadena de renovaciones, que sirve para detectar robos | propietario |
| Recuperaciones de contraseña usadas o caducadas | 90 días | tarea interna | propietario |
| Planes de limpieza y estados de arranque | 30 días | tarea interna | sin decisión: son restos técnicos |
| Órdenes de administración | 1 año | tarea interna; conservar la última copia, ensayo y restauración | propietario |
| Copias de seguridad | 14, 8 y 12, las actuales | sin cambios | — |
| Imágenes | la versión actual y la anterior, y las de los bots en uso | receta por consola tras cada despliegue comprobado | operador |
| Copias previas a un despliegue | las dos últimas | la misma receta | operador |

Las imágenes de los bots no se borran nunca por antigüedad: hacen falta para jugar. La limpieza general de Docker que retira «todo lo que no se usa» queda prohibida por ese motivo.

## Orden para aplicarla

1. **Medir.** Publicar en la web el tamaño de la base de datos, los replays, la cuarentena y los vídeos, y anotar el ritmo de un mes.
2. **Simular.** Cada limpieza empieza como informe: cuántas filas o ficheros, cuánto espacio y cuáles.
3. **Aprobar.** El propietario revisa la simulación y elige los plazos.
4. **Copiar y ensayar.** Copia verificada antes de la primera limpieza real.
5. **Activar de una en una,** con tope por pasada y registro de lo borrado.

## Cuándo preocuparse

| Señal | Aviso | Actuar |
|---|---|---|
| Disco ocupado | 70 % | 85 %: limpiar imágenes con la receta |
| Cuota de replays | 80 % (ya existe) | 90 % (ya existe) |
| Base de datos | 1 GB | 5 GB: revisar qué tabla crece |
| Vídeos | 5 GB | 10 GB |

Los umbrales de la base de datos y de los vídeos son una propuesta sin medición de ritmo detrás.

## Preguntas a producción

Medido el 1 de enero de 2027:

- **Replays:** 29 publicados (14 oficiales y 15 de práctica) y 23 en la papelera. Ninguno de práctica supera los 30 días. El volumen ocupa 68 MB, de los que 37 son tres vídeos del propietario.
- **Cuarentena:** existe y no contiene nada apreciable.
- **Auditoría:** 1.466 filas; 676, casi la mitad, son pasadas automáticas de la limpieza de replays.
- **Registros del sistema:** sin tope propio configurado; ocupan 288 MB.

Falta medir el tamaño del repositorio de copias y el espacio libre en su destino.
