/**
 * STREAMER · CBR real con x264 (2026-12-07). YouTube avisó de 366 kbit/s con 4500 configurados:
 * `-maxrate` era sólo un techo y x264 gastaba lo que pedía la escena (pantalla final casi quieta).
 *
 *  - CBR_ARGS_*: qué argumentos salen en cada combinación (rtmps/record, x264/nvenc, cbr/capped) y
 *    que el bitrate sigue siendo el elegido por sesión (nada fijo a 6800).
 *  - CBR_REAL_*: con el ffmpeg REAL y los MISMOS argumentos de `buildFfmpegArgs` (sólo se cambia la
 *    captura x11grab por una escena sintética estática y el fd 3 por un fichero FLV), el vídeo sale a
 *    la tasa configurada en CADA segundo. El control `capped` debe salir muy por debajo: es lo que
 *    hace que esta prueba pueda ponerse en rojo.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, effectiveRateControl, loadConfig, rateControlWarning, type StreamerConfig } from "./config.js";
import { buildFfmpegArgs } from "./ffmpeg.js";
import { parseStartRequest } from "./session.js";

const cfg = (over: Partial<StreamerConfig> = {}): StreamerConfig => ({ ...DEFAULT_CONFIG, ...over });
const val = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

describe("CBR · argumentos de ffmpeg", () => {
  it("CBR_ARGS_DEFECTO: rtmps + x264 ⇒ -minrate = -maxrate = -b:v, -bufsize 2×, nal-hrd=cbr y salida FLV", () => {
    const a = buildFfmpegArgs(cfg({ videoBitrateKbps: 4500 })).args;
    expect(val(a, "-b:v")).toBe("4500k");
    expect(val(a, "-minrate")).toBe("4500k");
    expect(val(a, "-maxrate")).toBe("4500k");
    expect(val(a, "-bufsize")).toBe("9000k");
    expect(val(a, "-x264-params")).toBe("nal-hrd=cbr");
    expect(a.slice(-3)).toEqual(["-f", "flv", "pipe:3"]);
  });

  it("CBR_ARGS_BITRATE_DE_SESION: el bitrate de Administración → Streaming manda (6800 no está fijado en el código)", () => {
    const r = parseStartRequest({ mode: "rtmps", preset: "1080p", fps: 30, videoBitrateKbps: 6800 }, cfg(), {
      nvenc: false,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const a = buildFfmpegArgs(r.plan.config).args;
    expect([val(a, "-b:v"), val(a, "-minrate"), val(a, "-maxrate"), val(a, "-bufsize")]).toEqual([
      "6800k",
      "6800k",
      "6800k",
      "13600k",
    ]);
    expect(val(a, "-x264-params")).toBe("nal-hrd=cbr");
  });

  it("CBR_ARGS_RECORD: el modo record (MP4) sigue con techo: sin -minrate ni nal-hrd", () => {
    const a = buildFfmpegArgs(cfg({ mode: "record", recordDir: "/tmp" })).args;
    expect(a).not.toContain("-minrate");
    expect(a).not.toContain("-x264-params");
    expect(val(a, "-maxrate")).toBe(`${DEFAULT_CONFIG.videoBitrateKbps}k`);
    expect(a[a.length - 2]).toBe("mp4");
  });

  it("CBR_ARGS_NVENC: nvenc conserva su propio `-rc cbr` y no recibe parámetros de x264", () => {
    const a = buildFfmpegArgs(cfg({ encoder: "nvenc" })).args;
    expect(a).not.toContain("-x264-params");
    expect(a).not.toContain("-minrate");
    expect(val(a, "-rc")).toBe("cbr");
  });

  it("CBR_ARGS_CAPPED: STREAM_RATE_CONTROL=capped devuelve exactamente los argumentos anteriores", () => {
    const a = buildFfmpegArgs(cfg({ rateControl: "capped" })).args;
    expect(a).not.toContain("-minrate");
    expect(a).not.toContain("-x264-params");
    const cbr = buildFfmpegArgs(cfg()).args;
    const sinCbr = cbr.filter(
      (_, i) => !["-minrate", "-x264-params"].includes(cbr[i]) && !["-minrate", "-x264-params"].includes(cbr[i - 1]),
    );
    expect(a).toEqual(sinCbr);
  });

  it("CBR_CONFIG_ENV: por defecto cbr; sólo el literal `capped` lo desactiva", () => {
    expect(loadConfig({}).rateControl).toBe("cbr");
    expect(loadConfig({ STREAM_RATE_CONTROL: "cbr" }).rateControl).toBe("cbr");
    expect(loadConfig({ STREAM_RATE_CONTROL: "capped" }).rateControl).toBe("capped");
    expect(loadConfig({ STREAM_RATE_CONTROL: "CAPPED" }).rateControl).toBe("cbr");
    expect(loadConfig({ STREAM_RATE_CONTROL: "vbr" }).rateControl).toBe("cbr");
  });

  it("CBR_CONFIG_AVISO: un valor no reconocido (que deja cbr activo) avisa; vacío, cbr y capped no", () => {
    for (const v of [undefined, "", "cbr", "capped"]) expect(rateControlWarning({ STREAM_RATE_CONTROL: v })).toBeNull();
    for (const v of ["caped", "CAPPED", "capped ", "vbr"]) {
      expect(rateControlWarning({ STREAM_RATE_CONTROL: v })).toMatch(/no reconocido: se usa cbr/);
      expect(loadConfig({ STREAM_RATE_CONTROL: v }).rateControl).toBe("cbr");
    }
  });

  it("CBR_EFECTIVO: /status y ffmpeg comparten regla; record y nvenc ⇒ null (no se aplica CBR de x264)", () => {
    expect(effectiveRateControl(cfg())).toBe("cbr");
    expect(effectiveRateControl(cfg({ rateControl: "capped" }))).toBe("capped");
    expect(effectiveRateControl(cfg({ mode: "record" }))).toBeNull();
    expect(effectiveRateControl(cfg({ encoder: "nvenc" }))).toBeNull();
    // coherencia con los argumentos: hay nal-hrd sólo cuando el efectivo es cbr
    for (const c of [
      cfg(),
      cfg({ rateControl: "capped" }),
      cfg({ mode: "record", recordDir: "/tmp" }),
      cfg({ encoder: "nvenc" }),
    ]) {
      expect(buildFfmpegArgs(c).args.includes("-x264-params")).toBe(effectiveRateControl(c) === "cbr");
    }
  });
});

// ── ffmpeg REAL ──────────────────────────────────────────────────────────────
const hasFfmpeg =
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0;
const mustRunFfmpeg = process.env.CI === "true";
const SECONDS = 6;

/** Los argumentos REALES del streamer, con la captura y la salida sustituidas (nada más). */
function realArgs(c: StreamerConfig, out: string): string[] {
  const a = [...buildFfmpegArgs(c).args];
  const x = a.indexOf("x11grab");
  const i = a.indexOf("-i", x);
  expect(x).toBeGreaterThan(0);
  expect(i).toBeGreaterThan(x);
  // `-f x11grab -draw_mouse 0 -framerate 30 -video_size WxH -i :99` ⇒ escena estática del mismo tamaño
  // (fondo oscuro de la arena y un rótulo fijo, como la pantalla final de la batalla).
  const scene = `color=c=0x10141f:s=${c.width}x${c.height}:r=${c.fps},drawbox=x=760:y=480:w=400:h=120:color=0xffb300@1:t=fill`;
  a.splice(x - 1, i - x + 3, "-f", "lavfi", "-i", scene);
  a.splice(a.indexOf("-progress"), 2);
  expect(a.slice(-1)).toEqual([`pipe:3`]);
  // `-t` como opción de SALIDA (justo antes del fichero): las dos entradas lavfi son infinitas.
  a.splice(a.length - 1, 1, "-t", String(SECONDS), out);
  return ["-y", ...a];
}

/** kbit/s de VÍDEO de cada segundo completo (se descarta el primero: arranque del codificador). */
function videoKbpsPerSecond(file: string): number[] {
  const p = spawnSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time,size", "-of", "csv=p=0", file],
    { encoding: "utf8" },
  );
  expect(p.status, p.stderr).toBe(0);
  const bits = new Map<number, number>();
  for (const line of p.stdout.trim().split("\n")) {
    const [t, size] = line.split(",");
    const s = Math.floor(Number(t));
    bits.set(s, (bits.get(s) ?? 0) + Number(size) * 8);
  }
  return Array.from({ length: SECONDS - 2 }, (_, k) => (bits.get(k + 1) ?? 0) / 1000);
}

function encode(c: StreamerConfig): number[] {
  const out = join(mkdtempSync(join(tmpdir(), "cbr-")), "o.flv");
  const r = spawnSync("ffmpeg", realArgs(c, out), { encoding: "utf8", timeout: 120_000 });
  expect(r.status, r.stderr).toBe(0);
  return videoKbpsPerSecond(out);
}

describe.skipIf(!hasFfmpeg && !mustRunFfmpeg)("CBR · ffmpeg REAL con los argumentos del streamer", () => {
  it("CBR_REAL_ESTATICA: escena quieta a 6800k ⇒ cada segundo a 6800 ±3 %; con `capped` muy por debajo", () => {
    expect(hasFfmpeg).toBe(true);
    const target = 6800;
    const cbr = encode(cfg({ videoBitrateKbps: target }));
    for (const kbps of cbr) {
      expect(kbps, `CBR por segundo: ${cbr.join(", ")}`).toBeGreaterThanOrEqual(target * 0.97);
      expect(kbps, `CBR por segundo: ${cbr.join(", ")}`).toBeLessThanOrEqual(target * 1.03);
    }
    // Control: lo que ocurría antes. Si esto deja de salir bajo, la prueba no demuestra el relleno.
    const capped = encode(cfg({ videoBitrateKbps: target, rateControl: "capped" }));
    const mean = capped.reduce((s, v) => s + v, 0) / capped.length;
    expect(mean, `capped por segundo: ${capped.join(", ")}`).toBeLessThan(target * 0.2);
  }, 240_000);
});
