/**
 * ADR-034 · `map-service` ya no es un servicio: sólo una biblioteca. Esta suite falla si algo vuelve a depender de él.
 *
 *   M1 ni el compose resuelto como datos, ni el contrato de despliegue, ni Prometheus, ni el gateway, ni la plantilla
 *      del `.env`, ni la matriz de imágenes de la CI lo nombran.
 *   M2 ningún código que se ejecute le habla: ni su dirección, ni su nombre como servicio, ni sus variables.
 *   M3 la biblioteca no abre puertos, y sigue siendo la que usa la API (que no se haya «retirado» de más).
 *
 * Que los mapas y los torneos funcionan de verdad sin el contenedor lo prueba container-proxy-e2e (R16), con el stack
 * real, y el recorrido de navegador.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const leer = (ruta: string) => readFileSync(join(REPO, ruta), "utf8");
const datos = (ruta: string) => JSON.stringify(parse(leer(ruta), { merge: true }));

/**
 * Referencias al SERVICIO, no a la carpeta de la biblioteca (`apps/map-service/src/…`): su host con puerto o en una
 * URL, su nombre suelto entre comillas (listas de servicios) y sus variables.
 */
const SERVICIO = /\/\/map-service\b|\bmap-service:\d+|["'`]map-service["'`]|\bMAP_SERVICE_[A-Z]+/;

const EXT = /\.(ts|tsx|mjs|js|sh|py|conf|ya?ml|json|service)$/;
const FUERA = /(^|\/)(node_modules|dist|tests?|testing|fixtures|build|coverage)(\/|$)|\.test\.tsx?$/;
/** Código y configuración que se ejecutan: sin pruebas, dependencias ni resultados de compilar. */
function ejecutables(dir: string): string[] {
  return readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
    const ruta = `${dir}/${e.name}`;
    if (FUERA.test(ruta)) return [];
    if (e.isDirectory()) return ejecutables(ruta);
    return e.isFile() && EXT.test(e.name) ? [ruta] : [];
  });
}

describe("ADR-034 · M1 · nada declara el servicio map-service", () => {
  it.each([
    "infrastructure/docker-compose.yml",
    "infrastructure/deploy-contract.json",
    "infrastructure/observability/prometheus/prometheus.yml",
    "infrastructure/observability/prometheus/alerts.yml",
  ])("%s no lo nombra (comentarios aparte)", (ruta) => {
    expect(datos(ruta)).not.toMatch(/map-service|MAP_SERVICE|:8082\b/);
  });

  it("la CI no construye ni publica su imagen", () => {
    const ci = parse(leer(".github/workflows/ci.yml"));
    const imagenes = ci.jobs["build-images"].strategy.matrix.include.map((i: { service: string }) => i.service);
    expect(imagenes).toContain("api");
    expect(imagenes).not.toContain("map-service");
  });

  it("la plantilla del .env no ofrece sus variables", () => {
    expect(leer("infrastructure/.env.example")).not.toMatch(/MAP_SERVICE/);
  });
});

describe("ADR-034 · M2 · ningún código que se ejecuta le habla", () => {
  const ficheros = ["apps", "packages", "scripts", "infrastructure"].flatMap(ejecutables);

  it("ni dirección, ni nombre de servicio, ni variables", () => {
    // Que el barrido llegue a los sitios donde estaba o podría volver.
    for (const f of [
      "apps/api/src/services/platform-checks.ts",
      "packages/readiness/config.ts",
      "infrastructure/gateway/nginx-behind-proxy.conf",
      "scripts/runtime-deps-audit.mjs",
    ])
      expect(ficheros).toContain(f);
    expect(ficheros.filter((f) => SERVICIO.test(leer(f)))).toEqual([]);
  });

  it("CONTROL · reconoce cada forma de depender de él, y no confunde la biblioteca", () => {
    for (const malo of [
      'fetch("http://map-service:8082/maps")',
      "proxy_pass http://map-service;",
      'const SERVICES = ["api", "map-service"];',
      "process.env.MAP_SERVICE_URL",
    ])
      expect(malo).toMatch(SERVICIO);
    expect('import { validateMap } from "../../../map-service/src/validate/index.js";').not.toMatch(SERVICIO);
  });
});

describe("ADR-034 · M3 · queda la biblioteca, sin servidor", () => {
  const biblioteca = ejecutables("apps/map-service/src");

  it("no abre puertos ni depende de un servidor HTTP", () => {
    expect(biblioteca.length).toBeGreaterThan(5);
    const servidores = biblioteca.filter((f) =>
      /from\s+["'](express|(node:)?(http|https|net))["']|\.listen\(/.test(leer(f)),
    );
    expect(servidores).toEqual([]);
  });

  it("la API valida, genera, importa y dibuja la miniatura con ella", () => {
    const rutas = leer("apps/api/src/routes/maps.ts");
    for (const modulo of ["validate/index", "generate/index", "import-tiled", "service", "canonical"])
      expect(rutas).toContain(`map-service/src/${modulo}.js"`);
  });
});
