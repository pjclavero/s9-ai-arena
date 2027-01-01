# Elo de bots, versiones y equipos

El **Elo** mide el nivel por los rivales a los que se gana. No son los puntos de la [clasificación](rankings.md): ganar un torneo no suma Elo. Está en «Ranking», enlace **Ver el Elo de bots, versiones y equipos**; hace falta entrar con una cuenta.

Hay tres, y ninguno influye en los otros:

- **Bots.** El de siempre: uno por bot, con todas sus versiones.
- **Versiones.** Cada versión tiene el suyo, contra las versiones rivales. Al publicar una versión nueva, el bot conserva su Elo y la versión empieza el suyo.
- **Equipos.** Cambia una vez por batalla, da igual cuántos bots jueguen. Se conserva aunque cambies de alineación, y cada batalla guarda quién jugó.

## Qué puntúa

Sólo las batallas oficiales de torneo con resultado. No cuentan las prácticas, los amistosos, las pruebas, los descansos ni los fallos técnicos.

Para el Elo de equipo, el torneo tiene que ser por equipos.

Los Elo de versión y de equipo empiezan con las batallas posteriores a su estreno: lo anterior sólo está en el Elo de los bots.

## Cómo leerlo

1. Elige **Bots**, **Versiones** o **Equipos**, la temporada y el modo.
2. Pulsa un nombre para ver su historial: con cuánto empezó la temporada y qué cambió en cada batalla.

Según las reglas de la temporada, alguien puede salir sin puesto:

- **Provisional:** todavía no ha jugado el mínimo de batallas.
- **Inactivo:** lleva demasiado tiempo sin jugar. Su Elo no baja.

Un bot privado que no es tuyo aparece como «Bot privado».

## Para administradores

En **Administración → Perfiles de Elo** decides cómo se calculan el Elo de versión y el de equipo en cada temporada. El de los bots no usa perfiles: empieza en 1000 y usa la K de cada torneo.

1. **Crea un perfil:** Elo inicial, K, modos y tamaños que puntúan. En «Opciones avanzadas» están el mínimo de batallas, la inactividad y con qué Elo se empieza la temporada.
2. **Úsalo en una temporada.** La temporada guarda una copia: si editas el perfil después, no le afecta. Se puede cambiar hasta la primera batalla puntuada.

Sin perfil, una temporada usa las reglas de siempre: 1000 y la K del torneo (24 si no se cambia).

Al empezar temporada hay tres opciones: empezar de cero, seguir con el Elo de otra temporada o conservar una parte. La temporada de la que se hereda tiene que estar **cerrada**. Si es la oficial, abre la nueva, que la cierra, y elige el perfil antes de la primera batalla. Conservar una parte se puede guardar y ver con un ejemplo, pero **no usar**: falta la revisión deportiva.

**Comparar con el recálculo** vuelve a calcular los tres Elo y la clasificación de una temporada y enseña lo que no coincida. Sólo mira, no corrige nada.
