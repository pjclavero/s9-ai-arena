/**
 * V1 REPLAYS · PR-8 (PR6-04) · Métricas Prometheus del janitor, en `GET /metrics` del replay-service (el job
 * `replay-service` ya está en prometheus.yml). Mismo patrón a mano que el worker (texto de exposición 0.0.4).
 *
 *  - Contadores (siempre, desde el arranque del proceso): pasadas, a la papelera, purgados, restaurados, pasadas
 *    bloqueadas por el tope, errores y pasadas con la configuración ilegible.
 *  - Gauges SÓLO cuando hay dato (nunca un 0 inventado): habilitado y frecuencia (tras la primera pasada), última
 *    pasada, desenlace, huérfanos de la reconciliación.
 * Alertas en infrastructure/observability/prometheus/alerts.yml (ReplayJanitor*, ReplayOrphans), probadas con
 * promtool en alerts-worker.test.yml.
 */
import type { PassOutcome, PassResult } from "./janitor.js";

export interface JanitorTotals {
  runs: number;
  trashed: number;
  purged: number;
  restored: number;
  blocked: number;
  errors: number;
  settingsUnreadable: number;
}

export function emptyTotals(): JanitorTotals {
  return { runs: 0, trashed: 0, purged: 0, restored: 0, blocked: 0, errors: 0, settingsUnreadable: 0 };
}

/** Suma el resultado de una pasada (las `locked` no cuentan: otra instancia hizo el trabajo). */
export function addPass(t: JanitorTotals, r: PassResult): void {
  if (r.outcome === "locked") return;
  t.runs++;
  t.trashed += r.retention.trashed;
  t.purged += r.purged;
  t.restored += r.restored;
  if (r.outcome === "blocked") t.blocked++;
  if (r.outcome === "settings_unreadable") t.settingsUnreadable++;
  t.errors += r.errors.length;
}

const OUTCOMES: readonly PassOutcome[] = ["ok", "blocked", "locked", "settings_unreadable", "error"];

export interface JanitorMetricsSource {
  totals: JanitorTotals;
  lastResult: PassResult | null;
  /** Frecuencia vigente en minutos (null si aún no se leyó). */
  intervalMinutes: number | null;
}

/** Texto de exposición. `src = null` ⇒ el janitor no existe en este proceso (sin BD): sólo `up 0`. */
export function renderJanitorMetrics(src: JanitorMetricsSource | null): string {
  const out: string[] = [];
  const gauge = (name: string, help: string, lines: string[]) => {
    if (lines.length === 0) return;
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...lines);
  };
  const counter = (name: string, help: string, v: number) =>
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`, `${name} ${v}`);
  gauge("s9_replay_janitor_up", "1 si el janitor está configurado en este proceso", [
    `s9_replay_janitor_up ${src ? 1 : 0}`,
  ]);
  if (!src) return out.join("\n") + "\n";
  const t = src.totals;
  counter("s9_replay_janitor_runs_total", "Pasadas del janitor (sin contar las que cedió a otra instancia)", t.runs);
  counter("s9_replay_janitor_trashed_total", "Replays enviados a la papelera por retención", t.trashed);
  counter("s9_replay_janitor_purged_total", "Replays purgados físicamente", t.purged);
  counter("s9_replay_janitor_restored_total", "Replays devueltos de la papelera a petición de un admin", t.restored);
  counter("s9_replay_janitor_blocked_total", "Pasadas abortadas por superar el tope por pasada", t.blocked);
  counter("s9_replay_janitor_errors_total", "Errores registrados en las pasadas", t.errors);
  counter(
    "s9_replay_janitor_settings_unreadable_total",
    "Pasadas que no borraron nada por configuración ilegible",
    t.settingsUnreadable,
  );
  const last = src.lastResult && src.lastResult.outcome !== "locked" ? src.lastResult : null;
  if (src.intervalMinutes !== null) {
    gauge("s9_replay_janitor_interval_seconds", "Frecuencia vigente del janitor", [
      `s9_replay_janitor_interval_seconds ${src.intervalMinutes * 60}`,
    ]);
  }
  if (last) {
    if (last.enabled !== null) {
      gauge("s9_replay_janitor_enabled", "1 si replays.janitor.enabled estaba encendido en la última pasada", [
        `s9_replay_janitor_enabled ${last.enabled ? 1 : 0}`,
      ]);
    }
    gauge("s9_replay_janitor_last_run_timestamp_seconds", "Fin de la última pasada (epoch)", [
      `s9_replay_janitor_last_run_timestamp_seconds ${Math.floor(new Date(last.finishedAt).getTime() / 1000)}`,
    ]);
    gauge(
      "s9_replay_janitor_last_outcome",
      "Desenlace de la última pasada (1 en la etiqueta vigente)",
      OUTCOMES.map((o) => `s9_replay_janitor_last_outcome{outcome="${o}"} ${last.outcome === o ? 1 : 0}`),
    );
    gauge("s9_replay_orphans", "Inconsistencias BD/disco de la última reconciliación", [
      `s9_replay_orphans{kind="orphan_files"} ${last.reconcile.orphanFiles}`,
      `s9_replay_orphans{kind="missing_files"} ${last.reconcile.missingFiles}`,
      `s9_replay_orphans{kind="incomplete"} ${last.reconcile.incomplete}`,
    ]);
  }
  return out.join("\n") + "\n";
}
