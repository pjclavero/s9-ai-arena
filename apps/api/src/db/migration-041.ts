/**
 * v1x · Elo de versión, Elo de equipo y perfiles de Elo (apps/tournament-worker/src/scoped-ratings.ts).
 *
 *  - `scoped_ratings`: valoración vigente por ámbito, sujeto, temporada y modo, con la base de la que partió.
 *  - `scoped_rating_events`: libro mayor. Clave única por batalla, ámbito y sujeto; en `team`, quién jugó.
 *  - `rating_profiles`: perfiles que se editan desde la web.
 *  - `rating_season_profiles`: copia congelada del perfil de cada temporada. Sin fila, reglas de V1. El CHECK cierra el
 *    paso a la herencia parcial: está propuesta y sin revisión deportiva; abrirla exige otra migración.
 *
 * `team_id` sin RESTRICT a propósito: así PostgreSQL 18 sigue dando 23503, que la API traduce a `team_in_use`.
 *
 * Sólo crea tablas propias. `ratings`, `rating_events` y `standings` no se tocan, ni se rellena nada del pasado.
 */
import type { Knex } from "knex";
import type { Migration } from "./migrations.js";

/** Un sujeto es una versión de bot o un equipo, y su identificador es el que le corresponde. */
const SUBJECT = `(
          (scope = 'bot_version' AND bot_id IS NOT NULL AND bot_version IS NOT NULL AND team_id IS NULL
            AND subject_id = bot_id::text || '@' || bot_version::text)
          OR (scope = 'team' AND team_id IS NOT NULL AND bot_id IS NULL AND bot_version IS NULL
            AND subject_id = team_id::text)
        )`;

export const m041_scoped_ratings: Migration = {
  name: "041_scoped_ratings",
  async up(db: Knex) {
    await db.raw(`
      CREATE TABLE scoped_ratings (
        scope          text NOT NULL CHECK (scope IN ('bot_version','team')),
        subject_id     text NOT NULL,
        season_id      text NOT NULL,
        mode           text NOT NULL,
        bot_id         uuid,
        bot_version    integer,
        team_id        uuid REFERENCES teams(id),
        base           double precision NOT NULL,
        base_policy    text NOT NULL CHECK (base_policy IN ('reset','keep','partial')),
        base_season_id text,
        base_inherited double precision,
        rating         double precision NOT NULL,
        wins           integer NOT NULL DEFAULT 0 CHECK (wins >= 0),
        losses         integer NOT NULL DEFAULT 0 CHECK (losses >= 0),
        draws          integer NOT NULL DEFAULT 0 CHECK (draws >= 0),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (scope, subject_id, season_id, mode),
        FOREIGN KEY (bot_id, bot_version) REFERENCES bot_versions(bot_id, version) ON DELETE CASCADE,
        CHECK ((base_season_id IS NULL) = (base_inherited IS NULL)),
        CONSTRAINT scoped_ratings_subject_check CHECK ${SUBJECT}
      );
      CREATE INDEX scoped_ratings_table_idx ON scoped_ratings (season_id, mode, scope, rating DESC);
      CREATE INDEX scoped_ratings_bot_idx ON scoped_ratings (bot_id) WHERE bot_id IS NOT NULL;
      CREATE INDEX scoped_ratings_team_idx ON scoped_ratings (team_id) WHERE team_id IS NOT NULL;

      CREATE TABLE scoped_rating_events (
        id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        battle_id     uuid NOT NULL REFERENCES battles(id) ON DELETE CASCADE,
        scope         text NOT NULL CHECK (scope IN ('bot_version','team')),
        subject_id    text NOT NULL,
        season_id     text NOT NULL,
        mode          text NOT NULL,
        bot_id        uuid,
        bot_version   integer,
        team_id       uuid REFERENCES teams(id),
        -- [{botId, version}] de quienes jugaron con el equipo.
        members       jsonb,
        score         double precision NOT NULL CHECK (score IN (0, 0.5, 1)),
        k             double precision NOT NULL CHECK (k > 0),
        rating_before double precision NOT NULL,
        delta         double precision NOT NULL,
        rating_after  double precision NOT NULL,
        reverted      boolean NOT NULL DEFAULT false,
        created_at    timestamptz NOT NULL DEFAULT now(),
        -- Repetir un trabajo no puede apuntar dos veces la misma batalla.
        UNIQUE (battle_id, scope, subject_id),
        FOREIGN KEY (bot_id, bot_version) REFERENCES bot_versions(bot_id, version) ON DELETE CASCADE,
        CHECK ((scope = 'team') = (members IS NOT NULL)),
        CONSTRAINT scoped_rating_events_subject_check CHECK ${SUBJECT}
      );
      CREATE INDEX scoped_rating_events_history_idx
        ON scoped_rating_events (scope, subject_id, season_id, mode, id);

      CREATE TABLE rating_profiles (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name       text NOT NULL UNIQUE CHECK (char_length(name) BETWEEN 1 AND 64),
        version    integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        body       jsonb NOT NULL,
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE rating_season_profiles (
        season_id   text PRIMARY KEY REFERENCES seasons(id),
        profile_id  uuid NOT NULL REFERENCES rating_profiles(id) ON DELETE RESTRICT,
        body        jsonb NOT NULL,
        assigned_by uuid REFERENCES users(id) ON DELETE SET NULL,
        assigned_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT rating_season_profiles_carry_check
          CHECK ((body->'carry'->>'policy' IN ('reset','keep')) IS TRUE),
        CONSTRAINT rating_season_profiles_formula_check CHECK ((body->>'formula' = 'elo_v1') IS TRUE)
      );
    `);
  },
  /** Empieza vacía y no se rellena del pasado: lo que tenga no se puede reconstruir. */
  async rollbackLoss(db: Knex) {
    const { rows } = await db.raw(`
      SELECT (SELECT count(*)::int FROM scoped_ratings) + (SELECT count(*)::int FROM scoped_rating_events) AS ratings,
             (SELECT count(*)::int FROM rating_profiles) + (SELECT count(*)::int FROM rating_season_profiles) AS profiles`);
    const { ratings, profiles } = rows[0];
    return ratings + profiles === 0
      ? null
      : `hay ${ratings} registros de Elo de versiones y equipos y ${profiles} de perfiles de Elo`;
  },
  // Vuelta atrás: sólo con las tablas vacías. El Elo individual no cambia.
  async down(db: Knex) {
    await db.raw(`
      DROP TABLE IF EXISTS rating_season_profiles, rating_profiles, scoped_rating_events, scoped_ratings;
    `);
  },
};
