/** v1x:A · Temporadas: lo que comparten las pantallas. Quién ve cada una lo decide la API. */
import type { Season, TournamentPurpose } from "../../../../../packages/competition/contracts.js";
import { api } from "../../api.js";

export type { Season, TournamentPurpose };
export interface SeasonList<T extends Season = Season> {
  /** La oficial abierta; `null` si no hay ninguna. */
  currentSeasonId: string | null;
  items: T[];
}

export const SEASON_KIND_NAME: Record<Season["kind"], string> = { official: "Oficial", test: "De pruebas" };
export const SEASON_STATE_NAME: Record<Season["state"], string> = {
  draft: "Borrador",
  active: "Abierta",
  closed: "Cerrada",
};

export const PURPOSE_NAME: Record<TournamentPurpose, string> = {
  official: "Oficial",
  friendly: "Amistoso",
  test: "De prueba",
};

/** Cómo se nombra una temporada en un selector o una ficha. */
export function seasonLabel(s: Pick<Season, "name" | "kind" | "state">): string {
  const notes = [...(s.kind === "test" ? ["de pruebas"] : []), ...(s.state === "closed" ? ["cerrada"] : [])];
  return notes.length > 0 ? `${s.name} (${notes.join(", ")})` : s.name;
}

/** Las temporadas que puede ver quien pregunta, o `null` si no se han podido leer: cada pantalla sigue sin ellas. */
export async function loadSeasons(): Promise<SeasonList | null> {
  try {
    const list = await api<SeasonList>("GET", "/seasons");
    return Array.isArray(list?.items) ? list : null;
  } catch {
    return null;
  }
}

export const day = (iso: string) => new Date(iso).toLocaleDateString("es-ES", { dateStyle: "medium" });

const TIEBREAKER_NAME: Record<string, string> = {
  head_to_head: "enfrentamiento directo",
  score_difference: "diferencia de puntuación",
  seed: "orden de inscripción",
};

/** Las reglas copiadas al abrirla, en una frase; `null` si no se guardaron. */
export function rulesText(rules: Season["rulesSummary"]): string | null {
  const r = rules as {
    initial?: number;
    k?: number;
    points?: { win: number; draw: number; loss: number };
    tiebreakers?: string[];
  } | null;
  if (!r?.points) return null;
  const ties = (r.tiebreakers ?? []).flatMap((t) => TIEBREAKER_NAME[t] ?? []);
  return (
    `Victoria ${r.points.win}, empate ${r.points.draw}, derrota ${r.points.loss}. ` +
    (ties.length > 0 ? `Desempates: ${ties.join(", ")}. ` : "") +
    `Rating inicial ${r.initial}, factor K ${r.k}.`
  );
}
