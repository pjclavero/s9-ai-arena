/**
 * UX-D · Detalle de UNA batalla (#/battles/<id>). Antes esa ruta daba 404 y el
 * resultado sólo se veía como una fila de la lista con UUIDs.
 *
 *  - D1 · resultado: ganador con NOMBRES de bot, marcador, duración (ticks y
 *    tiempo), participantes con su versión EXACTA, mapa, modo y versiones del
 *    motor (de la auditoría).
 *  - D3 · estadísticas por bot: disparos, aciertos, precisión, daño, bajas,
 *    supervivencia, timeouts, objetivos y uso de módulos (con QUÉ mide cada uno).
 *    Justo tras terminar el job aún no ha escrito (TD-065): «calculando» y se
 *    vuelve a preguntar, nunca una tabla vacía.
 *  - UX-06 · diagnóstico de TUS bots (la API sólo lo entrega a su dueño y al
 *    staff): si arrancó, HELLO, decisiones, timeouts, descalificación, COMMAND
 *    inválidos y por qué, rechazos por motivo, salida del contenedor y CPU.
 *
 * Una batalla en curso o en cola se refresca sola. Un id ajeno o inexistente es
 * el mismo 404 de la API («no existe o no tienes acceso»).
 *
 * #255 · B8-B10 · UN bloque «Directo y retransmisión» (`LiveAndBroadcast`). Antes
 * «Ver en directo» iba dentro del estado y «Retransmitir» suelto debajo, también en
 * batallas terminadas. Ahora: en cola o en curso, [Ver en directo] y, para admin,
 * [Retransmitir] con su retransmisibilidad explicada (abre Streaming con la batalla
 * preseleccionada; no emite); terminada, «Ver resultado», «Replay: no disponible
 * para retransmisión» y el replay normal si existe. Nunca «Retransmitir replay».
 */
import { broadcastReasonText } from "./PublicAccessSettings.js";
import { useEffect, useRef } from "react";
import { api, type Me } from "../api.js";
import { streamingHref } from "../broadcast/BroadcastButton.js";
import { roleRank, userRank } from "../admin-nav.js";
import { useResource, ResourceView } from "../resource.js";
import {
  MODE_TEXT,
  OUTCOME_TEXT,
  USES_KIND_TEXT,
  botLabel,
  botVersionLabel,
  dqReasonText,
  rejectionText,
  summarizeBattle,
  ticksToClock,
  winnerText,
  teamText,
  sideResults,
  sidesTitle,
  groupBySide,
  participantsBySide,
  type BattleLike,
  type ParticipantLike,
} from "../battle-result.js";
import { LiveStatus, StatusBadge } from "../ui/primitives.js";
import { AnnulBattlePanel, RatingReturnPanel } from "./competition/AnnulBattlePanel.js"; // v1x:A

interface DetailParticipant extends ParticipantLike {
  cpuMs?: number | null;
  diagnosticsVisible?: boolean;
}

interface BattleDetail extends BattleLike {
  mode: string;
  rulesetId?: string;
  /** Sin mapa: es secreto hasta que empiece. */
  mapId?: string;
  mapName?: string;
  mapVersion?: number;
  tournamentId?: string;
  official?: boolean;
  /** v1x:A · un administrador anuló el resultado. */
  annulled?: boolean;
  /** v1x:A · sólo le llega a un administrador. */
  ratingReturnPending?: boolean;
  createdAt?: string;
  participants: DetailParticipant[];
  /** R-RULES · copia de las reglas con que se jugó (ausente en batallas anteriores). */
  rules?: { name: string; source: string; summary: string[]; profile: StatsProfile };
}

/** R-RULES (FASE 13) · métricas con sentido para las reglas de la batalla. */
type StatsProfile = "elimination" | "limited_respawn" | "deathmatch" | "time" | "capture_the_flag" | "classic";

interface ModuleStatsView {
  moduleId: string | null;
  usesKind?: string;
  uses: number;
  /** UX-F (DEF-R12) · sólo para el dueño y el staff (diagnóstico). */
  rejections?: number;
  damageDealt?: number;
  finalState: string;
}

interface BotStatsView {
  botName?: string;
  version?: number;
  team: string;
  damageDealt?: number;
  damageTaken?: number;
  shotsFired: number;
  shotsHit: number;
  accuracy: number | null;
  kills: number;
  died: boolean;
  /** 4v4-STATS · veces destruido (con respawn puede ser > 1). Ausente en stats antiguas. */
  deaths?: number;
  /** 4v4-STATS · veces que reapareció. */
  respawns?: number;
  /** 4v4-STATS · vivo y no descalificado al terminar. */
  aliveAtEnd?: boolean;
  /** R-RULES · sólo con respawn limitado: vidas, reapariciones que le quedaban y si quedó eliminado. */
  lives?: number;
  respawnsRemaining?: number;
  eliminated?: boolean;
  /** 4v4-STATS · bajas de compañeros o propias (sólo con fuego amigo). */
  teamKills?: number;
  /** 4v4-STATS · radio (pública): enviados aceptados y recibidos, por origen. */
  radio?: { sent: number; received: number; receivedFromTeammates: number; receivedFromEnemies: number };
  survivedTicks: number;
  flagCaptures: number;
  flagsTaken: number;
  minesDeployed: number;
  minesTriggered: number;
  /** UX-F (DEF-R12) · sólo para el dueño y el staff (diagnóstico). */
  decisionTimeouts?: number;
  distanceM?: number;
  /** v2x:H · sólo en prácticas de ensayo y para el dueño y el staff. */
  supplies?: { resource: string; name: string; unit: string; start: number; end: number }[];
  disqualified: boolean;
  perModule: Record<string, ModuleStatsView>;
}

interface DiagnosticsView {
  botId: string;
  botName?: string;
  version: number;
  measured: boolean;
  startup: { ok: boolean; reason?: string; warning?: string } | null;
  hello: { ok: boolean; tick: number | null; reconnects: number | null } | null;
  decisions: number | null;
  decisionTimeouts: number | null;
  maxConsecutiveTimeouts: number | null;
  disqualified: boolean;
  disqualifiedReason: string | null;
  commands: {
    received: number | null;
    invalid: number | null;
    firstInvalidReason: string | null;
    invalidJson: number | null;
    late: number | null;
    wrongTick: number | null;
    extra: number | null;
  } | null;
  rejectionsByReason: Record<string, number> | null;
  disconnectedAtTick: number | null;
  container: { exitCode: number | null; oomKilled: boolean; exitedDuringBattle: boolean } | null;
  cpuMs: number | null;
  /** 4v4-STATS · mensajes de radio descartados por motivo (sólo dueño/staff); null = no medido. */
  radioDroppedByReason?: Record<string, number> | null;
}

interface TeamStatsView {
  team: string;
  score?: number;
  bots: number;
  kills: number;
  teamKills?: number;
  deaths?: number;
  damageDealt?: number;
  damageTaken?: number;
  shotsFired: number;
  shotsHit: number;
  flagCaptures?: number;
  survivors: number;
  /** R-RULES · reapariciones del bando y, con respawn limitado, las que le quedaban. */
  respawns?: number;
  respawnsRemaining?: number;
}

/**
 * 4v4-STATS · Supervivencia de un bot. Con respawn `died` sólo dice «murió al menos
 * una vez» y `survivedTicks` es el tiempo vivo TOTAL: ya no vale «destruido a los X».
 * Con los campos nuevos se dice cuántas veces murió y si acabó vivo; con stats
 * antiguas (sin `deaths`) se mantiene el texto de antes.
 */
export function survivalText(st: {
  died: boolean;
  survivedTicks: number;
  deaths?: number;
  respawns?: number;
  aliveAtEnd?: boolean;
}): string {
  if (typeof st.deaths !== "number")
    return st.died ? `destruido a los ${ticksToClock(st.survivedTicks)}` : "sobrevivió";
  if (st.deaths === 0) return st.aliveAtEnd === false ? "no acabó vivo (descalificado)" : "sobrevivió sin morir";
  const parts = [
    `${st.deaths} ${st.deaths === 1 ? "muerte" : "muertes"}`,
    ...(typeof st.respawns === "number"
      ? [`${st.respawns} ${st.respawns === 1 ? "reaparición" : "reapariciones"}`]
      : []),
    ...(typeof st.aliveAtEnd === "boolean" ? [st.aliveAtEnd ? "vivo al final" : "destruido al final"] : []),
    `${ticksToClock(st.survivedTicks)} vivo en total`,
  ];
  return parts.join(" · ");
}

interface StatsResponse {
  status: "ready" | "pending" | "unavailable";
  perBot: Record<string, BotStatsView>;
  /** 4v4-STATS · por bando (suma de perBot). Ausente en APIs anteriores. */
  perTeam?: Record<string, TeamStatsView>;
  diagnostics: Record<string, DiagnosticsView>;
  /** R-RULES · perfil de métricas (ausente en APIs anteriores = classic). */
  profile?: StatsProfile;
}

interface AuditView {
  versions?: Record<string, string>;
  map?: { checksum?: string };
  /** #264 · la API sólo la entrega con la batalla terminada. */
  seed?: string;
  seedCommitment?: string;
  /** #264 · en un torneo, sólo con el torneo terminado (lleva dentro todas sus semillas). */
  seedRevealProof?: string;
}

const STATUS_TEXT: Record<string, string> = {
  scheduled: "en cola",
  running: "en curso",
  finished: "terminada",
  failed: "fallida",
};

const VERSION_KEYS: [string, string][] = [
  ["engine", "motor"],
  ["physics", "física"],
  ["rules", "reglas"],
  ["catalog", "catálogo"],
  ["protocol", "protocolo"],
];

const REFRESH_MS = 5000;

/** Las semillas y los compromisos son 64 caracteres sin espacios: que no ensanchen la página en el móvil. */
const WRAP = { overflowWrap: "anywhere" } as const;

const pct = (x: number | null | undefined) => (typeof x === "number" ? `${Math.round(x * 100)} %` : "—");
const n0 = (x: number | null | undefined) => (typeof x === "number" ? String(Math.round(x)) : "no medido");

export function BattleDetailPage(props: { id: string; me?: Me | null }) {
  const id = encodeURIComponent(props.id);
  const [battle, reloadBattle] = useResource(() => api<BattleDetail>("GET", `/battles/${id}`), [id]);
  const [stats, reloadStats] = useResource(() => api<StatsResponse>("GET", `/battles/${id}/stats`), [id]);

  // En cola / en curso / estadísticas pendientes: se vuelve a preguntar SIN
  // desmontar nada (revalidación silenciosa). Se para sola al quedar firme.
  const live = battle.status === "ready" && (battle.data.status === "scheduled" || battle.data.status === "running");
  // #264 · la semilla llega al terminar: la auditoría se pide sabiendo el estado y otra vez cuando acaba.
  const auditPhase = battle.status !== "ready" ? "wait" : live ? "live" : "over";
  const [audit] = useResource(async () => {
    if (auditPhase === "wait") return null;
    return api<AuditView>("GET", `/battles/${id}/audit`).catch(() => null);
  }, [id, auditPhase]);
  const statsPending = stats.status === "ready" && stats.data.status === "pending";
  useEffect(() => {
    if (!live && !statsPending) return;
    const t = setInterval(() => {
      if (live) reloadBattle({ silent: true });
      reloadStats({ silent: true });
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, [live, statsPending, reloadBattle, reloadStats]);
  const statsRef = useRef<HTMLHeadingElement | null>(null);

  return (
    <div className="card" data-testid="battle-detail">
      <p>
        <a href="#/battles">← Batallas</a>
      </p>
      <ResourceView resource={battle} label="la batalla" onRetry={reloadBattle}>
        {(b) => (
          <>
            <BattleHeader b={b} />
            <LiveAndBroadcast b={b} me={props.me} onShowResult={() => statsRef.current?.focus()} />
            <BattleFacts b={b} audit={audit.status === "ready" ? audit.data : null} />
            <h3 id="battle-stats-title" ref={statsRef} tabIndex={-1}>
              Estadísticas
            </h3>
            <ResourceView resource={stats} label="las estadísticas" onRetry={reloadStats}>
              {(s) => <StatsSection b={b} s={s} />}
            </ResourceView>
            {stats.status === "ready" && Object.keys(stats.data.diagnostics ?? {}).length > 0 && (
              <DiagnosticsSection b={b} diagnostics={stats.data.diagnostics} />
            )}
            {b.ratingReturnPending && (
              <RatingReturnPanel battleId={props.id} onDone={() => reloadBattle({ silent: true })} />
            )}
            {/* v1x:A · la API decide si se puede; aquí sólo se ofrece donde tiene sentido. */}
            {props.me?.roles.includes("admin") &&
              b.status === "finished" &&
              b.official &&
              b.tournamentId &&
              !b.annulled && (
                <AnnulBattlePanel battleId={props.id} me={props.me} onDone={() => reloadBattle({ silent: true })} />
              )}
          </>
        )}
      </ResourceView>
    </div>
  );
}

function BattleHeader({ b }: { b: BattleDetail }) {
  const v = summarizeBattle(b);
  return (
    <>
      <h2 data-testid="battle-title">
        {sidesTitle<DetailParticipant>(b.participants, botLabel) || "Batalla"}{" "}
        <small>· {STATUS_TEXT[b.status] ?? b.status}</small>
      </h2>
      {b.status === "finished" && (
        <p data-testid="battle-winner">
          <strong>{winnerText(b) ?? "sin resultado"}</strong>
          {v.score && <> · marcador {v.score}</>}
          {v.endReason && <> · {v.endReason}</>}
          {v.agentsNote && <StatusBadge variant="warn"> · {v.agentsNote}</StatusBadge>}
        </p>
      )}
      {b.annulled && (
        <p className="warn" data-testid="battle-annulled">
          Resultado anulado: la batalla se jugó, pero no cuenta para el rating ni para ninguna tabla.
        </p>
      )}
      {b.status === "failed" && (
        <p className="error" data-testid="battle-failed">
          La batalla no se pudo jugar ({v.failure ?? "fallo"}). No cuenta para nadie; si fue de infraestructura, la
          plataforma ya la reintentó antes de darla por fallida.
        </p>
      )}
      {(b.status === "scheduled" || b.status === "running") && (
        // UX-R · LiveStatus: el paso de «en cola» a «en curso» se anuncia (aria-live) y
        // aria-busy dice que el resultado aún no está.
        <LiveStatus busy data-testid="battle-live-note">
          {b.status === "scheduled"
            ? "En cola: la ejecutará el servicio de batallas en cuanto haya hueco. Esta página se actualiza sola."
            : "En curso. Esta página se actualiza sola; el resultado aparecerá al terminar."}
        </LiveStatus>
      )}
    </>
  );
}

/**
 * #264 · La semilla, o por qué no se enseña todavía. La decide el servidor (seed-disclosure.ts): aquí sólo se explica.
 * El compromiso es la huella publicada antes del sorteo: sirve para comprobar después que las semillas no cambiaron.
 */
function SeedInfo({ b, audit }: { b: BattleDetail; audit: AuditView }) {
  const over = b.status === "finished" || b.status === "failed";
  return (
    <>
      {audit.seed ? (
        <code style={WRAP}>{audit.seed}</code>
      ) : over ? (
        "no se registró en esta batalla"
      ) : (
        "se mostrará cuando termine la batalla, para que nadie la conozca antes"
      )}
      {audit.seedCommitment && (
        <>
          {" "}
          · compromiso del torneo: <code style={WRAP}>{audit.seedCommitment}</code>
        </>
      )}
      {over && audit.seedCommitment && !audit.seedRevealProof && (
        <> · la prueba se publicará al terminar el torneo, porque contiene las semillas de las batallas que faltan</>
      )}
    </>
  );
}

/** v2x:H · «Mi variante», versión 2; si quien mira no puede leer la variante, sólo la versión. */
function useTrialCatalogText(catalog: string | undefined): string | null {
  const [, id, version] = /^trial\.([0-9a-f-]{36})@(\d+)$/.exec(catalog ?? "") ?? [];
  const [name] = useResource(
    async () =>
      id === undefined
        ? null
        : api<{ name: string }>("GET", `/trial/catalogs/${id}?version=${version}`).then(
            (v) => v.name,
            () => null,
          ),
    [id, version],
  );
  if (id === undefined) return null;
  const known = name.status === "ready" ? name.data : null;
  return known ? `catálogo de ensayo «${known}», versión ${version}` : `catálogo de ensayo, versión ${version}`;
}

function BattleFacts({ b, audit }: { b: BattleDetail; audit: AuditView | null }) {
  const v = summarizeBattle(b);
  const r = (b.result && typeof b.result === "object" ? b.result : {}) as { ticks?: number };
  const ticks = Number(r.ticks);
  const trialCatalog = useTrialCatalogText(audit?.versions?.catalog);
  return (
    <>
      <dl data-testid="battle-facts">
        <dt>Modo</dt>
        <dd>{MODE_TEXT[b.mode] ?? b.mode}</dd>
        {b.rules && b.rules.source !== "classic" && (
          <>
            <dt>Reglas</dt>
            <dd data-testid="battle-rules">
              {b.rules.name}
              {b.rules.summary.length > 0 && <> · {b.rules.summary.join(" · ")}</>}
            </dd>
          </>
        )}
        <dt>Mapa</dt>
        <dd>
          {b.mapId
            ? `${b.mapName ?? b.mapId} (versión ${b.mapVersion})`
            : b.status === "failed"
              ? "Era secreto, y la batalla no llegó a empezar"
              : "Secreto hasta que empiece la batalla"}
        </dd>
        <dt>Duración</dt>
        <dd data-testid="battle-duration">
          {Number.isFinite(ticks) && ticks > 0
            ? `${ticksToClock(ticks)} de partida (${ticks} ticks a 30/s)`
            : (v.duration ?? "—")}
        </dd>
        {b.official !== undefined && (
          <>
            <dt>Tipo</dt>
            <dd>
              {!b.official
                ? "práctica (no cuenta para el rating)"
                : b.annulled
                  ? "oficial, anulada (no cuenta para el rating)"
                  : "oficial (cuenta para el rating)"}
            </dd>
          </>
        )}
        {b.tournamentId && (
          <>
            <dt>Torneo</dt>
            <dd>
              <a href={`#/tournaments/${encodeURIComponent(b.tournamentId)}`}>ver torneo</a>
            </dd>
          </>
        )}
        {audit?.versions && (
          <>
            <dt>Versiones</dt>
            <dd data-testid="battle-versions">
              {VERSION_KEYS.filter(([k]) => audit.versions![k])
                .map(([k, label]) => (k === "catalog" && trialCatalog) || `${label} ${audit.versions![k]}`)
                .join(" · ") || "—"}
            </dd>
          </>
        )}
        {audit && (
          <>
            <dt>Semilla</dt>
            <dd data-testid="battle-seed">
              <SeedInfo b={b} audit={audit} />
            </dd>
          </>
        )}
      </dl>
      <SidesTable b={b} />
      <table className="stack-table" data-testid="battle-participants">
        <thead>
          <tr>
            <th>Bot</th>
            <th>Versión</th>
            {/* UX-R · el lado del campo es el BANDO (como en «Nueva batalla»), no un equipo de «Equipos». */}
            <th>Bando</th>
            <th>Resultado</th>
          </tr>
        </thead>
        <tbody>
          {participantsBySide(b.participants).map((p) => (
            <tr key={p.botId} data-testid="participant-row">
              <td>
                {/* Sólo tus bots tienen página de detalle para ti. */}
                {p.diagnosticsVisible ? (
                  <a href={`#/bots/${encodeURIComponent(p.botId)}`}>{botLabel(p)}</a>
                ) : (
                  botLabel(p)
                )}
              </td>
              <td>v{p.version}</td>
              <td>{teamText(p.team)}</td>
              <td>{p.outcome ? (OUTCOME_TEXT[p.outcome] ?? p.outcome) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** Motivo de no retransmisión en palabras (la regla es de la API: getStreamingTarget). */
export const BROADCAST_BLOCKED_TEXT: Record<string, string> = {
  battle_not_public:
    "No se puede retransmitir: es una batalla suelta con bots que no son públicos. Sólo un torneo creado con la retransmisión autorizada puede mostrar bots privados o de equipo, y hacer público un bot es decisión de su dueño.",
  tournament_not_broadcastable:
    "No se puede retransmitir: el torneo de esta batalla se creó sin autorizar la retransmisión y hay bots que no son públicos.",
};

interface TargetView {
  broadcastable: boolean;
  broadcastBlockedReason: string | null;
  /** MG · /broadcast puede leerla de verdad (ajustes públicos vigentes); ausente en APIs < 0.18.0. */
  broadcastAvailable?: boolean;
  reason?: string | null;
}

/** MG · autorizada por visibilidad pero la página pública no podría leerla (p. ej. espectador público apagado). */
function effectivelyBlocked(t: TargetView | null | undefined): boolean {
  // `streaming_not_configured` (el botón sólo ABRE Streaming, que
  // explica el estado del streamer) no bloquean el enlace; los motivos de lectura pública sí.
  return !!t && t.broadcastable && t.broadcastAvailable === false && t.reason !== "streaming_not_configured";
}

/**
 * #255 · B8-B10 · Bloque ÚNICO «Directo y retransmisión». Sólo enlaces: ver en
 * directo abre el visor; «Retransmitir» (sólo admin; la API autoriza) abre
 * Administración → Streaming con la batalla preseleccionada y NO emite nada.
 */
function LiveAndBroadcast({ b, me, onShowResult }: { b: BattleDetail; me?: Me | null; onShowResult: () => void }) {
  const isAdmin = !!me && userRank(me) >= roleRank("admin");
  const live = b.status === "scheduled" || b.status === "running";
  const [target] = useResource<TargetView | null>(
    async () =>
      isAdmin && live
        ? api<TargetView>("GET", `/admin/streaming/target?kind=battle&id=${encodeURIComponent(b.id)}`)
        : null,
    [isAdmin, live, b.id],
  );
  const v = summarizeBattle(b);
  return (
    <section className="card live-block" data-testid="live-broadcast" aria-labelledby="live-broadcast-title">
      <h3 id="live-broadcast-title">Directo y retransmisión</h3>
      {live && (
        <>
          <p className="live-actions">
            {b.status === "running" ? (
              <a className="button-link" href={`#/viewer/${encodeURIComponent(b.id)}`} data-testid="watch-live">
                Ver en directo
              </a>
            ) : (
              <span data-testid="watch-live-pending">Ver en directo: disponible en cuanto la batalla arranque.</span>
            )}{" "}
            {isAdmin &&
              (target.status === "ready" &&
              target.data &&
              (!target.data.broadcastable || effectivelyBlocked(target.data)) ? (
                <button type="button" disabled data-testid="broadcast-battle-blocked">
                  Retransmitir
                </button>
              ) : (
                <a
                  className="button-link"
                  href={streamingHref("battle", b.id)}
                  data-testid="broadcast-battle"
                  title="Abre Administración → Streaming con esta batalla seleccionada. No empieza a emitir hasta que pulses «Iniciar»."
                >
                  Retransmitir
                </a>
              ))}
          </p>
          {isAdmin && (
            <p data-testid="broadcast-status" role="status">
              {target.status === "loading"
                ? "Comprobando si se puede retransmitir…"
                : target.status === "error"
                  ? "No se ha podido comprobar si se puede retransmitir; Streaming lo volverá a comprobar antes de emitir."
                  : effectivelyBlocked(target.data)
                    ? `No se puede retransmitir ahora: ${broadcastReasonText(target.data?.reason)}`
                    : target.data?.broadcastable
                      ? `Se puede retransmitir. «Retransmitir» abre Streaming con esta batalla seleccionada; no empieza a emitir hasta que pulses «Iniciar» allí.${
                          target.data?.reason === "streaming_not_configured"
                            ? " Aviso: este despliegue no tiene streamer configurado; Streaming lo indicará."
                            : ""
                        }`
                      : (BROADCAST_BLOCKED_TEXT[target.data?.broadcastBlockedReason ?? ""] ??
                        "No se puede retransmitir esta batalla.")}
            </p>
          )}
        </>
      )}
      {b.status === "finished" && (
        <>
          <p className="live-actions">
            <button type="button" data-testid="show-result" onClick={onShowResult}>
              Ver resultado
            </button>{" "}
            {v.hasReplay && (
              <a
                className="button-link"
                href={`#/replay/${encodeURIComponent(b.id)}?t=0`}
                data-testid="battle-replay-link"
              >
                Ver replay
              </a>
            )}
          </p>
          <p data-testid="replay-not-broadcastable">
            La batalla ha terminado: ya no hay directo. Replay: no disponible para retransmisión.
          </p>
          {!v.hasReplay && (
            <p data-testid="no-replay">
              Sin replay: la batalla terminó sin jugarse (incomparecencia o fallo de arranque de un bot).
            </p>
          )}
        </>
      )}
      {b.status === "failed" && (
        <p data-testid="live-failed">La batalla no se pudo jugar: no hay directo, ni replay, ni retransmisión.</p>
      )}
    </section>
  );
}

const SIDE_OUTCOME_CLASS: Record<string, string> = { gana: "ok", pierde: "warn", empate: "" };

/**
 * 4v4 · Resultado POR BANDO (lo que ya trae la batalla: participantes y `result`).
 * Recuerda que el bando es el lado del campo, no el equipo de la sección Equipos.
 */
function SidesTable({ b }: { b: BattleDetail }) {
  const sides = sideResults(b);
  if (sides.length < 2) return null;
  return (
    <table className="stack-table" data-testid="battle-sides">
      <caption>Resultado por bando (el bando es el lado del campo, no el equipo de la sección Equipos)</caption>
      <thead>
        <tr>
          <th>Bando</th>
          <th>Bots</th>
          <th>Puntos</th>
          <th>Resultado</th>
        </tr>
      </thead>
      <tbody>
        {sides.map((sd) => (
          <tr key={sd.team} data-testid="side-row" data-team={sd.team}>
            <td>{sd.label}</td>
            <td>
              {sd.bots.length} · {sd.bots.join(", ")}
            </td>
            <td>{sd.score ?? "—"}</td>
            <td className={sd.outcome ? SIDE_OUTCOME_CLASS[sd.outcome] : undefined}>{sd.outcome ?? "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function StatsSection({ b, s }: { b: BattleDetail; s: StatsResponse }) {
  if (s.status === "pending") {
    return (
      <p role="status" data-testid="stats-pending">
        {b.status === "finished"
          ? "Calculando estadísticas a partir del replay… se mostrarán aquí en unos segundos."
          : "Las estadísticas se calculan al terminar la batalla."}
      </p>
    );
  }
  if (s.status === "unavailable") {
    return (
      <p data-testid="stats-unavailable">
        Esta batalla no tiene estadísticas: no llegó a jugarse (sin replay del que calcularlas).
      </p>
    );
  }
  // 4v4-FIX · mismo orden de bandos (y de bots) que «Resultado por bando».
  const rows = participantsBySide(b.participants).filter((p) => s.perBot[p.botId]);
  return (
    <>
      <table className="stack-table stack-table--wide" data-testid="battle-stats">
        <thead>
          <tr>
            <th>Bot</th>
            <th>Disparos</th>
            <th title="Cifra aproximada: se publica redondeada de 5 en 5">Aciertos (de 5 en 5)</th>
            <th>Precisión</th>
            <th>Daño hecho</th>
            <th>Daño recibido</th>
            <th>Bajas</th>
            <th>Supervivencia</th>
            <th>Recorrido</th>
            <th>Turnos sin responder</th>
            <th>Objetivos</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => {
            const st = s.perBot[p.botId];
            const objectives = [
              st.flagsTaken ? `${st.flagsTaken} banderas tomadas` : null,
              st.flagCaptures ? `${st.flagCaptures} capturas` : null,
              st.minesDeployed ? `${st.minesDeployed} minas (${st.minesTriggered} detonadas)` : null,
            ].filter(Boolean);
            return (
              <tr key={p.botId} data-testid="stats-row">
                <td>{botVersionLabel(p)}</td>
                <td>{st.shotsFired}</td>
                <td>{st.shotsHit}</td>
                <td>{pct(st.accuracy)}</td>
                <td>{typeof st.damageDealt === "number" ? Math.round(st.damageDealt) : "—"}</td>
                <td>{typeof st.damageTaken === "number" ? Math.round(st.damageTaken) : "—"}</td>
                <td>
                  {st.kills}
                  {st.teamKills ? ` (+${st.teamKills} de fuego amigo)` : ""}
                </td>
                <td>
                  {survivalText(st)}
                  {typeof st.respawnsRemaining === "number" && (
                    <span data-testid="stats-lives">
                      {" "}
                      · {st.respawnsRemaining} de {(st.lives ?? 1) - 1} reapariciones restantes
                      {st.eliminated ? " · eliminado" : ""}
                    </span>
                  )}
                </td>
                <td>{typeof st.distanceM === "number" ? `${Math.round(st.distanceM)} m` : "—"}</td>
                <td>{typeof st.decisionTimeouts === "number" ? st.decisionTimeouts : "—"}</td>
                <td>{objectives.length > 0 ? objectives.join(" · ") : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <SidesStats b={b} s={s} rows={rows} profile={s.profile ?? b.rules?.profile ?? "classic"} />
      <RadioStats s={s} rows={rows} />
      <SuppliesTable s={s} rows={rows} />
      {rows.map((p) => (
        <details key={p.botId} data-testid="module-usage">
          <summary>Uso de módulos de {botVersionLabel(p)}</summary>
          <table className="stack-table stack-table--wide">
            <thead>
              <tr>
                <th>Hueco</th>
                <th>Módulo</th>
                <th>Uso</th>
                <th>Rechazos</th>
                <th>Daño</th>
                <th>Estado final</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(s.perBot[p.botId].perModule ?? {}).map(([slot, m]) => (
                <tr key={slot}>
                  <td>{slot}</td>
                  <td>{m.moduleId ?? "—"}</td>
                  <td>
                    {m.usesKind === "passive"
                      ? USES_KIND_TEXT.passive
                      : m.usesKind
                        ? `${m.uses} ${USES_KIND_TEXT[m.usesKind] ?? ""}`
                        : String(m.uses)}
                  </td>
                  <td>{typeof m.rejections === "number" ? m.rejections : "—"}</td>
                  <td>{m.damageDealt > 0 ? Math.round(m.damageDealt) : "—"}</td>
                  <td>{m.finalState === "operational" ? "operativo" : m.finalState}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ))}
    </>
  );
}

/** v2x:H · Lo que gastó cada vehículo de ensayo. La API sólo lo da de los bots propios. */
function SuppliesTable({ s, rows }: { s: StatsResponse; rows: DetailParticipant[] }) {
  const lines = rows.flatMap((p) => (s.perBot[p.botId].supplies ?? []).map((x) => ({ ...x, p })));
  if (lines.length === 0) return null;
  const show = (n: number, unit: string) => `${n.toLocaleString("es-ES", { maximumFractionDigits: 1 })} ${unit}`;
  return (
    <table className="stack-table" data-testid="battle-supplies">
      <caption>Combustible, munición y repuestos</caption>
      <thead>
        <tr>
          <th>Bot</th>
          <th>Qué lleva</th>
          <th>Al salir</th>
          <th>Al final</th>
        </tr>
      </thead>
      <tbody>
        {lines.map((x) => (
          <tr key={`${x.p.botId} ${x.resource}`}>
            <td>{botVersionLabel(x.p)}</td>
            <td>{x.name}</td>
            <td>{show(x.start, x.unit)}</td>
            <td>{show(x.end, x.unit)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * 4v4-STATS · Resumen POR BANDO. Usa `perTeam` de la API (suma de perBot, igual para
 * cualquier lector); con una API anterior se suma aquí a partir de las filas por bot.
 * Se enseña cuando algún bando tiene más de un bot o la API trae perTeam.
 */
function SidesStats({
  b,
  s,
  rows,
  profile,
}: {
  b: BattleDetail;
  s: StatsResponse;
  rows: DetailParticipant[];
  profile: StatsProfile;
}) {
  // R-RULES (FASE 13) · sin métricas engañosas: con respawn ilimitado casi todos
  // «sobreviven»; las reapariciones sólo cuentan donde hay respawn.
  // CTF (ADR-022): reaparición ilimitada ⇒ «supervivientes» no dice nada; sí las reapariciones.
  const showSurvivors = profile !== "deathmatch" && profile !== "time" && profile !== "capture_the_flag";
  const showRespawns =
    profile === "limited_respawn" || profile === "deathmatch" || profile === "time" || profile === "capture_the_flag";
  const showRemaining = profile === "limited_respawn";
  const groups = groupBySide(rows);
  const fromApi = Object.values(s.perTeam ?? {});
  if (fromApi.length === 0 && !groups.some((g) => g.items.length > 1)) return null;
  const score = ((b.result && typeof b.result === "object" ? b.result : {}) as { score?: Record<string, number> })
    .score;
  const teams: TeamStatsView[] =
    fromApi.length > 0
      ? groupBySide(fromApi).flatMap((g) => g.items)
      : groups
          .filter((g) => g.team !== null)
          .map((g) => {
            const st = g.items.map((p) => s.perBot[p.botId]);
            const sum = (f: (x: BotStatsView) => number | undefined) => st.reduce((acc, x) => acc + (f(x) || 0), 0);
            return {
              team: g.team!,
              score: score?.[g.team!],
              bots: st.length,
              kills: sum((x) => x.kills),
              teamKills: sum((x) => x.teamKills),
              deaths: st.every((x) => typeof x.deaths === "number") ? sum((x) => x.deaths) : undefined,
              damageDealt: st.every((x) => typeof x.damageDealt === "number") ? sum((x) => x.damageDealt) : undefined,
              damageTaken: st.every((x) => typeof x.damageTaken === "number") ? sum((x) => x.damageTaken) : undefined,
              shotsFired: sum((x) => x.shotsFired),
              shotsHit: sum((x) => x.shotsHit),
              survivors: st.filter((x) => (typeof x.aliveAtEnd === "boolean" ? x.aliveAtEnd : !x.died)).length,
            };
          });
  return (
    <table className="stack-table stack-table--wide" data-testid="battle-stats-sides">
      <caption>Resumen por bando</caption>
      <thead>
        <tr>
          <th>Bando</th>
          <th>Bots</th>
          <th>Puntos</th>
          <th>Bajas</th>
          <th>Muertes</th>
          <th>Daño hecho</th>
          <th>Daño recibido</th>
          <th>Disparos</th>
          <th title="Cifra aproximada: se publica redondeada de 5 en 5">Aciertos (de 5 en 5)</th>
          {showRespawns && <th>Respawns</th>}
          {showRemaining && <th>Respawns restantes</th>}
          {showSurvivors && <th>Supervivientes</th>}
        </tr>
      </thead>
      <tbody>
        {teams.map((t) => (
          <tr key={t.team} data-testid="stats-side-row" data-team={t.team}>
            <td>{teamText(t.team)}</td>
            <td>{t.bots}</td>
            <td>{typeof t.score === "number" ? t.score : "—"}</td>
            <td>
              {t.kills}
              {t.teamKills ? ` (+${t.teamKills} de fuego amigo)` : ""}
            </td>
            <td>{typeof t.deaths === "number" ? t.deaths : "—"}</td>
            <td>{typeof t.damageDealt === "number" ? Math.round(t.damageDealt) : "—"}</td>
            <td>{typeof t.damageTaken === "number" ? Math.round(t.damageTaken) : "—"}</td>
            <td>{t.shotsFired}</td>
            <td>{t.shotsHit}</td>
            {showRespawns && <td>{typeof t.respawns === "number" ? t.respawns : "—"}</td>}
            {showRemaining && <td>{typeof t.respawnsRemaining === "number" ? t.respawnsRemaining : "—"}</td>}
            {showSurvivors && (
              <td>
                {t.survivors} / {t.bots}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 4v4-STATS · Radio por bot (dato de juego, público). Sólo si las stats lo traen. */
function RadioStats({ s, rows }: { s: StatsResponse; rows: DetailParticipant[] }) {
  const withRadio = rows.filter((p) => s.perBot[p.botId]?.radio);
  if (withRadio.length === 0) return null;
  return (
    <table className="stack-table" data-testid="battle-stats-radio">
      <caption>Radio (sólo entre compañeros de equipo)</caption>
      <thead>
        <tr>
          <th>Bot</th>
          <th>Enviados</th>
          <th>Recibidos</th>
          <th>De compañeros</th>
          <th>Del rival</th>
        </tr>
      </thead>
      <tbody>
        {withRadio.map((p) => {
          const r = s.perBot[p.botId].radio!;
          return (
            <tr key={p.botId} data-testid="radio-row">
              <td>{botVersionLabel(p)}</td>
              <td>{r.sent}</td>
              <td>{r.received}</td>
              <td>{r.receivedFromTeammates}</td>
              <td>{r.receivedFromEnemies}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function DiagnosticsSection({ b, diagnostics }: { b: BattleDetail; diagnostics: Record<string, DiagnosticsView> }) {
  const mine = b.participants.filter((p) => diagnostics[p.botId]);
  return (
    <section data-testid="battle-diagnostics">
      <h3>Diagnóstico de tus bots</h3>
      <p>
        <small>Sólo lo ves tú (y los moderadores): no se muestra a los rivales.</small>
      </p>
      {mine.map((p) => (
        <BotDiagnostics key={p.botId} d={diagnostics[p.botId]} label={botVersionLabel(p)} />
      ))}
    </section>
  );
}

function BotDiagnostics({ d, label }: { d: DiagnosticsView; label: string }) {
  const problems: string[] = [];
  if (d.startup && !d.startup.ok) problems.push(`No arrancó: ${dqReasonText(d.startup.reason)}.`);
  // UX-F (DEF-R4) · versión publicada antes de exigir el hook: jugó, pero quieta.
  if (d.startup?.warning === "hook_missing")
    problems.push(
      `Tu versión publicada v${d.version} no implementa on_observation (Python) / onObservation (JavaScript): ` +
        "tu código no decide nada y el bot jugó quieto. Implementa el hook y publica una versión nueva.",
    );
  if (d.hello && !d.hello.ok) problems.push("Nunca completó el HELLO del protocolo.");
  if (d.disqualified) problems.push(`Descalificado: ${dqReasonText(d.disqualifiedReason)}.`);
  if (d.commands?.invalid)
    problems.push(
      `${d.commands.invalid} COMMAND con forma inválida descartados${
        d.commands.firstInvalidReason ? ` (primero: ${d.commands.firstInvalidReason})` : ""
      }. Revisa el esquema de COMMAND.`,
    );
  if (d.container?.exitedDuringBattle)
    problems.push(
      `El proceso del bot terminó antes del final${
        d.container.oomKilled
          ? " por falta de memoria"
          : d.container.exitCode !== null
            ? ` (código de salida ${d.container.exitCode})`
            : ""
      }${d.disconnectedAtTick !== null ? `, a los ${ticksToClock(d.disconnectedAtTick)}` : ""}.`,
    );
  else if (d.disconnectedAtTick !== null)
    problems.push(`Se desconectó a los ${ticksToClock(d.disconnectedAtTick)} de partida.`);

  const rejections = Object.entries(d.rejectionsByReason ?? {}).filter(([, n]) => n > 0);
  return (
    <div data-testid="bot-diagnostics" data-bot-id={d.botId}>
      <h4>{label}</h4>
      {problems.length > 0 ? (
        <ul data-testid="diagnostics-problems">
          {problems.map((x) => (
            <li key={x} className="warn">
              {x}
            </li>
          ))}
        </ul>
      ) : (
        <p className="ok">Sin problemas detectados.</p>
      )}
      <dl>
        <dt>Arranque</dt>
        <dd>
          {d.startup
            ? d.startup.ok
              ? d.startup.warning === "hook_missing"
                ? "arrancó, pero sin hook: no decide nada"
                : "correcto"
              : dqReasonText(d.startup.reason)
            : "no medido"}
        </dd>
        <dt>HELLO</dt>
        <dd>
          {d.hello
            ? d.hello.ok
              ? `correcto${d.hello.reconnects ? ` (${d.hello.reconnects} reconexiones)` : ""}`
              : "no completado"
            : "no medido"}
        </dd>
        <dt>Decisiones aplicadas</dt>
        <dd>{n0(d.decisions)}</dd>
        <dt>Turnos sin responder a tiempo</dt>
        <dd>
          {n0(d.decisionTimeouts)}
          {d.maxConsecutiveTimeouts !== null && <> (se descalifica con {d.maxConsecutiveTimeouts} seguidos)</>}
        </dd>
        {d.commands && (
          <>
            <dt>COMMAND recibidos</dt>
            <dd>
              {n0(d.commands.received)} · tardíos {n0(d.commands.late)} · para otro ciclo {n0(d.commands.wrongTick)} ·
              duplicados {n0(d.commands.extra)} · mensajes no JSON {n0(d.commands.invalidJson)}
            </dd>
          </>
        )}
        <dt>Acciones rechazadas por el motor</dt>
        <dd data-testid="diagnostics-rejections">
          {rejections.length === 0
            ? d.rejectionsByReason
              ? "ninguna"
              : "no medido"
            : rejections.map(([reason, n]) => `${rejectionText(reason)}: ${n}`).join(" · ")}
        </dd>
        {d.radioDroppedByReason && (
          <>
            <dt>Mensajes de radio descartados</dt>
            <dd data-testid="diagnostics-radio-dropped">
              {Object.entries(d.radioDroppedByReason).filter(([, n]) => n > 0).length === 0
                ? "ninguno"
                : Object.entries(d.radioDroppedByReason)
                    .filter(([, n]) => n > 0)
                    .map(([reason, n]) => `${rejectionText(reason)}: ${n}`)
                    .join(" · ")}
            </dd>
          </>
        )}
        <dt>CPU</dt>
        <dd>{typeof d.cpuMs === "number" ? `${Math.round(d.cpuMs)} ms` : "no medida"}</dd>
      </dl>
      {!d.measured && (
        <p>
          <small>
            El ejecutor no registró arranque ni protocolo de esta batalla (anterior a esta versión de la plataforma).
          </small>
        </p>
      )}
    </div>
  );
}
