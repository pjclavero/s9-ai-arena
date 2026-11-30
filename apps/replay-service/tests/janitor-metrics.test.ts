/**
 * V1 REPLAYS · PR-8 (PR6-04) · Métricas Prometheus del janitor y sus alertas (puro, sin BD).
 * Mutantes en apps/replay-service/scripts/replay-pr7-mutants.mjs (M-MT*).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { addPass, emptyTotals, renderJanitorMetrics } from "../src/janitor-metrics.js";
import type { PassResult } from "../src/janitor.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function pass(over: Partial<PassResult> = {}): PassResult {
  return {
    outcome: "ok",
    trigger: "scheduled",
    startedAt: "2026-11-29T10:00:00.000Z",
    finishedAt: "2026-11-29T10:00:05.000Z",
    enabled: true,
    quiet: false,
    partials: { deleted: 0, kept: 0, unsafe: 0 },
    reconcile: {
      published: 3,
      orphanFiles: 2,
      missingFiles: 1,
      sizeMismatch: 0,
      incomplete: 0,
      legacy: 0,
      unknown: 0,
      unsafe: 0,
      quarantined: 0,
      recovered: 0,
    },
    retention: { candidates: 4, cap: 10, trashed: 4, skipped: {} },
    moved: 4,
    purged: 2,
    restored: 1,
    logsCleared: 0,
    errors: [],
    ...over,
  };
}

describe("PR-8 · métricas del janitor", () => {
  it("[MT1-sin-pasada] antes de la primera pasada: contadores a 0 y NINGÚN gauge inventado; sin janitor, up 0", () => {
    const text = renderJanitorMetrics({ totals: emptyTotals(), lastResult: null, intervalMinutes: null });
    expect(text).toMatch(/^s9_replay_janitor_up 1$/m);
    expect(text).toMatch(/^# TYPE s9_replay_janitor_purged_total counter$/m);
    expect(text).toMatch(/^s9_replay_janitor_purged_total 0$/m);
    for (const g of ["enabled", "last_run_timestamp_seconds", "interval_seconds"]) {
      expect(text, g).not.toMatch(new RegExp(`^s9_replay_janitor_${g} `, "m"));
    }
    expect(text).not.toMatch(/^s9_replay_orphans/m);
    expect(renderJanitorMetrics(null)).toBe(
      "# HELP s9_replay_janitor_up 1 si el janitor está configurado en este proceso\n# TYPE s9_replay_janitor_up gauge\ns9_replay_janitor_up 0\n",
    );
  });

  it("[MT2-tras-pasada] acumula contadores (las `locked` no cuentan) y expone la última pasada", () => {
    const t = emptyTotals();
    addPass(t, pass());
    addPass(
      t,
      pass({
        outcome: "blocked",
        retention: { candidates: 9, cap: 1, trashed: 0, skipped: {} },
        purged: 0,
        restored: 0,
      }),
    );
    addPass(t, pass({ outcome: "locked" }));
    addPass(
      t,
      pass({
        outcome: "settings_unreadable",
        purged: 0,
        restored: 0,
        retention: { candidates: 0, cap: 0, trashed: 0, skipped: {} },
        errors: ["settings"],
      }),
    );
    expect(t).toEqual({ runs: 3, trashed: 4, purged: 2, restored: 1, blocked: 1, errors: 1, settingsUnreadable: 1 });
    const text = renderJanitorMetrics({ totals: t, lastResult: pass(), intervalMinutes: 60 });
    expect(text).toMatch(/^s9_replay_janitor_runs_total 3$/m);
    expect(text).toMatch(/^s9_replay_janitor_blocked_total 1$/m);
    expect(text).toMatch(/^s9_replay_janitor_settings_unreadable_total 1$/m);
    expect(text).toMatch(/^s9_replay_janitor_enabled 1$/m);
    expect(text).toMatch(/^s9_replay_janitor_interval_seconds 3600$/m);
    expect(text).toMatch(
      new RegExp(
        `^s9_replay_janitor_last_run_timestamp_seconds ${Math.floor(Date.parse("2026-11-29T10:00:05Z") / 1000)}$`,
        "m",
      ),
    );
    expect(text).toMatch(/^s9_replay_janitor_last_outcome\{outcome="ok"\} 1$/m);
    expect(text).toMatch(/^s9_replay_janitor_last_outcome\{outcome="blocked"\} 0$/m);
    expect(text).toMatch(/^s9_replay_orphans\{kind="orphan_files"\} 2$/m);
    expect(text).toMatch(/^s9_replay_orphans\{kind="missing_files"\} 1$/m);
    // Una pasada cedida a otra instancia no pisa la última conocida.
    const locked = renderJanitorMetrics({ totals: t, lastResult: pass({ outcome: "locked" }), intervalMinutes: 60 });
    expect(locked).not.toMatch(/^s9_replay_janitor_last_run_timestamp_seconds /m);
  });

  it("[MT3-alertas] cada alerta del janitor está en alerts.yml con su expresión y tiene casos promtool", () => {
    const alerts = parse(readFileSync(join(repo, "infrastructure/observability/prometheus/alerts.yml"), "utf8"));
    const tests = readFileSync(join(repo, "infrastructure/observability/prometheus/alerts-worker.test.yml"), "utf8");
    const rules = alerts.groups.flatMap((g: { rules: { alert: string; expr: string }[] }) => g.rules);
    const expected: Record<string, RegExp> = {
      ReplayJanitorStale:
        /max\(s9_replay_janitor_enabled\) == 1 and \(time\(\) - max\(s9_replay_janitor_last_run_timestamp_seconds\)\) > 2 \* max\(s9_replay_janitor_interval_seconds\)/,
      ReplayJanitorBlocked: /increase\(s9_replay_janitor_blocked_total\[6h\]\) > 0/,
      ReplayJanitorSettingsUnreadable: /increase\(s9_replay_janitor_settings_unreadable_total\[6h\]\) >= 3/,
      ReplayOrphans: /max\(s9_replay_orphans\{kind=~"orphan_files\|missing_files"\}\) > 0/,
    };
    for (const [name, re] of Object.entries(expected)) {
      const rule = rules.find((r: { alert: string }) => r.alert === name);
      expect(rule, name).toBeTruthy();
      expect(rule.expr, name).toMatch(re);
      // Un caso que dispara (exp_alerts con etiquetas) y uno que no (exp_alerts: []).
      const blocks = tests.split(/\n {6}- eval_time:/).filter((b) => b.includes(`alertname: ${name}\n`));
      expect(
        blocks.some((b) => /exp_alerts:\n\s+- exp_labels/.test(b)),
        `${name} positivo`,
      ).toBe(true);
      expect(
        blocks.some((b) => /exp_alerts: \[\]/.test(b)),
        `${name} negativo`,
      ).toBe(true);
    }
  });
});
