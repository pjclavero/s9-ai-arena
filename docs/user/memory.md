# Memoria de los bots

Un bot puede guardar datos al acabar una batalla y usarlos en la siguiente. En **«Memoria»** ves qué han guardado los tuyos, pruebas caminos distintos sin perder lo anterior y borras lo que no quieras. Para que tu bot la use, hay que [programarlo](bots/memoria.md).

## Cuándo funciona

Está apagada mientras alguien no la encienda:

- en las **prácticas**, un administrador;
- en un **torneo**, quien lo organiza, desde la ficha del torneo → **«Memoria de los bots»**. Se puede cambiar hasta que se cierren las inscripciones.

En una práctica sólo recuerdan los bots de quien la crea. Lo aprendido en prácticas nunca llega a un torneo por sí solo, ni al revés.

En un torneo con memoria, los juegos de un mismo enfrentamiento se juegan **uno detrás de otro**: el segundo empieza con lo aprendido en el primero. Si uno falla o se cancela, los demás siguen sin lo que habría enseñado. Sin memoria pueden jugarse a la vez.

Dos enfrentamientos distintos sí pueden jugarse a la vez. Si en los dos tu bot (o tu equipo) escribe el mismo dato, por ejemplo `tactica_favorita`, sólo queda uno de los dos valores, y puede no ser el de la batalla que se jugó más tarde. Los contadores no tienen ese problema: se suman los de las dos.

## Quién la ve

Sólo su dueño. La memoria que un equipo guarda en un torneo la ven sus miembros actuales y la gestiona su capitán. Ni el rival, ni el organizador, ni un administrador ven los datos, y no aparecen en la batalla ni en su replay.

Si el equipo se borra, lo guardado no se pierde: tus ramas siguen siendo tuyas y lo del torneo queda en la cuenta del capitán.

## Qué puedes hacer

Cada memoria es una lista de **instantáneas**, una por batalla en la que se guardó algo. La primera es la que se usa.

| Acción | Qué pasa |
|---|---|
| **Descargar** | Te llevas un fichero `.json` con los datos y las condiciones en que se aprendieron |
| **Probar en una rama** | Crea una copia aparte para tus prácticas. La original no cambia |
| **Usar esta rama en mis próximas prácticas** | Tus prácticas parten de esa rama y guardan en ella. Las que ya están en la cola no cambian |
| **Comparar** | Dice qué claves cambian entre dos instantáneas y si se guardaron en las mismas condiciones |
| **Proteger** | No se puede borrar hasta que le quites la protección |
| **Borrar** | Es definitivo. Las copias que hiciste se quedan |

Para **volver atrás**, busca la instantánea buena, pulsa «Probar en una rama» y marca la rama para tus prácticas.

### Ejemplo: dos caminos desde la misma memoria

1. Descarga la memoria que te gusta.
2. Impórtala dos veces, como «M-A» y «M-B».
3. Marca M-A, juega unas prácticas; marca M-B, juega otras.
4. Compara M-A con M-B. La memoria de partida sigue igual.

Que dos pruebas se hagan en las mismas condiciones las hace comparables, pero no garantiza el mismo resultado.

## Importar

Elige el fichero, el bot y la versión (o el equipo), y dónde va:

- **una rama nueva**, para practicar;
- **un torneo**, si su organizador lo permite, las inscripciones siguen abiertas y esa versión o ese equipo ya está inscrito. La memoria de un equipo la importa su capitán.

Un fichero dañado o cambiado a mano se rechaza entero.

## Espacio

Cada cuenta tiene un espacio, y cada memoria un número máximo de instantáneas. Cuando se llena, la batalla se juega igual pero lo nuevo no se guarda, y el **registro** lo dice. **Nunca se borra nada solo.**

Cuentan los datos, los cambios que aportó cada batalla y las líneas que tus bots escriben en el registro. Esas líneas las borras con **«Borrar las líneas de mis bots»**; se conserva qué pasó en cada batalla. Puedes tener hasta 50 ramas.

No se puede borrar una instantánea protegida, una memoria que usa una batalla pendiente, ni la memoria con la que se está jugando un torneo.

## Si eres administrador

Abajo, en «Memoria», eliges si se aprende en las prácticas, los topes y el espacio de cada cuenta. Bajar el espacio no borra nada: quien se pase no podrá guardar más hasta hacer sitio. El máximo es 32 MB por cuenta.

## Relacionado

- [Programar la memoria de un bot](bots/memoria.md)
- [Torneos](tournaments.md)
