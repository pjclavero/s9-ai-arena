# ADR-029 · La auditoría se enseña por lista permitida, y lo que la plataforma no puede comprobar se dice

**Estado:** propuesto (2026-12-27; huecos W-15 y W-17 de [pending-features.md](../roadmap/pending-features.md#administración-desde-la-web) y supervisión de `bot-build-worker`) · **Ámbito:** `apps/api/src/services/{audit-log,audit-detail,platform-checks,admin-overview}.ts`, `apps/api/src/db/migrations.ts` (036), `apps/bot-manager/src/build-worker-main.ts` y `apps/api/openapi.yaml` (0.43.0)

## Contexto

La auditoría guarda un `detail` libre, con entradas de todas las épocas. La auditoría general no lo devolvía; la de streaming (`GET /admin/streaming/audit`), sí, y tal cual: sólo contiene acciones de emisión y este ADR no la cambia. El resultado de readiness y del escáner de deriva sólo existe en el servidor, donde hay acceso a Docker y a los secretos. Y nada en la web decía si el worker que valida los bots seguía vivo.

## Decisión

1. **El detalle sale por lista permitida de campos, cada uno con su tipo de valor.** Un campo que no está en la lista, o cuyo valor no es del tipo esperado o parece un token, una clave o un enlace, no sale: la respuesta sólo dice **cuántos** datos no se enseñan, sin su nombre. Una lista prohibida fallaría con la primera clave nueva o antigua que nadie previó. Vale igual para las entradas ya guardadas: se filtra al leer y no se reescribe nada.
2. **La respuesta de la auditoría sigue siendo una lista**, y cada entrada lleva su `cursor`. Así una web anterior y una API nueva, o al revés, se entienden durante el despliegue.
3. **«No se puede comprobar desde aquí» es un resultado propio.** La API contesta con lo que ya ve: su versión, el `/version` de los servicios de su red, los latidos y lo que publica el ejecutor de copias. No gana acceso a Docker, al host ni a secretos. Lo demás sale como no comprobable, nunca como correcto, y la pantalla no da un «listo» general.
4. **La versión de referencia es la de la propia API, y ser distinta no es un fallo.** Los despliegues parciales son normales aquí: sale como «Distinta de la API; puede ser a propósito» y no cuenta para revisar. Decir si coincide con `main` exigiría consultar GitHub.
5. **El latido del worker de validación va en la tabla que ya usa el otro worker.** La migración 036 sólo amplía los nombres que admite `service_heartbeats`. Escribe como mucho una vez cada 30 s, sobre la misma fila.
6. **El último ensayo se enseña con su fecha y su antigüedad, sin darlo por malo por viejo.** Cada cuánto se ensaya, y si la web debe avisar, lo decide el operador ([TD-025](../roadmap/technical-debt.md#td-025)).
7. **Lo que diga de una copia la última orden que la releyó.** Un «Verificar» fallido después de un ensayo bueno se ve; y un fallo del repositorio sigue en pantalla hasta que otra verificación salga bien, aunque el listado posterior funcione.
8. **Un worker de validación que nunca ha latido no es una alarma.** Sale como desconocido, sin aviso y sin empeorar el estado general, y sin contar para revisar en «Versiones y comprobaciones»: puede ser una versión anterior a medio desplegar. La alarma exige un latido que se ha parado.

## Alternativas descartadas

- **Que los guiones del servidor escriban su resultado en la base de datos:** les daría credenciales de escritura que hoy no tienen, y es un procedimiento nuevo para el operador.
- **Montar el socket de Docker en la API:** contradice la regla del proyecto.
- **Una tabla nueva para el latido:** sería la misma información en dos sitios.

## Consecuencias

- La 036 se aplica antes de recrear la API, como cualquier migración. El código anterior funciona con ella aplicada, así que volver atrás no obliga a deshacerla.
- Si se vuelve atrás **sólo** el worker de validación, su última señal envejece y el panel lo da por caído. Se quita deshaciendo la 036 o borrando esa fila ([upgrades.md](../operations/upgrades.md#vuelta-atrás)).
- Un campo nuevo en la auditoría no se ve en la web hasta añadirlo a la lista: es el lado seguro del error.
- Quedan dos costes anotados, sin efecto hoy: [TD-086](../roadmap/technical-debt.md#td-086).
