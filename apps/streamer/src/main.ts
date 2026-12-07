/**
 * T11.2 · Entrypoint real del contenedor streamer (SERVICE_ENTRY del Compose).
 *
 * Arranca el Xvfb (el entrypoint.sh ya lo deja corriendo y exporta DISPLAY),
 * levanta la API interna de control y, si STREAM_AUTOSTART=1, arranca la
 * emisión directamente sobre BROADCAST_URL.
 *
 * EQ5b · La cadena real (Chromium + Xvfb + FFmpeg + relé RTMP contra una
 * ingesta RTMPS local) se verifica con la imagen construida: ver
 * docs/operations/streaming.md § «Cómo se verificó».
 */
import { execFile, spawn } from "node:child_process";
import { grabDisplayLuma } from "./frame-check.js";
import { existsSync, readFileSync } from "node:fs";
import { createLogger, loadConfig, loadStreamKey, SecretRegistry } from "./config.js";
import { StreamSupervisor, type Spawner } from "./supervisor.js";
import { createControlServer } from "./control.js";
import type { Capabilities } from "./session.js";
import { XvfbDisplay } from "./xvfb.js";
import { checkWritableDataDir, requireWritableDataDir } from "../../../packages/data-dir/index.js";
import { createTapFromEnv } from "./tap.js";

/** Lee un fichero de secreto en el momento (no se cachea: rotar no exige reiniciar). */
function readSecretFile(path: string | undefined): string | null {
  if (!path) return null;
  try {
    const v = readFileSync(path, "utf8").trim();
    return v || null;
  } catch {
    return null;
  }
}

/**
 * EQ5b §6 · NVENC sólo si el RUNTIME lo confirma: no basta con que el binario
 * liste el encoder (Alpine 3.20 ni lo trae); se codifica de verdad un frame.
 */
function probeNvenc(ffmpegBin: string, caps: Capabilities): void {
  // Sin dispositivo NVIDIA en el contenedor no hay NVENC posible: ni se intenta.
  if (!existsSync("/dev/nvidiactl")) {
    caps.nvenc = false;
    return;
  }
  execFile(
    ffmpegBin,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "nullsrc=s=256x256",
      "-frames:v",
      "1",
      "-c:v",
      "h264_nvenc",
      "-f",
      "null",
      "-",
    ],
    { timeout: 15_000 },
    (err) => {
      caps.nvenc = !err;
    },
  );
}

/**
 * STREAMER §12/§20 · spawner REAL. Los hijos se quedan en el grupo de procesos
 * del servicio (si el servicio muere de golpe, su grupo se los lleva) y el
 * supervisor (`processTree`) para el ÁRBOL de cada uno leyendo /proc: no quedan
 * renderers/zygote de Chromium huérfanos.
 * EQ5b §3 · ffmpeg recibe un 4.º descriptor (fd 3) por el que escribe el FLV que
 * publica el relé RTMP; Chromium no lo recibe.
 */
export const realSpawner: Spawner = (cmd, args, o) =>
  spawn(cmd, args, { stdio: o?.mediaFd ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"] });

export function main(env: NodeJS.ProcessEnv = process.env): void {
  const config = loadConfig(env);
  // EQ5b · la clave YA NO se lee al arrancar: llega sellada en cada orden de
  // arranque (web) o se lee del secreto heredado en ese momento.
  const secrets = new SecretRegistry();
  const logger = createLogger(secrets);
  // CBR · `capped` es la única vía de vuelta atrás: un valor mal escrito no debe pasar en silencio.
  const rc = env.STREAM_RATE_CONTROL;
  if (rc !== undefined && rc !== "" && rc !== "cbr" && rc !== "capped") {
    logger("warn", "STREAM_RATE_CONTROL no reconocido: se usa cbr (valores válidos: cbr | capped)", { valor: rc });
  }
  const readLegacyKey = () => {
    if (!env.STREAM_KEY_FILE) return null;
    try {
      return loadStreamKey(env, readFileSync, "record");
    } catch {
      return null;
    }
  };

  // B13 · Preflight del directorio de grabación (mismo mecanismo que B7 en
  // replay-service y tournament-worker, no uno paralelo).
  //
  // En modo `record` quien escribe es FFmpeg, no Node: si el directorio no es
  // escribible, ffmpeg muere al abrir el fichero, el supervisor reintenta hasta
  // maxRetries... y /healthz de la API de control sigue respondiendo "ok"
  // porque no toca el disco. Es EXACTAMENTE el fallo silencioso que dejó
  // `arena_replays` vacío diez días en VM108, solo que aquí el que se pierde es
  // el vídeo. Con el preflight el contenedor muere al arrancar (bucle de
  // reinicio VISIBLE) en vez de fingir que emite.
  //
  // En modo `rtmps` no se escribe nada en disco: no se comprueba nada (un
  // preflight de más ahí sería un servicio que no arranca sin motivo).
  if (config.mode === "record") requireWritableDataDir("streamer", config.recordDir);
  else {
    // #249 · en rtmps también se deja creado (sin privilegios y sin abortar): la web
    // puede pasar a «Sólo grabar» sin reiniciar el contenedor. Si no se puede, se
    // avisa ahora y /recordings y la orden de grabar lo vuelven a comprobar (fail-closed).
    const c = checkWritableDataDir(config.recordDir);
    if (!c.ok)
      logger("warn", "directorio de grabación no utilizable (sólo afecta a «Sólo grabar»)", { reason: c.reason });
  }

  // DIAG · tap pasivo de la señal de ingesta: OFF por defecto (STREAM_TAP_ENABLED=true lo enciende).
  const tap = createTapFromEnv(env, logger);
  if (tap) {
    tap.start();
    logger("warn", "DIAG: tap pasivo de ingesta ENCENDIDO (sólo diagnóstico)", {
      intervalMs: tap.config.intervalMs,
      maxFiles: tap.config.maxFiles,
      maxBytes: tap.config.maxBytes,
    });
  }

  const spawner = realSpawner;
  // OLA2-MF · Xvfb A DEMANDA (por defecto): sólo existe mientras hay emisión.
  // STREAMER_XVFB_ON_DEMAND=0 vuelve al Xvfb permanente del entrypoint.
  const display =
    env.STREAMER_XVFB_ON_DEMAND === "0"
      ? undefined
      : new XvfbDisplay({ spawner, display: config.display, width: config.width, height: config.height });
  const allowPlainRtmp = env.STREAMER_ALLOW_PLAIN_RTMP === "1";
  const supervisor = new StreamSupervisor({
    config,
    spawner,
    logger,
    secrets,
    allowPlainRtmp,
    processTree: true,
    ...(display ? { display } : {}),
    chromiumBin: env.CHROMIUM_BIN ?? "chromium-browser",
    ffmpegBin: env.FFMPEG_BIN ?? "ffmpeg",
    // #256 · puerta BROADCAST_RENDER_READY y vigilante: un frame del MISMO display que
    // captura la emisión (x11grab), clasificado por frame-check.ts.
    tap,
    renderProbe: () => grabDisplayLuma(env.FFMPEG_BIN ?? "ffmpeg", config.display, config.width, config.height),
  });

  const capabilities: Capabilities = { nvenc: null };
  probeNvenc(env.FFMPEG_BIN ?? "ffmpeg", capabilities);
  // EQ5c (P2-3) · FALLA EN CERRADO: con STREAMER_CONTROL_SECRET_FILE definido el
  // secreto es OBLIGATORIO; si no se puede leer (owner/modo equivocado, vacío),
  // el control deniega todo (401) y /healthz da 503, en vez de quedar abierto.
  // Sólo sin la variable (uso heredado/local) el control queda abierto.
  const requireControlSecret = !!env.STREAMER_CONTROL_SECRET_FILE;
  const controlSecret = requireControlSecret ? () => readSecretFile(env.STREAMER_CONTROL_SECRET_FILE) : null;
  if (!requireControlSecret) {
    logger("warn", "API de control SIN secreto compartido (STREAMER_CONTROL_SECRET_FILE): sólo para compatibilidad");
  } else if (!readSecretFile(env.STREAMER_CONTROL_SECRET_FILE)) {
    logger(
      "error",
      "STREAMER_CONTROL_SECRET_FILE definido pero ilegible o vacío: la API de control DENIEGA todo (401) hasta que se corrija",
    );
  }

  const server = createControlServer({
    supervisor,
    config,
    logger,
    capabilities,
    controlSecret,
    requireControlSecret,
    readPrivateKey: () => readSecretFile(env.STREAM_SECRETS_PRIVATE_KEY_FILE),
    readLegacyKey,
    allowPlainRtmp,
    tap,
    ffmpegBin: env.FFMPEG_BIN ?? "ffmpeg",
  });
  // OBS-4 (#353) · sin este manejador, un puerto ocupado tumbaba el proceso con una excepción no
  // capturada (traza, sin log estructurado). Ahora: línea de error accionable y salida 1, que en
  // Docker es un reinicio VISIBLE. Sólo cubre el `listen`: se retira en cuanto escucha.
  const onListenError = (e: NodeJS.ErrnoException) => {
    logger("error", "API de control: no se pudo escuchar", {
      port: config.controlPort,
      code: e.code ?? null,
      reason: e.message,
    });
    supervisor.stop();
    tap?.stop();
    process.exit(1);
  };
  server.once("error", onListenError);
  server.listen(config.controlPort, () => {
    server.off("error", onListenError);
    logger("info", "API de control escuchando", {
      port: config.controlPort,
      mode: config.mode,
      encoder: config.encoder,
    });
  });

  if (env.STREAM_AUTOSTART === "1")
    supervisor.start(undefined, undefined, config.mode === "rtmps" ? readLegacyKey() : null);

  // Parada del contenedor: para la emisión y espera (como mucho la gracia del
  // SIGKILL + 1 s) a que los hijos salgan antes de terminar el proceso.
  const shutdown = () => {
    supervisor.stop();
    tap?.stop();
    server.close();
    const deadline = Date.now() + 6000;
    const wait = () => {
      if ((supervisor.pendingChildren === 0 && !(display?.terminating ?? 0)) || Date.now() > deadline) process.exit(0);
      setTimeout(wait, 100);
    };
    wait();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// Ejecutable directo (npx tsx apps/streamer/src/main.ts), no al importarlo en tests.
if (process.argv[1] && /main\.(ts|js)$/.test(process.argv[1])) {
  main();
}
