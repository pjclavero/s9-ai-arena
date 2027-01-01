/**
 * #256 · Autoprueba de render DENTRO de la imagen del streamer (la ejecuta el Dockerfile
 * en cada build de la CI): el MISMO Chromium, Xvfb, ffmpeg y supervisor que en producción,
 * sin Internet y sin ingesta (modo record). Con `--network none` falla a propósito (ver el control 3).
 *
 *  1. Control POSITIVO: una página con contenido ⇒ la puerta BROADCAST_RENDER_READY se
 *     abre, ffmpeg graba y TODOS los frames del MP4 —el primero incluido— son VISIBLES
 *     (antes de #256 el vídeo empezaba con ~2 s de blanco y, si Chromium no pintaba, era
 *     blanco entero) [XVFB_FRAME_VISIBLE, FFMPEG_FRAME_VISIBLE].
 *  2. Control NEGATIVO: una página BLANCA ⇒ la puerta NO se abre, ffmpeg no llega a
 *     arrancar, no hay MP4 y la emisión acaba en `failed` con `render_not_ready`
 *     [WHITE_FRAME_REGRESSION]. Sin este negativo, una puerta que siempre dijera «listo»
 *     pasaría por buena.
 *  3. NADA DEL NAVEGADOR EN EL VÍDEO: una página en español (como /broadcast; el Chromium de la
 *     imagen va en inglés) ⇒ durante NAVEGADOR_S segundos, todo lo que no es el texto conserva el
 *     color de la página. Sin la política administrada de la imagen, la barra de Google Translate
 *     sale arriba a la derecha 1-2 s después de pintar (medido en la CI), con o sin Internet. Sólo
 *     hace falta una interfaz de red que no sea `lo`: sin ella Chromium se cree sin conexión y no
 *     la enseña nunca, así que la prueba falla en vez de pasar en falso.
 *
 *   tsx apps/streamer/src/render-selftest.ts   (rc 0 = los tres controles correctos)
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { createLogger, DEFAULT_CONFIG, type StreamerConfig } from "./config.js";
import {
  classifyFrame,
  describeFrame,
  foreignCells,
  grabDisplayLuma,
  GRAY_FILTER,
  lumaStats,
  splitGrayFrames,
} from "./frame-check.js";
import { realSpawner } from "./main.js";
import { parseSelftestDisplay, runIsolatedCases, startDisplay } from "./selftest-display.js";
import { StreamSupervisor } from "./supervisor.js";

// Un Xvfb NUEVO por caso (selftest-display.ts): el positivo en BASE, el negativo en BASE+1 y
// el de la página en español en BASE+2.
// Compartir uno entre casos fue la causa del flaky «Missing X server or $DISPLAY» del negativo
// (Xvfb se reinicia al irse su último cliente; ver selftest-display.ts).
// HOME PROPIO y desechable: el perfil de Chromium vive en $HOME/.config/chromium. Si la
// autoprueba usara el HOME de `streamer`, su perfil (con el SingletonLock del Chromium
// que se para aquí, «buildkitsandbox») quedaría DENTRO DE LA IMAGEN y el Chromium real
// moriría siempre con «profile in use» (código 21). Lo cazó el E2E con la imagen local.
const DIR = process.env.SELFTEST_DIR ?? "/tmp/render-selftest";
process.env.HOME = join(DIR, "home");
const CHROMIUM = process.env.CHROMIUM_BIN ?? "chromium-browser";
const FFMPEG = process.env.FFMPEG_BIN ?? "ffmpeg";

/** Segundos grabados de la página en español: unas cinco veces lo que tarda en salir la barra de traducción. */
const NAVEGADOR_S = 10;
/** Luma de #10141f, y celdas (de 10×10 px) donde cae el párrafo de la página en español. */
const FONDO_LUMA = 20;
const PARRAFO = { x0: 28, y0: 38, x1: 132, y1: 75 };

const PAGES = {
  ok: `<!doctype html><html lang="es"><body style="margin:0;background:#10141f;color:#f5f5f5;font:48px sans-serif">
<h1 style="color:#ffb300;margin:24px">S9 AI Arena · autoprueba</h1><canvas id="c" width="1600" height="800"></canvas>
<script>const x=document.getElementById("c").getContext("2d");let f=0;(function d(){f++;x.fillStyle="#1a2a1a";x.fillRect(0,0,1600,800);
x.fillStyle="#d33";x.fillRect((f*7)%1500,300,100,100);x.fillStyle="#36f";x.fillRect(1500-(f*5)%1500,500,100,100);requestAnimationFrame(d)})()</script></body></html>`,
  es: `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>S9 AI Arena</title></head>
<body style="margin:0;background:#10141f;color:#f5f5f5;font:36px sans-serif;overflow:hidden">
<p style="position:absolute;left:300px;top:400px;width:1000px;margin:0">La batalla empieza en breve. Los equipos se preparan
para salir al campo y cada robot busca la mejor posición antes del primer disparo. Gana quien consiga más puntos cuando se
acabe el tiempo.</p></body></html>`,
  white: `<!doctype html><html><body style="margin:0;background:#fff"></body></html>`,
};

function log(msg: string) {
  console.log(`render-selftest: ${msg}`);
}

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
  return cond();
}

/** Frames del MP4 (4 por segundo) en gris a la resolución de análisis; vacío si no se puede decodificar. */
function mp4Frames(file: string): Uint8Array[] {
  const filter = `fps=4,${GRAY_FILTER}`;
  const args = ["-nostdin", "-loglevel", "error", "-i", file, "-vf", filter, "-f", "rawvideo", "pipe:1"];
  try {
    return splitGrayFrames(execFileSync(FFMPEG, args, { maxBuffer: 64 * 1024 * 1024 }));
  } catch (e) {
    return splitGrayFrames((e as { stdout?: Buffer }).stdout ?? Buffer.alloc(0));
  }
}

async function run(kind: keyof typeof PAGES, DISPLAY: string): Promise<boolean> {
  // Chromium toma el display del ENTORNO (buildChromiumArgs no lo pasa): en producción el
  // entrypoint arranca el Xvfb en $DISPLAY; aquí el Xvfb del caso va en DISPLAY y el entorno
  // heredado por los hijos tiene que apuntar a él (la CI lo cazó: la imagen trae DISPLAY=:99).
  process.env.DISPLAY = DISPLAY;
  const rec = join(DIR, `rec-${kind}`);
  rmSync(rec, { recursive: true, force: true });
  mkdirSync(rec, { recursive: true });
  const page = join(DIR, `${kind}.html`);
  writeFileSync(page, PAGES[kind]);
  const config: StreamerConfig = {
    ...DEFAULT_CONFIG,
    mode: "record",
    recordDir: rec,
    display: DISPLAY,
    maxRetries: kind === "white" ? 0 : 2,
    retryDelayMs: 500,
  };
  const sup = new StreamSupervisor({
    config,
    spawner: realSpawner,
    // Avisos y errores del supervisor a la salida del build (diagnóstico si falla).
    logger: createLogger(null, (l) => {
      if (/"level":"(warn|error)"/.test(l)) console.log(`render-selftest: [${kind}] ${l.slice(0, 600)}`);
    }),
    processTree: true,
    chromiumBin: CHROMIUM,
    ffmpegBin: FFMPEG,
    renderProbe: () => grabDisplayLuma(FFMPEG, DISPLAY, config.width, config.height),
    renderReadyTimeoutMs: kind === "white" ? 8_000 : 30_000,
  });
  sup.start(`file://${page}`);
  let ok: boolean;
  if (kind !== "white") {
    const name = kind === "ok" ? "positivo" : "navegador";
    const wanted = kind === "ok" ? 75 : NAVEGADOR_S * config.fps;
    const ready = await until(() => sup.render.state === "ready" || sup.state === "failed", 120_000);
    const recorded = ready && (await until(() => sup.metrics.snapshot().frames >= wanted, 60_000));
    sup.stop();
    await until(() => sup.pendingChildren === 0, 10_000);
    const mp4 = readdirSync(rec).filter((f) => f.endsWith(".mp4"));
    log(
      `${name}: render=${sup.render.state} frames_codificados=${sup.metrics.snapshot().frames} mp4=${mp4.length} lastError=${sup.lastError?.message ?? "ninguno"}`,
    );
    if (!recorded || mp4.length === 0) return false;
    const gray = mp4Frames(join(rec, mp4[0]));
    const frames = gray.map(lumaStats);
    if (kind === "ok") frames.forEach((s, i) => log(describeFrame(`positivo-mp4[${i}]`, s)));
    const bad = frames.filter((s) => classifyFrame(s) !== "visible").length;
    log(`${name}: ${frames.length} frames analizados, ${bad} blancos/uniformes`);
    ok = frames.length >= 4 && bad === 0;
    if (kind === "es") {
      const cells = gray.map((g) => foreignCells(g, FONDO_LUMA, PARRAFO));
      const first = cells.findIndex((n) => n > 0);
      log(
        first < 0
          ? "navegador: nada ajeno a la página en todo el vídeo"
          : `navegador: ALGO AJENO A LA PÁGINA desde el segundo ${first / 4}, hasta ${Math.max(...cells)} celdas ` +
              "(¿la barra de traducción? ver chromium-policy.json)",
      );
      const online = Object.values(networkInterfaces()).some((l) => l?.some((i) => !i.internal));
      if (!online) log("navegador: sin interfaz de red la barra de traducción no sale nunca y esta prueba no vale");
      // Un vídeo corto no demuestra nada: la barra tarda en salir.
      ok = ok && first < 0 && online && frames.length >= NAVEGADOR_S * 4 - 2;
    }
    log(`${name} ⇒ ${ok ? "OK" : "FALLO"}`);
  } else {
    await until(() => sup.state === "failed", 60_000);
    const mp4 = readdirSync(rec).filter((f) => f.endsWith(".mp4"));
    log(
      `negativo: estado=${sup.state} render=${sup.render.state} mp4=${mp4.length} lastError=${sup.lastError?.message ?? "ninguno"}`,
    );
    ok = sup.state === "failed" && mp4.length === 0 && (sup.lastError?.message ?? "").startsWith("render_not_ready");
    sup.stop();
    await until(() => sup.pendingChildren === 0, 10_000);
    log(`negativo ⇒ ${ok ? "OK" : "FALLO"}`);
  }
  return ok;
}

// Sin top-level await: en la imagen no hay package.json con "type": "module" y tsx
// transforma este fichero a CommonJS (lo cazó la CI).
async function selftest(): Promise<number> {
  mkdirSync(join(DIR, "home"), { recursive: true });
  let rc = 1;
  try {
    const base = parseSelftestDisplay(process.env.SELFTEST_DISPLAY);
    const displayOf = (i: number) => `:${base + i}`;
    const [positive, negative, browser] = await runIsolatedCases(
      [
        { name: "ok", display: displayOf(0) },
        { name: "white", display: displayOf(1) },
        { name: "es", display: displayOf(2) },
      ],
      (display) => startDisplay(display),
      (name, display) => run(name as keyof typeof PAGES, display),
    );
    const word = (ok: boolean) => (ok ? "OK" : "FALLO");
    log(`RESULTADO positivo=${word(positive)} negativo=${word(negative)} navegador=${word(browser)}`);
    rc = positive && negative && browser ? 0 : 1;
  } catch (e) {
    log(`error: ${(e as Error).message}`);
  } finally {
    rmSync(DIR, { recursive: true, force: true });
  }
  return rc;
}

void selftest().then((rc) => process.exit(rc));
