# Matriz web 1 · usuarios, bots, equipos, batallas, torneos, temporadas y mapas

- **Fecha:** 2027-01-01
- **Commit de referencia:** 9c37f683 (aplicación desplegada: 4f8116e3; lo posterior es documentación)
- **Estado:** auditoría terminada por lectura de código; no se ha ejecutado ninguna prueba
- **Alcance:** usuarios, bots, equipos, batallas, torneos, temporadas y mapas. Replays, streaming y mantenimiento van en la otra mitad de la matriz
- **Evidencias:** código en la columna «Ficheros»; pruebas citadas por su fichero; uso real según la validación de V1 (del 30 de diciembre al 1 de enero)
- **Dependencias:** [SEASONS](SEASONS.md) y [TEST-DATA-ARCHIVE](TEST-DATA-ARCHIVE.md)
- **Trabajo pendiente:** el de la segunda tabla de cada área
- **Criterios de aceptación:** los de cada fila; una función se cierra cuando además está desplegada y comprobada en el servidor

## Resumen

De 116 funciones, 56 funcionan, 29 funcionan en parte y 31 no existen o no cumplen su propósito.

| Área | Funciones | Funciona | En parte | No |
|---|---|---|---|---|
| 4.1 Usuarios y permisos | 23 | 15 | 5 | 3 |
| 4.2 Bots | 22 | 12 | 6 | 4 |
| 4.3 Equipos | 10 | 5 | 3 | 2 |
| 4.4 Batallas y cola | 15 | 8 | 3 | 4 |
| 4.5 Torneos | 24 | 8 | 8 | 8 |
| 4.6 Temporadas y clasificación | 11 | 2 | 2 | 7 |
| 4.7 Mapas | 11 | 6 | 2 | 3 |
| **Total** | **116** | **56** | **29** | **31** |

Lo más importante:

1. **No se puede apartar nada de prueba.** Ni bots, ni torneos, ni batallas salen del ranking o de los listados. Es la prioridad de V1.1.
2. **Las temporadas están a medio hacer.** El cálculo las entiende, pero abrir una exige cambiar el código.
3. **Cuatro pantallas se quedan en los 20 elementos más recientes:** batallas, torneos, mapas y el selector de bots al inscribirse en un torneo. Las batallas de un bot heredan el fallo. Con los datos actuales ya afecta a batallas, torneos e inscripciones.
4. **Una liga o un suizo terminan sin tabla ni campeón a la vista.**
5. **El motivo de una suspensión se guarda y no se enseña.**
6. **Un torneo no se puede editar, pausar ni cancelar una vez en marcha,** ni se puede anular un resultado.

## Cómo leer las tablas

- **Probada:** hay una prueba automática que la ejerce; se cita una. Que exista no significa que cubra todos los casos.
- **Verificada en producción:** alguien la usó en el servidor. «1.ª validación» es la del 30 al 31 de diciembre y «2.ª validación», la del 31 de diciembre y 1 de enero, con versiones anteriores a la actual.
- **W-01 a W-23** son los identificadores de [funciones pendientes](../roadmap/pending-features.md).
- **Prioridad:** de P0 (crítica) a P4 (opcional). P4 con «sin versión» significa que no hay nada que hacer.

## 4.1 Usuarios y permisos

Los papeles van de menos a más: visitante, usuario, desarrollador, capitán, organizador, moderador y administrador. El administrador puede hacer lo de todos.

**Estado**

| Id | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada en producción | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-USR-01 | Buscar y ver cuentas | Usuarios y permisos | Sí | Sí | Sí, Usuarios y seguridad | Administrador | Sí (`adm3-users-page.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-02 | Crear una cuenta desde administración y dar el enlace de activación (W-13) | Usuarios y permisos | Sí | Sí | Sí | Administrador | Sí (`admin-web-lote-d.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-03 | Regenerar o anular un enlace de activación | Usuarios y permisos | Sí | Sí | Sí | Administrador | Sí (`admin-web-lote-d.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-USR-04 | Registro público: abrir, cerrar y registrarse (W-13) | Usuarios y permisos | Sí | Sí | Sí, Ajustes y pantalla de entrada | Visitante (registrarse) y administrador (ajuste) | Sí (`admin-web-lote-d.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-05 | Activar la cuenta con el enlace | Usuarios y permisos | Sí | Sí | Sí | Visitante | Sí (`admin-web-lote-d.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-06 | Entrar, salir y renovar la sesión | Usuarios y permisos | Sí | Sí | Sí | Visitante | Sí (`r37-session.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-07 | Cambiar el nombre visible propio (W-05) | Usuarios y permisos | Sí | Sí | Sí, Mi cuenta | Usuario | Sí (`admin-web-lote-a.test.tsx`) | Sí | Sí, 1.ª validación | En parte |
| WEB-USR-08 | Modificar los datos de otro usuario | Usuarios y permisos | No | No | No | — | No procede | No | No | No |
| WEB-USR-09 | Cambiar la contraseña propia | Usuarios y permisos | Sí | Sí | Sí, Mi cuenta | Usuario | Sí (`v1b-account-password.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-10 | Bloquear y desbloquear una cuenta | Usuarios y permisos | Sí | Sí | Sí | Administrador | Sí (`adm3-users-recovery.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-11 | Recuperar el acceso de otra persona | Usuarios y permisos | Sí | Sí | Sí | Administrador | Sí (`adm3-users-recovery.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-12 | Recuperación del administrador con su kit | Usuarios y permisos | Sí | Sí | Sí | Administrador (generar) y visitante (usar) | Sí (`recovery-kit.test.ts`) | Sí | No consta un uso completo en producción | Sí, según pruebas |
| WEB-USR-13 | Crear el primer administrador al instalar | Usuarios y permisos | Sí | Sí | Sí | Visitante, sólo sin administradores | Sí (`setup-web.test.ts`) | Sí | No: la instalación actual ya existía | Sí, según pruebas |
| WEB-USR-14 | Ver y cerrar sesiones propias | Usuarios y permisos | Sí | Sí | Sí, Mi cuenta | Usuario | Sí (`v1-mod-sessions.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-15 | Cerrar todas las sesiones de otra cuenta | Usuarios y permisos | Sí | Sí | Sí | Administrador | Sí (`v1-mod-sessions-web.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-16 | Verificación en dos pasos, opcional | Usuarios y permisos | Sí | Sí | Sí, Mi cuenta | Usuario | Sí (`acc-2fa.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-17 | Dar y quitar papeles | Usuarios y permisos | Sí | Sí | Sí | Administrador | Sí (`adm3-users-page.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-USR-18 | Consultar qué puede hacer cada papel | Usuarios y permisos | Sí | Sí | Sí, Roles | Administrador | Sí (`system.test.ts`) | Sí | No consta | Sí |
| WEB-USR-19 | Invitaciones a la plataforma | Usuarios y permisos | En parte | En parte | En parte | Administrador | Sí (`admin-web-lote-d.test.ts`) | Sólo la parte que existe | Sí, 1.ª validación | En parte |
| WEB-USR-20 | Historial de acciones (W-15) | Usuarios y permisos | Sí | Sí | Sí, Auditoría | Administrador | Sí (`admin-web-lote-d.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-USR-21 | Eliminar o anonimizar una cuenta | Usuarios y permisos | No | No | No | — | No procede | No | No | No |
| WEB-USR-22 | Cuentas de prueba | Usuarios y permisos | No | No | No | — | No procede | No | No | No |
| WEB-USR-23 | Perfil público de un usuario | Usuarios y permisos | Sí | Sí | No | Visitante | Sí, sólo API | Sí | No | En parte |

**Limitaciones y trabajo pendiente**

| Id | Limitaciones | Ficheros | Trabajo pendiente | Prioridad | Versión | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-USR-01 | 20 por página con «cargar más»; no dice cuáles son de prueba | `apps/api/src/routes/admin-users.ts:60,67` | Marca y filtro de cuentas de prueba | P1 | V1.1 | La lista se puede filtrar por «de prueba» y por estado |
| WEB-USR-02 | El enlace se entrega a mano: la plataforma no envía correos | `apps/api/src/routes/accounts.ts:66,76` | Nada imprescindible | P4 | sin versión | — |
| WEB-USR-03 | La cuenta pendiente, aunque esté caducada, no se puede quitar de la lista | `apps/api/src/routes/accounts.ts:85,94` | Descartar cuentas pendientes que nunca se activaron | P2 | V1.1 | Una cuenta pendiente caducada desaparece de la lista con un botón y queda en la auditoría |
| WEB-USR-04 | Cerrado en producción por decisión del propietario | `apps/api/src/routes/auth.ts:295`, `accounts.ts:46` | Nada | P4 | sin versión | — |
| WEB-USR-05 | — | `apps/api/src/routes/accounts.ts:55` | Nada | P4 | sin versión | — |
| WEB-USR-06 | — | `apps/api/src/routes/auth.ts:331,392,459` | Nada | P4 | sin versión | — |
| WEB-USR-07 | El cambio no queda en la auditoría. El correo no se puede cambiar | `apps/api/src/routes/users.ts:25` | Anotar el cambio en la auditoría; cambio de correo | P3 | V1.1 | El historial de acciones enseña quién cambió qué nombre y cuándo |
| WEB-USR-08 | El administrador no puede corregir el nombre ni el correo de otra cuenta. Buscado en las rutas de usuarios y administración y en el contrato | — | Edición por el administrador, con motivo y auditoría | P3 | V1.1 | Un administrador corrige nombre y correo; un moderador recibe un rechazo |
| WEB-USR-09 | — | `apps/api/src/routes/auth.ts:676` | Nada | P4 | sin versión | — |
| WEB-USR-10 | Cierra sus sesiones, pero sus bots, equipos y puestos del ranking siguen igual. No deja bloquear al último administrador | `apps/api/src/routes/admin-users.ts:72`, `services/account-recovery.ts:251` | Avisar en la pantalla de lo que no cambia | P4 | V1.1 | La confirmación enumera lo que sigue visible |
| WEB-USR-11 | Enlace de un uso y 30 minutos, entregado a mano; puede quitar también la verificación en dos pasos | `apps/api/src/routes/admin-users.ts:87`, `auth.ts:745` | Nada | P4 | sin versión | — |
| WEB-USR-12 | Hay que guardar el kit fuera de la plataforma | `apps/api/src/routes/recovery-kit.ts:82,91,121` | Nada | P4 | sin versión | — |
| WEB-USR-13 | — | `apps/api/src/routes/setup.ts:60,70` | Nada | P4 | sin versión | — |
| WEB-USR-14 | — | `apps/api/src/routes/auth.ts:478,491,504` | Nada | P4 | sin versión | — |
| WEB-USR-15 | Se cierran todas a la vez; no enseña la lista | `apps/api/src/routes/moderation.ts:157` | Nada | P4 | sin versión | — |
| WEB-USR-16 | Opcional para cada cuenta. Además se puede apagar en toda la plataforma desde Ajustes ([ADR-038](../adr/ADR-038-2fa-desactivable.md)) | `packages/system-settings/account-settings.ts` | Nada | — | — | — |
| WEB-USR-17 | No deja quitar el papel al último administrador | `apps/api/src/routes/users.ts:46`, `services/account-recovery.ts:491` | Nada | P4 | sin versión | — |
| WEB-USR-18 | Sólo lectura, a propósito | `apps/api/src/routes/system.ts:143` | Nada | P4 | sin versión | — |
| WEB-USR-19 | Se resuelven creando la cuenta y dando el enlace. No hay un código de invitación reutilizable | `apps/api/src/routes/accounts.ts:76` | Nada mientras el registro esté cerrado | P4 | sin versión | — |
| WEB-USR-20 | Quedan fuera crear, renombrar, retirar y reactivar un bot, subir una versión, el nombre visible y crear o importar mapas | `apps/api/src/routes/admin.ts:28` | Completar las acciones que faltan | P2 | V1.1 | Cada una de esas acciones deja una línea con autor, fecha y objeto |
| WEB-USR-21 | No existe. La base de datos impide borrar a quien tiene bots o es capitán | `apps/api/src/db/migrations.ts` (claves de `bots.owner_id` y `teams.captain_id`) | Anonimizar conservando el historial deportivo | P1 | V1.2 | Tras anonimizar, ni la web ni la API enseñan nombre o correo y las batallas siguen siendo consultables |
| WEB-USR-22 | No hay marca; sólo se distinguen por el nombre. Lo único posible es bloquearlas | — | Ver WEB-TEMP-09 y [TEST-DATA-ARCHIVE](TEST-DATA-ARCHIVE.md) | P2 | V1.1 | Una cuenta marcada como de prueba arrastra a su contenido fuera de listados y clasificaciones |
| WEB-USR-23 | Devuelve el nombre; ninguna pantalla lo usa | `apps/api/src/routes/users.ts:37` | Página de perfil, si se quiere | P4 | sin versión | — |

## 4.2 Bots

«Retirar un bot» y «retirar una versión» son cosas distintas: lo primero sólo lo ordena en la lista de su dueño y se deshace; lo segundo impide que juegue y no se deshace.

**Estado**

| Id | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada en producción | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-BOT-01 | Crear un bot y ponerle equipamiento | Bots | Sí | Sí | Sí | Usuario | Sí (`ux-a-onboarding.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-BOT-02 | Ver y buscar bots | Bots | Sí | Sí | Sí | Visitante | Sí (`eq4-bots-teams.test.tsx`) | Sí | Sí, 1.ª validación | En parte |
| WEB-BOT-03 | Cambiar el nombre (W-22) | Bots | Sí | Sí | Sí | Dueño | Sí (`admin-web-lote-e.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-BOT-04 | Cambiar la visibilidad del bot y del código | Bots | Sí | Sí | Sí | Dueño | Sí (`vis-visibility-ui.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-BOT-05 | Retirar y reactivar un bot entero | Bots | Sí | Sí | Sí | Dueño | Sí (`eq4-bot-retired.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-BOT-06 | Subir una versión | Bots | Sí | Sí | Sí | Desarrollador | Sí (`fc-a-bot-versioning.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-BOT-07 | Compilar y validar | Bots | Sí | Sí | Sí | Desarrollador | Sí (`fc-a-bot-pipeline-e2e.test.ts`) | Sí | Sí, 1.ª y 2.ª validación | Sí |
| WEB-BOT-08 | Repetir una validación fallida | Bots | Sí | Sí | Sí, «Reenviar vN» | Desarrollador | Sí (`uxb-bots-ux.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-BOT-09 | Publicar una versión | Bots | Sí | Sí | Sí | Desarrollador | Sí (`container-battle-e2e.test.ts`) | Sí | Sí, 1.ª y 2.ª validación | Sí |
| WEB-BOT-10 | Suspender y reactivar una versión | Bots | Sí | Sí | Sí, Moderación | Moderador | Sí (`v1-mod-sessions.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-BOT-11 | Ver el motivo de una suspensión | Bots | En parte | No | No | — | No | Sólo la parte que existe | No | No |
| WEB-BOT-12 | Retirar una versión (W-02) | Bots | Sí | Sí | Sí | Dueño | Sí (`frozen-reuse.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-BOT-13 | Borrar versiones o bots completos | Bots | No | No | No | — | No procede | No | No | No |
| WEB-BOT-14 | Exportar e importar bots y equipos (W-18) | Bots | Sí | Usa las operaciones normales | Sí, Mi cuenta | Dueño | Sí (`portable-panel.test.ts`) | Sí | En parte, 1.ª validación: importar un equipo, sólo con el nombre ya ocupado | Sí |
| WEB-BOT-15 | Comparar versiones | Bots | Sí | Sí | Sí | Quien puede ver el código | Sí (`fc-a-bot-detail.test.tsx`) | Sí | No consta | En parte |
| WEB-BOT-16 | Ver el código y crear otra versión a partir de una | Bots | Sí | Sí | Sí | Quien puede ver el código; clonar, el dueño | Sí (`fc-a-bot-detail.test.tsx`) | Sí | No consta | Sí |
| WEB-BOT-17 | Ver errores y diagnóstico | Bots | Sí | Sí | Sí | Dueño y personal | Sí (`uxb-bots-ux.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-BOT-18 | Enfrentar dos versiones del mismo bot | Bots | No | No | No | — | Sí, que se rechaza | No | No | No |
| WEB-BOT-19 | Versión exacta usada en cada batalla | Bots | Sí | Sí | Sí | Quien ve la batalla | Sí (`battle-detail-page.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-BOT-20 | Últimas batallas de un bot | Bots | En parte | No hay filtro | Sí, pero falla | Quien ve el bot | Sí, sin este caso | Sólo la parte que existe | No | No |
| WEB-BOT-21 | Historial de puntuación (W-06) | Bots | Sí | Sí | Sí | Quien ve el bot | Sí (`admin-web-lote-e.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-BOT-22 | Inventario de versiones no elegibles (W-03) | Bots | Sí | Sí | Sí | Administrador | Sí (`version-eligibility-api.test.ts`) | Sí | En parte: no había ninguna que filtrar | Sí, según pruebas |

**Limitaciones y trabajo pendiente**

| Id | Limitaciones | Ficheros | Trabajo pendiente | Prioridad | Versión | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-BOT-01 | La creación no queda en la auditoría | `apps/api/src/routes/bots.ts:309,377,406` | Auditoría (WEB-USR-20) | P2 | V1.1 | Ver WEB-USR-20 |
| WEB-BOT-02 | Los retirados siguen saliendo en el listado general, sin filtro para quitarlos | `apps/api/src/routes/bots.ts:246` | Ocultar por defecto los archivados | P1 | V1.1 | El listado general no enseña archivados salvo que se pidan |
| WEB-BOT-03 | No queda en la auditoría; el administrador no puede hacerlo | `apps/api/src/routes/bots.ts:341` | Auditoría (WEB-USR-20) | P2 | V1.1 | Ver WEB-USR-20 |
| WEB-BOT-04 | En privado sigue contando en la clasificación, como «Bot privado» | `apps/api/src/routes/bots.ts:341,691` | Nada | P4 | sin versión | — |
| WEB-BOT-05 | Sólo ordena: sigue en el ranking (en producción hay bots de prueba retirados que lo ocupan), se puede elegir en batallas e inscribir solo en torneos. No lo puede hacer el administrador. Sin auditoría | `apps/api/src/routes/bots.ts:341`, `services/battle-participants.ts` | Archivado de verdad, también por el administrador | P1 | V1.1 | Un bot archivado no se ofrece para jugar ni aparece en listados normales, y se recupera con un botón |
| WEB-BOT-06 | Desde la web sólo un fichero, pegando el texto; hasta 10 MB. Sin auditoría | `apps/api/src/routes/bots.ts:459` | Subir un paquete de varios ficheros | P3 | V1.3 | Un paquete con dos ficheros se sube desde la web y pasa la validación |
| WEB-BOT-07 | Podía rechazar por tiempo un bot correcto con el servidor cargado. Corregido ([TD-034](../roadmap/technical-debt.md#td-034)) | `apps/api/src/routes/bots.ts:624` | Nada | — | — | — |
| WEB-BOT-08 | — | `apps/api/src/routes/bots.ts:624` | Nada | P4 | sin versión | — |
| WEB-BOT-09 | — | `apps/api/src/routes/bots.ts:664` | Nada | P4 | sin versión | — |
| WEB-BOT-10 | Se hace versión a versión: no hay suspensión del bot entero | `apps/api/src/routes/moderation.ts:71,93` | Suspender todas las versiones de un bot a la vez | P3 | V1.1 | Con una acción quedan suspendidas todas las versiones jugables |
| WEB-BOT-11 | **Defecto nuevo.** El motivo se guarda, pero ni la API ni la web lo devuelven. El dueño no puede saberlo; el administrador, sólo buscando en la auditoría | `apps/api/src/routes/moderation.ts:86`, `routes/bots.ts:90-106` | Enseñarlo al dueño y al moderador | P2 | V1.1 | El dueño ve el motivo en su bot; un tercero no |
| WEB-BOT-12 | No se deshace. Una versión que jugó un torneo queda congelada y no se puede retirar | `apps/api/src/routes/bots.ts:713`, `services/bots.ts` | Archivar también las congeladas | P3 | V1.1 | Una versión congelada deja de ofrecerse sin alterar los torneos en los que jugó |
| WEB-BOT-13 | La base de datos lo impide si el bot jugó | `docs/roadmap/technical-debt.md` (TD-042) | Borrar sólo lo que nunca jugó; lo demás, archivarlo | P2 | V1.1 | Un borrador sin batallas se borra; uno con historial responde que hay que archivarlo |
| WEB-BOT-14 | — | `apps/web/src/portable.ts`, `scripts/portable/portable.mjs` | Nada | P4 | sin versión | — |
| WEB-BOT-15 | Compara el código, no el equipamiento | `apps/api/src/routes/bots.ts:575` | Comparar también el equipamiento | P3 | V1.3 | La comparación enseña los módulos y la munición que cambian |
| WEB-BOT-16 | — | `apps/api/src/routes/bots.ts:556,597` | Nada | P4 | sin versión | — |
| WEB-BOT-17 | — | `apps/api/src/routes/bots.ts:430`, `battles.ts:797` | Nada | P4 | sin versión | — |
| WEB-BOT-18 | La base de datos admite un bot una sola vez por batalla (TD-037) | `apps/api/src/services/battle-participants.ts:34` | Permitirlo en prácticas | P3 | V1.3 | Una práctica de la v1 contra la v2 termina y su replay se ve |
| WEB-BOT-19 | También la huella del paquete ejecutado | `apps/api/src/routes/battles.ts:186,766` | Nada | P4 | sin versión | — |
| WEB-BOT-20 | **Defecto nuevo.** Pide las 20 batallas más recientes de la plataforma y filtra después. Un bot con historial puede decir «todavía no ha jugado ninguna batalla» | `apps/web/src/pages/BotActivity.tsx:38`, `BattlesPage.tsx:45` | Filtro por bot en el servidor | P2 | V1.1 | Un bot cuya última batalla es la 50.ª más reciente la enseña |
| WEB-BOT-21 | — | `apps/api/src/routes/standings.ts:47` | Nada | P4 | sin versión | — |
| WEB-BOT-22 | — | `apps/api/src/routes/admin.ts:34` | Nada | P4 | sin versión | — |

## 4.3 Equipos

**Estado**

| Id | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada en producción | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-EQ-01 | Crear, ver y cambiar el nombre | Equipos | Sí | Sí | Sí | Usuario (crear), capitán o administrador (renombrar) | Sí (`td013-team-name-race.test.ts`) | Sí | Sí, 2.ª validación | Sí |
| WEB-EQ-02 | Eliminar (disolver) un equipo | Equipos | Sí | Sí | Sí | Capitán o administrador | Sí (`teams-page.test.tsx`) | Sí | Sí, 2.ª validación | En parte |
| WEB-EQ-03 | Invitar, aceptar, rechazar y anular | Equipos | Sí | Sí | Sí | Capitán; responde el invitado | Sí (`v1-team-invitations.test.ts`) | Sí | Sí, 2.ª validación | Sí |
| WEB-EQ-04 | Ceder la capitanía | Equipos | Sí | Sí | Sí | Capitán o administrador | Sí (`v1-team-invitations.test.ts`) | Sí | Sí, 2.ª validación | Sí |
| WEB-EQ-05 | Abandonar un equipo | Equipos | Sí | Sí | Sí | Miembro | Sí (`v1-team-invitations.test.ts`) | Sí | Sí, 2.ª validación | En parte |
| WEB-EQ-06 | Expulsar miembros | Equipos | Sí | Sí | Sí | Capitán o administrador | Sí (`v1-team-invitations.test.ts`) | Sí | Sí, 2.ª validación | Sí |
| WEB-EQ-07 | Añadir y quitar bots | Equipos | Sí | Sí | Sí | Miembro, con sus bots | Sí (`team-enrollment.test.ts`) | Sí | Sí, 2.ª validación | En parte |
| WEB-EQ-08 | Hacer públicos los bots del equipo de una vez | Equipos | Sí | Sí | Sí | Miembro | Sí (`team-bulk-public.test.ts`) | Sí | No consta | Sí |
| WEB-EQ-09 | Equipos que ya han competido | Equipos | En parte | En parte | En parte | Capitán o administrador | Sí, el rechazo | Sólo la parte que existe | No | No |
| WEB-EQ-10 | Estadísticas y clasificación global de equipos | Equipos | No | No | No | — | No procede | No | No | No |

**Limitaciones y trabajo pendiente**

| Id | Limitaciones | Ficheros | Trabajo pendiente | Prioridad | Versión | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-EQ-01 | Sin buscador en la lista | `apps/api/src/routes/teams.ts:146,166,171,195` | Buscador | P3 | V1.1 | Se encuentra un equipo por parte del nombre |
| WEB-EQ-02 | Sólo si nunca se inscribió en un torneo. No se deshace | `apps/api/src/routes/teams.ts:213` | Archivado para los que han competido | P2 | V1.1 | Ver la fila de equipos que ya han competido |
| WEB-EQ-03 | Hace falta el correo de la persona y darle el código. Hay límites de frecuencia | `apps/api/src/routes/teams.ts:238-276` | Nada | P4 | sin versión | — |
| WEB-EQ-04 | — | `apps/api/src/routes/teams.ts:286` | Nada | P4 | sin versión | — |
| WEB-EQ-05 | El capitán debe ceder antes. Si está solo y el equipo compitió, no puede salir (TD-090) | `apps/api/src/routes/teams.ts:281`, `services/team-membership.ts` | Archivar el equipo | P2 | V1.1 | El capitán solo archiva el equipo y deja de figurar como activo |
| WEB-EQ-06 | — | `apps/api/src/routes/teams.ts:291` | Nada | P4 | sin versión | — |
| WEB-EQ-07 | El selector sólo carga 100 bots propios | `apps/api/src/routes/teams.ts:296,322`, `apps/web/src/pages/TeamsPage.tsx:93` | Cargar todos | P3 | V1.1 | Con 101 bots se puede elegir cualquiera |
| WEB-EQ-08 | — | `apps/api/src/routes/teams.ts:373` | Nada | P4 | sin versión | — |
| WEB-EQ-09 | Ni se borran ni se archivan | `apps/api/src/routes/teams.ts:213` | Archivado reversible | P2 | V1.1 | El equipo archivado sale de las listas y sigue en los torneos que jugó |
| WEB-EQ-10 | Sólo hay clasificación dentro de cada torneo por equipos. Buscado en rutas, tablas y pantallas | `apps/api/src/routes/tournaments.ts:1370` | Ficha del equipo con su historial; el ranking global cambia la puntuación y necesita decisión | P3 | V1.4 | La ficha enseña torneos, victorias y derrotas que cuadran con las batallas |

## 4.4 Batallas y cola

Las prácticas y las oficiales están bien separadas en el cálculo: sólo las de torneo puntúan. Lo que falta es poder separarlas al consultarlas.

**Estado**

| Id | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada en producción | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-BAT-01 | Crear y configurar una práctica | Batallas y cola | Sí | Sí | Sí | Usuario | Sí (`battle-new-page.test.tsx`) | Sí | Sí, 1v1, 2v2 y 4v4 con la versión actual | Sí |
| WEB-BAT-02 | Lista de batallas | Batallas y cola | Sí | Sí, con cursor | En parte | Visitante | Sí (`eq4-bots-teams.test.tsx`), sin el caso de más de 20 | Sí | No este caso | No |
| WEB-BAT-03 | Ver el detalle, las estadísticas y las versiones usadas | Batallas y cola | Sí | Sí | Sí | Quien ve la batalla | Sí (`battle-detail-page.test.tsx`) | Sí | Sí, 2.ª validación | Sí |
| WEB-BAT-04 | Ver la batalla en directo | Batallas y cola | Sí | Sí | Sí | Según la visibilidad | Sí (`spectator.e2e.test.ts`) | Sí | Sí, 2.ª validación; el directo público, no | Sí |
| WEB-BAT-05 | Cancelar o detener una batalla | Batallas y cola | Sí | Sí | Sí, Batallas y cola | Administrador | Sí (`adm4-battles-queue.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-BAT-06 | Listar batallas y trabajos de la cola (W-16) | Batallas y cola | Sí | Sí | Sí | Administrador | Sí (`adm4-battle-queue-page.test.tsx`) | Sí | Sí, 1.ª o 2.ª validación | Sí |
| WEB-BAT-07 | Reencolar un trabajo en revisión | Batallas y cola | Sí | Sí | Sí | Administrador | Sí (`p1-cola-recuperacion.test.tsx`) | Sí | No consta | Sí |
| WEB-BAT-08 | Descartar o cerrar un trabajo atascado (W-10) | Batallas y cola | Sí | Sí | Sí | Administrador | Sí (`adm4-battles-queue.test.ts`) | Sí | En parte: con batallas, no con una validación de bot | Sí, según pruebas |
| WEB-BAT-09 | Diagnosticar errores | Batallas y cola | Sí | Sí | Sí | Administrador; en lo suyo, el dueño | Sí (`adm4-battles-queue.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-BAT-10 | Consultar los contenedores de una batalla | Batallas y cola | En parte | En parte | En parte | Dueño y personal | En parte | Sólo la parte que existe | No | En parte |
| WEB-BAT-11 | Límites, tiempos y consumo | Batallas y cola | Sí | Sí | Sí, Ajustes, Estado y detalle | Administrador | Sí (`mg-runtime-settings.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-BAT-12 | Habilitar la captura de bandera (W-11) | Batallas y cola | Sí | Sí | Sí, Ajustes | Administrador | Sí (`ctf-temporary-block.test.tsx`) | Sí | Sí, 1.ª validación y actual | Sí |
| WEB-BAT-13 | Exportar resultados | Batallas y cola | En parte | En parte | En parte | Quien ve el replay | Sí, el replay | Sólo la parte que existe | Sí, replay | No |
| WEB-BAT-14 | Archivar o borrar batallas | Batallas y cola | No | No | No | — | No procede | No | No | No |
| WEB-BAT-15 | Separar prácticas, pruebas y oficiales | Batallas y cola | En parte | No hay filtro | En parte | Visitante | Sí, que la práctica no puntúa | Sólo la parte que existe | Sí, 1.ª validación | No |

**Limitaciones y trabajo pendiente**

| Id | Limitaciones | Ficheros | Trabajo pendiente | Prioridad | Versión | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-BAT-01 | La pantalla sólo carga 100 bots, equipos y versiones de mapa | `apps/api/src/routes/battles.ts:640,897`, `battle-rules.ts:29`, `apps/web/src/pages/BattleNewPage.tsx:293` | Buscar en el servidor | P3 | V1.1 | Con 101 bots se puede elegir cualquiera |
| WEB-BAT-02 | **Defecto nuevo.** Sólo enseña las 20 más recientes, sin «cargar más». Sólo filtra por estado, y el filtro por bot actúa sobre esas 20 | `apps/web/src/pages/BattlesPage.tsx:45`, `apps/api/src/routes/battles.ts:604` | Paginación y filtros en el servidor | P2 | V1.1 | Con 72 batallas se llega a la más antigua y se filtra por bot, torneo, modo, mapa, fecha y tipo |
| WEB-BAT-03 | — | `apps/api/src/routes/battles.ts:634,766,797` | Nada | P4 | sin versión | — |
| WEB-BAT-04 | — | `apps/api/src/routes/battles.ts:719` | Comprobar el directo público | P3 | V1.1 | Un visitante sin cuenta ve una batalla pública con la función activada |
| WEB-BAT-05 | Quien la creó no puede cancelarla. No se deshace | `apps/api/src/routes/admin-battles.ts:92` | Que el creador cancele su práctica en espera | P3 | V1.1 | El creador cancela la suya antes de empezar y no la de otro |
| WEB-BAT-06 | — | `apps/api/src/routes/admin-battles.ts:77,82,87` | Nada | P4 | sin versión | — |
| WEB-BAT-07 | Hasta 5 veces. Una batalla ya dada por fallida no se puede repetir: hay que crear otra | `apps/api/src/routes/admin-battles.ts:101` | Botón «Repetir con la misma configuración» | P3 | V1.1 | Crea una batalla nueva igual y enlaza con la fallida |
| WEB-BAT-08 | No se deshace. Quedan cuatro batallas de noviembre por descartar | `apps/api/src/routes/admin-battles.ts:109` | Que el propietario descarte las cuatro | P2 | V1.1 | La cola no tiene trabajos en revisión |
| WEB-BAT-09 | Los mensajes se limpian antes de enseñarlos | `apps/api/src/services/admin-battle-queue.ts` | Nada | P4 | sin versión | — |
| WEB-BAT-10 | Se ve cómo acabó cada bot, no la lista de contenedores vivos ni los que hayan quedado huérfanos | `apps/api/src/routes/battles.ts:797` | Lista de sólo lectura por batalla | P3 | V1.2 | Administración enseña los contenedores activos y a qué batalla pertenecen, sin dar ninguna orden |
| WEB-BAT-11 | El consumo se ve por batalla, no acumulado | `apps/api/src/routes/battles.ts:797` | Resumen por usuario y por día | P4 | V1.2 | Se ve el tiempo de cálculo por cuenta en un periodo |
| WEB-BAT-12 | Deshabilitada hasta descartar las cuatro batallas antiguas | `apps/api/src/ctf-practice.ts` | Nada en el código | P4 | sin versión | — |
| WEB-BAT-13 | Se descarga el replay, no una tabla de resultados | operación `GET /replays/<id>/export` | Descarga en CSV y JSON con los filtros de la lista | P3 | V1.4 | El fichero tiene las mismas filas que la lista filtrada |
| WEB-BAT-14 | No existe. Buscado `archive`, `delete` y rutas de borrado en la API. Sólo el replay va a la papelera | — | Archivado reversible | P1 | V1.1 | Ver WEB-TEMP-09 |
| WEB-BAT-15 | La lista no dice si es práctica u oficial salvo por la columna «Torneo», y «prueba» no existe | `apps/api/src/routes/battles.ts:604,640` | Etiqueta y filtro | P1 | V1.1 | Ninguna batalla de prueba aparece en la lista normal |

## 4.5 Torneos

Un torneo nace abierto a inscripciones, se cierra, se juega y termina. Después de crearlo no se puede cambiar ningún dato suyo, salvo la forma de inscribirse.

**Estado**

| Id | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada en producción | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-TOR-01 | Crear un torneo (W-21) | Torneos | Sí | Sí | Sí | Organizador | Sí (`admin-web-lote-a.test.tsx`) | Sí | Sí, 1.ª y 2.ª validación | En parte |
| WEB-TOR-02 | Lista de torneos | Torneos | Sí | Sí, con cursor | En parte | Visitante | Sí (`r37-panel-pages.test.tsx`), sin el caso de más de 20 | Sí | No este caso | No |
| WEB-TOR-03 | Editar un torneo | Torneos | No | No | No | — | No procede | No | No | No |
| WEB-TOR-04 | Inscribir un bot | Torneos | Sí | Sí | Sí, con un límite | Usuario | Sí (`r37-panel-pages.test.tsx`) | Sí | Sí, 1.ª validación | En parte |
| WEB-TOR-05 | Inscribir un equipo, con el permiso de cada dueño | Torneos | Sí | Sí | Sí | Capitán; cada dueño da permiso | Sí (`team-enrollment-entry.test.tsx`) | Sí | Sí, 2.ª validación | Sí |
| WEB-TOR-06 | Retirar o excluir una inscripción (W-01) | Torneos | Sí | Sí | Sí | Dueño, u organizador si ya no puede competir | Sí (`tournament-blocked-entries.test.tsx`) | Sí | Sí, 1.ª validación | En parte |
| WEB-TOR-07 | Invitaciones a un torneo | Torneos | Sí | Sí | Sí | Organizador | Sí (`v1-tournament-invitation.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-TOR-08 | Cerrar inscripciones y arrancar | Torneos | Sí | Sí | Sí | Organizador | Sí (`v1-worker-tournament-advance.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-TOR-09 | Cuadro | Torneos | Sí | Sí | Sí | Visitante con enlace | Sí (`bracket-page.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-TOR-10 | Grupos (fase de grupos y eliminatoria) | Torneos | No | No | No | — | No procede | No | No | No |
| WEB-TOR-11 | Liga y todos contra todos | Torneos | Sí | Sí | Sí | Organizador | Sí (`formats.test.ts`, `v1-tournament-cycle.e2e.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-TOR-12 | Sistema suizo | Torneos | Sí | Sí | Sí | Organizador | Sí (`formats.test.ts`) | Sí | No | En parte |
| WEB-TOR-13 | Eliminación simple | Torneos | Sí | Sí | Sí | Organizador | Sí (`formats.test.ts`) | Sí | No un ciclo completo: el de prueba se canceló | Sí, según pruebas |
| WEB-TOR-14 | Doble eliminación | Torneos | Sí | Sí | Sí | Organizador | Sí (`v1-tournament-cycle.e2e.test.ts`) | Sí | En parte, 2.ª validación: sólo la vista previa | Sí, según pruebas |
| WEB-TOR-15 | Simular antes de empezar (W-08) | Torneos | Sí | Sí | Sí | Organizador | Sí (`admin-web-lote-e.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-TOR-16 | Pausar y reanudar | Torneos | No | No | No | — | No procede | No | No | No |
| WEB-TOR-17 | Desatascar un torneo | Torneos | Sí | Sí | Sí, Batallas y cola | Administrador | Sí (`adm4b-schedule.test.ts`) | Sí | No consta | Sí, según pruebas |
| WEB-TOR-18 | Cancelar un torneo | Torneos | Sí | Sí | Sí | Organizador | Sí (`tournament-cancel.test.tsx`) | Sí | Sí, 1.ª validación | En parte |
| WEB-TOR-19 | Corregir o anular un resultado | Torneos | En parte | No | No | — | Sí (`standings-season.test.ts`) | Sólo la parte que existe | No | No |
| WEB-TOR-20 | Archivar o eliminar un torneo | Torneos | No | No | No | — | No procede | No | No | No |
| WEB-TOR-21 | Historial de cambios de un torneo | Torneos | En parte | En parte | En parte | Administrador | Sí, la auditoría | Sólo la parte que existe | Sí, auditoría | En parte |
| WEB-TOR-22 | Clasificación individual de un torneo | Torneos | En parte | No | No | — | Sí, el cálculo | Sólo la parte que existe | No | No |
| WEB-TOR-23 | Clasificación por equipos de un torneo (W-04) | Torneos | Sí | Sí | Sí | Visitante | Sí (`admin-web-lote-a.test.tsx`) | Sí | Sí, 2.ª validación | Sí |
| WEB-TOR-24 | Exportar un torneo | Torneos | No | No | No | — | No procede | No | No | No |

**Limitaciones y trabajo pendiente**

| Id | Limitaciones | Ficheros | Trabajo pendiente | Prioridad | Versión | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-TOR-01 | No se elige la temporada. El formulario se enseña también a quien no puede crear | `apps/api/src/routes/tournaments.ts:254` | Elegir temporada; ocultar el formulario a los demás | P1 | V1.1 | El torneo nuevo queda en la temporada elegida; sin permiso no hay formulario |
| WEB-TOR-02 | **Defecto nuevo.** Sólo los 20 más recientes, sin «cargar más», filtros ni buscador. En producción hay 21: el más antiguo ya no se ve | `apps/web/src/pages/TournamentsPage.tsx:71`, `apps/api/src/routes/tournaments.ts:233` | Paginación, filtros y buscador | P2 | V1.1 | Con 21 torneos se llega al primero y se filtra por estado y temporada |
| WEB-TOR-03 | No se corrige nombre, mapas ni fechas. Hay que cancelarlo y crear otro | `apps/api/src/routes/tournaments.ts` (sin ruta de modificación) | Editar mientras esté abierto, con auditoría | P2 | V1.1 | El nombre cambia siempre; los mapas y las reglas, sólo sin inscritos |
| WEB-TOR-04 | **Defecto nuevo.** El selector sólo carga los 20 bots más recientes de la persona. El propietario tiene 39 | `apps/web/src/pages/TournamentDetailPage.tsx:211`, `apps/api/src/routes/tournaments.ts:635` | Cargar todos los bots propios | P2 | V1.1 | Con 39 bots se puede inscribir cualquiera que sea elegible |
| WEB-TOR-05 | — | `apps/api/src/routes/tournaments.ts:736,1106-1168` | Nada | P4 | sin versión | — |
| WEB-TOR-06 | El organizador no puede excluir a quien sí puede competir; sólo con inscripciones abiertas | `apps/api/src/routes/tournaments.ts:942` | Exclusión con motivo | P3 | V1.4 | El organizador excluye con motivo y el dueño lo ve |
| WEB-TOR-07 | — | `apps/api/src/routes/tournaments.ts:526-618` | Nada | P4 | sin versión | — |
| WEB-TOR-08 | La fecha de cierre es sólo informativa. Un torneo creado por la API con semillas comprometidas no se puede cerrar desde la web | `apps/api/src/routes/tournaments.ts:955` | Cierre automático opcional; decir claro que la fecha no cierra | P3 | V1.4 | Con la opción puesta, se cierra solo a su hora y queda auditado |
| WEB-TOR-09 | El enlace al cuadro sólo se enseña con sesión | `apps/api/src/routes/tournaments.ts:1318`, `apps/web/src/pages/BracketPage.tsx` | Enlace también sin sesión | P4 | V1.1 | Un visitante llega al cuadro desde la ficha |
| WEB-TOR-10 | No existe como formato. Buscado en los formatos del contrato y del planificador | `apps/tournament-worker/src/formats.ts` | Formato nuevo | P4 | V1.4 | Un torneo de dos grupos clasifica a los primeros y juega la final |
| WEB-TOR-11 | Falta la tabla individual (ver abajo) | `apps/tournament-worker/src/formats.ts` | Tabla individual | P2 | V1.1 | Ver la fila de clasificación individual |
| WEB-TOR-12 | Sin tabla; no usa el desempate Buchholz | `apps/tournament-worker/src/formats.ts` | Tabla y una prueba completa en el servidor | P3 | V1.4 | Un suizo de 5 bots termina en el servidor y su tabla cuadra |
| WEB-TOR-13 | — | `apps/tournament-worker/src/formats.ts` | Prueba completa en el servidor | P3 | V1.4 | Un torneo de 4 bots acaba con campeón |
| WEB-TOR-14 | — | `apps/tournament-worker/src/formats.ts` | Prueba completa en el servidor | P3 | V1.4 | Un torneo de 4 bots acaba con campeón, con repesca |
| WEB-TOR-15 | — | `apps/api/src/routes/tournaments.ts:1255,1271` | Nada | P4 | sin versión | — |
| WEB-TOR-16 | No hay pausa de un torneo. El modo de mantenimiento para toda la plataforma | buscado `pause` y `pausa` en la API y el planificador | Pausa por torneo | P2 | V1.4 | En pausa no empieza ninguna batalla; las que están en curso terminan |
| WEB-TOR-17 | — | `apps/api/src/routes/admin-battles.ts:117-130` | Nada | P4 | sin versión | — |
| WEB-TOR-18 | Sólo antes de jugarse. Uno en marcha no se puede cancelar. No se deshace | `apps/api/src/routes/tournaments.ts:86,1204`, `admin-battles.ts:138` | Cancelar en marcha, conservando lo jugado | P2 | V1.4 | Se cancela a medias, lo jugado se conserva y nada nuevo empieza |
| WEB-TOR-19 | **La ayuda habla de batallas anuladas, pero nadie puede anular una.** La función existe, sólo la usan las pruebas y no se puede deshacer | `apps/tournament-worker/src/standings.ts:293` | Anular con motivo, vista previa y auditoría | P3 | V1.4 | Anular devuelve el Elo y recalcula; queda quién, cuándo y por qué |
| WEB-TOR-20 | No existe. Los cancelados se quedan en la lista | `apps/api/src/routes/tournaments.ts:233` | Archivado reversible | P1 | V1.1 | Ver WEB-TEMP-09 |
| WEB-TOR-21 | Está en la auditoría general; el organizador no lo ve | `apps/api/src/routes/admin.ts:28` | Sección «Historial» en la ficha | P3 | V1.4 | El organizador ve los cambios de su torneo |
| WEB-TOR-22 | **Hueco nuevo.** En liga, suizo y todos contra todos no hay tabla: sólo batallas sueltas. El campeón se guarda y no se enseña | `apps/tournament-worker/src/results.ts:538`, `apps/web/src/pages/TournamentDetailPage.tsx:579` | Tabla y campeón en la API y la ficha | P2 | V1.1 | Una liga terminada enseña tabla, puntos y campeón, iguales a los del cálculo interno |
| WEB-TOR-23 | — | `apps/api/src/routes/tournaments.ts:1370` | Nada | P4 | sin versión | — |
| WEB-TOR-24 | No existe. Buscado `export` y `csv` en la API y la web | — | Descargar cuadro, resultados y reglas | P3 | V1.4 | El fichero permite reconstruir la tabla |

## 4.6 Temporadas y clasificación

El diseño completo está en [SEASONS](SEASONS.md). La temporada existe en la base de datos, pero nadie puede gestionarla.

**Estado**

| Id | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada en producción | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-TEMP-01 | Ver la clasificación por modo | Temporadas y clasificación | Sí | Sí | Sí, Ranking | Visitante | Sí (`ranking-page.test.tsx`) | Sí | Sí, 1.ª validación | En parte |
| WEB-TEMP-02 | Cálculo de Elo y tabla al acabar cada batalla oficial | Temporadas y clasificación | Sí | Interno | Se ve el resultado | Sistema | Sí (`ratings.test.ts`, `standings-season.test.ts`) | Sí | Sí, 1.ª validación | Sí |
| WEB-TEMP-03 | Consultar otra temporada | Temporadas y clasificación | Sí | Sí, `seasonId` | Sólo en la ficha del bot | Visitante | Sí, la API | Sí | No: sólo hay una | En parte |
| WEB-TEMP-04 | Crear, activar y cerrar temporadas | Temporadas y clasificación | No | No | No | — | Sólo que los dos valores fijos coinciden | No | No | No |
| WEB-TEMP-05 | Temporadas de pruebas y oficiales | Temporadas y clasificación | No | No | No | — | No procede | No | No | No |
| WEB-TEMP-06 | Empezar una clasificación limpia | Temporadas y clasificación | En parte | No | No | — | Sí, temporadas independientes (`stat-season.test.ts`) | Sólo la parte que existe | No | No |
| WEB-TEMP-07 | Conservar o reiniciar el Elo | Temporadas y clasificación | En parte | No | No | — | No procede | Sólo la parte que existe | No | No |
| WEB-TEMP-08 | Reconstruir una clasificación | Temporadas y clasificación | En parte | No | No | — | Sí, la tabla; el Elo no existe | Sólo la parte que existe | No | No |
| WEB-TEMP-09 | Excluir y archivar datos de prueba | Temporadas y clasificación | No | No | No | — | No procede | No | No | No |
| WEB-TEMP-10 | Preservar el reglamento histórico | Temporadas y clasificación | Sí | Sí | Sí, en torneos y batallas | Visitante | Sí (`rules-battle-detail.test.tsx`) | Sí | Sí, 2.ª validación | Sí |
| WEB-TEMP-11 | Reinicio competitivo previo a V1 | Temporadas y clasificación | Sí | Sí | Sí, Mantenimiento | Administrador | Sí (`adm7-maintenance-reset.test.ts`) | Sí | No: no se debe ejecutar | No sirve para esto |

**Limitaciones y trabajo pendiente**

| Id | Limitaciones | Ficheros | Trabajo pendiente | Prioridad | Versión | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-TEMP-01 | Mezcla pruebas y juego real: todas las filas actuales vienen de pruebas | `apps/api/src/routes/standings.ts:20` | Temporada limpia y exclusión de pruebas | P1 | V1.1 | El ranking normal no enseña ninguna fila de prueba |
| WEB-TEMP-02 | No se toca en este diseño | `apps/tournament-worker/src/ratings.ts:94`, `standings.ts:203` | Nada | P4 | sin versión | — |
| WEB-TEMP-03 | El ranking no tiene selector | `apps/web/src/pages/RankingPage.tsx:40` | Selector de temporada | P1 | V1.1 | Se elige una temporada cerrada y se ve su tabla final |
| WEB-TEMP-04 | Cambiar de temporada exige tocar el código y una migración, y desplegar | `apps/tournament-worker/src/season.ts:24`, `apps/api/src/db/migrations.ts:543` | Tabla y pantalla de temporadas | P1 | V1.1 | Se abre una temporada desde la web sin desplegar nada |
| WEB-TEMP-05 | No existe la distinción | — | Tipo de temporada | P1 | V1.1 | Un torneo en temporada de pruebas no aparece en el ranking oficial |
| WEB-TEMP-06 | El cálculo ya empieza en 1000 en una temporada nueva; falta poder abrirla | `apps/tournament-worker/src/ratings.ts:182` | Ver la fila de crear temporadas | P1 | V1.1 | La temporada nueva empieza vacía y la anterior se conserva igual |
| WEB-TEMP-07 | Hoy siempre se reinicia | `apps/tournament-worker/src/ratings.ts` | Opción de conservar | P3 | V1.4 | Al abrir se elige; con «conservar», el primer valor es el último de la anterior |
| WEB-TEMP-08 | La tabla se recalcula sola; no hay recálculo del Elo ni comparación | `apps/tournament-worker/src/standings.ts:203` | Comparar primero, aplicar después | P2 | V1.1 | La comparación da cero diferencias en una temporada sana y detecta una alterada en laboratorio |
| WEB-TEMP-09 | No existe ninguna operación. Diseño en [TEST-DATA-ARCHIVE](TEST-DATA-ARCHIVE.md) | — | Clasificar como prueba y archivar, reversible | P1 | V1.1 | Lo marcado sale de listados, estadísticas y ranking, y al deshacerlo todo queda como estaba |
| WEB-TEMP-10 | Cada torneo y batalla guarda su copia de las reglas; falta la política de la temporada | columna `rules` de torneos y batallas | Guardar también la política de cada temporada | P2 | V1.1 | La temporada cerrada enseña con qué reglas se puntuó |
| WEB-TEMP-11 | Borra todo lo competitivo, no se deshace y hoy se niega porque hay replays | `apps/api/src/services/v1-reset.ts` | No usarlo para limpiar pruebas | P2 | V1.1 | Con temporadas, deja de ser necesario; decidir si se retira |

## 4.7 Mapas

**Estado**

| Id | Función | Área | Existe en backend | Existe en API | Existe en web | Rol necesario | Probada | Desplegada | Verificada en producción | Funciona completamente |
|---|---|---|---|---|---|---|---|---|---|---|
| WEB-MAP-01 | Crear y editar en el editor | Mapas | Sí | Sí | Sí | Usuario | Sí (`map-editor-ui.test.tsx`) | Sí | Sí, 2.ª validación | Sí |
| WEB-MAP-02 | Validar | Mapas | Sí | Sí | Sí | Dueño | Sí (`map-editor.test.tsx`) | Sí | Sí, 2.ª validación | Sí |
| WEB-MAP-03 | Versiones | Mapas | Sí | Sí | Sí | Dueño | Sí (`public-api.test.ts`) | Sí | Sí, 2.ª validación | Sí |
| WEB-MAP-04 | Publicar | Mapas | Sí | Sí | Sí | Dueño u organizador | Sí (`maps-page.test.tsx`) | Sí | Sí, 2.ª validación | Sí |
| WEB-MAP-05 | Lista de mapas | Mapas | Sí | Sí, con cursor | En parte | Visitante | Sí (`maps-page.test.tsx`), sin más de 20 | Sí | No este caso | No |
| WEB-MAP-06 | Generar un mapa automático | Mapas | Sí | Sí | Sí | Organizador | Sí (`public-api.test.ts`) | Sí | Sí, 2.ª validación | Sí |
| WEB-MAP-07 | Importar y exportar | Mapas | Sí | Sí | Sí | Usuario | Sí (`map-editor.test.tsx`) | Sí | Sí, 1.ª validación | Sí |
| WEB-MAP-08 | Retirar y devolver una versión publicada | Mapas | Sí | Sí | Sí, Catálogo y mapas | Administrador | Sí (`v1-mod-sessions.test.ts`) | Sí | Sí, 1.ª validación | En parte |
| WEB-MAP-09 | Eliminar borradores y mapas | Mapas | No | No | No | — | No procede | No | No | No |
| WEB-MAP-10 | Vista previa | Mapas | Sí | Sí | Sí | Visitante | Sí (`maps-page.test.tsx`) | Sí | Sí, 2.ª validación | En parte |
| WEB-MAP-11 | Saber qué batallas y torneos usan un mapa | Mapas | En parte | No | No | — | En parte | Sólo la parte que existe | No | No |

**Limitaciones y trabajo pendiente**

| Id | Limitaciones | Ficheros | Trabajo pendiente | Prioridad | Versión | Criterio de aceptación |
|---|---|---|---|---|---|---|
| WEB-MAP-01 | — | `apps/api/src/routes/maps.ts:361` | Nada | P4 | sin versión | — |
| WEB-MAP-02 | — | `apps/api/src/routes/maps.ts:302,361` | Nada | P4 | sin versión | — |
| WEB-MAP-03 | Una versión publicada no cambia nunca | `apps/api/src/routes/maps.ts:286,375` | Nada | P4 | sin versión | — |
| WEB-MAP-04 | — | `apps/api/src/routes/maps.ts:382` | Nada | P4 | sin versión | — |
| WEB-MAP-05 | **Defecto nuevo.** Sólo las 20 versiones más recientes, sin «cargar más» ni buscador. Aún no afecta: hay menos de 20 | `apps/web/src/pages/MapsPage.tsx:81`, `apps/api/src/routes/maps.ts:250` | Paginación y buscador | P3 | V1.1 | Con 25 versiones se llega a la primera |
| WEB-MAP-06 | Los parámetros se escriben en JSON. No queda en la auditoría | `apps/api/src/routes/maps.ts:432` | Formulario con campos; auditoría | P4 | V1.4 | Se genera sin escribir JSON |
| WEB-MAP-07 | Importar no queda en la auditoría | `apps/api/src/routes/maps.ts:295,302` | Auditoría (WEB-USR-20) | P2 | V1.1 | Ver WEB-USR-20 |
| WEB-MAP-08 | El dueño no puede retirar el suyo. Sigue saliendo en la lista, con una etiqueta. La pantalla sólo carga 100 versiones | `apps/api/src/routes/moderation.ts:143` | Que el dueño retire el suyo; ocultar los retirados | P2 | V1.1 | La lista normal no enseña retirados |
| WEB-MAP-09 | No hay borrado (TD-042) | `docs/roadmap/technical-debt.md` (TD-042) | Borrar sólo lo que nunca se usó | P2 | V1.1 | Un borrador sin uso se borra; uno usado propone retirarlo |
| WEB-MAP-10 | La miniatura sólo existe después de publicar | `apps/api/src/routes/maps.ts:382` | Miniatura también en borradores | P4 | V1.4 | El borrador enseña su miniatura |
| WEB-MAP-11 | La base de datos protege el historial. El recuento sólo queda en la auditoría al retirar | `apps/api/src/routes/moderation.ts:143` | Enseñar el uso antes de retirar | P3 | V1.1 | Antes de confirmar se ven los torneos abiertos y las batallas que lo usan |

## Contradicciones con la documentación, ya corregidas

Encontradas en la auditoría. **Los documentos se corrigieron el 1 de enero de 2027**, salvo lo que se diga aquí; la tabla queda como registro.

| Documento | Dice | El código hace |
|---|---|---|
| `docs/user/rankings.md` | Si una batalla se anula después, su efecto se revierte | No hay forma de anularla: la función sólo la llaman las pruebas |
| `docs/user/battles.md` | Desde «Mis bots», el enlace filtra por un bot | Filtra sólo entre las 20 batallas más recientes de la plataforma |
| `docs/user/bots.md` | La sección Batallas enseña las últimas del bot | El mismo límite; puede decir que no ha jugado ninguna |
| `docs/user/bots.md` | «Retirar bot» lo pasa a Retirados | Es cierto, pero no dice que sigue en el ranking y que se puede seguir eligiendo para jugar |
| `docs/roadmap/pending-features.md` | No queda ningún hueco pendiente de programar | Vale para W-01 a W-23; esta matriz añade otros |

## Preguntas a producción

Medido el 1 de enero de 2027: ninguna batalla anulada; ninguna puntuación fuera de `season-1`; un trabajo devuelto a la cola desde la web. No consta ningún desatasco de torneo. Los tres torneos abiertos sin inscritos los decide el propietario.
