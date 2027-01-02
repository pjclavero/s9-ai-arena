/**
 * v1x · Ficha del campeonato → con qué reglas suma y su clasificación explicada. El orden y las cuentas son los de la
 * API; aquí sólo se enseñan. La plantilla se elige en el borrador y queda fijada al abrirlo.
 */
import { useState } from "react";
import { api } from "../../api.js";
import { TOURNAMENT_STATE_NAME, labelOf } from "../../battle-result.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, Field } from "../../ui/primitives.js";
import type { ScoringRules } from "../../../../../packages/competition/contracts.js";
import type { ChampionshipView } from "./ChampionshipsPage.js";
import { PointsTable, type PointsTableRow } from "./PointsTable.js";
import { RulesError } from "./RulesError.js";
import { describeRules, type RuleTemplate } from "./rules-labels.js";

export interface ChampionshipTablePayload {
  frozen: boolean;
  scoring: ScoringRules;
  rows: PointsTableRow[];
  skipped: { tournamentId: string; label: string; reason: string; state: string }[];
  battlesWithoutStats: number;
}

export function ChampionshipStandings({ championship: c }: { championship: ChampionshipView }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <p>
        <Button aria-expanded={open} onClick={() => setOpen(!open)} data-testid={`championship-table-${c.id}`}>
          {open ? "Ocultar la clasificación" : "Ver la clasificación y las reglas"}
        </Button>
      </p>
      {/* Con otra versión del campeonato puede haber otros torneos u otras reglas: se vuelve a pedir. */}
      {open && <Standings key={c.version} championship={c} />}
    </>
  );
}

function Standings({ championship: c }: { championship: ChampionshipView }) {
  const [res, reload] = useResource(
    () => api<ChampionshipTablePayload>("GET", `/championships/${encodeURIComponent(c.id)}/table`),
    [c.id],
  );
  return (
    <ResourceView resource={res} label="la clasificación del campeonato" onRetry={reload}>
      {(t) => (
        <div data-testid="championship-standings">
          <p>
            {c.templateName ? (
              <>
                Plantilla <strong>{c.templateName}</strong>, versión {c.template?.version}.
              </>
            ) : (
              "Reglas de siempre."
            )}{" "}
            {t.frozen ? "Fijadas al abrir el campeonato: ya no cambian." : "Quedarán fijadas al abrir el campeonato."}
          </p>
          <ul>
            {describeRules("championship", t.scoring).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {t.battlesWithoutStats > 0 && (
            <p className="warn">
              Faltan las estadísticas de {t.battlesWithoutStats} {t.battlesWithoutStats === 1 ? "batalla" : "batallas"}:
              las bonificaciones pueden subir todavía.
            </p>
          )}
          <PointsTable rows={t.rows} caption={`Clasificación de ${c.name}`} />
          {t.skipped.length > 0 && (
            <>
              <p>Todavía no suman:</p>
              <ul data-testid="championship-skipped">
                {t.skipped.map((s) => (
                  <li key={s.tournamentId}>
                    {s.label} · {labelOf(TOURNAMENT_STATE_NAME, s.state)}
                  </li>
                ))}
              </ul>
            </>
          )}
          <p>
            <small>
              Estos puntos son del campeonato. No cambian el Elo ni la <a href="#/ranking">clasificación</a> de la
              temporada.
            </small>
          </p>
          <Button onClick={() => reload({ silent: true })}>Actualizar</Button>
        </div>
      )}
    </ResourceView>
  );
}

/** Sólo en un borrador y para quien administra. */
export function ChooseChampionshipRules(props: { championship: ChampionshipView; onSaved: () => void }) {
  const c = props.championship;
  const [res, reload] = useResource(() => api<{ items: RuleTemplate[] }>("GET", "/rule-templates"), []);
  const [chosen, setChosen] = useState(c.template?.templateId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function save(t: RuleTemplate | undefined) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api("PUT", `/championships/${encodeURIComponent(c.id)}/rules`, {
        version: c.version,
        ...(t ? { templateId: t.templateId, templateVersion: t.version } : { templateId: null }),
      });
      props.onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ResourceView resource={res} label="las plantillas" onRetry={reload}>
      {({ items }) => {
        const options = items.filter((t) => !t.archived && t.kind === "championship" && t.scope === "platform");
        const current = options.find((t) => t.templateId === chosen);
        return (
          <form
            data-testid="championship-rules"
            onSubmit={(e) => {
              e.preventDefault();
              void save(current);
            }}
          >
            <Field
              label="Cómo se suman los torneos"
              hint={
                <>
                  Se puede cambiar hasta abrir el campeonato. Para ajustarlas, copia una{" "}
                  <a href="#/rule-templates">plantilla</a>. Que un torneo valga doble se elige en las reglas de ese
                  torneo.
                </>
              }
            >
              {(f) => (
                <select {...f} value={current ? chosen : ""} onChange={(e) => setChosen(e.target.value)}>
                  <option value="">Las de siempre: la suma de los puntos de cada torneo</option>
                  {options.map((t) => (
                    <option key={t.templateId} value={t.templateId}>
                      {t.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {current && (
              <ul>
                {describeRules("championship", current.scoring).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            <RulesError error={error} />
            <Button type="submit" aria-disabled={busy} data-testid="championship-rules-save">
              Usar estas reglas
            </Button>
          </form>
        );
      }}
    </ResourceView>
  );
}
