# ADR-030 · Una cuenta sin activar no es un usuario, y un registro que no se entiende está cerrado

**Estado:** propuesto (2026-12-27; hueco W-13 de [pending-features.md](../roadmap/pending-features.md#administración-desde-la-web), decidido por el operador el 2026-12-24) · **Ámbito:** `apps/api/src/services/{registration,pending-accounts}.ts`, `apps/api/src/routes/{accounts,auth}.ts`, `packages/system-settings/account-settings.ts`, `apps/api/src/db/migrations.ts` (037) y `apps/api/openapi.yaml` (0.44.0)

## Contexto

El registro estaba siempre abierto y no había otra forma de crear una cuenta. El operador pide poder cerrarlo desde la web, al momento, y que un administrador cree cuentas entregando a mano un enlace de activación. No hay servidor de correo ni se exige uno.

## Decisión

1. **Una cuenta pendiente vive en su propia tabla, no en `users`.** Hasta que se activa no hay contraseña, sesión, roles, bots ni recuperación posibles, y ningún código tiene que acordarse de excluirla. El código anterior no conoce la tabla, así que con él tampoco puede entrar. Activarla borra la fila y crea el usuario, con el mismo identificador, en una sola transacción: de dos activaciones a la vez sólo gana una.
2. **El enlace se enseña una vez y no se guarda.** Es un token aleatorio de 192 bits; en la base de datos queda su huella. Los errores de la base de datos se registran sin los valores de la consulta ni la fila rechazada. Va en el fragmento de la dirección, que el navegador no manda al servidor, y sólo viaja en el cuerpo de la activación. No sale en listados, auditoría ni registros. Regenerarlo o revocarlo mata el anterior en el acto.
3. **Cada enlace conserva la caducidad con la que se generó.** Cambiar el ajuste (de 1 a 720 horas; 72 de fábrica) vale para los siguientes. Para cortar uno ya entregado se revoca.
4. **Un ajuste de registro que no se entiende cuenta como cerrado.** Sin nada guardado, abierto, como siempre. Pero si alguien guardó algo y no se puede leer, abrir la puerta sería el lado malo del error; la web lo avisa. Una caducidad ilegible vuelve a 72 horas. Si la base de datos no contesta, no hay alta.
5. **Con el registro cerrado, la respuesta no depende de lo enviado.** Se rechaza antes de mirar el correo, así que no dice si existe. El ajuste y la reserva del correo se vuelven a mirar al guardar la cuenta: cerrar el registro alcanza también a quien lo estaba usando en ese momento, salvo un alta que se esté guardando en ese mismo instante; no se usa cerrojo.
6. **Un enlace vivo reserva el correo.** Con el registro abierto, otra persona no puede adelantarse con ese correo (recibe el mismo «ya existe» de siempre). Si el enlace caduca o se revoca, deja de reservar; y si alguien se registra con él, la cuenta pendiente sale de la lista porque ya no hay nada que activar.
7. **El cierre afecta sólo al registro público.** Siguen funcionando el primer arranque, `create-admin`, las cuentas que crea un administrador y sus enlaces. Una invitación a un torneo no crea cuentas: quien no tenga una necesita que se la creen.
8. **Sin reautenticación.** Estas cuentas nacen vacías y sin privilegios, lo mismo que daba el registro. La siguen pidiendo las operaciones que dan acceso a una cuenta que ya existe.

## Alternativas descartadas

- **Una fila en `users` con estado «pendiente»:** el código anterior la trataría como una cuenta normal, y cada consulta de usuarios tendría que excluirla.
- **Reutilizar los tokens de recuperación:** exigen un usuario ya creado, y su caducidad fija de 30 minutos no sirve para una entrega a mano.
- **Borrar una cuenta pendiente:** no se ha pedido, y la plataforma no borra cuentas. «Suspenderla» es revocar su enlace; sigue en la lista.

## Consecuencias

- La 037 se aplica antes de recrear la API. El código anterior funciona con ella aplicada, así que volver atrás no obliga a deshacerla. Pero **el código anterior no conoce el ajuste: al volver a él, el registro queda abierto**, y los enlaces entregados no funcionan hasta volver a la versión nueva.
- Restaurar una copia anterior al cierre del registro lo deja abierto otra vez.
- Restaurar una copia puede devolver la validez a un enlace revocado o ya usado después de ella. Tras restaurar hay que revisar la lista de cuentas pendientes ([restore.md](../operations/restore.md)).
- Con el modo mantenimiento activo no se crean ni se activan cuentas, como cualquier otro cambio.
- Una cuenta pendiente creada con el correo mal escrito se queda en la lista, sin enlace si se revoca.
