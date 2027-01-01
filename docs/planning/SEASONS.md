# Temporadas: cómo están hoy y cómo gestionarlas desde la web

- **Fecha:** 2027-01-01
- **Commit de referencia:** 9c37f683 (aplicación desplegada: 4f8116e3)
- **Estado:** diseñado, sin implementar. La parte del cálculo existe; la gestión, no
- **Alcance:** crear, activar, cerrar y consultar temporadas, separar pruebas de competición y reconstruir clasificaciones. No cambia cómo se puntúa
- **Evidencias:** el código citado en cada apartado y el inventario de producción del 1 de enero
- **Dependencias:** [TEST-DATA-ARCHIVE](TEST-DATA-ARCHIVE.md) (archivado) y el [registro de deuda](../roadmap/technical-debt.md)
- **Trabajo pendiente:** las cuatro fases del final
- **Criterios de aceptación:** los de cada fase

## La propuesta en breve

Toda la clasificación que hay en producción sale de pruebas: 33 filas, ninguna de una competición real. Por eso no hace falta borrar ni recalcular nada:

1. la temporada actual se marca como **temporada de pruebas** y se cierra;
2. se abre la primera **temporada oficial**, que empieza vacía y con todos los bots a 1000;
3. lo anterior se puede seguir consultando, fuera del ranking oficial.

El cálculo ya admite varias temporadas. Falta una tabla que las describa, una pantalla y que los torneos elijan temporada.

## Cómo funciona hoy

| Pieza | Qué hace | Dónde |
|---|---|---|
| Temporada activa | Un valor fijo en el código, `season-1`. Aunque se llame `ACTIVE_SEASON_ID`, **no es una variable de entorno** | `apps/tournament-worker/src/season.ts:24` |
| Torneos | Cada uno guarda su temporada en `season_id`. Al crearlo no se puede elegir: la pone la base de datos por defecto | `apps/api/src/db/migrations.ts:543`, `apps/api/src/routes/tournaments.ts:254` |
| Elo | Una fila por bot, temporada y modo. Un bot sin fila empieza en 1000 | `apps/tournament-worker/src/ratings.ts:119`, tabla `ratings` |
| Historial de Elo | Cada cambio queda apuntado con su temporada, el valor anterior y el posterior | tabla `rating_events` |
| Clasificación | Se recalcula al acabar cada batalla oficial, por temporada y modo | `apps/tournament-worker/src/standings.ts:203` |
| Consulta | `GET /standings?mode=…&seasonId=…` ya admite cualquier temporada | `apps/api/src/routes/standings.ts:20` |
| Web | El ranking sólo pide la activa. La ficha del bot sí deja elegir temporada | `apps/web/src/pages/RankingPage.tsx:40`, `BotRatingSection.tsx` |

Consecuencias que condicionan el diseño:

- **Abrir una temporada exige hoy desplegar.** Hay que cambiar el valor fijo y, en una migración, el valor por defecto de la columna. Una prueba comprueba que coinciden.
- **La temporada no tiene datos propios:** ni nombre, ni fechas, ni si está cerrada, ni si es de pruebas. Pedir una que no existe devuelve una lista vacía, no un error.
- **Manda la temporada del torneo, no la fecha.** Si la temporada cambia con un torneo a medias, sus batallas siguen puntuando en la antigua.
- **Mover un torneo ya jugado descuadra.** La tabla de victorias lo seguiría a la temporada nueva, pero el Elo se quedaría en la vieja. Por eso el diseño no lo permite.
- **No se puede recalcular el Elo.** La tabla sí se rehace sola; el Elo, sólo batalla a batalla.
- **La caché del ranking dura hasta 60 segundos** y el proceso que calcula no puede vaciar la de la API.

## Diseño

### Reglas

1. Hay **una sola temporada oficial activa**. Es la que enseña el ranking.
2. Puede haber además temporadas de pruebas abiertas. Nunca salen en el ranking oficial.
3. Un torneo pertenece a una temporada desde que se crea. Se puede cambiar **mientras no haya jugado ninguna batalla**.
4. Una temporada cerrada no admite torneos ni cambios de Elo. No se cierra con torneos abiertos o en juego.
5. Ninguna operación borra Elo, resultados ni temporadas.
6. La fórmula del Elo, el factor K y los puntos no cambian.

### Datos

Tabla nueva `seasons`:

| Campo | Para qué |
|---|---|
| `id` | El mismo texto que ya usan las demás tablas; la primera fila es `season-1` |
| `name` | Nombre visible |
| `kind` | `official` o `test` |
| `state` | `draft`, `active` o `closed` |
| `starts_at`, `closed_at` | Fechas reales de apertura y cierre |
| `elo_policy`, `elo_from_season` | Empezar en 1000 o partir de otra temporada |
| `rules_summary` | Copia de las reglas de puntuación vigentes al abrirla: K, valor inicial, puntos y desempates |
| `created_by`, `closed_by`, `close_reason` | Quién y por qué |

- Un índice único impide dos oficiales activas a la vez, también si dos peticiones llegan juntas.
- `tournaments.season_id` pasa a apuntar a esta tabla. Se conserva la columna y deja de usarse su valor por defecto.
- `resolveSeasonId` lee la temporada activa de la base de datos, en la API y en el proceso que calcula.
- El proceso que calcula necesita permiso de lectura sobre `seasons`; la API, de lectura y escritura. Van en la lista de permisos por servicio (`apps/api/src/db/service-roles.ts`).

### API

| Operación | Rol | Qué hace |
|---|---|---|
| `GET /seasons` | Visitante | Lista las oficiales; las de pruebas, sólo para el personal |
| `GET /standings?seasonId=…` | Visitante | Como hoy, pero responde 404 si la temporada no existe |
| `POST /admin/seasons` | Administrador | Crea un borrador |
| `PATCH /admin/seasons/{id}` | Administrador | Cambia nombre y fechas; el tipo y la política de Elo, sólo en borrador |
| `POST /admin/seasons/{id}/preview` | Administrador | Dice qué pasaría al activar o cerrar, sin hacerlo |
| `POST /admin/seasons/{id}/activate` | Administrador | Activa. Si hay otra oficial activa, la cierra en la misma operación |
| `POST /admin/seasons/{id}/close` | Administrador | Cierra |
| `PUT /tournaments/{id}/season` | Organizador | Cambia de temporada un torneo sin batallas |
| `POST /admin/seasons/{id}/rebuild` | Administrador | Compara o aplica un recálculo (fase 3) |

Activar, cerrar y aplicar un recálculo piden contraseña y una frase escrita, como el resto de acciones delicadas, y quedan en la auditoría. Basta un administrador.

`createTournament` admite `seasonId`; si falta, usa la oficial activa. Sólo un organizador elige una de pruebas.

### Pantallas

- **Administración → Temporadas** (nueva): lista con tipo, estado, fechas, torneos y batallas. Botones para crear, activar y cerrar, con una vista previa antes de confirmar: torneos que lo impiden, filas de la clasificación que quedan fijas y qué verá el público.
- **Ranking:** selector de temporada. Por defecto, la oficial activa. Las cerradas llevan la etiqueta «Cerrada» y su fecha.
- **Crear un torneo:** campo «Temporada», con las de pruebas marcadas.
- **Ficha del torneo y del bot:** nombre de la temporada en vez del identificador.

Estados que deben verse bien: temporada sin batallas («Todavía no se ha jugado»), sin ninguna activa, error de carga y pantalla de móvil.

### Conservar o reiniciar el Elo

**Recomendación: reiniciar.** Es lo que hace el cálculo actual, no necesita cambios y, tras las pruebas, no hay Elo que merezca conservarse.

Conservarlo más adelante exige guardar el valor de partida de cada bot en la temporada nueva. Hoy no bastaría con copiar el número: el historial reconstruye el Elo empezando siempre en 1000 (`apps/tournament-worker/src/ratings.ts:258`) y dejaría de cuadrar. Necesita decisión del propietario y va en la última fase.

### Reconstruir una clasificación

Siempre en dos pasos:

1. **Comparar.** Se recalcula aparte, a partir de las batallas guardadas en su orden original, y se enseña fila a fila lo que cambiaría. No escribe nada.
2. **Aplicar.** Sólo si la comparación sigue siendo válida, con contraseña, frase, motivo y copia de seguridad reciente. Se guarda la versión anterior para poder volver.

Lo ejecuta el proceso que calcula, no la API, y una temporada a la vez. Dos obstáculos que hay que resolver antes de programarlo:

- ese proceso hoy no tiene permiso para corregir el historial de Elo, sólo para añadir;
- si dos batallas acabaron casi a la vez, el orden de aplicación influye en el Elo. Hay que usar el orden del historial, no la hora de la batalla.

### Reglamento histórico

Cada torneo y cada batalla guardan ya una copia de sus reglas que no cambia. Falta la parte de la temporada: K, valor inicial, puntos y desempates están en el código. El campo `rules_summary` los deja fijados al abrirla, de modo que una temporada vieja siga explicando cómo se puntuó.

## Qué pasa con lo que ya existe

| Dato | Qué se hace |
|---|---|
| `season-1` | Se registra como «Pruebas de la V1», de tipo pruebas |
| Torneos terminados y cancelados | Se quedan en ella |
| Tres torneos abiertos del propietario, sin inscritos ni batallas | El propietario decide: pasarlos a la oficial o cancelarlos. Mientras sigan abiertos en ella, no se puede cerrar |
| Elo e historial | No se tocan |
| Ranking público | Pasa a la temporada oficial, vacía hasta la primera batalla de torneo |

La migración registra `season-1` como activa y oficial, para que nada cambie al desplegar. El paso a pruebas lo da el administrador desde la web, una sola vez: cambiar el tipo de una temporada ya usada sólo se permite en la dirección de oficial a pruebas, con vista previa.

## Fases

| Fase | Contenido | Tamaño | Versión | Se acepta cuando |
|---|---|---|---|---|
| 1 | Tabla, lectura desde la base de datos, API de gestión y pantalla de administración | L | V1.1 | Se abre una temporada desde la web sin desplegar; dos activaciones simultáneas dejan una sola activa; al desplegar, el ranking es idéntico al de antes |
| 2 | Selector en el ranking y temporada al crear un torneo | M | V1.1 | Un torneo de pruebas jugado entero no cambia ni una fila del ranking oficial; la temporada cerrada se consulta igual que quedó |
| 3 | Comparar y aplicar un recálculo | L | Comparar, V1.1; aplicar, V1.4 | Una temporada sana da cero diferencias; una alterada a propósito en laboratorio se detecta y se corrige; volver atrás la deja como estaba |
| 4 | Conservar el Elo entre temporadas | M | V1.4, si se decide | El primer valor de la nueva es el último de la anterior y el historial cuadra |

Pruebas comunes: permisos en la API con un organizador y un usuario rechazados, cierre con un torneo en juego, batalla que termina mientras se intenta cerrar y copia y restauración con la tabla nueva.

## Riesgos

- **Una batalla que acaba durante el cierre.** El cierre bloquea la temporada y comprueba los torneos en la misma operación; si hay alguno vivo, no cierra.
- **Vuelta atrás del despliegue.** La versión anterior sólo conoce `season-1`. Antes de abrir otra temporada se puede volver sin más; después, los torneos nuevos puntuarían bien, pero el ranking enseñaría la antigua. Hay que decirlo en el plan de despliegue.
- **Batallas de captura de bandera o de control de zona:** no hay torneos de esos modos, así que su ranking seguirá vacío.

## Decisiones que necesita el propietario

1. ¿Se marca `season-1` como temporada de pruebas? Recomendado: sí.
2. ¿Qué se hace con los tres torneos abiertos?
3. ¿Se reinicia el Elo en la primera oficial? Recomendado: sí.
4. Nombre y fecha de inicio de la primera temporada oficial.

## Preguntas a producción

- ¿Existe alguna fila con una temporada distinta de `season-1` en torneos, Elo, historial o clasificación? El inventario sólo enseña esa.
- ¿Hay alguna batalla con la marca de anulada? Debería ser cero.
