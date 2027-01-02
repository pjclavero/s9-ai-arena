/**
 * v1x:B · Ficha del torneo → «Reglas de puntos»: con qué reglas puntúa, la elección mientras siguen abiertas las
 * inscripciones y la tabla explicada. Se carga al abrirlo.
 */
import { useState } from "react";
import { api } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, Field, Panel } from "../../ui/primitives.js";
import { V1_RULES, type TemplateKind } from "../../../../../packages/competition/templates.js";
import type { ScoringRules } from "../../../../../packages/competition/contracts.js";
import { ScoringEditor } from "./ScoringEditor.js";
import type { ChampionStatus } from "./ChampionReview.js";
import { PointsTable, type PointsTableRow } from "./PointsTable.js";
import { RulesError } from "./RulesError.js";
import { describeRules, type RuleTemplate } from "./rules-labels.js";

interface TournamentRules {
  state: "default" | "chosen" | "frozen";
  version: number;
  /** Sin nombre ni identificador si es de un organizador y quien mira no es su dueño. */
  template: { templateId: string | null; version: number; name: string | null; kind: TemplateKind } | null;
  customized: boolean;
  scoring: ScoringRules;
  availableKinds: TemplateKind[];
  canChange: boolean;
  hash?: string;
}
interface TablePayload {
  rows: PointsTableRow[];
  champion: { name: string } | null;
  championDiffers: boolean;
  championStatus?: ChampionStatus;
  battlesWithoutStats: number;
}

export function TournamentRulesPanel(props: { tournamentId: string; canManage: boolean; isAdmin: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Panel data-testid="tournament-rules">
      <h3>Reglas de puntos</h3>
      <Button onClick={() => setOpen(!open)}>{open ? "Ocultar" : "Ver las reglas y la tabla explicada"}</Button>
      {open && <Content {...props} />}
    </Panel>
  );
}

function Content(props: { tournamentId: string; canManage: boolean; isAdmin: boolean }) {
  const path = `/tournaments/${encodeURIComponent(props.tournamentId)}`;
  const [rules, reload] = useResource(() => api<TournamentRules>("GET", `${path}/rules`), [path]);
  return (
    <ResourceView resource={rules} label="las reglas del torneo" onRetry={reload}>
      {(r) => (
        <>
          <p>
            {r.template ? (
              <>
                {r.template.name === null ? (
                  "Las de una plantilla propia de quien organiza"
                ) : (
                  <>
                    Plantilla <strong>{r.template.name}</strong>, versión {r.template.version}
                  </>
                )}
                {r.customized && ", con ajustes para este torneo"}.
              </>
            ) : (
              "Las de siempre, sin plantilla."
            )}{" "}
            {r.state === "chosen" && "Quedarán fijadas al cerrar las inscripciones."}
            {r.state === "frozen" && "Fijadas al cerrar las inscripciones: ya no cambian."}
          </p>
          <ul>
            {describeRules(r.template?.kind ?? "league", r.scoring).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {r.hash && (
            <p>
              <small style={{ overflowWrap: "anywhere" }}>Huella de las reglas: {r.hash}</small>
            </p>
          )}
          {r.canChange ? (
            props.canManage && (
              <ChooseRules key={r.version} path={path} rules={r} isAdmin={props.isAdmin} onSaved={() => reload()} />
            )
          ) : (
            <ExplainedTable path={path} />
          )}
        </>
      )}
    </ResourceView>
  );
}

function ChooseRules(props: { path: string; rules: TournamentRules; isAdmin: boolean; onSaved: () => void }) {
  const { rules } = props;
  const [list, reload] = useResource(() => api<{ items: RuleTemplate[] }>("GET", "/rule-templates"), []);
  const [chosen, setChosen] = useState(rules.template?.templateId ?? "");
  const [scoring, setScoring] = useState<ScoringRules>(rules.scoring);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function save(t: RuleTemplate | undefined) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api("PUT", `${props.path}/rules`, {
        expectedVersion: rules.version,
        ...(t ? { templateId: t.templateId, templateVersion: t.version, scoring } : { templateId: null }),
      });
      props.onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ResourceView resource={list} label="las plantillas" onRetry={reload}>
      {({ items }) => {
        const options = items.filter((t) => !t.archived && rules.availableKinds.includes(t.kind));
        const current = options.find((t) => t.templateId === chosen);
        return (
          <form
            data-testid="choose-rules"
            onSubmit={(e) => {
              e.preventDefault();
              void save(current);
            }}
          >
            <Field
              label="Plantilla"
              hint={
                <>
                  Se puede cambiar hasta cerrar las inscripciones. <a href="#/rule-templates">Ver y crear plantillas</a>
                </>
              }
            >
              {(c) => (
                <select
                  {...c}
                  value={current ? chosen : ""}
                  onChange={(e) => {
                    setChosen(e.target.value);
                    setScoring(options.find((t) => t.templateId === e.target.value)?.scoring ?? V1_RULES);
                  }}
                >
                  <option value="">Las de siempre</option>
                  {options.map((t) => (
                    <option key={t.templateId} value={t.templateId}>
                      {t.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {current && (
              <details>
                <summary>Ajustar para este torneo</summary>
                <ScoringEditor
                  kind={current.kind}
                  value={scoring}
                  onChange={setScoring}
                  limits={props.isAdmin ? null : current.organizerLimits}
                />
              </details>
            )}
            <RulesError error={error} />
            <Button type="submit" aria-disabled={busy}>
              Usar estas reglas
            </Button>
          </form>
        );
      }}
    </ResourceView>
  );
}

function ExplainedTable(props: { path: string }) {
  const [table, reload] = useResource(() => api<TablePayload>("GET", `${props.path}/points-table`), [props.path]);
  return (
    <ResourceView resource={table} label="la tabla" onRetry={reload}>
      {(t) => (
        <>
          {t.battlesWithoutStats > 0 && (
            <p className="warn">
              Faltan las estadísticas de {t.battlesWithoutStats} {t.battlesWithoutStats === 1 ? "batalla" : "batallas"}:
              las bonificaciones pueden subir todavía.
            </p>
          )}
          {t.champion && (
            <p>
              Campeón: <strong>{t.champion.name}</strong>
            </p>
          )}
          {t.championDiffers && (
            <p className="warn" data-testid="champion-differs">
              El campeón no es el que sale con la tabla de hoy.{" "}
              {t.championStatus === "ratified" || t.championStatus === "rectified"
                ? "Lo ha decidido un administrador tras revisarlo."
                : "De momento se conserva."}
            </p>
          )}
          <PointsTable rows={t.rows} caption="Puntos de cada participante" />
          <Button onClick={() => reload({ silent: true })}>Actualizar</Button>
        </>
      )}
    </ResourceView>
  );
}
