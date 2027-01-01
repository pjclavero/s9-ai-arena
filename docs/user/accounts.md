# Cuentas, sesión y roles

Puedes registrarte (si el registro está abierto) o activar la cuenta que te haya creado un administrador, iniciar sesión, mantener la sesión al recargar la página y cerrarla. Tu cuenta nace con los roles **user** y **developer**: suficientes para crear bots, subir código, lanzar batallas de práctica y editar mapas.

## Crear cuenta

1. En la pantalla inicial pulsa **«Crear cuenta»**.
2. Rellena **«Nombre visible»** (el que verán los demás jugadores, hasta 48 caracteres), **«Email»** y **«Contraseña (≥12)»**. Una buena contraseña es una frase larga y fácil de recordar: de 12 a 128 caracteres, sin obligación de mayúsculas, números ni símbolos, pero que no sea una contraseña común.
3. Pulsa **«Registrarse y entrar»**. Se crea la cuenta y entras directamente.

Si el registro está cerrado, la pantalla te lo dice en lugar de enseñar el formulario: pide a un administrador que te cree la cuenta.

### Si un administrador te ha creado la cuenta

1. Abre **entero** el enlace que te ha dado. No hace falta que el registro esté abierto.
2. Elige tu contraseña (mínimo 12 caracteres), repítela y pulsa **«Activar la cuenta»**. El administrador no la conoce.
3. Pulsa **«Ir al inicio de sesión»** y entra con el correo que te enseña la pantalla. Si en ese navegador hay otra cuenta abierta, la pantalla lo dice y te deja cerrarla antes.

El enlace sirve **una sola vez** y caduca. Si no funciona, pide otro. Hasta que la actives no puedes entrar ni recuperar la contraseña.

## Iniciar sesión

Escribe tu email y tu contraseña y pulsa **«Entrar»**. Si tu cuenta tiene activada la verificación en dos pasos, aparece el campo **«Código TOTP»**: escribe el código de seis cifras de tu aplicación de autenticación (o un código de recuperación, ver [Si pierdes el móvil](#si-pierdes-el-móvil)) y vuelve a pulsar «Entrar».

## Mantener y cerrar la sesión

- Al recargar la página (F5) verás «Recuperando sesión…» y vuelves a donde estabas. La sesión se renueva sola.
- Si caduca, vuelves al login con el aviso «Tu sesión ha caducado. Vuelve a iniciar sesión.». El código o los cambios sin guardar de esa pestaña se recuperan al volver a entrar.
- **«Salir»**, a la derecha de la barra, cierra la sesión.
- Si la plataforma está caída cuando recargas, verás «No se puede contactar con la plataforma» con «Reintentar»; tu sesión **no se ha cerrado**.

Tu nombre y tus roles aparecen en la barra de navegación, por ejemplo `Nombre (user, developer)`.

## Cambiar tu nombre visible

En **«Mi cuenta» → «Nombre visible»** escribe el nombre nuevo (hasta 48 caracteres) y pulsa **«Guardar el nombre»**. Cambia al momento en la barra y es el que verán los demás jugadores. No cambian tu email ni el nombre de tus bots.

## Cambiar la contraseña

Con la sesión iniciada, entra en **«Mi cuenta»** (barra de navegación, junto a tu nombre) y rellena **«Contraseña actual»**, **«Contraseña nueva»** (mínimo 12 caracteres, distinta de la actual) y su repetición. Si tu cuenta tiene verificación en dos pasos, escribe también el **«Código TOTP»** (o un código de recuperación). Pulsa **«Cambiar la contraseña»**.

- Se cierran **todas tus otras sesiones** (otros navegadores o dispositivos); la actual sigue abierta.
- Tras **5 intentos fallidos** seguidos con la contraseña actual, el cambio queda bloqueado unos 15 minutos («Demasiados intentos fallidos»).
- No desactiva la verificación en dos pasos: el siguiente inicio de sesión sigue pidiendo el código.

## Sesiones activas

En **«Mi cuenta» → «Sesiones activas»** ves cada navegador o dispositivo con la sesión abierta: la **familia** del navegador y del sistema (p. ej. «Firefox · Linux», nunca el texto completo de tu navegador), una **IP parcial** (`203.0.113.*`), cuándo empezó y su última actividad. La actual va marcada como **«esta sesión»**.

- **«Cerrar»** cierra esa sesión; **«Cerrar todas las demás sesiones»** cierra todas menos la actual. La actual se cierra con «Salir».
- Cerrar una sesión la invalida **en el acto**: ese dispositivo tendrá que volver a iniciar sesión.
- Sólo ves y cierras **tus** sesiones. Un administrador puede cerrar todas las sesiones de una cuenta desde la gestión de usuarios.

## Verificación en dos pasos

Si el administrador la tiene apagada, no aparece en «Mi cuenta» y se entra sólo con el email y la contraseña.

Con la verificación en dos pasos (2FA), además de la contraseña se pide un código de 6 cifras que genera una aplicación de autenticación del móvil (Google Authenticator, Aegis, FreeOTP, 1Password…). Se gestiona en **«Mi cuenta» → «Verificación en dos pasos»**, que muestra si está activada y cuántos **códigos de recuperación** te quedan. Con menos de 3 verás un aviso para que generes otros.

### Activarla

1. Escribe tu **contraseña** y pulsa **«Activar la verificación en dos pasos»** (se pide para que nadie con tu sesión abierta pueda activarla por ti).
2. En la app del móvil añade una cuenta escaneando el **código QR**. Si no puedes escanearlo, escribe a mano la clave que aparece debajo (tipo «basada en el tiempo»).
3. Escribe el código de 6 cifras que muestra la app y pulsa **«Confirmar»**.
   - Hasta que confirmes, **no se activa nada**: si cancelas o cierras la página, tu cuenta sigue como estaba.
   - El alta caduca a los 10 minutos («El alta ha caducado»): vuelve a pulsar «Activar». También deja de valer si mientras tanto **cambia algo de tu cuenta** (contraseña, nombre, bloqueo o desbloqueo, o la propia 2FA desde otra pestaña): empieza de nuevo.
   - Si el código no vale, comprueba que la hora del móvil está en automático. Tras **5 códigos fallidos** queda bloqueado unos 15 minutos.
4. Se muestran tus **8 códigos de recuperación**. **Es la única vez que se ven**: guárdalos en un gestor de contraseñas o en papel, marca **«Los he guardado»** y pulsa **«Hecho»**.

Al activarla se cierran tus otras sesiones abiertas; la actual sigue.

### Regenerar los códigos de recuperación

Escribe tu **contraseña** y un **código** (de la app o uno de recuperación) y pulsa **«Regenerar los códigos»**. Se crean 8 códigos nuevos, que se muestran una sola vez, y **todos los anteriores dejan de valer**, también los que no hayas usado. Queda registrado en la auditoría (sin los códigos).

### Desactivarla

Escribe tu contraseña y un código y pulsa **«Desactivar la verificación en dos pasos»**. Tu cuenta volverá a pedir sólo la contraseña y se cerrarán tus otras sesiones.

Tras **5 intentos fallidos** seguidos al regenerar o desactivar, la operación queda bloqueada unos 15 minutos.

### Si pierdes el móvil

1. En **«Iniciar sesión»** escribe tu email y tu contraseña y pulsa «Entrar». Aparece el campo «Código TOTP».
2. Escribe ahí **uno de tus códigos de recuperación** (12 caracteres; da igual si lo escribes en mayúsculas o con espacios o guiones) y pulsa «Entrar».
3. Ya dentro, ve a «Mi cuenta»: regenera los códigos, o desactiva la verificación y vuelve a activarla con el móvil nuevo.

Cada código (de recuperación o de la app) **sirve una sola vez**: si acabas de usar uno, espera al siguiente que muestre la app. Dos acciones que piden código seguidas (por ejemplo, entrar y regenerar los códigos) necesitan **dos códigos distintos**.

**Sin móvil y sin códigos:** pide a un administrador un **token de recuperación con restablecimiento de la verificación en dos pasos** y sigue [Si olvidas la contraseña](#si-olvidas-la-contraseña). Al canjearlo fijas una contraseña nueva y la 2FA queda desactivada; vuelve a activarla en «Mi cuenta». Si eres el único administrador, usa tu [kit de recuperación](#si-olvidas-la-contraseña) (exige además un código si tienes 2FA) o, como último recurso, la consola.

## Exportar e importar bots y equipos

En **Mi cuenta → «Exportar e importar bots y equipos»**:

- **«Exportar»** descarga un fichero `.tar` con todos tus bots (código, versiones y equipamiento) y los equipos de los que eres capitán. No lleva batallas, torneos, puntuación, contraseñas ni datos de otras cuentas. **Contiene tu código**: guárdalo como algo privado. Si algún fichero parece llevar una contraseña o tu correo, la exportación se detiene y dice cuál es.
- **Importar**: elige el fichero. Primero se comprueba entero y se enseña qué se crearía; nada se crea hasta que pulsas **«Importar»**. Hace falta el rol de desarrollador.

Los bots importados quedan **privados** y sus versiones en **borrador**: no se publica nada. Puedes marcar que se envíen a validación las que estaban publicadas o validadas, y que vuelvan a ser públicos los que lo eran. Lo que ya tienes con el mismo nombre y contenido no se duplica.

Hay un tope de versiones por hora. Si tu fichero tiene más, la importación espera y sigue sola: no cierres ni cambies de página. Si se corta o la detienes, lo creado se queda y puedes repetirla para continuar.

## Roles

Los roles se acumulan: cada uno incluye todo lo de los anteriores.

| Rol | Qué permite |
|---|---|
| user | Crear bots y equipos, inscribir bots en torneos, lanzar batallas de práctica, crear mapas. |
| developer | Subir versiones de código, enviarlas a validación y publicarlas. |
| team_captain | Gestionar tu equipo e invitar a otras personas (se obtiene al crear un equipo o al recibir la capitanía). |
| organizer | Crear torneos, cerrar inscripciones, generar mapas procedurales. |
| moderator | Suspender versiones de bots. |
| admin | Administración de la plataforma: roles, auditoría, estado. |

Los roles de organizador o superiores los concede un administrador ([Administración](administration.md)). Si pulsas una acción para la que no tienes rol, verás «Requiere rol organizer» (o el que toque) sin que pase nada más.

## Mensajes que puedes ver

| Mensaje | Significa |
|---|---|
| «La contraseña debe tener al menos 12 caracteres» | Contraseña corta. |
| «La contraseña no puede superar 128 caracteres» | Contraseña demasiado larga. |
| «La contraseña es demasiado común o ha aparecido en filtraciones: elige otra» | Está en la lista de contraseñas comunes (sin importar mayúsculas). |
| «La contraseña no puede basarse en tu email o nombre visible» | Es tu email, tu nombre o ese texto con cifras al final. |
| «Ya existe una cuenta con ese email» | El email ya está registrado. |
| «El registro está cerrado…» | Pide a un administrador que te cree la cuenta. |
| «Este enlace ya no vale…» | El enlace de activación caducó, ya se usó o te dieron otro después. Si ya elegiste contraseña, prueba a entrar. Si no, pide uno nuevo a un administrador. |
| «email inválido» / «displayName obligatorio (máx. 48)» | Datos del formulario no válidos. |
| «Credenciales inválidas» | Email o contraseña incorrectos. |
| «Se requiere un código TOTP válido (2FA activo)» | Falta el código de dos pasos o es incorrecto. |
| «Ese código ya se ha usado: espera al siguiente…» | Acabas de usar ese código (o uno posterior). Espera a que la app muestre otro; no cuenta como intento fallido. |
| «Demasiados intentos fallidos: bloqueo temporal» | Muchos fallos seguidos; espera unos minutos. |
| «Reautenticación requerida: contraseña inválida» | Al cambiar la contraseña, la actual no es correcta. |
| «La nueva contraseña debe ser distinta de la actual» | La contraseña nueva coincide con la actual. |

## Si olvidas la contraseña

La plataforma **no envía correos**: un administrador te da un **token de recuperación** en persona o por un canal que controles tú.

1. En la pantalla de acceso pulsa **«canjéalo aquí»** (o abre `#/reset`).
2. Pega el **token**, escribe tu **contraseña nueva** (mínimo 12 caracteres) dos veces y pulsa **«Restablecer contraseña»**.
3. El token **caduca a los 30 minutos y sólo sirve una vez**. Al canjearlo se cierran todas tus sesiones; entra con la contraseña nueva (y tu código 2FA, si lo tienes). El administrador nunca llega a conocer tu contraseña.

Si el token falla («Token de recuperación inválido o expirado») está caducado, ya se usó o fue anulado por otro más reciente: pide uno nuevo. Si tu cuenta está **bloqueada** no puedes recuperarla: un administrador debe desbloquearla.

Siguiente: [Primeros pasos](getting-started.md) · [Bots](bots.md).
