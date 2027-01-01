/**
 * v1x:B · Tabla de puntos explicada: de dónde sale cada total, qué resultados se descartaron y qué criterio decidió
 * cada empate. El orden y las cuentas son los de la API; aquí no se recalcula nada.
 */
import { Fragment, useState } from "react";
import { EmptyState } from "../../ui/primitives.js";
import { TIEBREAK_LABEL, num, type Tiebreaker } from "./rules-labels.js";

export interface PointsTableRow {
  rank: number;
  name: string;
  participantId: string | null;
  total: number;
  wins: number;
  draws: number;
  losses: number;
  scoreDiff: number;
  contributions: { ref: string; label: string; raw: number; multiplied: number; counted: boolean }[];
  tiebreak: { rule: Tiebreaker; value: number | string } | null;
  /** Sólo en un campeonato. */
  participations?: number;
  classified?: boolean;
}

export function PointsTable(props: { rows: PointsTableRow[]; caption: string }) {
  const [open, setOpen] = useState<number | null>(null);
  if (props.rows.length === 0) return <EmptyState message="Todavía no hay participantes en la tabla." />;
  return (
    <table className="stack-table" data-testid="points-table">
      <caption>{props.caption}</caption>
      <thead>
        <tr>
          <th>#</th>
          <th>Participante</th>
          <th>Puntos</th>
          <th>V-D-E</th>
          <th>Diferencia</th>
          <th>Desempate</th>
          <th>Detalle</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((r, i) => (
          <Fragment key={i}>
            <tr data-testid="points-row">
              <td data-label="#">{r.rank}</td>
              <td data-label="Participante">
                {r.name}
                {r.classified === false && <small> (sin la participación mínima)</small>}
              </td>
              <td data-label="Puntos">{num(r.total)}</td>
              <td data-label="V-D-E">
                {r.wins}-{r.losses}-{r.draws}
              </td>
              <td data-label="Diferencia">{num(r.scoreDiff)}</td>
              <td data-label="Desempate">
                {r.tiebreak ? TIEBREAK_LABEL[r.tiebreak.rule] : unexplained(r) ? "—" : "No hizo falta"}
              </td>
              <td data-label="Detalle">
                <button
                  type="button"
                  className="link"
                  aria-expanded={open === i}
                  aria-label={`${open === i ? "Ocultar" : "Ver"} la cuenta de ${r.name}`}
                  onClick={() => setOpen(open === i ? null : i)}
                >
                  {open === i ? "Ocultar" : "Ver la cuenta"}
                </button>
              </td>
            </tr>
            {open === i && (
              <tr data-testid="points-detail">
                <td colSpan={7}>
                  <Contributions row={r} />
                </td>
              </tr>
            )}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}

/** En un campeonato, la cuenta de un bot privado ajeno no llega: bastaría para reconocerlo. */
const unexplained = (r: PointsTableRow) =>
  r.participantId === null && r.contributions.length === 0 && (r.participations ?? 0) > 0;

function Contributions({ row }: { row: PointsTableRow }) {
  if (unexplained(row)) return <p>Es un bot privado: su cuenta no se enseña.</p>;
  if (row.contributions.length === 0) return <p>Todavía no ha jugado.</p>;
  return (
    <>
      <ul>
        {row.contributions.map((c) => (
          <li key={c.ref}>
            {c.label}: {c.raw === c.multiplied ? num(c.raw) : `${num(c.raw)} → ${num(c.multiplied)}`}
            {!c.counted && <strong> · descartado, no suma</strong>}
          </li>
        ))}
      </ul>
      <p>
        Total: <strong>{num(row.total)}</strong>
      </p>
    </>
  );
}
