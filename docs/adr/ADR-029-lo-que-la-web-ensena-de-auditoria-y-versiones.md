# ADR-029 · La auditoría se enseña por lista permitida, y lo que la plataforma no puede comprobar se dice

**Estado:** propuesto (2026-12-27; huecos W-15 y W-17 de [pending-features.md](../roadmap/pending-features.md#administración-desde-la-web) y supervisión de `bot-build-worker`) · **Ámbito:** `apps/api/src/services/{audit-log,audit-detail,platform-checks,admin-overview}.ts`, `apps/api/src/db/migrations.ts` (036), `apps/bot-manager/src/build-worker-main.ts` y `apps/api/openapi.yaml` (0.43.0)

## Contexto

La auditoría guarda un `detail` libre que nunca salía por la API, con entradas de todas las épocas. El resultado de readiness y del escáner de deriva sólo existe en el servidor, donde hay acceso a Docker y a los secretos. Y nada en la web decía si el worker que valida los bots seguía vivo.

## Decisión

1. **El detalle sale por lista permitida de campos, cada uno con su tipo de valor.** Un campo que no está en la lista, o cuyo valor no es del tipo esperado o parece un token, una clave o un enlace, no sale: la respuesta sólo dice **cuántos** datos no se enseñan, sin su nombre. Una lista prohibida fallaría con la primera clave nueva o antigua que nadie previó. Vale igual para las entradas ya guardadas: se filtra al leer y no se reescribe nada.
2. **La respuesta de la auditoría sigue siendo una lista**, y cada entrada lleva su `cursor`. Así una web anterior y una API nueva, o al revés, se entienden durante el despliegue.
3. **«No se puede comprobar desde aquí» es un resultado propio.** La API contesta con lo que ya ve: su versión, el `/version` de los servicios de su red, los latidos y lo que publica el ejecutor de copias. No gana acceso a Docker, al host ni a secretos. Lo demás sale como no comprobable, nunca como correcto, y la pantalla no da un «listo» general.
4. **La versión de referencia es la de la propia API.** Decir si coincide con `main` exigiría consultar GitHub.
5. **El latido del worker de validación va en la tabla que ya usa el otro worker.** La migración 036 sólo amplía los nombres que admite `service_heartbeats`. Escribe como mucho una vez cada 30 s, sobre la misma fila.
6. **Un worker que nunca ha latido no es una alarma.** Sale como desconocido, sin aviso y sin empeorar el estado general: puede ser una versión anterior a medio desplegar. La alarma exige un latido que se ha parado.

## Alternativas descartadas

- **Que los guiones del servidor escriban su resultado en la base de datos:** les daría credenciales de escritura que hoy no tienen, y es un procedimiento nuevo para el operador.
- **Montar el socket de Docker en la API:** contradice la regla del proyecto.
- **Una tabla nueva para el latido:** sería la misma información en dos sitios.

## Consecuencias

- La 036 se aplica antes de recrear la API, como cualquier migración. El código anterior funciona con ella aplicada, así que volver atrás no obliga a deshacerla.
- Si se vuelve atrás **sólo** el worker de validación, su última señal envejece y el panel lo da por caído. Se quita deshaciendo la 036 o borrando esa fila ([upgrades.md](../operations/upgrades.md#vuelta-atrás)).
- Un campo nuevo en la auditoría no se ve en la web hasta añadirlo a la lista: es el lado seguro del error.
- El límite de 35 días para dar por antiguo un ensayo de restauración es una elección de este ADR; la periodicidad la fija el operador ([TD-025](../roadmap/technical-debt.md#td-025)).
