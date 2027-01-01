/**
 * v1x:F · MB-201 · Migración 044_bot_memory: memoria persistente de los bots (docs/technical/bot-memory.md).
 *
 *  - `memory_settings`: una fila con la política de las PRÁCTICAS y la cuota por cuenta. Nace apagada.
 *  - `memory_tournament_policies`: política de un torneo. Sin fila, el torneo no tiene memoria: así siguen todos los
 *    que ya existen.
 *  - `memory_spaces`: un espacio por sujeto (versión de un bot o equipo) y contexto. No comparten nada entre sí.
 *  - `memory_snapshots`: instantáneas inmutables de un espacio (JSON comprimido con gzip). `ops` guarda las
 *    aportaciones de la batalla que la creó, para fundir en orden las que acaban a la vez.
 *  - `memory_battles`: lo que se congeló para una batalla (política, bots y de qué instantáneas parte).
 *  - `memory_journal`: registro legible, una fila por bot y batalla. Aparte de los datos y de las instantáneas.
 *
 * `battle_id` de instantáneas y registro NO es una clave ajena a propósito: lo aprendido es de su dueño y no se va
 * con la batalla. No toca ninguna tabla anterior.
 */
import type { Migration } from "./migrations.js";

export const m044_bot_memory: Migration = {
  name: "044_bot_memory",
  async up(db) {
    await db.raw(`
      CREATE TABLE memory_settings (
        id                boolean PRIMARY KEY DEFAULT true CHECK (id),
        practice          jsonb NOT NULL,
        account_max_bytes bigint NOT NULL CHECK (account_max_bytes BETWEEN 0 AND 1073741824),
        version           integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        updated_by        uuid REFERENCES users(id) ON DELETE SET NULL,
        updated_at        timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO memory_settings (practice, account_max_bytes) VALUES (
        '{"enabled":false,"start":"previous","inherit":true,"allowImport":true,"allowExport":true,"maxBytes":65536,"maxWritesPerBattle":1,"keepSnapshots":100}',
        33554432);

      CREATE TABLE memory_tournament_policies (
        tournament_id uuid PRIMARY KEY REFERENCES tournaments(id) ON DELETE CASCADE,
        policy        jsonb NOT NULL,
        version       integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        updated_by    uuid REFERENCES users(id) ON DELETE SET NULL,
        updated_at    timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE memory_spaces (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scope       text NOT NULL CHECK (scope IN ('bot_version', 'team')),
        subject_id  text NOT NULL,
        context     text NOT NULL CHECK (context ~ '^(official|practice|branch):[0-9a-f-]{36}$'),
        -- A quién le cuenta la cuota.
        owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        bot_id      uuid REFERENCES bots(id) ON DELETE CASCADE,
        bot_version integer,
        -- NULL si el equipo se borró: lo guardado sigue siendo de la cuenta que lo paga, que es quien lo puede borrar.
        team_id     uuid REFERENCES teams(id) ON DELETE SET NULL,
        -- Nombre que tenía el equipo al borrarse.
        team_label  text,
        name        text CHECK (char_length(name) BETWEEN 1 AND 64),
        -- La rama que usan las prácticas de su dueño en vez de la memoria de prácticas normal.
        in_practice boolean NOT NULL DEFAULT false,
        -- Último número dado. No se reutiliza aunque se borre la instantánea.
        last_n      integer NOT NULL DEFAULT 0,
        -- Permiso de exportar del torneo, por si el torneo se borra antes que lo aprendido.
        allow_export boolean NOT NULL DEFAULT true,
        created_at  timestamptz NOT NULL DEFAULT now(),
        UNIQUE (scope, subject_id, context),
        CONSTRAINT memory_spaces_subject_check CHECK (
          (scope = 'bot_version' AND bot_id IS NOT NULL AND bot_version IS NOT NULL AND team_id IS NULL
             AND subject_id = bot_id::text || '@' || bot_version)
          OR (scope = 'team' AND bot_id IS NULL AND bot_version IS NULL
             AND subject_id ~ '^[0-9a-f-]{36}$' AND (team_id IS NULL OR subject_id = team_id::text))),
        CONSTRAINT memory_spaces_branch_check CHECK ((context LIKE 'branch:%') = (name IS NOT NULL)),
        CONSTRAINT memory_spaces_practice_check CHECK (NOT in_practice OR context LIKE 'branch:%')
      );
      CREATE INDEX memory_spaces_owner_idx ON memory_spaces (owner_id);
      CREATE INDEX memory_spaces_bot_idx ON memory_spaces (bot_id, context);
      CREATE INDEX memory_spaces_team_idx ON memory_spaces (team_id);
      CREATE UNIQUE INDEX memory_spaces_in_practice_idx ON memory_spaces (owner_id, scope, subject_id) WHERE in_practice;

      CREATE TABLE memory_snapshots (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        space_id      uuid NOT NULL REFERENCES memory_spaces(id) ON DELETE CASCADE,
        n             integer NOT NULL CHECK (n >= 1),
        parent_id     uuid REFERENCES memory_snapshots(id) ON DELETE SET NULL,
        kind          text NOT NULL CHECK (kind IN ('battle', 'inherit', 'import', 'copy')),
        memory_schema text NOT NULL CHECK (memory_schema ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
        data          bytea NOT NULL,
        ops           bytea,
        -- Puesto de la batalla en el orden de fusión. NULL = no se puede volver a fundir: es siempre punto de partida.
        fold_order    text,
        -- Sin comprimir. La cuota suma las dos.
        bytes         integer NOT NULL CHECK (bytes BETWEEN 2 AND 131072),
        ops_bytes     integer NOT NULL DEFAULT 0 CHECK (ops_bytes >= 0),
        stored_bytes  integer NOT NULL CHECK (stored_bytes > 0),
        sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        environment   jsonb,
        battle_id     uuid,
        protected     boolean NOT NULL DEFAULT false,
        note          text CHECK (char_length(note) <= 200),
        created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        UNIQUE (space_id, n),
        -- Una batalla deja como mucho UNA instantánea por espacio: repetir el trabajo no aprende dos veces.
        UNIQUE (space_id, battle_id),
        CONSTRAINT memory_snapshots_battle_check CHECK ((kind = 'battle') = (battle_id IS NOT NULL)),
        CONSTRAINT memory_snapshots_order_check CHECK (fold_order IS NULL OR kind = 'battle'),
        CONSTRAINT memory_snapshots_ops_check CHECK ((kind = 'battle') = (ops IS NOT NULL))
      );

      CREATE TABLE memory_battles (
        battle_id  uuid PRIMARY KEY REFERENCES battles(id) ON DELETE CASCADE,
        context    text NOT NULL CHECK (context ~ '^(official|practice):[0-9a-f-]{36}$'),
        policy     jsonb NOT NULL,
        bots       jsonb NOT NULL,
        -- De qué instantánea parte cada bot. Se fija al empezar y un reintento parte de lo mismo.
        inputs     jsonb,
        spaces     uuid[] NOT NULL DEFAULT '{}',
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE memory_journal (
        battle_id  uuid NOT NULL,
        bot_id     uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        version    integer NOT NULL,
        owner_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        context    text NOT NULL,
        individual text NOT NULL,
        team       text,
        lines      jsonb NOT NULL DEFAULT '[]',
        -- Lo que ocupan las líneas: también cuenta para la cuota.
        bytes      integer NOT NULL DEFAULT 0 CHECK (bytes >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (battle_id, bot_id)
      );
      CREATE INDEX memory_journal_owner_idx ON memory_journal (owner_id, created_at DESC);
    `);
  },
  // Lo aprendido no se puede reconstruir: las batallas ya no se repiten.
  async rollbackLoss(db) {
    const { n } = (await db("memory_snapshots").count("* as n").first())!;
    return Number(n) === 0 ? null : `hay ${n} memorias guardadas de bots y equipos`;
  },
  // Vuelta atrás: sólo sin nada aprendido. Se pierde la configuración; batallas, torneos y Elo no cambian.
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS memory_journal, memory_battles, memory_snapshots, memory_spaces, memory_tournament_policies,
        memory_settings;
    `);
  },
};
