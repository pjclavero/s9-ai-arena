/**
 * Memoria persistente · lo que ocurre alrededor de una batalla (MB-201, docs/technical/bot-memory.md).
 *
 *  1. `freezePracticeMemory` · al CREAR una práctica: qué bots tienen memoria y en qué rama. Cambiar la rama después
 *     no cambia una práctica que ya está en la cola.
 *  2. `pinBattleMemory` · al EMPEZAR: fija la instantánea de la que parte cada bot y la entrega. Un reintento parte de
 *     lo mismo.
 *  3. `commitBattleMemory` · al ACABAR, dentro de la transacción que cierra la batalla: valida, funde y guarda. Si la
 *     batalla no se cierra, no se ha aprendido nada.
 *
 * QUIÉN VE QUÉ. Un bot sólo recibe lo de su propio espacio: su versión y, si juega con un equipo, la memoria de ESE
 * equipo en ESA competición. En una práctica sólo tienen memoria los bots de quien la crea: así nadie guarda en su
 * cuenta, ni lee, lo que aprende el bot de otra persona.
 *
 * CERROJOS. Siempre la cuenta (por id) y después sus espacios (por clave).
 */
import { gunzipSync, gzipSync } from "node:zlib";
import type { Knex } from "knex";
import { battleStarters } from "./lineups.js";
import { canonicalHashInput, versionSubject, type MemoryPolicy } from "../../../../packages/competition/contracts.js";
import {
  battleOrder,
  checkData,
  contributionOrder,
  foldBase,
  foldContributions,
  inheritedFor,
  MEMORY_LIMITS,
  sha256Hex,
  type CheckedData,
  type CollectedMemory,
  type Contribution,
  type MemoryChanges,
  type MemoryData,
  type MemoryEnvironment,
  type MemoryOffer,
  type MemoryWrite,
  type StoredMemory,
} from "../../../../packages/competition/memory.js";

type Db = Knex | Knex.Transaction;

/** Versiones anteriores que se miran para heredar. */
const INHERIT_VERSIONS = 5;
/** Techo al descomprimir: lo guardado nunca lo supera, y un dato dañado no agota la memoria del proceso. */
const MAX_INFLATED = MEMORY_LIMITS.maxBytes * 16;

export const packJson = (json: string): Buffer => gzipSync(Buffer.from(json, "utf8"));
export const unpackJson = (data: Buffer): unknown =>
  JSON.parse(gunzipSync(data, { maxOutputLength: MAX_INFLATED }).toString("utf8"));

/** JSON canónico de una instantánea, o `null` si está dañada: no cuadra con su huella o no se puede leer. */
export function openStored(row: { data: Buffer; sha256: string }): string | null {
  try {
    const json = gunzipSync(row.data, { maxOutputLength: MAX_INFLATED }).toString("utf8");
    return sha256Hex(json) === row.sha256 ? json : null;
  } catch {
    return null;
  }
}

function logError(msg: string, detail: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: "error", msg, ...detail }));
}

/** Bloquea la memoria de unas cuentas hasta el final de la transacción: cuota y borrados no se cruzan. */
export async function lockMemoryOwners(trx: Db, ownerIds: readonly string[]): Promise<void> {
  for (const id of [...new Set(ownerIds)].sort()) {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [`memory:${id}`]);
  }
}

// ───────────────────────────────────── 1 · Al crear la práctica ─────────────────────────────────────

/** Un bot con memoria en esta batalla. `slot` es su puesto en el orden fijo (bando, id): decide los conflictos. */
interface MemoryBot {
  botId: string;
  version: number;
  ownerId: string;
  slot: number;
  teamId: string | null;
  /** A quién le cuenta la memoria de equipo. */
  teamOwnerId: string | null;
  branchId: string | null;
  teamBranchId: string | null;
}

interface Participant {
  bot_id: string;
  version: number;
  team: string;
}

async function memoryBots(
  trx: Db,
  participants: readonly Participant[],
  tournament: { id: string; byTeams: boolean } | null,
): Promise<MemoryBot[]> {
  const sorted = [...participants].sort((a, b) =>
    a.team !== b.team ? (a.team < b.team ? -1 : 1) : a.bot_id < b.bot_id ? -1 : 1,
  );
  const ids = sorted.map((p) => p.bot_id);
  const rows: { id: string; owner_id: string; team_id: string | null; captain_id: string | null }[] = await trx(
    "bots as b",
  )
    .leftJoin("entries as e", (j) =>
      j.on("e.bot_id", "b.id").andOnVal("e.tournament_id", tournament?.id ?? "00000000-0000-0000-0000-000000000000"),
    )
    // En un torneo manda la inscripción: si no dice el equipo, no hay memoria de equipo. El equipo de HOY del bot puede
    // ser otro, y entrar en él a mitad de torneo no da derecho a lo que aprendió.
    .joinRaw(`LEFT JOIN teams t ON t.id = ${tournament ? "e.team_id" : "b.team_id"}`)
    .whereIn("b.id", ids)
    .select("b.id", "b.owner_id", "t.id as team_id", "t.captain_id");
  const byId = new Map(rows.map((r) => [r.id, r]));
  return sorted.flatMap((p, slot) => {
    const r = byId.get(p.bot_id);
    if (!r) return [];
    const withTeam = r.team_id !== null && (tournament === null || tournament.byTeams);
    return [
      {
        botId: p.bot_id,
        version: p.version,
        ownerId: r.owner_id,
        slot,
        teamId: withTeam ? r.team_id : null,
        teamOwnerId: withTeam ? r.captain_id : null,
        branchId: null,
        teamBranchId: null,
      },
    ];
  });
}

const asJson = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;

/** Va en la transacción que crea la práctica. Con la memoria de prácticas apagada no escribe nada. */
export async function freezePracticeMemory(trx: Db, battleId: string, requesterId: string): Promise<void> {
  const settings = await trx("memory_settings").first("practice");
  const policy = asJson<MemoryPolicy>(settings.practice);
  if (!policy.enabled) return;
  const participants: Participant[] = await trx("participants").where({ battle_id: battleId });
  const bots = (await memoryBots(trx, participants, null)).filter((b) => b.ownerId === requesterId);
  if (bots.length === 0) return;
  const branches: { id: string; scope: string; subject_id: string }[] = await trx("memory_spaces")
    .where({ owner_id: requesterId, in_practice: true })
    .select("id", "scope", "subject_id");
  const branchOf = (scope: string, subject: string) =>
    branches.find((s) => s.scope === scope && s.subject_id === subject)?.id ?? null;
  for (const b of bots) {
    // En una práctica, la memoria del equipo es de quien practica: su copia, no la del equipo entero.
    b.teamOwnerId = b.teamId ? requesterId : null;
    b.branchId = branchOf("bot_version", versionSubject(b));
    b.teamBranchId = b.teamId ? branchOf("team", b.teamId) : null;
  }
  await trx("memory_battles").insert({
    battle_id: battleId,
    context: `practice:${requesterId}`,
    policy: JSON.stringify(policy),
    bots: JSON.stringify(bots),
    spaces: branches.length ? bots.flatMap((b) => [b.branchId, b.teamBranchId].filter((x) => x !== null)) : [],
  });
}

// ───────────────────────────────────────── 2 · Al empezar ─────────────────────────────────────────

/** Instantáneas de las que parte un bot. */
interface BotInputs {
  own: string | null;
  inherit: string[];
  team: string | null;
}

interface BattleRef {
  id: string;
  tournament_id: string | null;
  official: boolean;
}

interface Frozen {
  context: string;
  policy: MemoryPolicy;
  bots: MemoryBot[];
  inputs: Record<string, BotInputs> | null;
}

async function loadFrozen(trx: Db, battleId: string): Promise<Frozen | null> {
  const row = await trx("memory_battles").where({ battle_id: battleId }).first();
  return row
    ? { context: row.context, policy: asJson(row.policy), bots: asJson(row.bots), inputs: asJson(row.inputs) }
    : null;
}

/** Puerto `CompetitionPorts.memoryPolicy`. `null` = este torneo no usa memoria (V1). */
export async function memoryPolicy(db: Db, tournamentId: string): Promise<MemoryPolicy | null> {
  const row = await db("memory_tournament_policies").where({ tournament_id: tournamentId }).first("policy");
  return row ? asJson<MemoryPolicy>(row.policy) : null;
}

/**
 * SQL, para una consulta sobre `battles`: ¿le toca esperar a un juego anterior de su serie? Sólo en batallas oficiales de
 * un torneo con memoria, donde cada juego parte de lo que enseñaron los anteriores. La memoria se funde en la misma
 * transacción que cierra la batalla: «terminada» quiere decir también «fundida». Uno fallido o cancelado no se espera;
 * tampoco uno que ya nadie va a jugar (ni trabajo vivo ni quien lo esté ejecutando): la serie no se queda atascada.
 * Una que ya empezó (`running`) no espera si otro worker retoma su trabajo: tiene su memoria fijada. Si la rescata el
 * barrido de huérfanas vuelve a `scheduled` y espera como las demás, aunque conserva esa memoria.
 */
export const WAITS_FOR_SERIES_SQL = `(
  battles.status = 'scheduled'
  AND battles.official
  AND EXISTS (
    SELECT 1 FROM memory_tournament_policies mp
    WHERE mp.tournament_id = battles.tournament_id AND (mp.policy->>'enabled')::boolean
  )
  AND EXISTS (
    SELECT 1 FROM battles prev
    WHERE prev.match_id = battles.match_id AND prev.game_index < battles.game_index
      AND prev.status IN ('scheduled', 'running')
      AND (
        (prev.status = 'running' AND prev.lease_expires_at > now())
        OR EXISTS (
          SELECT 1 FROM jobs pj
          WHERE pj.dedupe_key = 'run_battle:' || prev.id AND pj.status IN ('queued', 'running')
        )
      )
  )
)`;

async function freezeTournamentMemory(trx: Db, battle: BattleRef, participants: Participant[]): Promise<Frozen | null> {
  if (!battle.tournament_id || !battle.official) return null;
  const policy = await memoryPolicy(trx, battle.tournament_id);
  if (!policy?.enabled) return null;
  const t = await trx("tournaments").where({ id: battle.tournament_id }).first("format");
  const bots = await memoryBots(trx, participants, { id: battle.tournament_id, byTeams: t.format === "teams" });
  // Un suplente no está en `entries`: su equipo es aquel con el que juega, no el que tenga hoy su bot.
  for (const side of await battleStarters(trx, battle.id)) {
    const team = await trx("teams").where({ id: side.teamId }).first("captain_id");
    const ids = new Set(side.starters.map((s) => s.bot.botId));
    for (const b of bots) if (ids.has(b.botId)) Object.assign(b, { teamId: side.teamId, teamOwnerId: team.captain_id });
  }
  const context = `official:${battle.tournament_id}`;
  await trx("memory_battles").insert({
    battle_id: battle.id,
    context,
    policy: JSON.stringify(policy),
    bots: JSON.stringify(bots),
  });
  return { context, policy, bots, inputs: null };
}

interface SpaceRef {
  scope: "bot_version" | "team";
  subjectId: string;
  branchId: string | null;
}
const ownRef = (b: MemoryBot): SpaceRef => ({
  scope: "bot_version",
  subjectId: versionSubject(b),
  branchId: b.branchId,
});
const teamRef = (b: MemoryBot): SpaceRef => ({ scope: "team", subjectId: b.teamId!, branchId: b.teamBranchId });

const whereSpace = (q: Knex.QueryBuilder, context: string, ref: SpaceRef) =>
  ref.branchId ? q.where({ id: ref.branchId }) : q.where({ scope: ref.scope, subject_id: ref.subjectId, context });

interface SnapshotRow {
  id: string;
  n: number;
  memory_schema: string;
  data: Buffer;
  sha256: string;
}
/** El mayor `integer` de PostgreSQL. */
const MAX_N = 2_147_483_647;
const SNAPSHOT_DATA = ["id", "n", "memory_schema", "data", "sha256"];

function toStored(row: SnapshotRow): StoredMemory | null {
  const json = openStored(row);
  if (json === null) logError("instantánea de memoria dañada: se usa la anterior", { snapshotId: row.id });
  return json === null ? null : { snapshotId: row.id, schema: row.memory_schema, json };
}

/** La última instantánea sana de un espacio. Una dañada no detiene la batalla ni llega a un bot: se salta. */
async function newestStored(trx: Db, spaceId: string, upTo = MAX_N): Promise<StoredMemory | null> {
  for (let before = upTo; ;) {
    const row: SnapshotRow | undefined = await trx("memory_snapshots")
      .where({ space_id: spaceId })
      .andWhere("n", "<", before)
      .orderBy("n", "desc")
      .first(SNAPSHOT_DATA);
    if (!row) return null;
    const stored = toStored(row);
    if (stored) return stored;
    before = row.n;
  }
}

type StoredById = Map<string, StoredMemory>;

async function pinInputs(
  trx: Db,
  f: Frozen,
): Promise<{ inputs: Record<string, BotInputs>; spaces: string[]; stored: StoredById }> {
  const inputs: Record<string, BotInputs> = {};
  const spaces = new Set<string>();
  const stored: StoredById = new Map();
  const use = async (spaceId: string): Promise<string | null> => {
    const s = await newestStored(trx, spaceId);
    if (!s) return null;
    stored.set(s.snapshotId, s);
    return s.snapshotId;
  };
  const headOf = async (ref: SpaceRef): Promise<string | null> => {
    const space = await whereSpace(trx("memory_spaces"), f.context, ref).first("id");
    if (!space) return null;
    spaces.add(space.id);
    return use(space.id);
  };
  for (const b of f.bots) {
    const own = await headOf(ownRef(b));
    const team = b.teamId ? await headOf(teamRef(b)) : null;
    const inherit: string[] = [];
    if (f.policy.inherit && own === null && !b.branchId) {
      const older = await trx("memory_spaces")
        .where({ scope: "bot_version", bot_id: b.botId, context: f.context })
        .andWhere("bot_version", "<", b.version)
        .orderBy("bot_version", "desc")
        .limit(INHERIT_VERSIONS)
        .select("id");
      for (const { id } of older) {
        const snapshotId = await use(id);
        if (!snapshotId) continue;
        inherit.push(snapshotId);
        spaces.add(id);
      }
    }
    inputs[b.botId] = { own, inherit, team };
  }
  return { inputs, spaces: [...spaces], stored };
}

/** Las instantáneas pedidas, sin las borradas ni las dañadas. */
async function loadStored(trx: Db, ids: readonly string[]): Promise<StoredById> {
  const rows: SnapshotRow[] = ids.length
    ? await trx("memory_snapshots")
        .whereIn("id", [...new Set(ids)])
        .select(SNAPSHOT_DATA)
    : [];
  return new Map(rows.flatMap((r) => toStored(r) ?? []).map((s) => [s.snapshotId, s]));
}

const ownersOf = (bots: readonly MemoryBot[]): string[] =>
  bots.flatMap((b) => [b.ownerId, b.teamOwnerId]).filter((x) => x !== null);

/**
 * A quién le cuenta AHORA la memoria oficial de cada equipo: a su capitán, o a quien la tenga si el equipo ya no existe.
 * Lo congelado al empezar puede ser de un capitán que ya no está.
 */
async function withCurrentTeamOwners(trx: Db, f: Frozen): Promise<MemoryBot[]> {
  const ids = [...new Set(f.bots.flatMap((b) => b.teamId ?? []))];
  if (!f.context.startsWith("official:") || ids.length === 0) return f.bots;
  const owners = new Map<string, string>();
  const spaces = await trx("memory_spaces")
    .where({ scope: "team", context: f.context })
    .whereIn("subject_id", ids)
    .select("subject_id", "owner_id");
  for (const s of spaces) owners.set(s.subject_id, s.owner_id);
  for (const t of await trx("teams").whereIn("id", ids).select("id", "captain_id")) owners.set(t.id, t.captain_id);
  return f.bots.map((b) => (b.teamId ? { ...b, teamOwnerId: owners.get(b.teamId) ?? b.teamOwnerId } : b));
}

/** Lo que se le ofrece a cada bot, o `null` si en esta batalla no hay memoria. */
export async function pinBattleMemory(
  db: Db,
  battle: BattleRef,
  participants: Participant[],
): Promise<Record<string, MemoryOffer> | null> {
  return db.transaction(async (trx) => {
    const frozen = (await loadFrozen(trx, battle.id)) ?? (await freezeTournamentMemory(trx, battle, participants));
    if (!frozen) return null;
    await lockMemoryOwners(trx, ownersOf(frozen.bots));
    const idsOf = (i: Record<string, BotInputs>) =>
      Object.values(i)
        .flatMap((x) => [x.own, ...x.inherit, x.team])
        .filter((id) => id !== null);
    let inputs = frozen.inputs;
    let stored: StoredById = inputs ? await loadStored(trx, idsOf(inputs)) : new Map();
    // Primera vez, o un reintento cuya instantánea ya borró su dueño o se ha dañado.
    if (!inputs || idsOf(inputs).some((id) => !stored.has(id))) {
      const pin = await pinInputs(trx, frozen);
      inputs = pin.inputs;
      stored = pin.stored;
      await trx("memory_battles")
        .where({ battle_id: battle.id })
        .update({ inputs: JSON.stringify(inputs), spaces: pin.spaces });
    }
    const get = (id: string | null) => (id ? (stored.get(id) ?? null) : null);
    const offers: Record<string, MemoryOffer> = {};
    for (const b of frozen.bots) {
      const i = inputs[b.botId];
      const empty = frozen.policy.start === "empty";
      offers[b.botId] = {
        maxBytes: frozen.policy.maxBytes,
        maxWrites: frozen.policy.maxWritesPerBattle,
        // Elegir una rama es pedir esa memoria: se entrega aunque la política empiece de cero.
        own: empty && !b.branchId ? null : get(i.own),
        inherit: empty ? [] : i.inherit.map((id) => get(id)!),
        hasTeam: b.teamId !== null,
        team: empty && !b.teamBranchId ? null : get(i.team),
      };
    }
    return offers;
  });
}

// ─────────────────────────────────────────── 3 · Al acabar ───────────────────────────────────────────

/** Motivos del registro, uno por ámbito. La web los traduce. */
export type MemoryOutcome =
  | "saved"
  /** Se guardó, pero al fundirla con una batalla anterior que acabó más tarde ya no entra. */
  | "displaced"
  | "nothing"
  | "invalid"
  | "incompatible"
  | "too_big"
  | "space_full"
  | "account_full"
  | "branch_deleted"
  | "disqualified"
  | "not_counted"
  | "storage_failed";

export interface CommitInput {
  battleId: string;
  battleCreatedAt: Date | string;
  /** Número de juego de su serie; 1 si no es de una serie. */
  gameIndex?: number;
  /** Sólo una batalla terminada con normalidad enseña algo. */
  counts: boolean;
  disqualified: ReadonlySet<string>;
  outputs: Readonly<Record<string, CollectedMemory>>;
  environment: MemoryEnvironment;
}

interface BotResult {
  individual: MemoryOutcome;
  team: MemoryOutcome | null;
  lines: string[];
}

/** Lo que se guarda en `ops`: con el bot, para poder corregir después su línea del registro. */
type StoredContribution = Contribution & { botId: string };

/** Un espacio que recibe aportaciones. */
interface Target {
  ref: SpaceRef;
  ownerId: string;
  bot: MemoryBot;
  inherited: StoredMemory | null;
  items: StoredContribution[];
}

/** Línea del registro de OTRA batalla que hay que corregir al volver a fundirla con ésta. */
interface Revision {
  battleId: string;
  botId: string;
  field: "individual" | "team";
  applied: boolean;
}

/** Ejecuta algo en su propio punto de retorno: si falla se deshace sólo eso, queda escrito y devuelve `null`. */
async function isolated<T>(trx: Db, battleId: string, f: (sp: Db) => Promise<T>): Promise<T | null> {
  try {
    return await trx.transaction(f);
  } catch (err) {
    logError("memoria de la batalla no guardada", {
      battleId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Guarda lo aprendido en una batalla. Nunca impide cerrarla: el resultado deportivo manda. Cada espacio y cada línea
 * del registro van en su propio punto de retorno, así que un fallo en lo de un bot no toca lo de los demás.
 */
export async function commitBattleMemory(trx: Knex.Transaction, input: CommitInput): Promise<void> {
  const frozen = await loadFrozen(trx, input.battleId);
  if (!frozen) return;
  const revisions: Revision[] = [];
  const results =
    (await isolated(trx, input.battleId, (sp) => learn(sp, input, frozen, revisions))) ??
    new Map<string, BotResult>(
      frozen.bots.map((b) => [
        b.botId,
        { individual: "storage_failed", team: b.teamId ? "storage_failed" : null, lines: [] },
      ]),
    );
  for (const b of frozen.bots) {
    const r = results.get(b.botId)!;
    const write = (lines: string[]) =>
      isolated(trx, input.battleId, (sp) => writeJournal(sp, input.battleId, frozen, b, { ...r, lines }));
    if ((await write(r.lines)) === null && r.lines.length > 0) await write([]);
  }
  if (revisions.length > 0) await isolated(trx, input.battleId, (sp) => reviseJournal(sp, revisions));
}

async function writeJournal(trx: Db, battleId: string, f: Frozen, b: MemoryBot, r: BotResult): Promise<true> {
  let { individual, lines } = r;
  let bytes = lines.length > 0 ? Buffer.byteLength(JSON.stringify(lines), "utf8") : 0;
  if (bytes > 0 && !(await fitsAccount(trx, b.ownerId, bytes))) {
    [lines, bytes] = [[], 0];
    if (individual === "nothing") individual = "account_full";
  }
  await trx("memory_journal")
    .insert({
      battle_id: battleId,
      bot_id: b.botId,
      version: b.version,
      owner_id: b.ownerId,
      context: f.context,
      individual,
      team: r.team,
      lines: JSON.stringify(lines),
      bytes,
    })
    .onConflict(["battle_id", "bot_id"])
    .ignore();
  return true;
}

/** En orden fijo: dos cierres a la vez no se bloquean entre sí. */
async function reviseJournal(trx: Db, revisions: Revision[]): Promise<true> {
  const key = (r: Revision) => `${r.battleId}|${r.botId}|${r.field}`;
  for (const r of [...revisions].sort((a, b) => (key(a) < key(b) ? -1 : 1))) {
    const [from, to]: MemoryOutcome[] = r.applied ? ["displaced", "saved"] : ["saved", "displaced"];
    await trx("memory_journal")
      .where({ battle_id: r.battleId, bot_id: r.botId, [r.field]: from })
      .update({ [r.field]: to });
  }
  return true;
}

async function learn(trx: Db, input: CommitInput, f: Frozen, revisions: Revision[]): Promise<Map<string, BotResult>> {
  // Las cuentas de ahora, antes de tocar ningún espacio: mismo orden de cerrojos en todas partes.
  const bots = await withCurrentTeamOwners(trx, f);
  await lockMemoryOwners(trx, ownersOf(bots));
  const results = new Map<string, BotResult>();
  const targets = new Map<string, Target>();
  const inherited = await loadStored(
    trx,
    Object.values(f.inputs ?? {}).flatMap((i) => i.inherit),
  );

  for (const b of bots) {
    const settle = (o: MemoryOutcome) =>
      results.set(b.botId, { individual: o, team: b.teamId ? o : null, lines: [] }).get(b.botId)!;
    if (!input.counts || !f.inputs) {
      settle("not_counted");
      continue;
    }
    if (input.disqualified.has(b.botId)) {
      settle("disqualified");
      continue;
    }
    const out = Object.hasOwn(input.outputs, b.botId) ? input.outputs[b.botId] : null;
    if (out?.problem) {
      settle(out.problem);
      continue;
    }
    const result = settle("nothing");
    if (!out) continue;
    const writes = out.writes.map((w) => JSON.parse(w) as MemoryWrite);
    result.lines = writes.flatMap((w) => w.log);
    const push = (ref: SpaceRef, ownerId: string, from: StoredMemory | null, pick: PickChanges) => {
      const key = ref.branchId ?? `${ref.scope}|${ref.subjectId}`;
      const t = targets.get(key) ?? { ref, ownerId, bot: b, inherited: from, items: [] };
      targets.set(key, t);
      writes.forEach((w, i) => {
        const changes = pick(w);
        if (!changes) return;
        const order = contributionOrder(orderOf(input), b.slot, i);
        t.items.push({ botId: b.botId, order, schema: out.memorySchema, changes });
      });
    };
    const from = f.policy.start === "empty" ? [] : f.inputs[b.botId].inherit.flatMap((id) => inherited.get(id) ?? []);
    const mine = inheritedFor({ own: null, inherit: from }, out.memorySchema);
    push(ownRef(b), b.ownerId, mine, (w) => w.individual);
    // Sin equipo, una aportación de equipo no tiene destino: se ignora.
    if (b.teamId) push(teamRef(b), b.teamOwnerId!, null, (w) => w.team);
  }

  for (const key of [...targets.keys()].sort()) {
    const t = targets.get(key)!;
    if (t.items.length === 0) continue;
    const saved = await isolated(trx, input.battleId, (sp) => saveSpace(sp, input, f, t));
    if (saved) revisions.push(...saved.revisions);
    const field = t.ref.scope === "team" ? "team" : "individual";
    for (const { botId, order } of t.items) {
      const r = results.get(botId)!;
      // Con varios mensajes, basta uno que no entre para decirlo.
      if (r[field] === "nothing" || r[field] === "saved") r[field] = saved ? saved.outcome(order) : "storage_failed";
    }
  }
  return results;
}
const orderOf = (i: CommitInput): string => battleOrder(i.battleCreatedAt, i.battleId, i.gameIndex);
type PickChanges = (w: MemoryWrite) => MemoryChanges | null;

const FOLD_OUTCOME = {
  applied: "saved",
  incompatible: "incompatible",
  too_big: "too_big",
  invalid: "invalid",
} as const;

interface Saved {
  outcome: (order: string) => MemoryOutcome;
  revisions: Revision[];
}

/** Funde las aportaciones de la batalla en un espacio y deja UNA instantánea nueva. */
async function saveSpace(trx: Db, input: CommitInput, f: Frozen, t: Target): Promise<Saved> {
  const all = (o: MemoryOutcome): Saved => ({ outcome: () => o, revisions: [] });
  if (!t.ref.branchId) {
    const team = t.ref.scope === "team";
    await trx("memory_spaces")
      .insert({
        scope: t.ref.scope,
        subject_id: t.ref.subjectId,
        context: f.context,
        owner_id: t.ownerId,
        bot_id: team ? null : t.bot.botId,
        bot_version: team ? null : t.bot.version,
        team_id: team ? t.bot.teamId : null,
        allow_export: f.policy.allowExport,
      })
      .onConflict(["scope", "subject_id", "context"])
      .ignore();
  }
  const space = await whereSpace(trx("memory_spaces"), f.context, t.ref).forUpdate().first();
  if (!space) return all("branch_deleted");
  // El equipo cambió de capitán: la cuota pasa al de ahora. Se comprueba con el espacio ya bloqueado: si entretanto ha
  // vuelto a cambiar o se ha borrado el equipo, no se le devuelve a quien ya no lo es.
  if (space.owner_id !== t.ownerId) {
    await trx("memory_spaces")
      .where({ id: space.id })
      .whereExists(trx("teams").select("id").where({ id: t.bot.teamId, captain_id: t.ownerId }))
      .update({ owner_id: t.ownerId });
  }

  // Sin los datos: con el cerrojo puesto, esta lista ya no cambia.
  const snaps: { id: string; n: number; battle_id: string | null; fold_order: string | null }[] = await trx(
    "memory_snapshots",
  )
    .where({ space_id: space.id })
    .orderBy("n", "asc")
    .select("id", "n", "battle_id", "fold_order");
  if (snaps.some((s) => s.battle_id === input.battleId)) return all("saved");

  const fresh = snaps.length === 0 && t.inherited !== null;
  if (snaps.length + (fresh ? 2 : 1) > f.policy.keepSnapshots) return all("space_full");

  // Lo que aprendieron batallas posteriores en el orden se vuelve a fundir con lo de ésta: ni empezar ni acabar antes
  // da ventaja. Si la instantánea de partida está dañada, se parte de otra anterior y se funde también lo de después.
  const mineOrder = orderOf(input);
  const start = foldBase(
    snaps.map((s) => ({ n: s.n, order: s.fold_order })),
    mineOrder,
  );
  const stored = start > 0 ? await newestStored(trx, space.id, snaps[start - 1].n + 1) : null;
  const from = stored ? snaps.findIndex((s) => s.id === stored.snapshotId) + 1 : 0;
  const later = snaps.slice(from).map((s) => s.id);
  const earlier: StoredContribution[] = (
    later.length ? await trx("memory_snapshots").whereIn("id", later).whereNotNull("ops").select("ops") : []
  ).flatMap((r: { ops: Buffer }) => unpackJson(r.ops) as StoredContribution[]);
  const base = stored ?? t.inherited;
  const folded = foldContributions(
    base && { data: JSON.parse(base.json) as MemoryData, schema: base.schema },
    [...earlier, ...t.items],
    f.policy.maxBytes,
  );
  const applied = (c: Contribution) => folded.outcomes.get(c.order) === "applied";
  const outcome = (order: string): MemoryOutcome => FOLD_OUTCOME[folded.outcomes.get(order)!];
  if (!t.items.some(applied)) return { outcome, revisions: [] };

  const next = checkData(folded.data, f.policy.maxBytes);
  const root = fresh ? checkData(JSON.parse(t.inherited!.json), MEMORY_LIMITS.maxBytes) : null;
  const opsJson = JSON.stringify(t.items);
  const needed = next.bytes + Buffer.byteLength(opsJson, "utf8") + (root?.bytes ?? 0);
  if (!(await fitsAccount(trx, t.ownerId, needed))) return all("account_full");

  let n = space.last_n as number;
  let parentId = snaps.at(-1)?.id ?? null;
  if (root) {
    parentId = await insertSnapshot(trx, space.id, ++n, root, {
      kind: "inherit",
      parent_id: t.inherited!.snapshotId,
      memory_schema: t.inherited!.schema,
    });
  }
  await insertSnapshot(trx, space.id, ++n, next, {
    kind: "battle",
    parent_id: parentId,
    memory_schema: folded.schema!,
    battle_id: input.battleId,
    environment: JSON.stringify(input.environment),
    opsJson,
    // Lleva dentro una herencia que no está en el historial: lo siguiente parte de aquí, no de antes.
    fold_order: !fresh && !stored && t.inherited ? null : mineOrder,
  });
  await trx("memory_spaces").where({ id: space.id }).update({ last_n: n });

  const revisions = new Map<string, Revision>();
  const field = t.ref.scope === "team" ? "team" : "individual";
  for (const c of earlier) {
    const battleId = c.order.split("|")[1];
    const key = `${battleId}|${c.botId}`;
    const ok = applied(c) && (revisions.get(key)?.applied ?? true);
    revisions.set(key, { battleId, botId: c.botId, field, applied: ok });
  }
  return { outcome, revisions: [...revisions.values()] };
}

export async function insertSnapshot(
  trx: Db,
  spaceId: string,
  n: number,
  checked: CheckedData,
  { opsJson, ...columns }: Record<string, unknown> & { opsJson?: string },
): Promise<string> {
  const data = packJson(checked.json);
  const ops = opsJson === undefined ? null : packJson(opsJson);
  const [{ id }] = await trx("memory_snapshots")
    .insert({
      space_id: spaceId,
      n,
      data,
      ops,
      bytes: checked.bytes,
      ops_bytes: opsJson === undefined ? 0 : Buffer.byteLength(opsJson, "utf8"),
      stored_bytes: data.length + (ops?.length ?? 0),
      sha256: checked.sha256,
      ...columns,
    })
    .returning("id");
  return id;
}

/**
 * Lo que ocupa una cuenta: datos, cambios de cada batalla y líneas del registro. Todo sin comprimir, que es lo que su
 * dueño puede calcular y nunca es menos de lo que hay en disco.
 */
export async function usedBytes(db: Db, ownerId: string): Promise<{ total: number; journal: number }> {
  const { rows } = await db.raw(
    `SELECT (SELECT COALESCE(sum(s.bytes + s.ops_bytes), 0) FROM memory_snapshots s
               JOIN memory_spaces e ON e.id = s.space_id WHERE e.owner_id = ?)::bigint AS snapshots,
            (SELECT COALESCE(sum(bytes), 0) FROM memory_journal WHERE owner_id = ?)::bigint AS journal`,
    [ownerId, ownerId],
  );
  const journal = Number(rows[0].journal);
  return { total: Number(rows[0].snapshots) + journal, journal };
}

/** Exige `lockMemoryOwners`. */
export async function fitsAccount(trx: Db, ownerId: string, extraBytes: number): Promise<boolean> {
  const { account_max_bytes: max } = await trx("memory_settings").first("account_max_bytes");
  return (await usedBytes(trx, ownerId)).total + extraBytes <= Number(max);
}
