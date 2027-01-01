# Cierre de la V1

- **Fecha:** 2027-01-01
- **Versión desplegada:** `2e4f9bdd` (las pruebas de la auditoría se hicieron sobre `4f8116e3`; lo añadido es poder apagar la verificación en dos pasos)
- **Documentación en `main`:** `61799f32`, posterior y sólo documental; no hace falta desplegarla
- **Estado:** **aceptada para uso privado**; no autorizada para usuarios desconocidos
- **Alcance:** V1 0.5.0, tal como está desplegada
- **Evidencias:** [estado actual](current-status.md), [matriz web](../planning/WEB-FUNCTIONAL-MATRIX.md) y pruebas de CI
- **Dependencias:** ninguna para seguir usándola
- **Trabajo pendiente:** ninguno que bloquee el cierre; quedan decisiones del propietario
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
- **Los torneos de bandera o de zona.** La captura de bandera está activada desde el 2027-01-01, sólo en prácticas; un torneo de esos modos se rechaza.
- **Una emisión pública larga.** No se ha hecho ninguna desde la versión actual.

## Limpieza hecha al cerrar

El 1 de enero de 2027 se retiraron diez imágenes antiguas del servidor (6,35 GB) y se apartaron mapas, bots y replays de práctica de las pruebas. Nada de eso fue un borrado definitivo de datos. Detalle en [TEST-DATA-ARCHIVE](../planning/TEST-DATA-ARCHIVE.md).

## Decisiones que quedan al propietario

Ninguna impide usar la V1.

- **Sus tres torneos abiertos sin inscritos.** Se conservan hasta que decida.
- **Las tres grabaciones del 4 de diciembre.** Se conservan.
- **Los datos de pruebas.** No se borra nada: se separarán con temporadas y archivado reversible desde la web ([SEASONS](../planning/SEASONS.md)).

## Cierre definitivo

- [x] El propietario entra con su cuenta de administrador.
- [x] Registro público cerrado.
- [x] Documentación, deuda y pendientes revisados contra el código.
- [x] Cuentas de prueba de noviembre bloqueadas, sin borrar sus datos.
- [x] Batallas antiguas de bandera descartadas desde la web ([MB-007](../planning/backlog/v1-1.md#mb-007)).
- [x] Kit de recuperación generado y guardado fuera del servidor ([MB-060](../planning/backlog/v1-1.md#mb-060)).
- [x] Captura de bandera activada en prácticas y comprobada con una batalla real.
