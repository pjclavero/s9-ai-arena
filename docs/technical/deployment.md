# Mapas, bandos y despliegue

Cómo se elige el mapa y el bando de cada juego y dónde sale cada bot. Contrato común: [competition-contracts.md](competition-contracts.md). Uso: [formaciones](../user/maps.md#formaciones-de-salida).

**Estado:** en desarrollo (v1x, equipo E). Un torneo sin política de mapas ni formaciones se juega como en la V1.

## Piezas

| Fichero de `packages/competition` | Qué hace | Navegador |
|---|---|---|
| `formation.ts` | Geometría, formas de manual, validación, fichero de intercambio | sí |
| `map-policy.ts` | Política de mapas del torneo y preferencias: tipos y validación | sí |
| `deployment.ts` | Coloca las formaciones en el mapa de la batalla | no |
| `map-selection.ts` | Decide mapa y bando de cada juego de un enfrentamiento | no |
| `hash.ts` | Huellas y sorteos con semilla | no |
| `sides.ts` | Qué equipo del motor es el local de un juego | sí |

Todas son funciones puras: la misma entrada da la misma salida.

## Zona de salida

Un mapa no declara zonas: se calcula una por bando.

- **Centro:** la media de sus salidas.
- **`forward`:** hacia el centro de las salidas rivales.
- **`right`:** `forward` + 90° (`-sin`, `cos`). Es la derecha tal como dibuja la web, que pinta `y` hacia abajo.
- **Radio:** 12 m, o un tercio de la distancia al rival si es menor. Así dos zonas nunca se tocan.

## Encaje en el mapa

1. Sale donde se pidió si cabe (1 m de hueco, la regla `isClearOfMap` del motor), está en la zona y puede salir de ahí.
2. Si no, en el punto válido más cercano de una rejilla de medio metro.
3. Si no hay, en una salida del mapa de su bando que esté libre y con hueco.
4. Si tampoco, **todo el bando** sale como en la V1.

Primero se coloca quien cabe donde pidió: un recolocado no le quita el sitio. «Puede salir» quiere decir que hay camino sin cruzar muros hasta una salida del mapa, o hasta la celda libre más cercana si la salida está pegada a un muro; las cajas no cuentan, porque se rompen. Cada bando se resuelve sin mirar al otro. Cada cambio queda en `adjustments` con su motivo.

La torreta sale orientada sin pasar del arco de su montura.

## Elección del mapa

| Política | Cómo |
|---|---|
| `fixed` | Siempre el mismo |
| `draw` | Sorteo sin repetir dentro del enfrentamiento mientras queden mapas |
| `rotation` | Lista barajada una vez; toda la jornada juega lo mismo y no se repite hasta dar la vuelta |
| `per_round` | Uno por jornada |
| `home_choice` | El favorito del local, o por turnos (`chooser: alternate`) |
| `veto` | Vetos y elecciones por turnos; con juegos impares el último que queda es el desempate |
| `generated` | Uno nuevo por juego, del generador vigente |

Mejor de tres con siete mapas: dos vetos, dos elecciones, dos vetos y desempate. Empieza quien diga el sorteo.

Nadie elige en directo: valen las preferencias guardadas (`favourites`, `vetoes`, `side`). A quien no dejó ninguna se le elige por sorteo.

## Bandos

| Política | Cómo |
|---|---|
| `fixed` | El local siempre en el bando A (rojo) |
| `draw` | Sorteo por juego |
| `swap` | Rojo en los impares, azul en los pares (la regla de la V1) |
| `home_away` | En liga, rojo en casa. Sin partido de vuelta, media serie en cada bando |
| `opponent_of_map_choice` | Elige quien no eligió el mapa; sin preferencia o en el desempate, sorteo |

`red` es el equipo `A` del motor: le toca el primer grupo de salidas del mapa.

## Traza

`MapDecision.trace` guarda cada paso (`veto`, `pick`, `pick_by_draw`, `decider`, `side_choice:blue`…) y quién lo dio. Con la semilla y las preferencias se puede repetir la decisión.

## En el motor y en el replay

- El motor recibe la salida ya resuelta (`initialPoses`): una por bot, o ninguna. Si no vale, la batalla no arranca.
- `Battle.defaultStarts(config)` dice dónde saldría cada bot sin despliegue y cuánto gira su torreta.
- El replay guarda la **salida real**, no la formación pedida. `verify` parte de ella.
- Las reapariciones usan las salidas del mapa.
- Por qué no sube la versión del motor: [ADR-039](../adr/ADR-039-salida-inicial-en-el-motor.md).

## Dónde se guarda

Migración `043_deployment`:

| Tabla | Qué lleva |
|---|---|
| `formations` | Formaciones de una persona o de un equipo |
| `tournament_map_policies` | Política del torneo, semilla de los sorteos (`nonce`) y su huella (`commitment`) |
| `tournament_setups` | Por participante: preferencias y **copia** de las formaciones elegidas |
| `map_decisions` | Decisión de cada juego (puerto `mapDecision`) |
| `battle_deployments` | Salida real de cada batalla (puerto `deployment`) |

- `battles.home_team` dice qué equipo es el local; vacío, manda la paridad del juego, como en la V1. Quien calcule un resultado por bandos usa `homeTeamOf` (`sides.ts`), nunca la paridad: con otro reparto daría la victoria a quien no es.
- Política y preparación se cambian hasta cerrar las inscripciones, con el torneo bloqueado. Después, `deployment_locked`.
- La preparación de un equipo la cambia su capitán; los demás miembros la ven (`captainOnly`).
- De la política sólo se guardan los campos de la elegida (`cleanMapPolicy`). Los de otra se validan igual: si están mal, se rechaza.
- Sin fila en `tournament_map_policies`, el calendario sigue el camino de la V1.

## Quién hace qué

1. **Al programar** (`materializeBattles`), el worker decide la serie entera y la guarda en la misma transacción.
2. **Al empezar** (`claimBattle`), una batalla con mapa secreto recibe su mapa en la misma transacción que la reserva.
3. **Antes de crear el motor** (`deployBattle`), se juntan las formaciones de los dos bandos, se adaptan y se guarda la salida. Repetir la batalla da la misma.

Lo pendiente no es «como en la V1»: si a una batalla secreta le falta su decisión, o a una alineación sus puestos, la batalla no empieza y queda como fallo técnico.

Los puestos siguen el orden guardado en la preparación (`botOrder`), y detrás quien se inscribiera después: `entriesInOrder`, la misma función en la API y en el worker. La fecha de inscripción no basta: los bots de un equipo entran a la vez. En un torneo con [alineaciones](lineups.md) mandan los puestos de `battle_lineups`, con los suplentes que hayan entrado, y la copia de la formación con la que se bloqueó. Si esa alineación no eligió formación, vale la de la preparación.

## Mapa secreto

- `battles.map_id` está vacío hasta que empieza la batalla, y la base no admite una batalla empezada sin mapa. Ninguna consulta lo puede enseñar por descuido, tampoco a quien organiza o administra.
- `map-decisions` responde `map: null`, y `trace: null` mientras quede un juego del enfrentamiento por empezar: los pasos dicen qué mapas quedan. Uno anulado, o de un enfrentamiento cerrado, ya no cuenta; uno que falló y se puede reencolar, sí.
- **Límite:** con `fixed`, `rotation` y `per_round` varias batallas comparten mapa, y al empezar la primera se sabe el de las demás. La web lo avisa a quien organiza (`secretWarning`).
- Un mapa generado secreto no existe en la base hasta que se usa.
- Al preparar, sólo se comprueba la formación. No se abre ningún mapa, así que ni la respuesta ni el tiempo dependen de él. No se admiten formaciones hechas para un mapa.
- El mapa fijo o los de cada jornada sólo los ve quien organiza, que es quien los ha puesto.
- El lote de semillas del torneo no sirve para adivinarlo: los sorteos usan `nonce`, que se publica al terminar. Entonces cualquiera puede repetirlos.
- Los bots reciben en `WELCOME` las salidas del mapa, no las poses: la formación del rival no les llega.

## Semillas

`nonce` → `sha256(nonce:tournament)` ordena la rotación; `sha256(nonce:match:<slot>)` hace los sorteos de un enfrentamiento. Un mapa generado sale de su propio identificador.

## Al desplegar

- Primero la migración y los permisos (`db-setup`); después API y worker **juntos**. Un worker anterior no entiende una batalla sin mapa.
- Vuelta atrás (`rollback:name 043_deployment`): las batallas secretas sin empezar reciben su mapa y dejan de ser secretas. Se niega, sin cambiar nada, en dos casos:
  - **Alguna batalla, también terminada, tuvo un bando distinto del de la paridad.** El código anterior daría la serie a quien no es. Restaura la copia en vez de volver atrás.
  - **Alguna secreta por jugar espera un mapa generado.** Espera a que terminen, o anula antes esas batallas: un torneo en marcha no se puede cancelar.
- Una batalla secreta anulada no impide la vuelta atrás. Si su mapa nunca se generó, queda con uno publicado cualquiera: la regla antigua exige uno, y no se va a jugar.

## Pruebas

- `packages/competition/*.test.ts`: funciones puras.
- `apps/arena-engine/tests/deployment.test.ts`: motor y replay.
- `apps/api/src/db/migration-043.test.ts`: migración.
- `apps/tournament-worker/src/v1x-e-deployment.e2e.test.ts`: de la API al replay, con los roles reales de la base.
- `apps/tournament-worker/src/v1x-integration.e2e.test.ts`: junto con alineaciones y memoria, en un 4v4 al mejor de tres.
