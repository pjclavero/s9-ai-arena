/**
 * v1x:D · Migración 042 · Plantilla inscrita, alineaciones por defecto y por enfrentamiento, plazos e historial.
 *
 * Sólo crea tablas propias, y dos disparadores que retiran a un suplente cuando deja de estar autorizado. Un torneo sin
 * fila en `tournament_roster_policies` funciona como en V1: juega quien está en `entries`. Los titulares inscritos siguen en `entries`; aquí sólo se guardan los suplentes y lo que se elige después.
 * Guía: docs/technical/lineups.md.
 */
import type { Knex } from "knex";

export const m042_lineups = {
  name: "042_lineups",
  async up(db: Knex): Promise<void> {
    await db.raw(`
      CREATE TABLE tournament_roster_policies (
        tournament_id uuid PRIMARY KEY REFERENCES tournaments(id) ON DELETE CASCADE,
        policy        jsonb NOT NULL CHECK (jsonb_typeof(policy) = 'object'),
        version       integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        updated_at    timestamptz NOT NULL DEFAULT now()
      );

      -- Suplentes, en orden de registro. Un bot está en una sola plantilla por torneo.
      CREATE TABLE tournament_reserves (
        tournament_id uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        team_id       uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        bot_id        uuid NOT NULL,
        version       integer NOT NULL,
        position      integer NOT NULL CHECK (position >= 1),
        PRIMARY KEY (tournament_id, bot_id),
        UNIQUE (tournament_id, team_id, position),
        FOREIGN KEY (bot_id, version) REFERENCES bot_versions(bot_id, version) ON DELETE CASCADE
      );

      -- Un suplente lo es mientras su dueño lo autorice y el bot siga en el equipo. Las rutas de V1 que quitan la
      -- autorización o sacan al bot no conocen esta tabla, así que la regla vive aquí. Tras el cierre, como los
      -- titulares en V1, la plantilla ya no cambia.
      CREATE FUNCTION tournament_reserve_follow_consent() RETURNS trigger AS $$
      BEGIN
        DELETE FROM tournament_reserves r
         WHERE r.tournament_id = OLD.tournament_id AND r.bot_id = OLD.bot_id
           AND NOT EXISTS (SELECT 1 FROM team_entry_consents c
                            WHERE c.tournament_id = r.tournament_id AND c.bot_id = r.bot_id
                              AND c.team_id = r.team_id AND c.version = r.version);
        RETURN NULL;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER tournament_reserve_consent AFTER DELETE OR UPDATE OF team_id, version ON team_entry_consents
        FOR EACH ROW EXECUTE FUNCTION tournament_reserve_follow_consent();
      CREATE FUNCTION tournament_reserve_follow_team() RETURNS trigger AS $$
      BEGIN
        DELETE FROM tournament_reserves r USING tournaments t
         WHERE r.bot_id = NEW.id AND t.id = r.tournament_id AND t.state IN ('draft', 'open')
           AND r.team_id IS DISTINCT FROM NEW.team_id;
        RETURN NULL;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER tournament_reserve_team AFTER UPDATE OF team_id ON bots
        FOR EACH ROW WHEN (OLD.team_id IS DISTINCT FROM NEW.team_id) EXECUTE FUNCTION tournament_reserve_follow_team();

      -- Versiones que el dueño de un bot ha añadido después de inscribirlo, si la política lo permite.
      CREATE TABLE tournament_bot_versions (
        tournament_id uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        team_id       uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        bot_id        uuid NOT NULL,
        version       integer NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tournament_id, bot_id, version),
        FOREIGN KEY (bot_id, version) REFERENCES bot_versions(bot_id, version) ON DELETE CASCADE
      );

      -- Plazo ÚNICO de un enfrentamiento: los dos bandos comparten fila, así que se bloquean a la vez.
      CREATE TABLE match_lineup_windows (
        match_id      uuid PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE,
        tournament_id uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        starts_at     timestamptz NOT NULL,
        lock_at       timestamptz NOT NULL,
        locked_at     timestamptz,
        started_at    timestamptz,
        CHECK (lock_at <= starts_at),
        CHECK (started_at IS NULL OR locked_at IS NOT NULL)
      );
      CREATE INDEX match_lineup_windows_pending_idx ON match_lineup_windows (tournament_id, lock_at)
        WHERE locked_at IS NULL;

      CREATE TABLE team_lineups (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tournament_id uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        team_id       uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        match_id      uuid REFERENCES matches(id) ON DELETE CASCADE,
        starters      jsonb NOT NULL CHECK (jsonb_typeof(starters) = 'array'),
        reserves      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(reserves) = 'array'),
        -- La copia es la que juega: cambiar o borrar la formación después del plazo no le afecta (sin FK, por eso).
        formation_id  uuid,
        formation     jsonb CHECK (jsonb_typeof(formation) = 'object'),
        state         text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'locked')),
        locked_at     timestamptz,
        resolution    jsonb,
        version       integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CHECK ((state = 'locked') = (locked_at IS NOT NULL AND resolution IS NOT NULL)),
        CHECK (state = 'draft' OR match_id IS NOT NULL),
        CHECK ((formation_id IS NULL) = (formation IS NULL))
      );
      CREATE UNIQUE INDEX team_lineups_default_uq ON team_lineups (tournament_id, team_id) WHERE match_id IS NULL;
      CREATE UNIQUE INDEX team_lineups_match_uq ON team_lineups (match_id, team_id) WHERE match_id IS NOT NULL;

      -- Lo bloqueado no cambia, tampoco por un error del código.
      CREATE FUNCTION team_lineup_locked_immutable() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'la alineación bloqueada no se puede cambiar' USING ERRCODE = '23514';
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER team_lineup_locked BEFORE UPDATE ON team_lineups
        FOR EACH ROW WHEN (OLD.state = 'locked') EXECUTE FUNCTION team_lineup_locked_immutable();

      -- Quién jugó de verdad cada batalla y en qué puesto. Un reintento de la misma batalla usa esta fila.
      CREATE TABLE battle_lineups (
        battle_id     uuid NOT NULL REFERENCES battles(id) ON DELETE CASCADE,
        team_id       uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        starters      jsonb NOT NULL CHECK (jsonb_typeof(starters) = 'array'),
        substitutions jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(substitutions) = 'array'),
        PRIMARY KEY (battle_id, team_id)
      );

      -- Configuraciones reutilizables del equipo. Sin versiones: al aplicarlas se usan las admitidas en ese torneo.
      CREATE TABLE team_lineup_presets (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        team_id    uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 48),
        mode       text,
        map_id     text,
        side       text CHECK (side IN ('home', 'away')),
        starters   jsonb NOT NULL CHECK (jsonb_typeof(starters) = 'array'),
        reserves   jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(reserves) = 'array'),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX team_lineup_presets_name_uq ON team_lineup_presets (team_id, lower(name));

      -- Historial PRIVADO del equipo: no va a audit_log, que leen personas de otros equipos.
      CREATE TABLE lineup_history (
        id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        tournament_id uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        team_id       uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        match_id      uuid REFERENCES matches(id) ON DELETE CASCADE,
        actor_id      uuid REFERENCES users(id) ON DELETE SET NULL,
        action        text NOT NULL,
        detail        jsonb NOT NULL DEFAULT '{}',
        at            timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX lineup_history_team_idx ON lineup_history (tournament_id, team_id, id DESC);
    `);
  },
  // Vuelta atrás: se pierden políticas, suplentes, alineaciones e historial. Inscripciones, batallas y resultados siguen.
  // Se niega si queda alguna batalla por jugar que aún no tiene participantes: V1 no sabría ponérselos.
  async down(db: Knex): Promise<void> {
    const { rows } = await db.raw(`
      SELECT count(*)::int AS battles, count(DISTINCT t.id)::int AS tournaments
        FROM battles b JOIN match_lineup_windows w ON w.match_id = b.match_id JOIN tournaments t ON t.id = b.tournament_id
       WHERE b.status <> 'finished' AND t.state NOT IN ('finished', 'cancelled')
         AND NOT EXISTS (SELECT 1 FROM participants p WHERE p.battle_id = b.id)`);
    if (rows[0].battles > 0)
      throw new Error(
        `042_lineups no se puede revertir: ${rows[0].battles} batallas de ${rows[0].tournaments} torneos con alineaciones ` +
          "aún no tienen participantes. Espera a que terminen o cancela esos torneos",
      );
    await db.raw(`
      DROP TRIGGER IF EXISTS tournament_reserve_consent ON team_entry_consents;
      DROP TRIGGER IF EXISTS tournament_reserve_team ON bots;
      DROP FUNCTION IF EXISTS tournament_reserve_follow_consent, tournament_reserve_follow_team;
      DROP TABLE IF EXISTS lineup_history, team_lineup_presets, battle_lineups, team_lineups, match_lineup_windows,
        tournament_bot_versions, tournament_reserves, tournament_roster_policies;
      DROP FUNCTION IF EXISTS team_lineup_locked_immutable;
    `);
  },
};
