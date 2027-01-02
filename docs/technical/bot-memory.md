# Memoria persistente de los bots

## Resumen

Un bot puede guardar datos al acabar una batalla y recibirlos al empezar la siguiente. Hay memoria **individual** (una por versión del bot) y memoria **de equipo**. Nace **apagada** en las prácticas y en todos los torneos: sin encenderla, nada cambia respecto a la V1. Corresponde a la tarea MB-201.

La memoria son datos JSON. El servidor nunca ejecuta ni deserializa código, y el bot no accede al disco ni a la base de datos.

## Índice

- [Ciclo de una batalla](#ciclo-de-una-batalla)
- [Series](#series)
- [Protocolo](#protocolo)
- [Espacios y aislamiento](#espacios-y-aislamiento)
- [Cómo se funden las aportaciones](#cómo-se-funden-las-aportaciones)
- [Qué no enseña nada](#qué-no-enseña-nada)
- [Política y topes](#política-y-topes)
- [Fichero de intercambio](#fichero-de-intercambio)
- [Gestión y permisos](#gestión-y-permisos)
- [Tablas](#tablas)
- [Límites conocidos](#límites-conocidos)
- [Documentación relacionada](#documentación-relacionada)

## Ciclo de una batalla

1. **Al crear una práctica** se congela qué bots tienen memoria y en qué rama (`memory_battles`). En un torneo se congela al empezar cada batalla, con la política del torneo.
2. **Al empezar**, el servidor fija la instantánea de la que parte cada bot y le entrega una copia. Un reintento de la misma batalla parte de lo mismo.
   Los juegos de una serie se juegan **en orden**: ver [Series](#series).
3. **Durante la batalla** no hay almacenamiento compartido: cada bot trabaja con su copia y habla con su equipo sólo por la radio de siempre.
4. **Al acabar**, las aportaciones se validan y se guardan en la misma transacción que cierra la batalla. Si la batalla no se cierra, no se aprende nada.

Si falla el almacenamiento de la memoria, el resultado deportivo se guarda igual y el registro dice `storage_failed`. Cada espacio y cada línea del registro se guardan por separado: un fallo en lo de un bot no impide aprender a los demás.

Una instantánea dañada (no cuadra con su huella o no se puede leer) no llega a ningún bot ni detiene la batalla: se parte de la anterior sana y queda escrito en el registro del servicio. En la web y en la API responde `409 memory_damaged`, y su dueño puede borrarla.

## Series

Sin memoria, los juegos de una serie pueden correr a la vez, como en la V1. En un torneo con la memoria encendida, un juego no se reserva hasta que los anteriores de su serie han terminado, han fallado del todo o se han cancelado. Como la memoria se funde al cerrar la batalla, cada juego empieza con lo que enseñaron los anteriores.

- La condición (`WAITS_FOR_SERIES_SQL`) está dentro de la reserva de la batalla, así que vale con cualquier número de workers.
- El juego que espera vuelve a la cola y se mira otra vez a los 5 segundos. No gasta intentos ni ocupa el worker.
- Si muere el worker de un juego ya empezado y otro retoma su trabajo, sigue sin esperar a nadie. Si lo rescata el barrido de huérfanas, vuelve a `scheduled` y espera su turno como los demás. En los dos casos parte de la memoria que se le fijó.
- Un juego que falla por un problema técnico se espera mientras se reintenta. Agotados los intentos, queda `failed` y la serie sigue sin lo que habría enseñado.
- Tampoco se espera a uno que ya nadie va a jugar: pendiente, sin trabajo vivo en la cola y sin nadie que lo ejecute.
- Si un administrador repite un juego fallido, lo esperan los que aún no hayan empezado. Los ya jugados no cambian, y el repetido parte de la memoria que haya entonces.

El orden es dentro de cada serie. Dos enfrentamientos distintos pueden jugarse a la vez, también si comparten bot.

## Protocolo

Todo es opcional y se añade a `arena/1` sin cambiar lo que había:

- **`HELLO.memorySchema`**: lo envía sólo un bot que usa memoria.
- **`WELCOME.memory`**: la copia autorizada. Sólo va a quien declaró `memorySchema`, y sólo si la batalla tiene memoria.
- **`MEMORY`**: mensaje nuevo del bot, después de `SHUTDOWN`. Antes se ignora.
- **`SHUTDOWN.gracePeriodMs`**: 2000 ms para un bot con memoria; 500 ms para el resto, como siempre.

En una batalla con memoria, la espera de las aportaciones dura **siempre** 2 segundos, la use alguien o no. Así el rival no deduce nada de cuándo se cierra la batalla. `MemoryCollector` valida y mide cada mensaje al llegar y retiene sólo texto canónico. Un mensaje enorme, o los que llegan cuando ya nada cuenta, se descartan sin interpretarlos. Lo que se retiene está acotado: `maxBytes` por bot y 2 MiB por batalla. La memoria no entra en el motor ni en la grabación, así que no aparece en los replays.

Los dos SDK juegan el mismo guion contra el motor real ([`memory-scenario.json`](../../sdks/shared-contract-tests/memory-scenario.json)) y tienen que recibir y dejar lo mismo.

## Espacios y aislamiento

Un espacio es la pareja sujeto y contexto. Dos espacios distintos no comparten nada.

| Sujeto | Contexto | Quién escribe |
|---|---|---|
| versión de un bot, o equipo | `official:<torneo>` | las batallas oficiales de ese torneo |
| versión de un bot, o equipo | `practice:<cuenta>` | las prácticas que crea esa cuenta |
| versión de un bot, o equipo | `branch:<rama>` | las prácticas que eligen esa rama |

- En un torneo, la memoria de equipo existe sólo si se compite por equipos.
- En una práctica sólo tienen memoria los bots **de quien la crea**. Si no, el autor de la práctica vería lo que aprende el bot de otra persona.
- El equipo es el de la **inscripción**. Si la inscripción no lo dice, no hay memoria de equipo, aunque hoy el bot esté en uno.
- El rival nunca recibe nada: cada bot recibe lo suyo y lo de su equipo.
- **De dónde sale `previous`:** de la última instantánea de ese mismo espacio al empezar la batalla. Nunca de las prácticas, de otro torneo ni de una rama que no se haya elegido.
- Una versión nueva empieza vacía. Con `inherit`, hereda, dentro del mismo torneo o de las mismas prácticas, de la versión anterior más reciente que declare el mismo `memorySchema`, y la anterior no cambia.

## Cómo se funden las aportaciones

Un bot no envía la memoria entera, sino cambios: `remove` (borra claves), `set` (escribe claves) y `add` (suma a un contador), en ese orden.

- Las aportaciones se ordenan por fecha de creación de la batalla, su número de juego en la serie, su identificador, el puesto del bot (bando e identificador) y el número de mensaje. Ni quién empezó antes ni quién acabó antes influye.
- Si dos escriben la misma clave, vale la última de ese orden.
- Cada aportación entra entera o no entra.
- **Base de cada escritura.** Se parte de la última instantánea cuyo contenido es todo anterior, en ese orden, a lo que falta por fundir, y lo de después se vuelve a fundir en orden. No se pasa de una instantánea importada, copiada o heredada, ni de la que sigue a una borrada: no se pueden rehacer.
- **Lo que deja de caber.** Si al volver a fundir ya no entra lo que otra batalla había guardado, su línea del registro pasa de `saved` a `displaced`.
- **Una batalla, una instantánea por espacio.** Lo impone la base de datos con una clave única de espacio y batalla: repetir el trabajo no aprende dos veces.
- El resultado es el mismo en cualquier orden de comienzo y de final mientras todo quepa. Lo que no llegó a guardarse (por tamaño, espacio o cuota) no se recupera después.

## Qué no enseña nada

Una batalla abandonada, cancelada, detenida por un límite técnico o resuelta sin jugarse; un bot descalificado; un mensaje fuera de plazo, inválido, demasiado grande o con otro `memorySchema`. El registro dice cuál fue el motivo. Repetir un trabajo no aprende dos veces: hay como mucho una instantánea por batalla y espacio.

## Política y topes

| Campo | Significado | Al nacer |
|---|---|---|
| `enabled` | se puede aprender | `false` |
| `start` | `previous`: la batalla empieza con lo guardado. `empty`: empieza sin nada, aunque se guarde | `previous` |
| `inherit` | una versión nueva hereda de la anterior | `true` |
| `allowImport`, `allowExport` | importar y exportar | `true` |
| `maxBytes` | tamaño de una memoria, y de todo lo que un bot aporta en una batalla | 64 KiB (máximo 128 KiB) |
| `maxWritesPerBattle` | mensajes que cuentan por bot y batalla | 1 (máximo 10) |
| `keepSnapshots` | instantáneas por espacio | 100 (máximo 1000) |

Además hay una cuota por cuenta: 32 MiB al nacer, que es también el máximo. Los dos topes se miden **antes de comprimir**, en bytes UTF-8. `maxBytes` mira sólo los datos. La cuota cuenta todo lo que se almacena: los datos de cada instantánea, los cambios que aportó cada batalla (se conservan para poder volver a fundirlos) y las líneas del registro. La web lo desglosa, y las líneas se pueden borrar con `DELETE /memory/journal`, que conserva qué pasó en cada batalla. Hay un máximo de 50 ramas por cuenta. **Nunca se borra nada automáticamente:** con el espacio o la cuenta llenos, la batalla se juega y se cierra, lo nuevo no se guarda y el registro lo dice.

Los datos admiten hasta 16 niveles y claves de hasta 128 caracteres. Se rechazan `__proto__`, `constructor` y `prototype` a cualquier profundidad.

## Fichero de intercambio

`MemoryExchange`, versión 1, en [`contracts.ts`](../../packages/competition/contracts.ts). Lleva la identidad y versión del bot, el `memorySchema`, los datos y las condiciones de la batalla que los produjo: versión del motor, huella de las reglas, huella del mapa y semilla. Sirven para saber si dos pruebas son **comparables**; no prometen repetir el mismo resultado.

`sha256` es la huella del fichero entero sin ese campo, sobre JSON canónico: claves ordenadas por unidades UTF-16, sin espacios y con los números escritos como en JavaScript (`1`, no `1.0`). La de una instantánea cubre sólo sus datos. Sólo se admite JSON puro: `NaN`, fechas o huecos en una lista se rechazan, no se convierten. Los números son dobles, los textos no se normalizan y todo se calcula sobre el dato leído, así que `1.0` y `1` dan la misma huella. Los casos están en [`memory-hash-vectors.json`](../../sdks/shared-contract-tests/memory-hash-vectors.json) y los comprueban TypeScript y Python.

La huella detecta daños y cambios accidentales. No es una firma: no prueba quién hizo el fichero.

## Gestión y permisos

Operaciones `/memory/*` y `/tournaments/{id}/memory-policy` de [`openapi.yaml`](../../apps/api/openapi.yaml). Reglas en `apps/api/src/services/memory-admin.ts`.

| Memoria | La ve | La gestiona |
|---|---|---|
| de prácticas o rama | su cuenta | su cuenta |
| oficial de un bot | el dueño del bot | el dueño del bot |
| oficial de un equipo | los miembros actuales | el capitán actual |

- Para cualquier otra persona, también un administrador, el espacio no existe: `404 memory_not_found`.
- Con `allowExport: false` no salen los datos por ninguna vía: ni descarga, ni comparación, ni copia a una rama.
- La política de un torneo la cambia quien lo gestiona y sólo en `draft` u `open`. Importar a un torneo exige `open`, permiso e inscripción. Después, `rules_frozen`.
- No se borra lo protegido, lo que usa una batalla `scheduled` o `running`, ni la última instantánea oficial de un torneo sin terminar (`memory_protected`).
- Una memoria oficial no se restaura a mano: se copia a una rama. Así nadie cambia con qué se juega a mitad de torneo.
- Si un equipo cambia de capitán, su memoria oficial cuenta en la cuota del capitán nuevo desde el siguiente guardado, también si la batalla empezó con el anterior.
- Si se borra el torneo, su memoria se puede borrar y conserva el permiso de exportar que tenía.
- Si se borra el equipo, no se borra ninguna memoria, tampoco la protegida. Ramas y prácticas siguen siendo de su cuenta, y la oficial se queda con el capitán que había al borrarlo.
- Política, importaciones y borrados quedan en la auditoría, sin los datos.

## Tablas

Migración `044_bot_memory`: `memory_settings`, `memory_tournament_policies`, `memory_spaces`, `memory_snapshots`, `memory_battles` y `memory_journal`. El registro legible, los datos del programador y las instantáneas están separados. Las instantáneas se guardan comprimidas con gzip y se comprueba su huella al leerlas.

Instantáneas y registro no dependen de la batalla: si ésta se borra, lo aprendido sigue siendo de su dueño. Borrar un bot sí borra su memoria; borrar un equipo, no.

## Límites conocidos

- **La cuota está limitada a propósito.** Si acaba tarde una batalla muy anterior en el orden, hay que refundir la historia del espacio, y el worker carga a la vez todos los cambios afectados. Con la cuota de 32 MiB, el peor caso medido en la revisión llegó a 413 MB, y el proceso dispone de 640 MiB. Por eso la web y la API no admiten más de 32 MiB por cuenta (`MEMORY_LIMITS.maxAccountBytes`). Antes de subir ese tope hay que medirlo con la cuota nueva o refundir por partes.
- **Antes de encenderla hay que publicar los runtimes.** Los bots se ejecutan con las imágenes fijadas en [`DIGESTS.lock`](../../runtimes/DIGESTS.lock), que llevan el SDK anterior: no declara `memorySchema` ni tiene `save_memory`. Hasta publicarlas (en Python hay que resolver antes [TD-089](../roadmap/technical-debt.md#td-089)) y fijar los digests nuevos, un bot real no recibe ni guarda memoria, aunque la política esté encendida.
- **Anular una batalla no borra lo que se aprendió en ella.** El resultado deja de puntuar, pero instantáneas y registro se conservan, y los juegos siguientes parten de ellos. Deshacerlo obligaría a rehacer las batallas posteriores, que ya se jugaron con esa memoria. Su dueño puede copiar a una rama una instantánea anterior; la oficial sigue igual.
- La memoria de equipo es de un solo `memorySchema`: el de la primera aportación.

## Documentación relacionada

- [La pantalla «Memoria»](../user/memory.md)
- [Memoria entre batallas, para autores de bots](../user/bots/memoria.md)
- [Contratos de competición](competition-contracts.md)
- [Base de datos](database.md)
- [Seguridad](security.md)
