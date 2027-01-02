/**
 * v1x:A · Campeonatos (#/championships): cualquiera los ve; un administrador los crea, les pone los torneos en orden y los
 * abre, cierra o cancela. Las reglas y la clasificación, en ChampionshipRules.tsx. Qué torneos valen y qué ya no se puede mover lo decide la API.
 */
import { useState, type FormEvent } from "react";
import type { Championship } from "../../../../../packages/competition/contracts.js";
import { api, type Me } from "../../api.js";
import { TOURNAMENT_STATE_NAME, labelOf } from "../../battle-result.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, FormError, Panel, StatusBadge } from "../../ui/primitives.js";
import { ChampionshipStandings, ChooseChampionshipRules } from "./ChampionshipRules.js";
import { loadSeasons, seasonLabel, type Season } from "./seasons.js";

interface Stage {
  tournamentId: string;
  name: string;
  state: string;
  stage: number;
}
export type ChampionshipView = Championship & {
  templateName: string | null;
  tournaments: Stage[];
  annulledAfterClose?: { battleId: string; at: string }[];
};
interface TournamentRow {
  id: string;
  name: string;
  state: string;
  format: string;
  seasonId: string;
  purpose: string;
  championshipId: string | null;
}

const STATE_NAME: Record<Championship["state"], string> = {
  draft: "Borrador",
  active: "En juego",
  closed: "Cerrado",
  cancelled: "Cancelado",
};
const CONFIRM: Record<"active" | "closed" | "cancelled", string> = {
  active: "¿Abrir el campeonato? Pasará a verlo todo el mundo y sus reglas de puntos ya no se podrán cambiar.",
  closed: "¿Cerrar el campeonato? No se podrá volver a abrir ni cambiar.",
  cancelled:
    "¿Cancelar el campeonato? No se podrá volver a abrir. Los torneos que no han jugado quedan sueltos; no se borra ningún resultado.",
};

/** Todos los torneos: la lista llega por páginas. */
async function loadTournaments(): Promise<TournamentRow[]> {
  const all: TournamentRow[] = [];
  let cursor: string | undefined;
  do {
    const q = new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) });
    const page = await api<{ items: TournamentRow[]; nextCursor?: string }>("GET", `/tournaments?${q}`);
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

export function ChampionshipsPage(props: { me: Me | null }) {
  const isAdmin = props.me?.roles.includes("admin") ?? false;
  const [res, reload] = useResource(() => api<{ items: ChampionshipView[] }>("GET", "/championships"), []);
  const [seasonsRes] = useResource(loadSeasons, []);
  const seasons = (seasonsRes.status === "ready" ? seasonsRes.data?.items : null) ?? [];
  const refresh = () => reload({ silent: true });

  return (
    <Panel data-testid="championships-panel">
      <h2>Campeonatos</h2>
      <p>
        Un campeonato reúne, en orden, varios torneos de una misma temporada. Un torneo no necesita estar en ninguno:{" "}
        <a href="#/tournaments">ver todos los torneos</a>.
      </p>
      <ResourceView resource={res} label="los campeonatos" onRetry={reload}>
        {(list) =>
          list.items.length === 0 ? (
            <EmptyState message="Todavía no hay campeonatos." data-testid="championships-empty" />
          ) : (
            <>
              {list.items.map((c) => (
                <ChampionshipCard
                  key={c.id}
                  championship={c}
                  season={seasons.find((s) => s.id === c.seasonId)}
                  isAdmin={isAdmin}
                  onChanged={refresh}
                />
              ))}
            </>
          )
        }
      </ResourceView>
      {isAdmin && <CreateChampionship seasons={seasons.filter((s) => s.state === "active")} onCreated={refresh} />}
    </Panel>
  );
}

function ChampionshipCard(props: {
  championship: ChampionshipView;
  season?: Season;
  isAdmin: boolean;
  onChanged: () => void;
}) {
  const c = props.championship;
  const [editing, setEditing] = useState<"" | "name" | "tournaments">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const open = c.state === "draft" || c.state === "active";

  async function send(method: "POST" | "PUT" | "PATCH", path: string, body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      await api(method, `/championships/${encodeURIComponent(c.id)}${path}`, { version: c.version, ...body });
      setEditing("");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      // También tras un rechazo: suele ser que ha cambiado entre tanto.
      props.onChanged();
    }
  }
  const setState = (state: keyof typeof CONFIRM) => {
    if (window.confirm(CONFIRM[state])) void send("POST", "/state", { state });
  };

  return (
    <div className="card" data-testid={`championship-${c.id}`}>
      <h3>{c.name}</h3>
      <p>
        <StatusBadge variant={c.state === "active" ? "ok" : "warn"}>{STATE_NAME[c.state]}</StatusBadge>{" "}
        {c.participantKind === "team" ? "Por equipos" : "De bots"}
        {props.season && ` · ${seasonLabel(props.season)}`}
      </p>
      {c.tournaments.length === 0 ? (
        <p>Sin torneos todavía.</p>
      ) : (
        <ol>
          {c.tournaments.map((t) => (
            <li key={t.tournamentId}>
              <a href={`#/tournaments/${encodeURIComponent(t.tournamentId)}`}>{t.name}</a> ·{" "}
              {labelOf(TOURNAMENT_STATE_NAME, t.state)}
            </li>
          ))}
        </ol>
      )}
      {props.isAdmin && (c.annulledAfterClose?.length ?? 0) > 0 && (
        <div className="warn" data-testid={`championship-annulled-${c.id}`}>
          <p>
            Después de cerrarlo se ha anulado algún resultado: la clasificación puede no ser la que tenía al cerrarse.
            Sólo lo ve un administrador.
          </p>
          <ul>
            {c.annulledAfterClose!.map((b) => (
              <li key={b.battleId}>
                <a href={`#/battles/${encodeURIComponent(b.battleId)}`}>Batalla anulada</a> el{" "}
                {new Date(b.at).toLocaleString("es-ES")}
              </li>
            ))}
          </ul>
        </div>
      )}
      {c.tournaments.length > 0 && <ChampionshipStandings championship={c} />}
      {props.isAdmin && c.state === "draft" && (
        <ChooseChampionshipRules key={c.version} championship={c} onSaved={props.onChanged} />
      )}
      <FormError error={error} data-testid="championship-error" />
      {props.isAdmin && open && !editing && (
        <p>
          <Button onClick={() => setEditing("tournaments")} data-testid={`championship-edit-${c.id}`}>
            Elegir torneos…
          </Button>{" "}
          <Button onClick={() => setEditing("name")} data-testid={`championship-rename-${c.id}`}>
            Cambiar el nombre
          </Button>{" "}
          {c.state === "draft" ? (
            <Button
              disabled={busy || c.tournaments.length === 0}
              onClick={() => setState("active")}
              data-testid={`championship-open-${c.id}`}
            >
              Abrir
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => setState("closed")} data-testid={`championship-close-${c.id}`}>
              Cerrar
            </Button>
          )}{" "}
          <Button
            variant="link"
            disabled={busy}
            onClick={() => setState("cancelled")}
            data-testid={`championship-cancel-${c.id}`}
          >
            Cancelar el campeonato
          </Button>
        </p>
      )}
      {props.isAdmin && open && editing === "name" && (
        <form
          key={`name-${c.version}`}
          onSubmit={(e) => {
            e.preventDefault();
            void send("PATCH", "", { name: String(new FormData(e.currentTarget).get("name")) });
          }}
        >
          <label>
            Nombre{" "}
            <input name="name" required maxLength={64} defaultValue={c.name} data-testid="championship-new-name" />
          </label>{" "}
          <Button type="submit" disabled={busy} data-testid="championship-rename-save">
            Guardar el nombre
          </Button>{" "}
          <Button variant="link" onClick={() => setEditing("")}>
            Descartar
          </Button>
        </form>
      )}
      {props.isAdmin && open && editing === "tournaments" && (
        <StagePicker
          key={c.version}
          championship={c}
          busy={busy}
          onSave={(tournamentIds) => void send("PUT", "/tournaments", { tournamentIds })}
          onCancel={() => setEditing("")}
        />
      )}
    </div>
  );
}

function StagePicker(props: {
  championship: ChampionshipView;
  busy: boolean;
  onSave: (ids: string[]) => void;
  onCancel: () => void;
}) {
  const c = props.championship;
  const [res, reload] = useResource(loadTournaments, []);
  const [picked, setPicked] = useState(c.tournaments.map((t) => ({ id: t.tournamentId, name: t.name })));
  const move = (i: number, by: number) => {
    const next = [...picked];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    setPicked(next);
  };
  return (
    <ResourceView resource={res} label="los torneos" onRetry={reload}>
      {(all) => {
        const options = all.filter(
          (t) =>
            !picked.some((p) => p.id === t.id) &&
            (t.championshipId === null || t.championshipId === c.id) &&
            t.seasonId === c.seasonId &&
            t.purpose === "official" &&
            (t.format === "teams") === (c.participantKind === "team") &&
            t.state !== "cancelled",
        );
        return (
          <div data-testid="stage-picker">
            <ol>
              {picked.map((t, i) => (
                <li key={t.id} data-testid="stage-row">
                  {t.name}{" "}
                  <Button disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Subir ${t.name}`}>
                    ↑
                  </Button>{" "}
                  <Button disabled={i === picked.length - 1} onClick={() => move(i, 1)} aria-label={`Bajar ${t.name}`}>
                    ↓
                  </Button>{" "}
                  <Button
                    variant="link"
                    onClick={() => setPicked(picked.filter((p) => p.id !== t.id))}
                    aria-label={`Quitar ${t.name}`}
                  >
                    Quitar
                  </Button>
                </li>
              ))}
            </ol>
            <p>
              <label>
                Añadir{" "}
                <select
                  data-testid="stage-add"
                  value=""
                  onChange={(e) => {
                    const t = options.find((o) => o.id === e.target.value);
                    if (t) setPicked([...picked, { id: t.id, name: t.name }]);
                  }}
                >
                  <option value="">{options.length > 0 ? "Elige un torneo" : "No queda ninguno que encaje"}</option>
                  {options.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} · {labelOf(TOURNAMENT_STATE_NAME, t.state)}
                    </option>
                  ))}
                </select>
              </label>{" "}
              <small>
                Torneos oficiales de la misma temporada. Uno que ya ha jugado no se puede añadir, quitar ni mover.
              </small>
            </p>
            <Button
              disabled={props.busy}
              onClick={() => props.onSave(picked.map((t) => t.id))}
              data-testid="stage-save"
            >
              Guardar
            </Button>{" "}
            <Button variant="link" onClick={props.onCancel}>
              Descartar
            </Button>
          </div>
        );
      }}
    </ResourceView>
  );
}

function CreateChampionship(props: { seasons: Season[]; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Championship["participantKind"]>("bot");
  const [seasonId, setSeasonId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const season = seasonId || props.seasons.find((s) => s.kind === "official")?.id || props.seasons[0]?.id;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/championships", { name, participantKind: kind, ...(season ? { seasonId: season } : {}) });
      setName("");
      props.onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="card" onSubmit={(e) => void onSubmit(e)} data-testid="championship-create">
      <h3>Nuevo campeonato</h3>
      <p>
        <label>
          Nombre{" "}
          <input
            required
            maxLength={64}
            value={name}
            onChange={(e) => setName(e.target.value)}
            data-testid="championship-name"
          />
        </label>
      </p>
      <p>
        <label>
          Compiten{" "}
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value === "team" ? "team" : "bot")}
            data-testid="championship-kind"
          >
            <option value="bot">Bots</option>
            <option value="team">Equipos</option>
          </select>
        </label>{" "}
        {props.seasons.length > 0 && (
          <label>
            Temporada{" "}
            <select value={season} onChange={(e) => setSeasonId(e.target.value)} data-testid="championship-season">
              {props.seasons.map((s) => (
                <option key={s.id} value={s.id}>
                  {seasonLabel(s)}
                </option>
              ))}
            </select>
          </label>
        )}
      </p>
      <FormError error={error} data-testid="championship-create-error" />
      <Button type="submit" disabled={busy} data-testid="championship-save">
        Crear borrador
      </Button>
    </form>
  );
}
