/**
 * v1x:A · Administración → Temporadas (sólo admin). Lo que se puede hacer, lo que lo impide y la frase de confirmación los
 * calcula la API en la vista previa; aquí sólo se enseñan. Nada de esta pantalla borra torneos, Elo ni resultados.
 */
import { useState, type FormEvent } from "react";
import { api, type Me } from "../../api.js";
import { plural } from "../../format.js";
import { TOURNAMENT_STATE_NAME, labelOf } from "../../battle-result.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, FormError, Panel, StatusBadge } from "../../ui/primitives.js";
import { ConfirmDestructive, type ConfirmCredentials } from "../admin/ConfirmDestructive.js";
import { SEASON_KIND_NAME, SEASON_STATE_NAME, day, rulesText, type Season, type SeasonList } from "./seasons.js";

export interface AdminSeason extends Season {
  tournaments: number;
  battles: number;
  rankedBots: number;
  convertedAt: string | null;
  closeReason: string | null;
}
type Action = "activate" | "close" | "convert";
export interface SeasonPlan {
  action: Action;
  season: Season;
  allowed: boolean;
  problem: { error: string; message: string } | null;
  blockers: {
    kind: "tournament" | "result" | "annulment" | "championship";
    id: string;
    name: string;
    state: string;
    battles: number;
  }[];
  /** Al pasar a pruebas: lo que sigue sin terminar en ella. No lo impide. */
  unfinished: Pick<SeasonPlan["blockers"][number], "kind" | "id" | "name" | "state">[];
  closes: Season | null;
  tournaments: number;
  battles: number;
  rankedBots: number;
  leavesNoOfficial: boolean;
  confirmPhrase: string;
}

const TITLE: Record<Action, string> = { activate: "Abrir", close: "Cerrar", convert: "Pasar a pruebas" };
const DONE: Record<Action, string> = {
  activate: "abierta",
  close: "cerrada",
  convert: "convertida en temporada de pruebas",
};

/** Qué pasará, en palabras. */
export function planSummary(p: SeasonPlan): string {
  const official = p.season.kind === "official";
  const gap = p.leavesNoOfficial
    ? " El ranking público se queda vacío y no se podrán crear torneos oficiales hasta que abras otra."
    : "";
  if (p.action === "close")
    return `No se puede volver a abrir. Su clasificación queda fija y se sigue consultando.${gap}`;
  if (p.action === "convert")
    return `Sale del ranking oficial y no puede volver a serlo. Sus torneos, su Elo y su clasificación no cambian.${gap}`;
  if (!official) return "Admite torneos de prueba. No aparece en el ranking oficial.";
  return (
    "Pasa a ser la temporada del ranking público: empieza vacía y cada bot parte del rating inicial. " +
    (p.closes
      ? `«${p.closes.name}» se cierra en el mismo momento y no se puede volver a abrir.`
      : "Ahora no hay ninguna abierta.")
  );
}

const blockerHref = (b: { kind: string; id: string }) =>
  b.kind === "championship"
    ? "#/championships"
    : `#/${b.kind === "annulment" ? "battles" : "tournaments"}/${encodeURIComponent(b.id)}`;

function Blockers(props: { plan: SeasonPlan }) {
  if (props.plan.blockers.length === 0) return null;
  return (
    <ul data-testid="season-blockers">
      {props.plan.blockers.map((b) => (
        <li key={`${b.kind}-${b.id}`}>
          <a href={blockerHref(b)}>{b.name}</a>:{" "}
          {b.kind === "championship" ? (
            "campeonato en juego. Ciérralo o cancélalo antes."
          ) : b.kind === "annulment" ? (
            "falta devolver el Elo de una batalla anulada. Espera unos segundos o reinténtalo en su ficha."
          ) : b.kind === "tournament" ? (
            `${labelOf(TOURNAMENT_STATE_NAME, b.state).toLowerCase()}, con ${plural(b.battles, "batalla", "batallas")}. Tiene que terminar, cancelarse o, si no ha jugado, cambiar de temporada.`
          ) : (
            <>
              falta aplicar el resultado de {plural(b.battles, "batalla", "batallas")}. Espera un momento o míralo en{" "}
              <a href="#/queue">Batallas y cola</a>.
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Alta y edición de un borrador. La fecha es sólo una previsión: la temporada se abre a mano. */
function SeasonForm(props: { season?: AdminSeason; onSaved: (text: string) => void; onCancel?: () => void }) {
  const { season } = props;
  const isDraft = !season || season.state === "draft";
  const [name, setName] = useState(season?.name ?? "");
  const [kind, setKind] = useState<Season["kind"]>(season?.kind ?? "official");
  const [start, setStart] = useState(season?.startsAt?.slice(0, 10) ?? "");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const draft = { kind, startsAt: start ? `${start}T00:00:00Z` : null };
    try {
      if (season)
        await api("PATCH", `/admin/seasons/${encodeURIComponent(season.id)}`, {
          version: season.version,
          name,
          ...(isDraft ? draft : {}),
        });
      else await api("POST", "/admin/seasons", { name, ...draft });
      if (!season) setName("");
      props.onSaved(season ? `«${name}» guardada.` : `Borrador «${name}» creado. No cambia nada hasta que lo abras.`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="card" data-testid={season ? "season-edit" : "season-create"}>
      <h3>{season ? `Editar «${season.name}»` : "Nueva temporada"}</h3>
      <p>
        <label>
          Nombre{" "}
          <input
            required
            maxLength={64}
            data-testid="season-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      </p>
      {isDraft && (
        <>
          <p>
            <label>
              Tipo{" "}
              <select
                data-testid="season-kind"
                value={kind}
                onChange={(e) => setKind(e.target.value === "test" ? "test" : "official")}
              >
                <option value="official">Oficial: la del ranking público</option>
                <option value="test">De pruebas: con su propio ranking, aparte</option>
              </select>
            </label>
          </p>
          <p>
            <label>
              Fecha prevista{" "}
              <input type="date" data-testid="season-start" value={start} onChange={(e) => setStart(e.target.value)} />
            </label>{" "}
            <small>Opcional e informativa: la temporada se abre a mano.</small>
          </p>
        </>
      )}
      <FormError error={error} data-testid="season-form-error" />
      <Button type="submit" disabled={busy} data-testid="season-save">
        {season ? "Guardar" : "Crear borrador"}
      </Button>{" "}
      {props.onCancel && (
        <Button type="button" variant="link" onClick={props.onCancel}>
          Cancelar
        </Button>
      )}
    </form>
  );
}

const dates = (s: AdminSeason): string => {
  if (s.state === "draft") return s.startsAt ? `Prevista para el ${day(s.startsAt)}` : "Sin fecha prevista";
  const from = s.startsAt ? `Desde el ${day(s.startsAt)}` : "";
  return s.closedAt ? `${from} hasta el ${day(s.closedAt)}` : from;
};

export function SeasonsPage(props: { me: Me }) {
  const [res, reload] = useResource<SeasonList<AdminSeason>>(
    () => api<SeasonList<AdminSeason>>("GET", "/admin/seasons"),
    [],
  );
  const [plan, setPlan] = useState<SeasonPlan | null>(null);
  const [editing, setEditing] = useState<AdminSeason | null>(null);
  const [reason, setReason] = useState("");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");

  function done(text: string) {
    setPlan(null);
    setEditing(null);
    setNotice(text);
    reload({ silent: true });
  }

  async function openPlan(s: AdminSeason, action: Action) {
    setError(null);
    setNotice("");
    setEditing(null);
    setReason("");
    setNewName(s.name);
    try {
      setPlan(await api<SeasonPlan>("POST", `/admin/seasons/${encodeURIComponent(s.id)}/preview`, { action }));
    } catch (e) {
      setPlan(null);
      setError(e);
    }
  }

  async function onConfirm(c: ConfirmCredentials) {
    if (!plan) return;
    const { action, season } = plan;
    setBusy(true);
    setError(null);
    try {
      await api(
        "POST",
        `/admin/seasons/${encodeURIComponent(season.id)}/${action}`,
        {
          version: season.version,
          confirmPhrase: c.phrase,
          password: c.password,
          ...(c.totp ? { totp: c.totp } : {}),
          ...(action === "activate" ? { closesSeasonId: plan.closes?.id ?? null } : { reason }),
          ...(action === "convert" && newName.trim() !== season.name ? { name: newName } : {}),
        },
        { reauth: true },
      );
      done(`Temporada «${action === "convert" ? newName.trim() : season.name}» ${DONE[action]}.`);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const incomplete =
    plan !== null && ((plan.action !== "activate" && !reason.trim()) || (plan.action === "convert" && !newName.trim()));

  return (
    <Panel data-testid="seasons-panel">
      <h2>Temporadas</h2>
      <p>
        El ranking público enseña la temporada oficial abierta, y sólo puede haber una. Las de pruebas llevan su propia
        cuenta, aparte. Los torneos se agrupan en <a href="#/championships">campeonatos</a>, si hace falta.
      </p>
      {notice && (
        <p role="status" data-testid="seasons-notice">
          {notice}
        </p>
      )}
      {!plan && <FormError error={error} data-testid="seasons-error" />}

      {plan && !plan.allowed && (
        <div className="card" role="alert" data-testid="season-blocked">
          <h3>
            {TITLE[plan.action]} «{plan.season.name}»: ahora no se puede
          </h3>
          <p>{plan.problem?.message}.</p>
          <Blockers plan={plan} />
          <Button onClick={() => setPlan(null)}>Entendido</Button>
        </div>
      )}
      {plan?.allowed && (
        <ConfirmDestructive
          key={`${plan.action}-${plan.season.id}-${plan.season.version}`}
          title={`${TITLE[plan.action]} «${plan.season.name}»`}
          impact={{
            summary: planSummary(plan),
            counts: { Torneos: plan.tournaments, Batallas: plan.battles, "Bots con rating": plan.rankedBots },
          }}
          phrase={plan.confirmPhrase}
          needsTotp={props.me.twoFactorEnabled}
          error={error}
          busy={busy || incomplete}
          onConfirm={onConfirm}
          onCancel={() => {
            setPlan(null);
            setError(null);
          }}
        >
          {plan.unfinished.length > 0 && (
            <div data-testid="season-unfinished">
              <p>Siguen sin terminar. Continuarán en ella, y lo que jueguen ya no contará para el ranking oficial:</p>
              <ul>
                {plan.unfinished.map((u) => (
                  <li key={`${u.kind}-${u.id}`}>
                    <a href={blockerHref(u)}>{u.name}</a>:{" "}
                    {u.kind === "championship"
                      ? `campeonato ${u.state === "draft" ? "en borrador" : "en juego"}`
                      : labelOf(TOURNAMENT_STATE_NAME, u.state).toLowerCase()}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {plan.action === "convert" && (
            <p>
              <label>
                Nombre a partir de ahora{" "}
                <input
                  data-testid="season-new-name"
                  maxLength={64}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </label>
            </p>
          )}
          {plan.action !== "activate" && (
            <p>
              <label>
                Motivo (obligatorio, queda en la auditoría){" "}
                <input
                  data-testid="season-reason"
                  maxLength={256}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
            </p>
          )}
        </ConfirmDestructive>
      )}
      {editing && (
        <SeasonForm
          key={`${editing.id}-${editing.version}`}
          season={editing}
          onSaved={done}
          onCancel={() => setEditing(null)}
        />
      )}

      <ResourceView resource={res} label="las temporadas" onRetry={reload}>
        {(list) => (
          <>
            {list.currentSeasonId === null && (
              <p role="status" data-testid="seasons-no-current">
                No hay ninguna temporada oficial abierta: el ranking público está vacío y no se pueden crear torneos
                oficiales.
              </p>
            )}
            <table className="stack-table" data-testid="seasons-table">
              <thead>
                <tr>
                  <th scope="col">Temporada</th>
                  <th scope="col">Estado</th>
                  <th scope="col">Fechas</th>
                  <th scope="col">Uso</th>
                  <th scope="col">Acciones</th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((s) => (
                  <tr key={s.id} data-testid={`season-row-${s.id}`}>
                    <td>
                      <strong>{s.name}</strong> <small>{s.id}</small>
                      {rulesText(s.rulesSummary) && (
                        <details>
                          <summary>Cómo puntúa</summary>
                          {rulesText(s.rulesSummary)}
                        </details>
                      )}
                      <br />
                      <small>
                        Elo de versiones y equipos:{" "}
                        <a href="#/rating-profiles">{s.ratingProfileId ? "perfil propio" : "reglas de siempre"}</a>
                      </small>
                    </td>
                    <td>
                      <StatusBadge variant={s.state === "active" ? "ok" : "warn"}>
                        {SEASON_STATE_NAME[s.state]}
                      </StatusBadge>{" "}
                      {SEASON_KIND_NAME[s.kind]}
                      {s.convertedAt && <small> (fue oficial hasta el {day(s.convertedAt)})</small>}
                    </td>
                    <td>
                      {dates(s)}
                      {s.closeReason && <small> · {s.closeReason}</small>}
                    </td>
                    <td>
                      {plural(s.tournaments, "torneo", "torneos")}, {plural(s.battles, "batalla", "batallas")}
                    </td>
                    <td>
                      {s.state === "draft" && (
                        <Button data-testid={`season-activate-${s.id}`} onClick={() => void openPlan(s, "activate")}>
                          Abrir…
                        </Button>
                      )}{" "}
                      {s.state === "active" && (
                        <Button data-testid={`season-close-${s.id}`} onClick={() => void openPlan(s, "close")}>
                          Cerrar…
                        </Button>
                      )}{" "}
                      {s.state !== "draft" && s.kind === "official" && (
                        <Button data-testid={`season-convert-${s.id}`} onClick={() => void openPlan(s, "convert")}>
                          Pasar a pruebas…
                        </Button>
                      )}{" "}
                      <Button
                        variant="link"
                        data-testid={`season-edit-${s.id}`}
                        onClick={() => {
                          setPlan(null);
                          setNotice("");
                          setEditing(s);
                        }}
                      >
                        {s.state === "draft" ? "Editar" : "Cambiar el nombre"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </ResourceView>
      <SeasonForm onSaved={done} />
    </Panel>
  );
}
