/**
 * #94 · Los tres puntos ciegos de las pruebas que vigilan qué entra en cada imagen (complementa a
 * infrastructure/tests/image-package-imports, image-entry-imports y b13-data-volumes):
 *  1. por FICHERO y también en `streamer` y `web`, cuya entrada no está en SERVICE_ENTRY del Compose;
 *  2. la prueba viva del Dockerfile del streamer tiene que ejecutarse, no imprimirse con `echo`;
 *  3. todo servicio del Compose con `build:` se analiza, o su imagen no lleva código del monorepo.
 */
import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import { build } from "esbuild";
import { parse } from "yaml";
import { instruccionesDockerfile } from "../../infrastructure/tests/fixtures/dockerfile-instrucciones.js";

const ROOT = join(import.meta.dirname, "..", "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

/** Ficheros que cargan `entries`, siguiendo sus imports con esbuild (el transformador de tsx: sin los de sólo tipo). */
async function loadedFiles(entries: string[], root = ROOT): Promise<string[]> {
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: entries,
    bundle: true,
    write: false,
    metafile: true,
    outdir: "sin-escribir",
    format: "esm",
    platform: "node",
    packages: "external",
    logLevel: "silent",
    plugins: [
      {
        // `import x from "…?raw"` de Vite: el fichero entra como texto, sin seguir sus imports.
        name: "raw",
        setup(b) {
          b.onResolve({ filter: /\?raw$/ }, (a) => ({
            path: relative(root, join(a.resolveDir, a.path.replace(/\?raw$/, ""))),
            namespace: "raw",
          }));
          b.onLoad({ filter: /.*/, namespace: "raw" }, (a) => ({
            contents: readFileSync(join(root, a.path), "utf8"),
            loader: "text",
          }));
        },
      },
    ],
  });
  return Object.keys(metafile.inputs).map((f) => f.replace(/^raw:/, ""));
}

/** Orígenes de los COPY vivos que salen del repositorio (no de otra etapa). */
function copiedSources(dockerfile: string): string[] {
  return instruccionesDockerfile(dockerfile)
    .filter((i) => /^COPY\s/i.test(i) && !/\s--from=/.test(i))
    .flatMap((i) => {
      const args = i.split(/\s+/).slice(1);
      return args.filter((a) => a && !a.startsWith("--")).slice(0, -1);
    })
    .map((s) => normalize(s).replace(/\/$/, ""));
}
const covered = (file: string, sources: string[]) =>
  sources.some((s) => s === "." || file === s || file.startsWith(`${s}/`));

interface Image {
  service: string;
  dockerfile: string;
  sources: string[];
  entries: string[];
}

/** Lo que la imagen ejecuta: SERVICE_ENTRY (Compose o Dockerfile), lo que lanza su build y la página de una SPA. */
function entriesOf(service: string, def: { environment?: Record<string, unknown> }, dockerfile: string): string[] {
  const live = instruccionesDockerfile(dockerfile);
  const declared = String(def.environment?.SERVICE_ENTRY ?? "").replace(/^\$\{\w+:-(.+)\}$/, "$1");
  const inImage = live
    .filter((i) => /^(ENV|RUN)\s/i.test(i))
    .flatMap((i) => [...i.matchAll(/(?:SERVICE_ENTRY=|tsx\s+)(?:\/app\/)?(apps\/[\w./-]+\.ts)/g)].map((m) => m[1]));
  const html = `apps/${service}/index.html`;
  const page = existsSync(join(ROOT, html)) ? /<script[^>]*\ssrc="\/([^"]+)"/.exec(read(html)) : null;
  return [...new Set([declared, ...inImage, page ? `apps/${service}/${page[1]}` : ""])].filter(Boolean);
}

const compose = parse(read("infrastructure/docker-compose.yml"), { merge: true });
const images: Image[] = Object.entries<any>(compose.services)
  .filter(([, def]) => def.build?.dockerfile)
  .map(([service, def]) => {
    const dockerfile = read(def.build.dockerfile);
    return { service, dockerfile, sources: copiedSources(dockerfile), entries: entriesOf(service, def, dockerfile) };
  });
const analysed = images.filter((i) => i.entries.length > 0);
const STREAMER = images.find((i) => i.service === "streamer")!;

describe("#94 · cada imagen lleva todos los ficheros que carga", () => {
  it.each(analysed)("$service", async ({ entries, sources }) => {
    const files = await loadedFiles(entries);
    expect(files.length).toBeGreaterThan(entries.length);
    expect(
      files.filter((f) => !covered(f, sources)),
      "ficheros que se cargan y ningún COPY trae: la imagen moriría con ERR_MODULE_NOT_FOUND",
    ).toEqual([]);
  });

  it("COBERTURA: todo servicio con `build:` se analiza, o su imagen no copia código del monorepo", () => {
    const blind = images.filter((i) => i.entries.length === 0);
    expect(blind.filter((i) => i.sources.some((s) => /^(\.|apps|packages)(\/|$)/.test(s)))).toEqual([]);
    expect(analysed.map((i) => i.service)).toEqual(
      expect.arrayContaining(["web", "api", "arena-engine", "tournament-worker", "bot-build-worker", "streamer"]),
    );
  });

  it("POR_FICHERO: copiar un fichero de un paquete no da por copiado el resto (el caso de #94)", async () => {
    expect(await loadedFiles(STREAMER.entries)).toContain("packages/game-rules/safe-lookup.ts");
    expect(covered("packages/game-rules/safe-lookup.ts", STREAMER.sources)).toBe(true);
    expect(covered("packages/game-rules/constants.ts", STREAMER.sources)).toBe(false);
  });

  it("GRAFO: sigue imports transitivos, dinámicos y reexportados; no los de sólo tipo ni los comentados", async () => {
    const root = mkdtempSync(join(tmpdir(), "s9-grafo-"));
    try {
      const files: Record<string, string> = {
        "a/main.ts": [
          `import { b } from "../p/b.js";`,
          `import type { T } from "../p/tipo.js";`,
          `// import "../p/no.js";`,
          `export const x: T = b;`,
          `void import("../p/dinamico.js");`,
        ].join("\n"),
        "p/b.ts": `export { b } from "./c.js";\n`,
        "p/c.ts": `export const b = 1;\n`,
        "p/tipo.ts": `export type T = number;\n`,
        "p/no.ts": `export {};\n`,
        "p/dinamico.ts": `export {};\n`,
      };
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, f)), { recursive: true });
        writeFileSync(join(root, f), text);
      }
      expect((await loadedFiles(["a/main.ts"], root)).sort()).toEqual([
        "a/main.ts",
        "p/b.ts",
        "p/c.ts",
        "p/dinamico.ts",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** Guion que el entrypoint de datos EJECUTA en el build del streamer, sin los textos que imprime. */
const LIVE_TEST = /^RUN\s+ARENA_DATA_DIRS=\/data\/replays\s+\/data-dir-entrypoint\.sh\s+sh\s+-euc\s+'([^']*)'/i;
function runsItsLiveTest(dockerfile: string): boolean {
  const script = instruccionesDockerfile(dockerfile)
    .map((i) => LIVE_TEST.exec(i)?.[1] ?? "")
    .join("\n")
    .replace(/\becho\s+"[^"]*"/g, "");
  return [
    /test "\$\(id -un\)" = streamer/,
    /mkdir -p \/data\/replays\/video/,
    /stat -c %u:%g \/data\/replays\/video/,
    /tsx \/app\/apps\/streamer\/src\/main\.ts/,
    /ERR_MODULE_NOT_FOUND/,
  ].every((step) => step.test(script));
}

describe("#94 · la prueba viva de la imagen del streamer se ejecuta", () => {
  it("el Dockerfile real la ejecuta", () => {
    expect(runsItsLiveTest(STREAMER.dockerfile)).toBe(true);
  });

  it("imprimirla con `echo`, fuera o dentro del entrypoint, no cuenta", () => {
    const block = /RUN (ARENA_DATA_DIRS=\/data\/replays \/data-dir-entrypoint\.sh sh -euc) '([^']*)'/;
    const [, command, script] = block.exec(STREAMER.dockerfile)!;
    const printed = STREAMER.dockerfile.replace(block, () => `RUN echo '${script}'`);
    const flat = script.replaceAll('"', "");
    const printedInside = STREAMER.dockerfile.replace(block, () => `RUN ${command} 'echo "${flat}"'`);
    for (const df of [printed, printedInside]) {
      expect(df).not.toBe(STREAMER.dockerfile);
      expect(df).toContain("ERR_MODULE_NOT_FOUND"); // las cadenas siguen ahí
      expect(runsItsLiveTest(df)).toBe(false);
    }
  });
});
