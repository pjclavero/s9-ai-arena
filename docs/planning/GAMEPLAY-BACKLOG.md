# Mejoras de juego

| | |
|---|---|
| **Fecha** | 2027-01-01 |
| **Commit de referencia** | `9c37f683` |
| **Estado** | Propuesta para decidir. Nada implementado |
| **Alcance** | Motor, equipamiento, sensores, modos, mapas y herramientas para autores de bots |
| **Evidencias** | [ENGINE-CAPABILITIES.md](ENGINE-CAPABILITIES.md), con `ruta:línea` y mediciones |
| **Dependencias** | Lo marcado con ⚙ cambia la simulación: exige versión nueva del motor y decidir qué pasa al verificar los replays anteriores ([ADR-026](../adr/ADR-026-anuncios-sin-efecto.md)) |
| **Trabajo pendiente** | Las seis decisiones del final |
| **Criterios de aceptación** | Cada mejora tiene el suyo en su tabla |

## Orden recomendado

1. **Corregir primero lo que engaña** (J-01 a J-08). Es poco trabajo y evita equilibrar el juego sobre datos falsos.
2. **Agrupar los cambios del motor en una sola versión.** Cada versión nueva obliga a pensar en los replays y a repetir el equilibrio.
3. **Dar herramientas a los autores** (J-11 a J-15) antes que piezas nuevas. Hoy nadie puede probar en casa su propio vehículo.
4. **Después, piezas y modos nuevos,** empezando por los que ya tienen diseño.

Dos cosas pueden adelantarse porque no tocan el motor: un mapa de serie para control de zona (J-20) y los textos equivocados (J-08).

**Origen:** *Recuperada* sale de un documento del proyecto. *Propuesta* es de esta auditoría.
**Tamaño:** S, M, L o XL. **Prioridad:** de P0 (grave) a P4 (opcional).

## A. Corregir lo que no hace lo que dice

| Id | Mejora | Origen | Depende de | Prioridad y tamaño | Se acepta cuando |
|---|---|---|---|---|---|
| J-01 ⚙ | Que un disparo a través de un compañero siga viendo lo que hay detrás | Propuesta | — | P2 · S | Un enemigo o un muro pegado al compañero recibe el impacto a cualquier distancia, con las dos armas. La prueba falla con el código actual |
| J-02 ⚙ | Cadencia de la ametralladora 2: que mejore de verdad o que no se anuncie | Propuesta | Decisión 1; J-09 si cambia el daño | P2 · S | El daño por segundo medido es el anunciado. Ninguna pieza lleva una recarga que no sea múltiplo de 3, o el motor dispara entre decisiones |
| J-03 | Velocidad y giro anunciados iguales a los reales | Propuesta | Decisión 2 | P2 · S | Una prueba mide los tres chasis y coincide con el catálogo con un margen del 2 % |
| J-04 | Zonas y bases poligonales en su sitio | Propuesta | — | P2 · S | Un polígono importado se juega donde se dibujó, o el validador impide publicarlo con un motivo claro |
| J-05 | Cajas giradas y muros poligonales fieles | Propuesta | J-04 | P3 · M ⚙ | Lo que bloquea coincide con lo que se ve, o el editor lo avisa |
| J-06 ⚙ | Decidir qué son los restos de un vehículo | Propuesta | Decisión 3 | P3 · S | La regla está escrita y probada, y un impacto en un resto no cuenta como acierto |
| J-07 ⚙ | Blindaje para el chasis ligero | Recuperada en parte: [Balance v1](../balance/v1.md) lo reconoce | J-09 | P3 · S | Hay al menos una pieza que cabe en cada lado, o se retiran esas ranuras en una versión nueva del chasis |
| J-08 | Corregir las guías: giro de torreta, `round_ending`, sensores y banderas, ruido propio, munición perforante | Propuesta | — | P3 · S | Cada frase de la tabla de contradicciones está corregida |

## B. Base para equilibrar

| Id | Mejora | Origen | Depende de | Prioridad y tamaño | Se acepta cuando |
|---|---|---|---|---|---|
| J-09 | Banco de equilibrio por equipos y con objetivos | Recuperada: [Balance v1](../balance/v1.md) recomienda probar equipos antes de tocar más cifras; [Dosier](../history/planes/Dosier_tareas_S9_AI_Arena.md) (T3.4) | J-01, J-02 | P3 · M | Un informe repetible con 2 contra 2 y 4 contra 4, en un mapa con muros y con más de un tipo de bot |
| J-10 | Que las pruebas del catálogo detecten **valores** sin efecto | Propuesta | — | P3 · S | Pasar la recarga de 6 a 5 hace fallar la prueba |

## C. Herramientas para quien escribe bots

| Id | Mejora | Origen | Depende de | Prioridad y tamaño | Se acepta cuando |
|---|---|---|---|---|---|
| J-11 | Simulador local con el loadout propio y un mapa descargado | Propuesta | — | P2 · M | Con el fichero que exporta la web, el simulador da el mismo resultado que la batalla equivalente de la plataforma |
| J-12 | Simulador local por equipos y en lote | Propuesta | J-11 | P3 · M | Se lanzan 100 batallas de 2 contra 2 y sale un resumen de victorias |
| J-13 | Comparar dos versiones del mismo bot | Recuperada: [TD-037](../roadmap/technical-debt.md#td-037) | J-12 si es local | P3 · M | El dueño enfrenta dos versiones y ve quién gana más, sin tocar la clasificación |
| J-14 | Tipos completos en Python | Propuesta | [TD-089](../roadmap/technical-debt.md#td-089) | P3 · M | Los tipos se generan del contrato, y una prueba falla si falta un campo |
| J-15 | Errores claros en los SDK: función asíncrona en JavaScript; mapa o rival mal escrito en Python | Propuesta | — | P3 · S | Los tres casos dan un mensaje en vez de seguir en silencio |
| J-16 | SDK de Java y .NET, con pruebas de certificación | Recuperada: [pendientes](../roadmap/pending-features.md#pendientes); [Dosier](../history/planes/Dosier_tareas_S9_AI_Arena.md) (E5.M) | J-14 | P4 · XL | Un bot en ese lenguaje supera la misma batería que Python y JavaScript |
| J-17 | Memoria pequeña entre batallas | Propuesta | Revisión de seguridad; decisión 4 | P4 · L | El bot lee al empezar lo que guardó. Cada versión sólo ve lo suyo, con tope de tamaño, y el replay sigue siendo verificable |
| J-18 | Cumplir o retirar lo que el protocolo anuncia: `staticGeometry`, `round_ending`, `contested`, `captureProgress` y `out_of_range` | Propuesta. El esquema ya los declara | — | P3 · M | Cada campo se envía y tiene prueba, o desaparece del contrato y de la guía |
| J-19 | Dar en la bienvenida las reglas que faltan: bandera, prórroga, desempate, radio de las bases y puntos por zona | Propuesta | — | P3 · S | Un bot puede jugar bandera sin valores escritos a mano |

## D. Modos y mapas

| Id | Mejora | Origen | Depende de | Prioridad y tamaño | Se acepta cuando |
|---|---|---|---|---|---|
| J-20 | Un mapa de serie con zona de captura | Recuperada en parte: [Modos](../technical/game-modes.md) señala que no hay ninguno | — | P2 · S | Una instalación nueva puede jugar control de zona sin crear un mapa |
| J-21 | Control de zona y rey de la colina como conjuntos oficiales y en personalizado | Propuesta. El motor ya los juega | J-20 | P3 · M | Se eligen en «Nueva batalla» con resumen de reglas y desempate. La meta de la colina no se alcanza en 3 segundos |
| J-22 | Bandera y zona en torneos | Recuperada: [TD-070](../roadmap/technical-debt.md#td-070) | J-20 para zona | P3 · L | Un torneo de cada modo llega al final con sus puntos |
| J-23 | Final deportivo para la bandera: salida del bloqueo y límite de la prórroga | Propuesta. Cerca de [TD-093](../roadmap/technical-debt.md#td-093) | Decisión 5 | P3 · M ⚙ | Ninguna partida con bots activos termina en el corte técnico. Si lo hace, el bot recibe «sin resultado» y no «derrota» |
| J-24 | Último en pie, dominación y juggernaut en la plataforma | Recuperada: [R3.8](../history/rondas/ronda2/reportes/R3.8-modos-baratos.md) los dejó sólo en el motor | J-20; cambios en protocolo, BD y web | P4 · L | Se crean, se ven y dan estadísticas como los demás |
| J-25 | Terreno con velocidad distinta | Recuperada en parte: el esquema de mapas ya lo declara | J-03 | P4 · M ⚙ | Cruzar barro frena lo anunciado, y el bot puede saberlo |
| J-26 | Muerte súbita o fin anticipado sin munición | Recuperada: [Modos](../technical/game-modes.md) (`ammoExhaustionPolicy`) | — | P4 · M ⚙ | Una partida sin reaparición y sin balas no espera en vano al reloj |
| J-27 | Reglamento de equipos | Recuperada: [ADR-037](../adr/ADR-037-reglamento-equipos-v11.md), aprobado en concepto | Decisiones del propio ADR | P2 · L | La del ADR |

## E. Equipamiento y sensores

| Id | Mejora | Origen | Depende de | Prioridad y tamaño | Se acepta cuando |
|---|---|---|---|---|---|
| J-28 ⚙ | Penetración real de la munición perforante | Recuperada: [contratos v2](../technical/engine-v2-contracts.md) §6 | J-09 | P3 · S | Contra blindaje hace más daño que otra munición de igual base; sin blindaje, no |
| J-29 ⚙ | Visión compartida de equipo | Recuperada: [pendientes](../roadmap/pending-features.md#vision-compartida) | J-09 | P3 · M | Un aliado recibe el contacto de otro, y una prueba demuestra que nada llega al rival |
| J-30 ⚙ | Primera utilidad: reparación | Recuperada: [pendientes](../roadmap/pending-features.md#utilidades) | J-09 | P3 · L | Se monta en la ranura de minas, tiene coste y límite, y sale en las estadísticas |
| J-31 ⚙ | Humo e inhibidor | Recuperada: [contratos v2](../technical/engine-v2-contracts.md) §9 | J-30 | P4 · L | Cada uno afecta sólo a los sensores o a la radio que declara |
| J-32 ⚙ | Detonación a distancia y armas guiadas | Recuperada: [contratos v2](../technical/engine-v2-contracts.md) §10 y §11 | J-30; protocolo `arena/2` | P4 · XL | Las de su diseño |
| J-33 ⚙ | Segunda arma o segunda munición | Propuesta. El motor ya admite varias armas | J-09 | P4 · M | Un chasis lo ofrece y el bot elige en cada disparo |
| J-34 ⚙ | Puntos de recarga en el mapa | Propuesta | J-09; editor de mapas | P4 · L | El bot sabe dónde están y recuperar munición exige ir |
| J-35 ⚙ | Energía que importe: coste por moverse y penalización a cero | Recuperada en parte: [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) (D7) | J-09; decisión 6 | P3 · M | Elegir generador o batería cambia cómo se juega, medido en el banco |
| J-36 ⚙ | Radio que exige receptor operativo | Recuperada: [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) (D8) | — | P3 · S | Un compañero sin radio, o con ella rota, no recibe. La guía ya avisa del cambio |
| J-37 ⚙ | Sensores más informativos: ignorar el ruido propio, distinguir mina de vehículo y ver quién lleva la bandera | Propuesta | J-09 | P3 · M | Cada dato nuevo tiene una prueba de que no revela nada fuera del alcance |
| J-38 ⚙ | Inercia de giro | Recuperada: [ADR-000](../adr/ADR-000-decisiones-fundacionales.md) (D3) | J-03, J-09 | P4 · S | El chasis pesado tarda más en empezar a girar que el ligero |
| J-39 ⚙ | Daño o aviso al chocar | Propuesta | J-09 | P4 · M | Una embestida tiene un efecto escrito, y el bot recibe un aviso |

## Lo que no se propone

- **Sobrecalentamiento y recarga de armas.** Fuera del modelo por [ADR-000](../adr/ADR-000-decisiones-fundacionales.md).
- **Cambiar la versión del motor de física.** Sólo con una evaluación aparte ([descartadas](../roadmap/pending-features.md#descartadas-por-decisión)).
- **Dejar que el personalizado cambie física, daño o vida.** Lo prohíbe una decisión del propietario (`CUSTOM_FORBIDDEN_FIELDS` en `packages/game-rules/battle-rules.ts`).
- **Entrenar bots en el servidor.** Gastaría los recursos de las batallas. Mejor en el ordenador de cada autor (J-12).

## Decisiones para el propietario

1. **Ametralladora versión 2.** ¿Se corrige el texto (90 de daño por segundo) o se le da una ventaja real de cadencia? Recomendación: corregir el texto. El equilibrio medido ya incluye el valor real.
2. **Velocidad.** ¿Se cambia el motor para alcanzar lo anunciado, o se publica lo real? Recomendación: publicar lo real. No toca la simulación ni los replays.
3. **Restos.** ¿Desaparecen, son cobertura permanente o se pueden destruir? Recomendación: que desaparezcan al poco tiempo. Hoy pueden tapar un pasillo toda la partida.
4. **Memoria entre batallas.** ¿Interesa? Hace que el orden de las partidas influya en un torneo.
5. **Bandera.** ¿Qué pasa si la prórroga se alarga? Opciones: dejar de exigir la bandera propia en la base o poner un límite con empate.
6. **Energía.** ¿Debe limitar de verdad, o es aceptable que casi no cuente?
