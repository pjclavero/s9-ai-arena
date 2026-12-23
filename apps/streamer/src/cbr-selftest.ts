/**
 * STREAMER · CBR real DENTRO de la imagen (#372). La CI lo ejecuta en la imagen recién construida
 * (Alpine, ffmpeg 6.1.1, el de producción) y con los límites del compose (3 CPU, 4 GB).
 * `cbr.test.ts` corre con el ffmpeg del runner, que es otra versión.
 *
 * Todo sale de `buildFfmpegArgs`, a 1080p30 y 6800 kbit/s, con captura x11grab REAL en tiempo real de
 * Xvfb + Chromium: una página con movimiento a pantalla completa que a mitad se queda quieta, como al
 * pasar de la batalla a la pantalla final. Sólo se añade `-t`, y el fd 3 es un fichero en vez del relé.
 *
 *  1. cbr    · rtmps: cada segundo quieto a 6800 ±3 %, el tramo en movimiento a 6800 de media ±5 % y
 *              ningún segundo por debajo del 90 %; 30 fps, ≤ 2 % de fotogramas perdidos o
 *              repetidos, en tiempo real y con la memoria acotada. En el cambio de escena la tasa
 *              baja un par de segundos: el déficit acumulado no puede pasar del búfer (2 s).
 *  2. capped · CONTROL: la misma página, con el mismo cambio, sin relleno. En movimiento tiene que pedir
 *              mucha tasa y quieta caer muy por debajo. Si no, la escena no se mueve o no se para, y el
 *              caso 1 no demuestra nada (con relleno, todo da 6800).
 *  3. record · MP4: sigue con techo (quieta ⇒ muy por debajo) y se decodifica entero sin errores.
 *  En los tres, Chromium tiene que seguir vivo al acabar.
 *
 *   tsx apps/streamer/src/cbr-selftest.ts   (rc 0 = los tres correctos)
 *
 * No cubre NVENC (exige GPU; sus argumentos los fija `cbr.test.ts`) ni la ingesta real de YouTube.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG, type StreamerConfig } from "./config.js";
import { buildChromiumArgs, buildFfmpegArgs, MEDIA_FD } from "./ffmpeg.js";
import { classifyFrame, grabDisplayLuma } from "./frame-check.js";
import { ProgressParser } from "./metrics.js";
import { startDisplay } from "./selftest-display.js";

const DIR = process.env.SELFTEST_DIR ?? "/tmp/cbr-selftest";
const CHROMIUM = process.env.CHROMIUM_BIN ?? "chromium-browser";
const FFMPEG = process.env.FFMPEG_BIN ?? "ffmpeg";
const FFPROBE = process.env.FFPROBE_BIN ?? "ffprobe";

const KBPS = 6800;
const MOVING_S = 20;
const STILL_S = 20;
/** Segundos que se descartan alrededor del arranque y del cambio de escena. */
const EDGE_S = 3;
const MAX_RSS_MIB = 600;
/** Fotogramas perdidos + repetidos admitidos (por encima, no aguanta el tiempo real). */
const MAX_IRREGULAR = 0.02;

// Se mueve durante `__MOVING_MS__` desde que carga y después queda quieta (0 = quieta desde el principio).
const PAGE = `<!doctype html><html lang="es"><body style="margin:0;background:#10141f;overflow:hidden">
<canvas id="c" width="1920" height="1080"></canvas><script>
const x=document.getElementById("c").getContext("2d");let f=0;const t0=Date.now();const LEN=__MOVING_MS__;
function still(){x.fillStyle="#10141f";x.fillRect(0,0,1920,1080);x.fillStyle="#ffb300";x.fillRect(760,480,400,120)}
(function d(){if(Date.now()-t0>LEN){still();return}f++;
for(let j=0;j<18;j++)for(let i=0;i<32;i++){x.fillStyle="hsl("+((i*37+j*91+f*11)%360)+",70%,"+(25+(i*j+f)%45)+"%)";x.fillRect(i*60,j*60,60,60)}
for(let k=0;k<60;k++){x.fillStyle=k%2?"#d33":"#36f";x.fillRect((k*173+f*(5+k%9))%1900,(k*97+f*(3+k%7))%1060,24,24)}
requestAnimationFrame(d)})()</script></body></html>`;

const log = (m: string) => console.log(`cbr-selftest: ${m}`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const fmt = (v: number[]) => v.map((n) => Math.round(n)).join(" ");
const mean = (v: number[]) => v.reduce((s, n) => s + n, 0) / v.length;

function stopChild(p: ChildProcess): Promise<void> {
  if (p.exitCode !== null || p.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => p.kill("SIGKILL"), 5_000);
    p.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    p.kill("SIGTERM");
  });
}

/** kbit/s de VÍDEO de cada segundo del fichero. */
function videoKbps(file: string): number[] {
  const out = execFileSync(
    FFPROBE,
    ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time,size", "-of", "csv=p=0", file],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const bits: number[] = [];
  for (const line of out.trim().split("\n")) {
    const [t, size] = line.split(",");
    const s = Math.floor(Number(t));
    bits[s] = (bits[s] ?? 0) + Number(size) * 8;
  }
  return Array.from(bits, (b) => (b ?? 0) / 1000);
}

interface Sample {
  file: string;
  kbps: number[];
  frames: number;
  dropped: number;
  repeated: number;
  cpuS: number;
  wallS: number;
  rssMiB: number;
}

/** Graba `seconds` con el argv del streamer; `movingMs` = cuánto dura el movimiento de la página. */
async function capture(
  name: string,
  over: Partial<StreamerConfig>,
  display: string,
  movingMs: number,
  seconds: number,
): Promise<Sample> {
  const dir = join(DIR, name);
  mkdirSync(join(dir, "home"), { recursive: true });
  const page = join(dir, "page.html");
  writeFileSync(page, PAGE.replace("__MOVING_MS__", String(movingMs)));
  const cfg: StreamerConfig = { ...DEFAULT_CONFIG, videoBitrateKbps: KBPS, recordDir: dir, display, ...over };
  const env = { ...process.env, DISPLAY: display, HOME: join(dir, "home") };
  const x = await startDisplay(display);
  const chromium = spawn(CHROMIUM, buildChromiumArgs(cfg, `file://${page}`), { env, stdio: "ignore" });
  try {
    const end = Date.now() + 30_000;
    while (classifyFrame(await grabDisplayLuma(FFMPEG, display, cfg.width, cfg.height)) !== "visible") {
      if (Date.now() > end) throw new Error(`${name}: Chromium no pintó la página en 30 s`);
      await sleep(200);
    }
    const plan = buildFfmpegArgs(cfg);
    const args = [...plan.args];
    args.splice(args.length - 1, 0, "-t", String(seconds));
    // `-benchmark` es una opción global: sólo añade al final la CPU y el pico de memoria del proceso.
    args.splice(args.indexOf("error"), 1, "info", "-benchmark");
    const file = plan.recordFile ?? join(dir, "out.flv");
    const fd = plan.recordFile ? null : openSync(file, "w");
    const progress = new ProgressParser();
    let err = "";
    let repeated = 0;
    const t0 = Date.now();
    const rc = await new Promise<number | null>((resolve, reject) => {
      const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe"];
      if (fd !== null) stdio[MEDIA_FD] = fd;
      const p = spawn(FFMPEG, args, { env, stdio });
      const t = setTimeout(() => p.kill("SIGKILL"), (seconds + 30) * 1000);
      p.stdout!.on("data", (b: Buffer) => {
        progress.push(b);
        for (const d of b.toString().matchAll(/dup_frames=(\d+)\n/g)) repeated = Number(d[1]);
      });
      p.stderr!.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-20_000)));
      p.once("error", reject);
      p.once("close", (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
    const wallS = (Date.now() - t0) / 1000;
    if (fd !== null) closeSync(fd);
    if (rc !== 0) throw new Error(`${name}: ffmpeg terminó con código ${rc}: ${err.slice(-800)}`);
    const b = /bench: utime=([\d.]+)s stime=([\d.]+)s/.exec(err);
    const m = /maxrss=(\d+)\s*Ki?B/i.exec(err);
    if (!b || !m) throw new Error(`${name}: ffmpeg no informó de CPU y memoria: ${err.slice(-400)}`);
    // Muerto Chromium, Xvfb se queda con la última imagen y la medida no valdría.
    if (chromium.exitCode !== null || chromium.signalCode !== null)
      throw new Error(`${name}: Chromium terminó durante la captura`);
    const st = progress.snapshot();
    return {
      file,
      kbps: videoKbps(file),
      frames: st.frames,
      dropped: st.droppedFrames,
      repeated,
      cpuS: Number(b[1]) + Number(b[2]),
      wallS,
      rssMiB: Number(m[1]) / 1024,
    };
  } finally {
    await stopChild(chromium);
    await x.stop();
  }
}

const failures: string[] = [];
function check(ok: boolean, what: string): void {
  log(`${ok ? "OK   " : "FALLO"} ${what}`);
  if (!ok) failures.push(what);
}

function checkFrames(name: string, s: Sample, seconds: number): void {
  check(Math.abs(s.frames - seconds * 30) <= 3, `${name} · 30 fps: ${s.frames} fotogramas en ${seconds} s`);
}

function report(name: string, s: Sample): void {
  log(`${name}: kbit/s por segundo = ${fmt(s.kbps)}`);
  log(
    `${name}: ${s.frames} fotogramas, ${s.dropped} perdidos, ${s.repeated} repetidos, ${s.wallS.toFixed(1)} s reales, ` +
      `ffmpeg ${(s.cpuS / s.wallS).toFixed(2)} CPU de media y ${Math.round(s.rssMiB)} MiB de pico`,
  );
}

async function selftest(): Promise<void> {
  log(execFileSync(FFMPEG, ["-version"], { encoding: "utf8" }).split("\n")[0]);

  const total = MOVING_S + STILL_S;
  const cbr = await capture("cbr", {}, ":91", MOVING_S * 1000, total);
  report("cbr", cbr);
  const moving = cbr.kbps.slice(EDGE_S, MOVING_S - EDGE_S);
  const still = cbr.kbps.slice(MOVING_S + EDGE_S, total - 1);
  check(
    still.length >= 10 && still.every((k) => Math.abs(k - KBPS) <= KBPS * 0.03),
    `cbr · quieta: cada segundo a ${KBPS} ±3 % (${fmt(still)})`,
  );
  check(
    moving.length >= 10 && Math.abs(mean(moving) - KBPS) <= KBPS * 0.05 && moving.every((k) => k >= KBPS * 0.9),
    `cbr · en movimiento: media ${Math.round(mean(moving))} (±5 %) y ningún segundo bajo el 90 % (${fmt(moving)})`,
  );
  const deficit = cbr.kbps
    .slice(MOVING_S - EDGE_S, MOVING_S + EDGE_S)
    .reduce((sum, k) => sum + Math.max(0, KBPS - k), 0);
  check(
    deficit <= 2 * KBPS,
    `cbr · cambio de escena: déficit de ${Math.round(deficit)} kbit, dentro del búfer (${2 * KBPS})`,
  );
  checkFrames("cbr", cbr, total);
  check(
    cbr.dropped + cbr.repeated <= cbr.frames * MAX_IRREGULAR,
    `cbr · perdidos (${cbr.dropped}) + repetidos (${cbr.repeated}) ≤ ${MAX_IRREGULAR * 100} %`,
  );
  check(cbr.wallS <= total + 5, `cbr · codifica en tiempo real (${cbr.wallS.toFixed(1)} s para ${total} s)`);
  check(cbr.rssMiB <= MAX_RSS_MIB, `cbr · memoria de ffmpeg ≤ ${MAX_RSS_MIB} MiB (${Math.round(cbr.rssMiB)})`);

  const capped = await capture("capped", { rateControl: "capped" }, ":92", 10_000, 20);
  report("capped", capped);
  const cappedMoving = capped.kbps.slice(EDGE_S, 10 - EDGE_S);
  const cappedStill = capped.kbps.slice(10 + EDGE_S, 19);
  check(
    cappedMoving.length >= 4 && cappedMoving.every((k) => k > KBPS * 0.5),
    `control capped · en movimiento: la escena pide más de la mitad de la tasa (${fmt(cappedMoving)})`,
  );
  check(
    cappedStill.length >= 6 && cappedStill.every((k) => k < KBPS * 0.2),
    `control capped · quieta: muy por debajo de la tasa (${fmt(cappedStill)})`,
  );
  checkFrames("capped", capped, 20);

  const record = await capture("record", { mode: "record" }, ":93", 0, 12);
  report("record", record);
  const recordStill = record.kbps.slice(EDGE_S, 11);
  check(
    recordStill.length >= 6 && recordStill.every((k) => k < KBPS * 0.2),
    `record · sin relleno: quieta muy por debajo de la tasa (${fmt(recordStill)})`,
  );
  checkFrames("record", record, 12);
  const decode = spawnSync(FFMPEG, ["-v", "error", "-i", record.file, "-f", "null", "-"], {
    encoding: "utf8",
    timeout: 60_000,
  });
  check(
    decode.status === 0 && decode.stderr.trim() === "",
    `record · el MP4 (vídeo y audio) se decodifica entero sin errores ${decode.stderr.trim().slice(0, 300)}`,
  );
}

// Sin top-level await: tsx transforma este fichero a CommonJS dentro de la imagen.
selftest()
  .catch((e: Error) => {
    failures.push(e.message);
    log(`error: ${e.message}`);
  })
  .finally(() => rmSync(DIR, { recursive: true, force: true }))
  .then(() => {
    log(failures.length === 0 ? "RESULTADO OK" : `RESULTADO FALLO (${failures.length})`);
    process.exit(failures.length === 0 ? 0 : 1);
  });
