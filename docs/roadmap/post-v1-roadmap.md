# Roadmap posterior a la V1

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683` (aplicación auditada: `4f8116e3`)
- **Estado:** propuesta; **ninguna versión está autorizada todavía**
- **Alcance:** V1.1 a V1.6
- **Evidencias:** [backlog maestro](../planning/MASTER-BACKLOG.md)
- **Dependencias:** las decisiones del propietario del final
- **Trabajo pendiente:** empezar por V1.1 cuando se autorice
- **Criterios de aceptación:** cada versión tiene los suyos

Este documento dice el orden y el porqué. El detalle de cada tarea está en el [backlog maestro](../planning/MASTER-BACKLOG.md), que es la única lista.

| Versión | Objetivo | Tareas | P1 | P2 |
|---|---|---|---|---|
| [V1.1](#v11) | Administración, limpieza, correcciones y reglamento | 67 | 5 | 34 |
| [V1.2](#v12) | Seguridad, aislamiento, instalación y recuperación | 61 | 17 | 20 |
| [V1.3](#v13) | Motor, sensores, equipamiento y capacidades de los bots | 22 | 0 | 4 |
| [V1.4](#v14) | Jugabilidad, mapas y competiciones | 28 | 0 | 3 |
| [V1.5](#v15) | Evolución visual y visor | 10 | 0 | 0 |
| [V1.6](#v16) | Streaming V2 y realización automática | 8 | 0 | 0 |

Otras 7 ideas no tienen versión asignada. La tabla es la de la auditoría: de la V1.1 ya se han completado dos (MB-007 y MB-060), y quedan 65, con 4 P1 y 33 P2.

## Cambios respecto al orden inicial

1. **Renovar Node no puede esperar al final de V1.2.** Los bots se ejecutan con Node 20, sin soporte desde abril de 2026, y los servicios con Node 22, que lo pierde el 30 de abril de 2027 ([MB-078](../planning/backlog/v1-2.md#mb-078), [MB-079](../planning/backlog/v1-2.md#mb-079)).
2. **Las zonas mal colocadas pasan a V1.1** ([MB-018](../planning/backlog/v1-1.md#mb-018)). Es un fallo del juego, no una mecánica nueva, aunque esté en el motor.
3. **Los fallos visuales pequeños pasan a V1.1** ([MB-019](../planning/backlog/v1-1.md#mb-019), [MB-031](../planning/backlog/v1-1.md#mb-031), [MB-033](../planning/backlog/v1-1.md#mb-033)). V1.5 queda para el rediseño.
4. **V1.3 debe ir antes que V1.4.** Equilibrar modos y torneos sobre una cadencia o una velocidad que no es la anunciada obligaría a repetir el trabajo.
5. **Los límites de uso por cuenta van en V1.2**, junto al resto de requisitos para abrir. Con cuentas de confianza no corren prisa.

Si no se piensa abrir al público, V1.2 puede reducirse a Node, copias e instalación, y V1.3 adelantarse.

## V1.1

**Qué resuelve.** Hoy las pruebas y el juego real comparten clasificación, y no hay forma de apartar nada. Además hay listas que se cortan en 20 elementos.

Se propone en cinco lotes, cada uno entregable por separado:

| Lote | Contenido | Tareas |
|---|---|---|
| A | Temporadas y limpieza | 10 |
| B | Fallos y huecos que se notan al usar la web | 26 |
| C | Reglamento e integridad de resultados | 7 |
| D | Replays, grabaciones y emisión | 14 |
| E | Operación y auditoría | 10 |

Orden propuesto: B, A, C, D y E. El lote B son arreglos pequeños que se notan enseguida. El A necesita decidir antes qué se hace con las pruebas.

**Se cierra cuando** se abre una temporada desde la web, la clasificación oficial sólo contiene juego real, todas las listas enseñan todo y un fallo de la plataforma no penaliza a ningún bot.

## V1.2

**Qué resuelve.** Lo que hace falta antes de admitir a desconocidos. La tarea grande es separar los procesos que hablan con los bots de los que tienen acceso a la base de datos ([MB-084](../planning/backlog/v1-2.md#mb-084)). También la renovación de Node, los ensayos de recuperación ([MB-102](../planning/backlog/v1-2.md#mb-102)) y la instalación desde cero ([MB-101](../planning/backlog/v1-2.md#mb-101)).

**Se cierra cuando** se cumplen los requisitos de [PUBLIC-READINESS](../planning/PUBLIC-READINESS.md). Cerrar V1.2 no abre la plataforma: la apertura la autoriza el propietario.

## V1.3

**Qué resuelve.** Que el motor haga lo que anuncia: disparos a través de compañeros ([MB-131](../planning/backlog/v1-3.md#mb-131)), cadencia ([MB-132](../planning/backlog/v1-3.md#mb-132)) y velocidad ([MB-134](../planning/backlog/v1-3.md#mb-134)). Después, mejores herramientas para probar bots en local ([MB-133](../planning/backlog/v1-3.md#mb-133)) y piezas nuevas.

**Se cierra cuando** cada propiedad del catálogo tiene un efecto medido o no se anuncia, y los replays anteriores siguen reproduciéndose.

## V1.4

**Qué resuelve.** Más formas de jugar: un mapa de serie con zona ([MB-155](../planning/backlog/v1-4.md#mb-155)), bandera y zona en torneos ([MB-165](../planning/backlog/v1-4.md#mb-165)) y gestión de torneos en marcha ([MB-158](../planning/backlog/v1-4.md#mb-158), [MB-153](../planning/backlog/v1-4.md#mb-153), [MB-154](../planning/backlog/v1-4.md#mb-154)).

**Se cierra cuando** cada modo anunciado llega al final en un torneo completo, con su desempate.

## V1.5

**Qué resuelve.** La imagen del juego: siluetas ([MB-184](../planning/backlog/v1-5.md#mb-184)), efectos ([MB-185](../planning/backlog/v1-5.md#mb-185)) y daño visible ([MB-186](../planning/backlog/v1-5.md#mb-186)). Ver [VISUAL-ROADMAP](../planning/VISUAL-ROADMAP.md).

**Se cierra cuando** los cambios están en la web y en el vídeo grabado, sin más fotogramas perdidos que antes y sin enseñar el equipamiento rival.

## V1.6

**Qué resuelve.** Un programa de emisión estable ([MB-192](../planning/backlog/v1-6.md#mb-192)) y plano automático ([MB-195](../planning/backlog/v1-6.md#mb-195)). Ver [STREAMING-ROADMAP](../planning/STREAMING-ROADMAP.md).

**Se cierra cuando** una emisión de varias horas encadena batallas sin cortes y con los recursos actuales.

## Decisiones del propietario

| Decisión | Afecta a | Propuesta |
|---|---|---|
| Qué se hace con las pruebas | V1.1, lote A | Dejar la temporada actual como temporada de pruebas y abrir una oficial vacía. No se borra nada |
| Las siete decisiones del [reglamento de equipos](../adr/ADR-037-reglamento-equipos-v11.md) | V1.1, lote C | Aprobarlas antes de programar |
| Las seis preguntas del [motor y la jugabilidad](../planning/GAMEPLAY-BACKLOG.md#decisiones-para-el-propietario) | V1.3 y V1.4 | Están junto a cada pregunta |
| Silueta decorativa o clase real a la vista del rival | V1.5 | Decorativa: no revela información |
| Abrir al público o seguir en privado | Tamaño de V1.2 | Seguir en privado hasta cerrar V1.2 |
| Licencia del repositorio | [MB-064](../planning/backlog/v1-1.md#mb-064) | Elegir una antes de invitar a autores de bots |
