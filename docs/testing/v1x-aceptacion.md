# Aceptación de competición: matriz y escenario de cierre

## Resumen

Qué tiene que demostrar cada equipo (A a F) para dar por buena su parte, qué pruebas vigilan que la V1 no cambia y el guion del escenario integral de cierre.

**Estado:** las pruebas de la V1 existen y se ejecutan. El escenario de cierre es una prueba automática: en una rama sin todos los equipos, los pasos que no se pueden probar salen **saltados** y con el motivo, y un paso saltado no cuenta como probado. Cada fila de la matriz dice qué fichero la prueba.

## Índice

- [Lo que no puede cambiar](#lo-que-no-puede-cambiar)
- [Resultados anulados](#resultados-anulados)
- [La instalación ficticia de la V1](#la-instalación-ficticia-de-la-v1)
- [Cómo se acepta una entrega](#cómo-se-acepta-una-entrega)
- [Comprobaciones comunes](#comprobaciones-comunes)
- [Matriz por equipo](#matriz-por-equipo)
- [Escenario integral de cierre](#escenario-integral-de-cierre)
- [Documentación relacionada](#documentación-relacionada)

## Lo que no puede cambiar

| Etiqueta | Qué afirma | Fichero | Defecto que la pone en rojo |
|---|---|---|---|
| `V1_MIGRAR` | Migrar, volver atrás y repetir deja igual cada fila y columna de la V1 | `apps/tournament-worker/src/v1-compat.test.ts` | Una migración que cambia la temporada de un torneo |
| `V1_FOTO` | La comparación detecta seis daños distintos y admite añadidos | el mismo | Lleva los defectos dentro: se calibra en cada ejecución |
| `V1_ELO` | Recalcular da el mismo Elo, historial y clasificación, aunque cada trabajo llegue dos veces a la vez | el mismo | Cambiar la fórmula, quitar la protección de repetidos o contar batallas anuladas |
| `V1_API` | Cada papel recibe el mismo estado y los mismos valores | el mismo | Hacer visibles los bots privados |
| `V1_ROLES` | Ninguna operación desaparece ni cambia de rol mínimo | el mismo | Bajar el rol de una operación en OpenAPI |
| `V1_ANULADA` | La tabla de un torneo con una batalla anulada sólo cambia en lo aprobado | el mismo | Contar la anulada en el producto integrado, o dejar de contarla antes |
| `V1_PERMISOS` | Nadie toca un torneo ajeno ni inscribe un bot ajeno | el mismo | Permitir gestionar torneos a cualquiera |
| `V1_HASH` | Una batalla sin despliegue da el mismo hash, y el replay los mismos campos | `apps/tournament-worker/src/v1-compat-battle.test.ts` | Cambiar dos veces de bando o añadir un campo a la cabecera |
| `V1_MENSAJES` | Un bot recibe exactamente los campos de la V1 y nada que identifique al rival | `apps/arena-engine/tests/v1-compat-bot-messages.test.ts` | Mandar posiciones reales, o un campo nuevo, al empezar |

**Los valores esperados no se regeneran para que pase una prueba.** Salen del código de la V1. Si una función nueva cambia uno, la función está mal o hace falta una decisión del propietario.

### Excepciones aprobadas

Sólo hay dos. El fichero de valores esperados no se ha tocado, y cualquier otro cambio pone la prueba en rojo.

**1. Temporada que no existe** (`V1_API`), por decisión del contrato de competición. Sin sesión, `GET /standings?seasonId=season-9` pasa de `200 []` a `404 season_not_found`. La prueba exige lo primero si no existe la tabla `seasons` y lo segundo si existe.

**2. Batallas anuladas** (`V1_ANULADA`), por decisión del propietario: no puntúan en ningún torneo, tampoco sin plantilla. En la instalación ficticia sólo afecta a la tabla de `liga-en-juego`, por el enfrentamiento L4M1. Ese torneo es individual y la V1 no enseñaba su tabla por la API, así que ninguna fila de la foto cambia: la prueba calcula la tabla directamente.

| Enfrentamiento | Resultado | En la V1 | Sin la anulada |
|---|---|---|---|
| L1M1 | s1 gana a s2, 2-1 | s1 suma 3 puntos y +1; s2 pierde, −1 | Igual |
| L2M1 | s1 y s4, límite técnico | Sin resultado para los dos | Igual |
| L3M1 | s2 y s4, fallida | Sin resultado para los dos | Igual |
| L4M1 | s4 gana a s2, 1-0, **anulada** | s4 suma 3 puntos y +1; s2 pierde, −1 | **Sin resultado para los dos** |
| L5M1 | s4 y s1, por jugar | No cuenta | Igual |

| Puesto | Bot | Puntos | V-D-E | Diferencia | Sin resultado |
|---|---|---|---|---|---|
| 1 | s1 | 3 | 1-0-0 | +1 | 1 |
| 2 | s4 | 3 → **0** | 1-0-0 → **0-0-0** | +1 → **0** | 2 → **3** |
| 3 | s2 | 0 | 0-2-0 → **0-1-0** | −2 → **−1** | 1 → **2** |

El orden no cambia. En la V1, s1 y s4 empatan a puntos y a diferencia y decide la cabeza de serie. Sin la anulada, s4 y s2 empatan a cero y decide la diferencia.

La prueba exige la tabla nueva si el esquema tiene temporadas (`seasons`) **y** reglas de torneo (`tournament_rules`), es decir, en el producto integrado. En cualquier otra rama exige la de la V1. Nunca acepta las dos.

## Resultados anulados

`apps/tournament-worker/src/v1x-anuladas.test.ts` guarda los casos que salieron al revisar la unión de temporadas, reglas y Elo. Se ejecutan cuando existen las migraciones 039 y 040. Sin ellas se saltan, porque rige la regla de la V1.

| Etiqueta | Qué afirma | En la unión `8fdca95c` |
|---|---|---|
| `V1X_ANULADA_SIMPLE` | Anulada la final de una eliminatoria, `championDiffers` avisa y el campeón guardado no cambia | Verde |
| `V1X_ANULADA_DOBLE` | Lo mismo en doble eliminación cuando la segunda final no llegó a jugarse | Roja: no avisaba. **Corregido**, verde en la rama conjunta |
| `V1X_ANULADA_SERIE` | Anulado un juego con la serie abierta, decide el que queda | Verde. Cubre una regla que ninguna prueba vigilaba: se pone roja al quitar `b.reverted_at` de la cuenta de la serie |

`apps/tournament-worker/src/v1x-bando-anulacion.test.ts` comprueba dos reglas que cruzan a varios equipos:

| Etiqueta | Qué se comprueba |
|---|---|
| `V1X_BANDO` | El local juega en A o en B, en juego par o impar, con empate y en batallas anteriores a `home_team`. Puntos, bonificaciones, serie, clasificación, los tres Elo, la API y lo que enseña la web dan el mismo resultado. Recalcular no duplica |
| `V1X_EQUIVALENTE` | Anular una batalla, con el torneo en marcha o terminado, deja los puntos, los desempates, el campeonato y la clasificación de una ejecución en la que esa batalla no tuvo resultado. El Elo devuelve el cambio exacto y sólo coincide con esa ejecución si nadie jugó después. El título no cambia solo |

## La instalación ficticia de la V1

`apps/api/src/testing/v1-installation.ts` sirve a todos los equipos. Crea una instalación con:

- diez torneos: liguilla, copa con series, suizo con descansos, dos por equipos, una liga a medias, uno cancelado y tres abiertos sin inscritos;
- Elo, historial y clasificación de `season-1`, un bot con dos versiones y otro privado;
- una batalla anulada, una parada por límite técnico y una fallida, que no deben puntuar;
- tres prácticas, una sin jugar.

```ts
await migrateToV1(h.db); // esquema de la V1, ni una migración más
await installV1(h.db);
const before = await v1Photo(h.db);
await migrateToLatest(h.db);
expect(await v1Photo(h.db)).toEqual(before);
```

`v1Photo` compara las columnas de la V1. Una columna o tabla nueva no la altera; un valor cambiado, una fila de menos o una columna quitada, sí.

## Cómo se acepta una entrega

Una fila pasa a «probada» cuando se cumple todo:

1. Hay una prueba automática en la PR, verde en la CI del último SHA.
2. Quitar la regla pone esa prueba en rojo por el motivo esperado.
3. La ha comprobado alguien distinto de quien la escribió.
4. Las pruebas de la V1 siguen verdes sin tocar sus valores.

En la matriz, **«con prueba»** quiere decir que se cumple el punto 1. Los equipos comprobaron el punto 2 en sus reglas más importantes, no fila por fila.

## Comprobaciones comunes

Valen para los seis equipos.

| Código | Comprobación |
|---|---|
| X1 | Sin sesión: 401. Con un rol insuficiente: 403. Objeto privado ajeno: 404, igual que si no existiera |
| X2 | Dos ediciones a la vez con la misma versión: una gana y la otra recibe 409 sin escribir nada |
| X3 | Repetir un trabajo, también a la vez, no duplica nada |
| X4 | Tipos equivocados, textos enormes, números negativos, `NaN` o `__proto__`: 400 y nada escrito |
| X5 | Migrar conserva la foto de la V1; volver atrás y repetir, también |
| X6 | Cada permiso de BD nuevo es el mínimo: el worker y la API no pueden escribir lo que no les toca |
| X7 | Cada cambio de gestión queda en la auditoría, sin datos secretos |
| X8 | Todo se puede hacer desde la web con la cuenta que corresponde, sin consola |
| X9 | Cada tabla nueva aparece en el inventario del reinicio competitivo, con su decisión de borrar o conservar |

## Matriz por equipo

Tipo: **F** funciona, **N** caso negativo, **P** permisos, **C** concurrencia, **V** compatibilidad con la V1.

### A · Temporadas, campeonatos y torneos

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| A1 | F | Temporada de prueba y oficial, campeonato con dos torneos y un torneo suelto, creados desde la web | Con prueba: `v1x-seasons-page.test.tsx`, `v1x-competition-pages.test.tsx`, `v1x-escenario.spec.ts` |
| A2 | F | Cerrar una temporada conserva su clasificación y su historial consultables | Con prueba: `v1x-seasons.test.ts`, `v1x-integration.test.ts` |
| A3 | N | No se cierra con torneos pendientes; la respuesta dice cuáles y por qué | Con prueba: `v1x-seasons.test.ts` |
| A4 | N | Un torneo con una batalla jugada no cambia de temporada | Con prueba: `v1x-seasons.test.ts` |
| A5 | N | Un torneo de prueba o amistoso no mueve ninguna fila oficial | Con prueba: `v1x-seasons.test.ts` |
| A6 | P | Quien organiza gestiona sus torneos, pero no abre ni cierra temporadas | Con prueba: `v1x-seasons.test.ts`, `v1x-championships.test.ts` |
| A7 | C | Dos activaciones a la vez dejan una sola temporada oficial activa | Con prueba: `v1x-seasons.test.ts` |
| A8 | C | Cerrar la temporada mientras se crea un torneo en ella: uno de los dos falla limpio | Con prueba: `v1x-seasons.test.ts` |
| A9 | C | Un resultado que llega tarde a una temporada cerrada tiene un destino definido y probado | Con prueba: `v1x-seasons.test.ts`, `v1x-integration.test.ts` |
| A10 | V | Sin elegir temporada, la clasificación y los tres torneos abiertos siguen como estaban | Con prueba: `v1x-seasons.test.ts`, `v1-compat.test.ts` |
| A11 | V | Cambiar de temporada en la web no enseña datos guardados de la anterior | Con prueba: `v1x-competition-pages.test.tsx` |

### B · Plantillas y puntos deportivos

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| B1 | F | Liga clásica, campeonato de ocho torneos con los seis mejores y final doble, y amistoso: puntos calculados a mano en la prueba | Con prueba: `scoring.test.ts`, `v1x-rule-templates.test.ts` |
| B2 | F | El multiplicador se aplica antes de elegir los mejores, y una sola vez | Con prueba: `scoring.test.ts`, `v1x-integration.test.ts` |
| B3 | F | La web explica cada posición: qué suma, qué se descarta y qué desempata | Con prueba: `v1x-competition-pages.test.tsx`, `v1x-rule-templates.test.tsx` |
| B4 | N | Se rechazan la plantilla incoherente y el dato que el motor no entrega | Con prueba: `v1x-rule-templates.test.ts`, `scoring.test.ts` |
| B5 | N | Quien organiza no supera los límites del administrador, tampoco importando un fichero | Con prueba: `v1x-rule-templates.test.ts`, `scoring.test.ts` |
| B6 | N | Anulada, fallida, límite técnico y descanso puntúan según su regla, nunca por omisión | Con prueba: `scoring.test.ts`, `match-outcomes.test.ts` |
| B7 | C | Editar la plantilla durante un torneo no cambia sus reglas ni su huella | Con prueba: `v1x-rule-templates.test.ts`, `v1x-integration.test.ts` |
| B8 | C | Recalcular dos veces, o en otro orden, da la misma tabla | Con prueba: `match-outcomes.test.ts`, `v1x-escenario.e2e.test.ts` |
| B9 | V | Un torneo sin plantilla mantiene 3, 1 y 0 y los desempates de la V1 | Con prueba: `v1x-rule-templates.test.ts`, `match-outcomes.test.ts` |

### C · Tres Elo

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| C1 | F | Una versión nueva conserva el Elo del bot y abre el suyo | Con prueba: `scoped-ratings.test.ts` |
| C2 | F | Un equipo conserva su Elo al cambiar de integrantes, y queda quién jugó | Con prueba: `scoped-ratings.test.ts` |
| C3 | N | Con cuatro integrantes, el equipo suma un solo resultado | Con prueba: `rating-scopes.test.ts`, `scoped-ratings.test.ts` |
| C4 | N | Práctica, prueba, descanso, fallo técnico y resultado importado: cero apuntes | Con prueba: `scoped-ratings.test.ts`, `v1x-seasons.test.ts` |
| C5 | N | Ganar un campeonato no da Elo, y los puntos no dependen del Elo | Con prueba: `v1x-integration.test.ts` |
| C6 | C | El mismo trabajo repetido y dos resultados a la vez: un apunte por sujeto y batalla | Con prueba: `scoped-ratings.test.ts` |
| C7 | C | Anular en laboratorio deshace los tres Elo y no se puede deshacer dos veces | Con prueba: `scoped-ratings.test.ts`, `v1x-champion.test.ts` |
| C8 | F | Con herencia parcial, el historial reconstruye el valor desde la base guardada | No aplica todavía: la herencia parcial se guarda, pero ninguna temporada puede usarla (`scoped-ratings.test.ts`) |
| C9 | V | El Elo de bot de `season-1` no se mueve ni una milésima; una serie a tres sigue dando un apunte por batalla | Con prueba: `v1-compat.test.ts`, `scoped-ratings.test.ts` |

### D · Plantilla y alineaciones

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| D1 | F | 4 contra 4 automático, con reservas y los dos capitanes desconectados | Con prueba: `v1x-integration.e2e.test.ts`, `v1x-escenario.e2e.test.ts` |
| D2 | F | Un titular no disponible se sustituye según el orden guardado, con el motivo registrado | Con prueba: `lineup.test.ts`, `lineups-e2e.test.ts` |
| D3 | N | Cambio fuera de plazo, bot repetido, ajeno, no elegible o fuera de presupuesto: rechazado | Con prueba: `lineups-api.test.ts`, `lineup.test.ts` |
| D4 | N | Sin alineación válida se aplica la política aprobada, sin esperar para siempre | Con prueba: `lineups-api.test.ts`, `lineup.test.ts`. La política se puede elegir; la definitiva depende de ADR-037 |
| D5 | P | Antes del plazo, el rival y el público reciben lo mismo con alineación y sin ella: estado, cuerpo y código de error | Con prueba: `lineups-secrecy.test.ts` |
| D6 | P | Lo mismo en listados de batallas, auditoría, estadísticas, exportaciones, eventos, visor y emisión | Con prueba: `lineups-secrecy.test.ts` |
| D7 | C | El plazo cierra a la vez para los dos bandos, con el reloj del servidor | Con prueba: `lineups-api.test.ts`, `lineups-secrecy.test.ts` |
| D8 | C | Cambiar en el instante del cierre: entra entero o no entra | Con prueba: `lineups-api.test.ts` |
| D9 | V | Un torneo sin política de plantilla juega con lo inscrito | Con prueba: `lineups-api.test.ts`, `v1x-integration.e2e.test.ts` |

### E · Mapas, bandos y despliegue

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| E1 | F | Mejor de tres con siete mapas y vetos: la misma semilla da la misma decisión | Con prueba: `map-selection.test.ts`, `v1x-e-deployment.e2e.test.ts` |
| E2 | F | El cambio de bando ocurre una sola vez por partida y no altera quién gana la serie | Con prueba: `v1x-e-deployment.e2e.test.ts` |
| E3 | F | Formación en un mapa asimétrico, para los dos bandos, sin salirse ni chocar | Con prueba: `deployment.test.ts`, `v1x-e-deployment.e2e.test.ts` |
| E4 | N | Formación imposible: se usa la alternativa, igual cada vez, y queda anotado | Con prueba: `deployment.test.ts`, `v1x-e-deployment.e2e.test.ts` |
| E5 | N | No se aceptan rutas, órdenes ni movimiento posterior al inicio | Con prueba: `formation.test.ts` |
| E6 | P | El mapa secreto no aparece en ninguna respuesta ni se deduce de una validación | Con prueba: `v1x-e-deployment.e2e.test.ts` |
| E7 | P | Un bot no recibe la formación rival al empezar | Con prueba: `deployment-bots.test.ts` |
| E8 | F | El replay con despliegue se verifica y enseña la salida real | Con prueba: `deployment.test.ts`, `v1x-e-deployment.e2e.test.ts` |
| E9 | F | El editor se maneja sólo con teclado | Con prueba: `v1x-e-formations.test.tsx` |
| E10 | V | Sin despliegue, el hash y la cabecera son los de la V1 | Con prueba: `v1-compat-battle.test.ts`, `deployment.test.ts` |

### F · Memoria e intercambio

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| F1 | F | Guardar M, descargarla, importarla y usar dos copias; M queda intacta | Con prueba: `memory-acceptance.test.ts` |
| F2 | F | Python y JavaScript leen y escriben lo mismo, con acentos, decimales y claves desordenadas | Con prueba: `sdks/javascript/tests/memory.test.ts`, `sdks/python/tests/test_memory.py`, `test_memory_hash.py` |
| F3 | N | Fichero dañado, demasiado grande, muy anidado o comprimido con trampa: rechazado sin agotar memoria | Con prueba: `memory-acceptance.test.ts`, `memory.test.ts` |
| F4 | N | Disco lleno o corte a mitad: queda la memoria anterior completa | Con prueba: `memory-battles.test.ts` |
| F5 | P | Nadie lee la memoria de otra cuenta, equipo, versión o competición | Con prueba: `memory-acceptance.test.ts`, `memory-battles.test.ts` |
| F6 | P | El replay público no contiene memoria | Con prueba: `memory-acceptance.test.ts`, `v1x-escenario.e2e.test.ts` |
| F7 | C | Dos batallas a la vez y un trabajo repetido: cada aportación cuenta una vez | Con prueba: `memory-battles.test.ts` |
| F8 | C | El orden en que terminan los bots no cambia la memoria resultante | Con prueba: `memory-battles.test.ts`, `memory.test.ts` |
| F9 | N | Una batalla cancelada o con fallo técnico no escribe en la memoria oficial | Con prueba: `memory-runner.test.ts`, `memory-battles.test.ts` |
| F10 | V | Con la memoria apagada, el bot recibe exactamente los mensajes de la V1 | Con prueba: `protocol-server-memory.test.ts` |

## Escenario integral de cierre

| Parte | Fichero | Estado |
|---|---|---|
| Reglas, permisos, cálculos y repeticiones | `apps/tournament-worker/src/v1x-escenario.e2e.test.ts` | Los 20 pasos, en la rama conjunta |
| Pantallas a 360 px y en escritorio, con capturas | `tests/browser/specs/v1x-escenario.spec.ts` | Fase `@escenario` de `tests/browser/run.sh`, en el check `functional-e2e` |

### Qué es real y qué no

- **Real:** PostgreSQL; la API y el worker, cada uno con su rol de base de datos; la cola, el motor, los replays y el protocolo de los bots.
- **Simulado:** el contenedor, que aquí es un cliente que habla el mismo protocolo, y el ganador de cada batalla. El ganador lo fija la prueba para calcular los puntos a mano.
- **El reloj** se adelanta moviendo los plazos del torneo en la base de datos.
- **El navegador** sí usa builds, contenedores y batalla reales, pero los bots publicados todavía no usan la memoria.

### Los pasos

Los pasos 1, 2 y 17 se ejecutan en cualquier rama. Los demás necesitan las migraciones 039 a 045 y, con todas presentes, no se salta ninguno. El 8 se ejecuta antes del 7, el 10 antes del 9 y el 19 y el 20 antes del 16: la política de memoria se fija con la inscripción abierta, el titular se retira antes de jugar y una temporada cerrada no admite anulaciones.

| Paso | Qué se hace | Qué se comprueba |
|---|---|---|
| 1 | Instalar la V1 ficticia y guardar la foto | La foto tiene los diez torneos y el historial |
| 2 | Migrar a la última versión | La foto no cambia |
| 3 | Pasar la temporada de la V1 a pruebas y abrir la oficial | El histórico se consulta igual y la oficial está vacía |
| 4 | Crear un campeonato con dos torneos y un amistoso suelto | El campeonato no admite el amistoso |
| 5 | Elegir plantilla y congelar las reglas | Queda la versión y la huella |
| 6 | Inscribir dos equipos con cuatro titulares y dos reservas | Se rechazan el bot ajeno, el equipo ajeno, el bot repetido y tres titulares |
| 7 | Preparar mapas secretos, alineación y una formación genérica | Rival, público, moderación y emisión reciben lo mismo con alineación y sin ella |
| 8 | Autorizar el aprendizaje en un torneo y dejarlo apagado en el otro | La política se consulta y un capitán no puede cambiarla |
| 9 | Cerrar todas las sesiones y ejecutar el calendario | Termina sin intervención y sin trabajos pendientes |
| 10 | Retirar un titular pasado el plazo | Entra la primera reserva y el motivo queda en el historial del equipo |
| 11 | Revisar los resultados | Puntos y Elo de equipo calculados a mano, tres Elo independientes, amistoso sin efecto |
| 12 | Repetir cada trabajo dos veces a la vez | Ninguna tabla de puntos, Elo, alineaciones, mapas ni memoria cambia |
| 13 | Buscar fugas después de empezar | Se ve quién jugó, pero no los motivos, la formación guardada ni la memoria |
| 14 | Exportar la memoria, importarla en dos ramas y practicar con una | Sólo aprende esa rama; el original y el Elo no cambian |
| 15 | Verificar los replays | Son válidos y guardan la salida que enseña la API |
| 19 | Anular la final y ratificar al campeón provisional | El campeonato y el Elo quedan como anunció la vista previa; la memoria no cambia y ratificar no da puntos |
| 20 | Rectificar al campeón y anular un juego que no lo cambia | Puntos y Elo calculados a mano. Sólo se elige a un participante y con la última versión. El motivo no se publica. Dos anulaciones a la vez cuentan una, el Elo se devuelve una vez y el campeón sigue firme |
| 16 | Editar las plantillas y cerrar la temporada | Tablas, reglas y Elo no cambian, tampoco con un trabajo que llega tarde, y ya no se puede anular |
| 17 | Comparar de nuevo con la foto de la V1 | Cada fila de la V1 sigue igual; las añadidas después no cuentan |
| 18 | Medir memoria, CPU, disco y duración | Queda registrado |

En el paso 12, al reprocesar a la vez una batalla terminada, uno de los dos trabajos puede chocar al guardar las estadísticas. Ya pasaba en la V1: la cola lo reintenta. La prueba admite un choque como mucho y exige que el reintento termine bien.

### Qué falta

- **Paso 18 en la máquina de referencia** (6 vCPU y 6,84 GB). La prueba mide la API, el worker y los clientes en un solo proceso, sin contenedores. En la unión de prueba fueron 19 s, 476 MB de memoria, 43 KB de replays y 13 MB de base de datos. Esas cifras no demuestran que quepa.

### Cómo se ejecuta

```bash
S9_ESCENARIO_OUT=/tmp/escenario npx vitest run apps/tournament-worker/src/v1x-escenario.e2e.test.ts
```

Cada paso deja su evidencia en JSON en ese directorio. Si un paso falla, los siguientes fallan también y dicen cuál fue.

### Defectos que lo ponen en rojo

Comprobados uno a uno en la unión de prueba:

| Defecto | Paso |
|---|---|
| La alineación se da por revelada antes de empezar | 7 |
| El mapa secreto se guarda en la batalla al decidirlo | 7 |
| El multiplicador del torneo no se aplica | 11 |
| El amistoso mueve el Elo | 11 |
| Al anular no se devuelve el Elo | 19 |
| Al anular la final, el campeón sigue firme | 19 |
| Se decide al campeón sin comprobar la versión leída | 20 |

## Documentación relacionada

- [Contratos de competición](../technical/competition-contracts.md)
- [Cómo se prueba](../development/testing.md)
- [Reglamento pendiente de decisión](../adr/ADR-037-reglamento-equipos-v11.md)
