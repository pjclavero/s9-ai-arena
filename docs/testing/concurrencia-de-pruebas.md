# Concurrencia de pruebas: mediciones

## Resumen

Cuántas pruebas caben a la vez en una máquina de desarrollo que comparte hardware con otras, y cuánto tarda la CI antes y
después de repartir sus dos trabajos largos. Documento en curso (2027-01): las cifras de los ensayos se añaden al cerrarlos.

## CI antes del reparto (PR #430 a #441, 2 de enero de 2027)

| Medida | Valor |
|---|---|
| Ejecución verde de `ci`, de reloj | 42-47 min (siete ejecuciones) |
| Ejecución verde de `ci`, minutos de ejecutor | 105-117 |
| Trabajo más largo | `golden`, 44 min |
| Segundo | `unit`, 30 min; imágenes y escaneo esperan por él |
| Minutos de ejecutor en total | 1.992, en 74 ejecuciones |
| De ellos, en ejecuciones canceladas | 632 (32 %) |
| De ellos, en ejecuciones rojas | 478 (24 %) |

Se repite con `node scripts/ci/actions-metrics.mjs --repo <dueño/repo> --desde <fecha> --hasta <fecha> --ramas <lista>`.

## Documentación relacionada

- [../development/lab.md](../development/lab.md), [../development/ci.md](../development/ci.md).
