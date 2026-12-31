/**
 * T7.4 + FC-C (TD-011) · Gestión COMPLETA de equipos desde la web:
 * crear, renombrar, borrar; invitar (TD-041: entra quien acepta), quitar miembros, abandonar y
 * nombrar capitán; el administrador, también en los equipos ajenos;
 * asignar un bot propio al equipo y quitarlo. Todo persiste en la API; la
 * autorización la hace el servidor (capitán / dueño del bot): la UI solo oculta.
 *
 * Errores: nunca se tragan (antes `refresh().catch(() => {})`). Un fallo de carga se
 * anuncia con role="alert" y botón de reintento; un fallo de acción, también.
 *
 * #255 · B5-B7 · «Hacer públicos los bots que administras» (`TeamBulkPublic`): la
 * previsualización y el cambio salen del MISMO endpoint del servidor
 * (POST /teams/{id}/actions/publish-bots, `dryRun`), que es quien decide qué bots
 * puede cambiar cada uno (sólo su dueño). La web no repite esa regla: pinta lo que
 * el servidor responde, también los no autorizados y los parciales.
 */
import { useEffect, useRef, useState } from "react";
import { api, type Me } from "../api.js";
import { Panel, Button, ErrorState, FormError } from "../ui/primitives.js";
import { TeamBulkPublic } from "./TeamBulkPublic.js";
import { ReceivedInvitations, TeamInvitePanel } from "./TeamInvitations.js";

interface TeamMember {
  userId: string;
  displayName: string;
  role: "captain" | "member";
}
interface TeamBot {
  id: string;
  name: string;
  mine?: boolean;
}
export interface Team {
  id: string;
  name: string;
  memberCount: number;
  botCount: number;
  isCaptain?: boolean;
  isMember?: boolean;
  members?: TeamMember[];
  bots?: TeamBot[];
}
interface MyBot {
  id: string;
  name: string;
  teamId?: string | null;
}

/** Todos los equipos, página a página: el propio puede no estar entre los 100 primeros. */
async function fetchTeams(): Promise<Team[]> {
  const all: Team[] = [];
  let cursor: string | undefined;
  do {
    const path = `/teams?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await api<{ items: Team[]; nextCursor?: string }>("GET", path);
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

/** Lo mismo que hace la API al salir, sea por decisión propia o porque lo quitan. */
const LEAVE_EFFECTS =
  "Sus bots dejan el equipo. Si alguno está inscrito con el equipo en un torneo abierto, se retira la inscripción del " +
  "equipo entero. En los torneos ya cerrados no cambia nada.";

const CAPTAIN_EFFECTS = "Se cancelan las invitaciones pendientes que creó el capitán actual.";

export function TeamsPage(props: { me: Me }) {
  const [teams, setTeams] = useState<Team[] | null>(null);
  const [myBots, setMyBots] = useState<MyBot[]>([]);
  // REVIEW (R4.8) · se guarda el FALLO ORIGINAL (no su texto) para que los
  // componentes comunes de D distingan 403/404/5xx/timeout/red.
  const [loadError, setLoadError] = useState<unknown>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [rename, setRename] = useState<Record<string, string>>({});
  const [botPick, setBotPick] = useState<Record<string, string>>({});
  // EQ4 · maestro-detalle: equipo seleccionado (id) o el que se acaba de crear (nombre).
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectName, setSelectName] = useState<string | null>(null);
  // Nº de clics del usuario sobre la lista: un efecto aplazado NO puede pisar una elección posterior.
  const picks = useRef(0);
  const detail = useRef<HTMLElement | null>(null);
  const isAdmin = props.me.roles?.includes("admin") === true;

  async function refresh() {
    setLoadError(null);
    try {
      const [all, bots] = await Promise.all([
        fetchTeams(),
        api<{ items: MyBot[] }>("GET", `/bots?limit=100&ownerId=${encodeURIComponent(props.me.id)}`),
      ]);
      setTeams(all);
      setMyBots(bots.items ?? []);
    } catch (e) {
      setTeams(null);
      setLoadError(e ?? new Error("error desconocido"));
    }
  }
  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function act(label: string, fn: () => Promise<unknown>) {
    setError(null);
    setNotice("");
    try {
      await fn();
      setNotice(label);
      await refresh();
    } catch (e) {
      setError(e ?? new Error("error desconocido"));
    }
  }

  const mine = (teams ?? []).filter((t) => t.isMember);
  const others = (teams ?? []).filter((t) => !t.isMember);
  // El recién creado se elige por NOMBRE en cuanto llega en la recarga; hasta
  // entonces no se toca la selección (si no, el efecto la pisaría antes de tiempo).
  const named = selectName ? mine.find((t) => t.name === selectName) : undefined;
  // Un administrador puede elegir también un equipo ajeno («Gestionar»); por defecto, el primero de los suyos.
  const selectable = isAdmin ? (teams ?? []) : mine;
  const current = named ?? selectable.find((t) => t.id === selectedId) ?? mine[0];
  function pick(id: string) {
    picks.current += 1;
    setSelectName(null);
    setSelectedId(id);
  }
  const picksAtRender = picks.current;
  useEffect(() => {
    if (named) {
      // Si el usuario eligió otro equipo tras esta renderización, su clic manda (y ya limpió selectName).
      if (picks.current === picksAtRender) {
        setSelectedId(named.id);
        setSelectName(null);
      }
    } else if (!selectName && current && current.id !== selectedId) {
      // Forma funcional: este efecto puede ejecutarse DESPUÉS de que el usuario haya pulsado
      // otro equipo (efectos pasivos aplazados). Con `setSelectedId(current.id)` pisaba esa
      // elección con el valor de la renderización anterior; así sólo corrige una selección
      // inexistente (null o un equipo que ya no está).
      const fallback = current.id;
      setSelectedId((prev) => (prev !== null && selectable.some((t) => t.id === prev) ? prev : fallback));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [named, current, selectedId, selectName]);

  return (
    <Panel>
      <h2>Equipos</h2>
      {/* UX-C · C1: qué es un equipo y qué NO es (antes no se explicaba en ninguna parte). */}
      <p data-testid="teams-concepts">
        Un <strong>equipo</strong> agrupa personas y <strong>bots</strong>: un bot del equipo con visibilidad «equipo»
        lo pueden usar en batallas todos sus miembros, aunque no sea suyo. Cada bot pertenece como mucho a un equipo.
        Una batalla no enfrenta equipos: enfrenta <strong>versiones publicadas de bots</strong>, cada una en un{" "}
        <strong>bando</strong> (rojo o azul) que es sólo el lado del campo. Dos bots del mismo equipo pueden enfrentarse
        entre sí.
      </p>
      <input
        aria-label="nuevo-equipo"
        placeholder="nombre del equipo"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />{" "}
      <Button
        onClick={() =>
          act(`Equipo «${name}» creado.`, async () => {
            await api("POST", "/teams", { name });
            setSelectName(name.trim());
            setName("");
          })
        }
      >
        Crear equipo
      </Button>
      <FormError error={error} data-testid="teams-error" />
      {notice && (
        <p className="ok" role="status" data-testid="teams-notice">
          {notice}
        </p>
      )}
      {loadError !== null && (
        <div data-testid="teams-load-error">
          <ErrorState label="los equipos" error={loadError} onRetry={() => void refresh()} />
        </div>
      )}
      {/* Primero se recarga: elegir un equipo que aún no está en la lista no serviría. */}
      <ReceivedInvitations onAccepted={(teamId) => void refresh().then(() => pick(teamId))} />
      {teams === null && loadError === null && <p>Cargando equipos…</p>}
      {teams !== null && mine.length === 0 && (
        <p data-testid="teams-empty">
          Todavía no perteneces a ningún equipo. Crea uno con el campo de arriba: serás su capitán.
        </p>
      )}
      {current && (
        <div className="master-detail" data-testid="teams-master-detail">
          {mine.length > 0 && (
            <div className="card master-list">
              <h3 id="teams-mine-title">Tus equipos ({mine.length})</h3>
              <ul aria-labelledby="teams-mine-title" data-testid="teams-list">
                {mine.map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      className="link master-item"
                      aria-current={current?.id === t.id ? "true" : undefined}
                      data-testid={`team-item-${t.name}`}
                      onClick={() => pick(t.id)}
                    >
                      {t.name}
                    </button>
                    <small>
                      {" "}
                      {t.isCaptain ? "capitán" : "miembro"} · {t.memberCount} pers. · {t.botCount} bots
                    </small>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {[current].map((t) => {
            const canManage = t.isCaptain || isAdmin;
            return (
              <section
                key={t.id}
                ref={detail}
                tabIndex={-1}
                className="card"
                data-testid={`team-${t.name}`}
                aria-label={`equipo ${t.name}`}
              >
                <h3>
                  Equipo «{t.name}»{" "}
                  <small>
                    {t.isCaptain
                      ? "· eres capitán"
                      : t.isMember
                        ? "· eres miembro"
                        : "· lo gestionas como administrador"}
                  </small>
                </h3>
                {canManage && (
                  <p>
                    <input
                      aria-label={`renombrar-${t.name}`}
                      placeholder="nuevo nombre"
                      value={rename[t.id] ?? ""}
                      onChange={(e) => setRename((s) => ({ ...s, [t.id]: e.target.value }))}
                    />{" "}
                    <Button
                      onClick={() =>
                        act("Equipo renombrado.", () => api("PATCH", `/teams/${t.id}`, { name: rename[t.id] ?? "" }))
                      }
                    >
                      Renombrar
                    </Button>{" "}
                    <Button
                      onClick={() => {
                        if (!window.confirm(`¿Borrar el equipo «${t.name}»? Sus bots no se borran.`)) return;
                        void act(`Equipo «${t.name}» borrado.`, () => api("DELETE", `/teams/${t.id}`));
                      }}
                    >
                      Borrar equipo
                    </Button>
                  </p>
                )}

                <h4>Miembros ({t.memberCount})</h4>
                <ul>
                  {(t.members ?? []).map((m) => (
                    <li key={m.userId}>
                      {m.displayName} <small>({m.role === "captain" ? "capitán" : "miembro"})</small>
                      {canManage && m.role !== "captain" && (
                        <>
                          {" "}
                          <Button
                            aria-label={`hacer-capitán-${m.displayName}`}
                            onClick={() => {
                              if (!window.confirm(`¿Nombrar capitán a ${m.displayName}? ${CAPTAIN_EFFECTS}`)) return;
                              void act(`${m.displayName} es ahora capitán de «${t.name}».`, () =>
                                api("PUT", `/teams/${t.id}/captain`, { userId: m.userId }),
                              );
                            }}
                          >
                            Hacer capitán
                          </Button>{" "}
                          <Button
                            aria-label={`quitar-miembro-${m.displayName}`}
                            onClick={() => {
                              if (!window.confirm(`¿Quitar a ${m.displayName} de «${t.name}»? ${LEAVE_EFFECTS}`))
                                return;
                              void act(`${m.displayName} ya no es miembro.`, () =>
                                api("DELETE", `/teams/${t.id}/members/${encodeURIComponent(m.userId)}`),
                              );
                            }}
                          >
                            Quitar
                          </Button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
                {t.isMember && !t.isCaptain && (
                  <p>
                    <Button
                      onClick={() => {
                        if (!window.confirm(`¿Abandonar «${t.name}»? ${LEAVE_EFFECTS}`)) return;
                        void act(`Has abandonado «${t.name}».`, () => api("POST", `/teams/${t.id}/leave`));
                      }}
                    >
                      Abandonar equipo
                    </Button>
                  </p>
                )}
                {t.isCaptain && (
                  <p>
                    <small>
                      Para abandonar el equipo, nombra antes a otro capitán con «Hacer capitán». Si estás tú solo,
                      bórralo; si ya ha jugado algún torneo por equipos, no se puede borrar y tendrás que invitar a
                      alguien que lo reciba.
                    </small>
                  </p>
                )}
                {canManage && <TeamInvitePanel key={t.id} team={t} />}

                <h4>Bots del equipo ({t.botCount})</h4>
                <ul>
                  {(t.bots ?? []).map((b) => (
                    <li key={b.id}>
                      {b.name}
                      {(b.mine || canManage) && (
                        <>
                          {" "}
                          <Button
                            aria-label={`quitar-bot-${b.name}`}
                            onClick={() =>
                              act(`Bot ${b.name} fuera del equipo.`, () => api("DELETE", `/teams/${t.id}/bots/${b.id}`))
                            }
                          >
                            Quitar del equipo
                          </Button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
                {t.isMember && (
                  <p>
                    <select
                      aria-label={`añadir-bot-${t.name}`}
                      value={botPick[t.id] ?? ""}
                      onChange={(e) => setBotPick((s) => ({ ...s, [t.id]: e.target.value }))}
                    >
                      <option value="">— uno de mis bots —</option>
                      {myBots
                        .filter((b) => b.teamId !== t.id)
                        .map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                    </select>{" "}
                    <Button
                      disabled={!botPick[t.id]}
                      onClick={() =>
                        act("Bot añadido al equipo.", () =>
                          api("POST", `/teams/${t.id}/bots`, { botId: botPick[t.id] }),
                        )
                      }
                    >
                      Añadir bot
                    </Button>
                  </p>
                )}
                {(t.bots ?? []).length > 0 && <TeamBulkPublic team={t} onChanged={() => void refresh()} />}
                <p>
                  <small>
                    Acciones disponibles:{" "}
                    {canManage
                      ? `como ${t.isCaptain ? "capitán" : "administrador"} puedes renombrar o borrar el equipo, invitar, quitar miembros, nombrar a otro capitán y quitar cualquier bot.`
                      : "como miembro puedes añadir tus bots al equipo y quitar los tuyos; el resto lo gestiona el capitán."}{" "}
                    <a href={`#/replays?team=${encodeURIComponent(t.id)}`} data-testid="team-replays-link">
                      Replays del equipo
                    </a>
                  </small>
                </p>
              </section>
            );
          })}
        </div>
      )}
      {others.length > 0 && (
        <>
          <h3>Otros equipos</h3>
          <table className="stack-table">
            <tbody>
              {others.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td>
                    {t.memberCount} miembros · {t.botCount} bots
                  </td>
                  {isAdmin && (
                    <td>
                      <Button
                        aria-label={`gestionar-${t.name}`}
                        onClick={() => {
                          pick(t.id);
                          requestAnimationFrame(() => detail.current?.focus());
                        }}
                      >
                        Gestionar
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Panel>
  );
}
