/**
 * v1x:A · Migración 039 · temporadas, campeonatos y para qué es cada torneo (docs/technical/seasons.md).
 *
 * Sólo añade. Al desplegarla nada cambia: `season-1`, la temporada fija de la V1, queda registrada como OFICIAL y
 * ACTIVA, así que el ranking y los torneos siguen igual. Pasarla a pruebas lo hace un administrador desde la web.
 *  - Una sola oficial activa: índice único parcial. Dos activaciones a la vez no pueden dejar dos.
 *  - Una temporada desconocida que ya usara algún torneo o clasificación se registra de PRUEBAS y abierta: el ranking de
 *    la V1 sólo enseñaba `season-1`.
 *  - `tournaments.season_id` conserva su DEFAULT por el código anterior; el nuevo siempre la escribe.
 *  - Un torneo de campeonato es oficial y de la misma temporada que su campeonato (clave ajena compuesta).
 */
import type { Migration } from "./migrations.js";

export const m039_seasons: Migration = {
  name: "039_seasons",
  async up(db) {
    await db.raw(`
      CREATE TABLE seasons (
        id                text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 64 AND id <> 'current'),
        name              text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 64),
        kind              text NOT NULL CHECK (kind IN ('official','test')),
        state             text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','active','closed')),
        starts_at         timestamptz,
        closed_at         timestamptz,
        rules_summary     jsonb,
        rating_profile_id uuid,
        version           integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        converted_at      timestamptz,
        close_reason      text,
        created_by        uuid REFERENCES users(id) ON DELETE SET NULL,
        closed_by         uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT seasons_closed_check CHECK ((state = 'closed') = (closed_at IS NOT NULL)),
        CONSTRAINT seasons_started_check CHECK (state = 'draft' OR starts_at IS NOT NULL)
      );
      CREATE UNIQUE INDEX seasons_one_official_active ON seasons (kind) WHERE kind = 'official' AND state = 'active';

      INSERT INTO seasons (id, name, kind, state, starts_at, rules_summary)
      VALUES ('season-1', 'Temporada de la V1', 'official', 'active',
              COALESCE((SELECT min(created_at) FROM tournaments), now()),
              '{"initial":1000,"k":24,"points":{"win":3,"draw":1,"loss":0},"tiebreakers":["points","head_to_head","score_difference","seed"]}');
      INSERT INTO seasons (id, name, kind, state, starts_at)
      SELECT s.season_id, s.season_id, 'test', 'active', now()
        FROM (SELECT season_id FROM tournaments UNION SELECT season_id FROM ratings
              UNION SELECT season_id FROM rating_events UNION SELECT season_id FROM standings) s
       WHERE s.season_id <> 'season-1';

      CREATE TABLE championships (
        id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        season_id        text NOT NULL REFERENCES seasons(id),
        name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 64),
        state            text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','active','closed','cancelled')),
        participant_kind text NOT NULL CHECK (participant_kind IN ('bot','team')),
        template_id      uuid,
        template_version integer,
        rules            jsonb,
        version          integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        UNIQUE (id, season_id),
        CONSTRAINT championships_template_check CHECK ((template_id IS NULL) = (template_version IS NULL))
      );
      CREATE INDEX championships_season_idx ON championships (season_id);

      ALTER TABLE tournaments
        ADD COLUMN purpose         text NOT NULL DEFAULT 'official',
        ADD COLUMN championship_id uuid,
        ADD COLUMN stage           integer,
        ADD CONSTRAINT tournaments_purpose_check CHECK (purpose IN ('official','friendly','test')),
        ADD CONSTRAINT tournaments_stage_check CHECK (stage >= 1 AND (championship_id IS NULL) = (stage IS NULL)),
        ADD CONSTRAINT tournaments_championship_official_check CHECK (championship_id IS NULL OR purpose = 'official'),
        ADD CONSTRAINT tournaments_championship_stage_key UNIQUE (championship_id, stage),
        ADD CONSTRAINT tournaments_season_fk FOREIGN KEY (season_id) REFERENCES seasons(id),
        ADD CONSTRAINT tournaments_championship_fk
          FOREIGN KEY (championship_id, season_id) REFERENCES championships(id, season_id);
      CREATE INDEX tournaments_season_idx ON tournaments (season_id);
    `);
  },
  /**
   * Deshacerla y reaplicarla sólo es inocuo mientras todo siga como lo dejó: la reaplicación registra `season-1` como
   * oficial abierta, las demás como de pruebas abiertas y todos los torneos como oficiales. Con algo más, reabriría
   * temporadas cerradas y los amistosos empezarían a contar.
   */
  async rollbackLoss(db) {
    const { rows } = await db.raw(`
      SELECT (SELECT count(*)::int FROM seasons
               WHERE id <> 'season-1' OR kind <> 'official' OR state <> 'active') AS seasons,
             (SELECT count(*)::int FROM tournaments WHERE purpose <> 'official') AS tournaments,
             (SELECT count(*)::int FROM championships) AS championships`);
    const { seasons, tournaments, championships } = rows[0];
    return seasons + tournaments + championships === 0
      ? null
      : `hay ${seasons} temporadas creadas, cerradas o pasadas a pruebas, ${tournaments} torneos amistosos o de prueba ` +
          `y ${championships} campeonatos`;
  },
  // Vuelta atrás: se pierden los nombres y estados de las temporadas, los campeonatos y el propósito de cada torneo. Cada
  // torneo, Elo y clasificación conserva su `season_id`. El código anterior sólo enseña `season-1`.
  async down(db) {
    await db.raw(`
      DROP INDEX IF EXISTS tournaments_season_idx;
      ALTER TABLE tournaments
        DROP CONSTRAINT IF EXISTS tournaments_championship_fk,
        DROP CONSTRAINT IF EXISTS tournaments_season_fk,
        DROP CONSTRAINT IF EXISTS tournaments_championship_stage_key,
        DROP CONSTRAINT IF EXISTS tournaments_championship_official_check,
        DROP CONSTRAINT IF EXISTS tournaments_stage_check,
        DROP CONSTRAINT IF EXISTS tournaments_purpose_check,
        DROP COLUMN IF EXISTS purpose, DROP COLUMN IF EXISTS championship_id, DROP COLUMN IF EXISTS stage;
      DROP TABLE IF EXISTS championships;
      DROP TABLE IF EXISTS seasons;
    `);
  },
};
