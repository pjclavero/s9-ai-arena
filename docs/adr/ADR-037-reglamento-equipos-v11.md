# ADR-037 · Reglamento de equipos para V1.1: arranques fallidos, descalificados y partidas sin resultado

**Estado:** PROPUESTO, sin implementar (2027-01-01); pendiente de revisarlo con el operador, con los escenarios [A](#escenario-a) y [B](#escenario-b). Hoy rigen la [ADR-036](ADR-036-motor-0-6-0-descalificacion.md) y [TD-088](../roadmap/technical-debt.md#td-088) · **Ámbito previsto:** `apps/tournament-worker`, contrato, web y ayuda. El motor no cambia.

## Qué aprobó el operador

En concepto, para V1.1 y sin implementar todavía:

1. Un bot descalificado no obtiene puntos individuales por la victoria de sus compañeros.
2. Si un bot falla al arrancar por causa propia, el equipo continúa con los bots disponibles.
3. Si ningún bot de un equipo arranca, pierde por incomparecencia.
4. Si ninguno de los dos equipos puede jugar, no existe resultado deportivo.
5. Los fallos de infraestructura nunca penalizan deportivamente.

Lo demás de este documento es propuesta. Lo que falta por decidir está en [Decisiones para el operador](#decisiones-para-el-operador).

## Cómo funciona hoy

| Tema | Comportamiento actual | Dónde (en `apps/tournament-worker/src` si no se indica) |
|---|---|---|
| Culpa del arranque | Dos relojes por bot. Antes de la señal `ready`, la culpa es de la plataforma (30 s), salvo que el informe de arranque acuse al paquete del bot. Después ya corre el código del bot y la culpa es suya (5 s para conectarse) | `apps/bot-manager/src/startup-clock.ts`: `awaitAgentReady`, `classifyReport` |
| Un bot no arranca | Se espera a todos, pero sólo se usa el **primer** culpable: su equipo pierde sin jugar, aunque los demás estén listos. Si además hubo un fallo de plataforma, manda éste y se repite la batalla | `container-agents.ts`: `containerAgents`; `battle-runner.ts`: `makeRunBattleHandler` |
| Descalificación antes de lanzar (versión retirada, no elegible, sin presupuesto, artefacto no válido) | Ese bot no se lanza y **el equipo ya juega con menos**. Si queda un solo bando, gana por incomparecencia (`walkover`). Si no queda ninguno, **empate** | `battle-runner.ts`: `adminDisqualifications`; `engine-executor.ts`: `makeEngineExecutor` |
| Caída a mitad | 20 decisiones seguidas sin respuesta (unos 2 s) descalifican al bot, **sin mirar la causa**. El equipo sigue y pierde cuando caen todos | `apps/arena-engine/src/sim/battle.ts`: `step`; `sim/modes.ts`: `battleWinner` |
| Fallo de plataforma | Se reintenta con límite. Agotado, la batalla queda `failed`: sin puntos ni Elo | `errors.ts`; `queue.ts`: `failBattleInfrastructure` |
| Serie | Cuentan las victorias; luego, los puntos del marcador. Si sigue igualada: empate en liga, todos contra todos, suizo y equipos; en eliminatorias pasa el mejor cabeza de serie. Las partidas sin resultado no cuentan | `results.ts`: `seriesOutcome`, `settleMatch` |
| Elo | Por parejas de rivales, suma cero. El descalificado puntúa 0; si su equipo gana, queda «empatado» con cada rival y **puede subir** | `ratings.ts`: `outcomeScore`, `EloSystem`, `applyBattleRating` |
| Clasificación individual | Cada bot recibe el resultado del enfrentamiento de su equipo, **también el descalificado**. Se recalcula entera tras cada batalla oficial | `standings.ts`: `seasonTable`, `recomputeSeasonStandings` |
| Clasificación por equipos | 3, 1 o 0 puntos por enfrentamiento, sólo dentro de un torneo por equipos. No hay Elo ni ranking general de equipos | `results.ts`: `leagueTable` |
| Cuadros | El formato «por equipos» es todos contra todos. **Los cuadros eliminatorios son sólo de bots individuales** | `formats.ts`: `generateTeams` |

No existe ningún campo ni mecanismo de revisión de resultados (`results_revision` no aparece en el repositorio). Este diseño no lo necesita.

## Reglas propuestas

Definiciones:

- **Disponible:** el bot completó la conexión.
- **Ausente:** no arrancó por causa propia, o estaba descalificado antes de lanzar.
- **Sin resultado:** la partida no da victoria, derrota, empate, puntos ni Elo a nadie.

| Caso | Resultado de la partida | Para los bots implicados |
|---|---|---|
| Un bot o varios de un equipo no arrancan por causa propia | Se juega con los disponibles | Ausentes: descalificados |
| No arranca ninguno de un equipo | Pierde por incomparecencia, aunque al rival sólo le quede un bot | Ausentes: derrota. Rivales disponibles: victoria |
| No arranca ninguno de los dos equipos | **Sin resultado** (hoy gana uno) | Nadie suma ni resta |
| 1 contra 1, no arranca uno | Pierde por incomparecencia, como hoy | Derrota |
| 1 contra 1, no arranca ninguno | Sin resultado | Nadie suma ni resta |
| Práctica de varios bots, todos contra todos | Siguen los disponibles si quedan dos o más | Ausentes: descalificados |
| Un bot cae a mitad por causa propia | El equipo sigue, como hoy | Descalificado |
| Caen a mitad todos los de un equipo | Pierde en ese momento, como hoy | Derrota |
| Caen a mitad todos los de los dos equipos en el mismo tick | Empate, como hoy (ADR-036): la partida sí se jugó | Descalificados |
| Un descalificado iba ganando | En individual pierde. En equipo, sus puntos siguen en el marcador colectivo y el equipo puede ganar | El descalificado no recibe la victoria |
| Falla un bot por causa propia y otro por la plataforma | Manda la plataforma: se repite la batalla entera, con todos | Nadie es penalizado en ese intento |
| Causa dudosa al arrancar | Se repite una vez; si el mismo bot vuelve a fallar, es causa propia (**pendiente de la decisión 6**, que recomienda lo contrario) | Según la segunda vez |
| La plataforma falla hasta agotar los reintentos | Sin resultado, como hoy | Nadie es penalizado |

### De quién es la culpa

Sólo decide lo que observa la plataforma. Lo que diga el bot una vez arrancado nunca la exculpa: su código puede mentir. Es la regla actual de `classifyReport` y se mantiene.

| Causa | Señales |
|---|---|
| **Propia** | Informe de arranque contra su paquete o su código; su proceso termina después de `ready`; supera su límite de memoria; deja de responder a mitad sin prueba de fallo de la plataforma; versión retirada, suspendida, no elegible o fuera del presupuesto |
| **Plataforma** | No se pudo crear el contenedor o no llegó a `ready`; error de red, disco, base de datos o motor; prueba de fallo a mitad: el worker iba con retraso al perderse las respuestas, el contenedor lo paró la plataforma, o se cortaron a la vez bots de los dos bandos |
| **Dudosa** | No se conecta en 5 s, pero su proceso sigue vivo: puede ser código lento o una máquina saturada |

Dos cosas que hoy incumplen la regla 5 y habría que corregir:

- Un artefacto sin firma, sin contenido o alterado descalifica al bot (`apps/bot-manager/src/launch-verify.ts`). Su autor no puede provocarlo: debe ser fallo de plataforma. El artefacto sigue sin ejecutarse.
- A mitad de batalla no se mide el retraso del worker ni se busca la causa. Con prueba de plataforma, la batalla no cuenta: se repite una vez y, si se repite el fallo, queda sin resultado.

### Cómo se juega con menos bots

1. Se lanza a todos y se espera a todos, como hoy, pero se recogen **todos** los culpables.
2. Si quedan dos bandos, se para todo y **se vuelve a lanzar sin los ausentes**, por el mismo camino que ya usan los descalificados antes de lanzar. Si en el segundo arranque falla otro, se repite: cada vuelta quita al menos un bot o resuelve una duda, así que termina.
3. Si queda un bando, incomparecencia. Si no queda ninguno, sin resultado.

Coste: un arranque más en esos casos, y los bots sanos pueden arrancar dos veces para una misma batalla. Hay que decirlo en la guía.

## Series de varias partidas

- Cada partida se juzga por separado. **Una incomparecencia en la partida 2 de 3 da esa partida al rival**, no la serie. No suma puntos de marcador.
- Las versiones están congeladas: quien no arranca por un error de su código probablemente fallará en todas las partidas.
- Una partida sin resultado no cuenta y la serie se decide con las demás: un 1-0 con dos partidas sin resultado es victoria. **Pendiente de la decisión 7**, que recomienda repetirlas.
- Si ninguna tiene resultado, el enfrentamiento queda sin resultado.

**Qué significa «sin resultado» según el formato:**

| Formato | Por incomparecencia de los dos | Por la plataforma |
|---|---|---|
| Liga, todos contra todos, suizo y equipos | 0 puntos para ambos, en la columna «sin resultado». Hoy, si los dos estaban descalificados antes de lanzar, es empate con 1 punto | Igual: 0 puntos y no cuenta como jugado (como hoy) |
| Eliminatoria | **No pasa ninguno.** El siguiente rival avanza sin jugar. Si era la final, no hay campeón | **Se repite.** El cuadro espera hasta que el organizador la repita o decida que pase el mejor cabeza de serie. Hoy pasa directamente, y eso elimina al otro por un fallo ajeno |

En eliminatorias también se repite la partida que falló por la plataforma cuando la serie queda igualada sin ella.

## Elo

- **Descalificado o ausente cuyo equipo gana:** su Elo no cambia. Sus parejas se anulan **sin repartir su parte**, así que nadie gana ni pierde más por ello y la suma sigue siendo cero. Ejemplo, 2 contra 2 con K = 24: un descalificado de 800 puntos cuyo equipo gana a dos rivales de 1200 sube hoy 4,9; con esta regla, 0.
- **Si su equipo pierde o empata:** como hoy, cuenta como derrota.
- **Incomparecencia:** mueve el Elo como una derrota normal, igual que hoy. Si no lo moviera, no presentarse serviría para proteger el rating.
- **Sin resultado:** no mueve nada.

## Clasificaciones

- **Individual:** un bot recibe la victoria de su equipo en un enfrentamiento sólo si jugó sin ser descalificado al menos una de las partidas que el equipo ganó. Recibe el empate si jugó sin ser descalificado al menos una partida de la serie. Si no, se le anota una derrota, con 0 puntos y sin diferencia de marcador.
- **Por equipos:** sin cambios. Un equipo que gana con menos bots suma lo mismo.
- **Estadísticas:** un ausente aparece en la batalla como «no jugó» y no entra en las medias de daño o precisión. El motivo lo ven su dueño y el personal, como hoy.

## Compatibilidad con lo ya jugado

- **No se recalcula nada.** Resultados, Elo y clasificaciones anteriores se quedan como están.
- **Desde cuándo:** torneos y batallas de práctica **creados** después de desplegar V1.1. Un torneo ya creado termina con las reglas con las que nació, como en la [ADR-032](ADR-032-tamano-de-los-torneos.md).
- **Cómo se distingue:** un número de reglamento en la copia de reglas que ya guardan torneos y batallas (`sportingRules: 2`; ausente = 1). **Es imprescindible:** la clasificación se recalcula entera cada vez y, sin esa marca, la regla nueva cambiaría el pasado en silencio.
- **En una misma temporada** conviven los dos reglamentos: cada enfrentamiento puntúa con el suyo.
- **Cómo se ve:** la ficha del torneo y la de la batalla dicen qué reglamento usan; la ayuda explica los dos.
- **Vuelta atrás:** el worker anterior no conoce el final «sin resultado» por incomparecencia doble y lo contaría como empate. No se vuelve atrás con torneos del reglamento 2 en juego.

## Motor y replays

- **El motor sigue en 0.6.0.** Jugar con menos bots es una batalla con menos participantes, algo que ya admite. Todo lo demás lo decide el worker.
- **El hash sí es distinto** del que tendría la partida completa, porque el estado inicial es otro. No afecta a la verificación: cada replay guarda sus participantes reales y se comprueba contra sí mismo. Los anteriores no cambian.
- La grabación del arranque descartado se borra. Una incomparecencia no tiene replay, como hoy.

## Cambios previstos

| Parte | Cambio |
|---|---|
| Datos | En el resultado: `absent` (qué bots no jugaron, sin el motivo, que sigue en su diagnóstico privado) y un final nuevo, `no_contest` (ninguno se presentó), añadido a la lista única de `battle-end-reasons.ts`. En la copia de reglas: `sportingRules`. Migración sólo para el estado «por repetir» de un enfrentamiento |
| Contrato | Los mismos campos, todos añadidos; operación del organizador para repetir o dar paso. Versión menor nueva |
| Worker | Recoger todos los culpables y relanzar; duda y prueba de plataforma; cuadro sin ganador (hoy `resolveDependents` supone que siempre lo hay); Elo y clasificación según reglamento |
| Web | «Jugó con 3 de 4», «Incomparecencia», «Sin resultado» (por incomparecencia doble o por la plataforma); aviso y botones «Repetir» y «Dar paso» en el cuadro; reglamento visible |
| Ayuda | `docs/user`: ciclo de una batalla, torneos, ranking y estadísticas |

## Pruebas que lo demostrarían

1. Cada fila de la tabla de casos, con la base de datos y el motor reales. Además, en la CI con contenedores: 2 contra 2 con un bot que revienta al importar; juega el resto y su replay se verifica.
2. Un informe falso de plataforma enviado por el bot sigue siendo causa propia.
3. Causa propia y plataforma a la vez: se repite y nadie queda penalizado.
4. Duda: falla una vez y juega; falla dos veces y queda ausente.
5. Retraso provocado del worker a mitad de batalla: no cuenta.
6. Series: incomparecencia en la 2 de 3; una y varias partidas sin resultado; en los seis formatos, incluida la doble eliminación con un enfrentamiento sin ganador ni perdedor. El torneo siempre llega a su fin o a un «por repetir» visible.
7. Elo: la suma es cero y nadie sube estando descalificado, con ratings al azar.
8. Una temporada con torneos de los dos reglamentos: recalcular deja idénticas las filas del antiguo.
9. Mutaciones: quitar cada regla debe poner en rojo su prueba.

## Riesgos y abusos

| Riesgo | Respuesta |
|---|---|
| Fallar a propósito para no perder Elo | No sirve: la incomparecencia y la descalificación con derrota cuentan como derrota |
| Fingir un fallo de la plataforma cuando se va perdiendo | Sólo valen pruebas de la plataforma, y se repite una vez. Si el mismo bot aparece varias veces en batallas anuladas, aviso al administrador |
| Dos equipos de acuerdo para anular un enfrentamiento | 0 puntos para ambos y, en eliminatoria, no pasa ninguno |
| No presentarse para regalar Elo a un amigo | Ya es posible hoy perdiendo adrede. No se resuelve aquí |
| Provocar la duda siempre | Sólo da un segundo intento; con la recomendación de la decisión 6, hace falta además limitar los casos dudosos de cada versión |
| El segundo arranque alarga la cola y otro bot puede fallar en él | Se mide antes de activarlo; sólo ocurre cuando alguien no arranca |
| Un cuadro parado a la espera del organizador | Aviso visible y opción de dar paso |

## Alternativas descartadas

- **Dejar el vehículo del ausente parado hasta que el motor lo descalifique (2 s):** evita el segundo arranque, pero regala un blanco al rival y puede darle puntos.
- **Regla nueva dentro del motor (0.7.0):** obliga a mantener la verificación de dos versiones sin ganar nada.
- **Aplicarlo a lo ya jugado:** cambiaría clasificaciones que la gente ya ha visto.

## Tamaño por partes

Un PR por parte, en este orden. Nada se activa hasta la última.

| Parte | Contenido | Tamaño |
|---|---|---|
| 1 | Marca de reglamento, campos de resultado y contrato | Pequeño |
| 2 | Arranque: todos los culpables, relanzar, incomparecencia y sin resultado | Grande |
| 3 | Elo y clasificación individual | Mediano |
| 4 | Series y cuadros, con «por repetir» y su migración | Grande |
| 5 | Causa dudosa, artefactos y prueba de plataforma a mitad | Mediano |
| 6 | Web y ayuda; activar el reglamento 2 en lo que se cree | Mediano |

## Decisiones para el operador

| # | Pregunta | Recomendación | Alternativa |
|---|---|---|---|
| 1 | Eliminatoria que no se pudo jugar por culpa de la plataforma | Esperar y repetirla; el organizador puede dar paso al mejor cabeza de serie | Que pase siempre el mejor cabeza de serie, como hoy: el torneo no se para, pero el otro queda eliminado sin culpa |
| 2 | Eliminatoria en la que no se presenta ninguno | No pasa ninguno; una final así no tiene campeón | Que pase el mejor cabeza de serie, aunque no pudo jugar |
| 3 | El descalificado cuyo equipo gana | Derrota en su V-D-E, 0 puntos, y Elo sin cambios | Que ese enfrentamiento no aparezca en su V-D-E |
| 4 | No está claro de quién fue la culpa al arrancar | Repetir una vez; si falla otra vez el mismo bot, es suya | Culpar siempre al bot, como hoy |
| 5 | Desde cuándo se aplica | Sólo lo creado después de desplegar V1.1, sin recalcular | Al empezar una temporada nueva: más limpio, pero hay que esperar |
| 6 | [Dos fallos seguidos sin prueba de que la culpa sea del bot](#escenario-a) | Tratarlo como fallo de la plataforma: sin resultado en liga y repetición en eliminatoria, sin penalizar a nadie | Mantener la regla 4 de esta tabla: al segundo fallo del mismo bot, es suya |
| 7 | [Serie a medias por fallos de la plataforma](#escenario-b) | La serie sólo se decide si las partidas que faltan no pueden cambiar al ganador; si pueden, se repiten | Decidirla con las partidas jugadas, como se propone arriba y como ocurre hoy |

<a id="escenario-a"></a>
### Escenario A · Dos fallos seguidos sin prueba suficiente

Un bot no se conecta en 5 s, su proceso sigue vivo y no hay informe de error. Se repite y vuelve a pasar lo mismo.

- **Por qué es delicado:** la regla propuesta (pregunta 4) lo da por culpa suya, pero una máquina saturada puede fallar dos veces seguidas. Eso penalizaría a un bot por la infraestructura, y lo aprobado lo prohíbe.
- **El riesgo contrario:** si nunca se le culpa, un autor puede dejar su bot colgado a propósito para no perder.

| Opción | A favor | En contra |
|---|---|---|
| A1. Al segundo fallo, culpa del bot | Cierra el abuso y el torneo avanza | Puede castigar a un inocente |
| A2. Sin resultado y aviso al organizador, que decide (recomendada) | Nadie pierde sin pruebas | Alguien tiene que mirarlo |
| A3. Antes del segundo intento, arrancar un bot de control de la plataforma. Si el control falla, es la máquina; si arranca y el bot no, es el bot | Aporta la prueba que falta | Un arranque más; no cubre un fallo que afecte a un solo contenedor |

Con A2 o A3, el abuso se limita contando los casos dudosos de cada versión: a partir de un número, que también hay que decidir, la versión deja de poder inscribirse hasta revisarla.

<a id="escenario-b"></a>
### Escenario B · Serie disputada a medias

Serie al mejor de tres. A gana la primera; la segunda y la tercera se quedan sin resultado por la plataforma. Con la regla propuesta gana A por 1-0, aunque B podía haber ganado 2-1.

| Situación | ¿Puede cambiar el ganador? | Propuesta |
|---|---|---|
| 2-0 y falta la tercera | No | La serie vale |
| 1-0 y faltan una o dos | Sí: empate o 1-2 | Repetir las que faltan |
| 1-1 y falta la tercera | Sí | Repetir la que falta |
| 0-0 y faltan todas | Sí | Sin resultado; en eliminatoria, repetir |

- **Si al repetir vuelve a fallar:** la serie queda sin resultado y las partidas jugadas se conservan, con su replay, pero no reparten puntos de la serie. En eliminatoria, el cuadro espera al organizador.
- **Elo:** hoy se calcula por batalla, no por serie. Recomendación: las partidas que sí se jugaron siguen contando, porque su resultado es real; las que no, no mueven nada.
- **Para evitar abusos:** esto sólo se aplica a partidas sin resultado por la plataforma. Una incomparecencia sigue siendo una partida perdida.
