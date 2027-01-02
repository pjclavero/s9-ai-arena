/**
 * v1x:B · Migración 040 · plantillas de reglamento y reglas de cada torneo (docs/technical/competition-scoring.md).
 *
 * Sólo añade: un torneo sin fila en `tournament_rules` puntúa como en la V1. Dos garantías viven en la base y no en el
 * código: una versión de plantilla no cambia nunca, y las reglas congeladas de un torneo o de un campeonato tampoco.
 */
import type { RuleTemplate } from "../../../../packages/competition/contracts.js";
import type { Migration } from "./migrations.js";

type Seed = Pick<RuleTemplate, "kind" | "name" | "scoring" | "organizerLimits">;
const ALL_TIEBREAKS = {
  allowed: [
    "points",
    "wins",
    "score_difference",
    "score_for",
    "head_to_head",
    "best_position",
    "fewer_penalties",
    "seed",
  ],
};
const BONUSES = { min: 0.5, max: 10, allowed: ["enemy_kills", "survivors"] };
const PENALTIES = { min: 0.5, max: 10, allowed: ["disqualification"] };
const MATCH_LIMITS = {
  "perMatch.win": { min: 1, max: 5 },
  "perMatch.draw": { min: 0, max: 3 },
  "perMatch.loss": { min: 0, max: 1 },
  "perMatch.bye": { min: 0, max: 3 },
  bonuses: BONUSES,
  penalties: PENALTIES,
  tiebreakers: ALL_TIEBREAKS,
};
const MULTIPLIER = { min: 0.5, max: 2 };
const SCORING_V1: Seed["scoring"] = {
  perMatch: { win: 3, draw: 1, loss: 0, bye: 0 },
  byPosition: [],
  multiplier: 1,
  bonuses: [],
  penalties: [],
  bestResults: null,
  minParticipation: 0,
  tiebreakers: ["points", "head_to_head", "score_difference", "seed"],
};

/**
 * Plantillas de plataforma, versión 1. Valores escritos aquí y NO importados: lo que siembra una migración no puede
 * cambiar porque cambie el código. No se editan: un cambio se hace desde la web, como versión nueva.
 */
export const SEEDED_TEMPLATES: readonly Seed[] = [
  {
    kind: "league",
    name: "Liga clásica",
    scoring: SCORING_V1,
    organizerLimits: { ...MATCH_LIMITS, multiplier: MULTIPLIER },
  },
  {
    kind: "championship",
    name: "Campeonato por posiciones",
    scoring: {
      ...SCORING_V1,
      byPosition: [25, 18, 15, 12, 10, 8, 6, 4, 2, 1],
      bestResults: 6,
      minParticipation: 1,
      tiebreakers: ["points", "best_position", "wins", "head_to_head", "score_difference", "seed"],
    },
    organizerLimits: {
      byPosition: { min: 0, max: 100 },
      bestResults: { min: 1, max: 50 },
      minParticipation: { min: 0, max: 50 },
      tiebreakers: ALL_TIEBREAKS,
    },
  },
  {
    kind: "cup",
    name: "Copa",
    scoring: SCORING_V1,
    organizerLimits: { multiplier: MULTIPLIER, bonuses: BONUSES, penalties: PENALTIES },
  },
  { kind: "friendly", name: "Amistoso", scoring: SCORING_V1, organizerLimits: MATCH_LIMITS },
  { kind: "training", name: "Entrenamiento", scoring: SCORING_V1, organizerLimits: MATCH_LIMITS },
  {
    kind: "teams",
    name: "Liga de equipos",
    scoring: SCORING_V1,
    organizerLimits: { ...MATCH_LIMITS, multiplier: MULTIPLIER },
  },
];

export const m040_rule_templates: Migration = {
  name: "040_rule_templates",
  async up(db) {
    await db.raw(`
      CREATE TABLE rule_templates (
        id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        kind             text NOT NULL CHECK (kind IN ('league','championship','cup','friendly','training','teams')),
        scope            text NOT NULL CHECK (scope IN ('platform','organizer')),
        owner_id         uuid REFERENCES users(id) ON DELETE SET NULL,
        base_template_id uuid REFERENCES rule_templates(id),
        name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 64),
        version          integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        archived_at      timestamptz,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT rule_templates_owner_check CHECK (
          (scope = 'platform' AND owner_id IS NULL AND base_template_id IS NULL)
          OR (scope = 'organizer' AND base_template_id IS NOT NULL))
      );
      CREATE INDEX rule_templates_owner_idx ON rule_templates (owner_id) WHERE owner_id IS NOT NULL;

      CREATE TABLE rule_template_versions (
        template_id      uuid NOT NULL REFERENCES rule_templates(id),
        version          integer NOT NULL CHECK (version >= 1),
        scoring          jsonb NOT NULL,
        organizer_limits jsonb NOT NULL DEFAULT '{}',
        created_by       uuid,
        created_at       timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (template_id, version)
      );
      CREATE FUNCTION rule_template_versions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'una versión de plantilla no se cambia ni se borra';
      END $$;
      CREATE TRIGGER rule_template_versions_immutable BEFORE UPDATE OR DELETE ON rule_template_versions
        FOR EACH ROW EXECUTE FUNCTION rule_template_versions_immutable();

      CREATE TABLE tournament_rules (
        tournament_id    uuid PRIMARY KEY REFERENCES tournaments(id) ON DELETE CASCADE,
        -- Las tres a NULL: volvió a «las de siempre». La fila se queda por su contador de versión.
        template_id      uuid,
        template_version integer,
        scoring          jsonb,
        frozen           jsonb,
        version          integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        FOREIGN KEY (template_id, template_version) REFERENCES rule_template_versions(template_id, version),
        CONSTRAINT tournament_rules_whole CHECK (
          num_nulls(template_id, template_version, scoring) IN (0, 3) AND (frozen IS NULL OR scoring IS NOT NULL))
      );
      CREATE FUNCTION tournament_rules_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.frozen IS NOT NULL THEN
          RAISE EXCEPTION 'las reglas de un torneo empezado no cambian';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER tournament_rules_frozen BEFORE UPDATE ON tournament_rules
        FOR EACH ROW EXECUTE FUNCTION tournament_rules_frozen();

      -- Un torneo por equipos también guarda su campeón; en la V1 sólo lo hacía el individual. No se rellena el pasado.
      ALTER TABLE tournaments ADD COLUMN champion_team_id uuid REFERENCES teams(id) ON DELETE SET NULL;

      -- La tabla es de la 039; lo que apunta a una plantilla empieza aquí.
      ALTER TABLE championships ADD CONSTRAINT championships_template_fk
        FOREIGN KEY (template_id, template_version) REFERENCES rule_template_versions(template_id, version);
      CREATE FUNCTION championships_rules_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.rules IS NOT NULL AND (NEW.rules, NEW.template_id, NEW.template_version)
             IS DISTINCT FROM (OLD.rules, OLD.template_id, OLD.template_version) THEN
          RAISE EXCEPTION 'las reglas de un campeonato abierto no cambian';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER championships_rules_frozen BEFORE UPDATE ON championships
        FOR EACH ROW EXECUTE FUNCTION championships_rules_frozen();
    `);
    for (const t of SEEDED_TEMPLATES) {
      const [{ id }] = await db("rule_templates")
        .insert({ kind: t.kind, scope: "platform", name: t.name })
        .returning("id");
      await db("rule_template_versions").insert({
        template_id: id,
        version: 1,
        scoring: JSON.stringify(t.scoring),
        organizer_limits: JSON.stringify(t.organizerLimits),
      });
    }
  },
  /** Reaplicarla sólo siembra las plantillas de fábrica: lo elegido, lo editado y los campeones por equipos no vuelven. */
  async rollbackLoss(db) {
    const { rows } = await db.raw(`
      SELECT (SELECT count(*)::int FROM tournament_rules WHERE scoring IS NOT NULL) AS tournaments,
             (SELECT count(*)::int FROM championships WHERE template_id IS NOT NULL) AS championships,
             (SELECT count(*)::int FROM tournaments WHERE champion_team_id IS NOT NULL) AS champions`);
    const { tournaments, championships, champions } = rows[0];
    const templates = await db("rule_templates").select("kind", "name", "scope", "version", "archived_at");
    const untouched = SEEDED_TEMPLATES.filter((s) =>
      templates.some(
        (t) => t.scope === "platform" && t.version === 1 && !t.archived_at && t.kind === s.kind && t.name === s.name,
      ),
    );
    const own = templates.length - untouched.length;
    return tournaments + championships + champions + own === 0
      ? null
      : `hay ${tournaments} torneos y ${championships} campeonatos con reglas elegidas, ${own} plantillas creadas o ` +
          `cambiadas y ${champions} campeones por equipos`;
  },
  // Vuelta atrás: se van las plantillas de fábrica. Los torneos, sus resultados y el Elo no cambian.
  async down(db) {
    await db.raw(`
      DROP TRIGGER IF EXISTS championships_rules_frozen ON championships;
      DROP FUNCTION IF EXISTS championships_rules_frozen();
      ALTER TABLE championships DROP CONSTRAINT IF EXISTS championships_template_fk;
      ALTER TABLE tournaments DROP COLUMN IF EXISTS champion_team_id;
      DROP TABLE IF EXISTS tournament_rules;
      DROP TABLE IF EXISTS rule_template_versions;
      DROP TABLE IF EXISTS rule_templates;
      DROP FUNCTION IF EXISTS tournament_rules_frozen();
      DROP FUNCTION IF EXISTS rule_template_versions_immutable();
    `);
  },
};
