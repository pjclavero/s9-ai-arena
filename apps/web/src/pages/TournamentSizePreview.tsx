/**
 * TD-085 · Cuántas batallas tendrá el torneo ANTES de crearlo. El total sale de la misma función que aplican la API y el
 * tournament-worker (packages/game-rules/tournament-size.ts), y los límites, de la API (`creationLimits` del listado):
 * si no los da, se enseña el total sin compararlo y decide la API.
 */
import { useState } from "react";
import {
  maxParticipantsWithin,
  measuredBattles,
  tournamentBattles,
  type TournamentFormat,
} from "../../../../packages/game-rules/tournament-size.js";
import { modeName } from "../battle-result.js";
import { Field } from "../ui/primitives.js";

/** Límites vigentes para un torneo nuevo. */
export interface CreationLimits {
  maxRoundsPerPairing: number;
  maxBattles: number;
}

const wholeNumber = (s: string): number => (/^\d{1,6}$/.test(s.trim()) ? Number(s) : NaN);

/** «28 batallas» o, si depende de los resultados, «entre 14 y 15 batallas». */
export function battlesText(min: number, max: number): string {
  return min === max ? `${max} ${max === 1 ? "batalla" : "batallas"}` : `entre ${min} y ${max} batallas`;
}

/** Duración aproximada: minutos por debajo de hora y media; si no, horas con un decimal. */
export function durationText(seconds: number): string {
  return seconds < 5400
    ? `${Math.max(1, Math.round(seconds / 60))} min`
    : `${(seconds / 3600).toFixed(1).replace(".", ",")} h`;
}

export function TournamentSizePreview(props: {
  format: string;
  mode: string;
  /** Lo tecleado en «Partidas por enfrentamiento»; vacío es 1. */
  rounds: string;
  limits?: CreationLimits;
}) {
  const [expected, setExpected] = useState("8");
  const format = props.format as TournamentFormat;
  const { limits } = props;
  const teams = format === "teams";
  const unit = teams ? "equipos" : "participantes";
  const participants = wholeNumber(expected);
  const rounds = props.rounds.trim() === "" ? 1 : wholeNumber(props.rounds);
  const ready = participants >= 2 && rounds >= 1;
  const size = ready ? tournamentBattles(format, participants, rounds) : null;
  const fits = limits && rounds >= 1 ? maxParticipantsWithin(format, rounds, limits.maxBattles) : null;
  const measured = measuredBattles(props.mode);
  const total = size
    ? `Con ${participants} ${unit}: ${battlesText(size.min, size.max)}` +
      (limits ? ` (límite por torneo: ${limits.maxBattles}).` : ".")
    : `Escribe al menos 2 ${unit} y un número válido de partidas por enfrentamiento para ver el total.`;
  const tooManyRounds = !!limits && rounds > limits.maxRoundsPerPairing;
  const room = tooManyRounds
    ? `Se admiten como mucho ${limits.maxRoundsPerPairing} partidas por enfrentamiento: baja el número.`
    : fits === 0
      ? "Con estas partidas por enfrentamiento no cabe ni un torneo de 2: baja el número."
      : `Con estas opciones caben hasta ${fits} ${unit}: al llegar ahí no se admiten más inscripciones.`;
  const over = tooManyRounds || fits === 0 || (size !== null && !!limits && size.max > limits.maxBattles);
  const duration =
    size && measured
      ? `Duración estimada: ${durationText(size.max * measured.mean)}, y hasta ` +
        `${durationText(size.max * measured.longest)} ` +
        `si todas fueran como la más larga medida. Es orientativa: sale de ${measured.battles} batallas de ` +
        `${modeName(props.mode)} medidas en el servidor, jugadas de una en una, y cambia con las reglas y con la cola.`
      : null;
  return (
    <div data-testid="tournament-size">
      <Field
        label={teams ? "Equipos previstos" : "Participantes previstos"}
        hint="Sólo para calcular el tamaño del torneo: no se guarda ni limita las inscripciones."
      >
        {(c) => (
          <input
            {...c}
            data-testid="tournament-expected"
            inputMode="numeric"
            autoComplete="off"
            value={expected}
            onChange={(e) => setExpected(e.target.value)}
          />
        )}
      </Field>
      <div aria-live="polite">
        <p data-testid="tournament-size-total">{total}</p>
        {fits !== null && (
          <p className={over ? "warn" : undefined} data-testid="tournament-size-fits">
            {room}
          </p>
        )}
        {duration && (
          <p data-testid="tournament-size-duration">
            <small>{duration}</small>
          </p>
        )}
      </div>
    </div>
  );
}
