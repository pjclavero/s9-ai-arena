/**
 * V1 ADM-4 · Administración → Batallas y cola. UN admin lo ve y lo resuelve TODO desde la web: sin consola ni SQL.
 *
 * LECTURA (sólo admin, sin secretos): batallas y trabajos de la cola con filtros (estado, `needs_review`,
 * `failure_kind`, tipo, torneo) y el detalle de un trabajo (intentos, `last_error` REDACTADO, `error_class`, lease y
 * fechas). Nunca se devuelve el `payload` crudo ni el titular interno del lease: sólo campos conocidos.
 *
 * ESCRITURA: operaciones DIRECTAS con reautenticación fuerte, frase literal comprobada por el servidor
 * (`confirmPhrase`) y `audit_log` en la MISMA transacción (como ADM-3, #347). No se usa el marco `admin_operations`
 * porque: (1) estas acciones hacen falta precisamente cuando el worker está caído o atascado, y una orden que sólo
 * ejecuta el worker no se ejecutaría; (2) el índice «una activa por tipo» serializaría TODAS las cancelaciones del
 * sistema; (3) la API ya escribe `battles` y `jobs` (alta de batallas, cancelación de torneos): no gana privilegios;
 * (4) cada acción es una transacción corta con cerrojos de fila, sin estado intermedio que reconciliar.
 *
 * ORDEN DE CERROJOS ÚNICO: cerrojo consultivo del torneo (`tournament-settle:<id>`, el de results.ts) → fila de
 * `jobs` → fila de `battles`. Es el mismo orden `jobs → battles` del claim y del barrido de huérfanos (R329-01).
 *
 * NUNCA DOS EJECUCIONES: una batalla sólo se reencola si NO está `running` con el lease vivo, con la fila bloqueada;
 * el trabajo pasa de `needs_review` a `queued` con su fila bloqueada (un claim concurrente la salta con SKIP LOCKED
 * y luego la ve en su estado nuevo), y `claimBattle` sigue siendo un UPDATE atómico condicionado a `scheduled`.
 * Cancelar una batalla `running` le QUITA la reserva (`claimed_by = NULL`): el worker titular pierde el lease en su
 * siguiente renovación (≤ lease/3), aborta sin escribir resultado y su teardown (o el reaper) retira los
 * contenedores. Sus escrituras tardías sobre el trabajo no casan con el testigo (queue.ts `JobFence`).
 *
 * El avance del torneo lo hace el worker (dueño de esa lógica): se encola `settle_tournament`, que aplica la
 * política existente de batalla `failed` definitiva (#299/#328/#346). Aquí NUNCA se escribe un resultado.
 */
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { isUuid } from "../params.js";
import { applyCursor, cursorTsSql, decodeCursor, encodeCursor, runCursorQuery } from "../serialize.js";
import { CTF_DISABLED_CODE, CTF_HELD_REASON, ctfEnabled, disabledModeReason } from "../ctf-practice.js";
import {
  isTournamentModeAllowed,
  tournamentModeNotAllowedReason,
} from "../../../tournament-worker/src/tournament-modes.js";

export const BATTLE_STATUSES = ["scheduled", "running", "finished", "failed"] as const;
export const FAILURE_KINDS = ["none", "bot_timeout", "bot_crash", "infrastructure", "cancelled"] as const;
export const JOB_STATUSES = ["queued", "running", "done", "failed", "needs_review"] as const;
/** Tipos que consume el tournament-worker: los únicos que se REENCOLAN desde aquí. */
export const WORKER_JOB_KINDS = [
  "run_battle",
  "generate_schedule",
  "process_result",
  "update_standings",
  "tournament_dry_run",
  "settle_tournament",
] as const;
export const ALL_JOB_KINDS = [...WORKER_JOB_KINDS, "bot_build"] as const;
/**
 * Tipos que se DESCARTAN desde aquí. `bot_build` se descarta pero NO se reencola:
 *  - al agotarse, build-worker.ts deja el build `failed` y la versión `rejected`; `completeBuild` sólo valida una
 *    versión `validating`, así que repetir el mismo build gastaría un sandbox sin poder validar nada;
 *  - su dueño puede haberla reenviado ya: habría dos builds de la misma versión compitiendo por cerrarla.
 * La vía segura ya existe: el dueño reenvía la versión (`submit` desde `rejected`) y nace un build nuevo.
 */
export const DISCARDABLE_JOB_KINDS: readonly string[] = ALL_JOB_KINDS;
/** Reencolados manuales máximos por trabajo: «reiniciar intentos de forma controlada», no un bucle infinito. */
export const MAX_ADMIN_REQUEUES = 5;
/** Intentos que concede un reencolado si el trabajo no traía su base registrada. */
const DEFAULT_REQUEUE_ALLOWANCE = 3;
/** Clave del payload con los fallos por clase (queue.ts `FAILURE_COUNTS_KEY`). */
const FAILURE_COUNTS_KEY = "_failureCounts";
const REQUEUES_KEY = "_adminRequeues";
const BASE_MAX_KEY = "_baseMaxAttempts";
const MAX_LAST_ERROR = 500;

export interface Ctx {
  actorId: string | null;
  correlationId?: string;
}

// ------------------------------------------------------------------- frases

export const battleCancelPhrase = (battleId: string) => `CANCELAR BATALLA ${battleId.slice(0, 8)}`;
export const jobRequeuePhrase = (jobId: string) => `REENCOLAR ${jobId.slice(0, 8)}`;
export const jobDiscardPhrase = (jobId: string) => `DESCARTAR ${jobId.slice(0, 8)}`;
export const tournamentUnstickPhrase = (tournamentId: string) => `DESATASCAR TORNEO ${tournamentId.slice(0, 8)}`;
// V1 ADM-4b · torneo `closed` sin calendario.
export const scheduleRetryPhrase = (tournamentId: string) => `REINTENTAR CALENDARIO ${tournamentId.slice(0, 8)}`;
export const tournamentCancelPhrase = (tournamentId: string) => `CANCELAR TORNEO ${tournamentId.slice(0, 8)}`;

/** Confirmación EXPLÍCITA en el servidor: la frase literal la fija el servidor, nunca el cliente. */
export function requirePhrase(supplied: unknown, expected: string): void {
  if (typeof supplied !== "string" || supplied.trim() !== expected) {
    throw badRequest(`Falta la confirmación explícita: confirmPhrase debe ser «${expected}»`);
  }
}

// --------------------------------------------------------------- redacción

/**
 * `last_error` lo escriben los workers con mensajes de librerías (BD, proxy de Docker, red): puede traer URL con
 * credenciales, cabeceras, rutas del host, direcciones o identificadores largos. Se REDACTA antes de salir de la
 * API y nunca entra en `audit_log` (sólo su código `[xxx]`). Lo describe, regla por regla y con este mismo orden,
 * `docs/user/administration.md` («Qué se redacta del último error»):
 *  1. credenciales en URL (`esquema://usuario:clave@` ⇒ `esquema://***@`);
 *  2. JWT (`[jwt]`); la cabecera `Authorization`/`Proxy-Authorization` con CUALQUIER esquema (`Bearer`, `Basic`,
 *     `token`…) y `Cookie`/`Set-Cookie`: el valor entero hasta el fin de línea, `,` o `;`; y `Bearer`/`Basic` sueltos;
 *  3. el VALOR de una clave sensible (`clave=valor`, `clave: valor`, `"clave":"valor"` —también con comillas
 *     escapadas dentro—, en una URL `?clave=`). El nombre se trocea en palabras (`_`, `-`, `.` y mayúscula
 *     intermedia) y es sensible si CONTIENE password, passwd, secret, credential, apikey, streamkey, passwort,
 *     kennwort, senha, contraseña/contrasena o motdepasse, o si una de sus PALABRAS es pwd, pw, pass, token, auth,
 *     key, session o clave (`access_token`, `authToken`, `x-api-key`, `PGPASSWORD`, `mot_de_passe`; NO `tokenizer`,
 *     `author`, `Unauthorized`). Con `host`/`hostname` el valor queda `[host]`;
 *  4. tokens con formato conocido (`ghp_…`, `github_pat_…`, `AKIA…`, `xox?-…`, `sk-…`) ⇒ `[token]`;
 *  5. rutas: `esquema:///…` (`file:///`, `unix:///`) ⇒ `esquema://[ruta]`, absolutas (`/…/…`) y `~/…` ⇒ `[ruta]`;
 *  6. hosts ⇒ `[host]`: el de una URL, el que sigue a un error de red (ENOTFOUND, ECONNREFUSED…) y un nombre en
 *     minúsculas con dos o más puntos (`db.internal.lan`), salvo si acaba en una extensión de fichero conocida
 *     (`rules.v1.json`, `x.test.ts`) o tiene una palabra con mayúscula intermedia (`battle.result.endReason`);
 *  7. direcciones IPv4 e IPv6 (con o sin corchetes y puerto) ⇒ `[ip]`;
 *  8. identificadores largos: hex de 40 o más ⇒ `[id]`; base64 de 40 o más, y base64url (con `-`) de 40 o más que
 *     mezcle mayúsculas, minúsculas y dígitos ⇒ `[redactado]`;
 * y recorta a 500 caracteres. Se conservan el código inicial `[xxx]`, uuid, horas, `línea:columna` y códigos `E…`.
 */
/** Fragmentos que hacen sensible un nombre de clave si APARECEN en él (sin separadores, en minúsculas). */
export const SENSITIVE_KEY_SUBSTRINGS = [
  "password",
  "passwd",
  "secret",
  "credential",
  "apikey",
  "streamkey",
  "passwort",
  "kennwort",
  "senha",
  "contraseña",
  "contrasena",
  "motdepasse",
] as const;
/** Palabras que hacen sensible un nombre de clave sólo si son una PALABRA ENTERA del nombre. */
export const SENSITIVE_KEY_WORDS = ["pwd", "pw", "pass", "token", "auth", "key", "session", "clave"] as const;
const HOST_KEYS = new Set(["host", "hostname"]);
/** Extensiones de fichero que NO son un dominio aunque el nombre lleve dos o más puntos. */
const FILE_EXTENSIONS = new Set([
  "json",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "md",
  "yaml",
  "yml",
  "toml",
  "txt",
  "log",
  "csv",
  "html",
  "css",
  "map",
  "lock",
  "sh",
  "py",
  "sql",
  "png",
  "svg",
  "jpg",
  "gz",
  "tgz",
  "zip",
  "s9r",
  "s9v",
  "part",
  "pem",
  "env",
]);

/** Palabras de un nombre de clave: separa por `_`, `-`, `.` y por mayúscula intermedia (`authToken` ⇒ auth, token). */
function keyWords(name: string): string[] {
  return name
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .split(/[\s_.-]+/u)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

export function isSensitiveKey(name: string): boolean {
  const words = keyWords(name);
  const joined = words.join("");
  if (SENSITIVE_KEY_SUBSTRINGS.some((s) => joined.includes(s))) return true;
  // `x-api-key`, `api_key`, `stream-key`: «key» ya es palabra sensible.
  return words.some((w) => (SENSITIVE_KEY_WORDS as readonly string[]).includes(w));
}

const KV_RE =
  /(?<![\p{L}\p{N}_.-])(["']?)([\p{L}\p{N}_.-]+)\1(\s*[=:]\s*)(?!\/\/)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&?="'}\]]+)/gu;
const NET_ERR_RE =
  /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|getaddrinfo)(\s+)(?!\[|E[A-Z]{3,}\b)([^\s,;()'"]+)/g;

export function redactError(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  let s = String(raw);
  // 1 · credenciales en URL
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
  // 2 · JWT, Authorization (cualquier esquema), Cookie, Bearer/Basic sueltos
  s = s.replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[jwt]");
  s = s.replace(/\b((?:proxy-)?authorization)(\s*[:=]\s*)[^\r\n,;]*/gi, "$1$2***");
  s = s.replace(/\b(set-cookie|cookie)(\s*[:=]\s*)[^\r\n]*/gi, "$1$2***");
  s = s.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***");
  // 3 · claves sensibles (nombre troceado en palabras), también dentro de una URL o de un JSON
  s = s.replace(KV_RE, (m: string, q: string, name: string, sep: string) => {
    if (isSensitiveKey(name)) return `${q}${name}${q}${sep}***`;
    if (HOST_KEYS.has(name.toLowerCase())) return `${q}${name}${q}${sep}[host]`;
    return m;
  });
  // 4 · tokens con formato conocido
  s = s.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,})/g,
    "[token]",
  );
  // 5 · rutas con esquema (file:///, unix:///)
  s = s.replace(/\b([a-z][a-z0-9+.-]*):\/\/\/[^\s"'<>)]*/gi, "$1://[ruta]");
  // 6 · hosts: en una URL y tras un error de red
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(\*\*\*@)?(\[[^\]]*\]|[^\s/:?#'"]+)/gi, (m, sch, cred, host) =>
    host === "[ruta]" ? m : `${sch}${cred ?? ""}[host]`,
  );
  s = s.replace(NET_ERR_RE, "$1$2[host]");
  // 7 · IPv6 (corchetes, con ::, o completa) e IPv4
  s = s.replace(/\[[0-9a-f]*:[0-9a-f:.]*\](?::\d+)?/gi, "[ip]");
  s = s.replace(/(?<![\w:])(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?(?![\w:])/gi, "[ip]");
  s = s.replace(/(?<![\w:])::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)(?![\w:])/gi, "[ip]");
  s = s.replace(/(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])/gi, "[ip]");
  s = s.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "[ip]");
  // 6 bis · nombres con dos o más puntos (db.internal.lan), salvo ficheros y rutas de propiedad
  s = s.replace(/\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.){2,}[A-Za-z]{2,}\b/g, (m: string) => {
    const labels = m.split(".");
    if (FILE_EXTENSIONS.has(labels[labels.length - 1]!.toLowerCase())) return m;
    if (labels.some((l) => /[a-z][A-Z]/.test(l))) return m;
    return "[host]";
  });
  // 5 bis · rutas absolutas y de usuario
  s = s.replace(/(?<![\w.~:\]-])\/(?:[\w.@-]+\/)+[\w.@-]*/g, "[ruta]");
  s = s.replace(/~\/[\w./@-]*/g, "[ruta]");
  // 8 · identificadores largos
  s = s.replace(/\b[A-Fa-f0-9]{40,}\b/g, "[id]");
  s = s.replace(/[A-Za-z0-9+/_]{40,}={0,2}/g, "[redactado]");
  s = s.replace(/(?<![\w-])[A-Za-z0-9_-]{40,}(?![\w-])/g, (m: string) =>
    /[A-Z]/.test(m) && /[a-z]/.test(m) && /\d/.test(m) ? "[redactado]" : m,
  );
  if (s.length > MAX_LAST_ERROR) s = `${s.slice(0, MAX_LAST_ERROR)}…`;
  return s;
}

/** Código del fallo (`[engine_start_failure] …` ⇒ `engine_start_failure`): lo único de `last_error` que se audita. */
export function errorCodeOf(raw: unknown): string | null {
  const m = /^\[([a-z0-9_]{1,64})\]/.exec(String(raw ?? ""));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- utilidades

interface JobRow {
  id: string;
  kind: string;
  payload: Record<string, unknown> | null;
  status: string;
  attempts: number;
  max_attempts: number;
  dedupe_key: string | null;
  locked_by: string | null;
  locked_at: Date | null;
  run_after: Date | null;
  last_error: string | null;
  error_class: string | null;
  created_at: Date;
  updated_at: Date;
}

interface BattleRow {
  id: string;
  status: string;
  failure_kind: string;
  tournament_id: string | null;
  match_id: string | null;
  claimed_by: string | null;
  lease_expires_at: Date | null;
  run_attempts: number;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  mode: string;
  official: boolean;
}

const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

function payloadOf(j: Pick<JobRow, "payload">): Record<string, unknown> {
  const p = j.payload;
  if (p && typeof p === "object" && !Array.isArray(p)) return p;
  if (typeof p === "string") {
    try {
      const o = JSON.parse(p);
      return o && typeof o === "object" && !Array.isArray(o) ? o : {};
    } catch {
      return {};
    }
  }
  return {};
}
const uuidOrNull = (v: unknown): string | null => (typeof v === "string" && isUuid(v) ? v : null);
const battleIdOf = (j: Pick<JobRow, "payload">) => uuidOrNull(payloadOf(j).battleId);
const tournamentIdOfPayload = (j: Pick<JobRow, "payload">) => uuidOrNull(payloadOf(j).tournamentId);
const requeuesOf = (j: Pick<JobRow, "payload">) => {
  const n = payloadOf(j)[REQUEUES_KEY];
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
};

function failureCountsOf(j: Pick<JobRow, "payload">): Record<string, number> {
  const raw = payloadOf(j)[FAILURE_COUNTS_KEY];
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (/^[a-z0-9_]{1,64}$/.test(k) && typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = Math.floor(v);
  }
  return out;
}

/** Estado del lease de una batalla sin exponer al titular (identificador interno del worker). */
function leaseOf(b: Pick<BattleRow, "status" | "claimed_by" | "lease_expires_at">, now = Date.now()) {
  if (b.status !== "running") return { state: "none" as const, expiresAt: null };
  const exp = b.lease_expires_at ? new Date(b.lease_expires_at).getTime() : null;
  return {
    state: exp !== null && exp >= now && b.claimed_by ? ("live" as const) : ("expired" as const),
    expiresAt: iso(b.lease_expires_at),
  };
}

const liveLease = (b: Pick<BattleRow, "status" | "claimed_by" | "lease_expires_at">) => leaseOf(b).state === "live";

async function lockTournament(t: Db, tournamentId: string): Promise<void> {
  // El MISMO cerrojo que `settleBattle`/`rescueStuckTournaments` (tournament-worker/src/results.ts).
  await t.raw("SELECT pg_advisory_xact_lock(hashtext(?))", [`tournament-settle:${tournamentId}`]);
}

async function enqueueSettle(t: Db, tournamentId: string, battleIds: string[]): Promise<void> {
  // Sin dedupe_key: el handler es idempotente y cada acción debe poder pedir su propio avance.
  await t("jobs").insert({
    kind: "settle_tournament",
    payload: JSON.stringify({ tournamentId, battleIds: battleIds.slice(0, 1000) }),
  });
}

function enumParam<T extends string>(raw: unknown, allowed: readonly T[], name: string): T | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    throw badRequest(`${name} debe ser uno de: ${allowed.join(", ")}`);
  }
  return raw as T;
}
function uuidParam(raw: unknown, name: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || !isUuid(raw)) throw badRequest(`${name} debe ser un uuid`);
  return raw;
}
function boolParam(raw: unknown, name: string): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw badRequest(`${name} debe ser true o false`);
}

// ---------------------------------------------------------------- vistas

function jobSummary(j: JobRow | null | undefined) {
  if (!j || !j.id) return null;
  return {
    id: j.id,
    kind: j.kind,
    status: j.status,
    attempts: j.attempts,
    maxAttempts: j.max_attempts,
    errorClass: j.error_class,
    lastError: redactError(j.last_error),
    adminRequeues: requeuesOf(j),
  };
}

/** Acciones que el SERVIDOR considera aplicables ahora (la web sólo las muestra; la API vuelve a comprobarlo). */
function battleActions(b: BattleRow, job: JobRow | null, ctfOn: boolean) {
  const open = b.status === "scheduled" || b.status === "running";
  return {
    cancel: open,
    requeue:
      job?.status === "needs_review" &&
      b.status !== "finished" &&
      b.failure_kind !== "cancelled" &&
      !liveLease(b) &&
      disabledModeReason(b.mode, ctfOn) === null,
    discard: job?.status === "needs_review" && !liveLease(b),
  };
}

/**
 * W-11 · Por qué un `run_battle` pendiente NO se va a ejecutar ahora aunque haya worker (`null` = nada lo retiene). Es
 * la misma condición que aplica el claim del worker (queue.ts): modo deshabilitado y nadie ejecutándola. No cambia
 * ningún estado: el trabajo sigue `queued` y la batalla `scheduled`, y se juega sola al habilitar el modo.
 */
function heldBy(
  jobStatus: string | undefined,
  battle: Pick<BattleRow, "status" | "claimed_by" | "lease_expires_at" | "mode"> | null,
  ctfOn: boolean,
): ReviewBlocker | null {
  if (!battle || liveLease(battle)) return null;
  // En cola, o huérfana (su worker murió): un trabajo recién reclamado con la batalla aún `scheduled` está arrancando.
  const waiting =
    jobStatus === "queued"
      ? battle.status === "scheduled" || battle.status === "running"
      : jobStatus === "running" && battle.status === "running";
  if (!waiting) return null;
  return disabledModeReason(battle.mode, ctfOn) === null ? null : { code: CTF_DISABLED_CODE, message: CTF_HELD_REASON };
}

function battleView(b: BattleRow & { tournament_name?: string | null }, job: JobRow | null, ctfOn: boolean) {
  return {
    id: b.id,
    status: b.status,
    failureKind: b.failure_kind,
    tournament: b.tournament_id ? { id: b.tournament_id, name: b.tournament_name ?? null } : null,
    matchId: b.match_id,
    mode: b.mode,
    official: b.official,
    runAttempts: b.run_attempts,
    lease: leaseOf(b),
    createdAt: iso(b.created_at),
    startedAt: iso(b.started_at),
    finishedAt: iso(b.finished_at),
    job: jobSummary(job),
    heldBy: heldBy(job?.status, b, ctfOn),
    actions: battleActions(b, job, ctfOn),
    confirmPhrases: { cancel: battleCancelPhrase(b.id) },
  };
}

/** Contexto de la batalla de un trabajo para decidir qué acciones de revisión aceptaría el servidor. */
export interface ReviewContext {
  battle: Pick<
    BattleRow,
    "status" | "failure_kind" | "tournament_id" | "match_id" | "claimed_by" | "lease_expires_at" | "mode"
  > | null;
  tournamentState: string | null;
  matchState: string | null;
}
export interface ReviewBlocker {
  code: string;
  message: string;
}

const kindNotRequeueable = (kind: string): ReviewBlocker => ({
  code: "job_kind_not_supported",
  message:
    kind === "bot_build"
      ? "La validación de un bot no se reencola: su dueño vuelve a enviar la versión y se crea una validación nueva. Descarta este trabajo"
      : `Los trabajos ${kind} no se gestionan desde aquí`,
});
const kindNotDiscardable = (kind: string): ReviewBlocker => ({
  code: "job_kind_not_supported",
  message: `Los trabajos ${kind} no se gestionan desde aquí`,
});

/**
 * P1-COLA · Por qué el servidor RECHAZARÍA ahora reencolar/descartar este trabajo (`null` = lo aceptaría). Son
 * EXACTAMENTE las comprobaciones de `requeueJob`/`discardJob` (mismos códigos y textos), evaluadas sobre una lectura
 * sin cerrojo: sólo sirven para que la web deshabilite el botón con el motivo concreto. La autoridad sigue siendo la
 * transacción con cerrojo, que vuelve a comprobarlo todo (si algo cambia entre medias, responde 409).
 */
export function reviewBlockers(
  j: Pick<JobRow, "status" | "kind" | "payload" | "last_error">,
  c: ReviewContext,
  ctfOn: boolean,
): { requeue: ReviewBlocker | null; discard: ReviewBlocker | null } {
  if (j.status !== "needs_review") {
    const b = { code: "job_not_in_review", message: `El trabajo está ${j.status}: sólo se actúa sobre needs_review` };
    return { requeue: b, discard: b };
  }
  if (!(WORKER_JOB_KINDS as readonly string[]).includes(j.kind)) {
    return {
      requeue: kindNotRequeueable(j.kind),
      discard: DISCARDABLE_JOB_KINDS.includes(j.kind) ? null : kindNotDiscardable(j.kind),
    };
  }
  const battle = c.battle;
  // Como `lockJobForReview`: sólo un `run_battle` carga (y comprueba) su batalla.
  const busy = j.kind === "run_battle" && battle !== null && liveLease(battle);
  const discard = busy
    ? { code: "battle_busy", message: "La batalla se está ejecutando ahora mismo: cancélala en lugar de descartar" }
    : null;
  const requeues = requeuesOf(j);
  const modeDisabled = battle ? disabledModeReason(battle.mode, ctfOn) : null;
  let requeue: ReviewBlocker | null = null;
  if (requeues >= MAX_ADMIN_REQUEUES) {
    requeue = {
      code: "requeue_limit",
      message: `Este trabajo ya se reencoló ${requeues} veces: descártalo o revisa la causa (${errorCodeOf(j.last_error) ?? "sin código"})`,
    };
  } else if (j.kind === "run_battle") {
    if (!battle) requeue = { code: "battle_missing", message: "La batalla de este trabajo ya no existe: descártalo" };
    else if (battle.status === "finished")
      requeue = {
        code: "battle_already_finished",
        message: "La batalla ya terminó con resultado: no hay nada que reintentar",
      };
    else if (battle.failure_kind === "cancelled")
      requeue = { code: "battle_cancelled", message: "La batalla fue cancelada: no se reencola" };
    else if (busy)
      requeue = {
        code: "battle_busy",
        message: "La batalla se está ejecutando ahora mismo: no se reencola (evita duplicarla)",
      };
    else if (modeDisabled !== null) requeue = { code: CTF_DISABLED_CODE, message: modeDisabled };
    else if (battle.tournament_id && c.tournamentState !== "running")
      requeue = {
        code: "tournament_not_running",
        message: `El torneo está ${c.tournamentState ?? "eliminado"}: la batalla no se reabre`,
      };
    else if (battle.tournament_id && battle.match_id && (c.matchState === "finished" || c.matchState === "failed"))
      requeue = {
        code: "match_closed",
        message:
          "Su enfrentamiento ya se cerró (con o sin resultado): reabrir la batalla cambiaría un resultado cerrado",
      };
  }
  return { requeue, discard };
}

/** Carga, en UNA consulta, la batalla de cada trabajo con el estado de su torneo y de su enfrentamiento. */
async function loadReviewContexts(db: Db, jobs: JobRow[]): Promise<Map<string, ReviewContext>> {
  const ids = [...new Set(jobs.map(battleIdOf).filter((x): x is string => x !== null))];
  const out = new Map<string, ReviewContext>();
  if (ids.length === 0) return out;
  const rows = (await db("battles as b")
    .leftJoin("tournaments as t", "t.id", "b.tournament_id")
    .leftJoin("matches as m", "m.id", "b.match_id")
    .whereIn("b.id", ids)
    .select(
      "b.id",
      "b.status",
      "b.failure_kind",
      "b.tournament_id",
      "b.match_id",
      "b.claimed_by",
      "b.lease_expires_at",
      "b.mode",
      "t.state as tournament_state",
      "m.state as match_state",
    )) as (ReviewContext["battle"] & { id: string; tournament_state: string | null; match_state: string | null })[];
  for (const r of rows) {
    out.set(r!.id, { battle: r, tournamentState: r!.tournament_state, matchState: r!.match_state });
  }
  return out;
}

function reviewContextOf(j: JobRow, ctxs: Map<string, ReviewContext>): ReviewContext {
  const bid = battleIdOf(j);
  return (bid && ctxs.get(bid)) || { battle: null, tournamentState: null, matchState: null };
}

function jobView(j: JobRow, battle: BattleRow | null, review: ReviewContext, ctfOn: boolean) {
  const p = payloadOf(j);
  const lockedAt = j.locked_at ? new Date(j.locked_at).getTime() : null;
  const blocked = reviewBlockers(j, review, ctfOn);
  return {
    id: j.id,
    kind: j.kind,
    status: j.status,
    attempts: j.attempts,
    maxAttempts: j.max_attempts,
    errorClass: j.error_class,
    lastError: redactError(j.last_error),
    battleId: uuidOrNull(p.battleId),
    battleMode: review.battle?.mode ?? null,
    heldBy: j.kind === "run_battle" ? heldBy(j.status, review.battle, ctfOn) : null,
    tournamentId: uuidOrNull(p.tournamentId) ?? battle?.tournament_id ?? null,
    adminRequeues: requeuesOf(j),
    lock: { held: j.status === "running" && lockedAt !== null, lockedAt: iso(j.locked_at) },
    runAfter: iso(j.run_after),
    createdAt: iso(j.created_at),
    updatedAt: iso(j.updated_at),
    // P1-COLA · `actions` = lo que el servidor aceptaría AHORA (antes ofrecía reencolar aunque la batalla estuviera
    // cancelada, terminada o en juego, y la API lo rechazaba con 409); `blockedBy` = el motivo concreto si no.
    actions: { requeue: blocked.requeue === null, discard: blocked.discard === null },
    blockedBy: blocked,
    // Intentos por encima del máximo: sólo pudo pasar con el worker anterior a V1-P0 (22-nov), que re-reclamaba
    // huérfanos sin mirar `max_attempts`. El contador es real; se marca para que la web lo explique.
    attemptsOverMax: j.attempts > j.max_attempts,
    confirmPhrases: { requeue: jobRequeuePhrase(j.id), discard: jobDiscardPhrase(j.id) },
  };
}

// ---------------------------------------------------------------- lectura

export async function listAdminBattles(db: Db, q: Record<string, unknown>, limit: number) {
  const status = enumParam(q.status, BATTLE_STATUSES, "status");
  const failureKind = enumParam(q.failureKind, FAILURE_KINDS, "failureKind");
  const tournamentId = uuidParam(q.tournamentId, "tournamentId");
  const needsReview = boolParam(q.needsReview, "needsReview");
  const cursor = decodeCursor(q.cursor as string | undefined);
  const query = db("battles as b")
    .leftJoin("jobs as j", "j.dedupe_key", db.raw("('run_battle:' || b.id::text)"))
    .leftJoin("tournaments as t", "t.id", "b.tournament_id")
    .modify((qb) => {
      if (status) qb.where("b.status", status);
      if (failureKind) qb.where("b.failure_kind", failureKind);
      if (tournamentId) qb.where("b.tournament_id", tournamentId);
      if (needsReview === true) qb.where("j.status", "needs_review");
      if (needsReview === false) qb.where((w) => w.whereNull("j.status").orWhereNot("j.status", "needs_review"));
      applyCursor(qb, cursor, "b.created_at", ["b.id"]);
    })
    .orderBy([
      { column: "b.created_at", order: "desc" },
      { column: "b.id", order: "desc" },
    ])
    .limit(limit + 1)
    .select(
      "b.id",
      "b.status",
      "b.failure_kind",
      "b.tournament_id",
      "b.match_id",
      "b.claimed_by",
      "b.lease_expires_at",
      "b.run_attempts",
      "b.created_at",
      "b.started_at",
      "b.finished_at",
      "b.mode",
      "b.official",
      "t.name as tournament_name",
      "j.id as j_id",
      "j.kind as j_kind",
      "j.status as j_status",
      "j.attempts as j_attempts",
      "j.max_attempts as j_max_attempts",
      "j.error_class as j_error_class",
      "j.last_error as j_last_error",
      "j.payload as j_payload",
      db.raw(cursorTsSql("b.created_at")),
    );
  const rows = (await runCursorQuery(query, cursor)) as Record<string, unknown>[];
  const page = rows.slice(0, limit);
  const ctfOn = await ctfEnabled(db);
  const items = page.map((r) => {
    const job = r.j_id
      ? ({
          id: r.j_id,
          kind: r.j_kind,
          status: r.j_status,
          attempts: r.j_attempts,
          max_attempts: r.j_max_attempts,
          error_class: r.j_error_class,
          last_error: r.j_last_error,
          payload: r.j_payload,
        } as unknown as JobRow)
      : null;
    return battleView(r as unknown as BattleRow & { tournament_name: string | null }, job, ctfOn);
  });
  const last = page.at(-1);
  return {
    items,
    ...(rows.length > limit && last ? { nextCursor: encodeCursor(last, [last.id as string]) } : {}),
  };
}

export async function listAdminJobs(db: Db, q: Record<string, unknown>, limit: number) {
  const status = enumParam(q.status, JOB_STATUSES, "status");
  const kind = enumParam(q.kind, ALL_JOB_KINDS, "kind");
  const tournamentId = uuidParam(q.tournamentId, "tournamentId");
  const battleId = uuidParam(q.battleId, "battleId");
  const cursor = decodeCursor(q.cursor as string | undefined);
  const query = db("jobs as j")
    .modify((qb) => {
      if (status) qb.where("j.status", status);
      if (kind) qb.where("j.kind", kind);
      if (battleId) qb.whereRaw("j.payload->>'battleId' = ?", [battleId]);
      if (tournamentId) {
        qb.where((w) =>
          w
            .whereRaw("j.payload->>'tournamentId' = ?", [tournamentId])
            .orWhereRaw("j.payload->>'battleId' IN (SELECT b.id::text FROM battles b WHERE b.tournament_id = ?)", [
              tournamentId,
            ]),
        );
      }
      applyCursor(qb, cursor, "j.created_at", ["j.id"]);
    })
    .orderBy([
      { column: "j.created_at", order: "desc" },
      { column: "j.id", order: "desc" },
    ])
    .limit(limit + 1)
    .select("j.*", db.raw(cursorTsSql("j.created_at")));
  const rows = (await runCursorQuery(query, cursor)) as (JobRow & Record<string, unknown>)[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const ctxs = await loadReviewContexts(db, page);
  const ctfOn = await ctfEnabled(db);
  return {
    items: page.map((j) => jobView(j, null, reviewContextOf(j, ctxs), ctfOn)),
    ...(rows.length > limit && last ? { nextCursor: encodeCursor(last, [last.id]) } : {}),
  };
}

export async function getAdminJob(db: Db, jobId: string) {
  if (!isUuid(jobId)) throw notFound();
  const j = (await db("jobs").where({ id: jobId }).first()) as JobRow | undefined;
  if (!j) throw notFound();
  const bid = battleIdOf(j);
  const b = bid ? ((await db("battles").where({ id: bid }).first()) as BattleRow | undefined) : undefined;
  const ctxs = await loadReviewContexts(db, [j]);
  return {
    ...jobView(j, b ?? null, reviewContextOf(j, ctxs), await ctfEnabled(db)),
    failureCounts: failureCountsOf(j),
    battle: b
      ? {
          id: b.id,
          status: b.status,
          failureKind: b.failure_kind,
          tournamentId: b.tournament_id,
          matchId: b.match_id,
          runAttempts: b.run_attempts,
          lease: leaseOf(b),
          startedAt: iso(b.started_at),
          finishedAt: iso(b.finished_at),
        }
      : null,
  };
}

// ---------------------------------------------------------------- cancelar

/**
 * Cancela una batalla `scheduled` o `running` (también con su trabajo en `queued`, `running` o `needs_review`).
 * TERMINAL y coherente: `failed` + `failure_kind = 'cancelled'`, sin resultado, sin Elo ni standings (no se encola
 * `process_result`), reserva y lease liberados, trabajo `failed`. Idempotente: cancelar una ya cancelada ⇒ 200
 * `changed: false` sin otra auditoría. `finished` o `failed` por otra causa ⇒ 409.
 */
export async function cancelBattle(db: Db, ctx: Ctx, battleId: string, reasonRaw: unknown) {
  if (!isUuid(battleId)) throw notFound();
  const reason = parseReason(reasonRaw);
  const peek = (await db("battles").where({ id: battleId }).first("tournament_id")) as
    { tournament_id: string | null } | undefined;
  if (!peek) throw notFound();
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    if (peek.tournament_id) await lockTournament(t, peek.tournament_id);
    const job = (await t("jobs")
      .where({ dedupe_key: `run_battle:${battleId}` })
      .forUpdate()
      .first()) as JobRow | undefined;
    const b = (await t("battles").where({ id: battleId }).forUpdate().first()) as BattleRow | undefined;
    if (!b) throw notFound();
    if (b.status === "failed" && b.failure_kind === "cancelled") {
      return { battleId, status: b.status, failureKind: b.failure_kind, changed: false, stopping: false };
    }
    if (b.status !== "scheduled" && b.status !== "running") {
      throw conflict("battle_not_cancellable", `La batalla está ${b.status}: no se puede cancelar`, {
        status: b.status,
        failureKind: b.failure_kind,
      });
    }
    const wasLive = liveLease(b);
    const n = await t("battles")
      .where({ id: battleId })
      .whereIn("status", ["scheduled", "running"])
      .update({ status: "failed", failure_kind: "cancelled", claimed_by: null, lease_expires_at: null });
    if (n !== 1) throw conflict("battle_not_cancellable", "La batalla cambió de estado: vuelve a cargarla");
    let jobPrev: string | null = null;
    if (job && ["queued", "running", "needs_review"].includes(job.status)) {
      jobPrev = job.status;
      await t("jobs").where({ id: job.id }).update({
        status: "failed",
        locked_by: null,
        locked_at: null,
        error_class: null,
        last_error: "[admin_cancelled] batalla cancelada por un administrador",
        updated_at: t.fn.now(),
      });
    }
    await audit(t, {
      actorId: ctx.actorId,
      action: "admin.battle.cancelled",
      target: `battle:${battleId}`,
      detail: {
        previousStatus: b.status,
        wasRunning: b.status === "running",
        leaseWasLive: wasLive,
        jobId: job?.id ?? null,
        jobPreviousStatus: jobPrev,
        tournamentId: b.tournament_id,
        ...(reason ? { reason } : {}),
      },
      correlationId: ctx.correlationId,
    });
    if (b.tournament_id) await enqueueSettle(t, b.tournament_id, [battleId]);
    return { battleId, status: "failed", failureKind: "cancelled", changed: true, stopping: wasLive };
  });
}

function parseReason(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw badRequest("reason debe ser un texto");
  const s = raw.trim();
  if (s.length > 200) throw badRequest("reason admite como mucho 200 caracteres");
  // Texto libre del admin: se guarda redactado (no es sitio para credenciales).
  return redactError(s);
}

// ------------------------------------------------------------ reencolar

interface Located {
  job: JobRow;
  battle: BattleRow | null;
  tournamentId: string | null;
}

/** Lee (sin bloquear) el trabajo y su torneo para tomar el cerrojo consultivo ANTES de bloquear filas. */
async function peekJob(db: Db, jobId: string): Promise<{ tournamentId: string | null }> {
  if (!isUuid(jobId)) throw notFound();
  const j = (await db("jobs").where({ id: jobId }).first()) as JobRow | undefined;
  if (!j) throw notFound();
  const bid = battleIdOf(j);
  let tid = tournamentIdOfPayload(j);
  if (!tid && bid) {
    const b = (await db("battles").where({ id: bid }).first("tournament_id")) as
      { tournament_id: string | null } | undefined;
    tid = b?.tournament_id ?? null;
  }
  return { tournamentId: tid };
}

async function lockJobForReview(
  t: Db,
  jobId: string,
  peekTournament: string | null,
  action: "requeue" | "discard",
): Promise<Located> {
  if (peekTournament) await lockTournament(t, peekTournament);
  const job = (await t("jobs").where({ id: jobId }).forUpdate().first()) as JobRow | undefined;
  if (!job) throw notFound();
  if (job.status !== "needs_review") {
    throw conflict("job_not_in_review", `El trabajo está ${job.status}: sólo se actúa sobre needs_review`, {
      status: job.status,
    });
  }
  const allowed: readonly string[] = action === "discard" ? DISCARDABLE_JOB_KINDS : WORKER_JOB_KINDS;
  if (!allowed.includes(job.kind)) {
    const b = action === "discard" ? kindNotDiscardable(job.kind) : kindNotRequeueable(job.kind);
    throw conflict(b.code, b.message, { kind: job.kind });
  }
  const bid = battleIdOf(job);
  const battle =
    job.kind === "run_battle" && bid
      ? (((await t("battles").where({ id: bid }).forUpdate().first()) as BattleRow | undefined) ?? null)
      : null;
  let tournamentId = tournamentIdOfPayload(job) ?? battle?.tournament_id ?? null;
  if (!tournamentId && !battle && bid) {
    const other = (await t("battles").where({ id: bid }).first("tournament_id")) as
      { tournament_id: string | null } | undefined;
    tournamentId = other?.tournament_id ?? null;
  }
  if (tournamentId !== peekTournament) {
    // El trabajo/la batalla cambió de torneo entre la lectura y el cerrojo: imposible en el producto, pero no se
    // actúa sin el cerrojo correcto.
    throw conflict("job_changed", "El trabajo cambió mientras se procesaba: vuelve a intentarlo");
  }
  return { job, battle, tournamentId };
}

/**
 * Reencola un trabajo `needs_review` con intentos NUEVOS y controlados: `max_attempts = attempts + base` (los
 * intentos ya gastados no se borran, así el testigo `locked_by`+`attempts` de una entrega antigua nunca vuelve a
 * casar), se limpian los fallos por clase y se cuenta el reencolado (máx. `MAX_ADMIN_REQUEUES`). Si es `run_battle`,
 * la batalla vuelve a `scheduled` SÓLO si nadie la ejecuta (sin lease vivo), no terminó, no se canceló y su match y
 * su torneo siguen abiertos (no se reabre lo ya cerrado ni se rehace un resultado). Un modo DESHABILITADO ahora
 * (ctf-practice.ts) tampoco se reencola: 409 con el mismo código y mensaje que al crear la batalla.
 */
export async function requeueJob(db: Db, ctx: Ctx, jobId: string) {
  const peek = await peekJob(db, jobId);
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const { job, battle, tournamentId } = await lockJobForReview(t, jobId, peek.tournamentId, "requeue");
    const requeues = requeuesOf(job);
    if (requeues >= MAX_ADMIN_REQUEUES) {
      throw conflict(
        "requeue_limit",
        `Este trabajo ya se reencoló ${requeues} veces: descártalo o revisa la causa (${errorCodeOf(job.last_error) ?? "sin código"})`,
      );
    }
    let battlePrev: string | null = null;
    if (job.kind === "run_battle") {
      if (!battle) throw conflict("battle_missing", "La batalla de este trabajo ya no existe: descártalo");
      if (battle.status === "finished") {
        throw conflict("battle_already_finished", "La batalla ya terminó con resultado: no hay nada que reintentar");
      }
      if (battle.failure_kind === "cancelled") {
        throw conflict("battle_cancelled", "La batalla fue cancelada: no se reencola");
      }
      if (liveLease(battle)) {
        throw conflict("battle_busy", "La batalla se está ejecutando ahora mismo: no se reencola (evita duplicarla)");
      }
      const modeDisabled = disabledModeReason(battle.mode, await ctfEnabled(t));
      if (modeDisabled !== null) throw conflict(CTF_DISABLED_CODE, modeDisabled, { mode: battle.mode });
      if (battle.tournament_id) await assertBattleReopenable(t, battle);
      battlePrev = battle.status;
      if (battle.status !== "scheduled") {
        const n = await t("battles").where({ id: battle.id, status: battle.status }).update({
          status: "scheduled",
          failure_kind: "none",
          claimed_by: null,
          lease_expires_at: null,
          started_at: null,
          finished_at: null,
        });
        if (n !== 1) throw conflict("battle_busy", "La batalla cambió de estado: vuelve a cargarla");
      }
    }
    const p = payloadOf(job);
    const base =
      typeof p[BASE_MAX_KEY] === "number" && Number.isInteger(p[BASE_MAX_KEY]) && (p[BASE_MAX_KEY] as number) > 0
        ? (p[BASE_MAX_KEY] as number)
        : Math.max(1, Math.min(job.max_attempts || DEFAULT_REQUEUE_ALLOWANCE, 10));
    const { [FAILURE_COUNTS_KEY]: _dropped, ...rest } = p;
    void _dropped;
    const newMax = job.attempts + base;
    const n = await t("jobs")
      .where({ id: job.id, status: "needs_review" })
      .update({
        status: "queued",
        locked_by: null,
        locked_at: null,
        run_after: t.fn.now(),
        max_attempts: newMax,
        error_class: null,
        last_error: `[admin_requeued] ${String(job.last_error ?? "").slice(0, 1000)}`,
        payload: JSON.stringify({ ...rest, [REQUEUES_KEY]: requeues + 1, [BASE_MAX_KEY]: base }),
        updated_at: t.fn.now(),
      });
    if (n !== 1) throw conflict("job_not_in_review", "El trabajo cambió de estado: vuelve a cargarlo");
    await audit(t, {
      actorId: ctx.actorId,
      action: "admin.job.requeued",
      target: `job:${job.id}`,
      detail: {
        kind: job.kind,
        battleId: battle?.id ?? null,
        battlePreviousStatus: battlePrev,
        tournamentId,
        previousAttempts: job.attempts,
        previousMaxAttempts: job.max_attempts,
        newMaxAttempts: newMax,
        adminRequeues: requeues + 1,
        lastErrorCode: errorCodeOf(job.last_error),
      },
      correlationId: ctx.correlationId,
    });
    return { jobId: job.id, status: "queued", maxAttempts: newMax, adminRequeues: requeues + 1 };
  });
}

/** Una batalla de torneo sólo se reabre si su torneo sigue `running` y su match no está cerrado. */
async function assertBattleReopenable(t: Db, battle: BattleRow): Promise<void> {
  const tour = (await t("tournaments").where({ id: battle.tournament_id! }).first("state")) as
    { state: string } | undefined;
  if (!tour || tour.state !== "running") {
    throw conflict("tournament_not_running", `El torneo está ${tour?.state ?? "eliminado"}: la batalla no se reabre`);
  }
  if (battle.match_id) {
    const m = (await t("matches").where({ id: battle.match_id }).first("state")) as { state: string } | undefined;
    if (m && (m.state === "finished" || m.state === "failed")) {
      throw conflict(
        "match_closed",
        "Su enfrentamiento ya se cerró (con o sin resultado): reabrir la batalla cambiaría un resultado cerrado",
      );
    }
  }
}

// ------------------------------------------------------------ descartar

/**
 * Descarta un trabajo `needs_review`: estado TERMINAL `failed`, sin resultado. Si es `run_battle` y la batalla sigue
 * abierta (`scheduled`, o `running` con el lease vencido), pasa a `failed` + `cancelled`; si ya era terminal no se
 * toca. Con lease vivo ⇒ 409 (se está ejecutando: usa cancelar). En un torneo, encola su avance. Si es `bot_build`,
 * cierra además lo que hubiera quedado abierto de su build (`closeDiscardedBuild`).
 */
export async function discardJob(db: Db, ctx: Ctx, jobId: string) {
  const peek = await peekJob(db, jobId);
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const { job, battle, tournamentId } = await lockJobForReview(t, jobId, peek.tournamentId, "discard");
    let battleClosed = false;
    if (battle) {
      if (liveLease(battle)) {
        throw conflict("battle_busy", "La batalla se está ejecutando ahora mismo: cancélala en lugar de descartar");
      }
      if (battle.status === "scheduled" || battle.status === "running") {
        const n = await t("battles")
          .where({ id: battle.id, status: battle.status })
          .update({ status: "failed", failure_kind: "cancelled", claimed_by: null, lease_expires_at: null });
        if (n !== 1) throw conflict("battle_busy", "La batalla cambió de estado: vuelve a cargarla");
        battleClosed = true;
      }
    }
    const build = job.kind === "bot_build" ? await closeDiscardedBuild(t, job) : null;
    await t("jobs")
      .where({ id: job.id, status: "needs_review" })
      .update({
        status: "failed",
        locked_by: null,
        locked_at: null,
        last_error: `[admin_discarded] ${String(job.last_error ?? "").slice(0, 1000)}`,
        updated_at: t.fn.now(),
      });
    await audit(t, {
      actorId: ctx.actorId,
      action: "admin.job.discarded",
      target: `job:${job.id}`,
      detail: {
        kind: job.kind,
        battleId: battle?.id ?? null,
        battlePreviousStatus: battle?.status ?? null,
        battleClosed,
        tournamentId,
        ...(build ?? {}),
        attempts: job.attempts,
        lastErrorCode: errorCodeOf(job.last_error),
      },
      correlationId: ctx.correlationId,
    });
    if (tournamentId) await enqueueSettle(t, tournamentId, battle ? [battle.id] : []);
    return { jobId: job.id, status: "failed", battleClosed };
  });
}

/** Motivo que ve el dueño; con este prefijo la web lo explica como fallo de la plataforma, no de su código. */
const DISCARDED_BUILD_REASON = "build no verificable: un administrador descartó una validación que no pudo completarse";

/**
 * El build-worker aparca el trabajo y cierra build y versión en la misma transacción, pero hasta ahora eran dos: un
 * trabajo aparcado por un worker que murió entre medias tiene el build abierto y la versión `validating`, de donde el
 * dueño no puede reenviarla. Al descartar se cierra eso mismo (build `failed`, versión `rejected`: puede reenviarla). No se toca nada si el build ya estaba cerrado
 * (lo normal) ni la versión si tiene OTRO build abierto (el dueño ya la reenvió y ese decide). Orden de cerrojos
 * `builds → bot_versions`, el de `completeBuild` y el build-worker.
 */
async function closeDiscardedBuild(t: Db, job: JobRow) {
  const buildId = uuidOrNull(payloadOf(job).buildId);
  const ref = buildId
    ? ((await t("builds").where({ id: buildId }).first("bot_id", "version")) as
        { bot_id: string; version: number } | undefined)
    : undefined;
  if (!buildId || !ref) return { buildId, buildClosed: false, versionRejected: false };
  const open = (await t("builds")
    .where({ bot_id: ref.bot_id, version: ref.version })
    .whereIn("status", ["queued", "running"])
    .orderBy("id")
    .forUpdate()
    .select("id")) as { id: string }[];
  const buildClosed = open.some((b) => b.id === buildId);
  let versionRejected = false;
  if (buildClosed) {
    await t("builds").where({ id: buildId }).update({ status: "failed", updated_at: t.fn.now() });
    if (open.length === 1) {
      const n = await t("bot_versions")
        .where({ bot_id: ref.bot_id, version: ref.version, state: "validating" })
        .update({ state: "rejected", rejection_reason: DISCARDED_BUILD_REASON });
      versionRejected = n === 1;
    }
  }
  return { buildId, botId: ref.bot_id, version: ref.version, buildClosed, versionRejected };
}

// ------------------------------------------------------------ desatascar

type StuckClass = "live" | "waiting" | "stuck";
interface Analysis {
  tournament: { id: string; name: string; state: string };
  battles: { id: string; status: string; jobStatus: string | null; cls: StuckClass; matchId: string | null }[];
  failedOpen: string[];
  readyMatches: number;
  reviewJobs: { id: string; kind: string; lastErrorCode: string | null }[];
  /** V1 ADM-4b · sólo con el torneo `closed`: su trabajo `generate_schedule` y si ya hay enfrentamientos. */
  schedule: ScheduleState | null;
}

async function analyze(t: Db, tournamentId: string, lock: boolean): Promise<Analysis> {
  const tour = (await t("tournaments").where({ id: tournamentId }).first("id", "name", "state")) as
    { id: string; name: string; state: string } | undefined;
  if (!tour) throw notFound();
  const open = (await t("battles")
    .where({ tournament_id: tournamentId })
    .whereIn("status", ["scheduled", "running"])
    .orderBy("id")
    .select("id")) as { id: string }[];
  const battles: Analysis["battles"] = [];
  for (const { id } of open) {
    let jq = t("jobs").where({ dedupe_key: `run_battle:${id}` });
    if (lock) jq = jq.forUpdate();
    const job = (await jq.first()) as JobRow | undefined;
    let bq = t("battles").where({ id });
    if (lock) bq = bq.forUpdate();
    const b = (await bq.first()) as BattleRow | undefined;
    if (!b || (b.status !== "scheduled" && b.status !== "running")) continue;
    let cls: StuckClass;
    if (liveLease(b)) cls = "live";
    else if (job && (job.status === "queued" || job.status === "running")) cls = "waiting";
    else cls = "stuck"; // sin trabajo, o con su trabajo en needs_review/failed/done: nada lo ejecutará
    battles.push({ id, status: b.status, jobStatus: job?.status ?? null, cls, matchId: b.match_id });
  }
  const failedOpen = (
    (await t("battles as b")
      .join("matches as m", "m.id", "b.match_id")
      .where("b.tournament_id", tournamentId)
      .where("b.status", "failed")
      .whereNotIn("m.state", ["finished", "failed"])
      .select("b.id")) as { id: string }[]
  ).map((r) => r.id);
  // Matches abiertos con TODOS sus juegos terminales (p. ej. `process_result` aparcado): el rescate los cierra.
  const ready = (await t.raw(
    `SELECT count(*)::int AS n FROM matches m
      WHERE m.tournament_id = ? AND m.state NOT IN ('finished','failed')
        AND EXISTS (SELECT 1 FROM battles b WHERE b.match_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM battles b WHERE b.match_id = m.id AND b.status NOT IN ('finished','failed'))`,
    [tournamentId],
  )) as { rows: { n: number }[] };
  const reviewJobs = (
    (await t("jobs")
      .where({ status: "needs_review" })
      .where((w) =>
        w
          .whereRaw("payload->>'tournamentId' = ?", [tournamentId])
          .orWhereRaw("payload->>'battleId' IN (SELECT b.id::text FROM battles b WHERE b.tournament_id = ?)", [
            tournamentId,
          ]),
      )
      .orderBy("created_at")
      .limit(200)
      .select("id", "kind", "last_error")) as { id: string; kind: string; last_error: string | null }[]
  ).map((j) => ({ id: j.id, kind: j.kind, lastErrorCode: errorCodeOf(j.last_error) }));
  const schedule = tour.state === "closed" ? await scheduleStateOf(t, tour.id, lock) : null;
  return { tournament: tour, battles, failedOpen, readyMatches: ready.rows[0]?.n ?? 0, reviewJobs, schedule };
}

function reportView(a: Analysis) {
  const count = (c: StuckClass) => a.battles.filter((b) => b.cls === c).length;
  const stuck = count("stuck");
  return {
    tournament: a.tournament,
    stuckBattles: a.battles
      .filter((b) => b.cls === "stuck")
      .map((b) => ({ id: b.id, status: b.status, jobStatus: b.jobStatus })),
    liveBattles: count("live"),
    waitingBattles: count("waiting"),
    failedBattlesPendingSettle: a.failedOpen.length,
    matchesReadyToClose: a.readyMatches,
    needsReviewJobs: a.reviewJobs,
    canUnstick: a.tournament.state === "running" && (stuck > 0 || a.failedOpen.length > 0 || a.readyMatches > 0),
    confirmPhrase: tournamentUnstickPhrase(a.tournament.id),
    schedule: a.schedule ? scheduleView(a.tournament.id, a.schedule) : null,
    impact: a.schedule
      ? scheduleView(a.tournament.id, a.schedule).impact
      : a.tournament.state !== "running"
        ? `El torneo está ${a.tournament.state}: no hay nada que desatascar.`
        : `Se cerrarán ${stuck} batalla(s) atascada(s) como fallidas SIN resultado y el worker cerrará sus ` +
          `enfrentamientos con la política de batalla fallida (sin ganador; en eliminatorias avanza el mejor ` +
          `cabeza de serie; una final sin resultado deja el torneo sin campeón). No se inventa ningún resultado ` +
          `ni se toca el Elo. Batallas en juego o en cola que no se tocan: ${count("live") + count("waiting")}.`,
  };
}

export async function getTournamentStuckReport(db: Db, tournamentId: string) {
  if (!isUuid(tournamentId)) throw notFound();
  return reportView(await analyze(db, tournamentId, false));
}

/**
 * Desatasca un torneo con calendario (matriz 5.T3): cierra como `failed` (infraestructura, sin resultado) las
 * batallas abiertas que NADA va a ejecutar (su trabajo está `needs_review`, `failed`, `done` o no existe) y aparca
 * como `failed` sus trabajos `needs_review`; después encola `settle_tournament`, que aplica la política existente.
 * Nunca toca una batalla con lease vivo ni una en cola. Sin nada que hacer ⇒ 200 `changed: false`, sin auditoría.
 */
export async function unstickTournament(db: Db, ctx: Ctx, tournamentId: string) {
  if (!isUuid(tournamentId)) throw notFound();
  const exists = await db("tournaments").where({ id: tournamentId }).first("id");
  if (!exists) throw notFound();
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    await lockTournament(t, tournamentId);
    const a = await analyze(t, tournamentId, true);
    if (a.tournament.state !== "running") {
      throw conflict("tournament_not_running", `El torneo está ${a.tournament.state}: no hay nada que desatascar`, {
        state: a.tournament.state,
      });
    }
    const stuck = a.battles.filter((b) => b.cls === "stuck");
    if (stuck.length === 0 && a.failedOpen.length === 0 && a.readyMatches === 0) {
      return { tournamentId, changed: false, closedBattles: [] as string[], ...countsOf(a) };
    }
    const closed: string[] = [];
    for (const b of stuck) {
      const n = await t("battles")
        .where({ id: b.id })
        .whereIn("status", ["scheduled", "running"])
        .update({ status: "failed", failure_kind: "infrastructure", claimed_by: null, lease_expires_at: null });
      if (n === 1) closed.push(b.id);
      if (b.jobStatus === "needs_review") {
        await t("jobs")
          .where({ dedupe_key: `run_battle:${b.id}`, status: "needs_review" })
          .update({
            status: "failed",
            last_error: t.raw("'[admin_unstuck] ' || left(coalesce(last_error, ''), 1000)"),
            updated_at: t.fn.now(),
          });
      }
    }
    await audit(t, {
      actorId: ctx.actorId,
      action: "admin.tournament.unstuck",
      target: `tournament:${tournamentId}`,
      detail: { closedBattles: closed, ...countsOf(a) },
      correlationId: ctx.correlationId,
    });
    await enqueueSettle(t, tournamentId, [...closed, ...a.failedOpen]);
    return { tournamentId, changed: true, closedBattles: closed, ...countsOf(a) };
  });
}

function countsOf(a: Analysis) {
  return {
    failedBattlesPendingSettle: a.failedOpen.length,
    matchesReadyToClose: a.readyMatches,
    liveBattles: a.battles.filter((b) => b.cls === "live").length,
    waitingBattles: a.battles.filter((b) => b.cls === "waiting").length,
  };
}

// ------------------------------------------------- torneo sin calendario (ADM-4b)

/**
 * V1 ADM-4b · Un torneo `closed` cuyo `generate_schedule` acabó en `needs_review` (o descartado: `failed`) se queda
 * cerrado y SIN calendario: nada lo hará avanzar. Desde «Batallas y cola» el admin puede reintentar la generación
 * (sin duplicar: el worker la hace en UNA transacción con la fila del torneo bloqueada y comprueba que no haya
 * enfrentamientos) o cancelar el torneo con la semántica de #288/#289: sólo el estado pasa a `cancelled` (terminal),
 * inscripciones y auditoría se conservan, ningún resultado se inventa y queda en `audit_log`.
 */
interface ScheduleState {
  job: JobRow | null;
  matches: number;
  battles: number;
  modeAllowed: boolean;
  mode: string;
}

const scheduleDedupe = (tournamentId: string) => `generate_schedule:${tournamentId}`;

async function scheduleStateOf(t: Db, tournamentId: string, lock: boolean): Promise<ScheduleState> {
  let jq = t("jobs").where({ dedupe_key: scheduleDedupe(tournamentId) });
  if (lock) jq = jq.forUpdate();
  const job = ((await jq.first()) as JobRow | undefined) ?? null;
  const tour = (await t("tournaments").where({ id: tournamentId }).first("mode")) as { mode: string };
  const m = (await t("matches").where({ tournament_id: tournamentId }).count({ n: "*" }).first()) as { n: unknown };
  const b = (await t("battles").where({ tournament_id: tournamentId }).count({ n: "*" }).first()) as { n: unknown };
  return {
    job,
    matches: Number(m?.n ?? 0),
    battles: Number(b?.n ?? 0),
    modeAllowed: isTournamentModeAllowed(tour.mode),
    mode: tour.mode,
  };
}

/** ¿La generación está atascada? Su trabajo no se va a ejecutar: `needs_review`, descartado (`failed`) o ausente. */
const scheduleStuck = (s: ScheduleState) => !s.job || s.job.status === "needs_review" || s.job.status === "failed";

/** Motivo por el que NO se puede reintentar (null = se puede). */
function scheduleRetryBlocker(s: ScheduleState): { code: string; message: string } | null {
  if (!s.modeAllowed) {
    return { code: "tournament_mode_not_allowed", message: tournamentModeNotAllowedReason(s.mode) };
  }
  if (s.job && (s.job.status === "queued" || s.job.status === "running")) {
    return { code: "schedule_in_progress", message: "La generación del calendario ya está en cola o en marcha" };
  }
  if (s.job?.status === "done") {
    return { code: "schedule_done", message: "La generación del calendario ya terminó: recarga el torneo" };
  }
  if (s.matches > 0 || s.battles > 0) {
    return {
      code: "schedule_partial",
      message:
        "El torneo tiene un calendario parcial de una generación anterior: reintentarlo lo duplicaría; cancélalo",
    };
  }
  if (s.job && requeuesOf(s.job) >= MAX_ADMIN_REQUEUES) {
    return {
      code: "requeue_limit",
      message: `El calendario ya se reintentó ${MAX_ADMIN_REQUEUES} veces: cancela el torneo`,
    };
  }
  return null;
}

function scheduleView(tournamentId: string, s: ScheduleState) {
  const retry = scheduleRetryBlocker(s);
  const stuck = scheduleStuck(s);
  return {
    job: s.job
      ? {
          id: s.job.id,
          status: s.job.status,
          attempts: s.job.attempts,
          maxAttempts: s.job.max_attempts,
          lastErrorCode: errorCodeOf(s.job.last_error),
          lastError: redactError(s.job.last_error),
          adminRequeues: requeuesOf(s.job),
        }
      : null,
    matches: s.matches,
    battles: s.battles,
    stuck,
    actions: { retry: stuck && retry === null, cancel: stuck },
    retryBlockedBy: stuck ? (retry?.code ?? null) : "schedule_not_stuck",
    confirmPhrases: { retry: scheduleRetryPhrase(tournamentId), cancel: tournamentCancelPhrase(tournamentId) },
    impact: !stuck
      ? "El torneo está cerrado y su calendario se está generando: no hay nada que hacer todavía."
      : "El torneo está cerrado y SIN calendario: su generación falló y nada la va a repetir. Puedes reintentarla " +
        "(se genera entera o nada, nunca duplicada) o cancelar el torneo (queda cancelado, se conservan las " +
        "inscripciones y no se inventa ningún resultado).",
  };
}

/** Bloquea el torneo (cerrojo consultivo + fila) y comprueba que está `closed`. */
async function lockClosedTournament(t: Db, tournamentId: string) {
  await lockTournament(t, tournamentId);
  const tour = (await t("tournaments").where({ id: tournamentId }).forUpdate().first()) as
    { id: string; state: string; mode: string; created_by: string | null } | undefined;
  if (!tour) throw notFound();
  if (tour.state !== "closed") {
    throw conflict(
      "tournament_not_closed",
      `El torneo está ${tour.state}: sólo se actúa sobre un torneo cerrado sin calendario`,
      { state: tour.state },
    );
  }
  return tour;
}

/**
 * Reintenta la generación del calendario de un torneo `closed` atascado: su `generate_schedule` vuelve a `queued` con
 * intentos nuevos y controlados (como `requeueJob`: `max_attempts = attempts + base`, máx. `MAX_ADMIN_REQUEUES`). Sin
 * trabajo se crea uno con su `dedupe_key`. NUNCA duplica: con la generación en cola o en marcha ⇒ 409
 * `schedule_in_progress`; con un calendario parcial ⇒ 409 `schedule_partial`; y el worker vuelve a comprobar `closed`
 * y la ausencia de enfrentamientos dentro de su transacción.
 */
export async function retryTournamentSchedule(db: Db, ctx: Ctx, tournamentId: string) {
  if (!isUuid(tournamentId)) throw notFound();
  const exists = await db("tournaments").where({ id: tournamentId }).first("id");
  if (!exists) throw notFound();
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    await lockClosedTournament(t, tournamentId);
    const s = await scheduleStateOf(t, tournamentId, true);
    const blocker = scheduleRetryBlocker(s);
    if (blocker) throw conflict(blocker.code, blocker.message);
    let jobId: string;
    let newMax: number;
    let requeues: number;
    if (s.job) {
      const p = payloadOf(s.job);
      const base =
        typeof p[BASE_MAX_KEY] === "number" && Number.isInteger(p[BASE_MAX_KEY]) && (p[BASE_MAX_KEY] as number) > 0
          ? (p[BASE_MAX_KEY] as number)
          : Math.max(1, Math.min(s.job.max_attempts || DEFAULT_REQUEUE_ALLOWANCE, 10));
      const { [FAILURE_COUNTS_KEY]: _dropped, ...rest } = p;
      void _dropped;
      newMax = s.job.attempts + base;
      requeues = requeuesOf(s.job) + 1;
      const n = await t("jobs")
        .where({ id: s.job.id })
        .whereIn("status", ["needs_review", "failed"])
        .update({
          status: "queued",
          locked_by: null,
          locked_at: null,
          run_after: t.fn.now(),
          max_attempts: newMax,
          error_class: null,
          last_error: `[admin_schedule_retry] ${String(s.job.last_error ?? "").slice(0, 1000)}`,
          payload: JSON.stringify({ ...rest, tournamentId, [REQUEUES_KEY]: requeues, [BASE_MAX_KEY]: base }),
          updated_at: t.fn.now(),
        });
      if (n !== 1) throw conflict("schedule_in_progress", "El trabajo del calendario cambió de estado: recarga");
      jobId = s.job.id;
    } else {
      newMax = DEFAULT_REQUEUE_ALLOWANCE;
      requeues = 1;
      const [row] = await t("jobs")
        .insert({
          kind: "generate_schedule",
          payload: JSON.stringify({ tournamentId, [REQUEUES_KEY]: 1, [BASE_MAX_KEY]: DEFAULT_REQUEUE_ALLOWANCE }),
          dedupe_key: scheduleDedupe(tournamentId),
          max_attempts: newMax,
        })
        .returning("id");
      jobId = (row as { id: string }).id;
    }
    await audit(t, {
      actorId: ctx.actorId,
      action: "admin.tournament.schedule_retried",
      target: `tournament:${tournamentId}`,
      detail: {
        jobId,
        previousStatus: s.job?.status ?? null,
        previousAttempts: s.job?.attempts ?? 0,
        newMaxAttempts: newMax,
        adminRequeues: requeues,
        lastErrorCode: errorCodeOf(s.job?.last_error ?? null),
      },
      correlationId: ctx.correlationId,
    });
    return { tournamentId, jobId, status: "queued", maxAttempts: newMax, adminRequeues: requeues };
  });
}

/**
 * Cancela un torneo `closed` cuya generación de calendario está atascada (#288/#289): estado `cancelled` (terminal),
 * nada más; inscripciones, enfrentamientos y batallas que hubiera se conservan y no se escribe ningún resultado (el
 * worker no ejecuta batallas ni genera calendario de un torneo cancelado). Su `generate_schedule` en revisión pasa a
 * `failed`. Con la generación en cola o en marcha ⇒ 409 `schedule_in_progress` (no está atascado). Auditado con la
 * acción de siempre, `tournament.cancelled`, y `via: "admin_queue"`.
 */
export async function cancelStuckTournament(db: Db, ctx: Ctx, tournamentId: string, reasonRaw: unknown) {
  if (!isUuid(tournamentId)) throw notFound();
  const reason = parseReason(reasonRaw);
  const exists = await db("tournaments").where({ id: tournamentId }).first("id");
  if (!exists) throw notFound();
  return db.transaction(async (trx) => {
    const t = trx as unknown as Db;
    const tour = await lockClosedTournament(t, tournamentId);
    const s = await scheduleStateOf(t, tournamentId, true);
    if (!scheduleStuck(s)) {
      throw conflict(
        "schedule_in_progress",
        "La generación del calendario está en cola o en marcha: el torneo no está atascado",
      );
    }
    const n = await t("tournaments").where({ id: tournamentId, state: "closed" }).update({ state: "cancelled" });
    if (n !== 1) throw conflict("tournament_not_closed", "El torneo cambió de estado: recarga");
    if (s.job?.status === "needs_review") {
      await t("jobs")
        .where({ id: s.job.id, status: "needs_review" })
        .update({
          status: "failed",
          last_error: t.raw("'[admin_tournament_cancelled] ' || left(coalesce(last_error, ''), 1000)"),
          updated_at: t.fn.now(),
        });
    }
    const entries = (await t("entries").where({ tournament_id: tournamentId }).count({ n: "*" }).first()) as {
      n: unknown;
    };
    await audit(t, {
      actorId: ctx.actorId,
      action: "tournament.cancelled",
      target: `tournament:${tournamentId}`,
      detail: {
        from: "closed",
        entries: Number(entries?.n ?? 0),
        by: ctx.actorId !== null && ctx.actorId === tour.created_by ? "owner" : "staff",
        via: "admin_queue",
        scheduleJobStatus: s.job?.status ?? null,
        lastErrorCode: errorCodeOf(s.job?.last_error ?? null),
        partialMatches: s.matches,
        ...(reason ? { reason } : {}),
      },
      correlationId: ctx.correlationId,
    });
    return { tournamentId, state: "cancelled", partialMatches: s.matches, partialBattles: s.battles };
  });
}
