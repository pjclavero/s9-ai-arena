/**
 * Inscripciones que NO compiten y bloquean el cierre, para quien puede administrar el torneo.
 *
 * La API sólo da `nonCompetingEntries` a quien puede excluirlas y con el torneo abierto; vuelve a autorizar cada
 * exclusión. Aquí se enseña lo que ella da: el motivo a grandes rasgos (el detalle es del dueño del bot) y el
 * nombre del bot sólo si quien mira puede verlo.
 *
 * Por equipos, excluir a UN miembro deja a su equipo a medias: el resto deja de competir y aparece aquí en cuanto
 * se refresca la lista. Se avisa antes de confirmar.
 */
import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";

/** Los códigos del 409 del cierre (`entryBlockReason`, apps/api/src/services/version-eligibility.ts). */
export type BlockReason = "entries_not_eligible" | "team_roster_changed" | "rules_team_size";

export interface BlockedEntry {
  entryId: string;
  reason: BlockReason;
  /** `null`: bot que quien mira no puede ver. */
  botName: string | null;
  teamName: string | null;
}

/** ¿Este error del cierre se arregla excluyendo inscripciones de la lista? */
export function isBlockedEntriesError(err: unknown): boolean {
  const code = (err as { body?: { error?: unknown } })?.body?.error;
  return code === "entries_not_eligible" || code === "team_roster_changed" || code === "rules_team_size";
}

export function blockReasonText(reason: BlockReason, teamSize: number | null): string {
  if (reason === "team_roster_changed")
    return "ya no puede jugar con su equipo: salió o cambió de equipo, se retiró, no tiene equipo o su dueño retiró la autorización";
  if (reason === "rules_team_size")
    return `su equipo no tiene inscritos exactamente los ${teamSize === null ? "" : `${teamSize} `}bots que piden las reglas`;
  return "su versión ya no compite: no está publicada ni congelada, su equipamiento ya no es válido, supera el presupuesto del torneo o lleva una categoría que el torneo prohíbe";
}

/** Un bot que no se puede ver se distingue por el principio del id de su inscripción. */
export function blockedEntryName(e: BlockedEntry): string {
  const bot = e.botName ?? `Bot privado (inscripción ${e.entryId.slice(0, 8)})`;
  return e.teamName ? `${bot}, del equipo ${e.teamName}` : bot;
}

/** Texto de la confirmación: qué pasa al excluir y, por equipos, qué pasa con el resto del equipo. */
export function excludeConfirmText(e: BlockedEntry, teamSize: number | null): string {
  const base = `¿Excluir del torneo a ${blockedEntryName(e)}? No jugará. La exclusión queda registrada. `;
  if (teamSize === null)
    return `${base}Mientras las inscripciones sigan abiertas, su dueño puede volver a inscribirlo con una versión válida.`;
  return (
    `${base}En este torneo sólo juegan equipos completos: si quedan inscritos otros bots de su equipo, dejan de ` +
    "competir y tendrás que excluirlos también para poder cerrar. Después, el equipo entero puede volver a inscribirse."
  );
}

export function TournamentBlockedEntries(props: {
  tournamentId: string;
  /** `undefined`: la API no da la lista (p. ej. el torneo ya no está abierto). */
  entries: BlockedEntry[] | undefined;
  teamSize: number | null;
  /** La última actualización de la ficha falló: la lista puede estar desfasada. */
  stale: boolean;
  /** Vuelve a pedir la ficha sin desmontarla. */
  onRefresh: () => void;
  /** Una inscripción se ha excluido: el aviso anterior de la ficha ya no vale. */
  onExcluded: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const inFlight = useRef(false); // dos clics seguidos llegan antes de que `busy` se pinte
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const msgRef = useRef<HTMLParagraphElement>(null);
  // El botón pulsado desaparece o se desactiva: el foco pasa al resultado, no se pierde.
  useEffect(() => {
    if (msg) msgRef.current?.focus();
  }, [msg]);

  // «Actualizar la lista» desaparece al funcionar: el resultado lo dice un mensaje, que recibe el foco.
  const refreshAsked = useRef(false);
  useEffect(() => {
    if (props.stale || !refreshAsked.current) return;
    refreshAsked.current = false;
    setMsg({ kind: "ok", text: "Lista actualizada" });
  }, [props.stale]);

  const entries = (props.entries ?? []).filter((e) => !excluded.has(e.entryId));
  // «No queda ninguna» sólo con la lista ya refrescada: tras excluir a un miembro puede aparecer el resto.
  const upToDate = props.entries !== undefined && !props.stale && !props.entries.some((e) => excluded.has(e.entryId));

  async function onExclude(e: BlockedEntry) {
    if (inFlight.current) return;
    if (!window.confirm(excludeConfirmText(e, props.teamSize))) return;
    inFlight.current = true;
    refreshAsked.current = false;
    setBusy(e.entryId);
    setMsg(null);
    try {
      await api(
        "POST",
        `/tournaments/${encodeURIComponent(props.tournamentId)}/entries/${encodeURIComponent(e.entryId)}/actions/exclude`,
        { reason: `Excluida por la organización: ${blockReasonText(e.reason, props.teamSize)}`.slice(0, 256) },
      );
      setExcluded((prev) => new Set(prev).add(e.entryId));
      setMsg({ kind: "ok", text: `Inscripción excluida: ${blockedEntryName(e)}` });
      props.onExcluded();
    } catch (err) {
      if ((err as { status?: unknown })?.status === 404) {
        // Otra persona la excluyó o su dueño la retiró: el resultado que se buscaba ya está.
        setExcluded((prev) => new Set(prev).add(e.entryId));
        setMsg({ kind: "ok", text: `${blockedEntryName(e)}: ya no estaba inscrita` });
        props.onExcluded();
      } else {
        setMsg({ kind: "error", text: (err as Error).message || "no se pudo excluir la inscripción" });
      }
    } finally {
      inFlight.current = false;
      setBusy(null);
      // También tras un error: lo normal es que la inscripción haya cambiado entretanto.
      props.onRefresh();
    }
  }

  if (entries.length === 0 && !msg && !props.stale) return null;
  return (
    <section data-testid="blocked-entries" aria-label="Inscripciones que no compiten">
      <h3>Inscripciones que no compiten</h3>
      {entries.length > 0 ? (
        <>
          <p>
            Mientras sigan inscritas no se pueden cerrar las inscripciones. Puedes excluirlas, o esperar a que sus
            dueños inscriban otra versión válida.
          </p>
          {props.teamSize !== null && (
            <p className="note" data-testid="blocked-entries-team-note">
              Aquí sólo juegan equipos de {props.teamSize} bots: al excluir a uno, el resto de su equipo deja de
              competir y aparece en esta lista para que lo excluyas también.
            </p>
          )}
          <ul>
            {entries.map((e) => (
              <li key={e.entryId} data-testid="blocked-entry">
                <strong>{blockedEntryName(e)}</strong>: {blockReasonText(e.reason, props.teamSize)}.{" "}
                <button
                  type="button"
                  disabled={busy !== null}
                  aria-label={`Excluir a ${blockedEntryName(e)}`}
                  onClick={() => void onExclude(e)}
                >
                  {busy === e.entryId ? "Excluyendo…" : "Excluir"}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        upToDate && (
          <p data-testid="blocked-entries-none">
            No queda ninguna inscripción que excluir. Para cerrar hacen falta al menos 2 inscritos (o 2 equipos, en un
            torneo por equipos).
          </p>
        )
      )}
      {msg && (
        <p
          ref={msgRef}
          tabIndex={-1}
          className={msg.kind === "ok" ? "ok" : "error"}
          role={msg.kind === "ok" ? "status" : "alert"}
        >
          {msg.text}
        </p>
      )}
      {props.stale && (
        <p className="error" role="alert" data-testid="blocked-entries-stale">
          No se pudo actualizar la lista: puede estar desfasada.{" "}
          <button
            type="button"
            onClick={() => {
              refreshAsked.current = true;
              props.onRefresh();
            }}
          >
            Actualizar la lista
          </button>
        </p>
      )}
    </section>
  );
}
