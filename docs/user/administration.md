# Administración desde la web

Esta página es para quien tiene un rol de **administrador dentro del juego**. No es la guía del **operador del servidor** (instalar, hacer copias, actualizar), que está en [operaciones](../operations/index.md).

Una cuenta con rol **admin** ve en la barra una entrada **«Administración»** con cuatro pantallas: **Usuarios y seguridad**, **Sistema**, **Auditoría** y **Roles y permisos**, y además **Streaming** (ver [Streaming](#streaming)) **Batallas y cola** (ver [Batallas y cola](#batallas-y-cola)), **Replays** (ver [Replays y almacenamiento](#replays-y-almacenamiento)), **Backups** (ver [Backups](#backups)), **Moderación** (ver [Moderación de bots](#moderación-de-bots)), **Versiones no elegibles** (ver [Versiones no elegibles](#versiones-no-elegibles)), **Catálogo y mapas** (ver [Catálogo y mapas](#catálogo-y-mapas)), **Estado y avisos** (ver [Estado y avisos](#estado-y-avisos)) y **Versiones y comprobaciones** (ver [Versiones y comprobaciones](#versiones-y-comprobaciones)). Un **moderador** sólo ve **Moderación**. Encima de todas ellas, el panel **«Acceso público / Broadcast»** (ver [Acceso público](#acceso-público)). Un usuario sin el rol que abre una de ellas ve «No tienes permiso para esto».

Los usuarios se gestionan desde la sección **«Usuarios»** de la pantalla *Usuarios y seguridad* (ver [Usuarios](#usuarios)). No hay borrado de cuentas.

## Usuarios y seguridad

- **Usuarios**: listado, búsqueda, roles, bloqueo y recuperación de cuentas (sección siguiente).
- **Catálogo importado**: las versiones del catálogo de equipamiento, con su número de piezas.
- **Hallazgos de seguridad**: la tabla existe, pero hoy **siempre está vacía**: la validación de bots no guarda en ella lo que detecta. El motivo de un rechazo se ve en la versión del bot, en «Versiones y build».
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
2. Dáselo al usuario. Él abre **«¿Has olvidado la contraseña?… canjéalo aquí»** en la pantalla de acceso (`#/reset`), pega el token y **elige él su contraseña** (mínimo 12 caracteres): tú nunca la conoces. El token vale **una sola vez**; al canjearlo se **cierran todas sus sesiones**. Si tiene 2FA, sigue necesitando su código para entrar, **salvo** que al emitir hayas marcado **«Restablecer también la 2FA»** (casilla visible si la cuenta tiene 2FA; por defecto desmarcada): entonces, al canjear, se desactiva la 2FA y se borran sus códigos (el usuario puede volver a activarla en «Mi cuenta»). Pide la frase `RESTABLECER 2FA <email>` en lugar de `RECUPERAR <email>`.
3. Un token caducado, usado, anulado (por un cambio de roles o de estado de la cuenta) o de una cuenta bloqueada se rechaza siempre con el mismo mensaje.

La **consola** (`reset-password`) es sólo el último recurso, para cuando ningún admin puede entrar: ver [recuperación de cuentas](../operations/account-recovery.md).

### Crear una cuenta

Debajo de la lista de usuarios, **«Crear una cuenta»** sirve con el registro abierto o cerrado. No se envía ningún correo: el enlace lo entregas tú.

1. Escribe el **correo electrónico** y el **nombre visible**, y pulsa **«Crear la cuenta»**.
2. Aparece el **enlace de activación**, **una sola vez**. Pulsa **«Copiar el enlace»**; si el navegador no deja, queda seleccionado para copiarlo a mano. Entrégalo en persona o por un canal que sólo lea esa persona: quien lo tenga puede activar la cuenta.
3. Quien lo abre elige su contraseña y ya puede entrar. La cuenta nace como cualquier otra, con los roles **user** y **developer**.

**«Pendientes de activar»** lista las que faltan, con el estado de su enlace:

- **«Generar un enlace nuevo»**: el anterior deja de funcionar al momento. Úsalo si se perdió o caducó.
- **«Revocar el enlace»**: deja de funcionar al momento. La cuenta sigue en la lista, sin poder activarse, hasta que generes otro. No se borra.

Una cuenta pendiente no puede entrar, recuperar la contraseña ni competir. Mientras su enlace vale, nadie más puede registrarse con ese correo. Si ya hay una cuenta con el correo, se rechaza. Todo queda en la **auditoría**, sin el enlace.

Cuánto vale un enlace se elige en **Ajustes** (ver [Registro de cuentas](#registro-de-cuentas-en-ajustes-del-sistema)).

## Sistema

«Estado del sistema» separa cuatro cosas:

- **Ejecución de batallas**: si el servicio que juega las batallas está activo según su última señal de vida, cuántos bots están listos para jugar y cuántos mapas hay publicados. Que el servicio esté activo no garantiza por sí solo que las batallas avancen: si se quedan esperando, «Estado y avisos» lo detecta en la cola. Sólo avisa de que es probable que las batallas estén detenidas cuando el servicio ha dejado de dar señales; si no se puede comprobar, lo dice así, sin presentarlo como un fallo.
- **Servicios**: si la base de datos responde (el detalle de cada servicio está en «Estado y avisos»).
- **Versión desplegada**: la versión del código con la que se construyeron los servicios y el entorno (`NODE_ENV`). Lo que no está declarado aparece como «no declarado».
- **Pruebas automáticas**: el «runner real de pruebas E2E» y el digest del smoke bot son configuración de las pruebas automáticas del proyecto; en producción es normal que estén desactivados y **no** indican si las batallas se ejecutan.

Debajo están los recuentos de batallas, builds y versiones por estado.

### Registro de cuentas (en Ajustes del sistema)

En **Ajustes**, la tarjeta **«Registro de cuentas»** tiene dos opciones. Valen al momento, sin reiniciar nada, y quedan en la auditoría.

- **Registro**: **abierto** (así viene), cualquiera puede crear su cuenta. **Cerrado**, sólo las creas tú (ver [Crear una cuenta](#crear-una-cuenta)). Las cuentas que ya existen y los enlaces entregados siguen funcionando. Si el valor guardado no se puede leer, el registro queda cerrado y la tarjeta lo avisa.
- **Horas que vale un enlace de activación**: de 1 a 720; 72 si no lo cambias. Los enlaces ya entregados conservan su fecha; para cortar uno, revócalo.

### Verificación en dos pasos (en Ajustes del sistema)

En **Ajustes → Otros ajustes → Entrada a las cuentas**, `accounts.two_factor_enabled` la enciende o la apaga para todas las cuentas. Desmárcala, pulsa **«Guardar»** y confirma con tu contraseña. Apagada, basta con el email y la contraseña en toda la web. No se borra nada: si la vuelves a encender, las cuentas que la tenían tendrán que usar otra vez su app.

### Captura de bandera (en Ajustes del sistema)

En **Ajustes**, la tarjeta **«Captura de bandera»** habilita o deshabilita las batallas de este modo. El cambio vale al momento, sin reiniciar nada, y queda en la auditoría.

- **Deshabilitadas** (así viene): no se pueden crear ni volver a poner en cola. Las que ya estaban en la cola **esperan sin ejecutarse**: no se pierden ni gastan intentos, y **Batallas y cola** dice por qué esperan. Puedes cancelarlas. Si una ya se está jugando, termina.
- **Habilitadas:** se pueden crear otra vez, y las que esperaban se juegan solas.

Los torneos no admiten este modo.

### Límites (en Ajustes del sistema)

En **Ajustes**, la tarjeta **«Límites»** cambia los topes de uso. No hay que reiniciar nada y cada cambio queda en la auditoría.

| Límite | De fábrica | Márgenes |
|---|---|---|
| Registros por minuto desde la misma dirección de red | 30 | 1–120 |
| Inicios de sesión por minuto desde la misma dirección de red | 60 | 10–300 |
| Contraseñas falladas antes de bloquear 15 minutos | 20 | 5–50 |
| Versiones de bot por hora y usuario (crear y enviar a validación se cuentan aparte) | 60 | 5–600 |
| Espectadores a la vez por batalla | 100 | 10–200 |
| Partidas por enfrentamiento en un torneo | 10 | 1–50 |
| Batallas por torneo, contando todo el calendario | 150 | 10–500 |

Los cuatro primeros valen para la petición siguiente; el de espectadores tarda unos segundos, y bajarlo no echa a quien ya está mirando. Si mucha gente entra desde la misma red (un aula, una oficina), sube los de registro e inicio de sesión.

Los dos de torneos valen para los que se creen después: cada torneo conserva el límite de batallas con el que nació. Los anteriores a este límite admiten hasta 500; si uno pasa de ahí, no se puede cerrar y hay que cancelarlo. El servidor juega una batalla cada vez: 150 son entre 6 y 22 horas, según el modo y lo que dure cada una.

### Servicio de batallas (en Ajustes del sistema)

En **Ajustes del sistema**, la sección **«Servicio de batallas»** agrupa los límites del servicio que ejecuta las batallas. Todos se aplican **en caliente**, sin reiniciar nada:

| Ajuste | Rango | Cuándo surte efecto |
|---|---|---|
| Batallas simultáneas | 1–2 (defecto 1) | En unos 5 segundos. Subirlo empieza batallas nuevas al momento; bajarlo **no corta ninguna** batalla en curso: las que sobran terminan y no se empieza otra hasta bajar del nuevo valor. |
| Tope de tiempo por batalla | factor 1,1–2 (defecto 1,25) sobre su duración teórica | En la siguiente batalla que empiece. Pasado el tope, la batalla se detiene como fallo técnico. |
| CPU y memoria de cada bot | 0,5–1 CPU y 256–512 MiB (defecto 0,5 y 256) | En la siguiente batalla; todos los bots de una batalla reciben lo mismo. Nunca por debajo de lo usado al validar los bots. |
| Fallos de almacenamiento tolerados | 1–10 (defecto 5) | En el siguiente fallo de ese tipo. |
| Veces que una batalla puede agotar su tiempo | 1–3 (defecto 2) | En el siguiente fallo de ese tipo. |

Los cuatro primeros son **críticos**: guardarlos pide tu contraseña (y el código 2FA). Por el hardware fijo de la instalación, contando el caso peor de 8 bots por batalla, batallas simultáneas × 8 × memoria por bot no puede pasar de 4096 MiB, ni batallas simultáneas × 8 × CPU por bot de 4 CPU. Hoy eso deja **una batalla a la vez con 0,5 CPU por bot** (la memoria sí puede subir a 512 MiB); para más hace falta ampliar ese presupuesto en la instalación. Un valor fuera de rango o que rompa esas cuentas se rechaza sin guardar nada, y la cuenta usa las batallas simultáneas que de verdad aplica la instalación aunque no hayas guardado ninguna. El número de ticks de una batalla no se configura aquí (lo fijan las reglas del modo), ni los recursos de los servicios de la instalación.

## Auditoría

Todas las acciones registradas, de la más reciente a la más antigua: fecha, acción (por ejemplo `tournament.created`, `map.published`, `bot.version.rejected`), sobre qué fue y quién la hizo. Llegan de 50 en 50 y **«Cargar más»** sigue hasta el principio del historial. El registro no se puede modificar ni borrar.

- **Filtros:** por **acción** (basta una parte del nombre), por **autor** (nombre, email o identificador) y por **días**, los dos incluidos y según la hora de tu dispositivo. Pulsa **«Filtrar»** para aplicarlos y **«Quitar filtros»** para volver a todo.
- **Detalle:** despliega **«Ver detalle»** en una fila para ver los datos guardados con esa acción: el motivo, el valor anterior y el nuevo de un ajuste, y otros parecidos.
- **Datos que no se enseñan:** la pantalla sólo enseña los datos que la plataforma conoce como seguros, y descarta los que parecen contraseñas, códigos o enlaces. De los demás, la fila dice cuántos son. Un motivo escrito a mano se enseña: no pongas en él nada secreto.
- **Dirección IP:** si la acción la guardó, se ve en el detalle.

## Estado y avisos

Lo que hay que resolver ahora y cómo está cada servicio. **«Actualizar»** vuelve a comprobarlo; si falla, lo anterior sigue en pantalla con un aviso.

La **validación de bots** es el servicio que comprueba cada versión de un bot antes de poder publicarla. Aquí se ve:

- **Correcto:** da señal y toma trabajo.
- **Caído:** ha dejado de dar señal. Las versiones enviadas esperan; no se pierden.
- **Degradado:** da señal, pero hay versiones esperando más de diez minutos y no toma ninguna.
- **Desconocido:** todavía no ha publicado ninguna señal, por ejemplo a mitad de una actualización. No es un fallo.

Debajo, cuántas versiones esperan, desde cuándo la más antigua y si hay una en curso. Si la validación está caída o no toma trabajo, avisa al operador del servidor.

## Versiones y comprobaciones

Sólo **administrador**, y sólo lectura. Tiene dos tablas:

- **Versión de cada servicio:** si corre la misma que la API u otra distinta.
- **Comprobaciones:** base de datos, copias de seguridad, último ensayo de restauración y otras, con la fecha del último resultado y los días que han pasado.

| Resultado | Qué significa |
|---|---|
| **Correcto** | Comprobado y bien. |
| **Revisar** | Comprobado y no está bien; al lado dice por qué. |
| **Distinta de la API** | Ese servicio corre otra versión. Puede ser a propósito: no es un fallo ni cuenta para revisar. |
| **Antiguo** | Hay un resultado, pero es viejo: la última copia tiene más de 26 horas, o un servicio ha dejado de dar señal. |
| **Sin datos** | No consta que se haya hecho nunca. |
| **No se puede comprobar desde aquí** | La web no tiene forma de saberlo. No quiere decir que esté bien ni mal: lo comprueba el operador en el servidor. |

Del último ensayo de restauración se enseñan la fecha y la antigüedad, sin decir si es demasiado viejo. Si la copia ensayada es de otra versión de la base de datos, también porque la plataforma se actualizó después del ensayo, la fila lo dice: se leyó bien, pero no se podría restaurar desde la web. Se arregla con una copia y un ensayo nuevos.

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
- **Control de tasa:** en **Configuración avanzada**. *Constante* envía siempre el mismo caudal, que es lo que
  recomienda YouTube. *Con techo* gasta menos cuando la imagen casi no cambia, pero puede provocar avisos de caudal
  bajo. Se usa desde la **siguiente emisión** (o al reiniciar la actual); la tarjeta enseña lo guardado y lo que usa
  la emisión en curso.
- **La clave:** se escribe una vez en **Credenciales** y después sólo se ve «configurada (****ABCD)».
  Para cambiarla, escribe la nueva; se aplica en el siguiente inicio o reinicio.

## Batallas y cola

Pantalla **Administración → Batallas y cola** (`#/queue`). Lo hace **un solo administrador**, sin consola ni consultas a mano a la base de datos, y sin que otro admin apruebe nada.

**Ver.** Arriba, las batallas con su trabajo de la cola, filtrables por **estado** (programada, en juego, terminada, fallida), **tipo de fallo** (incluida *cancelada*), **sólo pendientes de revisión** (`needs_review`) y **torneo**. Debajo, la **cola de trabajos** (por defecto, los pendientes de revisión). **«Detalle»** muestra intentos y máximo, el **último error** (redactado por el servidor, ver abajo), la clase de fallo, los fallos por tipo, el lock, el estado del lease de la batalla y las fechas. Sólo aparecen los botones que el servidor permite en ese momento; la API lo vuelve a comprobar al confirmar. En la fila de una batalla de torneo, **«Diagnosticar torneo»** abre el diagnóstico de su torneo sin tener que copiar su identificador.

**Más de 50.** Cada lista muestra las 50 filas más recientes y cuántas hay cargadas; **«Cargar más batallas»** y **«Cargar más trabajos»** traen las siguientes hasta el final. Lo que entre mientras tanto no repite ni salta filas: aparece arriba al volver a filtrar. Tras una acción se conservan las páginas cargadas.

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
| **Reencolar** | trabajo pendiente de revisión | Vuelve a la cola con **intentos nuevos** (como mucho **5 reencolados** por trabajo). Si es una batalla, sólo se reabre si **nadie la está jugando**, no terminó, no se canceló y su enfrentamiento y su torneo siguen abiertos: **nunca se juega dos veces**. Si su modo está deshabilitado en ese momento (por ejemplo, *Captura la bandera*), no se reencola: la fila muestra el modo de la batalla y el motivo, y sólo queda descartar. La **validación de un bot** (`bot_build`) tampoco se reencola: su dueño vuelve a enviar la versión y se crea una validación nueva. Frase `REENCOLAR <8 primeros>`. |
| **Descartar** | trabajo pendiente de revisión | El trabajo queda **descartado** (terminal). Si su batalla seguía abierta, termina **cancelada** sin resultado; si ya había terminado o fallado, no cambia. Si es la **validación de un bot**, la versión **no se valida**: queda rechazada (si no lo estaba ya) y su dueño puede volver a enviarla; si ya la había reenviado, la validación nueva sigue su curso. Cuando no quedan trabajos pendientes de revisión, el aviso de **Estado y avisos** desaparece en unos segundos. Frase `DESCARTAR <8 primeros>`. |
| **Reintentar calendario** | torneo **cerrado sin calendario** (su generación falló y quedó pendiente de revisión o descartada) | En la cola, la fila de la generación del calendario tiene **«Torneo sin calendario»**, que abre el diagnóstico. El calendario vuelve a generarse con **intentos nuevos** (como mucho 5 reintentos). Se genera **entero o nada**: nunca se duplican enfrentamientos ni batallas, y si ya se está generando otro reintento se rechaza. Si el torneo tiene restos de un calendario a medias de una versión anterior, no se reintenta: sólo queda cancelarlo. Frase `REINTENTAR CALENDARIO <8 primeros>`. |
| **Cancelar torneo** | torneo **cerrado sin calendario** con la generación atascada | El torneo queda **cancelado** (terminal), como al cancelarlo antes del cierre: se conservan las inscripciones, **no se inventa ningún resultado** ni se toca el Elo. Si su calendario se está generando todavía, no se puede (no está atascado). Frase `CANCELAR TORNEO <8 primeros>`. |
| **Desatascar un torneo** | torneo en juego que no avanza | Escribe el identificador del torneo y pulsa **«Diagnosticar»**: la pantalla dice qué batallas están atascadas (pendientes de revisión o sin nada que las ejecute), cuáles se están jugando o esperan en cola (esas **no se tocan**) y qué enfrentamientos faltan por cerrar. **«Desatascar»** cierra las atascadas como **fallidas sin resultado** y la plataforma avanza el torneo con la regla de batalla fallida: el enfrentamiento queda **sin ganador** (en eliminatorias avanza el mejor cabeza de serie) y, si es la **final**, el torneo termina **sin campeón**. **No se inventa ningún resultado.** Frase `DESATASCAR TORNEO <8 primeros>`. |

### Anular un resultado

En la ficha de una batalla oficial terminada de un torneo, **«Anular resultado» → «Ver qué pasaría…»** enseña, sin cambiar nada, el Elo que se devuelve, cómo quedan la tabla y el campeonato, qué pasa con el campeón y qué enfrentamientos salieron de ese resultado. Para anular hacen falta un motivo, la frase y tu contraseña. **No tiene vuelta atrás.**

- La batalla y su replay se conservan, con el aviso «Resultado anulado». El Elo se devuelve en unos segundos; si no llega, la ficha de la batalla permite **reintentarlo**. Se resta exactamente lo que movió esa batalla: las que se jugaron después no se recalculan.
- Los enfrentamientos ya emparejados **no se rehacen**.
- Con la temporada cerrada no se puede anular.

Si el torneo había terminado y su campeón ya no es el que sale de los resultados, sigue siéndolo, pero como **provisional**. En la ficha del torneo, **«Revisión del campeón»** permite **ratificarlo** o **rectificarlo** hacia otro participante (viene elegido el que sale hoy, si lo hay). No cambia puntos ni Elo, y se puede hacer con la temporada cerrada. Si después se anula otra batalla del torneo, vuelve a quedar provisional. Todos ven si el campeón es provisional, confirmado o rectificado; el motivo y quién lo decidió, sólo los administradores.

Auditoría: `admin.battle.cancelled`, `admin.job.requeued`, `admin.job.discarded`, `admin.tournament.unstuck`, `admin.tournament.schedule_retried`, `tournament.cancelled`, `battle.annulled`, `battle.rating_return_retried`, `tournament.champion_ratified` y `tournament.champion_rectified` (con quién lo hizo; nunca el texto del error ni la contraseña).

## Replays y almacenamiento

Pantalla **Administración → Replays** (`#/admin-replays`). Lo hace **un solo administrador**, sin consola. Todo se aplica **en caliente** (ningún ajuste de esta pantalla requiere reiniciar).

- **Espacio**: usado (publicados + papelera), disponible en el volumen, % de la cuota (`replays.quota.max_bytes`) y disponible en % de la **reserva mínima** (`replays.quota.min_free_bytes`; por debajo del 100 % no arranca ninguna batalla), restauraciones y purgas pendientes y huérfanos de la última reconciliación.
- **Retención, janitor y cuotas**: cambia los valores y pulsa **«Ver el efecto»**: la pantalla simula (sin cambiar nada) cuántos replays y bytes enviaría a la papelera la próxima pasada. Sin esa vista previa no se puede guardar un cambio de retención o del janitor; si supera el tope por pasada, hay que marcar que lo entiendes (la pasada se abortará sin borrar nada). Guardar estas claves pide **tu contraseña** (y el código 2FA).
- **Limpieza manual**: **«Simular»** muestra los bytes y la lista exacta (con **«Cargar más»** se recorre entera); **«Ejecutar esta limpieza»** la confirma con tu contraseña. Va a la papelera (restaurable).
- **Janitor**: estado, frecuencia y últimas pasadas. Nace **apagado**: así no aplica la retención ni mueve o purga ficheros (sólo limpia parciales). Para **encenderlo** hay que haber revisado antes en esta pantalla una simulación vigente (D-12) y confirmar con la contraseña; apagarlo también la pide.
- **Replays**: búsqueda por estado, clase, protegido y comienzo del identificador. Sólo aparecen los botones que el servidor permite:

| Acción | Qué hace | Confirmación |
|---|---|---|
| **Exportar** | descarga `<id>.s9replay` (receta y vista tal cual y `checksums.sha256`; se verifica con `tar -xf` y `sha256sum -c checksums.sha256`). Un replay truncado sale marcado y **no** certificado | — |
| **Borrar** | a la **papelera**: deja de verse, pero el resultado, las estadísticas, el Elo y la clasificación **se conservan**. Un protegido u oficial no se borra sin desprotegerlo antes; tampoco el de una batalla en curso | frase `BORRAR REPLAY <8 primeros>`, motivo y contraseña |
| **Restaurar** | lo devuelve mientras no se haya purgado (si el janitor ya movió el fichero, lo devuelve en su próxima pasada). Opción de protegerlo a la vez: **márcala si el replay ya superó su retención**, porque si no, esa misma pasada del janitor lo vuelve a enviar a la papelera | — |
| **Purgar** | borrado **irreversible** de un replay de la papelera en la próxima pasada del janitor encendido (nunca antes de 15 min) | frase `PURGAR REPLAY <8 primeros>` y contraseña |
| **Proteger / Desproteger** | un protegido ni caduca ni se borra. Los oficiales nacen protegidos; desproteger un **oficial** es crítico | motivo; desproteger pide contraseña y, si es oficial, la frase `DESPROTEGER OFICIAL <8 primeros>` |

Borrar o purgar **no** borra las copias de seguridad ya hechas. Auditoría: `replay.deleted`, `replay.restored`, `replay.restore.requested`, `replay.purge.requested`, `replay.retention.purged`, `replay.protected`, `replay.unprotected`, `replay.exported`, `replay.cleanup.*` y `settings.system.update` (nunca la contraseña).

## Backups

Pantalla **Administración → Backups** (`#/backups`). **Es el procedimiento normal** para las copias de seguridad, verificarlas, ensayar una restauración y **restaurar los datos vivos**. Lo hace **un solo administrador** desde la web, sin consola y sin que otro admin apruebe nada (D-2, D-OP-44). La consola queda sólo como último recurso ([restauración](../operations/restore.md#último-recurso-por-consola)).

La plataforma no da a la web las credenciales del repositorio de copias: la web encarga la operación y la ejecuta el servicio de copias, que es el único que las tiene. Nunca aparecen en pantalla, en el historial ni en la auditoría.

**Ver.**

- Si el servicio de copias responde y cuándo dio el último latido.
- La salud del repositorio.
- La última copia: resultado, cuándo, cuánto tardó y el último éxito.
- La **próxima copia programada**, en tu hora y en UTC.
- La retención.
- Los **snapshots**, cada uno con su fecha, tamaño y la última vez que se verificó y se ensayó.
- El historial de operaciones.

Mientras haya algo en marcha, la pantalla se refresca sola.

**Horario y retención.** Cada valor se guarda por separado, sin reiniciar nada:

- **Hora de la copia diaria**, en **UTC**. El cambio vale **desde el día UTC siguiente** (el otro, si lo guardas justo antes de la medianoche UTC): la copia de hoy ni se repite ni se pierde. Mientras tanto la pantalla enseña el horario de hoy y el que viene. Si retrasas la hora más de dos horas, ese día pasan más de 26 entre dos copias y **Estado y avisos** puede avisar de copia atrasada hasta que se haga la nueva.
- **Días de replays en cada copia**, desde la próxima copia. Los oficiales y los protegidos entran siempre. No borra replays del servidor, pero si bajas los días los más antiguos dejan de estar en las copias nuevas.

Si el servicio de copias no puede leer o aplicar estos valores, o alguno no es válido, **sigue copiando** con el último horario que valía y la pantalla lo avisa. Mientras no pueda aplicar un cambio de hora, la pantalla no enseña ese cambio ni la próxima copia.

**Una operación a la vez.** Mientras haya una copia, una verificación, un ensayo o una restauración en marcha, los botones se desactivan y la API responde 409 `backup_busy`. La web y la copia programada comparten un cerrojo, así que nunca hay dos copias a la vez. Si el servicio de copias no responde, no se encarga nada (409 `executor_unavailable`).

| Acción | Qué hace | Riesgo |
|---|---|---|
| **Hacer una copia ahora** | La misma copia completa que la programada: base de datos, mapas, fuentes, replays y secretos cifrados. | Ninguno. Queda en la auditoría. |
| **Verificar el repositorio** | `restic check` leyendo el porcentaje de datos que elijas (0 % sólo comprueba la estructura). Desde la fila de un snapshot, además restaura ese snapshot en un directorio temporal y comprueba su manifiesto. | Ninguno. |
| **Ensayar restauración** | **Lo seguro por defecto.** Restaura el snapshot en un directorio temporal, aislado y borrado al terminar, y comprueba: el manifiesto, que el volcado de la BD se lee, las filas de cada tabla, que la versión de los datos es la de esta plataforma y el sha256 de cada replay frente a lo que la BD del snapshot dice que debe ser. **No toca la base de datos viva ni los ficheros.** | Ninguno. |
| **Restaurar…** | **Restauración viva** del snapshot sobre los datos reales (ver abajo). | **Crítica.** |

### Restaurar un snapshot (restauración viva)

1. Haz antes un **ensayo** del mismo snapshot. Si dice «versión de datos NO compatible», el snapshot es de otra versión de la plataforma y la restauración viva se rechazará.
2. Pulsa **«Restaurar…»** en su fila. Escribe la frase que fija el servidor, `RESTAURAR <id corto del snapshot>`, tu **contraseña** y el código 2FA si tu cuenta lo tiene. Sin reautenticación la API responde 401; sin la frase exacta, 400. En ambos casos no se hace nada.
3. La plataforma entra en **modo mantenimiento** (ver abajo) y se para la emisión en curso. El servicio de copias sigue estos pasos:
   1. espera a que no quede ninguna batalla en juego (como mucho 15 minutos);
   2. valida el snapshot igual que el ensayo;
   3. hace una **copia previa automática** del estado actual y la **verifica**. **Sin copia previa verificada no toca nada**: la orden falla con «Rechazada sin tocar nada» y se sale del mantenimiento;
   4. restaura la **base de datos en una sola transacción**: o entra entera o no entra nada;
   5. copia los ficheros de datos (mapas, fuentes, recursos y replays). La copia es **aditiva**: sobrescribe los del snapshot y **nunca borra** nada;
   6. **verifica** las filas por tabla, la versión de los datos y el sha256 de lo copiado;
   7. sale del modo mantenimiento.
4. **Si algo falla a mitad**, vuelve a la **copia previa** por el mismo camino y lo dice en el historial: «Fallida y DEVUELTA a la copia previa…». La vuelta atrás deja los ficheros **idénticos** a la copia previa: retira sólo lo que trajo el snapshot fallido y lo comprueba contra el manifiesto de la copia previa. Si no puede confirmarlo, no lo da por hecho: el modo mantenimiento **sigue activo** y el historial muestra el id de la copia previa.

   Lo mismo ocurre si el servicio de copias se cae a mitad: la orden queda fallida y el mantenimiento sigue activo. En los dos casos puedes **restaurar la copia previa (o reintentar) desde esta misma pantalla sin salir del mantenimiento**, es decir, sin abrir los cambios sobre unos datos a medias. También puedes salir del mantenimiento si lo prefieres.

   La operación sólo se ejecuta si la confirmó un administrador activo con su contraseña y la frase.
5. **Después de restaurar**, las cuentas, los roles y las **sesiones** son las del snapshot. Es normal tener que volver a iniciar sesión, con la contraseña que tenías en esa fecha. **La auditoría no se pierde**: todo lo registrado después del snapshot, incluida la propia restauración, se conserva con su fecha. El historial lo indica en `backup.restore.applied` con el número de entradas conservadas. Restaurar una copia antigua no borra el rastro de nada.

La restauración viva **no** restaura los **secretos** (contraseñas de servicios, claves): cambiarlos con los servicios en marcha los dejaría sin acceso. Eso, y montar la plataforma en un **host nuevo**, son de la consola ([restauración](../operations/restore.md)).

### Modo mantenimiento

Con el modo mantenimiento activo, todos ven un aviso arriba («Plataforma en mantenimiento»):

- **La API rechaza cualquier cambio** (503 `maintenance`). Sólo se puede consultar, iniciar o cerrar sesión, usar esta pantalla y salir del mantenimiento. El **canje del kit de recuperación** de una cuenta de administrador tampoco funciona mientras dura: si has perdido tu segundo factor, espera a que termine o pide a otro administrador que salga del mantenimiento.
- **Las tareas automáticas también se detienen**: la cola de construcción de bots, el rescate automático de torneos y de batallas abandonadas, la retención programada de grabaciones y la corrección automática de emisiones.
- **No empieza ninguna batalla ni se procesa la cola de trabajos.**
- **La limpieza automática de replays se detiene.**

| Acción | Qué hace |
|---|---|
| **Activar mantenimiento** | Contraseña (y 2FA), **motivo** obligatorio (se muestra en el aviso público) y **duración máxima** (de 15 minutos a 8 horas). **Caduca solo** al cumplirse: desde ese momento deja de bloquear aunque nadie lo cierre, y queda `maintenance.expired` en la auditoría. Volver a activarlo con uno manual en curso cambia el motivo y amplía la duración (`maintenance.extend`). Para la emisión en curso. |
| **Salir del mantenimiento** | Contraseña (y 2FA). Si la restauración aún no había empezado, se cancela. Si está **en curso**, no se puede salir (409 `restore_in_progress`): termina sola y sale del mantenimiento. Si el servicio de copias **murió a mitad**, se puede salir igualmente: la orden queda fallida y su resultado dice qué copia previa usar. **Nunca queda bloqueado para siempre.** |

Auditoría:

- las órdenes: `admin.op.requested`, `admin.op.confirmed`, `admin.op.started`, `admin.op.succeeded` y `admin.op.failed`;
- la restauración: `backup.restore.applied`, con la fase (`target` o `precopy`) y el snapshot;
- el mantenimiento: `maintenance.enter`, `maintenance.extend`, `maintenance.expired`, `maintenance.exit` y `maintenance.handover`.

Nunca aparecen credenciales.

Una restauración no caduca nunca: si había un mantenimiento manual, al terminar queda activo **sin caducidad** y se sale a mano.

## Temporadas

En **Administración → Temporadas**. El ranking público enseña la temporada **oficial** abierta, y sólo puede haber una. Las **de pruebas** llevan su propia cuenta, aparte.

| Acción | Qué hace |
|---|---|
| **Crear borrador** | Le da nombre, tipo y una fecha prevista, que es sólo informativa. No cambia nada |
| **Abrir** | Empieza a admitir torneos. Si es oficial, el ranking arranca vacío, todos los bots parten de 1000 y la oficial anterior se cierra en el mismo momento |
| **Cerrar** | Su clasificación queda fija y se puede seguir consultando. **No se puede volver a abrir** |
| **Pasar a pruebas** | Saca del ranking público una temporada oficial. Se puede hacer una sola vez y **no tiene vuelta**. Sus torneos, su Elo y su clasificación no cambian |

Antes de abrir, cerrar o pasar a pruebas verás qué va a ocurrir, y tendrás que escribir una frase y tu contraseña. No se puede cerrar con torneos o campeonatos sin terminar, ni con resultados sin aplicar: la pantalla dice cuáles son. Si se cierra la oficial sin abrir otra, el ranking público se queda vacío y no se pueden crear torneos oficiales.

### Campeonatos

En **Torneos → Ver los campeonatos**. Cualquiera los ve; sólo un administrador los gestiona:

1. **Crea un borrador** con nombre, temporada y quién compite: bots o equipos.
2. **Elige los torneos** y su orden. Sólo valen torneos oficiales de la misma temporada. Uno que ya ha jugado no se puede añadir, quitar ni mover.
3. **Elige las reglas de puntos**, una plantilla de tipo campeonato. Sin elegir nada, se suman los puntos de cada torneo. Para que una final valga doble, pon el multiplicador en las reglas **de esa final**.
4. **Ábrelo** para que lo vea todo el mundo: las reglas quedan fijadas. **Ciérralo** cuando sus torneos hayan terminado. Cerrado, ya no cambia.

Cancelarlo no borra ningún resultado: los torneos que no han jugado quedan sueltos.

## Mantenimiento y reset previo a V1

**Administración → Mantenimiento** (`#/maintenance`) reúne el modo mantenimiento (las mismas acciones que en «Backups», con su motivo y su caducidad) y el **reset previo a V1**.

El reset borra el historial competitivo anterior a V1: batallas, participantes, Elo, clasificaciones, partidas, torneos, inscripciones, invitaciones y la cola de esos trabajos. **Conserva** las cuentas, los bots, sus versiones (las congeladas siguen congeladas), loadouts, equipos, mapas, la configuración y la auditoría entera. Es **irreversible** salvo restaurando la copia, y se hace **una sola vez**: si después restauras la copia de **antes** del reset (desde «Backups»), el reset vuelve a estar disponible. Restaurar una copia de **después** del reset no lo reabre.

> **Hoy no se puede ejecutar en una plataforma que ya haya grabado replays con la versión 0.5.0 o posterior.** El reset se pensó para antes del primero: si hay algún registro de replay, el servidor se niega y no borra nada. Borrar los replays desde la web no lo cambia, porque su registro se conserva.

Antes de poder simularlo, la pantalla comprueba:

1. **Modo mantenimiento manual activo** y sin caducar.
2. **Una copia hecha en esta misma ventana de mantenimiento**, completa, de menos de 6 horas y **verificada después** (verificación con su snapshot o ensayo aislado), desde «Backups». Si una batalla que seguía en curso terminó después de empezar la copia, la copia no la contiene y no vale: espera a que termine todo y haz otra.
3. **Ninguna batalla ni trabajo en curso.** Lo que está en cola no arranca en mantenimiento; si es competitivo, se borra.

Pasos:

| Paso | Qué hace |
|---|---|
| **Simular el reset (dry-run)** | Obligatorio. Hace todo el reset y lo deshace: muestra los recuentos por tabla (antes y después) y la **huella del plan**, y prepara la confirmación (caduca en 2 minutos). No borra nada. |
| **Confirmar** | La frase literal que fija el servidor (`RESETEAR <filas> FILAS <huella>`), contraseña y 2FA. Sólo la puede confirmar quien hizo la simulación. Si algo cambió desde la simulación (una batalla, un torneo, una partida o una inscripción distinta, aunque el recuento sea el mismo), se rechaza **sin borrar nada**: repite la simulación. |

Todo el borrado va en **una sola transacción**: si algo falla a mitad, no se borra nada. Al terminar, el modo mantenimiento **sigue activo**: valida (recuentos a cero, una batalla de prueba) y sal a mano.

Los ficheros de replay **no se tocan** desde aquí.

Auditoría: `admin.op.requested`, `admin.op.confirmed`, `admin.op.started`, `admin.op.done` o `admin.op.failed`, y la marca única `ops.competitive_reset`. Nunca aparecen la contraseña, el código 2FA ni el token de confirmación.

## Cerrar las sesiones de una cuenta

En **Usuarios**, **«Cerrar sesiones»** cierra TODAS las sesiones de la cuenta: tendrá que volver a iniciar sesión en cada dispositivo. Pide tu contraseña (y tu código 2FA si lo tienes) y la frase `CERRAR SESIONES <email>`. No bloquea la cuenta (para eso, **«Bloquear»**). Si la cuenta es la tuya, se conserva la sesión desde la que lo haces. Queda en la auditoría como `auth.sessions.revoked_by_admin` con el número de sesiones cerradas.

Cerrar una sesión invalida **en el acto** su token de renovación y su token de acceso: la plataforma comprueba la sesión en cada petición, así que un token ya emitido deja de valer inmediatamente (aunque su caducidad nominal sea de 15 minutos).

Cerrar sesiones funciona también con el **modo mantenimiento** activo (como «Salir»): las tres vías (cerrar una sesión propia, cerrar las demás y «Cerrar sesiones» de una cuenta) sólo quitan acceso. **Si lo haces durante una restauración en curso, vuelve a hacerlo cuando termine**: la restauración devuelve la base de datos al momento de la copia, y con ella pueden volver las sesiones que existían entonces.

## Moderación de bots

Para **moderadores y administradores**. Lista los bots (todos, también los privados) con su dueño, los busca por el nombre del bot o del dueño, abre sus versiones y permite:

- **Suspender** una versión: motivo obligatorio, contraseña (y código 2FA) y la frase literal `SUSPENDER <nombre del bot> v<versión>`, que exige el servidor. Una versión suspendida:
  - no se puede elegir para batallas ni inscribir en torneos nuevos;
  - si tenía una **inscripción pendiente**, esa inscripción deja de competir: el cierre de inscripciones lo señala y el organizador puede **excluirla** (o su dueño inscribir otra versión). No se inventa ningún resultado;
  - si estaba en una **batalla ya agendada** que aún no ha empezado, la plataforma la descalifica administrativamente antes de lanzarla;
  - una **batalla en curso no se toca**. «En curso» empieza cuando la plataforma **reclama** la batalla para ejecutarla y comprueba a sus participantes, no cuando arranca el motor: una suspensión confirmada después de ese momento ya no la detiene (juega esa batalla y queda fuera de las siguientes).
- **Reactivar** una versión suspendida (motivo, contraseña y frase en la web): vuelve al estado que tenía al suspenderla. Si estaba validándose, queda **rechazada** para que su dueño la reenvíe (su validación se perdió mientras estaba suspendida). Lo que se excluyó mientras tanto sigue excluido.

Auditoría: `bot.version.suspend` y `bot.version.reinstate`, con el motivo.

## Versiones no elegibles

Sólo **administrador**, y sólo lectura. Lista **todas** las versiones publicadas o congeladas de la plataforma que ya no pueden entrar en batallas nuevas, con el motivo (por ejemplo, munición incompatible con el arma), el bot y el identificador de su dueño. Se filtra por **motivo** y por **bot o dueño** (nombre del bot o identificador). El nombre del bot abre su ficha. No hay que hacer nada en la plataforma: lo resuelve su dueño publicando una versión nueva.

## Catálogo y mapas

Sólo **administrador**. Nada se borra.

- **Catálogo**: las versiones del catálogo son **inmutables**. **Importar** crea una versión nueva a partir de un JSON (un array de módulos o `{ catalogVersion, modules }`); cada módulo se valida en el servidor contra el esquema del catálogo. Para **«editar»**, pulsa **«Derivar versión nueva»**: carga los módulos de una versión existente, los cambias y los importas con otro nombre. **Retirar** una versión hace que no admita loadouts ni torneos nuevos (409 `catalog_retired`); lo ya creado con ella sigue igual. La versión por defecto de la plataforma no se puede retirar. Reactivar la devuelve.
- **Mapas**: publicar sigue en **Mapas** (dueño u organizador). Aquí se **retira** o reactiva una versión **publicada**: deja de elegirse para batallas y torneos nuevos (409 `map_retired`; «Nueva batalla» ya no la ofrece), pero las batallas agendadas, las que están en curso y sus replays la siguen usando. Un torneo conserva su lista de mapas, pero su calendario usa la última versión publicada **no retirada** de cada mapa; sólo si todas están retiradas usa la última publicada.

En catálogo y mapas, cada acción pide motivo (salvo importar) y contraseña (y código 2FA), y queda en la auditoría: `admin.catalog.imported`, `admin.catalog.retired`, `admin.catalog.reinstated`, `map.retired` (con cuántas batallas usan esa versión) y `map.reinstated`. Las reglas de plataforma quedan como `rules.platform.update`.

- **Reglas de plataforma**: con cuántos créditos (de 200 a 5000) y con qué categorías de módulo se puede equipar un bot. Pulsa **«Ver qué cambia»**: enseña los valores de antes y de después y los bots cuyo último equipamiento dejaría de valer. Nada se guarda hasta **«Confirmar y guardar»**. Vale para los equipamientos y versiones que se creen, se envíen a validación o se publiquen desde entonces. Las versiones publicadas siguen jugando en batallas sueltas y en los torneos ya creados, que no cambian: cada torneo conserva el presupuesto y las categorías con que nació. Si subes el presupuesto y un torneo con las inscripciones abiertas ya tenía un bot más caro que el suyo, ese bot impide cerrarlas: el organizador puede excluirlo, o su dueño inscribir otra versión. Un torneo nuevo nace con las reglas de ese momento, también para los bots publicados antes. Si las reglas no eran iguales en todos los modos, ves lo que tenía cada uno antes de sobrescribirlo. No pide contraseña. Si otro administrador las cambió mientras tanto, no se guarda y ves las de ahora.

**Por qué «retirar» y no «archivar» ni borrar los mapas** (la plataforma no borra mapas): retirar es reversible, no cambia el estado de la versión (sigue publicada) y por tanto no rompe nada que la use (batallas agendadas, en curso, replays, enlaces). «Archivar» habría sido además ocultarla de los listados, lo que rompería la consulta de las batallas y replays que la usan sin aportar nada a la competición nueva, que es lo único que hay que impedir.

## Acciones de organizador

No son pantallas de administración, pero exigen roles altos:

- **Organizador**: crear torneos y cerrar inscripciones ([Torneos](tournaments.md)); generar mapas procedurales ([Mapas](maps.md)).

## Lo que no se hace desde la web

- Activar la ejecución de batallas.
- Instalar, desplegar, actualizar y volver a una versión anterior.
- Restaurar los secretos o montar la plataforma en un host nuevo desde una copia (ver [restauración](../operations/restore.md)).
- Descargar o borrar una grabación de vídeo concreta: la web las lista y aplica su retención.
- Recibir avisos fuera de la web: hay que entrar a mirar «Estado y avisos».
- Retirar datos de prueba (cuentas, bots, batallas) y limpiar el disco del servidor.

Esas tareas son del operador del servidor: ver [operaciones](../operations/index.md) y [configuración](../operations/configuration.md).

Siguiente: [Cuentas](accounts.md).
