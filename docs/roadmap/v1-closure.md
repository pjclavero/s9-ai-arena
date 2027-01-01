# Cierre de la V1

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683` (aplicación auditada: `4f8116e3`)
- **Estado:** **aceptada para uso privado**; no autorizada para usuarios desconocidos
- **Alcance:** V1 0.5.0, tal como está desplegada
- **Evidencias:** [estado actual](current-status.md), [matriz web](../planning/WEB-FUNCTIONAL-MATRIX.md) y pruebas de CI
- **Dependencias:** ninguna para seguir usándola
- **Trabajo pendiente:** las acciones del propietario de abajo
- **Criterios de aceptación:** los del último apartado

## Qué queda cerrado

- Crear bots, equiparlos, validarlos en un entorno aislado y publicarlos.
- Batallas de práctica de 1v1 a 4v4, con visor en directo y replays comprobables.
- Torneos individuales y por equipos, con clasificación.
- Administración desde la web: usuarios, equipos, bots, mapas, torneos, ajustes, emisión, grabaciones, replays y copias.
- Copia diaria fuera del servidor y restauración ensayada.

De las 198 funciones de administración revisadas, 83 funcionan enteras, 61 en parte y 46 no existen o no cumplen. El detalle está en la [matriz](../planning/WEB-FUNCTIONAL-MATRIX.md).

## Qué no cubre la aceptación

- **El registro público.** Está cerrado. Los requisitos están en [PUBLIC-READINESS](../planning/PUBLIC-READINESS.md).
- **El código de terceros como plenamente seguro.** Falta una capa de aislamiento ([TD-033](technical-debt.md#td-033)).
- **La captura de bandera.** Está apagada hasta descartar cuatro batallas antiguas. Después se activará sólo en prácticas.
- **Los torneos de bandera o de zona.**
- **Una emisión pública larga.** No se ha hecho ninguna desde la versión actual.

## Limpieza hecha al cerrar

El 1 de enero de 2027 se retiraron diez imágenes antiguas del servidor (6,35 GB) y se apartaron mapas, bots y replays de práctica de las pruebas. Nada de eso fue un borrado definitivo de datos. Detalle en [TEST-DATA-ARCHIVE](../planning/TEST-DATA-ARCHIVE.md).

## Acciones del propietario

1. Descartar las cuatro batallas antiguas de captura de bandera desde Administración → Cola.
2. Generar y guardar el kit de recuperación desde Administración ([MB-060](../planning/backlog/v1-1.md#mb-060)).
3. Decidir sobre sus tres torneos abiertos sin inscritos.
4. Decidir sobre las tres grabaciones del 4 de diciembre, que se conservan.
5. Confirmar que se pueden bloquear las cuentas de prueba que queden.

## Cierre definitivo

- [x] El propietario entra con su cuenta de administrador.
- [x] Registro público cerrado.
- [x] Documentación, deuda y pendientes revisados contra el código.
- [ ] Cuentas de prueba bloqueadas.
- [ ] Batallas antiguas de bandera descartadas.
