/**
 * V1 ADM-4 · Administración → Batallas y cola. UN admin ve y resuelve TODO desde aquí, sin consola ni SQL:
 *
 *  - Batallas con su trabajo (filtros: estado, tipo de fallo, `needs_review`, torneo) y la cola (`jobs`).
 *  - Detalle de un trabajo: intentos, último error (ya REDACTADO por el servidor), clase, lease y fechas.
 *  - Cancelar una batalla, reencolar o descartar un `needs_review` y desatascar un torneo con calendario.
 *
 * Cada acción pasa por `ConfirmDestructive`: la frase literal la fija el SERVIDOR (`confirmPhrases` /
 * `confirmPhrase`), se pide la contraseña (y el TOTP si la cuenta lo tiene) y queda en la auditoría. Qué acciones
 * están disponibles lo dice el servidor (`actions`); la UI no decide nada de seguridad: la API vuelve a comprobarlo.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { api, type Me } from "../../api.js";
import { TOURNAMENT_STATE_NAME, labelOf, modeName } from "../../battle-result.js";
import { TOTP_REUSED_MESSAGE, describeApiError, isTotpReusedError } from "../../errors.js";
import { Button, EmptyState, ErrorState, LoadingState, Panel, StatusBadge } from "../../ui/primitives.js";
import { ConfirmDestructive, type ConfirmCredentials } from "./ConfirmDestructive.js";

export interface AdminJobSummary {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  errorClass: string | null;
  lastError: string | null;
  adminRequeues: number;
}
export interface AdminBattle {
  id: string;
  status: string;
  failureKind: string;
  tournament: { id: string; name: string | null } | null;
  mode: string;
  runAttempts: number;
  lease: { state: "none" | "live" | "expired"; expiresAt: string | null };
  createdAt: string;
  job: AdminJobSummary | null;
  /** W-11 · por qué el worker no la va a ejecutar ahora (modo deshabilitado); ausente en APIs antiguas. */
  heldBy?: ReviewBlocker | null;
  actions: { cancel: boolean; requeue: boolean; discard: boolean };
  confirmPhrases: { cancel: string };
}
export interface ReviewBlocker {
  code: string;
  message: string;
}
export interface AdminJob extends AdminJobSummary {
  battleId: string | null;
  /** Modo de su batalla; ausente en APIs antiguas y `null` si el trabajo no es de una batalla. */
  battleMode?: string | null;
  tournamentId: string | null;
  lock: { held: boolean; lockedAt: string | null };
  runAfter: string | null;
  createdAt: string;
  updatedAt: string;
  actions: { requeue: boolean; discard: boolean };
  /** P1-COLA · motivo concreto (el mismo del 409) por el que el servidor no aceptaría la acción; ausente en APIs antiguas. */
  blockedBy?: { requeue: ReviewBlocker | null; discard: ReviewBlocker | null };
  /** P1-COLA · más intentos que el máximo: sólo con el worker anterior al 22-nov. */
  attemptsOverMax?: boolean;
  /** W-11 · por qué el worker no lo va a ejecutar ahora (modo deshabilitado); ausente en APIs antiguas. */
  heldBy?: ReviewBlocker | null;
  confirmPhrases: { requeue: string; discard: string };
}

/**
 * P1-COLA · Lleva a la vista y enfoca un bloque que acaba de aparecer. La confirmación, los avisos y el informe se
 * pintan lejos del botón que los abre (la página lista al menos 50 batallas y 50 trabajos): sin esto el administrador
 * pulsaba «Reencolar», «Descartar» o «Desatascar», no veía nada y la acción nunca llegaba a enviarse.
 */
function bringIntoView(el: HTMLElement | null): void {
  if (!el) return;
  if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "start", behavior: "smooth" });
  el.focus({ preventScroll: true });
}
export interface AdminJobDetail extends AdminJob {
  failureCounts: Record<string, number>;
  battle: null | {
    id: string;
    status: string;
    failureKind: string;
    runAttempts: number;
    lease: { state: string; expiresAt: string | null };
    startedAt: string | null;
    finishedAt: string | null;
  };
}
export interface StuckReport {
  tournament: { id: string; name: string; state: string };
  stuckBattles: { id: string; status: string; jobStatus: string | null }[];
  liveBattles: number;
  waitingBattles: number;
  failedBattlesPendingSettle: number;
  matchesReadyToClose: number;
  needsReviewJobs: { id: string; kind: string; lastErrorCode: string | null }[];
  canUnstick: boolean;
  confirmPhrase: string;
  impact: string;
  /** V1 ADM-4b · sólo con el torneo `closed`: generación del calendario y acciones que el SERVIDOR permite. */
  schedule?: null | {
    job: null | { id: string; status: string; attempts: number; maxAttempts: number; lastError: string | null };
    matches: number;
    battles: number;
    stuck: boolean;
    actions: { retry: boolean; cancel: boolean };
    retryBlockedBy: string | null;
    confirmPhrases: { retry: string; cancel: string };
    impact: string;
  };
}

type Action =
  | { kind: "cancel"; battleId: string; phrase: string }
  | { kind: "requeue"; jobId: string; phrase: string }
  | { kind: "discard"; jobId: string; jobKind: string; phrase: string }
  | { kind: "unstick"; tournamentId: string; phrase: string; impact: string }
  | { kind: "scheduleRetry"; tournamentId: string; phrase: string }
  | { kind: "tournamentCancel"; tournamentId: string; phrase: string };

/** F3-05 · Estados y tipos en palabras (los mismos textos que los filtros); un valor desconocido se enseña tal cual. */
const BATTLE_STATUS: Record<string, string> = {
  scheduled: "programada",
  running: "en juego",
  finished: "terminada",
  failed: "fallida",
};
const FAILURE_KIND: Record<string, string> = {
  none: "ninguno",
  bot_timeout: "bot sin respuesta",
  bot_crash: "bot caído",
  infrastructure: "infraestructura",
  cancelled: "cancelada",
};
const JOB_STATUS: Record<string, string> = {
  needs_review: "pendiente de revisión",
  queued: "en cola",
  running: "en curso",
  failed: "descartado o cancelado",
  done: "terminado",
};
const JOB_KIND: Record<string, string> = {
  run_battle: "jugar batalla",
  bot_build: "validar bot",
  generate_schedule: "generar calendario",
  process_result: "procesar resultado",
  update_standings: "actualizar clasificación",
  tournament_dry_run: "simular torneo",
  settle_tournament: "avanzar torneo",
};
const ERROR_CLASS: Record<string, string> = { sporting: "deportivo", infrastructure: "infraestructura" };
const LEASE_STATE: Record<string, string> = { none: "ninguno", live: "vivo", expired: "vencido" };
/** Motivos por los que el servidor no deja reintentar un calendario atascado (`retryBlockedBy`). */
const SCHEDULE_BLOCKED: Record<string, string> = {
  tournament_mode_not_allowed: "su modo no se admite en torneos",
  schedule_partial: "quedó un calendario a medias y reintentarlo lo duplicaría",
  requeue_limit: "ya se reintentó el máximo de veces",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const short = (id: string) => id.slice(0, 8);
/** Los motivos del servidor llegan con o sin punto final: se pinta uno solo. */
const withFullStop = (s: string) => `${s.replace(/\.$/, "")}.`;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");

/** Mensaje claro de un fallo de una acción (reautenticación, código reutilizado, conflicto de estado…). */
export function queueActionMessage(err: unknown): string {
  const e = err as { status?: number; message?: string; body?: { error?: unknown; message?: unknown } };
  // ACC-2FA (#351) · el texto de «código ya usado» es el centralizado en errors.ts (el mismo de ConfirmDestructive).
  if (isTotpReusedError(err)) return TOTP_REUSED_MESSAGE;
  if (e?.status === 401) return "Contraseña o código de verificación incorrectos: no se ha hecho nada.";
  if (e?.status === 429) return "Demasiados intentos: espera unos minutos antes de volver a intentarlo.";
  if (e?.status === 409) {
    const msg = typeof e.body?.message === "string" ? e.body.message : (e.message ?? "");
    return `No se puede ahora: ${msg} Recarga la lista para ver el estado actual.`;
  }
  const d = describeApiError(err);
  return `${d.title}: ${d.detail}`;
}

function actionTitle(a: Action): string {
  switch (a.kind) {
    case "cancel":
      return `Cancelar la batalla ${short(a.battleId)}`;
    case "requeue":
      return `Reencolar el trabajo ${short(a.jobId)}`;
    case "discard":
      return `Descartar el trabajo ${short(a.jobId)}`;
    case "unstick":
      return `Desatascar el torneo ${short(a.tournamentId)}`;
    case "scheduleRetry":
      return `Reintentar el calendario del torneo ${short(a.tournamentId)}`;
    case "tournamentCancel":
      return `Cancelar el torneo ${short(a.tournamentId)}`;
  }
}
function actionImpact(a: Action): string {
  switch (a.kind) {
    case "cancel":
      return "La batalla termina como cancelada, sin resultado, sin Elo ni clasificación. Si se está jugando, el worker la detiene en unos segundos y retira sus contenedores. En un torneo, su enfrentamiento se cierra con la regla de batalla fallida.";
    case "requeue":
      return "El trabajo vuelve a la cola con intentos nuevos (como mucho 5 reencolados). Si es una batalla, sólo se reabre si nadie la está jugando y su enfrentamiento sigue abierto: nunca se juega dos veces.";
    case "discard":
      if (a.jobKind === "bot_build") {
        return "El trabajo queda descartado (terminal). La versión del bot no se valida: si seguía a la espera queda rechazada y su dueño puede volver a enviarla.";
      }
      return "El trabajo queda descartado (terminal). Si su batalla seguía abierta, termina cancelada sin resultado.";
    case "unstick":
      return a.impact;
    case "scheduleRetry":
      return "La generación del calendario vuelve a la cola con intentos nuevos (como mucho 5 reintentos). Se genera entera o nada: nunca se duplican enfrentamientos ni batallas.";
    case "tournamentCancel":
      return "El torneo queda cancelado (terminal). Se conservan las inscripciones y no se inventa ningún resultado ni se toca el Elo.";
  }
}

/** W-16 · filas por petición; las siguientes páginas se piden con el cursor del servidor. */
const PAGE_SIZE = 50;
interface CursorPage<T> {
  items: T[];
  nextCursor?: string;
}
/** Recorre desde el principio hasta `pages` páginas siguiendo el cursor (al recargar, se conserva lo ya cargado). */
async function fetchPages<T>(path: string, pages: number): Promise<CursorPage<T>> {
  let page = await api<CursorPage<T>>("GET", path);
  const items = [...page.items];
  for (let i = 1; i < pages && page.nextCursor; i++) {
    page = await api<CursorPage<T>>("GET", `${path}&cursor=${encodeURIComponent(page.nextCursor)}`);
    items.push(...page.items);
  }
  return { items, nextCursor: page.nextCursor };
}

/** W-16 · cuántas filas hay cargadas y, si quedan más en el servidor, el botón para traerlas. */
export function ListPager(props: {
  testId: string;
  count: number;
  noun: string;
  hasMore: boolean;
  busy: boolean;
  /** La página que se está pidiendo es la de ESTA lista. */
  loadingMore: boolean;
  error: string | null;
  onMore: () => void;
}) {
  const { hasMore, count } = props;
  const countRef = useRef<HTMLParagraphElement>(null);
  const asked = useRef(false);
  // De disposición y no `useEffect`: uno pendiente de la página anterior borraría la marca de una pulsación ya hecha.
  useLayoutEffect(() => {
    // Con la última página el botón desaparece: el foco pasa al recuento en lugar de perderse.
    if (asked.current && !hasMore) countRef.current?.focus();
    asked.current = false;
  }, [hasMore, count]);
  useLayoutEffect(() => {
    // La petición falló: un cambio posterior de la lista (un filtro) ya no debe mover el foco.
    if (props.error) asked.current = false;
  }, [props.error]);
  return (
    <div>
      <p role="status" tabIndex={-1} ref={countRef} data-testid={`${props.testId}-count`}>
        <small>
          {count} {props.noun}
          {hasMore ? "; hay más" : "; no hay más"}.
        </small>
      </p>
      {props.error && (
        <div role="alert" className="error" data-testid={`${props.testId}-more-error`}>
          {props.error}
        </div>
      )}
      {hasMore && (
        <Button
          data-testid={`${props.testId}-more`}
          aria-disabled={props.busy}
          onClick={() => {
            if (props.busy) return;
            asked.current = true;
            props.onMore();
          }}
        >
          {props.loadingMore ? "Cargando más" : "Cargar más"} {props.noun}
        </Button>
      )}
    </div>
  );
}

type ListName = "battles" | "jobs";
type Filters = { status: string; failureKind: string; needsReview: boolean; tournamentId: string };
function battlesPath(f: Filters): string {
  const qs = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (f.status) qs.set("status", f.status);
  if (f.failureKind) qs.set("failureKind", f.failureKind);
  if (f.needsReview) qs.set("needsReview", "true");
  if (f.tournamentId) qs.set("tournamentId", f.tournamentId);
  return `/admin/battles?${qs.toString()}`;
}
function jobsPath(status: string): string {
  const qs = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (status) qs.set("status", status);
  return `/admin/jobs?${qs.toString()}`;
}

export function BattleQueuePage(props: { me: Me }) {
  const [filters, setFilters] = useState<Filters>({
    status: "",
    failureKind: "",
    needsReview: false,
    tournamentId: "",
  });
  const [applied, setApplied] = useState(filters);
  const [battles, setBattles] = useState<AdminBattle[]>([]);
  const [jobStatus, setJobStatus] = useState("needs_review");
  const [jobs, setJobs] = useState<AdminJob[]>([]);
  /** W-16 · cursor de la página siguiente de cada lista (`undefined` = no hay más). */
  const [next, setNext] = useState<Partial<Record<ListName, string>>>({});
  const [moreBusy, setMoreBusy] = useState<ListName | null>(null);
  const [moreError, setMoreError] = useState<{ list: ListName; message: string } | null>(null);
  /** Páginas cargadas de cada lista: una recarga (p. ej. tras una acción) las conserva. */
  const pages = useRef<Record<ListName, number>>({ battles: 1, jobs: 1 });
  /** Número de la última carga: una respuesta de una carga anterior (otro filtro) se descarta. */
  const loadSeq = useRef(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [detail, setDetail] = useState<AdminJobDetail | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** Error de la confirmación en curso que pinta el propio `ConfirmDestructive` (p. ej. `totp_code_reused`). */
  const [confirmError, setConfirmError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [stuckId, setStuckId] = useState("");
  const [report, setReport] = useState<StuckReport | null>(null);
  const [formError, setFormError] = useState("");
  /** P1-COLA · zona de confirmación/avisos (arriba) e informe de desatasco (abajo): se llevan a la vista al aparecer. */
  const actionAreaRef = useRef<HTMLDivElement>(null);
  const reportRef = useRef<HTMLDivElement>(null);
  /** P1-COLA · una acción en vuelo: un segundo envío (doble pulsación) no sale hasta que termine el primero. */
  const inFlight = useRef(false);

  // Un efecto por señal: sólo se desplaza cuando ESA señal aparece o cambia (un aviso que sigue en pantalla no vuelve
  // a subir la página al cancelar una confirmación o abrir un detalle).
  useEffect(() => {
    if (action) bringIntoView(actionAreaRef.current);
  }, [action]);
  useEffect(() => {
    if (notice) bringIntoView(actionAreaRef.current);
  }, [notice]);
  useEffect(() => {
    if (actionError) bringIntoView(actionAreaRef.current);
  }, [actionError]);
  useEffect(() => {
    if (formError) bringIntoView(actionAreaRef.current);
  }, [formError]);
  useEffect(() => {
    if (report) bringIntoView(reportRef.current);
  }, [report]);

  const reload = useCallback(async (f: Filters, js: string) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setLoadError(null);
    setMoreError(null);
    try {
      const [b, j] = await Promise.all([
        fetchPages<AdminBattle>(battlesPath(f), pages.current.battles),
        fetchPages<AdminJob>(jobsPath(js), pages.current.jobs),
      ]);
      if (seq !== loadSeq.current) return;
      setBattles(b.items);
      setJobs(j.items);
      setNext({ battles: b.nextCursor, jobs: j.nextCursor });
    } catch (e) {
      if (seq === loadSeq.current) setLoadError(e);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  /** W-16 · trae la página siguiente de UNA lista y la añade al final; lo ya cargado no se toca. */
  async function loadMore(list: ListName) {
    const cursor = next[list];
    if (!cursor || moreBusy) return;
    const seq = loadSeq.current;
    setMoreBusy(list);
    setMoreError(null);
    try {
      const path = list === "battles" ? battlesPath(applied) : jobsPath(jobStatus);
      const page = await api<CursorPage<AdminBattle | AdminJob>>("GET", `${path}&cursor=${encodeURIComponent(cursor)}`);
      if (seq !== loadSeq.current) return;
      if (list === "battles") setBattles((cur) => [...cur, ...(page.items as AdminBattle[])]);
      else setJobs((cur) => [...cur, ...(page.items as AdminJob[])]);
      setNext((cur) => ({ ...cur, [list]: page.nextCursor }));
      pages.current[list] += 1;
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setMoreError({ list, message: queueActionMessage(e) });
    } finally {
      setMoreBusy(null);
    }
  }

  useEffect(() => {
    void reload(applied, jobStatus);
  }, [reload, applied, jobStatus]);

  function applyFilters(e: FormEvent) {
    e.preventDefault();
    setFormError("");
    const tid = filters.tournamentId.trim();
    if (tid && !UUID_RE.test(tid)) {
      setFormError("El torneo debe ser un identificador (uuid) completo.");
      return;
    }
    pages.current.battles = 1;
    setApplied({ ...filters, tournamentId: tid });
  }

  function changeJobStatus(status: string) {
    pages.current.jobs = 1;
    setJobStatus(status);
  }

  async function openDetail(jobId: string) {
    setActionError(null);
    try {
      setDetail(await api<AdminJobDetail>("GET", `/admin/jobs/${jobId}`));
    } catch (e) {
      setActionError(queueActionMessage(e));
    }
  }

  async function diagnose(e: FormEvent) {
    e.preventDefault();
    await diagnoseTournament(stuckId.trim());
  }

  /** H-REV354-5 · también desde la fila de una batalla de torneo, sin pegar el UUID. */
  async function diagnoseTournament(tid: string) {
    setFormError("");
    setReport(null);
    if (!UUID_RE.test(tid)) {
      setFormError("Indica el identificador (uuid) completo del torneo.");
      return;
    }
    setStuckId(tid);
    try {
      setReport(await api<StuckReport>("GET", `/admin/tournaments/${tid}/stuck`));
    } catch (err) {
      setFormError(queueActionMessage(err));
    }
  }

  async function onConfirm(c: ConfirmCredentials) {
    const a = action;
    if (!a || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setActionError(null);
    setConfirmError(null);
    const body = { password: c.password, ...(c.totp ? { totp: c.totp } : {}), confirmPhrase: c.phrase };
    try {
      if (a.kind === "cancel") {
        const r = await api<{ changed: boolean; stopping: boolean }>(
          "POST",
          `/admin/battles/${a.battleId}/cancel`,
          body,
          { reauth: true },
        );
        setNotice(
          !r.changed
            ? `La batalla ${short(a.battleId)} ya estaba cancelada.`
            : r.stopping
              ? `Batalla ${short(a.battleId)} cancelada: el worker la está deteniendo y retirará sus contenedores.`
              : `Batalla ${short(a.battleId)} cancelada.`,
        );
      } else if (a.kind === "requeue") {
        await api("POST", `/admin/jobs/${a.jobId}/requeue`, body, { reauth: true });
        setNotice(`Trabajo ${short(a.jobId)} reencolado: el worker lo tomará en breve.`);
      } else if (a.kind === "discard") {
        await api("POST", `/admin/jobs/${a.jobId}/discard`, body, { reauth: true });
        setNotice(`Trabajo ${short(a.jobId)} descartado.`);
      } else if (a.kind === "scheduleRetry") {
        await api("POST", `/admin/tournaments/${a.tournamentId}/schedule/retry`, body, { reauth: true });
        setNotice(`Calendario del torneo ${short(a.tournamentId)} reencolado: el worker lo generará en breve.`);
        setReport(null);
      } else if (a.kind === "tournamentCancel") {
        await api("POST", `/admin/tournaments/${a.tournamentId}/cancel`, body, { reauth: true });
        setNotice(`Torneo ${short(a.tournamentId)} cancelado.`);
        setReport(null);
      } else {
        const r = await api<{ changed: boolean; closedBattles: string[] }>(
          "POST",
          `/admin/tournaments/${a.tournamentId}/unstick`,
          body,
          { reauth: true },
        );
        setNotice(
          r.changed
            ? `Torneo ${short(a.tournamentId)}: ${r.closedBattles.length} batalla(s) cerrada(s) sin resultado; el worker avanzará el torneo.`
            : `El torneo ${short(a.tournamentId)} no tenía nada atascado.`,
        );
        setReport(null);
      }
      setAction(null);
      setDetail(null);
      void reload(applied, jobStatus);
    } catch (e) {
      // `totp_code_reused`: lo explica ConfirmDestructive con el mensaje de errors.ts (no se duplica arriba).
      if (isTotpReusedError(e)) {
        setActionError(null);
        setConfirmError(e);
      } else {
        setConfirmError(null);
        setActionError(queueActionMessage(e));
        // 409 = el estado cambió (p. ej. otro administrador ya actuó): se refresca para no seguir ofreciendo lo viejo.
        if ((e as { status?: number })?.status === 409) void reload(applied, jobStatus);
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  if (loading && battles.length === 0 && jobs.length === 0 && !loadError) return <LoadingState label="la cola" />;
  if (loadError)
    return (
      <ErrorState label="las batallas y la cola" error={loadError} onRetry={() => void reload(applied, jobStatus)} />
    );

  return (
    <Panel data-testid="queue-panel">
      <h2>Batallas y cola</h2>
      <div ref={actionAreaRef} tabIndex={-1} data-testid="queue-action-area">
        {notice && (
          <p role="status" data-testid="queue-notice">
            {notice}
          </p>
        )}
        {actionError && (
          <div role="alert" className="error" data-testid="queue-action-error">
            {actionError}
          </div>
        )}
        {formError && (
          <div role="alert" className="error" data-testid="queue-form-error">
            {formError}
          </div>
        )}

        {action && (
          <ConfirmDestructive
            key={`${action.kind}-${action.phrase}`}
            title={actionTitle(action)}
            impact={{ summary: actionImpact(action), counts: {} }}
            phrase={action.phrase}
            needsTotp={props.me.twoFactorEnabled}
            busy={busy}
            error={confirmError}
            onConfirm={onConfirm}
            onCancel={() => {
              setAction(null);
              setActionError(null);
              setConfirmError(null);
            }}
          />
        )}
      </div>

      <h3>Batallas</h3>
      <form onSubmit={applyFilters} data-testid="queue-filters">
        <label>
          Estado{" "}
          <select
            data-testid="filter-status"
            value={filters.status}
            onChange={(e) => setFilters({ ...filters, status: e.target.value })}
          >
            <option value="">todos</option>
            {Object.entries(BATTLE_STATUS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>{" "}
        <label>
          Fallo{" "}
          <select
            data-testid="filter-failure"
            value={filters.failureKind}
            onChange={(e) => setFilters({ ...filters, failureKind: e.target.value })}
          >
            <option value="">cualquiera</option>
            {Object.entries(FAILURE_KIND).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>{" "}
        <label>
          <input
            type="checkbox"
            data-testid="filter-needs-review"
            checked={filters.needsReview}
            onChange={(e) => setFilters({ ...filters, needsReview: e.target.checked })}
          />{" "}
          Sólo pendientes de revisión
        </label>{" "}
        <label>
          Torneo{" "}
          <input
            data-testid="filter-tournament"
            value={filters.tournamentId}
            maxLength={36}
            placeholder="uuid del torneo"
            onChange={(e) => setFilters({ ...filters, tournamentId: e.target.value })}
          />
        </label>{" "}
        <Button type="submit" data-testid="filter-apply">
          Filtrar
        </Button>
      </form>
      {battles.length === 0 ? (
        <EmptyState data-testid="battles-empty" message="Ninguna batalla con estos filtros." />
      ) : (
        <table className="stack-table" data-testid="admin-battles-table">
          <thead>
            <tr>
              <th>Batalla</th>
              <th>Estado</th>
              <th>Trabajo</th>
              <th>Acciones</th>
            </tr>
          </thead>
          <tbody>
            {battles.map((b) => (
              <tr key={b.id} data-testid={`admin-battle-${b.id}`}>
                <td data-label="Batalla">
                  <a href={`#/battles/${b.id}`}>{short(b.id)}</a>
                  <br />
                  <small>
                    {b.tournament ? `torneo ${b.tournament.name ?? short(b.tournament.id)}` : "práctica"} ·{" "}
                    {modeName(b.mode)}
                  </small>
                </td>
                <td data-label="Estado">
                  <StatusBadge variant={b.status === "failed" ? "error" : b.status === "finished" ? "ok" : "warn"}>
                    {labelOf(BATTLE_STATUS, b.status)}
                    {b.failureKind !== "none" ? ` · ${labelOf(FAILURE_KIND, b.failureKind)}` : ""}
                  </StatusBadge>
                  {b.lease.state === "live" && <small> · en juego (lease vivo)</small>}
                  {b.lease.state === "expired" && <small> · lease vencido</small>}
                </td>
                <td data-label="Trabajo">
                  {b.job ? (
                    <>
                      {labelOf(JOB_STATUS, b.job.status)} · {b.job.attempts}/{b.job.maxAttempts}
                      {b.job.lastError && (
                        <>
                          <br />
                          <small>{b.job.lastError}</small>
                        </>
                      )}
                      {b.heldBy && (
                        <>
                          <br />
                          <small className="warn" data-testid={`battle-held-${b.id}`}>
                            {b.heldBy.message}
                          </small>
                        </>
                      )}
                    </>
                  ) : (
                    "—"
                  )}
                </td>
                <td data-label="Acciones">
                  {b.actions.cancel && (
                    <Button
                      data-testid={`cancel-${b.id}`}
                      onClick={() => setAction({ kind: "cancel", battleId: b.id, phrase: b.confirmPhrases.cancel })}
                    >
                      Cancelar
                    </Button>
                  )}{" "}
                  {b.job && (
                    <Button
                      variant="link"
                      data-testid={`detail-${b.job.id}`}
                      onClick={() => void openDetail(b.job!.id)}
                    >
                      Detalle
                    </Button>
                  )}
                  {b.tournament && (
                    <>
                      {" "}
                      <Button
                        variant="link"
                        data-testid={`diagnose-${b.id}`}
                        onClick={() => void diagnoseTournament(b.tournament!.id)}
                      >
                        Diagnosticar torneo
                      </Button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {battles.length > 0 && (
        <ListPager
          testId="battles"
          count={battles.length}
          noun="batallas"
          hasMore={!!next.battles}
          busy={loading || moreBusy !== null}
          loadingMore={moreBusy === "battles"}
          error={moreError?.list === "battles" ? moreError.message : null}
          onMore={() => void loadMore("battles")}
        />
      )}

      <h3>Cola de trabajos</h3>
      <label>
        Estado del trabajo{" "}
        <select data-testid="filter-job-status" value={jobStatus} onChange={(e) => changeJobStatus(e.target.value)}>
          <option value="needs_review">pendientes de revisión</option>
          <option value="queued">en cola</option>
          <option value="running">en curso</option>
          <option value="failed">descartados o cancelados</option>
          <option value="done">terminados</option>
          <option value="">todos</option>
        </select>
      </label>
      {jobs.length === 0 ? (
        <EmptyState data-testid="jobs-empty" message="Ningún trabajo con este estado." />
      ) : (
        <table className="stack-table" data-testid="admin-jobs-table">
          <thead>
            <tr>
              <th>Trabajo</th>
              <th>Estado</th>
              <th>Último error</th>
              <th>Acciones</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id} data-testid={`admin-job-${j.id}`}>
                <td data-label="Trabajo">
                  {short(j.id)} · {labelOf(JOB_KIND, j.kind)}
                  {j.battleId && <small> · batalla {short(j.battleId)}</small>}
                  {j.battleMode && <small data-testid={`job-mode-${j.id}`}> · {modeName(j.battleMode)}</small>}
                </td>
                <td data-label="Estado">
                  {labelOf(JOB_STATUS, j.status)} · {j.attempts}/{j.maxAttempts}
                  {j.adminRequeues > 0 && <small> · reencolado {j.adminRequeues}×</small>}
                  {j.attemptsOverMax && (
                    <small data-testid={`attempts-over-max-${j.id}`}>
                      {" "}
                      · más intentos que el máximo: ocurrió con una versión anterior del sistema; el número es real
                    </small>
                  )}
                </td>
                <td data-label="Último error">
                  {j.heldBy && (
                    <>
                      <small className="warn" data-testid={`job-held-${j.id}`}>
                        {j.heldBy.message}
                      </small>
                      <br />
                    </>
                  )}
                  <small>{j.lastError ?? "—"}</small>
                </td>
                <td data-label="Acciones">
                  {j.status === "needs_review" && (j.actions.requeue || j.blockedBy?.requeue) && (
                    <Button
                      data-testid={`requeue-${j.id}`}
                      disabled={!j.actions.requeue || busy}
                      onClick={() => setAction({ kind: "requeue", jobId: j.id, phrase: j.confirmPhrases.requeue })}
                    >
                      Reencolar
                    </Button>
                  )}{" "}
                  {j.status === "needs_review" && (j.actions.discard || j.blockedBy?.discard) && (
                    <Button
                      data-testid={`discard-${j.id}`}
                      disabled={!j.actions.discard || busy}
                      onClick={() =>
                        setAction({ kind: "discard", jobId: j.id, jobKind: j.kind, phrase: j.confirmPhrases.discard })
                      }
                    >
                      Descartar
                    </Button>
                  )}{" "}
                  {j.status === "needs_review" && !j.actions.requeue && j.blockedBy?.requeue && (
                    <small data-testid={`requeue-blocked-${j.id}`}>
                      No se puede reencolar: {withFullStop(j.blockedBy.requeue.message)}{" "}
                    </small>
                  )}
                  {j.status === "needs_review" && !j.actions.discard && j.blockedBy?.discard && (
                    <small data-testid={`discard-blocked-${j.id}`}>
                      No se puede descartar: {withFullStop(j.blockedBy.discard.message)}{" "}
                    </small>
                  )}
                  <Button variant="link" data-testid={`detail-${j.id}`} onClick={() => void openDetail(j.id)}>
                    Detalle
                  </Button>
                  {/* V1 ADM-4b · un calendario que no se generó: el diagnóstico ofrece reintentarlo o cancelar. */}
                  {j.kind === "generate_schedule" && j.tournamentId && j.status !== "done" && (
                    <>
                      {" "}
                      <Button
                        variant="link"
                        data-testid={`schedule-${j.id}`}
                        onClick={() => void diagnoseTournament(j.tournamentId!)}
                      >
                        Torneo sin calendario
                      </Button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {jobs.length > 0 && (
        <ListPager
          testId="jobs"
          count={jobs.length}
          noun="trabajos"
          hasMore={!!next.jobs}
          busy={loading || moreBusy !== null}
          loadingMore={moreBusy === "jobs"}
          error={moreError?.list === "jobs" ? moreError.message : null}
          onMore={() => void loadMore("jobs")}
        />
      )}

      {detail && (
        <div className="card" data-testid="job-detail">
          <h3>
            Trabajo {short(detail.id)} · {labelOf(JOB_KIND, detail.kind)}
          </h3>
          <ul>
            <li>
              Estado: {labelOf(JOB_STATUS, detail.status)} · intentos {detail.attempts}/{detail.maxAttempts}
              {detail.errorClass ? ` · clase ${labelOf(ERROR_CLASS, detail.errorClass)}` : ""}
            </li>
            <li data-testid="job-detail-error">Último error: {detail.lastError ?? "—"}</li>
            {Object.keys(detail.failureCounts).length > 0 && (
              <li>
                Fallos por tipo:{" "}
                {Object.entries(detail.failureCounts)
                  .map(([k, v]) => `${k} ×${v}`)
                  .join(", ")}
              </li>
            )}
            <li>
              Lock: {detail.lock.held ? `tomado desde ${when(detail.lock.lockedAt)}` : "libre"} · próximo intento{" "}
              {when(detail.runAfter)}
            </li>
            <li>
              Creado {when(detail.createdAt)} · actualizado {when(detail.updatedAt)}
            </li>
            {detail.battle && (
              <li>
                Batalla {short(detail.battle.id)}: {labelOf(BATTLE_STATUS, detail.battle.status)} (fallo:{" "}
                {labelOf(FAILURE_KIND, detail.battle.failureKind)}) · lease{" "}
                {labelOf(LEASE_STATE, detail.battle.lease.state)}
                {detail.battle.lease.expiresAt ? ` hasta ${when(detail.battle.lease.expiresAt)}` : ""} · ejecuciones{" "}
                {detail.battle.runAttempts}
              </li>
            )}
          </ul>
          <Button variant="link" data-testid="job-detail-close" onClick={() => setDetail(null)}>
            Cerrar
          </Button>
        </div>
      )}

      <h3>Desatascar un torneo</h3>
      <p>
        Para un torneo en juego que no avanza porque alguna batalla quedó pendiente de revisión o fallida, o para un
        torneo cerrado cuyo calendario no llegó a generarse (reintentarlo o cancelarlo). Primero se diagnostica; nada
        cambia hasta que confirmas.
      </p>
      <form onSubmit={diagnose} data-testid="stuck-form">
        <label>
          Torneo{" "}
          <input
            data-testid="stuck-tournament"
            value={stuckId}
            maxLength={36}
            placeholder="uuid del torneo"
            onChange={(e) => setStuckId(e.target.value)}
          />
        </label>{" "}
        <Button type="submit" data-testid="stuck-diagnose">
          Diagnosticar
        </Button>
      </form>
      {report && (
        <div className="card" data-testid="stuck-report" ref={reportRef} tabIndex={-1}>
          <p>
            <strong>{report.tournament.name}</strong> ({labelOf(TOURNAMENT_STATE_NAME, report.tournament.state)})
          </p>
          <ul>
            <li data-testid="stuck-count">Batallas atascadas: {report.stuckBattles.length}</li>
            <li>
              En juego: {report.liveBattles} · en cola: {report.waitingBattles} (no se tocan)
            </li>
            <li>
              Fallidas pendientes de cerrar su enfrentamiento: {report.failedBattlesPendingSettle} · enfrentamientos
              listos para cerrar: {report.matchesReadyToClose}
            </li>
            <li>Trabajos pendientes de revisión: {report.needsReviewJobs.length}</li>
          </ul>
          <p data-testid="stuck-impact">{report.impact}</p>
          {report.schedule ? (
            <div data-testid="schedule-report">
              <p>
                Calendario:{" "}
                {report.schedule.job
                  ? `${labelOf(JOB_STATUS, report.schedule.job.status)} · ${report.schedule.job.attempts}/${report.schedule.job.maxAttempts}`
                  : "sin trabajo"}
                {report.schedule.job?.lastError && (
                  <>
                    <br />
                    <small>{report.schedule.job.lastError}</small>
                  </>
                )}
              </p>
              {report.schedule.actions.retry && (
                <Button
                  data-testid="schedule-retry"
                  onClick={() =>
                    setAction({
                      kind: "scheduleRetry",
                      tournamentId: report.tournament.id,
                      phrase: report.schedule!.confirmPhrases.retry,
                    })
                  }
                >
                  Reintentar calendario
                </Button>
              )}{" "}
              {report.schedule.actions.cancel && (
                <Button
                  data-testid="schedule-cancel"
                  onClick={() =>
                    setAction({
                      kind: "tournamentCancel",
                      tournamentId: report.tournament.id,
                      phrase: report.schedule!.confirmPhrases.cancel,
                    })
                  }
                >
                  Cancelar torneo
                </Button>
              )}
              {report.schedule.stuck && !report.schedule.actions.retry && report.schedule.retryBlockedBy && (
                <p data-testid="schedule-retry-blocked">
                  <small>
                    No se puede reintentar ({labelOf(SCHEDULE_BLOCKED, report.schedule.retryBlockedBy)}): sólo queda
                    cancelar el torneo.
                  </small>
                </p>
              )}
            </div>
          ) : report.canUnstick ? (
            <Button
              data-testid="stuck-unstick"
              onClick={() =>
                setAction({
                  kind: "unstick",
                  tournamentId: report.tournament.id,
                  phrase: report.confirmPhrase,
                  impact: report.impact,
                })
              }
            >
              Desatascar
            </Button>
          ) : (
            <p data-testid="stuck-nothing">No hay nada que desatascar.</p>
          )}
        </div>
      )}
    </Panel>
  );
}
