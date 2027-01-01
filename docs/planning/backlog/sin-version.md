# Backlog sin versión · Ideas sin versión asignada

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683` (aplicación auditada: `4f8116e3`)
- **Estado:** pendiente de empezar
- **Alcance:** las tareas asignadas a esta versión
- **Evidencias:** en cada ficha
- **Dependencias:** en cada ficha
- **Trabajo pendiente:** todo lo listado
- **Criterios de aceptación:** los de cada ficha

Volver al [backlog maestro](../MASTER-BACKLOG.md).

<a id="mb-199"></a>

## MB-199 · Imágenes con base común y código precompilado

Una etapa común para los servicios Node y arranque con JavaScript ya compilado

- **Problema:** Cada servicio repite la capa de dependencias y mantiene un compilador residente
- **Clase y prioridad:** Optimización, P4
- **Estado actual:** Pendiente
- **Evidencia:** Dockerfiles de infrastructure/docker; arranque con tsx
- **Origen:** Fase 9 · arquitectura
- **Deuda relacionada:** sin ficha
- **Dependencias:** ninguna conocida
- **Tamaño y riesgo:** L; Medio: cambia el arranque de todos los servicios
- **Recursos:** Unos 60 MiB en tres servicios (estimado); disco por recalcular
- **Experiencia de uso:** Ninguno
- **Cambia:** base de datos no, API no, web no
- **Pruebas:** Arranque de cada imagen y E2E
- **Se cierra cuando:** Memoria y disco medidos antes y después

<a id="mb-200"></a>

## MB-200 · SDK de Java y .NET, con pruebas de certificación

SDK de Java y .NET, con pruebas de certificación. Ficha J-16 de GAMEPLAY-BACKLOG.md.

- **Problema:** Sólo hay dos lenguajes. Java y .NET son un README.
- **Clase y prioridad:** Función nueva, P4
- **Estado actual:** Sólo documentado
- **Evidencia:** sdks/java/README.md; sdks/dotnet/README.md; sdks/dotnet y sdks/java sólo contienen README.md
- **Origen:** Recuperada: pendientes; Dosier (E5.M); pending-features.md
- **Deuda relacionada:** sin ficha
- **Dependencias:** [MB-140](v1-3.md#mb-140)
- **Tamaño y riesgo:** XL; Medio: más imágenes que mantener y proteger
- **Recursos:** Más disco por cada imagen
- **Experiencia de uso:** Baja hoy
- **Cambia:** base de datos sí, API sí, web sí
- **Pruebas:** Batería de certificación común
- **Se cierra cuando:** Un bot en ese lenguaje supera la misma batería que Python y JavaScript. Además: un bot en cada lenguaje publica y juega.

<a id="mb-201"></a>

## MB-201 · Memoria pequeña entre batallas

Memoria pequeña entre batallas. Ficha J-17 de GAMEPLAY-BACKLOG.md.

- **Problema:** Cada batalla empieza de cero.
- **Clase y prioridad:** Investigación, P4
- **Estado actual:** Pendiente
- **Evidencia:** apps/bot-manager/src/docker-proxy.ts:929-935
- **Origen:** Propuesta
- **Deuda relacionada:** sin ficha
- **Dependencias:** revisión de seguridad; decisión 4 de jugabilidad
- **Tamaño y riesgo:** L; Alto: seguridad, justicia deportiva y replays
- **Recursos:** Disco por versión, con tope
- **Experiencia de uso:** Media
- **Cambia:** base de datos sí, API sí, web sí
- **Pruebas:** Aislamiento entre bots, tope y replay verificable
- **Se cierra cuando:** El bot lee al empezar lo que guardó. Cada versión sólo ve lo suyo, con tope de tamaño, y el replay sigue siendo verificable

<a id="mb-202"></a>

## MB-202 · Humo e inhibidor

Humo e inhibidor. Ficha J-31 de GAMEPLAY-BACKLOG.md. Cambia la simulación: exige versión nueva del motor.

- **Problema:** No hay guerra electrónica ni ocultación.
- **Clase y prioridad:** Función nueva, P4
- **Estado actual:** Diseñado, sin implementar
- **Evidencia:** docs/technical/engine-v2-contracts.md §9
- **Origen:** Recuperada: contratos v2 §9
- **Deuda relacionada:** sin ficha
- **Dependencias:** [MB-145](v1-3.md#mb-145)
- **Tamaño y riesgo:** L; Alto: afecta a todos los sensores
- **Recursos:** Más cálculo por tick, por medir
- **Experiencia de uso:** Alta
- **Cambia:** base de datos no, API no, web sí
- **Pruebas:** Cada efecto en cada sensor
- **Se cierra cuando:** Cada uno afecta sólo a los sensores o a la radio que declara

<a id="mb-203"></a>

## MB-203 · Detonación a distancia y armas guiadas

Detonación a distancia y armas guiadas. Ficha J-32 de GAMEPLAY-BACKLOG.md. Cambia la simulación: exige versión nueva del motor.

- **Problema:** Sólo hay proyectiles rectos y minas de contacto.
- **Clase y prioridad:** Función nueva, P4
- **Estado actual:** Diseñado, sin implementar
- **Evidencia:** docs/technical/engine-v2-contracts.md §10-§11,§14
- **Origen:** Recuperada: contratos v2 §10 y §11; #266 fases 8 a 14
- **Deuda relacionada:** sin ficha
- **Dependencias:** [MB-145](v1-3.md#mb-145); protocolo arena/2
- **Tamaño y riesgo:** XL; Alto: protocolo nuevo
- **Recursos:** Por medir
- **Experiencia de uso:** Media
- **Cambia:** base de datos no, API sí, web sí
- **Pruebas:** Las del contrato
- **Se cierra cuando:** Las de su diseño. Además: una variante nueva no exige tocar el motor.

<a id="mb-204"></a>

## MB-204 · Inercia de giro

Inercia de giro. Ficha J-38 de GAMEPLAY-BACKLOG.md. Cambia la simulación: exige versión nueva del motor.

- **Problema:** El giro es inmediato. Medido: giro completo en la primera decisión.
- **Clase y prioridad:** Mejora, P4
- **Estado actual:** Pendiente
- **Evidencia:** apps/arena-engine/src/sim/physics.ts:208
- **Origen:** Recuperada: ADR-000 (D3)
- **Deuda relacionada:** sin ficha
- **Dependencias:** [MB-134](v1-3.md#mb-134); [MB-151](v1-3.md#mb-151)
- **Tamaño y riesgo:** S; Medio: todos los bots apuntan distinto
- **Recursos:** Ninguno
- **Experiencia de uso:** Baja
- **Cambia:** base de datos no, API no, web no
- **Pruebas:** Tiempo hasta el giro máximo por chasis
- **Se cierra cuando:** El chasis pesado tarda más en empezar a girar que el ligero

<a id="mb-205"></a>

## MB-205 · Daño o aviso al chocar

Daño o aviso al chocar. Ficha J-39 de GAMEPLAY-BACKLOG.md. Cambia la simulación: exige versión nueva del motor.

- **Problema:** Chocar no tiene consecuencias ni se avisa.
- **Clase y prioridad:** Función nueva, P4
- **Estado actual:** Pendiente
- **Evidencia:** apps/arena-engine/src/sim/physics.ts:113-118; packages/protocol/schemas/event.schema.json
- **Origen:** Propuesta
- **Deuda relacionada:** sin ficha
- **Dependencias:** [MB-151](v1-3.md#mb-151)
- **Tamaño y riesgo:** M; Medio
- **Recursos:** Bajo
- **Experiencia de uso:** Media
- **Cambia:** base de datos no, API no, web sí
- **Pruebas:** Choque a varias velocidades
- **Se cierra cuando:** Una embestida tiene un efecto escrito, y el bot recibe un aviso
