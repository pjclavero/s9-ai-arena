/**
 * E9 · T9.2 — Materialización del calendario (flujo completo del 19.1).
 *
 * closeEntries (E7, routes/tournaments.ts) ya congeló inscripciones (versión de
 * bot + loadout juntos, cap. 17.2) y reveló el lote de semillas (commit-reveal,
 * T9.4). Este módulo consume el job `generate_schedule`:
 *
 *   1. valida mapa(s), reglas, catálogo y semillas reveladas (contra el hash
 *      publicado antes del cierre),
 *   2. genera los emparejamientos con los generadores PUROS de formats.ts,
 *   3. persiste matches (incluida la estructura dependiente de resultados) y
 *      crea las batallas de los emparejamientos ya resueltos, con:
 *      - semilla POR BATALLA derivada determinísticamente del lote revelado
 *        (verificable públicamente: sha256(lote | slot | juego)),
 *      - intercambio de lados en cada juego de la serie (T9.4),
 *      - la final marcada para modo visible (19.1 + E8.M),
 *   4. encola run_battle (idempotente por batalla) y pasa el torneo a running.
 *
 * El presupuesto (budgetCredits) es del torneo/ruleset (ADR-000/D7) y quedó
 * congelado con la inscripción: aquí solo se propaga, nunca se recalcula.
 */
import { createHash } from "node:crypto";
import type { Knex } from "knex";
import {
  generateInitialSchedule,
  generateTeams,
  type Entrant,
  type Pairing,
  type TeamEntry,
  type TournamentFormat,
} from "./formats.js";
import { enqueueJob, fenceOf, type JobRow } from "./queue.js";
import { latestActiveCatalogVersion } from "../../api/src/services/catalog.js";
import { rulesOf } from "../../api/src/services/battle-rules.js";
import { openLineupWindow } from "../../api/src/services/lineups.js";
import { decideMatchMaps } from "../../api/src/services/map-decisions.js";
import { homeTeamOf, teamOfSide } from "../../../packages/competition/sides.js";
import { tournamentBattleLimit, tournamentBattles } from "../../../packages/game-rules/tournament-size.js";
import {
  TOURNAMENT_MODE_NOT_ALLOWED,
  isTournamentModeAllowed,
  tournamentModeNotAllowedReason,
} from "./tournament-modes.js";
import type { HandlerContext } from "./worker.js";

// ------------------------------------------------------- commit-reveal (T9.4)

/** Compromiso del lote de semillas: se publica ANTES del cierre de inscripciones. */
export function commitSeedBatch(seeds: string[]): string {
  return createHash("sha256").update(seeds.join("|")).digest("hex");
}

/** Verificación pública: el hash publicado coincide con las semillas reveladas. */
export function verifySeedReveal(commitment: string, seeds: string[]): boolean {
  return commitSeedBatch(seeds) === commitment;
}

/**
 * Semilla de UNA batalla, derivada determinísticamente del lote revelado:
 * cualquiera puede recomputarla a partir de los datos públicos de auditoría.
 */
export function deriveBattleSeed(seeds: string[], slot: string, gameIndex: number): string {
  return createHash("sha256")
    .update(`${seeds.join("|")}:${slot}:${gameIndex}`)
    .digest("hex");
}

// ----------------------------------------------------------------- helpers BD

interface TournamentRow {
  id: string;
  format: TournamentFormat;
  mode: string;
  ruleset_id: string;
  budget_credits: number | null;
  catalog_version: string | null;
  map_pool: string[] | string;
  rounds_per_pairing: number | null;
  seed_commitment: string | null;
  seeds_revealed: string[] | string | null;
  state: string;
  season_id: string;
  elo_k: number;
  /** ADR-022 · copia inmutable de reglas (jsonb; null en torneos anteriores). */
  rules?: unknown;
}

export interface EntryInfo {
  botId: string;
  version: number;
  loadoutRevision: number;
  ownerId: string;
  teamId: string | null;
  name: string;
}

function asArray<T>(v: T[] | string | null | undefined): T[] {
  if (v == null) return [];
  return typeof v === "string" ? (JSON.parse(v) as T[]) : v;
}

async function loadEntries(db: Knex, tournamentId: string): Promise<EntryInfo[]> {
  const rows = await db("entries")
    .join("bots", "bots.id", "entries.bot_id")
    .where({ tournament_id: tournamentId })
    .orderBy("entries.created_at", "asc")
    // #287 · equipo EFECTIVO: el de la inscripción por equipo (022) o, en las anteriores
    // (NULL), el del bot como siempre. Un cambio de equipo tras el cierre no mueve de bando.
    .select("entries.*", "bots.owner_id", "bots.name")
    .select(db.raw("COALESCE(entries.team_id, bots.team_id) AS effective_team_id"));
  return rows.map((r: Record<string, unknown>) => ({
    botId: r.bot_id as string,
    version: r.version as number,
    loadoutRevision: r.loadout_revision as number,
    ownerId: r.owner_id as string,
    teamId: (r.effective_team_id as string) ?? null,
    name: r.name as string,
  }));
}

/** Pool de mapas del torneo, validado: todos publicados. */
async function resolveMapPool(db: Knex, t: TournamentRow): Promise<{ mapId: string; version: number }[]> {
  const ids = asArray<string>(t.map_pool);
  const pool = ids.length > 0 ? ids : ["mvp-arena-01"];
  const resolved: { mapId: string; version: number }[] = [];
  for (const mapId of pool) {
    // V1 MOD-WEB (REV362-1) · la ÚLTIMA versión publicada NO RETIRADA: una versión retirada no entra en calendarios
    // nuevos aunque sea la más reciente. Si TODAS están retiradas (torneo creado antes de retirarlas), se conserva la
    // última publicada: el pool de un torneo ya creado no se altera (D-MOD-1).
    const published = await db("map_versions")
      .where({ map_id: mapId, state: "published" })
      .orderBy("version", "desc")
      .select("version", "retired_at");
    const mv = published.find((r: { retired_at: Date | null }) => r.retired_at == null) ?? published[0];
    if (!mv) throw new Error(`generate_schedule: el mapa '${mapId}' del pool no está publicado (validación 19.1)`);
    resolved.push({ mapId, version: mv.version as number });
  }
  return resolved;
}

/** Mapa determinista para un slot (rotación estable dentro del pool). */
function mapForSlot(pool: { mapId: string; version: number }[], slot: string): { mapId: string; version: number } {
  const h = createHash("sha256").update(slot).digest();
  return pool[h[0] % pool.length];
}

// ------------------------------------------------------ cancelación (#288)

/**
 * #288 · ¿El torneo está cancelado AHORA? Se relee de la BD (no del contexto en
 * memoria): un torneo cancelado no admite batallas nuevas ni ejecuta las que hubiera.
 */
export async function isTournamentCancelled(db: Knex, tournamentId: string | null | undefined): Promise<boolean> {
  if (!tournamentId) return false;
  const row = await db("tournaments").where({ id: tournamentId }).first("state");
  return row?.state === "cancelled";
}

// ------------------------------------------------- materialización de batallas

export interface MaterializeContext {
  db: Knex;
  tournament: TournamentRow;
  entriesByBot: Map<string, EntryInfo>;
  teamsById: Map<string, TeamEntry>;
  seeds: string[];
  mapPool: { mapId: string; version: number }[];
}

/**
 * Crea las batallas de un match resuelto (ambos lados conocidos): una serie de
 * rounds_per_pairing juegos con INTERCAMBIO DE LADOS en cada juego (T9.4:
 * juego impar → local=A; juego par → local=B) y semilla commit-reveal.
 */
export async function materializeBattles(
  mctx: MaterializeContext,
  matchId: string,
  pairing: Pairing,
): Promise<string[]> {
  const { db, tournament: t } = mctx;
  // #288 · ninguna batalla nueva en un torneo cancelado (calendario, cuadros y suizo pasan por aquí).
  if (await isTournamentCancelled(db, t.id)) return [];
  const games = t.rounds_per_pairing ?? 1;
  const isTeams = t.format === "teams";
  const battleIds: string[] = [];

  const sideBots = (sideId: string): EntryInfo[] => {
    if (isTeams) {
      const team = mctx.teamsById.get(sideId);
      if (!team) throw new Error(`torneo por equipos: equipo desconocido ${sideId}`);
      return team.roster.map((botId) => mctx.entriesByBot.get(botId)!);
    }
    const e = mctx.entriesByBot.get(sideId);
    if (!e) throw new Error(`emparejamiento con bot no inscrito: ${sideId}`);
    return [e];
  };

  const home = sideBots(pairing.home!);
  const away = sideBots(pairing.away!);
  // v1x:D · con política de plantilla, quién juega se decide al llegar el plazo: la batalla nace SIN participantes (así
  // ninguna lectura puede adelantar la alineación) y no se ejecuta antes de su hora. Sin política, como en V1.
  const lineup = isTeams ? await openLineupWindow(db, t.id, matchId, pairing.round) : null;

  // Política de mapas del torneo, si la hay. Sin ella (`null`), mapa y bando salen como siempre.
  const decisions = await decideMatchMaps(db, {
    tournament: t,
    matchId,
    slot: pairing.slot,
    round: pairing.round,
    games,
    pool: mctx.mapPool.map((m) => ({ mapId: m.mapId, mapVersion: m.version })),
    home: pairing.home!,
    away: pairing.away!,
  });

  for (let g = 1; g <= games; g++) {
    const seed = deriveBattleSeed(mctx.seeds, pairing.slot, g);
    const decision = decisions?.[g - 1];
    const map = decision
      ? { mapId: decision.mapId, version: decision.mapVersion }
      : mapForSlot(mctx.mapPool, `${pairing.slot}#${g}`);
    const [battle] = await db("battles")
      .insert({
        tournament_id: t.id,
        match_id: matchId,
        status: "scheduled",
        official: true, // batalla de torneo: SÍ afecta al rating (T9.3)
        mode: t.mode,
        ruleset_id: t.ruleset_id,
        // Mapa secreto: la batalla no lo lleva hasta que empieza (`claimBattle`).
        map_id: decision?.secret ? null : map.mapId,
        map_version: decision?.secret ? null : map.version,
        home_team: decision ? teamOfSide(decision.homeSide) : null,
        seed,
        seed_commitment: t.seed_commitment,
        seed_reveal_proof: JSON.stringify({ batch: mctx.seeds, slot: pairing.slot, gameIndex: g }),
        game_index: g,
        spectator_mode: pairing.final ? "visible" : "delayed", // 19.1 + E8.M
        // ADR-022 · la COPIA INMUTABLE de reglas del torneo pasa tal cual a cada batalla
        // (NULL en torneos anteriores: resolución en ejecución de siempre).
        rules: t.rules ? (typeof t.rules === "string" ? t.rules : JSON.stringify(t.rules)) : null,
      })
      .returning("id");
    // Intercambio de lados: en juegos impares el local es el equipo A del
    // motor; en pares, el B. Así cada emparejamiento juega el mismo número de
    // veces por lado (con rounds_per_pairing par; test de T9.4).
    // Una política de mapas puede repartir los bandos de otra forma: queda en `battles.home_team`.
    const homeTeam = homeTeamOf({ game_index: g, home_team: decision && teamOfSide(decision.homeSide) });
    const awayTeam = homeTeam === "A" ? "B" : "A";
    if (!lineup) {
      await db("participants").insert([
        ...home.map((e) => ({ battle_id: battle.id, bot_id: e.botId, version: e.version, team: homeTeam })),
        ...away.map((e) => ({ battle_id: battle.id, bot_id: e.botId, version: e.version, team: awayTeam })),
      ]);
    }
    await enqueueJob(
      db,
      "run_battle",
      { battleId: battle.id },
      { dedupeKey: `run_battle:${battle.id}`, ...(lineup ? { runAfter: lineup.startsAt } : {}) },
    );
    battleIds.push(battle.id as string);
  }
  return battleIds;
}

/** Reconstruye el contexto de materialización desde la BD (lo usa process_result). */
export async function buildMaterializeContext(db: Knex, tournamentId: string): Promise<MaterializeContext> {
  const tournament = (await db("tournaments").where({ id: tournamentId }).first()) as TournamentRow;
  if (!tournament) throw new Error(`torneo inexistente: ${tournamentId}`);
  const entries = await loadEntries(db, tournamentId);
  const entriesByBot = new Map(entries.map((e) => [e.botId, e]));
  const teamsById = new Map<string, TeamEntry>();
  for (const e of entries) {
    if (!e.teamId) continue;
    const team = teamsById.get(e.teamId) ?? { teamId: e.teamId, roster: [] };
    team.roster.push(e.botId);
    teamsById.set(e.teamId, team);
  }
  return {
    db,
    tournament,
    entriesByBot,
    teamsById,
    seeds: asArray<string>(tournament.seeds_revealed),
    mapPool: await resolveMapPool(db, tournament),
  };
}

// ------------------------------------------------------------ generate_schedule

/**
 * Handler del job `generate_schedule` (encolado por closeEntries de E7).
 * Idempotente: si el torneo ya está en running (calendario creado), no-op.
 */
export async function handleGenerateSchedule(job: JobRow, ctx: HandlerContext): Promise<void> {
  const db = ctx.db;
  const tournamentId = String(job.payload.tournamentId ?? "");
  const t = (await db("tournaments").where({ id: tournamentId }).first()) as TournamentRow | undefined;
  if (!t) throw new Error(`generate_schedule: torneo ${tournamentId} inexistente`);
  if (t.state === "running" || t.state === "finished") return; // idempotencia
  // #288 · un torneo cancelado no genera calendario: no-op limpio (el trabajo termina `done`).
  if (t.state === "cancelled") return;
  if (t.state !== "closed") throw new Error(`generate_schedule: el torneo está en estado '${t.state}', no 'closed'`);
  // B3 (V1, D-OP-9) · un torneo anterior a la restricción con un modo excluido (CTF / control de zona)
  // NO genera calendario ni batallas: fallo técnico claro (el trabajo agota reintentos y pasa a revisión).
  // No se toca ningún dato: el torneo sigue visible tal cual.
  if (!isTournamentModeAllowed(t.mode)) {
    throw new Error(`generate_schedule: ${TOURNAMENT_MODE_NOT_ALLOWED}: ${tournamentModeNotAllowedReason(t.mode)}`);
  }

  // --- Validaciones del 19.1: reglas, catálogo, mapas y semillas -------------
  if (!(await db("rulesets").where({ id: t.ruleset_id }).first())) {
    throw new Error(`generate_schedule: ruleset '${t.ruleset_id}' inexistente`);
  }
  // Catálogo CONGELADO del torneo (T9.4): si no se fijó al crear, se fija AHORA
  // a la versión vigente; los cambios de catálogo posteriores no afectan.
  let catalogVersion = t.catalog_version;
  if (!catalogVersion) {
    // V1 MOD-WEB (REV362-7) · el vigente NO RETIRADO (regla única de services/catalog.ts): un torneo creado desde la web
    // (sin catalogVersion) no se congela con un catálogo retirado.
    const latest = await latestActiveCatalogVersion(db);
    if (!latest) throw new Error("generate_schedule: no hay catálogo importado");
    catalogVersion = latest; // se guarda con el calendario, en la misma transacción
  }
  const seeds = asArray<string>(t.seeds_revealed);
  if (seeds.length === 0) throw new Error("generate_schedule: torneo sin semillas reveladas (cierre incompleto)");
  if (t.seed_commitment && !verifySeedReveal(t.seed_commitment, seeds)) {
    throw new Error("generate_schedule: las semillas reveladas NO casan con el compromiso publicado (T9.4)");
  }

  // V1 ADM-4b · la persistencia del calendario es ATÓMICA y EXCLUSIVA: una transacción con la fila del torneo
  // bloqueada (FOR NO KEY UPDATE: excluye otra generación, la cancelación y cualquier UPDATE del torneo, pero no los
  // FOR KEY SHARE de las claves foráneas, H-REV356-2) que vuelve a comprobar `closed` y que no existe ningún
  // enfrentamiento. Antes, un fallo a
  // mitad (BD, mapa, inscripción) dejaba enfrentamientos y batallas sueltos con el torneo `closed`, y el reintento
  // (automático o del administrador) los DUPLICABA; dos entregas a la vez también. Ahora un fallo no deja nada, una
  // entrega concurrente espera al cerrojo y ve `running` (no-op), y la cancelación del administrador se serializa
  // con la generación por la misma fila.
  const frozenCatalog: string = catalogVersion;
  await db.transaction(async (trx) => {
    const locked = (await trx("tournaments").where({ id: tournamentId }).forNoKeyUpdate().first("state")) as
      { state: string } | undefined;
    if (!locked || locked.state !== "closed") return; // otra entrega lo generó, o se canceló mientras tanto
    const existing = await trx("matches").where({ tournament_id: tournamentId }).first("id");
    if (existing) {
      // Restos de una generación ANTERIOR a la atómica: no se completa ni se duplica. Revisión manual (cancelar).
      throw new Error(
        "generate_schedule: schedule_partial: el torneo ya tiene enfrentamientos sin estar en juego (calendario parcial)",
      );
    }
    await persistSchedule(trx, t, tournamentId, frozenCatalog);
  });
}

/**
 * TD-085 · Última barrera antes de crear nada: el torneo ENTERO (rondas que aún no existen incluidas) cabe en el límite
 * con el que nació. La API ya lo comprobó al inscribir y al cerrar; aquí sólo falla uno cerrado antes de que existiera
 * el límite, que queda `closed`, sin un solo enfrentamiento, y se cancela desde Batallas y cola.
 */
function assertScheduleWithinLimit(t: TournamentRow, participants: number): void {
  const { max } = tournamentBattles(t.format, participants, t.rounds_per_pairing ?? 1);
  const limit = tournamentBattleLimit(rulesOf(t as unknown as Record<string, unknown>)?.tournamentMaxBattles);
  if (max > limit) {
    throw new Error(
      `generate_schedule: tournament_too_many_battles: con ${participants} participantes serían ${max} batallas ` +
        `y el límite del torneo es ${limit}`,
    );
  }
}

async function persistSchedule(
  db: Knex,
  t: TournamentRow,
  tournamentId: string,
  catalogVersion: string,
): Promise<void> {
  const mctx = await buildMaterializeContext(db, tournamentId);
  mctx.tournament.catalog_version = catalogVersion;
  const entries = [...mctx.entriesByBot.values()];

  assertScheduleWithinLimit(t, t.format === "teams" ? mctx.teamsById.size : entries.length);

  // --- Emparejamientos con los generadores puros -----------------------------
  let pairings: Pairing[];
  if (t.format === "teams") {
    if (mctx.teamsById.size < 2) throw new Error("torneo por equipos: hacen falta al menos 2 equipos con plantilla");
    pairings = generateTeams([...mctx.teamsById.values()]);
  } else {
    if (entries.length < 2) throw new Error("generate_schedule: hacen falta al menos 2 inscritos");
    const entrants: Entrant[] = entries.map((e, i) => ({ id: e.botId, seed: i + 1, ownerId: e.ownerId }));
    pairings = generateInitialSchedule(t.format, entrants);
  }

  // --- Persistencia: matches (toda la estructura) + batallas resueltas -------
  const matchIdBySlot = new Map<string, string>();
  for (const p of pairings) {
    const [m] = await db("matches")
      .insert({
        tournament_id: t.id,
        round: p.round,
        state: "scheduled",
        slot: p.slot,
        final: p.final ?? false,
        pairing: JSON.stringify(p),
      })
      .returning("id");
    matchIdBySlot.set(p.slot, m.id as string);
  }

  for (const p of pairings) {
    const matchId = matchIdBySlot.get(p.slot)!;
    if (p.bye) {
      // Descanso: el match se resuelve sin batalla (el que descansa "gana").
      await db("matches")
        .where({ id: matchId })
        .update({
          state: "finished",
          winner_bot_id: t.format === "teams" ? null : p.home,
          winner_team_id: t.format === "teams" ? p.home : null,
        });
      continue;
    }
    if (p.home && p.away) await materializeBattles(mctx, matchId, p);
  }

  await db("tournaments").where({ id: t.id }).update({ state: "running", catalog_version: catalogVersion });

  // Los byes ya resueltos pueden desbloquear matches dependientes (brackets).
  const { resolveDependents } = await import("./results.js");
  for (const p of pairings) {
    if (p.bye) await resolveDependents(mctx, p.slot);
  }
}

// ------------------------------------------------------------ tournament_dry_run

/**
 * E9.M · modo simulacro: valida el torneo de punta a punta SIN escribir nada
 * (ni batallas, ni ratings): genera el calendario en memoria con los inscritos
 * (o con 8 bots de ejemplo si no hay) y simula resultados con las semillas
 * commit-reveal. El informe queda en el payload del propio job.
 */
export async function handleTournamentDryRun(job: JobRow, ctx: HandlerContext): Promise<void> {
  const db = ctx.db;
  const tournamentId = String(job.payload.tournamentId ?? "");
  const t = (await db("tournaments").where({ id: tournamentId }).first()) as TournamentRow | undefined;
  if (!t) throw new Error(`tournament_dry_run: torneo ${tournamentId} inexistente`);

  const entries = await loadEntries(db, tournamentId);
  const entrants: Entrant[] =
    entries.length >= 2
      ? entries.map((e, i) => ({ id: e.botId, seed: i + 1, ownerId: e.ownerId }))
      : Array.from({ length: 8 }, (_, i) => ({ id: `example-bot-${i + 1}`, seed: i + 1 }));

  const seeds = asArray<string>(t.seeds_revealed);
  const simSeeds = seeds.length > 0 ? seeds : ["dry-run-seed"];
  const format: TournamentFormat = t.format === "teams" ? "round_robin" : t.format;
  const pairings = generateInitialSchedule(format, entrants);

  // Simulación determinista: gana el lado que dicte la semilla derivada.
  const resolved = new Map<string, { winner: string; loser: string }>();
  const pending = [...pairings];
  let simulated = 0;
  let guard = pairings.length * 4;
  while (pending.length > 0 && guard-- > 0) {
    const p = pending.shift()!;
    let home = p.home ?? (p.homeSource ? (resolved.get(p.homeSource.slot)?.[p.homeSource.take] ?? null) : null);
    let away = p.away ?? (p.awaySource ? (resolved.get(p.awaySource.slot)?.[p.awaySource.take] ?? null) : null);
    if (p.bye && home) {
      resolved.set(p.slot, { winner: home, loser: home });
      continue;
    }
    if (!home || !away) {
      pending.push(p);
      continue;
    }
    const h = deriveBattleSeed(simSeeds, p.slot, 1);
    const homeWins = parseInt(h.slice(0, 2), 16) % 2 === 0;
    resolved.set(p.slot, { winner: homeWins ? home : away, loser: homeWins ? away : home });
    simulated++;
  }

  const finalPairing = pairings.find((p) => p.final);
  const report = {
    ok: pending.length === 0,
    format: t.format,
    entrants: entrants.length,
    matches: pairings.length,
    simulatedBattles: simulated,
    champion: finalPairing ? (resolved.get(finalPairing.slot)?.winner ?? null) : null,
    usedExampleBots: entries.length < 2,
    at: new Date().toISOString(),
  };
  // V1 ADM-4 (H-REV354-4) · mismo testigo de la entrega que el final del trabajo (queue.ts `fenceOf`): un dry-run
  // tardío de una entrega antigua no pisa el payload de otra.
  const fence = fenceOf(job);
  await db("jobs")
    .where({ id: job.id })
    .modify((q) => {
      if (fence) q.where({ status: "running", locked_by: fence.lockedBy, attempts: fence.attempts });
    })
    .update({ payload: JSON.stringify({ ...job.payload, report }) });
}
