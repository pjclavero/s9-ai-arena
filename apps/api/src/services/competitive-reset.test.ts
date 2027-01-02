/**
 * PRE_0_5_COMPETITIVE_RESET · librería del reset (de #295, integrada por ADM-7 en services/competitive-reset.ts)
 * contra PostgreSQL REAL.
 *
 * Fixture con filas en TODAS las tablas del esquema del código (001…035) salvo las REVIEW (achievements y
 * replay_artifacts, que deben estar vacías):
 *  1. el dry-run no cambia nada (hash de TODA la BD calculado aquí, no por la librería);
 *  2. guardas: batalla running, job activo, torneo running, emisión activa, achievements o replays S9R/1 con filas,
 *     tabla sin clasificar, FK desde una conservada, esquema inesperado, tipo de job desconocido, sin confirmación o
 *     con la huella (del esquema o del PLAN) cambiada;
 *  3. MUTANTES del plan (olvidar una tabla derivada, borrar versiones, descongelar, tocar credenciales, retirar
 *     bots…): todos acaban en VERIFY_FAILED con ROLLBACK (BD intacta);
 *  4. apply deja RESET a 0 y PRESERVE intacto (hash independiente), versiones frozen frozen;
 *  5. una segunda ejecución se rechaza (exit 3) sin tocar nada;
 *  6. fallos alrededor del COMMIT (resultado desconocido, verificación posterior) dan 4.
 * Los ficheros de replay NO los toca la librería (ADM-7: nunca `rm` directo): ese bloque de #295 se retiró.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { createDb, type Db } from "../db/connection.js";
import { MIGRATIONS, migrateToLatest } from "../db/migrations.js";
import {
  AUDIT_ACTION,
  EXPECTED_MIGRATIONS,
  INVENTORY,
  RESET_STEPS,
  runReset,
  type ResetReport,
} from "./competitive-reset.js";
import { claimBuildJob } from "../../../bot-manager/src/build-worker.js";

let h: TestDbHandle;

const id = () => randomUUID();
const U1 = id();
const U2 = id();
const TEAM = id();
const B1 = id();
const B2 = id();
const B3 = id();
const T1 = id();
const T2 = id();
const T3 = id();
const M1 = id();
const BA1 = id();
const BA2 = id();
const BA3 = id();
const BA4 = id();

const RESET_TABLES = Object.entries(INVENTORY)
  .filter(([, s]) => s.klass === "RESET")
  .map(([t]) => t);
const PRESERVE_TABLES = Object.entries(INVENTORY)
  .filter(([, s]) => s.klass === "PRESERVE")
  .map(([t]) => t);

async function seed(db: Db): Promise<void> {
  await db("users").insert([
    { id: U1, email: "u1@example.test", password_hash: "x", display_name: "U1" },
    { id: U2, email: "u2@example.test", password_hash: "x", display_name: "U2" },
  ]);
  await db("user_roles").insert([
    { user_id: U1, role: "admin" },
    { user_id: U2, role: "user" },
  ]);
  const S1 = id();
  await db("sessions").insert({
    id: S1,
    user_id: U1,
    refresh_token_hash: "h1",
    expires_at: new Date(Date.now() + 86400e3),
  });
  await db("session_refresh_tokens").insert({ session_id: S1, token_hash: "h1" });
  await db("password_resets").insert({ user_id: U2, token_hash: "p", expires_at: new Date(Date.now() + 3600e3) });
  await db("pending_accounts").insert({ email: "p1@example.test", display_name: "P1", created_by: U1 });
  await db("api_usage").insert({ actor_key: "ip:1", route: "login", window_start: new Date(0), count: 2 });
  await db("teams").insert({ id: TEAM, name: "Equipo", captain_id: U1 });
  await db("team_members").insert([
    { team_id: TEAM, user_id: U1, role: "captain" },
    { team_id: TEAM, user_id: U2, role: "member" },
  ]);
  await db("team_invitations").insert({
    team_id: TEAM,
    email: "i1@example.test",
    code_hash: "0".repeat(64),
    invited_by: U1,
    expires_at: new Date(Date.now() + 86400e3),
  });
  await db("championships").insert({ season_id: "season-1", name: "Copa", participant_kind: "bot" });
  await db("catalog_versions").insert({ catalog_version: "c1", module_count: 1 });
  await db("module_definitions").insert({
    catalog_version: "c1",
    module_id: "gun",
    module_version: 1,
    category: "weapon",
    definition: JSON.stringify({}),
    content_hash: "ch",
  });
  await db("rulesets").insert({ id: "r1", name: "R1", budget_credits: 1000 });
  await db("maps").insert({ id: "m1", name: "Mapa", created_by: U1 });
  await db("map_versions").insert({ map_id: "m1", version: 1, state: "published", content: JSON.stringify({}) });
  await db("bots").insert([
    { id: B1, name: "b1", owner_id: U1, team_id: TEAM },
    { id: B2, name: "b2", owner_id: U2, team_id: TEAM },
    { id: B3, name: "b3", owner_id: U1, retired_at: new Date() },
  ]);
  const L1 = id();
  for (const [lid, bot] of [
    [L1, B1],
    [id(), B2],
    [id(), B3],
  ]) {
    await db("bot_loadouts").insert({
      id: lid,
      bot_id: bot,
      revision: 1,
      catalog_version: "c1",
      chassis: "light",
      modules: JSON.stringify([]),
    });
  }
  await db("loadout_modules").insert({
    loadout_id: L1,
    slot: "s1",
    catalog_version: "c1",
    module_id: "gun",
    module_version: 1,
  });
  const ver = (bot: string, version: number, state: string) => ({
    bot_id: bot,
    version,
    state,
    runtime: "python",
    loadout_revision: 1,
    source: Buffer.from(`print(${version})`),
    source_filename: "main.py",
  });
  await db("bot_versions").insert([
    ver(B1, 1, "frozen"),
    ver(B1, 2, "draft"),
    ver(B2, 1, "frozen"),
    ver(B2, 2, "published"),
    ver(B3, 1, "validated"),
  ]);
  const BUILD = id();
  await db("builds").insert({ id: BUILD, bot_id: B1, version: 1, status: "passed", artifact_hash: "ah" });
  await db("artifacts").insert({ build_id: BUILD, hash: "ah", storage_ref: "db", bytes: Buffer.from("artefacto") });
  await db("security_findings").insert({
    kind: "protocol_abuse",
    bot_id: B1,
    version: 1,
    severity: "low",
    detail: "d",
  });

  await db("tournaments").insert([
    {
      id: T1,
      name: "T1",
      format: "teams",
      mode: "team_deathmatch",
      ruleset_id: "r1",
      state: "finished",
      created_by: U1,
    },
    { id: T2, name: "T2", format: "league", mode: "deathmatch", ruleset_id: "r1", state: "open", created_by: U1 },
    { id: T3, name: "T3", format: "league", mode: "deathmatch", ruleset_id: "r1", state: "cancelled", created_by: U2 },
  ]);
  await db("tournaments").where({ id: T1 }).update({ champion_bot_id: B1 });
  await db("entries").insert([
    { tournament_id: T1, bot_id: B1, version: 1, loadout_revision: 1, frozen: true, team_id: TEAM },
    { tournament_id: T1, bot_id: B2, version: 1, loadout_revision: 1, frozen: true, team_id: TEAM },
    { tournament_id: T2, bot_id: B1, version: 1, loadout_revision: 1, frozen: true },
  ]);
  await db("team_entry_consents").insert({ tournament_id: T1, bot_id: B2, team_id: TEAM, version: 1, owner_id: U2 });
  await db("matches").insert({ id: M1, tournament_id: T1, state: "finished", slot: "F", winner_bot_id: B1 });
  const battle = (bid: string, extra: Record<string, unknown>) => ({
    id: bid,
    mode: "deathmatch",
    ruleset_id: "r1",
    map_id: "m1",
    map_version: 1,
    ...extra,
  });
  await db("battles").insert([
    battle(BA1, {
      tournament_id: T1,
      match_id: M1,
      status: "finished",
      official: true,
      replay_ref: `legacy/${BA1}.replay`,
      replay_hash: "rh",
    }),
    battle(BA2, { status: "finished", replay_ref: `legacy/${BA2}.replay` }),
    battle(BA3, { status: "scheduled" }),
    battle(BA4, { status: "failed", failure_kind: "infrastructure" }),
  ]);
  await db("participants").insert([
    { battle_id: BA1, bot_id: B1, version: 1, team: "A", outcome: "win", cpu_ms: 10 },
    { battle_id: BA1, bot_id: B2, version: 1, team: "B", outcome: "loss" },
    { battle_id: BA2, bot_id: B1, version: 1, team: "A", outcome: "draw" },
    { battle_id: BA2, bot_id: B3, version: 1, team: "B", outcome: "draw" },
  ]);
  await db("battle_stats").insert({ battle_id: BA1, bot_id: B1, stats: JSON.stringify({ kills: 1 }) });
  await db("rating_events").insert({
    battle_id: BA1,
    bot_id: B1,
    bot_version: 1,
    season_id: "season-1",
    mode: "deathmatch",
    k: 24,
    rating_before: 1500,
    delta: 12,
    rating_after: 1512,
  });
  await db("ratings").insert({ bot_id: B1, season_id: "season-1", mode: "deathmatch", rating: 1512, wins: 1 });
  await db("standings").insert({ season_id: "season-1", mode: "deathmatch", bot_id: B1, rank: 1, rating: 1512 });
  // v1x:C · 041
  const version = { scope: "bot_version", subject_id: `${B1}@1`, season_id: "season-1", mode: "deathmatch" };
  await db("scoped_ratings").insert({
    ...version,
    bot_id: B1,
    bot_version: 1,
    base: 1000,
    base_policy: "reset",
    rating: 1012,
    wins: 1,
  });
  await db("scoped_rating_events").insert({
    ...version,
    battle_id: BA1,
    bot_id: B1,
    bot_version: 1,
    score: 1,
    k: 24,
    rating_before: 1000,
    delta: 12,
    rating_after: 1012,
  });
  const profile = JSON.stringify({ initial: 1000, k: 24, carry: { policy: "reset" }, formula: "elo_v1" });
  const [{ id: profileId }] = await db("rating_profiles").insert({ name: "Perfil", body: profile }).returning("id");
  await db("rating_season_profiles").insert({ season_id: "season-1", profile_id: profileId, body: profile });
  await db("jobs").insert([
    { kind: "run_battle", status: "done", payload: JSON.stringify({ battleId: BA1 }), dedupe_key: `run_battle:${BA1}` },
    { kind: "update_standings", status: "done", payload: JSON.stringify({ battleId: BA1 }) },
    { kind: "generate_schedule", status: "failed", payload: JSON.stringify({ tournamentId: T1 }) },
    { kind: "process_result", status: "needs_review", payload: JSON.stringify({ battleId: BA4 }) },
    { kind: "tournament_dry_run", status: "done", payload: JSON.stringify({ tournamentId: T2 }) },
    { kind: "bot_build", status: "done", payload: JSON.stringify({ botId: B1, version: 1 }) },
    { kind: "bot_build", status: "needs_review", payload: JSON.stringify({ botId: B3, version: 1 }) },
  ]);
  await db("audit_log").insert([
    { actor_id: U1, action: "battle.create", target: `battle:${BA1}` },
    { actor_id: U1, action: "tournament.create", target: `tournament:${T1}` },
    { actor_id: U1, action: "bot.publish", target: `bot:${B1}` },
  ]);
  await db("streaming_credentials").insert({
    platform: "youtube",
    sealed: JSON.stringify({ v: 1, ct: "sobre" }),
    key_id: "0123456789abcdef",
    last4: "ABCD",
    sealed_backup: JSON.stringify({ v: 1, ct: "sobre2" }),
  });
  await db("streaming_ingests").insert({ platform: "youtube", primary_ingest_url: "rtmps://a.example.test/live2" });
  await db("streaming_settings").where({ id: 1 }).update({ enabled: true, version: 3 });
  await db("app_runtime_settings").insert({ id: 1, public_spectate_enabled: true, public_replays_enabled: true });
  // v1x:D · alineaciones (042): una fila en cada tabla.
  const LINEUP = { starters: JSON.stringify([{ slot: 1, bot: { botId: B1, version: 1 } }]) };
  await db("tournament_roster_policies").insert({ tournament_id: T1, policy: JSON.stringify({ policy: "closed" }) });
  await db("tournament_reserves").insert({ tournament_id: T1, team_id: TEAM, bot_id: B3, version: 1, position: 1 });
  await db("tournament_bot_versions").insert({ tournament_id: T1, team_id: TEAM, bot_id: B2, version: 2 });
  await db("match_lineup_windows").insert({
    match_id: M1,
    tournament_id: T1,
    starts_at: new Date(0),
    lock_at: new Date(0),
  });
  await db("team_lineups").insert({ tournament_id: T1, team_id: TEAM, match_id: M1, ...LINEUP });
  await db("battle_lineups").insert({ battle_id: BA1, team_id: TEAM, ...LINEUP });
  await db("team_lineup_presets").insert({ team_id: TEAM, name: "Defensiva", starters: JSON.stringify([B1]) });
  await db("lineup_history").insert({ tournament_id: T1, team_id: TEAM, actor_id: U1, action: "default_saved" });
  // 023-035 (V1): una fila en cada tabla nueva (las de una fila ya las crea su migración).
  await db("tournament_invitations").insert({ tournament_id: T2, token_sha256: "ab".repeat(32), created_by: U1 });
  // v1x:B · reglas de puntos de un torneo (las plantillas las siembra la 040).
  const rules = await db("rule_template_versions").first();
  await db("tournament_rules").insert({
    tournament_id: T2,
    template_id: rules.template_id,
    template_version: rules.version,
    scoring: JSON.stringify(rules.scoring),
  });
  await db("tournament_champion_events").insert({
    tournament_id: T2,
    status: "ratified",
    previous_id: B1,
    champion_id: B1,
    reason: "x",
  });
  await db("system_settings").insert({ key: "replays.janitor.enabled", value: JSON.stringify(false), updated_by: U1 });
  const [op] = await db("admin_operations").insert({ kind: "system.noop", status: "pending" }).returning("id");
  await db("admin_operations").where({ id: op.id }).update({ status: "cancelled", finished_at: db.fn.now() });
  await db("admin_recovery_kits").insert({ user_id: U1, kit_hash: "$argon2id$v=19$m=1,t=1,p=1$x$y" });
  await db("replay_janitor_state").insert({ owner: "replay-service:test:1" });
  await db("replay_cleanup_plans").insert({
    expires_at: new Date(Date.now() + 600e3),
    policy: JSON.stringify({}),
    policy_hash: "cd".repeat(32),
    battle_ids: JSON.stringify([BA2]),
    ids_sha256: "ef".repeat(32),
    total: 1,
    bytes: 10,
  });
  // v1x:F · memoria (044): lo aprendido en BA1 sobrevive al reset aunque su batalla se borre.
  await db("memory_tournament_policies").insert({ tournament_id: T2, policy: JSON.stringify({ enabled: true }) });
  await db("memory_battles").insert({
    battle_id: BA1,
    context: `official:${T1}`,
    policy: JSON.stringify({}),
    bots: JSON.stringify([]),
  });
  // v2x:H · catálogo de ensayo (046): la copia de la práctica se va con ella; la variante y el vehículo se quedan.
  const [variant] = await db("trial_catalogs").insert({ owner_id: U1, name: "v" }).returning("id");
  await db("trial_catalog_versions").insert({
    catalog_id: variant.id,
    version: 1,
    content: JSON.stringify({ profile: "trial" }),
  });
  await db("bot_vehicles").insert({
    bot_id: B1,
    revision: 1,
    catalog_id: variant.id,
    catalog_version: 1,
    config: JSON.stringify({}),
  });
  await db("battle_systems").insert({ battle_id: BA3, input: JSON.stringify({}), hash: "0".repeat(64) });
  const [space] = await db("memory_spaces")
    .insert({
      scope: "bot_version",
      subject_id: `${B1}@1`,
      context: `official:${T1}`,
      owner_id: U1,
      bot_id: B1,
      bot_version: 1,
      last_n: 1,
    })
    .returning("id");
  await db("memory_snapshots").insert({
    space_id: space.id,
    n: 1,
    kind: "battle",
    memory_schema: "v1",
    data: Buffer.from("x"),
    ops: Buffer.from("x"),
    bytes: 2,
    stored_bytes: 2,
    sha256: "0".repeat(64),
    battle_id: BA1,
  });
  await db("memory_journal").insert({
    battle_id: BA1,
    bot_id: B1,
    version: 1,
    owner_id: U1,
    context: `official:${T1}`,
    individual: "saved",
  });
  await db("backup_executor_state").update({ executor: "backup-executor:test:1", heartbeat_at: db.fn.now() });
  await db("service_heartbeats").insert({ service: "tournament-worker" });
  // v1x:E (043) · mapas y despliegue.
  await db("formations").insert({ owner_id: U1, name: "F", shape: "line", slots: "[]" });
  await db("tournament_map_policies").insert({
    tournament_id: T1,
    config: "{}",
    nonce: "12".repeat(32),
    commitment: "34".repeat(32),
  });
  await db("tournament_setups").insert({ tournament_id: T1, participant_id: B1, preferences: "{}", formations: "{}" });
  await db("map_decisions").insert({ match_id: M1, game_index: 1, decision: "{}" });
  await db("battle_deployments").insert({ battle_id: BA1, deployment: "{}" });
  await db("streaming_sessions").insert([
    {
      state: "stopped",
      mode: "record",
      target_kind: "battle",
      target_id: BA1,
      config: JSON.stringify({}),
      stopped_at: new Date(),
    },
    {
      state: "failed",
      mode: "rtmps",
      target_kind: "tournament",
      target_id: T1,
      config: JSON.stringify({}),
      stopped_at: new Date(),
    },
    { state: "stopped", mode: "record", config: JSON.stringify({ director: true }), stopped_at: new Date() },
  ]);
}

/** Hash de TODA la BD calculado por el test (independiente del script): tabla → "n:md5". */
async function dbHash(): Promise<Record<string, string>> {
  const tables = (
    await h.db.raw(`SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)
  ).rows.map((r: { t: string }) => r.t);
  const out: Record<string, string> = {};
  for (const t of tables.sort()) {
    const [r] = (
      await h.db.raw(
        `SELECT count(*)::int AS n, md5(coalesce(string_agg(md5(x::text), ',' ORDER BY md5(x::text)), '')) AS m FROM "${t}" x`,
      )
    ).rows;
    out[t] = `${r.n}:${r.m}`;
  }
  return out;
}

/** BD NUEVA en el mismo servidor, migrada y sembrada igual: para escenarios que aplican el reset. */
async function freshDb(): Promise<{ db: Db; url: string; drop: () => Promise<void> }> {
  const name = `reset_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await h.db.raw(`CREATE DATABASE "${name}"`);
  const u = new URL(h.url);
  u.pathname = `/${name}`;
  const db = createDb(u.toString());
  await migrateToLatest(db);
  await seed(db);
  return {
    db,
    url: u.toString(),
    drop: async () => {
      await db.destroy();
      await h.db.raw(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    },
  };
}

async function marks(db: Db): Promise<number> {
  return (await db.raw(`SELECT count(*)::int AS n FROM audit_log WHERE action = ?`, [AUDIT_ACTION])).rows[0].n;
}

async function fingerprint(): Promise<string> {
  const r = await runReset(h.db, { mode: "dry-run" });
  expect(r.status).toBe("DRY_RUN_OK");
  return r.fingerprint!;
}

beforeAll(async () => {
  h = await startTestDb();
  await seed(h.db);
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

describe("pre-0.5 competitive reset · inventario", () => {
  it("[RESET_INVENTARIO] el inventario cubre exactamente las tablas del esquema del código y el plan sólo toca RESET/PARTIAL", async () => {
    const tables = (
      await h.db.raw(`SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)
    ).rows
      .map((r: { t: string }) => r.t)
      .sort();
    expect(Object.keys(INVENTORY).sort()).toEqual(tables);
    expect(EXPECTED_MIGRATIONS).toEqual((await h.db("knex_migrations").orderBy("id")).map((r) => r.name));
    expect(EXPECTED_MIGRATIONS).toEqual(MIGRATIONS.map((m) => m.name));
    // ADM-7 · orden por FK del plan consolidado (apartado 3), con las invitaciones (026) antes que sus torneos.
    expect(RESET_STEPS.map((x) => x.table)).toEqual([
      "jobs",
      "streaming_sessions",
      "rating_events",
      "scoped_rating_events",
      "battle_stats",
      "participants",
      // v1x:D · alineaciones (042): antes que sus batallas, enfrentamientos y torneos.
      "battle_lineups",
      // v1x:E (043)
      "lineup_history",
      "team_lineups",
      "match_lineup_windows",
      "battle_deployments",
      "memory_battles",
      "battle_systems",
      "battles",
      "map_decisions",
      "matches",
      "tournament_bot_versions",
      "tournament_reserves",
      "tournament_roster_policies",
      "team_entry_consents",
      "tournament_invitations",
      "tournament_setups",
      "tournament_map_policies",
      "entries",
      "tournament_rules",
      "memory_tournament_policies",
      "tournaments",
      "ratings",
      "scoped_ratings",
      "standings",
    ]);
    for (const step of RESET_STEPS) expect(["RESET", "PARTIAL"]).toContain(INVENTORY[step.table].klass);
    // Toda tabla RESET se borra con su paso o declara con qué tabla cae.
    const own = new Set(RESET_STEPS.map((x) => x.table));
    expect(RESET_TABLES.filter((t) => own.has(t) === (INVENTORY[t].cascadeFrom !== undefined))).toEqual([]);
    for (const t of RESET_TABLES) if (INVENTORY[t].cascadeFrom) expect(own).toContain(INVENTORY[t].cascadeFrom);
    // Las tablas derivadas del historial competitivo están TODAS en RESET.
    for (const t of ["battles", "participants", "battle_stats", "rating_events", "ratings", "standings", "matches"]) {
      expect(INVENTORY[t].klass).toBe("RESET");
    }
    for (const t of [
      "users",
      "bots",
      "bot_versions",
      "bot_loadouts",
      "teams",
      "team_members",
      "maps",
      "audit_log",
      "admin_operations",
      "system_settings",
      "install_state",
      "maintenance_state",
    ]) {
      expect(INVENTORY[t].klass).toBe("PRESERVE");
    }
  });

  it("la fixture tiene filas en todas las tablas salvo las REVIEW (achievements, replay_artifacts)", async () => {
    for (const t of Object.keys(INVENTORY)) {
      const [{ n }] = (await h.db.raw(`SELECT count(*)::int AS n FROM "${t}"`)).rows;
      if (INVENTORY[t].klass === "REVIEW_EMPTY") expect(n, t).toBe(0);
      else expect(n, t).toBeGreaterThan(0);
    }
  });
});

describe("pre-0.5 competitive reset · dry-run y guardas", () => {
  it("[RESET_DRYRUN] el dry-run informa antes/después, la huella del plan y no cambia NADA", async () => {
    const before = await dbHash();
    const r = await runReset(h.db, { mode: "dry-run" });
    expect(r.status).toBe("DRY_RUN_OK");
    expect(r.exitCode).toBe(0);
    expect(r.fingerprint).toMatch(/^s9fp-[0-9a-f]{32}$/);
    expect(r.planFingerprint).toMatch(/^s9rp-[0-9a-f]{32}$/);
    // Determinista: otro dry-run sobre los mismos datos da la MISMA huella del plan.
    expect((await runReset(h.db, { mode: "dry-run" })).planFingerprint).toBe(r.planFingerprint);
    for (const t of RESET_TABLES) {
      expect(r.after![t].count, t).toBe(0);
      expect(r.before![t].count, t).toBeGreaterThan(0);
    }
    expect(r.after!.jobs.count).toBe(2);
    expect(r.after!.streaming_sessions.count).toBe(1);
    expect(r.frozenVersions).toEqual({ before: 2, after: 2 });
    expect(r.battles).toMatchObject({ total: 4, withReplayRef: 2 });
    expect(r.historical!["audit_log.target battle:<id> sin batalla"]).toBe(1);
    // P2-1 · lista de torneos que se borran, con entries y batallas.
    const listed = [...r.tournaments!].sort((a, b) => a.name.localeCompare(b.name));
    expect(listed.map((t) => [t.name, t.state, t.entries, t.battles, t.terminal, t.stuck])).toEqual([
      ["T1", "finished", 2, 1, true, false],
      ["T2", "open", 1, 0, false, false],
      ["T3", "cancelled", 0, 0, true, false],
    ]);
    expect(await dbHash()).toEqual(before);
  });

  it("P2-3 · el dry-run no consume identidad de audit_log", async () => {
    const before = await dbHash();
    const seqBefore = (await h.db.raw(`SELECT last_value, is_called FROM audit_log_id_seq`)).rows[0];
    const r = await runReset(h.db, { mode: "dry-run" });
    expect(r.status).toBe("DRY_RUN_OK");
    expect((await h.db.raw(`SELECT last_value, is_called FROM audit_log_id_seq`)).rows[0]).toEqual(seqBefore);
    expect(await dbHash()).toEqual(before);
  });

  it("P2-1 · un torneo `running` SIN nada vivo (atascado) no aborta: se lista como atascado y se borra", async () => {
    await h.db.raw(`UPDATE tournaments SET state = 'running' WHERE id = '${T2}'`);
    await h.db.raw(`UPDATE matches SET state = 'running' WHERE id = '${M1}'`);
    try {
      const before = await dbHash();
      const logs: string[] = [];
      const r = await runReset(h.db, { mode: "dry-run", log: (l) => logs.push(l) });
      expect(r.status, r.guardFailures.join()).toBe("DRY_RUN_OK");
      const t2 = r.tournaments!.find((t) => t.id === T2)!;
      expect(t2).toMatchObject({ state: "running", stuck: true, terminal: false, liveBattles: 0, activeJobs: 0 });
      expect(logs.join("\n")).toMatch(new RegExp(`TORNEO ${T2} «T2» estado=running entries=1 batallas=0 .*ATASCADO`));
      expect(r.deleted!.tournaments).toBe(3);
      expect(r.after!.matches.count).toBe(0);
      expect(await dbHash()).toEqual(before);
    } finally {
      await h.db.raw(`UPDATE matches SET state = 'finished' WHERE id = '${M1}'`);
      await h.db.raw(`UPDATE tournaments SET state = 'open' WHERE id = '${T2}'`);
    }
  });

  // ADM-7 (revisión de #359, F3) · mientras dura la transacción del reset el bot-manager NO puede reclamar un build:
  // `jobs` está en EXCLUSIVE y el UPDATE de `claimBuildJob` espera; al terminar, vuelve a poder.
  it("[RESET_BOTMANAGER_BLOQUEADO] durante el reset claimBuildJob espera (no reclama); después sí", async () => {
    const [job] = await h
      .db("jobs")
      .insert({ kind: "bot_build", status: "queued", payload: JSON.stringify({ botId: B1, version: 1 }) })
      .returning("id");
    let during: string | null = null;
    try {
      const before = await dbHash();
      const r = await runReset(h.db, {
        mode: "dry-run",
        allowQueuedJobs: true,
        testHooks: {
          afterLock: async () => {
            try {
              await h.db.transaction(async (t) => {
                await t.raw(`SET LOCAL lock_timeout = '300ms'`);
                await claimBuildJob(t, { workerId: "adm7-bm" });
              });
              during = "reclamado";
            } catch (err) {
              during = (err as Error).message;
            }
          },
        },
      });
      expect(r.status, r.guardFailures.join()).toBe("DRY_RUN_OK");
      expect(during).toMatch(/lock timeout/i);
      expect(await dbHash()).toEqual(before);
      expect((await claimBuildJob(h.db, { workerId: "adm7-bm" }))?.id).toBe(job.id);
    } finally {
      await h.db("jobs").where({ id: job.id }).del();
    }
  });

  it("M7 · durante el reset las tablas a borrar están bloqueadas (EXCLUSIVE) para otras conexiones", async () => {
    const seen: { locks: string[]; insertError: string | null } = { locks: [], insertError: null };
    const r = await runReset(h.db, {
      mode: "dry-run",
      testHooks: {
        afterLock: async () => {
          // Otra conexión del pool ve los bloqueos de la transacción del reset…
          seen.locks = (
            await h.db.raw(
              `SELECT c.relname AS t FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
                WHERE l.mode = 'ExclusiveLock' AND l.granted AND l.pid <> pg_backend_pid() ORDER BY 1`,
            )
          ).rows.map((x: { t: string }) => x.t);
          // …y una escritura en una tabla bloqueada tiene que esperar (aquí, agotar su lock_timeout).
          try {
            await h.db.transaction(async (t) => {
              await t.raw(`SET LOCAL lock_timeout = '300ms'`);
              await t.raw(`INSERT INTO jobs (kind, status) VALUES ('bot_build', 'done')`);
            });
          } catch (err) {
            seen.insertError = (err as Error).message;
          }
        },
      },
    });
    expect(r.status).toBe("DRY_RUN_OK");
    for (const t of ["battles", "tournaments", "entries", "jobs", "streaming_sessions", "ratings", "standings"]) {
      expect(seen.locks, t).toContain(t);
    }
    expect(seen.insertError).toMatch(/lock timeout/i);
    expect(await h.db("jobs").where({ kind: "bot_build" }).count({ n: "*" })).toEqual([{ n: "2" }]);
  });

  it("[RESET_PERMISOS] con el rol de la API: puede bloquear lo que bloquea, y el historial del campeón espera a su torneo", async () => {
    const api = await h.as("s9_api");
    const locked = Object.entries(INVENTORY)
      .filter(([, s]) => s.klass !== "PRESERVE" && !s.cascadeFrom)
      .map(([t]) => t);
    const { rows } = await api.raw(
      "SELECT t FROM unnest(?::text[]) AS t WHERE NOT has_table_privilege(quote_ident(t), 'UPDATE, DELETE')",
      [locked],
    );
    expect(rows).toEqual([]);

    let inserted: string | undefined;
    const before = await dbHash();
    const r = await runReset(api, {
      mode: "dry-run",
      testHooks: {
        afterLock: async () => {
          const event = { status: "ratified", previous_id: B1, champion_id: B1, reason: "a la vez" };
          inserted = await api
            .transaction(async (t) => {
              await t.raw("SET LOCAL lock_timeout = '300ms'");
              await t("tournament_champion_events").insert({ tournament_id: T2, ...event });
            })
            .then(
              () => "admitido",
              (e: { code?: string }) => e.code,
            );
        },
      },
    });
    expect(r.status, r.error).toBe("DRY_RUN_OK");
    expect(inserted).toBe("55P03");
    expect([r.before!.tournament_champion_events.count, r.after!.tournament_champion_events.count]).toEqual([1, 0]);
    expect(await dbHash()).toEqual(before);
  });

  it("[RESET_MOTIVO] sin permiso o con las tablas ocupadas, el motivo se dice en llano y sin SQL", async () => {
    const api = await h.as("s9_api");
    const reason = async () => {
      const r = await runReset(api, { mode: "dry-run" });
      expect(r.status).toBe("ERROR");
      expect(r.errorReason).not.toMatch(/LOCK|SELECT|DELETE/);
      return r.errorReason;
    };
    await h.db.raw("REVOKE DELETE ON battle_stats FROM s9_api");
    try {
      expect(await reason()).toMatch(/falta permiso en la base de datos sobre «battle_stats»/);
    } finally {
      await h.db.raw("GRANT DELETE ON battle_stats TO s9_api");
    }
    await h.db.transaction(async (t) => {
      await t.raw("LOCK TABLE battles IN ROW EXCLUSIVE MODE");
      expect(await reason()).toMatch(/otra operación tiene ocupados/);
    });
  }, 60_000);

  it("[RESET_CONFIRMACION] apply sin confirmación, o con la huella del esquema o del PLAN distinta, se rechaza sin tocar nada", async () => {
    const before = await dbHash();
    for (const confirm of [undefined, "", "s9fp-00000000000000000000000000000000"]) {
      const r = await runReset(h.db, { mode: "apply", confirm });
      expect(r.status).toBe("CONFIRM_MISSING");
      expect(r.exitCode).toBe(2);
    }
    const plan = (await runReset(h.db, { mode: "dry-run" })).planFingerprint!;
    // Una batalla nueva entre el dry-run y el apply cambia la huella del PLAN (no la del esquema).
    const mv = await h.db("map_versions").first();
    const [extra] = await h
      .db("battles")
      .insert({ mode: "deathmatch", ruleset_id: "r1", map_id: mv.map_id, map_version: mv.version, status: "finished" })
      .returning("id");
    try {
      const mid = await dbHash();
      const r = await runReset(h.db, { mode: "apply", confirm: await fingerprint(), confirmPlan: plan });
      expect(r.status).toBe("CONFIRM_MISSING");
      expect(r.guardFailures.join()).toMatch(/huella del plan cambió/);
      expect(await dbHash()).toEqual(mid);
    } finally {
      await h.db("battles").where({ id: extra.id }).del();
    }
    expect(await dbHash()).toEqual(before);
  });

  it("[RESET_COLA_EN_MANTENIMIENTO] allowQueuedJobs: los trabajos en cola no abortan (se borran); uno running sí", async () => {
    await h.db.raw(`UPDATE jobs SET status = 'queued' WHERE kind = 'update_standings'`);
    try {
      const before = await dbHash();
      expect((await runReset(h.db, { mode: "dry-run" })).status).toBe("GUARD_FAILED");
      const ok = await runReset(h.db, { mode: "dry-run", allowQueuedJobs: true });
      expect(ok.status, ok.guardFailures.join()).toBe("DRY_RUN_OK");
      expect(ok.after!.jobs.count).toBe(2);
      await h.db.raw(
        `UPDATE jobs SET status = 'running', locked_by = 'w', locked_at = now() WHERE kind = 'update_standings'`,
      );
      const bad = await runReset(h.db, { mode: "dry-run", allowQueuedJobs: true });
      expect(bad.status).toBe("GUARD_FAILED");
      expect(bad.guardFailures.join()).toMatch(/job\(s\) activos \(running\)/);
      await h.db.raw(
        `UPDATE jobs SET status = 'queued', locked_by = NULL, locked_at = NULL WHERE kind = 'update_standings'`,
      );
      expect(await dbHash()).toEqual(before);
    } finally {
      await h.db.raw(
        `UPDATE jobs SET status = 'done', locked_by = NULL, locked_at = NULL WHERE kind = 'update_standings'`,
      );
    }
  });

  const guardCases: { name: string; on: string; off: string; expect: RegExp }[] = [
    {
      name: "batalla running",
      on: `UPDATE battles SET status = 'running' WHERE id = '${BA3}'`,
      off: `UPDATE battles SET status = 'scheduled' WHERE id = '${BA3}'`,
      expect: /batalla\(s\) en 'running'/,
    },
    {
      name: "job activo",
      on: `UPDATE jobs SET status = 'queued' WHERE kind = 'update_standings'`,
      off: `UPDATE jobs SET status = 'done' WHERE kind = 'update_standings'`,
      expect: /job\(s\) activos/,
    },
    {
      name: "torneo running con una batalla en curso",
      on: `UPDATE tournaments SET state = 'running' WHERE id = '${T2}'; UPDATE battles SET tournament_id = '${T2}', status = 'running' WHERE id = '${BA3}'`,
      off: `UPDATE battles SET tournament_id = NULL, status = 'scheduled' WHERE id = '${BA3}'; UPDATE tournaments SET state = 'open' WHERE id = '${T2}'`,
      expect: /torneo «T2».*1 batalla\(s\) running/,
    },
    {
      name: "torneo con un job activo",
      on: `UPDATE jobs SET status = 'queued' WHERE kind = 'tournament_dry_run'`,
      off: `UPDATE jobs SET status = 'done' WHERE kind = 'tournament_dry_run'`,
      expect: /torneo «T2».*1 job\(s\) activos/,
    },
    {
      name: "partida running con su batalla en curso",
      on: `UPDATE matches SET state = 'running' WHERE id = '${M1}'; UPDATE battles SET status = 'running' WHERE id = '${BA1}'`,
      off: `UPDATE battles SET status = 'finished' WHERE id = '${BA1}'; UPDATE matches SET state = 'finished' WHERE id = '${M1}'`,
      expect: /batalla\(s\) en 'running'[\s\S]*torneo «T1»/,
    },
    {
      name: "emisión activa",
      on: `UPDATE streaming_sessions SET state = 'active', stopped_at = NULL WHERE target_kind IS NULL`,
      off: `UPDATE streaming_sessions SET state = 'stopped', stopped_at = now() WHERE target_kind IS NULL`,
      expect: /emisión\(es\) activa/,
    },
    {
      name: "achievements con filas",
      on: `INSERT INTO achievements (user_id, kind) VALUES ('${U1}', 'first_win')`,
      off: `DELETE FROM achievements`,
      expect: /achievements tiene 1/,
    },
    {
      name: "replays S9R/1 en replay_artifacts",
      on: `INSERT INTO replay_artifacts (battle_id, class, attempt, owner, recipe_path, recipe_sha256, recipe_bytes, chain_hash, ticks)
           VALUES ('${BA2}', 'practice', 0, 'w', 'x.s9r', '${"a".repeat(64)}', 10, 'c', 1)`,
      off: `DELETE FROM replay_artifacts`,
      expect: /replay_artifacts tiene 1 replay/,
    },
    {
      name: "tabla sin clasificar",
      on: `CREATE TABLE battle_cache (battle_id uuid REFERENCES battles(id) ON DELETE CASCADE)`,
      off: `DROP TABLE battle_cache`,
      expect: /SIN clasificar.*battle_cache/,
    },
    {
      name: "FK desde tabla conservada hacia una RESET",
      on: `ALTER TABLE security_findings ADD COLUMN battle_id uuid REFERENCES battles(id) ON DELETE CASCADE`,
      off: `ALTER TABLE security_findings DROP COLUMN battle_id`,
      expect: /security_findings.*→ battles/,
    },
    {
      name: "el historial del campeón deja de caer con su torneo",
      on: `ALTER TABLE tournament_champion_events DROP CONSTRAINT tournament_champion_events_tournament_id_fkey,
             ADD CONSTRAINT tournament_champion_events_tournament_id_fkey FOREIGN KEY (tournament_id) REFERENCES tournaments(id)`,
      off: `ALTER TABLE tournament_champion_events DROP CONSTRAINT tournament_champion_events_tournament_id_fkey,
             ADD CONSTRAINT tournament_champion_events_tournament_id_fkey FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE`,
      expect: /tournament_champion_events no cae con tournaments/,
    },
    {
      name: "tipo de job desconocido",
      on: `INSERT INTO jobs (kind, status) VALUES ('replay_reindex', 'done')`,
      off: `DELETE FROM jobs WHERE kind = 'replay_reindex'`,
      expect: /tipo desconocido.*replay_reindex/,
    },
    {
      name: "migración extra (esquema inesperado)",
      on: `INSERT INTO knex_migrations (name, batch, migration_time) VALUES ('099_algo', 3, now())`,
      off: `DELETE FROM knex_migrations WHERE name = '099_algo'`,
      expect: /esquema inesperado.*sobran \[099_algo\]/,
    },
  ];
  for (const c of guardCases) {
    it(`[RESET_GUARDAS] guarda: ${c.name} → aborta (exit 2) sin tocar nada`, async () => {
      await h.db.raw(c.on);
      try {
        const before = await dbHash();
        for (const mode of ["dry-run", "apply"] as const) {
          const r = await runReset(h.db, { mode, confirm: "x" });
          expect(r.status, mode).toBe("GUARD_FAILED");
          expect(r.exitCode).toBe(2);
          expect(r.guardFailures.join("\n")).toMatch(c.expect);
        }
        expect(await dbHash()).toEqual(before);
      } finally {
        await h.db.raw(c.off);
      }
    });
  }

  it("[RESET_GUARDAS] guarda: el código espera un esquema anterior al de la BD → aborta", async () => {
    const r = await runReset(h.db, { mode: "dry-run", expectedMigrations: EXPECTED_MIGRATIONS.slice(0, -1) });
    expect(r.status).toBe("GUARD_FAILED");
    expect(r.guardFailures.join()).toContain(`sobran [${EXPECTED_MIGRATIONS.at(-1)}]`);
  });
});

describe("pre-0.5 competitive reset · mutantes del plan (deben morir con ROLLBACK)", () => {
  const without = (table: string) => RESET_STEPS.filter((s) => s.table !== table);
  const mutants: { name: string; steps?: ReturnType<typeof without>; extraSql?: string[]; expect: RegExp }[] = [
    { name: "olvida standings (derivada)", steps: without("standings"), expect: /standings: quedan 1/ },
    { name: "olvida ratings (derivada)", steps: without("ratings"), expect: /ratings: quedan 1/ },
    {
      name: "olvida el Elo de versión y de equipo",
      steps: without("scoped_ratings"),
      expect: /scoped_ratings: quedan 1/,
    },
    { name: "olvida los jobs competitivos", steps: without("jobs"), expect: /jobs: quedan 5|huérfanos lógicos jobs/ },
    {
      name: "olvida las emisiones con objetivo",
      steps: without("streaming_sessions"),
      expect: /streaming_sessions.*(quedan|huérfanos)/,
    },
    {
      name: "borra versiones draft (bot_versions)",
      extraSql: [`DELETE FROM bot_versions WHERE state = 'draft'`],
      expect: /bot_versions: .*PRESERVE/,
    },
    {
      name: "descongela versiones",
      extraSql: [`UPDATE bot_versions SET state = 'published' WHERE state = 'frozen'`],
      expect: /bot_versions: hash de filas cambió|versiones frozen 2 → 0/,
    },
    {
      name: "borra las credenciales selladas",
      extraSql: [`DELETE FROM streaming_credentials`],
      expect: /streaming_credentials/,
    },
    { name: "des-retira bots", extraSql: [`UPDATE bots SET retired_at = NULL`], expect: /bots: hash/ },
    { name: "borra loadouts no usados", extraSql: [`DELETE FROM loadout_modules`], expect: /loadout_modules/ },
    {
      name: "borra un job de build",
      extraSql: [`DELETE FROM jobs WHERE kind = 'bot_build'`],
      expect: /jobs: el subconjunto conservado/,
    },
    {
      name: "borra la emisión sin objetivo",
      extraSql: [`DELETE FROM streaming_sessions WHERE target_kind IS NULL`],
      expect: /streaming_sessions: el subconjunto conservado/,
    },
    {
      name: "añade una fila de auditoría extra",
      extraSql: [`INSERT INTO audit_log (action, target) VALUES ('x', 'y')`],
      expect: /audit_log: 2 filas nuevas/,
    },
    {
      name: "M1 · cambia los bytes de un artefacto (bytea)",
      extraSql: [`UPDATE artifacts SET bytes = convert_to('otro artefacto', 'UTF8')`],
      expect: /artifacts: hash de filas cambió/,
    },
    {
      name: "M8 · cambia la 1ª columna (alfabética) de users: created_at",
      extraSql: [`UPDATE users SET created_at = created_at - interval '1 day'`],
      expect: /users: hash de filas cambió/,
    },
    {
      name: "M8 · cambia la 1ª columna (alfabética) de teams: captain_id",
      extraSql: [`UPDATE teams SET captain_id = '${U2}'`],
      expect: /teams: hash de filas cambió/,
    },
    {
      name: "borra los ajustes del sistema (023)",
      extraSql: [`DELETE FROM system_settings`],
      expect: /system_settings/,
    },
    {
      name: "borra el kit de recuperación del admin (027)",
      extraSql: [`DELETE FROM admin_recovery_kits`],
      expect: /admin_recovery_kits/,
    },
    {
      name: "toca la configuración",
      extraSql: [`UPDATE app_runtime_settings SET public_replays_enabled = false`],
      expect: /app_runtime_settings/,
    },
  ];
  for (const m of mutants) {
    it(`[RESET_MUTANTES_PLAN] mutante: ${m.name}`, async () => {
      const before = await dbHash();
      const r: ResetReport = await runReset(h.db, {
        mode: "apply",
        confirm: await fingerprint(),
        steps: m.steps,
        extraSql: m.extraSql,
      });
      expect(r.status, JSON.stringify(r.verifyFailures)).toBe("VERIFY_FAILED");
      expect(r.exitCode).toBe(1);
      expect(r.verifyFailures.join("\n")).toMatch(m.expect);
      expect(await dbHash()).toEqual(before);
    });
  }
});

describe("pre-0.5 competitive reset · apply y repetición", () => {
  let preserved: Record<string, string>;
  let applied: ResetReport;

  it("[RESET_APPLY] apply deja RESET a 0, PRESERVE intacto (hash del test) y frozen sigue frozen", async () => {
    const before = await dbHash();
    preserved = Object.fromEntries(
      PRESERVE_TABLES.filter((t) => t !== "audit_log" && !INVENTORY[t].volatile).map((t) => [t, before[t]]),
    );
    const frozen = await h
      .db("bot_versions")
      .where({ state: "frozen" })
      .orderBy(["bot_id", "version"])
      .select("bot_id", "version");
    // Con el rol con el que corre de verdad: el historial del campeón cae en cascada sin permiso para borrarlo.
    applied = await runReset(await h.as("s9_api"), { mode: "apply", confirm: await fingerprint() });
    expect(applied.status, JSON.stringify(applied.verifyFailures.concat(applied.postCommit?.failures ?? []))).toBe(
      "APPLIED",
    );
    expect(applied.exitCode).toBe(0);
    const after = await dbHash();
    for (const t of RESET_TABLES) expect(after[t], t).toMatch(/^0:/);
    for (const [t, v] of Object.entries(preserved)) expect(after[t], t).toBe(v);
    expect(after.achievements).toMatch(/^0:/);
    expect(
      await h.db("bot_versions").where({ state: "frozen" }).orderBy(["bot_id", "version"]).select("bot_id", "version"),
    ).toEqual(frozen);
    // PARTIAL: sólo quedan los builds y la emisión sin objetivo.
    expect((await h.db("jobs").select("kind")).map((r) => r.kind)).toEqual(["bot_build", "bot_build"]);
    expect(await h.db("streaming_sessions").whereNotNull("target_kind").count({ n: "*" })).toEqual([{ n: "0" }]);
    expect(await h.db("streaming_sessions").count({ n: "*" })).toEqual([{ n: "1" }]);
    // audit_log: las 3 filas previas intactas + la marca.
    const audit = await h.db("audit_log").orderBy("id");
    expect(audit.map((a) => a.action)).toEqual(["battle.create", "tournament.create", "bot.publish", AUDIT_ACTION]);
    expect(audit[3].detail.planFingerprint).toBe(applied.planFingerprint);
    expect(audit[3].detail.battles).toMatchObject({ total: 4, withReplayRef: 2 });
    // 0 huérfanos en cada FK declarada y lógica.
    expect(Object.values(applied.orphans!).filter((n) => n !== 0)).toEqual([]);
    expect(Object.keys(applied.orphans!).length).toBeGreaterThan(30);
    const nv = await h.db.raw(`SELECT count(*)::int AS n FROM pg_constraint WHERE NOT convalidated`);
    expect(nv.rows[0].n).toBe(0);
  });

  it("[RESET_UNA_VEZ] la segunda ejecución se rechaza (exit 3) y no toca nada, ni en dry-run ni en apply", async () => {
    const before = await dbHash();
    for (const mode of ["dry-run", "apply"] as const) {
      const r = await runReset(h.db, { mode, confirm: applied.fingerprint });
      expect(r.status).toBe("ALREADY_APPLIED");
      expect(r.exitCode).toBe(3);
    }
    expect(await dbHash()).toEqual(before);
  });

  it("la API de la BD sigue usable: se puede crear un torneo nuevo e inscribir una versión frozen", async () => {
    const T = randomUUID();
    await h
      .db("tournaments")
      .insert({ id: T, name: "Nuevo 0.5", format: "league", mode: "deathmatch", ruleset_id: "r1" });
    await h.db("entries").insert({ tournament_id: T, bot_id: B1, version: 1, loadout_revision: 1, frozen: true });
    await h.db("entries").where({ tournament_id: T }).del();
    await h.db("tournaments").where({ id: T }).del();
  });
});

describe("pre-0.5 competitive reset · ronda 2: fallos alrededor del COMMIT", () => {
  it("[RESET_COMMIT] P1-1 · COMMIT que lanza tras confirmarse → COMMIT_UNKNOWN (4); la marca está", async () => {
    const f = await freshDb();
    try {
      const fp = (await runReset(f.db, { mode: "dry-run" })).fingerprint!;
      const r = await runReset(f.db, {
        mode: "apply",
        confirm: fp,
        testHooks: {
          commit: async (trx) => {
            await trx.commit();
            throw new Error("conexión cortada tras enviar COMMIT");
          },
        },
      });
      expect(r).toMatchObject({ status: "COMMIT_UNKNOWN", exitCode: 4 });
      expect(await marks(f.db)).toBe(1);
    } finally {
      await f.drop();
    }
  });

  it("[RESET_COMMIT] P1-1/M5 · COMMIT que lanza sin confirmarse también es 4 (estado desconocido); y un fallo de la verificación posterior es 4", async () => {
    const f = await freshDb();
    try {
      const fp = (await runReset(f.db, { mode: "dry-run" })).fingerprint!;
      const r1 = await runReset(f.db, {
        mode: "apply",
        confirm: fp,
        testHooks: {
          commit: async () => {
            throw new Error("socket cerrado");
          },
        },
      });
      expect(r1).toMatchObject({ status: "COMMIT_UNKNOWN", exitCode: 4 });
      expect(await marks(f.db)).toBe(0); // en realidad no se confirmó: el 4 es conservador

      // Un worker vivo crea una batalla justo tras el COMMIT: la verificación posterior falla → 4.
      const r2 = await runReset(f.db, {
        mode: "apply",
        confirm: fp,
        testHooks: {
          afterCommit: async () => {
            const mv = await f.db("map_versions").first();
            await f.db("battles").insert({
              mode: "deathmatch",
              ruleset_id: "r1",
              map_id: mv.map_id,
              map_version: mv.version,
              status: "scheduled",
            });
          },
        },
      });
      expect(r2.status).toBe("POST_COMMIT_FAILED");
      expect(r2.exitCode).toBe(4);
      expect(r2.postCommit!.failures.join()).toMatch(/battles: 1 filas tras el COMMIT/);
      expect(await marks(f.db)).toBe(1);
    } finally {
      await f.drop();
    }
  });
});
