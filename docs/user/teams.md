# Equipos

En **«Equipos»** gestionas tu equipo desde la web: crearlo (pasas a ser capitán), renombrarlo, borrarlo, invitar a otras personas y asignar o quitar bots. Un **equipo** es un grupo permanente de personas y bots; no es lo mismo que el **bando** (rojo o azul) que ocupa un bot en una batalla concreta. Para practicar no necesitas equipo.

Para qué sirve un equipo:

- **Compartir bots** con tus compañeros: los bots del equipo se pueden elegir en las batallas de cualquier miembro (sin llegar a ser públicos).
- **Elegir bots por equipo** al crear una batalla: «Equipo A / Equipo B» en las batallas por equipos, y un filtro por equipo en cada bando de una batalla individual ([Batallas](battles.md)).

La lista pública de equipos **no muestra identificadores de usuarios**.

## Crear un equipo

Escribe el nombre en «nombre del equipo» (hasta 48 caracteres, único) y pulsa **«Crear equipo»**. Aparece una tarjeta con tu equipo y «eres capitán».

## Renombrar y borrar (sólo el capitán)

- **Renombrar**: escribe el nuevo nombre y pulsa «Renombrar».
- **Borrar**: «Borrar equipo» pide confirmación. Los bots del equipo **no se borran**: quedan sin equipo.

## Invitar a alguien (sólo el capitán)

Nadie entra en un equipo sin aceptar.

1. En «Invitar a alguien», escribe el correo de la persona y pulsa **«Invitar»**.
2. Aparece un **código**, y sólo esa vez. Dáselo por un medio que sólo lea esa persona: no se envía ningún correo, y nadie ha comprobado que ese correo sea suyo.
3. La invitación queda en la lista de pendientes. **«Cancelar»** la anula en el acto. Si pierdes el código, cancélala y crea otra.

Caduca a los 14 días, y cada equipo puede tener 20 pendientes. La web no te dice si ese correo tiene cuenta ni si la persona ha rechazado: en los dos casos verás la invitación pendiente.

## Si te invitan

Verás un aviso en cualquier pantalla. Si todavía no tienes cuenta, te aparecerá al registrarte con el correo al que te invitaron. En **«Equipos» → «Te han invitado»**:

- **Aceptar**: escribe el código que te ha dado quien te invita. Los miembros verán tu nombre, y quien te invitó sabrá que ese correo es tuyo.
- **Rechazar**: no hace falta el código. A quien te invitó no se le dice.

## Miembros

- La tarjeta lista a los miembros por su nombre visible, con su papel (capitán o miembro).
- **Quitar** (capitán): junto a su nombre, con confirmación.
- **Hacer capitán** (capitán): cede la capitanía a otro miembro. Tú sigues en el equipo como miembro, y se cancelan las invitaciones pendientes que creaste: el nuevo capitán decide a quién vuelve a invitar.
- **Abandonar equipo** (cualquier miembro). Si eres el capitán, nombra antes a otro; si estás solo, borra el equipo. Un equipo que ya ha jugado algún torneo por equipos **no se puede borrar**: para salir, invita a alguien y cédele la capitanía.

Cuando alguien sale, porque quiere o porque lo quitan:

- Sus bots dejan el equipo y siguen siendo suyos.
- Se cancelan las invitaciones pendientes que creó.
- **Torneos con inscripciones abiertas:** si el equipo está inscrito con algún bot suyo, se retira la inscripción **del equipo entero**. Puedes volver a inscribirlo con otros bots mientras siga abierto.
- **Torneos ya cerrados o en juego:** no cambia nada. Sus bots los terminan con el equipo.
- Las inscripciones individuales de sus bots no se tocan.

## Bots del equipo

- **Añadir**: elige uno de **tus** bots en «— uno de mis bots —» y pulsa «Añadir bot». Cualquier miembro puede añadir sus propios bots.
- **Quitar**: «Quitar del equipo». Puede hacerlo el dueño del bot o el capitán.

## Hacer públicos los bots que administras

En la tarjeta del equipo, **«Hacer públicos los bots que administras»** pone en **Público** los bots del equipo **de los que eres dueño**. Ser capitán no da permiso sobre los bots de otros: sólo cambia la visibilidad su dueño.

1. Pulsa el botón: antes de cambiar nada verás **«Se harán públicos: ✓ …»**, los que **ya son públicos** y los que **no se modificarán porque no eres su dueño**, y «No se modificarán: el código fuente, las versiones ni el equipamiento». La lista la calcula el servidor con la misma regla que aplicará al confirmar.
2. El **código no cambia** por defecto. La casilla aparte **«Hacer también público el código de la versión publicada de esos bots»** lo cambia sólo en la versión publicada más reciente de cada bot tuyo.
3. Pulsa **«Confirmar»** (o «Cancelar»). El resultado dice bot a bot qué cambió y qué no, también cuando sólo se cambian algunos («2 bots pasan a público · 1 sin autorización: no se han tocado»).

Los bots que sí cambian lo hacen todos a la vez; cada cambio queda registrado como si lo hubieras hecho en el bot.

- Tus bots **retirados** salen aparte («No se modificarán porque están retirados») y no cambian: si quieres hacer público uno, reactívalo o cambia su visibilidad en su ficha.
- La confirmación aplica **exactamente la lista que has visto**. Si entre la previsualización y «Confirmar» entra o sale algún bot del equipo, no se cambia nada: se avisa, se muestra la lista nueva y tienes que volver a confirmar.
- El botón dice lo que va a pasar: «hacer públicos N bots», «hacer público el código de N versiones» o ambas cosas.

## Usar el equipo en una batalla

En «Nueva batalla», el tipo **batalla por equipos** te deja elegir dos equipos (hasta 4 bots por bando). En una batalla individual, «Equipo rojo» y «Equipo azul» (opcionales) limitan los bots de cada bando a los de ese equipo.

## Otros equipos

En «Otros equipos» ves sólo el nombre y cuántos miembros y bots tiene cada uno. Un administrador tiene además **«Gestionar»**, con las mismas opciones que el capitán.

## Quién puede hacer qué

| Acción | Quién |
|---|---|
| Crear equipo | Cualquier usuario |
| Renombrar, borrar, invitar, cancelar invitaciones, quitar miembros y nombrar capitán | Sólo el capitán (o un administrador) |
| Aceptar o rechazar una invitación | Sólo la persona invitada |
| Abandonar el equipo | Cualquier miembro menos el capitán |
| Añadir un bot | Su dueño, si es miembro del equipo |
| Quitar un bot | Su dueño o el capitán |
| Hacer públicos los bots del equipo | Cualquier miembro, pero cada bot sólo si es suyo |
| Ver miembros y bots | Los miembros del equipo |
| Ver nombre y recuentos | Todo el mundo, incluso sin cuenta |

## Errores frecuentes

| Situación | Lo que ves |
|---|---|
| Volver a invitar a un correo con una invitación pendiente | «Ese correo ya tiene una invitación pendiente de este equipo» |
| Código que no es el de la invitación | «Ese código no es el de esta invitación» |
| El capitán intenta salir | «El capitán no puede salir de su propio equipo» |
| Borrar un equipo que ha jugado un torneo por equipos | «El equipo está referenciado por una competición y no se puede borrar» |
| Un bot suyo juega con el equipo un torneo antiguo sin terminar | «…que aún no ha terminado»: podrá salir cuando termine |
| Nombre repetido | «Ya existe un equipo con ese nombre» |
| Acción de capitán sin serlo | «Solo el capitán del equipo puede hacer esto» |
| Fallo al cargar | Mensaje de error con «Reintentar» |

Los torneos de formato «Por equipos» se alimentan inscribiendo el equipo completo desde el detalle del torneo ([Torneos](tournaments.md)).

Siguiente: [Batallas](battles.md) · [Torneos](tournaments.md).
