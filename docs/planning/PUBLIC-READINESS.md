# Preparación para usuarios externos

| Campo | Valor |
|---|---|
| Fecha | 2027-01-01 |
| Commit de referencia | `9c37f683` (aplicación desplegada: `4f8116e3`; lo posterior es documentación) |
| Estado | **NO LISTO para usuarios externos.** La plataforma funciona con cuentas creadas por el administrador y el registro cerrado |
| Alcance | Medidas defensivas actuales y requisitos verificables para admitir personas desconocidas que suben código |
| Evidencias | Código en el commit de referencia (`ruta:línea`), pruebas citadas y comprobaciones del cierre de V1 |
| Dependencias | [Deuda técnica](../roadmap/technical-debt.md), [seguridad](../technical/security.md), [arquitectura](ARCHITECTURE-OPTIMIZATION.md) |
| Trabajo pendiente | Los requisitos sin cumplir de las tablas |
| Criterios de aceptación | [Puerta de apertura](#puerta-de-apertura) |

Este documento es defensivo y público: los puntos sensibles se describen de forma genérica. Para informar de una vulnerabilidad, usar [SECURITY.md](../../SECURITY.md).

## Conclusión

El aislamiento de los bots es sólido y está probado. Lo que falta está alrededor:

1. **El proceso que habla con los bots conserva credenciales de base de datos** ([TD-033](../roadmap/technical-debt.md#td-033), capa 3). Es el bloqueo principal.
2. **No hay reparto entre usuarios.** Las batallas de práctica, los mapas y los bots no tienen tope por cuenta, y la cola es única y por orden de llegada.
3. **No hay nada de protección de datos:** ni aviso de privacidad, ni condiciones, ni baja de cuenta, ni plazos de conservación.
4. **Una pantalla de seguridad está siempre vacía** porque nadie escribe en ella. Puede dar una tranquilidad falsa.
5. **Los avisos sólo se ven entrando en la web.** Nadie se entera de una copia fallida si no mira.

## Estado de las defensas

| Defensa | Estado | Evidencia |
|---|---|---|
| Contenedor de bot sin privilegios, sin internet, de sólo lectura y con límites | Desplegado y probado | `apps/bot-manager/src/docker-proxy.ts:923`; `tests/sandbox-escape` (7 casos) en `e6-security.yml` |
| Proxy de Docker con lista cerrada de imágenes, red, usuario y topes | Desplegado y probado | `docker-proxy.ts:130`; `infrastructure/tests/docker-proxy-privilege.test.ts` |
| Un bot sólo alcanza a sus anfitriones | Probado en CI; sondeado en producción el 1-ene con la versión anterior | R13 y R14 de `scripts/ci/assert-container-proxy-e2e.mjs` |
| Un rol de base de datos por servicio | Desplegado y probado | [ADR-033](../adr/ADR-033-un-rol-de-postgresql-por-servicio.md); `service-roles.test.ts`; R15 |
| Contraseñas con Argon2id, sesiones cortas con rotación | Desplegado | [security.md](../technical/security.md) |
| Límites de intentos en acceso, registro, versiones e invitaciones | Desplegado y probado | `apps/api/src/app.ts:241`; `r25-rate-limit-compartido.test.ts` |
| Registro cerrado | Desplegado, por ajuste | `packages/system-settings/account-settings.ts` |
| Auditoría que no se puede modificar | Desplegado, con huecos | `apps/api/src/db/migrations.ts:440` |
| Copia diaria, comprobada y fuera del servidor | Desplegado | [backup.md](../operations/backup.md) |

## Requisitos

- **Prioridad:** P1, necesario para abrir; P2, limitación importante; P3, mejora. No hay ningún P0: con el registro cerrado, ninguno es un fallo crítico en curso.
- **Bloquea:** «Sí» significa que no se abre sin él.

### R1 · Separación entre los bots y la base de datos

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R1.1 | Ningún proceso con credenciales de base de datos abre puertos en la red de los bots | **Parcial.** `tournament-worker` y `bot-build-worker` están en las redes `data` y `arena` (Compose `:381`, `:585`) | Anfitrión de sesiones en un proceso propio, sin credenciales (TD-033, capa 3) | Prueba de Compose que falle si un servicio tiene ambas cosas; R14 en verde con el proceso nuevo | P1 | Sí |
| R1.2 | Un proceso de bots comprometido no puede falsear resultados | **No cumplido.** El rol del worker escribe resultados, por necesidad | Que el anfitrión entregue resultados por un canal validado y no escriba en la base | Prueba negativa con las credenciales del anfitrión: no puede leer ni escribir ninguna tabla | P1 | Sí |
| R1.3 | Cada servicio tiene los permisos mínimos en la base | **Cumplido** | Mantenerlo | `service-roles.test.ts` y R15 | P1 | Sí |

### R2 · Aislamiento entre componentes

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R2.1 | Desde la red de bots no responde ningún servicio del servidor | **Parcial.** Los sensibles están tapados; queda uno auxiliar sin credenciales ([TD-063](../roadmap/technical-debt.md#td-063)) | Denegar por defecto desde esa red, en vez de tapar puertos concretos | Sonda desde un bot con la versión desplegada: cero respuestas | P1 | Sí |
| R2.2 | La medida se repite con cada versión | **Parcial.** En CI sí. La de producción se hizo antes del último despliegue | Añadirla a la verificación posterior al despliegue | El informe del despliegue incluye la sonda y su versión | P2 | No |
| R2.3 | Los contenedores de servicio no tienen capacidades sobrantes | **Parcial.** Todos impiden ganar privilegios. De los 12, sólo el streamer descarta todas las capacidades de partida (`:904`) | Descartarlas en el resto y usar sistema de ficheros de sólo lectura donde se pueda | Prueba de Compose que lo exija; recorrido real completo | P2 | No |
| R2.4 | La web pública envía cabeceras de protección del navegador | **No cumplido.** La API las envía (`middleware/context.ts:28`). En la configuración de `web` y del gateway sólo aparece HSTS | Política de contenido, bloqueo de incrustación y de detección de tipo en `web` | Prueba que lea las cabeceras de la página principal; visor y emisión siguen funcionando | P2 | No |
| R2.5 | Dos bots de una batalla no pueden comunicarse fuera del juego | **Sin comprobar** | Una prueba que lo demuestre, y cerrarlo si falla ([MB-105](backlog/v1-2.md#mb-105)) | Sonda entre dos bots de la misma batalla | P2 | Sí |
| R2.6 | El directo público aguanta carga sin afectar a la batalla | **Parcial.** Hay tope de espectadores por batalla; el directo público está apagado | Completar los límites de conexión ([MB-085](backlog/v1-2.md#mb-085)) | La batalla mantiene su ritmo con el tope de espectadores | P1 | Sí, para activarlo |

### R3 · Permisos mínimos

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R3.1 | Cada operación exige su rol, con una prueba que lo detecte si falla | **Parcial.** Los 187 roles mínimos están declarados y aplicados, pero la prueba general compara el sistema consigo mismo ([TD-018](../roadmap/technical-debt.md#td-018)) | Una tabla de permisos esperada, escrita aparte | Cambiar un rol a propósito pone la prueba en rojo | P1 | Sí |
| R3.2 | Una cuenta nueva sólo puede lo imprescindible | **Por decidir.** El alta concede `user` y `developer` a la vez (`routes/auth.ts`), así que cualquiera puede subir código al momento | Decidir si `developer` se concede por separado | Cuenta recién creada: lista exacta de lo que puede hacer | P1 | Sí |
| R3.3 | El servicio de copias no usa el rol propietario para todo | **No cumplido.** Monta todos los secretos y usa el rol propietario. Lo necesita para restaurar | Estudiar separar copia y restauración | Revisión del diseño; copia con un rol de sólo lectura | P2 | No |

### R4 · Secretos

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R4.1 | Cada secreto tiene un consumidor real | **No cumplido.** `replay_ingest_secret` no lo lee ningún servicio y se entrega a dos; `arena_engine_internal_secret` sólo sirve a una ruta apagada | Retirar ambos | Prueba que cruce los secretos del Compose con su uso en el código | P2 | No |
| R4.2 | Todos se pueden cambiar sin improvisar | **Parcial.** Hay procedimiento para los secretos de [emisión](../operations/streaming.md). No se ha encontrado para los demás en `docs/operations`, ni evidencia de un ensayo | Procedimiento para el resto y un ensayo | Rotación completa en un entorno aparte, con fecha | P1 | Sí |
| R4.3 | Ningún secreto en el repositorio ni en argumentos | **Parcial.** Es norma del proyecto. No se ha encontrado un escáner de secretos en los flujos de CI (buscado `gitleaks`, `secret scan`) | Añadirlo | Un secreto de mentira en una rama de prueba pone la CI en rojo | P2 | No |

### R5 · Dependencias e imágenes

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R5.1 | Ninguna vulnerabilidad alta o crítica con arreglo disponible | **Parcial.** Las críticas bloquean; las altas sólo se listan ([TD-031](../roadmap/technical-debt.md#td-031)) | Bloquear las altas, con excepciones fechadas | Informe sin altas pendientes o con excepción vigente | P1 | Sí |
| R5.2 | Base de datos y auxiliares al día | **Pendiente.** PostgreSQL 16.14 y Redis 7.4.9 van por detrás de la última versión menor | Actualizar; Redis puede retirarse | Versión desplegada frente a la publicada, cada mes | P1 | Sí |
| R5.3 | Entornos con soporte | **Con fecha límite.** Node 22 termina el 30-abr-2027 y Alpine 3.22, base del streamer, el 1-may-2027 ([endoflife.date](https://endoflife.date)) | Pasar a Node 24 y a Alpine 3.24 | Prueba de determinismo del motor y golden sin cambios con Node 24 | P1 | Sí, desde mayo |
| R5.4 | Se prueba antes de publicar | **No cumplido.** La imagen se publica (`ci.yml:401`) antes de arrancarla y escanearla (`:468`, `:487`) ([TD-080](../roadmap/technical-debt.md#td-080)) | Invertir el orden | Una imagen que no arranca no llega al registro | P2 | No |
| R5.5 | Las actualizaciones se proponen solas | **No cumplido.** No hay configuración de Dependabot ni de Renovate | Activar una | Llega al menos una propuesta de actualización | P3 | No |

### R6 · Entorno Node de los bots

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R6.1 | El código de terceros se ejecuta en una versión con soporte | **No cumplido.** Los bots usan Node 20 (`runtimes/node/Dockerfile:14`), sin soporte desde el 30-abr-2026 | Publicar con Node 24, actualizar la lista de digests y avisar a los autores | Digest nuevo desplegado; los bots publicados se vuelven a validar y juegan | P1 | Sí |
| R6.2 | La renovación tiene calendario | **No cumplido** | Revisión mensual y al anunciarse una versión de seguridad | Fecha de la última revisión en la documentación | P2 | No |

### R7 · Entorno Python de los bots

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R7.1 | La imagen se puede volver a publicar | **No cumplido.** El SDK cambió y su hash fijado no, así que la publicación falla ([TD-089](../roadmap/technical-debt.md#td-089)). Sin arreglarlo no se puede aplicar un parche de seguridad | Regenerar el hash y que la CI avise si se desfasa | Publicación en verde; cambiar el SDK sin regenerar pone la CI en rojo | P1 | Sí |
| R7.2 | El mismo código produce el mismo contenido | **Parcial.** La librería se comprueba por hash; los paquetes del sistema se actualizan al construir, sin fijar | Registrar la lista de paquetes de cada publicación | Dos construcciones seguidas dan la misma lista | P2 | No |
| R7.3 | Versión con soporte | **Cumplido hasta el 31-oct-2027** (Python 3.11) | Planificar el salto | Fecha en el calendario de R6.2 | P3 | No |

### R8 · Límites de recursos

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R8.1 | Cada bot tiene topes de CPU, memoria y procesos | **Cumplido.** 0,5 CPU, 256 MiB y 64 procesos; el proxy rechaza un contenedor sin límites | Mantenerlo | `tests/sandbox-escape` | P1 | Sí |
| R8.2 | Una cuenta no puede acaparar la cola | **No cumplido (defecto nuevo).** Crear una práctica sólo exige `user` y no tiene límite de frecuencia ni de pendientes (`routes/battles.ts:640`). Hay una batalla a la vez, por orden de llegada (`queue.ts:144`) | Máximo de prácticas pendientes por cuenta y reparto entre cuentas | Dos cuentas: una encola muchas y la otra juega en un plazo acordado | P1 | Sí |
| R8.3 | Cada cuenta tiene un espacio máximo | **No cumplido (defecto nuevo).** Sin tope de bots, mapas ni bytes. El código de los bots se guarda en la base de datos | Cuota por cuenta, ajustable en la web | Al superarla, error claro y nada guardado | P1 | Sí |
| R8.4 | Importar mapas y crear bots tienen límite de frecuencia | **No cumplido (defecto nuevo).** Las versiones sí lo tienen (60 por hora) | Aplicar el limitador compartido que ya existe | Prueba como la de versiones | P1 | Sí |
| R8.5 | Los servicios tienen topes acordes a su uso | **Parcial.** Suman 16,25 GiB, más que la memoria del servidor | Ver [arquitectura](ARCHITECTURE-OPTIMIZATION.md#límites-propuestos) | Prueba de presupuesto | P2 | No |
| R8.6 | Se sabe cuánta gente aguanta | **Sin medir.** Nunca se ha probado con varios usuarios | Ensayo de carga fuera de producción | Informe con usuarios, espera en cola y memoria | P1 | Sí |

### R9 · Auditoría

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R9.1 | Las acciones relevantes de los usuarios quedan registradas | **Parcial.** No se registran altas por cuenta propia, prácticas, renombrar o retirar un bot, ni importaciones | Completarlo | Prueba que recorra esas acciones y busque su línea | P1 | Sí |
| R9.2 | Los hallazgos de seguridad llegan al administrador | **No cumplido (defecto nuevo).** Hay tabla y pantalla (`AdminPage.tsx:47`), pero nada las alimenta: el registro se queda en memoria (`apps/bot-manager/src/audit.ts:49`) y el servicio sólo tiene permiso de lectura (`service-roles.ts:129`) | Conectar el proceso de validación con la tabla, o retirar la pantalla | Un bot rechazado por seguridad en CI aparece en la pantalla | P1 | Sí |
| R9.3 | Sigue siendo rápida con más datos | **Parcial.** Sin índice por fecha ([TD-086](../roadmap/technical-debt.md#td-086)) | Índice y política de archivo | Tiempo de la pantalla con 100 000 filas de prueba | P2 | No |

### R10 · Registro de cuentas

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R10.1 | Una instalación nueva no abre el registro sin querer | **No cumplido.** Sin valor guardado, el registro está **abierto**. En producción está cerrado | Cerrado por defecto | Prueba con la base recién creada: el alta se rechaza | P1 | Sí |
| R10.2 | El correo es de quien se registra | **No cumplido.** No se verifica | Verificación por correo, o alta sólo por invitación | Una cuenta sin verificar no puede subir código | P1 | Sí |
| R10.3 | Se puede recuperar la cuenta sin el administrador | **No cumplido.** El administrador entrega un código a mano ([recuperación](../operations/account-recovery.md)). Sirve para pocas personas | Canal de correo | Recuperación completa sin intervención | P2 | No, si se entra por invitación |
| R10.4 | El alta masiva está frenada | **Parcial.** 30 por minuto y dirección; sin tope global | Tope global diario y aviso | Prueba del tope | P2 | No, si se entra por invitación |

### R11 · Moderación

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R11.1 | Se puede retirar contenido y bloquear cuentas desde la web | **Cumplido** para versiones de bots, mapas, catálogo y usuarios (`apps/api/src/services/moderation.ts`) | Cubrir nombres de equipo y el conjunto de un autor | Recorrido en la web | P2 | No |
| R11.2 | Cualquiera puede avisar de un abuso | **No cumplido.** No existe un canal (buscado en rutas y servicios de la API) | Botón de aviso y bandeja para el administrador | Un aviso llega a la bandeja y se resuelve | P1 | Sí |
| R11.3 | La persona afectada sabe el motivo | **No cumplido.** El propietario no lo ve | Mostrarlo | Suspender un bot: su propietario lee el motivo | P2 | No |
| R11.4 | El contenido ilícito se puede borrar del todo | **Parcial.** Retirar no es borrar ([TD-042](../roadmap/technical-debt.md#td-042)) | Borrado por el administrador, con rastro | El contenido deja de estar en la base y en los ficheros; las copias caducan con su plazo | P1 | Sí |

### R12 · Protección de datos

No se ha encontrado aviso de privacidad, condiciones ni proceso de baja (buscado `privacidad`, `privacy`, `rgpd`, `gdpr`, `términos` y `anonimiz` en `docs`, `apps` y `packages`). Los requisitos legales concretos debe confirmarlos alguien con criterio jurídico.

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R12.1 | Se informa de qué se guarda, para qué y cuánto tiempo | **No cumplido.** Se guardan correo, direcciones de red, navegador y auditoría | Aviso de privacidad y condiciones, aceptados en el alta | Visibles sin sesión; queda la fecha de aceptación | P1 | Sí |
| R12.2 | Los datos caducan | **No cumplido.** Las sesiones caducadas no se borran (`migrations.ts:60`) | Limpieza periódica con plazos publicados | Una sesión caducada desaparece al cumplirse el plazo | P1 | Sí |
| R12.3 | Una persona puede darse de baja | **No cumplido** | Baja que anonimice sin romper batallas ni clasificaciones | Tras la baja no queda su correo ni su dirección de red; los replays siguen funcionando | P1 | Sí |
| R12.4 | La auditoría es compatible con la baja | **Por diseñar.** Es inmutable y puede contener direcciones de red | Decisión escrita (ADR): plazo de conservación o seudónimos | ADR aceptado y su prueba | P1 | Sí |
| R12.5 | Una persona puede llevarse sus datos | **Parcial.** Exporta bots y equipos, no los datos de su cuenta ([cuentas](../user/accounts.md)) | Añadir perfil y sesiones | Revisar el contenido del fichero | P2 | No |

### R13 · Recuperación

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R13.1 | La restauración se ensaya con regularidad | **Parcial.** Prueba en CI y ensayo aislado el 31-dic, sin calendario ([TD-025](../roadmap/technical-debt.md#td-025)) | Ensayo trimestral | Fecha y duración del último, con menos de 90 días | P1 | Sí |
| R13.2 | Se puede reconstruir en un servidor nuevo | **Sin demostrar** ([TD-024](../roadmap/technical-debt.md#td-024)) | Ensayo completo en limpio, secretos incluidos, siguiendo sólo la [guía](../operations/restore.md) | Una persona lo consigue sin ayuda; tiempo anotado | P1 | Sí |
| R13.3 | La comprobación de «listo» sirve | **No cumplido.** La herramienta nunca puede dar «listo» ([readiness](../operations/readiness.md)) | Que mida lo que declara, o retirar el veredicto | En un entorno correcto da «listo»; con un fallo, no | P2 | No |
| R13.4 | Hay un plan ante incidentes con usuarios | **Parcial.** Existe [SECURITY.md](../../SECURITY.md) | Quién decide, cómo se cierra el registro, cómo se avisa | Simulacro escrito | P1 | Sí |

### R14 · Copias de seguridad

| ID | Requisito | Situación | Qué falta | Cómo se comprueba | Prioridad | Bloquea |
|---|---|---|---|---|---|---|
| R14.1 | Copia diaria, comprobada y fuera del servidor | **Cumplido** | Mantenerlo | Pantalla de copias; comprobación diaria del repositorio | P1 | Sí |
| R14.2 | Un fallo avisa a alguien | **No cumplido.** Sólo se ve al entrar en la web ([TD-007](../roadmap/technical-debt.md#td-007)) | Un aviso que salga de la web | Provocar un fallo en un entorno aparte: llega el aviso | P1 | Sí |
| R14.3 | Las claves de las copias están guardadas aparte | **Sin comprobar.** La [guía](../operations/restore.md) lo exige | Confirmarlo | Abrir las copias sólo con lo guardado aparte | P1 | Sí |
| R14.4 | Una copia manual no borra copias antiguas | **No cumplido** ([TD-054](../roadmap/technical-debt.md#td-054)) | Modo sin retención | Número de copias antes y después | P2 | No |

## Puerta de apertura

La apertura se hace por fases. Cada una exige la anterior.

| Fase | Quién entra | Exige |
|---|---|---|
| 0 · Actual | Cuentas creadas por el administrador, personas de confianza | Lo que hay |
| 1 · Invitados | Grupo pequeño, sólo por invitación | R1.1, R1.2, R2.1, R5.1, R5.2, R6.1, R7.1, R8.2, R8.3, R8.4, R9.2, R12.1, R12.2, R13.1, R13.4, R14.2 y R14.3 |
| 2 · Registro público | Cualquiera | Todos los que llevan «Sí» en «Bloquea» |

En la fase 1, R10.2 queda cubierto por la propia invitación y R10.1 por el ajuste ya cerrado en producción.

**Se abre cuando:**

- [ ] Cada requisito exigido enlaza una prueba automática o un informe con fecha y versión.
- [ ] La sonda de red y el ensayo de restauración se han hecho con **la versión que se va a abrir**.
- [ ] Una revisión independiente confirma la lista.
- [ ] El propietario del proyecto autoriza la apertura por escrito.
- [ ] Está probado cómo volver a cerrar: registro cerrado y validación de bots detenida desde la web.

## Orden recomendado

1. **V1.1:** R9.1, R9.2 y R14.2.
2. **V1.2, lo pequeño primero:** R10.1, R8.2, R8.4, R7.1, R12.2 y R3.1.
3. **V1.2, lo que bloquea:** R1.1 y R1.2, R2.1, R2.5, R2.6, R5.1–R5.3, R6.1, R8.3, R4.2, R13 y R14.
4. **Antes del registro público:** R12 completo, R10.2, R11.2, R11.4 y R8.6.

Node 22 pierde soporte el 30-abr-2027: R5.3 tiene fecha aunque no se abra a nadie.

## Documentación

[security.md](../technical/security.md) se puso al día el 1 de enero de 2027: ejecución real de bots, sin ingesta de replays y 187 operaciones con rol mínimo.
