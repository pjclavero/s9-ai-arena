/**
 * TD-033 (capa 1) · cada puerto del worker escucha SÓLO en la interfaz que se le pide, y un nombre que no resuelve no
 * cae a «todas las interfaces». Se mide con conexiones reales: 127.0.0.1 y 127.0.0.2 son dos direcciones locales
 * distintas en Linux, así que un puerto abierto en todas las interfaces responde por las dos.
 *
 * Que main.ts pase esos nombres lo mide el stack real, con las métricas encendidas (container-proxy-e2e, regla R13).
 */
import { afterEach, describe, expect, it } from "vitest";
import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { SpectateGateway } from "../../api/src/spectate/gateway.js";
import { startMetricsServer } from "./worker-metrics.js";

const reaches = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = connect({ host, port });
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

/** El WebSocketServer que crea el gateway, para esperar a que escuche. */
const wssOf = (gw: SpectateGateway) => (gw as unknown as { wss: WebSocketServer }).wss;

describe("TD-033 · escucha por red", () => {
  it("[TD033-espectador] el gateway de espectador escucha sólo en su host", async () => {
    const gw = new SpectateGateway({ host: "127.0.0.1" });
    closers.push(() => gw.close());
    await once(wssOf(gw), "listening");
    expect(await reaches("127.0.0.1", gw.port)).toBe(true);
    expect(await reaches("127.0.0.2", gw.port)).toBe(false);
  });

  it("[TD033-metricas] las métricas escuchan sólo en su host", async () => {
    const srv = startMetricsServer(0, undefined, undefined, "127.0.0.1");
    closers.push(() => srv.close());
    await once(srv, "listening");
    const { port } = srv.address() as AddressInfo;
    expect(await reaches("127.0.0.1", port)).toBe(true);
    expect(await reaches("127.0.0.2", port)).toBe(false);
  });

  it("control: sin host escuchan en todas (si fallase, los «no llega» de arriba no valdrían)", async () => {
    const srv = startMetricsServer(0);
    closers.push(() => srv.close());
    await once(srv, "listening");
    expect(await reaches("127.0.0.2", (srv.address() as AddressInfo).port)).toBe(true);
  });

  it("[TD033-sin-caida] un nombre que no resuelve es un error, no una escucha en todas las interfaces", async () => {
    const gw = new SpectateGateway({ host: "no-existe.invalid" });
    closers.push(() => gw.close());
    const [err] = (await once(wssOf(gw), "error").catch((e: unknown) => [e])) as [NodeJS.ErrnoException];
    expect(err.code).toMatch(/ENOTFOUND|EAI_AGAIN/);
    expect(wssOf(gw).address()).toBeNull();
  });
});
