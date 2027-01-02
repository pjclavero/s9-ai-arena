/** v1x:D · Datos y frases de las pantallas de alineaciones. El servidor decide siempre; aquí sólo se explica. */
import type {
  BotVersionRef,
  Component,
  LineupSlot,
  RosterPolicy,
} from "../../../../../packages/competition/contracts.js";

export type { Component, RosterPolicy };

export interface Choice {
  starters: LineupSlot[];
  reserves: BotVersionRef[];
}
export interface Substitution {
  out: string;
  in: string;
  reason: string;
}
export interface SavedLineup extends Choice {
  formationId: string | null;
  /** La copia que se usará: sigue valiendo aunque la formación se borre. */
  formation?: { formationId: string; name: string; version: number } | null;
  state: "draft" | "locked";
  resolution: { source: "chosen" | "default" | "entry"; substitutions: Substitution[] } | null;
  version: number;
  issues: { code: string; message: string; botId?: string; reason?: string }[];
}
export interface RosterBotView {
  botId: string;
  name: string;
  reserve: boolean;
  own: boolean;
  versions: { version: number; unavailable: string | null }[];
}
export interface TeamMatch {
  matchId: string;
  round: number;
  side: "home" | "away";
  opponent: string | null;
  startsAt: string;
  lockAt: string;
  locked: boolean;
  started: boolean;
  editable: boolean;
  lineup: SavedLineup | null;
}
export interface HistoryItem {
  id: string;
  matchId: string | null;
  action: string;
  detail: { botId?: string; version?: number; substitutions?: Substitution[] };
  by: string | null;
  at: string;
}
/** Límites del torneo; `null` = sin ese límite. */
export type TournamentCaps = Record<"botCredits" | "teamCredits" | "botMassKg" | "teamMassKg", number | null>;
export interface TeamLineups {
  tournament: { id: string; name: string; state: string; mode: string };
  team: { id: string; name: string };
  serverTime: string;
  policy: RosterPolicy;
  limits?: TournamentCaps;
  canEdit: boolean;
  roster: RosterBotView[];
  reservesEditable: boolean;
  reservesVersion: number;
  default: { editable: boolean; lineup: SavedLineup | null; fallback: Choice };
  matches: TeamMatch[];
  history: HistoryItem[];
}
export interface Preset {
  id: string;
  name: string;
  mode: string | null;
  mapId: string | null;
  side: "home" | "away" | null;
  starters: string[];
  reserves: string[];
}

export const KIND_LABEL: Record<RosterPolicy["policy"], string> = {
  closed: "Cerrada: la alineación se fija al inscribirse",
  strategic: "Estratégica: los bots no cambian y se elige quién juega cada enfrentamiento",
  per_round: "Por jornadas: se prepara sólo el próximo enfrentamiento",
  evolving: "Evolutiva: los bots pueden mejorar durante el torneo",
  custom: "Personalizada",
};
export const COMPONENT_LABEL: Record<Component, string> = {
  code: "Código",
  chassis: "Chasis",
  weapons: "Armas",
  equipment: "Equipamiento",
};
export const SCOPE_LABEL: Record<RosterPolicy["scope"], string> = {
  default_only: "Sólo la alineación por defecto",
  next_round: "Sólo el próximo enfrentamiento",
  any_match: "Cualquier enfrentamiento",
};
const REASON: Record<string, string> = {
  version_not_playable: "esa versión ya no está publicada",
  loadout_not_eligible: "su equipamiento ya no es válido",
  over_budget: "no cumple los límites del torneo",
  not_in_roster: "ya no está en la plantilla",
  disqualified: "está suspendido o su código no supera la comprobación",
};
export const reasonText = (code: string) => REASON[code] ?? "no puede jugar";
/** «Entre todos los titulares, hasta 3000 créditos y 9000 kg.»; vacío si el torneo no limita al equipo. */
export function teamCapsText(caps: TournamentCaps | undefined): string {
  const parts = [
    caps?.teamCredits != null && `${caps.teamCredits} créditos`,
    caps?.teamMassKg != null && `${caps.teamMassKg} kg`,
  ].filter(Boolean);
  return parts.length === 0
    ? ""
    : `Entre todos los titulares, hasta ${parts.join(" y ")}. Un suplente con el que se pasaría no entra.`;
}
export const SOURCE_LABEL = {
  chosen: "la que preparaste",
  default: "la de por defecto",
  entry: "la de la inscripción",
};
export const SIDE_LABEL = { home: "local", away: "visitante" };

export const when = (iso: string) => new Date(iso).toLocaleString("es-ES", { dateStyle: "medium", timeStyle: "short" });

/** «2 días y 3 h», «1 h y 5 min», «menos de 1 min». */
export function timeLeft(from: string, to: string): string {
  const min = Math.floor((Date.parse(to) - Date.parse(from)) / 60_000);
  if (min < 1) return "menos de 1 min";
  const [d, h, m] = [Math.floor(min / 1440), Math.floor((min % 1440) / 60), min % 60];
  const parts = d > 0 ? [d === 1 ? "1 día" : `${d} días`, h && `${h} h`] : [h && `${h} h`, m && `${m} min`];
  return parts.filter(Boolean).join(" y ");
}

export function historyText(h: HistoryItem, name: (botId: string) => string): string {
  const subs = (h.detail.substitutions ?? [])
    .map((s) => `${name(s.in)} sustituye a ${name(s.out)}: ${reasonText(s.reason)}`)
    .join("; ");
  const text: Record<string, string> = {
    reserves_saved: "Suplentes registrados",
    default_saved: "Alineación por defecto guardada",
    match_saved: "Alineación del enfrentamiento guardada",
    match_cleared: "Alineación del enfrentamiento quitada",
    version_added: `Versión ${h.detail.version} de ${name(h.detail.botId ?? "")} añadida`,
    locked: "Alineación bloqueada",
    played: "Empieza la batalla",
    no_valid_lineup: "No había equipo completo: juega quien puede y los demás quedan descalificados",
  };
  return [text[h.action] ?? "Cambio en la alineación", subs].filter(Boolean).join(". ");
}

/** Valor de un selector de bot: bot y versión. */
export const refValue = (r: BotVersionRef | undefined) => (r ? `${r.botId}@${r.version}` : "");
export function parseRef(value: string): BotVersionRef | null {
  const i = value.lastIndexOf("@");
  return i > 0 ? { botId: value.slice(0, i), version: Number(value.slice(i + 1)) } : null;
}
