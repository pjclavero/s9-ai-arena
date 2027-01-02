# Torneos

Un torneo enfrenta a los bots inscritos según un **formato** (liga, eliminatoria, suizo…). Sus batallas son **oficiales**: son las únicas que cambian el [ranking](rankings.md). Crear un torneo y cerrar sus inscripciones exige el rol **organizador**; cualquier jugador puede inscribir sus bots con una versión publicada.

## Cómo funciona

1. Un **organizador** crea el torneo con su formato y su modo. Nace con las **inscripciones abiertas**.
2. El dueño de cada bot lo **inscribe** con una de sus versiones publicadas y elegibles (con su equipamiento).
3. Para **cerrar las inscripciones** hacen falta **al menos 2 inscritos** (2 equipos, en un torneo por equipos); con menos, la web responde «Un torneo necesita al menos 2 inscritos para cerrar inscripciones» (o, en uno por equipos, que necesita al menos 2 equipos con bots) y no cierra. Al cerrarlas, las versiones inscritas quedan **congeladas** y las semillas, fijadas; la plataforma genera el calendario y **juega las batallas sola**.
4. Cada batalla terminada actualiza el rating de sus bots. Al acabar el último enfrentamiento, el torneo termina.

Estados de un torneo: borrador, inscripciones abiertas, inscripciones cerradas, en juego, terminado o cancelado. Cancelar un torneo **no borra lo ya jugado**: sus batallas oficiales terminadas siguen contando en el [ranking](rankings.md), salvo las que se hayan anulado. Un torneo en borrador no cuenta nada, e inscribirse no te hace aparecer en el ranking hasta que disputes un enfrentamiento.

## Ver torneos

«Torneos» lista todos los torneos con su nombre, formato, modo y estado, en palabras («Eliminación directa», «Deathmatch por equipos», «inscripciones abiertas»). Pulsa el nombre para abrir el detalle. El listado y el detalle se pueden ver **sin cuenta** (sólo lectura); para inscribirte o crear torneos hay que iniciar sesión. Los torneos **por invitación** también aparecen, marcados «por invitación»: cualquiera puede ver su ficha, sus participantes, sus resultados y sus directos públicos; sólo la inscripción necesita invitación ([más abajo](#torneos-por-invitación)).

## Formatos

| Formato | Cómo se juega |
|---|---|
| Liga | Todos contra todos. |
| Todos contra todos (liguilla) | Todos contra todos. |
| Eliminación directa | Cuadro: quien pierde, sale. |
| Doble eliminación | Cuadro con repesca: hay que perder dos veces. |
| Sistema suizo | Rondas en las que se empareja a bots con resultados parecidos. |
| Por equipos | Clasificación por equipos. |

Un enfrentamiento puede tener varias batallas. En el modo por equipos, los bots juegan en el bando de su equipo.

## Crear un torneo (organizadores)

En «Crear torneo»:

| Campo | Opciones |
|---|---|
| **Nombre** | Hasta 64 caracteres. |
| **Formato** | Los de la tabla de arriba. |
| **Modo** | En V1 los torneos se juegan en **Deathmatch** y **Deathmatch por equipos** (2 vs 2, 3 vs 3 y 4 vs 4). *Captura la bandera* y *Control de zona* **no se pueden usar en torneos** en esta versión: el formulario no los ofrece y la API rechaza crear un torneo con ellos (error `tournament_mode_not_allowed`, 400). Siguen disponibles en batallas sueltas ([Modos de juego](game-modes.md)). |
| **Ruleset** | Las reglas del torneo; déjalo en `mvp-default` salvo que sepas lo que haces. |
| **Tamaño** | Sólo en torneos **Por equipos** de **Deathmatch por equipos**: 2 vs 2, 3 vs 3 o 4 vs 4. Fija cuántos bots inscribe cada equipo. Es obligatorio: un torneo por equipos sin tamaño no se puede crear (error `rules_required`, 400). |
| **Inscripción** | **Abierta** (cualquiera con cuenta inscribe desde la ficha; es lo de siempre) o **Por invitación** (sólo con el enlace que generes en la ficha). El torneo se ve igual en el listado en los dos casos. Se puede cambiar en la ficha mientras el torneo esté en borrador o con inscripciones abiertas. |
| **Retransmisión pública** | Si se marca, las batallas del torneo se pueden ver y emitir en público con los datos de competición de cada bot, también de los privados o de equipo. No cambia la visibilidad de ningún bot ni de su código. **No se puede cambiar después** ([Visibilidad](visibility.md)). |
| **Para qué es** | **Oficial**, **Amistoso** o **De prueba**. Los dos últimos se juegan igual, pero no cambian el rating ni la clasificación. No se puede cambiar después. |
| **Temporada** | La oficial abierta, o una de pruebas. Sólo se puede elegir si hay más de una. Se cambia en la ficha mientras el torneo no haya jugado ninguna batalla. |
| **Conjunto de mapas** | Opcional. Marca los mapas publicados en los que se jugará; las partidas se reparten entre ellos. Sin marcar ninguno se juega en `mvp-arena-01`. |
| **Presupuesto por bot** | Opcional. Entre 200 y 5000 créditos. Vacío: el torneo nace sin presupuesto propio; si un administrador ha cambiado alguna vez el de la plataforma, se guarda el vigente. La ficha del torneo dice cuál tiene. |
| **Masa máxima por bot** | Opcional. Entre 500 y 10.000 kg, con la munición. Vacío: sin límite. |
| **Créditos y masa máximos por equipo** | Opcionales, sólo en torneos **Por equipos**. Suman los titulares, repartidos como cada equipo quiera; los suplentes no cuentan hasta que entran. Entre 200 y 20.000 créditos, y entre 500 y 40.000 kg. |
| **Partidas por enfrentamiento** | Opcional. De 1 a 10 (un administrador puede cambiar el máximo); los bandos se alternan en cada partida. Vacío: 1. |
| **Participantes previstos** | Sólo para calcular el tamaño del torneo ([más abajo](#cuántas-batallas-tendrá)). No se guarda ni limita las inscripciones. |
| **Cierre de inscripciones previsto** | Opcional. La fecha que verán los jugadores en la ficha. Es **informativa**: las inscripciones **no se cierran solas**, hay que pulsar «Cerrar inscripciones». |

El formulario se muestra a todos, pero sin el rol verás «Requiere rol organizer» al pulsar. El conjunto de mapas, el presupuesto, los límites, las partidas y el cierre previsto se ven después en la ficha del torneo y no se pueden cambiar. La plataforma guarda una **copia inmutable de las reglas** del torneo al crearlo: aunque un conjunto de reglas cambie después, el torneo conserva las suyas.

### Cuántas batallas tendrá

El formulario calcula el **total de batallas** con el formato, las partidas y los participantes previstos, y una **duración estimada**. La duración es orientativa: sale de unas pocas batallas medidas en el servidor, que juega una cada vez.

Cada torneo tiene un **máximo de batallas** (150, salvo que un administrador lo cambie). Con ese máximo caben:

| Partidas por enfrentamiento | Todos contra todos o por equipos | Liga | Eliminación directa | Doble eliminación | Suizo |
|---|---|---|---|---|---|
| 1 | 17 | 12 | 151 | 75 | 51 |
| 10 | 6 | 4 | 16 | 8 | 8 |

- Si pides más partidas de las permitidas, o tantas que no cabría ni un torneo de 2, no se crea.
- Cuando no cabe nadie más, el torneo está **completo**: la siguiente inscripción se rechaza y quienes ya estaban siguen.
- La ficha dice cuántas batallas salen con lo inscrito y cuál es el límite del torneo. Es el que había al crearlo: cambiar el ajuste después no le afecta.

## Inscribir un bot

En el detalle del torneo, **«Inscribir bot»** → elige uno de tus bots → elige la **versión** (se propone la más reciente que se puede inscribir) → **«Inscribir»**. Se inscribe una **versión publicada o congelada («Frozen / Inmutable») y elegible**, junto con su equipamiento, y ambos quedan fijados para el torneo. Puedes inscribir bots **privados, de equipo o públicos**: inscribirlo no cambia su visibilidad ni la de su código. Si el torneo tiene retransmisión pública y el bot no es público, la web te avisa: «Este bot es privado. Durante las batallas públicas se mostrarán únicamente sus datos de competición; su código seguirá privado.»

| Mensaje | Causa |
|---|---|
| «X inscrito (vN)» | Correcto. |
| «Ese bot no tiene ninguna versión publicada o congelada que sea elegible» | Publica primero una versión ([Bots](bots.md)). |
| «X inscrito (vN) · Frozen / Inmutable» | Correcto: la versión ya compitió en otro torneo y se inscribe tal cual. |
| «El bot ya está inscrito en este torneo» | Ya inscrito. |
| «Las inscripciones no están abiertas» | Torneo cerrado. |
| «El torneo está completo…» | Con un inscrito más pasaría de su [máximo de batallas](#cuántas-batallas-tendrá). |
| La versión «no es elegible» | Su equipamiento ya no cumple la validación: crea una versión nueva ([Bots](bots.md#publicar)). |

## Inscribir un equipo (torneos por equipos)

En un torneo **Por equipos** con tamaño (por ejemplo, 4 vs 4) no se inscriben bots sueltos: se inscribe el **equipo completo**. En el detalle del torneo, **«Inscribir equipo»** → elige uno de tus equipos → la web enseña su plantilla con la **versión** de cada bot (puedes cambiarla) → **«Inscribir equipo»**.

- Se inscriben **exactamente** tantos bots como marque el tamaño; si el equipo tiene más, desmarca los que no juegan.
- Cada bot tiene que ser **del equipo**, no estar retirado, y tener una versión **publicada o congelada («Frozen / Inmutable») y elegible**, como en la inscripción individual.
- **Equipos de varios jugadores**: un bot de otro miembro sólo entra si **su dueño lo autoriza** para ese torneo con una versión concreta. El dueño lo hace en el mismo formulario con **«Autorizar a mi equipo (vN)»**; quien inscribe ve «vN · autorizado por su dueño» y no puede elegir otra versión. Tus propios bots quedan autorizados al inscribir. La autorización sólo muestra bot y versión, nunca el código.
- Si un dueño **retira su autorización** («Retirar autorización») con el equipo ya inscrito, el equipo **sale entero** de la inscripción.
- Si falta o sobra un bot, o alguno no tiene versión elegible, el botón queda **deshabilitado** y la web dice por qué.
- Es **todo o nada**: o entra el equipo completo o no entra ningún bot.
- Inscribir el equipo **no cambia** la visibilidad de los bots, la de su código ni su dueño.

| Mensaje | Causa |
|---|---|
| «Equipo X inscrito (N bots)» | Correcto. |
| «Hacen falta exactamente N bots del equipo» | Marca justo N bots. |
| «Falta la autorización de su dueño para este torneo» | Ese bot es de otro jugador del equipo y aún no lo ha autorizado (o autorizó otra versión). |
| «El equipo ya está inscrito en este torneo» | Ya inscrito. |
| «Algún bot no pertenece a este equipo» | El bot salió del equipo mientras elegías. |

Al **cerrar las inscripciones** la plataforma vuelve a comprobarlo todo: si un bot inscrito salió de su equipo, cambió de equipo o se retiró, su dueño retiró la autorización, o su versión dejó de ser elegible (o fue suspendida o retirada), el cierre se rechaza y no se congela nada. Siempre hay salida: el **organizador puede excluir** esas inscripciones en la ficha del torneo (y, si un equipo queda a medias, también el resto de ese equipo; ver [Cerrar inscripciones](#cerrar-inscripciones-organizadores)), y el dueño puede retirarla o inscribir otra versión válida. Los torneos por equipos creados sin tamaño (anteriores a esta función) siguen inscribiéndose bot a bot.

## Torneos por invitación

- **Si te invitan**: abre el enlace que te han pasado. Si no has iniciado sesión, entra o crea una cuenta (con el registro cerrado, pide a un administrador que te la cree: la invitación no crea cuentas); al terminar vuelves a la ficha del torneo con el formulario. El enlace **no te inscribe solo**: elige tu bot (o tu equipo) y pulsa «Inscribir». Se aplican las mismas reglas que en un torneo abierto.
- **Sin enlace** la ficha dice «La inscripción en este torneo es por invitación» y no ofrece inscribirse. Si el enlace ya no vale, verás «Tu enlace de invitación no es válido o ha sido revocado»: pide uno nuevo.
- **Organizadores**: en la ficha, el panel **«Inscripción»** permite cambiar la modalidad, **«Generar enlace»** (con **«Copiar»**) y **«Revocar enlace»**. Por seguridad el enlace sólo se ve justo al generarlo; para copiarlo otra vez, genera uno nuevo (el anterior deja de valer). Revocar invalida el enlace al momento; quien ya se inscribió sigue inscrito.
- Ver las batallas en directo o los replays públicos de un torneo por invitación **no necesita invitación**.
- Si ya estás inscrito y el enlace se revoca (o no lo tienes en esta pestaña), sigues inscrito. Si la versión que inscribiste **deja de ser elegible**, en la ficha verás «Ya tienes bots inscritos…» y el formulario **«Cambiar la versión de tu bot inscrito»**, que sólo lista esos bots: eliges otra versión elegible y pulsas **«Cambiar versión»**. Mientras tu versión siga siendo válida, la ficha sólo te recuerda que tus bots inscritos compiten con ella. Para inscribir **otro** bot necesitas un enlace.
- En los torneos **por equipos** con tamaño (2 vs 2, 3 vs 3, 4 vs 4), abiertos o por invitación, si un bot que inscribiste con tu equipo deja de tener una versión elegible verás también **«Cambiar la versión de tu bot inscrito»**: cambia la versión de ese bot sin volver a inscribir el equipo.
- Comprobar enlaces o inscribirse con un enlace tiene un límite de intentos por minuto; si lo superas, espera un poco y vuelve a intentarlo.

## Simular el torneo (organizadores)

En la ficha del torneo, **«Simular el torneo»** comprueba que el calendario se puede jugar de principio a fin. Usa los bots inscritos, o bots de ejemplo si hay menos de dos. Al terminar enseña cuántos enfrentamientos y batallas saldrían y si se completa. **Los resultados son inventados**: no predicen quién ganará, no crean batallas ni cambian puntuaciones. Lo ven quien creó el torneo y el equipo de moderación.

## Cerrar inscripciones (organizadores)

El botón **«Cerrar inscripciones»** sólo lo ve quien creó el torneo y el equipo de moderación: un organizador no puede cerrar el torneo de otro. Pide confirmación, porque no se puede deshacer. Al cerrar verás «Inscripciones cerradas: versiones congeladas y semillas fijadas. Se publicarán al terminar el torneo.».

La **semilla** de cada batalla se ve en su detalle cuando la batalla termina, no antes. Desde el cierre sí se ve el **compromiso**: una huella de todas las semillas del torneo que permite comprobar al final que nadie las cambió. La prueba completa sale al terminar el torneo.

Si alguna inscripción ya no puede competir, el torneo no se cierra. La ficha las enseña en **«Inscripciones que no compiten»**, con el motivo de cada una: su versión ya no compite, el bot ya no puede jugar con su equipo, o el equipo no tiene los bots que piden las reglas. Esta lista sólo la ve quien puede cerrar el torneo. Para seguir adelante:

1. Pulsa **«Excluir»** junto a la inscripción y confirma. Ese bot no jugará, y la exclusión queda registrada. No se puede excluir una inscripción que sí compite.
2. En un torneo **por equipos**, al excluir a un bot su equipo queda a medias: el resto deja de competir y aparece en la misma lista. Exclúyelos también. Después, el equipo entero puede volver a inscribirse mientras las inscripciones sigan abiertas.
3. Cuando la lista quede vacía, pulsa **«Cerrar inscripciones»**. Siguen haciendo falta al menos 2 inscritos (o 2 equipos).

Un bot privado de otra persona sale como «Bot privado», con el principio del identificador de su inscripción. El detalle de por qué su versión no vale sólo lo ve su dueño.

## Cancelar (organizadores)

- **Al crear**: el botón **«Cancelar»**, junto a «Crear torneo», vacía el formulario y no crea nada.
- **Un torneo ya creado**: quien lo creó (o la moderación y la administración) ve **«Cancelar torneo»** en el detalle mientras las **inscripciones siguen abiertas**. Pide confirmación. Un torneo cancelado no genera calendario, no juega ninguna batalla y no se puede reabrir; **no se borra nada**: inscripciones e historial se conservan.
- Con las inscripciones **cerradas**, **en juego** o **terminado** ya no se puede cancelar, y el detalle dice por qué.
- En un torneo **por equipos** la cancelación también conserva las inscripciones de los equipos y las autorizaciones que dieron los dueños de bots ajenos: quedan como historial, pero ya no se pueden dar ni retirar.

## Seguir el torneo

- **Detalle**: la sección «Batallas» se refresca sola. Tiene el **cuadro** por rondas y el **historial**, con enlaces «Ver en directo» o «Ver replay». Los bots aparecen por su nombre y la versión que juega.
- **«Clasificación por equipos»** (torneos por equipos): puesto, puntos (3 por victoria, 1 por empate), V-D-E, enfrentamientos jugados, descansos, enfrentamientos sin resultado (por un problema técnico o porque se anularon sus batallas) y diferencia de puntuación. Los empates a puntos se resuelven por el enfrentamiento directo, la diferencia y el orden de inscripción. Si varios se han ganado en círculo (A a B, B a C y C a A), el enfrentamiento directo no decide: entre ellos cuentan las victorias menos las derrotas que tengan entre sí y, si siguen igualados, la diferencia y el orden de inscripción. Se actualiza sola, con un retraso de hasta un par de minutos, y se ve sin cuenta.
- **«Ver cuadro»**: por ronda, cada partido con su estado (pendiente, en juego, terminado, falló) y el ganador. Es de sólo lectura.
- **Directo y replay**: los enlaces llevan al [visor](viewer.md) y al [reproductor](replays.md). El directo de un torneo va con un retardo de 30 segundos, salvo las batallas marcadas como visibles (la final).
- **Clasificación**: el [ranking](rankings.md) suma los resultados de todos los torneos oficiales de la temporada en cada modo. La ficha dice en qué temporada cuenta el torneo y de qué campeonato es.

## Cosas a tener en cuenta

- Si una batalla de un torneo falla por un problema técnico y agota sus reintentos, queda como «falló», **no puntúa ni mueve el rating**, y el torneo sigue y termina igualmente. En una eliminatoria avanza el mejor cabeza de serie; si era la final, el torneo termina sin campeón.
- Un administrador puede **anular** el resultado de una batalla oficial: deja de contar en todas partes, pero los enfrentamientos ya emparejados siguen. Si eso pone en duda al campeón de un torneo terminado, la ficha lo enseña como **provisional** hasta que se confirma o se rectifica.
- **Captura la bandera y Control de zona no están soportados en torneos** (no se anuncian como funcionales en V1): crear uno responde 400 `tournament_mode_not_allowed` (también con un preset, reglas personalizadas o un ruleset de esos modos). Los torneos antiguos creados con esos modos siguen visibles y no se modifican, pero **no avanzan**: cerrar sus inscripciones responde 409 `tournament_mode_not_allowed` y no se cierra; si ya estaban cerradas, no se genera calendario (el trabajo pasa a revisión manual). Un torneo así, abierto o cerrado, se puede cancelar.

Siguiente: [Ranking](rankings.md) · [Batallas](battles.md).
