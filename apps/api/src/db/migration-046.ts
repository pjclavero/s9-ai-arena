/**
 * v2x:H · Migración 046 · catálogo de ensayo (docs/technical/trial-catalog.md).
 *
 * Variantes del catálogo, vehículos montados con ellas y la copia que juega cada práctica. Nada de esto toca el catálogo
 * de juego, los montajes actuales ni los torneos: son tablas propias, vacías mientras no se use. Lo guardado no cambia:
 * editar es crear otra versión. Un trigger impide además que una batalla oficial o de torneo lleve catálogo de ensayo.
 */
import type { Migration } from "./migrations.js";

export const m046_trial_catalog: Migration = {
  name: "046_trial_catalog",
  async up(db) {
    await db.raw(`
      CREATE TABLE trial_catalogs (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name       text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX trial_catalogs_owner_idx ON trial_catalogs (owner_id, created_at, id);

      CREATE TABLE trial_catalog_versions (
        catalog_id uuid NOT NULL REFERENCES trial_catalogs(id) ON DELETE CASCADE,
        version    integer NOT NULL CHECK (version > 0),
        content    jsonb NOT NULL CHECK (content->>'profile' IS NOT DISTINCT FROM 'trial'),
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (catalog_id, version)
      );

      CREATE TABLE bot_vehicles (
        id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        bot_id          uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        revision        integer NOT NULL CHECK (revision > 0),
        catalog_id      uuid NOT NULL,
        catalog_version integer NOT NULL,
        config          jsonb NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now(),
        UNIQUE (bot_id, revision),
        FOREIGN KEY (catalog_id, catalog_version)
          REFERENCES trial_catalog_versions (catalog_id, version) ON DELETE RESTRICT
      );

      -- Lo que juega la batalla: catálogo y vehículos ENTEROS, no una referencia a ellos.
      CREATE TABLE battle_systems (
        battle_id  uuid PRIMARY KEY REFERENCES battles(id) ON DELETE CASCADE,
        input      jsonb NOT NULL,
        -- SHA-256 de la forma canónica de "input".
        hash       text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE FUNCTION trial_rows_immutable() RETURNS trigger LANGUAGE plpgsql
        SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        RAISE EXCEPTION 'lo guardado del catálogo de ensayo no cambia: se crea otra versión';
      END $$;
      CREATE TRIGGER trial_catalog_versions_immutable BEFORE UPDATE ON trial_catalog_versions
        FOR EACH ROW EXECUTE FUNCTION trial_rows_immutable();
      CREATE TRIGGER bot_vehicles_immutable BEFORE UPDATE ON bot_vehicles
        FOR EACH ROW EXECUTE FUNCTION trial_rows_immutable();
      CREATE TRIGGER battle_systems_immutable BEFORE UPDATE ON battle_systems
        FOR EACH ROW EXECUTE FUNCTION trial_rows_immutable();

      CREATE FUNCTION battle_systems_practice_only() RETURNS trigger LANGUAGE plpgsql
        SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM battles WHERE id = NEW.battle_id AND NOT official AND tournament_id IS NULL) THEN
          RAISE EXCEPTION 'el catálogo de ensayo sólo vale en prácticas' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER battle_systems_practice_only BEFORE INSERT ON battle_systems
        FOR EACH ROW EXECUTE FUNCTION battle_systems_practice_only();
    `);
  },
  async rollbackLoss(db) {
    const { rows } = await db.raw(`SELECT (SELECT count(*) FROM trial_catalogs)::int AS catalogs,
      (SELECT count(*) FROM bot_vehicles)::int AS vehicles, (SELECT count(*) FROM battle_systems)::int AS battles`);
    const { catalogs, vehicles, battles } = rows[0];
    return catalogs + vehicles + battles === 0
      ? null
      : `borraría ${catalogs} catálogos de ensayo, ${vehicles} vehículos y la copia de ${battles} batallas`;
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS battle_systems, bot_vehicles, trial_catalog_versions, trial_catalogs;
      DROP FUNCTION IF EXISTS battle_systems_practice_only();
      DROP FUNCTION IF EXISTS trial_rows_immutable();
    `);
  },
};
