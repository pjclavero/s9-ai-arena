# Administración desde la web

Esta página es para quien tiene un rol de **administrador dentro del juego**. No es la guía del **operador del servidor** (instalar, hacer copias, actualizar), que está en [operaciones](../operations/index.md).

Una cuenta con rol **admin** ve en la barra una entrada **«Administración»** con cuatro pantallas: **Usuarios y seguridad**, **Sistema**, **Auditoría** y **Roles y permisos**, y además **Streaming** (ver [Streaming](#streaming)) **Batallas y cola** (ver [Batallas y cola](#batallas-y-cola)), **Moderación** (ver [Moderación de bots](#moderación-de-bots)) y **Catálogo y mapas** (ver [Catálogo y mapas](#catálogo-y-mapas)). Un **moderador** sólo ve **Moderación**. Encima de todas ellas, el panel **«Acceso público / Broadcast»** (ver [Acceso público](#acceso-público)). Un usuario sin el rol que abre una de ellas ve «No tienes permiso para esto».

Los usuarios se gestionan desde la sección **«Usuarios»** de la pantalla *Usuarios y seguridad* (ver [Usuarios](#usuarios)). No hay borrado de cuentas.

## Usuarios y seguridad

- **Usuarios**: listado, búsqueda, roles, bloqueo y recuperación de cuentas (sección siguiente).
- **Catálogo importado**: las versiones del catálogo de equipamiento, con su número de piezas.
- **Hallazgos de seguridad**: lo que detecta la validación de bots (dependencias no permitidas, secretos en el código…), con fecha, tipo, gravedad y detalle.
- **Auditoría (solo inserción)**: las últimas acciones registradas.

## Usuarios

La tabla **«Usuarios»** (la primera de *Usuarios y seguridad*) lista las cuentas de 20 en 20 (**«Cargar más»** pide la página siguiente) y se filtra con **«Buscar por nombre o email»** (no distingue mayúsculas; `%` y `_` se buscan tal cual). Cada fila muestra nombre, email, roles, si tiene 2FA y su estado (**activa** o **bloqueada**, y **recuperación pendiente** si hay un token vigente sin usar; si ese token restablecerá también la 2FA, lo dice: «recuperación pendiente (restablece la 2FA)»). Nunca se muestran contraseñas, secretos ni códigos de recuperación.

**Un solo administrador gestiona todo.** No hace falta que otro admin apruebe nada: puedes dar o quitar el rol `admin`, bloquear o desbloquear (también a otro admin) y recuperar la cuenta de cualquiera. Cada acción importante pide **escribir una frase exacta**, **tu contraseña** (y el código 2FA si tu cuenta lo tiene) cuando el servidor reautentica, y queda en la **auditoría**. Sólo hay un límite de seguridad: **nunca puede quedar 0 administradores activos** (ver abajo).

| Acción | Qué hace |
|---|---|
| **Roles** | pulsa **«Roles»** (se cargan los roles REALES de la cuenta), marca los roles y pulsa **«Guardar roles»**. La lista **sustituye** a la actual; vacía deja a la cuenta sin acceso. Cualquier cambio **anula los tokens de recuperación abiertos** de la cuenta. **Dar o quitar el rol `admin` (a quien sea, también a ti) pide tu contraseña** (y el 2FA si lo tienes); el resto de cambios, no. Pide la frase `CAMBIAR ROLES <email>`. |
| **Bloquear / Desbloquear** | un usuario bloqueado **no puede iniciar sesión** (aunque acierte la contraseña, ve «Cuenta bloqueada»), se le **cierran todas las sesiones** y se anulan sus tokens de recuperación. Puedes bloquear o desbloquear a cualquier cuenta, también a otro admin y a ti mismo. Frase `BLOQUEAR <email>` / `DESBLOQUEAR <email>`. |
| **Token de recuperación** | para un usuario que olvidó su contraseña (ver [abajo](#recuperar-la-cuenta-de-un-usuario)); vale también para la cuenta de otro admin. Frase `RECUPERAR <email>`. |

**Último admin protegido.** Quitar el rol `admin` o bloquear al **último administrador activo** (también a ti mismo) se rechaza con **409 `last_admin`**: la plataforma nunca se queda sin administrador. Se comprueba con un cerrojo, así que dos admins que se degraden a la vez no pueden dejarla vacía.

Todas las acciones quedan en la **auditoría** con quién las hizo (`admin.user.roles_set`, `admin.user.blocked`, `admin.user.unblocked`, `admin.user.recovery_token_issued`).

### Recuperar la cuenta de un usuario

No hay correo: el token se entrega **en persona o por un canal que controle el usuario**.

1. En la fila del usuario, **«Token de recuperación»**, escribe la frase y tu contraseña. Aparece el **token** una sola vez, con su caducidad (**30 minutos**). Si ya había uno vigente, queda anulado. No hay token para tu propia cuenta (usa «Mi cuenta»).
2. Dáselo al usuario. Él abre **«¿Has olvidado la contraseña?… canjéalo aquí»** en la pantalla de acceso (`#/reset`), pega el token y **elige él su contraseña** (mínimo 12 caracteres): tú nunca la conoces. El token vale **una sola vez**; al canjearlo se **cierran todas sus sesiones**. Si tiene 2FA, sigue necesitando su código para entrar, **salvo** que al emitir hayas marcado **«Restablecer también la 2FA»** (casilla visible si la cuenta tiene 2FA; por defecto desmarcada): entonces, al canjear, se desactiva la 2FA y se borran sus códigos (la activación de la 2FA tiene hoy su operación en la API; la pantalla propia llega con ACC-2FA, #351). Pide la frase `RESTABLECER 2FA <email>` en lugar de `RECUPERAR <email>`.
3. Un token caducado, usado, anulado (por un cambio de roles o de estado de la cuenta) o de una cuenta bloqueada se rechaza siempre con el mismo mensaje.

La **consola** (`reset-password`) es sólo el último recurso, para cuando ningún admin puede entrar: ver [recuperación de cuentas](../operations/account-recovery.md).

## Sistema

«Estado del sistema» muestra el entorno, la versión, si la base de datos responde, si la plataforma puede **ejecutar batallas** («Runner real» habilitado o deshabilitado), cuántos bots están listos para jugar y cuántos mapas hay publicados, además de los recuentos de batallas, builds y versiones por estado. Si las batallas no se ejecutan, lo dice con un aviso.

## Auditoría

Tabla de las últimas 100 acciones: fecha, acción (por ejemplo `tournament.created`, `map.published`, `bot.version.rejected`), objetivo, actor y correlación. El registro no se puede modificar ni borrar.

## Roles y permisos

La jerarquía de roles con su rango y la **matriz** de qué rol mínimo exige cada acción, con un filtro por ruta, método o rol.

## Acceso público

El panel **«Acceso público / Broadcast»**, en la parte superior de Administración, tiene dos interruptores que sólo puede cambiar un **admin** (cualquier otro rol recibe 403):

- **Espectador público**: batallas en directo sin cuenta.
- **Replays públicos**: batallas terminadas sin cuenta.

El valor se guarda en la base de datos y **manda siempre**; el cambio se aplica sin reiniciar nada y llega a todos los servicios en unos segundos (cinco por defecto). Cada cambio queda en la auditoría. Activarlos no publica todo: una batalla con un bot privado o de equipo sigue siendo privada salvo que sea de un torneo con retransmisión pública ([Visibilidad](visibility.md)). Poner un interruptor en apagado cierra el acceso aunque el operador haya dejado la variable de entorno encendida; ver [configuración](../operations/configuration.md).

## Streaming

Pantalla **Administración → Streaming**: emite una batalla (o un torneo) en directo hacia YouTube u
otra ingesta RTMPS, o la graba en MP4. Sólo para admin; un usuario normal no puede iniciar, parar,
cambiar el destino ni ver la clave. La ayuda completa está en **Ayuda → Administración: Streaming**
y la operación en [streaming.md](../operations/streaming.md).

- **Iniciar:** elige el destino (los botones «Retransmitir» del detalle de una batalla lo rellenan) y
  pulsa **Iniciar emisión**. Sólo puede haber **una** emisión: si ya hay otra, la pantalla lo dice y
  no la toca. El estado pasa por **Iniciando** y sólo marca **En directo** cuando la ingesta acepta
  el vídeo.
- **Detener:** **Detener emisión**. Pulsarlo dos veces no rompe nada.
- **Estados:** desactivado, listo, iniciando, en directo, grabando, reconectando, abandonada (los
  reintentos se agotaron), interrumpida (la emisión se cortó; por ejemplo, se reinició el servicio)
  y servicio no disponible. Desde **abandonada** o **interrumpida** basta con volver a pulsar
  **Iniciar emisión** (o **Reiniciar emisión**).
- **Errores habituales:** «ya hay una emisión activa», «el streaming está desactivado», «no hay clave
  de emisión configurada», «la clave se guardó para otra URL de ingesta» y «servicio de emisión no
  disponible». El último error del servicio se muestra redactado: nunca aparece la clave.
- **La clave:** se escribe una vez en **Credenciales** y después sólo se ve «configurada (****ABCD)».
  Para cambiarla, escribe la nueva; se aplica en el siguiente inicio o reinicio.

## Batallas y cola

Pantalla **Administración → Batallas y cola** (`#/queue`). Lo hace **un solo administrador**, sin consola ni consultas a mano a la base de datos, y sin que otro admin apruebe nada.

**Ver.** Arriba, las batallas con su trabajo de la cola, filtrables por **estado** (programada, en juego, terminada, fallida), **tipo de fallo** (incluida *cancelada*), **sólo pendientes de revisión** (`needs_review`) y **torneo**. Debajo, la **cola de trabajos** (por defecto, los pendientes de revisión). **«Detalle»** muestra intentos y máximo, el **último error** (redactado por el servidor, ver abajo), la clase de fallo, los fallos por tipo, el lock, el estado del lease de la batalla y las fechas. Sólo aparecen los botones que el servidor permite en ese momento; la API lo vuelve a comprobar al confirmar. En la fila de una batalla de torneo, **«Diagnosticar torneo»** abre el diagnóstico de su torneo sin tener que copiar su identificador.

**Qué se redacta del último error.** Antes de enviarlo a la pantalla, el servidor sustituye, en este orden:

- las credenciales de una dirección (`esquema://usuario:clave@` queda `esquema://***@`);
- los tokens JWT (`[jwt]`); el valor entero de la cabecera `Authorization` o `Proxy-Authorization` con cualquier esquema (`Bearer`, `Basic`, `token`…) y el de `Cookie` o `Set-Cookie`, hasta el final de la línea (o hasta `,` o `;` en `Authorization`); y lo que sigue a `Bearer` o `Basic` sueltos;
- el valor de una clave sensible, escrita como `clave=valor`, `clave: valor`, `"clave":"valor"` (también con comillas escapadas dentro del valor) o `?clave=` en una dirección. El nombre de la clave se trocea en palabras (por `_`, `-`, `.` y por la mayúscula de en medio de `authToken`) y es sensible si **contiene** `password`, `passwd`, `secret`, `credential`, `apikey`, `streamkey`, `passwort`, `kennwort`, `senha`, `contraseña` (o `contrasena`) o `motdepasse`, o si **una de sus palabras** es `pwd`, `pw`, `pass`, `token`, `auth`, `key`, `session` o `clave`. Así se tapan `access_token=`, `client_secret=`, `db_password=`, `PGPASSWORD=`, `x-api-key:`, `mot_de_passe=`, `?pass=`, `?key=` o `authToken=`, pero no `Unauthorized:`, `author:`, `AuthorizationError:` ni `tokenizer:`, que conservan lo que sigue. Con `host` o `hostname` el valor queda `[host]`;
- los tokens con formato conocido (`ghp_…`, `github_pat_…`, `AKIA…`, `xox?-…`, `sk-…`), que quedan `[token]`;
- las rutas `file:///…` y `unix:///…` (quedan `file://[ruta]`, `unix://[ruta]`), las rutas absolutas (`/…/…`) y las de usuario (`~/…`), que quedan `[ruta]`;
- los nombres de host: el de una dirección, el que acompaña a un error de red (`ENOTFOUND`, `ECONNREFUSED`…) y cualquier nombre con dos o más puntos (`db.internal.lan`), que quedan `[host]`. **No** se tocan los nombres de fichero que acaban en una extensión conocida (`rules.v1.json`, `standings.test.ts`, `.js`, `.yaml`, `.log`, `.s9r`…) ni las rutas de propiedad con una palabra en `camelCase` (`battle.result.endReason`);
- las direcciones IPv4 e IPv6, con o sin corchetes y puerto, que quedan `[ip]`;
- los identificadores largos: hexadecimal de 40 caracteres o más (`[id]`); base64 de 40 o más, y base64url (con `-`) de 40 o más que mezcle mayúsculas, minúsculas y dígitos (`[redactado]`).

El texto se recorta a 500 caracteres. Se conserva el código inicial entre corchetes (`[engine_start_failure]`…), los identificadores de batalla, las horas y los códigos de error. Nunca se muestra quién tiene la reserva de una batalla.

Cada acción pide **escribir la frase exacta que muestra la pantalla** (la fija el servidor), **tu contraseña** (y el código 2FA si tu cuenta lo tiene) y queda en la **auditoría**. Si el código 2FA ya se usó, la pantalla lo dice («Ese código ya se ha usado»): espera al siguiente.

| Acción | Cuándo | Qué hace |
|---|---|---|
| **Cancelar** | batalla programada, en cola o en juego | La batalla termina **cancelada** (`failed` / `cancelled`): **sin resultado, sin Elo ni clasificación**. Si se estaba jugando, el servicio que la ejecuta la detiene en unos segundos (al renovar su reserva) y retira los procesos de los bots; si ese servicio ya no existe, los retira el recolector automático. Cancelar dos veces no hace nada más. Una batalla terminada no se cancela. Frase `CANCELAR BATALLA <8 primeros caracteres>`. |
| **Reencolar** | trabajo pendiente de revisión | Vuelve a la cola con **intentos nuevos** (como mucho **5 reencolados** por trabajo). Si es una batalla, sólo se reabre si **nadie la está jugando**, no terminó, no se canceló y su enfrentamiento y su torneo siguen abiertos: **nunca se juega dos veces**. Frase `REENCOLAR <8 primeros>`. |
| **Descartar** | trabajo pendiente de revisión | El trabajo queda **descartado** (terminal). Si su batalla seguía abierta, termina **cancelada** sin resultado. Frase `DESCARTAR <8 primeros>`. |
| **Desatascar un torneo** | torneo en juego que no avanza | Escribe el identificador del torneo y pulsa **«Diagnosticar»**: la pantalla dice qué batallas están atascadas (pendientes de revisión o sin nada que las ejecute), cuáles se están jugando o esperan en cola (esas **no se tocan**) y qué enfrentamientos faltan por cerrar. **«Desatascar»** cierra las atascadas como **fallidas sin resultado** y la plataforma avanza el torneo con la regla de batalla fallida: el enfrentamiento queda **sin ganador** (en eliminatorias avanza el mejor cabeza de serie) y, si es la **final**, el torneo termina **sin campeón**. **No se inventa ningún resultado.** Frase `DESATASCAR TORNEO <8 primeros>`. |

Auditoría: `admin.battle.cancelled`, `admin.job.requeued`, `admin.job.discarded`, `admin.tournament.unstuck` (con quién lo hizo; nunca el texto del error ni la contraseña).

## Cerrar las sesiones de una cuenta

En **Usuarios**, **«Cerrar sesiones»** cierra TODAS las sesiones de la cuenta: tendrá que volver a iniciar sesión en cada dispositivo. Pide tu contraseña (y tu código 2FA si lo tienes) y la frase `CERRAR SESIONES <email>`. No bloquea la cuenta (para eso, **«Bloquear»**). Si la cuenta es la tuya, se conserva la sesión desde la que lo haces. Queda en la auditoría como `auth.sessions.revoked_by_admin` con el número de sesiones cerradas.

Cerrar una sesión invalida **en el acto** su token de renovación y su token de acceso: la plataforma comprueba la sesión en cada petición, así que un token ya emitido deja de valer inmediatamente (aunque su caducidad nominal sea de 15 minutos).

## Moderación de bots

Para **moderadores y administradores**. Lista los bots (todos, también los privados), abre sus versiones y permite:

- **Suspender** una versión: motivo obligatorio, contraseña (y código 2FA) y la frase literal `SUSPENDER <nombre del bot> v<versión>`, que exige el servidor. Una versión suspendida:
  - no se puede elegir para batallas ni inscribir en torneos nuevos;
  - si tenía una **inscripción pendiente**, esa inscripción deja de competir: el cierre de inscripciones lo señala y el organizador puede **excluirla** (o su dueño inscribir otra versión). No se inventa ningún resultado;
  - si estaba en una **batalla ya agendada** que aún no ha empezado, la plataforma la descalifica administrativamente antes de lanzarla;
  - una **batalla en curso no se toca**.
- **Reactivar** una versión suspendida (motivo, contraseña y frase en la web): vuelve al estado que tenía al suspenderla. Si estaba validándose, queda **rechazada** para que su dueño la reenvíe (su validación se perdió mientras estaba suspendida). Lo que se excluyó mientras tanto sigue excluido.

Auditoría: `bot.version.suspend` y `bot.version.reinstate`, con el motivo.

## Catálogo y mapas

Sólo **administrador**. Nada se borra.

- **Catálogo**: las versiones del catálogo son **inmutables**. **Importar** crea una versión nueva a partir de un JSON (un array de módulos o `{ catalogVersion, modules }`); cada módulo se valida en el servidor contra el esquema del catálogo. Para **«editar»**, pulsa **«Derivar versión nueva»**: carga los módulos de una versión existente, los cambias y los importas con otro nombre. **Retirar** una versión hace que no admita loadouts ni torneos nuevos (409 `catalog_retired`); lo ya creado con ella sigue igual. La versión por defecto de la plataforma no se puede retirar. Reactivar la devuelve.
- **Mapas**: publicar sigue en **Mapas** (dueño u organizador). Aquí se **retira** o reactiva una versión **publicada**: deja de elegirse para batallas y torneos nuevos (409 `map_retired`; «Nueva batalla» ya no la ofrece), pero las batallas agendadas, las que están en curso y sus replays la siguen usando. Un torneo ya creado conserva sus mapas.

Cada acción pide motivo (salvo importar) y contraseña (y código 2FA), y queda en la auditoría: `admin.catalog.imported`, `admin.catalog.retired`, `admin.catalog.reinstated`, `map.retired` (con cuántas batallas usan esa versión) y `map.reinstated`.

**Por qué «retirar» y no «archivar» ni borrar los mapas** (la plataforma no borra mapas): retirar es reversible, no cambia el estado de la versión (sigue publicada) y por tanto no rompe nada que la use (batallas agendadas, en curso, replays, enlaces). «Archivar» habría sido además ocultarla de los listados, lo que rompería la consulta de las batallas y replays que la usan sin aportar nada a la competición nueva, que es lo único que hay que impedir.

## Acciones de organizador

No son pantallas de administración, pero exigen roles altos:

- **Organizador**: crear torneos y cerrar inscripciones ([Torneos](tournaments.md)); generar mapas procedurales ([Mapas](maps.md)).

## Lo que no se hace desde la web

Activar la ejecución de batallas: es del operador del servidor (ver [operaciones](../operations/index.md) y [configuración](../operations/configuration.md)).

Siguiente: [Cuentas](accounts.md).
