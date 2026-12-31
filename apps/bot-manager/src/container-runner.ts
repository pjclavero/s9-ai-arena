/**
 * E6 · bot-manager — sandbox de ejecución de bots (T6.2, tabla 18.2).
 *
 * DOS CAPAS (honestidad de entorno, el usuario de desarrollo SIN grupo docker):
 *   - DockerContainerRunner: implementación REAL con los flags EXACTOS de la tabla 18.2.
 *     `buildRunArgs()` es una función PURA (probada con tests reales sobre el array de
 *     flags) y `analyzeInspect()` interpreta la salida real de `docker inspect` (probada
 *     contra un JSON de inspect representativo). Lanzar contenedores de verdad queda
 *     PENDIENTE de un entorno con Docker.
 *   - SandboxSpec / SecurityPosture: contrato de seguridad que el motor/orquestador exige
 *     antes de considerar "sano" un contenedor. `assertCompliant()` rechaza cualquier
 *     configuración que no cumpla los controles.
 *
 * Un análisis estático NO sustituye a esto (ver static-analysis.ts): el bot es código
 * arbitrario ejecutándose; el aislamiento tiene que ser del PROCESO/kernel, no del texto.
 */

import { assertRealDigest } from "./digest-guard.js";

export interface ContainerLimits {
  /** Cuota de CPU (nº de núcleos, p. ej. 0.5). */
  cpus: number;
  /** RAM máxima en bytes (hard limit). */
  memoryBytes: number;
  /** Máximo de PIDs (anti fork-bomb). */
  pids: number;
  /** Tamaño de /tmp (tmpfs) en bytes. */
  tmpfsBytes: number;
  /** Deadline de arranque en ms. */
  startupDeadlineMs: number;
}

export const DEFAULT_LIMITS: ContainerLimits = {
  cpus: 0.5,
  memoryBytes: 256 * 1024 * 1024,
  pids: 64,
  tmpfsBytes: 32 * 1024 * 1024,
  startupDeadlineMs: 5000,
};

export interface SandboxSpec {
  /** Imagen del runtime FIJADA POR DIGEST (nunca tag mutable). Ver T6.3. */
  imageDigest: string; // p. ej. "arena/bot-runtime-python@sha256:..."
  botId: string;
  version: number;
  battleId: string;
  /** Red interna del motor. Sin DNS externo, sin Internet. */
  network: string; // "arena"
  /** Endpoint del motor al que puede hablar el bot. */
  engineEndpoint: string;
  /** Variables de entorno (NUNCA secretos). */
  env: Record<string, string>;
  limits: ContainerLimits;
  /** Ruta al perfil seccomp restrictivo. */
  seccompProfilePath: string;
  /**
   * DEV-A · TD-001 · Argumentos tras el ENTRYPOINT de la imagen de runtime
   * (`python`/`node`): el bootstrap que descarga y arranca el código de usuario
   * (ver bot-launch.ts). Sin él se usa el CMD de la imagen (bots horneados).
   */
  cmd?: string[];
  /** Borrar el contenedor al pararse (HostConfig.AutoRemove). */
  autoRemove?: boolean;
  /**
   * OLA2-MF · labels del contenedor (NUNCA en el espacio `s9.*`, reservado al
   * proxy). Las de batalla (`arena.battle-id`, `arena.battle-owner`,
   * `arena.role`) permiten al reconciliador encontrar lo que dejó una batalla.
   */
  labels?: Record<string, string>;
}

/**
 * OLA2-MF · labels de ciclo de vida de batalla. Prefijo `arena.` (el proxy
 * prohíbe al cliente cualquier `s9.*`). Valores: ids opacos, nunca secretos.
 */
export const LABEL_BATTLE_ID = "arena.battle-id";
export const LABEL_BATTLE_OWNER = "arena.battle-owner";
export const LABEL_ROLE = "arena.role";
export const ROLE_BATTLE_BOT = "battle-bot";

/** Labels de un contenedor de bot de batalla (valores saneados a lo que Docker admite). */
export function battleLabels(battleId: string, owner?: string | null): Record<string, string> {
  const clean = (v: string) => v.replace(/[^A-Za-z0-9_.:@-]/g, "-").slice(0, 200);
  return {
    [LABEL_ROLE]: ROLE_BATTLE_BOT,
    [LABEL_BATTLE_ID]: clean(battleId),
    ...(owner ? { [LABEL_BATTLE_OWNER]: clean(owner) } : {}),
  };
}

/** Contenedor gestionado visto por un listado (lo mínimo para reconciliar). */
export interface ManagedContainer {
  id: string;
  labels: Record<string, string>;
  /** `created` | `running` | `exited` | `paused` | `restarting` | `removing` | `dead`. */
  state: string;
  /** Epoch ms de creación (Docker `Created`, segundos → ms). */
  createdAtMs: number;
}

/** Estado de ejecución de un contenedor (de `docker inspect`). */
export interface ContainerRunState {
  running: boolean;
  exitCode: number | null;
  oomKilled: boolean;
  /** El contenedor ya no existe (p. ej. AutoRemove tras salir). */
  gone: boolean;
  /** Instante (ms epoch) en que la Engine arrancó el proceso (State.StartedAt). */
  startedAtMs?: number;
}

/** Traduce `GET /containers/{id}/json` (o un 404) a ContainerRunState. */
export function runStateFromInspect(status: number, inspectJson: unknown): ContainerRunState | null {
  if (status === 404) return { running: false, exitCode: null, oomKilled: false, gone: true };
  if (status !== 200) return null;
  const c = (Array.isArray(inspectJson) ? inspectJson[0] : inspectJson) as { State?: Record<string, unknown> } | null;
  const st = c?.State;
  if (!st || typeof st !== "object") return null;
  const started = typeof st.StartedAt === "string" ? Date.parse(st.StartedAt) : NaN;
  return {
    running: st.Running === true,
    exitCode: typeof st.ExitCode === "number" ? st.ExitCode : null,
    oomKilled: st.OOMKilled === true,
    gone: false,
    ...(Number.isFinite(started) && started > 0 ? { startedAtMs: started } : {}),
  };
}

/** Postura de seguridad normalizada, para inspección/aserción. */
export interface SecurityPosture {
  user: string; // no root
  capDropAll: boolean;
  readonlyRootfs: boolean;
  noNewPrivileges: boolean;
  seccompProfile: string | null; // no "unconfined"
  networks: string[];
  hasExternalDns: boolean;
  tmpfsMounts: string[];
  mountsDockerSock: boolean;
  privileged: boolean;
  bindMounts: string[]; // fuera de tmpfs: debería estar vacío (sin secretos)
  limits: Partial<ContainerLimits>;
}

export interface StopOptions {
  /**
   * Segundos entre el SIGTERM y el SIGKILL que aplica la Engine (`?t=`). 0 =
   * KILL inmediato. Sin valor, el del runner (5 s en el de producción).
   */
  timeoutSeconds?: number;
}

export interface ContainerHandle {
  id: string;
  stop(opts?: StopOptions): Promise<void>;
  /**
   * OLA2-MF · borra el contenedor (forzado: si siguiera vivo, la Engine lo mata).
   * 404 = ya no existe (AutoRemove) y cuenta como éxito. Opcional: un runner sin
   * borrado depende de AutoRemove y el teardown lo registra.
   */
  remove?(): Promise<void>;
  posture(): Promise<SecurityPosture>;
  /**
   * B10 (issue #9) · CPU consumida por el contenedor desde que arrancó, en
   * MILISEGUNDOS, o `null` si no se ha podido medir.
   *
   * OPCIONAL a propósito: un runner que no sepa medir (mocks de test, runners
   * futuros) simplemente no la implementa y el orquestador registra `null`.
   * Nunca se sustituye por una estimación: ver `cpuMsFromDockerStats`.
   */
  cpuMs?(): Promise<number | null>;
  /** DEV-A · estado de ejecución (salida, OOM). `null` si no se pudo medir. */
  state?(): Promise<ContainerRunState | null>;
}

/** Handle que SÍ sabe medir CPU (lo devuelve el runner de producción, B10). */
export interface MeasuredContainerHandle extends ContainerHandle {
  cpuMs(): Promise<number | null>;
}

export interface ContainerRunner {
  launch(spec: SandboxSpec): Promise<ContainerHandle>;
  /**
   * OLA2-MF · contenedores GESTIONADOS (los del proxy) que llevan TODAS estas
   * labels, parados incluidos. Opcional: sin él no hay reconciliador externo.
   */
  list?(labels: Record<string, string>): Promise<ManagedContainer[]>;
  /** OLA2-MF · borra (forzado) un contenedor gestionado por Id completo. 404 = éxito. */
  removeById?(id: string, battleId?: string): Promise<void>;
}

/**
 * Comprueba que una postura cumple TODOS los controles de la tabla 18.2 (vacío = cumple).
 *
 * R1.7 (ERR-SEC-02): la implementación vive en compliance.mjs (ESM plano) para que el
 * escáner del Compose (infrastructure/scripts/scan-compose.mjs) importe LA MISMA función
 * con `node` a secas: única fuente de verdad, sin allowlists paralelas. Aquí se
 * re-exporta sin cambio de API.
 */
export { complianceViolations, assertCompliant, compliantBasePosture } from "./compliance.mjs";

/**
 * B10 (issue #9) · Traduce la respuesta de `GET /containers/{id}/stats?stream=false`
 * (Docker Engine API) a milisegundos de CPU consumidos por el contenedor.
 *
 * QUÉ MIDE EXACTAMENTE (y qué NO):
 *  - `cpu_stats.cpu_usage.total_usage` es el tiempo de CPU ACUMULADO por TODOS los
 *    procesos del cgroup del contenedor desde que arrancó, en NANOSEGUNDOS
 *    (usuario + sistema; con cgroup v2 la Engine lo normaliza desde `usage_usec`).
 *    Es tiempo de CPU, no tiempo de pared: un bot bloqueado esperando el
 *    OBSERVATION del motor no suma nada aquí.
 *  - INCLUYE todo lo que el contenedor hace: arranque del intérprete, imports,
 *    el SDK, el WebSocket y el `decide()` del bot. NO es "tiempo de decisión"
 *    aislado; para eso haría falta instrumentar el SDK (fuera de alcance).
 *  - Es una lectura PUNTUAL: mide hasta el instante de la consulta. El
 *    orquestador la hace ANTES de parar los contenedores; lo que el bot gaste
 *    después (nada relevante: se le está matando) no se cuenta.
 *
 * HONESTIDAD (lo importante de este issue): cualquier respuesta que no traiga un
 * `total_usage` numérico ESTRICTAMENTE POSITIVO devuelve `null`, jamás 0 ni un
 * valor inventado. Docker responde 200 con la estructura a cero para un
 * contenedor ya parado o sin cgroup: ese 0 sería un número plausible y FALSO
 * (ningún contenedor que jugó una batalla consumió 0 ns de CPU), así que se
 * trata como "no medido".
 */
export function cpuMsFromDockerStats(statsJson: unknown): number | null {
  if (typeof statsJson !== "object" || statsJson === null) return null;
  const cpuStats = (statsJson as { cpu_stats?: unknown }).cpu_stats;
  if (typeof cpuStats !== "object" || cpuStats === null) return null;
  const usage = (cpuStats as { cpu_usage?: unknown }).cpu_usage;
  if (typeof usage !== "object" || usage === null) return null;
  const totalNs = (usage as { total_usage?: unknown }).total_usage;
  if (typeof totalNs !== "number" || !Number.isFinite(totalNs) || totalNs <= 0) return null;
  return totalNs / 1e6;
}

/**
 * Implementación Docker real. En una máquina con Docker, `launch()` haría spawn de
 * `docker run` con estos flags. Aquí exponemos `buildRunArgs()` (pura, testeable) y el
 * parser de `docker inspect`.
 */
export class DockerContainerRunner implements ContainerRunner {
  constructor(private dockerBin = "docker") {}

  /** Flags EXACTOS de la tabla 18.2. */
  static buildRunArgs(spec: SandboxSpec, name: string): string[] {
    // Guard issue #12: nunca componer un `docker run` sobre un digest placeholder.
    assertRealDigest(spec.imageDigest, `imagen de runtime para ${spec.botId} v${spec.version}`);
    const l = spec.limits;
    return [
      "run",
      "--name",
      name,
      "--detach",
      // no root, sin privilegios nuevos
      "--user",
      "10001:10001",
      "--security-opt",
      "no-new-privileges",
      // todas las capabilities eliminadas
      "--cap-drop",
      "ALL",
      // seccomp restrictivo (NO unconfined)
      "--security-opt",
      `seccomp=${spec.seccompProfilePath}`,
      // filesystem de solo lectura + /tmp limitado por tamaño
      "--read-only",
      "--tmpfs",
      `/tmp:rw,noexec,nosuid,nodev,size=${l.tmpfsBytes}`,
      // red SOLO arena, sin DNS externo, sin Internet
      "--network",
      spec.network,
      "--dns",
      "0.0.0.0",
      // límites estrictos de CPU, memoria y PIDs
      "--cpus",
      String(l.cpus),
      "--memory",
      String(l.memoryBytes),
      "--memory-swap",
      String(l.memoryBytes), // sin swap extra
      "--pids-limit",
      String(l.pids),
      // sin socket de Docker, sin secretos montados: simplemente NO se añade ningún -v
      // variables de entorno (sin secretos)
      ...Object.entries(spec.env).flatMap(([k, val]) => ["--env", `${k}=${val}`]),
      ...(spec.autoRemove ? ["--rm"] : []),
      ...Object.entries(spec.labels ?? {}).flatMap(([k, val]) => ["--label", `${k}=${val}`]),
      spec.imageDigest,
      ...(spec.cmd ?? []),
    ];
  }

  /** Interpreta la salida de `docker inspect <id>` (array con un objeto) en una postura. */
  static analyzeInspect(inspectJson: unknown): SecurityPosture {
    const c = Array.isArray(inspectJson) ? (inspectJson[0] as any) : (inspectJson as any);
    const hostConfig = c?.HostConfig ?? {};
    const config = c?.Config ?? {};
    const mounts: any[] = c?.Mounts ?? [];
    const secOpt: string[] = hostConfig.SecurityOpt ?? [];
    const seccomp = secOpt.find((o) => o.startsWith("seccomp="))?.slice("seccomp=".length) ?? null;
    const tmpfs = Object.keys(hostConfig.Tmpfs ?? {});
    const bindMounts = mounts.filter((m) => m.Type === "bind").map((m) => m.Source as string);
    const networks = Object.keys(c?.NetworkSettings?.Networks ?? {});
    return {
      user: config.User ?? "root",
      capDropAll: (hostConfig.CapDrop ?? []).map((s: string) => s.toUpperCase()).includes("ALL"),
      readonlyRootfs: hostConfig.ReadonlyRootfs === true,
      noNewPrivileges: secOpt.includes("no-new-privileges"),
      seccompProfile: seccomp,
      networks,
      hasExternalDns: (hostConfig.Dns ?? []).some((d: string) => d !== "0.0.0.0"),
      tmpfsMounts: tmpfs,
      mountsDockerSock: bindMounts.some((s) => s.includes("docker.sock")),
      privileged: hostConfig.Privileged === true,
      bindMounts,
      limits: {
        cpus: hostConfig.NanoCpus ? hostConfig.NanoCpus / 1e9 : undefined,
        memoryBytes: hostConfig.Memory || undefined,
        pids: hostConfig.PidsLimit || undefined,
      },
    };
  }

  async launch(_spec: SandboxSpec): Promise<ContainerHandle> {
    // Guard issue #12 ANTES de cualquier intento de lanzamiento: con digests
    // placeholder (000…0) el bot-manager se niega a lanzar bots.
    assertRealDigest(_spec.imageDigest, `imagen de runtime para ${_spec.botId} v${_spec.version}`);
    throw new Error(
      "DockerContainerRunner.launch: requiere un entorno con Docker (el usuario de desarrollo no está en el grupo docker). " +
        "Usa buildRunArgs()/analyzeInspect() para inspección, o SandboxProcessRunner en tests.",
    );
  }
}
