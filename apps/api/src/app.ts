/**
 * T7.2+ · Factoría de la app Express de la plataforma (API /api/v1, cap. 16).
 */
import express, { type NextFunction, type Request, type Response } from "express";
import type { Db } from "./db/connection.js";
import { ApiError } from "./errors.js";
import { requestContext, securityHeaders } from "./middleware/context.js";
import { authenticate } from "./middleware/authenticate.js";
import {
  SharedFailedLoginGuard,
  SharedRateLimiter,
  type LoginGuardLike,
  type RateLimiterLike,
} from "./middleware/shared-rate-limit.js";
import { limitFrom } from "./services/limits.js";
import {
  LIMIT_BOT_VERSIONS,
  LIMIT_LOGIN_FAILURES,
  LIMIT_LOGINS,
  LIMIT_REGISTRATIONS,
} from "../../../packages/system-settings/limit-settings.js";
import { authRoutes } from "./routes/auth.js";
import { accountRoutes } from "./routes/accounts.js";
import { userRoutes } from "./routes/users.js";
import { setupRoutes } from "./routes/setup.js";
import { recoveryKitRoutes } from "./routes/recovery-kit.js";
import { setupTokenSourceFromEnv, type SetupTokenSource } from "./services/setup-token.js";
import type { CreateAdminTestHooks } from "./services/create-admin.js";
import { teamRoutes, type TeamLimiters } from "./routes/teams.js";
import { botRoutes, buildRoutes } from "./routes/bots.js";
import { catalogRoutes } from "./routes/catalog.js";
import { adminRoutes } from "./routes/admin.js";
import { battleRoutes } from "./routes/battles.js";
import { battleRulesRoutes } from "./routes/battle-rules.js";
import { replayRoutes } from "./routes/replays.js";
import { battleRunConfigFromEnv, realBattleRunsCapability, type BattleRunConfig } from "./battle-run.js";
import { RuntimeSettingsStore } from "./runtime-settings.js";
import { runtimeSettingsRoutes } from "./routes/runtime-settings.js";
import { adminSettingsRoutes } from "./routes/admin-settings.js";
import { adminOperationsRoutes } from "./routes/admin-operations.js";
import { adminUsersRoutes } from "./routes/admin-users.js";
import { moderationRoutes } from "./routes/moderation.js";
import { adminReplaysRoutes } from "./routes/admin-replays.js";
import type { CleanupDeps } from "./replay-cleanup.js";
import type { ReplayAdminDeps } from "./replay-admin.js";
import { adminBattlesRoutes } from "./routes/admin-battles.js";
import { platformRulesRoutes } from "./routes/platform-rules.js";
import { adminBackupsRoutes } from "./routes/admin-backups.js";
import { adminMaintenanceRoutes } from "./routes/admin-maintenance.js";
import { maintenanceGate } from "./middleware/maintenance.js";
import { adminOverviewRoutes } from "./routes/admin-overview.js";
import type { AdminOverviewDeps } from "./services/admin-overview.js";
import type { PlatformCheckDeps } from "./services/platform-checks.js";
import { SYSTEM_SETTINGS_REGISTRY, type SettingsRegistry } from "../../../packages/system-settings/registry.js";
import { MetricsRegistry, metricsEnabledFromEnv, metricsMiddleware } from "./metrics.js";
import { standingsRoutes } from "./routes/standings.js";
// v1x:A · temporadas
import { seasonRoutes } from "./routes/seasons.js";
import { championshipRoutes } from "./routes/championships.js";
import { championReviewRoutes } from "./routes/champion-review.js";
// v1x:B · reglamento
import { ruleTemplateRoutes } from "./routes/rule-templates.js";
// v1x:C · Elo
import { ratingRoutes } from "./routes/ratings.js";
// v1x:D · alineaciones
import { lineupRoutes } from "./routes/lineups.js";
// v1x:E · mapas y despliegue
import { deploymentRoutes } from "./routes/deployment.js";
// v1x:F · memoria
import { memoryRoutes } from "./routes/memory.js";
import { tournamentRoutes } from "./routes/tournaments.js";
import { mapRoutes } from "./routes/maps.js";
import { systemRoutes } from "./routes/system.js";
import { DEFAULT_ANON_QUOTA, type AnonQuotaConfig } from "./middleware/anon-quota.js";
import { resolveTrustProxyHops } from "./middleware/proxy-trust.js";
import type { BotManagerClient } from "./services/bot-manager.js";
import { QueueBotManager } from "./services/bot-manager.js";
import { keyRoutes } from "./routes/keys.js";
import { streamingRoutes } from "./routes/streaming.js";
import { recordingRoutes } from "./routes/recordings.js";
import { recordingsDirFromEnv } from "./services/recordings.js";
import { streamerClientFromEnv, type StreamerClient } from "./services/streamer-client.js";
import type { BotBuildLimiters } from "./routes/bots.js";

export interface AppConfig {
  db: Db;
  corsOrigin?: string;
  loginGuard?: LoginGuardLike;
  /** R2.4: inyectable en tests (límite bajo) — por defecto 60 refresh/min por IP. */
  refreshLimiter?: RateLimiterLike;
  /** V1-B · guard del cambio de contraseña (por defecto SharedFailedLoginGuard, 5 fallos). */
  passwordChangeGuard?: LoginGuardLike;
  /**
   * Cliente del pipeline de builds. Por defecto (R2.5 · ERR-SEC-12), el ENCOLADOR
   * real: submitBotVersion persiste el trabajo en la tabla `jobs` y responde 202;
   * el pipeline de E6 corre en el worker del bot-manager (build-worker), NUNCA en
   * el proceso de la API. Ese worker sigue fallando cerrado sin sandbox
   * (R1.5 · ERR-SEC-03): rechaza como "no verificable" en vez de validar.
   */
  botManager?: BotManagerClient;
  /** Cuota de uso anónimo de los endpoints públicos (T7.5). */
  anonQuota?: AnonQuotaConfig;
  /**
   * Saltos de proxy de confianza delante de la API (R1.8 · ERR-SEC-05).
   * Por defecto se resuelve de TRUST_PROXY_HOPS (0 si no está definida: sin
   * proxy declarado no se cree ninguna X-Forwarded-For — falla cerrado).
   * Nunca `trust proxy: true` genérico: siempre un número ACOTADO de saltos.
   */
  trustProxyHops?: number;
  /** Limitadores por usuario de creación de versiones/builds (R2.5 · ERR-SEC-12). */
  buildLimiters?: BotBuildLimiters;
  /** Limitadores de registro/login; por defecto, compartidos en BD (ERR-SEC-14). */
  registerLimiter?: RateLimiterLike;
  loginLimiter?: RateLimiterLike;
  /**
   * R6.2/R9-B · Config de ejecución containerizada REAL. Por defecto se resuelve del
   * entorno (apagado salvo S9_ENABLE_REAL_BATTLE_RUNS=1) y SIN runner cableado (→ 503
   * runner_unavailable hasta el paso en producción). El launcher se inyecta aquí; la API nunca
   * llama a Docker. En tests se inyecta un launcher fake.
   */
  realBattleRuns?: BattleRunConfig;
  /**
   * R11 · Capability del slice mínimo de espectador público (S9_PUBLIC_SPECTATE_ENABLED,
   * apagada por defecto). Inyectable en tests; en producción se resuelve del entorno.
   */
  publicSpectateEnabled?: boolean;
  /**
   * R11 · Capability de acceso público a replay/batalla finalizada
   * (S9_PUBLIC_REPLAYS_ENABLED, apagada por defecto). Inyectable en tests; en
   * producción se resuelve del entorno. Independiente de publicSpectateEnabled:
   * gatea /public/replays* (batallas `finished`), no /public/battles/live
   * (batallas `running`).
   */
  publicReplaysEnabled?: boolean;
  /**
   * MG · Ajustes de runtime persistidos (fuente ÚNICA de los dos flags públicos). En
   * producción lo crea server.ts (con bootstrap desde el entorno, cargado y con
   * refresco periódico). Sin él, se crea uno cuyos valores iniciales son
   * `publicSpectateEnabled`/`publicReplaysEnabled` (o el entorno) y que SÓLO cambia
   * por PATCH /admin/settings/public-access o llamando a `refresh()`.
   */
  runtimeSettings?: RuntimeSettingsStore;
  /**
   * N1 · Capability de métricas Prometheus (S9_METRICS_ENABLED, apagada por
   * defecto). Con la flag apagada, GET /metrics ni se monta ni se instala el
   * middleware de conteo (sin coste, sin superficie nueva). Inyectable en
   * tests; en producción se resuelve del entorno.
   */
  metricsEnabled?: boolean;
  /**
   * EQ5b · Administración → Streaming: cliente de la API interna de control del
   * streamer (por defecto, de STREAMER_CONTROL_URL) y clave PÚBLICA de sellado
   * (por defecto, de STREAM_SECRETS_PUBLIC_KEY_FILE). Inyectables en tests.
   */
  streamer?: StreamerClient;
  /**
   * ADM-1 · Registro de ajustes del sistema y entorno que actúa de techo duro (inyectables en
   * tests; en producción, el registro de código y `process.env`).
   */
  systemSettings?: { registry?: SettingsRegistry; env?: NodeJS.ProcessEnv };
  /** ADM-1 · Límite de intentos de `confirmAdminOperation` por admin (por defecto, compartido en BD). */
  adminConfirmLimiter?: RateLimiterLike;
  /** ADM-3 · Límite de `POST /auth/reset` (canje del token de recuperación) por IP; por defecto, compartido en BD. */
  resetLimiter?: RateLimiterLike;
  /** W-13 · Límite de `POST /auth/activate` (canje del enlace de activación) por IP; por defecto, compartido en BD. */
  activationLimiter?: RateLimiterLike;
  /** ADM-3 · Límite de acciones de usuarios con reautenticación (bloqueo, token) por admin; por defecto, en BD. */
  adminUsersLimiter?: RateLimiterLike;
  /** V1 · INVITACIÓN · comprobación del invitado e inscripciones con token (por usuario). */
  invitationLimiter?: RateLimiterLike;
  /** TD-041 · Límites de invitar a un equipo y de probar códigos (por usuario); por defecto, compartidos en BD. */
  teamLimiters?: TeamLimiters;
  /** V1 REPLAYS PR-6 · reloj y clave HMAC de la limpieza manual (sólo tests). */
  /** V1 REPLAYS PR-6/7/8 · reloj, clave del token, registro y raíz del volumen (sólo tests los sustituyen). */
  replayCleanup?: CleanupDeps & ReplayAdminDeps;
  /** V1 ADM-8 · Estado del sistema: sondas inyectables en tests (replay-service, backup, reloj, plazo). */
  overview?: Omit<AdminOverviewDeps, "streamer">;
  /** W-17 · Versiones y comprobaciones: reloj, entorno y lectura de versiones (sólo tests los sustituyen). */
  platformChecks?: PlatformCheckDeps;
  /** MB-045 · Carpeta de los MP4 (por defecto, `video` dentro de REPLAYS_DIR, montado en sólo lectura). */
  recordingsDir?: string;
  streamingPublicKey?: () => { pem: string; kid: string } | null;
  broadcastBaseUrl?: string;
  /**
   * V1 ADM-SETUP · asistente de primer arranque: fuente del token de instalación (por defecto el
   * secreto `SETUP_TOKEN_FILE` = /run/secrets/setup_token), limitadores y ganchos de test.
   */
  setup?: {
    tokenSource?: SetupTokenSource;
    ipLimiter?: RateLimiterLike;
    globalLimiter?: RateLimiterLike;
    testHooks?: CreateAdminTestHooks;
  };
  /** V1 ADM-SETUP · kit de recuperación del admin: limitadores del canje y guard de la regeneración. */
  recoveryKit?: {
    redeemIpLimiter?: RateLimiterLike;
    redeemGlobalLimiter?: RateLimiterLike;
    regenerateGuard?: LoginGuardLike;
    secondFactorGuard?: LoginGuardLike;
  };
}

export function createApp(cfg: AppConfig): express.Express {
  const app = express();
  // MG · fuente única de los flags públicos; se leen POR PETICIÓN (cambio en caliente).
  const runtimeSettings =
    cfg.runtimeSettings ??
    new RuntimeSettingsStore(cfg.db, {
      defaults: {
        publicSpectate: cfg.publicSpectateEnabled ?? false,
        publicReplays: cfg.publicReplaysEnabled ?? false,
      },
      // Sin store inyectado (sólo tests): los flags explícitos valen como lectura válida;
      // sin ellos, cerrado. Producción (server.ts) inyecta el store persistido y FAIL-CLOSED.
      fixed: true,
    });
  const visibility = runtimeSettings.getter;
  const spectateOn = () => visibility().publicSpectate;
  const replaysOn = () => visibility().publicReplays;
  app.disable("x-powered-by");
  // R1.8 · ERR-SEC-05: confianza de proxy ACOTADA al número de saltos reales
  // (gateway del stack = 1; proxy externo + gateway = 2). Con esto `req.ip` es la IP
  // real del cliente para la cuota anónima y la clave `${ip}|${email}` del
  // bloqueo de login, y una X-Forwarded-For inyectada desde fuera se descarta.
  app.set("trust proxy", cfg.trustProxyHops ?? resolveTrustProxyHops());
  app.use(express.json({ limit: "1mb" }));
  app.use(requestContext);

  // N1 · Métricas Prometheus (S9_METRICS_ENABLED, apagada por defecto): con la
  // flag apagada NO se instala el middleware de conteo (cero coste) y GET
  // /metrics no existe (cae en el 404 genérico, como si nunca se hubiera
  // implementado). Se monta pronto para contar también las respuestas que
  // cortan en middlewares tempranos (CORS, rate limit...).
  const metricsEnabled = cfg.metricsEnabled ?? metricsEnabledFromEnv();
  const metricsRegistry = new MetricsRegistry();
  if (metricsEnabled) {
    app.use(metricsMiddleware(metricsRegistry));
    app.get("/metrics", (_req: Request, res: Response) => {
      res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
      res.status(200).send(metricsRegistry.render());
    });
  }

  app.use(securityHeaders(cfg.corsOrigin ?? process.env.CORS_ORIGIN ?? "http://localhost:5173"));
  app.use(authenticate(cfg.db));
  // V1 ADM-6 · modo mantenimiento: con él activo, toda escritura (salvo sesión, el interruptor y «Backups») da 503.
  app.use(maintenanceGate(cfg.db));

  // R2.5 (ERR-SEC-14): guard y limitadores por defecto sobre api_usage — el estado
  // de bloqueo/contadores sobrevive a reinicios y se comparte entre réplicas.
  // W-20 · los topes de registro, inicio de sesión y versiones salen de Administración → Ajustes.
  const limit = (key: string) => limitFrom(cfg.db, key);
  const loginGuard = cfg.loginGuard ?? new SharedFailedLoginGuard(cfg.db, limit(LIMIT_LOGIN_FAILURES));
  app.use(
    authRoutes({
      db: cfg.db,
      loginGuard,
      // Límites holgados para uso normal, suficientes para frenar abuso por IP.
      registerLimiter:
        cfg.registerLimiter ??
        new SharedRateLimiter(cfg.db, "auth.register", { max: limit(LIMIT_REGISTRATIONS), windowMs: 60_000 }),
      loginLimiter:
        cfg.loginLimiter ?? new SharedRateLimiter(cfg.db, "auth.login", { max: limit(LIMIT_LOGINS), windowMs: 60_000 }),
      // R2.4 (ERR-SEC-08): el refresh emite credenciales → rate-limit propio por IP.
      refreshLimiter:
        cfg.refreshLimiter ?? new SharedRateLimiter(cfg.db, "auth.refresh", { max: 60, windowMs: 60_000 }),
      passwordChangeGuard: cfg.passwordChangeGuard,
      resetLimiter: cfg.resetLimiter,
    }),
  );
  // W-13 · registro abierto o cerrado, cuentas creadas por un administrador y su activación.
  app.use(
    accountRoutes(cfg.db, {
      // Como el registro: varias personas de la misma red pueden activar a la vez. El token es de 192 bits.
      activationLimiter:
        cfg.activationLimiter ?? new SharedRateLimiter(cfg.db, "auth.activate", { max: 30, windowMs: 60_000 }),
    }),
  );
  // V1 ADM-SETUP (D-OP-44) · primer arranque web y kit de recuperación del admin.
  app.use(
    setupRoutes({
      db: cfg.db,
      tokenSource: cfg.setup?.tokenSource ?? setupTokenSourceFromEnv(),
      ipLimiter:
        cfg.setup?.ipLimiter ?? new SharedRateLimiter(cfg.db, "setup.admin.ip", { max: 5, windowMs: 15 * 60_000 }),
      globalLimiter:
        cfg.setup?.globalLimiter ??
        new SharedRateLimiter(cfg.db, "setup.admin.all", { max: 20, windowMs: 60 * 60_000 }),
      testHooks: cfg.setup?.testHooks,
    }),
  );
  app.use(
    recoveryKitRoutes({
      db: cfg.db,
      redeemIpLimiter:
        cfg.recoveryKit?.redeemIpLimiter ??
        new SharedRateLimiter(cfg.db, "recovery_kit.redeem.ip", { max: 10, windowMs: 15 * 60_000 }),
      redeemGlobalLimiter:
        cfg.recoveryKit?.redeemGlobalLimiter ??
        new SharedRateLimiter(cfg.db, "recovery_kit.redeem.all", { max: 60, windowMs: 60 * 60_000 }),
      regenerateGuard: cfg.recoveryKit?.regenerateGuard ?? new SharedFailedLoginGuard(cfg.db, 5),
      secondFactorGuard: cfg.recoveryKit?.secondFactorGuard ?? new SharedFailedLoginGuard(cfg.db, 5),
    }),
  );
  const adminUsersLimiter =
    cfg.adminUsersLimiter ?? new SharedRateLimiter(cfg.db, "admin.users", { max: 20, windowMs: 5 * 60_000 });
  app.use(userRoutes(cfg.db, { actionLimiter: adminUsersLimiter }));
  app.use(teamRoutes(cfg.db, cfg.teamLimiters));
  // R2.5 (ERR-SEC-12): por defecto el ENCOLADOR real (tabla jobs): el pipeline de
  // builds corre en el worker del bot-manager, nunca aquí. El worker sigue fallando
  // cerrado sin sandbox verificado (R1.5 · ERR-SEC-03).
  app.use(
    botRoutes(
      cfg.db,
      cfg.botManager ?? new QueueBotManager(cfg.db),
      cfg.buildLimiters ?? {
        createVersion: new SharedRateLimiter(cfg.db, "bots.createVersion", {
          max: limit(LIMIT_BOT_VERSIONS),
          windowMs: 60 * 60_000,
        }),
        submit: new SharedRateLimiter(cfg.db, "bots.submitVersion", {
          max: limit(LIMIT_BOT_VERSIONS),
          windowMs: 60 * 60_000,
        }),
      },
    ),
  );
  app.use(buildRoutes(cfg.db));
  app.use(keyRoutes());
  app.use(catalogRoutes(cfg.db));
  app.use(platformRulesRoutes(cfg.db)); // W-19
  // V1 MOD-WEB + sesiones · suspender/reactivar versiones, importar/retirar catálogos, retirar mapas y cerrar las sesiones
  // de otra cuenta: reautenticación fuerte con el MISMO límite por actor que ADM-3 (claves `moderation:*`).
  app.use(moderationRoutes(cfg.db, { actionLimiter: adminUsersLimiter }));
  app.use(adminRoutes(cfg.db));
  const streamer = cfg.streamer ?? streamerClientFromEnv();
  app.use(runtimeSettingsRoutes(cfg.db, runtimeSettings, { streamerConfigured: streamer.configured }));
  // ADM-1 · ajustes del sistema y órdenes administrativas (sólo admin).
  app.use(
    adminSettingsRoutes(cfg.db, {
      registry: cfg.systemSettings?.registry ?? SYSTEM_SETTINGS_REGISTRY,
      env: cfg.systemSettings?.env,
      confirmLimiter:
        cfg.adminConfirmLimiter ??
        new SharedRateLimiter(cfg.db, "admin.settings.reauth", { max: 10, windowMs: 5 * 60_000 }),
    }),
  );
  app.use(
    adminOperationsRoutes(cfg.db, {
      actionLimiter: adminUsersLimiter,
      confirmLimiter:
        cfg.adminConfirmLimiter ?? new SharedRateLimiter(cfg.db, "admin.confirm", { max: 10, windowMs: 5 * 60_000 }),
    }),
  );
  // V1 REPLAYS PR-6 · limpieza manual del janitor (dry-run + confirmToken + reautenticación) y su estado.
  app.use(
    adminReplaysRoutes(cfg.db, {
      confirmLimiter:
        cfg.adminConfirmLimiter ??
        new SharedRateLimiter(cfg.db, "admin.replays.cleanup", { max: 10, windowMs: 5 * 60_000 }),
      ...(cfg.replayCleanup ?? {}),
    }),
  );
  // ADM-3 · usuarios (listado, bloqueo) y emisión del token de recuperación (sólo admin).
  app.use(
    adminUsersRoutes(cfg.db, {
      actionLimiter: adminUsersLimiter,
    }),
  );
  // ADM-4 · batallas y cola: ver, cancelar, reencolar/descartar `needs_review` y desatascar torneos (sólo admin).
  app.use(adminBattlesRoutes(cfg.db, { actionLimiter: adminUsersLimiter }));
  // ADM-6 · copias, ensayo de restauración, restauración viva y modo mantenimiento (sólo admin; aviso público).
  app.use(adminBackupsRoutes(cfg.db, { actionLimiter: adminUsersLimiter, streamer }));
  // V1 ADM-8 · Estado del sistema (sólo lectura): el mismo cliente del streamer que Administración → Streaming.
  app.use(adminOverviewRoutes(cfg.db, { ...(cfg.overview ?? {}), streamer }, cfg.platformChecks));
  // ADM-7 · reset previo a V1 (dry-run, confirmación con huella y frase, en modo mantenimiento; sólo admin).
  app.use(adminMaintenanceRoutes(cfg.db, { actionLimiter: adminUsersLimiter }));
  app.use(
    streamingRoutes(cfg.db, {
      streamer,
      visibility,
      publicKey: cfg.streamingPublicKey,
      broadcastBaseUrl: cfg.broadcastBaseUrl,
      setGauge: (n, v) => metricsRegistry.setGauge(n, v),
    }),
  );
  app.use(recordingRoutes(cfg.db, { streamer, dir: cfg.recordingsDir ?? recordingsDirFromEnv() }));
  const realBattleRuns = cfg.realBattleRuns ?? battleRunConfigFromEnv();
  // R-RULES · antes que battleRoutes: POST /battles/rules-check es una ruta fija.
  app.use(battleRulesRoutes(cfg.db));
  app.use(battleRoutes(cfg.db, cfg.anonQuota ?? DEFAULT_ANON_QUOTA, realBattleRuns, spectateOn, replaysOn));
  // PRC (TD-004) · replays para el navegador, con la política única de acceso.
  app.use(replayRoutes(cfg.db, cfg.anonQuota ?? DEFAULT_ANON_QUOTA, replaysOn));
  app.use(standingsRoutes(cfg.db));
  app.use(
    tournamentRoutes(cfg.db, visibility, {
      invitationLimiter:
        cfg.invitationLimiter ?? new SharedRateLimiter(cfg.db, "tournaments.invitation", { max: 60, windowMs: 60_000 }),
    }),
  );
  app.use(mapRoutes(cfg.db));
  // v1x:A · temporadas
  app.use(seasonRoutes(cfg.db, { actionLimiter: adminUsersLimiter }));
  app.use(championshipRoutes(cfg.db));
  app.use(championReviewRoutes(cfg.db, { actionLimiter: adminUsersLimiter }));
  // v1x:B · reglamento
  app.use(ruleTemplateRoutes(cfg.db));
  // v1x:C · Elo
  app.use(ratingRoutes(cfg.db));
  // v1x:D · alineaciones
  app.use(lineupRoutes(cfg.db));
  // v1x:E · mapas y despliegue
  app.use(deploymentRoutes(cfg.db, visibility));
  // v1x:F · memoria
  app.use(memoryRoutes(cfg.db));
  app.use(systemRoutes(cfg.db, realBattleRunsCapability(realBattleRuns), spectateOn, replaysOn));

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: "not_found", message: "Ruta no encontrada", correlationId: req.correlationId });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res
        .status(err.status)
        .json({ error: err.code, message: err.message, correlationId: req.correlationId, ...err.extra });
      return;
    }
    if (err && typeof err === "object" && (err as { type?: string }).type === "entity.parse.failed") {
      res.status(400).json({ error: "bad_request", message: "JSON inválido", correlationId: req.correlationId });
      return;
    }
    // v1x:F · una importación de memoria enorme es un error de quien la manda, no del servidor.
    if (err && typeof err === "object" && (err as { type?: string }).type === "entity.too.large") {
      res.status(413).json({
        error: "payload_too_large",
        message: "Lo que envías ocupa más de 1 MB y no se admite",
        correlationId: req.correlationId,
      });
      return;
    }
    // El `detail` de PostgreSQL copia la fila rechazada, con sus datos: no va al registro. Quedan código y regla.
    if (err && typeof err === "object" && "detail" in err) delete (err as { detail?: unknown }).detail;
    console.error(`[${req.correlationId}]`, err);
    res.status(500).json({ error: "internal", message: "Error interno", correlationId: req.correlationId });
  });

  return app;
}
