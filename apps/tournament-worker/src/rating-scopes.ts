/**
 * v1x · Elo de cada versión de bot y Elo de equipo: cálculo PURO (sin BD ni reloj).
 *
 * La fórmula es la de V1 (`EloSystem`, ratings.ts) y no se copia aquí: sólo cambia QUIÉN se enfrenta a quién.
 *  - `bot_version`: cada versión contra las versiones rivales, con las valoraciones de este ámbito.
 *  - `team`: los dos equipos, UN intercambio por batalla. Ni media de bots ni multiplicado por integrantes.
 * Guía: docs/technical/rating-scopes.md.
 */
import {
  versionSubject,
  type BotVersionRef,
  type RatingProfile,
  type RatingScope,
} from "../../../packages/competition/contracts.js";
import { EloSystem, INITIAL_RATING } from "./ratings.js";

/** Ámbitos de este libro. El individual (`bot`) sigue en `ratings` y `rating_events`, como en V1. */
export type ScopedRatingScope = Exclude<RatingScope, "bot">;

export interface BattleParticipant extends BotVersionRef {
  /** Bando del motor: "A", "B"… */
  side: string;
  /** 1 victoria, 0.5 empate, 0 derrota o descalificación (V1). */
  score: number;
}

/** Quien recibe un apunte en una batalla. */
export interface ScopeSide {
  scope: ScopedRatingScope;
  subjectId: string;
  side: string;
  score: number;
  /** Sólo en `bot_version`. */
  bot: BotVersionRef | null;
  /** Sólo en `team`. */
  teamId: string | null;
  /** Sólo en `team`: quién jugó esta batalla. */
  members: BotVersionRef[] | null;
}

export function versionSides(participants: BattleParticipant[]): ScopeSide[] {
  return participants.map((p) => ({
    scope: "bot_version",
    subjectId: versionSubject(p),
    side: p.side,
    score: p.score,
    bot: { botId: p.botId, version: p.version },
    teamId: null,
    members: null,
  }));
}

/**
 * Los dos equipos, o nada. Hace falta que los DOS tengan identidad persistente: si sólo puntuara uno, la suma dejaría
 * de ser cero. El resultado es el de la batalla (`winner`), no el de sus integrantes: un descalificado no lo cambia.
 */
export function teamSides(
  participants: BattleParticipant[],
  teams: Readonly<Record<string, string | null>>,
  winner: string | null | undefined,
): ScopeSide[] {
  const sides = [...new Set(participants.map((p) => p.side))].sort();
  if (sides.length !== 2) return [];
  if (winner !== "draw" && !sides.includes(winner ?? "")) return [];
  const ids = sides.map((s) => (Object.hasOwn(teams, s) ? teams[s] : null));
  if (!ids[0] || !ids[1] || ids[0] === ids[1]) return [];
  return sides.map((side, i) => ({
    scope: "team",
    subjectId: ids[i]!,
    side,
    score: winner === "draw" ? 0.5 : winner === side ? 1 : 0,
    bot: null,
    teamId: ids[i],
    members: participants
      .filter((p) => p.side === side)
      .map(({ botId, version }) => ({ botId, version }))
      .sort((a, b) => (a.botId < b.botId ? -1 : 1)),
  }));
}

/** Cambio de cada sujeto con la fórmula de V1. `ratings`: valoración de cada uno en SU ámbito. */
export function scopeDeltas(sides: ScopeSide[], ratings: ReadonlyMap<string, number>, k: number): Map<string, number> {
  return EloSystem.deltas(
    sides.map((s) => ({ botId: s.subjectId, team: s.side, rating: ratings.get(s.subjectId)!, score: s.score })),
    k,
  );
}

/** ¿Puntúa esta modalidad y este tamaño con el perfil? Sin perfil, como V1: todo. */
export function profileAccepts(
  profile: RatingProfile | null,
  mode: string,
  participants: BattleParticipant[],
): boolean {
  if (!profile) return true;
  if (!profile.modes.includes(mode)) return false;
  const size = new Map<string, number>();
  for (const p of participants) size.set(p.side, (size.get(p.side) ?? 0) + 1);
  return [...size.values()].every((n) => profile.teamSizes.includes(n));
}

/** Con qué se abre una valoración y de dónde sale. Se guarda entera: basta para reconstruir el historial. */
export interface RatingBase {
  base: number;
  policy: RatingProfile["carry"]["policy"];
  fromSeasonId: string | null;
  /** Valoración de la que se hereda; `null` si no había. */
  inherited: number | null;
}

/**
 * `previous`: valoración del mismo sujeto y modalidad en la temporada de origen. La herencia parcial está PROPUESTA:
 * se calcula para enseñarla, pero la base de datos no admite una temporada que la use (migración 041).
 */
export function openingBase(profile: RatingProfile | null, previous: number | null): RatingBase {
  const initial = profile?.initial ?? INITIAL_RATING;
  const policy = profile?.carry.policy ?? "reset";
  if (policy === "reset" || previous === null) return { base: initial, policy, fromSeasonId: null, inherited: null };
  const fraction = policy === "keep" ? 1 : (profile!.carry.fraction ?? 0);
  return {
    // `keep` devuelve el valor exacto, sin pasar por la cuenta.
    base: fraction === 1 ? previous : initial + fraction * (previous - initial),
    policy,
    fromSeasonId: profile!.carry.fromSeasonId ?? null,
    inherited: previous,
  };
}

export type LadderStatus = "ranked" | "provisional" | "inactive";

/** Provisional: aún no llega al mínimo de batallas. Inactivo: lleva demasiado sin jugar. Ninguno de los dos pierde Elo. */
export function ladderStatus(
  profile: Pick<RatingProfile, "minBattles" | "inactivityDays"> | null,
  battles: number,
  lastBattleAt: Date | null,
  now: Date,
): LadderStatus {
  if (!profile) return "ranked";
  if (battles < profile.minBattles) return "provisional";
  if (profile.inactivityDays !== null && lastBattleAt) {
    if (now.getTime() - lastBattleAt.getTime() > profile.inactivityDays * 86_400_000) return "inactive";
  }
  return "ranked";
}
