/**
 * v1x:B · Migración 040 · plantillas de reglamento y reglas de cada torneo (docs/technical/competition-scoring.md).
 *
 * Sólo añade: un torneo sin fila en `tournament_rules` puntúa como en la V1. Dos garantías viven en la base y no en el
 * código: una versión de plantilla no cambia nunca, y las reglas congeladas de un torneo tampoco.
 */
import { FACTORY_TEMPLATES } from "../../../../packages/competition/templates.js";
import type { Migration } from "./migrations.js";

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
        template_id      uuid NOT NULL,
        template_version integer NOT NULL,
        scoring          jsonb NOT NULL,
        frozen           jsonb,
        version          integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        FOREIGN KEY (template_id, template_version) REFERENCES rule_template_versions(template_id, version)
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
    `);
    for (const t of FACTORY_TEMPLATES) {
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
  // Vuelta atrás: se pierden las plantillas y las reglas elegidas. Un torneo que no usara las de V1 vuelve a puntuar
  // con ellas; sus resultados, su campeón y el Elo no cambian.
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS tournament_rules;
      DROP TABLE IF EXISTS rule_template_versions;
      DROP TABLE IF EXISTS rule_templates;
      DROP FUNCTION IF EXISTS tournament_rules_frozen();
      DROP FUNCTION IF EXISTS rule_template_versions_immutable();
    `);
  },
};
