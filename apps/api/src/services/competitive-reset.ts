/**
 * PRE_0_5_COMPETITIVE_RESET · Reset de los datos COMPETITIVOS antes de V1 (motor 0.5.0).
 *
 * Origen: el script de #295 (`scripts/ops/pre-0.5-competitive-reset.ts`), integrado aquí por ADM-7 como LIBRERÍA de
 * la API sin duplicarlo: lo usan la operación irreversible `maintenance.reset_v1` del marco `admin_operations`
 * (services/v1-reset.ts, desde la web) y su equivalente de último recurso `cli.ts reset-v1`.
 *
 * Los replays y el historial competitivo anteriores a 0.5.0 no son compatibles con el motor nuevo. Se borra SÓLO lo
 * competitivo (batallas, participantes, stats, rating, clasificaciones, partidas, torneos, inscripciones,
 * autorizaciones de equipo, invitaciones a torneos y los trabajos de cola de todo ello) y se conserva el resto
 * (usuarios, bots, código, versiones con su estado —las `frozen` siguen `frozen`—, loadouts, equipos, mapas,
 * rulesets, configuración, credenciales selladas, auditoría…).
 *
 * El inventario RESET / PARTIAL / PRESERVE / REVIEW está en `INVENTORY` y se CONTRASTA con el catálogo real de
 * PostgreSQL en cada ejecución: una tabla que no esté clasificada, o una FK que haga que un borrado alcance una tabla
 * conservada, abortan antes de tocar nada. El esquema esperado es EXACTAMENTE el del código (`MIGRATIONS`).
 *
 *  · `dry-run` ejecuta TODO (guardas, borrados, verificación) dentro de una transacción y hace ROLLBACK: devuelve los
 *    conteos antes/después reales, la huella del esquema, la HUELLA DEL PLAN (esquema + recuentos + lista exacta de
 *    batallas) y la lista de torneos que se borrarían. Sin efectos (no inserta la marca: no consume identidad de
 *    audit_log). Toma bloqueos EXCLUSIVE sobre las tablas que se borran mientras dura.
 *  · `apply` exige la huella del esquema (`confirm`) y, si se da, la del plan (`confirmPlan`) iguales a las que se
 *    calculan DENTRO de la transacción, tras los bloqueos: si algo cambió desde el dry-run, se rechaza sin tocar nada.
 *    Hace COMMIT sólo si la verificación dentro de la transacción pasa.
 *  · Una sola ejecución: deja una marca en `audit_log` (sólo inserción); con ella presente, cualquier ejecución
 *    posterior se rechaza (ALREADY_APPLIED).
 *  · Los ARCHIVOS de replay NO se tocan (ADM-7: nunca `rm` directo; la papelera y el janitor de PR-6/PR-7 son la única
 *    vía, y el formato antiguo `.replay` lo deja el janitor como `legacy` sin tocar: ver docs/operations/v1-reset.md).
 *
 * Códigos (`exitCode`): 0 OK · 1 verificación fallida o error ANTES del COMMIT (ROLLBACK: no se tocó nada) · 2 guarda
 * fallida o falta/discrepancia de confirmación · 3 ya aplicado · 4 fallo DESPUÉS del COMMIT o COMMIT de resultado
 * desconocido: STOP, comprobar la marca en audit_log y restaurar.
 */
import { createHash } from "node:crypto";
import type { Knex } from "knex";
import { MIGRATIONS } from "../db/migrations.js";

export const RESET_NAME = "pre-0.5.0-competitive-reset";
export const AUDIT_ACTION = "ops.competitive_reset";
export const AUDIT_TARGET = `reset:${RESET_NAME}`;
/** 2 · ADM-7: inventario del esquema 035, huella del plan, ganchos de la operación web, sin ficheros. */
export const SCRIPT_VERSION = "2";

/** Esquema esperado: EXACTAMENTE el del código desplegado (ni una migración más ni una menos). */
export const EXPECTED_MIGRATIONS: readonly string[] = Object.freeze(MIGRATIONS.map((m) => m.name));

/** Trabajos de la cola competitiva (apps/tournament-worker/src/queue.ts, JOB_KINDS). */
export const COMPETITIVE_JOB_KINDS: readonly string[] = Object.freeze([
  "generate_schedule",
  "run_battle",
  "process_result",
  "update_standings",
  "tournament_dry_run",
  "settle_tournament",
]);
/** Trabajos NO competitivos que se conservan (compilación de bots, apps/bot-manager). */
export const PRESERVED_JOB_KINDS: readonly string[] = Object.freeze(["bot_build"]);

export type TableClass = "RESET" | "PARTIAL" | "PRESERVE" | "REVIEW_EMPTY";

export interface TableSpec {
  klass: TableClass;
  reason: string;
  /** PARTIAL: filas que se borran (SQL booleano sobre la tabla). */
  resetWhere?: string;
  /** PARTIAL / PRESERVE parcial: filas que se conservan y se hashean. */
  preserveWhere?: string;
  /** Tabla que cambia con el tráfico normal (sesiones, cuotas…): tras el COMMIT sólo avisa. */
  volatile?: boolean;
  /**
   * RESET sin borrado ni bloqueo propios, porque ningún servicio tiene permiso para borrar en ella: cae con esta tabla
   * padre (ON DELETE CASCADE, lo comprueba `guards`). Bloquear al padre basta: insertar aquí comprueba la clave ajena
   * con un FOR KEY SHARE sobre él, que espera al EXCLUSIVE. Las filas que ya hay no se pueden cambiar.
   */
  cascadeFrom?: string;
}

const jobKindsSql = (kinds: readonly string[]) => kinds.map((k) => `'${k}'`).join(", ");

/**
 * Inventario del esquema completo del código (001…039). #295 lo hizo sobre el 022; ADM-7 añade las tablas de las
 * migraciones 023-035 (cada una con su motivo) y lo comprueba contra el catálogo real en cada ejecución.
 */
export const INVENTORY: Readonly<Record<string, TableSpec>> = Object.freeze({
  // ---------------------------------------------------------------- RESET
  battles: { klass: "RESET", reason: "batallas pre-0.5 (replays incompatibles con el motor 0.5.0)" },
  participants: { klass: "RESET", reason: "participantes/resultado por bot de batallas borradas (FK CASCADE)" },
  battle_stats: { klass: "RESET", reason: "estadísticas derivadas por batalla (FK CASCADE)" },
  rating_events: { klass: "RESET", reason: "libro mayor de Elo por batalla (FK CASCADE)" },
  ratings: { klass: "RESET", reason: "Elo/victorias/derrotas/empates materializados (derivado de rating_events)" },
  standings: { klass: "RESET", reason: "clasificación materializada (derivada)" },
  // v1x:C · 041
  scoped_rating_events: { klass: "RESET", reason: "libro mayor del Elo de versión y de equipo (041, FK CASCADE)" },
  scoped_ratings: { klass: "RESET", reason: "Elo de versión y de equipo vigente (041, derivado de su libro)" },
  matches: { klass: "RESET", reason: "partidas/cuadros de torneos anteriores" },
  tournaments: {
    klass: "RESET",
    reason:
      "torneos anteriores: todos llevan copia de reglas con engineVersion pre-0.5 (ADR-021/022); ninguno en ejecución (guarda)",
  },
  entries: { klass: "RESET", reason: "inscripciones de torneos borrados (FK CASCADE); NO descongela versiones" },
  team_entry_consents: {
    klass: "RESET",
    reason: "autorización por (torneo, bot, versión): sin su torneo no autoriza nada (FK CASCADE)",
  },
  tournament_invitations: {
    klass: "RESET",
    reason: "invitaciones (sólo el hash del enlace) de torneos borrados (026, FK CASCADE)",
  },
  // ---------------------------------------------------------------- PRESERVE (v1x:A)
  seasons: {
    klass: "PRESERVE",
    reason: "temporadas (039): nombre, tipo, estado y reglas; no dependen de las batallas",
  },
  championships: { klass: "PRESERVE", reason: "campeonatos (039): configuración; se quedan sin los torneos borrados" },
  // v1x:B · reglamento
  tournament_rules: { klass: "RESET", reason: "reglas de puntos de torneos borrados (040, FK CASCADE)" },
  // v1x:A · historial que sólo crece: ni siquiera el reset recibe permiso para borrar en él.
  tournament_champion_events: {
    klass: "RESET",
    reason: "historial del campeón de torneos borrados (045, FK CASCADE)",
    cascadeFrom: "tournaments",
  },
  // v1x:D · alineaciones (042)
  tournament_roster_policies: { klass: "RESET", reason: "política de plantilla de torneos borrados (FK CASCADE)" },
  tournament_reserves: { klass: "RESET", reason: "suplentes inscritos en torneos borrados (FK CASCADE)" },
  tournament_bot_versions: { klass: "RESET", reason: "versiones admitidas en torneos borrados (FK CASCADE)" },
  match_lineup_windows: { klass: "RESET", reason: "plazos de enfrentamientos borrados (FK CASCADE)" },
  team_lineups: { klass: "RESET", reason: "alineaciones de torneos borrados (FK CASCADE)" },
  battle_lineups: { klass: "RESET", reason: "quién jugó cada batalla borrada (FK CASCADE)" },
  lineup_history: { klass: "RESET", reason: "historial de alineaciones de torneos borrados (FK CASCADE)" },
  // v1x:E · mapas y despliegue (043)
  tournament_map_policies: { klass: "RESET", reason: "política de mapas de torneos borrados (043, FK CASCADE)" },
  tournament_setups: { klass: "RESET", reason: "preferencias y formaciones por torneo borrado (043, FK CASCADE)" },
  map_decisions: { klass: "RESET", reason: "mapa y bando por enfrentamiento borrado (043, FK CASCADE)" },
  battle_deployments: { klass: "RESET", reason: "salida de cada batalla borrada (043, FK CASCADE)" },
  formations: { klass: "PRESERVE", reason: "formaciones guardadas de personas y equipos (043)" },
  // v1x:F · memoria (044): lo aprendido y su registro son de su dueño y se conservan más abajo.
  memory_battles: { klass: "RESET", reason: "de qué memoria partió cada batalla borrada (044, FK CASCADE)" },
  memory_tournament_policies: { klass: "RESET", reason: "política de memoria de torneos borrados (044, FK CASCADE)" },
  // v2x:H · catálogo de ensayo (046): las variantes y los vehículos son de su dueño y se conservan más abajo.
  battle_systems: { klass: "RESET", reason: "catálogo y vehículos de cada práctica borrada (046, FK CASCADE)" },
  // ---------------------------------------------------------------- PARTIAL
  jobs: {
    klass: "PARTIAL",
    reason: "cola durable: se borran los trabajos competitivos (todos sus estados); se conservan los de bot_build",
    resetWhere: `kind IN (${jobKindsSql(COMPETITIVE_JOB_KINDS)})`,
    preserveWhere: `kind NOT IN (${jobKindsSql(COMPETITIVE_JOB_KINDS)})`,
  },
  streaming_sessions: {
    klass: "PARTIAL",
    reason:
      "historial de emisiones: las que apuntan a una batalla/torneo borrado se borran (quedan en audit_log streaming.*); las sin objetivo se conservan",
    resetWhere: "target_kind IS NOT NULL",
    preserveWhere: "target_kind IS NULL",
  },
  // ---------------------------------------------------------------- REVIEW
  achievements: {
    klass: "REVIEW_EMPTY",
    reason: "logros: sin escritores en el código; si hubiera filas no se sabe si derivan del historial → abortar",
  },
  replay_artifacts: {
    klass: "REVIEW_EMPTY",
    reason:
      "replays S9R/1 (024): el reset previo a V1 se ejecuta ANTES del primer replay S9R/1; si hay alguno, su fichero lo " +
      "gobiernan la papelera y el janitor (PR-6/PR-7) y borrar la fila dejaría un huérfano en disco → abortar",
  },
  // ---------------------------------------------------------------- PRESERVE
  users: { klass: "PRESERVE", reason: "usuarios" },
  roles: { klass: "PRESERVE", reason: "catálogo de roles" },
  user_roles: { klass: "PRESERVE", reason: "roles de usuario" },
  sessions: { klass: "PRESERVE", reason: "sesiones de login", volatile: true },
  session_refresh_tokens: { klass: "PRESERVE", reason: "familias de refresh", volatile: true },
  password_resets: { klass: "PRESERVE", reason: "restablecimientos pendientes", volatile: true },
  pending_accounts: { klass: "PRESERVE", reason: "cuentas pendientes de activación (037, sólo la huella del enlace)" },
  teams: { klass: "PRESERVE", reason: "equipos" },
  team_members: { klass: "PRESERVE", reason: "membresías" },
  team_invitations: {
    klass: "PRESERVE",
    reason: "invitaciones a equipos sin aceptar (038, sólo la huella del código)",
  },
  team_lineup_presets: { klass: "PRESERVE", reason: "configuraciones de alineación del equipo (042, v1x:D)" },
  catalog_versions: { klass: "PRESERVE", reason: "catálogo de módulos" },
  module_definitions: { klass: "PRESERVE", reason: "catálogo de módulos" },
  rulesets: { klass: "PRESERVE", reason: "rulesets" },
  maps: { klass: "PRESERVE", reason: "mapas" },
  map_versions: { klass: "PRESERVE", reason: "versiones de mapa" },
  bots: { klass: "PRESERVE", reason: "bots (incl. retired_at)" },
  bot_loadouts: { klass: "PRESERVE", reason: "loadouts" },
  loadout_modules: { klass: "PRESERVE", reason: "módulos de loadout" },
  bot_versions: { klass: "PRESERVE", reason: "versiones y código; el estado (frozen incluido) NO cambia" },
  builds: { klass: "PRESERVE", reason: "builds de versiones" },
  artifacts: { klass: "PRESERVE", reason: "artefactos firmados" },
  audit_log: {
    klass: "PRESERVE",
    reason: "auditoría sólo-inserción (trigger audit_log_append_only): se conserva entera; gana 1 fila, la marca",
  },
  security_findings: { klass: "PRESERVE", reason: "hallazgos de seguridad (auditoría)" },
  api_usage: { klass: "PRESERVE", reason: "cuotas y bloqueos de login", volatile: true },
  streaming_settings: { klass: "PRESERVE", reason: "configuración de streaming" },
  streaming_credentials: { klass: "PRESERVE", reason: "sobres sellados de la clave de emisión" },
  streaming_ingests: { klass: "PRESERVE", reason: "ingestas configuradas" },
  app_runtime_settings: { klass: "PRESERVE", reason: "ajustes de runtime" },
  // 023-035 (V1): configuración, marco de órdenes, instalación, janitor, mantenimiento y copias.
  system_settings: { klass: "PRESERVE", reason: "ajustes del sistema (023)" },
  admin_operations: {
    klass: "PRESERVE",
    reason: "órdenes administrativas (023); la propia orden del reset cambia de estado en la transacción",
    volatile: true,
  },
  install_state: { klass: "PRESERVE", reason: "estado del primer arranque (027; la BD impide borrarla)" },
  admin_recovery_kits: { klass: "PRESERVE", reason: "kits de recuperación de admin (027, sólo hash)" },
  replay_janitor_state: { klass: "PRESERVE", reason: "latido y última pasada del janitor (028)", volatile: true },
  replay_cleanup_plans: {
    klass: "PRESERVE",
    reason: "simulaciones de limpieza manual (028): historial con ids de batalla, sin FK; caducan solas",
  },
  maintenance_state: { klass: "PRESERVE", reason: "modo mantenimiento (031/035)", volatile: true },
  service_heartbeats: {
    klass: "PRESERVE",
    reason: "latido de los servicios sin HTTP (033, ADM-8): lo refresca el worker cada 30 s",
    volatile: true,
  },
  backup_executor_state: {
    klass: "PRESERVE",
    reason: "estado publicado por el ejecutor de copias (031)",
    volatile: true,
  },
  // v1x:B · reglamento
  rule_templates: { klass: "PRESERVE", reason: "plantillas de reglamento (040)" },
  rule_template_versions: { klass: "PRESERVE", reason: "versiones inmutables de las plantillas (040)" },
  // v1x:C · 041
  rating_profiles: { klass: "PRESERVE", reason: "perfiles de Elo (041): configuración" },
  rating_season_profiles: { klass: "PRESERVE", reason: "perfil de Elo de cada temporada (041): configuración" },
  // v1x:F · memoria (044): sin FK a batallas ni a torneos.
  memory_settings: { klass: "PRESERVE", reason: "memoria de prácticas y cuota por cuenta (044)" },
  memory_spaces: { klass: "PRESERVE", reason: "espacios de memoria de cada cuenta (044)" },
  memory_snapshots: { klass: "PRESERVE", reason: "instantáneas de memoria (044)" },
  memory_journal: { klass: "PRESERVE", reason: "registro legible de aprendizaje (044)" },
  trial_catalogs: { klass: "PRESERVE", reason: "variantes del catálogo de ensayo (046)" },
  trial_catalog_versions: { klass: "PRESERVE", reason: "versiones de cada variante (046)" },
  bot_vehicles: { klass: "PRESERVE", reason: "vehículos de ensayo de cada bot (046)" },
  knex_migrations: { klass: "PRESERVE", reason: "historial de migraciones" },
  knex_migrations_lock: { klass: "PRESERVE", reason: "candado de migraciones" },
});

export interface Step {
  table: string;
  sql: string;
}

/** Orden por FK: hijos antes que padres. Sin TRUNCATE ni CASCADE implícito hacia tablas conservadas. */
export const RESET_STEPS: readonly Step[] = Object.freeze([
  { table: "jobs", sql: `DELETE FROM jobs WHERE ${INVENTORY.jobs.resetWhere}` },
  {
    table: "streaming_sessions",
    sql: `DELETE FROM streaming_sessions WHERE ${INVENTORY.streaming_sessions.resetWhere}`,
  },
  { table: "rating_events", sql: "DELETE FROM rating_events" },
  { table: "scoped_rating_events", sql: "DELETE FROM scoped_rating_events" },
  { table: "battle_stats", sql: "DELETE FROM battle_stats" },
  { table: "participants", sql: "DELETE FROM participants" },
  { table: "battle_lineups", sql: "DELETE FROM battle_lineups" },
  { table: "lineup_history", sql: "DELETE FROM lineup_history" },
  { table: "team_lineups", sql: "DELETE FROM team_lineups" },
  { table: "match_lineup_windows", sql: "DELETE FROM match_lineup_windows" },
  { table: "battle_deployments", sql: "DELETE FROM battle_deployments" },
  { table: "memory_battles", sql: "DELETE FROM memory_battles" },
  { table: "battle_systems", sql: "DELETE FROM battle_systems" },
  { table: "battles", sql: "DELETE FROM battles" },
  { table: "map_decisions", sql: "DELETE FROM map_decisions" },
  { table: "matches", sql: "DELETE FROM matches" },
  { table: "tournament_bot_versions", sql: "DELETE FROM tournament_bot_versions" },
  { table: "tournament_reserves", sql: "DELETE FROM tournament_reserves" },
  { table: "tournament_roster_policies", sql: "DELETE FROM tournament_roster_policies" },
  { table: "team_entry_consents", sql: "DELETE FROM team_entry_consents" },
  { table: "tournament_invitations", sql: "DELETE FROM tournament_invitations" },
  { table: "tournament_setups", sql: "DELETE FROM tournament_setups" },
  { table: "tournament_map_policies", sql: "DELETE FROM tournament_map_policies" },
  { table: "entries", sql: "DELETE FROM entries" },
  // v1x:B · reglamento
  { table: "tournament_rules", sql: "DELETE FROM tournament_rules" },
  { table: "memory_tournament_policies", sql: "DELETE FROM memory_tournament_policies" },
  { table: "tournaments", sql: "DELETE FROM tournaments" },
  { table: "ratings", sql: "DELETE FROM ratings" },
  { table: "scoped_ratings", sql: "DELETE FROM scoped_ratings" },
  { table: "standings", sql: "DELETE FROM standings" },
]);

/** FK lógicas (NO declaradas) que se comprueban explícitamente. `mustBeZero`: tras el reset no puede quedar ninguna. */
export const LOGICAL_REFERENCES: readonly { name: string; sql: string; mustBeZero: boolean }[] = Object.freeze([
  {
    name: "streaming_sessions.target_id(battle) → battles",
    sql: `SELECT count(*)::int AS n FROM streaming_sessions s WHERE s.target_kind = 'battle' AND NOT EXISTS (SELECT 1 FROM battles b WHERE b.id = s.target_id)`,
    mustBeZero: true,
  },
  {
    name: "streaming_sessions.target_id(tournament) → tournaments",
    sql: `SELECT count(*)::int AS n FROM streaming_sessions s WHERE s.target_kind = 'tournament' AND NOT EXISTS (SELECT 1 FROM tournaments t WHERE t.id = s.target_id)`,
    mustBeZero: true,
  },
  {
    name: "jobs.payload.battleId → battles",
    sql: `SELECT count(*)::int AS n FROM jobs j WHERE j.payload->>'battleId' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM battles b WHERE b.id::text = j.payload->>'battleId')`,
    mustBeZero: true,
  },
  {
    name: "jobs.payload.tournamentId → tournaments",
    sql: `SELECT count(*)::int AS n FROM jobs j WHERE j.payload->>'tournamentId' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tournaments t WHERE t.id::text = j.payload->>'tournamentId')`,
    mustBeZero: true,
  },
  {
    name: "jobs.payload.matchId → matches",
    sql: `SELECT count(*)::int AS n FROM jobs j WHERE j.payload->>'matchId' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.id::text = j.payload->>'matchId')`,
    mustBeZero: true,
  },
  {
    name: "jobs competitivos restantes",
    sql: `SELECT count(*)::int AS n FROM jobs WHERE ${INVENTORY.jobs.resetWhere}`,
    mustBeZero: true,
  },
  {
    name: "battles.replay_ref restantes",
    sql: `SELECT count(*)::int AS n FROM battles WHERE replay_ref IS NOT NULL`,
    mustBeZero: true,
  },
  {
    name: "builds(bot_id,version) → bot_versions",
    sql: `SELECT count(*)::int AS n FROM builds x WHERE NOT EXISTS (SELECT 1 FROM bot_versions v WHERE v.bot_id = x.bot_id AND v.version = x.version)`,
    mustBeZero: true,
  },
  // Conservadas: lo que hubiera antes no lo crea el reset, pero no puede aumentar.
  {
    name: "security_findings(bot_id,version) → bot_versions (histórico, no debe aumentar)",
    sql: `SELECT count(*)::int AS n FROM security_findings f WHERE f.bot_id IS NOT NULL AND f.version IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bot_versions v WHERE v.bot_id = f.bot_id AND v.version = f.version)`,
    mustBeZero: false,
  },
]);

/** Referencias HISTÓRICAS que se conservan a propósito (audit_log es sólo inserción): se informan, no fallan. */
export const HISTORICAL_REFERENCES: readonly { name: string; sql: string }[] = Object.freeze([
  {
    name: "audit_log.target battle:<id> sin batalla",
    sql: `SELECT count(*)::int AS n FROM audit_log a WHERE a.target LIKE 'battle:%' AND NOT EXISTS (SELECT 1 FROM battles b WHERE 'battle:' || b.id::text = a.target)`,
  },
  {
    name: "audit_log.target tournament:<id> sin torneo",
    sql: `SELECT count(*)::int AS n FROM audit_log a WHERE a.target LIKE 'tournament:%' AND NOT EXISTS (SELECT 1 FROM tournaments t WHERE 'tournament:' || t.id::text = a.target)`,
  },
]);

// =============================================================================================

export interface TableState {
  count: number;
  hash?: string;
  /** PARTIAL: filas del subconjunto que se borra. */
  resetCount?: number;
}
export type DbState = Record<string, TableState>;

export interface ResetReport {
  mode: "dry-run" | "apply";
  status:
    | "DRY_RUN_OK"
    | "APPLIED"
    | "GUARD_FAILED"
    | "CONFIRM_MISSING"
    | "ALREADY_APPLIED"
    | "VERIFY_FAILED"
    | "POST_COMMIT_FAILED"
    | "COMMIT_UNKNOWN"
    | "ERROR";
  exitCode: number;
  fingerprint?: string;
  guardFailures: string[];
  verifyFailures: string[];
  warnings: string[];
  before?: DbState;
  after?: DbState;
  deleted?: Record<string, number>;
  orphans?: Record<string, number>;
  historical?: Record<string, number>;
  frozenVersions?: { before: number; after: number };
  /** Torneos que se borran (P2-1): se listan SIEMPRE antes de borrar, también en dry-run. */
  tournaments?: TournamentListing[];
  /**
   * HUELLA DEL PLAN (ADM-7): esquema + recuentos de todo lo que se borra + lista exacta de batallas. La calcula el
   * dry-run y se vuelve a calcular en el apply tras los bloqueos: si cambió algo entre ambos, el apply se rechaza.
   */
  planFingerprint?: string;
  /** Batallas que se borran (sin ficheros: los replays antiguos no se tocan aquí). */
  battles?: { total: number; withReplayRef: number; idsSha256: string };
  postCommit?: { failures: string[]; changedVolatile: string[] };
  error?: string;
  /** El motivo de `error` en llano, sin SQL: lo que puede ver quien lo ha pedido. */
  errorReason?: string;
}

export interface ResetOptions {
  mode: "dry-run" | "apply";
  /** Huella del ESQUEMA que imprimió el dry-run (sólo apply; obligatoria). */
  confirm?: string;
  /** Huella del PLAN que devolvió el dry-run (sólo apply; si se da, debe coincidir). La operación web la exige. */
  confirmPlan?: string;
  /**
   * ADM-7 · Admite trabajos `queued` (se borran los competitivos; los `bot_build` se conservan). Sólo lo pide quien YA
   * garantiza que nadie los reclama (modo mantenimiento: el claim del worker no toma nada); un `running` aborta siempre.
   */
  allowQueuedJobs?: boolean;
  /** ADM-7 · tablas conservadas que también se bloquean en EXCLUSIVE (p. ej. `maintenance_state`: nadie sale a mitad). */
  lockTables?: readonly string[];
  /** ADM-7 · guardas adicionales dentro de la transacción, tras los bloqueos (lista de fallos; vacía = OK). */
  extraGuards?: (trx: Knex.Transaction) => Promise<string[]>;
  /** ADM-7 · autor de la marca de audit_log (null = consola) y detalle adicional SIN secretos. */
  marker?: { actorId: string | null; detail?: Record<string, unknown> };
  /**
   * ADM-7 · última escritura DENTRO de la transacción del apply, tras la verificación y antes del COMMIT (p. ej. cerrar
   * la orden `admin_operations` y su auditoría): si lanza, ROLLBACK y no se toca nada.
   */
  beforeCommit?: (trx: Knex.Transaction, report: ResetReport) => Promise<void>;
  /** SÓLO TESTS (mutantes): sustituye el plan de borrado. */
  steps?: readonly Step[];
  /** SÓLO TESTS (mutantes): sentencias extra tras el plan, antes de verificar. */
  extraSql?: readonly string[];
  /** SÓLO TESTS: esquema esperado (por defecto EXPECTED_MIGRATIONS). */
  expectedMigrations?: readonly string[];
  log?: (line: string) => void;
  /** SÓLO TESTS: puntos de inyección (bloqueos, COMMIT, actividad tras el COMMIT). */
  testHooks?: {
    /** Dentro de la transacción, tras los bloqueos y las guardas, antes de borrar. */
    afterLock?: () => Promise<void>;
    /** Sustituye trx.commit() (p. ej. COMMIT que lanza tras confirmarse). */
    commit?: (trx: Knex.Transaction) => Promise<void>;
    /** Tras el COMMIT y antes de la verificación posterior (p. ej. un worker vivo). */
    afterCommit?: () => Promise<void>;
  };
}

export interface TournamentListing {
  id: string;
  name: string;
  state: string;
  entries: number;
  battles: number;
  liveBattles: number;
  activeJobs: number;
  /** Trabajos `running` (los `queued` no los reclama nadie en mantenimiento). */
  runningJobs: number;
  terminal: boolean;
  /** `running` nominal sin nada vivo: torneo atascado, se borra. */
  stuck: boolean;
}

const TERMINAL_TOURNAMENT_STATES = ["finished", "cancelled"];

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

async function rows<T = any>(db: Knex | Knex.Transaction, sql: string, bindings: any[] = []): Promise<T[]> {
  const r = await db.raw(sql, bindings);
  return r.rows as T[];
}

/** Huella del esquema: migraciones + columnas + restricciones + índices + triggers + funciones. */
export async function schemaFingerprint(db: Knex | Knex.Transaction): Promise<string> {
  const parts = {
    migrations: await rows(db, `SELECT name FROM knex_migrations ORDER BY id`),
    columns: await rows(
      db,
      `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
         FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name`,
    ),
    constraints: await rows(
      db,
      `SELECT conrelid::regclass::text AS rel, conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
    ),
    indexes: await rows(
      db,
      `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2`,
    ),
    triggers: await rows(
      db,
      `SELECT tgrelid::regclass::text AS rel, tgname, pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace ORDER BY 1, 2`,
    ),
    functions: await rows(
      db,
      `SELECT proname, md5(prosrc) AS src FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1, 2`,
    ),
  };
  return "s9fp-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

async function publicTables(db: Knex | Knex.Transaction): Promise<string[]> {
  return (
    await rows<{ t: string }>(
      db,
      `SELECT c.relname AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','m','v','f') ORDER BY 1`,
    )
  ).map((r) => r.t);
}

interface FkInfo {
  conname: string;
  child: string;
  parent: string;
  childCols: string[];
  parentCols: string[];
  onDelete: string;
}

async function foreignKeys(db: Knex | Knex.Transaction): Promise<FkInfo[]> {
  const r = await rows<any>(
    db,
    `SELECT c.conname, cl.relname AS child, pl.relname AS parent, c.confdeltype AS on_delete,
            array_agg(ca.attname::text ORDER BY k.ord) AS child_cols,
            array_agg(pa.attname::text ORDER BY k.ord) AS parent_cols
       FROM pg_constraint c
       JOIN pg_class cl ON cl.oid = c.conrelid
       JOIN pg_class pl ON pl.oid = c.confrelid
       CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(ck, pk, ord)
       JOIN pg_attribute ca ON ca.attrelid = c.conrelid AND ca.attnum = k.ck
       JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = k.pk
      WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
      GROUP BY c.conname, cl.relname, pl.relname, c.confdeltype
      ORDER BY 2, 1`,
  );
  return r.map((x) => ({
    conname: x.conname,
    child: x.child,
    parent: x.parent,
    childCols: x.child_cols,
    parentCols: x.parent_cols,
    onDelete: x.on_delete,
  }));
}

/** Huérfanos por cada FK DECLARADA (semántica MATCH SIMPLE: sólo filas con todas las columnas no nulas). */
async function declaredOrphans(db: Knex | Knex.Transaction): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const fk of await foreignKeys(db)) {
    const notNull = fk.childCols.map((c) => `c.${q(c)} IS NOT NULL`).join(" AND ");
    const match = fk.childCols.map((c, i) => `p.${q(fk.parentCols[i])} = c.${q(c)}`).join(" AND ");
    const [{ n }] = await rows<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM ${q(fk.child)} c WHERE ${notNull} AND NOT EXISTS (SELECT 1 FROM ${q(fk.parent)} p WHERE ${match})`,
    );
    out[`${fk.child}.${fk.conname} → ${fk.parent}`] = n;
  }
  return out;
}

async function rowHash(db: Knex | Knex.Transaction, table: string, where: string): Promise<TableState> {
  // pg_attribute (no information_schema, que oculta columnas sin privilegio): TODAS las columnas.
  const cols = await rows<{ column_name: string; data_type: string }>(
    db,
    `SELECT a.attname::text AS column_name, format_type(a.atttypid, NULL) AS data_type
       FROM pg_attribute a
      WHERE a.attrelid = to_regclass(format('public.%I', ?::text)) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attname`,
    [table],
  );
  if (cols.length === 0) throw new Error(`rowHash: ${table} sin columnas legibles`);
  // bytea (código, artefactos) se resume con sha256: misma garantía sin materializar MB en texto.
  const exprs = cols.map((c) =>
    c.data_type === "bytea"
      ? `CASE WHEN t.${q(c.column_name)} IS NULL THEN NULL ELSE encode(sha256(t.${q(c.column_name)}), 'hex') END`
      : `t.${q(c.column_name)}`,
  );
  const [r] = await rows<{ n: number; h: string }>(
    db,
    `SELECT count(*)::int AS n, md5(coalesce(string_agg(x.h, ',' ORDER BY x.h), '')) AS h
       FROM (SELECT md5(ROW(${exprs.join(", ")})::text) AS h FROM ${q(table)} t WHERE ${where}) x`,
  );
  return { count: r.n, hash: r.h };
}

async function snapshot(db: Knex | Knex.Transaction, auditMaxId: number): Promise<DbState> {
  const state: DbState = {};
  for (const [table, spec] of Object.entries(INVENTORY)) {
    const [{ n }] = await rows<{ n: number }>(db, `SELECT count(*)::int AS n FROM ${q(table)}`);
    state[table] = { count: n };
    if (spec.klass === "PRESERVE" || spec.klass === "PARTIAL") {
      // audit_log: se hashean las filas existentes antes del reset (id <= máximo previo).
      const where = table === "audit_log" ? `t.id <= ${Number(auditMaxId)}` : (spec.preserveWhere ?? "true");
      const h = await rowHash(db, table, where);
      state[table].hash = `${h.count}:${h.hash}`;
    }
    if (spec.klass === "PARTIAL") {
      const [{ r }] = await rows<{ r: number }>(
        db,
        `SELECT count(*)::int AS r FROM ${q(table)} t WHERE ${spec.resetWhere}`,
      );
      state[table].resetCount = r;
    }
  }
  return state;
}

async function logicalRefs(db: Knex | Knex.Transaction): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const ref of LOGICAL_REFERENCES) out[ref.name] = (await rows<{ n: number }>(db, ref.sql))[0].n;
  return out;
}

async function historicalRefs(db: Knex | Knex.Transaction): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const ref of HISTORICAL_REFERENCES) out[ref.name] = (await rows<{ n: number }>(db, ref.sql))[0].n;
  return out;
}

async function unvalidatedConstraints(db: Knex | Knex.Transaction): Promise<string[]> {
  return (
    await rows<{ c: string }>(
      db,
      `SELECT conrelid::regclass::text || '.' || conname AS c FROM pg_constraint
        WHERE connamespace = 'public'::regnamespace AND NOT convalidated ORDER BY 1`,
    )
  ).map((r) => r.c);
}

/**
 * ¿Hay una marca VIGENTE? R364-02 (decisión del coordinador, opción (a), revocable por el operador): una marca deja de
 * contar si DESPUÉS de ella se completó (`done`) una restauración viva (`restore.live`) de un snapshot ANTERIOR a la
 * marca: los datos competitivos vuelven a ser los de antes del reset y la restauración conserva la auditoría
 * posterior (la marca sobrevive), así que sin esta regla el reset quedaría bloqueado para siempre. Restaurar un
 * snapshot POSTERIOR a la marca (p. ej. la copia previa automática de otra restauración) no anula nada.
 * La fecha del snapshot sale de la copia de ADM-6 que lo creó (`backup.run`) o, si vino del cron, de la lista que
 * publica el ejecutor. Sin fecha conocida, no anula (falla en cerrado: el reset sigue contando como aplicado).
 */
export const ANNULLED_BY_RESTORE_SQL = `
  EXISTS (
    SELECT 1 FROM admin_operations r
     WHERE r.kind = 'restore.live' AND r.status = 'done' AND r.finished_at > m.at
       AND COALESCE(
             (SELECT min(b.started_at) FROM admin_operations b
               WHERE b.kind = 'backup.run' AND b.status = 'done' AND b.result->>'snapshotId' = r.params->>'snapshotId'),
             (SELECT (s->>'time')::timestamptz FROM backup_executor_state e, jsonb_array_elements(e.snapshots) s
               WHERE s->>'id' = r.params->>'snapshotId' AND s->>'time' IS NOT NULL LIMIT 1)
           ) < m.at)`;

async function alreadyApplied(db: Knex | Knex.Transaction): Promise<boolean> {
  const [{ n }] = await rows<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM audit_log m WHERE m.action = ? AND m.target = ? AND NOT ${ANNULLED_BY_RESTORE_SQL}`,
    [AUDIT_ACTION, AUDIT_TARGET],
  );
  return n > 0;
}

async function frozenCount(db: Knex | Knex.Transaction): Promise<number> {
  return (await rows<{ n: number }>(db, `SELECT count(*)::int AS n FROM bot_versions WHERE state = 'frozen'`))[0].n;
}

/** Torneos que se borrarán, con su actividad viva (batallas running y jobs activos que los referencian). */
export async function listTournaments(db: Knex | Knex.Transaction): Promise<TournamentListing[]> {
  const r = await rows<any>(
    db,
    `SELECT t.id::text AS id, t.name, t.state,
            (SELECT count(*) FROM entries e WHERE e.tournament_id = t.id)::int AS entries,
            (SELECT count(*) FROM battles b WHERE b.tournament_id = t.id)::int AS battles,
            (SELECT count(*) FROM battles b WHERE b.tournament_id = t.id AND b.status = 'running')::int AS live_battles,
            (SELECT count(*) FROM jobs j WHERE j.status IN ('queued','running') AND (
                 j.payload->>'tournamentId' = t.id::text
              OR j.payload->>'battleId' IN (SELECT b.id::text FROM battles b WHERE b.tournament_id = t.id)
              OR j.payload->>'matchId' IN (SELECT m.id::text FROM matches m WHERE m.tournament_id = t.id)))::int AS active_jobs,
            (SELECT count(*) FROM jobs j WHERE j.status = 'running' AND (
                 j.payload->>'tournamentId' = t.id::text
              OR j.payload->>'battleId' IN (SELECT b.id::text FROM battles b WHERE b.tournament_id = t.id)
              OR j.payload->>'matchId' IN (SELECT m.id::text FROM matches m WHERE m.tournament_id = t.id)))::int AS running_jobs
       FROM tournaments t ORDER BY t.created_at, t.id`,
  );
  return r.map((x) => {
    const terminal = TERMINAL_TOURNAMENT_STATES.includes(x.state);
    return {
      id: x.id,
      name: x.name,
      state: x.state,
      entries: x.entries,
      battles: x.battles,
      liveBattles: x.live_battles,
      activeJobs: x.active_jobs,
      runningJobs: x.running_jobs,
      terminal,
      stuck: x.state === "running" && x.live_battles === 0 && x.active_jobs === 0,
    };
  });
}

/** Guardas de esquema y de actividad. Devuelve la lista de fallos (vacía = OK). */
async function guards(
  trx: Knex.Transaction,
  expected: readonly string[],
  opts: { allowQueuedJobs?: boolean } = {},
): Promise<string[]> {
  const fails: string[] = [];
  const applied = (await rows<{ name: string }>(trx, `SELECT name FROM knex_migrations ORDER BY id`)).map(
    (r) => r.name,
  );
  if (JSON.stringify(applied) !== JSON.stringify(expected)) {
    const missing = expected.filter((m) => !applied.includes(m));
    const extra = applied.filter((m) => !expected.includes(m));
    fails.push(
      `esquema inesperado: faltan [${missing.join(", ")}], sobran [${extra.join(", ")}] (se espera hasta ${expected.at(-1)})`,
    );
  }
  const lock = await rows<{ is_locked: number }>(trx, `SELECT is_locked FROM knex_migrations_lock`);
  if (lock.some((l) => Number(l.is_locked) !== 0))
    fails.push("knex_migrations_lock está tomado: hay una migración en curso");

  const tables = await publicTables(trx);
  const unknown = tables.filter((t) => !(t in INVENTORY));
  const missingT = Object.keys(INVENTORY).filter((t) => !tables.includes(t));
  if (unknown.length) fails.push(`tablas/vistas SIN clasificar (fail-closed): ${unknown.join(", ")}`);
  if (missingT.length) fails.push(`tablas del inventario que no existen: ${missingT.join(", ")}`);

  // Un borrado nunca puede alcanzar (CASCADE / SET NULL / bloqueo) una tabla que se conserva. Una tabla REVIEW_EMPTY
  // hija de una RESET (replay_artifacts → battles) no se alcanza: tiene que estar VACÍA (guarda de abajo) o se aborta.
  const resetSet = new Set(
    Object.entries(INVENTORY)
      .filter(([, s]) => s.klass === "RESET")
      .map(([t]) => t),
  );
  const reviewSet = new Set(
    Object.entries(INVENTORY)
      .filter(([, s]) => s.klass === "REVIEW_EMPTY")
      .map(([t]) => t),
  );
  const fks = await foreignKeys(trx);
  for (const [table, { cascadeFrom }] of Object.entries(INVENTORY)) {
    if (!cascadeFrom || !tables.includes(table)) continue;
    if (!fks.some((fk) => fk.child === table && fk.parent === cascadeFrom && fk.onDelete === "c")) {
      fails.push(`${table} no cae con ${cascadeFrom} (se esperaba una FK ON DELETE CASCADE)`);
    }
  }
  for (const fk of fks) {
    if (resetSet.has(fk.parent) && !resetSet.has(fk.child) && !reviewSet.has(fk.child)) {
      fails.push(`FK ${fk.child}.${fk.conname} → ${fk.parent} (on delete '${fk.onDelete}') sale de una tabla NO-RESET`);
    }
  }

  const unvalidated = await unvalidatedConstraints(trx);
  if (unvalidated.length) fails.push(`restricciones NOT VALID antes del reset: ${unvalidated.join(", ")}`);

  const one = async (sql: string) => (await rows<{ n: number }>(trx, sql))[0].n;
  if (missingT.length === 0) {
    const running = await one(`SELECT count(*)::int AS n FROM battles WHERE status = 'running'`);
    if (running) fails.push(`${running} batalla(s) en 'running'`);
    const activeJobs = await one(
      opts.allowQueuedJobs
        ? `SELECT count(*)::int AS n FROM jobs WHERE status = 'running'`
        : `SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued','running')`,
    );
    if (activeJobs) fails.push(`${activeJobs} job(s) activos (${opts.allowQueuedJobs ? "running" : "queued/running"})`);
    // P2-1 · El estado NOMINAL `running` de torneos/partidas no es criterio: un torneo `running`
    // sin batallas en curso ni jobs activos está ATASCADO y se borra (se lista como tal). Sólo
    // aborta un torneo con actividad viva. (Las guardas globales de arriba ya abortan ante
    // cualquier batalla running o job activo; esta repite el motivo con el nombre del torneo.)
    for (const t of await listTournaments(trx)) {
      const jobsLive = opts.allowQueuedJobs ? t.runningJobs : t.activeJobs;
      if (t.liveBattles || jobsLive) {
        fails.push(
          `torneo «${t.name}» (${t.id}, ${t.state}) con actividad viva: ${t.liveBattles} batalla(s) running, ${jobsLive} job(s) activos`,
        );
      }
    }
    const activeStream = await one(`SELECT count(*)::int AS n FROM streaming_sessions WHERE state = 'active'`);
    if (activeStream) fails.push(`${activeStream} emisión(es) activa(s)`);
    const ach = await one(`SELECT count(*)::int AS n FROM achievements`);
    if (ach)
      fails.push(`achievements tiene ${ach} fila(s): REVIEW obligatorio antes de decidir (no se borra a ciegas)`);
    const s9r = await one(`SELECT count(*)::int AS n FROM replay_artifacts`);
    if (s9r)
      fails.push(
        `replay_artifacts tiene ${s9r} replay(s) S9R/1: el reset previo a V1 va antes del primer replay S9R/1 (sus ficheros los gobiernan la papelera y el janitor; no se borran a ciegas)`,
      );
    const known = [...COMPETITIVE_JOB_KINDS, ...PRESERVED_JOB_KINDS];
    const kinds = (await rows<{ kind: string }>(trx, `SELECT DISTINCT kind FROM jobs ORDER BY 1`)).map((r) => r.kind);
    const unknownKinds = kinds.filter((k) => !known.includes(k));
    if (unknownKinds.length) fails.push(`jobs de tipo desconocido (fail-closed): ${unknownKinds.join(", ")}`);
  }
  return fails;
}

function diffStates(before: DbState, after: DbState, auditDelta: number): string[] {
  const fails: string[] = [];
  for (const [table, spec] of Object.entries(INVENTORY)) {
    const b = before[table];
    const a = after[table];
    if (spec.klass === "RESET" || spec.klass === "REVIEW_EMPTY") {
      if (a.count !== 0) fails.push(`${table}: quedan ${a.count} fila(s) (esperado 0)`);
    } else if (spec.klass === "PARTIAL") {
      if (a.resetCount !== 0) fails.push(`${table}: quedan ${a.resetCount} fila(s) del subconjunto RESET`);
      if (a.hash !== b.hash) fails.push(`${table}: el subconjunto conservado cambió (${b.hash} → ${a.hash})`);
    } else if (table === "audit_log") {
      if (a.hash !== b.hash) fails.push(`audit_log: las filas previas cambiaron`);
      if (a.count !== b.count + auditDelta) {
        fails.push(`audit_log: ${a.count - b.count} filas nuevas (esperada(s) ${auditDelta}: la marca sólo en apply)`);
      }
    } else {
      if (a.count !== b.count) fails.push(`${table}: ${b.count} → ${a.count} filas (PRESERVE)`);
      if (a.hash !== b.hash) fails.push(`${table}: hash de filas cambió (PRESERVE)`);
    }
  }
  return fails;
}

/**
 * Huella del PLAN: esquema + recuentos de lo que se borra (y su subconjunto en PARTIAL) + lista exacta de batallas y
 * (R364-06) de torneos, partidas e inscripciones: con el mismo recuento, otro torneo da otra huella.
 */
export function planFingerprintOf(
  schemaFp: string,
  before: DbState,
  battleIds: readonly string[],
  otherIds: Readonly<Record<string, readonly string[]>> = {},
): string {
  const counts: Record<string, [number, number | null]> = {};
  for (const [table, spec] of Object.entries(INVENTORY)) {
    if (spec.klass === "PRESERVE") continue;
    counts[table] = [before[table]?.count ?? -1, before[table]?.resetCount ?? null];
  }
  const ids = createHash("sha256")
    .update([...battleIds].sort().join(","))
    .digest("hex");
  const others = Object.fromEntries(
    Object.keys(otherIds)
      .sort()
      .map((k) => [
        k,
        createHash("sha256")
          .update([...otherIds[k]!].sort().join(","))
          .digest("hex"),
      ]),
  );
  return (
    "s9rp-" +
    createHash("sha256")
      .update(JSON.stringify({ v: SCRIPT_VERSION, schema: schemaFp, counts, ids, others }))
      .digest("hex")
      .slice(0, 32)
  );
}

/** Por qué falló, en llano. El mensaje original lleva el SQL y queda en `error`. */
function plainReason(err: unknown): string {
  const { code, message } = err as { code?: string; message: string };
  if (code === "42501") {
    const table = /permission denied for \w+ (\w+)/.exec(message)?.[1];
    return (
      `al servicio le falta permiso en la base de datos${table ? ` sobre «${table}»` : ""}: ` +
      "quien mantiene la plataforma tiene que volver a aplicar los permisos"
    );
  }
  if (code === "55P03") return "otra operación tiene ocupados esos datos: espera a que termine y repite";
  return `fallo interno${code ? ` de la base de datos (código ${code})` : ""}: quien mantiene la plataforma tiene el detalle en el registro de la API`;
}

/** Ejecuta el reset (dry-run = todo dentro de la transacción y ROLLBACK). */
export async function runReset(db: Knex, opts: ResetOptions): Promise<ResetReport> {
  const log = opts.log ?? (() => {});
  const expected = opts.expectedMigrations ?? EXPECTED_MIGRATIONS;
  const steps = opts.steps ?? RESET_STEPS;
  const report: ResetReport = {
    mode: opts.mode,
    status: "ERROR",
    exitCode: 1,
    guardFailures: [],
    verifyFailures: [],
    warnings: [],
  };

  // Qué tablas existen se mira FUERA de la transacción: dentro, la primera consulta fijaría el
  // snapshot antes de tomar los bloqueos.
  const existing = (
    await db.raw(
      `SELECT c.relname AS t FROM pg_catalog.pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'`,
    )
  ).rows.map((r: { t: string }) => r.t);
  const lockable = [
    ...Object.entries(INVENTORY)
      .filter(([t, s]) => s.klass !== "PRESERVE" && !s.cascadeFrom && existing.includes(t))
      .map(([t]) => t),
    ...(opts.lockTables ?? []).filter((t) => existing.includes(t) && t in INVENTORY),
  ];

  const trx = await db.transaction();
  let committing = false;
  let committed = false;
  try {
    // Snapshot fijo: los hashes "antes" y "después" ven la MISMA foto salvo lo que hace este script.
    await trx.raw("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await trx.raw("SET LOCAL lock_timeout = '15s'");
    // Bloqueo ANTES del snapshot (SET y LOCK no lo fijan): nadie escribe en lo que se borra mientras
    // dura el reset; las lecturas concurrentes siguen funcionando (EXCLUSIVE, no ACCESS EXCLUSIVE).
    if (lockable.length) await trx.raw(`LOCK TABLE ${lockable.map(q).join(", ")} IN EXCLUSIVE MODE`);

    if (existing.includes("audit_log") && (await alreadyApplied(trx))) {
      report.status = "ALREADY_APPLIED";
      report.exitCode = 3;
      report.guardFailures.push(`ya aplicado: audit_log tiene la marca ${AUDIT_ACTION} ${AUDIT_TARGET}`);
      await trx.rollback();
      return report;
    }

    report.fingerprint = await schemaFingerprint(trx);
    report.guardFailures = await guards(trx, expected, { allowQueuedJobs: opts.allowQueuedJobs });
    if (opts.extraGuards && !report.guardFailures.some((g) => g.startsWith("tablas del inventario"))) {
      report.guardFailures.push(...(await opts.extraGuards(trx)));
    }
    if (report.guardFailures.length) {
      report.status = "GUARD_FAILED";
      report.exitCode = 2;
      await trx.rollback();
      return report;
    }
    if (opts.mode === "apply" && (!opts.confirm || opts.confirm !== report.fingerprint)) {
      report.status = "CONFIRM_MISSING";
      report.exitCode = 2;
      report.guardFailures.push(
        "apply exige la huella del esquema que devuelve el dry-run sobre ESTA BD (ha cambiado o falta)",
      );
      await trx.rollback();
      return report;
    }

    // P2-1 · lista de torneos que se borrarán (se informa ANTES de la tabla de conteos).
    report.tournaments = await listTournaments(trx);
    for (const t of report.tournaments) {
      log(
        `  TORNEO ${t.id} «${t.name}» estado=${t.state} entries=${t.entries} batallas=${t.battles}` +
          (t.stuck ? "  ⚠ ATASCADO (running sin batallas en curso ni jobs activos): se borra" : "") +
          (!t.terminal && !t.stuck ? "  ⚠ NO TERMINAL: se borra" : ""),
      );
    }

    const [{ m }] = (await trx.raw(`SELECT coalesce(max(id), 0)::bigint AS m FROM audit_log`)).rows;
    const auditMax = Number(m);
    report.before = await snapshot(trx, auditMax);
    const orphansBefore = await logicalRefs(trx);
    const frozenBefore = await frozenCount(trx);

    // Batallas que se borran (con o sin replay_ref): sólo su recuento y el sha256 de la lista entran en la huella y
    // en la marca; los ficheros de replay NO se tocan aquí.
    const battles = await rows<{ id: string; replay_ref: string | null }>(
      trx,
      `SELECT id::text AS id, replay_ref FROM battles ORDER BY id`,
    );
    const ids = battles.map((b) => b.id);
    report.battles = {
      total: battles.length,
      withReplayRef: battles.filter((b) => b.replay_ref).length,
      idsSha256: createHash("sha256").update(ids.join(",")).digest("hex"),
    };
    const idList = async (sql: string) => (await rows<{ id: string }>(trx, sql)).map((r) => r.id);
    report.planFingerprint = planFingerprintOf(report.fingerprint, report.before, ids, {
      tournaments: await idList(`SELECT id::text AS id FROM tournaments`),
      matches: await idList(`SELECT id::text AS id FROM matches`),
      entries: await idList(`SELECT id::text AS id FROM entries`),
    });
    if (opts.mode === "apply" && opts.confirmPlan !== undefined && opts.confirmPlan !== report.planFingerprint) {
      report.status = "CONFIRM_MISSING";
      report.exitCode = 2;
      report.guardFailures.push(
        "la huella del plan cambió desde el dry-run (hay filas nuevas o distintas): repite el dry-run y vuelve a confirmar",
      );
      await trx.rollback();
      return report;
    }

    await opts.testHooks?.afterLock?.();

    report.deleted = {};
    for (const step of steps) {
      const r = await trx.raw(step.sql);
      report.deleted[step.table] = (report.deleted[step.table] ?? 0) + (r.rowCount ?? 0);
      log(`  DELETE ${step.table}: ${r.rowCount ?? 0}`);
    }
    for (const sql of opts.extraSql ?? []) await trx.raw(sql);

    // Marca de una sola ejecución. SÓLO en apply (P2-3): en dry-run ni siquiera se inserta, para
    // no consumir identidad de audit_log (un INSERT deshecho deja hueco en la secuencia).
    if (opts.mode === "apply")
      await trx("audit_log").insert({
        actor_id: opts.marker?.actorId ?? null,
        action: AUDIT_ACTION,
        target: AUDIT_TARGET,
        detail: JSON.stringify({
          ...(opts.marker?.detail ?? {}),
          scriptVersion: SCRIPT_VERSION,
          fingerprint: report.fingerprint,
          planFingerprint: report.planFingerprint,
          deleted: report.deleted,
          before: Object.fromEntries(Object.entries(report.before).map(([t, s]) => [t, s.count])),
          battles: report.battles,
        }),
      });

    // ---------------------------------------------------------- verificación EN la transacción
    report.after = await snapshot(trx, auditMax);
    const verify = diffStates(report.before, report.after, opts.mode === "apply" ? 1 : 0);
    const declared = await declaredOrphans(trx);
    const logical = await logicalRefs(trx);
    report.orphans = { ...declared, ...logical };
    for (const [k, n] of Object.entries(declared)) if (n !== 0) verify.push(`huérfanos FK ${k}: ${n}`);
    for (const ref of LOGICAL_REFERENCES) {
      const n = logical[ref.name];
      if (ref.mustBeZero && n !== 0) verify.push(`huérfanos lógicos ${ref.name}: ${n}`);
      if (!ref.mustBeZero && n > orphansBefore[ref.name]) {
        verify.push(`huérfanos lógicos ${ref.name}: ${orphansBefore[ref.name]} → ${n} (aumentan)`);
      }
    }
    const unvalidated = await unvalidatedConstraints(trx);
    if (unvalidated.length) verify.push(`restricciones NOT VALID: ${unvalidated.join(", ")}`);
    const frozenAfter = await frozenCount(trx);
    report.frozenVersions = { before: frozenBefore, after: frozenAfter };
    if (frozenAfter !== frozenBefore) verify.push(`versiones frozen ${frozenBefore} → ${frozenAfter}`);
    if ((await schemaFingerprint(trx)) !== report.fingerprint) verify.push("el esquema cambió durante el reset");
    report.historical = await historicalRefs(trx);
    report.verifyFailures = verify;

    if (verify.length) {
      report.status = "VERIFY_FAILED";
      report.exitCode = 1;
      await trx.rollback();
      return report;
    }

    if (opts.mode !== "apply") {
      await trx.rollback();
      report.status = "DRY_RUN_OK";
      report.exitCode = 0;
      return report;
    }

    // Última escritura de quien llama (orden y auditoría), en la MISMA transacción: si lanza, ROLLBACK.
    if (opts.beforeCommit) await opts.beforeCommit(trx, report);

    // A partir de aquí el estado puede haber cambiado: cualquier fallo es 4, nunca 1.
    committing = true;
    await (opts.testHooks?.commit ? opts.testHooks.commit(trx) : trx.commit());
    committed = true;
  } catch (err) {
    if (committing && !committed) {
      // COMMIT que lanza: pudo confirmarse en el servidor y perderse la respuesta (conexión
      // cortada). Estado DESCONOCIDO: exit 4, comprobar la marca en audit_log.
      if (!trx.isCompleted()) await trx.rollback().catch(() => {});
      report.status = "COMMIT_UNKNOWN";
      report.exitCode = 4;
      report.error = `COMMIT con resultado desconocido: ${(err as Error).message}. Comprobar la marca ${AUDIT_ACTION} en audit_log; STOP`;
      return report;
    }
    if (!trx.isCompleted()) await trx.rollback().catch(() => {});
    report.status = "ERROR";
    report.exitCode = 1;
    report.error = (err as Error).message;
    report.errorReason = plainReason(err);
    return report;
  }

  try {
    await opts.testHooks?.afterCommit?.();
  } catch (err) {
    report.warnings.push(`afterCommit: ${(err as Error).message}`);
  }

  // ---------------------------------------------------------- verificación DESPUÉS del COMMIT
  const post: string[] = [];
  const changedVolatile: string[] = [];
  try {
    await db.transaction(async (t2) => {
      await t2.raw("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      if (!(await alreadyApplied(t2))) post.push("la marca de audit_log no está tras el COMMIT");
      const [{ m }] = (await t2.raw(`SELECT coalesce(max(id), 0)::bigint AS m FROM audit_log`)).rows;
      const now = await snapshot(t2, Number(m));
      for (const [table, spec] of Object.entries(INVENTORY)) {
        if ((spec.klass === "RESET" || spec.klass === "REVIEW_EMPTY") && now[table].count !== 0) {
          post.push(`${table}: ${now[table].count} filas tras el COMMIT`);
        }
        if (spec.klass === "PARTIAL" && now[table].resetCount !== 0) post.push(`${table}: subconjunto RESET no vacío`);
        if (spec.klass === "PRESERVE" && table !== "audit_log" && now[table].hash !== report.after![table].hash) {
          (spec.volatile ? changedVolatile : post).push(`${table}: cambió tras el COMMIT (actividad concurrente)`);
        }
      }
      for (const [k, n] of Object.entries(await declaredOrphans(t2))) if (n) post.push(`huérfanos FK ${k}: ${n}`);
      const logical = await logicalRefs(t2);
      for (const ref of LOGICAL_REFERENCES) if (ref.mustBeZero && logical[ref.name]) post.push(`huérfanos ${ref.name}`);
      const unv = await unvalidatedConstraints(t2);
      if (unv.length) post.push(`restricciones NOT VALID: ${unv.join(", ")}`);
      if ((await frozenCount(t2)) !== report.frozenVersions!.before) post.push("versiones frozen cambiaron");
    });
  } catch (err) {
    post.push(`verificación post-COMMIT no pudo completarse: ${(err as Error).message}`);
  }
  report.postCommit = { failures: post, changedVolatile };
  if (post.length) {
    report.status = "POST_COMMIT_FAILED";
    report.exitCode = 4;
  } else {
    report.status = "APPLIED";
    report.exitCode = 0;
  }
  return report;
}

/** ¿Ya se aplicó el reset (marca en audit_log)? Para el estado de la web y del CLI. */
export async function resetAlreadyApplied(db: Knex | Knex.Transaction): Promise<boolean> {
  return alreadyApplied(db);
}
