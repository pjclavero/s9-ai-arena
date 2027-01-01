/** v1x:B · Error de la API con cada problema dicho con el nombre que el campo tiene en pantalla. */
import { describeApiError } from "../../errors.js";
import { fieldLabel } from "./rules-labels.js";

export function RulesError(props: { error: unknown }) {
  if (!props.error) return null;
  const d = describeApiError(props.error);
  const details = (props.error as { body?: { details?: unknown } }).body?.details;
  const problems = Array.isArray(details) ? (details as { field?: string; message?: string }[]) : [];
  return (
    <div role="alert" className="error" data-testid="rules-error">
      <strong>{d.title}</strong>: {d.detail}
      {problems.length > 0 && (
        <ul>
          {problems.map((p, i) => (
            <li key={i}>
              {p.field ? `${fieldLabel(p.field)}: ` : ""}
              {p.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
