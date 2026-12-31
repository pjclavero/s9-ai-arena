/** Paso TCP hacia PostgreSQL que un test corta, enmudece y repone (TD-081, TD-083). */
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";

/** `open` deja pasar; `silent` acepta y no contesta nada; `mute` entrega la petición pero se traga la respuesta. */
export type GateMode = "open" | "silent" | "mute";

export class TcpGate {
  mode: GateMode = "open";
  /** Se consulta con cada petición ANTES de entregarla. */
  onRequest: ((sql: string) => void) | undefined;
  private server: Server | undefined;
  private port = 0;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly target: { host: string; port: number }) {}

  get endpoint() {
    return { host: "127.0.0.1", port: this.port };
  }

  async listen(): Promise<void> {
    if (this.server) return;
    const server = createServer((client) => this.pipe(client));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", resolve);
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  /** Corte real: se cierran las conexiones y las nuevas se rechazan (ECONNREFUSED). */
  cut(): void {
    this.server?.close();
    this.server = undefined;
    for (const s of this.sockets) s.destroy();
  }

  async restore(): Promise<void> {
    this.onRequest = undefined;
    this.mode = "open";
    await this.listen();
  }

  private pipe(client: Socket): void {
    const upstream = connect(this.target.port, this.target.host);
    for (const s of [client, upstream]) {
      this.sockets.add(s);
      s.on("error", () => undefined);
      s.on("close", () => {
        this.sockets.delete(s);
        client.destroy();
        upstream.destroy();
      });
    }
    client.on("data", (data) => {
      this.onRequest?.(data.toString("latin1"));
      if (this.mode !== "silent" && !upstream.destroyed) upstream.write(data);
    });
    upstream.on("data", (data) => {
      if (this.mode === "open" && !client.destroyed) client.write(data);
    });
  }
}
