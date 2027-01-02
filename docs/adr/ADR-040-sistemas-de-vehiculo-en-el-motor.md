# ADR-040 · Sistemas de vehículo en el motor

- **Estado:** propuesta. Vale para el catálogo de ensayo; no activa nada en torneos.
- **Fecha:** 2027-01-02

## Contexto

Los bloques 26 y 27 cambian la energía, añaden existencias y hacen variable la masa. Las batallas actuales tienen que dar el mismo resultado, hash y replay que hoy.

## Decisión

1. Todo lo nuevo depende de un solo campo, `BattleConfig.systems`, con el catálogo y las configuraciones congelados. Ausente, no se ejecuta nada nuevo. No hay batallas mixtas: o todos los vehículos lo usan o ninguno.
2. El replay lleva ese dato entero, con su huella exacta, y `formatVersion: 4`. Volver a simular no lee ningún otro catálogo.
3. El estado nuevo entra en componentes del hash que ya existen (`vehicles` y `mode`). En una batalla clásica vale `undefined` y se omite.
4. La versión del motor sigue en 0.6.0 mientras esto sea de ensayo: subirla cambiaría la cabecera de todos los replays clásicos sin que cambie ninguna batalla. Un motor anterior rechaza el formato 4, así que no puede simularlo mal.
5. Antes de ofrecerlo fuera de ensayo se sube la versión. Desde entonces, todo cambio de reglas de estos sistemas la sube también.

## Consecuencias

- Mientras dure el ensayo, un replay con `systems` puede dejar de verificarse si cambian las reglas. No se promete conservarlo.
- La cabecera crece con el catálogo. El trabajo `engine-cost` mide los bytes de órdenes, imágenes y hashes, no los de la cabecera.
- Un reglamento que rearme a todos al reaparecer uno no se admite con estos sistemas: crearía existencias.

El detalle del cableado está en [vehicle-systems-tick.md](../technical/vehicle-systems-tick.md).
