/**
 * W-21 · Opciones de un torneo que la API ya admitía y el formulario no enviaba: conjunto de mapas, presupuesto por
 * bot, límites de masa y de equipo, partidas por enfrentamiento y cierre de inscripciones. Todas son opcionales: vacías NO se envían y el torneo
 * nace como siempre. Aquí está también cómo se enseñan en la ficha (`TournamentSettings`).
 */
import { Fragment, useCallback, useEffect, useRef } from "react";
import { api } from "../api.js";
import { modeName } from "../battle-result.js";
import { categoryName } from "../help/names.js";
import { useResource } from "../resource.js";
import { Button, Field } from "../ui/primitives.js";
import { maxParticipantsWithin, type TournamentFormat } from "../../../../packages/game-rules/tournament-size.js";
import { RULES_LIMITS } from "../../../../packages/game-rules/battle-rules.js";
import { TournamentSizePreview, battlesText, type CreationLimits } from "./TournamentSizePreview.js";

export interface TournamentOptions {
  mapPool: string[];
  budget: string;
  botMassKg: string;
  /** Los dos de equipo sólo cuentan en un torneo por equipos. */
  teamCredits: string;
  teamMassKg: string;
  rounds: string;
  /** Valor de `datetime-local` (hora del navegador). */
  closesAt: string;
}
export const EMPTY_TOURNAMENT_OPTIONS: TournamentOptions = {
  mapPool: [],
  budget: "",
  botMassKg: "",
  teamCredits: "",
  teamMassKg: "",
  rounds: "",
  closesAt: "",
};

const LIMIT_FIELDS = {
  botMassKg: {
    label: "Masa máxima por bot (kg)",
    what: "La masa máxima por bot",
    hint: "El bot entero, con su munición.",
  },
  teamCredits: {
    label: "Créditos máximos por equipo",
    what: "El máximo de créditos por equipo",
    hint: "La suma de los titulares.",
  },
  teamMassKg: {
    label: "Masa máxima por equipo (kg)",
    what: "La masa máxima por equipo",
    hint: "La suma de los titulares.",
  },
} as const;
type LimitField = keyof typeof LIMIT_FIELDS;
const limitFieldsFor = (format: string | undefined): LimitField[] =>
  format === "teams" ? ["botMassKg", "teamCredits", "teamMassKg"] : ["botMassKg"];

/** Los mismos límites que `createTournament` en la API. */
export const BUDGET_MIN = 200;
export const BUDGET_MAX = 5000;
/** Sólo si la API no dice su límite (`creationLimits`): el máximo que cabe en la base de datos. */
const ROUNDS_MAX = 2_147_483_647;

export type TournamentOptionField = "budget" | LimitField | "rounds" | "closesAt";
export interface TournamentOptionsError {
  field: TournamentOptionField;
  message: string;
}
export interface TournamentOptionsBody {
  mapPool?: string[];
  budgetCredits?: number;
  limits?: Partial<Record<LimitField, number>>;
  roundsPerPairing?: number;
  entriesCloseAt?: string;
}

const integer = (s: string): number => (/^\d+$/.test(s) ? Number(s) : NaN);

/** Valida como la API y devuelve sólo los campos rellenados. `size`: el formato y los límites que ha dado la API. */
export function tournamentOptionsBody(
  o: TournamentOptions,
  size?: { format: string; limits?: CreationLimits },
): { body: TournamentOptionsBody; error?: undefined } | { error: TournamentOptionsError; body?: undefined } {
  const body: TournamentOptionsBody = {};
  if (o.mapPool.length > 0) body.mapPool = o.mapPool;
  if (o.budget.trim()) {
    const n = integer(o.budget.trim());
    if (!(n >= BUDGET_MIN && n <= BUDGET_MAX)) {
      return {
        error: { field: "budget", message: `El presupuesto debe ser un entero entre ${BUDGET_MIN} y ${BUDGET_MAX}.` },
      };
    }
    body.budgetCredits = n;
  }
  for (const field of limitFieldsFor(size?.format)) {
    if (!o[field].trim()) continue;
    const n = integer(o[field].trim());
    const { min, max } = RULES_LIMITS[field];
    if (!(n >= min && n <= max)) {
      return { error: { field, message: `${LIMIT_FIELDS[field].what} debe ser un entero entre ${min} y ${max}.` } };
    }
    body.limits = { ...body.limits, [field]: n };
  }
  const { botMassKg, teamCredits, teamMassKg } = body.limits ?? {};
  if (botMassKg !== undefined && teamMassKg !== undefined && botMassKg > teamMassKg) {
    return { error: { field: "botMassKg", message: "La masa por bot no puede pasar de la del equipo." } };
  }
  if (body.budgetCredits !== undefined && teamCredits !== undefined && body.budgetCredits > teamCredits) {
    return { error: { field: "teamCredits", message: "No puede ser menor que el presupuesto por bot." } };
  }
  if (o.rounds.trim()) {
    const n = integer(o.rounds.trim());
    const max = size?.limits?.maxRoundsPerPairing;
    if (!(n >= 1 && n <= (max ?? ROUNDS_MAX))) {
      const range = max === undefined ? "de 1 o más" : `entre 1 y ${max}`;
      return { error: { field: "rounds", message: `Las partidas por enfrentamiento deben ser un entero ${range}.` } };
    }
    body.roundsPerPairing = n;
  }
  if (size?.limits) {
    const { maxBattles } = size.limits;
    if (maxParticipantsWithin(size.format as TournamentFormat, body.roundsPerPairing ?? 1, maxBattles) === 0) {
      const message = `Ni con 2 participantes cabría en el límite de ${maxBattles} batallas: baja las partidas.`;
      return { error: { field: "rounds", message } };
    }
  }
  if (o.closesAt) {
    const d = new Date(o.closesAt);
    if (Number.isNaN(d.getTime())) {
      return { error: { field: "closesAt", message: "Escribe una fecha y hora válidas." } };
    }
    body.entriesCloseAt = d.toISOString();
  }
  return { body };
}

interface MapRow {
  mapId: string;
  name?: string;
  version: number;
  state: string;
  retired?: boolean;
  modeCompatibility?: Record<string, { ok: boolean; reasons: string[] }>;
}

/** Mapas publicados y sin retirar, uno por identificador (el torneo usa la última versión publicada de cada uno). */
export function selectableMaps(rows: MapRow[]): MapRow[] {
  const byId = new Map<string, MapRow>();
  for (const m of rows) {
    if (typeof m?.mapId !== "string" || m.state !== "published" || m.retired) continue;
    const prev = byId.get(m.mapId);
    if (!prev || m.version > prev.version) byId.set(m.mapId, m);
  }
  return [...byId.values()].sort((a, b) => a.mapId.localeCompare(b.mapId));
}

async function loadMaps(): Promise<MapRow[]> {
  const rows: MapRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await api<{ items: MapRow[]; nextCursor?: string }>(
      "GET",
      `/maps?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    rows.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return selectableMaps(rows);
}

export function TournamentOptionsFields(props: {
  value: TournamentOptions;
  mode: string;
  format: string;
  /** Límites vigentes; sin ellos (aún cargando, o una API anterior) valida la API. */
  limits?: CreationLimits;
  error: TournamentOptionsError | null;
  onChange: (v: TournamentOptions) => void;
}) {
  const { value, error, onChange, limits } = props;
  const roundsRange = limits ? `Entre 1 y ${limits.maxRoundsPerPairing}` : "Un entero de 1 o más";
  const [maps, reloadMaps] = useResource(loadMaps, []);
  const inputs = useRef<Partial<Record<TournamentOptionField, HTMLInputElement | null>>>({});
  const keep = useCallback(
    (f: TournamentOptionField) => (el: HTMLInputElement | null) => {
      inputs.current[f] = el;
    },
    [],
  );
  useEffect(() => {
    if (error) inputs.current[error.field]?.focus();
  }, [error]);
  const errorOf = (f: TournamentOptionField) => (error?.field === f ? error.message : null);
  const toggle = (id: string, on: boolean) =>
    onChange({ ...value, mapPool: on ? [...value.mapPool, id] : value.mapPool.filter((m) => m !== id) });

  return (
    <fieldset data-testid="tournament-options">
      <legend>Opciones del torneo (opcionales)</legend>
      <fieldset data-testid="tournament-map-pool">
        <legend>Conjunto de mapas</legend>
        <p>
          <small>
            Las partidas se reparten entre los mapas marcados, en su última versión publicada. Sin marcar ninguno se
            juega en mvp-arena-01.
          </small>
        </p>
        {maps.status === "loading" && <p role="status">Cargando los mapas…</p>}
        {maps.status === "error" && (
          <p className="warn" data-testid="tournament-maps-error">
            No se pudieron cargar los mapas: {maps.message}{" "}
            <Button variant="link" onClick={() => reloadMaps()}>
              Volver a cargar los mapas
            </Button>
          </p>
        )}
        {maps.status === "ready" && maps.data.length === 0 && <p>No hay mapas publicados que elegir.</p>}
        {maps.status === "ready" &&
          maps.data.map((m) => {
            const compat = m.modeCompatibility?.[props.mode];
            return (
              <p key={m.mapId}>
                <label>
                  <input
                    type="checkbox"
                    data-testid={`tournament-map-${m.mapId}`}
                    checked={value.mapPool.includes(m.mapId)}
                    onChange={(e) => toggle(m.mapId, e.target.checked)}
                  />{" "}
                  {m.name && m.name !== m.mapId ? `${m.name} (${m.mapId})` : m.mapId}
                </label>
                {compat?.ok === false && (
                  <small>
                    {" "}
                    · no declarado para {modeName(props.mode)}
                    {compat.reasons.length > 0 ? `: ${compat.reasons.join("; ")}` : ""}
                  </small>
                )}
              </p>
            );
          })}
      </fieldset>
      <Field
        label="Presupuesto por bot (créditos)"
        hint={`Entre ${BUDGET_MIN} y ${BUDGET_MAX}. Vacío: sin presupuesto propio, o el de la plataforma si se ha cambiado alguna vez.`}
        error={errorOf("budget")}
      >
        {(c) => (
          <input
            {...c}
            ref={keep("budget")}
            data-testid="tournament-budget"
            inputMode="numeric"
            autoComplete="off"
            value={value.budget}
            onChange={(e) => onChange({ ...value, budget: e.target.value })}
          />
        )}
      </Field>
      {limitFieldsFor(props.format).map((field) => (
        <Field
          key={field}
          label={LIMIT_FIELDS[field].label}
          hint={`Entre ${RULES_LIMITS[field].min} y ${RULES_LIMITS[field].max}. ${LIMIT_FIELDS[field].hint} Vacío: sin límite.`}
          error={errorOf(field)}
        >
          {(c) => (
            <input
              {...c}
              ref={keep(field)}
              data-testid={`tournament-${field}`}
              inputMode="numeric"
              autoComplete="off"
              value={value[field]}
              onChange={(e) => onChange({ ...value, [field]: e.target.value })}
            />
          )}
        </Field>
      ))}
      <Field
        label="Partidas por enfrentamiento"
        hint={`${roundsRange}. Los bandos se alternan en cada partida. Vacío: 1.`}
        error={errorOf("rounds")}
      >
        {(c) => (
          <input
            {...c}
            ref={keep("rounds")}
            data-testid="tournament-rounds"
            inputMode="numeric"
            autoComplete="off"
            value={value.rounds}
            onChange={(e) => onChange({ ...value, rounds: e.target.value })}
          />
        )}
      </Field>
      <TournamentSizePreview format={props.format} mode={props.mode} rounds={value.rounds} limits={limits} />
      <Field
        label="Cierre de inscripciones previsto"
        hint="En tu hora local. Es la fecha que verán los jugadores: las inscripciones no se cierran solas, se cierran con «Cerrar inscripciones» en la ficha."
        error={errorOf("closesAt")}
      >
        {(c) => (
          <input
            {...c}
            ref={keep("closesAt")}
            data-testid="tournament-closes-at"
            type="datetime-local"
            value={value.closesAt}
            onChange={(e) => onChange({ ...value, closesAt: e.target.value })}
          />
        )}
      </Field>
    </fieldset>
  );
}

/** TD-085 · tamaño con lo inscrito ahora, calculado por la API; `limit` es el que el torneo fijó al crearse. */
export interface BattlePlan {
  participants: number;
  minBattles: number;
  maxBattles: number;
  limit: number;
}

function battlePlanText(p: BattlePlan, format: string | undefined): string {
  // En un torneo por equipos la API cuenta equipos, no bots.
  const unit = format === "teams" ? "equipos inscritos" : "inscritos";
  if (p.participants < 2) return `se sabrá con 2 ${unit} o más (límite: ${p.limit})`;
  return `${battlesText(p.minBattles, p.maxBattles)} con ${p.participants} ${unit} (límite: ${p.limit})`;
}

/** W-21 · lo que el torneo guardó, en su ficha; lo que no se fijó dice qué se aplica. */
export function TournamentSettings(props: {
  tournament: {
    format?: string;
    mapPool?: string[];
    budgetCredits?: number;
    limits?: Partial<Record<LimitField, number | null>>;
    roundsPerPairing?: number;
    entriesCloseAt?: string;
    rules?: { forbiddenCategories?: string[] } | null;
    battlePlan?: BattlePlan;
  };
}) {
  const t = props.tournament;
  const maps = t.mapPool ?? [];
  const forbidden = t.rules?.forbiddenCategories ?? [];
  return (
    <dl data-testid="tournament-settings">
      <dt>Mapas</dt>
      <dd data-testid="tournament-settings-maps">
        {maps.length > 0 ? maps.join(", ") : "mvp-arena-01 (predeterminado)"}
      </dd>
      <dt>Presupuesto por bot</dt>
      <dd data-testid="tournament-settings-budget">
        {t.budgetCredits != null ? `${t.budgetCredits} créditos` : "sin presupuesto propio"}
      </dd>
      {(Object.keys(LIMIT_FIELDS) as LimitField[])
        .filter((field) => t.limits?.[field] != null)
        .map((field) => (
          <Fragment key={field}>
            <dt>{LIMIT_FIELDS[field].label}</dt>
            <dd data-testid={`tournament-settings-${field}`}>{t.limits![field]}</dd>
          </Fragment>
        ))}
      {forbidden.length > 0 && (
        <>
          <dt>Categorías de módulo prohibidas</dt>
          <dd data-testid="tournament-settings-forbidden">{forbidden.map(categoryName).join(", ")}</dd>
        </>
      )}
      <dt>Partidas por enfrentamiento</dt>
      <dd data-testid="tournament-settings-rounds">{t.roundsPerPairing ?? "1 (predeterminado)"}</dd>
      {t.battlePlan && (
        <>
          <dt>Batallas del torneo</dt>
          <dd data-testid="tournament-settings-battles">{battlePlanText(t.battlePlan, t.format)}</dd>
        </>
      )}
      <dt>Cierre de inscripciones previsto</dt>
      <dd data-testid="tournament-settings-closes-at">
        {t.entriesCloseAt ? new Date(t.entriesCloseAt).toLocaleString() : "sin fecha"}
      </dd>
    </dl>
  );
}
