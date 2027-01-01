# Datos de prueba: qué se puede apartar hoy y qué falta

- **Fecha:** 2027-01-01
- **Commit de referencia:** 9c37f683 (aplicación desplegada: 4f8116e3)
- **Estado:** funciones actuales comprobadas en el código; operación que falta, diseñada sin implementar
- **Alcance:** cuentas, bots, equipos, torneos, batallas, mapas y replays. No se ha ejecutado nada
- **Evidencias:** código citado en cada fila e inventario de producción del 1 de enero
- **Dependencias:** [SEASONS](SEASONS.md)
- **Trabajo pendiente:** el archivado reversible descrito más abajo
- **Criterios de aceptación:** al final del documento

## Respuesta corta

**Hoy no hay ninguna forma de sacar datos de prueba de la clasificación, ni de la lista de torneos, ni del historial de batallas.** Lo que existe sirve para impedir que algo se use, no para apartarlo de la vista.

Sí se puede, desde la web y sin borrar: bloquear cuentas, suspender versiones de bot, retirar mapas y mandar replays a la papelera. Ninguna de esas acciones cambia el ranking.

La clasificación se resuelve con una temporada oficial nueva, no borrando: las 33 filas actuales vienen de pruebas.

## Qué hay hoy

Las rutas cuelgan de `/api/v1`. «Contraseña» significa que se vuelve a pedir la del administrador en el cuerpo (`password`).

### Reversibles

| Elemento | Pantalla y llamada | Qué hace | Qué no hace | Cómo se deshace |
|---|---|---|---|---|
| Cuenta | Administración → Usuarios y seguridad. `PUT /admin/users/{id}/status` con `status: "blocked"`, contraseña y `confirmPhrase: "BLOQUEAR <correo>"` | Cierra sus sesiones y le impide entrar | Sus bots, equipos, torneos y puestos siguen visibles. No admite bloquear al último administrador | La misma llamada con `active` y `DESBLOQUEAR <correo>` |
| Versión de bot | Administración → Moderación. `POST /bots/{id}/versions/{n}/actions/suspend` con `reason`, contraseña y `confirmPhrase: "SUSPENDER <bot> v<n>"` | No puede jugar ni inscribirse en nada nuevo. Vale también para versiones congeladas | No sale de listas ni del ranking | `…/actions/reinstate` con motivo y contraseña: vuelve al estado que tenía |
| Visibilidad de un bot | Mis bots → Visibilidad. `PATCH /bots/{id}` con `visibility: "private"`. **Sólo el dueño** | Lo oculta a los demás en listas y replays | En el ranking conserva el puesto como «Bot privado» | La misma llamada con `public` o `team` |
| Bot entero | Mis bots → Resumen → Retirar. `PATCH /bots/{id}` con `retired: true`. **Sólo el dueño** | Lo pasa a «Retirados» en la lista de su dueño | Sigue en el ranking, en el listado general y se puede elegir para jugar. No queda en la auditoría | `retired: false` |
| Mapa publicado | Administración → Catálogo y mapas. `PUT /maps/{mapa}/versions/{n}/retirement` con `retired: true`, motivo y contraseña | No se ofrece para batallas nuevas | Sigue en la lista, con etiqueta. Los torneos que ya lo usan continúan | La misma llamada con `retired: false` |
| Replay de práctica | Administración → Replays. `DELETE /admin/replays/{batalla}` con contraseña, motivo y `BORRAR REPLAY <8 primeros>` | Va a la papelera; deja de verse | La batalla y sus resultados se quedan | `POST …/restore`, **mientras no se haya purgado** |
| Replay oficial | Antes, `POST …/unprotect` con motivo, contraseña y `DESPROTEGER OFICIAL <8 primeros>`; después, como el anterior | Igual | Igual: no cambia el Elo | Restaurar y volver a proteger |

Código: `apps/api/src/routes/admin-users.ts:72`, `moderation.ts:71,93,143`, `bots.ts:341` y `admin-replays.ts`.

### Sin vuelta atrás

| Elemento | Pantalla y llamada | Condiciones y efecto |
|---|---|---|
| Torneo abierto | Ficha del torneo → Cancelar. `POST /tournaments/{id}/actions/cancel` | Sólo antes de jugarse. Queda cancelado, **pero sigue en la lista**. Un organizador puede con los suyos; el administrador, con todos |
| Versión de bot | Mis bots → Retirar vN. `POST /bots/{id}/versions/{n}/actions/retire` | Sólo el dueño y sólo si está publicada; una congelada por un torneo no se puede |
| Equipo | Equipos → Eliminar. `DELETE /teams/{id}` | Sólo si nunca se inscribió en un torneo. Los bots se conservan, sin equipo |
| Batalla en espera o en juego | Batallas y cola → Cancelar. `POST /admin/battles/{id}/cancel` | Queda como fallida y sigue en el historial |
| Trabajo atascado | Batallas y cola → Descartar. `POST /admin/jobs/{id}/discard` | Cierra el trabajo; la batalla fallida se queda |
| Enlace de activación | Usuarios → Cuentas pendientes. `DELETE /admin/pending-accounts/{id}/link` | Anula el enlace; la cuenta pendiente sigue en la lista |

### Qué falta por elemento

| Elemento | Sacarlo del ranking | Sacarlo de listas y búsquedas | Impedir que se use |
|---|---|---|---|
| Cuenta | — | No | Sí, bloquear |
| Bot | **No** | En parte, en privado; el personal lo ve siempre | Sí, suspendiendo cada versión |
| Equipo que compitió | — | **No** | No |
| Torneo | **No** | **No** | Sí, cancelar si no ha empezado |
| Batalla | **No** | **No** | No procede |
| Mapa | — | No, sólo una etiqueta | Sí, retirar |
| Replay | — | Sí, papelera | — |

### Lo que no hay que usar

- **El reinicio previo a la V1** (Administración → Mantenimiento): borra todo lo competitivo, no distingue pruebas y no se deshace. Hoy además se niega, porque hay replays guardados (`apps/api/src/services/v1-reset.ts`).
- **La anulación de una batalla**: existe en el código, pero ninguna pantalla ni llamada la usa, y no tiene vuelta atrás (`apps/tournament-worker/src/standings.ts:293`).
- **SQL directo**: borrar un torneo se llevaría sus inscripciones y enfrentamientos y dejaría sus batallas sueltas; borrar una batalla quitaría su historial de Elo sin corregir la puntuación.

## Qué se puede hacer ya en producción

Nada de esto borra datos. Cada paso necesita el visto bueno del propietario.

| Paso | Elementos | Efecto | Cómo se deshace |
|---|---|---|---|
| 1. Comprobar que el propietario entra con su cuenta de administrador | 1 cuenta | Evita quedarse sin administrador | — |
| 2. Bloquear las cuentas de prueba que siguen activas (se hace en último lugar) | Las que queden activas | No pueden entrar | Desbloquear |
| 3. Retirar los mapas de prueba publicados | 4 versiones publicadas de 3 mapas, a confirmar al hacerlo | No se ofrecen para jugar | Devolver |
| 4. Suspender las versiones de los bots de prueba | Las jugables de los 36 bots de prueba | No se pueden elegir | Reactivar |
| 5. Decidir sobre los tres torneos abiertos sin inscritos | Son del propietario | Cancelarlos no se deshace | — |
| 6. Replays de práctica de las pruebas | Los que no estén ya en la papelera | Dejan de verse | Restaurar antes de la purga |

- El paso 4 aporta poco: esos bots ya son privados y casi nadie puede elegirlos. Son muchas acciones a mano, una por versión.
- El bloqueo de cuentas va al final, porque los pasos 3, 4 y 6 exigen un administrador.
- **Después de todo esto, el ranking, la lista de torneos y la de batallas quedarán igual que ahora.**

## La operación que falta: archivar

Dos piezas, cada una con su función:

- **Temporada de pruebas:** saca del ranking. Está en [SEASONS](SEASONS.md). Basta para limpiar la clasificación sin recalcular nada.
- **Archivar:** saca de listas, búsquedas y estadísticas. Es lo que sigue.

### Qué significa archivar

- Lo archivado **no se borra** ni cambia de contenido.
- Desaparece de las listas, los buscadores, los selectores y los recuentos normales. El administrador puede verlo con «Mostrar archivados».
- No se puede usar para jugar ni inscribirse.
- El enlace directo sigue funcionando para quien ya podía verlo, con un aviso. Así no se rompe el historial de los demás.
- **No cambia el Elo ni la clasificación.** Si el torneo está en una temporada oficial, la pantalla lo avisa.

### Datos

- Columnas `archived_at` y `archive_batch_id` en cuentas, bots, equipos, torneos, batallas y mapas.
- Tabla `archive_batches`: quién, cuándo, categoría (prueba, obsoleto u otro), motivo y cuándo se deshizo.
- Las marcas apuntan al lote. Deshacer un lote devuelve exactamente lo que archivó ese lote, no lo que ya estaba archivado.

### API

| Operación | Qué hace |
|---|---|
| `POST /admin/archive` con `mode: "dry_run"` | Recibe los elementos elegidos, calcula lo relacionado y devuelve la lista exacta, los avisos y un código de confirmación que caduca |
| `POST /admin/archive` con `mode: "run"` | Archiva esa lista exacta. Pide código, contraseña y motivo |
| `GET /admin/archive/batches` y `/{id}/items` | Lotes y su contenido |
| `POST /admin/archive/batches/{id}/restore` | Deshace el lote, con contraseña |

Todo es sólo para administradores y queda en la auditoría. Es el mismo esquema de simular y confirmar que ya usa la limpieza de replays (`apps/api/src/replay-cleanup.ts`).

### Relaciones

| Se archiva | Se propone también | Nunca se arrastra |
|---|---|---|
| Cuenta | Sus bots, equipos sin otros miembros reales, torneos y mapas | Lo de otras personas |
| Bot | Sus prácticas en las que no juegue nadie más | Batallas con bots de otros: se avisa |
| Torneo | Sus batallas | Sus bots y equipos |
| Equipo | Nada | Sus bots |
| Mapa | Nada | Batallas y torneos que lo usan |

### Cuándo se niega

- Torneo abierto o en juego, o batalla en espera o en curso.
- Bot inscrito en un torneo que sigue vivo.
- La cuenta propia o la del último administrador.
- Algo cambió desde la simulación: hay que repetirla.

### Pantalla

**Administración → Archivo.** Buscar y marcar elementos, ver la simulación por tipo con sus avisos, confirmar, y una lista de lotes con «Deshacer». En las listas normales, el administrador tiene «Mostrar archivados».

### Fases

| Fase | Contenido | Tamaño | Versión |
|---|---|---|---|
| 1 | Torneos, batallas y bots | L | V1.1 |
| 2 | Cuentas, equipos y mapas; cierra TD-090 | M | V1.1 |
| 3 | Borrado de lo que nunca se usó: borradores de bot y de mapa y cuentas pendientes (TD-042) | M | V1.1 |

Una purga definitiva de lo archivado no entra en este diseño. Si se pide, necesita su propio inventario, copia y autorización.

## Criterios de aceptación

1. Tras archivar las pruebas, un visitante y un usuario normal no ven ninguna en bots, equipos, torneos, batallas, mapas ni buscadores.
2. Ninguna fila de Elo, historial o clasificación cambia: se compara antes y después.
3. Deshacer el lote devuelve las mismas listas, en el mismo orden.
4. Un moderador y un organizador reciben un rechazo de la API, no sólo de la web.
5. Una batalla compartida con el bot de otra persona no se archiva sin aviso.
6. La auditoría dice quién archivó, qué, cuándo y por qué.
7. Una copia hecha con elementos archivados se restaura con ellos archivados.

## Qué se ha hecho ya

El 1 de enero de 2027, desde la web y sin borrar nada (los bots los retiró su propia cuenta de pruebas, porque sólo puede hacerlo el dueño). Todo se puede deshacer.

- Retiradas las cuatro versiones publicadas de los tres mapas de prueba.
- Retirados los diez bots de prueba que seguían activos. Los otros veinte ya lo estaban.
- A la papelera, los nueve replays de práctica hechos sólo con bots de prueba.

Los diez replays oficiales de prueba se conservan: son la prueba de resultados que siguen en la clasificación.

Las tres cuentas de prueba de noviembre están bloqueadas, sin borrar sus datos.
