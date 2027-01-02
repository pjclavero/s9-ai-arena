/**
 * v1x:B · Editor de reglas (modo avanzado). Sólo enseña lo que cuenta para ese tipo de plantilla y bloquea lo que la
 * administración no deja cambiar. Quien valida es la API.
 */
import { useId, type ReactNode } from "react";
import { TIEBREAKERS, type ScoringRules } from "../../../../../packages/competition/contracts.js";
import { OBJECTIVE_LABELS, PENALTY_LABELS } from "../../../../../packages/competition/scoring.js";
import {
  MAX_POSITIONS,
  type OrganizerLimits,
  type TemplateKind,
} from "../../../../../packages/competition/templates.js";
import { Button, Field } from "../../ui/primitives.js";
import { TIEBREAK_LABEL, fieldLabel, num, type Tiebreaker } from "./rules-labels.js";

/** Un campo vacío es NaN: viaja como `null` y la API dice cuál falta. */
export function NumberField(props: {
  label: string;
  value: number;
  step: number | "any";
  disabled?: boolean;
  hint?: string;
  onChange: (n: number) => void;
}) {
  return (
    <Field label={props.label} hint={props.hint}>
      {(c) => (
        <input
          {...c}
          type="number"
          inputMode="decimal"
          min={0}
          step={props.step}
          disabled={props.disabled}
          value={Number.isFinite(props.value) ? props.value : ""}
          onChange={(e) => props.onChange(e.target.value === "" ? NaN : Number(e.target.value))}
        />
      )}
    </Field>
  );
}

export function ScoringEditor(props: {
  kind: TemplateKind;
  value: ScoringRules;
  onChange: (s: ScoringRules) => void;
  /** `null` = administración, sin límites. */
  limits: OrganizerLimits | null;
}) {
  const { kind, value: s, limits } = props;
  const set = (patch: Partial<ScoringRules>) => props.onChange({ ...s, ...patch });
  const locked = (field: string) => limits !== null && !Object.hasOwn(limits, field);
  const hint = (field: string) => {
    if (limits === null) return undefined;
    const l = limits[field];
    if (!l) return "La administración no permite cambiarlo";
    if (l.min !== undefined && l.max !== undefined) return `Entre ${num(l.min)} y ${num(l.max)}`;
    if (l.min !== undefined) return `Como mínimo ${num(l.min)}`;
    return l.max === undefined ? undefined : `Como máximo ${num(l.max)}`;
  };
  const group = (field: string, title: string, children: ReactNode) => (
    <fieldset disabled={locked(field)}>
      <legend>{title}</legend>
      {hint(field) && <small>{hint(field)}</small>}
      {children}
    </fieldset>
  );

  return (
    <div data-testid="scoring-editor">
      {kind === "championship" ? (
        <>
          {group(
            "byPosition",
            "Puntos por puesto en cada torneo",
            <>
              {s.byPosition.map((p, i) => (
                <NumberField
                  key={i}
                  label={`${i + 1}.º puesto`}
                  step={0.5}
                  value={p}
                  onChange={(n) => set({ byPosition: s.byPosition.map((x, j) => (j === i ? n : x)) })}
                />
              ))}
              {s.byPosition.length === 0 && <p>Sin puntos por puesto se suman los que cada uno saca en cada torneo.</p>}
              <Button
                disabled={s.byPosition.length >= MAX_POSITIONS}
                onClick={() => set({ byPosition: [...s.byPosition, 0] })}
              >
                Añadir puesto
              </Button>{" "}
              <Button
                disabled={s.byPosition.length === 0}
                onClick={() => set({ byPosition: s.byPosition.slice(0, -1) })}
              >
                Quitar el último
              </Button>
            </>,
          )}
          {group(
            "bestResults",
            "Mejores resultados",
            <>
              <label>
                <input
                  type="checkbox"
                  checked={s.bestResults === null}
                  onChange={(e) => set({ bestResults: e.target.checked ? null : 6 })}
                />{" "}
                Cuentan todos los torneos
              </label>
              {s.bestResults !== null && (
                <NumberField
                  label="Cuántos cuentan"
                  hint="El resto se descarta. Un torneo que vale doble se multiplica antes de elegir."
                  step={1}
                  value={s.bestResults}
                  onChange={(bestResults) => set({ bestResults })}
                />
              )}
            </>,
          )}
          <NumberField
            label="Participación mínima (torneos)"
            hint={hint("minParticipation") ?? "Quien juegue menos queda detrás de todos los clasificados"}
            disabled={locked("minParticipation")}
            step={1}
            value={s.minParticipation}
            onChange={(minParticipation) => set({ minParticipation })}
          />
        </>
      ) : (
        <>
          <fieldset>
            <legend>Puntos por enfrentamiento</legend>
            {(["win", "draw", "loss", "bye"] as const).map((k) => (
              <NumberField
                key={k}
                label={fieldLabel(`perMatch.${k}`)}
                hint={hint(`perMatch.${k}`)}
                disabled={locked(`perMatch.${k}`)}
                step={0.5}
                value={s.perMatch[k]}
                onChange={(n) => set({ perMatch: { ...s.perMatch, [k]: n } })}
              />
            ))}
          </fieldset>
          {kind !== "friendly" && kind !== "training" && (
            <NumberField
              label="Cuánto vale este torneo en su campeonato"
              hint={`1 = normal, 2 = doble.${hint("multiplier") ? ` ${hint("multiplier")}.` : ""}`}
              disabled={locked("multiplier")}
              step={0.25}
              value={s.multiplier}
              onChange={(multiplier) => set({ multiplier })}
            />
          )}
          {group(
            "bonuses",
            "Bonificaciones",
            Object.entries(OBJECTIVE_LABELS).map(([objective, label]) => {
              const item = s.bonuses.find((b) => b.objective === objective);
              const others = s.bonuses.filter((b) => b !== item);
              return (
                <div key={objective}>
                  <label>
                    <input
                      type="checkbox"
                      checked={item !== undefined}
                      onChange={(e) =>
                        set({ bonuses: e.target.checked ? [...others, { objective, points: 1 }] : others })
                      }
                    />{" "}
                    Puntos por {label}
                  </label>
                  {item && (
                    <>
                      <NumberField
                        label="Puntos por cada uno"
                        step={0.5}
                        value={item.points}
                        onChange={(points) => set({ bonuses: [...others, { ...item, points }] })}
                      />
                      <NumberField
                        label="Tope en todo el torneo"
                        hint="Vacío = sin tope"
                        step={0.5}
                        value={item.max ?? NaN}
                        onChange={(max) => {
                          const { max: _old, ...rest } = item;
                          set({ bonuses: [...others, Number.isNaN(max) ? rest : { ...rest, max }] });
                        }}
                      />
                    </>
                  )}
                </div>
              );
            }),
          )}
          {group(
            "penalties",
            "Penalizaciones",
            Object.entries(PENALTY_LABELS).map(([reason, label]) => {
              const item = s.penalties.find((p) => p.reason === reason);
              const others = s.penalties.filter((p) => p !== item);
              return (
                <div key={reason}>
                  <label>
                    <input
                      type="checkbox"
                      checked={item !== undefined}
                      onChange={(e) =>
                        set({ penalties: e.target.checked ? [...others, { reason, points: 1 }] : others })
                      }
                    />{" "}
                    Restar por {label}
                  </label>
                  {item && (
                    <NumberField
                      label="Puntos que se restan por cada uno"
                      step={0.5}
                      value={item.points}
                      onChange={(points) => set({ penalties: [...others, { reason, points }] })}
                    />
                  )}
                </div>
              );
            }),
          )}
        </>
      )}
      {group(
        "tiebreakers",
        "Si hay empate a puntos",
        <Tiebreakers
          value={s.tiebreakers}
          options={TIEBREAKERS.filter(
            (t) =>
              t !== "points" &&
              t !== "seed" &&
              (kind === "championship" ||
                (t !== "best_position" && (t !== "fewer_penalties" || s.penalties.length > 0))),
          )}
          onChange={(tiebreakers) => set({ tiebreakers })}
        />,
      )}
    </div>
  );
}

/** Los puntos van siempre primero y la cabeza de serie, última: es la única que nunca empata. */
function Tiebreakers(props: { value: Tiebreaker[]; options: Tiebreaker[]; onChange: (t: Tiebreaker[]) => void }) {
  const addId = useId();
  const middle: Tiebreaker[] = props.value.filter((t) => t !== "points" && t !== "seed");
  const save = (m: Tiebreaker[]) => props.onChange(["points", ...m, "seed"]);
  const free = props.options.filter((t) => !middle.includes(t));
  return (
    <>
      <ol>
        {middle.map((t, i) => (
          <li key={t}>
            {TIEBREAK_LABEL[t]}{" "}
            <Button
              aria-label={`Subir ${TIEBREAK_LABEL[t]}`}
              disabled={i === 0}
              onClick={() => save(middle.map((x, j) => (j === i - 1 ? t : j === i ? middle[i - 1]! : x)))}
            >
              Subir
            </Button>{" "}
            <Button aria-label={`Quitar ${TIEBREAK_LABEL[t]}`} onClick={() => save(middle.filter((x) => x !== t))}>
              Quitar
            </Button>
          </li>
        ))}
        <li>{TIEBREAK_LABEL.seed}</li>
      </ol>
      {free.length > 0 && (
        <p>
          <label htmlFor={addId}>Añadir criterio</label>{" "}
          <select id={addId} value="" onChange={(e) => save([...middle, e.target.value as Tiebreaker])}>
            <option value="">Elige…</option>
            {free.map((t) => (
              <option key={t} value={t}>
                {TIEBREAK_LABEL[t]}
              </option>
            ))}
          </select>
        </p>
      )}
    </>
  );
}
