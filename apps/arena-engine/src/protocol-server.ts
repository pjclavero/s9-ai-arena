/**
 * T5.1 · Servidor de protocolo arena/1 (cap. 15).
 *
 * Puente entre WebSocket real y la interfaz interna `BotAgent` que `Battle` ya sabe
 * usar. NO reimplementa reglas de juego, observaciones ni validación de energía/
 * munición/arco — todo eso ya lo hace `Battle` (autoritativo, D-regla 1). La única
 * responsabilidad de este archivo es TRANSPORTE + VALIDACIÓN DE FORMA.
 *
 * El truco de diseño que hace posible conectar un socket asíncrono a un bucle
 * síncrono (`Battle.step()` llama a `agent.decide(observation)` y espera un valor
 * de vuelta AHORA, sin await): el propio protocolo ya está pensado para esto. El
 * diagrama de packages/protocol/README.md dice `OBSERVATION (tick N) → COMMAND
 * (forTick N+3)` — el bot no responde a la observación que acaba de recibir, responde
 * a la ANTERIOR. Así que `decide()` no espera a nada: siempre devuelve la respuesta
 * al ciclo previo (recogida de forma asíncrona por el manejador de mensajes del
 * socket durante los ~100 ms entre ciclos de decisión) y de paso envía la
 * observación de este ciclo, que se responderá en la SIGUIENTE llamada.
 *
 * Vive en apps/arena-engine/src/, FUERA de src/sim/: aquí SÍ es legítimo usar
 * setTimeout y el reloj real (deadlines de red), cosas prohibidas dentro de sim/
 * por scripts/lint-determinism.mjs.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { WebSocket, WebSocketServer } from "ws";
import {
  DECISION_DEADLINE_MS,
  DECISION_EVERY_N_TICKS,
  EFFECTIVE_SHARED_TEAM_VISION,
  RADIO_DELIVERY_DELAY_DECISIONS,
  RADIO_MAX_MESSAGE_BYTES,
  RADIO_MAX_MESSAGES_PER_SECOND,
  TICK_DT,
  TICK_HZ,
} from "../../../packages/game-rules/index.js";
import { Battle, type BattleResult, type BotAgent } from "./sim/battle.js";
import { replayFromBattle, type Replay } from "./replay.js";
import { projectWelcomeModule } from "../../../packages/projection/equipment.js";
import { BotIdBook } from "../../../packages/projection/bot-ids.js";
import deps from "./engine-deps.json" with { type: "json" };
import { assertBotIdDelCable } from "../../../packages/protocol/bot-handle.js";
import {
  MEMORY_SAVE_WINDOW_MS,
  MemoryCollector,
  welcomeMemory,
  type CollectedMemory,
  type MemoryOffer,
} from "../../../packages/competition/memory.js";
import { BOT_ACTIONS, BOT_SYSTEMS_VERSION } from "../../../packages/vehicle-systems/bot-adapter.js";
import { MAX_ORDERS_PER_CYCLE, normalizeOrders } from "../../../packages/vehicle-systems/control.js";
import { MAX_BOT_MESSAGE_BYTES } from "../../../packages/protocol/limits.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_DIR = join(__dirname, "..", "..", "..", "packages", "protocol", "schemas");

// ------------------------------------------------------------------------- Ajv
// Misma forma de cargar los esquemas que packages/protocol/scripts/validate.js de
// E1: registrar cada archivo por su nombre para que los $ref relativos resuelvan.
function buildEnvelopeValidator() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of readdirSync(SCHEMA_DIR).filter((f) => f.endsWith(".json"))) {
    const schema = JSON.parse(readFileSync(join(SCHEMA_DIR, f), "utf8"));
    ajv.addSchema(schema, f);
  }
  const v = ajv.getSchema("envelope.schema.json");
  if (!v) throw new Error("No se pudo compilar envelope.schema.json");
  return v;
}

let cachedValidator: ReturnType<typeof buildEnvelopeValidator> | null = null;
function envelopeValidator() {
  if (!cachedValidator) cachedValidator = buildEnvelopeValidator();
  return cachedValidator;
}

// -------------------------------------------------------------------- mensajería
let globalSeq = 0;
function nextSeq(): number {
  return globalSeq++;
}

function envelope(type: string, payload: unknown, tick?: number) {
  const msg: Record<string, unknown> = { proto: "arena/1", type, seq: nextSeq(), payload };
  if (tick !== undefined) msg.tick = tick;
  return msg;
}

function safeSend(ws: WebSocket, msg: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // El socket puede cerrarse justo entre la comprobación y el send; no es fatal.
  }
}

function sendShutdown(ws: WebSocket, reason: string, detail?: string, result?: unknown, gracePeriodMs = 500): void {
  safeSend(
    ws,
    envelope("SHUTDOWN", { reason, ...(detail ? { detail } : {}), ...(result ? { result } : {}), gracePeriodMs }),
  );
}

// --------------------------------------------------------------- configuración
export interface ExpectedBot {
  botId: string;
  vehicleId: string;
  battleToken: string;
  suspended?: boolean;
}

export interface ProtocolServerOptions {
  battle: Battle;
  expected: ExpectedBot[];
  /** Versión del catálogo con la que se resolvieron los vehículos de esta batalla (WELCOME.versions.catalog). */
  catalogVersion: string;
  /** ms reales por tick del bucle. Por defecto TICK_DT*1000 (~33,3 ms); los tests lo bajan para no esperar de verdad. */
  tickIntervalMs?: number;
  /** Deadline de decisión, ms reales. Por defecto DECISION_DEADLINE_MS (80). */
  decisionDeadlineMs?: number;
  /** Reutiliza un WebSocketServer ya creado (p. ej. en tests). Si no se da, se crea uno propio en `port`. */
  wss?: WebSocketServer;
  /** Puerto para el WebSocketServer propio. 0 = puerto libre asignado por el SO (útil en tests). */
  port?: number;
  /**
   * ms reales para completar el handshake tras conectar, antes de cerrar con
   * SHUTDOWN(invalid_message). Por defecto 5000. Sin este timeout, un HELLO que no
   * valida contra el esquema (regla 4: "se trata como ausente") deja al bot
   * conectado sin ninguna señal — indistinguible de un servidor colgado. Encontrado
   * de verdad depurando un botId con un carácter no permitido (T5.4).
   */
  handshakeTimeoutMs?: number;
  /** v1x:F · memoria que puede recibir cada vehículo. Ausente = batalla sin memoria, como siempre. */
  memory?: Readonly<Record<string, MemoryOffer>>;
}

/**
 * UX-06 · Diagnóstico de TRANSPORTE de un bot durante la batalla (lo que el motor
 * no ve: lo que se descartó ANTES de llegar a `Battle`). Las decisiones,
 * timeouts y rechazos por motivo salen del replay (stats.ts); esto completa el
 * cuadro con lo que sólo sabe este servidor. Contadores puros: ni contenido de
 * los mensajes ni nada del sandbox.
 */
export interface BotProtocolDiagnostics {
  /** HELLO aceptado (WELCOME enviado) al menos una vez. */
  helloOk: boolean;
  /** Tick del motor en el primer HELLO aceptado (null si nunca conectó). */
  helloTick: number | null;
  /** HELLO aceptados después del primero (reconexiones dentro de la batalla). */
  reconnects: number;
  /** COMMAND con forma válida recibidos (aplicados o no). */
  commandsReceived: number;
  /** COMMAND que no validan contra el esquema (regla 4: se descartan). */
  invalidCommands: number;
  /** Primer motivo de esquema de un COMMAND inválido (ruta JSON + regla), o null. */
  firstInvalidReason: string | null;
  /** Mensajes que no son JSON (se descartan como si no hubieran llegado). */
  invalidJson: number;
  /** COMMAND llegados después del plazo de decisión (D2: se descartan). */
  lateCommands: number;
  /** COMMAND con un `forTick` que no es el del ciclo abierto. */
  wrongTickCommands: number;
  /** Segundo y siguientes COMMAND del mismo ciclo (extra_command_discarded). */
  extraCommands: number;
  /** Tick del motor en la última desconexión con la batalla en curso, o null. */
  disconnectedAtTick: number | null;
}

function emptyProtocolDiagnostics(): BotProtocolDiagnostics {
  return {
    helloOk: false,
    helloTick: null,
    reconnects: 0,
    commandsReceived: 0,
    invalidCommands: 0,
    firstInvalidReason: null,
    invalidJson: 0,
    lateCommands: 0,
    wrongTickCommands: 0,
    extraCommands: 0,
    disconnectedAtTick: null,
  };
}

/**
 * Motivo legible (≤ 64, el máximo de `event.reason`) de un COMMAND inválido: el
 * error de esquema MÁS concreto (ruta más profunda; los `if` de los allOf del
 * envelope no dicen nada útil), sin el prefijo `/payload`.
 */
function schemaReason(
  errors: { instancePath?: string; keyword?: string; params?: Record<string, unknown> }[] | null | undefined,
): string {
  const useful = (errors ?? []).filter((e) => e.keyword !== "if");
  if (useful.length === 0) return "invalid_command";
  const e = useful.reduce((a, b) => ((b.instancePath ?? "").length > (a.instancePath ?? "").length ? b : a));
  const path = (e.instancePath ?? "").replace(/^\/payload/, "") || "/";
  const missing = e.keyword === "required" && e.params?.missingProperty ? ` ${String(e.params.missingProperty)}` : "";
  return `${path} ${e.keyword ?? "invalid"}${missing}`.slice(0, 64);
}

/** v2x:I · categorías que no existen en `WELCOME.vehicle.modules`: esas piezas salen en `observation.systems`. */
const SYSTEMS_ONLY_CATEGORIES: ReadonlySet<string> = new Set(["mount", "storage", "repair"]);

type ConnectionState = "awaiting_hello" | "connected" | "closed";

// ------------------------------------------------------------------- BotAgent
/**
 * Implementa BotAgent para una conexión WebSocket. decide() NUNCA espera al socket:
 * devuelve la respuesta al ciclo anterior y dispara el envío/deadline del actual.
 */
class WebSocketBotAgent implements BotAgent {
  readonly botId: string;
  ws: WebSocket;
  private decisionDeadlineMs: number;
  private pendingCommand: any | null = null;
  private windowOpen = false;
  private expectedForTick: number | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private onSend: (msg: unknown) => void;
  /** UX-06 · contadores de transporte de ESTE bot (los comparte el servidor). */
  readonly diag: BotProtocolDiagnostics;
  /** Ya se avisó al bot de un COMMAND inválido en el ciclo abierto (un aviso por ciclo). */
  private invalidNotifiedThisCycle = false;

  /** v2x:I · HELLO trajo `vehicleSystems`. Sin eso, el bot no recibe ni puede mandar nada nuevo. */
  declaresSystems = false;

  /** OLA 2 · MA · ids públicos de ESTE bot (cada bot es su propia audiencia). */
  readonly ids: BotIdBook;

  constructor(botId: string, ws: WebSocket, decisionDeadlineMs: number, diag: BotProtocolDiagnostics, ids: BotIdBook) {
    this.ids = ids;
    this.botId = botId;
    this.ws = ws;
    this.decisionDeadlineMs = decisionDeadlineMs;
    this.diag = diag;
    this.onSend = (msg) => safeSend(this.ws, msg);
  }

  /** Reengancha un socket nuevo (reconexión dentro de la ventana de gracia del motor). */
  rebind(ws: WebSocket): void {
    this.ws = ws;
    this.onSend = (msg) => safeSend(this.ws, msg);
  }

  decide(observation: any): any | null {
    const result = this.pendingCommand;
    this.pendingCommand = null;
    this.windowOpen = false;
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }

    if (this.ws.readyState !== WebSocket.OPEN) return result;

    const forTick = observation.tick + DECISION_EVERY_N_TICKS;
    this.expectedForTick = forTick;
    this.windowOpen = true;
    this.invalidNotifiedThisCycle = false;
    // `systems` no pasa por la traducción de ids: no lleva ids de vehículo, y sus nombres los elige el autor del bot. Si
    // uno coincidiera con un id interno, traducirlo le diría a quién corresponde.
    const { systems, ...rest } = observation;
    const seen = this.ids.observation(rest);
    if (systems !== undefined && this.declaresSystems) seen.systems = systems;
    this.onSend(envelope("OBSERVATION", seen, observation.tick));

    this.deadlineTimer = setTimeout(() => {
      this.windowOpen = false;
    }, this.decisionDeadlineMs);

    return result;
  }

  onEvent(event: any): void {
    this.onSend(envelope("EVENT", this.ids.event(event), event.tick));
  }

  /**
   * UX-06 / G-13 · Un COMMAND que no valida contra el esquema ya no se descarta en
   * SILENCIO: se cuenta y se avisa al bot con `rejected_action` +
   * `reason: "invalid_command: <ruta> <regla>"` (como mucho un aviso por ciclo,
   * para que un bot que inunda no convierta el aviso en otra inundación). El
   * comando sigue sin aplicarse (regla 4): sólo cambia que ahora se sabe por qué.
   */
  rejectInvalidCommand(reason: string, tick: number): void {
    this.diag.invalidCommands++;
    if (this.diag.firstInvalidReason === null) this.diag.firstInvalidReason = reason;
    if (this.invalidNotifiedThisCycle) return;
    this.invalidNotifiedThisCycle = true;
    this.onSend(
      envelope("EVENT", { tick, kind: "rejected_action", reason: `invalid_command: ${reason}`.slice(0, 64) }, tick),
    );
  }

  /** Llamado por el servidor cuando llega un COMMAND ya validado contra el esquema. */
  receiveCommand(payload: any): void {
    this.diag.commandsReceived++;
    // expectedForTick nunca es null con la ventana abierta (se asigna justo antes de
    // abrirla); el guard existe para que el narrowing de TS estricto lo sepa también.
    if (!this.windowOpen || this.expectedForTick === null) {
      this.diag.lateCommands++;
      return; // llegó tarde (D2): se descarta, sin evento.
    }
    const expectedForTick = this.expectedForTick;
    if (payload.forTick !== expectedForTick) {
      this.diag.wrongTickCommands++;
      return; // no es para el ciclo que espera.
    }
    if (this.pendingCommand !== null) {
      this.diag.extraCommands++;
      // Ya había un COMMAND válido para este ciclo: el segundo se descarta con evento.
      this.onSend(
        envelope(
          "EVENT",
          {
            tick: expectedForTick - DECISION_EVERY_N_TICKS,
            kind: "rejected_action",
            reason: "extra_command_discarded",
          },
          expectedForTick - DECISION_EVERY_N_TICKS,
        ),
      );
      return;
    }
    // Los ids del bot son PÚBLICOS (v_N): se traducen a internos aquí, en la frontera.
    this.pendingCommand = this.ids.command(payload);
  }

  /** Se desconecta el transporte: decide() seguirá devolviendo null indefinidamente.
   * El motor ya cuenta timeouts consecutivos y descalifica solo (D2); no hay que
   * duplicar la ventana de gracia aquí. */
  disconnect(): void {
    this.pendingCommand = null;
    this.windowOpen = false;
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
  }
}

// ------------------------------------------------------------------- servidor
export class ProtocolServer {
  readonly battle: Battle;
  readonly wss: WebSocketServer;
  private readonly ownsWss: boolean;
  private readonly expectedByKey = new Map<string, ExpectedBot>(); // `${botId}:${battleToken}`
  private readonly expectedByBotId = new Map<string, ExpectedBot>();
  private readonly agents = new Map<string, WebSocketBotAgent>(); // vehicleId -> agent
  private readonly states = new Map<WebSocket, ConnectionState>();
  private readonly tickIntervalMs: number;
  private readonly decisionDeadlineMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly catalogVersion: string;
  private readonly handshakeTimers = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private resultResolvers: ((r: BattleResult) => void)[] = [];
  /** OLA2-MF · quienes esperan el resultado, para RECHAZARLES si el motor revienta. */
  private resultRejecters: ((e: unknown) => void)[] = [];
  /** OLA2-MF · error del motor dentro del bucle (null = ninguno). */
  private engineError: unknown = null;
  private allConnectedResolvers: (() => void)[] = [];
  /** TD-034 · instante (performance.now()) del PRIMER HELLO aceptado de cada vehículo. */
  private readonly helloAtByVehicle = new Map<string, number>();
  private readonly helloListeners = new Set<(vehicleId: string) => void>();
  private readonly disconnectListeners = new Set<(vehicleId: string) => void>();
  /** UX-06 · diagnóstico de transporte por vehículo esperado. */
  private readonly diagByVehicle = new Map<string, BotProtocolDiagnostics>();
  // v1x:F · memoria
  private readonly memoryOffers: ReadonlyMap<string, MemoryOffer>;
  /** Sólo los vehículos cuyo bot declaró `memorySchema` y a los que se les entregó memoria. */
  private readonly memoryByVehicle = new Map<string, MemoryCollector>();
  /** Se aceptan mensajes MEMORY: sólo entre SHUTDOWN y el final de la ventana. */
  private memoryWindow: ReturnType<typeof setTimeout> | null = null;
  private memoryResolvers: (() => void)[] = [];

  constructor(opts: ProtocolServerOptions) {
    this.battle = opts.battle;
    this.catalogVersion = opts.catalogVersion;
    this.tickIntervalMs = opts.tickIntervalMs ?? TICK_DT * 1000;
    this.decisionDeadlineMs = opts.decisionDeadlineMs ?? DECISION_DEADLINE_MS;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 5000;
    this.memoryOffers = new Map(Object.entries(opts.memory ?? {}));

    for (const e of opts.expected) {
      // issue #92 · Falla RUIDOSAMENTE aquí si el botId no puede viajar por el
      // cable. Antes, un `expected` no conforme (uuid de la BD, o un argumento
      // suelto de local-sim) no daba error: el motor descartaba el HELLO en
      // silencio y lo único visible era un timeout de conexión 15 s después.
      assertBotIdDelCable(e.botId, "ProtocolServer.expected");
      this.expectedByKey.set(`${e.botId}:${e.battleToken}`, e);
      this.expectedByBotId.set(e.botId, e);
      this.diagByVehicle.set(e.vehicleId, emptyProtocolDiagnostics());
    }

    if (opts.wss) {
      this.wss = opts.wss;
      this.ownsWss = false;
    } else {
      this.wss = new WebSocketServer({ port: opts.port ?? 0, maxPayload: MAX_BOT_MESSAGE_BYTES });
      this.ownsWss = true;
    }
    this.wss.on("connection", (ws) => this.handleConnection(ws));
  }

  /** Puerto real en el que escucha (útil cuando se pidió port:0). */
  get port(): number {
    const addr = this.wss.address();
    if (typeof addr === "string" || addr === null) throw new Error("Servidor sin dirección TCP");
    return addr.port;
  }

  private handleConnection(ws: WebSocket): void {
    this.states.set(ws, "awaiting_hello");
    ws.on("message", (raw) => this.handleRawMessage(ws, raw));
    ws.on("close", () => this.handleDisconnect(ws));
    ws.on("error", () => this.handleDisconnect(ws));

    const timer = setTimeout(() => {
      if (this.states.get(ws) !== "awaiting_hello") return;
      sendShutdown(
        ws,
        "invalid_message",
        `No se completó el handshake en ${this.handshakeTimeoutMs} ms (¿HELLO ausente o con forma inválida?)`,
      );
      ws.close();
    }, this.handshakeTimeoutMs);
    this.handshakeTimers.set(ws, timer);
  }

  private handleDisconnect(ws: WebSocket): void {
    this.states.set(ws, "closed");
    const timer = this.handshakeTimers.get(ws);
    if (timer) {
      clearTimeout(timer);
      this.handshakeTimers.delete(ws);
    }
    for (const [vehicleId, agent] of this.agents) {
      if (agent.ws !== ws) continue;
      agent.disconnect();
      if (!this.battle.isFinished()) {
        agent.diag.disconnectedAtTick = this.battle.tick;
        for (const l of [...this.disconnectListeners]) l(vehicleId);
      }
    }
  }

  private handleRawMessage(ws: WebSocket, raw: unknown): void {
    if (this.ignoreAfterBattle(ws, raw)) return;
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      const agent = this.agentOf(ws);
      if (agent) agent.diag.invalidJson++;
      return; // JSON inválido: se descarta, se trata como si no hubiera llegado (regla 4).
    }
    if (typeof msg !== "object" || msg === null) return;

    // D5: proto desconocido se rechaza SIN inspeccionar el resto del mensaje.
    if (msg.proto !== "arena/1") {
      sendShutdown(ws, "protocol_version_unsupported", `proto no soportado: ${String(msg.proto)}`);
      ws.close();
      return;
    }

    const validate = envelopeValidator();
    const state = this.states.get(ws);
    const sender = state === "connected" && msg.type === "COMMAND" ? this.agentOf(ws) : undefined;
    // v2x:I · `orders` se juzga orden a orden: una mal escrita no anula el resto del COMMAND.
    let orders: unknown;
    if (sender && typeof msg.payload === "object" && msg.payload !== null && Object.hasOwn(msg.payload, "orders")) {
      if (!sender.declaresSystems) {
        sender.rejectInvalidCommand("/ additionalProperties", this.battle.tick);
        return;
      }
      const { orders: sent, ...payload } = msg.payload;
      orders = sent;
      msg = { ...msg, payload };
    }
    if (msg.type === "MEMORY") {
      // No pasa por el esquema: uno mal hecho tiene que constar como inválido, no desaparecer.
      if (state === "connected") this.collectorOf(ws)?.add(msg.payload);
      return;
    }
    if (!validate(msg)) {
      // Forma inválida: se descarta (regla 4). Si es el COMMAND de un bot ya
      // conectado, además se cuenta y se le dice por qué (UX-06 / G-13).
      sender?.rejectInvalidCommand(schemaReason(validate.errors), this.battle.tick);
      return;
    }

    if (state === "awaiting_hello") {
      if (msg.type === "HELLO") this.handleHello(ws, msg.payload);
      return; // cualquier otro type mientras se espera HELLO: se ignora.
    }
    if (state === "connected" && msg.type === "COMMAND") {
      // En una batalla clásica las órdenes se descartan: el bot ya lo sabe por su WELCOME.
      const withOrders = orders !== undefined && this.hasSystems();
      this.handleCommand(ws, withOrders ? { ...msg.payload, orders: normalizeOrders(orders) } : msg.payload);
    }
    // Otros types en estado "connected" (el bot nunca los manda de verdad): ignorados.
  }

  private handleHello(ws: WebSocket, hello: any): void {
    const timer = this.handshakeTimers.get(ws);
    if (timer) {
      clearTimeout(timer);
      this.handshakeTimers.delete(ws);
    }
    const expected = this.expectedByKey.get(`${hello.botId}:${hello.battleToken}`);
    if (!expected) {
      sendShutdown(ws, "handshake_failed", "botId o battleToken desconocidos para esta batalla");
      ws.close();
      return;
    }
    if (expected.suspended) {
      sendShutdown(ws, "suspended", "Este bot está suspendido y no puede participar");
      ws.close();
      return;
    }

    const vehicle = this.battle.getVehicle(expected.vehicleId);
    if (!vehicle) {
      sendShutdown(ws, "handshake_failed", `Vehículo desconocido: ${expected.vehicleId}`);
      ws.close();
      return;
    }

    const diag = this.diagByVehicle.get(expected.vehicleId)!;
    let agent = this.agents.get(expected.vehicleId);
    if (agent) {
      // Reconexión: mismo bot, socket nuevo. El motor no ha descalificado (si lo
      // hubiera hecho, no reconectamos: se deja actuar al mecanismo existente).
      agent.rebind(ws);
      diag.reconnects++;
    } else {
      diag.helloOk = true;
      diag.helloTick = this.battle.tick;
      agent = new WebSocketBotAgent(expected.botId, ws, this.decisionDeadlineMs, diag, this.bookFor(vehicle));
      this.agents.set(expected.vehicleId, agent);
      this.battle.attachBot(expected.vehicleId, agent);
    }

    agent.declaresSystems = hello.vehicleSystems !== undefined;
    this.states.set(ws, "connected");
    safeSend(
      ws,
      envelope("WELCOME", {
        ...this.buildWelcome(expected),
        ...this.memoryFor(expected, hello),
        ...(agent.declaresSystems ? { vehicleSystems: this.systemsOffer() } : {}),
      }),
    );
    if (!this.helloAtByVehicle.has(expected.vehicleId)) {
      this.helloAtByVehicle.set(expected.vehicleId, performance.now());
      for (const l of [...this.helloListeners]) l(expected.vehicleId);
    }

    // Señal para whenAllConnected(): todos los bots esperados ya han hecho handshake.
    if (this.agents.size >= this.expectedByBotId.size) {
      for (const resolve of this.allConnectedResolvers.splice(0)) resolve();
    }
  }

  /**
   * Resuelve cuando TODOS los bots esperados han completado el handshake (WELCOME
   * enviado). Permite arrancar el bucle SOLO cuando los agentes están enganchados
   * desde el tick 0 — necesario para la batalla-en-contenedores, donde el
   * orquestador no intercepta cada handshake como sí hacen los tests. Rechaza si no
   * conectan todos dentro de `timeoutMs`.
   */
  /**
   * DEV-B · vehículos cuyos bots YA completaron el handshake. Lo usa el worker
   * para clasificar un fallo de conexión: si no conecta NINGUNO, es infraestructura
   * (red, imagen); si conectan unos sí y otros no, es fallo deportivo del ausente.
   */
  connectedVehicleIds(): string[] {
    return [...this.agents.keys()];
  }

  /**
   * TD-034 · readiness REAL de un vehículo: instante (performance.now() de este
   * proceso) en que su bot completó el handshake (HELLO aceptado, WELCOME
   * enviado), o null. Es la señal con la que se para el reloj de arranque del
   * bot (BOT_EXECUTION_TIMEOUT_MS); nunca un sleep.
   */
  helloAt(vehicleId: string): number | null {
    return this.helloAtByVehicle.get(vehicleId) ?? null;
  }

  /** TD-034 · aviso en cada primer HELLO aceptado; devuelve la desuscripción. */
  onHello(cb: (vehicleId: string) => void): () => void {
    this.helloListeners.add(cb);
    return () => this.helloListeners.delete(cb);
  }

  /** UX-06 · aviso cuando un bot conectado se desconecta con la batalla en curso. */
  onDisconnect(cb: (vehicleId: string) => void): () => void {
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  /**
   * UX-06 · diagnóstico de transporte por vehículo (copia). Incluye a los bots
   * esperados que nunca completaron el HELLO (`helloOk: false`).
   */
  protocolDiagnostics(): Record<string, BotProtocolDiagnostics> {
    return Object.fromEntries([...this.diagByVehicle].map(([vid, d]) => [vid, { ...d }]));
  }

  private agentOf(ws: WebSocket): WebSocketBotAgent | undefined {
    for (const agent of this.agents.values()) if (agent.ws === ws) return agent;
    return undefined;
  }

  whenAllConnected(timeoutMs = 15000): Promise<void> {
    if (this.agents.size >= this.expectedByBotId.size) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `whenAllConnected: solo ${this.agents.size}/${this.expectedByBotId.size} bots conectaron en ${timeoutMs} ms`,
            ),
          ),
        timeoutMs,
      );
      this.allConnectedResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private handleCommand(ws: WebSocket, command: any): void {
    for (const agent of this.agents.values()) {
      if (agent.ws === ws) {
        agent.receiveCommand(command);
        return;
      }
    }
  }

  /** Libro de ids públicos del bot: nómina de SU equipo numerada por orden público. */
  private bookFor(vehicle: { id: string; team: string }): BotIdBook {
    const all = this.battle.getVehicles();
    return new BotIdBook({
      battleId: this.battle.config.battleId,
      observer: vehicle.id,
      team: all.filter((v) => v.team === vehicle.team).map((v) => ({ id: v.id, team: v.team, botId: v.botId })),
      allVehicleIds: all.map((v) => v.id),
    });
  }

  // v2x:I · sistemas del vehículo (docs/user/bots/equipo-propio.md)
  /** ¿Es una batalla con sistemas nuevos? Lo decide su configuración congelada, y vale para todos sus vehículos. */
  private hasSystems(): boolean {
    return (this.battle.config as { systems?: unknown }).systems !== undefined;
  }

  private systemsOffer(): Record<string, unknown> {
    if (!this.hasSystems()) return { active: false };
    return {
      active: true,
      version: BOT_SYSTEMS_VERSION,
      actions: [...BOT_ACTIONS],
      maxOrders: MAX_ORDERS_PER_CYCLE,
    };
  }

  // v1x:F · memoria persistente (docs/technical/bot-memory.md)
  /** Campo `memory` del WELCOME. Vacío si el bot no la declara o no hay memoria en esta batalla. */
  private memoryFor(expected: ExpectedBot, hello: { memorySchema?: string }): { memory?: unknown } {
    const offer = this.memoryOffers.get(expected.vehicleId);
    if (!offer || hello.memorySchema === undefined) return {};
    this.memoryByVehicle.set(
      expected.vehicleId,
      new MemoryCollector(hello.memorySchema, offer, this.memoryOffers.size),
    );
    return { memory: welcomeMemory(offer, hello.memorySchema) };
  }

  /** Dónde se recoge lo de este bot, o `undefined` si ahora no puede guardar: antes de SHUTDOWN o fuera de plazo. */
  private collectorOf(ws: WebSocket): MemoryCollector | undefined {
    if (this.memoryWindow === null) return undefined;
    return [...this.memoryByVehicle].find(([vehicleId]) => this.agents.get(vehicleId)?.ws === ws)?.[1];
  }

  /** Con la batalla acabada sólo interesa la memoria: lo que no cabe o ya no cuenta se descarta sin interpretarlo. */
  private ignoreAfterBattle(ws: WebSocket, raw: unknown): boolean {
    const collector = this.collectorOf(ws);
    if (!collector) return false;
    if ((Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw))) > collector.maxMessageBytes) {
      collector.reject("too_big");
    }
    return collector.closed;
  }

  private closeMemoryWindow(): void {
    if (this.memoryWindow === null) return;
    clearTimeout(this.memoryWindow);
    this.memoryWindow = null;
    for (const resolve of this.memoryResolvers.splice(0)) resolve();
  }

  /** Lo que aportó cada bot, por vehículo. Resuelve al cerrarse la ventana: MEMORY_SAVE_WINDOW_MS tras el final. */
  async collectMemory(): Promise<Record<string, CollectedMemory>> {
    if (this.memoryWindow !== null) await new Promise<void>((resolve) => this.memoryResolvers.push(resolve));
    return Object.fromEntries([...this.memoryByVehicle].map(([id, c]) => [id, c.collected]));
  }

  private buildWelcome(expected: ExpectedBot): Record<string, unknown> {
    const vehicle = this.battle.getVehicle(expected.vehicleId)!;
    const ruleset = this.battle.config.ruleset;
    const map = this.battle.config.map;

    // OLA 2 · MA · WELCOME = proyección `bot_team`/`self` de SU vehículo (contrato §12):
    // nunca el ModuleSpec entero; sólo propiedades de catálogo con efecto real o de
    // validación. Ningún aliado recibe el loadout de otro (teammates = sólo ids).
    const modules = vehicle.spec.modules
      .map((m) => projectWelcomeModule(m as unknown as Record<string, unknown>))
      .filter((m) => !SYSTEMS_ONLY_CATEGORIES.has(m.category));

    // Ids PÚBLICOS del canal del bot (nunca `veh_N`): selfId y aliados.
    const ids = this.agents.get(expected.vehicleId)?.ids ?? this.bookFor(vehicle);
    const teammates = ids.teammateIds();

    return {
      battleId: this.battle.config.battleId,
      selfId: ids.selfId(),
      team: vehicle.team,
      encoding: "json",
      timing: {
        tickHz: TICK_HZ,
        decisionEveryNTicks: DECISION_EVERY_N_TICKS,
        decisionDeadlineMs: this.decisionDeadlineMs,
        maxConsecutiveTimeouts: ruleset.maxConsecutiveTimeouts,
      },
      rules: {
        mode: ruleset.mode,
        rulesetId: ruleset.rulesetId,
        budgetCredits: ruleset.budgetCredits,
        timeLimitTicks: ruleset.timeLimitTicks,
        scoreToWin: ruleset.scoreToWin,
        friendlyFire: ruleset.friendlyFire,
        respawn: ruleset.respawn,
        // #232 · el valor EFECTIVO, no el del ruleset: la simulación no comparte visión.
        sharedTeamVision: EFFECTIVE_SHARED_TEAM_VISION,
        radio: {
          maxMessageBytes: RADIO_MAX_MESSAGE_BYTES,
          maxMessagesPerSecond: RADIO_MAX_MESSAGES_PER_SECOND,
          deliveryDelayDecisions: RADIO_DELIVERY_DELAY_DECISIONS,
        },
      },
      vehicle: {
        chassis: { moduleId: vehicle.spec.chassisId, hullHp: vehicle.spec.hullHp, radiusM: vehicle.spec.radiusM },
        modules,
        massKg: vehicle.spec.massKg,
        energy: { capacityEU: vehicle.energyCapacity(), generationEUs: vehicle.energyGeneration() },
      },
      map: {
        mapId: map.mapId,
        mapVersion: map.version,
        checksum: map.checksum,
        widthM: map.widthM,
        heightM: map.heightM,
        // welcome.schema.json solo admite {team, position} — el ArenaMap interno de
        // E2 añade "heading" (y las bases no llevan campos extra tampoco); se recorta.
        spawns: map.spawns.map((s) => ({ team: s.team, position: s.position })),
        bases: map.bases.map((b) => ({ team: b.team, position: b.position })),
      },
      teammates,
      versions: {
        engine: deps.engine.version,
        physics: `${deps.physics.package}@${deps.physics.version}`,
        rules: ruleset.rulesetId,
        catalog: this.catalogVersion,
        protocol: "arena/1",
      },
    };
  }

  // ------------------------------------------------------------------- bucle
  /** Arranca el bucle de batalla, con paso real de tickIntervalMs (fuera de sim/, es legítimo). */
  start(): void {
    const step = () => {
      if (this.battle.isFinished()) {
        this.finish();
        return;
      }
      const t0 = Date.now();
      try {
        this.battle.step();
      } catch (err) {
        // OLA2-MF · antes, un step() que lanzaba dentro del setTimeout era una
        // excepción NO capturada: tumbaba el proceso del worker entero y dejaba
        // todos los recursos de todas sus batallas sin teardown. Ahora es un
        // ENGINE_ERROR de ESTA batalla: se detiene el bucle y se rechaza a quien
        // espera el resultado (el orquestador hace el teardown).
        this.engineError = err;
        this.loopTimer = null;
        const rejecters = this.resultRejecters;
        this.resultResolvers = [];
        this.resultRejecters = [];
        for (const reject of rejecters) reject(err);
        return;
      }
      if (this.battle.isFinished()) {
        this.finish();
        return;
      }
      // Descuenta lo que ha costado ESTE step() real (física + sensores + red) del
      // intervalo, para que tickIntervalMs sea el ritmo real del reloj, no
      // tickIntervalMs + coste de step() acumulándose tick a tick.
      const elapsed = Date.now() - t0;
      this.loopTimer = setTimeout(step, Math.max(0, this.tickIntervalMs - elapsed));
    };
    step();
  }

  private finish(): void {
    const result = this.battle.getResult()!;
    // Dura siempre lo mismo, use alguien la memoria o no: el rival no puede deducir nada de cuándo se cierra.
    if (this.memoryOffers.size > 0) {
      this.memoryWindow = setTimeout(() => this.closeMemoryWindow(), MEMORY_SAVE_WINDOW_MS);
    }
    for (const agent of this.agents.values()) {
      const outcome: string = result.disqualified.includes(this.vehicleIdOf(agent))
        ? "disqualified"
        : result.winner === "draw"
          ? "draw"
          : this.teamOf(agent) === result.winner
            ? "win"
            : "loss";
      safeSend(
        agent.ws,
        envelope("SHUTDOWN", {
          reason: "battle_finished",
          result: { outcome, score: result.score, ticks: result.ticks },
          gracePeriodMs: this.memoryByVehicle.has(this.vehicleIdOf(agent)) ? MEMORY_SAVE_WINDOW_MS : 500,
        }),
      );
    }
    for (const resolve of this.resultResolvers) resolve(result);
    this.resultResolvers = [];
    this.resultRejecters = [];
  }

  private vehicleIdOf(agent: WebSocketBotAgent): string {
    for (const [vid, a] of this.agents) if (a === agent) return vid;
    return "";
  }
  private teamOf(agent: WebSocketBotAgent): string {
    return this.battle.getVehicle(this.vehicleIdOf(agent))?.team ?? "";
  }

  /**
   * Replay de ESTA ejecución en vivo (batalla terminada y creada con
   * `recordReplay: true`). Contiene los comandos REALMENTE aplicados por el motor
   * — incluidos los ticks en los que un bot no llegó a tiempo (timeout ⇒ sin
   * comando) — así que `verify()` de replay.ts puede comprobar que la partida en
   * vivo es autoconsistente: re-simulada desde su cabecera reproduce bit a bit
   * sus propios hashes. Reutiliza el ensamblado de record(); no lo duplica.
   */
  getReplay(): Replay {
    const result = this.battle.getResult();
    if (!result) throw new Error("La batalla aún no ha terminado; no hay replay que devolver");
    return replayFromBattle(this.battle, result);
  }

  waitForResult(): Promise<BattleResult> {
    const existing = this.battle.getResult();
    if (existing) return Promise.resolve(existing);
    if (this.engineError !== null) return Promise.reject(this.engineError);
    return new Promise((resolve, reject) => {
      this.resultResolvers.push(resolve);
      this.resultRejecters.push(reject);
    });
  }

  stop(): void {
    if (this.loopTimer) clearTimeout(this.loopTimer);
    this.loopTimer = null;
    this.closeMemoryWindow();
    for (const timer of this.handshakeTimers.values()) clearTimeout(timer);
    this.handshakeTimers.clear();
    for (const ws of this.states.keys()) ws.close();
    if (this.ownsWss) this.wss.close();
  }
}
