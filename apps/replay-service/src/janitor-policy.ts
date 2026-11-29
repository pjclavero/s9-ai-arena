/**
 * V1 REPLAYS · PR-6 · Política de retención: QUÉ replay publicado es elegible para la papelera y la transición
 * `published → trashed` en BD. La comparten el janitor (pasada programada) y la API (limpieza manual con
 * dry-run y `confirmToken`), así que hay UNA sola definición de elegibilidad (`ineligibleReason`).
 *
 * Mandan la BD y la configuración vigente: `expires_at` no se guarda, se calcula desde `created_at` (diseño
 * 3.3), de modo que cambiar los días afecta a todo lo existente.
 *
 * NUNCA es elegible (diseño 3.4/3.5 y brief PR-6):
 *  - un replay `protected` (los oficiales nacen protegidos), ni un oficial con retención indefinida (0);
 *  - un replay de una batalla que NO ha terminado (`running`/`scheduled`): «batalla en curso»;
 *  - un replay con estadísticas pendientes (`stats_state = pending`): se re-simulan desde la receta;
 *  - una fila creada hace menos de 10 minutos;
 *  - algo que no esté `published`.
 * La clase más protectora gana: oficial (por clase o por `battles.official`) > torneo > práctica.
 */
import type { Knex } from "knex";
import type { RetentionPolicy } from "./janitor-config.js";

export const MIN_ARTIFACT_AGE_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

export type IneligibleReason =
  | "not_found"
  | "not_published"
  | "protected"
  | "official_indefinite"
  | "battle_active"
  | "stats_pending"
  | "too_recent"
  | "not_expired";

export type RetentionClass = "official" | "tournament" | "practice";

export interface ArtifactForPolicy {
  battle_id: string;
  state: string;
  class: string;
  protected: boolean;
  stats_state: string;
  created_at: Date | string;
  attempt: number;
  recipe_path: string;
  recipe_bytes: number | string;
  view_path: string | null;
  view_bytes: number | string | null;
}

export interface BattleForPolicy {
  status: string;
  official: boolean;
  tournament_id: string | null;
}

export function effectiveClass(
  a: Pick<ArtifactForPolicy, "class">,
  b: Pick<BattleForPolicy, "official" | "tournament_id">,
): RetentionClass {
  if (a.class === "official" || b.official) return "official";
  if (a.class === "tournament" || b.tournament_id) return "tournament";
  return "practice";
}

const TERMINAL_BATTLE = new Set(["finished", "failed"]);

/** null = elegible para la papelera con `policy` en `now`; si no, el motivo. */
export function ineligibleReason(
  a: ArtifactForPolicy | undefined,
  b: BattleForPolicy | undefined,
  policy: RetentionPolicy,
  now: Date,
): IneligibleReason | null {
  if (!a || !b) return "not_found";
  if (a.state !== "published") return "not_published";
  if (a.protected) return "protected";
  if (!TERMINAL_BATTLE.has(b.status)) return "battle_active";
  if (a.stats_state === "pending") return "stats_pending";
  const created = new Date(a.created_at).getTime();
  const age = now.getTime() - created;
  if (!Number.isFinite(age) || age < MIN_ARTIFACT_AGE_MS) return "too_recent";
  const cls = effectiveClass(a, b);
  const days =
    cls === "official" ? policy.officialDays : cls === "tournament" ? policy.tournamentDays : policy.practiceDays;
  if (cls === "official" && days === 0) return "official_indefinite";
  if (!(Number.isInteger(days) && days > 0)) return "not_expired"; // fallo seguro: una política rara no borra
  if (age < days * DAY_MS) return "not_expired";
  return null;
}

export interface RetentionCandidate {
  battleId: string;
  attempt: number;
  class: RetentionClass;
  createdAt: string;
  bytes: number;
  reason: `retention:${RetentionClass}`;
}

export interface RetentionPlan {
  candidates: RetentionCandidate[];
  publishedTotal: number;
  /** Tope efectivo de la pasada: min(max_deletes_per_run, ceil(max_fraction_per_run × publicados)). */
  cap: number;
  /** La política exige más que el tope: la pasada se aborta (no borra «lo que cabe»). */
  blocked: boolean;
  bytes: number;
  byClass: Record<RetentionClass, { count: number; bytes: number }>;
  /** Publicados NO elegibles, por motivo (protegido, batalla en curso, estadísticas pendientes…). */
  ineligible: Partial<Record<IneligibleReason, number>>;
}

const artifactCols = [
  "ra.battle_id",
  "ra.state",
  "ra.class",
  "ra.protected",
  "ra.stats_state",
  "ra.created_at",
  "ra.attempt",
  "ra.recipe_path",
  "ra.recipe_bytes",
  "ra.view_path",
  "ra.view_bytes",
];
const battleCols = ["b.status", "b.official", "b.tournament_id"];

export function capFor(policy: RetentionPolicy, publishedTotal: number): number {
  return Math.min(policy.maxDeletesPerRun, Math.ceil(policy.maxFractionPerRun * publishedTotal));
}

/** Calcula el plan de retención (SÓLO LECTURA). Orden estable: más antiguo primero. */
export async function planRetention(db: Knex, policy: RetentionPolicy, now: Date): Promise<RetentionPlan> {
  const rows = (await db("replay_artifacts as ra")
    .join("battles as b", "b.id", "ra.battle_id")
    .where("ra.state", "published")
    .select([...artifactCols, ...battleCols])
    .orderBy([
      { column: "ra.created_at", order: "asc" },
      { column: "ra.battle_id", order: "asc" },
    ])) as (ArtifactForPolicy & BattleForPolicy)[];
  const byClass: RetentionPlan["byClass"] = {
    official: { count: 0, bytes: 0 },
    tournament: { count: 0, bytes: 0 },
    practice: { count: 0, bytes: 0 },
  };
  const candidates: RetentionCandidate[] = [];
  const ineligible: RetentionPlan["ineligible"] = {};
  let bytes = 0;
  for (const r of rows) {
    const why = ineligibleReason(r, r, policy, now);
    if (why !== null) {
      ineligible[why] = (ineligible[why] ?? 0) + 1;
      continue;
    }
    const cls = effectiveClass(r, r);
    const size = Number(r.recipe_bytes) + Number(r.view_bytes ?? 0);
    candidates.push({
      battleId: r.battle_id,
      attempt: Number(r.attempt),
      class: cls,
      createdAt: new Date(r.created_at).toISOString(),
      bytes: size,
      reason: `retention:${cls}`,
    });
    byClass[cls].count++;
    byClass[cls].bytes += size;
    bytes += size;
  }
  const publishedTotal = rows.length;
  const cap = capFor(policy, publishedTotal);
  return { candidates, publishedTotal, cap, blocked: candidates.length > cap, bytes, byClass, ineligible };
}

export interface TrashContext {
  policy: RetentionPolicy;
  now: Date;
  actorId: string | null;
  /** `scheduled` (janitor) o `manual` (limpieza desde la web). */
  trigger: "scheduled" | "manual";
  planId?: string;
  correlationId?: string;
}

export type TrashOutcome =
  | { trashed: true; artifact: ArtifactForPolicy; class: RetentionClass; reason?: undefined }
  | { trashed: false; reason: IneligibleReason; artifact?: undefined };

/**
 * `published → trashed` de UN replay si SIGUE siendo elegible: bloquea la batalla y el artefacto (FOR UPDATE),
 * revalida con `ineligibleReason`, marca la papelera, quita `battles.replay_ref` (el replay deja de ser legible:
 * los lectores exigen `replay_ref`) y deja la fila `replay.retention.deleted` en `audit_log`, todo en la
 * transacción `trx` del llamador. NO toca ficheros (eso es del janitor, fuera de la transacción).
 */
export async function trashIfEligible(
  trx: Knex | Knex.Transaction,
  battleId: string,
  ctx: TrashContext,
): Promise<TrashOutcome> {
  const b = (await trx("battles").where({ id: battleId }).forUpdate().first("status", "official", "tournament_id")) as
    BattleForPolicy | undefined;
  const a = (await trx("replay_artifacts as ra").where("ra.battle_id", battleId).forUpdate().first(artifactCols)) as
    ArtifactForPolicy | undefined;
  const why = ineligibleReason(a, b, ctx.policy, ctx.now);
  if (why) return { trashed: false, reason: why };
  const cls = effectiveClass(a!, b!);
  const reason = `retention:${cls}`;
  const n = await trx("replay_artifacts")
    .where({ battle_id: battleId, state: "published", protected: false })
    .update({ state: "trashed", trashed_at: ctx.now, trashed_by: ctx.actorId, trash_reason: reason });
  if (n !== 1) return { trashed: false, reason: "not_published" };
  await trx("battles").where({ id: battleId }).update({ replay_ref: null });
  await trx("audit_log").insert({
    actor_id: ctx.actorId,
    action: "replay.retention.deleted",
    target: `battle:${battleId}`,
    detail: JSON.stringify({
      trigger: ctx.trigger,
      reason,
      class: cls,
      attempt: Number(a!.attempt),
      bytes: Number(a!.recipe_bytes) + Number(a!.view_bytes ?? 0),
      ...(ctx.planId ? { planId: ctx.planId } : {}),
    }),
    correlation_id: ctx.correlationId ?? null,
  });
  return { trashed: true, artifact: a!, class: cls };
}

/** Papelera vencida: `trashed` hace más de max(trash_days, gracia mínima de 15 min). */
export const TRASH_MIN_GRACE_MS = 15 * 60_000;

export function trashExpiryCutoff(trashDays: number, now: Date): Date {
  return new Date(now.getTime() - Math.max(trashDays * DAY_MS, TRASH_MIN_GRACE_MS));
}
