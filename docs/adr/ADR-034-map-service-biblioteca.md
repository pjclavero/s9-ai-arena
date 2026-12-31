# ADR-034 · `map-service` deja de ser un servicio y queda como biblioteca

**Estado:** propuesto (2026-12-31; cierra [TD-017](../roadmap/technical-debt.md#td-017)) · **Ámbito:** `infrastructure/docker-compose.yml`, `infrastructure/deploy-contract.json`, `apps/map-service` y la matriz de imágenes de la CI

## Contexto

El compose desplegaba un contenedor `map-service` con un almacén de mapas en memoria, siempre vacío. La autoridad de los
mapas es la API: los guarda en PostgreSQL y usa el código de `apps/map-service` importándolo, no por red.

Antes de retirarlo se buscó quién lo usaba, en el código y en el servidor:

- Ninguna variable, ruta del gateway, `depends_on` ni llamada apunta a él. No existe `MAP_SERVICE_URL`.
- Sólo le hablaban su propio healthcheck, el perfil `observability` (sin desplegar) y «Versiones y comprobaciones», que
  le preguntaba la versión.
- En producción, tras 14 días en marcha, no había ninguna conexión de otro contenedor y sus dos volúmenes no tenían
  ningún fichero.

## Decisión

1. Se retira el **servicio**: compose, contrato de despliegue, imagen de la CI, Prometheus, readiness y estado de la web.
2. Se conserva la **biblioteca** `apps/map-service/src` (validar, generar, importar, checksum, miniatura y conversión al
   motor). Sólo se borra su entrada HTTP, `main.ts`. La carpeta no cambia de nombre: moverla tocaría a todos los que la
   importan sin ganar nada.
3. Los volúmenes `arena_maps` y `arena_assets` **se quedan**, montados sólo por `backup`: las copias existentes los
   incluyen y restaurar cuenta con ellos.

`infrastructure/tests/map-service-retired.test.ts` falla si algo vuelve a depender del servicio, y el E2E con el stack
real (`container-proxy-e2e`, R15) genera, edita y publica un mapa y termina un torneo sin él.

## Alternativas

- **Hacerlo autoridad de mapas.** Añade una frontera de red y un punto de fallo a algo que ya funciona en la API.
- **Dejarlo.** Ocupa memoria y su `healthy` no significa nada.

## Consecuencias

- `production` pasa de 12 servicios a 11; con `streaming`, de 13 a 12.
- Al actualizar, `up -d` no quita el contenedor antiguo: hay que retirarlo a mano, una vez. El paso y la vuelta atrás
  están en [upgrades.md](../operations/upgrades.md#retirada-de-map-service).
- La imagen `map-service` deja de publicarse. Las ya publicadas siguen en el registro y sirven para volver atrás.
- `bot-manager` y `arena-engine` no cambian: su caso es distinto y se decide aparte
  ([TD-039](../roadmap/technical-debt.md#td-039), [TD-074](../roadmap/technical-debt.md#td-074)).
