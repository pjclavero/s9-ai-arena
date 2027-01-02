/**
 * T7.1 · Migraciones del esquema PostgreSQL del capítulo 23.
 *
 * Knex Migrate con una MigrationSource programática (ADR-E7-001): las migraciones
 * viven como módulos TypeScript en este archivo, se aplican con `migrateToLatest(db)`
 * y se revierten con `rollbackAll(db)` (todas) o `rollbackLast(db)` (solo la última). SQL escrito para PostgreSQL real: en
 * producción se ejecuta contra el PostgreSQL del servidor vía DATABASE_URL.
 *
 * Política 23.1: los eventos masivos de batalla NO viven en la BD. `battles`
 * guarda `replay_ref` (ruta/URI del archivo comprimido de E8), hashes y metadatos.
 */
import type { Knex } from "knex";
// v1x:A · temporadas · import de la migración 039
import { m039_seasons } from "./migration-039.js";
// v1x:B · reglamento · import de la migración 040
import { m040_rule_templates } from "./migration-040.js";
// v1x:C · Elo · import de la migración 041
import { m041_scoped_ratings } from "./migration-041.js";
// v1x:D · alineaciones · import de la migración 042
import { m042_lineups } from "./migration-042.js";
// v1x:E · mapas y despliegue · import de la migración 043
import { m043_deployment } from "./migration-043.js";
// v1x:F · memoria · import de la migración 044
import { m044_bot_memory } from "./migration-044.js";
// v1x:A · campeón provisional · import de la migración 045
import { m045_champion_review } from "./migration-045.js";
// v2x:H · catálogo de ensayo · import de la migración 046
import { m046_trial_catalog } from "./migration-046.js";
// v2x:H · límites de torneo · import de la migración 047
import { m047_tournament_limits } from "./migration-047.js";

export interface Migration {
  name: string;
  up(db: Knex): Promise<void>;
  down(db: Knex): Promise<void>;
  /** v1x:A · qué se perdería sin remedio al deshacerla AHORA (`null` = nada). Con algo, sólo vale restaurar la copia. */
  rollbackLoss?(db: Knex): Promise<string | null>;
}

export const ROLES = ["visitor", "user", "developer", "team_captain", "organizer", "moderator", "admin"] as const;
export type RoleName = (typeof ROLES)[number];

export const BOT_STATES = [
  "draft",
  "validating",
  "rejected",
  "validated",
  "published",
  "frozen",
  "suspended",
  "retired",
] as const;

const m001_identity: Migration = {
  name: "001_identity",
  async up(db) {
    await db.raw(`
      CREATE TABLE users (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email         text NOT NULL UNIQUE CHECK (email = lower(email)),
        password_hash text NOT NULL,
        display_name  text NOT NULL CHECK (char_length(display_name) <= 48),
        totp_secret   text,
        recovery_codes jsonb,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE roles (
        name text PRIMARY KEY,
        rank integer NOT NULL UNIQUE
      );

      CREATE TABLE user_roles (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role    text NOT NULL REFERENCES roles(name) ON DELETE RESTRICT,
        PRIMARY KEY (user_id, role)
      );

      CREATE TABLE sessions (
        id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        refresh_token_hash text NOT NULL,
        user_agent         text,
        ip                 text,
        created_at         timestamptz NOT NULL DEFAULT now(),
        last_seen_at       timestamptz NOT NULL DEFAULT now(),
        expires_at         timestamptz NOT NULL,
        revoked_at         timestamptz
      );
      CREATE INDEX sessions_user_idx ON sessions (user_id);

      CREATE TABLE password_resets (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash text NOT NULL,
        expires_at timestamptz NOT NULL,
        used_at    timestamptz
      );

      CREATE TABLE teams (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name       text NOT NULL UNIQUE CHECK (char_length(name) <= 48),
        captain_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE team_members (
        team_id  uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role     text NOT NULL DEFAULT 'member' CHECK (role IN ('captain', 'member')),
        added_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (team_id, user_id)
      );
    `);

    // La jerarquía de roles (cap. 16) es catálogo del sistema, no datos de
    // desarrollo: user_roles tiene FK contra roles, así que sin estas filas el
    // registro de CUALQUIER usuario falla ("Key (role)=(user) is not present in
    // table roles"). Antes solo las insertaba seedDev, y por eso una instalación
    // limpia se quedaba sin poder crear el primer usuario.
    await db("roles")
      .insert(ROLES.map((name, rank) => ({ name, rank })))
      .onConflict("name")
      .ignore();
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS team_members, teams, password_resets, sessions, user_roles, roles, users CASCADE;
    `);
  },
};

const m002_content: Migration = {
  name: "002_content",
  async up(db) {
    await db.raw(`
      CREATE TABLE catalog_versions (
        catalog_version text PRIMARY KEY,
        module_count    integer NOT NULL,
        frozen          boolean NOT NULL DEFAULT false,
        imported_at     timestamptz NOT NULL DEFAULT now()
      );

      -- Definiciones inmutables del catálogo E3 (cap. 10.4). PK compuesta: una
      -- versión de módulo dentro de una versión de catálogo NUNCA se sobrescribe.
      CREATE TABLE module_definitions (
        catalog_version text NOT NULL REFERENCES catalog_versions(catalog_version) ON DELETE RESTRICT,
        module_id       text NOT NULL,
        module_version  integer NOT NULL,
        category        text NOT NULL,
        definition      jsonb NOT NULL,
        content_hash    text NOT NULL,
        imported_at     timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (catalog_version, module_id, module_version)
      );

      CREATE TABLE rulesets (
        id                   text PRIMARY KEY,
        name                 text NOT NULL,
        -- ADR-000/D7: budgetCredits SIEMPRE configurable por ruleset.
        budget_credits       integer NOT NULL CHECK (budget_credits BETWEEN 200 AND 5000),
        forbidden_categories jsonb NOT NULL DEFAULT '[]',
        config               jsonb NOT NULL DEFAULT '{}',
        created_at           timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE maps (
        id         text PRIMARY KEY,
        name       text NOT NULL,
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE map_versions (
        map_id          text NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
        version         integer NOT NULL CHECK (version >= 1),
        state           text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'validated', 'published')),
        checksum        text,
        width_m         double precision,
        height_m        double precision,
        supported_modes jsonb NOT NULL DEFAULT '[]',
        thumbnail_url   text,
        generation      jsonb,
        content         jsonb NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now(),
        published_at    timestamptz,
        PRIMARY KEY (map_id, version)
      );
    `);
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS map_versions, maps, rulesets, module_definitions, catalog_versions CASCADE;
    `);
  },
};

const m003_bots: Migration = {
  name: "003_bots",
  async up(db) {
    await db.raw(`
      CREATE TABLE bots (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name       text NOT NULL CHECK (char_length(name) <= 48),
        -- RESTRICT: no se puede borrar un usuario con bots (DoD T7.1).
        owner_id   uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        team_id    uuid REFERENCES teams(id) ON DELETE SET NULL,
        visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'team', 'public')),
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (owner_id, name)
      );

      -- Revisiones de loadout (cap. 17.2): versionadas por separado del código.
      CREATE TABLE bot_loadouts (
        id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        bot_id          uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        revision        integer NOT NULL CHECK (revision >= 1),
        name            text,
        catalog_version text NOT NULL REFERENCES catalog_versions(catalog_version) ON DELETE RESTRICT,
        chassis         text NOT NULL,
        modules         jsonb NOT NULL,
        summary         jsonb,
        created_at      timestamptz NOT NULL DEFAULT now(),
        UNIQUE (bot_id, revision)
      );

      -- Referencias normalizadas loadout→módulo con ON DELETE RESTRICT: hace
      -- IMPOSIBLE borrar una definición de módulo referenciada por cualquier
      -- loadout (en particular por uno congelado en una inscripción, DoD T7.1).
      CREATE TABLE loadout_modules (
        loadout_id      uuid NOT NULL REFERENCES bot_loadouts(id) ON DELETE CASCADE,
        slot            text NOT NULL,
        catalog_version text NOT NULL,
        module_id       text NOT NULL,
        module_version  integer NOT NULL,
        PRIMARY KEY (loadout_id, slot),
        FOREIGN KEY (catalog_version, module_id, module_version)
          REFERENCES module_definitions(catalog_version, module_id, module_version) ON DELETE RESTRICT
      );

      CREATE TABLE bot_versions (
        id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        bot_id           uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        version          integer NOT NULL CHECK (version >= 1),
        state            text NOT NULL DEFAULT 'draft'
                         CHECK (state IN (${BOT_STATES.map((s) => `'${s}'`).join(", ")})),
        runtime          text NOT NULL CHECK (runtime IN ('python', 'node')),
        loadout_revision integer NOT NULL,
        source           bytea,
        source_filename  text,
        artifact_hash    text,
        code_public      boolean NOT NULL DEFAULT false,
        rejection_reason text,
        suspend_reason   text,
        created_at       timestamptz NOT NULL DEFAULT now(),
        published_at     timestamptz,
        UNIQUE (bot_id, version),
        FOREIGN KEY (bot_id, loadout_revision) REFERENCES bot_loadouts(bot_id, revision) ON DELETE RESTRICT
      );

      CREATE TABLE builds (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        bot_id        uuid NOT NULL,
        version       integer NOT NULL,
        status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'passed', 'failed')),
        stages        jsonb NOT NULL DEFAULT '[]',
        artifact_hash text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        FOREIGN KEY (bot_id, version) REFERENCES bot_versions(bot_id, version) ON DELETE CASCADE
      );

      CREATE TABLE artifacts (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        build_id    uuid NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
        hash        text NOT NULL,
        signature   text,
        size_bytes  bigint,
        storage_ref text NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now()
      );
    `);
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS artifacts, builds, bot_versions, loadout_modules, bot_loadouts, bots CASCADE;
    `);
  },
};

const m004_competition: Migration = {
  name: "004_competition",
  async up(db) {
    await db.raw(`
      CREATE TABLE tournaments (
        id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name               text NOT NULL CHECK (char_length(name) <= 64),
        format             text NOT NULL CHECK (format IN ('league','round_robin','single_elimination','double_elimination','swiss','teams')),
        mode               text NOT NULL CHECK (mode IN ('deathmatch','team_deathmatch','capture_the_flag','zone_control')),
        ruleset_id         text NOT NULL REFERENCES rulesets(id) ON DELETE RESTRICT,
        -- NULL => se usa el budget_credits del ruleset (ADR-000/D7).
        budget_credits     integer CHECK (budget_credits BETWEEN 200 AND 5000),
        catalog_version    text REFERENCES catalog_versions(catalog_version) ON DELETE RESTRICT,
        map_pool           jsonb NOT NULL DEFAULT '[]',
        rounds_per_pairing integer CHECK (rounds_per_pairing >= 1),
        entries_close_at   timestamptz,
        seed_commitment    text,
        seeds_revealed     jsonb,
        state              text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','open','closed','running','finished','cancelled')),
        created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at         timestamptz NOT NULL DEFAULT now()
      );

      -- Inscripción congela código+loadout juntos (cap. 17.2).
      CREATE TABLE entries (
        id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tournament_id    uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        bot_id           uuid NOT NULL REFERENCES bots(id) ON DELETE RESTRICT,
        version          integer NOT NULL,
        loadout_revision integer NOT NULL,
        frozen           boolean NOT NULL DEFAULT false,
        created_at       timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tournament_id, bot_id),
        FOREIGN KEY (bot_id, version) REFERENCES bot_versions(bot_id, version) ON DELETE RESTRICT,
        FOREIGN KEY (bot_id, loadout_revision) REFERENCES bot_loadouts(bot_id, revision) ON DELETE RESTRICT
      );

      CREATE TABLE matches (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tournament_id uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        round         integer NOT NULL DEFAULT 1,
        state         text NOT NULL DEFAULT 'scheduled' CHECK (state IN ('scheduled','running','finished','failed')),
        created_at    timestamptz NOT NULL DEFAULT now()
      );

      -- Política 23.1: los eventos de batalla viven en archivos (replay_ref);
      -- aquí solo índice, hashes y referencias.
      CREATE TABLE battles (
        id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tournament_id     uuid REFERENCES tournaments(id) ON DELETE SET NULL,
        match_id          uuid REFERENCES matches(id) ON DELETE SET NULL,
        status            text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','running','finished','failed')),
        official          boolean NOT NULL DEFAULT false,
        mode              text NOT NULL,
        ruleset_id        text REFERENCES rulesets(id) ON DELETE RESTRICT,
        map_id            text NOT NULL,
        map_version       integer NOT NULL,
        seed              text,
        seed_commitment   text,
        seed_reveal_proof text,
        engine_versions   jsonb,
        result            jsonb,
        failure_kind      text NOT NULL DEFAULT 'none' CHECK (failure_kind IN ('none','bot_timeout','bot_crash','infrastructure')),
        replay_ref        text,
        replay_hash       text,
        final_state_hash  text,
        created_at        timestamptz NOT NULL DEFAULT now(),
        started_at        timestamptz,
        finished_at       timestamptz,
        FOREIGN KEY (map_id, map_version) REFERENCES map_versions(map_id, version) ON DELETE RESTRICT
      );
      CREATE INDEX battles_status_idx ON battles (status, created_at DESC);

      CREATE TABLE participants (
        battle_id uuid NOT NULL REFERENCES battles(id) ON DELETE CASCADE,
        bot_id    uuid NOT NULL REFERENCES bots(id) ON DELETE RESTRICT,
        version   integer NOT NULL,
        team      text NOT NULL,
        outcome   text CHECK (outcome IN ('win','loss','draw','disqualified')),
        PRIMARY KEY (battle_id, bot_id),
        FOREIGN KEY (bot_id, version) REFERENCES bot_versions(bot_id, version) ON DELETE RESTRICT
      );
    `);
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS participants, battles, matches, entries, tournaments CASCADE;
    `);
  },
};

const m005_results: Migration = {
  name: "005_results",
  async up(db) {
    await db.raw(`
      CREATE TABLE battle_stats (
        battle_id uuid NOT NULL REFERENCES battles(id) ON DELETE CASCADE,
        bot_id    uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        stats     jsonb NOT NULL,
        PRIMARY KEY (battle_id, bot_id)
      );

      CREATE TABLE ratings (
        bot_id     uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        season_id  text NOT NULL,
        mode       text NOT NULL,
        rating     double precision NOT NULL,
        wins       integer NOT NULL DEFAULT 0,
        losses     integer NOT NULL DEFAULT 0,
        draws      integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (bot_id, season_id, mode)
      );

      CREATE TABLE standings (
        season_id  text NOT NULL,
        mode       text NOT NULL,
        bot_id     uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        rank       integer NOT NULL,
        rating     double precision NOT NULL,
        wins       integer NOT NULL DEFAULT 0,
        losses     integer NOT NULL DEFAULT 0,
        draws      integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (season_id, mode, bot_id)
      );

      CREATE TABLE achievements (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind       text NOT NULL,
        data       jsonb NOT NULL DEFAULT '{}',
        awarded_at timestamptz NOT NULL DEFAULT now()
      );
    `);
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS achievements, standings, ratings, battle_stats CASCADE;
    `);
  },
};

const m006_operations: Migration = {
  name: "006_operations",
  async up(db) {
    await db.raw(`
      CREATE TABLE jobs (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        kind       text NOT NULL,
        payload    jsonb NOT NULL DEFAULT '{}',
        status     text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
        attempts   integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE audit_log (
        id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        actor_id       uuid REFERENCES users(id) ON DELETE SET NULL,
        action         text NOT NULL,
        target         text NOT NULL,
        detail         jsonb NOT NULL DEFAULT '{}',
        correlation_id text,
        at             timestamptz NOT NULL DEFAULT now()
      );

      -- SOLO INSERCIÓN (openapi listAuditLog, E6/T6.4): ni UPDATE ni DELETE existen.
      CREATE FUNCTION audit_log_immutable() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'audit_log es de solo inserción';
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER audit_log_append_only
        BEFORE UPDATE OR DELETE ON audit_log
        FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

      CREATE TABLE security_findings (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        kind        text NOT NULL CHECK (kind IN ('sandbox_escape_attempt','forbidden_dependency','secret_in_source','resource_limit_exceeded','protocol_abuse')),
        bot_id      uuid REFERENCES bots(id) ON DELETE SET NULL,
        version     integer,
        severity    text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
        detail      text NOT NULL,
        detected_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE api_usage (
        id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        actor_key    text NOT NULL,
        route        text NOT NULL,
        window_start timestamptz NOT NULL,
        count        integer NOT NULL DEFAULT 0,
        UNIQUE (actor_key, route, window_start)
      );
    `);
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS api_usage, security_findings, audit_log, jobs CASCADE;
      DROP FUNCTION IF EXISTS audit_log_immutable CASCADE;
    `);
  },
};

// ---------------------------------------------------------------------------
// E9 · T9.1 — Cola de trabajos durable sobre la tabla `jobs` de E7 (cap. 8).
// La tabla es la FUENTE DE VERDAD del trabajo (sobrevive a Redis); el bloqueo
// distribuido se materializa con locked_by/locked_at + FOR UPDATE SKIP LOCKED.
// `dedupe_key` da idempotencia por inserción (mismo trabajo lógico = una fila).
// `needs_review` es el estado terminal del 19.2 tras agotar reintentos de
// infraestructura: revisión manual, nunca reintento infinito.
const m007_e9_queue: Migration = {
  name: "007_e9_queue",
  async up(db) {
    await db.raw(`
      ALTER TABLE jobs
        ADD COLUMN dedupe_key   text UNIQUE,
        ADD COLUMN locked_by    text,
        ADD COLUMN locked_at    timestamptz,
        ADD COLUMN run_after    timestamptz NOT NULL DEFAULT now(),
        ADD COLUMN max_attempts integer NOT NULL DEFAULT 3,
        ADD COLUMN last_error   text,
        ADD COLUMN error_class  text CHECK (error_class IN ('sporting','infrastructure'));
      ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
      ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
        CHECK (status IN ('queued','running','done','failed','needs_review'));
      CREATE INDEX jobs_claim_idx ON jobs (status, run_after, created_at) WHERE status IN ('queued','running');
    `);
  },
  async down(db) {
    await db.raw(`
      DROP INDEX IF EXISTS jobs_claim_idx;
      UPDATE jobs SET status = 'failed' WHERE status = 'needs_review';
      ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
      ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
        CHECK (status IN ('queued','running','done','failed'));
      ALTER TABLE jobs
        DROP COLUMN dedupe_key,
        DROP COLUMN locked_by,
        DROP COLUMN locked_at,
        DROP COLUMN run_after,
        DROP COLUMN max_attempts,
        DROP COLUMN last_error,
        DROP COLUMN error_class;
    `);
  },
};

// E9 · T9.2/T9.3/T9.4 — calendario materializado, temporadas y auditoría.
//  - matches gana slot/pairing (estructura del bracket con fuentes winner/loser),
//    ganador y marca de final (modo visible, 19.1).
//  - tournaments gana temporada (ratings por temporada, T9.3), K de Elo
//    configurable por liga (ADR-E9-002) y campeón.
//  - battles gana game_index (nº de juego dentro de la serie, para el
//    intercambio de lados de T9.4) y spectator_mode ('delayed' por defecto,
//    E8.M anti-coaching; la final se marca 'visible').
//  - rating_events: libro mayor de rating (T9.3): idempotencia por batalla,
//    reversión de batallas anuladas y reconstrucción histórica.
const m008_e9_competition: Migration = {
  name: "008_e9_competition",
  async up(db) {
    await db.raw(`
      ALTER TABLE matches
        ADD COLUMN slot           text,
        ADD COLUMN pairing        jsonb NOT NULL DEFAULT '{}',
        ADD COLUMN winner_bot_id  uuid REFERENCES bots(id) ON DELETE SET NULL,
        ADD COLUMN winner_team_id uuid REFERENCES teams(id) ON DELETE SET NULL,
        ADD COLUMN final          boolean NOT NULL DEFAULT false;
      CREATE UNIQUE INDEX matches_tournament_slot_idx ON matches (tournament_id, slot);

      ALTER TABLE tournaments
        ADD COLUMN season_id       text NOT NULL DEFAULT 'season-1',
        ADD COLUMN elo_k           double precision NOT NULL DEFAULT 24 CHECK (elo_k > 0),
        ADD COLUMN champion_bot_id uuid REFERENCES bots(id) ON DELETE SET NULL;

      ALTER TABLE battles
        ADD COLUMN game_index     integer NOT NULL DEFAULT 1 CHECK (game_index >= 1),
        ADD COLUMN spectator_mode text NOT NULL DEFAULT 'delayed' CHECK (spectator_mode IN ('delayed','visible'));

      CREATE TABLE rating_events (
        id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        battle_id     uuid NOT NULL REFERENCES battles(id) ON DELETE CASCADE,
        bot_id        uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        bot_version   integer NOT NULL,
        season_id     text NOT NULL,
        mode          text NOT NULL,
        k             double precision NOT NULL,
        rating_before double precision NOT NULL,
        delta         double precision NOT NULL,
        rating_after  double precision NOT NULL,
        reverted      boolean NOT NULL DEFAULT false,
        created_at    timestamptz NOT NULL DEFAULT now(),
        -- Idempotencia (T9.3): una batalla solo puntúa UNA vez por bot.
        UNIQUE (battle_id, bot_id)
      );
      CREATE INDEX rating_events_history_idx ON rating_events (bot_id, season_id, mode, created_at);
    `);
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS rating_events CASCADE;
      ALTER TABLE battles DROP COLUMN game_index, DROP COLUMN spectator_mode;
      ALTER TABLE tournaments DROP COLUMN season_id, DROP COLUMN elo_k, DROP COLUMN champion_bot_id;
      DROP INDEX IF EXISTS matches_tournament_slot_idx;
      ALTER TABLE matches DROP COLUMN slot, DROP COLUMN pairing, DROP COLUMN winner_bot_id, DROP COLUMN winner_team_id, DROP COLUMN final;
    `);
  },
};

// R2.4 (ERR-SEC-08/11) · Familias de refresh tokens y vida máxima absoluta.
//  - sessions.absolute_expires_at: tope ABSOLUTO de la sesión; la rotación del
//    refresh puede renovar expires_at pero NUNCA más allá de este límite.
//  - session_refresh_tokens: historial de TODOS los hashes emitidos para una
//    sesión (= familia). Presentar un hash ya rotado (rotated_at NOT NULL) es
//    señal inequívoca de robo → se revoca la familia entera y se audita.
//    token_hash es UNIQUE global: un hash pertenece a una única familia.
const m009_r24_refresh_families: Migration = {
  name: "009_r24_refresh_families",
  async up(db) {
    await db.raw(`
      ALTER TABLE sessions ADD COLUMN absolute_expires_at timestamptz;

      CREATE TABLE session_refresh_tokens (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        token_hash text NOT NULL UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now(),
        rotated_at timestamptz
      );
      CREATE INDEX session_refresh_tokens_session_idx ON session_refresh_tokens (session_id);
    `);
    // Sesiones vivas previas a la migración: se les materializa su token vigente
    // como cabeza de familia, con el tope absoluto contado desde su creación.
    await db.raw(`
      INSERT INTO session_refresh_tokens (session_id, token_hash, created_at)
        SELECT id, refresh_token_hash, created_at FROM sessions WHERE revoked_at IS NULL
        ON CONFLICT (token_hash) DO NOTHING;
      UPDATE sessions SET absolute_expires_at = created_at + interval '30 days'
        WHERE absolute_expires_at IS NULL;
    `);
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS session_refresh_tokens CASCADE;
      ALTER TABLE sessions DROP COLUMN absolute_expires_at;
    `);
  },
};

// R2.5 (ERR-SEC-12/14/15) — estado de rate-limit/bloqueo en almacén COMPARTIDO
// (tabla api_usage, sobrevive a reinicios del proceso) y bytes del artefacto
// firmado para poder verificar la firma ANTES de cada lanzamiento.
const m010_r25_shared_limits: Migration = {
  name: "010_r25_shared_limits",
  async up(db) {
    await db.raw(`
      -- Expiración de ventanas (limpieza barata por índice) y estado de bloqueo
      -- (fuerza bruta de login) persistente entre reinicios (ERR-SEC-14).
      ALTER TABLE api_usage
        ADD COLUMN expires_at    timestamptz,
        ADD COLUMN blocked_until timestamptz;
      CREATE INDEX api_usage_expiry_idx ON api_usage (expires_at);

      -- Bytes canónicos del artefacto firmado (ERR-SEC-15): sin ellos no hay
      -- nada que verificar contra la firma antes de lanzar. MVP: bytea en BD
      -- (límite 200 MB por config del pipeline); un almacén de objetos externo
      -- puede sustituirlo más adelante vía storage_ref.
      ALTER TABLE artifacts ADD COLUMN bytes bytea;
    `);
  },
  async down(db) {
    await db.raw(`
      ALTER TABLE artifacts DROP COLUMN bytes;
      DROP INDEX IF EXISTS api_usage_expiry_idx;
      ALTER TABLE api_usage DROP COLUMN expires_at, DROP COLUMN blocked_until;
    `);
  },
};

// B10 (issue #9) — CPU REAL consumida por el contenedor de cada bot durante una
// batalla. Va en `participants` (ya está claveada por battle_id+bot_id, que es
// exactamente la granularidad de la medida) y NO en el replay: el replay es
// determinista y reproducible, y meterle un tiempo de reloj lo haría irrepetible.
// NULL = no medida (batalla sin contenedores, o medición no disponible); nunca
// se rellena con una estimación. La lee runStatsJob (replay-service/src/stats.ts)
// para poblar `battle_stats.stats.cpuMs`, que hasta ahora era null por diseño.
const m011_battle_cpu_ms: Migration = {
  name: "011_battle_cpu_ms",
  async up(db) {
    await db.raw(`
      ALTER TABLE participants
        ADD COLUMN cpu_ms double precision
        CHECK (cpu_ms IS NULL OR (cpu_ms >= 0 AND cpu_ms < 'Infinity'::float8));
    `);
  },
  // ATENCIÓN: destructivo para los datos de cpu_ms. DROP COLUMN borra las
  // medidas ya guardadas; un down→up posterior deja la columna presente pero
  // vacía (no hay forma de recuperar los valores previos al down).
  async down(db) {
    await db.raw(`
      ALTER TABLE participants DROP COLUMN cpu_ms;
    `);
  },
};

// DEV-A (cierre funcional 2026-10) · A9 — versionado REAL de bots sobre el
// modelo de BD existente (VERSIONING_BACKEND = EXISTING_DB_MODEL, sin Git).
//
// Qué faltaba en 003_bots y aquí se completa:
//  - INMUTABILIDAD en BD, no sólo por convención de la API: una versión con
//    state ≠ draft no puede cambiar source/source_filename/runtime/
//    loadout_revision; la identidad (bot_id, version, parent_version,
//    created_at) no cambia nunca; artifact_hash/validated_build_id sólo se
//    fijan en el paso validating → validated (completeBuild) y code_public es
//    irreversible (D9). Una versión no-draft no se puede borrar.
//  - build y artefacto LIGADOS a su versión: `validated_build_id` dice qué
//    build produjo el artefacto de la versión; `artifacts.build_id` es UNIQUE.
//    Antes la única unión versión→artefacto era el hash (`artifacts.hash`), y
//    dos versiones con el mismo código compartían hash sin saber cuál era cuál.
//  - `parent_version`: «nueva versión desde X» (clonado) deja rastro.
//  - `source_sha256`: huella del código almacenado, calculada por la BD.
const m012_bot_versioning: Migration = {
  name: "012_bot_versioning",
  async up(db) {
    await db.raw(`
      ALTER TABLE bot_versions
        ADD COLUMN source_sha256      text,
        ADD COLUMN parent_version     integer,
        ADD COLUMN validated_build_id uuid REFERENCES builds(id) ON DELETE RESTRICT;
      ALTER TABLE bot_versions
        ADD CONSTRAINT bot_versions_parent_fk
          FOREIGN KEY (bot_id, parent_version) REFERENCES bot_versions(bot_id, version) ON DELETE RESTRICT,
        ADD CONSTRAINT bot_versions_parent_before CHECK (parent_version IS NULL OR parent_version < version);

      UPDATE bot_versions SET source_sha256 = encode(sha256(source), 'hex') WHERE source IS NOT NULL;
      -- Backfill: el build 'passed' más reciente de la versión cuyo hash coincide.
      UPDATE bot_versions v SET validated_build_id = b.id
        FROM (
          SELECT DISTINCT ON (bot_id, version) id, bot_id, version, artifact_hash
          FROM builds WHERE status = 'passed'
          ORDER BY bot_id, version, created_at DESC, id DESC
        ) b
        WHERE v.bot_id = b.bot_id AND v.version = b.version
          AND v.artifact_hash IS NOT DISTINCT FROM b.artifact_hash
          AND v.artifact_hash IS NOT NULL;

      ALTER TABLE artifacts ADD CONSTRAINT artifacts_build_unique UNIQUE (build_id);
      CREATE INDEX IF NOT EXISTS builds_version_idx ON builds (bot_id, version, created_at DESC);

      CREATE FUNCTION s9_bot_version_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF OLD.state <> 'draft' THEN
            RAISE EXCEPTION 'bot_version_immutable: la versión % del bot % está en % y no se puede borrar',
              OLD.version, OLD.bot_id, OLD.state USING ERRCODE = 'integrity_constraint_violation';
          END IF;
          RETURN OLD;
        END IF;

        IF TG_OP = 'INSERT' THEN
          NEW.source_sha256 := CASE WHEN NEW.source IS NULL THEN NULL ELSE encode(sha256(NEW.source), 'hex') END;
          RETURN NEW;
        END IF;

        -- UPDATE
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.bot_id IS DISTINCT FROM OLD.bot_id
           OR NEW.version IS DISTINCT FROM OLD.version OR NEW.parent_version IS DISTINCT FROM OLD.parent_version
           OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
          RAISE EXCEPTION 'bot_version_immutable: la identidad de la versión % del bot % no se puede cambiar',
            OLD.version, OLD.bot_id USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        IF OLD.state <> 'draft' AND (
             NEW.source IS DISTINCT FROM OLD.source OR NEW.source_filename IS DISTINCT FROM OLD.source_filename
             OR NEW.runtime IS DISTINCT FROM OLD.runtime OR NEW.loadout_revision IS DISTINCT FROM OLD.loadout_revision) THEN
          RAISE EXCEPTION 'bot_version_immutable: la versión % del bot % está en % y su código/runtime/loadout no se puede cambiar (crea una versión nueva)',
            OLD.version, OLD.bot_id, OLD.state USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        IF OLD.state <> 'validating' AND (
             NEW.artifact_hash IS DISTINCT FROM OLD.artifact_hash
             OR NEW.validated_build_id IS DISTINCT FROM OLD.validated_build_id) THEN
          RAISE EXCEPTION 'bot_version_immutable: el artefacto de la versión % del bot % sólo se fija al validar',
            OLD.version, OLD.bot_id USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        IF OLD.code_public AND NOT NEW.code_public THEN
          RAISE EXCEPTION 'bot_version_immutable: code_public es irreversible (D9)'
            USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        NEW.source_sha256 := CASE WHEN NEW.source IS NULL THEN NULL ELSE encode(sha256(NEW.source), 'hex') END;
        RETURN NEW;
      END
      $fn$;

      CREATE TRIGGER bot_versions_guard
        BEFORE INSERT OR UPDATE OR DELETE ON bot_versions
        FOR EACH ROW EXECUTE FUNCTION s9_bot_version_guard();
    `);
  },
  async down(db) {
    await db.raw(`
      DROP TRIGGER IF EXISTS bot_versions_guard ON bot_versions;
      DROP FUNCTION IF EXISTS s9_bot_version_guard();
      DROP INDEX IF EXISTS builds_version_idx;
      ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_build_unique;
      ALTER TABLE bot_versions
        DROP CONSTRAINT IF EXISTS bot_versions_parent_before,
        DROP CONSTRAINT IF EXISTS bot_versions_parent_fk,
        DROP COLUMN IF EXISTS validated_build_id,
        DROP COLUMN IF EXISTS parent_version,
        DROP COLUMN IF EXISTS source_sha256;
    `);
  },
};

// DEV-B (cierre funcional) — RESERVA ATÓMICA y LEASE de la ejecución de una
// batalla. El tournament-worker es la ÚNICA autoridad de ejecución: reclama la
// batalla con `UPDATE … WHERE status='scheduled' RETURNING` y escribe aquí quién
// la ejecuta (`claimed_by`) y hasta cuándo vale su reserva (`lease_expires_at`,
// renovada mientras corre). Sólo el titular vigente puede finalizarla
// (`UPDATE … WHERE status='running' AND claimed_by=:yo`): una batalla se
// ejecuta y se cierra EXACTAMENTE una vez aunque haya trabajos duplicados,
// reintentos, dos workers o un worker que muere a mitad (su lease caduca y otro
// la recupera). `run_attempts` cuenta las reservas (diagnóstico).
const m013_battle_claim: Migration = {
  name: "013_battle_claim",
  async up(db) {
    await db.raw(`
      ALTER TABLE battles
        ADD COLUMN claimed_by       text,
        ADD COLUMN lease_expires_at timestamptz,
        ADD COLUMN run_attempts     integer NOT NULL DEFAULT 0 CHECK (run_attempts >= 0);
      CREATE INDEX battles_running_lease_idx ON battles (lease_expires_at) WHERE status = 'running';
    `);
  },
  async down(db) {
    await db.raw(`
      DROP INDEX IF EXISTS battles_running_lease_idx;
      ALTER TABLE battles DROP COLUMN claimed_by, DROP COLUMN lease_expires_at, DROP COLUMN run_attempts;
    `);
  },
};

// UX-06 · Diagnóstico por bot de cada batalla (arranque, transporte, contenedor),
// forma `bot-diagnostics/v1` (apps/tournament-worker/src/bot-diagnostics.ts). Va en
// `participants`, como cpu_ms: la escribe quien ejecutó la batalla en la MISMA
// transacción que el resultado, y runStatsJob (delete+insert de battle_stats) no
// la puede borrar al reprocesar. NULL = batalla anterior o sin medida.
const m014_battle_diagnostics: Migration = {
  name: "014_battle_diagnostics",
  async up(db) {
    await db.raw(`ALTER TABLE participants ADD COLUMN diagnostics jsonb`);
  },
  // Destructivo para los diagnósticos (no para el resultado): DROP COLUMN.
  async down(db) {
    await db.raw(`ALTER TABLE participants DROP COLUMN diagnostics`);
  },
};

// EQ4 (UX) · «Retirar» un bot es ORGANIZATIVO: lo saca de la lista principal de
// «Mis bots» sin borrar versiones, batallas ni replays, y sin cambiar qué
// versiones pueden jugar (eso lo sigue decidiendo el estado de cada versión).
// Aditiva y reversible desde la API (PATCH /bots/{id} { retired }).
// NOTA DE INTEGRACIÓN: el PR #201 (reglas), que entró después, renumeró la suya a
// 016_battle_rules (lo exige migrations-order.test.ts).
const m015_bot_retired: Migration = {
  name: "015_bot_retired",
  async up(db) {
    await db.raw(`ALTER TABLE bots ADD COLUMN retired_at timestamptz`);
  },
  // Sólo pierde la marca de «retirado» (organizativa), nada más.
  async down(db) {
    await db.raw(`ALTER TABLE bots DROP COLUMN retired_at`);
  },
};

// R-RULES (ADR-021/022) · COPIA INMUTABLE de las reglas con que se juega cada batalla y
// cada torneo (`BattleRulesSnapshot` de packages/game-rules/battle-rules.ts):
// preset/personalizado/clásico, parámetros, topes de composición, catálogo, ruleset
// COMPLETO del motor y versión del motor. La escribe POST /battles (o POST /tournaments)
// al crear; el scheduler copia la del torneo en cada batalla; el worker juega esa copia.
// NULL = batalla o torneo anterior: sigue la resolución en ejecución de siempre.
//
// SÓLO añade dos columnas nullable: no toca ninguna fila existente (ni batallas, ni
// replays, ni torneos) y NO las rellena: una batalla histórica no se reescribe como si
// hubiera usado reglas nuevas. Probado en `migration-016.test.ts` (upgrade con datos,
// rollback, backup/restore con pg_dump/psql de datos de prueba).
const m016_battle_rules: Migration = {
  name: "016_battle_rules",
  async up(db) {
    await db.raw(`ALTER TABLE battles ADD COLUMN rules jsonb`);
    await db.raw(`ALTER TABLE tournaments ADD COLUMN rules jsonb`);
  },
  // Destructivo SÓLO para las copias de reglas (no para resultados, replays ni torneos).
  // Antes de usarlo en un entorno con batallas pendientes: docs/operations/upgrades.md.
  async down(db) {
    await db.raw(`ALTER TABLE tournaments DROP COLUMN rules`);
    await db.raw(`ALTER TABLE battles DROP COLUMN rules`);
  },
};

// EQ5b · Administración → Streaming (encargo «Administración de Streaming desde la
// web», §19). Lo NO sensible en la BD:
//  - streaming_settings: UNA fila (id = 1) con la configuración vigente y `version`
//    para concurrencia optimista;
//  - streaming_credentials: METADATOS de la clave de emisión por plataforma y el
//    SOBRE sellado con la clave PÚBLICA (RSA-OAEP-256, packages/stream-secrets).
//    Nada en claro: ni la API ni un volcado de la BD pueden abrirlo (la privada
//    sólo la tiene el streamer). `last4` es lo único legible (para «****ABCD»);
//  - streaming_sessions: historial de emisiones; el índice único parcial impide
//    DOS sesiones activas a la vez a nivel de BD.
// La auditoría va a `audit_log` (sólo inserción), con acciones `streaming.*`.
// Aditiva: no toca ninguna tabla existente. Probado en `migration-017.test.ts`
// (upgrade con datos, rollback y backup/restore).
const m017_streaming_admin: Migration = {
  name: "017_streaming_admin",
  async up(db) {
    await db.raw(`
      CREATE TABLE streaming_settings (
        id                 smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        enabled            boolean NOT NULL DEFAULT false,
        mode               text NOT NULL DEFAULT 'record' CHECK (mode IN ('rtmps','record')),
        platform           text NOT NULL DEFAULT 'youtube' CHECK (platform ~ '^[a-z0-9_-]{1,32}$'),
        ingest_url         text CHECK (ingest_url IS NULL OR (ingest_url LIKE 'rtmps://%' AND length(ingest_url) <= 512)),
        encoder            text NOT NULL DEFAULT 'x264' CHECK (encoder IN ('x264','nvenc')),
        preset             text NOT NULL DEFAULT '1080p' CHECK (preset IN ('1080p','720p')),
        fps                smallint NOT NULL DEFAULT 30 CHECK (fps IN (30,60)),
        video_bitrate_kbps integer NOT NULL DEFAULT 4500 CHECK (video_bitrate_kbps BETWEEN 1000 AND 12000),
        branding           jsonb NOT NULL DEFAULT '{}',
        retention          jsonb NOT NULL DEFAULT '{"enabled":false,"maxAgeDays":14,"maxTotalBytes":null}',
        version            integer NOT NULL DEFAULT 1,
        updated_at         timestamptz NOT NULL DEFAULT now(),
        updated_by         uuid REFERENCES users(id) ON DELETE SET NULL
      );
      INSERT INTO streaming_settings (id) VALUES (1);

      CREATE TABLE streaming_credentials (
        platform   text PRIMARY KEY CHECK (platform ~ '^[a-z0-9_-]{1,32}$'),
        sealed     jsonb NOT NULL,
        key_id     text NOT NULL CHECK (key_id ~ '^[0-9a-f]{16}$'),
        last4      text NOT NULL CHECK (length(last4) <= 4),
        updated_at timestamptz NOT NULL DEFAULT now(),
        updated_by uuid REFERENCES users(id) ON DELETE SET NULL
      );

      CREATE TABLE streaming_sessions (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        state       text NOT NULL CHECK (state IN ('active','stopped','failed')),
        mode        text NOT NULL CHECK (mode IN ('rtmps','record')),
        target_kind text CHECK (target_kind IN ('battle','tournament')),
        target_id   uuid,
        config      jsonb NOT NULL,
        started_by  uuid REFERENCES users(id) ON DELETE SET NULL,
        started_at  timestamptz NOT NULL DEFAULT now(),
        stopped_by  uuid REFERENCES users(id) ON DELETE SET NULL,
        stopped_at  timestamptz,
        stop_reason text,
        CHECK ((target_kind IS NULL) = (target_id IS NULL))
      );
      CREATE UNIQUE INDEX streaming_sessions_one_active ON streaming_sessions ((true)) WHERE state = 'active';
      CREATE INDEX streaming_sessions_started ON streaming_sessions (started_at DESC);
    `);
  },
  // Destructivo SÓLO para la configuración de streaming, los sobres sellados y el
  // historial de sesiones; la auditoría (audit_log) se conserva.
  async down(db) {
    await db.raw(`DROP TABLE streaming_sessions; DROP TABLE streaming_credentials; DROP TABLE streaming_settings;`);
  },
};

// EQ2c · STANDINGS_POLICY (#229) · Marca de REVERSIÓN propia de la batalla, independiente del
// Elo: `revertOfficialBattle` (tournament-worker standings.ts) la pone y la respetan la
// clasificación de temporada (`seasonTable`) y el rating (`applyBattleRating`: una batalla
// revertida no puntúa aunque su job llegue después). NULL = no revertida.
// NUMERACIÓN: la 017 es `017_streaming_admin` (PR #227), integrada DESPUÉS que esta; en una BD
// que ya tenga la 018, `migrate` aplica la 017 pendiente (ver docs/operations/upgrades.md).
// SÓLO añade una columna nullable: no toca ninguna fila existente. Probado en
// `migration-018.test.ts` (upgrade con datos, rollback, backup/restore lógico).
const m018_battle_reverted: Migration = {
  name: "018_battle_reverted",
  async up(db) {
    await db.raw(`ALTER TABLE battles ADD COLUMN reverted_at timestamptz`);
  },
  // Destructivo SÓLO para la marca: tras el rollback, una batalla revertida volvería a
  // contar en la clasificación del código anterior (su Elo sigue devuelto en rating_events).
  // Ver docs/operations/upgrades.md § «Migración 018».
  async down(db) {
    await db.raw(`ALTER TABLE battles DROP COLUMN reverted_at`);
  },
};

// VISIBILIDAD (2026-11) · «participar ≠ hacer público el bot; salir en streaming ≠ hacer público
// el bot; bot público ≠ código público». Dos cambios mínimos:
//  1. `tournaments.broadcast`: el torneo AUTORIZA su retransmisión pública. Pertenece al torneo
//     (nunca al bot), lo fija el organizador AL CREARLO y no cambia después (no hay operación
//     de edición de torneos): quien inscribe un bot sabe ANTES de inscribirse si el torneo se
//     retransmite. Con él, las batallas del torneo se pueden mostrar en público con la
//     PROYECCIÓN DE COMPETICIÓN de sus participantes aunque sus bots sean privados o de equipo
//     (battle-access.ts / replay-access.ts); la ficha y el código siguen protegidos.
//  2. `code_public` deja de ser irreversible (enmienda a D9, decisión de producto del encargo
//     «VISIBILIDAD», §6/§30): el dueño puede volver a ocultar el código de una versión. Sólo se
//     quita esa cláusula del guardián `s9_bot_version_guard`; el resto (identidad, código,
//     runtime, loadout, artefacto, borrado) sigue igual.
// Aditiva para los datos: ninguna fila cambia (todos los torneos existentes quedan sin
// retransmisión: comportamiento idéntico al anterior). Probado en `migration-019.test.ts`.
const BOT_VERSION_GUARD_HEAD = `
      CREATE OR REPLACE FUNCTION s9_bot_version_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF OLD.state <> 'draft' THEN
            RAISE EXCEPTION 'bot_version_immutable: la versión % del bot % está en % y no se puede borrar',
              OLD.version, OLD.bot_id, OLD.state USING ERRCODE = 'integrity_constraint_violation';
          END IF;
          RETURN OLD;
        END IF;

        IF TG_OP = 'INSERT' THEN
          NEW.source_sha256 := CASE WHEN NEW.source IS NULL THEN NULL ELSE encode(sha256(NEW.source), 'hex') END;
          RETURN NEW;
        END IF;

        -- UPDATE
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.bot_id IS DISTINCT FROM OLD.bot_id
           OR NEW.version IS DISTINCT FROM OLD.version OR NEW.parent_version IS DISTINCT FROM OLD.parent_version
           OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
          RAISE EXCEPTION 'bot_version_immutable: la identidad de la versión % del bot % no se puede cambiar',
            OLD.version, OLD.bot_id USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        IF OLD.state <> 'draft' AND (
             NEW.source IS DISTINCT FROM OLD.source OR NEW.source_filename IS DISTINCT FROM OLD.source_filename
             OR NEW.runtime IS DISTINCT FROM OLD.runtime OR NEW.loadout_revision IS DISTINCT FROM OLD.loadout_revision) THEN
          RAISE EXCEPTION 'bot_version_immutable: la versión % del bot % está en % y su código/runtime/loadout no se puede cambiar (crea una versión nueva)',
            OLD.version, OLD.bot_id, OLD.state USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        IF OLD.state <> 'validating' AND (
             NEW.artifact_hash IS DISTINCT FROM OLD.artifact_hash
             OR NEW.validated_build_id IS DISTINCT FROM OLD.validated_build_id) THEN
          RAISE EXCEPTION 'bot_version_immutable: el artefacto de la versión % del bot % sólo se fija al validar',
            OLD.version, OLD.bot_id USING ERRCODE = 'integrity_constraint_violation';
        END IF;`;
const BOT_VERSION_GUARD_D9_IRREVERSIBLE = `
        IF OLD.code_public AND NOT NEW.code_public THEN
          RAISE EXCEPTION 'bot_version_immutable: code_public es irreversible (D9)'
            USING ERRCODE = 'integrity_constraint_violation';
        END IF;`;
const BOT_VERSION_GUARD_TAIL = `
        NEW.source_sha256 := CASE WHEN NEW.source IS NULL THEN NULL ELSE encode(sha256(NEW.source), 'hex') END;
        RETURN NEW;
      END
      $fn$;`;

const m019_visibility_broadcast: Migration = {
  name: "019_visibility_broadcast",
  async up(db) {
    await db.raw(`ALTER TABLE tournaments ADD COLUMN broadcast boolean NOT NULL DEFAULT false`);
    await db.raw(BOT_VERSION_GUARD_HEAD + BOT_VERSION_GUARD_TAIL);
  },
  // Vuelta atrás: el guardián recupera la irreversibilidad de D9 (las versiones cuyo código se
  // ocultó siguen ocultas: no se toca ninguna fila) y se pierde SÓLO la marca de retransmisión de
  // los torneos (sus batallas con bots no públicos vuelven a ser privadas). Ver
  // docs/operations/upgrades.md § «Migración 019».
  async down(db) {
    await db.raw(BOT_VERSION_GUARD_HEAD + BOT_VERSION_GUARD_D9_IRREVERSIBLE + BOT_VERSION_GUARD_TAIL);
    await db.raw(`ALTER TABLE tournaments DROP COLUMN broadcast`);
  },
};

// STREAMING-UX (§16-§28) · Ingestas principal y de RESPALDO por plataforma, editables
// desde la web, y el segundo sobre sellado de la clave, atado a la ingesta de respaldo.
//  - `streaming_ingests`: una fila por plataforma, con la clave primaria en
//    `platform` y no en una fila única fija. Así un PR posterior puede añadir
//    perfiles de canal por usuario sin rehacer la tabla (§31). Sin fila, la API
//    usa las ingestas por defecto del catálogo (YouTube: a.rtmps / b.rtmps
//    ?backup=1). La URL se guarda TAL CUAL se configuró (§21), nunca con la clave.
//  - `streaming_credentials.sealed_backup`: la MISMA clave sellada otra vez, atada a
//    (plataforma, ingesta de respaldo). Cada sobre sigue atado a UN destino, así que
//    la garantía de EQ5c no cambia: la clave sólo puede ir a la principal o a la de
//    respaldo configuradas al sellar, nunca a otra.
// Aditiva e independiente (no toca filas existentes): entra en NAMED_ROLLBACK_ALLOWED.
// Probada en `migration-020.test.ts` (upgrade con datos, rollback por nombre, backup/restore).
const m020_streaming_ingests: Migration = {
  name: "020_streaming_ingests",
  async up(db) {
    await db.raw(`
      CREATE TABLE streaming_ingests (
        platform           text PRIMARY KEY CHECK (platform ~ '^[a-z0-9_-]{1,32}$'),
        primary_ingest_url text NOT NULL CHECK (primary_ingest_url LIKE 'rtmps://%' AND length(primary_ingest_url) <= 512),
        backup_ingest_url  text CHECK (backup_ingest_url IS NULL OR (backup_ingest_url LIKE 'rtmps://%' AND length(backup_ingest_url) <= 512)),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        updated_by         uuid REFERENCES users(id) ON DELETE SET NULL
      );
      ALTER TABLE streaming_credentials ADD COLUMN sealed_backup jsonb;
    `);
  },
  // Vuelta atrás: se pierden SÓLO las ingestas editadas (se vuelve a la ingesta fija del
  // catálogo) y el sobre de respaldo; la clave principal sellada sigue valiendo.
  async down(db) {
    await db.raw(`ALTER TABLE streaming_credentials DROP COLUMN sealed_backup; DROP TABLE streaming_ingests;`);
  },
};

// MG · 021_runtime_settings: ajustes de RUNTIME de la aplicación (acceso público /
// broadcast), sin secretos. UNA fila (id = 1). La migración NO la crea: la crea la
// primera API que arranca (RuntimeSettingsStore.refresh con bootstrap) con los valores
// de SU entorno (S9_PUBLIC_SPECTATE_ENABLED / S9_PUBLIC_REPLAYS_ENABLED), para que un
// despliegue no cambie el comportamiento aunque la migración se ejecute en un proceso
// sin esas variables. Aditiva e independiente: entra en NAMED_ROLLBACK_ALLOWED.
// Probada en `migration-021.test.ts`.
const m021_runtime_settings: Migration = {
  name: "021_runtime_settings",
  async up(db) {
    await db.raw(`
      CREATE TABLE app_runtime_settings (
        id                      smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        public_spectate_enabled boolean NOT NULL,
        public_replays_enabled  boolean NOT NULL,
        updated_at              timestamptz NOT NULL DEFAULT now(),
        updated_by              uuid REFERENCES users(id) ON DELETE SET NULL
      );
    `);
  },
  // Vuelta atrás: se pierde lo guardado y se vuelve a leer el entorno.
  async down(db) {
    await db.raw(`DROP TABLE app_runtime_settings;`);
  },
};

// #287 · Inscripción de EQUIPOS completos en torneos `teams`. Hasta ahora el equipo de una
// inscripción se deducía EN VIVO de `bots.team_id`, así que al cerrar no se podía comprobar
// que cada bot siguiera en el equipo con el que se inscribió (un intercambio de bots entre
// dos equipos inscritos conservaba los tamaños y pasaba), y un cambio de equipo tras el
// cierre movía el bot de bando en el calendario y la clasificación.
//
// SÓLO añade una columna nullable: NO rellena las filas existentes (NULL = inscripción
// anterior, que sigue usando `bots.team_id` como siempre vía COALESCE). FK por defecto
// (NO ACTION): un equipo con inscripciones no se borra (23503, que `deleteTeam` ya traduce
// a `team_in_use`; con RESTRICT PostgreSQL daría 23001 y saldría como 500).
//
// Ronda 2 (#287 H5) · `team_entry_consents`: AUTORIZACIÓN explícita del DUEÑO de un bot para
// que su equipo lo inscriba en un torneo concreto con una versión concreta. Un equipo de
// varios dueños sólo entra (atómicamente) cuando cada bot ajeno al solicitante tiene la suya;
// los bots del propio solicitante la reciben implícita al inscribir. Una fila por (torneo,
// bot); la versión forma parte de la autorización (otra versión = otra autorización). Al
// cerrar, una inscripción de equipo sin su autorización vigente no compite. Tabla NUEVA: no
// toca filas existentes. Aditiva e independiente: entra en NAMED_ROLLBACK_ALLOWED.
// Probada en `migration-022.test.ts`.
const m022_entries_team: Migration = {
  name: "022_entries_team",
  async up(db) {
    await db.raw(`
      ALTER TABLE entries ADD COLUMN team_id uuid REFERENCES teams(id);
      CREATE INDEX entries_tournament_team_idx ON entries (tournament_id, team_id) WHERE team_id IS NOT NULL;
      CREATE TABLE team_entry_consents (
        tournament_id uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        bot_id        uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        team_id       uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        version       integer NOT NULL,
        owner_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tournament_id, bot_id),
        FOREIGN KEY (bot_id, version) REFERENCES bot_versions(bot_id, version) ON DELETE CASCADE
      );
    `);
  },
  // Vuelta atrás: se pierde a qué equipo se inscribió cada entrada (vuelve a deducirse de
  // bots.team_id) y las autorizaciones de los dueños.
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS team_entry_consents;
      DROP INDEX IF EXISTS entries_tournament_team_idx;
      ALTER TABLE entries DROP COLUMN team_id;
    `);
  },
};

// ADM-1 · 023_system_settings_operations: base de la administración web.
//  - `system_settings`: ajustes funcionales persistidos (clave → valor jsonb validado por el
//    REGISTRO en código; `version` para concurrencia optimista). Sin secretos. No se siembra:
//    sin fila vale el entorno o el valor por defecto del registro.
//  - `admin_operations`: cola de órdenes administrativas. `kind` es una lista CERRADA (CHECK) y
//    `params` sólo admite identificadores/enteros validados por el esquema de cada tipo (la
//    API valida y el ejecutor vuelve a validar); NO hay rutas ni comandos. La API sólo inserta
//    y confirma; la ejecuta el servicio que ya posee el privilegio, con su propio rol de BD
//    (SELECT + UPDATE de status/result/lease…), por un `lease` con caducidad.
//    Estados: awaiting_confirmation → pending → running → done|failed; expired|cancelled.
//    El índice único parcial impone UNA orden activa por `kind` (anti-abuso).
// Los tipos reales (ADM-4/6/7) AMPLÍAN el CHECK de `kind` en su propia migración.
// Aditiva e independiente: entra en NAMED_ROLLBACK_ALLOWED. Probada en `migration-023.test.ts`.
const m023_system_settings_operations: Migration = {
  name: "023_system_settings_operations",
  async up(db) {
    await db.raw(`
      CREATE TABLE system_settings (
        key        text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$'),
        value      jsonb NOT NULL,
        version    integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        updated_at timestamptz NOT NULL DEFAULT now(),
        updated_by uuid REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE TABLE admin_operations (
        id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        kind                text NOT NULL CHECK (kind IN ('system.noop')),
        params              jsonb NOT NULL DEFAULT '{}'::jsonb,
        status              text NOT NULL CHECK (status IN
                              ('awaiting_confirmation','pending','running','done','failed','expired','cancelled')),
        requested_by        uuid REFERENCES users(id) ON DELETE SET NULL,
        confirmed_by        uuid REFERENCES users(id) ON DELETE SET NULL,
        impact              jsonb NOT NULL DEFAULT '{}'::jsonb,
        confirm_phrase      text,
        confirm_token_hash  text,
        confirm_expires_at  timestamptz,
        requires_second_admin boolean NOT NULL DEFAULT false,
        result              jsonb,
        lease_owner         text,
        lease_expires_at    timestamptz,
        attempts            integer NOT NULL DEFAULT 0,
        created_at          timestamptz NOT NULL DEFAULT now(),
        confirmed_at        timestamptz,
        started_at          timestamptz,
        finished_at         timestamptz,
        CHECK (status <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL))
      );
      CREATE UNIQUE INDEX admin_operations_one_active_per_kind
        ON admin_operations (kind) WHERE status IN ('awaiting_confirmation','pending','running');
      CREATE INDEX admin_operations_claim_idx ON admin_operations (status, kind, created_at);

      -- MÁQUINA DE ESTADOS EN LA BD (vale para CUALQUIER rol, también un ejecutor con UPDATE de columnas):
      --  * kind, params y los datos de la solicitud son inmutables (sólo pueden pasar a NULL por ON DELETE SET NULL);
      --  * transiciones legales: awaiting_confirmation → pending|expired|cancelled; pending → running|cancelled;
      --    running → done|failed|pending (reaper); los estados finales no se tocan;
      --  * awaiting_confirmation → pending sólo con confirmación: confirmed_by y confirmed_at informados EN ESA
      --    MISMA actualización (columnas que el rol ejecutor no puede escribir) y, con segundo admin, distinto del
      --    solicitante. Así un ejecutor no puede saltarse token, frase, reautenticación ni segundo admin.
      CREATE FUNCTION admin_operations_guard() RETURNS trigger LANGUAGE plpgsql AS $guard$
      BEGIN
        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.kind IS DISTINCT FROM OLD.kind
           OR NEW.params IS DISTINCT FROM OLD.params
           OR NEW.impact IS DISTINCT FROM OLD.impact
           OR NEW.confirm_phrase IS DISTINCT FROM OLD.confirm_phrase
           OR NEW.requires_second_admin IS DISTINCT FROM OLD.requires_second_admin
           OR NEW.created_at IS DISTINCT FROM OLD.created_at
           OR (NEW.requested_by IS DISTINCT FROM OLD.requested_by AND NEW.requested_by IS NOT NULL)
           OR (OLD.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by AND NEW.confirmed_by IS NOT NULL)
        THEN
          RAISE EXCEPTION 'admin_operations: kind, params y datos de la solicitud son inmutables' USING ERRCODE = '23514';
        END IF;

        IF NEW.status = OLD.status THEN
          IF OLD.status IN ('done','failed','expired','cancelled') THEN
            -- Única modificación admitida en un estado final: ON DELETE SET NULL de requested_by/confirmed_by
            -- (borrar o anonimizar un usuario). Cualquier otra columna debe quedar igual.
            IF (NEW.requested_by IS NOT DISTINCT FROM OLD.requested_by AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by)
               OR NOT (NEW.confirmed_by IS NULL OR NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by)
               OR NOT (NEW.requested_by IS NULL OR NEW.requested_by IS NOT DISTINCT FROM OLD.requested_by)
               OR (NEW.result, NEW.lease_owner, NEW.lease_expires_at, NEW.attempts, NEW.started_at, NEW.finished_at,
                   NEW.confirm_token_hash, NEW.confirm_expires_at, NEW.confirmed_at)
                  IS DISTINCT FROM
                  (OLD.result, OLD.lease_owner, OLD.lease_expires_at, OLD.attempts, OLD.started_at, OLD.finished_at,
                   OLD.confirm_token_hash, OLD.confirm_expires_at, OLD.confirmed_at)
            THEN
              RAISE EXCEPTION 'admin_operations: una orden en estado final (%) no se modifica', OLD.status USING ERRCODE = '23514';
            END IF;
          END IF;
          RETURN NEW;
        END IF;

        IF NOT (
             (OLD.status = 'awaiting_confirmation' AND NEW.status IN ('pending','expired','cancelled'))
          OR (OLD.status = 'pending' AND NEW.status IN ('running','cancelled'))
          OR (OLD.status = 'running' AND NEW.status IN ('done','failed','pending'))
        ) THEN
          RAISE EXCEPTION 'admin_operations: transición de estado no permitida (% -> %)', OLD.status, NEW.status USING ERRCODE = '23514';
        END IF;

        IF OLD.status = 'awaiting_confirmation' AND NEW.status = 'pending' THEN
          IF OLD.confirmed_by IS NOT NULL OR NEW.confirmed_by IS NULL OR NEW.confirmed_at IS NULL THEN
            RAISE EXCEPTION 'admin_operations: awaiting_confirmation -> pending exige la confirmación de un admin' USING ERRCODE = '23514';
          END IF;
          IF OLD.requires_second_admin AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.requested_by THEN
            RAISE EXCEPTION 'admin_operations: la acción irreversible exige un segundo admin distinto del solicitante' USING ERRCODE = '23514';
          END IF;
        END IF;
        RETURN NEW;
      END
      $guard$;
      CREATE TRIGGER admin_operations_guard BEFORE UPDATE ON admin_operations
        FOR EACH ROW EXECUTE FUNCTION admin_operations_guard();

      -- Una orden NACE como la crea la API: en awaiting_confirmation, o en pending sin segundo admin (acciones sin
      -- impacto), y sin campos de confirmación, lease, resultado ni intentos prerrellenados.
      CREATE FUNCTION admin_operations_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $ig$
      BEGIN
        IF NEW.status NOT IN ('awaiting_confirmation','pending') THEN
          RAISE EXCEPTION 'admin_operations: una orden sólo puede crearse en awaiting_confirmation o pending (%)', NEW.status USING ERRCODE = '23514';
        END IF;
        IF NEW.status = 'pending' AND NEW.requires_second_admin THEN
          RAISE EXCEPTION 'admin_operations: una orden con segundo admin nace en awaiting_confirmation' USING ERRCODE = '23514';
        END IF;
        IF NEW.confirmed_by IS NOT NULL OR NEW.confirmed_at IS NOT NULL OR NEW.result IS NOT NULL
           OR NEW.lease_owner IS NOT NULL OR NEW.lease_expires_at IS NOT NULL
           OR NEW.started_at IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.attempts <> 0 THEN
          RAISE EXCEPTION 'admin_operations: una orden nueva no puede traer confirmación, lease, resultado ni intentos' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END
      $ig$;
      CREATE TRIGGER admin_operations_insert_guard BEFORE INSERT ON admin_operations
        FOR EACH ROW EXECUTE FUNCTION admin_operations_insert_guard();
    `);
  },
  // Vuelta atrás: se pierden los ajustes guardados (vuelve el entorno/defecto) y el historial de órdenes
  // (su rastro de auditoría queda en audit_log).
  async down(db) {
    await db.raw(
      `DROP TABLE admin_operations; DROP FUNCTION admin_operations_guard(); DROP FUNCTION admin_operations_insert_guard(); DROP TABLE system_settings;`,
    );
  },
};

// V1 REPLAYS · PR-3 · `replay_artifacts`: un replay S9R/1 publicado por batalla (receta `.s9r` y
// vista `.s9v`), con el intento y el titular que lo grabaron, sha256 y bytes de cada fichero, la
// cadena de integridad, `truncated` y el estado del ciclo de vida (lo gobiernan el janitor y el
// borrado de PR-6/PR-7; aquí sólo nace `published`). `battles.replay_ref` apunta a la receta y
// `replay_hash` = `recipe_sha256`.
//
// NUMERACIÓN: va después de `023_system_settings_operations` (ADM-1, #334, integrada antes).
// Tabla NUEVA e independiente (sólo FK a battles y users): entra en NAMED_ROLLBACK_ALLOWED.
// Probada en `migration-024.test.ts`.
const m024_replay_artifacts: Migration = {
  name: "024_replay_artifacts",
  async up(db) {
    await db.raw(`
      CREATE TABLE replay_artifacts (
        battle_id        uuid PRIMARY KEY REFERENCES battles(id) ON DELETE CASCADE,
        state            text NOT NULL DEFAULT 'published' CHECK (state IN ('published', 'trashed', 'purged')),
        class            text NOT NULL CHECK (class IN ('official', 'tournament', 'practice')),
        protected        boolean NOT NULL DEFAULT false,
        protected_by     uuid REFERENCES users(id) ON DELETE SET NULL,
        protected_at     timestamptz,
        protected_reason text,
        attempt          integer NOT NULL CHECK (attempt >= 0),
        owner            text NOT NULL,
        recipe_path      text NOT NULL,
        recipe_sha256    text NOT NULL CHECK (recipe_sha256 ~ '^[0-9a-f]{64}$'),
        recipe_bytes     bigint NOT NULL CHECK (recipe_bytes > 0),
        view_path        text,
        view_sha256      text CHECK (view_sha256 IS NULL OR view_sha256 ~ '^[0-9a-f]{64}$'),
        view_bytes       bigint CHECK (view_bytes IS NULL OR view_bytes > 0),
        chain_hash       text NOT NULL,
        view_chain_hash  text,
        ticks            integer NOT NULL CHECK (ticks >= 0),
        truncated        boolean NOT NULL DEFAULT false,
        stats_state      text NOT NULL DEFAULT 'pending' CHECK (stats_state IN ('pending', 'ready', 'not_applicable')),
        created_at       timestamptz NOT NULL DEFAULT now(),
        view_dropped_at  timestamptz,
        trashed_at       timestamptz,
        trashed_by       uuid REFERENCES users(id) ON DELETE SET NULL,
        trash_reason     text,
        purged_at        timestamptz,
        CHECK ((view_path IS NULL) = (view_sha256 IS NULL) AND (view_path IS NULL) = (view_bytes IS NULL))
      );
      CREATE INDEX replay_artifacts_state_created_idx ON replay_artifacts (state, created_at);
      CREATE INDEX replay_artifacts_class_state_created_idx ON replay_artifacts (class, state, created_at);
    `);
  },
  // Vuelta atrás: se pierde el inventario de artefactos (los ficheros y battles.replay_ref quedan).
  async down(db) {
    await db.raw(`DROP TABLE IF EXISTS replay_artifacts;`);
  },
};

// V1 ADM-3 · 025_user_status_recovery: usuarios operables desde la web y recuperación por token.
// MODELO DE UN ADMINISTRADOR: ninguna operación exige un segundo admin; no hay órdenes de aprobación ni linaje.
//  - `users.status` ('active' | 'blocked') con `blocked_at`/`blocked_by`: bloquear impide entrar (login y refresh)
//    y sus sesiones se cierran en la misma transacción. Sin borrado: la cuenta y su historia se conservan.
//  - `password_resets` gana `created_at` y `created_by` (el admin que lo emitió), con hash único y un índice de los
//    abiertos por usuario. Sigue guardando SÓLO el hash.
//  - ADM-1 (023) ya no admite el segundo admin: se REEMPLAZAN (`CREATE OR REPLACE`) las dos funciones de guarda de la 023
//    sin la regla «una irreversible la confirma otro admin» (la 023 no se edita) y se ELIMINA la columna
//    `admin_operations.requires_second_admin`. Se eligió eliminarla y no dejarla siempre a false con un CHECK porque, sin
//    la regla en los triggers, la columna sería un campo muerto que invita a reintroducirla; la máquina de estados de
//    la 023 (inmutabilidad, transiciones, insert-guard) queda intacta salvo esa regla. Las irreversibles se confirman con
//    reautenticación + frase + token de un solo uso + auditoría, por el MISMO admin; la BD acepta que quien la pidió la
//    confirme. La vuelta atrás restaura la columna y las funciones originales de la 023.
// La vuelta atrás restaura la columna y las guardas de la 023, quita las columnas y el estado (los bloqueos se pierden: las cuentas vuelven a estar
// activas). Probada en `migration-025.test.ts` (no entra en NAMED_ROLLBACK_ALLOWED: se revierte en orden).
const m025_user_status_recovery: Migration = {
  name: "025_user_status_recovery",
  async up(db) {
    await db.raw(`
      ALTER TABLE users
        ADD COLUMN status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
        ADD COLUMN blocked_at timestamptz,
        ADD COLUMN blocked_by uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD CONSTRAINT users_blocked_consistent CHECK ((status = 'blocked') = (blocked_at IS NOT NULL));
      ALTER TABLE password_resets
        ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
        ADD COLUMN created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN reset_two_factor boolean NOT NULL DEFAULT false;
      CREATE UNIQUE INDEX password_resets_token_hash_uq ON password_resets (token_hash);
      CREATE INDEX password_resets_user_open_idx ON password_resets (user_id) WHERE used_at IS NULL;

      -- ADM-1 sin segundo admin: guardas de la 023 SIN la regla del segundo admin (mismo resto de la máquina de estados).
      CREATE OR REPLACE FUNCTION admin_operations_guard() RETURNS trigger LANGUAGE plpgsql AS $guard$
      BEGIN
        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.kind IS DISTINCT FROM OLD.kind
           OR NEW.params IS DISTINCT FROM OLD.params
           OR NEW.impact IS DISTINCT FROM OLD.impact
           OR NEW.confirm_phrase IS DISTINCT FROM OLD.confirm_phrase
           OR NEW.created_at IS DISTINCT FROM OLD.created_at
           OR (NEW.requested_by IS DISTINCT FROM OLD.requested_by AND NEW.requested_by IS NOT NULL)
           OR (OLD.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by AND NEW.confirmed_by IS NOT NULL)
        THEN
          RAISE EXCEPTION 'admin_operations: kind, params y datos de la solicitud son inmutables' USING ERRCODE = '23514';
        END IF;

        IF NEW.status = OLD.status THEN
          IF OLD.status IN ('done','failed','expired','cancelled') THEN
            IF (NEW.requested_by IS NOT DISTINCT FROM OLD.requested_by AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by)
               OR NOT (NEW.confirmed_by IS NULL OR NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by)
               OR NOT (NEW.requested_by IS NULL OR NEW.requested_by IS NOT DISTINCT FROM OLD.requested_by)
               OR (NEW.result, NEW.lease_owner, NEW.lease_expires_at, NEW.attempts, NEW.started_at, NEW.finished_at,
                   NEW.confirm_token_hash, NEW.confirm_expires_at, NEW.confirmed_at)
                  IS DISTINCT FROM
                  (OLD.result, OLD.lease_owner, OLD.lease_expires_at, OLD.attempts, OLD.started_at, OLD.finished_at,
                   OLD.confirm_token_hash, OLD.confirm_expires_at, OLD.confirmed_at)
            THEN
              RAISE EXCEPTION 'admin_operations: una orden en estado final (%) no se modifica', OLD.status USING ERRCODE = '23514';
            END IF;
          END IF;
          RETURN NEW;
        END IF;

        IF NOT (
             (OLD.status = 'awaiting_confirmation' AND NEW.status IN ('pending','expired','cancelled'))
          OR (OLD.status = 'pending' AND NEW.status IN ('running','cancelled'))
          OR (OLD.status = 'running' AND NEW.status IN ('done','failed','pending'))
        ) THEN
          RAISE EXCEPTION 'admin_operations: transición de estado no permitida (% -> %)', OLD.status, NEW.status USING ERRCODE = '23514';
        END IF;

        IF OLD.status = 'awaiting_confirmation' AND NEW.status = 'pending' THEN
          IF OLD.confirmed_by IS NOT NULL OR NEW.confirmed_by IS NULL OR NEW.confirmed_at IS NULL THEN
            RAISE EXCEPTION 'admin_operations: awaiting_confirmation -> pending exige la confirmación de un admin' USING ERRCODE = '23514';
          END IF;
          -- (modelo de un administrador: confirma el mismo admin que la pidió)
        END IF;
        RETURN NEW;
      END
      $guard$;
      CREATE OR REPLACE FUNCTION admin_operations_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $ig$
      BEGIN
        IF NEW.status NOT IN ('awaiting_confirmation','pending') THEN
          RAISE EXCEPTION 'admin_operations: una orden sólo puede crearse en awaiting_confirmation o pending (%)', NEW.status USING ERRCODE = '23514';
        END IF;
        IF NEW.confirmed_by IS NOT NULL OR NEW.confirmed_at IS NOT NULL OR NEW.result IS NOT NULL
           OR NEW.lease_owner IS NOT NULL OR NEW.lease_expires_at IS NOT NULL
           OR NEW.started_at IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.attempts <> 0 THEN
          RAISE EXCEPTION 'admin_operations: una orden nueva no puede traer confirmación, lease, resultado ni intentos' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END
      $ig$;
      ALTER TABLE admin_operations DROP COLUMN requires_second_admin;
    `);
  },
  async down(db) {
    // AVISO: bajar la 025 DESBLOQUEA todas las cuentas bloqueadas (se pierde `users.status`). Queda constancia en la
    // auditoría antes de borrar las columnas; el runbook de rollback debe volver a bloquearlas si hace falta.
    await db.raw(`
      INSERT INTO audit_log (action, target, detail)
        SELECT 'migration.025.down', 'users',
               jsonb_build_object('blockedAccountsUnblocked', count(*), 'note', 'la vuelta atrás desbloquea las cuentas')
          FROM users WHERE status = 'blocked';
      ALTER TABLE admin_operations ADD COLUMN requires_second_admin boolean NOT NULL DEFAULT false;
      CREATE OR REPLACE FUNCTION admin_operations_guard() RETURNS trigger LANGUAGE plpgsql AS $guard$
      BEGIN
        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.kind IS DISTINCT FROM OLD.kind
           OR NEW.params IS DISTINCT FROM OLD.params
           OR NEW.impact IS DISTINCT FROM OLD.impact
           OR NEW.confirm_phrase IS DISTINCT FROM OLD.confirm_phrase
           OR NEW.requires_second_admin IS DISTINCT FROM OLD.requires_second_admin
           OR NEW.created_at IS DISTINCT FROM OLD.created_at
           OR (NEW.requested_by IS DISTINCT FROM OLD.requested_by AND NEW.requested_by IS NOT NULL)
           OR (OLD.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by AND NEW.confirmed_by IS NOT NULL)
        THEN
          RAISE EXCEPTION 'admin_operations: kind, params y datos de la solicitud son inmutables' USING ERRCODE = '23514';
        END IF;

        IF NEW.status = OLD.status THEN
          IF OLD.status IN ('done','failed','expired','cancelled') THEN
            -- Única modificación admitida en un estado final: ON DELETE SET NULL de requested_by/confirmed_by
            -- (borrar o anonimizar un usuario). Cualquier otra columna debe quedar igual.
            IF (NEW.requested_by IS NOT DISTINCT FROM OLD.requested_by AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by)
               OR NOT (NEW.confirmed_by IS NULL OR NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by)
               OR NOT (NEW.requested_by IS NULL OR NEW.requested_by IS NOT DISTINCT FROM OLD.requested_by)
               OR (NEW.result, NEW.lease_owner, NEW.lease_expires_at, NEW.attempts, NEW.started_at, NEW.finished_at,
                   NEW.confirm_token_hash, NEW.confirm_expires_at, NEW.confirmed_at)
                  IS DISTINCT FROM
                  (OLD.result, OLD.lease_owner, OLD.lease_expires_at, OLD.attempts, OLD.started_at, OLD.finished_at,
                   OLD.confirm_token_hash, OLD.confirm_expires_at, OLD.confirmed_at)
            THEN
              RAISE EXCEPTION 'admin_operations: una orden en estado final (%) no se modifica', OLD.status USING ERRCODE = '23514';
            END IF;
          END IF;
          RETURN NEW;
        END IF;

        IF NOT (
             (OLD.status = 'awaiting_confirmation' AND NEW.status IN ('pending','expired','cancelled'))
          OR (OLD.status = 'pending' AND NEW.status IN ('running','cancelled'))
          OR (OLD.status = 'running' AND NEW.status IN ('done','failed','pending'))
        ) THEN
          RAISE EXCEPTION 'admin_operations: transición de estado no permitida (% -> %)', OLD.status, NEW.status USING ERRCODE = '23514';
        END IF;

        IF OLD.status = 'awaiting_confirmation' AND NEW.status = 'pending' THEN
          IF OLD.confirmed_by IS NOT NULL OR NEW.confirmed_by IS NULL OR NEW.confirmed_at IS NULL THEN
            RAISE EXCEPTION 'admin_operations: awaiting_confirmation -> pending exige la confirmación de un admin' USING ERRCODE = '23514';
          END IF;
          IF OLD.requires_second_admin AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.requested_by THEN
            RAISE EXCEPTION 'admin_operations: la acción irreversible exige un segundo admin distinto del solicitante' USING ERRCODE = '23514';
          END IF;
        END IF;
        RETURN NEW;
      END
      $guard$;
      CREATE OR REPLACE FUNCTION admin_operations_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $ig$
      BEGIN
        IF NEW.status NOT IN ('awaiting_confirmation','pending') THEN
          RAISE EXCEPTION 'admin_operations: una orden sólo puede crearse en awaiting_confirmation o pending (%)', NEW.status USING ERRCODE = '23514';
        END IF;
        IF NEW.status = 'pending' AND NEW.requires_second_admin THEN
          RAISE EXCEPTION 'admin_operations: una orden con segundo admin nace en awaiting_confirmation' USING ERRCODE = '23514';
        END IF;
        IF NEW.confirmed_by IS NOT NULL OR NEW.confirmed_at IS NOT NULL OR NEW.result IS NOT NULL
           OR NEW.lease_owner IS NOT NULL OR NEW.lease_expires_at IS NOT NULL
           OR NEW.started_at IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.attempts <> 0 THEN
          RAISE EXCEPTION 'admin_operations: una orden nueva no puede traer confirmación, lease, resultado ni intentos' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END
      $ig$;
      DROP INDEX password_resets_user_open_idx;
      DROP INDEX password_resets_token_hash_uq;
      ALTER TABLE password_resets DROP COLUMN reset_two_factor, DROP COLUMN created_by, DROP COLUMN created_at;
      ALTER TABLE users DROP CONSTRAINT users_blocked_consistent;
      ALTER TABLE users DROP COLUMN blocked_by, DROP COLUMN blocked_at, DROP COLUMN status;
    `);
  },
};

// V1 · TORNEOS POR INVITACIÓN (D-OP-43). Modalidad de inscripción del torneo y enlace de invitación.
//  - `tournaments.enrollment`: 'open' (cualquiera inscribe desde la ficha; TODO torneo existente) o
//    'invitation' (sólo con un enlace de invitación válido). NO decide la visibilidad: todo torneo
//    publicado se lista igual (docs/technical/tournament-invitations.md).
//  - `tournament_invitations`: SÓLO el sha256 (hex) del token, nunca el token. A lo sumo UNA
//    invitación activa (`revoked_at IS NULL`) por torneo: generar otra revoca la anterior.
// NUMERACIÓN: va detrás de `025_user_status_recovery` (ADM-3). Columna y tabla PROPIAS, sin dependencias
// posteriores: entra en NAMED_ROLLBACK_ALLOWED. Probada en `migration-026.test.ts`.
const m026_tournament_invitations: Migration = {
  name: "026_tournament_invitations",
  async up(db) {
    await db.raw(`
      ALTER TABLE tournaments
        ADD COLUMN enrollment text NOT NULL DEFAULT 'open' CHECK (enrollment IN ('open', 'invitation'));
      CREATE TABLE tournament_invitations (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tournament_id uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        token_sha256  text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
        created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        revoked_at    timestamptz,
        revoked_by    uuid REFERENCES users(id) ON DELETE SET NULL,
        CHECK (revoked_at IS NULL OR revoked_at >= created_at)
      );
      CREATE UNIQUE INDEX tournament_invitations_one_active
        ON tournament_invitations (tournament_id) WHERE revoked_at IS NULL;
    `);
  },
  // Vuelta atrás: se pierden las invitaciones y la modalidad (todo torneo vuelve a ser abierto).
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS tournament_invitations;
      ALTER TABLE tournaments DROP COLUMN IF EXISTS enrollment;
    `);
  },
};

// V1 ADM-SETUP (D-OP-44) · Primer arranque desde el navegador y kit de recuperación del admin.
//
//  * `install_state`: fila ÚNICA (id = true) que dice si la instalación ya tiene su primer
//    administrador. El asistente web (`POST /setup/admin`) sólo está abierto con
//    `setup_completed_at IS NULL`, 0 admins y el secreto `setup_token` presente; al completarse
//    (por la web o por `cli.ts create-admin`) queda cerrado PARA SIEMPRE, aunque luego se
//    borren todos los admins: el cierre lo marca esta fila, no el recuento.
//    - El trigger impide reabrir (`setup_completed_at` y `via` son inmutables una vez fijados;
//      `setup_completed_by` sólo puede pasar a NULL por el ON DELETE SET NULL).
//    - Sin fila el asistente está CERRADO (fallo cerrado); además la fila no se puede borrar ni
//      truncar, y no se admite insertar una fila abierta si ya hay algún admin (REV352-05).
//    - BACKFILL: si al migrar ya hay algún admin, la fila nace completada con `via='migration'`:
//      una instalación existente nunca abre el asistente.
//  * `admin_recovery_kits`: un kit de recuperación ACTIVO por cuenta (hash Argon2id, nunca el
//    valor). Un solo uso: canjearlo lo borra y regenerarlo lo sustituye.
//
// NUMERACIÓN: va detrás de la 025 (#347, ADM-3) y la 026 (#350, torneos por invitación); la 028 queda
// reservada. Tablas NUEVAS e independientes (sólo FK a users): entra en NAMED_ROLLBACK_ALLOWED.
// Probada en `migration-027.test.ts`.
const m027_web_setup_recovery_kit: Migration = {
  name: "027_web_setup_recovery_kit",
  async up(db) {
    await db.raw(`
      CREATE TABLE install_state (
        id                 boolean PRIMARY KEY DEFAULT true CHECK (id),
        setup_completed_at timestamptz,
        setup_completed_by uuid REFERENCES users(id) ON DELETE SET NULL,
        via                text CHECK (via IN ('web', 'cli', 'migration')),
        CHECK ((setup_completed_at IS NULL) = (via IS NULL))
      );

      CREATE FUNCTION install_state_guard() RETURNS trigger LANGUAGE plpgsql AS $guard$
      BEGIN
        IF OLD.setup_completed_at IS NOT NULL AND (
             NEW.setup_completed_at IS DISTINCT FROM OLD.setup_completed_at
             OR NEW.via IS DISTINCT FROM OLD.via
             OR (NEW.setup_completed_by IS DISTINCT FROM OLD.setup_completed_by AND NEW.setup_completed_by IS NOT NULL))
        THEN
          RAISE EXCEPTION 'install_state: la instalación ya está completada y no se reabre' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END
      $guard$;
      CREATE TRIGGER install_state_guard BEFORE UPDATE ON install_state
        FOR EACH ROW EXECUTE FUNCTION install_state_guard();

      INSERT INTO install_state (id, setup_completed_at, via)
        SELECT true,
               CASE WHEN EXISTS (SELECT 1 FROM user_roles WHERE role = 'admin') THEN now() END,
               CASE WHEN EXISTS (SELECT 1 FROM user_roles WHERE role = 'admin') THEN 'migration' END;

      -- REV352-05 · tampoco se reabre con DELETE/TRUNCATE + INSERT: la fila no se borra nunca, y una fila
      -- ABIERTA no se puede insertar si ya hay algún admin. (Un DROP de la tabla, es decir revertir la 027
      -- por consola, sigue siendo la vía de último recurso documentada en break-glass.md.)
      CREATE FUNCTION install_state_no_reopen() RETURNS trigger LANGUAGE plpgsql AS $noreopen$
      BEGIN
        IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
          RAISE EXCEPTION 'install_state: la fila de instalación no se borra' USING ERRCODE = '23514';
        END IF;
        IF NEW.setup_completed_at IS NULL AND EXISTS (SELECT 1 FROM user_roles WHERE role = 'admin') THEN
          RAISE EXCEPTION 'install_state: la instalación ya está completada y no se reabre' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END
      $noreopen$;
      CREATE TRIGGER install_state_no_delete BEFORE DELETE ON install_state
        FOR EACH ROW EXECUTE FUNCTION install_state_no_reopen();
      CREATE TRIGGER install_state_no_truncate BEFORE TRUNCATE ON install_state
        FOR EACH STATEMENT EXECUTE FUNCTION install_state_no_reopen();
      CREATE TRIGGER install_state_insert_guard BEFORE INSERT ON install_state
        FOR EACH ROW EXECUTE FUNCTION install_state_no_reopen();

      CREATE TABLE admin_recovery_kits (
        user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        kit_hash   text NOT NULL CHECK (kit_hash LIKE '$argon2id$%'),
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);
  },
  // Vuelta atrás: se pierde el estado del primer arranque y los kits (las cuentas no se tocan).
  // Tras un down + up, el backfill vuelve a marcar completada cualquier instalación con admin.
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS admin_recovery_kits;
      DROP TABLE IF EXISTS install_state;
      DROP FUNCTION IF EXISTS install_state_guard();
      DROP FUNCTION IF EXISTS install_state_no_reopen();
    `);
  },
};

// V1 REPLAYS · PR-6 · 028_replay_janitor: estado del janitor del replay-service y planes de limpieza manual.
//  - `replay_janitor_state`: UNA fila por proceso janitor (`owner`), con la última pasada, la próxima programada,
//    su resultado (contadores, sin rutas absolutas) y un latido. La API la lee para «estado del janitor».
//  - `replay_cleanup_plans`: la simulación (dry-run) de una limpieza manual: la LISTA EXACTA de battle_id
//    candidatos, su sha256, la política con la que se calculó (y su hash) y la caducidad (10 min). El
//    `confirmToken` (HMAC) firma plan, hash de la lista, política, admin y caducidad; la ejecución consume el plan
//    UNA sola vez (`consumed_at`) y revalida cada elemento. No guarda rutas ni secretos.
//  - `replay_artifacts.trash_moved_at` (R355-05) y backfill de `protected` en los oficiales anteriores (R355-06).
// NUMERACIÓN: va justo detrás de la 027 (#352); la 029 la reserva #354. Tablas NUEVAS e independientes (sólo FK a
// users) y una columna propia nullable en replay_artifacts: entra en NAMED_ROLLBACK_ALLOWED.
// Probada en `migration-028.test.ts`.
const m028_replay_janitor: Migration = {
  name: "028_replay_janitor",
  async up(db) {
    await db.raw(`
      CREATE TABLE replay_janitor_state (
        owner             text PRIMARY KEY CHECK (length(owner) BETWEEN 1 AND 200),
        enabled           boolean NOT NULL DEFAULT false,
        interval_minutes  integer,
        last_started_at   timestamptz,
        last_finished_at  timestamptz,
        next_run_at       timestamptz,
        last_outcome      text CHECK (last_outcome IS NULL OR last_outcome IN
                            ('ok', 'blocked', 'locked', 'settings_unreadable', 'error')),
        last_result       jsonb NOT NULL DEFAULT '{}'::jsonb,
        heartbeat_at      timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE replay_cleanup_plans (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at     timestamptz NOT NULL DEFAULT now(),
        expires_at     timestamptz NOT NULL,
        policy         jsonb NOT NULL,
        policy_hash    text NOT NULL CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
        uses_overrides boolean NOT NULL DEFAULT false,
        battle_ids     jsonb NOT NULL CHECK (jsonb_typeof(battle_ids) = 'array'),
        ids_sha256     text NOT NULL CHECK (ids_sha256 ~ '^[0-9a-f]{64}$'),
        total          integer NOT NULL CHECK (total >= 0),
        bytes          bigint NOT NULL CHECK (bytes >= 0),
        blocked        boolean NOT NULL DEFAULT false,
        consumed_at    timestamptz,
        consumed_by    uuid REFERENCES users(id) ON DELETE SET NULL,
        result         jsonb,
        CHECK (expires_at > created_at),
        CHECK ((consumed_at IS NULL) = (result IS NULL))
      );
      CREATE INDEX replay_cleanup_plans_created_idx ON replay_cleanup_plans (created_at);

      -- R355-05 · el plazo de la papelera cuenta desde el movimiento FÍSICO a .trash/ (lo fija el janitor), no desde
      -- el trashed_at lógico: al encender el janitor nada se purga en la misma pasada en que entra en la papelera.
      ALTER TABLE replay_artifacts ADD COLUMN trash_moved_at timestamptz;

      -- R355-06 · los oficiales nacen protegidos desde PR-6; las filas oficiales publicadas ANTES (PR-3) se protegen
      -- aquí, por clase o por la batalla (la clase más protectora gana, como en el janitor y el backup).
      UPDATE replay_artifacts ra
         SET protected = true, protected_at = COALESCE(ra.protected_at, now()),
             protected_reason = COALESCE(ra.protected_reason, 'official')
        FROM battles b
       WHERE b.id = ra.battle_id AND ra.protected = false AND (ra.class = 'official' OR b.official);
    `);
  },
  // Vuelta atrás: se pierden el estado del janitor, los planes (su rastro queda en audit_log) y `trash_moved_at`.
  // La protección de los oficiales (backfill) NO se deshace: desproteger es una decisión explícita (D-7).
  async down(db) {
    await db.raw(
      `DROP TABLE IF EXISTS replay_cleanup_plans; DROP TABLE IF EXISTS replay_janitor_state; ALTER TABLE replay_artifacts DROP COLUMN IF EXISTS trash_moved_at;`,
    );
  },
};

// V1 ADM-4 · Batallas y cola desde la web (UN admin, sin consola ni SQL).
//  - `battles.failure_kind` admite `cancelled`: batalla CANCELADA por un administrador (o un trabajo `needs_review`
//    descartado). Es TERMINAL (`status = 'failed'`), sin resultado deportivo, sin Elo ni standings; la política de
//    #299/#328 (results.ts) la trata como cualquier `failed` definitiva. Distinguirla de `infrastructure` evita
//    presentar una decisión humana como un fallo técnico.
//  - Índice `jobs (status, created_at DESC)` para la vista de la cola (`needs_review`, `failed`…), que antes sólo
//    tenía índice parcial para `queued`/`running`.
// NUMERACIÓN: va justo detrás de `028_replay_janitor` (#355), sin huecos.
// Vuelta atrás: las batallas `cancelled` pasan a `infrastructure` (siguen `failed`: ningún resultado aparece) y se
// restaura el CHECK original. Independiente de las demás (sólo su CHECK y su índice): entra en NAMED_ROLLBACK_ALLOWED.
// Probada en `migration-029.test.ts`.
const m029_battle_admin_cancel: Migration = {
  name: "029_battle_admin_cancel",
  async up(db) {
    await db.raw(`
      ALTER TABLE battles DROP CONSTRAINT battles_failure_kind_check;
      ALTER TABLE battles ADD CONSTRAINT battles_failure_kind_check
        CHECK (failure_kind IN ('none','bot_timeout','bot_crash','infrastructure','cancelled'));
      CREATE INDEX jobs_status_created_idx ON jobs (status, created_at DESC);
    `);
  },
  async down(db) {
    await db.raw(`
      DROP INDEX IF EXISTS jobs_status_created_idx;
      UPDATE battles SET failure_kind = 'infrastructure' WHERE failure_kind = 'cancelled';
      ALTER TABLE battles DROP CONSTRAINT battles_failure_kind_check;
      ALTER TABLE battles ADD CONSTRAINT battles_failure_kind_check
        CHECK (failure_kind IN ('none','bot_timeout','bot_crash','infrastructure'));
    `);
  },
};

// V1 REPLAYS · PR-7 · 030_replay_admin_actions: restaurar y purgar desde la web (D-OP-31, D-OP-44).
//  - `restore_requested_at/_by`: un admin pidió RESTAURAR un replay de la papelera cuyos ficheros ya están en
//    `.trash/` (la API no toca ficheros, supuesto S-1): el janitor los devuelve a la raíz y lo publica de nuevo. Si los
//    ficheros siguen en la raíz (papelera sólo lógica), la API lo restaura en el acto y no usa estas columnas.
//  - `purge_requested_at/_by`: un admin pidió PURGAR (irreversible, con reautenticación y frase) un replay de la
//    papelera sin esperar a `retention.trash_days`; lo ejecuta el janitor encendido en su siguiente pasada.
//  Ambas sólo en `trashed` y nunca a la vez (CHECK). Sin rutas ni secretos.
// NUMERACIÓN: va justo detrás de la 029 (#354); la 031 y la 032 las reservan otros carriles. Columnas propias y
// nullable de replay_artifacts, sin dependencias posteriores: entra en NAMED_ROLLBACK_ALLOWED.
// Probada en `migration-030.test.ts`.
const m030_replay_admin_actions: Migration = {
  name: "030_replay_admin_actions",
  async up(db) {
    await db.raw(`
      ALTER TABLE replay_artifacts
        ADD COLUMN restore_requested_at timestamptz,
        ADD COLUMN restore_requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN purge_requested_at   timestamptz,
        ADD COLUMN purge_requested_by   uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD CONSTRAINT replay_artifacts_requests_trashed_chk
          CHECK ((restore_requested_at IS NULL AND purge_requested_at IS NULL) OR state = 'trashed'),
        ADD CONSTRAINT replay_artifacts_requests_exclusive_chk
          CHECK (restore_requested_at IS NULL OR purge_requested_at IS NULL);
      CREATE INDEX replay_artifacts_requests_idx ON replay_artifacts (state)
        WHERE restore_requested_at IS NOT NULL OR purge_requested_at IS NOT NULL;
    `);
  },
  // Vuelta atrás: se pierden las peticiones pendientes (su rastro queda en audit_log); los replays siguen en la
  // papelera y el plazo normal (`trash_days`) los purga o un admin los restaura con la versión anterior.
  async down(db) {
    await db.raw(`
      DROP INDEX IF EXISTS replay_artifacts_requests_idx;
      ALTER TABLE replay_artifacts
        DROP CONSTRAINT IF EXISTS replay_artifacts_requests_exclusive_chk,
        DROP CONSTRAINT IF EXISTS replay_artifacts_requests_trashed_chk,
        DROP COLUMN IF EXISTS purge_requested_by,
        DROP COLUMN IF EXISTS purge_requested_at,
        DROP COLUMN IF EXISTS restore_requested_by,
        DROP COLUMN IF EXISTS restore_requested_at;
    `);
  },
};

// V1 ADM-6 · Copias de seguridad y restauración desde la web (D-2, D-OP-44: UN admin, sin consola).
//  - `maintenance_state` (UNA fila): modo mantenimiento. Lo pide la API (a mano desde «Backups» o al confirmar una
//    restauración viva) y lo respeta todo el stack: la API rechaza las escrituras (503 `maintenance`), el worker no
//    reclama trabajos ni batallas (en el MISMO UPDATE del claim) y el janitor de replays no hace pasadas.
//    `operation_id` = la restauración que lo activó (sin FK: la restauración reescribe `admin_operations`).
//  - `backup_executor_state` (UNA fila): lo que publica el ejecutor del servicio `backup` (latido, horario, salud del
//    repositorio, última copia y lista de snapshots, SIN secretos ni rutas). La API sólo lo LEE: nunca recibe las
//    credenciales de restic; las órdenes viajan por `admin_operations`.
//  - `admin_operations.kind` admite los tipos del ejecutor de copias: `backup.run`, `backup.verify`,
//    `restore.rehearsal` (ensayo aislado) y `restore.live` (restauración viva).
// NUMERACIÓN: va justo detrás de la 030 (#357, replays PR-7/PR-8), sin huecos. No toca tablas de ninguna migración
// de NAMED_ROLLBACK_ALLOWED (sólo el CHECK de `admin_operations`, de la 023): no necesita NAMED_ROLLBACK_DEPENDENTS.
// Tablas NUEVAS e independientes y el CHECK de `kind`: entra en NAMED_ROLLBACK_ALLOWED. Probada en `migration-031.test.ts`.
export const BACKUP_OPERATION_KINDS = ["backup.run", "backup.verify", "restore.rehearsal", "restore.live"] as const;
const m031_backup_admin: Migration = {
  name: "031_backup_admin",
  async up(db) {
    await db.raw(`
      CREATE TABLE maintenance_state (
        id           boolean PRIMARY KEY DEFAULT true CHECK (id),
        active       boolean NOT NULL DEFAULT false,
        reason       text CHECK (reason IN ('manual','restore')),
        operation_id uuid,
        message      text CHECK (message IS NULL OR length(message) <= 300),
        started_by   uuid REFERENCES users(id) ON DELETE SET NULL,
        started_at   timestamptz,
        updated_at   timestamptz NOT NULL DEFAULT now(),
        CHECK (active = (reason IS NOT NULL)),
        CHECK (active = (started_at IS NOT NULL)),
        CHECK (operation_id IS NULL OR reason = 'restore')
      );
      INSERT INTO maintenance_state (id) VALUES (true);
      CREATE TABLE backup_executor_state (
        id           boolean PRIMARY KEY DEFAULT true CHECK (id),
        executor     text CHECK (executor IS NULL OR length(executor) <= 200),
        heartbeat_at timestamptz,
        schedule     text CHECK (schedule IS NULL OR length(schedule) <= 100),
        retention    text CHECK (retention IS NULL OR length(retention) <= 200),
        repo         jsonb NOT NULL DEFAULT '{}'::jsonb,
        last_run     jsonb NOT NULL DEFAULT '{}'::jsonb,
        snapshots    jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(snapshots) = 'array'),
        snapshots_at timestamptz,
        updated_at   timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO backup_executor_state (id) VALUES (true);
      ALTER TABLE admin_operations DROP CONSTRAINT admin_operations_kind_check;
      ALTER TABLE admin_operations ADD CONSTRAINT admin_operations_kind_check
        CHECK (kind IN ('system.noop','backup.run','backup.verify','restore.rehearsal','restore.live'));
    `);
  },
  // Vuelta atrás: se pierden el estado del ejecutor y el del modo mantenimiento (se SALE de él) y el historial de
  // órdenes de copias en `admin_operations` (su rastro queda en audit_log, que es de sólo inserción).
  async down(db) {
    await db.raw(`
      DELETE FROM admin_operations WHERE kind IN ('backup.run','backup.verify','restore.rehearsal','restore.live');
      ALTER TABLE admin_operations DROP CONSTRAINT admin_operations_kind_check;
      ALTER TABLE admin_operations ADD CONSTRAINT admin_operations_kind_check CHECK (kind IN ('system.noop'));
      DROP TABLE IF EXISTS backup_executor_state;
      DROP TABLE IF EXISTS maintenance_state;
    `);
  },
};

// V1 ADM-8 · Estado del sistema desde la web: LATIDO de los procesos sin HTTP que la API no puede observar.
//  - `service_heartbeats`: una fila por servicio (hoy sólo `tournament-worker`), que el propio servicio refresca cada
//    30 s (el mismo ritmo que su fichero /tmp/heartbeat del healthcheck del Compose). La API la LEE para el panel
//    «Estado del sistema» y su aviso «worker sin latido»; sin ella el latido sólo existía dentro del contenedor y la
//    API no tenía ninguna vía sin privilegios nuevos (socket de Docker, `docker exec`) para verlo.
//  - Sin identidad de máquina: ni hostname ni pid (topología). Sólo el nombre del servicio (cerrado por CHECK), la
//    hora del latido, la de arranque del proceso y el commit de build (ADR-016, ya público en /version).
// NUMERACIÓN: va detrás de la 031 (ADM-6, #359); la 032 es un hueco permanente (#356 no
// la necesitó); esta es la 033.
// LIMITACIÓN (R361 P3): una fila por servicio. Con varias réplicas del worker la fila dice que ALGUNA latió, no que
// todas vivan (V1 ejecuta un único worker). API, worker y esta migración se despliegan juntos.
// Tabla NUEVA e independiente (sin FK): entra en NAMED_ROLLBACK_ALLOWED. Probada en `migration-033.test.ts`.
const m033_service_heartbeats: Migration = {
  name: "033_service_heartbeats",
  async up(db) {
    await db.raw(`
      CREATE TABLE service_heartbeats (
        service     text PRIMARY KEY CHECK (service IN ('tournament-worker')),
        beat_at     timestamptz NOT NULL DEFAULT now(),
        started_at  timestamptz NOT NULL DEFAULT now(),
        build_commit text CHECK (build_commit IS NULL OR build_commit ~ '^[0-9a-zA-Z._-]{1,64}$')
      );
    `);
  },
  // Vuelta atrás: se pierde sólo el último latido (el worker lo vuelve a escribir si la tabla existe).
  async down(db) {
    await db.raw(`DROP TABLE IF EXISTS service_heartbeats;`);
  },
};

// V1 MOD-WEB + sesiones · 034_moderation_content (número RESERVADO por el coordinador: va detrás de la 033 de ADM-8,
// #361; la 032 es un hueco permanente). Sólo columnas NUEVAS y nullable; ninguna fila cambia:
//  - `bot_versions.suspended_from`: estado que tenía la versión al suspenderla. Reactivar la devuelve a ese estado
//    (nunca a uno que no tuvo). Las suspensiones anteriores a la 034 quedan con NULL y se infieren (ver moderation.ts).
//    El guardián `s9_bot_version_guard` NO se reescribe (no protege columnas de moderación): la 019 sigue en
//    NAMED_ROLLBACK_ALLOWED.
//  - `map_versions.retired_at` / `retired_reason`: una versión PUBLICADA retirada no se elige para batallas ni torneos
//    NUEVOS, pero sigue `published` (las batallas ya agendadas, en curso y los replays la resuelven igual). No hay borrado
//    (TD-042): retirar es reversible y no toca nada con batallas asociadas.
//  - `catalog_versions.retired_at`: un catálogo retirado no admite loadouts ni torneos NUEVOS; los loadouts anclados a él
//    siguen evaluándose contra él (inmutable).
// Vuelta atrás: quita las columnas. Las versiones suspendidas siguen `suspended` (pierden sólo el estado previo), los
// mapas y catálogos retirados vuelven a ser seleccionables. Independiente de las demás: entra en NAMED_ROLLBACK_ALLOWED.
// Probada en `migration-034.test.ts`.
const m034_moderation_content: Migration = {
  name: "034_moderation_content",
  async up(db) {
    await db.raw(`
      ALTER TABLE bot_versions ADD COLUMN suspended_from text
        CHECK (suspended_from IS NULL OR suspended_from IN ('draft','validating','rejected','validated','published','frozen'));
      ALTER TABLE map_versions ADD COLUMN retired_at timestamptz, ADD COLUMN retired_reason text;
      ALTER TABLE map_versions ADD CONSTRAINT map_versions_retired_published
        CHECK (retired_at IS NULL OR state = 'published');
      ALTER TABLE catalog_versions ADD COLUMN retired_at timestamptz;
    `);
  },
  async down(db) {
    await db.raw(`
      ALTER TABLE catalog_versions DROP COLUMN IF EXISTS retired_at;
      ALTER TABLE map_versions DROP CONSTRAINT IF EXISTS map_versions_retired_published;
      ALTER TABLE map_versions DROP COLUMN IF EXISTS retired_reason, DROP COLUMN IF EXISTS retired_at;
      ALTER TABLE bot_versions DROP COLUMN IF EXISTS suspended_from;
    `);
  },
};

// V1 ADM-7 · Mantenimiento manual con caducidad y reset previo a V1 desde la web (D-OP-44: UN admin, sin consola).
//  - `maintenance_state.expires_at`: el modo mantenimiento MANUAL que se activa desde la web lleva duración máxima y
//    CADUCA SOLO. La caducidad es efectiva en el acto para todo el stack (el gate de la API, el claim del worker, el
//    janitor y el aviso público leen `active AND (expires_at IS NULL OR expires_at > now())`); la API además
//    materializa la salida (`maintenance.expired` en audit_log). NULL = sin caducidad: la restauración viva (motivo
//    `restore`), el traspaso a manual tras ella y el bloqueo de seguridad de una restauración sin vuelta atrás (ADM-6)
//    no caducan nunca. Sólo el motivo `manual` puede caducar, y nunca antes de empezar.
//  - `admin_operations.kind` admite `maintenance.reset_v1`: el reset competitivo previo a V1 (librería de #295) como
//    operación IRREVERSIBLE del marco ADM-1, con ruta propia (no la crea `POST /admin/operations`).
// NUMERACIÓN: va detrás de la 034 (MOD-WEB, #362); la 032 es un hueco permanente (ADM-2/ADM-4b entró sin migración).
// Amplía `maintenance_state` y reescribe el CHECK de `kind` de la 031: se declara como dependiente de la 031 en
// NAMED_ROLLBACK_DEPENDENTS (la 031 no se revierte por nombre con ésta aplicada) y entra en NAMED_ROLLBACK_ALLOWED
// (columna propia y su CHECK, sin dependencias posteriores).
// Probada en `migration-035.test.ts`.
export const RESET_OPERATION_KIND = "maintenance.reset_v1";
const m035_maintenance_reset: Migration = {
  name: "035_maintenance_reset",
  async up(db) {
    await db.raw(`
      ALTER TABLE maintenance_state ADD COLUMN expires_at timestamptz;
      ALTER TABLE maintenance_state ADD CONSTRAINT maintenance_state_expiry_check
        CHECK (expires_at IS NULL OR (reason = 'manual' AND started_at IS NOT NULL AND expires_at > started_at));
      ALTER TABLE admin_operations DROP CONSTRAINT admin_operations_kind_check;
      ALTER TABLE admin_operations ADD CONSTRAINT admin_operations_kind_check
        CHECK (kind IN ('system.noop','backup.run','backup.verify','restore.rehearsal','restore.live','maintenance.reset_v1'));
    `);
  },
  // Vuelta atrás: se pierde la caducidad (un mantenimiento manual en curso pasa a no caducar) y el historial de órdenes
  // de reset en `admin_operations` (su rastro y la marca del reset quedan en audit_log, que es de sólo inserción).
  async down(db) {
    await db.raw(`
      DELETE FROM admin_operations WHERE kind = 'maintenance.reset_v1';
      ALTER TABLE admin_operations DROP CONSTRAINT admin_operations_kind_check;
      ALTER TABLE admin_operations ADD CONSTRAINT admin_operations_kind_check
        CHECK (kind IN ('system.noop','backup.run','backup.verify','restore.rehearsal','restore.live'));
      ALTER TABLE maintenance_state DROP CONSTRAINT IF EXISTS maintenance_state_expiry_check;
      ALTER TABLE maintenance_state DROP COLUMN IF EXISTS expires_at;
    `);
  },
};

// Lote C · Supervisión de `bot-build-worker`: su latido va a la MISMA tabla que el del worker de torneos (033), cuyo
// CHECK sólo admitía `tournament-worker`. Se AMPLÍA la lista cerrada; no cambia ninguna columna ni ninguna fila.
//  - Compatible hacia atrás: el código anterior sólo lee y escribe la fila `tournament-worker`, así que volver a una
//    versión anterior NO exige deshacer esta migración.
//  - Sin ella, el latido nuevo se rechaza (23514): el worker lo registra una vez y sigue; la web dice «sin señal todavía».
// Probada en `migration-036.test.ts`.
const m036_build_worker_heartbeat: Migration = {
  name: "036_build_worker_heartbeat",
  async up(db) {
    await db.raw(`
      ALTER TABLE service_heartbeats DROP CONSTRAINT service_heartbeats_service_check;
      ALTER TABLE service_heartbeats ADD CONSTRAINT service_heartbeats_service_check
        CHECK (service IN ('tournament-worker', 'bot-build-worker'));
    `);
  },
  // Vuelta atrás (opcional): se pierde sólo el último latido del worker de builds.
  async down(db) {
    await db.raw(`
      DELETE FROM service_heartbeats WHERE service = 'bot-build-worker';
      ALTER TABLE service_heartbeats DROP CONSTRAINT service_heartbeats_service_check;
      ALTER TABLE service_heartbeats ADD CONSTRAINT service_heartbeats_service_check
        CHECK (service IN ('tournament-worker'));
    `);
  },
};

// Lote D (W-13) · Cuentas creadas por un administrador y pendientes de activación, en una tabla APARTE de `users`:
//  - Mientras no se activa, la cuenta no existe en `users`: no puede entrar, ni recuperar contraseña, ni tener roles,
//    bots o equipos, tampoco con el código anterior, que no conoce esta tabla. Volver atrás NO exige deshacerla.
//  - Del enlace sólo se guarda su huella. Sin huella = enlace revocado. Activar BORRA la fila y crea el usuario con el
//    mismo id, en una transacción.
// Probada en `migration-037.test.ts`.
const m037_pending_accounts: Migration = {
  name: "037_pending_accounts",
  async up(db) {
    await db.raw(`
      CREATE TABLE pending_accounts (
        id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email           text NOT NULL UNIQUE CHECK (email = lower(email)),
        display_name    text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 48),
        token_hash      text UNIQUE,
        link_expires_at timestamptz,
        created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT pending_accounts_link_check CHECK ((token_hash IS NULL) = (link_expires_at IS NULL))
      );
    `);
  },
  // Vuelta atrás: se pierden las cuentas SIN activar (hay que volver a crearlas). Las activadas son usuarios normales.
  async down(db) {
    await db.raw(`DROP TABLE IF EXISTS pending_accounts;`);
  },
};

// TD-041 · Invitaciones a un equipo, por correo y sin mirar si tiene cuenta (services/team-invitations.ts, ADR-035).
//  - Una fila = una invitación viva. Aceptar o cancelar la BORRA; caducada, no vale y se borra con la siguiente.
//  - `declined_at` la oculta a la persona invitada, no al capitán: para él sigue pendiente, como si no hubiera cuenta.
//  - No referencia a `users` por el correo a propósito: la cuenta puede no existir todavía.
// Tabla propia: el código anterior no la conoce y volver a él no exige deshacerla. Probada en `migration-038.test.ts`.
const m038_team_invitations: Migration = {
  name: "038_team_invitations",
  async up(db) {
    await db.raw(`
      CREATE TABLE team_invitations (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        team_id     uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        email       text NOT NULL CHECK (email = lower(email)),
        code_hash   text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
        invited_by  uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at  timestamptz NOT NULL DEFAULT now(),
        expires_at  timestamptz NOT NULL,
        declined_at timestamptz,
        UNIQUE (team_id, email)
      );
      CREATE INDEX team_invitations_email_idx ON team_invitations (email);
    `);
  },
  // Vuelta atrás: se pierden las invitaciones sin aceptar. Quien ya aceptó sigue en su equipo.
  async down(db) {
    await db.raw(`DROP TABLE IF EXISTS team_invitations;`);
  },
};

export const MIGRATIONS: Migration[] = [
  m001_identity,
  m002_content,
  m003_bots,
  m004_competition,
  m005_results,
  m006_operations,
  m007_e9_queue,
  m008_e9_competition,
  m009_r24_refresh_families,
  m010_r25_shared_limits,
  m011_battle_cpu_ms,
  m012_bot_versioning,
  m013_battle_claim,
  m014_battle_diagnostics,
  m015_bot_retired,
  m016_battle_rules,
  m017_streaming_admin,
  m018_battle_reverted,
  m019_visibility_broadcast,
  m020_streaming_ingests,
  m021_runtime_settings,
  m022_entries_team,
  m023_system_settings_operations,
  m024_replay_artifacts,
  m025_user_status_recovery,
  m026_tournament_invitations,
  m027_web_setup_recovery_kit,
  m028_replay_janitor,
  m029_battle_admin_cancel,
  m030_replay_admin_actions,
  m031_backup_admin,
  m033_service_heartbeats,
  m034_moderation_content,
  m035_maintenance_reset,
  m036_build_worker_heartbeat,
  m037_pending_accounts,
  m038_team_invitations,
  // v1x:A · temporadas · migración 039
  m039_seasons,
  // v1x:B · reglamento · migración 040
  m040_rule_templates,
  // v1x:C · Elo · migración 041
  m041_scoped_ratings,
  // v1x:D · alineaciones · migración 042
  m042_lineups,
  // v1x:E · mapas y despliegue · migración 043
  m043_deployment,
  // v1x:F · memoria · migración 044
  m044_bot_memory,
  // v1x:A · campeón provisional · migración 045
  m045_champion_review,
  // v2x:H · catálogo de ensayo · migración 046
  m046_trial_catalog,
  // v2x:H · límites de masa y de equipo de un torneo · migración 047
  m047_tournament_limits,
];

class ProgrammaticMigrationSource {
  getMigrations() {
    return Promise.resolve(MIGRATIONS);
  }
  getMigrationName(migration: Migration) {
    return migration.name;
  }
  getMigration(migration: Migration) {
    return Promise.resolve(migration);
  }
}

const config = { migrationSource: new ProgrammaticMigrationSource() };

export async function migrateToLatest(db: Knex): Promise<void> {
  await db.migrate.latest(config);
}

/** Revierte TODAS las migraciones (test up/down del DoD T7.1). */
export async function rollbackAll(db: Knex): Promise<void> {
  await db.migrate.rollback(config, true);
}

/** Revierte SOLO la última migración aplicada (exactamente una migración, no un lote). */
export async function rollbackLast(db: Knex): Promise<void> {
  await db.migrate.down(config);
}

/** v1x:A · se niega si deshacer esa migración destruye algo que al reaplicarla volvería cambiado. */
async function assertNoRollbackLoss(db: Knex, name: string): Promise<void> {
  const loss = await MIGRATIONS.find((m) => m.name === name)?.rollbackLoss?.(db);
  if (loss) throw new Error(`La migración ${name} ya no se puede revertir: ${loss}. Restaura la copia de seguridad`);
}

/** v1x:A · `rollback:1` del operador: `rollbackLast` con la misma negativa que `rollbackNamed`. */
export async function rollbackOne(db: Knex): Promise<void> {
  const applied = new Set((await db("knex_migrations").select("name")).map((r: { name: string }) => r.name));
  const last = MIGRATIONS.filter((m) => applied.has(m.name)).at(-1);
  if (last) await assertNoRollbackLoss(db, last.name);
  await rollbackLast(db);
}

/**
 * EQ5e (revisión ronda 3, R3-F) · Revierte UNA migración concreta por NOMBRE,
 * esté donde esté en la historia: no depende de que sea la última (con la 018
 * de #229 detrás, `rollbackLast` revertiría la 018, no la 017). Falla si esa
 * migración no está aplicada o no existe. Sólo es seguro para migraciones
 * independientes de las posteriores (la 017 sólo crea sus propias tablas).
 */
export async function rollbackNamed(db: Knex, name: string): Promise<void> {
  if (!MIGRATIONS.some((m) => m.name === name)) throw new Error(`Migración desconocida: ${name}`);
  // STREAMER (#241, R4-2) · LISTA CERRADA: sólo las migraciones independientes de
  // las posteriores se pueden revertir por nombre. Sin esto, `rollback:name
  // 001_identity` ejecutaba `DROP … CASCADE` con 17 migraciones encima.
  if (!NAMED_ROLLBACK_ALLOWED.includes(name)) {
    throw new Error(
      `La migración ${name} no se puede revertir por nombre (sólo ${NAMED_ROLLBACK_ALLOWED.join(", ")}); ` +
        "usa rollback:1 en orden o restaura el backup",
    );
  }
  const applied = new Set((await db("knex_migrations").select("name")).map((r: { name: string }) => r.name));
  // Antes que las posteriores: si ya no tiene vuelta, no hay que perder también lo de ellas para enterarse.
  if (applied.has(name)) await assertNoRollbackLoss(db, name);
  // V1 deploy-prep (R-09) · una migración de la lista cerrada NO se revierte por nombre mientras siga aplicada una
  // posterior que modifica sus tablas: su `down` (DROP TABLE) se llevaría lo que añadió la posterior y
  // `knex_migrations` la seguiría dando por aplicada (p. ej. la 024 con la 028, que añade `trash_moved_at` a
  // `replay_artifacts`). Hay que revertir antes la posterior (o ir en orden con rollback:1, o restaurar el backup).
  const dependents = NAMED_ROLLBACK_DEPENDENTS[name] ?? [];
  if (dependents.length > 0) {
    const blocking = dependents.filter((d) => applied.has(d));
    if (blocking.length > 0) {
      throw new Error(
        `La migración ${name} no se puede revertir por nombre mientras esté aplicada ${blocking.join(", ")}, ` +
          `que modifica sus tablas; revierte antes ${[...blocking].reverse().join(", ")} ` +
          "(rollback:name, de la más nueva a la más antigua), usa rollback:1 en orden o restaura el backup",
      );
    }
  }
  await db.migrate.down({ ...config, name });
}

/**
 * STREAMER (#241, R4-2) · Migraciones que `rollbackNamed` admite: cada una sólo
 * crea o quita sus PROPIAS columnas/tablas, sin dependencias de las posteriores
 * (comprobado en migration-016/017/018.test.ts). Una nueva entra aquí sólo con
 * su test de vuelta atrás por nombre.
 *
 * VISIBILIDAD (#244, P2-1) · la 019 entra porque su runbook
 * (docs/operations/upgrades.md) usa `rollback:name 019_visibility_broadcast`
 * (RV-M2 en review-244-migration.test.ts y migration-019.test.ts). Su down quita
 * `tournaments.broadcast` y REESCRIBE la función compartida `s9_bot_version_guard`
 * con la definición de la 012 (D9 irreversible). Por eso **la 019 sale de esta
 * lista si otra migración posterior vuelve a reescribir `s9_bot_version_guard`**:
 * revertirla por nombre pisaría esa versión más nueva del guardián.
 */
export const NAMED_ROLLBACK_ALLOWED: readonly string[] = Object.freeze([
  "016_battle_rules",
  "017_streaming_admin",
  "018_battle_reverted",
  "019_visibility_broadcast",
  "020_streaming_ingests",
  "021_runtime_settings",
  // #287 · columna propia y nullable (entries.team_id), sin dependencias posteriores.
  "022_entries_team",
  // ADM-1 · la 023 SALIÓ de esta lista con la 025 (ADM-3): la 025 REESCRIBE las dos funciones de guarda de
  // `admin_operations` (sin la regla del segundo admin) y ELIMINA su columna `requires_second_admin`; revertir la 023
  // sola dejaría a la 025 sin tabla ni funciones que restaurar, así que ya no es independiente de las posteriores.
  // Se revierte en orden (025 → 023) con `rollback:1`.
  // V1 REPLAYS PR-3 · tabla propia (replay_artifacts), sin dependencias posteriores.
  "024_replay_artifacts",
  // V1 · torneos por invitación: columna y tabla propias, sin dependencias posteriores.
  "026_tournament_invitations",
  // V1 ADM-SETUP · tablas propias (install_state, admin_recovery_kits), sin dependencias posteriores.
  "027_web_setup_recovery_kit",
  // V1 REPLAYS PR-6 · tablas propias (replay_janitor_state, replay_cleanup_plans), sin dependencias posteriores.
  "028_replay_janitor",
  // V1 ADM-4 · sólo su CHECK de `battles.failure_kind` y su índice de `jobs`, sin dependencias posteriores.
  "029_battle_admin_cancel",
  // V1 REPLAYS PR-7 · columnas propias y nullable de replay_artifacts (peticiones de restaurar/purgar).
  "030_replay_admin_actions",
  // V1 ADM-6 · tablas propias (maintenance_state, backup_executor_state) y el CHECK de `admin_operations.kind`. Con la
  // 035 aplicada (que añade `maintenance_state.expires_at` y reescribe ese CHECK) la guarda de NAMED_ROLLBACK_DEPENDENTS
  // exige revertir antes la 035.
  "031_backup_admin",
  // V1 ADM-8 · tabla propia (service_heartbeats). Con la 036 aplicada (que amplía su CHECK), antes hay que revertir la 036.
  "033_service_heartbeats",
  // V1 MOD-WEB · columnas propias y nullable (suspended_from, retired_at, retired_reason), sin dependencias posteriores.
  "034_moderation_content",
  // V1 ADM-7 · columna propia (maintenance_state.expires_at) y el CHECK de `kind`, sin dependencias posteriores.
  "035_maintenance_reset",
  // Lote C · sólo el CHECK de `service_heartbeats.service`, sin dependencias posteriores.
  "036_build_worker_heartbeat",
  // Lote D · tabla propia (pending_accounts), sin dependencias posteriores.
  "037_pending_accounts",
  // TD-041 · tabla propia (team_invitations), sin dependencias posteriores.
  "038_team_invitations",
  // v1x:A · tablas y columnas propias. Los torneos conservan su `season_id`. Antes hay que revertir la 041 y la 040.
  "039_seasons",
  // v1x:B · tablas propias; en `championships` (039), sólo su clave ajena y su trigger.
  "040_rule_templates",
  // Tablas propias, sin dependencias posteriores (migration-041.test.ts).
  "041_scoped_ratings",
  // v1x:D · alineaciones · migración 042, si se puede revertir por nombre
  "042_lineups",
  // v1x:E · mapas y despliegue · migración 043, si se puede revertir por nombre
  // Tablas y columna propias, y el NOT NULL del mapa de `battles`, que su vuelta atrás restaura.
  "043_deployment",
  // v1x:F · memoria · migración 044, si se puede revertir por nombre
  "044_bot_memory",
  // v1x:A · tabla y columna propias (migration-045.test.ts). Se niega si ya hay historial.
  "045_champion_review",
  // v2x:H · tablas propias (migration-046.test.ts). Se niega si ya hay catálogos, vehículos o batallas de ensayo.
  "046_trial_catalog",
  // v2x:H · sólo su CHECK y su disparador sobre `tournaments.rules`, sin dependencias posteriores.
  "047_tournament_limits",
]);

/**
 * V1 deploy-prep (R-09) · Para cada migración de NAMED_ROLLBACK_ALLOWED, las migraciones POSTERIORES que tocan alguna
 * de las tablas que ella crea (ALTER, UPDATE, FK…). Mientras una de ellas esté aplicada, `rollbackNamed` se niega.
 * Se declara a mano para que la guarda sea una consulta simple, y `named-rollback-dependents.test.ts` la recalcula
 * desde el SQL de cada `up` y exige que coincida EXACTAMENTE: una migración nueva que toque una tabla de otra de la
 * lista pone ese test en rojo hasta que se declare aquí.
 */
export const NAMED_ROLLBACK_DEPENDENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // La 020 añade `streaming_credentials.sealed_backup` (tabla de la 017).
  "017_streaming_admin": Object.freeze(["020_streaming_ingests"]),
  // v1x:D · la 042 pone en `team_entry_consents` (tabla de la 022) el disparador que retira a un suplente sin autorización.
  "022_entries_team": Object.freeze(["042_lineups"]),
  // La 028 añade `replay_artifacts.trash_moved_at` y protege los oficiales (tabla de la 024); la 030 (V1 REPLAYS PR-7)
  // añade las peticiones de restaurar/purgar y sus CHECK a la misma tabla.
  "024_replay_artifacts": Object.freeze(["028_replay_janitor", "030_replay_admin_actions"]),
  // V1 ADM-7 · la 035 añade `maintenance_state.expires_at` (tabla de la 031) y reescribe el CHECK de `kind` de la 031.
  "031_backup_admin": Object.freeze(["035_maintenance_reset"]),
  // Lote C · la 036 amplía el CHECK de `service_heartbeats.service` (tabla de la 033).
  "033_service_heartbeats": Object.freeze(["036_build_worker_heartbeat"]),
  // v1x · la 040 ata las reglas de los campeonatos a su plantilla y las congela; la 041 guarda el perfil de Elo de cada
  // temporada. `championships` y `seasons` son de la 039.
  "039_seasons": Object.freeze(["040_rule_templates", "041_scoped_ratings"]),
  // v1x:A · la 045 pone su guarda en `scoped_rating_events`: reaplicar la 041 sola la perdería.
  "041_scoped_ratings": Object.freeze(["045_champion_review"]),
});

/** EQ5e (R3-F) · Aplica UNA migración pendiente concreta por NOMBRE. */
export async function migrateNamed(db: Knex, name: string): Promise<void> {
  if (!MIGRATIONS.some((m) => m.name === name)) throw new Error(`Migración desconocida: ${name}`);
  await db.migrate.up({ ...config, name });
}
