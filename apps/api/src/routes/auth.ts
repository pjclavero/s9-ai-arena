/**
 * T7.2 · Registro, login (Argon2id + TOTP), refresh con rotación, sesiones,
 * 2FA y recuperación de cuenta (extensión documentada: no elude el 2FA).
 */
import { Router } from "express";
import { randomBytes } from "node:crypto";
import type { Db } from "../db/connection.js";
import { defineOperation, defineExtension } from "../registry.js";
import { hashPassword, passwordPolicyViolation, verifyPassword } from "../auth/passwords.js";
import {
  ACCESS_TOKEN_TTL_S,
  REFRESH_ABSOLUTE_TTL_S,
  REFRESH_TOKEN_TTL_S,
  hashToken,
  newRefreshToken,
  signAccessToken,
} from "../auth/tokens.js";
import {
  TOTP_PERIOD_SECONDS,
  generateRecoveryCodes,
  generateTotpSecret,
  totpUri,
  verifyTotpDetailed,
} from "../auth/totp.js";
import { TOTP_ENROLLMENT_TTL_S, openTotpEnrollment, sealTotpEnrollment } from "../auth/totp-enrollment.js";
import { AtomicAttemptGuard } from "../auth/attempt-guard.js";
import { audit } from "../audit.js";
import { ApiError, badRequest, conflict, forbidden, notFound, tooMany, unauthorized } from "../errors.js";
import { rateLimit } from "../middleware/rate-limit.js";
import {
  SharedFailedLoginGuard,
  SharedRateLimiter,
  type LoginGuardLike,
  type RateLimiterLike,
} from "../middleware/shared-rate-limit.js";
import { userToJson } from "../serialize.js";
import { needsSecondFactor, requireTwoFactorOn } from "../services/two-factor.js";
import { sessionViewToJson } from "../auth/session-view.js";
import { ROLE_RANK } from "../openapi.js";
import { isUuid } from "../params.js";
import { redeemRecoveryToken } from "../services/account-recovery.js";
import { emailReservedByLink, emailTaken, insertUserAccount, isUniqueViolation } from "../services/pending-accounts.js";
import { requireRegistrationOpen } from "../services/registration.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * R3.7 (ERR-VIS-03) · Sesión persistente del panel: el refresh token viaja
 * además en una cookie httpOnly (inaccesible a JS). El navegador la reenvía en
 * POST /auth/refresh tras un F5, así el panel recupera la sesión sin guardar
 * ningún token en localStorage. El body con refreshToken sigue funcionando
 * (compatibilidad con clientes no-navegador); si vienen ambos, manda el body.
 */
const REFRESH_COOKIE = "s9_refresh";

export function refreshTokenFromCookie(req: { headers: Record<string, unknown> }): string | null {
  const header = req.headers["cookie"];
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === REFRESH_COOKIE) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

// V1 ADM-SETUP · exportada: el asistente de primer arranque deja la sesión iniciada (routes/setup.ts).
export function setRefreshCookie(
  res: { cookie: (n: string, v: string, o: Record<string, unknown>) => void },
  token: string,
  req: { secure?: boolean },
): void {
  res.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: req.secure === true, // tras el gateway TLS el proxy marca la conexión segura
    path: "/", // el panel llama vía /api/v1/auth/* reescrito por el proxy: path amplio a propósito
    maxAge: REFRESH_TOKEN_TTL_S * 1000,
  });
}

function clearRefreshCookie(res: { cookie: (n: string, v: string, o: Record<string, unknown>) => void }): void {
  res.cookie(REFRESH_COOKIE, "", { httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 });
}

export interface AuthDeps {
  db: Db;
  // R2.5 (ERR-SEC-14): contratos, no clases en memoria — en producción se
  // inyectan las variantes sobre api_usage, cuyo estado sobrevive a reinicios.
  loginGuard: LoginGuardLike;
  registerLimiter: RateLimiterLike;
  loginLimiter: RateLimiterLike;
  /** R2.4 (ERR-SEC-08): el refresh también se limita — es un endpoint de credenciales. */
  refreshLimiter: RateLimiterLike;
  /**
   * V1-B · guard de fuerza bruta del CAMBIO de contraseña (clave por usuario, no por IP: quien tiene un
   * access token robado intenta adivinar la contraseña actual). Más estricto que el del login: 5 fallos
   * ⇒ 15 min de bloqueo. Por defecto, persistente sobre api_usage.
   */
  passwordChangeGuard?: LoginGuardLike;
  /**
   * ACC-2FA · guard de fuerza bruta de la verificación en dos pasos (clave por usuario): confirmar el alta,
   * desactivarla y regenerar los códigos de recuperación. 5 intentos ⇒ 15 min de bloqueo. Persistente y con
   * reserva ATÓMICA del intento (REV-1): una ráfaga simultánea no evalúa más de 5.
   */
  twoFactorGuard?: AtomicAttemptGuard;
  /**
   * ADM-3 · límite de `POST /auth/reset` por IP (el canje del token de recuperación). Por defecto 10 cada 5 min,
   * persistente sobre api_usage. El token es de 192 bits: el límite frena el abuso, no una adivinación factible.
   */
  resetLimiter?: RateLimiterLike;
}

/** ACC-2FA · secreto TOTP y códigos de recuperación: ninguna caché (navegador, proxy) los guarda. */
const NO_STORE = "no-store";

/**
 * R2.4 (ERR-SEC-11) · Anti-enumeración: cuando el email NO existe se verifica la
 * contraseña contra este hash SEÑUELO de Argon2id, de modo que ambas ramas del
 * login pagan el mismo coste computacional y el tiempo de respuesta no delata si
 * la cuenta existe. El señuelo es aleatorio por proceso: nunca coincide con nada.
 */
const decoyHashPromise: Promise<string> = hashPassword(randomBytes(32).toString("base64url"));

// V1 ADM-SETUP · exportada para routes/setup.ts (misma sesión que el login).
export async function createSession(db: Db, userId: string, req: { headers: Record<string, unknown>; ip?: string }) {
  const { token, hash } = newRefreshToken();
  const now = Date.now();
  const [session] = await db("sessions")
    .insert({
      user_id: userId,
      refresh_token_hash: hash,
      user_agent: String(req.headers["user-agent"] ?? ""),
      ip: req.ip ?? null,
      expires_at: new Date(now + REFRESH_TOKEN_TTL_S * 1000),
      // R2.4 (ERR-SEC-08): tope ABSOLUTO de la familia; la rotación nunca lo mueve.
      absolute_expires_at: new Date(now + REFRESH_ABSOLUTE_TTL_S * 1000),
    })
    .returning("*");
  // Cabeza de la familia de refresh tokens (detección de reutilización, R2.4).
  await db("session_refresh_tokens").insert({ session_id: session.id, token_hash: hash });
  return {
    accessToken: signAccessToken({ sub: userId, sid: session.id }),
    refreshToken: token,
    expiresIn: ACCESS_TOKEN_TTL_S,
  };
}

/**
 * R2.4 · Reautenticación FUERTE para operaciones sensibles: contraseña + (si hay
 * 2FA activo) TOTP o código de recuperación. Un access token robado NO basta.
 */
export async function requireStrongReauth(
  db: Db,
  user: Record<string, unknown>,
  body: { password?: unknown; totp?: unknown },
): Promise<void> {
  if (typeof body.password !== "string" || !(await verifyPassword(String(user.password_hash), body.password))) {
    throw unauthorized("Reautenticación requerida: contraseña inválida");
  }
  if (await needsSecondFactor(db, user)) {
    const r = await verifySecondFactor(db, user, body.totp);
    if (r === "replay") throw totpReused();
    if (!r) throw unauthorized("Reautenticación requerida: código TOTP o de recuperación inválido");
  }
}

/** ACC-2FA (REV-5) · código TOTP válido pero ya usado: error PROPIO, que no cuenta como fuerza bruta. */
export const TOTP_REUSED_CODE = "totp_code_reused";
export function totpReused(): ApiError {
  return new ApiError(
    401,
    TOTP_REUSED_CODE,
    "Ese código ya se ha usado: espera al siguiente que muestre tu app (o usa un código de recuperación)",
  );
}
export function isTotpReused(e: unknown): boolean {
  return e instanceof ApiError && e.code === TOTP_REUSED_CODE;
}

/**
 * ACC-2FA · Segundo factor de un USO: un código TOTP vigente (que no se haya usado ya en su paso de 30 s)
 * o un código de recuperación (que se borra en la misma sentencia que lo acepta). Devuelve qué se usó, o
 * `null`. Ningún código sirve dos veces, tampoco con dos peticiones simultáneas.
 */
export async function verifySecondFactor(
  db: Db,
  user: Record<string, unknown>,
  code: unknown,
): Promise<"totp" | "recovery" | "replay" | null> {
  if (typeof code !== "string" || !code || code.length > 64 || !user.totp_secret) return null;
  const t = await consumeTotpCode(db, String(user.id), String(user.totp_secret), code);
  if (t === "ok") return "totp";
  if (t === "replay") return "replay";
  if (await consumeRecoveryCode(db, user, code)) return "recovery";
  return null;
}

/** Ruta de api_usage con el ÚLTIMO paso TOTP aceptado por usuario (anti-replay monótono, REV-4). */
export const TOTP_LAST_STEP_ROUTE = "auth.totp.last_step";
const TOTP_EPOCH = new Date(0);

/**
 * ACC-2FA · Verifica el código contra `secret` y, si vale, avanza el último paso aceptado del usuario en UNA
 * sentencia: `INSERT … ON CONFLICT DO UPDATE … WHERE último < paso RETURNING`. Sólo se acepta un paso
 * ESTRICTAMENTE posterior al último usado (REV-4: ni el mismo código ni uno anterior aún vigente), también con
 * peticiones simultáneas. `replay` = código válido pero de un paso ya superado (REV-5).
 */
async function consumeTotpCode(
  db: Db,
  userId: string,
  secret: string,
  code: string,
): Promise<"ok" | "replay" | "invalid"> {
  const r = await verifyTotpDetailed(code.replace(/\s+/g, ""), secret);
  if (!r.valid || typeof r.timeStep !== "number") return "invalid";
  const res = (await db.raw(
    `INSERT INTO api_usage (actor_key, route, window_start, count, expires_at)
     VALUES (?, ?, ?, ?, NULL)
     ON CONFLICT (actor_key, route, window_start) DO UPDATE SET count = EXCLUDED.count
       WHERE api_usage.count < EXCLUDED.count
     RETURNING id`,
    [`user:${userId}`, TOTP_LAST_STEP_ROUTE, TOTP_EPOCH, r.timeStep],
  )) as { rows: unknown[] };
  return res.rows.length === 1 ? "ok" : "replay";
}

/**
 * ACC-2FA (REV-3) · Estado de la cuenta al que se ata el token de alta: `users.updated_at`. Confirmar o
 * desactivar la 2FA (y cualquier cambio de la cuenta) lo mueve, así que un token ya usado, o emitido antes
 * de desactivar, deja de abrirse: es de un solo uso sin guardar nada.
 */
function accountStateOf(user: Record<string, unknown>): string {
  const u = user.updated_at;
  return u instanceof Date ? u.toISOString() : String(u ?? "");
}

/** R2.4 · Cambiar el estado del 2FA revoca TODAS las demás sesiones del usuario. */
export async function revokeOtherSessions(db: Db, userId: string, keepSessionId: string): Promise<number> {
  return db("sessions")
    .where({ user_id: userId })
    .whereNot({ id: keepSessionId })
    .whereNull("revoked_at")
    .update({ revoked_at: db.fn.now() });
}

export function authRoutes(deps: AuthDeps): Router {
  const { db, loginGuard } = deps;
  const passwordChangeGuard = deps.passwordChangeGuard ?? new SharedFailedLoginGuard(db, 5);
  const resetLimiter = deps.resetLimiter ?? new SharedRateLimiter(db, "auth.reset", { max: 10, windowMs: 5 * 60_000 });
  const twoFactorGuard = deps.twoFactorGuard ?? new AtomicAttemptGuard(db, 5);

  /**
   * ACC-2FA · Ejecuta una comprobación de credenciales bajo el guard de 2FA del usuario. El intento se
   * RESERVA de forma atómica ANTES de comprobar nada (REV-1): más allá del 5.º ⇒ 429 sin evaluar. Éxito ⇒
   * se libera el contador; repetir el código recién usado ⇒ se devuelve el intento (REV-5).
   */
  async function guarded2fa<T>(
    req: { ip?: string; correlationId?: string },
    userId: string,
    op: string,
    check: () => Promise<T>,
  ): Promise<T> {
    const key = `2fa|${userId}`;
    const slot = await twoFactorGuard.reserve(key);
    if (!slot.allowed) {
      if (slot.justBlocked) {
        await audit(db, {
          actorId: userId,
          action: "auth.2fa.blocked",
          target: `user:${userId}`,
          detail: { ip: req.ip, reason: "brute_force", op },
          correlationId: req.correlationId,
        });
      }
      throw tooMany("Demasiados intentos fallidos: bloqueo temporal");
    }
    try {
      const out = await check();
      await twoFactorGuard.release(key);
      return out;
    } catch (e) {
      if (isTotpReused(e)) await twoFactorGuard.refund(key);
      throw e;
    }
  }
  const router = Router();

  // ------------------------------------------------------------- register
  defineOperation(
    router,
    "register",
    async (req, res) => {
      await requireRegistrationOpen(db);
      const { email, password, displayName } = req.body ?? {};
      if (typeof email !== "string" || !EMAIL_RE.test(email)) throw badRequest("email inválido");
      const violation = passwordPolicyViolation(password, undefined, {
        email,
        displayName: typeof displayName === "string" ? displayName : null,
      });
      if (violation) throw badRequest(violation);
      if (typeof displayName !== "string" || !displayName || displayName.length > 48) {
        throw badRequest("displayName obligatorio (máx. 48)");
      }
      const normalized = email.toLowerCase();
      if (await db("users").where({ email: normalized }).first()) throw emailTaken();
      const passwordHash = await hashPassword(password);
      const user = await db
        .transaction(async (trx) => {
          const t = trx as unknown as Db;
          // Calcular la huella tarda: mientras, un administrador pudo cerrar el registro o crear una cuenta con ese correo.
          await requireRegistrationOpen(t);
          if (await emailReservedByLink(t, normalized)) throw emailTaken();
          return insertUserAccount(t, { email: normalized, passwordHash, displayName });
        })
        .catch((e: unknown) => {
          // TD-013 · otro envío simultáneo con el mismo correo entró antes: el 409 de siempre, no un 500.
          throw isUniqueViolation(e) ? emailTaken() : e;
        });
      res.status(201).json(userToJson(user, ["user", "developer"], { includePrivate: true }));
    },
    rateLimit(deps.registerLimiter, "register"),
  );

  // ---------------------------------------------------------------- login
  defineOperation(
    router,
    "login",
    async (req, res) => {
      const { email, password, totp } = req.body ?? {};
      if (typeof email !== "string" || typeof password !== "string") throw badRequest("email y password obligatorios");
      const key = `${req.ip}|${email.toLowerCase()}`;

      if (await loginGuard.isBlocked(key)) {
        throw tooMany("Demasiados intentos fallidos: bloqueo temporal");
      }

      const user = await db("users").where({ email: email.toLowerCase() }).first();
      // R2.4 (ERR-SEC-11) · Anti-enumeración: Argon2id se ejecuta SIEMPRE. Si el
      // email no existe se verifica contra el hash señuelo (siempre falla), de modo
      // que ambas ramas tienen el mismo coste y el timing no delata cuentas.
      const ok = user
        ? await verifyPassword(user.password_hash, password)
        : (await verifyPassword(await decoyHashPromise, password), false);
      if (!ok) {
        const blocked = await loginGuard.recordFailure(key);
        if (blocked) {
          await audit(db, {
            action: "auth.login.blocked",
            target: `email:${email.toLowerCase()}`,
            detail: { ip: req.ip, reason: "brute_force" },
            correlationId: req.correlationId,
          });
        }
        throw unauthorized("Credenciales inválidas");
      }

      // ADM-3 · cuenta bloqueada por un administrador: no abre sesión (sólo se sabe tras acertar la contraseña).
      if (user.status === "blocked") {
        throw new ApiError(403, "account_blocked", "Cuenta bloqueada: contacta con un administrador");
      }

      if (await needsSecondFactor(db, user)) {
        const second = await verifySecondFactor(db, user, totp);
        // REV-5 · repetir el código recién usado no es fuerza bruta: error propio y sin sumar al bloqueo.
        if (second === "replay") throw totpReused();
        if (!second) {
          await loginGuard.recordFailure(key);
          throw unauthorized("Se requiere un código TOTP válido (2FA activo)");
        }
      }

      await loginGuard.recordSuccess(key);
      const session = await createSession(db, user.id, req);
      setRefreshCookie(res, session.refreshToken, req); // R3.7: sesión persistente del panel
      res.status(200).json(session);
    },
    rateLimit(deps.loginLimiter, "login"),
  );

  // -------------------------------------------------------------- refresh
  // R2.4 (ERR-SEC-08) · Rotación con FAMILIAS: cada sesión es una familia y cada
  // hash emitido queda en session_refresh_tokens. Presentar un token YA ROTADO es
  // señal inequívoca de robo (alguien tiene una copia antigua) → se revoca la
  // familia ENTERA y se deja registro de auditoría. Además: vida máxima absoluta
  // (absolute_expires_at) y rate-limit propio.
  defineOperation(
    router,
    "refreshToken",
    async (req, res) => {
      // R3.7: acepta el token del body (contrato) o de la cookie httpOnly (panel).
      const provided = typeof req.body?.refreshToken === "string" ? req.body.refreshToken : refreshTokenFromCookie(req);
      if (typeof provided !== "string" || !provided) throw badRequest("refreshToken obligatorio (body o cookie)");
      const presented = hashToken(provided);

      const known = await db("session_refresh_tokens").where({ token_hash: presented }).first();
      if (!known) throw unauthorized("Refresh token inválido, revocado o expirado");
      const session = await db("sessions").where({ id: known.session_id }).first();
      if (!session) throw unauthorized("Refresh token inválido, revocado o expirado");

      if (known.rotated_at) {
        // REUTILIZACIÓN detectada: el token ya fue canjeado. Revocar la familia.
        if (!session.revoked_at) {
          await db("sessions").where({ id: session.id }).update({ revoked_at: db.fn.now() });
        }
        await audit(db, {
          actorId: session.user_id,
          action: "auth.refresh.reuse_detected",
          target: `session:${session.id}`,
          detail: { ip: req.ip, reason: "rotated_token_replayed", family: session.id },
          correlationId: req.correlationId,
        });
        throw unauthorized("Refresh token reutilizado: la sesión ha sido revocada");
      }

      // ADM-3 · defensa en profundidad: bloquear cierra las sesiones, y además un bloqueado no rota tokens.
      const owner = await db("users").where({ id: session.user_id }).first("status");
      if (!owner || owner.status !== "active") throw unauthorized("Refresh token inválido, revocado o expirado");

      const now = Date.now();
      const absolute = session.absolute_expires_at
        ? new Date(session.absolute_expires_at).getTime()
        : new Date(session.created_at).getTime() + REFRESH_ABSOLUTE_TTL_S * 1000;
      if (session.revoked_at || new Date(session.expires_at).getTime() <= now || absolute <= now) {
        throw unauthorized("Refresh token inválido, revocado o expirado");
      }

      // Rotación: el refresh usado deja de valer; la ventana deslizante se renueva
      // pero SIEMPRE recortada al tope absoluto de la familia.
      const { token, hash } = newRefreshToken();
      await db.transaction(async (trx) => {
        await trx("session_refresh_tokens").where({ id: known.id }).update({ rotated_at: trx.fn.now() });
        await trx("session_refresh_tokens").insert({ session_id: session.id, token_hash: hash });
        await trx("sessions")
          .where({ id: session.id })
          .update({
            refresh_token_hash: hash,
            last_seen_at: trx.fn.now(),
            expires_at: new Date(Math.min(now + REFRESH_TOKEN_TTL_S * 1000, absolute)),
          });
      });
      setRefreshCookie(res, token, req); // R3.7: rotación también en la cookie
      res.status(200).json({
        accessToken: signAccessToken({ sub: session.user_id, sid: session.id }),
        refreshToken: token,
        expiresIn: ACCESS_TOKEN_TTL_S,
      });
    },
    rateLimit(deps.refreshLimiter, "refresh"),
  );

  // R3.7 · Extensión: cierre de sesión del panel. Revoca la sesión asociada a la
  // cookie httpOnly (si existe) y la borra; idempotente y accesible sin token.
  defineExtension(
    router,
    { operationId: "logout", method: "post", path: "/auth/logout", minRole: "visitor" },
    async (req, res) => {
      const token = refreshTokenFromCookie(req);
      if (token) {
        await db("sessions")
          .where({ refresh_token_hash: hashToken(token) })
          .whereNull("revoked_at")
          .update({ revoked_at: db.fn.now() });
      }
      clearRefreshCookie(res);
      res.status(204).end();
    },
  );

  // ------------------------------------------------------------- sessions
  // V1 MOD-WEB + sesiones · SÓLO las del solicitante (el filtro por `user_id` del token es la barrera IDOR), con la IP
  // truncada y el agente redactado (auth/session-view.ts) y la marca de la sesión actual. No-store: es dato personal.
  defineOperation(router, "listSessions", async (req, res) => {
    const sessions = await db("sessions")
      .where({ user_id: req.auth!.userId })
      .whereNull("revoked_at")
      .where("expires_at", ">", db.fn.now())
      .orderBy("created_at", "desc");
    res.setHeader("Cache-Control", NO_STORE);
    res.json(sessions.map((s: Record<string, unknown>) => sessionViewToJson(s, req.auth!.sessionId)));
  });

  // V1 MOD-WEB + sesiones · «Cerrar las demás sesiones»: revoca TODAS las del solicitante salvo la actual. Revocar la
  // sesión invalida en el acto su refresh (refresh → 401) y su access token (authenticate.ts mira la sesión en BD en
  // cada petición). Sólo las propias: el `user_id` sale del token, nunca del cliente.
  defineOperation(router, "revokeOtherSessions", async (req, res) => {
    const revoked = await revokeOtherSessions(db, req.auth!.userId, req.auth!.sessionId);
    await audit(db, {
      actorId: req.auth!.userId,
      action: "auth.sessions.revoked_others",
      target: `user:${req.auth!.userId}`,
      detail: { revoked },
      correlationId: req.correlationId,
    });
    res.setHeader("Cache-Control", NO_STORE);
    res.json({ revoked });
  });

  defineOperation(router, "revokeSession", async (req, res) => {
    const sessionId = String(req.params.sessionId);
    // V1-B · un id que no es uuid no puede existir: 404, no el 500 de PostgreSQL.
    if (!isUuid(sessionId)) throw notFound();
    const session = await db("sessions").where({ id: sessionId }).first();
    if (!session) throw notFound();
    const isAdmin = req.auth!.rank >= ROLE_RANK.admin;
    if (session.user_id !== req.auth!.userId && !isAdmin) throw forbidden();
    await db("sessions").where({ id: session.id }).update({ revoked_at: db.fn.now() });
    if (isAdmin && session.user_id !== req.auth!.userId) {
      await audit(db, {
        actorId: req.auth!.userId,
        action: "auth.session.revoked_by_admin",
        target: `session:${session.id}`,
        correlationId: req.correlationId,
      });
    }
    res.status(204).end();
  });

  // ------------------------------------------------------------------ 2FA
  // Alta directa (contrato anterior a ACC-2FA) RETIRADA en V1 (D-OP-30, decisión del coordinador en #351):
  // activaba en el acto sin confirmar un código y con sólo el access token. Responde 410 y no toca la cuenta.
  defineOperation(router, "enable2fa", async (_req, res) => {
    res.setHeader("Cache-Control", NO_STORE);
    throw new ApiError(
      410,
      "enable2fa_removed",
      "El alta directa de 2FA se ha retirado: usa POST /auth/2fa/setup (con contraseña) y POST /auth/2fa/confirm",
    );
  });

  // ACC-2FA · Fase 1 del alta: secreto NUEVO + token de alta sellado. No cambia la cuenta: hasta confirmar
  // con un código, el login sigue sin pedir TOTP. Pedirlo otra vez genera otro secreto (el anterior muere).
  // Exige la CONTRASEÑA (reautenticación): un access token robado no basta para poner una 2FA que deje
  // fuera a la víctima. Comparte el límite de intentos de la 2FA (5 fallos ⇒ 429).
  defineOperation(
    router,
    "start2faEnrollment",
    async (req, res) => {
      res.setHeader("Cache-Control", NO_STORE);
      const user = await db("users").where({ id: req.auth!.userId }).first();
      if (!user) throw unauthorized();
      await requireTwoFactorOn(db);
      if (user.totp_secret) throw conflict("totp_already_enabled", "El 2FA ya está activo");
      const { password } = req.body ?? {};
      await guarded2fa(req, user.id, "setup", async () => {
        if (typeof password !== "string" || !(await verifyPassword(String(user.password_hash), password))) {
          throw unauthorized("Reautenticación requerida: contraseña inválida");
        }
      });
      const secret = generateTotpSecret();
      res.status(200).json({
        otpauthUrl: totpUri(secret, user.email),
        secret,
        enrollmentToken: sealTotpEnrollment({
          userId: user.id,
          sessionId: req.auth!.sessionId,
          accountState: accountStateOf(user),
          secret,
        }),
        expiresIn: TOTP_ENROLLMENT_TTL_S,
      });
    },
    rateLimit(deps.loginLimiter, "2fa"),
  );

  // ACC-2FA · Fase 2: el código de la app demuestra que el usuario tiene el secreto. Sólo entonces se
  // activa, se generan los códigos de recuperación (se devuelven UNA vez) y se revocan las demás sesiones.
  // Intentos limitados por usuario (429); el código usado consume su paso (no se puede reutilizar).
  defineOperation(
    router,
    "confirm2faEnrollment",
    async (req, res) => {
      res.setHeader("Cache-Control", NO_STORE);
      const userId = req.auth!.userId;
      const { enrollmentToken, totp } = req.body ?? {};
      const user = await db("users").where({ id: userId }).first();
      if (!user) throw unauthorized();
      await requireTwoFactorOn(db);
      if (user.totp_secret) throw conflict("totp_already_enabled", "El 2FA ya está activo");
      const secret = openTotpEnrollment(enrollmentToken, {
        userId,
        sessionId: req.auth!.sessionId,
        accountState: accountStateOf(user),
      });
      if (!secret) throw badRequest("Alta de 2FA caducada o inválida: vuelve a empezar");
      await guarded2fa(req, userId, "confirm", async () => {
        const t = typeof totp === "string" ? await consumeTotpCode(db, userId, secret, totp) : "invalid";
        if (t === "replay") throw totpReused();
        if (t !== "ok") throw unauthorized("Código TOTP inválido: revisa la hora del dispositivo y vuelve a probar");
      });
      const { plain, hashes } = generateRecoveryCodes();
      const updated = await db("users")
        .where({ id: userId })
        .whereNull("totp_secret") // dos confirmaciones simultáneas: sólo una activa
        .update({ totp_secret: secret, recovery_codes: JSON.stringify(hashes), updated_at: db.fn.now() });
      if (updated !== 1) throw conflict("totp_already_enabled", "El 2FA ya está activo");
      const revoked = await revokeOtherSessions(db, userId, req.auth!.sessionId);
      await audit(db, {
        actorId: userId,
        action: "auth.2fa.enabled",
        target: `user:${userId}`,
        detail: { otherSessionsRevoked: revoked, method: "confirmed", recoveryCodes: plain.length },
        correlationId: req.correlationId,
      });
      res.status(200).json({ recoveryCodes: plain });
    },
    rateLimit(deps.loginLimiter, "2fa"),
  );

  // ACC-2FA · Regenerar los códigos de recuperación: reautenticación fuerte (contraseña + TOTP o un código
  // de recuperación), los anteriores quedan INVÁLIDOS en la misma sentencia y los nuevos se devuelven una sola
  // vez. La auditoría guarda cuántos, nunca cuáles.
  defineOperation(
    router,
    "regenerateRecoveryCodes",
    async (req, res) => {
      res.setHeader("Cache-Control", NO_STORE);
      const userId = req.auth!.userId;
      const user = await db("users").where({ id: userId }).first();
      if (!user) throw unauthorized();
      await requireTwoFactorOn(db);
      if (!user.totp_secret) throw conflict("totp_not_enabled", "El 2FA no está activo");
      await guarded2fa(req, userId, "recovery_codes", () => requireStrongReauth(db, user, req.body ?? {}));
      const { plain, hashes } = generateRecoveryCodes();
      const updated = await db("users")
        .where({ id: userId })
        .whereNotNull("totp_secret")
        .update({ recovery_codes: JSON.stringify(hashes), updated_at: db.fn.now() });
      if (updated !== 1) throw conflict("totp_not_enabled", "El 2FA no está activo");
      await audit(db, {
        actorId: userId,
        action: "auth.2fa.recovery_codes_regenerated",
        target: `user:${userId}`,
        detail: { count: plain.length },
        correlationId: req.correlationId,
      });
      res.status(200).json({ recoveryCodes: plain });
    },
    rateLimit(deps.loginLimiter, "2fa"),
  );

  // R2.4 (ERR-SEC-07) · Desactivar el 2FA es una operación SENSIBLE: exige
  // reautenticación fuerte (contraseña + TOTP o código de recuperación) — un
  // access token robado no basta — y revoca el resto de sesiones.
  // ACC-2FA: intentos limitados por usuario (429), como la confirmación.
  defineOperation(
    router,
    "disable2fa",
    async (req, res) => {
      const user = await db("users").where({ id: req.auth!.userId }).first();
      await requireTwoFactorOn(db); // apagada no se pide código: no se puede borrar el que la cuenta conserva
      if (!user.totp_secret) throw conflict("totp_not_enabled", "El 2FA no está activo");
      await guarded2fa(req, user.id, "disable", () => requireStrongReauth(db, user, req.body ?? {}));
      await db("users")
        .where({ id: user.id })
        .update({ totp_secret: null, recovery_codes: null, updated_at: db.fn.now() });
      const revoked = await revokeOtherSessions(db, user.id, req.auth!.sessionId);
      await audit(db, {
        actorId: user.id,
        action: "auth.2fa.disabled",
        target: `user:${user.id}`,
        detail: { otherSessionsRevoked: revoked, reauth: "password+totp" },
        correlationId: req.correlationId,
      });
      res.status(204).end();
    },
    rateLimit(deps.loginLimiter, "2fa"),
  );

  // ------------------------------------------------- cambio de contraseña
  // V1-B · Usuario AUTENTICADO que conoce su contraseña actual. Exige la actual (y TOTP/código de
  // recuperación si hay 2FA: un access token robado no basta), aplica la política (12-128, sin comunes, distinta de la
  // actual), limita los intentos fallidos por usuario (429) y revoca TODAS las demás sesiones
  // (la actual sigue viva; sus refresh tokens mueren con la sesión). No toca el 2FA.
  defineExtension(
    router,
    { operationId: "changePassword", method: "post", path: "/auth/password", minRole: "user" },
    async (req, res) => {
      const { currentPassword, newPassword, totp } = req.body ?? {};
      if (typeof currentPassword !== "string" || !currentPassword) {
        throw badRequest("currentPassword obligatorio");
      }
      // El contexto (email/nombre de la cuenta) sale del usuario autenticado, no del cuerpo.
      const me = await db("users").where({ id: req.auth!.userId }).first();
      const violation = passwordPolicyViolation(newPassword, "La nueva contraseña", {
        email: me?.email,
        displayName: me?.display_name,
      });
      if (violation) throw badRequest(violation);
      // Política ANTES de la reautenticación: una petición que se va a rechazar no debe gastar un código
      // de recuperación (requireStrongReauth lo consume). Sólo compara el cuerpo consigo mismo: no revela nada.
      if (newPassword === currentPassword) {
        throw badRequest("La nueva contraseña debe ser distinta de la actual");
      }
      const userId = req.auth!.userId;
      const key = `pwchange|${userId}`;
      if (await passwordChangeGuard.isBlocked(key)) {
        throw tooMany("Demasiados intentos fallidos: bloqueo temporal");
      }
      const user = await db("users").where({ id: userId }).first();
      if (!user) throw unauthorized();
      try {
        await requireStrongReauth(db, user, { password: currentPassword, totp });
      } catch (e) {
        if (isTotpReused(e)) throw e; // REV-5 · repetir el código recién usado no suma al bloqueo
        const blocked = await passwordChangeGuard.recordFailure(key);
        if (blocked) {
          await audit(db, {
            actorId: userId,
            action: "auth.password.change_blocked",
            target: `user:${userId}`,
            detail: { ip: req.ip, reason: "brute_force" },
            correlationId: req.correlationId,
          });
        }
        throw e;
      }
      await passwordChangeGuard.recordSuccess(key);

      const newHash = await hashPassword(newPassword);
      const revoked = await db.transaction(async (trx) => {
        await trx("users").where({ id: userId }).update({ password_hash: newHash, updated_at: trx.fn.now() });
        // Un token de recuperación anterior no debe poder deshacer este cambio.
        await trx("password_resets").where({ user_id: userId }).whereNull("used_at").update({ used_at: trx.fn.now() });
        return revokeOtherSessions(trx, userId, req.auth!.sessionId);
      });
      await audit(db, {
        actorId: userId,
        action: "auth.password.changed",
        target: `user:${userId}`,
        detail: { otherSessionsRevoked: revoked },
        correlationId: req.correlationId,
      });
      res.status(204).end();
    },
    rateLimit(deps.loginLimiter, "password-change"),
  );

  // ------------------------------------- recuperación de cuenta (extensión)
  // ADM-3 (B5, D-OP-8) · `POST /auth/recover` se RETIRÓ: creaba el token y lo descartaba (nadie podía obtenerlo), una
  // vía rota y engañosa. Ahora el token lo genera un administrador desde la web (`POST /admin/users/{id}/recovery-token`)
  // y se lo entrega al usuario fuera de banda; el usuario lo canjea aquí. Sin correo ni enumeración posible: esta
  // ruta no recibe ningún email.
  defineExtension(
    router,
    { operationId: "resetPassword", method: "post", path: "/auth/reset", minRole: "visitor" },
    async (req, res) => {
      const { token, newPassword } = req.body ?? {};
      // Política única de contraseñas y canje ATÓMICO (un solo uso; revoca todas las sesiones): ver el servicio.
      await redeemRecoveryToken(db, { correlationId: req.correlationId, ip: req.ip }, token, newPassword);
      res.status(204).end();
    },
    rateLimit(resetLimiter, "reset"),
  );

  return router;
}

// Compatibilidad: el helper vive en el servicio de recuperación (lo usan tests; ninguna ruta pública lo expone).
export { createPasswordReset } from "../services/account-recovery.js";

/** ACC-2FA · forma canónica de un código de recuperación: sin espacios ni guiones, en minúsculas. */
export function normalizeRecoveryCode(code: string): string {
  return code.replace(/[\s-]+/g, "").toLowerCase();
}

/**
 * Consume un código de recuperación en UNA sentencia: sólo borra (y acepta) si el hash sigue en la lista.
 * Con dos peticiones simultáneas con el mismo código, la segunda espera el bloqueo de fila, re-evalúa el
 * WHERE y no encuentra el hash ⇒ 0 filas ⇒ rechazada. (Antes era leer-filtrar-escribir: ambas pasaban.)
 */
async function consumeRecoveryCode(db: Db, user: Record<string, unknown>, code: string): Promise<boolean> {
  const h = hashToken(normalizeRecoveryCode(code));
  const n = await db("users")
    .where({ id: user.id })
    .whereRaw("recovery_codes @> ?::jsonb", [JSON.stringify([h])])
    .update({ recovery_codes: db.raw("recovery_codes - ?::text", [h]) });
  return n === 1;
}
