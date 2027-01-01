/** v1x:E · Formaciones, política de mapas por torneo, decisiones de mapa y bando, y salida real de cada batalla. */
import type { Migration } from "./migrations.js";

export const m043_deployment: Migration = {
  name: "043_deployment",
  async up(db) {
    await db.raw(`
      -- De una persona (torneos individuales) o de un equipo, nunca de los dos.
      CREATE TABLE formations (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_id   uuid REFERENCES users(id) ON DELETE CASCADE,
        team_id    uuid REFERENCES teams(id) ON DELETE CASCADE,
        name       text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
        shape      text NOT NULL CHECK (shape IN ('line', 'column', 'wedge', 'custom')),
        slots      jsonb NOT NULL,
        map        jsonb,
        version    integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK (num_nonnulls(owner_id, team_id) = 1)
      );
      CREATE INDEX formations_owner_idx ON formations (owner_id);
      CREATE INDEX formations_team_idx ON formations (team_id);

      -- Sin fila, el torneo elige mapas y bandos como en la V1. \`nonce\` es la semilla de los sorteos: se publica al
      -- terminar el torneo; hasta entonces sólo su huella (\`commitment\`).
      CREATE TABLE tournament_map_policies (
        tournament_id uuid PRIMARY KEY REFERENCES tournaments(id) ON DELETE CASCADE,
        config        jsonb NOT NULL,
        nonce         text NOT NULL CHECK (nonce ~ '^[0-9a-f]{64}$'),
        commitment    text NOT NULL CHECK (commitment ~ '^[0-9a-f]{64}$'),
        version       integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        updated_at    timestamptz NOT NULL DEFAULT now()
      );

      -- Lo que deja preparado cada participante (bot o equipo): preferencias de mapa y copia de sus formaciones.
      CREATE TABLE tournament_setups (
        tournament_id  uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        participant_id uuid NOT NULL,
        preferences    jsonb NOT NULL,
        formations     jsonb NOT NULL,
        version        integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tournament_id, participant_id)
      );

      CREATE TABLE map_decisions (
        match_id   uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
        game_index integer NOT NULL CHECK (game_index >= 1),
        decision   jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (match_id, game_index)
      );

      CREATE TABLE battle_deployments (
        battle_id  uuid PRIMARY KEY REFERENCES battles(id) ON DELETE CASCADE,
        deployment jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      -- NULL = la regla de siempre (juego impar, local en A).
      ALTER TABLE battles ADD COLUMN home_team text CHECK (home_team IN ('A', 'B'));
      -- Mapa secreto: la batalla no lo lleva hasta que empieza. Empezada, lo lleva siempre.
      ALTER TABLE battles ALTER COLUMN map_id DROP NOT NULL, ALTER COLUMN map_version DROP NOT NULL;
      ALTER TABLE battles ADD CONSTRAINT battles_secret_map_check CHECK (
        (map_id IS NULL) = (map_version IS NULL) AND (map_id IS NOT NULL OR status IN ('scheduled', 'failed'))
      );
    `);
  },
  // Vuelta atrás: el código anterior decide el bando por la paridad y exige mapa en toda batalla. Si algún juego tuvo otro
  // reparto, o falta un mapa generado que aún no existe, no se deshace nada y se dice por qué. Las secretas sin empezar
  // reciben su mapa (dejan de ser secretas). Las anuladas sin mapa no se van a jugar: llevan el suyo o, si nunca llegó a
  // generarse, uno publicado, sólo para cumplir la regla antigua.
  async down(db) {
    await db.raw(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM battles WHERE home_team <> CASE WHEN game_index % 2 = 1 THEN 'A' ELSE 'B' END) THEN
          RAISE EXCEPTION 'hay batallas con un reparto de bandos que el código anterior no entiende: daría la victoria a quien no es. Restaura la copia en vez de volver atrás';
        END IF;
      END $$;
      UPDATE battles b SET map_id = v.map_id, map_version = v.version
        FROM map_decisions d JOIN map_versions v
          ON v.map_id = d.decision->>'mapId' AND v.version = (d.decision->>'mapVersion')::int
       WHERE b.map_id IS NULL AND d.match_id = b.match_id AND d.game_index = b.game_index;
      UPDATE battles b SET map_id = v.map_id, map_version = v.version
        FROM matches m,
             (SELECT map_id, version FROM map_versions WHERE state = 'published' ORDER BY map_id, version LIMIT 1) v
       WHERE b.map_id IS NULL AND m.id = b.match_id AND b.status = 'failed'
         AND (b.failure_kind = 'cancelled' OR m.state IN ('finished', 'failed'));
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM battles WHERE map_id IS NULL) THEN
          RAISE EXCEPTION 'hay batallas con un mapa generado secreto sin empezar: espera a que terminen, o anula esas batallas, antes de volver atrás';
        END IF;
      END $$;
      ALTER TABLE battles DROP CONSTRAINT battles_secret_map_check;
      ALTER TABLE battles ALTER COLUMN map_id SET NOT NULL, ALTER COLUMN map_version SET NOT NULL;
      ALTER TABLE battles DROP COLUMN home_team;
      DROP TABLE battle_deployments, map_decisions, tournament_setups, tournament_map_policies, formations;
    `);
  },
};
