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
  checkData,
  contributionOrder,
  foldContributions,
  inheritedFor,
  MEMORY_LIMITS,
  MEMORY_SCHEMA_RE,
  MemoryError,
  parseWrite,
  sha256Hex,
  type CheckedData,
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
    .joinRaw("LEFT JOIN teams t ON t.id = COALESCE(e.team_id, b.team_id)")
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

interface Pinned {
  /** Último número visto en el espacio; 0 = estaba vacío. */
  n: number;
  snapshotId: string | null;
}
interface BotInputs {
  own: Pinned;
  inherit: string[];
  team: Pinned | null;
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

/** Última instantánea de un espacio, y el espacio aunque esté vacío. */
async function headOf(trx: Db, context: string, ref: SpaceRef): Promise<{ spaceId: string | null; head: Pinned }> {
  const space = await whereSpace(trx("memory_spaces"), context, ref).first("id", "last_n");
  if (!space) return { spaceId: null, head: { n: 0, snapshotId: null } };
  const snap = await trx("memory_snapshots").where({ space_id: space.id }).orderBy("n", "desc").first("id");
  return { spaceId: space.id, head: { n: space.last_n, snapshotId: snap?.id ?? null } };
}

async function pinInputs(
  trx: Db,
  f: Frozen,
): Promise<{ inputs: Record<string, BotInputs>; spaces: string[]; inheritSpaces: string[] }> {
  const inputs: Record<string, BotInputs> = {};
  const spaces = new Set<string>();
  const inheritSpaces = new Set<string>();
  for (const b of f.bots) {
    const own = await headOf(trx, f.context, ownRef(b));
    const team = b.teamId ? await headOf(trx, f.context, teamRef(b)) : null;
    for (const s of [own.spaceId, team?.spaceId]) if (s) spaces.add(s);
    const inherit: string[] = [];
    if (f.policy.inherit && own.head.snapshotId === null && !b.branchId) {
      const older = await trx("memory_spaces")
        .where({ scope: "bot_version", bot_id: b.botId, context: f.context })
        .andWhere("bot_version", "<", b.version)
        .orderBy("bot_version", "desc")
        .limit(INHERIT_VERSIONS)
        .select("id");
      for (const { id } of older) {
        const snap = await trx("memory_snapshots").where({ space_id: id }).orderBy("n", "desc").first("id");
        if (!snap) continue;
        inherit.push(snap.id);
        inheritSpaces.add(id);
      }
    }
    inputs[b.botId] = { own: own.head, inherit, team: team?.head ?? null };
  }
  return { inputs, spaces: [...spaces], inheritSpaces: [...inheritSpaces] };
}

async function loadStored(trx: Db, ids: readonly (string | null)[]): Promise<Map<string, StoredMemory>> {
  const wanted = [...new Set(ids.filter((x): x is string => x !== null))];
  const rows: { id: string; memory_schema: string; data: Buffer; sha256: string }[] = wanted.length
    ? await trx("memory_snapshots").whereIn("id", wanted).select("id", "memory_schema", "data", "sha256")
    : [];
  return new Map(
    rows.map((r) => {
      const data = unpackJson(r.data) as MemoryData;
      if (sha256Hex(canonicalHashInput(data)) !== r.sha256) throw new Error(`instantánea de memoria dañada: ${r.id}`);
      return [r.id, { snapshotId: r.id, schema: r.memory_schema, data }];
    }),
  );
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
    await lockMemoryOwners(
      trx,
      frozen.bots.flatMap((b) => [b.ownerId, b.teamOwnerId]).filter((x) => x !== null),
    );
    const idsOf = (i: Record<string, BotInputs>) =>
      Object.values(i).flatMap((x) => [x.own.snapshotId, ...x.inherit, x.team?.snapshotId ?? null]);
    let inputs = frozen.inputs;
    let stored = inputs ? await loadStored(trx, idsOf(inputs)) : null;
    // Primera vez, o un reintento tardío de una batalla dada por fallida cuya instantánea ya borró su dueño.
    if (!inputs || idsOf(inputs).some((id) => id !== null && !stored!.has(id))) {
      const pin = await pinInputs(trx, frozen);
      inputs = pin.inputs;
      stored = await loadStored(trx, idsOf(inputs));
      await trx("memory_battles")
        .where({ battle_id: battle.id })
        .update({ inputs: JSON.stringify(inputs), spaces: [...pin.spaces, ...pin.inheritSpaces] });
    }
    const get = (id: string | null | undefined) => (id ? (stored!.get(id) ?? null) : null);
    const offers: Record<string, MemoryOffer> = {};
    for (const b of frozen.bots) {
      const i = inputs[b.botId];
      const empty = frozen.policy.start === "empty";
      offers[b.botId] = {
        maxBytes: frozen.policy.maxBytes,
        maxWrites: frozen.policy.maxWritesPerBattle,
        // Elegir una rama es pedir esa memoria: se entrega aunque la política empiece de cero.
        own: empty && !b.branchId ? null : get(i.own.snapshotId),
        inherit: empty ? [] : i.inherit.map((id) => get(id)!),
        hasTeam: b.teamId !== null,
        team: empty && !b.teamBranchId ? null : get(i.team?.snapshotId),
      };
    }
    return offers;
  });
}

// ─────────────────────────────────────────── 3 · Al acabar ───────────────────────────────────────────

/** Lo que mandó un bot al acabar, tal cual llegó: aquí se valida. */
export interface BotMemoryOutput {
  memorySchema: string;
  writes: unknown[];
  /** Mandó un mensaje tan grande que no llegó a guardarse. */
  tooBig?: boolean;
}

/** Motivos del registro, uno por ámbito. La web los traduce. */
export type MemoryOutcome =
  | "saved"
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
  /** Sólo una batalla terminada con normalidad enseña algo. */
  counts: boolean;
  disqualified: ReadonlySet<string>;
  outputs: Readonly<Record<string, BotMemoryOutput>>;
  environment: MemoryEnvironment;
}

interface BotResult {
  individual: MemoryOutcome;
  team: MemoryOutcome | null;
  lines: string[];
}

/** Un espacio que recibe aportaciones y de qué punto partieron. */
interface Target {
  ref: SpaceRef;
  ownerId: string;
  bot: MemoryBot;
  baseN: number;
  inherited: StoredMemory | null;
  items: { botId: string; contribution: Contribution }[];
}

/** Todo lo que aporta un bot en una batalla, sumado, no puede superar el tope de su memoria. */
function parseOutput(out: BotMemoryOutput, policy: MemoryPolicy): MemoryWrite[] {
  if (!MEMORY_SCHEMA_RE.test(out.memorySchema)) throw new MemoryError("memory_invalid", "memorySchema inválido");
  const writes = out.writes.slice(0, policy.maxWritesPerBattle).map(parseWrite);
  const bytes = Buffer.byteLength(canonicalHashInput(writes.map((w) => [w.individual, w.team])), "utf8");
  if (bytes > policy.maxBytes) throw new MemoryError("memory_quota_exceeded", "aportación demasiado grande");
  return writes;
}

/**
 * Guarda lo aprendido en una batalla. Nunca impide cerrarla: si falla el almacenamiento, se deshace sólo la memoria y
 * el registro dice `storage_failed`. El resultado deportivo manda.
 */
export async function commitBattleMemory(trx: Knex.Transaction, input: CommitInput): Promise<void> {
  const frozen = await loadFrozen(trx, input.battleId);
  if (!frozen) return;
  try {
    await trx.transaction(async (sp) => {
      await writeJournal(sp, input, frozen, await learn(sp, input, frozen));
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        msg: "memoria de la batalla no guardada",
        battleId: input.battleId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    const failed = new Map<string, BotResult>(
      frozen.bots.map((b) => [
        b.botId,
        { individual: "storage_failed", team: b.teamId ? "storage_failed" : null, lines: [] },
      ]),
    );
    await trx.transaction((sp) => writeJournal(sp, input, frozen, failed)).catch(() => undefined);
  }
}

async function writeJournal(trx: Db, input: CommitInput, f: Frozen, results: Map<string, BotResult>): Promise<void> {
  await trx("memory_journal")
    .insert(
      f.bots.map((b) => {
        const r = results.get(b.botId)!;
        return {
          battle_id: input.battleId,
          bot_id: b.botId,
          version: b.version,
          owner_id: b.ownerId,
          context: f.context,
          individual: r.individual,
          team: r.team,
          lines: JSON.stringify(r.lines),
        };
      }),
    )
    .onConflict(["battle_id", "bot_id"])
    .ignore();
}

async function learn(trx: Db, input: CommitInput, f: Frozen): Promise<Map<string, BotResult>> {
  const results = new Map<string, BotResult>();
  const targets = new Map<string, Target>();
  const inherited = f.inputs
    ? await loadStored(
        trx,
        Object.values(f.inputs).flatMap((i) => i.inherit),
      )
    : new Map<string, StoredMemory>();

  for (const b of f.bots) {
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
    if (out?.tooBig) {
      settle("too_big");
      continue;
    }
    if (!out || out.writes.length === 0) {
      settle("nothing");
      continue;
    }
    let writes: MemoryWrite[];
    try {
      writes = parseOutput(out, f.policy);
    } catch (e) {
      if (!(e instanceof MemoryError)) throw e;
      settle(e.code === "memory_quota_exceeded" ? "too_big" : "invalid");
      continue;
    }
    settle("nothing").lines = writes.flatMap((w) => w.log).slice(0, MEMORY_LIMITS.maxLogLines);
    const pinned = f.inputs[b.botId];
    const push = (ref: SpaceRef, ownerId: string, baseN: number, from: StoredMemory | null, pick: PickChanges) => {
      const key = ref.branchId ?? `${ref.scope}|${ref.subjectId}`;
      const t = targets.get(key) ?? { ref, ownerId, bot: b, baseN, inherited: from, items: [] };
      targets.set(key, t);
      writes.forEach((w, i) => {
        const changes = pick(w);
        if (!changes) return;
        const order = contributionOrder(input.battleCreatedAt, input.battleId, b.slot, i);
        t.items.push({ botId: b.botId, contribution: { order, schema: out.memorySchema, changes } });
      });
    };
    const from = f.policy.start === "empty" ? [] : pinned.inherit.map((id) => inherited.get(id)!).filter(Boolean);
    const mine = inheritedFor({ own: null, inherit: from }, out.memorySchema);
    push(ownRef(b), b.ownerId, pinned.own.n, mine, (w) => w.individual);
    // Sin equipo, una aportación de equipo no tiene destino: se ignora.
    if (b.teamId) push(teamRef(b), b.teamOwnerId!, pinned.team!.n, null, (w) => w.team);
  }

  await lockMemoryOwners(
    trx,
    [...targets.values()].map((t) => t.ownerId),
  );
  for (const key of [...targets.keys()].sort()) {
    const t = targets.get(key)!;
    if (t.items.length === 0) continue;
    const outcomes = await saveSpace(trx, input, f, t);
    for (const { botId, contribution } of t.items) {
      const r = results.get(botId)!;
      const o = outcomes(contribution.order);
      const field = t.ref.scope === "team" ? "team" : "individual";
      // Con varios mensajes, basta uno que no entre para decirlo.
      if (r[field] === "nothing" || r[field] === "saved") r[field] = o;
    }
  }
  return results;
}
type PickChanges = (w: MemoryWrite) => MemoryChanges | null;

const FOLD_OUTCOME = {
  applied: "saved",
  incompatible: "incompatible",
  too_big: "too_big",
  invalid: "invalid",
} as const;

/** Funde las aportaciones de la batalla en un espacio y deja UNA instantánea nueva. */
async function saveSpace(trx: Db, input: CommitInput, f: Frozen, t: Target): Promise<(order: string) => MemoryOutcome> {
  const all = (o: MemoryOutcome) => () => o;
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
      })
      .onConflict(["scope", "subject_id", "context"])
      .ignore();
  }
  const space = await whereSpace(trx("memory_spaces"), f.context, t.ref).forUpdate().first();
  if (!space) return all("branch_deleted");
  // El equipo cambió de capitán: la cuota pasa al de ahora.
  if (space.owner_id !== t.ownerId) {
    await trx("memory_spaces").where({ id: space.id }).update({ owner_id: t.ownerId });
  }

  // Sin los datos: con el cerrojo puesto, esta lista ya no cambia.
  const snaps: { id: string; n: number; kind: string; battle_id: string | null }[] = await trx("memory_snapshots")
    .where({ space_id: space.id })
    .orderBy("n", "asc")
    .select("id", "n", "kind", "battle_id");
  if (snaps.some((s) => s.battle_id === input.battleId)) return all("saved");

  const fresh = snaps.length === 0 && t.inherited !== null;
  if (snaps.length + (fresh ? 2 : 1) > f.policy.keepSnapshots) return all("space_full");

  // Punto común: lo que vio esta batalla, o la última memoria puesta a mano si es posterior. Lo que aprendieron
  // después otras batallas se vuelve a fundir con lo de ésta EN ORDEN: acabar antes no da ventaja.
  const from = Math.max(t.baseN, ...snaps.filter((s) => s.kind !== "battle").map((s) => s.n));
  const baseId = snaps.filter((s) => s.n <= from).at(-1)?.id ?? null;
  const base = baseId ? (await loadStored(trx, [baseId])).get(baseId)! : t.inherited;
  const later = snaps.filter((s) => s.n > from).map((s) => s.id);
  const earlier: Contribution[] = (
    later.length ? await trx("memory_snapshots").whereIn("id", later).select("ops") : []
  ).flatMap((r: { ops: Buffer }) => unpackJson(r.ops) as Contribution[]);
  const mine = t.items.map((i) => i.contribution);
  const folded = foldContributions(base, [...earlier, ...mine], f.policy.maxBytes);
  const outcome = (order: string): MemoryOutcome => FOLD_OUTCOME[folded.outcomes.get(order)!];
  if (!mine.some((c) => folded.outcomes.get(c.order) === "applied")) return outcome;

  const next = checkData(folded.data, f.policy.maxBytes);
  const root = fresh ? checkData(t.inherited!.data, MEMORY_LIMITS.maxBytes) : null;
  if (!(await fitsAccount(trx, t.ownerId, next.bytes + (root?.bytes ?? 0)))) return all("account_full");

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
    ops: packJson(JSON.stringify(mine)),
  });
  await trx("memory_spaces").where({ id: space.id }).update({ last_n: n });
  return outcome;
}

export async function insertSnapshot(
  trx: Db,
  spaceId: string,
  n: number,
  checked: CheckedData,
  extra: Record<string, unknown> & { ops?: Buffer },
): Promise<string> {
  const data = packJson(checked.json);
  const [{ id }] = await trx("memory_snapshots")
    .insert({
      space_id: spaceId,
      n,
      data,
      bytes: checked.bytes,
      stored_bytes: data.length + (extra.ops?.length ?? 0),
      sha256: checked.sha256,
      ...extra,
    })
    .returning("id");
  return id;
}

/** La cuota cuenta los datos sin comprimir: es lo que su dueño ve y puede calcular. Exige `lockMemoryOwners`. */
export async function fitsAccount(trx: Db, ownerId: string, extraBytes: number): Promise<boolean> {
  const { rows } = await trx.raw(
    `SELECT (SELECT account_max_bytes FROM memory_settings)::bigint AS max,
            COALESCE(sum(s.bytes), 0)::bigint AS used
       FROM memory_snapshots s JOIN memory_spaces e ON e.id = s.space_id WHERE e.owner_id = ?`,
    [ownerId],
  );
  return Number(rows[0].used) + extraBytes <= Number(rows[0].max);
}
