/**
 * EQ5b · §3 bloqueante `STREAM_KEY_ARGV_VISIBLE=NO` — regresión PERMANENTE.
 *
 * El defecto (auditoría EQ5, 2026-11-02, medido contra la imagen real): la clave
 * RTMPS viajaba en el argv de FFmpeg (`rtmps://…/live2/<clave>`), así que
 * `ps`, `docker top` y `/proc/<pid>/cmdline` de CUALQUIER usuario del host la
 * enseñaban.
 *
 * Estas pruebas no miran cadenas del código: LANZAN el servicio real
 * (apps/streamer/src/main.ts, el SERVICE_ENTRY de la imagen) con binarios
 * falsos pero REALES de ffmpeg/chromium y recorren `/proc` de todo el árbol de
 * procesos buscando la clave en `cmdline` y `environ`, igual que haría un
 * atacante con `ps`. Calibración: con el diseño anterior (clave en el argv de
 * ffmpeg) la prueba de proceso se pone ROJA; con el relé RTMP en el propio
 * streamer, VERDE.
 *
 * La clave se genera aleatoria en cada ejecución, se escribe en un fichero 0600
 * y nunca se imprime (los mensajes de fallo dicen DÓNDE aparece, no cuál es).
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFfmpegArgs } from "../src/ffmpeg.js";
import { DEFAULT_CONFIG, type StreamerConfig } from "../src/config.js";
import { killTree } from "../../../packages/test-process/index.js";
import { freePort, startOrExit } from "../../../packages/test-process/start-service.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..", "..");
const TSX = join(REPO, "node_modules", ".bin", "tsx");
const MAIN = join(REPO, "apps", "streamer", "src", "main.ts");

const vivos: ChildProcessWithoutNullStreams[] = [];
const servidores: Server[] = [];
afterEach(async () => {
  await Promise.all(vivos.splice(0).map((p) => killTree(p)));
  await Promise.all(servidores.splice(0).map((s) => new Promise((r) => s.close(r))));
});

function claveAleatoria(): string {
  return `s9test-${randomBytes(12).toString("hex")}`;
}

/** Ingesta falsa: acepta TCP y guarda los bytes (no habla RTMP; aquí no hace falta). */
async function ingestaMuda(): Promise<{ port: number; bytes: () => Buffer }> {
  const trozos: Buffer[] = [];
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    s.on("data", (b: Buffer) => trozos.push(b));
    s.on("error", () => {});
  });
  servidores.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origClose = server.close.bind(server);
  server.close = ((cb?: (err?: Error) => void) => {
    for (const s of sockets) s.destroy();
    return origClose(cb);
  }) as typeof server.close;
  return { port: (server.address() as { port: number }).port, bytes: () => Buffer.concat(trozos) };
}

function binariosFalsos(): { ffmpeg: string; chromium: string } {
  const bin = mkdtempSync(join(tmpdir(), "eq5b-bin-"));
  const ffmpeg = join(bin, "ffmpeg-falso");
  // Se queda vivo como el ffmpeg real emitiendo; si le dan un fd 3 (salida FLV
  // del relé) escribe una cabecera FLV válida y nada más.
  writeFileSync(
    ffmpeg,
    [
      "#!/bin/sh",
      // #256 · lectura de 1 frame de la puerta de render: frame con contenido ⇒ la puerta
      // se abre y arranca el ffmpeg DE EMISIÓN (el que mide esta prueba), no sólo la sonda.
      'case " $* " in *" -frames:v 1 "*) head -c 20736 /dev/urandom; exit 0 ;; esac',
      "printf 'FLV\\001\\005\\000\\000\\000\\011\\000\\000\\000\\000' >&3 2>/dev/null",
      "sleep 30",
      "",
    ].join("\n"),
  );
  chmodSync(ffmpeg, 0o755);
  const chromium = join(bin, "chromium-falso");
  writeFileSync(chromium, "#!/bin/sh\nsleep 30\n");
  chmodSync(chromium, 0o755);
  return { ffmpeg, chromium };
}

/** PIDs del árbol de `root` (incluido), leyendo `/proc/<pid>/stat` (ppid = campo 4). */
function arbol(root: number): number[] {
  const padre = new Map<number, number>();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      const tras = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      padre.set(Number(d), Number(tras[1]));
    } catch {
      /* proceso que ya no existe */
    }
  }
  const out = [root];
  for (let i = 0; i < out.length; i++) {
    for (const [pid, ppid] of padre) if (ppid === out[i] && !out.includes(pid)) out.push(pid);
  }
  return out;
}

function leer(path: string): string {
  try {
    return readFileSync(path).toString("latin1");
  } catch {
    return "";
  }
}

/** Superficies de `/proc` (las que ve `ps`) de todo el árbol donde aparece la clave. */
function fugasEnProc(root: number, clave: string): string[] {
  const fugas: string[] = [];
  for (const pid of arbol(root)) {
    const cmd = leer(`/proc/${pid}/cmdline`);
    const nombre = cmd.split("\0")[0].split("/").pop() || String(pid);
    if (cmd.includes(clave)) fugas.push(`cmdline de ${nombre}`);
    if (leer(`/proc/${pid}/environ`).includes(clave)) fugas.push(`environ de ${nombre}`);
  }
  return fugas;
}

async function esperar(cond: () => boolean, ms = 15_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

/**
 * Puerto del SO y espera a la línea de escucha de ESTE hijo en SU puerto; sólo una muerte por
 * `listen EADDRINUSE` (TOCTOU del sondeo) se relanza, con tope (packages/test-process/start-service.ts).
 */
async function arrancar(env: Record<string, string>, o: { pickPort?: () => Promise<number> } = {}) {
  const r = await startOrExit(
    // OLA2-MF · binarios FALSOS de chromium/ffmpeg y sin Xvfb en la máquina: esta
    // prueba no va del display, así que usa el modo de display externo (el Xvfb a
    // demanda lo prueban xvfb-on-demand.test.ts y la autoprueba de la imagen).
    (port) => ({ STREAMER_CONTROL_PORT: String(port), STREAMER_XVFB_ON_DEMAND: "0", ...env }),
    {
      command: TSX,
      args: [MAIN],
      cwd: REPO,
      inheritEnv: true,
      untilLog: (port) => new RegExp(`"msg":"API de control escuchando","port":${port}[,}]`),
      timeoutMs: 30_000,
      ...(o.pickPort ? { pickPort: o.pickPort } : {}),
    },
  );
  const proc = r.p.child as ChildProcessWithoutNullStreams;
  vivos.push(proc);
  expect(r.code === null, `el streamer no arrancó:\n${r.p.output().slice(0, 2000)}`).toBe(true);
  return { proc, port: r.port, salida: r.p.output, intentos: r.attempts };
}

const cfg = (over: Partial<StreamerConfig> = {}): StreamerConfig => ({ ...DEFAULT_CONFIG, ...over });

describe("EQ5b §3 · la clave de emisión NO está en el argv de ffmpeg", () => {
  it("ningún argumento del plan de ffmpeg (rtmps) contiene la clave", () => {
    const clave = claveAleatoria();
    // `as never`: con el diseño anterior la clave era el 2.º parámetro; con el
    // nuevo ffmpeg ni la recibe. La prueba vale para los dos.
    const plan = buildFfmpegArgs(cfg({ mode: "rtmps" }), clave as never);
    const conClave = plan.args.filter((a) => a.includes(clave)).length;
    expect(conClave, "argumentos de ffmpeg que contienen la clave").toBe(0);
  });

  it(
    "proceso REAL: la clave no aparece en cmdline ni environ de ningún proceso del árbol",
    { timeout: 120_000 },
    async () => {
      const clave = claveAleatoria();
      const dir = mkdtempSync(join(tmpdir(), "eq5b-key-"));
      const fichero = join(dir, "stream_key");
      writeFileSync(fichero, `${clave}\n`, { mode: 0o600 });
      const ingesta = await ingestaMuda();
      const { ffmpeg, chromium } = binariosFalsos();
      const s = await arrancar({
        STREAM_MODE: "rtmps",
        STREAM_KEY_FILE: fichero,
        RTMPS_URL: `rtmp://127.0.0.1:${ingesta.port}/live2`,
        STREAMER_ALLOW_PLAIN_RTMP: "1",
        FFMPEG_BIN: ffmpeg,
        CHROMIUM_BIN: chromium,
      });
      const start = await fetch(`http://127.0.0.1:${s.port}/control/start`, { method: "POST" });
      expect(start.status).toBe(200);

      // Espera a que ffmpeg (falso) esté vivo: sin él la prueba sería vacía.
      // #256 · el de EMISIÓN (con -f x11grab y sin -frames:v), no la sonda de la puerta de render.
      const conFfmpeg = await esperar(() =>
        arbol(s.proc.pid!).some((pid) => {
          const c = leer(`/proc/${pid}/cmdline`);
          return c.includes("ffmpeg-falso") && c.includes("pipe:3");
        }),
      );
      expect(conFfmpeg, "ffmpeg no llegó a lanzarse: la prueba no mediría nada").toBe(true);

      expect(fugasEnProc(s.proc.pid!, clave), "superficies de /proc donde aparece la clave").toEqual([]);

      // Logs y API de control tampoco.
      for (const path of ["/status", "/metrics", "/healthz", "/version"]) {
        const text = await (await fetch(`http://127.0.0.1:${s.port}${path}`)).text();
        expect(text.includes(clave), `${path} contiene la clave`).toBe(false);
      }
      expect(s.salida().includes(clave), "los logs contienen la clave").toBe(false);
      expect(existsSync(fichero)).toBe(true);
    },
  );
});

// Calibración del patrón de puerto (reproducción determinista del TOCTOU del sondeo): el primer
// puerto elegido ya lo ocupa otro proceso. Con el `arrancar` anterior el streamer moría con
// `listen EADDRINUSE` y el caso fallaba SIEMPRE («el streamer no arrancó»).
describe("arranque del streamer REAL: puerto del SO", () => {
  it(
    "PUERTO: si el puerto elegido ya lo ocupa otro (EADDRINUSE), relanza y arranca en otro",
    { timeout: 120_000 },
    async () => {
      const busy = createServer();
      servidores.push(busy);
      await new Promise<void>((r) => busy.listen(0, "0.0.0.0", () => r()));
      const ocupado = (busy.address() as { port: number }).port;
      let n = 0;
      const { ffmpeg, chromium } = binariosFalsos();
      const s = await arrancar(
        {
          STREAM_MODE: "record",
          RECORD_DIR: mkdtempSync(join(tmpdir(), "eq5b-port-")),
          FFMPEG_BIN: ffmpeg,
          CHROMIUM_BIN: chromium,
        },
        { pickPort: () => (n++ === 0 ? Promise.resolve(ocupado) : freePort()) },
      );
      expect(s.intentos).toBe(2);
      expect(s.port).not.toBe(ocupado);
      expect((await fetch(`http://127.0.0.1:${s.port}/healthz`)).status).toBe(200);
    },
  );
});
