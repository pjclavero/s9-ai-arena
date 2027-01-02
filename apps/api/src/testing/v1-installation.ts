/**
 * Instalación FICTICIA de la V1, para probar que lo que viene después no la cambia (equipo G, docs/testing/v1x-aceptacion.md).
 *
 * - `migrateToV1(db)` deja el esquema en la última migración de la V1.
 * - `installV1(db)` escribe los datos con SQL directo y sólo con las columnas de la V1. No usa servicios del producto a
 *   propósito: así sirve igual antes y después de cualquier migración, y un cambio en el código no cambia la entrada.
 * - `v1Photo(db)` es la «foto»: todas las filas de esas tablas, con las columnas de la V1, en un orden fijo.
 * - `V1_EXPECTED` es lo que el código de la V1 calculó con estos datos (Elo, historial y clasificación).
 *
 * Nombres, correos e identificadores son inventados.
 */
import type { Knex } from "knex";
import { MIGRATIONS, migrateNamed } from "../db/migrations.js";
import expected from "./v1-installation.expected.json" with { type: "json" };

export const V1_LAST_MIGRATION = "038_team_invitations";
export const V1_EXPECTED = expected;

/** Columnas que tenía la V1. Quitar o renombrar una rompe la foto; añadir otras, no. */
export const V1_COLUMNS = {
  users:
    "id email password_hash display_name totp_secret recovery_codes created_at updated_at status blocked_at blocked_by",
  user_roles: "user_id role",
  teams: "id name captain_id created_at",
  team_members: "team_id user_id role added_at",
  team_entry_consents: "tournament_id bot_id team_id version owner_id created_at",
  bots: "id name owner_id team_id visibility created_at retired_at",
  bot_loadouts: "id bot_id revision name catalog_version chassis modules summary created_at",
  bot_versions:
    "id bot_id version state runtime loadout_revision source source_filename artifact_hash code_public rejection_reason suspend_reason created_at published_at source_sha256 parent_version validated_build_id suspended_from",
  catalog_versions: "catalog_version module_count frozen imported_at retired_at",
  rulesets: "id name budget_credits forbidden_categories config created_at",
  maps: "id name created_by created_at",
  map_versions:
    "map_id version state checksum width_m height_m supported_modes thumbnail_url generation content created_at published_at retired_at retired_reason",
  tournaments:
    "id name format mode ruleset_id budget_credits catalog_version map_pool rounds_per_pairing entries_close_at seed_commitment seeds_revealed state created_by created_at season_id elo_k champion_bot_id rules broadcast enrollment",
  entries: "id tournament_id bot_id version loadout_revision frozen created_at team_id",
  matches: "id tournament_id round state created_at slot pairing winner_bot_id winner_team_id final",
  battles:
    "id tournament_id match_id status official mode ruleset_id map_id map_version seed seed_commitment seed_reveal_proof engine_versions result failure_kind replay_ref replay_hash final_state_hash created_at started_at finished_at game_index spectator_mode claimed_by lease_expires_at run_attempts rules reverted_at",
  participants: "battle_id bot_id version team outcome cpu_ms diagnostics",
  battle_stats: "battle_id bot_id stats",
  ratings: "bot_id season_id mode rating wins losses draws updated_at",
  rating_events:
    "id battle_id bot_id bot_version season_id mode k rating_before delta rating_after reverted created_at",
  standings: "season_id mode bot_id rank rating wins losses draws updated_at",
  jobs: "id kind payload status attempts created_at updated_at dedupe_key locked_by locked_at run_after max_attempts last_error error_class",
} as const;
export type V1Table = keyof typeof V1_COLUMNS;

const id = (kind: number, n: number) =>
  `00000000-0000-4${String(kind).padStart(3, "0")}-8000-${String(n).padStart(12, "0")}`;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 10, minute)).toISOString();
const MAP = "v1-mapa";
const CATALOG = "v1@1";
const RULESET = "v1-reglas";
export const V1_SEASON = "season-1";

/** Personas. `rojo`, `azul` y `verde` capitanean su equipo; `ana` y `bea` tienen bots sueltos. */
export const V1_USERS = {
  admin: id(1, 1),
  organiza: id(1, 2),
  otra_organiza: id(1, 3),
  ana: id(1, 4),
  bea: id(1, 5),
  rojo: id(1, 6),
  azul: id(1, 7),
  verde: id(1, 8),
  mira: id(1, 9),
} as const;
export type V1User = keyof typeof V1_USERS;
export const v1Email = (u: V1User) => `${u}@v1.example.test`;
const ROLE: Record<V1User, string> = {
  admin: "admin",
  organiza: "organizer",
  otra_organiza: "organizer",
  ana: "developer",
  bea: "developer",
  rojo: "team_captain",
  azul: "team_captain",
  verde: "team_captain",
  mira: "user",
};

export const V1_TEAMS = { rojo: id(2, 1), azul: id(2, 2), verde: id(2, 3) } as const;
type Team = keyof typeof V1_TEAMS;

const SOLO = ["s1", "s2", "s3", "s4", "s5"] as const;
const SQUAD = (["rojo", "azul", "verde"] as const).flatMap((t) => [1, 2, 3, 4].map((n) => `${t}${n}`));
/** Bots: `s1`…`s5` sueltos (`s5` es privado) y cuatro por equipo (`rojo1`…). */
export const V1_BOTS: Readonly<Record<string, string>> = Object.fromEntries(
  [...SOLO, ...SQUAD].map((name, i) => [name, id(3, i + 1)]),
);
const ownerOf = (bot: string): V1User =>
  bot[0] === "s" ? (Number(bot[1]) % 2 ? "ana" : "bea") : (bot.slice(0, -1) as Team);
const teamOf = (bot: string) => (bot[0] === "s" ? null : V1_TEAMS[bot.slice(0, -1) as Team]);

type Win = "home" | "away" | "draw";
interface Game {
  /** Resultado del juego; `technical` = límite técnico (sin resultado) y `failed` = infraestructura agotada. */
  end: Win | "technical" | "failed" | "scheduled";
  score?: [number, number];
  /** Anulada después de puntuar. */
  reverted?: true;
  /** Bots descalificados. */
  dq?: string[];
}
interface Match {
  slot: string;
  round?: number;
  bracket?: "main" | "winners";
  home: string;
  away?: string;
  /** Quién pasa o gana la serie; ausente = empate o sin decidir. */
  winner?: string;
  final?: true;
  games: Game[];
}
interface Tournament {
  key: string;
  format: string;
  mode?: string;
  state: string;
  k?: number;
  rounds?: number;
  /** Bots inscritos, en orden; `version` distinta de 1 tras la arroba. */
  entries: string[];
  champion?: string;
  by?: V1User;
  matches: Match[];
}

const g = (end: Game["end"], a = 0, b = 0, extra: Partial<Game> = {}): Game => ({ end, score: [a, b], ...extra });
const squad = (t: string, n: number) => Array.from({ length: n }, (_, i) => `${t}${i + 1}`);

/** En el orden en que se jugaron: el Elo depende de él. */
const TOURNAMENTS: Tournament[] = [
  {
    key: "liguilla",
    format: "round_robin",
    state: "finished",
    entries: ["s1", "s2", "s3", "s4"],
    champion: "s1",
    matches: [
      { slot: "R1M1", home: "s1", away: "s4", winner: "s1", games: [g("home", 3, 1)] },
      { slot: "R1M2", home: "s2", away: "s3", games: [g("draw", 1, 1)] },
      { slot: "R2M1", round: 2, home: "s1", away: "s3", winner: "s1", games: [g("home", 2, 0)] },
      { slot: "R2M2", round: 2, home: "s4", away: "s2", winner: "s2", games: [g("away", 0, 4)] },
      { slot: "R3M1", round: 3, home: "s1", away: "s2", winner: "s2", games: [g("away", 1, 2)] },
      { slot: "R3M2", round: 3, home: "s3", away: "s4", winner: "s3", games: [g("home", 1, 0, { dq: ["s4"] })] },
    ],
  },
  {
    // Serie a tres juegos (con cambio de lado), K propia y una versión nueva de s1.
    key: "copa",
    format: "single_elimination",
    state: "finished",
    k: 32,
    rounds: 3,
    entries: ["s1@2", "s2", "s3", "s5"],
    champion: "s2",
    matches: [
      {
        slot: "W1M1",
        bracket: "winners",
        home: "s1",
        away: "s5",
        winner: "s1",
        games: [g("home", 2, 0), g("away", 0, 1), g("home", 3, 2)],
      },
      {
        slot: "W1M2",
        bracket: "winners",
        home: "s2",
        away: "s3",
        winner: "s2",
        games: [g("draw", 1, 1), g("draw", 0, 0), g("draw", 2, 2)],
      },
      {
        slot: "W2M1",
        round: 2,
        bracket: "winners",
        home: "s1",
        away: "s2",
        winner: "s2",
        final: true,
        games: [g("away", 0, 1), g("home", 2, 1), g("away", 1, 3)],
      },
    ],
  },
  {
    // Con descanso: pasar sin rival no puntúa.
    key: "suizo",
    format: "swiss",
    state: "finished",
    entries: ["s3", "s4", "s5"],
    champion: "s3",
    matches: [
      { slot: "S1M1", home: "s3", away: "s4", winner: "s3", games: [g("home", 1, 0)] },
      { slot: "S1BYE", home: "s5", winner: "s5", games: [] },
      { slot: "S2M1", round: 2, home: "s5", away: "s3", winner: "s3", games: [g("away", 0, 2)] },
      { slot: "S2BYE", round: 2, home: "s4", winner: "s4", games: [] },
    ],
  },
  {
    key: "equipos-2v2",
    format: "teams",
    mode: "team_deathmatch",
    state: "finished",
    rounds: 2,
    entries: [...squad("rojo", 2), ...squad("azul", 2), ...squad("verde", 2)],
    matches: [
      { slot: "R1M1", home: "rojo", away: "azul", winner: "rojo", games: [g("home", 5, 3), g("home", 4, 1)] },
      { slot: "R2M1", round: 2, home: "rojo", away: "verde", games: [g("home", 2, 1), g("away", 1, 2)] },
      {
        slot: "R3M1",
        round: 3,
        home: "azul",
        away: "verde",
        winner: "verde",
        games: [g("away", 0, 2, { dq: ["azul2"] }), g("draw", 1, 1)],
      },
    ],
  },
  {
    key: "equipos-4v4",
    format: "teams",
    mode: "team_deathmatch",
    state: "finished",
    entries: [...squad("azul", 4), ...squad("rojo", 4)],
    matches: [{ slot: "R1M1", home: "azul", away: "rojo", winner: "azul", games: [g("home", 9, 7)] }],
  },
  {
    // A medias: una sin resultado, una fallida, una anulada, una por jugar.
    key: "liga-en-juego",
    format: "league",
    state: "running",
    entries: ["s1@2", "s2", "s4"],
    matches: [
      { slot: "L1M1", home: "s1", away: "s2", winner: "s1", games: [g("home", 2, 1)] },
      { slot: "L2M1", round: 2, home: "s1", away: "s4", games: [g("technical")] },
      { slot: "L3M1", round: 3, home: "s2", away: "s4", games: [g("failed")] },
      { slot: "L4M1", round: 4, home: "s4", away: "s2", winner: "s4", games: [g("home", 1, 0, { reverted: true })] },
      { slot: "L5M1", round: 5, home: "s4", away: "s1", games: [g("scheduled")] },
    ],
  },
  {
    // Cancelado tras jugar: lo disputado sigue contando.
    key: "cancelado",
    format: "round_robin",
    state: "cancelled",
    by: "otra_organiza",
    entries: ["s2", "s5"],
    matches: [{ slot: "R1M1", home: "s2", away: "s5", winner: "s5", games: [g("away", 0, 1)] }],
  },
  // Abiertos y sin inscritos: nadie los reclasifica ni los cancela por el propietario.
  { key: "abierto-1", format: "round_robin", state: "open", entries: [], matches: [] },
  { key: "abierto-2", format: "single_elimination", state: "open", entries: [], matches: [] },
  { key: "abierto-3", format: "teams", mode: "team_deathmatch", state: "open", entries: [], matches: [] },
];
export const V1_TOURNAMENTS: Readonly<Record<string, string>> = Object.fromEntries(
  TOURNAMENTS.map((t, i) => [t.key, id(4, i + 1)]),
);

const PRACTICES: { mode: string; a: string[]; b: string[]; game: Game }[] = [
  { mode: "deathmatch", a: ["s1"], b: ["s2"], game: g("home", 9, 0) },
  { mode: "team_deathmatch", a: squad("rojo", 2), b: squad("azul", 2), game: g("away", 0, 9) },
  { mode: "deathmatch", a: ["s5"], b: ["s1"], game: g("scheduled") },
];

/** Copia de reglas congelada tal y como la guardaba la V1 en un torneo por equipos. */
const teamRules = (teamSize: number) => ({
  schema: 2,
  source: "custom",
  presetId: null,
  presetVersion: null,
  name: "Personalizada por equipos",
  mode: "team_deathmatch",
  platformRulesetId: RULESET,
  params: {
    teamSize: teamSize,
    game: "combat",
    respawn: { mode: "limited", maxRespawns: 1, delaySeconds: 1 },
    victory: "elimination",
    scoreLimit: null,
    timeLimitMinutes: 1,
    botCredits: null,
    teamCredits: null,
    botMassKg: null,
    teamMassKg: null,
    friendlyFire: false,
    ctf: null,
  },
  composition: { botCredits: null, teamCredits: null, botMassKg: null, teamMassKg: null },
  catalogVersion: CATALOG,
  engineRuleset: {
    budgetCredits: 1000,
    timeLimitTicks: 1800,
    scoreToWin: 9007199254740991,
    friendlyFire: false,
    respawn: { enabled: true, delayTicks: 30, maxRespawns: 1, rearmPolicy: "all_alive_participants" },
    sharedTeamVision: false,
    disconnectGraceTicks: 60,
    maxConsecutiveTimeouts: 20,
    rulesetId: "custom@1",
    mode: "team_deathmatch",
    timeoutTiebreak: ["score", "alive", "respawns_left", "kills"],
    spectator: { delaySeconds: 30 },
  },
  engineVersion: "0.6.0",
});

/** Última migración de la V1, y ni una más. Parte de una BD vacía (`startTestDb({ migrate: false })`). */
export async function migrateToV1(db: Knex): Promise<void> {
  const last = MIGRATIONS.findIndex((m) => m.name === V1_LAST_MIGRATION);
  if (last < 0) throw new Error(`no existe ${V1_LAST_MIGRATION}`);
  for (const m of MIGRATIONS.slice(0, last + 1)) await migrateNamed(db, m.name);
}

/** Batallas oficiales terminadas, en el orden en que puntuaron. */
export interface V1Battle {
  id: string;
  tournamentId: string;
  reverted: boolean;
}

/**
 * Escribe la instalación. Con `derived: false` deja fuera lo que calcula el producto (Elo, historial y clasificación), para
 * poder calcularlo otra vez y compararlo con `V1_EXPECTED`.
 */
export async function installV1(db: Knex, opts: { derived?: boolean } = {}): Promise<{ official: V1Battle[] }> {
  const official: V1Battle[] = [];
  await db.transaction(async (trx) => {
    const put = (table: V1Table, rows: Record<string, unknown>[]) =>
      rows.length ? trx(table).insert(rows) : Promise.resolve([]);
    const json = JSON.stringify;
    const user = (u: string) => V1_USERS[u as V1User];

    await put(
      "users",
      Object.entries(V1_USERS).map(([u, uid]) => ({
        id: uid,
        email: v1Email(u as V1User),
        password_hash: "sin-acceso",
        display_name: u,
        created_at: at(0),
        updated_at: at(0),
      })),
    );
    await put(
      "user_roles",
      Object.entries(ROLE).map(([u, role]) => ({ user_id: user(u), role })),
    );
    await put(
      "teams",
      Object.entries(V1_TEAMS).map(([t, tid]) => ({
        id: tid,
        name: `Equipo ${t}`,
        captain_id: user(t),
        created_at: at(1),
      })),
    );
    await put(
      "team_members",
      Object.entries(V1_TEAMS).map(([t, tid]) => ({
        team_id: tid,
        user_id: user(t),
        role: "captain",
        added_at: at(1),
      })),
    );
    await put("catalog_versions", [{ catalog_version: CATALOG, module_count: 0, frozen: true, imported_at: at(0) }]);
    await put("rulesets", [
      {
        id: RULESET,
        name: "Reglas de la V1",
        budget_credits: 1000,
        config: json({ mode: "deathmatch" }),
        created_at: at(0),
      },
    ]);
    await put("maps", [{ id: MAP, name: "Mapa de la V1", created_by: user("admin"), created_at: at(0) }]);
    await put("map_versions", [
      {
        map_id: MAP,
        version: 1,
        state: "published",
        checksum: "v1",
        content: json({ v1: true }),
        created_at: at(0),
        published_at: at(0),
      },
    ]);
    const bots = Object.entries(V1_BOTS);
    await put(
      "bots",
      bots.map(([name, bid]) => ({
        id: bid,
        name,
        owner_id: user(ownerOf(name)),
        team_id: teamOf(name),
        visibility: name === "s5" ? "private" : "public",
        created_at: at(2),
      })),
    );
    await put(
      "bot_loadouts",
      bots.map(([name, bid], i) => ({
        id: id(5, i + 1),
        bot_id: bid,
        revision: 1,
        name,
        catalog_version: CATALOG,
        chassis: "chassis.medium@1",
        modules: json([{ slot: "drive", moduleId: "movement.tracks@1" }]),
        created_at: at(2),
      })),
    );
    await put(
      "bot_versions",
      bots.flatMap(([name, bid], i) =>
        (name === "s1" ? [1, 2] : [1]).map((version) => ({
          id: id(6, i * 10 + version),
          bot_id: bid,
          version,
          state: "frozen",
          runtime: "python",
          loadout_revision: 1,
          artifact_hash: `v1-${name}-${version}`,
          created_at: at(3),
          published_at: at(4),
        })),
      ),
    );

    let minute = 10;
    let battleNo = 0;
    let matchNo = 0;
    const play = async (
      game: Game,
      sides: { home: string[]; away: string[] },
      index: number,
      base: Record<string, unknown>,
      versionOf: (bot: string) => number,
    ): Promise<string> => {
      const bid = id(8, ++battleNo);
      const [home, away] = index % 2 === 1 ? ["A", "B"] : ["B", "A"]; // en los juegos pares se cambia de lado
      const done = !["scheduled", "failed"].includes(game.end);
      const [sh, sa] = game.score ?? [0, 0];
      const winner = game.end === "home" ? home : game.end === "away" ? away : game.end === "draw" ? "draw" : null;
      const start = ++minute;
      await put("battles", [
        {
          id: bid,
          ...base,
          status: done ? "finished" : game.end,
          map_id: MAP,
          map_version: 1,
          ruleset_id: RULESET,
          seed: `v1-semilla-${battleNo}`,
          game_index: index,
          failure_kind: game.end === "failed" ? "infrastructure" : "none",
          result: done
            ? json({
                winner,
                score: { [home]: sh, [away]: sa },
                ticks: 900,
                endReason: game.end === "technical" ? "technical_limit" : "completed",
              })
            : null,
          final_state_hash: done ? `v1-hash-${battleNo}` : null,
          created_at: at(start),
          started_at: done ? at(start) : null,
          finished_at: done ? at(start) : null,
          reverted_at: game.reverted ? at(start + 1) : null,
        },
      ]);
      const outcome = (bot: string, side: Win) =>
        !done || winner === null
          ? null
          : game.dq?.includes(bot)
            ? "disqualified"
            : game.end === "draw"
              ? "draw"
              : game.end === side
                ? "win"
                : "loss";
      await put("participants", [
        ...sides.home.map((b) => ({
          battle_id: bid,
          bot_id: V1_BOTS[b],
          version: versionOf(b),
          team: home,
          outcome: outcome(b, "home"),
        })),
        ...sides.away.map((b) => ({
          battle_id: bid,
          bot_id: V1_BOTS[b],
          version: versionOf(b),
          team: away,
          outcome: outcome(b, "away"),
        })),
      ]);
      return bid;
    };

    for (const t of TOURNAMENTS) {
      const tid = V1_TOURNAMENTS[t.key]!;
      const teams = t.format === "teams";
      const mode = t.mode ?? "deathmatch";
      const entries = t.entries.map((e) => ({ bot: e.split("@")[0]!, version: Number(e.split("@")[1] ?? 1) }));
      const versionOf = (bot: string) => entries.find((e) => e.bot === bot)?.version ?? 1;
      const ref = (side?: string) => (side === undefined ? null : teams ? V1_TEAMS[side as Team] : V1_BOTS[side]!);
      const roster = (side: string) => (teams ? entries.map((e) => e.bot).filter((b) => b.startsWith(side)) : [side]);
      await put("tournaments", [
        {
          id: tid,
          name: `V1 ${t.key}`,
          format: t.format,
          mode,
          ruleset_id: RULESET,
          state: t.state,
          map_pool: json([MAP]),
          rounds_per_pairing: t.rounds ?? 1,
          created_by: user(t.by ?? "organiza"),
          created_at: at(++minute),
          season_id: V1_SEASON,
          elo_k: t.k ?? 24,
          rules: teams ? json(teamRules(t.key === "equipos-4v4" ? 4 : 2)) : null,
          champion_bot_id: t.champion ? V1_BOTS[t.champion] : null,
        },
      ]);
      await put(
        "entries",
        entries.map((e, i) => ({
          id: id(9, Number(tid.slice(-3)) * 100 + i),
          tournament_id: tid,
          bot_id: V1_BOTS[e.bot],
          version: e.version,
          loadout_revision: 1,
          frozen: true,
          created_at: new Date(Date.parse(at(minute)) + i * 1000).toISOString(),
          team_id: teamOf(e.bot),
        })),
      );
      for (const m of t.matches) {
        const mid = id(7, ++matchNo);
        const bye = m.away === undefined;
        const open = m.games.some((x) => x.end === "scheduled");
        const played = bye || m.games.some((x) => !["failed", "technical", "scheduled"].includes(x.end));
        const pairing = {
          slot: m.slot,
          round: m.round ?? 1,
          bracket: m.bracket ?? "main",
          home: ref(m.home),
          away: ref(m.away),
          ...(bye ? { bye: true } : {}),
          ...(m.final ? { final: true } : {}),
        };
        await put("matches", [
          {
            id: mid,
            tournament_id: tid,
            round: m.round ?? 1,
            state: open ? "scheduled" : played ? "finished" : "failed",
            slot: m.slot,
            pairing: json(pairing),
            final: m.final ?? false,
            winner_bot_id: teams ? null : ref(m.winner),
            winner_team_id: teams ? ref(m.winner) : null,
            created_at: at(minute),
          },
        ]);
        for (const [i, game] of m.games.entries()) {
          const bid = await play(
            game,
            { home: roster(m.home), away: roster(m.away!) },
            i + 1,
            { tournament_id: tid, match_id: mid, official: true, mode },
            versionOf,
          );
          if (!["scheduled", "failed"].includes(game.end))
            official.push({ id: bid, tournamentId: tid, reverted: game.reverted === true });
        }
      }
    }
    for (const p of PRACTICES)
      await play(p.game, { home: p.a, away: p.b }, 1, { official: false, mode: p.mode }, () => 1);

    if (opts.derived === false) return;
    const when = new Map(
      (await trx("battles").select("id", "finished_at")).map((b: { id: string; finished_at: Date }) => [
        b.id,
        b.finished_at,
      ]),
    );
    await put(
      "rating_events",
      expected.rating_events.map((e) => ({ ...e, created_at: when.get(e.battle_id) })),
    );
    await put(
      "ratings",
      expected.ratings.map((r) => ({ ...r, updated_at: at(minute) })),
    );
    await put(
      "standings",
      expected.standings.map((r) => ({ ...r, updated_at: at(minute) })),
    );
  });
  return { official };
}

export type V1Photo = Record<V1Table, string[]>;

/** Foto de la instalación: cada fila como texto JSON, con las columnas de la V1 y en UTC. */
export async function v1Photo(db: Knex): Promise<V1Photo> {
  return db.transaction(async (trx) => {
    await trx.raw("SET LOCAL TIME ZONE 'UTC'");
    const out = {} as V1Photo;
    for (const [table, columns] of Object.entries(V1_COLUMNS) as [V1Table, string][]) {
      const cols = columns.split(" ").map((c) => `"${c}"`);
      const { rows } = await trx.raw(
        `SELECT to_jsonb(x)::text AS j FROM (SELECT ${cols.join(", ")} FROM "${table}") x ORDER BY 1`,
      );
      out[table] = rows.map((r: { j: string }) => r.j);
    }
    return out;
  });
}

/** Lo que calcula el producto, sin identificadores de fila ni horas: comparable con `V1_EXPECTED`. */
export async function v1Derived(db: Knex) {
  const n = (v: unknown) => Math.round(Number(v) * 1e6) / 1e6;
  const events = await db("rating_events").orderBy("id");
  const order = new Map<string, number>();
  for (const e of events) if (!order.has(e.battle_id)) order.set(e.battle_id, order.size);
  const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    rating_events: events
      .map((e) => ({
        battle_id: e.battle_id as string,
        bot_id: e.bot_id as string,
        bot_version: e.bot_version as number,
        season_id: e.season_id as string,
        mode: e.mode as string,
        k: n(e.k),
        rating_before: n(e.rating_before),
        delta: n(e.delta),
        rating_after: n(e.rating_after),
        reverted: e.reverted as boolean,
      }))
      .sort((a, b) => order.get(a.battle_id)! - order.get(b.battle_id)! || text(a.bot_id, b.bot_id)),
    ratings: (await db("ratings"))
      .map((r) => ({
        bot_id: r.bot_id as string,
        season_id: r.season_id as string,
        mode: r.mode as string,
        rating: n(r.rating),
        wins: r.wins as number,
        losses: r.losses as number,
        draws: r.draws as number,
      }))
      .sort((a, b) => text(a.mode, b.mode) || text(a.bot_id, b.bot_id)),
    standings: (await db("standings"))
      .map((r) => ({
        season_id: r.season_id as string,
        mode: r.mode as string,
        bot_id: r.bot_id as string,
        rank: r.rank as number,
        rating: n(r.rating),
        wins: r.wins as number,
        losses: r.losses as number,
        draws: r.draws as number,
      }))
      .sort((a, b) => text(a.mode, b.mode) || a.rank - b.rank),
  };
}
