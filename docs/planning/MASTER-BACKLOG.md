# Backlog maestro

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683` (aplicación auditada: `4f8116e3`)
- **Estado:** vigente; es la única lista de trabajo pendiente
- **Alcance:** todo lo pendiente encontrado en las auditorías del 1 de enero de 2027
- **Evidencias:** cada ficha cita su código y su origen
- **Dependencias:** [technical-debt.md](../roadmap/technical-debt.md) conserva el detalle de cada ficha TD
- **Trabajo pendiente:** el de cada ficha
- **Criterios de aceptación:** una ficha se cierra cuando se cumple su criterio en la versión desplegada

Son **203 tareas**, sin duplicados. Cada una tiene un identificador `MB-nnn` que no se reutiliza; los números que faltan son tareas cerradas o unidas a otra. Las fichas completas están por versión en [backlog/](backlog/v1-1.md).

**Completadas desde entonces: 2** (MB-007 y MB-060, el 2027-01-01). Quedan **201 pendientes**: 65 de la V1.1, con 4 P1 y 33 P2. Las tablas de recuento de abajo son las de la auditoría.

## Cómo se clasifica

| Prioridad | Significado |
|---|---|
| P0 | Fallo grave o riesgo operativo crítico |
| P1 | Necesario para la estabilidad, la integridad o la apertura pública |
| P2 | Función incompleta o limitación importante |
| P3 | Mejora funcional |
| P4 | Mejora opcional o futura |

Tamaño orientativo: S, M, L o XL, de menor a mayor. **Abrir** marca lo que hay que tener resuelto antes de admitir a desconocidos; no hace falta para el uso privado.

## Recuento

| Versión | Objetivo | P0 | P1 | P2 | P3 | P4 | Total |
|---|---|---|---|---|---|---|---|
| [V1.1](backlog/v1-1.md) | Administración, limpieza, correcciones y reglamento | 0 | 5 | 34 | 23 | 5 | 67 |
| [V1.2](backlog/v1-2.md) | Seguridad, aislamiento, instalación y recuperación | 0 | 17 | 20 | 18 | 6 | 61 |
| [V1.3](backlog/v1-3.md) | Motor, sensores, equipamiento y capacidades de los bots | 0 | 0 | 4 | 18 | 0 | 22 |
| [V1.4](backlog/v1-4.md) | Jugabilidad, mapas y competiciones | 0 | 0 | 3 | 17 | 8 | 28 |
| [V1.5](backlog/v1-5.md) | Evolución visual y visor | 0 | 0 | 0 | 6 | 4 | 10 |
| [V1.6](backlog/v1-6.md) | Streaming V2 y realización automática | 0 | 0 | 0 | 6 | 2 | 8 |
| [sin versión](backlog/sin-version.md) | Ideas sin versión asignada | 0 | 0 | 0 | 0 | 7 | 7 |
| **Total** | | **0** | **22** | **61** | **88** | **32** | **203** |

| Clase | Tareas |
|---|---|
| Defecto | 32 |
| Deuda técnica | 13 |
| Función incompleta | 21 |
| Existe sin pantalla web | 8 |
| Mejora | 27 |
| Función nueva | 44 |
| Investigación | 6 |
| Visual | 8 |
| Optimización | 7 |
| Seguridad | 17 |
| Operación | 20 |

## V1.1 · Administración, limpieza, correcciones y reglamento

### Lote A · Temporadas y limpieza

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-001](backlog/v1-1.md#mb-001) | Gestión de temporadas desde la web | P1 | L | Función nueva |  |  |
| [MB-002](backlog/v1-1.md#mb-002) | Temporada en el ranking y al crear un torneo | P1 | M | Función nueva |  |  |
| [MB-003](backlog/v1-1.md#mb-003) | Archivado reversible por lotes: torneos, batallas y bots | P1 | L | Función nueva |  |  |
| [MB-004](backlog/v1-1.md#mb-004) | Comparar una clasificación con su recálculo | P2 | M | Función nueva |  |  |
| [MB-005](backlog/v1-1.md#mb-005) | Guardar las reglas de puntuación de cada temporada | P2 | S | Función nueva |  |  |
| [MB-006](backlog/v1-1.md#mb-006) | Archivar cuentas, equipos y mapas | P2 | M | Función nueva |  | TD-042 |
| [MB-007](backlog/v1-1.md#mb-007) | ✅ Descartar las cuatro batallas antiguas de captura de bandera (completada el 2027-01-01) | P2 | S | Operación |  |  |
| [MB-008](backlog/v1-1.md#mb-008) | Borrar lo que nunca se usó | P2 | M | Función nueva |  | TD-042 |
| [MB-009](backlog/v1-1.md#mb-009) | Sustituir el borrado previo a V1 | P2 | L | Defecto |  |  |
| [MB-010](backlog/v1-1.md#mb-010) | Archivar versiones de bot congeladas | P3 | S | Mejora |  |  |

### Lote B · Fallos y huecos que se notan al usar la web

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-011](backlog/v1-1.md#mb-011) | Clasificación individual y campeón de un torneo | P2 | M | Existe sin pantalla web |  |  |
| [MB-012](backlog/v1-1.md#mb-012) | Editar un torneo abierto | P2 | M | Función nueva |  |  |
| [MB-013](backlog/v1-1.md#mb-013) | Lista de batallas completa, con filtros en el servidor | P2 | M | Defecto |  |  |
| [MB-014](backlog/v1-1.md#mb-014) | Lista de torneos completa, con filtros y buscador | P2 | S | Defecto |  |  |
| [MB-015](backlog/v1-1.md#mb-015) | Inscribir cualquiera de los bots propios | P2 | S | Defecto |  |  |
| [MB-016](backlog/v1-1.md#mb-016) | Enseñar el motivo de una suspensión | P2 | S | Defecto |  |  |
| [MB-017](backlog/v1-1.md#mb-017) | Nombres de bots en la cinta de sucesos | P2 | S | Visual |  |  |
| [MB-018](backlog/v1-1.md#mb-018) | Zonas y bases poligonales en su sitio | P2 | S | Defecto |  |  |
| [MB-019](backlog/v1-1.md#mb-019) | Colorear los bots también sin aceleración gráfica | P2 | M | Defecto |  |  |
| [MB-020](backlog/v1-1.md#mb-020) | Elegir las reglas del torneo de una lista | P2 | S | Función incompleta |  |  |
| [MB-021](backlog/v1-1.md#mb-021) | Suspender un bot entero | P3 | S | Mejora |  |  |
| [MB-022](backlog/v1-1.md#mb-022) | Buscador de equipos | P3 | S | Mejora |  |  |
| [MB-023](backlog/v1-1.md#mb-023) | Corregir los datos de otra cuenta | P3 | S | Función nueva |  |  |
| [MB-024](backlog/v1-1.md#mb-024) | Enseñar dónde se usa un mapa | P3 | S | Existe sin pantalla web |  |  |
| [MB-026](backlog/v1-1.md#mb-026) | Lista de mapas completa, con buscador | P3 | S | Defecto |  |  |
| [MB-027](backlog/v1-1.md#mb-027) | Selectores sin tope de 100 elementos | P3 | M | Defecto |  |  |
| [MB-028](backlog/v1-1.md#mb-028) | Un corte de la base de datos se presenta como «no existe» | P3 | M | Defecto |  | TD-049 |
| [MB-029](backlog/v1-1.md#mb-029) | Crear un bot en un equipo mientras se sale de él | P3 | S | Defecto |  | TD-097 |
| [MB-030](backlog/v1-1.md#mb-030) | Errores claros en los SDK: función asíncrona en JavaScript; mapa o rival mal escrito en Python | P3 | S | Defecto |  |  |
| [MB-031](backlog/v1-1.md#mb-031) | Un solo cartel final con el motivo correcto | P3 | S | Defecto |  |  |
| [MB-032](backlog/v1-1.md#mb-032) | Leer el código público de una versión congelada | P3 | S | Defecto |  |  |
| [MB-033](backlog/v1-1.md#mb-033) | Borrar del escenario las cajas destruidas | P3 | S | Defecto |  |  |
| [MB-034](backlog/v1-1.md#mb-034) | Buscar y filtrar en «Mis bots» | P3 | S | Mejora |  |  |
| [MB-035](backlog/v1-1.md#mb-035) | Evitar solapes en la pantalla de emisión | P3 | S | Defecto |  |  |
| [MB-036](backlog/v1-1.md#mb-036) | Ocultar el alta de torneos a quien no puede crearlos y enlazar el cuadro sin sesión | P4 | S | Mejora |  |  |
| [MB-037](backlog/v1-1.md#mb-037) | Redirecciones absolutas en el contenedor web | P4 | S | Deuda técnica |  | TD-046 |

### Lote C · Reglamento e integridad de resultados

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-038](backlog/v1-1.md#mb-038) | Un bot que no arranca hace perder a todo su equipo | P2 | L | Defecto |  | TD-088 |
| [MB-039](backlog/v1-1.md#mb-039) | Un fallo de la plataforma descalifica al bot | P2 | L | Defecto |  | TD-091 |
| [MB-040](backlog/v1-1.md#mb-040) | Cancelar la práctica propia en espera | P3 | S | Mejora |  |  |
| [MB-041](backlog/v1-1.md#mb-041) | Repetir una batalla fallida | P3 | S | Mejora |  |  |
| [MB-042](backlog/v1-1.md#mb-042) | El worker late aunque no pueda jugar batallas | P3 | M | Operación |  | TD-075 |
| [MB-043](backlog/v1-1.md#mb-043) | Sin ganador, todos los bots reciben «derrota» | P3 | M | Defecto |  | TD-093 |
| [MB-044](backlog/v1-1.md#mb-044) | Avisar de un bot que no hace nada | P3 | S | Mejora |  |  |

### Lote D · Replays, grabaciones y emisión

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-045](backlog/v1-1.md#mb-045) | Descargar, borrar y proteger una grabación | P2 | M | Existe sin pantalla web |  |  |
| [MB-046](backlog/v1-1.md#mb-046) | Saber qué batalla contiene cada grabación | P2 | M | Función incompleta |  |  |
| [MB-047](backlog/v1-1.md#mb-047) | Avisar de que los vídeos no entran en la copia | P2 | S | Deuda técnica |  |  |
| [MB-048](backlog/v1-1.md#mb-048) | Bitrate recomendado de 6800 y que no se pierda | P2 | S | Defecto |  |  |
| [MB-049](backlog/v1-1.md#mb-049) | Comprobar la tasa constante en una emisión real | P2 | S | Operación |  |  |
| [MB-050](backlog/v1-1.md#mb-050) | Limpieza automática de replays que no se bloquee sola | P2 | M | Defecto |  |  |
| [MB-051](backlog/v1-1.md#mb-051) | Comprobar el directo público sin sesión | P2 | S | Operación |  |  |
| [MB-052](backlog/v1-1.md#mb-052) | Ejecutar las purgas pedidas a mano con la limpieza automática apagada | P2 | S | Función incompleta |  |  |
| [MB-053](backlog/v1-1.md#mb-053) | Borrado múltiple de replays | P2 | M | Existe sin pantalla web |  |  |
| [MB-054](backlog/v1-1.md#mb-054) | Filtros y nombres en el listado de replays de administración | P2 | M | Función incompleta |  |  |
| [MB-055](backlog/v1-1.md#mb-055) | Desglose completo del espacio | P2 | M | Función incompleta |  |  |
| [MB-056](backlog/v1-1.md#mb-056) | Registrar en qué etapa se pierden los fotogramas | P2 | M | Investigación |  |  |
| [MB-057](backlog/v1-1.md#mb-057) | Pintar a 30 en la emisión y codificar con dos hilos | P2 | S | Optimización |  |  |
| [MB-058](backlog/v1-1.md#mb-058) | Ver y vaciar la cuarentena de replays | P3 | M | Existe sin pantalla web |  |  |

### Lote E · Operación y auditoría

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-059](backlog/v1-1.md#mb-059) | Avisos fuera de la web | P1 | M | Operación | sí |  |
| [MB-060](backlog/v1-1.md#mb-060) | ✅ Generar el kit de recuperación (completada el 2027-01-01) | P1 | S | Operación |  |  |
| [MB-061](backlog/v1-1.md#mb-061) | Completar la auditoría | P2 | S | Función incompleta | sí |  |
| [MB-062](backlog/v1-1.md#mb-062) | Guardar los hallazgos de seguridad de la validación de bots | P2 | M | Defecto | sí |  |
| [MB-064](backlog/v1-1.md#mb-064) | Licencia del repositorio y limpieza de la raíz | P2 | S | Operación |  |  |
| [MB-066](backlog/v1-1.md#mb-066) | El despliegue de ensayo de la CI puede declararse hecho sin hacer nada | P3 | S | Deuda técnica |  | TD-019 |
| [MB-067](backlog/v1-1.md#mb-067) | Rescatar las pruebas de revisión que no están cubiertas | P3 | M | Deuda técnica |  |  |
| [MB-065](backlog/v1-1.md#mb-065) | Aceptar un aviso conocido | P4 | S | Mejora |  |  |
| [MB-206](backlog/v1-1.md#mb-206) | Referencias a documentos que ya no existen | P4 | S | Deuda técnica |  | TD-099 |
| [MB-068](backlog/v1-1.md#mb-068) | Cerrar los issues ya resueltos | P4 | S | Operación |  |  |

## V1.2 · Seguridad, aislamiento, instalación y recuperación

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-069](backlog/v1-2.md#mb-069) | Límite y reparto de batallas de práctica por cuenta | P1 | M | Defecto | sí |  |
| [MB-070](backlog/v1-2.md#mb-070) | Límite de frecuencia al crear bots e importar mapas | P1 | S | Defecto | sí |  |
| [MB-071](backlog/v1-2.md#mb-071) | Cuota de almacenamiento por cuenta | P1 | M | Función incompleta | sí |  |
| [MB-072](backlog/v1-2.md#mb-072) | Registro cerrado por defecto | P1 | S | Seguridad | sí |  |
| [MB-073](backlog/v1-2.md#mb-073) | Verificación de correo y recuperación propia | P1 | L | Función nueva | sí |  |
| [MB-074](backlog/v1-2.md#mb-074) | Aviso de privacidad y condiciones | P1 | M | Función nueva | sí |  |
| [MB-075](backlog/v1-2.md#mb-075) | Baja de cuenta con anonimización | P1 | L | Función nueva | sí |  |
| [MB-076](backlog/v1-2.md#mb-076) | Canal de avisos de abuso | P1 | M | Función nueva | sí |  |
| [MB-077](backlog/v1-2.md#mb-077) | Borrado real de contenido ilícito | P1 | M | Función incompleta | sí |  |
| [MB-078](backlog/v1-2.md#mb-078) | Renovar el entorno Node de los bots | P1 | M | Seguridad | sí |  |
| [MB-079](backlog/v1-2.md#mb-079) | Pasar los servicios a Node 24 y el streamer a Alpine 3.24 | P1 | M | Seguridad | sí |  |
| [MB-080](backlog/v1-2.md#mb-080) | Decidir el rol inicial de las cuentas nuevas | P1 | S | Seguridad | sí |  |
| [MB-081](backlog/v1-2.md#mb-081) | Rotación ensayada de secretos | P1 | M | Operación | sí |  |
| [MB-082](backlog/v1-2.md#mb-082) | Ensayo de carga con varios usuarios | P1 | M | Investigación | sí |  |
| [MB-083](backlog/v1-2.md#mb-083) | Plan de incidentes con usuarios | P1 | S | Operación | sí |  |
| [MB-084](backlog/v1-2.md#mb-084) | Los procesos que hablan con los bots tienen acceso a la base de datos | P1 | XL | Seguridad | sí | TD-033 |
| [MB-085](backlog/v1-2.md#mb-085) | Límites de conexión del directo público | P1 | M | Seguridad | sí |  |
| [MB-086](backlog/v1-2.md#mb-086) | Receta de limpieza del servidor | P2 | S | Operación |  | TD-027 |
| [MB-087](backlog/v1-2.md#mb-087) | Retirar el secreto replay_ingest_secret | P2 | S | Seguridad |  | TD-074, TD-035, TD-026 |
| [MB-088](backlog/v1-2.md#mb-088) | Medir los picos que faltan | P2 | M | Investigación |  |  |
| [MB-089](backlog/v1-2.md#mb-089) | Denegar por defecto desde la red de bots al servidor | P2 | M | Seguridad | sí | TD-063 |
| [MB-090](backlog/v1-2.md#mb-090) | Cabeceras de protección en la web | P2 | S | Seguridad |  |  |
| [MB-091](backlog/v1-2.md#mb-091) | Reducir capacidades de los contenedores de servicio | P2 | M | Seguridad |  |  |
| [MB-092](backlog/v1-2.md#mb-092) | Corregir el veredicto de readiness | P2 | M | Defecto |  |  |
| [MB-093](backlog/v1-2.md#mb-093) | Rehacer el presupuesto de recursos del PR #335 | P2 | M | Optimización |  |  |
| [MB-094](backlog/v1-2.md#mb-094) | Apagado limpio de la base de datos e instantánea de la máquina | P2 | S | Operación |  | TD-007 |
| [MB-095](backlog/v1-2.md#mb-095) | Pruebas que no detectan cambios de permisos | P2 | M | Seguridad | sí | TD-018 |
| [MB-096](backlog/v1-2.md#mb-096) | Toda copia aplica la retención | P2 | M | Operación |  | TD-054 |
| [MB-097](backlog/v1-2.md#mb-097) | La API se declara sana aunque falten migraciones | P2 | S | Operación |  | TD-059 |
| [MB-098](backlog/v1-2.md#mb-098) | No se puede volver a publicar la imagen de Python de los bots | P2 | S | Seguridad | sí | TD-089 |
| [MB-099](backlog/v1-2.md#mb-099) | Las acciones de terceros de la CI no están fijadas | P2 | S | Seguridad |  | TD-094 |
| [MB-100](backlog/v1-2.md#mb-100) | Las imágenes de terceros no se escanean ni se renuevan | P2 | M | Seguridad | sí | TD-095 |
| [MB-101](backlog/v1-2.md#mb-101) | Instalación desde cero sin una prueba que la demuestre | P2 | M | Operación |  | TD-024 |
| [MB-102](backlog/v1-2.md#mb-102) | Restauración: falta arrancar lo restaurado y fijar la periodicidad | P2 | M | Operación | sí | TD-025 |
| [MB-103](backlog/v1-2.md#mb-103) | Vulnerabilidades altas con arreglo en las imágenes propias | P2 | M | Seguridad | sí | TD-031 |
| [MB-104](backlog/v1-2.md#mb-104) | Avisar de una emisión congelada | P2 | M | Función incompleta |  |  |
| [MB-105](backlog/v1-2.md#mb-105) | Comprobar el aislamiento entre bots | P2 | S | Investigación | sí |  |
| [MB-106](backlog/v1-2.md#mb-106) | Ver los contenedores de una batalla | P3 | M | Función nueva |  |  |
| [MB-107](backlog/v1-2.md#mb-107) | Tamaño total del repositorio de copias | P3 | S | Mejora |  |  |
| [MB-108](backlog/v1-2.md#mb-108) | Estado de todos los servicios en una sola pantalla | P3 | M | Mejora |  | TD-086 |
| [MB-109](backlog/v1-2.md#mb-109) | CPU, memoria y último error de cada servicio | P3 | L | Mejora |  |  |
| [MB-110](backlog/v1-2.md#mb-110) | Política de mantenimiento de datos | P3 | M | Operación |  |  |
| [MB-112](backlog/v1-2.md#mb-112) | Residuos de Chromium tras grabar | P3 | S | Defecto |  |  |
| [MB-113](backlog/v1-2.md#mb-113) | Exportar los datos de la cuenta | P3 | S | Función incompleta |  |  |
| [MB-114](backlog/v1-2.md#mb-114) | Propuestas automáticas de actualización y escáner de secretos | P3 | S | Seguridad |  |  |
| [MB-115](backlog/v1-2.md#mb-115) | Las imágenes no declaran que son de producción | P3 | S | Deuda técnica |  | TD-048 |
| [MB-116](backlog/v1-2.md#mb-116) | El contrato de despliegue describe octubre | P3 | M | Operación |  | TD-055 |
| [MB-117](backlog/v1-2.md#mb-117) | Camino antiguo para ejecutar batallas | P3 | L | Deuda técnica |  | TD-074 |
| [MB-118](backlog/v1-2.md#mb-118) | Las imágenes se publican antes de probarlas | P3 | M | Deuda técnica |  | TD-080 |
| [MB-119](backlog/v1-2.md#mb-119) | La auditoría y las comprobaciones se encarecerán con el uso | P3 | S | Optimización |  | TD-086 |
| [MB-120](backlog/v1-2.md#mb-120) | Las sesiones caducadas no se borran nunca | P3 | S | Deuda técnica | sí | TD-096 |
| [MB-121](backlog/v1-2.md#mb-121) | Dos servicios en marcha sin función propia | P3 | M | Optimización |  | TD-098, TD-074 |
| [MB-122](backlog/v1-2.md#mb-122) | Reintento tras fallo y mensajes claros en la emisión | P3 | M | Deuda técnica |  |  |
| [MB-123](backlog/v1-2.md#mb-123) | Ensayo de emisión de varias horas | P3 | M | Operación |  |  |
| [MB-124](backlog/v1-2.md#mb-124) | Publicar los SDK o reservar sus nombres | P3 | M | Seguridad |  |  |
| [MB-125](backlog/v1-2.md#mb-125) | Consumo por usuario y periodo | P4 | M | Función nueva |  |  |
| [MB-126](backlog/v1-2.md#mb-126) | Ajustes menores de administración | P4 | S | Mejora |  |  |
| [MB-127](backlog/v1-2.md#mb-127) | Reducir el sondeo del ejecutor de copias | P4 | S | Optimización |  |  |
| [MB-128](backlog/v1-2.md#mb-128) | Comprobar la acumulación en replay_janitor_state | P4 | S | Investigación |  |  |
| [MB-129](backlog/v1-2.md#mb-129) | Dos volúmenes de bots sin utilidad real | P4 | M | Deuda técnica |  | TD-035 |
| [MB-130](backlog/v1-2.md#mb-130) | Canal de aviso de Redis que nadie usa | P4 | M | Optimización |  | TD-026 |

## V1.3 · Motor, sensores, equipamiento y capacidades de los bots

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-131](backlog/v1-3.md#mb-131) | Que un disparo a través de un compañero siga viendo lo que hay detrás | P2 | S | Defecto |  |  |
| [MB-132](backlog/v1-3.md#mb-132) | Cadencia de la ametralladora 2: que mejore de verdad o que no se anuncie | P2 | S | Defecto |  |  |
| [MB-133](backlog/v1-3.md#mb-133) | Simulador local con el loadout propio y un mapa descargado | P2 | M | Función incompleta |  |  |
| [MB-134](backlog/v1-3.md#mb-134) | Velocidad y giro anunciados iguales a los reales | P2 | S | Defecto |  |  |
| [MB-135](backlog/v1-3.md#mb-135) | Comparar el equipamiento de dos versiones | P3 | S | Mejora |  |  |
| [MB-136](backlog/v1-3.md#mb-136) | Subir un paquete de varios ficheros | P3 | M | Existe sin pantalla web |  |  |
| [MB-137](backlog/v1-3.md#mb-137) | La batalla no dice qué versión exacta del código jugó | P3 | S | Función incompleta |  | TD-036 |
| [MB-138](backlog/v1-3.md#mb-138) | Enfrentar dos versiones del mismo bot | P3 | L | Función nueva |  | TD-037 |
| [MB-139](backlog/v1-3.md#mb-139) | Simulador local por equipos y en lote | P3 | M | Función nueva |  |  |
| [MB-140](backlog/v1-3.md#mb-140) | Tipos completos en Python | P3 | M | Deuda técnica |  | TD-089 |
| [MB-141](backlog/v1-3.md#mb-141) | Cumplir o retirar lo que el protocolo anuncia: staticGeometry, round_ending, contested, captureProgress y out_of_range | P3 | M | Función incompleta |  |  |
| [MB-142](backlog/v1-3.md#mb-142) | Dar en la bienvenida las reglas que faltan: bandera, prórroga, desempate, radio de las bases y puntos por zona | P3 | S | Función incompleta |  |  |
| [MB-143](backlog/v1-3.md#mb-143) | Penetración real de la munición perforante | P3 | S | Función incompleta |  |  |
| [MB-144](backlog/v1-3.md#mb-144) | Visión compartida de equipo | P3 | M | Función nueva |  |  |
| [MB-145](backlog/v1-3.md#mb-145) | Primera utilidad: reparación | P3 | L | Función nueva |  |  |
| [MB-146](backlog/v1-3.md#mb-146) | Energía que importe: coste por moverse y penalización a cero | P3 | M | Función incompleta |  |  |
| [MB-147](backlog/v1-3.md#mb-147) | Radio que exige receptor operativo | P3 | S | Defecto |  |  |
| [MB-148](backlog/v1-3.md#mb-148) | Sensores más informativos: ignorar el ruido propio, distinguir mina de vehículo y ver quién lleva la bandera | P3 | M | Mejora |  |  |
| [MB-149](backlog/v1-3.md#mb-149) | Decidir qué son los restos de un vehículo | P3 | S | Defecto |  |  |
| [MB-150](backlog/v1-3.md#mb-150) | Blindaje para el chasis ligero | P3 | S | Función incompleta |  |  |
| [MB-151](backlog/v1-3.md#mb-151) | Banco de equilibrio por equipos y con objetivos | P3 | M | Función incompleta |  |  |
| [MB-152](backlog/v1-3.md#mb-152) | Que las pruebas del catálogo detecten valores sin efecto | P3 | S | Deuda técnica |  |  |

## V1.4 · Jugabilidad, mapas y competiciones

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-153](backlog/v1-4.md#mb-153) | Cancelar un torneo en marcha | P2 | M | Función nueva |  |  |
| [MB-154](backlog/v1-4.md#mb-154) | Pausar y reanudar un torneo | P2 | M | Función nueva |  |  |
| [MB-155](backlog/v1-4.md#mb-155) | Un mapa de serie con zona de captura | P2 | S | Función incompleta |  |  |
| [MB-156](backlog/v1-4.md#mb-156) | Aplicar el recálculo de una clasificación | P3 | L | Función nueva |  |  |
| [MB-157](backlog/v1-4.md#mb-157) | Conservar el Elo entre temporadas | P3 | M | Función nueva |  |  |
| [MB-158](backlog/v1-4.md#mb-158) | Anular un resultado oficial | P3 | M | Existe sin pantalla web |  | TD-021 |
| [MB-159](backlog/v1-4.md#mb-159) | Historial de cambios en la ficha del torneo | P3 | S | Mejora |  |  |
| [MB-160](backlog/v1-4.md#mb-160) | Excluir a un participante con motivo | P3 | S | Mejora |  |  |
| [MB-161](backlog/v1-4.md#mb-161) | Cierre automático de inscripciones | P3 | M | Función incompleta |  |  |
| [MB-162](backlog/v1-4.md#mb-162) | Exportar batallas y torneos | P3 | M | Función nueva |  |  |
| [MB-163](backlog/v1-4.md#mb-163) | Probar en el servidor los formatos sin ciclo completo | P3 | S | Operación |  |  |
| [MB-164](backlog/v1-4.md#mb-164) | Ficha y estadísticas de equipo | P3 | M | Función nueva |  |  |
| [MB-165](backlog/v1-4.md#mb-165) | Captura de bandera y control de zona en torneos | P3 | L | Función nueva |  | TD-070 |
| [MB-166](backlog/v1-4.md#mb-166) | Control de zona y rey de la colina como conjuntos oficiales y en personalizado | P3 | M | Función incompleta |  |  |
| [MB-167](backlog/v1-4.md#mb-167) | Final deportivo para la bandera: salida del bloqueo y límite de la prórroga | P3 | M | Mejora |  | TD-093 |
| [MB-168](backlog/v1-4.md#mb-168) | Cajas giradas y muros poligonales fieles | P3 | M | Defecto |  |  |
| [MB-169](backlog/v1-4.md#mb-169) | Rivales de la casa y partida contra uno mismo | P3 | M | Mejora |  | TD-037 |
| [MB-170](backlog/v1-4.md#mb-170) | Editor de código con ayuda y varios ficheros | P3 | L | Mejora |  |  |
| [MB-171](backlog/v1-4.md#mb-171) | Avisos dentro de la web | P3 | M | Función nueva |  |  |
| [MB-172](backlog/v1-4.md#mb-172) | Clave de acceso para programas y API documentada | P3 | L | Función nueva |  |  |
| [MB-173](backlog/v1-4.md#mb-173) | Formato con fase de grupos | P4 | L | Función nueva |  |  |
| [MB-174](backlog/v1-4.md#mb-174) | Mejoras del generador y de la vista previa de mapas | P4 | S | Mejora |  |  |
| [MB-175](backlog/v1-4.md#mb-175) | Último en pie, dominación y juggernaut en la plataforma | P4 | L | Existe sin pantalla web |  |  |
| [MB-176](backlog/v1-4.md#mb-176) | Terreno con velocidad distinta | P4 | M | Función nueva |  |  |
| [MB-177](backlog/v1-4.md#mb-177) | Muerte súbita o fin anticipado sin munición | P4 | M | Función nueva |  |  |
| [MB-178](backlog/v1-4.md#mb-178) | Segunda arma o segunda munición | P4 | M | Función nueva |  |  |
| [MB-179](backlog/v1-4.md#mb-179) | Puntos de recarga en el mapa | P4 | L | Función nueva |  |  |
| [MB-180](backlog/v1-4.md#mb-180) | Emparejamiento automático de batallas | P4 | XL | Función nueva |  |  |

## V1.5 · Evolución visual y visor

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-181](backlog/v1-5.md#mb-181) | Tiempo restante, prórroga, reapariciones y juggernaut | P3 | S | Visual |  |  |
| [MB-182](backlog/v1-5.md#mb-182) | Accesibilidad visual del visor | P3 | S | Mejora |  |  |
| [MB-183](backlog/v1-5.md#mb-183) | Anunciar la siguiente batalla y suavizar las transiciones | P3 | M | Mejora |  |  |
| [MB-184](backlog/v1-5.md#mb-184) | Silueta pública elegida por el dueño | P3 | M | Visual |  |  |
| [MB-185](backlog/v1-5.md#mb-185) | Efectos de combate a partir de datos públicos | P3 | M | Visual |  |  |
| [MB-186](backlog/v1-5.md#mb-186) | Daño visible sobre el bot | P3 | M | Visual |  |  |
| [MB-187](backlog/v1-5.md#mb-187) | Piezas reales en la ficha y el editor del dueño | P4 | L | Visual |  |  |
| [MB-188](backlog/v1-5.md#mb-188) | Terreno con texturas y sombras sencillas | P4 | L | Visual |  |  |
| [MB-189](backlog/v1-5.md#mb-189) | Sonido de disparos y explosiones | P4 | M | Visual |  |  |
| [MB-190](backlog/v1-5.md#mb-190) | Personalización de bots: color secundario y emblema | P4 | M | Función nueva |  |  |

## V1.6 · Streaming V2 y realización automática

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-191](backlog/v1-6.md#mb-191) | Resumen y aviso de fotogramas perdidos | P3 | M | Mejora |  |  |
| [MB-192](backlog/v1-6.md#mb-192) | Streaming V2: programa estable y cola de emisión | P3 | XL | Función nueva |  |  |
| [MB-193](backlog/v1-6.md#mb-193) | Batallas que esperan a estar en antena | P3 | L | Función nueva |  |  |
| [MB-194](backlog/v1-6.md#mb-194) | Emitir replays y torneos terminados | P3 | L | Función nueva |  |  |
| [MB-195](backlog/v1-6.md#mb-195) | Plano automático y seguimiento de la acción | P3 | L | Función nueva |  |  |
| [MB-196](backlog/v1-6.md#mb-196) | Retardo configurable y sin destripes | P3 | M | Mejora |  |  |
| [MB-197](backlog/v1-6.md#mb-197) | Repetición de jugadas entre batallas | P4 | L | Función nueva |  |  |
| [MB-198](backlog/v1-6.md#mb-198) | Fuentes para programas de emisión externos | P4 | M | Mejora |  |  |

## sin versión · Ideas sin versión asignada

| ID | Tarea | Prioridad | Tamaño | Clase | Abrir | Deuda |
|---|---|---|---|---|---|---|
| [MB-199](backlog/sin-version.md#mb-199) | Imágenes con base común y código precompilado | P4 | L | Optimización |  |  |
| [MB-200](backlog/sin-version.md#mb-200) | SDK de Java y .NET, con pruebas de certificación | P4 | XL | Función nueva |  |  |
| [MB-201](backlog/sin-version.md#mb-201) | Memoria pequeña entre batallas | P4 | L | Investigación |  |  |
| [MB-202](backlog/sin-version.md#mb-202) | Humo e inhibidor | P4 | L | Función nueva |  |  |
| [MB-203](backlog/sin-version.md#mb-203) | Detonación a distancia y armas guiadas | P4 | XL | Función nueva |  |  |
| [MB-204](backlog/sin-version.md#mb-204) | Inercia de giro | P4 | S | Mejora |  |  |
| [MB-205](backlog/sin-version.md#mb-205) | Daño o aviso al chocar | P4 | M | Función nueva |  |  |
