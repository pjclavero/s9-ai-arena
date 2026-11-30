/**
 * Apoyo de test COMPARTIDO · lanzar un servicio real como proceso aparte en un puerto del SO y
 * esperar a EVENTOS concretos de su salida, no a tiempos ni a «algo contesta en el puerto».
 *
 * Origen: docker-proxy (#336), streamer eq6c/eq6b (#353) y replay-service (CI de 72a40ce4,
 * `listen EADDRINUSE: address already in use :::44131`). Tres carreras reales que este módulo cierra:
 *
 *  1. Puerto: `freePort()` abre un servidor en el puerto 0, lee el puerto y lo CIERRA; el servicio
 *     lo abre después. En ese hueco otro proceso (la suite padre, otro fichero de test, un cliente
 *     saliente que toma un efímero) puede quedarse con él ⇒ el servicio sale con
 *     `listen EADDRINUSE`. Los servicios no aceptan puerto 0 (o no anuncian el que obtienen), así
 *     que el test no puede delegar el puerto al servicio: `startMain`/`startOrExit` detectan
 *     EXACTAMENTE ese fallo (`listen EADDRINUSE` en la salida del hijo, que ya terminó) y relanzan
 *     con otro puerto, con tope. Cualquier otra salida prematura se propaga tal cual: no es un
 *     reintento ciego. Un sorteo `20000 + random·20000` es PEOR: no consulta al SO y el tramo
 *     [32768, 40000) se solapa con los efímeros de Linux.
 *
 *  2. Identidad: «arrancado» es la línea de escucha de ESTE hijo por SU tubería (opcionalmente
 *     atada al puerto: `untilLog` puede ser función del puerto), nunca «cualquier respuesta» en
 *     el puerto, que puede ser de otro proceso.
 *
 *  3. Lectura: la respuesta HTTP y la línea de log de ese mismo request viajan por canales
 *     distintos (socket y tubería de stdout/stderr del hijo). Hay que ESPERAR a la línea
 *     (`waitFor`) en vez de inspeccionar `output()` en el acto; y la salida de un hijo muerto sólo
 *     está completa tras `close`, no tras `exit`.
 */
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { ChildProcess } from "node:child_process";
import { killTree, spawnService } from "./index.js";

/** Lo que imprime Node (y los servicios del repo, que reenvían `err.message`) si el puerto está tomado. */
export const EADDRINUSE_RE = /listen EADDRINUSE/;

export interface MainProcess {
  child: ChildProcess;
  exited: Promise<number | null>;
  /** Salida Y cierre de las tuberías: sólo tras esto `output()` está completo. */
  closed: Promise<void>;
  ready: Promise<void>;
  output: () => string;
  /** Resuelve cuando la salida acumulada (stdout+stderr) casa con `re`; rechaza si el hijo sale antes o vence el plazo. */
  waitFor: (re: RegExp, timeoutMs?: number) => Promise<void>;
}

export interface RunOptions {
  command: string;
  args: readonly string[];
  /** Entorno base del hijo (se mezcla con el específico del caso). */
  baseEnv?: Record<string, string>;
  /** true: el hijo hereda `process.env` (por debajo de `baseEnv` y del entorno del caso). Por defecto sólo PATH y HOME. */
  inheritEnv?: boolean;
  cwd?: string;
  untilLog?: RegExp;
  timeoutMs?: number;
}

/** Puerto libre según el SO en TODAS las direcciones (`::` doble pila; 127.0.0.1 si no hay IPv6). */
export async function freePort(): Promise<number> {
  for (const host of ["::", "127.0.0.1"]) {
    const s = net.createServer();
    const ok = await new Promise<boolean>((r) => {
      s.once("error", () => r(false));
      s.listen(0, host, () => r(true));
    });
    if (!ok) continue;
    const port = (s.address() as AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    return port;
  }
  throw new Error("freePort: no se pudo abrir ningún puerto efímero");
}

export function runMain(env: Record<string, string>, opts: RunOptions): MainProcess {
  const inherited: Record<string, string | undefined> = opts.inheritEnv
    ? { ...process.env }
    : { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const child = spawnService(opts.command, opts.args, {
    env: { ...inherited, ...opts.baseEnv, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  let out = "";
  const listeners = new Set<() => void>();
  const onData = (c: Buffer | string) => {
    out += c;
    for (const l of [...listeners]) l();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  // `exit` puede llegar antes de que se haya leído el final de las tuberías: se espera a `close`.
  const closed = new Promise<void>((r) => child.on("close", () => r()));
  const waitFor = (re: RegExp, timeoutMs = 20_000) =>
    new Promise<void>((resolve, reject) => {
      const done = (fn: () => void) => {
        clearTimeout(t);
        listeners.delete(check);
        fn();
      };
      const check = () => {
        if (re.test(out)) done(resolve);
      };
      const t = setTimeout(() => done(() => reject(new Error(`timeout esperando ${re}: ${out}`))), timeoutMs);
      listeners.add(check);
      void closed.then(() => {
        if (re.test(out)) done(resolve);
        else done(() => reject(new Error(`salió antes de ${re}: ${out}`)));
      });
      check();
    });
  const ready = opts.untilLog ? waitFor(opts.untilLog, opts.timeoutMs) : closed;
  // Un `ready` rechazado que nadie ha esperado aún no debe tumbar el proceso de test.
  ready.catch(() => {});
  return { child, exited, closed, ready, output: () => out, waitFor };
}

export interface StartOptions extends Omit<RunOptions, "untilLog"> {
  /** Línea de escucha del propio hijo; puede depender del puerto para atar la identidad a él. */
  untilLog: RegExp | ((port: number) => RegExp);
  pickPort?: () => Promise<number>;
  maxAttempts?: number;
}

const readyRe = (o: StartOptions, port: number) => (typeof o.untilLog === "function" ? o.untilLog(port) : o.untilLog);

/** Arranca el servicio con un puerto libre y espera a que anuncie `untilLog`; relanza sólo ante EADDRINUSE. */
export async function startMain(
  envForPort: (port: number) => Record<string, string>,
  opts: StartOptions,
): Promise<{ p: MainProcess; port: number; attempts: number }> {
  const pick = opts.pickPort ?? freePort;
  const max = opts.maxAttempts ?? 5;
  for (let attempt = 1; ; attempt++) {
    const port = await pick();
    const p = runMain(envForPort(port), { ...opts, untilLog: readyRe(opts, port) });
    try {
      await p.ready;
      return { p, port, attempts: attempt };
    } catch (e) {
      await killTree(p.child, "SIGTERM");
      await p.exited;
      if (!EADDRINUSE_RE.test(p.output()) || attempt >= max) throw e;
    }
  }
}

/**
 * Variante para tests que comprueban TAMBIÉN que el servicio se niega a arrancar: resuelve con
 * `code: null` si el hijo anunció `untilLog`, o con su código de salida si murió antes (salida
 * completa: tras `close`). Sólo una muerte por `listen EADDRINUSE` se relanza (con tope); en el
 * último intento se devuelve como cualquier otra salida. Si no anuncia ni muere en `timeoutMs`,
 * mata el árbol y RECHAZA con la salida (nunca se toma un cuelgue por «arrancado»).
 */
export async function startOrExit(
  envForPort: (port: number) => Record<string, string>,
  opts: StartOptions,
): Promise<{ p: MainProcess; port: number; attempts: number; code: number | null }> {
  const pick = opts.pickPort ?? freePort;
  const max = opts.maxAttempts ?? 5;
  for (let attempt = 1; ; attempt++) {
    const port = await pick();
    const p = runMain(envForPort(port), { ...opts, untilLog: readyRe(opts, port) });
    try {
      await p.ready;
      return { p, port, attempts: attempt, code: null };
    } catch (e) {
      if (/^Error: timeout esperando/.test(String(e))) {
        await killTree(p.child, "SIGTERM");
        await p.exited;
        throw e;
      }
      // Salió antes de anunciar: `closed` ya se cumplió, `exited` también.
      const code = await p.exited;
      if (EADDRINUSE_RE.test(p.output()) && attempt < max) {
        await killTree(p.child, "SIGTERM");
        continue;
      }
      return { p, port, attempts: attempt, code };
    }
  }
}
