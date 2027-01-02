/**
 * W-15 · Detalle de una entrada de auditoría, apto para pantalla.
 *
 * `audit_log.detail` es JSON libre y de sólo inserción: hay entradas de todas las versiones, y no todo lo que guarda se
 * puede enseñar (huellas de tokens, direcciones de ingesta, navegador, nombre interno del proceso). Por eso se decide
 * por LISTA PERMITIDA: sólo sale un campo que esté en `FIELDS`, y sólo si su valor es del tipo declarado ahí. Lo demás
 * —una clave desconocida, un tipo inesperado, un texto con pinta de token o de enlace— no sale y sólo se CUENTA
 * (`hidden`), sin decir su nombre. Un campo nuevo no aparece hasta que alguien lo añade aquí a propósito.
 */
import { SYSTEM_SETTINGS_REGISTRY, type SettingsRegistry } from "../../../../packages/system-settings/registry.js";
import { redactError } from "./admin-battle-queue.js";
import { parseIsoDateTime } from "../serialize.js";

/**
 * - `code`: palabra o código de una lista cerrada del propio servidor (`brute_force`, `restore.live`, un identificador);
 * - `text`: texto escrito por una persona o frase del servidor;
 * - `short`: identificador largo del que sólo se enseña el principio;
 * - `scalar`: número, sí/no o código;
 * - `settingKey` y `setting`: clave de un ajuste del registro y su valor; sin clave conocida no sale ninguno;
 * - `texts`: lista de frases del servidor; si una no se puede enseñar, no sale ninguna;
 * - `members`: bots inscritos con su versión;
 * - `group`: objeto cuyos campos pasan por esta misma lista.
 */
type Kind =
  | "code"
  | "text"
  | "texts"
  | "short"
  | "scalar"
  | "number"
  | "bool"
  | "date"
  | "ip"
  | "members"
  | "settingKey"
  | "setting"
  | "group";

const kinds = (kind: Kind, names: string): [string, Kind][] =>
  names
    .trim()
    .split(/\s+/)
    .map((name) => [name, kind]);

export const AUDIT_DETAIL_FIELDS: ReadonlyMap<string, Kind> = new Map([
  ...kinds(
    "code",
    `access activeSession battleId battlePreviousStatus botId buildId by category cause class consumer delegatedTo
     emittingSession enrollment entryId failureKind family forbiddenCategories id impactClass invitationId issuedBy
     issues jobId jobPreviousStatus kind lastErrorCode memberId method mode op operationId outcome phase planId
     platform preset previousStatus purpose reauth requestedBy roles scheduleJobStatus seasonId severity startedBy state streamerState teamId
     tournamentId trigger vector via`,
  ),
  ...kinds("text", "newName note previousName previousReason reason summary"),
  ...kinds("texts", "failures guardFailures overwritten"),
  ...kinds("members", "members"),
  ...kinds("short", "snapshotId"),
  ...kinds("scalar", "cap from status to"),
  ...kinds("settingKey", "key"),
  ...kinds("setting", "after before"),
  ...kinds(
    "number",
    `adminRequeues admins afterVersion attempt attempts battles beforeVersion blocked budgetCredits bytes candidates
     closedBattles count durationMinutes entries errors existingAdmins expiresInHours expiresInMinutes files fps
     fromVersion inserted loadoutRevision maxAgeDays maxAttempts maxDeletesPerRun maxFractionPerRun maxTotalBytes moved newMaxAttempts
     officialDays otherSessionsRevoked otherTokensVoided pinnedTournaments practiceDays preservedAuditRows previousAttempts
     previousMaxAttempts previousTokensVoided publishedTotal purged recoveryCodes recoveryTokensVoided restored
     revokedInvitations revokedPrevious runAttempts sessionsRevoked sizeBytes skipped toVersion total tournamentDays
     trashDays trashed unchanged version videoBitrateKbps withdrawnEntries`,
  ),
  ...kinds(
    "bool",
    `additional backup backupOk battleClosed broadcast byRequester cancelledPurge changed eligible exitMaintenance
     forced fromTrashFolder immediate janitorEnabled jobEnqueued keptCurrent leaseWasLive official ok
     otherSessionActive phrase previousLinkVoided protect publicReplays publicSpectate recoveryKitIssued
     requiresRestart resetTwoFactor secondFactor self sensitive streamerOk streamerStopped truncated twoFactorReset
     usesOverrides wasActive wasRunning`,
  ),
  ...kinds("date", "enteredAt expiresAt finishedAt modifiedAt since startedAt"),
  ...kinds("ip", "ip"),
  ...kinds("group", "impact params policy retention target"),
  // El mismo nombre guarda un recuento o una lista según la acción: `number` descarta la lista.
  ...kinds("scalar", "deleted partialMatches released revoked"),
]);

/**
 * Ajustes de streaming: `changed: { campo: { from, to } }`. Fuera de la lista quedan la dirección de ingesta y la del
 * logotipo.
 */
const STREAMING_CHANGES: ReadonlyMap<string, Kind | ReadonlyMap<string, Kind>> = new Map<
  string,
  Kind | ReadonlyMap<string, Kind>
>([
  ...kinds("bool", "enabled"),
  ...kinds("code", "encoder mode platform preset"),
  ...kinds("number", "fps videoBitrateKbps"),
  ["branding", new Map(kinds("text", "accentColor eventName primaryColor"))],
  ["retention", new Map([...kinds("bool", "enabled"), ...kinds("number", "maxAgeDays maxTotalBytes")])],
]);

/** Campos que en alguna acción son un grupo aunque su tipo principal sea otro (ajustes de visibilidad). */
const GROUP_TOO = new Set(["before", "after"]);

export interface AuditDetailField {
  /** Ruta del campo: `reason`, `policy.trashDays`. */
  field: string;
  value: string | number | boolean;
}
export interface AuditDetailView {
  fields: AuditDetailField[];
  /** Cuántos campos se guardaron y no se enseñan. Nunca cuáles. */
  hidden: number;
}

const MAX_TEXT = 500;
const MAX_FIELDS = 60;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const CODE_RE = /^[\p{L}\p{N}][\p{L}\p{N}._:+@-]{0,127}$/u;
/** Trozo normal de un código o de una palabra: letras seguidas, quizá con un número detrás, o sólo cifras. */
const PLAIN_SEGMENT = /^(?:\p{Lu}?\p{Ll}+\d{0,3}|\p{Lu}+\d{0,3}|\d+)$/u;

/** ¿Lleva un enlace o una racha de 20 o más caracteres con pinta de token, clave o huella? */
export function looksSecret(s: string): boolean {
  if (/:\/\/|\bwww\.|#\//i.test(s)) return true;
  for (const run of s.replace(UUID, " ").match(/[A-Za-z0-9_\-+/=.]{20,}/g) ?? []) {
    if (!run.split(/[_\-+/=.]+/).every((seg) => seg === "" || PLAIN_SEGMENT.test(seg))) return true;
  }
  return false;
}

const codeOf = (v: unknown): string | null =>
  typeof v === "string" && CODE_RE.test(v) && !looksSecret(v) && redactError(v) === v ? v : null;

function textOf(v: unknown): string | null {
  if (typeof v !== "string" || v.trim() === "" || looksSecret(v)) return null;
  const s = redactError(v)!;
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
}

const scalarOf = (v: unknown): string | number | boolean | null =>
  typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) ? v : codeOf(v);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function memberOf(m: unknown): string | null {
  if (!isObject(m) || Object.keys(m).some((k) => k !== "botId" && k !== "version")) return null;
  const bot = codeOf(m.botId);
  return bot !== null && Number.isInteger(m.version) ? `${bot} v${String(m.version)}` : null;
}

const IP_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|(?=[0-9a-f:.]*:)[0-9a-f:.]{2,45})$/i;

function valueOf(kind: Kind, v: unknown): string | number | boolean | null {
  switch (kind) {
    case "code":
      if (Array.isArray(v)) {
        const all = v.map(codeOf);
        return all.length > 0 && all.length <= 20 && all.every((x) => x !== null) ? all.join(", ") : null;
      }
      return typeof v === "boolean" ? v : codeOf(v);
    case "text":
      return textOf(v);
    case "texts": {
      const all = Array.isArray(v) ? v.map(textOf) : [];
      if (all.length === 0 || all.length > 20 || all.some((x) => x === null)) return null;
      const s = all.join("; ");
      return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
    }
    case "members": {
      const all = Array.isArray(v) ? v.map(memberOf) : [];
      return all.length > 0 && all.length <= 20 && all.every((x) => x !== null) ? all.join(", ") : null;
    }
    case "short":
      return typeof v === "string" && /^[0-9a-f]{8,64}$/.test(v) ? v.slice(0, 8) : null;
    case "scalar":
    case "setting":
      return scalarOf(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    case "bool":
      return typeof v === "boolean" ? v : null;
    case "date":
      return parseIsoDateTime(v)?.toISOString() ?? null;
    case "ip":
      return typeof v === "string" && IP_RE.test(v) ? v : null;
    case "settingKey":
    case "group":
      return null;
  }
}

export function auditDetailView(
  detail: unknown,
  registry: SettingsRegistry = SYSTEM_SETTINGS_REGISTRY,
): AuditDetailView {
  const out: AuditDetailView = { fields: [], hidden: 0 };
  if (detail === null || detail === undefined) return out;
  if (!isObject(detail)) return { fields: [], hidden: 1 };

  // Un ajuste que ya no está en el registro no se enseña: no hay quien diga qué guardaba.
  const setting = typeof detail.key === "string" ? registry.get(detail.key) : undefined;

  const push = (field: string, value: AuditDetailField["value"] | null): void => {
    if (value === null || out.fields.length >= MAX_FIELDS) out.hidden++;
    else out.fields.push({ field, value });
  };

  const changes = (o: Record<string, unknown>): void => {
    for (const [name, d] of Object.entries(o)) {
      const kind = STREAMING_CHANGES.get(name);
      if (kind === undefined || !isObject(d) || Object.keys(d).some((k) => k !== "from" && k !== "to")) {
        out.hidden++;
        continue;
      }
      for (const [side, v] of Object.entries(d)) {
        if (v === null || v === undefined) continue;
        const field = `changed.${name}.${side}`;
        if (typeof kind === "string") push(field, valueOf(kind, v));
        else if (!isObject(v)) out.hidden++;
        else {
          for (const [k, x] of Object.entries(v)) {
            const inner = kind.get(k);
            if (x !== null && x !== undefined) push(`${field}.${k}`, inner ? valueOf(inner, x) : null);
          }
        }
      }
    }
  };

  const walk = (o: Record<string, unknown>, prefix: string, depth: number): void => {
    for (const [name, v] of Object.entries(o)) {
      // Sin valor no hay nada que enseñar ni que ocultar.
      if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) continue;
      const kind = AUDIT_DETAIL_FIELDS.get(name);
      if (kind !== undefined && isObject(v) && (kind === "group" || GROUP_TOO.has(name)) && depth < 2) {
        walk(v, `${prefix}${name}.`, depth + 1);
        continue;
      }
      if (name === "changed" && isObject(v) && depth === 0) {
        changes(v);
        continue;
      }
      let value: AuditDetailField["value"] | null = null;
      if (kind === "settingKey") value = setting?.key ?? null;
      else if (kind !== undefined && (kind !== "setting" || setting)) value = valueOf(kind, v);
      push(`${prefix}${name}`, value);
    }
  };
  walk(detail, "", 0);
  return out;
}
