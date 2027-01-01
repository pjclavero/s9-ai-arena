/** v1x:B · Cómo se dicen en pantalla las reglas de puntos. Los nombres de los objetivos vienen del cálculo. */
import type { ScoringRules, TIEBREAKERS } from "../../../../../packages/competition/contracts.js";
import { OBJECTIVE_LABELS, PENALTY_LABELS } from "../../../../../packages/competition/scoring.js";
import type { OrganizerLimits, TemplateKind } from "../../../../../packages/competition/templates.js";

export interface RuleTemplate {
  templateId: string;
  version: number;
  kind: TemplateKind;
  name: string;
  scope: "platform" | "organizer";
  mine: boolean;
  ownerName: string | null;
  editable: boolean;
  archived: boolean;
  formats: string[];
  scoring: ScoringRules;
  organizerLimits: OrganizerLimits;
  updatedAt: string;
}

export type Tiebreaker = (typeof TIEBREAKERS)[number];

export const KIND_LABEL: Record<TemplateKind, string> = {
  league: "Liga",
  championship: "Campeonato",
  cup: "Copa",
  friendly: "Amistoso",
  training: "Entrenamiento",
  teams: "Equipos",
};
export const KIND_HELP: Record<TemplateKind, string> = {
  league: "Todos juegan contra todos y gana quien más puntos suma.",
  championship: "Varios torneos: cada puesto da puntos y cuentan los mejores resultados de cada participante.",
  cup: "Eliminatorias: quien pierde queda fuera y el puesto lo da la ronda a la que se llega.",
  friendly: "Un torneo con amigos. No da puntos ni Elo de la temporada.",
  training: "Para probar bots. No da puntos ni Elo de la temporada.",
  teams: "Liga entre equipos: los puntos son del equipo, no de cada bot.",
};
export const TIEBREAK_LABEL: Record<Tiebreaker, string> = {
  points: "Puntos",
  wins: "Más victorias",
  score_difference: "Mejor diferencia",
  score_for: "Más puntuación a favor",
  head_to_head: "Enfrentamiento directo",
  best_position: "Mejor puesto en un torneo",
  fewer_penalties: "Menos penalizaciones",
  seed: "Cabeza de serie (orden de inscripción)",
};

const FIELD_LABEL: Record<string, string> = {
  "perMatch.win": "Victoria",
  "perMatch.draw": "Empate",
  "perMatch.loss": "Derrota",
  "perMatch.bye": "Descanso",
  perMatch: "Puntos por enfrentamiento",
  byPosition: "Puntos por puesto",
  multiplier: "Multiplicador",
  bonuses: "Bonificaciones",
  penalties: "Penalizaciones",
  bestResults: "Mejores resultados",
  minParticipation: "Participación mínima",
  tiebreakers: "Desempate",
  name: "Nombre",
  organizerLimits: "Límites",
};
/** `bonuses.0.points` → «Bonificaciones». Un campo sin nombre propio se enseña tal cual. */
export function fieldLabel(field: string): string {
  const own = field.replace(/^organizerLimits\./, "");
  return FIELD_LABEL[own] ?? FIELD_LABEL[own.split(".")[0]!] ?? field;
}

export const num = (n: number) => n.toLocaleString("es-ES", { maximumFractionDigits: 2 });

/** Las reglas en frases, para leerlas sin abrir el editor. */
export function describeRules(kind: TemplateKind, s: ScoringRules): string[] {
  const out: string[] = [];
  if (kind === "championship") {
    out.push(
      s.byPosition.length > 0
        ? `Puntos por puesto: ${s.byPosition.map((p, i) => `${i + 1}.º ${num(p)}`).join(" · ")}`
        : "Se suman los puntos que cada uno saca en cada torneo",
      s.bestResults === null
        ? "Cuentan todos los torneos"
        : `Cuentan los ${s.bestResults} mejores resultados de cada participante; el resto se descarta`,
    );
    if (s.minParticipation > 0) {
      out.push(`Hay que jugar al menos ${s.minParticipation} ${s.minParticipation === 1 ? "torneo" : "torneos"}`);
    }
  } else {
    const { win, draw, loss, bye } = s.perMatch;
    out.push(`Victoria ${num(win)} · empate ${num(draw)} · derrota ${num(loss)} · descanso ${num(bye)}`);
    for (const b of s.bonuses) {
      const max = b.max === undefined ? "" : `, hasta ${num(b.max)}`;
      out.push(`+${num(b.points)} por ${OBJECTIVE_LABELS[b.objective] ?? b.objective}${max}`);
    }
    for (const p of s.penalties) out.push(`−${num(p.points)} por ${PENALTY_LABELS[p.reason] ?? p.reason}`);
    if (s.multiplier !== 1) out.push(`En su campeonato vale ×${num(s.multiplier)}`);
  }
  out.push(
    `Si hay empate: ${s.tiebreakers
      .slice(1)
      .map((t) => TIEBREAK_LABEL[t].toLowerCase())
      .join(" → ")}`,
  );
  return out;
}
