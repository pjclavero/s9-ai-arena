/**
 * MB-045, MB-046 · Administración → Streaming → Grabaciones: los vídeos MP4 del modo «Sólo grabar».
 *
 * La pantalla no decide qué se puede borrar: lo dice el servidor al borrar, y aquí se cuenta lo que respondió. El vídeo
 * lo pide el propio navegador (`<video>` y un enlace de descarga): nunca pasa entero por la memoria de la página.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../../api.js";
import { Button, EmptyState, ErrorState, Field, FormError, LoadingState, StatusBadge } from "../../ui/primitives.js";

export type RecordingStatus = "recording" | "complete" | "incomplete" | "unknown";
export interface Recording {
  id: string;
  fileName: string;
  startedAt: string;
  sizeBytes: number;
  status: RecordingStatus;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  protected: boolean;
  session: { id: string; startedAt: string; stoppedAt: string | null } | null;
  target: { kind: "battle" | "tournament"; id: string } | null;
  tournament: { id: string; name: string } | null;
  battles: { id: string; label: string }[];
}
export interface RecordingPage {
  items: Recording[];
  nextCursor: string | null;
  total: number;
  count: number;
  totalBytes: number;
  protectedCount: number;
  protectedBytes: number;
  streamerReachable: boolean;
  folderReadable: boolean;
  disk: { totalBytes: number; freeBytes: number } | null;
}
type SkipReason = "not_found" | "protected" | "in_progress" | "expired" | "error";
interface DeleteResult {
  deleted: { id: string; fileName: string; sizeBytes: number }[];
  skipped: { id: string; fileName: string | null; reason: SkipReason }[];
}

const BASE = "/admin/streaming/recordings";
export const recordingMediaUrl = (id: string, download = false) =>
  `/api/v1${BASE}/${encodeURIComponent(id)}/media${download ? "?download=1" : ""}`;

const STATUS: Record<RecordingStatus, { text: string; variant: "ok" | "warn" | "error" | "neutral" }> = {
  recording: { text: "Grabando", variant: "neutral" },
  complete: { text: "Completa", variant: "ok" },
  incomplete: { text: "Incompleta", variant: "error" },
  unknown: { text: "Sin comprobar", variant: "warn" },
};
const SKIPPED: Record<SkipReason, string> = {
  protected: "está protegida",
  in_progress: "se está grabando",
  not_found: "ya no existe",
  expired: "no ha dado tiempo; vuelve a intentarlo",
  error: "el servidor no ha podido borrarla",
};
const UNKNOWN = "No se sabe";
/** El servidor admite hasta 100 por orden. */
const MAX_SELECTED = 100;

export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return UNKNOWN;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
function fmtDuration(ms: number | null): string {
  if (ms === null) return UNKNOWN;
  const s = Math.round(ms / 1000);
  const two = (x: number) => String(x).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`;
}
const when = (iso: string) => new Date(iso).toLocaleString("es-ES");
export const videos = (n: number) => `${n} ${n === 1 ? "grabación" : "grabaciones"}`;

const NO_FILTERS = { q: "", status: "", protected: "", content: "", from: "", to: "" };
type Filters = typeof NO_FILTERS;

function queryOf(f: Filters, cursor?: string): string {
  const p = new URLSearchParams({ limit: "20" });
  for (const k of ["q", "status", "protected", "content"] as const) if (f[k].trim()) p.set(k, f[k].trim());
  // Los días son los de quien mira: de las 00:00 del primero al final del último, en su hora.
  if (f.from) p.set("from", new Date(`${f.from}T00:00:00`).toISOString());
  if (f.to) p.set("to", new Date(`${f.to}T23:59:59.999`).toISOString());
  if (cursor) p.set("cursor", cursor);
  return `${BASE}?${p}`;
}

function Content({ r }: { r: Recording }) {
  if (!r.session) return <>{UNKNOWN}</>;
  return (
    <>
      {r.tournament && (
        <div>
          Torneo <a href={`#/tournaments/${r.tournament.id}`}>{r.tournament.name}</a>
        </div>
      )}
      {r.battles.slice(0, 3).map((b) => (
        <div key={b.id}>
          Batalla <a href={`#/battles/${b.id}`}>{b.label}</a>
        </div>
      ))}
      {r.battles.length > 3 && <div>y {r.battles.length - 3} batallas más</div>}
      {r.target?.kind === "battle" && r.battles.length === 0 && (
        <div>
          No se sabe: se eligió <a href={`#/battles/${r.target.id}`}>una batalla</a>, pero no consta en ese rato
        </div>
      )}
      {r.target?.kind === "tournament" && !r.tournament && <div>Un torneo que ya no existe</div>}
      {r.target?.kind === "tournament" && r.battles.length === 0 && <div>No consta ninguna batalla en ese rato</div>}
      <small>Emisión del {when(r.session.startedAt)}</small>
    </>
  );
}

/** `onChanged`: algo se ha protegido o borrado, y una simulación de limpieza anterior ya no vale. */
export function RecordingsSection({ onChanged }: { onChanged?: () => void } = {}) {
  const [draft, setDraft] = useState<Filters>(NO_FILTERS);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [page, setPage] = useState<RecordingPage | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [result, setResult] = useState<DeleteResult | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [playing, setPlaying] = useState<Recording | null>(null);
  const [videoFailed, setVideoFailed] = useState(false);
  /** Descarta la respuesta de una búsqueda que ya no es la vigente. */
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const p = await api<RecordingPage>("GET", queryOf(filters));
      if (mine !== turn.current) return;
      setPage(p);
      setLoadError(null);
      // Lo que ya no se ve no se puede quedar marcado para borrar.
      const visible = new Set(p.items.map((i) => i.id));
      setSelected((s) => new Set([...s].filter((id) => visible.has(id))));
    } catch (e) {
      if (mine === turn.current) setLoadError(e);
    }
  }, [filters]);
  useEffect(() => {
    void load();
  }, [load]);

  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    setResult(null);
    try {
      await fn();
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(false);
    }
  }

  const more = () =>
    run(async () => {
      if (!page?.nextCursor) return;
      const mine = turn.current;
      const p = await api<RecordingPage>("GET", queryOf(filters, page.nextCursor));
      if (mine === turn.current) setPage({ ...p, items: [...page.items, ...p.items] });
    });
  const open = (r: Recording, purpose: "play" | "download") => api("POST", `${BASE}/${r.id}/access`, { purpose });
  const play = (r: Recording) =>
    run(async () => {
      await open(r, "play");
      setVideoFailed(false);
      setPlaying(r);
    });
  const download = (r: Recording) =>
    run(async () => {
      await open(r, "download");
      const a = document.createElement("a");
      a.href = recordingMediaUrl(r.id, true);
      a.download = r.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setNotice(`Descarga de ${r.fileName} en marcha: la lleva el navegador.`);
    });
  const protect = (r: Recording) =>
    run(async () => {
      await api("PUT", `${BASE}/${r.id}/protection`, { protected: !r.protected });
      onChanged?.();
      setNotice(
        r.protected
          ? `${r.fileName} ya no está protegida: la limpieza automática puede borrarla.`
          : `${r.fileName} está protegida: no se borrará ni a mano ni en la limpieza automática.`,
      );
      await load();
    });
  const remove = (rows: Recording[]) => {
    const bytes = rows.reduce((a, r) => a + r.sizeBytes, 0);
    const what = rows.length === 1 ? `la grabación ${rows[0].fileName}` : videos(rows.length);
    if (!window.confirm(`¿Borrar ${what} (${fmtBytes(bytes)})? No se puede deshacer: no hay copia de los vídeos.`))
      return;
    void run(async () => {
      const r = await api<DeleteResult>("POST", `${BASE}/delete`, { ids: rows.map((x) => x.id), confirm: true });
      setResult(r);
      onChanged?.();
      if (playing && r.deleted.some((d) => d.id === playing.id)) setPlaying(null);
      await load();
    });
  };
  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const items = page?.items ?? [];
  const noStreamer = page?.streamerReachable === false;
  const canDelete = (r: Recording) => !noStreamer && !r.protected && r.status !== "recording";
  const deletable = items.filter(canDelete).slice(0, MAX_SELECTED);
  const chosen = items.filter((r) => selected.has(r.id));
  const filtering = Object.values(filters).some(Boolean);

  return (
    <div data-testid="recordings-section">
      <h3>Grabaciones</h3>
      <p>
        Vídeos MP4 del modo «Sólo grabar»: lo que se emite en directo no se graba. No son los{" "}
        <a href="#/replays">replays de batalla</a>, que son los datos para volver a ver una batalla en el visor.
      </p>
      <p className="warn" data-testid="rec-no-backup">
        <strong>Estos vídeos no están en las copias de seguridad.</strong> Si se borran o falla el disco, se pierden:
        descarga los que quieras conservar.
      </p>
      {page && (
        <p data-testid="rec-summary">
          {videos(page.count)} · ocupan {fmtBytes(page.totalBytes)} · disponible en disco{" "}
          {fmtBytes(page.disk?.freeBytes)} de {fmtBytes(page.disk?.totalBytes)} · protegidas: {page.protectedCount} (
          {fmtBytes(page.protectedBytes)})
        </p>
      )}
      {page && !page.folderReadable && (
        <p className="warn" role="status" data-testid="rec-stale">
          El servidor no puede leer ahora la carpeta de grabaciones. Ésta es la última lista conocida; no se puede ver
          ni descargar.
        </p>
      )}
      {page && !page.streamerReachable && (
        <p className="warn" role="status" id="rec-no-streamer" data-testid="rec-no-streamer">
          El streamer no responde y es quien borra: «Borrar» está desactivado hasta que vuelva. Puedes ver, descargar y
          proteger.
        </p>
      )}

      <form
        role="search"
        aria-label="Filtrar grabaciones"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setFilters({ ...draft });
        }}
      >
        <Field label="Buscar" hint="Fichero, torneo, bot, o identificador de batalla o de emisión">
          {(c) => (
            <input
              {...c}
              type="search"
              maxLength={100}
              data-testid="rec-q"
              value={draft.q}
              onChange={(e) => setDraft({ ...draft, q: e.target.value })}
            />
          )}
        </Field>
        {(
          [
            ["status", "Estado", [...Object.entries(STATUS).map(([k, v]) => [k, v.text])]],
            [
              "protected",
              "Protección",
              [
                ["true", "Protegidas"],
                ["false", "Sin proteger"],
              ],
            ],
            [
              "content",
              "Contenido",
              [
                ["battle", "Una batalla"],
                ["tournament", "Un torneo"],
                ["unknown", UNKNOWN],
              ],
            ],
          ] as [keyof Filters, string, [string, string][]][]
        ).map(([key, label, options]) => (
          <Field key={key} label={label}>
            {(c) => (
              <select
                {...c}
                data-testid={`rec-filter-${key}`}
                value={draft[key]}
                onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
              >
                <option value="">Todas</option>
                {options.map(([v, text]) => (
                  <option key={v} value={v}>
                    {text}
                  </option>
                ))}
              </select>
            )}
          </Field>
        ))}
        {(
          [
            ["from", "Desde el día"],
            ["to", "Hasta el día"],
          ] as const
        ).map(([key, label]) => (
          <Field key={key} label={label}>
            {(c) => (
              <input
                {...c}
                type="date"
                data-testid={`rec-filter-${key}`}
                value={draft[key]}
                onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
              />
            )}
          </Field>
        ))}
        <p>
          <Button type="submit" data-testid="rec-search">
            Filtrar
          </Button>{" "}
          <Button
            data-testid="rec-clear"
            onClick={() => {
              setDraft(NO_FILTERS);
              setFilters(NO_FILTERS);
            }}
          >
            Quitar filtros
          </Button>{" "}
          <Button data-testid="rec-reload" onClick={() => void load()}>
            Actualizar
          </Button>
        </p>
      </form>

      <FormError error={actionError} data-testid="rec-error" />
      {notice && (
        <p role="status" data-testid="rec-notice">
          {notice}
        </p>
      )}
      {result && (
        <div role="status" data-testid="rec-result">
          <p>
            Borradas: {result.deleted.length} ({fmtBytes(result.deleted.reduce((a, d) => a + d.sizeBytes, 0))}).
            {result.skipped.length > 0 && ` Sin borrar: ${result.skipped.length}.`}
          </p>
          {result.skipped.length > 0 && (
            <ul>
              {result.skipped.map((s) => (
                <li key={s.id}>
                  {s.fileName ?? "Una grabación"}: {SKIPPED[s.reason]}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {playing && (
        <div className="card" data-testid="rec-player">
          <h4>{playing.fileName}</h4>
          <video
            key={playing.id}
            controls
            preload="metadata"
            src={recordingMediaUrl(playing.id)}
            onError={() => setVideoFailed(true)}
            style={{ width: "100%", maxHeight: "70vh" }}
            data-testid="rec-video"
          />
          {videoFailed && (
            <p role="alert" className="error" data-testid="rec-video-error">
              Este navegador no puede reproducirlo{playing.status === "incomplete" && ": la grabación está incompleta"}.
              Prueba a descargarlo.
            </p>
          )}
          <Button data-testid="rec-player-close" onClick={() => setPlaying(null)}>
            Cerrar el vídeo
          </Button>
        </div>
      )}

      {loadError ? (
        <ErrorState label="las grabaciones" error={loadError} onRetry={() => void load()} />
      ) : !page ? (
        <LoadingState label="las grabaciones" />
      ) : items.length === 0 ? (
        <EmptyState
          data-testid="rec-empty"
          message={filtering ? "Ninguna grabación cumple los filtros." : "Todavía no hay grabaciones."}
        />
      ) : (
        <>
          <p>
            <Button
              data-testid="rec-select-all"
              disabled={deletable.length === 0}
              aria-describedby={noStreamer ? "rec-no-streamer" : undefined}
              onClick={() => setSelected(new Set(chosen.length > 0 ? [] : deletable.map((r) => r.id)))}
            >
              {chosen.length > 0 ? "Quitar la selección" : "Seleccionar las que se pueden borrar"}
            </Button>{" "}
            <Button
              data-testid="rec-delete-selected"
              disabled={busy || noStreamer || chosen.length === 0 || chosen.length > MAX_SELECTED}
              onClick={() => remove(chosen)}
            >
              Borrar las seleccionadas ({chosen.length})
            </Button>
            {chosen.length > MAX_SELECTED && <small> Como mucho {MAX_SELECTED} de una vez.</small>}
          </p>
          <table className="stack-table stack-table--wide" data-testid="rec-table">
            <caption>
              {items.length} de {videos(page.total)}
            </caption>
            <thead>
              <tr>
                <th scope="col">Fecha</th>
                <th scope="col">Estado</th>
                <th scope="col">Duración</th>
                <th scope="col">Tamaño</th>
                <th scope="col">Resolución</th>
                <th scope="col">Contenido</th>
                <th scope="col">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} data-testid="rec-row" data-recording={r.fileName}>
                  <td>
                    <label>
                      <input
                        type="checkbox"
                        aria-label={`Seleccionar ${r.fileName}`}
                        checked={selected.has(r.id)}
                        disabled={!canDelete(r)}
                        onChange={() => toggle(r.id)}
                      />{" "}
                      {when(r.startedAt)}
                    </label>
                  </td>
                  <td>
                    <StatusBadge variant={STATUS[r.status].variant}>{STATUS[r.status].text}</StatusBadge>
                    {r.protected && <div>Protegida</div>}
                    {r.status === "incomplete" && (
                      <div>
                        <small>No se cerró bien y puede que no se vea.</small>
                      </div>
                    )}
                    {r.status === "recording" && (
                      <div>
                        <small>Podrás verla cuando termine.</small>
                      </div>
                    )}
                  </td>
                  <td>{fmtDuration(r.durationMs)}</td>
                  <td>{fmtBytes(r.sizeBytes)}</td>
                  <td>{r.width && r.height ? `${r.width}×${r.height}` : UNKNOWN}</td>
                  <td>
                    <Content r={r} />
                  </td>
                  <td>
                    <Button
                      aria-label={`Ver ${r.fileName}`}
                      disabled={busy || r.status === "recording" || !page.folderReadable}
                      onClick={() => void play(r)}
                    >
                      Ver
                    </Button>{" "}
                    <Button
                      aria-label={`Descargar ${r.fileName}`}
                      disabled={busy || r.status === "recording" || !page.folderReadable}
                      onClick={() => void download(r)}
                    >
                      Descargar
                    </Button>{" "}
                    <Button
                      aria-label={`${r.protected ? "Quitar la protección de" : "Proteger"} ${r.fileName}`}
                      disabled={busy}
                      onClick={() => void protect(r)}
                    >
                      {r.protected ? "Quitar protección" : "Proteger"}
                    </Button>{" "}
                    <Button
                      aria-label={`Borrar ${r.fileName}`}
                      disabled={busy || !canDelete(r)}
                      aria-describedby={noStreamer ? "rec-no-streamer" : undefined}
                      onClick={() => remove([r])}
                    >
                      Borrar
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {page.nextCursor && (
            <p>
              <Button data-testid="rec-more" disabled={busy} onClick={() => void more()}>
                Cargar más
              </Button>
            </p>
          )}
        </>
      )}
    </div>
  );
}
