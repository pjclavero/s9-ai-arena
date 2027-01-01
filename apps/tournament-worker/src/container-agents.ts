/**
 * DEV-B · Driver de agentes de PRODUCCIÓN: el CÓDIGO REAL de cada bot, en su
 * contenedor del sandbox, conduce su vehículo (TD-002).
 *
 * Mismo esquema que `runContainerBattle` (bot-manager/container-battle.ts, R6.2),
 * pero sobre la batalla que ya preparó el engine-executor del worker (mapa REAL de
 * la BD, ruleset resuelto, loadout CONGELADO de cada bot, catálogo del torneo) en
 * vez de arquetipos y mapas-fixture:
 *
 *   1. `provider.openBattle()` abre el "host" de la batalla (contrato con DEV-A,
 *      `BattleLaunchHost`): opcionalmente un WebSocketServer propio que sirve
 *      también el artefacto firmado; si no, el ProtocolServer abre el suyo.
 *   2. Por cada vehículo: `host.plan()` dice QUÉ lanzar (imagen fijada por
 *      digest, env y cmd extra) y se lanza por el `ContainerRunner` inyectado
 *      (ProxyContainerRunner → s9-docker-proxy; nunca docker.sock).
 *   3. Se espera el handshake de TODOS y sólo entonces arranca el bucle (los
 *      agentes enganchados desde el tick 0, requisito del replay).
 *   4. Se comprueba la postura de cada contenedor con `complianceViolations`
 *      (tabla 18.2): una postura no conforme aborta la batalla (fail closed).
 *   5. Al terminar: CPU de cada contenedor (cgroup) ANTES de pararlo, replay del
 *      ProtocolServer y limpieza incondicional de contenedores y sockets.
 *
 * Clasificación de fallos (19.2), con los DOS relojes de TD-034
 * (apps/bot-manager/src/startup-clock.ts) por bot:
 *  - no se pudo lanzar un contenedor, o la plataforma no lo dejó `ready` en
 *    SANDBOX_STARTUP_TIMEOUT_MS (Docker lento, runtime/SDK ausente, artefacto no
 *    descargable) → infraestructura (`container_unavailable`, se reintenta);
 *  - el código del bot falla tras `ready` (excepción al importar, salida) →
 *    `SportingFailure(bot_crash)`; no llega al HELLO en BOT_EXECUTION_TIMEOUT_MS
 *    desde `ready` → `SportingFailure(bot_timeout)`;
 *  - sin señales del bootstrap (proveedor sin artefacto): ningún bot conectó →
 *    infraestructura; unos sí y otro no → `bot_crash` del ausente (como antes);
 *  - timeout global o pérdida de la reserva (signal) → se aborta y se limpia.
 */
import { ContainerCpuSampler } from "./cpu-sampler.js";
import { randomUUID } from "node:crypto";
import type { WebSocketServer } from "ws";
import {
  BATTLE_GUARD_FACTOR,
  CONTAINER_BATTLE_GRACE_MS,
  DEFAULT_TICK_INTERVAL_MS,
  maxBattleTicks,
  proportionalBattleGuardMs,
} from "../../../packages/game-rules/index.js";
import { protocolBotHandle } from "../../../packages/protocol/bot-handle.js";
import { ProtocolServer, type ExpectedBot } from "../../arena-engine/src/protocol-server.js";
import { DEFAULT_SECCOMP_PROFILE } from "../../bot-manager/src/container-battle.js";
import {
  DEFAULT_LIMITS,
  battleLabels,
  complianceViolations,
  type ContainerHandle,
  type ContainerLimits,
  type ContainerRunner,
  type SandboxSpec,
} from "../../bot-manager/src/container-runner.js";
import {
  DEFAULT_STARTUP_TIMEOUTS,
  SandboxLaunchError,
  awaitAgentReady,
  launchWithinStartup,
  type BootstrapSignals,
  type StartupResult,
  type StartupTimeouts,
} from "../../bot-manager/src/startup-clock.js";
import type { AgentDriver, AgentDriverInput, AgentDriverOutput } from "./engine-executor.js";
import { InfrastructureFailure, SportingFailure } from "./errors.js";
import { containerDiagnostics, type BotContainerDiagnostics, type BotRunDiagnostics } from "./bot-diagnostics.js";
import {
  BattleResourceRegistry,
  defaultBattleResources,
  terminateContainer,
  withinDeadline,
} from "./battle-resources.js";

/**
 * G2 · MF_LAUNCH_TIMEOUT_CLEANUP · cuánto espera el teardown a un lanzamiento EN VUELO
 * (el runner aún no devolvió el handle). Antes eran 30 s fijos y, si vencían, el recurso
 * quedaba `failed` para siempre (el reaper volvía a esperar 30 s en cada pasada).
 */
export const DEFAULT_LAUNCH_IN_FLIGHT_WAIT_MS = 5_000;
/** Plazo de la limpieza de un contenedor que llega TARDE (parar + borrar). */
const LATE_DISPOSE_DEADLINE_MS = 30_000;
/** Plazo del borrado forzado de un contenedor en el teardown. */
export const REMOVE_DEADLINE_MS = 15_000;
/**
 * Plazo de las lecturas de diagnóstico al ACABAR la batalla (última muestra de CPU, estado
 * del contenedor al desconectarse). Van antes del teardown: sin plazo, un proxy colgado
 * impedía llegar al `finally` que lo ejecuta. G2 · ronda 2 (P2-1).
 */
export const FINAL_DIAGNOSTICS_DEADLINE_MS = 2_000;
/** Plazo de la inspección de postura de un contenedor (sin respuesta = fallo de infraestructura). */
export const POSTURE_DEADLINE_MS = 10_000;

/** Qué arrancar para UN bot (lo decide el proveedor; contrato con DEV-A). */
export interface BotLaunchPlan {
  /** Imagen FIJADA POR DIGEST (`name@sha256:<64hex>`): runtime de DIGESTS.lock o imagen por versión. */
  imageDigest: string;
  /** Variables extra (p. ej. ARTIFACT_URL/ARTIFACT_TOKEN/ARTIFACT_SHA256). Nunca secretos de plataforma. */
  env?: Record<string, string>;
  /** Cmd del contenedor (bootstrap del runtime), si el runner lo soporta. */
  cmd?: string[];
  /** Borrar el contenedor al pararse (HostConfig.AutoRemove): el proxy no tiene DELETE. */
  autoRemove?: boolean;
  /**
   * TD-034 · señales del bootstrap de ESTE bot (descarga, `ready`, informes de
   * fallo). Con ellas se aplican los dos relojes; sin ellas, el plazo único
   * `connectTimeoutMs` y la clasificación anterior.
   */
  startup?: BootstrapSignals;
}

/** Lo que el host de una batalla sabe hacer (contrato B↔A, ver COORD.md). */
export interface BattleLaunchHost {
  /** WebSocketServer compartido (HTTP del artefacto + WS del protocolo en el mismo puerto). */
  wss?: WebSocketServer;
  /** Puerto de `wss` (obligatorio si hay `wss`). */
  port?: number;
  plan(bot: {
    botId: string;
    version: number;
    vehicleId: string;
    /** Identificador del cable (HELLO) que usará el contenedor (`BOT_ID`). */
    wireBotId: string;
    battleToken: string;
    /** `ws://<engineHost>:<port>` que recibirá el contenedor como WS_URL. */
    wsUrl: string;
  }): Promise<BotLaunchPlan>;
  close(): Promise<void> | void;
}

export interface BotLaunchProvider {
  openBattle(battleId: string): Promise<BattleLaunchHost>;
}

export interface ContainerAgentsOptions {
  runner: ContainerRunner;
  provider: BotLaunchProvider;
  /** Red de los bots (compliance exige literalmente "arena"). */
  network: string;
  /** Host de ESTE proceso alcanzable desde `network` (p. ej. el nombre del servicio). */
  engineHost: string;
  /**
   * Límites de cada contenedor de bot. V1 ADM-2 · también una FUNCIÓN (`worker.bots.*` en caliente): se lee UNA vez
   * al arrancar la batalla, así todos sus bots reciben el mismo valor y una batalla en curso conserva el suyo.
   */
  limits?: ContainerLimits | (() => ContainerLimits);
  seccompProfilePath?: string;
  /** ms reales por tick; por defecto el ritmo real del motor (~34 ms). */
  tickIntervalMs?: number;
  /**
   * TD-034 · los dos relojes del arranque por bot (startupTimeoutsFromEnv en
   * main.ts). Def. DEFAULT_STARTUP_TIMEOUTS (30000 / 5000 ms).
   */
  timeouts?: StartupTimeouts;
  /**
   * Plazo ÚNICO del handshake, SÓLO para proveedores sin señales del bootstrap
   * (`plan.startup` ausente). Def. sandboxStartupMs + botExecutionMs. Con
   * señales (producción) no se usa: mandan `timeouts`.
   */
  connectTimeoutMs?: number;
  /** Margen FIJO de arranque/cierre del guard global. Def. 15 s. */
  graceMs?: number;
  /**
   * Factor PROPORCIONAL del guard sobre la duración teórica (`ticks × ms`), calculada
   * con las reglas reales del modo (`maxBattleTicks`). Def. BATTLE_GUARD_FACTOR (1,25).
   */
  guardFactor?: number | (() => number);
  /** Cada cuánto se muestrea la CPU de los contenedores durante la batalla. Def. 2000 ms, acotado a [1000, 10000] (cpu-sampler.ts). */
  cpuSampleMs?: number;
  /** OLA2-MF · registro de recursos de batalla (def. el del proceso). */
  resources?: BattleResourceRegistry;
  /** OLA2-MF · gracia TERM→KILL de cada contenedor en el teardown (s). Def. 5. */
  termGraceS?: number;
  /** G2 · espera máxima del teardown a un lanzamiento en vuelo (ms). Def. DEFAULT_LAUNCH_IN_FLIGHT_WAIT_MS. */
  launchInFlightWaitMs?: number;
}

export function containerAgents(opts: ContainerAgentsOptions): AgentDriver {
  return {
    kind: "container",
    async run(input: AgentDriverInput): Promise<AgentDriverOutput> {
      const { engine, vehicles, signal } = input;
      if (signal?.aborted) throw new Error(`batalla abortada antes de lanzar: ${String(signal.reason)}`);
      const tickIntervalMs = opts.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
      const timeouts = opts.timeouts ?? DEFAULT_STARTUP_TIMEOUTS;
      // OLA2-MF · todo lo que se crea aquí se REGISTRA bajo el battleId en cuanto
      // existe; el `finally` lo libera con el teardown único (scope "agents") y la
      // orquestación lo repite sin scope (idempotente).
      const res = opts.resources ?? defaultBattleResources;
      const battleId = input.battleId;
      const SCOPE = "agents";
      const termGraceS = opts.termGraceS ?? 5;
      const inFlightWaitMs = opts.launchInFlightWaitMs ?? DEFAULT_LAUNCH_IN_FLIGHT_WAIT_MS;
      // V1 ADM-2 · límites de bots y factor del tope de tiempo: una sola lectura por batalla, al arrancarla.
      const botLimits = typeof opts.limits === "function" ? opts.limits() : (opts.limits ?? DEFAULT_LIMITS);
      const guardFactor =
        typeof opts.guardFactor === "function" ? opts.guardFactor() : (opts.guardFactor ?? BATTLE_GUARD_FACTOR);

      let host: BattleLaunchHost;
      try {
        host = await opts.provider.openBattle(input.battleId);
      } catch (err) {
        throw new InfrastructureFailure(
          "container_unavailable",
          `no se pudo abrir el host de la batalla: ${String(err)}`,
        );
      }
      res.register(battleId, {
        kind: "sandbox_host",
        phase: "terminate",
        scope: SCOPE,
        release: () => Promise.resolve(host.close()),
      });

      const wire = vehicles.map((_v, i) => protocolBotHandle(i));
      const expected: ExpectedBot[] = vehicles.map((v, i) => ({
        botId: wire[i],
        vehicleId: v.vehicleId,
        battleToken: randomUUID(),
      }));
      const server = new ProtocolServer({
        battle: engine,
        catalogVersion: input.catalogVersion,
        expected,
        ...(host.wss ? { wss: host.wss } : { port: 0 }),
        tickIntervalMs,
        decisionDeadlineMs: Math.max(80, tickIntervalMs * 6),
        // Conexión → HELLO: tramo del bot (TD-034).
        handshakeTimeoutMs: timeouts.botExecutionMs,
        ...(input.memory ? { memory: memoryByVehicle(vehicles, input.memory) } : {}),
      });
      // Parar el ProtocolServer = dejar de generar ticks/observaciones y cerrar
      // las conexiones de los bots (fase 1 del teardown).
      res.register(battleId, {
        kind: "protocol_server",
        phase: "stop_generation",
        scope: SCOPE,
        release: () => server.stop(),
      });
      const port = host.wss ? host.port : server.port;
      if (!port) {
        await res.cleanupBattleResources(battleId, "FAILED", { scope: SCOPE });
        throw new InfrastructureFailure("container_unavailable", "el host de la batalla no declaró puerto");
      }
      const wsUrl = `ws://${opts.engineHost}:${port}`;
      const handles: (ContainerHandle | null)[] = vehicles.map(() => null);
      const plans: (BotLaunchPlan | null)[] = vehicles.map(() => null);
      const launchRequestedAt: number[] = vehicles.map(() => 0);
      const launchedAt: number[] = vehicles.map(() => 0);
      let guard: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      let cpuSampler: ReturnType<typeof setInterval> | undefined;

      try {
        for (let i = 0; i < vehicles.length; i++) {
          // OLA2-MF · un aborto durante el arranque no espera al handshake.
          if (signal?.aborted) throw signal.reason ?? new Error("batalla abortada");
          const v = vehicles[i];
          let plan: BotLaunchPlan;
          try {
            plan = await host.plan({
              botId: v.botId,
              version: v.version,
              vehicleId: v.vehicleId,
              wireBotId: wire[i],
              battleToken: expected[i].battleToken,
              wsUrl,
            });
          } catch (err) {
            throw new InfrastructureFailure(
              "artifact_unavailable",
              `bot ${v.botId} v${v.version}: no se pudo resolver qué lanzar: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          plans[i] = plan;
          const spec: SandboxSpec = {
            imageDigest: plan.imageDigest,
            botId: v.botId,
            version: v.version,
            battleId: input.battleId,
            network: opts.network,
            engineEndpoint: wsUrl,
            env: { ...(plan.env ?? {}), WS_URL: wsUrl, BATTLE_TOKEN: expected[i].battleToken, BOT_ID: wire[i] },
            limits: botLimits,
            seccompProfilePath: opts.seccompProfilePath ?? DEFAULT_SECCOMP_PROFILE,
            ...(plan.cmd ? { cmd: plan.cmd } : {}),
            ...(plan.autoRemove ? { autoRemove: true } : {}),
            // OLA2-MF · identidad de batalla en el contenedor: el reaper la usa.
            labels: battleLabels(input.battleId, input.owner),
          };
          // Reloj de PLATAFORMA de este bot: arranca al PEDIR su contenedor.
          launchRequestedAt[i] = performance.now();
          // OLA2-MF · el lanzamiento EN VUELO ya es un recurso: si el reloj de
          // plataforma vence (o la batalla se aborta) antes de que el runner
          // devuelva el handle, el teardown espera ese handle y lo para y borra.
          let inFlight: Promise<ContainerHandle | null> | null = null;
          const instrumented: typeof opts.runner = {
            launch: (sp) => {
              const p = opts.runner.launch(sp);
              inFlight = p.then(
                (h) => h,
                () => null,
              );
              return p;
            },
          };
          // G2 · MF_LAUNCH_TIMEOUT_CLEANUP. Comportamiento del lanzamiento en vuelo en el teardown:
          //  - el runner devuelve el handle dentro de `inFlightWaitMs` ⇒ se para y se borra (released);
          //  - el lanzamiento falló ⇒ no existe nada (released);
          //  - no contesta ⇒ el recurso se DESPRENDE (`detached`): el registro no se queda con un
          //    `failed` eterno y el informe no es «limpio»; si el contenedor llega a existir
          //    después, `adoptLate` lo para y lo borra, y si eso falla lo REGISTRA (`container_late`, vivo y
          //    reintentable por el reaper). Fuera del proceso, el reaper lo ve por labels.
          const vid = v.vehicleId;
          const disposeLate = async (late: ContainerHandle) => {
            await terminateContainer(late, { termGraceS: 0, stopDeadlineMs: 5_000 }).catch(() => undefined);
            if (late.remove) await late.remove();
          };
          const adoptLate = (p: Promise<ContainerHandle | null>) => {
            void p.then(async (late) => {
              if (!late || handles.includes(late)) return;
              try {
                await withinDeadline(disposeLate(late), LATE_DISPOSE_DEADLINE_MS, "limpieza del contenedor tardío");
              } catch {
                res.register(battleId, {
                  kind: `container_late:${vid}`,
                  phase: "containers",
                  scope: SCOPE,
                  release: () => disposeLate(late),
                });
              }
            });
          };
          const forgetInFlight = res.register(battleId, {
            kind: "container_launch_in_flight",
            phase: "cancel_jobs",
            scope: SCOPE,
            deadlineMs: inFlightWaitMs + LATE_DISPOSE_DEADLINE_MS,
            release: async () => {
              const pending = inFlight as Promise<ContainerHandle | null> | null;
              if (!pending) return;
              const NO_ANSWER = Symbol("sin respuesta");
              let t: ReturnType<typeof setTimeout> | undefined;
              const late = await Promise.race([
                pending,
                new Promise<typeof NO_ANSWER>((r) => {
                  t = setTimeout(() => r(NO_ANSWER), inFlightWaitMs);
                  t.unref?.();
                }),
              ]).finally(() => t && clearTimeout(t));
              if (late === NO_ANSWER) {
                adoptLate(pending);
                return "detached" as const;
              }
              if (late && !handles.includes(late)) await disposeLate(late);
            },
          });
          try {
            // G2 · cancelación: un aborto durante el lanzamiento no espera al reloj de arranque;
            // el lanzamiento en vuelo lo resuelve el teardown (arriba).
            handles[i] = await untilAborted(
              launchWithinStartup(instrumented, spec, timeouts, launchRequestedAt[i]),
              signal,
            );
            forgetInFlight();
            const h = handles[i]!;
            const forgetTerminate = res.register(battleId, {
              kind: `container:${v.vehicleId}`,
              phase: "terminate",
              scope: SCOPE,
              release: async () => {
                try {
                  await terminateContainer(h, { termGraceS });
                } catch (err) {
                  // Si ya no corre (o ya no existe: lo borró la fase `containers`
                  // de un teardown anterior), la parada está hecha. G2: consulta acotada.
                  const st = h.state ? await withinDeadline(h.state(), 2_000, "state()").catch(() => null) : null;
                  if (st && (st.gone || !st.running)) return;
                  throw err;
                }
              },
            });
            if (h.remove) {
              res.register(battleId, {
                kind: `container_remove:${v.vehicleId}`,
                phase: "containers",
                scope: SCOPE,
                deadlineMs: REMOVE_DEADLINE_MS,
                // G2 · el borrado es FORZADO (la Engine mata lo que siga vivo): si se
                // borró, una parada que no contestó ya no es un recurso pendiente.
                release: async () => {
                  await h.remove!();
                  forgetTerminate();
                },
              });
            }
          } catch (err) {
            if (signal?.aborted && err === signal.reason) throw err;
            const reason = err instanceof SandboxLaunchError ? err.reason : "sandbox_start_failed";
            throw new InfrastructureFailure(
              "container_unavailable",
              `no se pudo lanzar el contenedor de ${v.botId} v${v.version}: ${err instanceof Error ? err.message : String(err)} [${reason}]`,
            );
          }
          launchedAt[i] = performance.now();
        }

        // Postura de seguridad REAL de cada contenedor (tabla 18.2): fail closed.
        for (let i = 0; i < handles.length; i++) {
          const posture = await withinDeadline(
            handles[i]!.posture(),
            POSTURE_DEADLINE_MS,
            "inspección de postura",
          ).catch((err: unknown) => {
            throw new InfrastructureFailure(
              "container_unavailable",
              `no se pudo inspeccionar el contenedor: ${String(err)}`,
            );
          });
          const violations = complianceViolations(posture);
          if (violations.length > 0) {
            throw new InfrastructureFailure(
              "container_unavailable",
              `postura de seguridad NO conforme del contenedor de ${vehicles[i].botId}: ${violations.join("; ")}`,
            );
          }
        }

        if (plans.every((p) => p?.startup)) {
          // TD-034 · dos relojes POR BOT, en paralelo, con señales reales.
          const results: StartupResult[] = await Promise.all(
            vehicles.map((v, i) => {
              const h = handles[i]!;
              return awaitAgentReady({
                timeouts,
                launchRequestedAt: launchRequestedAt[i],
                launchedAt: launchedAt[i],
                signals: plans[i]!.startup!,
                helloAt: () => server.helloAt(v.vehicleId),
                onHello: (cb) => server.onHello((vid) => vid === v.vehicleId && cb()),
                // G2 · ronda 2: cada consulta de estado del reloj de arranque, acotada.
                ...(h.state
                  ? {
                      containerState: () =>
                        withinDeadline(h.state!(), FINAL_DIAGNOSTICS_DEADLINE_MS, "state()").catch(() => null),
                    }
                  : {}),
              });
            }),
          );
          // La plataforma manda: si algún arranque falló por infraestructura, nadie
          // pierde por ello (se reintenta la batalla entera).
          const infra = results.findIndex((r) => r.ok === false && r.fault === "infrastructure");
          if (infra >= 0) {
            const r = results[infra] as Extract<StartupResult, { ok: false }>;
            throw new InfrastructureFailure(
              "container_unavailable",
              `[${r.reason}] ${vehicles[infra].botId} v${vehicles[infra].version}: ${r.detail}`,
            );
          }
          const culprit = results.findIndex((r) => r.ok === false);
          if (culprit >= 0) {
            const r = results[culprit] as Extract<StartupResult, { ok: false }>;
            throw new SportingFailure(
              r.reason === "bot_execution_timeout" ? "bot_timeout" : "bot_crash",
              vehicles[culprit].botId,
              `[${r.reason}] ${r.detail}`,
              "container",
              // UX-F (DEF-R4) · el motivo `hook` no se pierde en un `bot_crash` genérico.
              r.report?.kind === "hook" ? "hook_missing" : undefined,
            );
          }
        } else {
          try {
            await server.whenAllConnected(opts.connectTimeoutMs ?? timeouts.sandboxStartupMs + timeouts.botExecutionMs);
          } catch (err) {
            const connected = new Set(server.connectedVehicleIds());
            if (connected.size === 0) {
              throw new InfrastructureFailure(
                "container_unavailable",
                `ningún bot completó el handshake (¿red/host del motor?): ${String(err)}`,
              );
            }
            const absent = vehicles.find((v) => !connected.has(v.vehicleId))!;
            throw new SportingFailure(
              "bot_crash",
              absent.botId,
              "su contenedor arrancó pero no completó el handshake del protocolo",
              "container",
            );
          }
        }

        // CPU: el contador del cgroup es ACUMULADO y monótono, pero Docker lo
        // devuelve a cero en cuanto el contenedor termina — y el bot termina solo
        // al recibir SHUTDOWN, justo cuando la batalla acaba (medido en el E2E: la
        // lectura final llegaba siempre tarde, null). Se muestrea durante la
        // batalla y se guarda la última lectura positiva: es la CPU consumida
        // hasta esa muestra (cota inferior, nunca una estimación inventada).
        // Intervalo 2 s (acotado 1-10 s), una petición en vuelo por contenedor y
        // sólo contenedores vivos: ver cpu-sampler.ts.
        const cpuSamplerImpl = new ContainerCpuSampler(handles, opts.cpuSampleMs);
        const lastCpu = cpuSamplerImpl.last;
        const sampleCpu = () => cpuSamplerImpl.final();
        cpuSampler = cpuSamplerImpl.start();
        res.registerTimer(battleId, "cpu_sampler", cpuSampler, SCOPE);

        // UX-06 · si un bot se desconecta con la batalla en curso, se mira en ese
        // momento cómo está su contenedor (salida, OOM): al acabar ya no se sabría
        // (AutoRemove) o todos habrían salido por el SHUTDOWN.
        const containerAtDisconnect = new Map<number, Promise<BotContainerDiagnostics>>();
        const offDisconnect = server.onDisconnect((vid) => {
          const i = vehicles.findIndex((v) => v.vehicleId === vid);
          const h = i >= 0 ? handles[i] : null;
          if (!h?.state || containerAtDisconnect.has(i)) return;
          containerAtDisconnect.set(
            i,
            h.state().then(
              (st) => containerDiagnostics(st, true),
              () => containerDiagnostics(null, true),
            ),
          );
        });

        server.start();
        const overallMs = proportionalBattleGuardMs(
          maxBattleTicks(engine.config.ruleset),
          tickIntervalMs,
          opts.graceMs ?? CONTAINER_BATTLE_GRACE_MS,
          guardFactor,
        );
        const result = await Promise.race([
          server.waitForResult(),
          new Promise<never>((_r, reject) => {
            guard = setTimeout(
              () => reject(battleGuardFailure(overallMs, engine.tick, maxBattleTicks(engine.config.ruleset))),
              overallMs,
            );
            res.registerTimer(battleId, "battle_guard", guard, SCOPE);
          }),
          new Promise<never>((_r, reject) => {
            onAbort = () => reject(signal?.reason ?? new Error(`batalla abortada`));
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
        // V1 REPLAYS PR-3 · el replay ya no se recoge del motor: lo grabó el ReplayRecorder (sink) del ejecutor.
        offDisconnect();
        // v1x:F · acotado por el propio servidor; sin bots con memoria resuelve al momento. Un aborto lo corta `stop()`.
        const saved = input.memory ? await untilAborted(server.collectMemory(), signal) : {};

        // Última muestra (por si el contenedor aún vive) y se fija la medida.
        cpuSamplerImpl.stop();
        cpuSampler = undefined;
        await withinDeadline(sampleCpu(), FINAL_DIAGNOSTICS_DEADLINE_MS, "última muestra de CPU").catch(
          () => undefined, // muestra perdida: se queda la anterior (cota inferior)
        );
        const cpuMsByBot = new Map<string, number | null>();
        for (let i = 0; i < handles.length; i++) cpuMsByBot.set(vehicles[i].botId, lastCpu[i]);

        const proto = server.protocolDiagnostics();
        const diagnosticsByBot = new Map<string, BotRunDiagnostics>();
        for (let i = 0; i < vehicles.length; i++) {
          const atDisconnect = containerAtDisconnect.get(i);
          // UX-F (DEF-R4) · versión publicada sin hook: jugó (quieta), con aviso.
          const hookMissing = (plans[i]?.startup?.warnings?.() ?? []).some((w) => w.kind === "hook_missing");
          diagnosticsByBot.set(vehicles[i].botId, {
            schema: "bot-diagnostics/v1",
            startup: hookMissing ? { ok: true, warning: "hook_missing" } : { ok: true },
            ...(proto[vehicles[i].vehicleId] ? { protocol: proto[vehicles[i].vehicleId] } : {}),
            ...(atDisconnect
              ? {
                  container: await withinDeadline(
                    atDisconnect,
                    FINAL_DIAGNOSTICS_DEADLINE_MS,
                    "estado del contenedor al desconectarse",
                  ).catch(() => containerDiagnostics(null, true)),
                }
              : {}),
          });
        }
        return {
          result,
          cpuMsByBot: Object.fromEntries(cpuMsByBot),
          diagnosticsByBot: Object.fromEntries(diagnosticsByBot),
          ...(input.memory
            ? {
                memoryByBot: Object.fromEntries(
                  vehicles.filter((v) => Object.hasOwn(saved, v.vehicleId)).map((v) => [v.botId, saved[v.vehicleId]]),
                ),
              }
            : {}),
        };
      } finally {
        if (guard) clearTimeout(guard);
        if (cpuSampler) clearInterval(cpuSampler);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        // OLA2-MF · teardown único, sólo lo de esta capa (timers, servidor,
        // lanzamientos en vuelo, contenedores TERM→KILL y borrado, host).
        await res.cleanupBattleResources(battleId, "FAILED", { scope: SCOPE });
      }
    },
  };
}

/**
 * Fallo del guard global. Si el motor llegó a avanzar (`tick > 0`) la batalla ARRANCÓ y
 * jugó: es `battle_timeout`, no un fallo de arranque. Sin ningún tick jugado es lo que
 * el nombre dice, `engine_start_failure`. La clasificación del final decide SÓLO por el
 * código, nunca por el texto (el mensaje es para diagnóstico).
 */
export function battleGuardFailure(overallMs: number, tick: number, maxTicks: number): InfrastructureFailure {
  return tick > 0
    ? new InfrastructureFailure(
        "battle_timeout",
        `timeout global de la batalla tras ${overallMs} ms (jugó ${tick}/${maxTicks} ticks)`,
      )
    : new InfrastructureFailure(
        "engine_start_failure",
        `timeout global de la batalla tras ${overallMs} ms sin ningún tick jugado`,
      );
}

/** v1x:F · de botId (BD) a vehículo (motor). */
function memoryByVehicle(vehicles: AgentDriverInput["vehicles"], memory: NonNullable<AgentDriverInput["memory"]>) {
  return Object.fromEntries(
    vehicles.filter((v) => Object.hasOwn(memory, v.botId)).map((v) => [v.vehicleId, memory[v.botId]]),
  );
}

/** `p`, o rechazo con `signal.reason` en cuanto la batalla se aborta (sin esperar a `p`). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
