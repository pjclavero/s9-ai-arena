/**
 * T5.3 · @arena/sdk — SDK de referencia en JavaScript/TypeScript para bots de
 * S9 AI Arena (protocolo arena/1). Paridad funcional con sdks/python: mismo ciclo
 * de vida (onWelcome/onObservation/onEvent/onShutdown), sin reconexión, mismo
 * cálculo de forTick a partir de WELCOME.timing.decisionEveryNTicks.
 */
import { WebSocket } from "ws";
import type {
  CommandPayload,
  Envelope,
  EventPayload,
  HelloPayload,
  ObservationPayload,
  MemoryPayload,
  ShutdownPayload,
  WelcomePayload,
} from "./types.js";
import { VEHICLE_SYSTEMS_VERSION, type Order } from "./systems.js";

export * from "./types.js";
export {
  availableUnits,
  findComponents,
  type Capability,
  type Order,
  type OwnComponent,
  type Signal,
} from "./systems.js";

const PROTO = "arena/1" as const;
const MEMORY_SCHEMA_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Comando parcial: el bot no tiene por qué rellenar forTick, el SDK lo calcula. */
export type CommandIntent = Omit<CommandPayload, "forTick">;

/** NaN e infinito no existen en JSON: un MEMORY con ellos falla aquí, igual que en Python. */
function rejectNonFinite(_key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value))
    throw new RangeError("La memoria no admite NaN ni infinito");
  return value;
}

export abstract class ArenaBot {
  readonly botId: string;
  readonly botVersion: string;
  readonly sdkName: HelloPayload["sdk"]["name"];
  readonly sdkVersion = "0.1.0";
  welcome: WelcomePayload | null = null;
  /**
   * Ponle una etiqueta (p. ej. "tactica-1") para usar memoria entre batallas. Dos versiones de tu bot con la misma
   * etiqueta comparten formato de datos. Con null, el bot no usa memoria.
   */
  memorySchema: string | null = null;
  /** Ponlo a true para ver tu vehículo pieza a pieza y dar órdenes a cada montura, si la batalla lo permite. */
  vehicleSystems = false;

  private ws: WebSocket | null = null;
  private seq = 0;
  private decisionEveryNTicks = 3;
  private canSaveMemory = false;
  private orderCount = 0;

  constructor(botId: string, botVersion = "0.1.0", sdkName: HelloPayload["sdk"]["name"] = "arena-sdk-js") {
    this.botId = botId;
    this.botVersion = botVersion;
    this.sdkName = sdkName;
  }

  // ------------------------------------------------------------ ciclo de vida
  onWelcome(_welcome: WelcomePayload): void {}

  onObservation(_observation: ObservationPayload): CommandIntent {
    return {};
  }

  onEvent(_event: EventPayload): void {}

  onShutdown(_shutdown: ShutdownPayload): void {}

  /**
   * Pide guardar cambios para la próxima batalla. Sólo dentro de onShutdown (antes de que retorne).
   *
   * Devuelve false, sin enviar nada, si en esta batalla no hay memoria. true = enviado: el servidor comprueba los
   * topes y puede rechazarlo; el motivo sale en el registro de la memoria.
   */
  saveMemory(changes: MemoryPayload): boolean {
    if (!this.canSaveMemory) return false;
    this.send("MEMORY", changes);
    return true;
  }

  // ------------------------------------------------- sistemas del vehículo
  /** true = esta batalla tiene sistemas y recibes `observation.systems`. En una batalla clásica, false. */
  get systemsActive(): boolean {
    return this.welcome?.vehicleSystems?.active === true;
  }

  /**
   * Orden de orientar una montura hasta un ángulo: respecto al mapa ("world") o al morro ("hull"). No envía nada: devuélvela
   * en `orders`. La respuesta llega en `observation.systems.results` con el mismo `orderId`.
   */
  aim(component: string, angleRad: number, frame: "world" | "hull" = "world"): Order {
    return { orderId: this.nextOrderId(), action: "aim", component, mode: "angle", angleRad, frame };
  }

  /** Orden de girar una montura a una velocidad, en rad/s: positiva hacia la izquierda, 0 = quieta. */
  spin(component: string, rateRads: number): Order {
    return { orderId: this.nextOrderId(), action: "aim", component, mode: "rate", rateRads };
  }

  /** Orden de reparar una pieza con un kit. Tarda, gasta repuestos y pide estar parado. */
  repair(kit: string, target: string): Order {
    return { orderId: this.nextOrderId(), action: "repair", component: kit, target };
  }

  /** Orden de pasar `units` (unidad mínima del recurso) de un recipiente tuyo a otro. Tarda. */
  transfer(from: string, to: string, units: number): Order {
    return { orderId: this.nextOrderId(), action: "transfer", component: from, target: to, units };
  }

  /** Orden de cambiar un bidón de bodega o soporte, con lo que lleve dentro. Tarda. */
  stow(container: string, carrier: string): Order {
    return { orderId: this.nextOrderId(), action: "stow", component: container, target: carrier };
  }

  /** Orden de detener otra que está en marcha. Lo ya gastado y lo ya hecho se conservan. */
  cancel(orderId: string): Order {
    return { orderId: this.nextOrderId(), action: "cancel", cancelOrderId: orderId };
  }

  private nextOrderId(): string {
    return `o${++this.orderCount}`;
  }

  // ------------------------------------------------------------------- run()
  /** Conecta, hace el handshake y corre hasta SHUTDOWN o hasta que el transporte
   * caiga. Sin reconexión: relanzar el proceso es cosa de quien opera el bot. */
  run(url: string, battleToken: string): Promise<void> {
    // Una etiqueta mal escrita haría que el servidor descartase el HELLO sin decir por qué.
    if (this.memorySchema !== null && !MEMORY_SCHEMA_RE.test(this.memorySchema)) {
      throw new Error(`memorySchema no válido: «${this.memorySchema}» (letras sin tilde, números, . _ -)`);
    }
    return new Promise((resolve) => {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.on("open", () => {
        this.send("HELLO", {
          botId: this.botId,
          botVersion: this.botVersion,
          sdk: { name: this.sdkName, version: this.sdkVersion },
          battleToken,
          ...(this.memorySchema === null ? {} : { memorySchema: this.memorySchema }),
          ...(this.vehicleSystems ? { vehicleSystems: VEHICLE_SYSTEMS_VERSION } : {}),
        } as HelloPayload);
      });

      ws.on("message", (raw) => this.handleRaw(raw, resolve));
      ws.on("close", () => resolve());
      ws.on("error", () => resolve());
    });
  }

  private handleRaw(raw: unknown, done: () => void): void {
    let msg: any;
    // Regla 5 del protocolo: un mensaje que no se entiende NUNCA hace fallar al SDK.
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (typeof msg !== "object" || msg === null || msg.proto !== PROTO) return;
    const { type, payload } = msg;
    if (typeof payload !== "object" || payload === null) return;
    this.debugOnMessage(msg as Envelope);

    switch (type) {
      case "WELCOME":
        this.welcome = payload as WelcomePayload;
        this.decisionEveryNTicks = (payload as WelcomePayload).timing?.decisionEveryNTicks ?? 3;
        this.onWelcome(payload as WelcomePayload);
        break;
      case "OBSERVATION":
        this.handleObservation(payload as ObservationPayload);
        break;
      case "EVENT":
        this.onEvent(payload as EventPayload);
        break;
      case "SHUTDOWN":
        this.canSaveMemory = this.welcome?.memory !== undefined;
        this.onShutdown(payload as ShutdownPayload);
        // Con memoria, run() acaba al cerrarse el socket: antes, lo enviado podría no haber salido todavía.
        if (this.canSaveMemory) this.ws?.close();
        else done();
        this.canSaveMemory = false;
        break;
      // Cualquier otro type: se ignora sin más.
    }
  }

  private handleObservation(observation: ObservationPayload): void {
    const { orders, ...intent } = this.onObservation(observation) ?? {};
    const forTick = observation.tick + this.decisionEveryNTicks;
    // Sin sistemas en esta batalla, las órdenes no se envían: el resto del comando vale igual.
    const command: CommandPayload = { ...intent, ...(orders != null && this.systemsActive ? { orders } : {}), forTick };
    this.send("COMMAND", command, forTick);
  }

  private send(type: Envelope["type"], payload: object, tick?: number): void {
    if (!this.ws) return;
    const msg: any = { proto: PROTO, type, seq: this.seq++, payload };
    if (tick !== undefined) msg.tick = tick;
    this.debugOnSend(msg as Envelope);
    this.ws.send(JSON.stringify(msg, type === "MEMORY" ? rejectNonFinite : undefined));
  }

  // ---------------------------------------------------------- hooks de prueba
  /** No-op por defecto. tests/contract.test.ts los sobreescribe para capturar
   * cada envelope entrante/saliente real y validarlo contra los esquemas de E1. */
  protected debugOnMessage(_msg: Envelope): void {}
  protected debugOnSend(_msg: Envelope): void {}
}
