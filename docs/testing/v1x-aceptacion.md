# Aceptación de competición: matriz y escenario de cierre

## Resumen

Qué tiene que demostrar cada equipo (A a F) para dar por buena su parte, qué pruebas vigilan que la V1 no cambia y el guion del escenario integral de cierre.

**Estado:** las pruebas de la V1 existen y se ejecutan. Las filas de la matriz y los pasos del escenario están **pendientes** salvo que digan otra cosa. Un pendiente es una prueba que no existe todavía: no hay ninguna prueba saltada que aparente estar en verde.

## Índice

- [Lo que no puede cambiar](#lo-que-no-puede-cambiar)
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
| A1 | F | Temporada de prueba y oficial, campeonato con dos torneos y un torneo suelto, creados desde la web | Pendiente |
| A2 | F | Cerrar una temporada conserva su clasificación y su historial consultables | Pendiente |
| A3 | N | No se cierra con torneos pendientes; la respuesta dice cuáles y por qué | Pendiente |
| A4 | N | Un torneo con una batalla jugada no cambia de temporada | Pendiente |
| A5 | N | Un torneo de prueba o amistoso no mueve ninguna fila oficial | Pendiente |
| A6 | P | Quien organiza gestiona sus torneos, pero no abre ni cierra temporadas | Pendiente |
| A7 | C | Dos activaciones a la vez dejan una sola temporada oficial activa | Pendiente |
| A8 | C | Cerrar la temporada mientras se crea un torneo en ella: uno de los dos falla limpio | Pendiente |
| A9 | C | Un resultado que llega tarde a una temporada cerrada tiene un destino definido y probado | Pendiente |
| A10 | V | Sin elegir temporada, la clasificación y los tres torneos abiertos siguen como estaban | Pendiente |
| A11 | V | Cambiar de temporada en la web no enseña datos guardados de la anterior | Pendiente |

### B · Plantillas y puntos deportivos

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| B1 | F | Liga clásica, campeonato de ocho torneos con los seis mejores y final doble, y amistoso: puntos calculados a mano en la prueba | Pendiente |
| B2 | F | El multiplicador se aplica antes de elegir los mejores, y una sola vez | Pendiente |
| B3 | F | La web explica cada posición: qué suma, qué se descarta y qué desempata | Pendiente |
| B4 | N | Se rechazan la plantilla incoherente y el dato que el motor no entrega | Pendiente |
| B5 | N | Quien organiza no supera los límites del administrador, tampoco importando un fichero | Pendiente |
| B6 | N | Anulada, fallida, límite técnico y descanso puntúan según su regla, nunca por omisión | Pendiente |
| B7 | C | Editar la plantilla durante un torneo no cambia sus reglas ni su huella | Pendiente |
| B8 | C | Recalcular dos veces, o en otro orden, da la misma tabla | Pendiente |
| B9 | V | Un torneo sin plantilla mantiene 3, 1 y 0 y los desempates de la V1 | Pendiente |

### C · Tres Elo

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| C1 | F | Una versión nueva conserva el Elo del bot y abre el suyo | Pendiente |
| C2 | F | Un equipo conserva su Elo al cambiar de integrantes, y queda quién jugó | Pendiente |
| C3 | N | Con cuatro integrantes, el equipo suma un solo resultado | Pendiente |
| C4 | N | Práctica, prueba, descanso, fallo técnico y resultado importado: cero apuntes | Pendiente |
| C5 | N | Ganar un campeonato no da Elo, y los puntos no dependen del Elo | Pendiente |
| C6 | C | El mismo trabajo repetido y dos resultados a la vez: un apunte por sujeto y batalla | Pendiente |
| C7 | C | Anular en laboratorio deshace los tres Elo y no se puede deshacer dos veces | Pendiente |
| C8 | F | Con herencia parcial, el historial reconstruye el valor desde la base guardada | Pendiente |
| C9 | V | El Elo de bot de `season-1` no se mueve ni una milésima; una serie a tres sigue dando un apunte por batalla | Base probada con `V1_ELO`; falta con el código de C |

### D · Plantilla y alineaciones

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| D1 | F | 4 contra 4 automático, con reservas y los dos capitanes desconectados | Pendiente |
| D2 | F | Un titular no disponible se sustituye según el orden guardado, con el motivo registrado | Pendiente |
| D3 | N | Cambio fuera de plazo, bot repetido, ajeno, no elegible o fuera de presupuesto: rechazado | Pendiente |
| D4 | N | Sin alineación válida se aplica la política aprobada, sin esperar para siempre | Pendiente, depende de ADR-037 |
| D5 | P | Antes del plazo, el rival y el público reciben lo mismo con alineación y sin ella: estado, cuerpo y código de error | Pendiente |
| D6 | P | Lo mismo en listados de batallas, auditoría, estadísticas, exportaciones, eventos, visor y emisión | Pendiente |
| D7 | C | El plazo cierra a la vez para los dos bandos, con el reloj del servidor | Pendiente |
| D8 | C | Cambiar en el instante del cierre: entra entero o no entra | Pendiente |
| D9 | V | Un torneo sin política de plantilla juega con lo inscrito | Pendiente |

### E · Mapas, bandos y despliegue

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| E1 | F | Mejor de tres con siete mapas y vetos: la misma semilla da la misma decisión | Pendiente |
| E2 | F | El cambio de bando ocurre una sola vez por partida y no altera quién gana la serie | Pendiente |
| E3 | F | Formación en un mapa asimétrico, para los dos bandos, sin salirse ni chocar | Pendiente |
| E4 | N | Formación imposible: se usa la alternativa, igual cada vez, y queda anotado | Pendiente |
| E5 | N | No se aceptan rutas, órdenes ni movimiento posterior al inicio | Pendiente |
| E6 | P | El mapa secreto no aparece en ninguna respuesta ni se deduce de una validación | Pendiente |
| E7 | P | Un bot no recibe la formación rival al empezar | Base probada con `V1_MENSAJES`; falta con despliegue real |
| E8 | F | El replay con despliegue se verifica y enseña la salida real | Pendiente |
| E9 | F | El editor se maneja sólo con teclado | Pendiente |
| E10 | V | Sin despliegue, el hash y la cabecera son los de la V1 | Base probada con `V1_HASH`; falta con el código de E |

### F · Memoria e intercambio

| Código | Tipo | Qué se comprueba | Estado |
|---|---|---|---|
| F1 | F | Guardar M, descargarla, importarla y usar dos copias; M queda intacta | Pendiente |
| F2 | F | Python y JavaScript leen y escriben lo mismo, con acentos, decimales y claves desordenadas | Pendiente |
| F3 | N | Fichero dañado, demasiado grande, muy anidado o comprimido con trampa: rechazado sin agotar memoria | Pendiente |
| F4 | N | Disco lleno o corte a mitad: queda la memoria anterior completa | Pendiente |
| F5 | P | Nadie lee la memoria de otra cuenta, equipo, versión o competición | Pendiente |
| F6 | P | El replay público no contiene memoria | Pendiente |
| F7 | C | Dos batallas a la vez y un trabajo repetido: cada aportación cuenta una vez | Pendiente |
| F8 | C | El orden en que terminan los bots no cambia la memoria resultante | Pendiente |
| F9 | N | Una batalla cancelada o con fallo técnico no escribe en la memoria oficial | Pendiente |
| F10 | V | Con la memoria apagada, el bot recibe exactamente los mensajes de la V1 | Base probada con `V1_MENSAJES`; falta con el código de F |

## Escenario integral de cierre

Se ejecuta sobre la rama de integración, en un entorno aislado y con datos ficticios. Cada paso guarda su evidencia: respuesta de la API, captura o consulta.

| Paso | Qué se hace | Qué se comprueba | Estado |
|---|---|---|---|
| 1 | Instalar la V1 ficticia y guardar la foto | Coincide con los valores esperados | Ejecutable |
| 2 | Migrar a la última versión | La foto no cambia | Ejecutable; repetir con cada migración |
| 3 | Crear desde la web la temporada de prueba y la oficial | El histórico se consulta y la oficial está vacía | Pendiente de A |
| 4 | Crear un campeonato con dos torneos y un amistoso suelto | Cada uno cuenta donde debe | Pendiente de A y B |
| 5 | Elegir plantilla y congelar las reglas | Queda la versión y la huella | Pendiente de B |
| 6 | Inscribir dos equipos con cuatro titulares y reservas | Propiedad, presupuesto y versión válidos | Pendiente de D |
| 7 | Preparar mapas, alineaciones y una formación genérica | El rival y el público no ven nada | Pendiente de D y E |
| 8 | Autorizar el aprendizaje en un torneo y dejarlo apagado en el otro | Política visible en la web | Pendiente de F |
| 9 | Cerrar todas las sesiones y ejecutar el calendario | Termina sin intervención | Pendiente de A, D y E |
| 10 | Retirar un titular antes de un enfrentamiento | Entra la reserva prevista y queda el motivo | Pendiente de D |
| 11 | Revisar los resultados | Puntos calculados a mano, tres Elo independientes, amistoso sin efecto | Pendiente de B y C |
| 12 | Repetir un trabajo de cada clase, también a la vez | Ningún duplicado en puntos, Elo ni memoria | Pendiente de B, C y F |
| 13 | Buscar fugas antes y después de cada revelación | Rival, público y emisión ven sólo lo permitido | Pendiente de D y E |
| 14 | Exportar la memoria e importarla en dos ramas | El original queda intacto | Pendiente de F |
| 15 | Verificar los replays | Se reproducen y conservan la salida real | Pendiente de E |
| 16 | Editar la plantilla y cerrar la temporada | El histórico no cambia | Pendiente de A y B |
| 17 | Comparar de nuevo la foto de la V1 | Idéntica a la del paso 1 | Pendiente de los pasos anteriores |
| 18 | Medir memoria, CPU, disco y duración | Cabe en 6 vCPU y 6,84 GB | Pendiente |

## Documentación relacionada

- [Contratos de competición](../technical/competition-contracts.md)
- [Cómo se prueba](../development/testing.md)
- [Reglamento pendiente de decisión](../adr/ADR-037-reglamento-equipos-v11.md)
