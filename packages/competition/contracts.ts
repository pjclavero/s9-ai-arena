/**
 * Contratos comunes de la etapa posterior a V1 (temporadas, reglamento, Elo, alineaciones, despliegue y memoria).
 *
 * Sólo tipos, constantes y funciones puras: sin BD, red ni reloj. El dueño es el coordinador; un equipo que necesite
 * un cambio lo pide y sube `COMPETITION_CONTRACT_VERSION`. Guía: docs/technical/competition-contracts.md.
 *
 * Regla de compatibilidad: todo lo nuevo es OPCIONAL. Un torneo sin campeonato, plantilla, perfil de Elo, alineación,
 * despliegue ni memoria se juega y puntúa exactamente como en V1.
 */
export const COMPETITION_CONTRACT_VERSION = 1;

type Id = string;
/** Instante ISO-8601 en UTC. */
type Instant = string;

// ─────────────────────────────────────────── Común ───────────────────────────────────────────

/** Quién puede leer un dato. De menos a más restringido; el servidor decide, nunca la web. */
export const VISIBILITIES = ["public", "participants", "own_team", "staff"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/** Códigos de error estables (campo `error` de la API). Añadir aquí antes de usar uno nuevo. */
export const COMPETITION_ERRORS = {
  season_not_found: 404,
  season_closed: 409,
  season_not_empty: 409,
  season_has_live_tournaments: 409,
  season_version_conflict: 409,
  tournament_season_locked: 409,
  championship_not_found: 404,
  championship_closed: 409,
  template_not_found: 404,
  template_invalid: 400,
  template_version_conflict: 409,
  rules_frozen: 409,
  rating_profile_invalid: 400,
  rating_profile_not_found: 404,
  lineup_locked: 409,
  lineup_invalid: 400,
  lineup_not_visible: 404,
  lineup_change_limit: 409,
  lineup_presets_limit: 409,
  formation_invalid: 400,
  formation_not_found: 404,
  map_policy_invalid: 400,
  deployment_locked: 409,
  memory_disabled: 409,
  memory_quota_exceeded: 413,
  memory_invalid: 400,
  memory_incompatible: 409,
  memory_not_found: 404,
  memory_protected: 409,
  /** Otra persona guardó antes: vale para cualquier pieza con `version`. */
  version_conflict: 409,
} as const;
export type CompetitionErrorCode = keyof typeof COMPETITION_ERRORS;

/** Referencia exacta a la versión de un bot. El equipamiento es `loadoutRevision`. */
export interface BotVersionRef {
  botId: Id;
  version: number;
  loadoutRevision?: number;
}

/** Quién compite. En un torneo por equipos, `team`; en uno individual, `bot`. */
export type ParticipantRef = { kind: "bot"; botId: Id } | { kind: "team"; teamId: Id };

// ───────────────────────────── A · Temporada, campeonato y torneo ─────────────────────────────

export const SEASON_KINDS = ["official", "test"] as const;
export const SEASON_STATES = ["draft", "active", "closed"] as const;
export interface Season {
  /** El mismo texto que ya usan `tournaments`, `ratings` y `standings`. La primera fila es `season-1`. */
  id: string;
  name: string;
  kind: (typeof SEASON_KINDS)[number];
  state: (typeof SEASON_STATES)[number];
  startsAt: Instant | null;
  closedAt: Instant | null;
  /** Reglas vigentes al activarla; no cambian después. */
  rulesSummary: Record<string, unknown> | null;
  ratingProfileId: Id | null;
  /** Concurrencia optimista: quien escribe manda la versión que leyó. */
  version: number;
}

export const CHAMPIONSHIP_STATES = ["draft", "active", "closed", "cancelled"] as const;
export interface Championship {
  id: Id;
  seasonId: string;
  name: string;
  state: (typeof CHAMPIONSHIP_STATES)[number];
  participantKind: ParticipantRef["kind"];
  /** Plantilla y versión elegidas; al activar se congelan en `rules`. */
  template: TemplateRef | null;
  rules: FrozenRules | null;
  version: number;
}

/**
 * Para qué es un torneo. Sólo `official` aporta puntos y Elo de la temporada. `friendly` y `test` no cambian ninguna
 * clasificación. Los torneos anteriores a esta etapa son `official`.
 */
export const TOURNAMENT_PURPOSES = ["official", "friendly", "test"] as const;
export type TournamentPurpose = (typeof TOURNAMENT_PURPOSES)[number];

export interface TournamentCompetition {
  tournamentId: Id;
  purpose: TournamentPurpose;
  seasonId: string;
  championshipId: Id | null;
  /** Orden dentro del campeonato, desde 1. */
  stage: number | null;
}

/**
 * ÚNICO criterio de «esta batalla mueve el Elo y la clasificación de SU temporada». Lo usan A, B y C.
 *
 * El tipo de la temporada no entra: las de prueba llevan su propia cuenta, con las mismas reglas, y no salen en el
 * ranking público porque éste sólo enseña la oficial abierta.
 */
export function countsForOfficial(t: {
  purpose: TournamentPurpose;
  battleOfficial: boolean;
  tournamentState: string;
  /** Anulada después de jugarse. */
  reverted?: boolean;
  /** false = la cortó un límite técnico o de grabación, sin resultado deportivo (`battle-end-reasons.ts`). */
  sportingResult?: boolean;
}): boolean {
  return (
    t.purpose === "official" &&
    t.battleOfficial &&
    t.tournamentState !== "draft" &&
    !t.reverted &&
    t.sportingResult !== false
  );
}

// ───────────────────────────── B · Reglamento y puntos deportivos ─────────────────────────────

export const TEMPLATE_KINDS = ["league", "championship", "cup", "friendly", "training", "teams"] as const;
export interface TemplateRef {
  templateId: Id;
  version: number;
}

export const TIEBREAKERS = [
  "points",
  "wins",
  "score_difference",
  "score_for",
  "head_to_head",
  "best_position",
  "fewer_penalties",
  "seed",
] as const;

export interface ScoringRules {
  /** Puntos por enfrentamiento. Valores de V1: 3, 1 y 0. */
  perMatch: { win: number; draw: number; loss: number; bye: number };
  /** Puntos por posición final del torneo: índice 0 = primero. Vacío = no se usa. */
  byPosition: number[];
  /** Factor del torneo dentro del campeonato. Se aplica ANTES de elegir los mejores resultados. */
  multiplier: number;
  /** Sólo objetivos que el motor entrega de verdad; `templates.ts` valida la lista. */
  bonuses: { objective: string; points: number; max?: number }[];
  penalties: { reason: string; points: number }[];
  /** Mejores N resultados; `null` = cuentan todos. */
  bestResults: number | null;
  minParticipation: number;
  tiebreakers: (typeof TIEBREAKERS)[number][];
}

export interface RuleTemplate extends TemplateRef {
  kind: (typeof TEMPLATE_KINDS)[number];
  name: string;
  scope: "platform" | "organizer";
  ownerId: Id | null;
  scoring: ScoringRules;
  /** Campos que un organizador puede cambiar y sus límites. Lo no listado queda fijo. */
  organizerLimits: Record<string, { min?: number; max?: number; allowed?: unknown[] }>;
}

/** Copia que no cambia nunca. `hash` = `canonicalHashInput(body)` en SHA-256 hexadecimal. */
export interface FrozenRules {
  schema: 1;
  source: TemplateRef | null;
  scoring: ScoringRules;
  frozenAt: Instant;
  hash: string;
}

/** Resultado deportivo de un enfrentamiento. Es la entrada de B y C; nadie vuelve a leer la batalla. */
export interface MatchOutcome {
  matchId: Id;
  tournamentId: Id;
  /** `no_result`: sin puntos ni Elo (fallo técnico agotado). Ver ADR-037, todavía propuesta. */
  kind: "decided" | "draw" | "bye" | "no_result";
  home: ParticipantRef;
  away: ParticipantRef | null;
  winner: "home" | "away" | null;
  scoreHome: number;
  scoreAway: number;
  objectives?: { side: "home" | "away"; objective: string; count: number }[];
  finishedAt: Instant;
}

/** Fila explicable: la web enseña cada sumando, cada descarte y el desempate que decidió la posición. */
export interface PointsRow {
  participant: ParticipantRef;
  rank: number;
  total: number;
  contributions: { ref: Id; label: string; raw: number; multiplied: number; counted: boolean }[];
  tiebreak: { rule: (typeof TIEBREAKERS)[number]; value: number | string } | null;
}

// ───────────────────────────────────── C · Tres Elo ─────────────────────────────────────

export const RATING_SCOPES = ["bot", "bot_version", "team"] as const;
export type RatingScope = (typeof RATING_SCOPES)[number];

export const RATING_CARRY = ["reset", "keep", "partial"] as const;
export interface RatingProfile {
  id: Id;
  name: string;
  version: number;
  /** Valores de V1: 1000 y 24. */
  initial: number;
  k: number;
  modes: string[];
  teamSizes: number[];
  minBattles: number;
  inactivityDays: number | null;
  carry: { policy: (typeof RATING_CARRY)[number]; fraction?: number; fromSeasonId?: string };
  /** Una fórmula distinta de la de V1 no se activa sin revisión deportiva. */
  formula: "elo_v1";
}

/** Clave única de un apunte: repetir un trabajo no puede duplicarlo. */
export interface RatingEventKey {
  battleId: Id;
  scope: RatingScope;
  subjectId: string;
}
/** `subjectId` de una versión. Estable y sin ambigüedad. */
export function versionSubject(ref: Pick<BotVersionRef, "botId" | "version">): string {
  return `${ref.botId}@${ref.version}`;
}

// ──────────────────────────── D · Plantilla inscrita y alineación ────────────────────────────

export const ROSTER_POLICIES = ["closed", "evolving", "per_round", "strategic", "custom"] as const;
/** Partes de un bot que se pueden actualizar por separado. */
export const COMPONENTS = ["code", "chassis", "weapons", "equipment"] as const;
export type Component = (typeof COMPONENTS)[number];
/** Periodo en que se admite actualizar una parte. `null` = sin límite por ese lado. */
export interface UpdateWindow {
  from: Instant | null;
  until: Instant | null;
}
/** Qué puede preparar el capitán: sólo la alineación por defecto, la próxima jornada o cualquier enfrentamiento. */
export const LINEUP_SCOPES = ["default_only", "next_round", "any_match"] as const;
export type LineupScope = (typeof LINEUP_SCOPES)[number];
export interface RosterPolicy {
  policy: (typeof ROSTER_POLICIES)[number];
  starters: number;
  maxReserves: number;
  /** Minutos antes del inicio en que se bloquean las dos alineaciones a la vez. */
  lockMinutesBefore: number;
  /** Cambios por enfrentamiento; `null` = sin límite. */
  maxChanges: number | null;
  allow: Record<Component, boolean>;
  /** Cuándo ve el rival la alineación. */
  reveal: "at_lock" | "at_start";
  scope: LineupScope;
  /** Parte sin periodo = siempre que esté permitida. */
  windows: Partial<Record<Component, UpdateWindow>>;
  /** Primer enfrentamiento previsto; `null` = en cuanto haya calendario. */
  firstMatchAt: Instant | null;
  /** Minutos entre el inicio previsto de una jornada y el de la siguiente. */
  roundIntervalMinutes: number;
}

export interface LineupSlot {
  /** 1..N. Es el índice con el que E coloca al bot. */
  slot: number;
  bot: BotVersionRef;
}
export interface Lineup {
  id: Id;
  tournamentId: Id;
  teamId: Id;
  /** `null` = alineación por defecto del torneo. */
  matchId: Id | null;
  starters: LineupSlot[];
  /** En orden de entrada. */
  reserves: BotVersionRef[];
  formationId: Id | null;
  state: "draft" | "locked";
  lockedAt: Instant | null;
  /** Por qué se usó esta: elegida, por defecto o con sustituciones automáticas. */
  resolution: { source: "chosen" | "default" | "entry"; substitutions: { out: Id; in: Id; reason: string }[] } | null;
  version: number;
}

// ───────────────────────────── E · Mapa, bando y despliegue ─────────────────────────────

export const MAP_POLICIES = ["fixed", "draw", "rotation", "per_round", "home_choice", "veto", "generated"] as const;
export const SIDE_POLICIES = ["fixed", "draw", "swap", "home_away", "opponent_of_map_choice"] as const;

/** Decisión registrada, suficiente para repetirla. Hasta `revealAt` sólo la ve el personal. */
export interface MapDecision {
  matchId: Id;
  /** Desde 1, como `battles.game_index`. */
  gameIndex: number;
  mapId: string;
  mapVersion: number;
  policy: (typeof MAP_POLICIES)[number];
  sidePolicy: (typeof SIDE_POLICIES)[number];
  /** Bando del local; el visitante lleva el otro. */
  homeSide: "red" | "blue";
  seed: string;
  trace: { step: string; by: "home" | "away" | "system"; mapId?: string }[];
  secret: boolean;
}

/**
 * Posición relativa al centro de la zona de salida. Metros y radianes; `forward` apunta hacia el rival y `right` a la
 * derecha de ese sentido. Así la misma formación vale para los dos bandos.
 */
export interface FormationSlot {
  slot: number;
  forward: number;
  right: number;
  heading: number;
  turretHeading: number;
}
export interface Formation {
  id: Id;
  ownerTeamId: Id | null;
  name: string;
  shape: "line" | "column" | "wedge" | "custom";
  slots: FormationSlot[];
  /** Sólo para mapas conocidos; con mapa secreto no se admite. */
  map: { mapId: string; mapVersion: number } | null;
  version: number;
}

/** Salida que recibe el motor. Ausente ⇒ salidas de V1. */
export interface InitialPose {
  botId: Id;
  x: number;
  y: number;
  heading: number;
  turretHeading: number;
}
export interface ResolvedDeployment {
  schema: 1;
  poses: InitialPose[];
  /** Por bot que no cupo donde se pidió: nunca se enseña antes del inicio. */
  adjustments: { botId: Id; reason: string; fallback: "nearest_valid" | "map_spawn" }[];
  hash: string;
}

// ───────────────────────────────────── F · Memoria ─────────────────────────────────────

export const MEMORY_SCOPES = ["bot_version", "team"] as const;
export interface MemoryPolicy {
  /** Apagado por defecto, también en las competiciones que ya existen. */
  enabled: boolean;
  start: "empty" | "previous";
  /** Una versión nueva hereda sólo si declara el mismo `memorySchema`. */
  inherit: boolean;
  allowImport: boolean;
  allowExport: boolean;
  maxBytes: number;
  maxWritesPerBattle: number;
  keepSnapshots: number;
}

/** Espacio aislado. Dos espacios distintos no comparten nada. */
export interface MemorySpace {
  scope: (typeof MEMORY_SCOPES)[number];
  /** `versionSubject()` o el identificador del equipo. */
  subjectId: string;
  /** `official:<torneo>`, `practice:<cuenta>` o `branch:<rama>`. Las prácticas nunca escriben en lo oficial. */
  context: string;
}

export interface MemorySnapshot {
  id: Id;
  space: MemorySpace;
  parentId: Id | null;
  /** Etiqueta del autor del bot para saber si dos versiones se entienden. */
  memorySchema: string;
  bytes: number;
  sha256: string;
  battleId: Id | null;
  protected: boolean;
  createdAt: Instant;
}

/** Fichero de intercambio: sólo datos JSON. Nunca lleva código, secretos ni memoria ajena. */
export interface MemoryExchange {
  format: "s9-arena-memory";
  formatVersion: 1;
  exportedAt: Instant;
  space: Pick<MemorySpace, "scope" | "subjectId">;
  bot: BotVersionRef | null;
  memorySchema: string;
  /** Lo necesario para saber si dos pruebas son comparables; no promete repetir el mismo resultado. */
  environment: { engineVersion: string; rulesHash: string | null; mapChecksum: string | null; seed: string | null };
  data: unknown;
  sha256: string;
}

// ───────────────────────────── Puertos entre equipos ─────────────────────────────

/**
 * Lo que cada equipo ofrece al resto. Mientras el dueño no lo entregue, usa `V1_DEFAULTS`: devuelve `null` y se
 * comporta como V1. `tx` es la transacción de quien llama.
 */
export interface CompetitionPorts<Tx = unknown> {
  /** A */ tournamentCompetition(tx: Tx, tournamentId: Id): Promise<TournamentCompetition | null>;
  /** B */ frozenRules(tx: Tx, tournamentId: Id): Promise<FrozenRules | null>;
  /** C */ ratingProfile(tx: Tx, seasonId: string): Promise<RatingProfile | null>;
  /** D */ lockedLineup(tx: Tx, matchId: Id, teamId: Id): Promise<Lineup | null>;
  /** E */ mapDecision(tx: Tx, matchId: Id, gameIndex: number): Promise<MapDecision | null>;
  /** E */ deployment(tx: Tx, battleId: Id): Promise<ResolvedDeployment | null>;
  /** F */ memoryPolicy(tx: Tx, tournamentId: Id): Promise<MemoryPolicy | null>;
}
const none = async () => null;
export const V1_DEFAULTS: CompetitionPorts = Object.freeze({
  tournamentCompetition: none,
  frozenRules: none,
  ratingProfile: none,
  lockedLineup: none,
  mapDecision: none,
  deployment: none,
  memoryPolicy: none,
});

/** JSON canónico (claves ordenadas, sin `undefined`) para calcular huellas iguales en cualquier proceso. */
export function canonicalHashInput(value: unknown): string {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("número no finito en una huella");
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalHashInput).join(",")}]`;
  const o = value as Record<string, unknown>;
  const body = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalHashInput(o[k])}`);
  return `{${body.join(",")}}`;
}
