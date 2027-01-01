/**
 * v1x:B · Plantillas de reglamento y reglas de cada torneo. La validación es la de packages/competition/templates.ts;
 * aquí están los permisos, la concurrencia y lo que se guarda. Guía: docs/technical/competition-scoring.md.
 *
 * Quién puede qué: un administrador lleva las plantillas de plataforma y puede leer todas; quien organiza lleva las
 * suyas, siempre dentro de los límites que la plantilla de plataforma de la que parten tenga AHORA.
 */
import type { Db } from "../db/connection.js";
import { ApiError, badRequest } from "../errors.js";
import { ROLE_RANK } from "../openapi.js";
import { isUuid } from "../params.js";
import {
  COMPETITION_ERRORS,
  TEMPLATE_KINDS,
  canonicalHashInput,
  type CompetitionErrorCode,
  type FrozenRules,
  type PointsRow,
  type ScoringRules,
  type TemplateRef,
} from "../../../../packages/competition/contracts.js";
import {
  KIND_FORMATS,
  V1_RULES,
  limitProblems,
  parseLimits,
  parseScoring,
  type OrganizerLimits,
  type RuleProblem,
  type TemplateKind,
} from "../../../../packages/competition/templates.js";
import type { CompetitionFormat } from "../../../../packages/competition/scoring.js";
import { buildFrozenRules, verifyFrozenRules } from "../../../tournament-worker/src/frozen-rules.js";

export const TEMPLATE_FILE_FORMAT = "s9-arena-rule-template";
export const MAX_TEMPLATES_PER_OWNER = 50;
export const MAX_TEMPLATE_VERSIONS = 200;

/** Quien llama, ya autenticado. */
export interface Actor {
  userId: string;
  rank: number;
}
const isAdmin = (a: Actor) => a.rank >= ROLE_RANK.admin;

const fail = (code: CompetitionErrorCode, message: string, extra: Record<string, unknown> = {}) =>
  new ApiError(COMPETITION_ERRORS[code], code, message, extra);
const invalid = (problems: RuleProblem[], message = "Estas reglas no se pueden usar") =>
  fail("template_invalid", message, { details: problems });

interface TemplateRow {
  id: string;
  kind: TemplateKind;
  scope: "platform" | "organizer";
  owner_id: string | null;
  owner_name?: string | null;
  base_template_id: string | null;
  name: string;
  version: number;
  archived_at: Date | null;
  updated_at: Date;
  scoring: ScoringRules;
  organizer_limits: OrganizerLimits;
  base_scoring?: ScoringRules | null;
  base_limits?: OrganizerLimits | null;
}

/** Plantilla con su versión vigente y la de su plantilla base. */
const templates = (db: Db) =>
  db("rule_templates as t")
    .join("rule_template_versions as v", function () {
      this.on("v.template_id", "t.id").andOn("v.version", "t.version");
    })
    .leftJoin("rule_templates as b", "b.id", "t.base_template_id")
    .leftJoin("rule_template_versions as bv", function () {
      this.on("bv.template_id", "b.id").andOn("bv.version", "b.version");
    })
    .leftJoin("users as u", "u.id", "t.owner_id")
    .select(
      "t.*",
      "v.scoring",
      "v.organizer_limits",
      "bv.scoring as base_scoring",
      "bv.organizer_limits as base_limits",
      "u.display_name as owner_name",
    );

const canEdit = (a: Actor, t: TemplateRow) => isAdmin(a) || (t.scope === "organizer" && t.owner_id === a.userId);

export function templateToJson(t: TemplateRow, actor: Actor) {
  return {
    templateId: t.id,
    version: t.version,
    kind: t.kind,
    name: t.name,
    scope: t.scope,
    mine: t.owner_id === actor.userId,
    ownerName: t.scope === "organizer" ? (t.owner_name ?? null) : null,
    editable: canEdit(actor, t),
    archived: t.archived_at !== null,
    formats: KIND_FORMATS[t.kind],
    scoring: t.scoring,
    // Los que se aplican a quien organiza: los de la plantilla o, en una propia, los de la plantilla de la que parte.
    organizerLimits: t.scope === "platform" ? t.organizer_limits : (t.base_limits ?? {}),
    updatedAt: new Date(t.updated_at).toISOString(),
  };
}

export async function listTemplates(db: Db, actor: Actor) {
  const rows = (await templates(db)
    .modify((q) => {
      if (!isAdmin(actor)) q.where((w) => w.where("t.scope", "platform").orWhere("t.owner_id", actor.userId));
    })
    .orderByRaw("t.scope DESC, t.created_at, t.name")) as TemplateRow[];
  return rows.map((t) => templateToJson(t, actor));
}

/** Plantilla visible. La de otro organizador da el mismo 404 que una que no existe. */
async function visibleTemplate(db: Db, actor: Actor, id: unknown): Promise<TemplateRow> {
  const t = isUuid(String(id))
    ? ((await templates(db).where("t.id", id).first()) as TemplateRow | undefined)
    : undefined;
  if (!t || !(t.scope === "platform" || canEdit(actor, t))) throw fail("template_not_found", "Esa plantilla no existe");
  return t;
}

export async function getTemplate(db: Db, actor: Actor, id: string) {
  const t = await visibleTemplate(db, actor, id);
  const versions = await db("rule_template_versions")
    .where({ template_id: t.id })
    .orderBy("version", "desc")
    .select("version", "scoring", "created_at");
  return {
    ...templateToJson(t, actor),
    versions: versions.map((v) => ({ version: v.version, scoring: v.scoring, createdAt: v.created_at.toISOString() })),
  };
}

function parseName(x: unknown): string {
  const name = typeof x === "string" ? x.trim() : "";
  // eslint-disable-next-line no-control-regex
  if (name.length < 1 || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw invalid([{ field: "name", message: "Entre 1 y 64 caracteres" }], "El nombre no es válido");
  }
  return name;
}

function checkedScoring(kind: TemplateKind, input: unknown): ScoringRules {
  const r = parseScoring(kind, input);
  if (!r.scoring) throw invalid(r.problems);
  return r.scoring;
}

function assertWithinLimits(scoring: ScoringRules, base: ScoringRules, limits: OrganizerLimits): void {
  const problems = limitProblems(scoring, base, limits);
  if (problems.length > 0) throw invalid(problems, "Estas reglas se salen de lo que permite la administración");
}

/** Límites de una plantilla de plataforma: sólo quien administra; si no los manda, se quedan los que había. */
function checkedLimits(input: unknown, current: OrganizerLimits): OrganizerLimits {
  if (input === undefined) return current;
  const r = parseLimits(input);
  if (!r.limits) throw invalid(r.problems, "Esos límites no son válidos");
  return r.limits;
}

async function insertTemplate(
  db: Db,
  actor: Actor,
  t: { kind: TemplateKind; name: string; base: TemplateRow; scoring: ScoringRules; limits: OrganizerLimits },
): Promise<TemplateRow> {
  // Lo que crea un administrador es de plataforma; lo de quien organiza, suyo.
  const platform = isAdmin(actor);
  const owner = platform ? { scope: "platform" } : { scope: "organizer", owner_id: actor.userId };
  await db.raw("SELECT pg_advisory_xact_lock(hashtext(?))", [`rule-templates:${platform ? "platform" : actor.userId}`]);
  const [{ n }] = await db("rule_templates").where(owner).count("* as n");
  if (Number(n) >= MAX_TEMPLATES_PER_OWNER) {
    throw invalid(
      [{ field: "", message: `El máximo son ${MAX_TEMPLATES_PER_OWNER}, contando las archivadas` }],
      "No caben más plantillas",
    );
  }
  const [{ id }] = await db("rule_templates")
    .insert({ ...owner, kind: t.kind, name: t.name, base_template_id: platform ? null : t.base.id })
    .returning("id");
  await insertVersion(db, actor, id, 1, t.scoring, platform ? t.limits : {});
  return (await templates(db).where("t.id", id).first()) as TemplateRow;
}

async function insertVersion(
  db: Db,
  actor: Actor,
  templateId: string,
  version: number,
  scoring: ScoringRules,
  limits: OrganizerLimits,
): Promise<void> {
  await db("rule_template_versions").insert({
    template_id: templateId,
    version,
    scoring: JSON.stringify(scoring),
    organizer_limits: JSON.stringify(limits),
    created_by: actor.userId,
  });
}

/** La plantilla de plataforma que pone los límites a una copia de `t`. */
async function platformBase(db: Db, t: TemplateRow): Promise<TemplateRow> {
  return t.scope === "platform" ? t : ((await templates(db).where("t.id", t.base_template_id).first()) as TemplateRow);
}

export async function duplicateTemplate(trx: Db, actor: Actor, id: string, body: Record<string, unknown>) {
  const from = await visibleTemplate(trx, actor, id);
  const base = await platformBase(trx, from);
  const name = parseName(body.name);
  if (!isAdmin(actor)) assertWithinLimits(from.scoring, base.scoring, base.organizer_limits);
  const t = await insertTemplate(trx, actor, {
    kind: from.kind,
    name,
    base,
    scoring: from.scoring,
    limits: base.organizer_limits,
  });
  return templateToJson(t, actor);
}

/** Guarda una versión NUEVA. Las anteriores, y los torneos que las usan, no cambian. */
export async function saveVersion(trx: Db, actor: Actor, id: string, body: Record<string, unknown>) {
  const seen = await visibleTemplate(trx, actor, id);
  if (!canEdit(actor, seen)) {
    throw new ApiError(403, "forbidden", "Las plantillas de la plataforma las edita la administración: duplícala");
  }
  const scoring = checkedScoring(seen.kind, body.scoring);
  const name = body.name === undefined ? seen.name : parseName(body.name);
  await trx("rule_templates").where({ id: seen.id }).forUpdate().first("id");
  const t = (await templates(trx).where("t.id", seen.id).first()) as TemplateRow;
  if (body.expectedVersion !== t.version) {
    throw fail("template_version_conflict", "La plantilla cambió mientras la editabas: revisa la versión de ahora", {
      currentVersion: t.version,
    });
  }
  if (t.version >= MAX_TEMPLATE_VERSIONS) {
    throw invalid([{ field: "", message: "Duplícala para seguir" }], "Esta plantilla ya tiene demasiadas versiones");
  }
  let limits: OrganizerLimits = {};
  if (t.scope === "platform") limits = checkedLimits(body.organizerLimits, t.organizer_limits);
  else assertWithinLimits(scoring, t.base_scoring!, t.base_limits!);
  await insertVersion(trx, actor, t.id, t.version + 1, scoring, limits);
  await trx("rule_templates")
    .where({ id: t.id })
    .update({ version: t.version + 1, name, updated_at: trx.fn.now() });
  return templateToJson((await templates(trx).where("t.id", t.id).first()) as TemplateRow, actor);
}

export async function setArchived(trx: Db, actor: Actor, id: string, body: Record<string, unknown>) {
  const t = await visibleTemplate(trx, actor, id);
  if (!canEdit(actor, t)) throw new ApiError(403, "forbidden", "Sólo la administración archiva las de la plataforma");
  if (typeof body.archived !== "boolean") throw badRequest("archived tiene que ser true o false");
  await trx("rule_templates")
    .where({ id: t.id })
    .update({ archived_at: body.archived ? trx.fn.now() : null });
  return templateToJson((await templates(trx).where("t.id", t.id).first()) as TemplateRow, actor);
}

/** Fichero de intercambio: sólo las reglas. No lleva dueño, identificadores ni nada de la plataforma de origen. */
export async function exportTemplate(db: Db, actor: Actor, id: string) {
  const t = await visibleTemplate(db, actor, id);
  return {
    format: TEMPLATE_FILE_FORMAT,
    formatVersion: 1,
    kind: t.kind,
    name: t.name,
    scoring: t.scoring,
    ...(t.scope === "platform" ? { organizerLimits: t.organizer_limits } : {}),
  };
}

/** Importar crea una plantilla nueva. Un fichero no puede dar a quien organiza más de lo que tiene permitido. */
export async function importTemplate(trx: Db, actor: Actor, file: Record<string, unknown>) {
  const known = ["format", "formatVersion", "kind", "name", "scoring", "organizerLimits"];
  if (file.format !== TEMPLATE_FILE_FORMAT || file.formatVersion !== 1) {
    throw invalid([{ field: "format", message: "No es un fichero de plantilla de S9 AI Arena" }]);
  }
  const extra = Object.keys(file).filter((k) => !known.includes(k));
  if (extra.length > 0) throw invalid(extra.map((field) => ({ field, message: "Campo desconocido" })));
  if (!TEMPLATE_KINDS.includes(file.kind as TemplateKind)) {
    throw invalid([{ field: "kind", message: "Tipo de plantilla desconocido" }]);
  }
  const kind = file.kind as TemplateKind;
  const scoring = checkedScoring(kind, file.scoring);
  const name = parseName(file.name);
  // Los límites los pone la plantilla de plataforma vigente más antigua de ese tipo.
  const base = (await templates(trx)
    .where({ "t.scope": "platform", "t.kind": kind, "t.archived_at": null })
    .orderBy("t.created_at")
    .orderBy("t.id")
    .first()) as TemplateRow | undefined;
  if (!base) throw fail("template_not_found", "La plataforma no tiene ninguna plantilla de ese tipo");
  const limits = isAdmin(actor) ? checkedLimits(file.organizerLimits, base.organizer_limits) : {};
  if (!isAdmin(actor)) assertWithinLimits(scoring, base.scoring, base.organizer_limits);
  return templateToJson(await insertTemplate(trx, actor, { kind, name, base, scoring, limits }), actor);
}

/** Vista previa: cualquiera que organice puede probar unas reglas, aunque se salgan de sus límites; no se guardan. */
export function parsePreview(body: Record<string, unknown>): { kind: TemplateKind; scoring: ScoringRules } {
  if (!TEMPLATE_KINDS.includes(body.kind as TemplateKind)) {
    throw invalid([{ field: "kind", message: "Tipo de plantilla desconocido" }]);
  }
  const kind = body.kind as TemplateKind;
  return { kind, scoring: checkedScoring(kind, body.scoring) };
}

// ───────────────────────────────────────── Reglas de un torneo ─────────────────────────────────────────

type Tournament = Record<string, unknown>;

/** Tipos que admite un torneo. Un amistoso o un entrenamiento no puede ser a la vez un torneo oficial. */
function availableKinds(t: Tournament): TemplateKind[] {
  const official = t.purpose === "official";
  return TEMPLATE_KINDS.filter(
    (k) =>
      KIND_FORMATS[k].includes(t.format as CompetitionFormat) && !(official && (k === "friendly" || k === "training")),
  );
}

const CHOOSING_STATES = ["draft", "open"];

/** La plantilla que se elige (`templateId` y `templateVersion`): visible, sin archivar y en la versión que se ha leído. */
async function usableTemplate(trx: Db, actor: Actor, body: Record<string, unknown>): Promise<TemplateRow> {
  const chosen = await visibleTemplate(trx, actor, body.templateId);
  if (chosen.archived_at) throw invalid([{ field: "templateId", message: "Está archivada" }]);
  // Se usa exactamente lo que se ha visto: si salió otra versión mientras tanto, hay que mirarla.
  if (body.templateVersion !== chosen.version) {
    throw fail("template_version_conflict", "La plantilla tiene una versión más nueva: revísala antes de usarla", {
      currentVersion: chosen.version,
    });
  }
  return chosen;
}

/** Plantilla para un campeonato. Sus ajustes se hacen en la propia plantilla: el campeonato sólo guarda cuál es. */
export async function championshipTemplate(trx: Db, actor: Actor, body: Record<string, unknown>): Promise<TemplateRef> {
  const chosen = await usableTemplate(trx, actor, body);
  if (chosen.kind !== "championship") {
    throw invalid([{ field: "templateId", message: "No es una plantilla de campeonato" }]);
  }
  // La ficha del campeonato es pública y dice cuál usa: la de un organizador es sólo suya.
  if (chosen.scope !== "platform") {
    throw invalid([{ field: "templateId", message: "Tiene que ser de la plataforma: duplícala" }]);
  }
  return { templateId: chosen.id, version: chosen.version };
}

/** `viewer`: quién mira. Las reglas son públicas; de qué plantilla de un organizador salen, sólo para quien la ve. */
export async function tournamentRulesToJson(db: Db, t: Tournament, viewer: Actor | null) {
  const row = await db("tournament_rules as r")
    .leftJoin("rule_templates as t", "t.id", "r.template_id")
    .where("r.tournament_id", t.id as string)
    .select("r.*", "t.name", "t.kind", "t.scope", "t.owner_id")
    .first();
  const base = { availableKinds: availableKinds(t), canChange: CHOOSING_STATES.includes(t.state as string) };
  if (!row?.template_id) {
    return {
      ...base,
      state: "default",
      version: (row?.version as number | undefined) ?? 0,
      template: null,
      customized: false,
      scoring: V1_RULES,
    };
  }
  const frozen = row.frozen ? verifyFrozenRules(row.frozen as FrozenRules, `el torneo ${t.id}`) : null;
  const source = await db("rule_template_versions")
    .where({ template_id: row.template_id, version: row.template_version })
    .first("scoring");
  const visible = row.scope === "platform" || (viewer !== null && canEdit(viewer, row));
  return {
    ...base,
    state: frozen ? "frozen" : "chosen",
    version: row.version as number,
    template: {
      templateId: visible ? (row.template_id as string) : null,
      version: row.template_version as number,
      name: visible ? (row.name as string) : null,
      kind: row.kind as TemplateKind,
    },
    customized: canonicalHashInput(row.scoring) !== canonicalHashInput(source.scoring),
    scoring: (frozen?.scoring ?? row.scoring) as ScoringRules,
    ...(frozen ? { frozenAt: frozen.frozenAt, hash: frozen.hash } : {}),
  };
}

/**
 * Elige las reglas de un torneo. `t` llega bloqueado FOR UPDATE por quien llama: el cierre de inscripciones, que las
 * congela, toma el mismo cerrojo.
 */
export async function chooseTournamentRules(trx: Db, actor: Actor, t: Tournament, body: Record<string, unknown>) {
  const current = await trx("tournament_rules")
    .where({ tournament_id: t.id as string })
    .first();
  if (!CHOOSING_STATES.includes(t.state as string)) {
    throw fail("rules_frozen", "Las reglas quedaron fijadas al cerrar las inscripciones");
  }
  if (body.expectedVersion !== (current?.version ?? 0)) {
    throw fail("template_version_conflict", "Otra persona cambió las reglas del torneo: revisa las de ahora", {
      currentVersion: current?.version ?? 0,
    });
  }
  const version = (current?.version ?? 0) + 1;
  if (body.templateId === null) {
    // La fila se queda: si el contador volviera a cero, quien leyó unas reglas anteriores podría pisar las de ahora.
    await trx("tournament_rules")
      .where({ tournament_id: t.id as string })
      .update({ template_id: null, template_version: null, scoring: null, version, updated_at: trx.fn.now() });
    return;
  }
  const chosen = await usableTemplate(trx, actor, body);
  if (!availableKinds(t).includes(chosen.kind)) {
    throw invalid(
      [{ field: "templateId", message: "No sirve para el formato de este torneo, o es para torneos no oficiales" }],
      "Esa plantilla no se puede usar en este torneo",
    );
  }
  const scoring = body.scoring === undefined ? chosen.scoring : checkedScoring(chosen.kind, body.scoring);
  if (!isAdmin(actor)) {
    const base = await platformBase(trx, chosen);
    assertWithinLimits(scoring, base.scoring, base.organizer_limits);
  }
  const values = {
    template_id: chosen.id,
    template_version: chosen.version,
    scoring: JSON.stringify(scoring),
    version,
    updated_at: trx.fn.now(),
  };
  await trx("tournament_rules")
    .insert({ tournament_id: t.id as string, ...values })
    .onConflict("tournament_id")
    .merge(values);
}

/** Fija las reglas al cerrar inscripciones, en la transacción del cierre. Sin reglas elegidas no hace nada: es V1. */
export async function freezeTournamentRules(trx: Db, tournamentId: string): Promise<FrozenRules | null> {
  const row = await trx("tournament_rules").where({ tournament_id: tournamentId }).first();
  if (!row?.template_id) return null;
  const frozen = buildFrozenRules({ templateId: row.template_id, version: row.template_version }, row.scoring);
  await trx("tournament_rules")
    .where({ tournament_id: tournamentId })
    .update({ frozen: JSON.stringify(frozen) });
  return frozen;
}

// ───────────────────────────────────────── Tablas explicadas ─────────────────────────────────────────

/** Fila de una tabla de puntos tal y como la enseña la web. `who` decide el nombre y si se puede identificar. */
export function pointsRowToJson<T extends PointsRow>(row: T, who: (id: string) => { id: string | null; name: string }) {
  const { participant, ...rest } = row;
  const { id, name } = who(participant.kind === "team" ? participant.teamId : participant.botId);
  return { ...rest, participantId: id, name };
}
