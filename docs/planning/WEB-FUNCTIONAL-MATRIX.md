# Matriz funcional de la administración web

- **Fecha:** 2027-01-01
- **Commit de referencia:** `9c37f683` (aplicación auditada: `4f8116e3`)
- **Estado:** auditoría terminada
- **Alcance:** todas las funciones encontradas en la API, los servicios, la consola y la web
- **Evidencias:** código citado en cada fila
- **Dependencias:** [ADMINISTRATION-GAPS](ADMINISTRATION-GAPS.md)
- **Trabajo pendiente:** en el [backlog maestro](MASTER-BACKLOG.md)
- **Criterios de aceptación:** los de cada fila

La matriz está en dos partes, por su tamaño:

1. [Usuarios, bots, equipos, batallas, torneos, temporadas y mapas](WEB-FUNCTIONAL-MATRIX-1.md)
2. [Replays, streaming y sistema](WEB-FUNCTIONAL-MATRIX-2.md)

| ¿Funciona completamente? | Parte 1 | Parte 2 | Total |
|---|---|---|---|
| Sí | 56 | 27 | **83** |
| En parte | 29 | 32 | **61** |
| No existe o no cumple | 31 | 15 | **46** |
| Fuera de la web a propósito | 0 | 6 | **6** |
| Sin comprobar | 0 | 2 | **2** |
| **Total** | **116** | **82** | **198** |

«Sí» quiere decir que la cadena completa existe en el código y que no se le conocen fallos. Si además se ha visto en producción, lo dice la columna «Verificada».
