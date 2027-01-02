/** Mapas y salida de un torneo: cómo se eligen, qué prepara cada participante y qué ha salido. */
import { useId, useState } from "react";
import type { Formation } from "../../../../../packages/competition/contracts.js";
import {
  GENERATED_LIMITS,
  mapPolicyProblems,
  secretWarning,
  type MapPolicy,
  type MapPolicyConfig,
  type MapPreferences,
  type SidePolicy,
} from "../../../../../packages/competition/map-policy.js";
import { api, type Me } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { EmptyState, FormError, Panel } from "../../ui/primitives.js";

interface PolicyView {
  config: MapPolicyConfig | null;
  version: number;
  pool: string[];
  games: number;
  commitment?: string;
  nonce?: string;
  editable: boolean;
}
interface Chosen {
  formationId: string;
  name: string;
  version: number;
}
interface Setup {
  participantId: string;
  name: string;
  bots: { slot: number; botId: string; name: string; radiusM: number | null }[];
  preferences: MapPreferences;
  formation: Chosen | null;
  formationByMap: Record<string, Chosen>;
  mapWarnings: { mapId: string; side: string; message: string }[] | null;
  editable: boolean;
  captainOnly: boolean;
  version: number;
}
interface Decision {
  battleId: string;
  round: number;
  gameIndex: number;
  homeTeam: "A" | "B";
  map: { mapId: string; mapVersion: number; name: string } | null;
  trace: { step: string; by: "home" | "away" | "system"; mapId?: string }[] | null;
}

const POLICY: Record<MapPolicy, string> = {
  fixed: "Siempre el mismo mapa",
  draw: "Sorteo en cada enfrentamiento",
  rotation: "Rotación: no se repite hasta jugarlos todos",
  per_round: "Un mapa por jornada",
  home_choice: "Lo elige el local",
  veto: "Vetos y elecciones por turnos",
  generated: "Mapa generado para cada juego",
};
const SIDES: Record<SidePolicy, string> = {
  fixed: "El local, siempre en el bando A",
  draw: "A sorteo",
  swap: "Se cambian en cada juego",
  home_away: "Ida y vuelta",
  opponent_of_map_choice: "Elige el rival de quien eligió el mapa",
};
const SIDE: Record<string, string> = { red: "el bando A", blue: "el bando B" };
const WHO = { home: "el local", away: "el visitante", system: "el sistema" } as const;

/** Un paso de la traza, en palabras. */
export function stepText(s: NonNullable<Decision["trace"]>[number]): string {
  const map = s.mapId ?? "";
  const [name, side] = s.step.split(":");
  const color = SIDE[side] ?? side;
  switch (name) {
    case "first_turn":
      return `Empieza a elegir ${WHO[s.by]}, por sorteo`;
    case "veto":
      return `${map}: lo quita ${WHO[s.by]}`;
    case "veto_by_draw":
      return `${map}: lo quita ${WHO[s.by]}, a sorteo porque no dejó vetos`;
    case "pick":
      return `${map}: lo elige ${WHO[s.by]}`;
    case "pick_by_draw":
      return `${map}: le toca a ${WHO[s.by]}, a sorteo porque no dejó favoritos`;
    case "decider":
      return `${map}: es el que queda`;
    case "draw":
      return `${map}: sale en el sorteo`;
    case "rotation":
      return `${map}: toca en la rotación`;
    case "round":
      return `${map}: es el de la jornada`;
    case "generated":
      return "Mapa generado";
    case "side_choice":
      return `Bando: ${WHO[s.by]} elige, y el local juega en ${color}`;
    default:
      return `Bando: el local juega en ${color}`;
  }
}

export function TournamentMapsPage(props: { id: string; me: Me | null }) {
  const base = `/tournaments/${encodeURIComponent(props.id)}`;
  const [policy, reloadPolicy] = useResource(() => api<PolicyView>("GET", `${base}/map-policy`), [base]);
  const [setups, reloadSetups] = useResource(
    async () => (props.me ? (await api<{ items: Setup[] }>("GET", `${base}/setups`)).items : []),
    [base, props.me?.id],
  );
  const [formations, reloadFormations] = useResource(
    async () => (props.me ? (await api<{ items: Formation[] }>("GET", "/formations")).items : []),
    [props.me?.id],
  );
  const [decisions, reloadDecisions] = useResource(
    () => api<{ items: Decision[] }>("GET", `${base}/map-decisions`),
    [base],
  );

  return (
    <div data-testid="tournament-maps">
      <p>
        <a href={`#${base}`}>← Volver al torneo</a>
      </p>
      <h2>Mapas y salida</h2>
      <ResourceView resource={policy} label="la política de mapas" onRetry={reloadPolicy}>
        {(p) => (
          <>
            <Panel>
              <h3>Cómo se eligen el mapa y el bando</h3>
              {p.editable ? (
                <PolicyEditor
                  key={p.version}
                  base={base}
                  view={p}
                  onSaved={() => {
                    reloadPolicy();
                    reloadSetups();
                  }}
                />
              ) : (
                <PolicySummary view={p} />
              )}
            </Panel>
            {props.me && (
              <ResourceView resource={setups} label="tu preparación" onRetry={reloadSetups}>
                {(list) => (
                  <ResourceView resource={formations} label="tus formaciones" onRetry={reloadFormations}>
                    {(fs) => (
                      <>
                        {list.map((s) => (
                          <SetupEditor
                            key={`${s.participantId}@${s.version}@${p.version}`}
                            base={base}
                            setup={s}
                            policy={p}
                            formations={fs}
                            onSaved={reloadSetups}
                          />
                        ))}
                      </>
                    )}
                  </ResourceView>
                )}
              </ResourceView>
            )}
          </>
        )}
      </ResourceView>
      <Panel>
        <h3>Qué ha salido</h3>
        <ResourceView resource={decisions} label="los mapas" onRetry={reloadDecisions}>
          {(d) => (
            <Decisions items={d.items} secret={policy.status === "ready" && policy.data.config?.secret === true} />
          )}
        </ResourceView>
      </Panel>
    </div>
  );
}

function PolicySummary({ view }: { view: PolicyView }) {
  const c = view.config;
  return (
    <div data-testid="map-policy">
      {!c ? (
        <p>Sorteo entre los mapas del torneo, y los bandos se cambian en cada juego.</p>
      ) : (
        <>
          <p>
            <strong>Mapa:</strong> {POLICY[c.policy]}
            {c.fixedMapId && ` (${c.fixedMapId})`}
            {c.byRound && ` (${c.byRound.join(", ")})`}
            {c.chooser === "alternate" && ", por turnos"}
          </p>
          <p>
            <strong>Bando:</strong> {SIDES[c.sidePolicy]}
          </p>
          {c.secret && (
            <p>Mapa secreto: se publica al empezar cada batalla. {secretWarning(c.policy, view.pool.length)}</p>
          )}
        </>
      )}
      <p>Mapas del torneo: {view.pool.join(", ")}</p>
      {view.commitment && (
        <details>
          <summary>Comprobar los sorteos</summary>
          <p>
            Huella de la semilla: <code style={{ overflowWrap: "anywhere" }}>{view.commitment}</code>
          </p>
          <p>
            {view.nonce ? (
              <>
                Semilla: <code style={{ overflowWrap: "anywhere" }}>{view.nonce}</code>
              </>
            ) : (
              "La semilla se publica al terminar el torneo."
            )}
          </p>
        </details>
      )}
    </div>
  );
}

const START: MapPolicyConfig = { schema: 1, policy: "draw", sidePolicy: "swap", secret: false };
const START_GENERATED = { widthM: 120, heightM: 80, wallDensity: 0.5 };

function PolicyEditor(props: { base: string; view: PolicyView; onSaved(): void }) {
  const { view } = props;
  const [own, setOwn] = useState(view.config !== null);
  const [c, setC] = useState<MapPolicyConfig>(view.config ?? START);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const uid = useId();
  const problems = own ? mapPolicyProblems(c, view) : [];

  /** Sólo los campos de la política elegida: los de otra no se mandan. */
  function choose(policy: MapPolicy) {
    const next: MapPolicyConfig = { schema: 1, policy, sidePolicy: c.sidePolicy, secret: c.secret };
    if (policy === "fixed") next.fixedMapId = view.pool[0];
    if (policy === "per_round") next.byRound = [...view.pool];
    if (policy === "home_choice") next.chooser = "home";
    if (policy === "generated") next.generated = START_GENERATED;
    setC(next);
  }
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api("PUT", `${props.base}/map-policy`, { version: view.version, config: own ? c : null });
      props.onSaved();
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }
  const mapOptions = view.pool.map((m) => (
    <option key={m} value={m}>
      {m}
    </option>
  ));

  return (
    <form
      data-testid="map-policy-editor"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label>
        <input type="checkbox" checked={own} onChange={(e) => setOwn(e.target.checked)} /> Elegir cómo se reparten mapas
        y bandos
      </label>
      {!own ? (
        <p>Sin marcar: sorteo entre los mapas del torneo, y los bandos se cambian en cada juego.</p>
      ) : (
        <>
          <p>
            <label htmlFor={`${uid}p`}>Mapa</label>{" "}
            <select id={`${uid}p`} value={c.policy} onChange={(e) => choose(e.target.value as MapPolicy)}>
              {Object.entries(POLICY).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </p>
          {c.policy === "fixed" && (
            <p>
              <label htmlFor={`${uid}f`}>Cuál</label>{" "}
              <select id={`${uid}f`} value={c.fixedMapId} onChange={(e) => setC({ ...c, fixedMapId: e.target.value })}>
                {mapOptions}
              </select>
            </p>
          )}
          {c.policy === "per_round" && (
            <fieldset>
              <legend>Mapa de cada jornada (al acabar la lista se vuelve a empezar)</legend>
              {c.byRound!.map((m, i) => (
                <p key={i}>
                  <label htmlFor={`${uid}r${i}`}>Jornada {i + 1}</label>{" "}
                  <select
                    id={`${uid}r${i}`}
                    value={m}
                    onChange={(e) => setC({ ...c, byRound: c.byRound!.map((x, j) => (j === i ? e.target.value : x)) })}
                  >
                    {mapOptions}
                  </select>
                </p>
              ))}
              <button
                type="button"
                disabled={c.byRound!.length >= 64}
                onClick={() => setC({ ...c, byRound: [...c.byRound!, view.pool[0]] })}
              >
                Añadir jornada
              </button>{" "}
              <button
                type="button"
                disabled={c.byRound!.length <= 1}
                onClick={() => setC({ ...c, byRound: c.byRound!.slice(0, -1) })}
              >
                Quitar la última
              </button>
            </fieldset>
          )}
          {c.policy === "home_choice" && (
            <label>
              <input
                type="checkbox"
                checked={c.chooser === "alternate"}
                onChange={(e) => setC({ ...c, chooser: e.target.checked ? "alternate" : "home" })}
              />{" "}
              En los juegos pares elige el visitante
            </label>
          )}
          {c.policy === "generated" &&
            (
              [
                ["widthM", "Ancho (m)", 1],
                ["heightM", "Alto (m)", 1],
                ["wallDensity", "Cantidad de muros (0 a 1)", 0.1],
              ] as const
            ).map(([k, label, step]) => (
              <p key={k}>
                <label htmlFor={uid + k}>{label}</label>{" "}
                <input
                  id={uid + k}
                  type="number"
                  step={step}
                  min={GENERATED_LIMITS[k][0]}
                  max={GENERATED_LIMITS[k][1]}
                  value={c.generated![k]}
                  onChange={(e) => setC({ ...c, generated: { ...c.generated!, [k]: Number(e.target.value) } })}
                />
              </p>
            ))}
          <p>
            <label htmlFor={`${uid}s`}>Bando</label>{" "}
            <select
              id={`${uid}s`}
              value={c.sidePolicy}
              onChange={(e) => setC({ ...c, sidePolicy: e.target.value as SidePolicy })}
            >
              {Object.entries(SIDES).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </p>
          <label>
            <input type="checkbox" checked={c.secret} onChange={(e) => setC({ ...c, secret: e.target.checked })} /> Mapa
            secreto hasta que empiece cada batalla
          </label>
          {c.secret && secretWarning(c.policy, view.pool.length) && (
            <p className="warn" data-testid="secret-warning">
              {secretWarning(c.policy, view.pool.length)}{" "}
              {view.pool.length === 1
                ? "Para que lo sea de verdad, elige mapa generado."
                : "Si no quieres que pase, elige otra forma: sorteo, vetos o mapa generado."}
            </p>
          )}
          {problems.length > 0 && (
            <ul className="warn" data-testid="map-policy-problems">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
        </>
      )}
      <FormError error={error} />
      <p>
        <button type="submit" disabled={busy || problems.length > 0}>
          Guardar mapas y bandos
        </button>{" "}
        Se puede cambiar hasta que cierres las inscripciones.
      </p>
    </form>
  );
}

function SetupEditor(props: {
  base: string;
  setup: Setup;
  policy: PolicyView;
  formations: Formation[];
  onSaved(): void;
}) {
  const { setup: s, policy } = props;
  const [prefs, setPrefs] = useState(s.preferences);
  const [generic, setGeneric] = useState(s.formation?.formationId ?? "");
  const [byMap, setByMap] = useState<Record<string, string>>(
    Object.fromEntries(Object.entries(s.formationByMap).map(([m, c]) => [m, c.formationId])),
  );
  const [bots, setBots] = useState(s.bots);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const uid = useId();
  const config = policy.config;
  const chooses = config?.policy === "home_choice" || config?.policy === "veto";
  const mapsKnown = !config?.secret && config?.policy !== "generated";

  const mark = (m: string) => (prefs.favourites.includes(m) ? "fav" : prefs.vetoes.includes(m) ? "veto" : "");
  function setMark(m: string, v: string) {
    const favourites = prefs.favourites.filter((x) => x !== m);
    const vetoes = prefs.vetoes.filter((x) => x !== m);
    if (v === "fav") favourites.push(m);
    if (v === "veto") vetoes.push(m);
    setPrefs({ ...prefs, favourites, vetoes });
  }
  const up = <T,>(list: T[], i: number): T[] => [...list.slice(0, i - 1), list[i], list[i - 1], ...list.slice(i + 1)];

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api("PUT", `${props.base}/setups/${encodeURIComponent(s.participantId)}`, {
        version: s.version,
        preferences: prefs,
        formationId: generic || null,
        formationByMap: mapsKnown ? Object.fromEntries(Object.entries(byMap).filter(([, id]) => id)) : {},
        ...(bots.length > 1 ? { botOrder: bots.map((b) => b.botId) } : {}),
      });
      props.onSaved();
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }

  /** Las que valen ahí, más la ya elegida aunque después se borrara. */
  function picker(mapId: string | null, value: string, set: (id: string) => void, kept?: Chosen | null) {
    const ok = props.formations.filter(
      (f) => (f.map === null || f.map.mapId === mapId) && f.slots.length >= s.bots.length,
    );
    const id = `${uid}${mapId ?? "-"}`;
    return (
      <p key={id}>
        <label htmlFor={id}>{mapId === null ? "Formación para cualquier mapa" : `Sólo en ${mapId}`}</label>{" "}
        <select id={id} value={value} disabled={!s.editable} onChange={(e) => set(e.target.value)}>
          <option value="">{mapId === null ? "Salida normal del mapa" : "La de cualquier mapa"}</option>
          {kept && !ok.some((f) => f.id === kept.formationId) && (
            <option value={kept.formationId}>{kept.name} (copia guardada)</option>
          )}
          {ok.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      </p>
    );
  }

  return (
    <Panel data-testid={`setup-${s.participantId}`}>
      <h3>Preparar {s.name}</h3>
      {!s.editable && (
        <p>
          {s.captainOnly
            ? "Esto lo prepara el capitán del equipo. Aquí ves lo que hay guardado."
            : "Las inscripciones están cerradas: esto es lo que se usa."}
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {chooses && (
          <fieldset disabled={!s.editable}>
            <legend>Mapas: qué prefieres y qué quitarías</legend>
            <p>Nadie elige en directo: cuando te toque, se usa esta lista.</p>
            {policy.pool.map((m) => (
              <p key={m}>
                <label htmlFor={`${uid}m${m}`}>{m}</label>{" "}
                <select id={`${uid}m${m}`} value={mark(m)} onChange={(e) => setMark(m, e.target.value)}>
                  <option value="">Me da igual</option>
                  <option value="fav">Favorito</option>
                  <option value="veto">Lo quitaría</option>
                </select>
              </p>
            ))}
            {(["favourites", "vetoes"] as const).map(
              (k) =>
                prefs[k].length > 1 && (
                  <div key={k}>
                    <p>
                      {k === "favourites" ? "Favoritos, el primero es el que más:" : "Para quitar, el primero antes:"}
                    </p>
                    <ol>
                      {prefs[k].map((m, i) => (
                        <li key={m}>
                          {m}{" "}
                          {i > 0 && (
                            <button
                              type="button"
                              aria-label={`Subir ${m}`}
                              onClick={() => setPrefs({ ...prefs, [k]: up(prefs[k], i) })}
                            >
                              Subir
                            </button>
                          )}
                        </li>
                      ))}
                    </ol>
                  </div>
                ),
            )}
            {config?.sidePolicy === "opponent_of_map_choice" && (
              <p>
                <label htmlFor={`${uid}side`}>Bando, si te toca elegirlo</label>{" "}
                <select
                  id={`${uid}side`}
                  value={prefs.side ?? ""}
                  onChange={(e) => setPrefs({ ...prefs, side: (e.target.value || null) as MapPreferences["side"] })}
                >
                  <option value="">Me da igual</option>
                  <option value="red">Bando A</option>
                  <option value="blue">Bando B</option>
                </select>
              </p>
            )}
          </fieldset>
        )}
        <fieldset>
          <legend>Salida</legend>
          {bots.length > 1 && (
            <>
              <p>Puestos, en este orden:</p>
              <ol data-testid="bot-order">
                {bots.map((b, i) => (
                  <li key={b.botId}>
                    {b.name}{" "}
                    {i > 0 && s.editable && (
                      <button type="button" aria-label={`Subir ${b.name}`} onClick={() => setBots(up(bots, i))}>
                        Subir
                      </button>
                    )}
                  </li>
                ))}
              </ol>
            </>
          )}
          {picker(null, generic, setGeneric, s.formation)}
          {mapsKnown &&
            policy.pool.map((m) =>
              picker(m, byMap[m] ?? "", (id) => setByMap({ ...byMap, [m]: id }), s.formationByMap[m]),
            )}
          {config?.secret && (
            <p>Con mapa secreto sólo se comprueba la formación. Si algo no cabe, el servidor lo ajusta al salir.</p>
          )}
          <p>
            <a href="#/formations">Crear o cambiar formaciones</a>. Aquí se guarda una copia: si luego cambias la
            formación, vuelve a guardar.
          </p>
        </fieldset>
        {s.mapWarnings && s.mapWarnings.length > 0 && (
          <div data-testid="setup-warnings">
            <p>Con lo guardado, el servidor ajustará esto al salir:</p>
            <ul>
              {s.mapWarnings.map((w, i) => (
                <li key={i}>
                  {w.mapId}, salida {SIDE[w.side] ?? w.side}: {w.message}
                </li>
              ))}
            </ul>
          </div>
        )}
        <FormError error={error} />
        {s.editable && (
          <button type="submit" disabled={busy}>
            Guardar preparación
          </button>
        )}
        {s.version > 0 && <span> Guardado.</span>}
      </form>
    </Panel>
  );
}

function Decisions({ items, secret }: { items: Decision[]; secret: boolean }) {
  if (items.length === 0)
    return (
      <EmptyState
        message={
          secret
            ? "Aquí saldrán el mapa y el bando de cada juego cuando empiece su batalla."
            : "Aquí saldrá el mapa y el bando de cada juego cuando haya calendario. Un torneo sin política propia enseña el mapa en cada batalla."
        }
      />
    );
  return (
    <ul data-testid="map-decisions">
      {items.map((d) => (
        <li key={d.battleId}>
          <a href={`#/battles/${d.battleId}`}>
            Ronda {d.round}, juego {d.gameIndex}
          </a>
          : {d.map ? d.map.name : d.trace ? "no llegó a jugarse" : "mapa secreto"} · local en el bando {d.homeTeam}
          {d.trace && (
            <details>
              <summary>Cómo se decidió</summary>
              <ol>
                {d.trace.map((s, i) => (
                  <li key={i}>{stepText(s)}</li>
                ))}
              </ol>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}
